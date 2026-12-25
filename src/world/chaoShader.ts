/**
 * Material do chão da autoescola desenhado no shader a partir de campos.png
 * (cobertura de tinta branca, tinta amarela e piso elevado; ver scripts/gerar-mapa.mjs).
 *
 * A planta tem 1 px = 4,3 cm: usada direto como textura, cada pixel vira um quadrado
 * visível de perto (linhas serrilhadas, granulado em blocos). Aqui a cobertura borrada é
 * cortada em 0,5 com antisserrilhado de um pixel de tela, então as bordas ficam lisas em
 * qualquer distância; de longe (vários texels por pixel) usa a cobertura média, para as
 * linhas finas não sumirem. Granulado, brita, trincas, remendos, grama e juntas da calçada são
 * procedurais em metros do mundo, e somem com a distância antes de cintilar.
 */
import * as THREE from 'three';

const COMUM = /* glsl */ `
  varying vec3 vPosChao;
  float hashChao(vec2 p) { p = fract(p * vec2(0.1031, 0.1030)); p += dot(p, p.yx + 33.33); return fract((p.x + p.y) * p.x * 7.13); }
  float ruidoChao(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(hashChao(i), hashChao(i + vec2(1.0, 0.0)), f.x),
               mix(hashChao(i + vec2(0.0, 1.0)), hashChao(i + vec2(1.0, 1.0)), f.x), f.y);
  }
  // some quando o pixel cobre mais que meio período
  float some(float freq, float pegada) { return 1.0 - smoothstep(0.25, 0.6, pegada * freq); }
  // ruído com média 0
  float detalhe(vec2 m, float freq, float pegada) { return (ruidoChao(m * freq) - 0.5) * some(freq, pegada); }
  vec3 lin(vec3 c) { return pow(c, vec3(2.2)); }
  // relevo fino (m) visto como inclinação da normal
  vec3 relevoChao(vec3 n, vec3 posVista, float h) {
    vec3 sx = dFdx(posVista), sy = dFdy(posVista);
    vec3 r1 = cross(sy, n), r2 = cross(n, sx);
    float det = dot(sx, r1);
    vec3 g = sign(det) * (dFdx(h) * r1 + dFdy(h) * r2);
    return normalize(abs(det) * n - g);
  }
  vec3 corGramado(vec2 m, float pegada, out float altura) {
    float manchas = ruidoChao(m * 0.22) * 0.6 + ruidoChao(m * 0.9 + 9.0) * 0.4;
    float fios = detalhe(m * vec2(1.0, 0.35), 34.0, pegada) + detalhe(m.yx * vec2(1.0, 0.4) + 5.0, 27.0, pegada);
    float tufos = detalhe(m, 6.5, pegada);
    altura = (fios * 0.5 + tufos) * 0.02;
    vec3 seca = vec3(0.56, 0.58, 0.32), viva = vec3(0.33, 0.50, 0.21);
    vec3 c = mix(viva, seca, smoothstep(0.45, 0.8, manchas) * 0.55);
    return lin(c * (1.0 + fios * 0.38 + tufos * 0.35 + (manchas - 0.5) * 0.22));
  }`;

function comMundo(sh: { vertexShader: string }): void {
  sh.vertexShader = sh.vertexShader
    .replace('#include <common>', '#include <common>\nvarying vec3 vPosChao;')
    .replace('#include <project_vertex>', '#include <project_vertex>\nvPosChao = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;');
}
const NORMAL = '#include <normal_fragment_maps>\n  normal = relevoChao(normal, -vViewPosition, alturaChao);';
const RUGOSIDADE = '#include <roughnessmap_fragment>\n  roughnessFactor = rugosChao;';

