import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CarConfig } from './carConfig';
import { atritoMaximo } from './pneu';
import { rugosidade } from './piso';
import { Comandos, EntradaRoda, TremDeForca } from './powertrain';

export interface EstadoRoda {
  /** Posição de montagem no referencial do carro. */
  montagem: THREE.Vector3;
  dianteira: boolean;
  esquerda: boolean;
  noChao: boolean;
  comprimento: number;      // montagem → centro da roda
  /** Velocidade do cubo da roda no eixo da suspensão (m/s, + = subindo). A roda tem massa própria. */
  velCubo: number;
  /** Carga no contato com o chão (N). */
  fz: number;
  fy: number;
  vx: number;
  vy: number;
  anguloEsterco: number;    // rad, positivo = esquerda
  rotacao: number;          // ângulo acumulado (visual)
  colisorChao: number | null; // handle do colisor tocado
  pontoContato: THREE.Vector3;
  compressao: number;
  /** Parte da força do pneu no eixo da suspensão (só aparece subindo uma quina). */
  forcaVertical: number;
  /** Atrito máximo disponível (N), já com a sensibilidade à carga. */
  D: number;
  /** Fração da aderência em uso (0 = folgado, 1 = no limite / deslizando). */
  uso: number;
}

const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _cima = new THREE.Vector3();
const _frente = new THREE.Vector3();
const _normal = new THREE.Vector3();
const _quina = new THREE.Vector3();
const _cubo = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _forca = new THREE.Vector3();
const _sonda = new THREE.Vector3();
/** O chão é sempre corpo fixo: nem testa cones, balizas e carros. */
const FIXOS = RAPIER.QueryFilterFlags.EXCLUDE_DYNAMIC | RAPIER.QueryFilterFlags.EXCLUDE_KINEMATIC;

/** Distância (fração do raio) à frente e atrás do cubo onde a roda procura degraus. */
const AMOSTRA = 0.96;
/** Numa quina só um pedaço do pneu amassa (e as buchas cedem): bem mais mole que no plano. */
const RIGIDEZ_QUINA = 0.4;
const SUBPASSOS_RODA = 5;

/**
 * Carro sobre um corpo rígido Rapier. Suspensão, rodas (com massa própria e pneu elástico),
 * pneus e trem de força são calculados por nós; o Rapier só integra o chassi e resolve colisões.
 *
 * Cada roda acha o chão com um raio e procura quinas (guia, degrau) à frente e atrás: a quina
 * empurra o pneu na direção do cubo. Por isso subir a guia devagar é um esforço (o carro para
 * se não acelerar) e rápido é uma pancada.
 */
export class Veiculo {
  readonly cfg: CarConfig;
  readonly corpo: RAPIER.RigidBody;
  readonly colisor: RAPIER.Collider;
  readonly trem: TremDeForca;
  readonly rodas: EstadoRoda[];
  private readonly mundo: RAPIER.World;

  /** Ângulo do volante do carro (rad), positivo = direita. */
  anguloVolante = 0;
  /** Torque autoalinhante somado das rodas dianteiras (N·m) — base do force feedback. */
  torqueAutoalinhante = 0;

