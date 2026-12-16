export type OklabTriple = readonly [number, number, number];

export interface TextureColorStats {
  readonly oklab: OklabTriple;
  readonly meanRgba: readonly [number, number, number, number];
  readonly roughness: number; // Circular-wrapped OKLab neighbor gradient magnitude
  readonly opaqueRatio: number;
}

function srgbToLinear(c8: number): number {
  const c = c8 / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** Converts sRGB 0..255 to Björn Ottosson OKLab [L, a, b]. */
export function rgbToOklab(r8: number, g8: number, b8: number): OklabTriple {
  const r = srgbToLinear(r8);
  const g = srgbToLinear(g8);
  const b = srgbToLinear(b8);

  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;

  const l_ = Math.cbrt(Math.max(0, l));
  const m_ = Math.cbrt(Math.max(0, m));
  const s_ = Math.cbrt(Math.max(0, s));

  return [
    0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
    1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
    0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_,
  ];
}

export function oklabDeltaE(a: OklabTriple, b: OklabTriple): number {
  const dL = a[0] - b[0];
  const da = a[1] - b[1];
  const db = a[2] - b[2];
  return Math.sqrt(dL * dL + da * da + db * db);
}

/**
 * Computes alpha-weighted OKLab mean + wrap-around (tileable) circular gradient roughness
 * for an RGBA texture tile.
 */
export function analyzeTextureOklab(rgba: Uint8Array, width: number, height: number): TextureColorStats {
  const pixelCount = width * height;
  if (pixelCount === 0) {
    return { oklab: [0, 0, 0], meanRgba: [0, 0, 0, 0], roughness: 0, opaqueRatio: 0 };
  }

  const L = new Float32Array(pixelCount);
  const A = new Float32Array(pixelCount);
  const B = new Float32Array(pixelCount);
  const W = new Float32Array(pixelCount);

  let sumW = 0;
  let sumL = 0, sumA = 0, sumB = 0;
  let sumR = 0, sumG = 0, sumBl = 0;
  let opaqueCount = 0;

  for (let i = 0; i < pixelCount; i++) {
    const off = i * 4;
    const r = rgba[off]!;
    const g = rgba[off + 1]!;
    const bl = rgba[off + 2]!;
    const al = rgba[off + 3]!;
    const w = al / 255;
    W[i] = w;
    if (al > 127) opaqueCount++;
    if (w > 0.05) {
      const [lv, av, bv] = rgbToOklab(r, g, bl);
      L[i] = lv;
      A[i] = av;
      B[i] = bv;
      sumW += w;
      sumL += lv * w;
      sumA += av * w;
      sumB += bv * w;
      sumR += r * w;
      sumG += g * w;
      sumBl += bl * w;
    }
  }

  if (sumW <= 1e-6) {
    return { oklab: [0, 0, 0], meanRgba: [0, 0, 0, 0], roughness: 0, opaqueRatio: 0 };
  }

  let gradSum = 0;
  let gradCount = 0;
  for (let y = 0; y < height; y++) {
    const yNext = (y + 1) % height;
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (W[i]! <= 0.05) continue;
      const iRight = y * width + ((x + 1) % width);
      const iDown = yNext * width + x;
      if (W[iRight]! > 0.05) {
        const dL = L[i]! - L[iRight]!;
        const da = A[i]! - A[iRight]!;
        const db = B[i]! - B[iRight]!;
        gradSum += Math.sqrt(dL * dL + da * da + db * db);
        gradCount++;
      }
      if (W[iDown]! > 0.05) {
        const dL = L[i]! - L[iDown]!;
        const da = A[i]! - A[iDown]!;
        const db = B[i]! - B[iDown]!;
        gradSum += Math.sqrt(dL * dL + da * da + db * db);
        gradCount++;
      }
    }
  }

  return {
    oklab: [sumL / sumW, sumA / sumW, sumB / sumW],
    meanRgba: [
      Math.round(sumR / sumW),
      Math.round(sumG / sumW),
      Math.round(sumBl / sumW),
      Math.round((sumW / pixelCount) * 255),
    ],
    roughness: gradCount > 0 ? gradSum / gradCount : 0,
    opaqueRatio: opaqueCount / pixelCount,
  };
}

export interface PixelwiseDriftMetrics {
  readonly rms: number;
  readonly p90: number;
}

/**
 * Compares two textures pixel-by-pixel in OKLab after nearest-neighbor resampling to a 16x16 grid.
 * Catches structural/contrast swaps whose mean colors cancel out (e.g. vanilla gray furnace vs silver+black sci-fi cabinet!).
 */
export function computePixelwiseOklabDrift(
  vanillaRgba: Uint8Array,
  vw: number,
  vh: number,
  packRgba: Uint8Array,
  pw: number,
  ph: number,
): PixelwiseDriftMetrics {
  const N = 16;
  const diffs: number[] = [];
  let sumSq = 0;
  for (let y = 0; y < N; y++) {
    const vy = Math.min(vh - 1, Math.floor((y * vh) / N));
    const py = Math.min(ph - 1, Math.floor((y * ph) / N));
    for (let x = 0; x < N; x++) {
      const vx = Math.min(vw - 1, Math.floor((x * vw) / N));
      const px = Math.min(pw - 1, Math.floor((x * pw) / N));
      const vo = (vy * vw + vx) * 4;
      const po = (py * pw + px) * 4;
      const va = vanillaRgba[vo + 3]! / 255;
      const pa = packRgba[po + 3]! / 255;
      if (va < 0.05 && pa < 0.05) continue;
      const alphaDiff = Math.abs(va - pa);
      const labV = rgbToOklab(vanillaRgba[vo]!, vanillaRgba[vo + 1]!, vanillaRgba[vo + 2]!);
      const labP = rgbToOklab(packRgba[po]!, packRgba[po + 1]!, packRgba[po + 2]!);
      const d = Math.max(oklabDeltaE(labV, labP), alphaDiff * 0.5);
      diffs.push(d);
      sumSq += d * d;
    }
  }
  if (diffs.length === 0) return { rms: 0, p90: 0 };
  diffs.sort((a, b) => a - b);
  const p90 = diffs[Math.min(diffs.length - 1, Math.floor(diffs.length * 0.9))]!;
  return { rms: Math.sqrt(sumSq / diffs.length), p90 };
}

export function classifyVisualDrift(
  packOverridden: boolean,
  vanillaStats: TextureColorStats,
  packStats: TextureColorStats,
  pixelwise?: PixelwiseDriftMetrics,
): { readonly deltaE: number; readonly visualDrift: "NONE" | "LOW" | "HIGH" } {
  if (!packOverridden) return { deltaE: 0, visualDrift: "NONE" };
  const meanDeltaE = oklabDeltaE(vanillaStats.oklab, packStats.oklab);
  const dL = Math.abs(vanillaStats.oklab[0] - packStats.oklab[0]);
  const dRough = Math.abs(vanillaStats.roughness - packStats.roughness);
  const rms = pixelwise?.rms ?? 0;
  const p90 = pixelwise?.p90 ?? 0;
  const effectiveDeltaE = Math.max(meanDeltaE, rms);
  if (meanDeltaE >= 0.14 || dL >= 0.16 || dRough >= 0.08 || rms >= 0.18 || p90 >= 0.28) {
    return { deltaE: effectiveDeltaE, visualDrift: "HIGH" };
  }
  if (effectiveDeltaE >= 0.04 || dRough >= 0.025 || p90 >= 0.10) {
    return { deltaE: effectiveDeltaE, visualDrift: "LOW" };
  }
  return { deltaE: effectiveDeltaE, visualDrift: "NONE" };
}
