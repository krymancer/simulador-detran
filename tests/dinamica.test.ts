/**
 * Dinâmica fina: pneu (curva, círculo de atrito, relaxação), subir guia, comportamento no
 * limite, servo-freio e calor da embreagem.
 * Imprimir as medições: npx vitest run tests/dinamica.test.ts --silent=false
 */
import { beforeAll, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { MOBI } from '../src/sim/carConfig';
import { atritoMaximo, Pneu } from '../src/sim/pneu';
import { Comandos, COMANDOS_NEUTROS } from '../src/sim/powertrain';
import { HZ_FISICA, iniciarRapier, Simulacao } from '../src/sim/simulation';
import { rugosidade } from '../src/sim/piso';
import { lerMapa } from '../src/world/parser';

const DT = 0.001;
const FZ = (MOBI.massa * 9.81) / 4;

/** Força estabilizada com a roda a `vx` m/s, slip longitudinal `slip` e ângulo de deriva `graus`. */
function regime(slip: number, graus: number, fz = FZ, vx = 15): Pneu {
  const p = new Pneu(MOBI);
  for (let i = 0; i < 2000; i++) p.passo(DT, vx * (1 + slip), vx, vx * Math.tan((graus * Math.PI) / 180), fz);
  return p;
}

function pista(guia = false): Simulacao {
  const raiz = new THREE.Group();
  const chao = new THREE.Mesh(new THREE.BoxGeometry(2000, 1, 2000));
  chao.name = 'COL_chao';
  chao.position.y = -0.5;
  raiz.add(chao);
  if (guia) {
    const g = new THREE.Mesh(new THREE.BoxGeometry(200, 1, 50));
    g.name = 'COL_calcada_1';
    g.position.set(0, -0.35, 30); // guia de 15 cm em z = 5
    raiz.add(g);
  }
  const spawn = new THREE.Object3D();
  spawn.name = 'SPAWN_CARRO';
  spawn.rotation.y = Math.PI;
  raiz.add(spawn);
  return new Simulacao(lerMapa(raiz), MOBI);
}
const passo = (s: Simulacao, c: Partial<Comandos>) => s.passo({ ...COMANDOS_NEUTROS, freioDeMao: false, ...c });
const seg = (t: number) => Math.round(t * HZ_FISICA);
function embalar(s: Simulacao, kmh: number): void {
  for (let i = 0; i < seg(1.5); i++) passo(s, { freioDeMao: true });
  const v = kmh / 3.6;
  s.carro.corpo.setLinvel({ x: 0, y: 0, z: v }, true);
  s.carro.trem.omegaRoda.fill(v / MOBI.roda.raio);
}
const graus = (r: number) => (r * 180) / Math.PI;
function guinada(s: Simulacao): number {
  const q = s.carro.corpo.rotation();
  const f = new THREE.Vector3(0, 0, 1).applyQuaternion(new THREE.Quaternion(q.x, q.y, q.z, q.w));
  return graus(Math.atan2(f.x, f.z));
}

beforeAll(async () => { await iniciarRapier(); });

describe('pneu', () => {
  it('curva lateral: linear no começo, pico entre 6° e 12°, cai um pouco depois', () => {
    const f = [0, 1, 2, 4, 6, 8, 10, 12, 20, 45, 90].map((a) => [a, -regime(0, Math.min(a, 89.5), FZ, a > 45 ? 1 : 15).fy / FZ] as const);
    console.log('Fy/Fz por deriva: ' + f.map(([a, x]) => `${a}° ${x.toFixed(2)}`).join(' · '));
    const pico = f.reduce((m, x) => (x[1] > m[1] ? x : m));
    expect(pico[0]).toBeGreaterThanOrEqual(6);
    expect(pico[0]).toBeLessThanOrEqual(12);
    expect(f[2][1] / f[1][1]).toBeGreaterThan(1.85); // ainda quase linear em 2°
    expect(f[9][1]).toBeLessThan(pico[1] * 0.9);
  });

  it('freando e virando ao mesmo tempo, a soma não passa do círculo de atrito', () => {
    const D = atritoMaximo(MOBI, FZ);
    const soCurva = Math.abs(regime(0, 5).fy);
    for (const slip of [-0.03, -0.06, -0.1, -0.3, -1]) {
      const p = regime(slip, 5);
      expect(Math.hypot(p.fx, p.fy)).toBeLessThanOrEqual(D * 1.001);
      expect(Math.abs(p.fy)).toBeLessThan(soCurva);
      expect(p.fx).toBeLessThan(0);
    }
    // travada: quase nada de lateral (perde a direção)
    expect(Math.abs(regime(-1, 5).fy)).toBeLessThan(soCurva * 0.25);
  });

  it('a força lateral leva ~um comprimento de relaxação para aparecer', () => {
    const fim = Math.abs(regime(0, 2).fy);
    const p = new Pneu(MOBI);
    let rodou = 0;
    while (Math.abs(p.fy) < fim * 0.63) { p.passo(DT, 10, 10, 10 * Math.tan(2 * Math.PI / 180), FZ); rodou += 10 * DT; }
    expect(rodou).toBeGreaterThan(0.2);
    expect(rodou).toBeLessThan(0.7);
  });

  it('parado, segura como uma mola: não escorre com carga constante', () => {
    const p = new Pneu(MOBI);
    // empurra 1 mm e segura
    for (let i = 0; i < 100; i++) p.passo(DT, 0, -0.01, 0, FZ);
    const f0 = p.fx;
    for (let i = 0; i < 20000; i++) p.passo(DT, 0, 0, 0, FZ);
    expect(p.fx).toBeGreaterThan(100);
    expect(Math.abs(p.fx - f0)).toBeLessThan(f0 * 0.2 + 30);
  });

  it('volante fica leve no limite: o rastro some quando o pneu satura', () => {
    expect(Math.abs(regime(0, 3).mz)).toBeGreaterThan(Math.abs(regime(0, 12).mz) * 3);
  });
});

describe('guia de 15 cm', () => {
  const bater = (kmh: number) => {
    const s = pista(true);
    embalar(s, kmh);
    let ay = 0, vyAnt = 0, az = 0, vzAnt = kmh / 3.6;
    for (let i = 0; i < seg(3); i++) {
      passo(s, {});
      const v = s.carro.corpo.linvel();
      ay = Math.max(ay, (Math.abs(v.y - vyAnt) * HZ_FISICA) / 9.81);
      az = Math.max(az, (Math.abs(v.z - vzAnt) * HZ_FISICA) / 9.81);
      vyAnt = v.y; vzAnt = v.z;
    }
    const z = s.carro.corpo.translation().z;
    console.log(`guia a ${kmh} km/h: z final ${z.toFixed(1)} m, pico vertical ${ay.toFixed(1)} g, para trás ${az.toFixed(1)} g`);
    return { z, ay, az };
  };
  it('devagar e sem acelerar, a guia segura o carro; embalado, ele sobe com pancada finita', () => {
    const lento = bater(4);
    expect(lento.z).toBeLessThan(5); // o eixo dianteiro (0,9 m à frente do CG) não subiu e ficou
    const rapido = bater(20);
    expect(rapido.z).toBeGreaterThan(8);
    expect(rapido.ay).toBeLessThan(5);
    expect(rapido.az).toBeLessThan(5);
  });

  it('em 1ª, com o pé no acelerador, sobe a guia devagar', () => {
    const s = pista(true);
    for (let i = 0; i < seg(1); i++) passo(s, { partida: true, embreagem: 1 });
    for (let i = 0; i < seg(1); i++) passo(s, { marcha: 1, embreagem: 1 });
    let zMax = 0;
    for (let i = 0; i < seg(9) && zMax < 9; i++) {
      const t = i / HZ_FISICA;
      passo(s, { marcha: 1, embreagem: Math.max(0, 0.65 - t * 0.2), acelerador: 0.45 });
      zMax = Math.max(zMax, s.carro.corpo.translation().z);
    }
    expect(s.carro.trem.ligado).toBe(true);
    expect(zMax).toBeGreaterThan(8);
  });
});

describe('comportamento na curva', () => {
  it('sai de frente (subesterçante) e no limite a dianteira escapa antes', () => {
    // 60 km/h, volante aumentando devagar
    const s = pista();
    embalar(s, 60);
    const L = MOBI.eixoDianteiroZ - MOBI.eixoTraseiroZ;
    const pontos: { d: number; g: number; v: number }[] = [];
    let gMax = 0, usoF = 0, usoT = 0;
    for (let i = 0; i < seg(14); i++) {
      const t = i / HZ_FISICA;
      const vol = Math.min(0.5, t * 0.036);
      const v = s.carro.velocidadeLongitudinal();
      passo(s, { volante: vol, embreagem: 1 });
      // mantém a velocidade (empurra pelo CG)
      const lv = s.carro.corpo.linvel();
      const k = 16.67 / Math.max(1, Math.hypot(lv.x, lv.z));
      s.carro.corpo.setLinvel({ x: lv.x * k, y: lv.y, z: lv.z * k }, true);
      const g = (Math.abs(s.carro.corpo.angvel().y) * v) / 9.81;
      if (g > gMax) {
        gMax = g;
        usoF = Math.max(s.carro.rodas[0].uso, s.carro.rodas[1].uso);
        usoT = Math.max(s.carro.rodas[2].uso, s.carro.rodas[3].uso);
      }
      pontos.push({ d: vol * MOBI.direcao.anguloMaxRoda, g, v });
    }
    const em = (g: number) => pontos.find((p) => p.g >= g)!;
    const extra = (g: number) => { const p = em(g); return graus(p.d - (L * p.g * 9.81) / (p.v * p.v)); };
    const K = (extra(0.4) - extra(0.1)) / 0.3;
    console.log(`subesterço ${K.toFixed(1)} °/g · lateral máx ${gMax.toFixed(2)} g · uso no limite: frente ${usoF.toFixed(2)}, trás ${usoT.toFixed(2)}`);
    expect(K).toBeGreaterThan(1); // hatch de tração dianteira: ~2–5 °/g na roda
    expect(K).toBeLessThan(6);
    expect(gMax).toBeGreaterThan(0.75);
    expect(gMax).toBeLessThan(0.95);
    expect(usoF).toBeGreaterThanOrEqual(usoT);
  });

  it('freio de mão puxado no meio da curva solta a traseira; sem ele, não roda', () => {
    const rodar = (mao: boolean) => {
      const s = pista();
      embalar(s, 45);
      for (let i = 0; i < seg(3); i++) passo(s, { volante: 0.35, embreagem: 1, freioDeMao: mao && i > seg(0.7) });
      const q = s.carro.corpo.rotation(), lv = s.carro.corpo.linvel();
      const l = new THREE.Vector3(lv.x, 0, lv.z).applyQuaternion(new THREE.Quaternion(q.x, q.y, q.z, q.w).invert());
      return { ang: Math.abs(guinada(s)), deriva: Math.abs(graus(Math.atan2(l.x, l.z))) };
    };
    const com = rodar(true), sem = rodar(false);
    console.log(`deriva após 3 s: sem freio de mão ${sem.deriva.toFixed(0)}°, com ${com.deriva.toFixed(0)}°`);
    expect(sem.deriva).toBeLessThan(8);
    expect(com.deriva).toBeGreaterThan(20);
  });

  it('volta para a reta sem ficar serpenteando depois de um golpe de volante a 80 km/h', () => {
    const s = pista();
    embalar(s, 80);
    for (let i = 0; i < seg(0.4); i++) passo(s, { volante: 0.12, embreagem: 1 });
    for (let i = 0; i < seg(2); i++) passo(s, { embreagem: 1 });
    expect(Math.abs(s.carro.corpo.angvel().y)).toBeLessThan(0.02);
  });
});

describe('servo-freio e embreagem', () => {
  it('motor apagado: as primeiras pisadas têm assistência, depois o pedal endurece', () => {
    const parar = (pisadas: number) => {
      const s = pista();
      for (let i = 0; i < seg(0.2); i++) passo(s, {});
      for (let k = 0; k < pisadas; k++) { for (let i = 0; i < seg(0.2); i++) passo(s, { freio: 1 }); for (let i = 0; i < seg(0.2); i++) passo(s, {}); }
      const v = 40 / 3.6;
      s.carro.corpo.setLinvel({ x: 0, y: 0, z: v }, true);
      s.carro.trem.omegaRoda.fill(v / MOBI.roda.raio);
      const z0 = s.carro.corpo.translation().z;
      for (let i = 0; i < seg(10) && s.carro.velocidade() > 0.05; i++) passo(s, { freio: 1 });
      return s.carro.corpo.translation().z - z0;
    };
    const com = parar(0), sem = parar(4);
    console.log(`40–0 com motor apagado: 1ª pisada ${com.toFixed(1)} m, depois de 4 pisadas ${sem.toFixed(1)} m`);
    expect(com).toBeLessThan(11);
    expect(sem).toBeGreaterThan(com * 1.5);
  });

  it('segurar o carro na embreagem esquenta; uma arrancada normal quase não', () => {
    const s = pista();
    for (let i = 0; i < seg(1); i++) passo(s, { partida: true, embreagem: 1 });
    for (let i = 0; i < seg(1); i++) passo(s, { marcha: 1, embreagem: 1 });
    const t0 = s.carro.trem.temperaturaEmbreagem;
    for (let i = 0; i < seg(4); i++) passo(s, { marcha: 1, embreagem: Math.max(0, 0.65 - (i / HZ_FISICA) * 0.2), acelerador: 0.2 });
    const normal = s.carro.trem.temperaturaEmbreagem - t0;
    // freio de mão puxado, acelerando no meio da embreagem
    const s2 = pista();
    for (let i = 0; i < seg(1); i++) passo(s2, { partida: true, embreagem: 1, freioDeMao: true });
    for (let i = 0; i < seg(1); i++) passo(s2, { marcha: 1, embreagem: 1, freioDeMao: true });
    for (let i = 0; i < seg(20); i++) passo(s2, { marcha: 1, embreagem: 0.5, acelerador: 0.5, freio: 1 });
    const abuso = s2.carro.trem.temperaturaEmbreagem - t0;
    console.log(`embreagem: arrancada normal +${normal.toFixed(0)} °C, 20 s patinando +${abuso.toFixed(0)} °C`);
    expect(normal).toBeLessThan(30);
    expect(abuso).toBeGreaterThan(100);
  });
});

describe('piso', () => {
  it('irregularidade de rua boa: poucos milímetros', () => {
    let s2 = 0;
    for (let i = 0; i < 20000; i++) s2 += rugosidade(i * 0.05, i * 0.013) ** 2;
    const rms = Math.sqrt(s2 / 20000);
    expect(rms).toBeGreaterThan(0.001);
    expect(rms).toBeLessThan(0.004);
  });
  it('a 60 km/h em linha reta a carroceria balança pouco (conforto) mas não fica imóvel', () => {
    const s = pista();
    embalar(s, 60);
    let soma = 0, n = 0, ant = 0;
    for (let i = 0; i < seg(5); i++) {
      passo(s, { embreagem: 1 });
      const vy = s.carro.corpo.linvel().y;
      if (i > seg(1)) { soma += ((vy - ant) * HZ_FISICA) ** 2; n++; }
      ant = vy;
    }
    const rms = Math.sqrt(soma / n);
    console.log(`aceleração vertical da carroceria a 60 km/h: ${rms.toFixed(2)} m/s² rms`);
    expect(rms).toBeGreaterThan(0.1);
    expect(rms).toBeLessThan(1);
  });
});