  /** Raio do pneu sem carga [dianteiro, traseiro] e comprimento da suspensão parado. */
  private readonly raioLivre: [number, number];
  private readonly compEstatico: [number, number];
  private readonly raio = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });

  /** Quais colisores a roda pode “pisar” (o chão do mapa; não cones nem postes). */
  private readonly chao: ((c: RAPIER.Collider) => boolean) | undefined;

  constructor(mundo: RAPIER.World, cfg: CarConfig, chao?: (c: RAPIER.Collider) => boolean) {
    this.mundo = mundo;
    this.chao = chao;
    this.cfg = cfg;
    this.trem = new TremDeForca(cfg);

    const desc = RAPIER.RigidBodyDesc.dynamic().setCanSleep(false).setCcdEnabled(true);
    this.corpo = mundo.createRigidBody(desc);

    const cb = cfg.carroceria;
    const cdesc = RAPIER.ColliderDesc.cuboid(cb.meiaLargura, cb.meiaAltura, cb.meiaComprimento)
      .setTranslation(cb.centro[0], cb.centro[1], cb.centro[2])
      .setFriction(0.4)
      .setRestitution(0.05)
      .setMassProperties(
        cfg.massa,
        // Centro de massa é relativo ao colisor (que está deslocado): volta para a origem do corpo.
        { x: -cb.centro[0], y: -cb.centro[1], z: -cb.centro[2] },
        { x: cfg.inercia[0], y: cfg.inercia[1], z: cfg.inercia[2] },
        { x: 0, y: 0, z: 0, w: 1 },
      );
    this.colisor = mundo.createCollider(cdesc, this.corpo);

    // Montagens: altura tal que, parado, a roda fique encostada no chão.
    const r = cfg.roda.raio;
    const yRoda = r - cfg.alturaCG;
    const s = cfg.suspensao;
    const pesoF = (cfg.massa * 9.81 * -cfg.eixoTraseiroZ) / (cfg.eixoDianteiroZ - cfg.eixoTraseiroZ) / 2;
    const pesoT = (cfg.massa * 9.81 * cfg.eixoDianteiroZ) / (cfg.eixoDianteiroZ - cfg.eixoTraseiroZ) / 2;
    const pesoCubo = cfg.roda.massa * 9.81;
    const compF = s.cursoMax - (pesoF - pesoCubo) / s.molaDianteira;
    const compT = s.cursoMax - (pesoT - pesoCubo) / s.molaTraseira;
    // `raio` é com o carro em cima; sem carga o pneu é maior
    this.raioLivre = [pesoF, pesoT].map((w) => r + w / cfg.roda.rigidezRadial) as [number, number];
    this.compEstatico = [compF, compT];

    const mk = (dianteira: boolean, esquerda: boolean): EstadoRoda => {
      const x = (esquerda ? 0.5 : -0.5) * (dianteira ? cfg.bitolaDianteira : cfg.bitolaTraseira);
      const z = dianteira ? cfg.eixoDianteiroZ : cfg.eixoTraseiroZ;
      const y = yRoda + (dianteira ? compF : compT);
      return {
        montagem: new THREE.Vector3(x, y, z),
        dianteira,
        esquerda,
        noChao: false,
        comprimento: dianteira ? compF : compT,
        velCubo: 0,
        fz: 0, fy: 0, vx: 0, vy: 0,
        anguloEsterco: 0,
        rotacao: 0,
        colisorChao: null,
        pontoContato: new THREE.Vector3(),
        compressao: 0,
        forcaVertical: 0,
        D: 0,
        uso: 0,
      };
    };
    this.rodas = [mk(true, true), mk(true, false), mk(false, true), mk(false, false)];
  }

  posicionar(pos: THREE.Vector3, yaw: number): void {
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
    this.corpo.setTranslation({ x: pos.x, y: pos.y + this.cfg.alturaCG + 0.02, z: pos.z }, true);
    this.corpo.setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }, true);
    this.corpo.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.corpo.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.corpo.resetForces(true);
    this.corpo.resetTorques(true);
    this.trem.reiniciar();
    for (const rd of this.rodas) {
      rd.comprimento = this.compEstatico[rd.dianteira ? 0 : 1];
      rd.velCubo = 0;
      rd.fy = 0;
    }
  }

  /** Velocidade do carro na direção da frente (m/s). */
  velocidadeLongitudinal(): number {
    const lv = this.corpo.linvel();
    const r = this.corpo.rotation();
    _q.set(r.x, r.y, r.z, r.w);
    _frente.set(0, 0, 1).applyQuaternion(_q);
    return lv.x * _frente.x + lv.y * _frente.y + lv.z * _frente.z;
  }

  velocidade(): number {
    const lv = this.corpo.linvel();
    return Math.hypot(lv.x, lv.y, lv.z);
  }

  passo(dt: number, cmd: Comandos, subpassos = 5): void {
    const cfg = this.cfg;
    const corpo = this.corpo;
    const s = cfg.suspensao;
    const p = cfg.pneu;
    const r = cfg.roda.raio;

    corpo.resetForces(true);
    corpo.resetTorques(true);
    const t = corpo.translation();
    const rot = corpo.rotation();
    _q.set(rot.x, rot.y, rot.z, rot.w);
    _cima.set(0, 1, 0).applyQuaternion(_q);
    const origem = new THREE.Vector3(t.x, t.y, t.z);

    // Direção: volante do carro ±(voltas/2)·360°, Ackermann nas rodas.
    const meioCurso = cfg.direcao.voltasBatenteABatente * Math.PI;
    this.anguloVolante = cmd.volante * meioCurso;
    // Buchas e caixa de direção cedem: a força lateral do eixo abre um pouco a curva.
    const cede = cfg.direcao.complacencia * (this.rodas[0].fy + this.rodas[1].fy);
    const delta = (-cmd.volante) * cfg.direcao.anguloMaxRoda - cede; // positivo = esquerda
    const L = cfg.eixoDianteiroZ - cfg.eixoTraseiroZ;
    let dEsq = delta;
    let dDir = delta;
    if (Math.abs(delta) > 1e-4) {
      const R = L / Math.tan(Math.abs(delta));
      const meia = cfg.bitolaDianteira / 2;
      const interna = Math.atan(L / (R - meia));
      const externa = Math.atan(L / (R + meia));
      const sinal = Math.sign(delta);
      if (delta > 0) { dEsq = sinal * interna; dDir = sinal * externa; }
      else { dEsq = sinal * externa; dDir = sinal * interna; }
    }
    this.rodas[0].anguloEsterco = dEsq;
    this.rodas[1].anguloEsterco = dDir;

    const entradas: EntradaRoda[] = [];
    const frentes: THREE.Vector3[] = [];
    const lados: THREE.Vector3[] = [];

    // 1) Suspensão, roda e contato com o chão
    for (const rd of this.rodas) {
      const eixo = rd.dianteira ? 0 : 1;
      const r0 = this.raioLivre[eixo];
      const montagem = rd.montagem.clone().applyQuaternion(_q).add(origem);
      const vm = corpo.velocityAtPoint(montagem);
      const velMontagem = vm.x * _cima.x + vm.y * _cima.y + vm.z * _cima.z;
      _frente.set(Math.sin(rd.anguloEsterco), 0, Math.cos(rd.anguloEsterco)).applyQuaternion(_q);

      const alcance = s.cursoMax + r0 + 0.1;
      const centro = this.lancar(montagem, alcance);
      const n = new THREE.Vector3(0, 1, 0);
      let distChao = Infinity;
      if (centro) {
        n.set(centro.normal.x, centro.normal.y, centro.normal.z);
        distChao = centro.timeOfImpact - rugosidade(montagem.x, montagem.z);
      }
      const temQuina = this.acharQuina(montagem, _frente, r0, alcance, distChao, n);
      const cosN = Math.max(0.2, n.dot(_cima));
      const velChao = vm.x * n.x + vm.y * n.y + vm.z * n.z; // montagem se afastando do chão

      const k = rd.dianteira ? s.molaDianteira : s.molaTraseira;
      const c = rd.dianteira ? s.amortecedorDianteiro : s.amortecedorTraseiro;
      const kBarra = rd.dianteira ? s.barraDianteira : s.barraTraseira;
      const oposta = this.rodas[this.rodas.indexOf(rd) ^ 1];
      const mCubo = cfg.roda.massa;
      const h = dt / SUBPASSOS_RODA;
      // Tração subindo uma quina também levanta o cubo (força do passo anterior).
      const subida = rd.noChao ? rd.forcaVertical : 0;

      let fSusp = 0, fChao = 0, fQuina = 0;
      let andou = 0; // quanto a montagem se moveu para longe do chão dentro do passo
      const somaDir = new THREE.Vector3();
      for (let j = 0; j < SUBPASSOS_RODA; j++) {
        const velMola = velMontagem - rd.velCubo; // + = estendendo
        // chão plano debaixo da roda
        let ft = 0;
        if (centro) {
          const pen = r0 - ((distChao - rd.comprimento) * cosN + andou);
          if (pen > 0) ft = Math.max(0, cfg.roda.rigidezRadial * pen + cfg.roda.amortecimentoRadial * (velMola * cosN - velChao));
        }
        // quina: a força aponta da quina para o cubo
        let fq = 0;
        if (temQuina) {
          _cubo.copy(montagem).addScaledVector(_cima, -rd.comprimento);
          _dir.subVectors(_cubo, _quina);
          const d = _dir.length();
          if (d < r0 && d > 1e-3) {
            _dir.divideScalar(d);
            const v = vm.x * _dir.x + vm.y * _dir.y + vm.z * _dir.z + (rd.velCubo - velMontagem) * _dir.dot(_cima);
            fq = Math.max(0, RIGIDEZ_QUINA * cfg.roda.rigidezRadial * (r0 - d) - cfg.roda.amortecimentoRadial * v);
            somaDir.addScaledVector(_dir, fq / SUBPASSOS_RODA);
          }
        }
        // mola, amortecedor (mais duro estendendo), barra estabilizadora e batente
        const comp = s.cursoMax - rd.comprimento;
        const fator = velMola < 0 ? s.fatorCompressao : 2 - s.fatorCompressao;
        let fs = k * comp - c * fator * velMola + kBarra * (oposta.comprimento - rd.comprimento);
        if (rd.comprimento < s.batenteCurso) fs += s.batenteRigidez * (s.batenteCurso - rd.comprimento);

        const fv = ft * cosN + fq * (fq > 0 ? _dir.dot(_cima) : 0) + subida;
        rd.velCubo += h * ((fv - fs) / mCubo - 9.81 * _cima.y);
        rd.comprimento += h * (velMontagem - rd.velCubo);
        andou += h * velChao;
        if (rd.comprimento > s.cursoMax) {
          // fim do curso: a roda fica pendurada
          rd.comprimento = s.cursoMax;
          rd.velCubo = Math.max(rd.velCubo, velMontagem);
        }
        fSusp += fs / SUBPASSOS_RODA;
        fChao += ft / SUBPASSOS_RODA;
        fQuina += fq / SUBPASSOS_RODA;
      }
      rd.compressao = s.cursoMax - rd.comprimento;

      // O chassi recebe a força da suspensão. A massa das rodas já está na massa do corpo, então
      // o peso delas volta por aqui (parado, a soma dá exatamente o peso do carro).
      _forca.copy(_cima).multiplyScalar(fSusp + mCubo * 9.81 * _cima.y);
      // O que o chão e a quina empurram fora do eixo da suspensão passa pelos braços.
      const total = somaDir.clone().addScaledVector(n, fChao);
      _cubo.copy(montagem).addScaledVector(_cima, -rd.comprimento);
      _forca.add(total).addScaledVector(_cima, -total.dot(_cima));
      this.empurrar(_forca, _cubo);

      const fz = total.length();
      rd.noChao = fz > 1;
      rd.fz = fz;
      const fwd = new THREE.Vector3();
      const side = new THREE.Vector3();
      frentes.push(fwd);
      lados.push(side);
      if (!rd.noChao) {
        rd.fy = rd.D = rd.uso = rd.forcaVertical = 0;
        rd.colisorChao = null;
        entradas.push({ noChao: false, vx: 0, vy: 0, fz: 0 });
        continue;
      }
      if (centro) rd.colisorChao = centro.collider.handle;
      rd.pontoContato.copy(montagem).addScaledVector(_cima, -(centro ? distChao : rd.comprimento + r));
      if (fQuina > 0) rd.pontoContato.lerp(_quina, fQuina / (fQuina + fChao));

      // Base da roda no plano do contato (inclinado, se estiver subindo uma quina)
      _normal.copy(total).divideScalar(fz);
      fwd.copy(_frente).addScaledVector(_normal, -_frente.dot(_normal)).normalize();
      side.crossVectors(_normal, fwd).normalize(); // aponta para a esquerda
      const vp = corpo.velocityAtPoint(rd.pontoContato);
      _v.set(vp.x, vp.y, vp.z).addScaledVector(_cima, rd.velCubo - velMontagem);
      rd.vx = _v.dot(fwd);
      rd.vy = _v.dot(side);
      rd.D = atritoMaximo(cfg, fz);
      entradas.push({ noChao: true, vx: rd.vx, vy: rd.vy, fz });
    }

    // 2) Trem de força + pneus (sub-passos)
    this.trem.passo(dt / subpassos, subpassos, cmd, entradas, cfg.massa);

    // 3) Aplica as forças dos pneus no chassi
    this.torqueAutoalinhante = 0;
    for (let i = 0; i < 4; i++) {
      const rd = this.rodas[i];
      rd.rotacao += this.trem.omegaRoda[i] * dt;
      if (!rd.noChao) continue;
      rd.fy = this.trem.fy[i];
      rd.uso = this.trem.pneus[i].uso;
      const F = new THREE.Vector3().addScaledVector(frentes[i], this.trem.fx[i]).addScaledVector(lados[i], rd.fy);
      // a parte no eixo da suspensão levanta a roda, não o chassi
      rd.forcaVertical = F.dot(_cima);
      F.addScaledVector(_cima, -rd.forcaVertical);
      // Forças do pneu no centro de rolagem do eixo (a geometria da suspensão “levanta” o ponto
      // onde a força lateral atua no chassi).
      const hRC = rd.dianteira ? s.centroRolagemDianteiro : s.centroRolagemTraseiro;
      this.empurrar(F, _cubo.copy(rd.pontoContato).addScaledVector(_cima, hRC));
      const mz = this.trem.mz[i];
      corpo.addTorque({ x: _cima.x * mz, y: _cima.y * mz, z: _cima.z * mz }, true);
      // no volante soma o rastro mecânico (caster), que continua mesmo com o pneu no limite
      if (rd.dianteira) this.torqueAutoalinhante += this.trem.mz[i] - rd.fy * p.rastro * 0.5;
    }

    // 4) Arrasto aerodinâmico
    const lv = corpo.linvel();
    const vel = Math.hypot(lv.x, lv.y, lv.z);
    if (vel > 0.1) {
      const k = 0.5 * 1.2 * cfg.aero.cdA * vel;
      corpo.addForce({ x: -lv.x * k, y: -lv.y * k, z: -lv.z * k }, true);
    }
  }

  /**
   * Força (não impulso) para o próximo passo do Rapier: ele divide o passo em sub-passos, e a
   * gravidade entra aos poucos. Um impulso no começo do passo deixaria a velocidade lida com um
   * erro de ~2 cm/s para baixo, que numa ladeira vira escorregamento.
   */
  private empurrar(f: THREE.Vector3, ponto: THREE.Vector3): void {
    this.corpo.addForceAtPoint({ x: f.x, y: f.y, z: f.z }, { x: ponto.x, y: ponto.y, z: ponto.z }, true);
  }

  /** Raio para baixo (eixo da suspensão) a partir de `o`. */
  private lancar(o: THREE.Vector3, alcance: number): RAPIER.RayColliderIntersection | null {
    this.apontar(o);
    return this.mundo.castRayAndGetNormal(this.raio, alcance, true, FIXOS, undefined, undefined, undefined, this.chao);
  }

  private apontar(o: THREE.Vector3): void {
    const { origin, dir } = this.raio;
    origin.x = o.x; origin.y = o.y; origin.z = o.z;
    dir.x = -_cima.x; dir.y = -_cima.y; dir.z = -_cima.z;
  }

  /**
   * Procura um degrau acima do chão da roda, à frente e atrás, e põe em `_quina` a quina mais
   * perto do cubo. `dist`/`n`: chão no centro da roda.
   */
  private acharQuina(montagem: THREE.Vector3, frente: THREE.Vector3, r0: number, alcance: number, dist: number, n: THREE.Vector3): boolean {
    let achou = false;
    let maisPerto = Infinity;
    // altura do chão da roda a `d` metros do centro, seguindo a inclinação dele
    const inclina = n.dot(frente) / Math.max(0.2, n.dot(_cima));
    const alto = (d: number): number | null => {
      _sonda.copy(montagem).addScaledVector(frente, d);
      this.apontar(_sonda);
      const hit = this.mundo.castRay(this.raio, alcance, true, FIXOS, undefined, undefined, undefined, this.chao);
      if (!hit) return null;
      const esperado = Number.isFinite(dist) ? dist + inclina * d : alcance;
      return hit.timeOfImpact < esperado - 0.015 ? hit.timeOfImpact : null;
    };
    for (const lado of [1, -1]) {
      let dentro = 0;
      let fora = lado * AMOSTRA * r0;
      let t = alto(fora);
      if (t === null) continue;
      // acha a quina entre o centro (baixo) e a ponta (alta): erro < 5 mm
      for (let i = 0; i < 6; i++) {
        const meio = (dentro + fora) / 2;
        const tm = alto(meio);
        if (tm === null) dentro = meio;
        else { fora = meio; t = tm; }
      }
      if (Math.abs(fora) < maisPerto) {
        maisPerto = Math.abs(fora);
        _quina.copy(montagem).addScaledVector(frente, fora).addScaledVector(_cima, -t);
        achou = true;
      }
    }
    return achou;
  }
}
