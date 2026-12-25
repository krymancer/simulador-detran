import { CarConfig, RPM_PARA_RADS } from './carConfig';
import { Pneu } from './pneu';

/** Entrada do motorista, já normalizada. */
export interface Comandos {
  volante: number;     // −1 (esquerda) … +1 (direita)
  acelerador: number;  // 0…1
  freio: number;       // 0…1
  embreagem: number;   // 0 = solta, 1 = pedal no fundo
  freioDeMao: boolean;
  /** Marcha que o motorista está tentando engatar: −1 = ré, 0 = neutro, 1..5 */
  marcha: number;
  /** Botão de partida pressionado (segurar para dar partida). */
  partida: boolean;
  /** Pedido de desligar a ignição (borda). */
  desligar: boolean;
}

export const COMANDOS_NEUTROS: Comandos = {
  volante: 0, acelerador: 0, freio: 0, embreagem: 0, freioDeMao: true, marcha: 0, partida: false, desligar: false,
};

/** O que o trem de força precisa saber de cada roda a cada passo. */
export interface EntradaRoda {
  noChao: boolean;
  /** Velocidade do ponto de contato na direção da roda (m/s). */
  vx: number;
  /** Velocidade do ponto de contato para a esquerda da roda (m/s). */
  vy: number;
  fz: number;
}

const TEMP_COFRE = 60;
/** Acima disto a embreagem cheira a queimado; acima de TEMP_PERDA começa a perder capacidade. */
export const TEMP_CHEIRO = 180;
export const TEMP_PERDA = 240;

export type EventoTrem = 'apagou' | 'pegou' | 'arranhou';

/**
 * Fração do torque de plena carga para um pedal (0–1) e giro. A área efetiva da borboleta
 * cresce mais que linear com o pedal; o fluxo é saturado por 1 − e^(−q), q = fluxo·área/rpm,
 * normalizado para pedal no fundo dar 100% em qualquer giro.
 */
export function cargaBorboleta(pedal: number, rpm: number, fluxo: number): number {
  if (pedal <= 0) return 0;
  const area = Math.pow(Math.min(1, pedal), 2);
  const r = Math.max(rpm, 600);
  return (1 - Math.exp((-fluxo * area) / r)) / (1 - Math.exp(-fluxo / r));
}

function interp(curva: [number, number][], x: number): number {
  if (x <= curva[0][0]) return curva[0][1];
  for (let i = 1; i < curva.length; i++) {
    if (x <= curva[i][0]) {
      const [x0, y0] = curva[i - 1];
      const [x1, y1] = curva[i];
      return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
    }
  }
  return curva[curva.length - 1][1];
}

/**
 * Motor + embreagem + câmbio + diferencial aberto + giro das 4 rodas + forças
 * dos pneus. Roda em sub-passos (ex.: 1 kHz) porque o acoplamento
 * embreagem/pneu é rígido. É puro (sem Rapier) para poder ser testado isolado.
 *
 * Ordem das rodas: 0 = dianteira esquerda, 1 = dianteira direita,
 *                  2 = traseira esquerda, 3 = traseira direita. Tração dianteira.
 */
export class TremDeForca {
  readonly cfg: CarConfig;

  // Estado do motor
  omegaMotor = 0;
  ligado = false;
  ignicao = false;
  private integralLenta = 0;
  /** Logo após pegar, o motor ainda está subindo de giro: limiar de apagar mais baixo. */
  private tempoDesdePegou = 99;
  aceleradorEfetivo = 0;
  torqueMotor = 0;
  /** Carga do motor (0–1, fração do torque de plena carga): segue a borboleta com o atraso do coletor. */
  carga = 0;
  /** ABS: fração do torque de freio liberada em cada roda (1 = sem intervenção). */
  readonly abs = [1, 1, 1, 1];
  absAtuando = false;

  // Embreagem / câmbio
  marchaEngatada = 0; // −1, 0, 1..5
  torqueEmbreagem = 0;
  capacidadeEmbreagem = 0;
  patinando = false;
  arranhando = false;

  // Semi-eixos: saída do câmbio (no diferencial) e torção acumulada até as rodas
  /** Velocidade da saída do câmbio, na roda (rad/s). */
  omegaSaida = 0;
  /** Torção dos semi-eixos (rad, na roda): é ela que “empurra” as rodas. */
  torcao = 0;
  /** Torque que os semi-eixos passam às rodas motrizes (N·m, as duas juntas). */
  torqueSemiEixo = 0;

  // Rodas
  readonly omegaRoda = [0, 0, 0, 0];
  readonly pneus: Pneu[];
  /** Forças médias dos pneus no último passo (N): para a frente e para a esquerda da roda. */
  readonly fx = [0, 0, 0, 0];
  readonly fy = [0, 0, 0, 0];
  readonly mz = [0, 0, 0, 0];
  readonly travada = [false, false, false, false];

