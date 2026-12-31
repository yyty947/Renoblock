import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { decode as decodePng, encode as encodePng } from "fast-png";
import type { Bounds3, Vec3 } from "@renoblock/contracts";
import type { BuiltSceneMeshes, OverlayLineBuffers, PackedMeshBuffers } from "./mesher.js";
import {
  DEFAULT_DAY_BG,
  OVERLAY_LINE_FRAGMENT_SHADER,
  OVERLAY_LINE_VERTEX_SHADER,
  UNCLIPPED_MAX,
  UNCLIPPED_MIN,
  VOXEL_FRAGMENT_SHADER,
  VOXEL_VERTEX_SHADER,
} from "./shaders.js";

export class BrowserUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrowserUnavailableError";
  }
}

export interface CameraSpec {
  readonly label: string;
  readonly azimuthDeg: number; // 0 = +Z (south), 90 = +X (east), 180 = -Z (north), 270 = -X (west)
  readonly elevationDeg: number; // degrees above horizontal
  readonly eyeLevelMeters?: number; // When set (e.g. 1.62), anchors eye height to (eyeAnchorY ?? activeBounds.min.y) + eyeLevelMeters
  readonly eyeAnchorY?: number;
  readonly fovDeg?: number;
  /** Optional explicit 1st-person / interior free camera position (paired with `lookAt`, bypasses orbit auto-framing). */
  readonly eye?: Vec3;
  readonly lookAt?: Vec3;
}

export interface RenderShotOptions {
  readonly clipBounds?: Bounds3;
  readonly offset?: Vec3;
  readonly nightMix?: number; // 0 = daylight, 1 = night warm-light (0ms toggle)
  readonly showLocks?: boolean;
  readonly showEntities?: boolean;
  readonly showDarkSpots?: boolean;
  readonly spectatorCull?: boolean;
  /** When true, skips iterative contour-probe framing pullback (keeps unclipped focusBounds framed tightly!). */
  readonly skipContourProbes?: boolean;
}

export interface FastCardPanelSpec {
  readonly label: string;
  readonly bounds: Bounds3;
  readonly camera: CameraSpec;
  readonly bgColor?: readonly [number, number, number];
  readonly clipBounds?: Bounds3;
  readonly offset?: Vec3;
  readonly nightMix?: number;
  readonly showLocks?: boolean;
  readonly showEntities?: boolean;
  readonly showDarkSpots?: boolean;
  readonly spectatorCull?: boolean;
  /** When true, skips iterative contour-probe framing pullback (keeps unclipped focusBounds framed tightly!). */
  readonly skipContourProbes?: boolean;
}

export interface FastCardRenderOptions {
  readonly panelWidth?: number; // default 800 for 2x2 (1624x1338 ~1080p), 1280 for single-panel close-up
  readonly panelHeight?: number; // default 600 for 2x2, 960 for single-panel close-up
  readonly format?: "jpeg" | "png"; // default "jpeg"
  readonly jpegQuality?: number; // default 0.90
  readonly maxBytes?: number; // default 350 * 1024 (350 KiB; base64 ~467 KiB, safely < AGY 1 MiB cap)
  readonly contourProbes?: number; // default 4 (fast in-browser 160x120 probes with zero CDP round trips)
  /** GPU supersampling factor: "auto" (default: 2x on GPU, auto-clamped on SwiftShader/small MAX_RENDERBUFFER_SIZE) or 1..2. */
  readonly supersample?: number | "auto";
}

export interface FastCardRenderResult {
  readonly bytes: Uint8Array;
  readonly mimeType: "image/jpeg" | "image/png";
  readonly width: number;
  readonly height: number;
  readonly qualityUsed?: number;
  readonly supersampleUsed?: number;
  readonly isSoftwareRenderer?: boolean;
}

export interface FastSeparateRenderOptions {
  readonly panelWidth?: number; // default 1280
  readonly panelHeight?: number; // default 960
  readonly format?: "jpeg" | "png"; // default "jpeg"
  readonly jpegQuality?: number; // default 0.90
  /** Total byte cap across ALL returned images (default 600 KiB -> <=800 KiB base64, safely inside AGY 1 MiB CallToolResult cap). */
  readonly totalMaxBytes?: number;
  readonly maxBytesPerImage?: number;
  readonly contourProbes?: number; // default 4
  readonly supersample?: number | "auto";
}

export interface FastSeparateImageItem {
  readonly label: string;
  readonly bytes: Uint8Array;
  readonly mimeType: "image/jpeg" | "image/png";
  readonly width: number;
  readonly height: number;
  readonly qualityUsed?: number;
}

export interface FastSeparateImagesResult {
  readonly images: readonly FastSeparateImageItem[];
  readonly totalBytes: number;
  readonly supersampleUsed?: number;
  readonly isSoftwareRenderer?: boolean;
}

export interface RenderedView {
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
  readonly pngBytes: Uint8Array;
  readonly fillRatio: number;
}

function getWindowsBrowserCandidates(): string[] {
  const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  return [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    path.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
    "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
    "C:\\Program Files (x86)\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
    path.join(localAppData, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
  ];
}

const BROWSER_CANDIDATES_UNIX = [
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/brave-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
];

export function detectLocalBrowserPathOrNull(): string | null {
  const envPath = process.env.RENOBLOCK_BROWSER_PATH;
  if (envPath && fs.existsSync(envPath)) return envPath;
  const list = process.platform === "win32" ? getWindowsBrowserCandidates() : BROWSER_CANDIDATES_UNIX;
  for (const p of list) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function detectLocalBrowserPath(): string {
  const found = detectLocalBrowserPathOrNull();
  if (found) return found;
  throw new BrowserUnavailableError(
    "No local Edge/Chrome/Brave executable found for Playwright WebGL2 rendering. Install Edge/Chrome or set RENOBLOCK_BROWSER_PATH.",
  );
}

// Inline minimal WebGL2 renderer HTML using shared @renoblock/render/shaders (aLight + uNightMix + GPU clip + detached overlays + fast in-browser JPEG card!)
const RENDER_PAGE_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#161a22;overflow:hidden;}</style></head>
<body>
<canvas id="c" width="800" height="600"></canvas>
<script>
const canvas = document.getElementById('c');
const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true, alpha: false });
if (!gl) throw new Error('WebGL2 unavailable');

const VS = ${JSON.stringify(VOXEL_VERTEX_SHADER)};
const FS = ${JSON.stringify(VOXEL_FRAGMENT_SHADER)};
const LINE_VS = ${JSON.stringify(OVERLAY_LINE_VERTEX_SHADER)};
const LINE_FS = ${JSON.stringify(OVERLAY_LINE_FRAGMENT_SHADER)};

function compile(type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
  return s;
}
function linkProg(vsSrc, fsSrc) {
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl.VERTEX_SHADER, vsSrc));
  gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fsSrc));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  return p;
}

