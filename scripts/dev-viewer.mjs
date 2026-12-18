#!/usr/bin/env node
/**
 * Renoblock Dev-Stage Interactive 3D Preview Workbench (Zero New Dependencies!)
 *
 * Reuses packages/io + packages/core + packages/render (mesher + vanilla/pack atlas)
 * to serve a local 60fps WebGL2 viewer with:
 * - Orbit (left-drag) / Zoom (wheel) / Pan (right-drag or Shift+drag)
 * - Real-time GPU X / Y / Z min-max section slice sliders + optional exact cutY re-mesh
 * - Pixel-locked Before/After toggle (baseOffset aligned!) + Spacebar shortcut
 * - Textured / 4-Tier Locks Overlay / Man-Made Only / Semantic Clay modes
 * - Auto-discovered diagnostic workdirs (all iterations) & local .litematic library
 *
 * Usage:
 *   node scripts/dev-viewer.mjs [--workdir temp/diag_runs/phaseB_retest_b10] [--port 4173]
 *   node scripts/dev-viewer.mjs --base a.litematic [--after b.litematic] [--pack <dirOrZip>] [--port 4173]
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readLitematic, loadMc12111Snapshot } from "../packages/io/dist/index.js";
import { computeTopologicalPermissionMask, extractHardFactSkeleton } from "../packages/core/dist/index.js";
import {
  buildSceneMeshes,
  createResourceStack,
  ensureVanillaAssets,
} from "../packages/render/dist/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        flags[k] = true;
      } else {
        flags[k] = next;
        i++;
      }
    }
  }
  return flags;
}

function discoverEntries(flags) {
  const entries = [];
  const addWorkdir = (dirPath, idPrefix = "run") => {
    const metaPath = path.join(dirPath, "meta.json");
    if (!fs.existsSync(metaPath)) return;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      if (!meta.buildPath || !fs.existsSync(meta.buildPath)) return;
      const iters = [];
      const traceOffsets = new Map();
      const tracePath = path.join(dirPath, "diag_trace.jsonl");
      if (fs.existsSync(tracePath)) {
        for (const line of fs.readFileSync(tracePath, "utf8").split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const ev = JSON.parse(line);
            if (ev.event === "run" && !ev.error && ev.iter !== undefined) {
              traceOffsets.set(ev.iter, ev.baseOffset ?? { x: 0, y: 0, z: 0 });
            }
          } catch { /* ignore malformed trace line */ }
        }
      }
      for (const f of fs.readdirSync(dirPath)) {
        const m = /^iter_(\d+)\.litematic$/.exec(f);
        if (m) {
          const num = Number(m[1]);
          iters.push({
            id: `iter_${m[1]}`,
            label: `改造后 iter_${m[1]}`,
            path: path.join(dirPath, f),
            baseOffset: traceOffsets.get(num) ?? { x: 0, y: 0, z: 0 },
          });
        }
      }
      iters.sort((a, b) => a.id.localeCompare(b.id));
      const baseName = path.basename(dirPath);
      entries.push({
        id: `${idPrefix}:${baseName}`,
        label: `[实测] ${meta.buildName || baseName} (${iters.length} 轮)`,
        basePath: meta.buildPath,
        packPaths: meta.packPaths ?? [],
        groundY: meta.groundY,
        variants: [
          { id: "base", label: "改造前 (原建筑)", path: meta.buildPath, baseOffset: { x: 0, y: 0, z: 0 } },
          ...iters,
        ],
        defaultVariant: iters.length > 0 ? iters[iters.length - 1].id : "base",
      });
    } catch { /* ignore invalid meta */ }
  };

  // 1. Explicit CLI target first
  if (flags.workdir) {
    addWorkdir(path.resolve(String(flags.workdir)), "cli");
  } else if (flags.base) {
    const basePath = path.resolve(String(flags.base));
    const afterPath = flags.after ? path.resolve(String(flags.after)) : null;
    const packPaths = typeof flags.pack === "string" && flags.pack ? flags.pack.split(",").filter(Boolean).map((p) => path.resolve(p)) : [];
    const variants = [{ id: "base", label: "改造前 (Base)", path: basePath, baseOffset: { x: 0, y: 0, z: 0 } }];
    if (afterPath && fs.existsSync(afterPath)) {
      variants.push({ id: "after", label: "改造后 (After)", path: afterPath, baseOffset: { x: 0, y: 0, z: 0 } });
    }
    entries.push({
      id: "cli:custom",
      label: `[指定] ${path.basename(basePath, ".litematic")}`,
      basePath,
      packPaths,
      variants,
      defaultVariant: afterPath ? "after" : "base",
    });
  }

  // 2. Auto-discover all diagnostic runs
  const diagRoot = path.join(REPO_ROOT, "temp", "diag_runs");
  if (fs.existsSync(diagRoot)) {
    const dirs = fs.readdirSync(diagRoot)
      .map((d) => path.join(diagRoot, d))
      .filter((p) => fs.statSync(p).isDirectory())
      .sort((a, b) => b.localeCompare(a));
    for (const d of dirs) {
      if (flags.workdir && path.resolve(String(flags.workdir)) === path.resolve(d)) continue;
      addWorkdir(d, "run");
    }
  }

  // 3. Auto-discover local raw .litematic builds in temp/存档或建筑
  const buildsDir = path.join(REPO_ROOT, "temp", "存档或建筑");
  if (fs.existsSync(buildsDir)) {
    for (const f of fs.readdirSync(buildsDir).sort()) {
      if (!f.endsWith(".litematic")) continue;
      const full = path.join(buildsDir, f);
      entries.push({
        id: `raw:${f}`,
        label: `[原档] ${f.replace(/\.litematic$/, "")}`,
        basePath: full,
        packPaths: [],
        variants: [{ id: "base", label: "原建筑", path: full, baseOffset: { x: 0, y: 0, z: 0 } }],
        defaultVariant: "base",
      });
    }
  }

  return entries;
}