  /** Temperatura do disco de embreagem (°C). Patinar esquenta; quente demais, perde força. */
  temperaturaEmbreagem = TEMP_COFRE;
  /**
   * Reserva de vácuo do servo-freio (0–1). O motor ligado repõe; cada pisada gasta. Com o motor
   * apagado sobram 2 ou 3 pisadas com assistência, depois o pedal fica duro e o carro freia pouco.
   */
  vacuo = 1;
  private freioAnterior = 0;

  readonly eventos: EventoTrem[] = [];

  constructor(cfg: CarConfig) {
    this.cfg = cfg;
    this.pneus = [0, 1, 2, 3].map(() => new Pneu(cfg));
  }

  get rpm(): number {
    return this.omegaMotor / RPM_PARA_RADS;
  }

  relacaoTotal(marcha = this.marchaEngatada): number {
    const c = this.cfg.cambio;
    if (marcha === 0) return 0;
    if (marcha < 0) return -c.re * c.diferencial;
    return c.relacoes[marcha - 1] * c.diferencial;
  }

  private atritoMotor(w: number): number {
    const [a, b, c] = this.cfg.motor.atrito;
    const aw = Math.abs(w);
    return a + b * aw + c * aw * aw;
  }

  /** Torque líquido do motor no virabrequim (já com atrito/freio-motor). */
  private calcTorqueMotor(dt: number, cmd: Comandos): number {
    const m = this.cfg.motor;
    const w = this.omegaMotor;
    const rpm = w / RPM_PARA_RADS;

    let torque = 0;
    if (this.ligado) {
      // Controle de marcha lenta (PI), como a ECU faz com o corpo de borboleta.
      const alvo = m.rpmMarchaLenta * RPM_PARA_RADS;
      const erro = (alvo - w) / alvo;
      this.integralLenta = Math.min(m.marchaLentaMaxAcelerador, Math.max(0, this.integralLenta + erro * dt * 0.6));
      const lenta = Math.min(m.marchaLentaMaxAcelerador, Math.max(0, 0.9 * erro + this.integralLenta));
      let acel = Math.max(cmd.acelerador, lenta);
      if (rpm > m.rpmCorte) acel = 0; // corte de giro
      this.aceleradorEfetivo = acel;
      const atrito = this.atritoMotor(w);
      // Borboleta: o ar que passa por ela é limitado pela área aberta (quase não depende do
      // giro), enquanto o motor "pede" ar proporcional ao giro. Então a mesma posição de pedal
      // dá quase o torque todo em giro baixo e bem menos em giro alto: com meio pedal o carro
      // acelera e vai estabilizando, em vez de puxar igual até o corte.
      const cargaAlvo = cargaBorboleta(acel, rpm, m.fluxoBorboleta);
      // Coletor de admissão: a pressão leva ~2 voltas do motor para acompanhar a borboleta.
      const tau = 0.03 + 120 / Math.max(rpm, 500);
      this.carga += (cargaAlvo - this.carga) * Math.min(1, dt / tau);
      torque = this.carga * (interp(m.curvaTorque, rpm) + atrito) - atrito * Math.sign(w || 1);
    } else {
      this.aceleradorEfetivo = 0;
      this.carga = 0;
      // Motor parado: compressão + atrito, que se opõe ao giro (suave perto de zero).
      torque = -m.atritoDesligado * Math.tanh(w / 2);
      if (cmd.partida && this.ignicao) {
        // Motor de partida perde força conforme gira.
        torque += m.torqueMotorPartida * Math.max(0, 1 - rpm / 400);
      }
    }
    return torque;
  }

  private tentarEngatar(cmd: Comandos): void {
    const desejada = cmd.marcha;
    if (desejada === this.marchaEngatada) {
      this.arranhando = false;
      return;
    }
    if (desejada === 0) {
      this.marchaEngatada = 0;
      this.arranhando = false;
      return;
    }
    // Sincronizado só funciona com embreagem pisada, ou se as rotações já batem.
    const wCaixa = this.relacaoTotal(desejada) * 0.5 * (this.omegaRoda[0] + this.omegaRoda[1]);
    const rotacoesBatem = Math.abs(wCaixa - this.omegaMotor) < 25;
    // Ré não é sincronizada: precisa do carro (quase) parado.
    const reOk = desejada > 0 || Math.abs(this.omegaRoda[0] + this.omegaRoda[1]) < 2;
    if ((cmd.embreagem > 0.7 || rotacoesBatem) && reOk) {
      this.marchaEngatada = desejada;
      this.arranhando = false;
    } else {
      if (!this.arranhando) this.eventos.push('arranhou');
      this.arranhando = true;
      this.marchaEngatada = 0;
    }
  }