const prog = linkProg(VS, FS);
const uMvpLoc = gl.getUniformLocation(prog, 'uMvp');
const uOffsetLoc = gl.getUniformLocation(prog, 'uOffset');
const uAtlasLoc = gl.getUniformLocation(prog, 'uAtlas');
const uAlphaLoc = gl.getUniformLocation(prog, 'uAlphaCutoff');
const uNightMixLoc = gl.getUniformLocation(prog, 'uNightMix');
const uNightTempLoc = gl.getUniformLocation(prog, 'uNightTemp');
const uDayLightMixLoc = gl.getUniformLocation(prog, 'uDayLightMix');
const uFocusModeLoc = gl.getUniformLocation(prog, 'uFocusMode');
const uClipMinLoc = gl.getUniformLocation(prog, 'uClipMin');
const uClipMaxLoc = gl.getUniformLocation(prog, 'uClipMax');

const lineProg = linkProg(LINE_VS, LINE_FS);
const uLineMvpLoc = gl.getUniformLocation(lineProg, 'uMvp');
const uLineOffsetLoc = gl.getUniformLocation(lineProg, 'uOffset');
const uLineClipMinLoc = gl.getUniformLocation(lineProg, 'uClipMin');
const uLineClipMaxLoc = gl.getUniformLocation(lineProg, 'uClipMax');

const dbgExt = gl.getExtension('WEBGL_debug_renderer_info');
const glRendererStr = String(dbgExt ? gl.getParameter(dbgExt.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) || '');
const isSoftwareRenderer = /(swiftshader|llvmpipe|softpipe|microsoft basic|software)/i.test(glRendererStr);
const maxRenderbufferSize = Math.max(1024, Number(gl.getParameter(gl.MAX_RENDERBUFFER_SIZE)) || 2048);

let atlasTex = null;
let sceneBuffers = {
  opaque: null,
  transparent: null,
  locks: null,
  entities: null,
  darkSpotsQuads: null,
  darkSpotsLines: null,
  legacyOverlay: null,
};

function decodeB64Bytes(b64) {
  if (typeof Uint8Array.fromBase64 === 'function') {
    return Uint8Array.fromBase64(b64);
  }
  const bin = atob(b64);
  const len = bin.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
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
  const buffers = [];

  const bPos = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, bPos);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(posBytes.buffer, posBytes.byteOffset, posBytes.byteLength / 4), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
  buffers.push(bPos);

  const bUv = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, bUv);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(uvBytes.buffer, uvBytes.byteOffset, uvBytes.byteLength / 4), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);
  buffers.push(bUv);

  const bCol = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, bCol);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(colBytes.buffer, colBytes.byteOffset, colBytes.byteLength / 4), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 0, 0);
  buffers.push(bCol);

  if (m.lightB64) {
    const lightBytes = decodeB64Bytes(m.lightB64);
    const bLight = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, bLight);
    gl.bufferData(gl.ARRAY_BUFFER, lightBytes, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 2, gl.UNSIGNED_BYTE, true, 0, 0);
    buffers.push(bLight);
  } else {
    gl.disableVertexAttribArray(3);
    gl.vertexAttrib2f(3, 0.0, 1.0);
  }

  if (m.normB64) {
    const normBytes = decodeB64Bytes(m.normB64);
    const bNorm = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, bNorm);
    gl.bufferData(gl.ARRAY_BUFFER, new Int8Array(normBytes.buffer, normBytes.byteOffset, normBytes.byteLength), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(4);
    gl.vertexAttribPointer(4, 3, gl.BYTE, true, 0, 0);
    buffers.push(bNorm);
  } else {
    gl.disableVertexAttribArray(4);
    gl.vertexAttrib3f(4, 0.0, 0.0, 0.0);
  }

  const bIdx = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, bIdx);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(idxBytes.buffer, idxBytes.byteOffset, idxBytes.byteLength / 4), gl.STATIC_DRAW);
  buffers.push(bIdx);

  gl.bindVertexArray(null);
  return { vao, buffers, indexCount: m.indexCount };
}

function uploadLines(l) {
  if (!l || l.vertexCount === 0) return null;
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const posBytes = decodeB64Bytes(l.posB64);
  const colBytes = decodeB64Bytes(l.colB64);

  const bPos = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, bPos);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(posBytes.buffer, posBytes.byteOffset, posBytes.byteLength / 4), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);

  const bCol = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, bCol);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(colBytes.buffer, colBytes.byteOffset, colBytes.byteLength / 4), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0);

  gl.bindVertexArray(null);
  return { vao, buffers: [bPos, bCol], vertexCount: l.vertexCount };
}

function disposeMesh(entry) {
  if (!entry) return;
  gl.deleteVertexArray(entry.vao);
  for (const b of entry.buffers) gl.deleteBuffer(b);
}

window.__loadScene = async (payload) => {
  disposeMesh(sceneBuffers.opaque);
  disposeMesh(sceneBuffers.transparent);
  disposeMesh(sceneBuffers.locks);
  disposeMesh(sceneBuffers.entities);
  disposeMesh(sceneBuffers.darkSpotsQuads);
  disposeMesh(sceneBuffers.darkSpotsLines);
  disposeMesh(sceneBuffers.legacyOverlay);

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
    locks: uploadMesh(payload.locks),
    entities: uploadMesh(payload.entities),
    darkSpotsQuads: uploadMesh(payload.darkSpotsQuads),
    darkSpotsLines: uploadLines(payload.darkSpotsLines),
    legacyOverlay: uploadMesh(payload.legacyOverlay),
  };
  return true;
};

