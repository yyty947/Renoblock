import fs from "node:fs";
import { chromium, type Browser, type Page } from "playwright-core";
import { decode as decodePng, encode as encodePng } from "fast-png";
import type { Bounds3, Vec3 } from "@renoblock/contracts";
import type { BuiltSceneMeshes, PackedMeshBuffers } from "./mesher.js";

export interface CameraSpec {
  readonly label: string;
  readonly azimuthDeg: number; // 0 = +Z (south), 90 = +X (east), 180 = -Z (north), 270 = -X (west)
  readonly elevationDeg: number; // degrees above horizontal
  readonly eyeLevelMeters?: number; // When set (e.g. 1.62), anchors eye height to (eyeAnchorY ?? activeBounds.min.y) + eyeLevelMeters
  readonly eyeAnchorY?: number;
  readonly fovDeg?: number;
}

export interface RenderedView {
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
  readonly pngBytes: Uint8Array;
  readonly fillRatio: number;
}

const BROWSER_CANDIDATES_WIN = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
];

const BROWSER_CANDIDATES_UNIX = [
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
];

export function detectLocalBrowserPath(): string {
  const envPath = process.env.RENOBLOCK_BROWSER_PATH;
  if (envPath && fs.existsSync(envPath)) return envPath;
  const list = process.platform === "win32" ? BROWSER_CANDIDATES_WIN : BROWSER_CANDIDATES_UNIX;
  for (const p of list) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error(
    "No local Edge/Chrome executable found for Playwright WebGL2 rendering. Set RENOBLOCK_BROWSER_PATH to your browser executable.",
  );
}

// Inline minimal WebGL2 renderer HTML (zero external dependencies, 32-bit Uint32 indices, nearest-neighbor atlas!)
const RENDER_PAGE_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#161a22;overflow:hidden;}</style></head>
<body>
<canvas id="c" width="800" height="600"></canvas>
<script>
const canvas = document.getElementById('c');
const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true, alpha: false });
if (!gl) throw new Error('WebGL2 unavailable');