function packBinaryScene(scene) {
  const parts = [];
  const header = {
    opaque: { vCount: scene.opaque.positions.length / 3, iCount: scene.opaque.indices.length },
    transparent: { vCount: scene.transparent.positions.length / 3, iCount: scene.transparent.indices.length },
    overlay: { vCount: scene.overlay.positions.length / 3, iCount: scene.overlay.indices.length },
  };
  const headerJson = Buffer.from(JSON.stringify(header), "utf8");
  const padLen = (4 - (headerJson.length % 4)) % 4;
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(headerJson.length + padLen, 0);
  parts.push(lenBuf, headerJson);
  if (padLen > 0) parts.push(Buffer.alloc(padLen, 0x20));

  for (const m of [scene.opaque, scene.transparent, scene.overlay]) {
    parts.push(
      Buffer.from(m.positions.buffer, m.positions.byteOffset, m.positions.byteLength),
      Buffer.from(m.uvs.buffer, m.uvs.byteOffset, m.uvs.byteLength),
      Buffer.from(m.colors.buffer, m.colors.byteOffset, m.colors.byteLength),
      Buffer.from(m.indices.buffer, m.indices.byteOffset, m.indices.byteLength),
    );
  }
  return Buffer.concat(parts);
}

const VIEWER_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Renoblock 3D 剖面预览工作台 (Dev)</title>
<style>
  :root {
    --bg: #0f131a;
    --panel: #171d27;
    --panel-2: #1f2735;
    --border: #2c374b;
    --text: #e6edf7;
    --muted: #8fa1bc;
    --accent: #4fa3ff;
    --accent-2: #3dd9a4;
  }
  * { box-sizing: border-box; user-select: none; }
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: var(--bg); color: var(--text); font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; }
  #app { display: grid; grid-template-columns: 310px 1fr; width: 100%; height: 100%; }
  #sidebar {
    background: var(--panel); border-right: 1px solid var(--border);
    padding: 12px 14px; overflow-y: auto; display: flex; flex-direction: column; gap: 12px;
  }
  .brand { font-size: 15px; font-weight: 700; display: flex; align-items: center; justify-content: space-between; letter-spacing: 0.2px; }
  .badge { font-size: 11px; font-weight: 600; padding: 2px 7px; border-radius: 999px; background: rgba(79,163,255,0.16); color: var(--accent); border: 1px solid rgba(79,163,255,0.35); }
  .card { background: var(--panel-2); border: 1px solid var(--border); border-radius: 8px; padding: 10px 11px; display: flex; flex-direction: column; gap: 8px; }
  .card-title { font-size: 11px; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: 0.6px; display: flex; justify-content: space-between; align-items: center; }
  select, button {
    background: #121720; color: var(--text); border: 1px solid var(--border); border-radius: 6px;
    padding: 6px 8px; font: inherit; cursor: pointer; outline: none; transition: border-color 0.12s, background 0.12s;
  }
  select:hover, button:hover { border-color: #4b6184; background: #18202e; }
  button.active { background: rgba(79,163,255,0.2); border-color: var(--accent); color: #fff; font-weight: 600; }
  button.primary { background: rgba(61,217,164,0.18); border-color: var(--accent-2); color: #d8fff2; font-weight: 600; }
  .btn-row { display: flex; gap: 6px; flex-wrap: wrap; }
  .btn-row button { flex: 1; min-width: 56px; padding: 5px 6px; font-size: 12px; }
  .btn-grid-4 { display: grid; grid-template-columns: repeat(4, 1fr); gap: 5px; }
  .btn-grid-4 button { padding: 5px 4px; font-size: 12px; }
  .axis-block { display: flex; flex-direction: column; gap: 4px; padding: 6px 8px; background: rgba(15,19,26,0.55); border-radius: 6px; border: 1px solid rgba(44,55,75,0.7); }
  .axis-head { display: flex; justify-content: space-between; font-size: 12px; font-weight: 600; }
  .axis-x { color: #ff7b7b; } .axis-y { color: #6de294; } .axis-z { color: #6cb8ff; }
  .slider-row { display: grid; grid-template-columns: 34px 1fr 30px; align-items: center; gap: 6px; font-size: 11px; color: var(--muted); }
  input[type=range] { width: 100%; accent-color: var(--accent); cursor: pointer; }
  .legend { display: flex; flex-wrap: wrap; gap: 6px; font-size: 11px; color: var(--muted); }
  .dot { display: inline-block; width: 9px; height: 9px; border-radius: 2px; margin-right: 4px; vertical-align: -1px; }
  #viewport { position: relative; width: 100%; height: 100%; overflow: hidden; }
  canvas { display: block; width: 100%; height: 100%; cursor: grab; }
  canvas:active { cursor: grabbing; }
  #hud {
    position: absolute; top: 12px; left: 12px; right: 12px; pointer-events: none;
    display: flex; justify-content: space-between; align-items: flex-start; gap: 10px;
  }
  .hud-pill {
    background: rgba(15,19,26,0.82); backdrop-filter: blur(6px);
    border: 1px solid var(--border); border-radius: 8px; padding: 7px 11px;
    font-size: 12px; color: var(--text); pointer-events: auto;
  }
  #hud-help { position: absolute; bottom: 12px; left: 12px; font-size: 11px; color: var(--muted); background: rgba(15,19,26,0.75); border: 1px solid var(--border); border-radius: 6px; padding: 5px 9px; }
  #loading {
    position: absolute; inset: 0; background: rgba(15,19,26,0.72); display: none;
    align-items: center; justify-content: center; font-size: 14px; font-weight: 600; color: #fff; z-index: 10;
  }
  .checkbox-row { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text); cursor: pointer; }
  .stat-line { font-size: 11px; color: var(--muted); display: flex; justify-content: space-between; }
</style>
</head>
<body>
<div id="app">
  <aside id="sidebar">
    <div class="brand">
      <span>Renoblock 3D 预览台</span>
      <span class="badge">DEV · 60fps</span>
    </div>

    <div class="card">
      <div class="card-title"><span>建筑与版本</span><span id="meta-size">-</span></div>
      <select id="sel-entry"></select>
      <div id="variant-btns" class="btn-row"></div>
      <div class="stat-line"><span id="stat-voxels">-</span><span id="stat-be">-</span></div>
    </div>

    <div class="card">
      <div class="card-title"><span>显示模式</span></div>
      <div class="btn-grid-4" id="mode-btns">
        <button data-mode="textured" class="active">贴图</button>
        <button data-mode="locks">四档锁</button>
        <button data-mode="manmade">去地形</button>
        <button data-mode="clay">语义色</button>
      </div>
      <div class="legend" id="lock-legend" style="display:none">
        <span><i class="dot" style="background:#ef4444"></i>红锁</span>
        <span><i class="dot" style="background:#f97316"></i>橙换皮</span>
        <span><i class="dot" style="background:#facc15"></i>黄缓冲</span>
        <span><i class="dot" style="background:#38bdf8"></i>实体</span>
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>X / Y / Z 实时剖面</span>
        <button id="btn-reset-clip" style="padding:2px 7px;font-size:11px">全显示</button>
      </div>
      <div class="axis-block">
        <div class="axis-head"><span class="axis-x">X 轴 (西 → 东)</span><span id="lbl-x">0 .. 0</span></div>
        <div class="slider-row"><span>最小</span><input id="x-min" type="range" min="0" max="10" value="0" /><span id="vx-min">0</span></div>
        <div class="slider-row"><span>最大</span><input id="x-max" type="range" min="0" max="10" value="10" /><span id="vx-max">10</span></div>
      </div>
      <div class="axis-block">
        <div class="axis-head"><span class="axis-y">Y 轴 (底 → 顶)</span><span id="lbl-y">0 .. 0</span></div>
        <div class="slider-row"><span>最小</span><input id="y-min" type="range" min="0" max="10" value="0" /><span id="vy-min">0</span></div>
        <div class="slider-row"><span>最大</span><input id="y-max" type="range" min="0" max="10" value="10" /><span id="vy-max">10</span></div>
      </div>
      <div class="axis-block">
        <div class="axis-head"><span class="axis-z">Z 轴 (北 → 南)</span><span id="lbl-z">0 .. 0</span></div>
        <div class="slider-row"><span>最小</span><input id="z-min" type="range" min="0" max="10" value="0" /><span id="vz-min">0</span></div>
        <div class="slider-row"><span>最大</span><input id="z-max" type="range" min="0" max="10" value="10" /><span id="vz-max">10</span></div>
      </div>
      <div class="btn-row">
        <button id="btn-remesh-y" class="primary" title="按当前 Y 区间重新生成带封口的实心剖切网格">按当前 Y 实心重切</button>
        <button id="btn-full-mesh" style="display:none">恢复全网格</button>
      </div>
    </div>

    <div class="card" id="stories-card" style="display:none">
      <div class="card-title"><span>自动楼层快切</span></div>
      <div id="story-btns" class="btn-row"></div>
    </div>

    <div class="card">
      <div class="card-title"><span>快捷机位</span><button id="btn-reset-cam" style="padding:2px 7px;font-size:11px">重置</button></div>
      <div class="btn-grid-4" id="cam-btns">
        <button data-az="35" data-el="28">东南</button>
        <button data-az="235" data-el="28">西北</button>
        <button data-az="135" data-el="28">东北</button>
        <button data-az="315" data-el="28">西南</button>
        <button data-az="180" data-el="10">正北</button>
        <button data-az="0" data-el="10">正南</button>
        <button data-az="90" data-el="10">正东</button>
        <button data-az="270" data-el="10">正西</button>
        <button data-az="90" data-el="84" style="grid-column:span 2">俯视屋顶</button>
        <button data-az="35" data-el="52" style="grid-column:span 2">室内俯剖</button>
      </div>
      <label class="checkbox-row"><input type="checkbox" id="chk-box" checked /> 显示边界线框 &amp; 地面参考格</label>
    </div>
  </aside>

  <main id="viewport">
    <canvas id="c"></canvas>
    <div id="hud">
      <div class="hud-pill" id="hud-title">加载中...</div>
      <div class="hud-pill" id="hud-cam">-</div>
    </div>
    <div id="hud-help">左键拖动旋转 · 滚轮缩放 · 右键/Shift+左键平移 · 空格键一键切改造前/后 · R 重置视角</div>
    <div id="loading">正在构建网格...</div>
  </main>
</div>

<script>
const canvas = document.getElementById('c');
const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, preserveDrawingBuffer: true });
if (!gl) { document.body.innerHTML = '<h2 style="padding:24px;color:#f87171">浏览器不支持 WebGL2</h2>'; throw new Error('No WebGL2'); }

