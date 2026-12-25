import { CarConfig } from './carConfig';

/**
 * Pneu com escorregamento combinado e transiente.
 *
 * A banda de rodagem é presa à roda por uma carcaça elástica. O estado é a deflexão
 * dessa carcaça (u para a frente, v para a esquerda, em metros), que cresce com a
 * velocidade de deslizamento e é renovada conforme a roda gira:
 *
 *     du/dt = Vs − |Vr|/σ · u        (σ = comprimento de relaxação, Vr = ω·r)
 *
 * Andando, isso converge para u = σ·slip: a força é a curva do pneu em função do slip e do
 * ângulo de deriva, com o atraso de ~σ metros do pneu real. Parado (Vr = 0), a deflexão não
 * se renova: o pneu vira uma mola e segura o carro na rampa sem escorrer. É o mesmo modelo
 * nas duas situações, sem troca de fórmula em baixa velocidade.
 *
 * Os dois eixos entram num único círculo de atrito: quem freia forte na curva perde
 * força lateral na proporção certa, sem regra especial.
 */
const C_FORMA = 1.4;
const E_FORMA = -1;

/** Curva da força normalizada: inclinação 1 na origem e pico 1 em S_PICO. */
function forma(s: number): number {
  const x = s / C_FORMA;
  return Math.sin(C_FORMA * Math.atan(x - E_FORMA * (x - Math.atan(x))));
}

/** Slip normalizado em que a curva chega ao pico (daí em diante o pneu desliza inteiro). */
export const S_PICO = (() => {
  let melhor = 0, fMax = 0;
  for (let s = 0; s < 6; s += 0.001) {
    const f = forma(s);
    if (f > fMax) { fMax = f; melhor = s; }
  }
  return melhor;
})();

const suave = (a: number, b: number, x: number) => {
  const u = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return u * u * (3 - 2 * u);
};

/** Atrito máximo (N) para a carga `fz`: pneu mais carregado agarra proporcionalmente menos. */
export function atritoMaximo(cfg: CarConfig, fz: number): number {
  const p = cfg.pneu;
  const fz0 = (cfg.massa * 9.81) / 4;
  return p.mu * fz * Math.max(0.6, 1 - p.sensibilidadeCarga * (fz / fz0 - 1));
}

/** Rigidez de deriva (N/rad): cresce com a carga e satura (por isso a transferência de peso tira aderência). */
export function rigidezDeriva(cfg: CarConfig, fz: number): number {
  const p = cfg.pneu;
  const fz0 = (cfg.massa * 9.81) / 4;
  const g = (x: number) => Math.sin(2 * Math.atan(x / 2.2));
  return (p.rigidezDeriva * g(fz / fz0)) / g(1);
}

export class Pneu {
  /** Deflexão da carcaça (m): u para a frente, v para a esquerda. */
  u = 0;
  v = 0;
  /** Última força (N) no plano do chão e torque autoalinhante (N·m, + = para a esquerda). */
  fx = 0;
  fy = 0;
  mz = 0;
  /** Quanto da aderência está em uso (0–1); 1 = deslizando. */
  uso = 0;

  constructor(private readonly cfg: CarConfig) {}

  reiniciar(): void {
    this.u = this.v = this.fx = this.fy = this.mz = this.uso = 0;
  }

  /**
   * @param vr velocidade periférica da roda (ω·r)
   * @param vx velocidade do contato para a frente; `vy` para a esquerda
   */
  passo(dt: number, vr: number, vx: number, vy: number, fz: number): void {
    if (fz <= 1) {
      // no ar a carcaça volta sozinha
      this.u *= 0.98;
      this.v *= 0.98;
      this.fx = this.fy = this.mz = this.uso = 0;
      return;
    }
    const p = this.cfg.pneu;
    const D = atritoMaximo(this.cfg, fz);
    const vsx = vr - vx;
    const vsy = -vy;
    const rola = Math.abs(vr);
    // integração implícita no termo de renovação: estável em qualquer velocidade
    this.u = (this.u + vsx * dt) / (1 + (rola * dt) / p.relaxacaoLong);
    this.v = (this.v + vsy * dt) / (1 + (rola * dt) / p.relaxacaoLat);

    const kx = (p.rigidezSlip * fz) / (D * p.relaxacaoLong);
    const ky = rigidezDeriva(this.cfg, fz) / (D * p.relaxacaoLat);
    let sx = kx * this.u;
    let sy = ky * this.v;
    let s = Math.hypot(sx, sy);
    if (s > S_PICO) {
      // passou do pico: a banda escorrega e a carcaça não estica mais que isso
      const k = S_PICO / s;
      this.u *= k; this.v *= k; sx *= k; sy *= k;
      s = S_PICO;
    }

    // Deslizando de vez (travado, patinando, de lado): o atrito cai e aponta contra o deslizamento.
    const vs = Math.hypot(vsx, vsy);
    const desl = suave(0.75, 1, s / S_PICO) * suave(0.14, 0.7, vs / Math.max(Math.abs(vx), rola, 3));
    const lim = D * (1 - p.quedaDeslize * desl);
    const f = lim * forma(s);
    let ex = s > 1e-9 ? sx / s : 0;
    let ey = s > 1e-9 ? sy / s : 0;
    if (desl > 0 && vs > 1e-6) {
      ex += (vsx / vs - ex) * desl;
      ey += (vsy / vs - ey) * desl;
      const m = Math.hypot(ex, ey) || 1;
      ex /= m; ey /= m;
    }
    let fx = f * ex;
    let fy = f * ey;
    // Histerese da borracha: quase parado, sem isto o carro ficaria balançando na mola dos pneus.
    const amort = p.amortecimentoParado * Math.max(0, 1 - Math.abs(vx) / 2) * (1 - 0.8 * (s / S_PICO));
    if (amort > 0) {
      fx += amort * vsx;
      fy += amort * vsy;
      const m = Math.hypot(fx, fy);
      if (m > lim) { fx *= lim / m; fy *= lim / m; }
    }
    this.fx = fx;
    this.fy = fy;
    // O rastro pneumático encolhe até zero no limite: é o volante "ficando leve" antes de escapar.
    this.mz = -p.rastro * (1 - s / S_PICO) * fy;
    this.uso = Math.max(desl, Math.min(1, Math.hypot(fx, fy) / D));
  }
}