function drawScenePass(opts) {
  const { width, height, mvp, bg } = opts;
  const offset = opts.offset || [0, 0, 0];
  const clipMin = opts.clipMin || [${UNCLIPPED_MIN.join(",")}];
  const clipMax = opts.clipMax || [${UNCLIPPED_MAX.join(",")}];
  const nightMix = opts.nightMix || 0.0;
  const showLocks = opts.showLocks !== false;
  const showEntities = opts.showEntities !== false;
  const showDarkSpots = opts.showDarkSpots === true;
  const spectatorCull = opts.spectatorCull === true;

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
  const mvpArr = new Float32Array(mvp);
  gl.uniformMatrix4fv(uMvpLoc, false, mvpArr);
  gl.uniform3f(uOffsetLoc, offset[0], offset[1], offset[2]);
  gl.uniform3f(uClipMinLoc, clipMin[0], clipMin[1], clipMin[2]);
  gl.uniform3f(uClipMaxLoc, clipMax[0], clipMax[1], clipMax[2]);
  if (uNightTempLoc) gl.uniform1f(uNightTempLoc, 0.0);
  if (uDayLightMixLoc) gl.uniform1f(uDayLightMixLoc, 0.0);
  if (uFocusModeLoc) gl.uniform1i(uFocusModeLoc, 0);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, atlasTex);
  gl.uniform1i(uAtlasLoc, 0);

  // Pass 1: Opaque + alpha-tested cutout geometry
  if (sceneBuffers.opaque) {
    if (spectatorCull) {
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);
      gl.frontFace(gl.CCW);
    } else {
      gl.disable(gl.CULL_FACE);
    }
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    gl.uniform1f(uAlphaLoc, 0.5);
    gl.uniform1f(uNightMixLoc, nightMix);
    gl.bindVertexArray(sceneBuffers.opaque.vao);
    gl.drawElements(gl.TRIANGLES, sceneBuffers.opaque.indexCount, gl.UNSIGNED_INT, 0);
  }

  // Pass 2: Semi-transparent blocks (stained glass, water, ice)
  // Positive polygon offset pushes coplanar translucent faces slightly behind opaque Pass 1 faces
  // (eliminates diagonal triangle z-fighting against coplanar slabs, stairs, trapdoors, and pistons).
  gl.disable(gl.CULL_FACE);
  if (sceneBuffers.transparent) {
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(1.0, 1.0);
    gl.uniform1f(uAlphaLoc, 0.02);
    gl.uniform1f(uNightMixLoc, nightMix);
    gl.bindVertexArray(sceneBuffers.transparent.vao);
    gl.drawElements(gl.TRIANGLES, sceneBuffers.transparent.indexCount, gl.UNSIGNED_INT, 0);
    gl.disable(gl.POLYGON_OFFSET_FILL);
  }

  // Pass 3: Detached dynamic overlays (uNightMix = 0.0 so locks/darkspots/entities stay vivid at night!)
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  gl.depthMask(false);
  gl.uniform1f(uAlphaLoc, 0.01);
  gl.uniform1f(uNightMixLoc, 0.0);

  const hasDetached = Boolean(sceneBuffers.locks || sceneBuffers.entities);
  if (showLocks && sceneBuffers.locks) {
    gl.bindVertexArray(sceneBuffers.locks.vao);
    gl.drawElements(gl.TRIANGLES, sceneBuffers.locks.indexCount, gl.UNSIGNED_INT, 0);
  }
  if (showEntities && sceneBuffers.entities) {
    gl.bindVertexArray(sceneBuffers.entities.vao);
    gl.drawElements(gl.TRIANGLES, sceneBuffers.entities.indexCount, gl.UNSIGNED_INT, 0);
  }
  if (!hasDetached && sceneBuffers.legacyOverlay && (showLocks || showEntities)) {
    gl.bindVertexArray(sceneBuffers.legacyOverlay.vao);
    gl.drawElements(gl.TRIANGLES, sceneBuffers.legacyOverlay.indexCount, gl.UNSIGNED_INT, 0);
  }
  if (showDarkSpots && sceneBuffers.darkSpotsQuads) {
    gl.bindVertexArray(sceneBuffers.darkSpotsQuads.vao);
    gl.drawElements(gl.TRIANGLES, sceneBuffers.darkSpotsQuads.indexCount, gl.UNSIGNED_INT, 0);
  }
  if (showDarkSpots && sceneBuffers.darkSpotsLines) {
    gl.useProgram(lineProg);
    gl.uniformMatrix4fv(uLineMvpLoc, false, mvpArr);
    gl.uniform3f(uLineOffsetLoc, offset[0], offset[1], offset[2]);
    gl.uniform3f(uLineClipMinLoc, clipMin[0], clipMin[1], clipMin[2]);
    gl.uniform3f(uLineClipMaxLoc, clipMax[0], clipMax[1], clipMax[2]);
    gl.bindVertexArray(sceneBuffers.darkSpotsLines.vao);
    gl.drawArrays(gl.LINES, 0, sceneBuffers.darkSpotsLines.vertexCount);
  }

  gl.depthMask(true);
}

function probeViewportPixels(width, height, bg) {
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
  const cxNorm = maxX >= minX ? ((minX + maxX + 1) * 0.5) / width - 0.5 : 0;
  const cyNorm = maxY >= minY ? ((minY + maxY + 1) * 0.5) / height - 0.5 : 0;
  const touchesEdge = nonBg > 0 && (minX <= 3 || maxX >= width - 4 || minY <= 3 || maxY >= height - 4);
  return { fillRatio: Math.max(spanX, spanY), nonBg, touchesEdge, cxNorm, cyNorm };
}

window.__inspectGlState = () => ({
  error: gl.getError(),
  polygonOffsetFillEnabled: gl.isEnabled(gl.POLYGON_OFFSET_FILL),
  polygonOffsetFactor: Number(gl.getParameter(gl.POLYGON_OFFSET_FACTOR)),
  polygonOffsetUnits: Number(gl.getParameter(gl.POLYGON_OFFSET_UNITS)),
});

window.__renderShot = (opts) => {
  drawScenePass(opts);
  gl.finish();
  if (opts.probeOnly) {
    return probeViewportPixels(opts.width, opts.height, opts.bg);
  }
  return { dataUrl: canvas.toDataURL('image/png') };
};