/** Gramado em volta da planta: o mesmo desenho de dentro dela, sem emenda. */
export function materialGramado(): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ roughness: 1 });
  mat.onBeforeCompile = (sh) => {
    comMundo(sh);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\n' + COMUM)
      .replace('#include <map_fragment>', `
        float alturaChao;
        vec2 mG = vPosChao.xz;
        diffuseColor.rgb *= corGramado(mG, length(fwidth(mG)) * 0.7, alturaChao);`)
      .replace('#include <normal_fragment_maps>', NORMAL);
  };
  mat.customProgramCacheKey = () => 'gramado';
  return mat;
}

/**
 * @param desgaste mapa das faixas (R = trilha dos pneus, G = óleo no meio da faixa), mesma UV da planta
 */
export function materialChao(campos: THREE.Texture, largM: number, altM: number, desgaste?: THREE.Texture): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ map: campos, roughness: 0.92 });
  const img = campos.image as { width: number; height: number };
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uTexels = { value: new THREE.Vector2(img.width, img.height) };
    sh.uniforms.uMetros = { value: new THREE.Vector2(largM, altM) };
    sh.uniforms.uDesgaste = { value: desgaste ?? null };
    comMundo(sh);
    sh.fragmentShader = sh.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform vec2 uTexels;
        uniform vec2 uMetros;
        uniform sampler2D uDesgaste;
        ${COMUM}
        float corte(float c, float limiar, float longe) {
          float w = max(fwidth(c) * 0.75, 1e-3);
          float nitido = smoothstep(limiar - w, limiar + w, c);
          float medio = smoothstep(limiar - 0.4, limiar + 0.4, c);
          return mix(nitido, medio, longe);
        }`,
      )
      .replace(
        '#include <map_fragment>',
        `vec3 cp = texture2D(map, vMapUv).rgb;
        vec2 tx = vMapUv * uTexels;
        float rho = max(length(dFdx(tx)), length(dFdy(tx)));   // texels por pixel de tela
        float longe = smoothstep(1.0, 3.0, rho);
        vec2 m = vPosChao.xz;                                   // metros
        float pegada = rho * uMetros.x / uTexels.x;             // metros por pixel de tela
        float rugosChao = 0.93;

        // ---- asfalto: manchas largas, brita clara e escura, piche
        float grao = detalhe(m, 95.0, pegada);
        float brita = detalhe(m, 42.0, pegada);
        float nAsf = detalhe(m, 0.3, pegada) * 0.14 + detalhe(m, 1.7, pegada) * 0.09 + brita * 0.30 + grao * 0.34;
        float pedra = smoothstep(0.80, 0.92, ruidoChao(m * 58.0 + 3.7)) * some(58.0, pegada);
        vec3 base = vec3(0.315, 0.315, 0.32);
        ${desgaste ? `
        vec2 dg = texture2D(uDesgaste, vMapUv).rg;
        float trilha = dg.r * (0.75 + 0.5 * ruidoChao(m * 0.7));
        float oleo = dg.g * smoothstep(0.35, 0.75, ruidoChao(m * vec2(0.8, 0.8) + 21.0));
        base *= 1.0 + 0.13 * trilha - 0.20 * oleo;              // o pneu gasta o piche e clareia
        rugosChao -= 0.12 * trilha + 0.18 * oleo;` : ''}
        // remendos: retângulos de asfalto mais novo, com a borda selada
        vec2 cel = floor(m / 6.5);
        float sorte = hashChao(cel + 17.0);
        float selo = 0.0;
        if (sorte > 0.80) {
          vec2 meia = vec2(0.5 + 1.1 * hashChao(cel + 3.1), 0.4 + 0.7 * hashChao(cel + 8.3));
          vec2 c0 = (cel + 0.5) * 6.5 + (vec2(hashChao(cel + 1.7), hashChao(cel + 5.9)) - 0.5) * 2.5;
          vec2 q = abs(m - c0) - meia + (ruidoChao(m * 5.0) - 0.5) * 0.05;
          float dr = max(q.x, q.y);
          float wr = max(pegada, 0.004);
          base *= 1.0 - 0.17 * (1.0 - smoothstep(-wr, wr, dr));
          selo = 1.0 - smoothstep(0.018, 0.018 + wr, abs(dr));
        }
        // trincas: linhas finas e tortas onde um ruído passa pelo meio, falhadas e só em alguns trechos
        vec2 mt = m + (vec2(ruidoChao(m * 2.3), ruidoChao(m * 2.3 + 40.0)) - 0.5) * 0.9
                    + (vec2(ruidoChao(m * 11.0), ruidoChao(m * 11.0 + 70.0)) - 0.5) * 0.12;
        float rt = abs(ruidoChao(mt * 0.42 + 60.0) - 0.5);
        float zonaT = smoothstep(0.60, 0.72, ruidoChao(m * 0.21 + 90.0)) * smoothstep(0.38, 0.55, ruidoChao(m * 1.3 + 30.0));
        float trinca = (1.0 - smoothstep(0.0008, 0.0022 + pegada * 0.3, rt)) * zonaT * (1.0 - smoothstep(0.008, 0.035, pegada));
        float escuro = max(selo * 0.55 * some(12.0, pegada), trinca * 0.55);
        vec3 cor = lin(base * (1.0 + nAsf) + pedra * 0.09) * (1.0 - escuro);
        float alturaChao = (brita * 0.5 + grao * 0.35) * 0.006 - trinca * 0.004;
        rugosChao -= selo * 0.2;

        // ---- piso elevado: calçada (com juntas) e grama
        float calc = corte(cp.b, 0.25, longe);
        float grama = corte(cp.b, 0.75, longe);
        vec2 placa = floor(m / 0.6);
        vec2 jt = (0.5 - abs(fract(m / 0.6) - 0.5)) * 0.6;      // distância até a junta (m)
        float wj = max(pegada, 1e-4);
        float junta = (1.0 - smoothstep(0.008, 0.008 + wj, min(jt.x, jt.y))) * (1.0 - smoothstep(0.02, 0.06, pegada));
        float nCalc = detalhe(m, 3.0, pegada) * 0.07 + detalhe(m, 0.6, pegada) * 0.09 + detalhe(m, 70.0, pegada) * 0.10
                    + (hashChao(placa) - 0.5) * 0.09 * some(1.7, pegada);
        float limo = smoothstep(0.55, 0.85, ruidoChao(m * 0.45 + 13.0)) * 0.10;
        vec3 corCalc = lin(vec3(0.70, 0.685, 0.65) * (1.0 + nCalc - limo) * (1.0 - 0.38 * junta));
        float altGrama;
        vec3 corGrama = corGramado(m, pegada, altGrama);
        cor = mix(cor, corCalc, calc);
        cor = mix(cor, corGrama, grama);
        alturaChao = mix(mix(alturaChao, -junta * 0.004 + detalhe(m, 70.0, pegada) * 0.001, calc), altGrama, grama);
        rugosChao = mix(mix(rugosChao, 0.88, calc), 1.0, grama);

        // ---- tintas (gastas, com a brita aparecendo)
        float falha = smoothstep(0.62, 0.9, ruidoChao(m * 1.7) * 0.75 + ruidoChao(m * 23.0) * 0.4 * some(23.0, pegada));
        float gasto = 1.0 - 0.45 * falha * (1.0 - longe);
        float branco = corte(cp.r, 0.5, longe) * gasto;
        float amarelo = corte(cp.g, 0.5, longe) * gasto;
        float sujo = 1.0 + brita * 0.10 + detalhe(m, 1.1, pegada) * 0.10;
        cor = mix(cor, lin(vec3(0.88, 0.88, 0.86) * sujo), branco);
        cor = mix(cor, lin(vec3(0.90, 0.71, 0.13) * sujo), amarelo);
        rugosChao = mix(rugosChao, 0.62, max(branco, amarelo));
        diffuseColor.rgb *= cor;`,
      )
      .replace('#include <roughnessmap_fragment>', RUGOSIDADE)
      .replace('#include <normal_fragment_maps>', NORMAL);
  };
  mat.customProgramCacheKey = () => 'chao-campos' + (desgaste ? '-d' : '');
  return mat;
}