const VS = \`#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in vec2 aUv;
layout(location=2) in vec4 aCol;
uniform mat4 uMvp;
out vec2 vUv;
out vec4 vCol;
void main() {
  vUv = aUv;
  vCol = aCol;
  gl_Position = uMvp * vec4(aPos, 1.0);
}\`;

const FS = \`#version 300 es
precision highp float;
in vec2 vUv;
in vec4 vCol;
uniform sampler2D uAtlas;
uniform float uAlphaCutoff;
out vec4 outColor;
void main() {
  vec4 tex = texture(uAtlas, vUv);
  float a = tex.a * vCol.a;
  if (a < uAlphaCutoff) discard;
  outColor = vec4(tex.rgb * vCol.rgb, a);
}\`;

function compile(type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
  return s;
}
const prog = gl.createProgram();
gl.attachShader(prog, compile(gl.VERTEX_SHADER, VS));
gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FS));
gl.linkProgram(prog);
if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
const uMvpLoc = gl.getUniformLocation(prog, 'uMvp');
const uAtlasLoc = gl.getUniformLocation(prog, 'uAtlas');
const uAlphaLoc = gl.getUniformLocation(prog, 'uAlphaCutoff');

let atlasTex = null;
let sceneBuffers = { opaque: null, transparent: null, overlay: null };

function decodeB64Bytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function uploadMesh(m) {
  if (!m || m.indexCount === 0) return null;
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);

  const posBytes = decodeB64Bytes(m.posB64);
  const uvBytes = decodeB64Bytes(m.uvB64);
  const colBytes = decodeB64Bytes(m.colB64);
  const idxBytes = decodeB64Bytes(m.idxB64);

  const bPos = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, bPos);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(posBytes.buffer), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);

  const bUv = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, bUv);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(uvBytes.buffer), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);

  const bCol = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, bCol);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(colBytes.buffer), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 0, 0);

  const bIdx = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, bIdx);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(idxBytes.buffer), gl.STATIC_DRAW);

  gl.bindVertexArray(null);
  return { vao, buffers: [bPos, bUv, bCol, bIdx], indexCount: m.indexCount };
}

function disposeMesh(entry) {
  if (!entry) return;
  gl.deleteVertexArray(entry.vao);
  for (const b of entry.buffers) gl.deleteBuffer(b);
}

window.__loadScene = async (payload) => {
  disposeMesh(sceneBuffers.opaque);
  disposeMesh(sceneBuffers.transparent);
  disposeMesh(sceneBuffers.overlay);

  const img = new Image();
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = reject;
    img.src = 'data:image/png;base64,' + payload.atlasPngB64;
  });

  if (atlasTex) gl.deleteTexture(atlasTex);
  atlasTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, atlasTex);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);

  sceneBuffers = {
    opaque: uploadMesh(payload.opaque),
    transparent: uploadMesh(payload.transparent),
    overlay: uploadMesh(payload.overlay),
  };
  return true;
};

window.__renderShot = (opts) => {
  const { width, height, mvp, bg } = opts;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  gl.viewport(0, 0, width, height);
  gl.clearColor(bg[0], bg[1], bg[2], 1.0);
  gl.clearDepth(1.0);
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LEQUAL);
  gl.disable(gl.CULL_FACE);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

  gl.useProgram(prog);
  gl.uniformMatrix4fv(uMvpLoc, false, new Float32Array(mvp));
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, atlasTex);
  gl.uniform1i(uAtlasLoc, 0);

  // Pass 1: Opaque + alpha-tested cutout geometry (leaves, doors, fences, bars, torches)
  if (sceneBuffers.opaque) {
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    gl.uniform1f(uAlphaLoc, 0.15);
    gl.bindVertexArray(sceneBuffers.opaque.vao);
    gl.drawElements(gl.TRIANGLES, sceneBuffers.opaque.indexCount, gl.UNSIGNED_INT, 0);
  }

  // Pass 2: Semi-transparent blocks (stained glass, water, ice)
  if (sceneBuffers.transparent) {
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    gl.uniform1f(uAlphaLoc, 0.02);
    gl.bindVertexArray(sceneBuffers.transparent.vao);
    gl.drawElements(gl.TRIANGLES, sceneBuffers.transparent.indexCount, gl.UNSIGNED_INT, 0);
  }

  // Pass 3: Lock & Entity overlays (depthMask false)
  if (sceneBuffers.overlay) {
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    gl.uniform1f(uAlphaLoc, 0.01);
    gl.bindVertexArray(sceneBuffers.overlay.vao);
    gl.drawElements(gl.TRIANGLES, sceneBuffers.overlay.indexCount, gl.UNSIGNED_INT, 0);
  }

  gl.depthMask(true);
  gl.finish();

  if (opts.probeOnly) {
    const px = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const bgR = Math.round(bg[0] * 255), bgG = Math.round(bg[1] * 255), bgB = Math.round(bg[2] * 255);
    let minX = width, minY = height, maxX = -1, maxY = -1, nonBg = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        if (Math.abs(px[i] - bgR) > 3 || Math.abs(px[i + 1] - bgG) > 3 || Math.abs(px[i + 2] - bgB) > 3) {
          nonBg++;
          if (x < minX) minX = x; if (x > maxX) maxX = x;
          if (y < minY) minY = y; if (y > maxY) maxY = y;
        }
      }
    }
    const spanX = maxX >= minX ? (maxX - minX + 1) / width : 0;
    const spanY = maxY >= minY ? (maxY - minY + 1) / height : 0;
    const touchesEdge = nonBg > 0 && (minX <= 2 || maxX >= width - 3 || minY <= 2 || maxY >= height - 3);
    return { fillRatio: Math.max(spanX, spanY), nonBg, touchesEdge };
  }

  return { dataUrl: canvas.toDataURL('image/png') };
};

// Crisp vector sans-serif Canvas2D compositor (Segoe UI / Microsoft YaHei, native CJK + LLM-friendly text,
// while preserving imageSmoothingEnabled = false for pixel-sharp nearest-neighbor Minecraft textures!)
const c2d = document.createElement('canvas');
const ctx2d = c2d.getContext('2d');
const FONT_STACK = '"Segoe UI", "Microsoft YaHei", "PingFang SC", Arial, sans-serif';

async function loadPngImage(b64) {
  const img = new Image();
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = reject;
    img.src = 'data:image/png;base64,' + b64;
  });
  return img;
}

window.__compose2x2Card = async (opts) => {
  const { panels, headerTitle, headerSub } = opts;
  const imgs = await Promise.all(panels.map(p => loadPngImage(p.pngB64)));
  const pw = imgs[0].width, ph = imgs[0].height;
  const pad = 8, gap = 8, headerH = 56, panelTitleH = 34;
  const cellW = pw, cellH = ph + panelTitleH;
  const cols = panels.length === 1 ? 1 : 2;
  const rows = Math.ceil(panels.length / cols);
  const W = pad * 2 + cellW * cols + (cols - 1) * gap;
  const H = pad * 2 + headerH + cellH * rows + (rows - 1) * gap;
  c2d.width = W; c2d.height = H;
  ctx2d.fillStyle = '#10141b';
  ctx2d.fillRect(0, 0, W, H);
  ctx2d.fillStyle = '#1b2230';
  ctx2d.fillRect(0, 0, W, headerH);
  ctx2d.textBaseline = 'middle';
  ctx2d.textAlign = 'left';
  ctx2d.fillStyle = '#f4f8ff';
  ctx2d.font = '700 22px ' + FONT_STACK;
  ctx2d.fillText(headerTitle, 14, 21, W - 28);
  ctx2d.fillStyle = '#a3b3c9';
  ctx2d.font = '500 14px ' + FONT_STACK;
  ctx2d.fillText(headerSub, 14, 43, W - 28);

  for (let i = 0; i < panels.length; i++) {
    const col = i % cols, row = Math.floor(i / cols);
    const cx = pad + col * (cellW + gap);
    const cy = pad + headerH + row * (cellH + gap);
    ctx2d.fillStyle = '#232c3b';
    ctx2d.fillRect(cx, cy, cellW, panelTitleH);
    ctx2d.fillStyle = '#eef4fc';
    ctx2d.font = '600 17px ' + FONT_STACK;
    ctx2d.textAlign = 'center';
    ctx2d.fillText(panels[i].label, cx + cellW / 2, cy + panelTitleH / 2, cellW - 16);
    ctx2d.imageSmoothingEnabled = false;
    ctx2d.drawImage(imgs[i], cx, cy + panelTitleH);
  }
  return c2d.toDataURL('image/png');
};

window.__composeLabeledImage = async (opts) => {
  const { pngB64, title, subtitle } = opts;
  const img = await loadPngImage(pngB64);
  const headerH = subtitle ? 56 : 44;
  c2d.width = img.width; c2d.height = img.height + headerH;
  ctx2d.fillStyle = '#1b2230';
  ctx2d.fillRect(0, 0, c2d.width, headerH);
  ctx2d.textBaseline = 'middle';
  ctx2d.textAlign = 'left';
  ctx2d.fillStyle = '#f4f8ff';
  ctx2d.font = '700 20px ' + FONT_STACK;
  ctx2d.fillText(title, 14, subtitle ? 20 : 22, c2d.width - 28);
  if (subtitle) {
    ctx2d.fillStyle = '#a3b3c9';
    ctx2d.font = '500 13px ' + FONT_STACK;
    ctx2d.fillText(subtitle, 14, 42, c2d.width - 28);
  }
  ctx2d.imageSmoothingEnabled = false;
  ctx2d.drawImage(img, 0, headerH);
  return c2d.toDataURL('image/png');
};

window.__composePackCompare = async (opts) => {
  const { title, subtitle, tilePx, cols, items } = opts;
  const rows = Math.max(1, Math.ceil(items.length / cols));
  const pad = 12, headerH = 58, innerGap = 10, gapX = 10, gapY = 10;
  const cellW = Math.max(tilePx * 2 + innerGap + 24, 248);
  const cellH = tilePx + 74;
  const W = pad * 2 + cols * cellW + (cols - 1) * gapX;
  const H = pad * 2 + headerH + rows * cellH + (rows - 1) * gapY;
  c2d.width = W; c2d.height = H;
  ctx2d.fillStyle = '#14181f';
  ctx2d.fillRect(0, 0, W, H);
  ctx2d.fillStyle = '#1e242e';
  ctx2d.fillRect(0, 0, W, headerH);
  ctx2d.textBaseline = 'middle';
  ctx2d.textAlign = 'left';
  ctx2d.fillStyle = '#f1f5f9';
  ctx2d.font = '700 21px ' + FONT_STACK;
  ctx2d.fillText(title, pad, 21, W - pad * 2);
  ctx2d.fillStyle = '#94a3b8';
  ctx2d.font = '500 13px ' + FONT_STACK;
  ctx2d.fillText(subtitle, pad, 44, W - pad * 2);

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const col = i % cols, row = Math.floor(i / cols);
    const cx = pad + col * (cellW + gapX);
    const cy = pad + headerH + row * (cellH + gapY);
    ctx2d.fillStyle = '#20252f';
    ctx2d.fillRect(cx, cy, cellW, cellH);
    const accent = it.drift === 'HIGH' ? '#f59e0b' : it.drift === 'LOW' ? '#38bdf8' : '#64748b';
    ctx2d.fillStyle = accent;
    ctx2d.fillRect(cx, cy, cellW, 4);

    const tilesX = cx + Math.floor((cellW - (tilePx * 2 + innerGap)) / 2);
    const tilesY = cy + 24;
    ctx2d.font = '600 11px ' + FONT_STACK;
    ctx2d.textAlign = 'center';
    ctx2d.fillStyle = '#94a3b8';
    ctx2d.fillText('Vanilla', tilesX + tilePx / 2, cy + 14);
    ctx2d.fillStyle = '#e2e8f0';
    ctx2d.fillText('Pack', tilesX + tilePx + innerGap + tilePx / 2, cy + 14);

    for (const [tx, b64] of [[tilesX, it.vanillaB64], [tilesX + tilePx + innerGap, it.packB64]]) {
      for (let py = 0; py < tilePx; py += 8) {
        for (let px = 0; px < tilePx; px += 8) {
          ctx2d.fillStyle = (((px / 8 + py / 8) & 1) === 0) ? '#444a56' : '#585f6e';
          ctx2d.fillRect(tx + px, tilesY + py, Math.min(8, tilePx - px), Math.min(8, tilePx - py));
        }
      }
      if (b64) {
        const im = await loadPngImage(b64);
        ctx2d.imageSmoothingEnabled = false; // STRICT NEAREST-NEIGHBOR!
        ctx2d.drawImage(im, tx, tilesY, tilePx, tilePx);
      }
    }

    ctx2d.fillStyle = '#f8fafc';
    ctx2d.font = '700 15px ' + FONT_STACK;
    ctx2d.textAlign = 'center';
    ctx2d.fillText(it.shortId, cx + cellW / 2, tilesY + tilePx + 18, cellW - 14);
    ctx2d.fillStyle = accent;
    ctx2d.font = '600 12px ' + FONT_STACK;
    ctx2d.fillText(it.metaStr, cx + cellW / 2, tilesY + tilePx + 38, cellW - 14);
  }
  return c2d.toDataURL('image/png');
};
</script>
</body>
</html>`;