// In-browser matrix helpers so fast multi-panel JPEG cards execute with ZERO intermediate CDP round trips!
function bMat4Mul(a, b) {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        a[0 * 4 + row] * b[col * 4 + 0] +
        a[1 * 4 + row] * b[col * 4 + 1] +
        a[2 * 4 + row] * b[col * 4 + 2] +
        a[3 * 4 + row] * b[col * 4 + 3];
    }
  }
  return out;
}
function bMat4Persp(fovRad, aspect, near, far) {
  const f = 1 / Math.tan(fovRad / 2);
  const nf = 1 / (near - far);
  return [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0];
}
function bMat4LookAt(eye, center) {
  let zx = eye.x - center.x, zy = eye.y - center.y, zz = eye.z - center.z;
  let zLen = Math.hypot(zx, zy, zz);
  if (zLen < 1e-5) { zz = 1; zLen = 1; }
  zx /= zLen; zy /= zLen; zz /= zLen;
  let xx = zz, xy = 0, xz = -zx;
  let xLen = Math.hypot(xx, xy, xz);
  if (xLen < 1e-5) {
    xx = -zy; xy = zx; xz = 0;
    xLen = Math.hypot(xx, xy, xz) || 1;
  }
  xx /= xLen; xy /= xLen; xz /= xLen;
  const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
  return [
    xx, yx, zx, 0, xy, yy, zy, 0, xz, yz, zz, 0,
    -(xx * eye.x + xy * eye.y + xz * eye.z),
    -(yx * eye.x + yy * eye.y + yz * eye.z),
    -(zx * eye.x + zy * eye.y + zz * eye.z),
    1,
  ];
}
function bComputeCameraBasis(p) {
  let zx = p.camDir.x, zy = p.camDir.y, zz = p.camDir.z;
  const zLen = Math.hypot(zx, zy, zz) || 1;
  zx /= zLen; zy /= zLen; zz /= zLen;
  let rx = zz, ry = 0, rz = -zx;
  const rLen = Math.hypot(rx, rz) || 1;
  rx /= rLen; rz /= rLen;
  const ux = zy * rz - zz * ry;
  const uy = zz * rx - zx * rz;
  const uz = zx * ry - zy * rx;
  return { right: { x: rx, y: 0, z: rz }, up: { x: ux, y: uy, z: uz } };
}
function bRefineFraming(p, rounds) {
  if (p.fixedMvp) return p.fixedMvp;
  if (p.skipContourProbes || !rounds) return bBuildMvp(p, p.initialDist);
  let dist = p.initialDist;
  let pulledBack = false;
  const center = { x: p.center.x, y: p.center.y, z: p.center.z };
  const basis = bComputeCameraBasis(p);
  const tanHalfFov = Math.tan(p.fovRad * 0.5);
  const probeP = { ...p, center };

  for (let r = 0; r < rounds; r++) {
    const mvpProbe = bBuildMvp(probeP, dist);
    drawScenePass({
      width: 160, height: 120, mvp: mvpProbe, bg: p.bg,
      clipMin: p.clipMin, clipMax: p.clipMax, offset: p.offset,
      nightMix: 0.0, showLocks: p.showLocks, showEntities: p.showEntities, showDarkSpots: false,
      spectatorCull: p.spectatorCull === true,
    });
    const pr = probeViewportPixels(160, 120, p.bg);
    if (pr.nonBg < 10) break;

    // Always re-center lookAt target on actual rendered pixel centroid (eliminates top/bottom dead sky!)
    const centered = Math.abs(pr.cxNorm) <= 0.035 && Math.abs(pr.cyNorm) <= 0.035;
    if (!centered) {
      const visH = 2 * dist * tanHalfFov;
      const visW = visH * p.aspect;
      const damp = pr.touchesEdge ? 0.60 : 0.85;
      center.x += basis.right.x * (pr.cxNorm * visW * damp);
      center.z += basis.right.z * (pr.cxNorm * visW * damp);
      if (p.eyeLevelMeters === undefined) {
        center.x += basis.up.x * (pr.cyNorm * visH * damp);
        center.y += basis.up.y * (pr.cyNorm * visH * damp);
        center.z += basis.up.z * (pr.cyNorm * visH * damp);
      }
    }

    if (pr.touchesEdge) {
      dist *= 1.10;
      if (centered) pulledBack = true;
      continue;
    }
    if (pulledBack && centered) break;
    if (!pulledBack) {
      if (pr.fillRatio >= 0.89 && pr.fillRatio <= 0.95 && centered) break;
      const targetFill = 0.92;
      dist *= Math.max(0.66, Math.min(1.25, pr.fillRatio / targetFill));
    }
  }
  return bBuildMvp(probeP, dist);
}
function bBuildMvp(p, dist) {
  const eye = p.eyeLevelMeters !== undefined
    ? {
        x: p.center.x + Math.sin(p.azRad) * dist,
        y: p.eyeAnchorY + p.eyeLevelMeters + Math.max(0, (p.boundsMaxY - p.eyeAnchorY - 12) * 0.08),
        z: p.center.z + Math.cos(p.azRad) * dist,
      }
    : {
        x: p.center.x + p.camDir.x * dist,
        y: p.center.y + p.camDir.y * dist,
        z: p.center.z + p.camDir.z * dist,
      };
  const near = Math.max(0.2, dist - p.radius * 2.5);
  const far = dist + p.radius * 3.8 + 48;
  return bMat4Mul(bMat4Persp(p.fovRad, p.aspect, near, far), bMat4LookAt(eye, p.center));
}

// Crisp vector sans-serif Canvas2D compositor (Segoe UI / Microsoft YaHei)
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

window.__renderFastCardJpeg = (opts) => {
  const { panels, headerTitle, headerSub, pw, ph, format, quality, maxBytes, contourProbes, supersample } = opts;
  const pad = 8, gap = 8, headerH = 54, panelTitleH = 30;
  const cellW = pw, cellH = ph + panelTitleH;
  const cols = panels.length === 1 ? 1 : 2;
  const rows = Math.ceil(panels.length / cols);
  const W = pad * 2 + cellW * cols + (cols - 1) * gap;
  const H = pad * 2 + headerH + cellH * rows + (rows - 1) * gap;

  // Compute safe GPU supersampling factor (Option A+ D-21):
  // Hardware GPU -> 2x SSAA (clamped to MAX_RENDERBUFFER_SIZE & 2560px);
  // Software renderer (SwiftShader/llvmpipe) -> 2x up to 800x600 (1600x1200 internal), 1.5x for larger panels so weak CPUs stay <1s!
  let effSs = supersample === 'auto' || supersample === undefined ? 2.0 : Math.max(1.0, Math.min(2.0, Number(supersample) || 1.0));
  if (supersample === 'auto' || supersample === undefined) {
    if (isSoftwareRenderer && (pw > 800 || ph > 600)) {
      effSs = 1.5;
    }
  }
  const hardDimCap = Math.min(maxRenderbufferSize, isSoftwareRenderer ? 2048 : 2560);
  const maxFitSs = Math.min(hardDimCap / Math.max(1, pw), hardDimCap / Math.max(1, ph));
  effSs = Math.max(1.0, Math.min(effSs, maxFitSs));
  const ssW = Math.max(pw, Math.round(pw * effSs));
  const ssH = Math.max(ph, Math.round(ph * effSs));

  c2d.width = W; c2d.height = H;
  ctx2d.fillStyle = '#10141b';
  ctx2d.fillRect(0, 0, W, H);
  ctx2d.fillStyle = '#1b2230';
  ctx2d.fillRect(0, 0, W, headerH);
  ctx2d.textBaseline = 'middle';
  ctx2d.textAlign = 'left';
  ctx2d.fillStyle = '#f4f8ff';
  ctx2d.font = '700 20px ' + FONT_STACK;
  ctx2d.fillText(headerTitle, 14, 20, W - 28);
  ctx2d.fillStyle = '#a3b3c9';
  ctx2d.font = '500 13px ' + FONT_STACK;
  ctx2d.fillText(headerSub, 14, 41, W - 28);

  for (let i = 0; i < panels.length; i++) {
    const p = panels[i];
    const mvpFinal = bRefineFraming(p, contourProbes || 0);
    drawScenePass({
      width: ssW, height: ssH, mvp: mvpFinal, bg: p.bg,
      clipMin: p.clipMin, clipMax: p.clipMax, offset: p.offset,
      nightMix: p.nightMix, showLocks: p.showLocks, showEntities: p.showEntities, showDarkSpots: p.showDarkSpots,
      spectatorCull: p.spectatorCull === true,
    });
    gl.finish();

    const col = i % cols, row = Math.floor(i / cols);
    const cx = pad + col * (cellW + gap);
    const cy = pad + headerH + row * (cellH + gap);
    ctx2d.fillStyle = '#232c3b';
    ctx2d.fillRect(cx, cy, cellW, panelTitleH);
    ctx2d.fillStyle = '#eef4fc';
    ctx2d.font = '600 15px ' + FONT_STACK;
    ctx2d.textAlign = 'center';
    ctx2d.fillText(p.label, cx + cellW / 2, cy + panelTitleH / 2, cellW - 14);
    ctx2d.imageSmoothingEnabled = effSs > 1.01;
    ctx2d.imageSmoothingQuality = 'high';
    ctx2d.drawImage(canvas, 0, 0, ssW, ssH, cx, cy + panelTitleH, pw, ph);
  }

  if (format === 'png') {
    return { dataUrl: c2d.toDataURL('image/png'), width: W, height: H, mimeType: 'image/png', supersampleUsed: Number(effSs.toFixed(2)), isSoftwareRenderer };
  }

  const baseQ = quality || 0.90;
  const qualities = [baseQ, Math.min(baseQ, 0.85), 0.80, 0.74, 0.66];
  const uniqueQ = [...new Set(qualities)];
  let chosenUrl = '';
  let chosenQ = uniqueQ[0];
  for (const q of uniqueQ) {
    const url = c2d.toDataURL('image/jpeg', q);
    const b64Len = url.length - 'data:image/jpeg;base64,'.length;
    const approxBytes = Math.floor((b64Len * 3) / 4);
    chosenUrl = url;
    chosenQ = q;
    if (!maxBytes || approxBytes <= maxBytes) break;
  }
  return { dataUrl: chosenUrl, width: W, height: H, mimeType: 'image/jpeg', qualityUsed: chosenQ, supersampleUsed: Number(effSs.toFixed(2)), isSoftwareRenderer };
};

