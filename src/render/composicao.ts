import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';

/**
 * Imagem final. Com `brilho` (qualidade alta), faróis, lanternas, postes e o sol espalham um
 * halo suave; sem ele, desenha direto na tela (mais leve).
 */
export class Composicao {
  private compositor: EffectComposer | null = null;
  private bloom: UnrealBloomPass | null = null;
  private brilho = false;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly cena: THREE.Scene,
    private readonly camera: THREE.Camera,
  ) {}

  /** Chame também quando o tamanho ou a densidade de pixels mudar. */
  configurar(brilho: boolean): void {
    this.brilho = brilho;
    if (!brilho) {
      this.compositor?.dispose();
      this.bloom?.dispose();
      this.compositor = this.bloom = null;
      return;
    }
    const t = this.renderer.getSize(new THREE.Vector2());
    const dpr = this.renderer.getPixelRatio();
    if (!this.compositor) {
      const alvo = new THREE.WebGLRenderTarget(t.x * dpr, t.y * dpr, { type: THREE.HalfFloatType, samples: 4 });
      this.compositor = new EffectComposer(this.renderer, alvo);
      this.compositor.addPass(new RenderPass(this.cena, this.camera));
      this.bloom = new UnrealBloomPass(new THREE.Vector2(t.x / 2, t.y / 2), 0.2, 0.5, 1);
      this.compositor.addPass(this.bloom);
      this.compositor.addPass(new OutputPass());
    }
    this.compositor.setPixelRatio(dpr);
    this.compositor.setSize(t.x, t.y);
    // o halo é borrado de qualquer jeito: metade da resolução basta
    this.bloom!.setSize((t.x * dpr) / 2, (t.y * dpr) / 2);
  }

  /** @param noite 0–1: no escuro o halo das luzes é mais forte */
  render(noite: number): void {
    if (!this.brilho || !this.compositor || !this.bloom) {
      this.renderer.render(this.cena, this.camera);
      return;
    }
    this.bloom.strength = 0.1 + 0.3 * noite;
    this.compositor.render();
  }
}