// Minimal column-major 4x4 matrix math (perspective + lookAt)
function mat4Mul(a: readonly number[], b: readonly number[]): number[] {
  const out = new Array<number>(16).fill(0);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        a[0 * 4 + row]! * b[col * 4 + 0]! +
        a[1 * 4 + row]! * b[col * 4 + 1]! +
        a[2 * 4 + row]! * b[col * 4 + 2]! +
        a[3 * 4 + row]! * b[col * 4 + 3]!;
    }
  }
  return out;
}

function mat4Perspective(fovRad: number, aspect: number, near: number, far: number): number[] {
  const f = 1 / Math.tan(fovRad / 2);
  const nf = 1 / (near - far);
  return [
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ];
}

function mat4LookAt(eye: Vec3, center: Vec3): number[] {
  let zx = eye.x - center.x, zy = eye.y - center.y, zz = eye.z - center.z;
  const zLen = Math.hypot(zx, zy, zz) || 1;
  zx /= zLen; zy /= zLen; zz /= zLen;

  // up = (0, 1, 0); x = normalize(cross(up, z))
  let xx = zz, xy = 0, xz = -zx;
  const xLen = Math.hypot(xx, xy, xz) || 1;
  xx /= xLen; xy /= xLen; xz /= xLen;

  // y = cross(z, x)
  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  return [
    xx, yx, zx, 0,
    xy, yy, zy, 0,
    xz, yz, zz, 0,
    -(xx * eye.x + xy * eye.y + xz * eye.z),
    -(yx * eye.x + yy * eye.y + yz * eye.z),
    -(zx * eye.x + zy * eye.y + zz * eye.z),
    1,
  ];
}

