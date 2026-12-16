// Minimal 5x7 crisp bitmap pixel font for zero-dependency, nearest-neighbor, non-overlapping labels.
const FONT_5X7: Readonly<Record<string, readonly string[]>> = {
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  "A": ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  "B": ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  "C": ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  "D": ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
  "E": ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  "F": ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  "G": ["01110", "10001", "10000", "10111", "10001", "10001", "01111"],
  "H": ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  "I": ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  "J": ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
  "K": ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  "L": ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  "M": ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  "N": ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  "O": ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  "P": ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  "Q": ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  "R": ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  "S": ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  "T": ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  "U": ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  "V": ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  "W": ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  "X": ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  "Y": ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  "Z": ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
  "_": ["00000", "00000", "00000", "00000", "00000", "00000", "11111"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  ":": ["00000", "00100", "00100", "00000", "00100", "00100", "00000"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  ",": ["00000", "00000", "00000", "00000", "00000", "00100", "01000"],
  "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
  "|": ["00100", "00100", "00100", "00100", "00100", "00100", "00100"],
  "(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
  ")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
  "[": ["01110", "01000", "01000", "01000", "01000", "01000", "01110"],
  "]": ["01110", "00010", "00010", "00010", "00010", "00010", "01110"],
  "=": ["00000", "00000", "11111", "00000", "11111", "00000", "00000"],
  "+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
  "#": ["01010", "11111", "01010", "01010", "11111", "01010", "00000"],
  ">": ["10000", "01000", "00100", "00010", "00100", "01000", "10000"],
  "<": ["00001", "00010", "00100", "01000", "00100", "00010", "00001"],
  "%": ["11001", "11010", "00100", "00100", "01011", "10011", "00000"],
  "&": ["01100", "10010", "10100", "01000", "10101", "10010", "01101"],
  "?": ["01110", "10001", "00010", "00100", "00100", "00000", "00100"],
};

export function measureBitmapText(text: string, scale = 2): { readonly width: number; readonly height: number } {
  if (!text.length) return { width: 0, height: 7 * scale };
  return { width: (text.length * 6 - 1) * scale, height: 7 * scale };
}

export function drawRect(
  rgba: Uint8Array,
  imgW: number,
  imgH: number,
  x: number,
  y: number,
  w: number,
  h: number,
  color: readonly [number, number, number, number],
): void {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(imgW, Math.floor(x + w));
  const y1 = Math.min(imgH, Math.floor(y + h));
  const [r, g, b, a] = color;
  const alpha = a / 255;
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      const off = (py * imgW + px) * 4;
      if (a === 255) {
        rgba[off] = r; rgba[off + 1] = g; rgba[off + 2] = b; rgba[off + 3] = 255;
      } else {
        rgba[off] = Math.round(r * alpha + rgba[off]! * (1 - alpha));
        rgba[off + 1] = Math.round(g * alpha + rgba[off + 1]! * (1 - alpha));
        rgba[off + 2] = Math.round(b * alpha + rgba[off + 2]! * (1 - alpha));
        rgba[off + 3] = 255;
      }
    }
  }
}

export function drawBitmapText(
  rgba: Uint8Array,
  imgW: number,
  imgH: number,
  text: string,
  x: number,
  y: number,
  scale: number,
  color: readonly [number, number, number, number],
): void {
  const upper = text.toUpperCase();
  let cx = Math.floor(x);
  const cy = Math.floor(y);
  for (let i = 0; i < upper.length; i++) {
    const glyph = FONT_5X7[upper[i]!] ?? FONT_5X7["?"]!;
    for (let row = 0; row < 7; row++) {
      const line = glyph[row]!;
      for (let col = 0; col < 5; col++) {
        if (line[col] === "1") {
          drawRect(rgba, imgW, imgH, cx + col * scale, cy + row * scale, scale, scale, color);
        }
      }
    }
    cx += 6 * scale;
  }
}

/**
 * Pure Nearest-Neighbor blit from `src` (srcW x srcH RGBA) onto `dst` (dstW x dstH RGBA)
 * into target rectangle (dstX, dstY, outW, outH), alpha-composited over existing background.
 * NEVER uses bilinear filtering — Minecraft pixel art stays razor sharp!
 */
export function blitNearestNeighbor(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  dst: Uint8Array,
  dstW: number,
  dstH: number,
  dstX: number,
  dstY: number,
  outW: number,
  outH: number,
): void {
  for (let py = 0; py < outH; py++) {
    const ty = dstY + py;
    if (ty < 0 || ty >= dstH) continue;
    const sy = Math.min(srcH - 1, Math.floor((py * srcH) / outH));
    for (let px = 0; px < outW; px++) {
      const tx = dstX + px;
      if (tx < 0 || tx >= dstW) continue;
      const sx = Math.min(srcW - 1, Math.floor((px * srcW) / outW));
      const sOff = (sy * srcW + sx) * 4;
      const dOff = (ty * dstW + tx) * 4;
      const sa = src[sOff + 3]!;
      if (sa === 0) continue;
      if (sa === 255) {
        dst[dOff] = src[sOff]!;
        dst[dOff + 1] = src[sOff + 1]!;
        dst[dOff + 2] = src[sOff + 2]!;
        dst[dOff + 3] = 255;
      } else {
        const a = sa / 255;
        dst[dOff] = Math.round(src[sOff]! * a + dst[dOff]! * (1 - a));
        dst[dOff + 1] = Math.round(src[sOff + 1]! * a + dst[dOff + 1]! * (1 - a));
        dst[dOff + 2] = Math.round(src[sOff + 2]! * a + dst[dOff + 2]! * (1 - a));
        dst[dOff + 3] = 255;
      }
    }
  }
}
