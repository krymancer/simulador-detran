/**
 * Acabamentos do chão que dependem do navegador (canvas): mapa de desgaste das faixas
 * e tufos de grama nos canteiros.
 */
import * as THREE from 'three';
import grade from './autoescola/grade.json';
import { ALTURA_CALCADA, alturaTerreno, METROS_POR_PX, px } from './autoescola';
import { AREAS_LIVRES_FERROVIA_PX } from './ferrovia';
import { FAIXAS } from './vias';

/** R = trilha dos pneus (duas por faixa), G = pingos de óleo no meio. Mesma UV da planta. */
export function texturaDesgaste(): THREE.CanvasTexture {
  const N = 1024;
  const c = document.createElement('canvas');
  c.width = N;
  c.height = Math.round((N * grade.alturaPx) / grade.larguraPx);
  const k = N / grade.larguraPx;
  const m = k / METROS_POR_PX; // px do canvas por metro
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.globalCompositeOperation = 'lighter';
  ctx.lineJoin = 'round';
  const traco = (desvio: number, larg: number, cor: string) => {
    ctx.lineWidth = larg * m;
    ctx.strokeStyle = cor;
    for (const f of FAIXAS) {
      const n = f.pontos.length;
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const a = f.pontos[f.fechada ? (i + n - 1) % n : Math.max(0, i - 1)];
        const b = f.pontos[f.fechada ? (i + 1) % n : Math.min(n - 1, i + 1)];
        const l = Math.hypot(b.x - a.x, b.z - a.z) || 1;
        const x = f.pontos[i].x + ((b.z - a.z) / l) * desvio;
        const z = f.pontos[i].z - ((b.x - a.x) / l) * desvio;
        const cx = (x / METROS_POR_PX + grade.larguraPx / 2) * k;
        const cy = (z / METROS_POR_PX + grade.alturaPx / 2) * k;
        if (i === 0) ctx.moveTo(cx, cy);
        else ctx.lineTo(cx, cy);
      }
      if (f.fechada) ctx.closePath();
      ctx.stroke();
    }
  };
  // várias larguras sobrepostas = borda esfumada
  for (const larg of [0.6, 0.45, 0.3, 0.16]) {
    traco(0.72, larg, 'rgb(48,0,0)');
    traco(-0.72, larg, 'rgb(48,0,0)');
    traco(0, larg * 1.1, 'rgb(0,48,0)');
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.NoColorSpace;
  t.anisotropy = 4;
  return t;
}

const DENSIDADE = 5; // tufos por m²
const FOLHAS = 5;

function geometriaTufo(): THREE.BufferGeometry {
  const pos: number[] = [], cor: number[] = [], nor: number[] = [];
  for (let i = 0; i < FOLHAS; i++) {
    const a = (i / FOLHAS) * Math.PI * 2 + i * 0.7;
    const r = 0.025 + 0.02 * ((i * 7) % 3);
    const h = 0.07 + 0.022 * ((i * 5) % 4);
    const tomba = 0.05 + 0.012 * i;
    const [cx, cz] = [Math.cos(a) * r, Math.sin(a) * r];
    const [lx, lz] = [-Math.sin(a) * 0.009, Math.cos(a) * 0.009];
    pos.push(cx - lx, -0.01, cz - lz, cx + lx, -0.01, cz + lz, cx + Math.cos(a) * tomba, h, cz + Math.sin(a) * tomba);
    // base escura (sombra entre as folhas), ponta clara
    cor.push(0.62, 0.62, 0.62, 0.62, 0.62, 0.62, 1.2, 1.2, 1.1);
    // normal quase para cima: o tufo pega a mesma luz do gramado
    for (let k = 0; k < 3; k++) nor.push(Math.cos(a) * 0.2, 0.96, Math.sin(a) * 0.2);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(cor, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  return g;
}

/** Tufos de grama nos canteiros (um InstancedMesh por quadra de 12 m, para o recorte de câmera funcionar). */
export function criarTufos(campos: HTMLImageElement | ImageBitmap): THREE.Group {
  const c = document.createElement('canvas');
  c.width = campos.width;
  c.height = campos.height;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(campos, 0, 0);
  const dados = ctx.getImageData(0, 0, c.width, c.height).data;
  const ex = c.width / grade.larguraPx, ey = c.height / grade.alturaPx;
  const gramado = (x: number, y: number) => {
    const i = (Math.floor(y * ey) * c.width + Math.floor(x * ex)) * 4;
    return dados[i + 2] > 235;
  };
  let s = 99;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const quadras = new Map<string, THREE.Matrix4[]>();
  const total = Math.round(grade.larguraPx * grade.alturaPx * METROS_POR_PX ** 2 * DENSIDADE);
  const q = new THREE.Quaternion(), Y = new THREE.Vector3(0, 1, 0);
  for (let i = 0; i < total; i++) {
    const x = 6 + rnd() * (grade.larguraPx - 12), y = 6 + rnd() * (grade.alturaPx - 12);
    const giro = rnd() * 6.28, esc = 0.7 + rnd() * 0.75;
    if (!gramado(x, y) || !gramado(x - 4, y) || !gramado(x + 4, y) || !gramado(x, y - 4) || !gramado(x, y + 4)) continue;
    if (AREAS_LIVRES_FERROVIA_PX.some((a) => x > a.x0 && x < a.x1 && y > a.y0 && y < a.y1)) continue;
    const p = px(x, y);
    p.y = ALTURA_CALCADA + alturaTerreno(p.x, p.z);
    const k = `${Math.floor(p.x / 12)},${Math.floor(p.z / 12)}`;
    let l = quadras.get(k);
    if (!l) quadras.set(k, (l = []));
    l.push(new THREE.Matrix4().compose(p, q.setFromAxisAngle(Y, giro), new THREE.Vector3(esc, esc * (0.8 + rnd() * 0.5), esc)));
  }
  const geo = geometriaTufo();
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, side: THREE.DoubleSide });
  mat.onBeforeCompile = (sh) => {
    // encolhe até sumir entre 16 e 30 m: de longe a textura do gramado já basta
    sh.vertexShader = sh.vertexShader.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
      transformed *= 1.0 - smoothstep( 16.0, 30.0, distance( instanceMatrix[ 3 ].xyz, cameraPosition ) );`,
    );
    sh.fragmentShader = sh.fragmentShader.replace(
      '#include <normal_fragment_begin>',
      '#include <normal_fragment_begin>\n  normal = normalize( vNormal );',
    );
  };
  mat.customProgramCacheKey = () => 'tufos';
  const grupo = new THREE.Group();
  grupo.name = 'tufos';
  const cor = new THREE.Color();
  for (const lista of quadras.values()) {
    const im = new THREE.InstancedMesh(geo, mat, lista.length);
    lista.forEach((mt, i) => {
      im.setMatrixAt(i, mt);
      const v = rnd();
      im.setColorAt(i, cor.setRGB(0.36 + v * 0.18, 0.5 + v * 0.1, 0.22 + v * 0.06, THREE.SRGBColorSpace));
    });
    im.receiveShadow = true;
    im.computeBoundingSphere();
    grupo.add(im);
  }
  return grupo;
}