function compute8CornerDistance(bounds: Bounds3, camDir: Vec3, fovRad: number, aspect: number): { center: Vec3; dist: number; radius: number } {
  const cx = (bounds.min.x + bounds.max.x) / 2;
  const cy = (bounds.min.y + bounds.max.y) / 2;
  const cz = (bounds.min.z + bounds.max.z) / 2;
  const dx = bounds.max.x - bounds.min.x;
  const dy = bounds.max.y - bounds.min.y;
  const dz = bounds.max.z - bounds.min.z;
  const radius = Math.max(1, Math.hypot(dx, dy, dz) / 2);

  // Build camera basis (right, up, forward = -camDir)
  let rx = camDir.z, rz = -camDir.x;
  const rLen = Math.hypot(rx, rz) || 1;
  rx /= rLen; rz /= rLen;
  const ux = -camDir.y * rx;
  const uy = camDir.z * rx - camDir.x * rz;
  const uz = -camDir.y * rz;

  const tanV = Math.tan(fovRad / 2);
  const tanH = tanV * aspect;
  let requiredDist = radius;

  const xs = [bounds.min.x, bounds.max.x];
  const ys = [bounds.min.y, bounds.max.y];
  const zs = [bounds.min.z, bounds.max.z];
  for (const x of xs) {
    for (const y of ys) {
      for (const z of zs) {
        const vx = x - cx, vy = y - cy, vz = z - cz;
        const projRight = Math.abs(vx * rx + vz * rz);
        const projUp = Math.abs(vx * ux + vy * uy + vz * uz);
        const projDepth = vx * camDir.x + vy * camDir.y + vz * camDir.z;
        const dH = projDepth + projRight / (tanH * 0.86);
        const dV = projDepth + projUp / (tanV * 0.86);
        requiredDist = Math.max(requiredDist, dH, dV);
      }
    }
  }
  return { center: { x: cx, y: cy, z: cz }, dist: Math.max(2, requiredDist), radius };
}