  /**
   * Avança `passos` sub-passos de `dts`. `massa` é a massa do carro, usada para
   * acoplar a aceleração do carro ao giro das rodas dentro do sub-passo.
   * Retorna (em this.fx) a força longitudinal média de cada pneu.
   */
  passo(dts: number, passos: number, cmd: Comandos, rodas: EntradaRoda[], massa: number): void {
    const cfg = this.cfg;
    const m = cfg.motor;

    // Ignição / partida
    if (cmd.desligar && (this.ligado || this.ignicao)) {
      this.ligado = false;
      this.ignicao = false;
    }
    if (cmd.partida) this.ignicao = true;

    this.tentarEngatar(cmd);

    // Embreagem: pedal → capacidade de torque
    const solto = 1 - cmd.embreagem;
    const e = cfg.embreagem;
    const x = Math.min(1, Math.max(0, (solto - e.inicioPega) / (e.fimPega - e.inicioPega)));
    const perdaCalor = Math.min(0.5, Math.max(0, (this.temperaturaEmbreagem - TEMP_PERDA) / 300));
    this.capacidadeEmbreagem = e.torqueMax * Math.pow(x, e.expoente) * (1 - perdaCalor);

    // Servo-freio: a depressão do coletor (motor ligado, borboleta fechada) repõe a reserva.
    const dt = dts * passos;
    this.vacuo -= 0.3 * Math.max(0, cmd.freio - this.freioAnterior);
    this.freioAnterior = cmd.freio;
    if (this.ligado) this.vacuo += (1 - this.vacuo) * Math.min(1, dt * (0.4 + 1.6 * (1 - this.carga)));
    this.vacuo = Math.min(1, Math.max(0, this.vacuo));
    const servo = 0.3 + 0.7 * Math.min(1, this.vacuo / 0.35);

    // Freios (torque máximo por roda) + resistência à rolagem
    const freio = (cmd.freio * cmd.freio * 0.7 + cmd.freio * 0.3) * servo; // pedal levemente progressivo
    const torqueFreio = [
      freio * cfg.freio.torqueMaxDianteiro,
      freio * cfg.freio.torqueMaxDianteiro,
      freio * cfg.freio.torqueMaxTraseiro + (cmd.freioDeMao ? cfg.freio.freioDeMao : 0),
      freio * cfg.freio.torqueMaxTraseiro + (cmd.freioDeMao ? cfg.freio.freioDeMao : 0),
    ];

    const r = cfg.roda.raio;
    const Iw = cfg.roda.inercia;
    const Ie = m.inercia;
    const p = cfg.pneu;
    const G = this.relacaoTotal();
    const eta = cfg.cambio.eficiencia;

    const fxSoma = [0, 0, 0, 0];
    const fySoma = [0, 0, 0, 0];
    const mzSoma = [0, 0, 0, 0];
    let calor = 0; // J dissipados na embreagem neste passo
    let dvCarro = 0; // variação da velocidade do carro dentro do passo
    let somaEmbreagem = 0;
    let somaSemiEixo = 0;
    const c = cfg.cambio;
    let patinou = false;

    for (let s = 0; s < passos; s++) {
      // 1) Pneus (longitudinal e lateral juntos, no mesmo círculo de atrito)
      const f = [0, 0, 0, 0];
      for (let i = 0; i < 4; i++) {
        const rd = rodas[i];
        const pn = this.pneus[i];
        pn.passo(dts, this.omegaRoda[i] * r, rd.vx + dvCarro, rd.vy, rd.noChao ? rd.fz : 0);
        f[i] = pn.fx;
        fySoma[i] += pn.fy;
        mzSoma[i] += pn.mz;
      }

      // 2) Motor
      const Te = this.calcTorqueMotor(dts, cmd);
      this.torqueMotor = Te;

      // 3) Semi-eixos: mola + amortecedor entre a saída do câmbio e as rodas motrizes.
      // Pisar/tirar o pé de repente torce os eixos e o carro dá um tranco e balança (2–5 Hz).
      const wRodas = 0.5 * (this.omegaRoda[0] + this.omegaRoda[1]);
      const Iout = c.inerciaCaixa * G * G + 0.05; // primário refletido + diferencial
      let Ts = 0;
      if (G !== 0) Ts = c.rigidezSemiEixo * this.torcao + c.amortecimentoSemiEixo * (this.omegaSaida - wRodas);

      // 4) Embreagem: torque que igualaria as rotações neste sub-passo, limitado à capacidade.
      let Tc = 0;
      if (G !== 0 && this.capacidadeEmbreagem > 0) {
        const num = this.omegaMotor - G * this.omegaSaida + dts * (Te / Ie + (G * Ts) / Iout);
        const den = dts * (1 / Ie + (G * G * eta) / Iout);
        const travar = num / den;
        const cap = this.capacidadeEmbreagem;
        Tc = Math.min(cap, Math.max(-cap, travar));
        if (Math.abs(travar) > cap) patinou = true;
      }
      somaEmbreagem += Tc;
      calor += Math.abs(Tc * (this.omegaMotor - G * this.omegaSaida)) * dts;

      // 5) Integra motor, saída do câmbio, semi-eixos e rodas
      this.omegaMotor += (dts * (Te - Tc)) / Ie;
      if (G !== 0) {
        this.omegaSaida += (dts * (Tc * G * eta - Ts)) / Iout;
        this.torcao += dts * (this.omegaSaida - wRodas);
      } else {
        // em ponto morto a saída gira com as rodas e os eixos destorcem
        this.omegaSaida = wRodas;
        this.torcao = 0;
      }
      somaSemiEixo += Ts;
      for (let i = 0; i < 4; i++) {
        // ABS: roda escorregando mais que ~15% na frenagem → alivia a pressão daquela roda;
        // quando ela volta a girar, devolve a pressão (ciclos de ~10 Hz, como o real).
        // Abaixo de ~6 km/h desliga (o carro para com as rodas travadas, como os reais).
        const vxi = rodas[i].vx + dvCarro;
        if (cfg.freio.abs && rodas[i].noChao && Math.abs(vxi) > 1.7 && torqueFreio[i] > 0) {
          const slip = (this.omegaRoda[i] * r - vxi) / Math.abs(vxi);
          if (slip * Math.sign(vxi) < -0.15) this.abs[i] = Math.max(0.15, this.abs[i] - 40 * dts);
          else this.abs[i] = Math.min(1, this.abs[i] + 12 * dts);
        } else this.abs[i] = 1;
        const tracao = i < 2 ? 0.5 * Ts : 0;
        let w = this.omegaRoda[i] + (dts * (tracao - f[i] * r)) / Iw;
        // Freio + rolagem como atrito seco: não pode inverter o giro.
        const rol = rodas[i].noChao ? p.resistenciaRolagem * rodas[i].fz * r : 0;
        const freioRoda = torqueFreio[i] * (i >= 2 && cmd.freioDeMao ? 1 : this.abs[i]);
        const dwFreio = (dts * (freioRoda + rol)) / Iw;
        if (Math.abs(w) <= dwFreio) {
          w = 0;
          this.travada[i] = freioRoda > 0;
        } else {
          w -= Math.sign(w) * dwFreio;
          this.travada[i] = false;
        }
        this.omegaRoda[i] = w;
        fxSoma[i] += f[i];
      }

      // 6) O carro acelera junto (acoplamento dentro do passo)
      dvCarro += ((f[0] + f[1] + f[2] + f[3]) / massa) * dts;

      // 7) Liga / apaga
      this.tempoDesdePegou += dts;
      const limiarApaga = this.tempoDesdePegou < 1.5 ? m.rpmPega * 0.7 : m.rpmApaga;
      if (this.ligado && this.omegaMotor < limiarApaga * RPM_PARA_RADS) {
        this.ligado = false;
        this.eventos.push('apagou');
      } else if (
        !this.ligado &&
        this.ignicao &&
        this.omegaMotor > (cmd.partida ? m.rpmPega : m.rpmTranco) * RPM_PARA_RADS
      ) {
        this.ligado = true;
        this.integralLenta = 0.15;
        this.tempoDesdePegou = 0;
        this.eventos.push('pegou');
      }
    }

    for (let i = 0; i < 4; i++) {
      this.fx[i] = fxSoma[i] / passos;
      this.fy[i] = fySoma[i] / passos;
      this.mz[i] = mzSoma[i] / passos;
    }
    this.temperaturaEmbreagem += calor / e.capacidadeTermica + ((TEMP_COFRE - this.temperaturaEmbreagem) * dt) / e.resfriamento;
    this.absAtuando = this.abs.some((a) => a < 0.99);
    this.torqueEmbreagem = somaEmbreagem / passos;
    this.torqueSemiEixo = somaSemiEixo / passos;
    this.patinando = patinou;
  }

  /** Teleporta / reinicia (respawn). */
  reiniciar(): void {
    this.omegaMotor = 0;
    this.ligado = false;
    this.ignicao = false;
    this.marchaEngatada = 0;
    this.omegaRoda.fill(0);
    this.omegaSaida = 0;
    this.torcao = 0;
    for (const pn of this.pneus) pn.reiniciar();
    this.fx.fill(0);
    this.fy.fill(0);
    this.mz.fill(0);
    this.temperaturaEmbreagem = TEMP_COFRE;
    this.vacuo = 1;
    this.freioAnterior = 0;
  }
}