window.__renderFastSeparateJpegs = (opts) => {
  const { panels, headerSub, pw, ph, format, quality, totalMaxBytes, maxBytesPerImage, contourProbes, supersample } = opts;
  const headerH = 44;
  const W = pw;
  const H = ph + headerH;

  let effSs = supersample === 'auto' || supersample === undefined ? 2.0 : Math.max(1.0, Math.min(2.0, Number(supersample) || 1.0));
  if (supersample === 'auto' || supersample === undefined) {
    if (isSoftwareRenderer && (pw > 800 || ph > 600)) {
      effSs = 1.5;
    }
  }
  const hardDimCap = Math.min(maxRenderbufferSize, isSoftwareRenderer ? 2048 : 2560);
  const maxFitSs = Math.min(hardDimCap / Math.max(1, pw), hardDimCap / Math.max(1, ph));
  effSs = Math.max(1.0, Math.min(effSs, maxFitSs));
  const ssW = Math.max(pw, Math.round(pw * effSs));
  const ssH = Math.max(ph, Math.round(ph * effSs));

  c2d.width = W; c2d.height = H;
  const baseQ = quality || 0.90;
  const uniqueQ = [...new Set([baseQ, Math.min(baseQ, 0.86), 0.82, 0.76, 0.70, 0.62])];

  let remainingBudget = totalMaxBytes || 0;
  const results = [];

  for (let i = 0; i < panels.length; i++) {
    const p = panels[i];
    const mvpFinal = bRefineFraming(p, contourProbes || 0);
    drawScenePass({
      width: ssW, height: ssH, mvp: mvpFinal, bg: p.bg,
      clipMin: p.clipMin, clipMax: p.clipMax, offset: p.offset,
      nightMix: p.nightMix, showLocks: p.showLocks, showEntities: p.showEntities, showDarkSpots: p.showDarkSpots,
      spectatorCull: p.spectatorCull === true,
    });
    gl.finish();

    ctx2d.fillStyle = '#1b2230';
    ctx2d.fillRect(0, 0, W, headerH);
    ctx2d.textBaseline = 'middle';
    ctx2d.textAlign = 'left';
    ctx2d.fillStyle = '#f4f8ff';
    ctx2d.font = '700 18px ' + FONT_STACK;
    ctx2d.fillText(p.label, 12, 16, W - 24);
    if (headerSub) {
      ctx2d.fillStyle = '#9fb0c7';
      ctx2d.font = '500 12px ' + FONT_STACK;
      ctx2d.fillText(headerSub, 12, 34, W - 24);
    }
    ctx2d.imageSmoothingEnabled = effSs > 1.01;
    ctx2d.imageSmoothingQuality = 'high';
    ctx2d.drawImage(canvas, 0, 0, ssW, ssH, 0, headerH, pw, ph);

    if (format === 'png') {
      const url = c2d.toDataURL('image/png');
      results.push({ label: p.label, dataUrl: url, width: W, height: H, mimeType: 'image/png' });
      continue;
    }

    const leftCount = panels.length - i;
    const dynamicBudget = remainingBudget > 0 ? Math.floor(remainingBudget / leftCount) : 0;
    const imgCap = maxBytesPerImage && dynamicBudget > 0
      ? Math.min(maxBytesPerImage, dynamicBudget)
      : (maxBytesPerImage || dynamicBudget || 0);

    let chosenUrl = '';
    let chosenQ = uniqueQ[0];
    let chosenBytes = 0;
    for (const q of uniqueQ) {
      const url = c2d.toDataURL('image/jpeg', q);
      const b64Len = url.length - 'data:image/jpeg;base64,'.length;
      const approxBytes = Math.floor((b64Len * 3) / 4);
      chosenUrl = url;
      chosenQ = q;
      chosenBytes = approxBytes;
      if (!imgCap || approxBytes <= imgCap) break;
    }
    if (remainingBudget > 0) remainingBudget = Math.max(32768, remainingBudget - chosenBytes);
    results.push({ label: p.label, dataUrl: chosenUrl, width: W, height: H, mimeType: 'image/jpeg', qualityUsed: chosenQ });
  }

  return { images: results, supersampleUsed: Number(effSs.toFixed(2)), isSoftwareRenderer };
};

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
  let zLen = Math.hypot(zx, zy, zz);
  if (zLen < 1e-5) {
    zz = 1;
    zLen = 1;
  }
  zx /= zLen; zy /= zLen; zz /= zLen;

  // up = (0, 1, 0), falling back to (0, 0, 1) when looking straight up/down so cross(up, z) never degenerates!
  let xx = zz, xy = 0, xz = -zx;
  let xLen = Math.hypot(xx, xy, xz);
  if (xLen < 1e-5) {
    xx = -zy; xy = zx; xz = 0;
    xLen = Math.hypot(xx, xy, xz) || 1;
  }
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

  // Build camera basis (right, up = cross(camDir, right), forward = -camDir)
  let rx = camDir.z, rz = -camDir.x;
  const rLen = Math.hypot(rx, rz) || 1;
  rx /= rLen; rz /= rLen;
  const ux = camDir.y * rz;
  const uy = camDir.z * rx - camDir.x * rz;
  const uz = -camDir.y * rx;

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