function packMeshForTransfer(m: PackedMeshBuffers) {
  return {
    indexCount: m.indices.length,
    posB64: Buffer.from(m.positions.buffer, m.positions.byteOffset, m.positions.byteLength).toString("base64"),
    uvB64: Buffer.from(m.uvs.buffer, m.uvs.byteOffset, m.uvs.byteLength).toString("base64"),
    colB64: Buffer.from(m.colors.buffer, m.colors.byteOffset, m.colors.byteLength).toString("base64"),
    idxB64: Buffer.from(m.indices.buffer, m.indices.byteOffset, m.indices.byteLength).toString("base64"),
  };
}

/** 2x2 crisp box downsample (used after 2x supersampled WebGL2 render to eliminate thin-fence/leaf shimmer). */
function downsample2x(srcRgba: Uint8Array, srcW: number, srcH: number): { width: number; height: number; data: Uint8Array } {
  const outW = Math.floor(srcW / 2);
  const outH = Math.floor(srcH / 2);
  const out = new Uint8Array(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const i00 = ((y * 2) * srcW + (x * 2)) * 4;
      const i10 = ((y * 2) * srcW + (x * 2 + 1)) * 4;
      const i01 = ((y * 2 + 1) * srcW + (x * 2)) * 4;
      const i11 = ((y * 2 + 1) * srcW + (x * 2 + 1)) * 4;
      const d = (y * outW + x) * 4;
      out[d] = (srcRgba[i00]! + srcRgba[i10]! + srcRgba[i01]! + srcRgba[i11]! + 2) >> 2;
      out[d + 1] = (srcRgba[i00 + 1]! + srcRgba[i10 + 1]! + srcRgba[i01 + 1]! + srcRgba[i11 + 1]! + 2) >> 2;
      out[d + 2] = (srcRgba[i00 + 2]! + srcRgba[i10 + 2]! + srcRgba[i01 + 2]! + srcRgba[i11 + 2]! + 2) >> 2;
      out[d + 3] = 255;
    }
  }
  return { width: outW, height: outH, data: out };
}

