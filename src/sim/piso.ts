/**
 * Irregularidade do asfalto (m), somada à altura do chão debaixo de cada roda: rua urbana em
 * bom estado (entre as classes A e B da ISO 8608, ~2 mm rms). Ondas em direções diferentes,
 * de 0,4 a 9 m: as compridas balançam a carroceria, as curtas a suspensão e o pneu filtram.
 * Determinística e fixa no lugar: passar de novo no mesmo ponto dá o mesmo balanço.
 */
const ONDAS: [amp: number, comprimento: number, direcao: number, fase: number][] = [
  [0.0021, 9.1, 0.4, 0.3], [0.0021, 8.3, 1.9, 1.1],
  [0.0011, 4.3, 1.1, 2.0], [0.0011, 3.9, 2.6, 4.2],
  [0.0006, 2.1, 0.2, 5.1], [0.0006, 1.9, 1.7, 0.8],
  [0.00035, 1.03, 0.9, 3.3], [0.00035, 0.93, 2.3, 2.7],
  [0.00018, 0.47, 0.6, 1.9], [0.00018, 0.41, 2.0, 5.7],
];
const TERMOS = ONDAS.map(([amp, l, dir, fase]) => {
  const k = (2 * Math.PI) / l;
  return [amp, Math.cos(dir) * k, Math.sin(dir) * k, fase] as const;
});

export function rugosidade(x: number, z: number): number {
  let h = 0;
  for (const [a, kx, kz, f] of TERMOS) h += a * Math.sin(x * kx + z * kz + f);
  return h;
}