function packMeshForTransfer(m: PackedMeshBuffers | undefined) {
  if (!m || m.indices.length === 0) return { indexCount: 0, posB64: "", uvB64: "", colB64: "", idxB64: "" };
  let normB64: string | undefined;
  if (m.normals && m.normals.length > 0) {
    const q = new Int8Array(m.normals.length);
    for (let i = 0; i < m.normals.length; i++) {
      q[i] = Math.max(-127, Math.min(127, Math.round(m.normals[i]! * 127)));
    }
    normB64 = Buffer.from(q.buffer, q.byteOffset, q.byteLength).toString("base64");
  }
  return {
    indexCount: m.indices.length,
    posB64: Buffer.from(m.positions.buffer, m.positions.byteOffset, m.positions.byteLength).toString("base64"),
    uvB64: Buffer.from(m.uvs.buffer, m.uvs.byteOffset, m.uvs.byteLength).toString("base64"),
    colB64: Buffer.from(m.colors.buffer, m.colors.byteOffset, m.colors.byteLength).toString("base64"),
    ...(m.lights && m.lights.byteLength > 0
      ? { lightB64: Buffer.from(m.lights.buffer, m.lights.byteOffset, m.lights.byteLength).toString("base64") }
      : {}),
    ...(normB64 ? { normB64 } : {}),
    idxB64: Buffer.from(m.indices.buffer, m.indices.byteOffset, m.indices.byteLength).toString("base64"),
  };
}

function packLinesForTransfer(l: OverlayLineBuffers | undefined) {
  if (!l || l.vertexCount === 0) return null;
  return {
    vertexCount: l.vertexCount,
    posB64: Buffer.from(l.positions.buffer, l.positions.byteOffset, l.positions.byteLength).toString("base64"),
    colB64: Buffer.from(l.colors.buffer, l.colors.byteOffset, l.colors.byteLength).toString("base64"),
  };
}