export class PersistentWebGLRenderer {
  private browser: Browser | null = null;
  private page: Page | null = null;

  async init(): Promise<void> {
    if (this.page) return;
    const executablePath = detectLocalBrowserPath();
    this.browser = await chromium.launch({
      executablePath,
      headless: true,
      args: [
        "--enable-unsafe-swiftshader",
        "--ignore-gpu-blocklist",
        "--disable-gpu-sandbox",
        "--no-sandbox",
      ],
    });
    const context = await this.browser.newContext({ viewport: { width: 1600, height: 1200 } });
    this.page = await context.newPage();
    await this.page.setContent(RENDER_PAGE_HTML, { waitUntil: "load" });
  }

  async loadScene(scene: BuiltSceneMeshes): Promise<void> {
    await this.init();
    const payload = {
      atlasPngB64: Buffer.from(scene.atlasPng).toString("base64"),
      opaque: packMeshForTransfer(scene.opaque),
      transparent: packMeshForTransfer(scene.transparent),
      overlay: packMeshForTransfer(scene.overlay),
    };
    await this.page!.evaluate((p) => (globalThis as unknown as { __loadScene(arg: unknown): Promise<boolean> }).__loadScene(p), payload);
  }

  async renderCamera(
    bounds: Bounds3,
    camera: CameraSpec,
    outWidth = 640,
    outHeight = 480,
    bgColor: readonly [number, number, number] = [0.10, 0.13, 0.18],
  ): Promise<RenderedView> {
    await this.init();
    const fovRad = ((camera.fovDeg ?? 40) * Math.PI) / 180;
    const aspect = outWidth / outHeight;
    const azRad = (camera.azimuthDeg * Math.PI) / 180;
    const elRad = (camera.elevationDeg * Math.PI) / 180;

    const camDir: Vec3 = {
      x: Math.sin(azRad) * Math.cos(elRad),
      y: Math.sin(elRad),
      z: Math.cos(azRad) * Math.cos(elRad),
    };

    const { center: boxCenter, dist: initialDist, radius } = compute8CornerDistance(bounds, camDir, fovRad, aspect);
    const center: Vec3 = boxCenter;

    const buildMvp = (dist: number): number[] => {
      const eye: Vec3 =
        camera.eyeLevelMeters !== undefined
          ? {
              x: center.x + Math.sin(azRad) * dist,
              y: (camera.eyeAnchorY ?? bounds.min.y) + camera.eyeLevelMeters + Math.max(0, (bounds.max.y - (camera.eyeAnchorY ?? bounds.min.y) - 12) * 0.08),
              z: center.z + Math.cos(azRad) * dist,
            }
          : {
              x: center.x + camDir.x * dist,
              y: center.y + camDir.y * dist,
              z: center.z + camDir.z * dist,
            };
      const near = Math.max(0.2, dist - radius * 2.5);
      const far = dist + radius * 3.8 + 48;
      const proj = mat4Perspective(fovRad, aspect, near, far);
      const view = mat4LookAt(eye, center);
      return mat4Mul(proj, view);
    };

    // 2–6 round low-res contour probe refinement: NEVER clip any roof/chimney edge, stably fill ~80–88% of viewport!
    let dist = initialDist;
    let fillRatio = 0;
    for (let round = 0; round < 6; round++) {
      const mvpProbe = buildMvp(dist);
      const probeRes = (await this.page!.evaluate(
        (opts) => (globalThis as unknown as { __renderShot(arg: unknown): { fillRatio: number; nonBg: number; touchesEdge: boolean } }).__renderShot(opts),
        { width: 160, height: 120, mvp: mvpProbe, bg: bgColor, probeOnly: true },
      )) as { fillRatio: number; nonBg: number; touchesEdge: boolean };
      fillRatio = probeRes.fillRatio;
      if (probeRes.nonBg < 10) break;
      if (probeRes.touchesEdge) {
        dist *= 1.18;
        continue;
      }
      if (fillRatio >= 0.87 && fillRatio <= 0.94) break;
      const targetFill = 0.91;
      const factor = Math.max(0.70, Math.min(1.35, fillRatio / targetFill));
      dist *= factor;
    }

    // Final 2x supersampled render -> crisp 2x2 downsample
    const ssW = outWidth * 2;
    const ssH = outHeight * 2;
    const mvpFinal = buildMvp(dist);
    const res = (await this.page!.evaluate(
      (opts) => (globalThis as unknown as { __renderShot(arg: unknown): { dataUrl: string } }).__renderShot(opts),
      { width: ssW, height: ssH, mvp: mvpFinal, bg: bgColor, probeOnly: false },
    )) as { dataUrl: string };

    const rawPng = new Uint8Array(Buffer.from(res.dataUrl.replace(/^data:image\/png;base64,/, ""), "base64"));
    const decoded = decodePng(rawPng);
    const ds = downsample2x(decoded.data as Uint8Array, decoded.width, decoded.height);

    // Non-black / non-blank pixel assertion
    const bgR = Math.round(bgColor[0] * 255), bgG = Math.round(bgColor[1] * 255), bgB = Math.round(bgColor[2] * 255);
    let nonBgPixels = 0;
    for (let i = 0; i < ds.data.length; i += 4) {
      if (Math.abs(ds.data[i]! - bgR) > 3 || Math.abs(ds.data[i + 1]! - bgG) > 3 || Math.abs(ds.data[i + 2]! - bgB) > 3) {
        nonBgPixels++;
      }
    }
    if (nonBgPixels < 25) {
      throw new Error(`Blank/black WebGL render detected for camera "${camera.label}" (${nonBgPixels} non-bg pixels)`);
    }

    const pngBytes = encodePng({ width: ds.width, height: ds.height, data: ds.data, channels: 4, depth: 8 });
    return { label: camera.label, width: ds.width, height: ds.height, rgba: ds.data, pngBytes, fillRatio };
  }

