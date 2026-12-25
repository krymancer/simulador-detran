import * as THREE from 'three';

/**
 * Reflexo da cena de verdade (céu, prédios, árvores) para a pintura, os vidros e os cromados:
 * uma foto em cubo tirada num ponto da pista, refeita quando o horário muda.
 */
export function capturarReflexo(renderer: THREE.WebGLRenderer, cena: THREE.Scene, ponto: THREE.Vector3, esconder: THREE.Object3D[]): THREE.Texture {
  const rt = new THREE.WebGLCubeRenderTarget(256, { type: THREE.HalfFloatType });
  const cubo = new THREE.CubeCamera(0.3, 700, rt);
  cubo.position.copy(ponto);
  const visiveis = esconder.map((o) => o.visible);
  esconder.forEach((o) => { o.visible = false; });
  cubo.update(renderer, cena);
  esconder.forEach((o, i) => { o.visible = visiveis[i]; });
  const pmrem = new THREE.PMREMGenerator(renderer);
  const env = pmrem.fromCubemap(rt.texture).texture;
  pmrem.dispose();
  rt.dispose();
  return env;
}

let texSombra: THREE.CanvasTexture | null = null;
/**
 * Escurecimento do chão embaixo do carro (o céu não chega ali). A sombra do sol não cobre
 * isso: sem ele, na sombra de uma árvore ou à noite, o carro parece flutuar.
 */
export function sombraDeContato(largura: number, comprimento: number): THREE.Mesh {
  if (!texSombra) {
    const c = document.createElement('canvas');
    c.width = 64;
    c.height = 128;
    const ctx = c.getContext('2d')!;
    const d = ctx.createImageData(64, 128);
    for (let y = 0; y < 128; y++) for (let x = 0; x < 64; x++) {
      // retângulo arredondado esfumado (borda de ~18% da largura)
      const u = Math.abs((x + 0.5) / 64 - 0.5) * 2, v = Math.abs((y + 0.5) / 128 - 0.5) * 2;
      const dx = Math.max(0, (u - 0.62) / 0.38), dy = Math.max(0, (v - 0.8) / 0.2);
      const k = Math.max(0, 1 - Math.hypot(dx, dy));
      d.data[(y * 64 + x) * 4 + 3] = 255 * 0.72 * k * k * (3 - 2 * k);
    }
    ctx.putImageData(d, 0, 0);
    texSombra = new THREE.CanvasTexture(c);
  }
  const m = new THREE.Mesh(
    new THREE.PlaneGeometry(largura * 1.3, comprimento * 1.1).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ map: texSombra, color: 0x000000, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 }),
  );
  m.name = 'sombra_contato';
  m.renderOrder = 1;
  return m;
}