function toClipUniforms(clipBounds?: Bounds3): { clipMin: [number, number, number]; clipMax: [number, number, number] } {
  if (!clipBounds) {
    return {
      clipMin: [UNCLIPPED_MIN[0], UNCLIPPED_MIN[1], UNCLIPPED_MIN[2]],
      clipMax: [UNCLIPPED_MAX[0], UNCLIPPED_MAX[1], UNCLIPPED_MAX[2]],
    };
  }
  // Inclusive voxel range [min..max] occupies world space [min, max+1].
  // Because VOXEL_VERTEX_SHADER pulls `vWorldPos = wp - aNorm * 0.002` inward along each face normal,
  // exact [min, max+1] keeps voxel `max`'s top face (max+0.998) AND voxel `min`'s bottom face (min+0.002),
  // while cleanly discarding ceiling `max+1`'s bottom face (max+1.002) and sub-floor `min-1`'s top face (min-0.002)!
  return {
    clipMin: [clipBounds.min.x, clipBounds.min.y, clipBounds.min.z],
    clipMax: [clipBounds.max.x + 1, clipBounds.max.y + 1, clipBounds.max.z + 1],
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
    if (this.page && !this.page.isClosed() && this.browser?.isConnected()) return;
    await this.close().catch(() => {});
    const launchArgs = [
      "--enable-unsafe-swiftshader",
      "--ignore-gpu-blocklist",
      "--disable-gpu-sandbox",
      "--no-sandbox",
    ];
    const executablePath = detectLocalBrowserPathOrNull();
    if (executablePath) {
      this.browser = await chromium.launch({ executablePath, headless: true, args: launchArgs });
    } else {
      let launched: Browser | null = null;
      for (const channel of ["msedge", "chrome"] as const) {
        try {
          launched = await chromium.launch({ channel, headless: true, args: launchArgs });
          break;
        } catch {
          // Try next channel
        }
      }
      if (!launched) {
        throw new BrowserUnavailableError(
          "No local Edge/Chrome/Brave executable found for Playwright WebGL2 rendering. Install Edge/Chrome or set RENOBLOCK_BROWSER_PATH.",
        );
      }
      this.browser = launched;
    }
    const context = await this.browser.newContext({ viewport: { width: 1600, height: 1200 } });
    this.page = await context.newPage();
    await this.page.setContent(RENDER_PAGE_HTML, { waitUntil: "load" });
  }

  async loadScene(scene: BuiltSceneMeshes): Promise<void> {
    const buildPayload = (includeLocks: boolean) => {
      const hasDetached =
        (includeLocks && (scene.locksOverlay?.indices.length ?? 0) > 0) ||
        (scene.entitiesOverlay?.indices.length ?? 0) > 0;
      return {
        atlasPngB64: Buffer.from(scene.atlasPng).toString("base64"),
        opaque: packMeshForTransfer(scene.opaque),
        transparent: packMeshForTransfer(scene.transparent),
        locks: includeLocks ? packMeshForTransfer(scene.locksOverlay) : packMeshForTransfer(undefined),
        entities: packMeshForTransfer(scene.entitiesOverlay),
        darkSpotsQuads: packMeshForTransfer(scene.darkSpotsOverlay?.quads),
        darkSpotsLines: packLinesForTransfer(scene.darkSpotsOverlay?.lines),
        legacyOverlay: hasDetached
          ? { indexCount: 0, posB64: "", uvB64: "", colB64: "", idxB64: "" }
          : packMeshForTransfer(scene.overlay),
      };
    };

    // Guard Chromium CDP single-message limit (~64 MiB): drop massive locks overlay only if needed
    let payload = buildPayload(true);
    const estBytes =
      payload.opaque.posB64.length * 3 +
      payload.transparent.posB64.length * 3 +
      payload.locks.posB64.length * 3;
    if (estBytes > 56 * 1024 * 1024) {
      payload = buildPayload(false);
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      await this.init();
      try {
        await this.page!.evaluate(
          (p) => (globalThis as unknown as { __loadScene(arg: unknown): Promise<boolean> }).__loadScene(p),
          payload,
        );
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isClosedCrash =
          msg.includes("has been closed") ||
          msg.includes("Target crashed") ||
          msg.includes("Protocol error") ||
          this.page?.isClosed() ||
          !this.browser?.isConnected();
        if (attempt === 0 && isClosedCrash) {
          await this.close().catch(() => {});
          payload = buildPayload(false); // retry cleanly without oversized locks buffer
          continue;
        }
        throw err;
      }
    }
  }

  async renderCamera(
    bounds: Bounds3,
    camera: CameraSpec,
    outWidth = 640,
    outHeight = 480,
    bgColor: readonly [number, number, number] = [0.10, 0.13, 0.18],
    shotOpts: RenderShotOptions = {},
  ): Promise<RenderedView> {
    await this.init();
    const fovRad = ((camera.fovDeg ?? 40) * Math.PI) / 180;
    const aspect = outWidth / outHeight;
    const azRad = (camera.azimuthDeg * Math.PI) / 180;
    const elRad = (camera.elevationDeg * Math.PI) / 180;
    const { clipMin, clipMax } = toClipUniforms(shotOpts.clipBounds);
    const offset = shotOpts.offset ? [shotOpts.offset.x, shotOpts.offset.y, shotOpts.offset.z] : [0, 0, 0];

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

    // 2–6 round low-res contour probe refinement (bypassed cleanly for explicit 1st-person free camera eye+lookAt or unclipped focusBounds!)
    let dist = initialDist;
    let fillRatio = 0;
    let mvpFinal: number[];
    if (camera.eye && camera.lookAt) {
      const freeFov = (Math.max(20, Math.min(110, camera.fovDeg ?? 62)) * Math.PI) / 180;
      const far = Math.max(256, radius * 6 + 64);
      mvpFinal = mat4Mul(mat4Perspective(freeFov, aspect, 0.12, far), mat4LookAt(camera.eye, camera.lookAt));
    } else if (shotOpts.skipContourProbes) {
      mvpFinal = buildMvp(dist);
    } else {
      for (let round = 0; round < 6; round++) {
        const mvpProbe = buildMvp(dist);
        const probeRes = (await this.page!.evaluate(
          (opts) => (globalThis as unknown as { __renderShot(arg: unknown): { fillRatio: number; nonBg: number; touchesEdge: boolean } }).__renderShot(opts),
          {
            width: 160,
            height: 120,
            mvp: mvpProbe,
            bg: bgColor,
            clipMin,
            clipMax,
            offset,
            nightMix: 0,
            showLocks: shotOpts.showLocks,
            showEntities: shotOpts.showEntities,
            showDarkSpots: false,
            spectatorCull: shotOpts.spectatorCull === true,
            probeOnly: true,
          },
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
      mvpFinal = buildMvp(dist);
    }

    // Final 2x supersampled render -> crisp 2x2 downsample
    const ssW = outWidth * 2;
    const ssH = outHeight * 2;
    const res = (await this.page!.evaluate(
      (opts) => (globalThis as unknown as { __renderShot(arg: unknown): { dataUrl: string } }).__renderShot(opts),
      {
        width: ssW,
        height: ssH,
        mvp: mvpFinal,
        bg: bgColor,
        clipMin,
        clipMax,
        offset,
        nightMix: shotOpts.nightMix ?? 0,
        showLocks: shotOpts.showLocks,
        showEntities: shotOpts.showEntities,
        showDarkSpots: shotOpts.showDarkSpots,
        spectatorCull: shotOpts.spectatorCull === true,
        probeOnly: false,
      },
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

  /**
   * Fast single-CDP-call 1..4 panel GPU-supersampled JPEG/PNG card renderer (Option A+ D-21):
   * - Defaults to 800x600 per panel for 2x2 (1624x1338 ~1080p) and 1280x960 for single-panel close-ups
   * - Uses in-browser GPU 2x SSAA (auto-clamped on SwiftShader / small MAX_RENDERBUFFER_SIZE)
   * - Uses GPU uClipMin/uClipMax + 0ms uNightMix + detached overlay flags with adaptive JPEG <= 350 KiB.
   */
  async renderFastCardJpeg(
    panels: readonly FastCardPanelSpec[],
    headerTitle: string,
    headerSub: string,
    opts: FastCardRenderOptions = {},
  ): Promise<FastCardRenderResult> {
    await this.init();
    const isSingle = panels.length === 1;
    const pw = opts.panelWidth ?? (isSingle ? 1280 : 800);
    const ph = opts.panelHeight ?? (isSingle ? 960 : 600);
    const aspect = pw / ph;
    const format = opts.format ?? "jpeg";
    const quality = opts.jpegQuality ?? 0.90;
    const maxBytes = opts.maxBytes ?? 350 * 1024;
    const contourProbes = opts.contourProbes ?? 6;
    const supersample = opts.supersample ?? "auto";

    const preparedPanels = panels.map((p) => {
      const fovRad = ((p.camera.fovDeg ?? 40) * Math.PI) / 180;
      const azRad = (p.camera.azimuthDeg * Math.PI) / 180;
      const elRad = (p.camera.elevationDeg * Math.PI) / 180;
      const camDir: Vec3 = {
        x: Math.sin(azRad) * Math.cos(elRad),
        y: Math.sin(elRad),
        z: Math.cos(azRad) * Math.cos(elRad),
      };
      const { center, dist: initialDist, radius } = compute8CornerDistance(p.bounds, camDir, fovRad, aspect);
      const { clipMin, clipMax } = toClipUniforms(p.clipBounds);
      let fixedMvp: number[] | undefined;
      if (p.camera.eye && p.camera.lookAt) {
        const far = Math.max(256, radius * 6 + 64);
        const freeFov = (Math.max(20, Math.min(110, p.camera.fovDeg ?? 62)) * Math.PI) / 180;
        fixedMvp = mat4Mul(mat4Perspective(freeFov, aspect, 0.12, far), mat4LookAt(p.camera.eye, p.camera.lookAt));
      }
      return {
        label: p.label,
        center,
        camDir,
        initialDist,
        radius,
        fovRad,
        aspect,
        azRad,
        ...(fixedMvp ? { fixedMvp } : {}),
        eyeLevelMeters: p.camera.eyeLevelMeters,
        eyeAnchorY: p.camera.eyeAnchorY ?? p.bounds.min.y,
        boundsMaxY: p.bounds.max.y,
        bg: p.bgColor ?? DEFAULT_DAY_BG,
        clipMin,
        clipMax,
        offset: p.offset ? [p.offset.x, p.offset.y, p.offset.z] : [0, 0, 0],
        nightMix: p.nightMix ?? 0,
        showLocks: p.showLocks ?? true,
        showEntities: p.showEntities ?? true,
        showDarkSpots: p.showDarkSpots ?? false,
        spectatorCull: p.spectatorCull === true,
        skipContourProbes: p.skipContourProbes === true,
      };
    });

    const res = (await this.page!.evaluate(
      (arg) =>
        (globalThis as unknown as {
          __renderFastCardJpeg(a: unknown): {
            dataUrl: string;
            width: number;
            height: number;
            mimeType: "image/jpeg" | "image/png";
            qualityUsed?: number;
            supersampleUsed?: number;
            isSoftwareRenderer?: boolean;
          };
        }).__renderFastCardJpeg(arg),
      {
        panels: preparedPanels,
        headerTitle,
        headerSub,
        pw,
        ph,
        format,
        quality,
        maxBytes,
        contourProbes,
        supersample,
      },
    )) as {
      dataUrl: string;
      width: number;
      height: number;
      mimeType: "image/jpeg" | "image/png";
      qualityUsed?: number;
      supersampleUsed?: number;
      isSoftwareRenderer?: boolean;
    };

    const b64 = res.dataUrl.replace(/^data:image\/(?:jpeg|png);base64,/, "");
    return {
      bytes: new Uint8Array(Buffer.from(b64, "base64")),
      mimeType: res.mimeType,
      width: res.width,
      height: res.height,
      ...(res.qualityUsed !== undefined ? { qualityUsed: res.qualityUsed } : {}),
      ...(res.supersampleUsed !== undefined ? { supersampleUsed: res.supersampleUsed } : {}),
      ...(res.isSoftwareRenderer !== undefined ? { isSoftwareRenderer: res.isSoftwareRenderer } : {}),
    };
  }

  /**
   * Fast single-CDP-call separate-image renderer (`layout: "separate"`, D-21):
   * Emits 1..4 standalone 1280x960 2x GPU SSAA JPEGs (so multimodal models evaluate each angle independently at full resolution!)
   * while sharing a strict `totalMaxBytes` budget (default 600 KiB -> <=800 KiB base64, safely inside AGY's 1 MiB CallToolResult cap).
   */
  async renderFastSeparateJpegs(
    panels: readonly FastCardPanelSpec[],
    headerSub: string,
    opts: FastSeparateRenderOptions = {},
  ): Promise<FastSeparateImagesResult> {
    await this.init();
    const pw = opts.panelWidth ?? 1280;
    const ph = opts.panelHeight ?? 960;
    const aspect = pw / ph;
    const format = opts.format ?? "jpeg";
    const quality = opts.jpegQuality ?? 0.90;
    const totalMaxBytes = opts.totalMaxBytes ?? 600 * 1024;
    const maxBytesPerImage = opts.maxBytesPerImage;
    const contourProbes = opts.contourProbes ?? 6;
    const supersample = opts.supersample ?? "auto";

    const preparedPanels = panels.map((p) => {
      const fovRad = ((p.camera.fovDeg ?? 40) * Math.PI) / 180;
      const azRad = (p.camera.azimuthDeg * Math.PI) / 180;
      const elRad = (p.camera.elevationDeg * Math.PI) / 180;
      const camDir: Vec3 = {
        x: Math.sin(azRad) * Math.cos(elRad),
        y: Math.sin(elRad),
        z: Math.cos(azRad) * Math.cos(elRad),
      };
      const { center, dist: initialDist, radius } = compute8CornerDistance(p.bounds, camDir, fovRad, aspect);
      const { clipMin, clipMax } = toClipUniforms(p.clipBounds);
      let fixedMvp: number[] | undefined;
      if (p.camera.eye && p.camera.lookAt) {
        const far = Math.max(256, radius * 6 + 64);
        const freeFov = (Math.max(20, Math.min(110, p.camera.fovDeg ?? 62)) * Math.PI) / 180;
        fixedMvp = mat4Mul(mat4Perspective(freeFov, aspect, 0.12, far), mat4LookAt(p.camera.eye, p.camera.lookAt));
      }
      return {
        label: p.label,
        center,
        camDir,
        initialDist,
        radius,
        fovRad,
        aspect,
        azRad,
        ...(fixedMvp ? { fixedMvp } : {}),
        eyeLevelMeters: p.camera.eyeLevelMeters,
        eyeAnchorY: p.camera.eyeAnchorY ?? p.bounds.min.y,
        boundsMaxY: p.bounds.max.y,
        bg: p.bgColor ?? DEFAULT_DAY_BG,
        clipMin,
        clipMax,
        offset: p.offset ? [p.offset.x, p.offset.y, p.offset.z] : [0, 0, 0],
        nightMix: p.nightMix ?? 0,
        showLocks: p.showLocks ?? true,
        showEntities: p.showEntities ?? true,
        showDarkSpots: p.showDarkSpots ?? false,
        spectatorCull: p.spectatorCull === true,
        skipContourProbes: p.skipContourProbes === true,
      };
    });

    const res = (await this.page!.evaluate(
      (arg) =>
        (globalThis as unknown as {
          __renderFastSeparateJpegs(a: unknown): {
            images: Array<{
              label: string;
              dataUrl: string;
              width: number;
              height: number;
              mimeType: "image/jpeg" | "image/png";
              qualityUsed?: number;
            }>;
            supersampleUsed?: number;
            isSoftwareRenderer?: boolean;
          };
        }).__renderFastSeparateJpegs(arg),
      {
        panels: preparedPanels,
        headerSub,
        pw,
        ph,
        format,
        quality,
        totalMaxBytes,
        maxBytesPerImage,
        contourProbes,
        supersample,
      },
    )) as {
      images: Array<{
        label: string;
        dataUrl: string;
        width: number;
        height: number;
        mimeType: "image/jpeg" | "image/png";
        qualityUsed?: number;
      }>;
      supersampleUsed?: number;
      isSoftwareRenderer?: boolean;
    };

    const images: FastSeparateImageItem[] = res.images.map((it) => {
      const b64 = it.dataUrl.replace(/^data:image\/(?:jpeg|png);base64,/, "");
      return {
        label: it.label,
        bytes: new Uint8Array(Buffer.from(b64, "base64")),
        mimeType: it.mimeType,
        width: it.width,
        height: it.height,
        ...(it.qualityUsed !== undefined ? { qualityUsed: it.qualityUsed } : {}),
      };
    });
    const totalBytes = images.reduce((acc, it) => acc + it.bytes.byteLength, 0);
    return {
      images,
      totalBytes,
      ...(res.supersampleUsed !== undefined ? { supersampleUsed: res.supersampleUsed } : {}),
      ...(res.isSoftwareRenderer !== undefined ? { isSoftwareRenderer: res.isSoftwareRenderer } : {}),
    };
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

  async inspectGlState(): Promise<{
    readonly error: number;
    readonly polygonOffsetFillEnabled: boolean;
    readonly polygonOffsetFactor: number;
    readonly polygonOffsetUnits: number;
  }> {
    await this.init();
    return (await this.page!.evaluate(() =>
      (globalThis as unknown as {
        __inspectGlState(): {
          error: number;
          polygonOffsetFillEnabled: boolean;
          polygonOffsetFactor: number;
          polygonOffsetUnits: number;
        };
      }).__inspectGlState(),
    ));
  }

  async close(): Promise<void> {
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
      this.page = null;
    }
  }
}