// --- Shaders with Real-Time GPU X/Y/Z Clipping + Crisp Cut-Interior Shading ---
const VS = \`#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in vec2 aUv;
layout(location=2) in vec4 aCol;
uniform mat4 uMvp;
uniform vec3 uOffset;
out vec2 vUv;
out vec4 vCol;
out vec3 vWorldPos;
void main() {
  vec3 wp = aPos + uOffset;
  vUv = aUv;
  vCol = aCol;
  vWorldPos = wp;
  gl_Position = uMvp * vec4(wp, 1.0);
}\`;

const FS = \`#version 300 es
precision highp float;
in vec2 vUv;
in vec4 vCol;
in vec3 vWorldPos;
uniform sampler2D uAtlas;
uniform float uAlphaCutoff;
uniform vec3 uClipMin;
uniform vec3 uClipMax;
out vec4 outColor;
void main() {
  if (vWorldPos.x < uClipMin.x || vWorldPos.x > uClipMax.x ||
      vWorldPos.y < uClipMin.y || vWorldPos.y > uClipMax.y ||
      vWorldPos.z < uClipMin.z || vWorldPos.z > uClipMax.z) discard;
  vec4 tex = texture(uAtlas, vUv);
  float a = tex.a * vCol.a;
  if (a < uAlphaCutoff) discard;
  vec3 rgb = tex.rgb * vCol.rgb;
  if (!gl_FrontFacing) rgb *= 0.72;
  outColor = vec4(rgb, a);
}\`;

const LINE_VS = \`#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in vec4 aCol;
uniform mat4 uMvp;
out vec4 vCol;
void main() {
  vCol = aCol;
  gl_Position = uMvp * vec4(aPos, 1.0);
}\`;

const LINE_FS = \`#version 300 es
precision highp float;
in vec4 vCol;
out vec4 outColor;
void main() { outColor = vCol; }\`;

function makeProgram(vs, fs) {
  const c = (t, s) => {
    const sh = gl.createShader(t);
    gl.shaderSource(sh, s);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
    return sh;
  };
  const p = gl.createProgram();
  gl.attachShader(p, c(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, c(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  return p;
}

const prog = makeProgram(VS, FS);
const uMvp = gl.getUniformLocation(prog, 'uMvp');
const uOffset = gl.getUniformLocation(prog, 'uOffset');
const uAtlas = gl.getUniformLocation(prog, 'uAtlas');
const uAlpha = gl.getUniformLocation(prog, 'uAlphaCutoff');
const uClipMin = gl.getUniformLocation(prog, 'uClipMin');
const uClipMax = gl.getUniformLocation(prog, 'uClipMax');

const lineProg = makeProgram(LINE_VS, LINE_FS);
const uLineMvp = gl.getUniformLocation(lineProg, 'uMvp');

// --- Matrix Helpers ---
function mat4Mul(a, b) {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    out[c*4+r] = a[r]*b[c*4] + a[4+r]*b[c*4+1] + a[8+r]*b[c*4+2] + a[12+r]*b[c*4+3];
  }
  return out;
}
function mat4Perspective(fovRad, aspect, near, far) {
  const f = 1 / Math.tan(fovRad / 2), nf = 1 / (near - far);
  const m = new Float32Array(16);
  m[0] = f / aspect; m[5] = f; m[10] = (far + near) * nf; m[11] = -1; m[14] = 2 * far * near * nf;
  return m;
}
function mat4LookAt(eye, target) {
  let zx = eye[0]-target[0], zy = eye[1]-target[1], zz = eye[2]-target[2];
  const zl = Math.hypot(zx, zy, zz) || 1; zx /= zl; zy /= zl; zz /= zl;
  let xx = 0*zz - 1*zy, xy = 1*zx - 0*zz, xz = 0*zy - 0*zx; // cross(up=[0,1,0], z) -> [zz, 0, -zx]
  xx = zz; xy = 0; xz = -zx;
  let xl = Math.hypot(xx, xy, xz);
  if (xl < 1e-5) { xx = 1; xy = 0; xz = 0; xl = 1; }
  xx /= xl; xy /= xl; xz /= xl;
  const yx = zy*xz - zz*xy, yy = zz*xx - zx*xz, yz = zx*xy - zy*xx;
  const m = new Float32Array(16);
  m[0]=xx; m[1]=yx; m[2]=zx;
  m[4]=xy; m[5]=yy; m[6]=zy;
  m[8]=xz; m[9]=yz; m[10]=zz;
  m[12]=-(xx*eye[0]+xy*eye[1]+xz*eye[2]);
  m[13]=-(yx*eye[0]+yy*eye[1]+yz*eye[2]);
  m[14]=-(zx*eye[0]+zy*eye[1]+zz*eye[2]);
  m[15]=1;
  return m;
}

// --- Viewer State ---
let entries = [];
let curEntry = null;
let curVariant = null;
let curMode = 'textured';
let curRemeshY = null; // null or [yMin, yMax]
let atlasTex = null;
let sceneBuffers = { opaque: null, transparent: null, overlay: null };
let lineVao = null, lineVertCount = 0;
let worldSize = { x: 20, y: 20, z: 20 };
let meshOffset = [0, 0, 0]; // aligns base to latest expanded build coords!
let alignOffset = { x: 0, y: 0, z: 0 };
let clip = { minX: 0, maxX: 20, minY: 0, maxY: 20, minZ: 0, maxZ: 20 };
let cam = { az: 35, el: 28, dist: 45, target: [10, 10, 10] };
let needsDraw = true;

function uploadSubMesh(pos, uv, col, idx) {
  if (!idx || idx.length === 0) return null;
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const mk = (loc, size, arr) => {
    const b = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, arr, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
    return b;
  };
  const bPos = mk(0, 3, pos), bUv = mk(1, 2, uv), bCol = mk(2, 4, col);
  const bIdx = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, bIdx);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
  gl.bindVertexArray(null);
  return { vao, buffers: [bPos, bUv, bCol, bIdx], indexCount: idx.length };
}
function disposeSubMesh(m) {
  if (!m) return;
  gl.deleteVertexArray(m.vao);
  m.buffers.forEach((b) => gl.deleteBuffer(b));
}

function buildGridAndBox(sx, sy, sz) {
  const verts = [], cols = [];
  const push = (a, b, c) => {
    verts.push(a[0], a[1], a[2], b[0], b[1], b[2]);
    cols.push(c[0], c[1], c[2], c[3], c[0], c[1], c[2], c[3]);
  };
  // Bounding box
  const bc = [0.45, 0.62, 0.88, 0.45];
  const corners = [[0,0,0],[sx,0,0],[sx,0,sz],[0,0,sz],[0,sy,0],[sx,sy,0],[sx,sy,sz],[0,sy,sz]];
  const edges = [[0,1],[1,2],[2,3],[3,0],[4,5],[5,6],[6,7],[7,4],[0,4],[1,5],[2,6],[3,7]];
  for (const [i, j] of edges) push(corners[i], corners[j], bc);
  // Colored origin axes (+X red, +Y green, +Z blue)
  push([0,0,0], [Math.min(sx, 6),0,0], [1, 0.35, 0.35, 0.95]);
  push([0,0,0], [0,Math.min(sy, 6),0], [0.35, 0.95, 0.55, 0.95]);
  push([0,0,0], [0,0,Math.min(sz, 6)], [0.35, 0.70, 1, 0.95]);
  // Ground grid at y=0
  const gc = [0.32, 0.40, 0.52, 0.25];
  for (let x = 0; x <= sx; x += 2) push([x, 0, 0], [x, 0, sz], gc);
  for (let z = 0; z <= sz; z += 2) push([0, 0, z], [sx, 0, z], gc);

  if (lineVao) gl.deleteVertexArray(lineVao);
  lineVao = gl.createVertexArray();
  gl.bindVertexArray(lineVao);
  const bp = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, bp); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
  const bcBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, bcBuf); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(cols), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0);
  gl.bindVertexArray(null);
  lineVertCount = verts.length / 3;
}

function setLoading(on, msg) {
  const el = document.getElementById('loading');
  el.style.display = on ? 'flex' : 'none';
  if (msg) el.textContent = msg;
}

async function loadScene(resetCamera = false) {
  if (!curEntry || !curVariant) return;
  setLoading(true, '正在构建 3D 网格与贴图...');
  try {
    const qs = new URLSearchParams({ entry: curEntry.id, variant: curVariant.id, mode: curMode });
    if (curRemeshY) { qs.set('yMin', String(curRemeshY[0])); qs.set('yMax', String(curRemeshY[1])); }
    const [metaRes, binRes] = await Promise.all([
      fetch('/api/scene-meta?' + qs.toString()),
      fetch('/api/scene-bin?' + qs.toString()),
    ]);
    if (!metaRes.ok || !binRes.ok) throw new Error('加载场景失败');
    const meta = await metaRes.json();
    const buf = await binRes.arrayBuffer();

    // Load texture atlas PNG
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve; img.onerror = reject;
      img.src = '/api/atlas.png?' + qs.toString() + '&t=' + encodeURIComponent(meta.atlasKey);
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

    // Unpack binary buffers
    const dv = new DataView(buf);
    const hdrLen = dv.getUint32(0, true);
    const hdrStr = new TextDecoder().decode(new Uint8Array(buf, 4, hdrLen));
    const hdr = JSON.parse(hdrStr.trim());
    let off = 4 + hdrLen;
    const readMesh = (info) => {
      const pos = new Float32Array(buf, off, info.vCount * 3); off += pos.byteLength;
      const uv = new Float32Array(buf, off, info.vCount * 2); off += uv.byteLength;
      const col = new Float32Array(buf, off, info.vCount * 4); off += col.byteLength;
      const idx = new Uint32Array(buf, off, info.iCount); off += idx.byteLength;
      return uploadSubMesh(pos, uv, col, idx);
    };
    disposeSubMesh(sceneBuffers.opaque);
    disposeSubMesh(sceneBuffers.transparent);
    disposeSubMesh(sceneBuffers.overlay);
    sceneBuffers = { opaque: readMesh(hdr.opaque), transparent: readMesh(hdr.transparent), overlay: readMesh(hdr.overlay) };

    // Align base variant cleanly inside latest iteration's coordinate frame so Spacebar Before/After never jumps!
    const refOffset = curEntry.variants[curEntry.variants.length - 1]?.baseOffset ?? { x: 0, y: 0, z: 0 };
    if (curVariant.id === 'base') {
      meshOffset = [refOffset.x, refOffset.y, refOffset.z];
    } else {
      meshOffset = [refOffset.x - (curVariant.baseOffset?.x ?? 0), refOffset.y - (curVariant.baseOffset?.y ?? 0), refOffset.z - (curVariant.baseOffset?.z ?? 0)];
    }

    const newWorld = {
      x: Math.max(meta.size.x + meshOffset[0], worldSize.x),
      y: Math.max(meta.size.y + meshOffset[1], worldSize.y),
      z: Math.max(meta.size.z + meshOffset[2], worldSize.z),
    };
    if (resetCamera) {
      worldSize = { x: meta.size.x + meshOffset[0], y: meta.size.y + meshOffset[1], z: meta.size.z + meshOffset[2] };
      syncSlidersToWorld(true);
      resetCam();
    } else {
      worldSize = newWorld;
      syncSlidersToWorld(false);
    }
    buildGridAndBox(worldSize.x, worldSize.y, worldSize.z);

    // Update UI stats & stories
    document.getElementById('meta-size').textContent = \`\${meta.size.x}×\${meta.size.y}×\${meta.size.z}\`;
    document.getElementById('stat-voxels').textContent = \`非空块: \${meta.nonAirCount} | 三角面: \${Math.round((hdr.opaque.iCount + hdr.transparent.iCount) / 3)}\`;
    document.getElementById('stat-be').textContent = \`BE:\${meta.beCount} 实体:\${meta.entityCount}\`;
    document.getElementById('hud-title').textContent = \`\${curEntry.label}  ·  \${curVariant.label}  [\${curMode}]\${curRemeshY ? '  (实心Y重切 ' + curRemeshY[0] + '..' + curRemeshY[1] + ')' : ''}\`;
    renderStoryButtons(meta.stories || [], meshOffset[1]);
    needsDraw = true;
  } finally {
    setLoading(false);
  }
}

function syncSlidersToWorld(resetValues) {
  const axes = [['x', worldSize.x], ['y', worldSize.y], ['z', worldSize.z]];
  for (const [a, maxV] of axes) {
    const elMin = document.getElementById(a + '-min');
    const elMax = document.getElementById(a + '-max');
    elMin.max = String(maxV);
    elMax.max = String(maxV);
    if (resetValues) {
      elMin.value = '0';
      elMax.value = String(maxV);
    } else {
      if (Number(elMax.value) > maxV) elMax.value = String(maxV);
    }
  }
  readClipFromSliders();
}

function readClipFromSliders() {
  for (const [a, minK, maxK] of [['x','minX','maxX'], ['y','minY','maxY'], ['z','minZ','maxZ']]) {
    const elMin = document.getElementById(a + '-min');
    const elMax = document.getElementById(a + '-max');
    let lo = Number(elMin.value), hi = Number(elMax.value);
    if (lo > hi) { hi = lo; elMax.value = String(hi); }
    clip[minK] = lo; clip[maxK] = hi;
    document.getElementById('v' + a + '-min').textContent = String(lo);
    document.getElementById('v' + a + '-max').textContent = String(hi);
    document.getElementById('lbl-' + a).textContent = \`\${lo} .. \${hi}\`;
  }
  needsDraw = true;
}

function renderStoryButtons(stories, yOff) {
  const card = document.getElementById('stories-card');
  const box = document.getElementById('story-btns');
  box.innerHTML = '';
  if (!stories || stories.length === 0) { card.style.display = 'none'; return; }
  card.style.display = 'flex';
  const allBtn = document.createElement('button');
  allBtn.textContent = '全高';
  allBtn.onclick = () => {
    document.getElementById('y-min').value = '0';
    document.getElementById('y-max').value = String(worldSize.y);
    readClipFromSliders();
  };
  box.appendChild(allBtn);
  stories.forEach((st, idx) => {
    const btn = document.createElement('button');
    const lo = Math.max(0, st.yFloor - 1 + yOff);
    const nextSt = stories[idx + 1];
    const upper = nextSt ? Math.min(nextSt.yFloor - 1, st.ceilingY - 1) : st.ceilingY - 1;
    const hi = Math.min(worldSize.y, Math.max(lo + 2, Math.min(upper, st.yFloor + 3) + 1 + yOff));
    btn.textContent = \`\${st.storyId.toUpperCase()} (Y\${lo}..\${hi})\`;
    btn.onclick = () => {
      document.getElementById('y-min').value = String(lo);
      document.getElementById('y-max').value = String(hi);
      readClipFromSliders();
      cam.el = 46;
      needsDraw = true;
    };
    box.appendChild(btn);
  });
}

function resetCam() {
  const span = Math.hypot(worldSize.x, worldSize.y, worldSize.z);
  cam = {
    az: 35, el: 28,
    dist: Math.max(12, span * 1.45),
    target: [worldSize.x * 0.5, worldSize.y * 0.45, worldSize.z * 0.5],
  };
  needsDraw = true;
}

function renderFrame() {
  requestAnimationFrame(renderFrame);
  if (!needsDraw) return;
  needsDraw = false;

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(1, Math.floor(canvas.clientWidth * dpr));
  const h = Math.max(1, Math.floor(canvas.clientHeight * dpr));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }

  gl.viewport(0, 0, w, h);
  gl.clearColor(0.085, 0.105, 0.145, 1.0);
  gl.clearDepth(1.0);
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LEQUAL);
  gl.disable(gl.CULL_FACE);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

  const az = cam.az * Math.PI / 180;
  const el = cam.el * Math.PI / 180;
  const eye = [
    cam.target[0] + cam.dist * Math.cos(el) * Math.sin(az),
    cam.target[1] + cam.dist * Math.sin(el),
    cam.target[2] + cam.dist * Math.cos(el) * Math.cos(az),
  ];
  const proj = mat4Perspective(38 * Math.PI / 180, w / h, 0.2, Math.max(500, cam.dist * 6));
  const view = mat4LookAt(eye, cam.target);
  const mvp = mat4Mul(proj, view);

  if (atlasTex) {
    gl.useProgram(prog);
    gl.uniformMatrix4fv(uMvp, false, mvp);
    gl.uniform3f(uOffset, meshOffset[0], meshOffset[1], meshOffset[2]);
    gl.uniform3f(uClipMin, clip.minX - 0.002, clip.minY - 0.002, clip.minZ - 0.002);
    gl.uniform3f(uClipMax, clip.maxX + 0.002, clip.maxY + 0.002, clip.maxZ + 0.002);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, atlasTex);
    gl.uniform1i(uAtlas, 0);

    if (sceneBuffers.opaque) {
      gl.disable(gl.BLEND); gl.depthMask(true); gl.uniform1f(uAlpha, 0.15);
      gl.bindVertexArray(sceneBuffers.opaque.vao);
      gl.drawElements(gl.TRIANGLES, sceneBuffers.opaque.indexCount, gl.UNSIGNED_INT, 0);
    }
    if (sceneBuffers.transparent) {
      gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false); gl.uniform1f(uAlpha, 0.02);
      gl.bindVertexArray(sceneBuffers.transparent.vao);
      gl.drawElements(gl.TRIANGLES, sceneBuffers.transparent.indexCount, gl.UNSIGNED_INT, 0);
    }
    if (sceneBuffers.overlay) {
      gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false); gl.uniform1f(uAlpha, 0.01);
      gl.bindVertexArray(sceneBuffers.overlay.vao);
      gl.drawElements(gl.TRIANGLES, sceneBuffers.overlay.indexCount, gl.UNSIGNED_INT, 0);
    }
    gl.depthMask(true);
  }

  if (lineVao && document.getElementById('chk-box').checked) {
    gl.useProgram(lineProg);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniformMatrix4fv(uLineMvp, false, mvp);
    gl.bindVertexArray(lineVao);
    gl.drawArrays(gl.LINES, 0, lineVertCount);
  }

  document.getElementById('hud-cam').textContent = \`方位 \${Math.round(((cam.az%360)+360)%360)}° · 仰角 \${Math.round(cam.el)}° · 距离 \${cam.dist.toFixed(1)}\`;
}

// --- Orbit / Zoom / Pan Controls ---
let dragMode = null, lastX = 0, lastY = 0;
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  dragMode = (e.button === 2 || e.shiftKey) ? 'pan' : 'orbit';
  lastX = e.clientX; lastY = e.clientY;
});
canvas.addEventListener('pointermove', (e) => {
  if (!dragMode) return;
  const dx = e.clientX - lastX, dy = e.clientY - lastY;
  lastX = e.clientX; lastY = e.clientY;
  if (dragMode === 'orbit') {
    cam.az -= dx * 0.45;
    cam.el = Math.max(-85, Math.min(88, cam.el + dy * 0.42));
  } else {
    const az = cam.az * Math.PI / 180;
    const scale = cam.dist * 0.0018;
    const rx = Math.cos(az), rz = -Math.sin(az);
    cam.target[0] -= dx * scale * rx;
    cam.target[2] -= dx * scale * rz;
    cam.target[1] += dy * scale;
  }
  needsDraw = true;
});
canvas.addEventListener('pointerup', () => { dragMode = null; });
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  cam.dist = Math.max(3, Math.min(350, cam.dist * (e.deltaY > 0 ? 1.11 : 0.90)));
  needsDraw = true;
}, { passive: false });
window.addEventListener('resize', () => { needsDraw = true; });
window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  if (e.code === 'Space' && curEntry && curEntry.variants.length >= 2) {
    e.preventDefault();
    const latest = curEntry.variants[curEntry.variants.length - 1];
    selectVariant(curVariant.id === 'base' ? latest.id : 'base');
  } else if (e.key === 'r' || e.key === 'R') {
    resetCam();
  }
});

// --- Wire Sidebar Controls ---
for (const a of ['x', 'y', 'z']) {
  document.getElementById(a + '-min').addEventListener('input', readClipFromSliders);
  document.getElementById(a + '-max').addEventListener('input', readClipFromSliders);
}
document.getElementById('btn-reset-clip').onclick = () => {
  syncSlidersToWorld(true);
  if (curRemeshY) { curRemeshY = null; document.getElementById('btn-full-mesh').style.display = 'none'; loadScene(false); }
};
document.getElementById('btn-remesh-y').onclick = () => {
  curRemeshY = [Math.max(0, clip.minY - meshOffset[1]), Math.max(0, clip.maxY - 1 - meshOffset[1])];
  document.getElementById('btn-full-mesh').style.display = 'inline-block';
  loadScene(false);
};
document.getElementById('btn-full-mesh').onclick = () => {
  curRemeshY = null;
  document.getElementById('btn-full-mesh').style.display = 'none';
  loadScene(false);
};
document.getElementById('btn-reset-cam').onclick = resetCam;
document.getElementById('chk-box').onchange = () => { needsDraw = true; };

document.querySelectorAll('#mode-btns button').forEach((btn) => {
  btn.onclick = () => {
    curMode = btn.dataset.mode;
    document.querySelectorAll('#mode-btns button').forEach((b) => b.classList.toggle('active', b === btn));
    document.getElementById('lock-legend').style.display = curMode === 'locks' ? 'flex' : 'none';
    loadScene(false);
  };
});
document.querySelectorAll('#cam-btns button').forEach((btn) => {
  btn.onclick = () => {
    cam.az = Number(btn.dataset.az);
    cam.el = Number(btn.dataset.el);
    needsDraw = true;
  };
});

function selectVariant(varId) {
  curVariant = curEntry.variants.find((v) => v.id === varId) ?? curEntry.variants[0];
  curRemeshY = null;
  document.getElementById('btn-full-mesh').style.display = 'none';
  document.querySelectorAll('#variant-btns button').forEach((b) => b.classList.toggle('active', b.dataset.vid === curVariant.id));
  loadScene(false);
}

function selectEntry(entryId) {
  curEntry = entries.find((e) => e.id === entryId) ?? entries[0];
  if (!curEntry) return;
  curRemeshY = null;
  document.getElementById('btn-full-mesh').style.display = 'none';
  const vb = document.getElementById('variant-btns');
  vb.innerHTML = '';
  curEntry.variants.forEach((v) => {
    const b = document.createElement('button');
    b.textContent = v.label;
    b.dataset.vid = v.id;
    b.onclick = () => selectVariant(v.id);
    vb.appendChild(b);
  });
  curVariant = curEntry.variants.find((v) => v.id === curEntry.defaultVariant) ?? curEntry.variants[0];
  document.querySelectorAll('#variant-btns button').forEach((b) => b.classList.toggle('active', b.dataset.vid === curVariant.id));
  loadScene(true);
}

async function boot() {
  const res = await fetch('/api/entries');
  entries = await res.json();
  const sel = document.getElementById('sel-entry');
  entries.forEach((e) => {
    const opt = document.createElement('option');
    opt.value = e.id; opt.textContent = e.label;
    sel.appendChild(opt);
  });
  sel.onchange = () => selectEntry(sel.value);
  if (entries.length > 0) selectEntry(entries[0].id);
  requestAnimationFrame(renderFrame);
}
boot();
</script>
</body>
</html>`;

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  const port = Number(flags.port ?? 4173);
  const host = "127.0.0.1";
  const entries = discoverEntries(flags);
  if (entries.length === 0) {
    throw new Error("No schematics or workdirs found. Pass --workdir <dir> or --base <file.litematic>");
  }

  console.log("[dev-viewer] Preparing Minecraft 1.21.11 vanilla assets & physics snapshot...");
  const vanilla = await ensureVanillaAssets({ versionId: "1.21.11", acceptMojangEula: true, mirror: "auto" });
  const mcSnap = loadMc12111Snapshot();
  const stackCache = new Map();
  const getStack = (packPaths) => {
    const k = JSON.stringify(packPaths ?? []);
    if (!stackCache.has(k)) stackCache.set(k, createResourceStack(vanilla.cacheZipPath, packPaths ?? []));
    return stackCache.get(k);
  };

  // In-memory LRU scene cache (entryId|variantId|mode|yMin|yMax -> { meta, bin, atlasPng })
  const sceneCache = new Map();

  async function buildOrGetScene(entryId, variantId, mode, yMin, yMax) {
    const entry = entries.find((e) => e.id === entryId) ?? entries[0];
    const variant = entry.variants.find((v) => v.id === variantId) ?? entry.variants[0];
    const cacheKey = `${entry.id}|${variant.id}|${mode}|${yMin ?? ""}|${yMax ?? ""}`;
    if (sceneCache.has(cacheKey)) return sceneCache.get(cacheKey);

    const ir = await readLitematic(new Uint8Array(fs.readFileSync(variant.path)), path.basename(variant.path));
    const skel = extractHardFactSkeleton(ir, mcSnap);
    const lockRes = mode === "locks" ? computeTopologicalPermissionMask(ir, mcSnap) : null;
    const stack = getStack(entry.packPaths);
    const mesh = buildSceneMeshes(ir, stack, {
      mode: mode === "clay" ? "semantic_clay" : "textured",
      stripNatural: mode === "manmade",
      ...(lockRes ? { permissionMask: lockRes.permissionMask } : {}),
      showEntityOverlays: true,
      ...(yMin !== undefined ? { cutYMin: yMin } : {}),
      ...(yMax !== undefined ? { cutYMax: yMax } : {}),
    });

    let nonAirCount = 0;
    for (let i = 0; i < ir.presence.length; i++) if (ir.presence[i] === 1) nonAirCount++;
    const bin = packBinaryScene(mesh);
    const item = {
      meta: {
        size: ir.size,
        nonAirCount,
        beCount: ir.sidecar.blockEntities.length,
        entityCount: ir.sidecar.entities.length,
        stories: skel.stories ?? [],
        atlasKey: `${mesh.atlasWidth}x${mesh.atlasHeight}_${Date.now()}`,
      },
      bin,
      atlasPng: Buffer.from(mesh.atlasPng),
    };
    if (sceneCache.size > 12) {
      const firstKey = sceneCache.keys().next().value;
      sceneCache.delete(firstKey);
    }
    sceneCache.set(cacheKey, item);
    return item;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url || "/", `http://${host}:${port}`);
      if (u.pathname === "/" || u.pathname === "/index.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(VIEWER_HTML);
        return;
      }
      if (u.pathname === "/api/entries") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(entries));
        return;
      }
      if (u.pathname === "/api/scene-meta" || u.pathname === "/api/scene-bin" || u.pathname === "/api/atlas.png") {
        const entryId = u.searchParams.get("entry") || entries[0].id;
        const variantId = u.searchParams.get("variant") || entries[0].defaultVariant;
        const mode = u.searchParams.get("mode") || "textured";
        const yMin = u.searchParams.has("yMin") ? Number(u.searchParams.get("yMin")) : undefined;
        const yMax = u.searchParams.has("yMax") ? Number(u.searchParams.get("yMax")) : undefined;
        const item = await buildOrGetScene(entryId, variantId, mode, yMin, yMax);
        if (u.pathname === "/api/scene-meta") {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(item.meta));
        } else if (u.pathname === "/api/scene-bin") {
          res.writeHead(200, { "Content-Type": "application/octet-stream" });
          res.end(item.bin);
        } else {
          res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
          res.end(item.atlasPng);
        }
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    } catch (err) {
      console.error("[dev-viewer] Request error:", err);
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(String(err));
    }
  });

  server.listen(port, host, () => {
    console.log(`[dev-viewer] Ready! Open http://${host}:${port}  (discovered ${entries.length} builds/runs)`);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