  async compose2x2CardCrisp(
    views: readonly RenderedView[],
    headerTitle: string,
    headerSub: string,
  ): Promise<Uint8Array> {
    await this.init();
    const dataUrl = (await this.page!.evaluate(
      (opts) => (globalThis as unknown as { __compose2x2Card(arg: unknown): Promise<string> }).__compose2x2Card(opts),
      {
        headerTitle,
        headerSub,
        panels: views.map((v) => ({ label: v.label, pngB64: Buffer.from(v.pngBytes).toString("base64") })),
      },
    )) as string;
    return new Uint8Array(Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ""), "base64"));
  }

  async composeLabeledImageCrisp(pngBytes: Uint8Array, title: string, subtitle?: string): Promise<Uint8Array> {
    await this.init();
    const dataUrl = (await this.page!.evaluate(
      (opts) => (globalThis as unknown as { __composeLabeledImage(arg: unknown): Promise<string> }).__composeLabeledImage(opts),
      { pngB64: Buffer.from(pngBytes).toString("base64"), title, subtitle },
    )) as string;
    return new Uint8Array(Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ""), "base64"));
  }

  async composePackCompareCrisp(opts: {
    title: string;
    subtitle: string;
    tilePx: number;
    cols: number;
    items: ReadonlyArray<{
      shortId: string;
      drift: "NONE" | "LOW" | "HIGH";
      metaStr: string;
      vanillaB64: string | null;
      packB64: string | null;
    }>;
  }): Promise<Uint8Array> {
    await this.init();
    const dataUrl = (await this.page!.evaluate(
      (arg) => (globalThis as unknown as { __composePackCompare(a: unknown): Promise<string> }).__composePackCompare(arg),
      opts,
    )) as string;
    return new Uint8Array(Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ""), "base64"));
  }

  async close(): Promise<void> {
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
      this.page = null;
    }
  }
}
