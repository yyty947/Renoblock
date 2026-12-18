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
        workdir: dirPath,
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

  const addRunnerBundle = (dirPath, idPrefix = "bundle") => {
    const manifestPath = path.join(dirPath, "00_manifest.json");
    const truthPath = path.join(dirPath, "01_input_truth.json");
    if (!fs.existsSync(manifestPath) || !fs.existsSync(truthPath)) return;
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const truth = JSON.parse(fs.readFileSync(truthPath, "utf8"));
      const buildPath = truth.buildPath;
      if (!buildPath || !fs.existsSync(buildPath)) return;
      const variants = [{ id: "base", label: "改造前 (原建筑)", path: buildPath, baseOffset: { x: 0, y: 0, z: 0 } }];
      const planDir = path.join(dirPath, "04_plan_and_script");
      if (fs.existsSync(planDir)) {
        const iters = [];
        for (const f of fs.readdirSync(planDir)) {
          const m = /^iter_(\d+)\.litematic$/.exec(f);
          if (!m) continue;
          let baseOffset = { x: 0, y: 0, z: 0 };
          const execPath = path.join(planDir, `iter_${m[1]}_exec.json`);
          if (fs.existsSync(execPath)) {
            try {
              const ex = JSON.parse(fs.readFileSync(execPath, "utf8"));
              if (ex.baseOffset) baseOffset = ex.baseOffset;
            } catch { /* ignore */ }
          }
          iters.push({ id: `iter_${m[1]}`, label: `iter_${m[1]}`, path: path.join(planDir, f), baseOffset });
        }
        iters.sort((a, b) => a.id.localeCompare(b.id));
        variants.push(...iters);
      }
      const finalPath = path.join(dirPath, "06_after_views", "final.litematic");
      if (fs.existsSync(finalPath)) {
        let finalOffset = { x: 0, y: 0, z: 0 };
        const verifyPath = path.join(dirPath, "05_verify_report.json");
        if (fs.existsSync(verifyPath)) {
          try {
            const vr = JSON.parse(fs.readFileSync(verifyPath, "utf8"));
            if (vr.baseOffset) finalOffset = vr.baseOffset;
          } catch { /* ignore */ }
        }
        variants.push({ id: "final", label: "最终交付 (final)", path: finalPath, baseOffset: finalOffset });
      }
      const relId = path.relative(path.join(REPO_ROOT, "runs"), dirPath).replace(/\\/g, "/");
      entries.push({
        id: `${idPrefix}:${relId}`,
        label: `[Runner] ${truth.buildName || relId} (${manifest.modelProfile || "model"})`,
        workdir: dirPath,
        basePath: buildPath,
        packPaths: truth.packPaths ?? [],
        groundY: truth.groundY,
        variants,
        defaultVariant: variants.some((v) => v.id === "final") ? "final" : variants[variants.length - 1].id,
      });
    } catch { /* ignore invalid manifest */ }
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

  // 2b. Auto-discover black-box runner bundles in runs/ (depth <= 2)
  const runsRoot = path.join(REPO_ROOT, "runs");
  if (fs.existsSync(runsRoot)) {
    const scanRuns = (dir, depth) => {
      if (fs.existsSync(path.join(dir, "00_manifest.json"))) {
        addRunnerBundle(dir, "bundle");
        return;
      }
      if (depth >= 2) return;
      for (const name of fs.readdirSync(dir).sort((a, b) => b.localeCompare(a))) {
        const child = path.join(dir, name);
        if (fs.statSync(child).isDirectory()) scanRuns(child, depth + 1);
      }
    };
    scanRuns(runsRoot, 0);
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
  input, textarea { user-select: text; }
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: var(--bg); color: var(--text); font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; }
  #app { display: grid; grid-template-columns: 344px 1fr; width: 100%; height: 100%; }
  #sidebar {
    background: var(--panel); border-right: 1px solid var(--border);
    padding: 12px 14px; overflow-y: auto; display: flex; flex-direction: column; gap: 11px;
  }
  .brand { font-size: 15px; font-weight: 700; display: flex; align-items: center; justify-content: space-between; letter-spacing: 0.2px; }
  .badge { font-size: 11px; font-weight: 600; padding: 2px 7px; border-radius: 999px; background: rgba(79,163,255,0.16); color: var(--accent); border: 1px solid rgba(79,163,255,0.35); }
  .card { background: var(--panel-2); border: 1px solid var(--border); border-radius: 8px; padding: 10px 11px; display: flex; flex-direction: column; gap: 8px; }
  .card-title { font-size: 11px; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: 0.6px; display: flex; justify-content: space-between; align-items: center; }
  select, button, input[type=number], textarea {
    background: #121720; color: var(--text); border: 1px solid var(--border); border-radius: 6px;
    padding: 6px 8px; font: inherit; outline: none; transition: border-color 0.12s, background 0.12s;
  }
  select, button { cursor: pointer; }
  select:hover, button:hover { border-color: #4b6184; background: #18202e; }
  button.active { background: rgba(79,163,255,0.2); border-color: var(--accent); color: #fff; font-weight: 600; }
  button.primary { background: rgba(61,217,164,0.18); border-color: var(--accent-2); color: #d8fff2; font-weight: 600; }
  button.warn-active { background: rgba(34,211,238,0.22); border-color: #22d3ee; color: #e0faff; font-weight: 700; }
  button.danger { color: #fca5a5; border-color: rgba(248,113,113,0.45); }
  .btn-row { display: flex; gap: 6px; flex-wrap: wrap; }
  .btn-row button { flex: 1; min-width: 56px; padding: 5px 6px; font-size: 12px; }
  .btn-grid-4 { display: grid; grid-template-columns: repeat(4, 1fr); gap: 5px; }
  .btn-grid-4 button { padding: 5px 4px; font-size: 12px; }
  .coord-grid { display: grid; grid-template-columns: 24px 1fr 12px 1fr; gap: 4px; align-items: center; font-size: 11px; }
  .coord-grid input[type=number] { width: 100%; padding: 3px 5px; font-size: 11px; text-align: center; }
  .ann-list { display: flex; flex-direction: column; gap: 6px; max-height: 220px; overflow-y: auto; }
  .ann-item { background: rgba(15,19,26,0.72); border: 1px solid var(--border); border-left: 3px solid var(--accent); border-radius: 6px; padding: 6px 8px; display: flex; flex-direction: column; gap: 3px; cursor: pointer; }
  .ann-item.selected { border-color: #22d3ee; background: rgba(34,211,238,0.1); }
  .ann-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; font-size: 11px; }
  .ann-tag { font-weight: 700; padding: 1px 6px; border-radius: 4px; font-size: 10px; }
  .ann-coords { font-family: ui-monospace, Consolas, monospace; font-size: 11px; color: var(--muted); }
  .ann-note { font-size: 12px; color: var(--text); white-space: pre-wrap; word-break: break-word; }
  .pick-hint { font-size: 11px; color: #67e8f9; background: rgba(34,211,238,0.1); border: 1px solid rgba(34,211,238,0.3); border-radius: 6px; padding: 5px 7px; }
  #toast {
    position: absolute; bottom: 44px; right: 14px; background: rgba(16,185,129,0.92); color: #052e1e;
    font-weight: 700; font-size: 12px; padding: 6px 12px; border-radius: 7px; display: none; z-index: 20;
  }
  canvas.picking { cursor: crosshair !important; }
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

    <div class="card" id="ann-card">
      <div class="card-title">
        <span>区域框选与批注</span>
        <span id="ann-count">0 条</span>
      </div>
      <div class="btn-row">
        <button id="btn-pick-mode" title="开启后在 3D 画面点击两个方块即可拉出选框（拖动仍可正常旋转）">3D 点击框选</button>
        <button id="btn-slice-to-box" title="把当前 X/Y/Z 剖面滑块范围直接变成选框">切面转选框</button>
      </div>
      <div class="pick-hint" id="pick-status" style="display:none">框选已开启：轻点第 1 个角方块（拖动仍可旋转视角，Esc 退出）</div>
      <div id="draft-editor" style="display:none; flex-direction:column; gap:6px; padding:7px; background:rgba(15,19,26,0.65); border:1px solid rgba(34,211,238,0.4); border-radius:6px;">
        <div class="stat-line"><span style="color:#67e8f9;font-weight:600">当前选区 (原建筑基坐标)</span><button id="btn-clear-draft" style="padding:1px 6px;font-size:11px">清空</button></div>
        <div class="coord-grid">
          <span class="axis-x">X</span><input id="box-x1" type="number" /><span>..</span><input id="box-x2" type="number" />
          <span class="axis-y">Y</span><input id="box-y1" type="number" /><span>..</span><input id="box-y2" type="number" />
          <span class="axis-z">Z</span><input id="box-z1" type="number" /><span>..</span><input id="box-z2" type="number" />
        </div>
        <select id="ann-tag">
          <option value="issue">挑刺 / 待修问题</option>
          <option value="keep">保留原样 / 不动</option>
          <option value="landmark">保护地标</option>
          <option value="ornament">加强外部点缀</option>
          <option value="remodel">重点改建区域</option>
        </select>
        <textarea id="ann-note" rows="2" placeholder="写下该区域的问题或修改要求（如：顶舱两端开口、玻璃角漏缝…）"></textarea>
        <div class="btn-row">
          <button id="btn-add-ann" class="primary">保存批注</button>
        </div>
      </div>
      <label class="checkbox-row"><input type="checkbox" id="chk-show-anns" checked /> 在 3D 画面中显示批注框</label>
      <div id="ann-list" class="ann-list"></div>
      <div class="btn-row">
        <button id="btn-copy-md" title="复制带精确坐标的 Markdown 列表，直接贴回对话">复制 Markdown</button>
        <button id="btn-copy-json" title="复制结构化 JSON（兼容 v0.1a ZoneIntentRule）">复制 JSON</button>
      </div>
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
    <div id="hud-help">左键拖动旋转 · 滚轮缩放 · 右键/Shift+左键平移 · 空格键切改造前/后 · 框选模式轻点两角拉框 · R 重置</div>
    <div id="toast">已保存</div>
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
let pickGeom = { opaque: null, transparent: null };
let lineVao = null, lineVertCount = 0;
let annLineVao = null, annLineVertCount = 0;
let annTriVao = null, annTriVertCount = 0;
let worldSize = { x: 20, y: 20, z: 20 };
let meshOffset = [0, 0, 0]; // aligns base to latest expanded build coords!
let refBaseOffset = { x: 0, y: 0, z: 0 }; // latest variant baseOffset -> worldPos = basePos + refBaseOffset!
let clip = { minX: 0, maxX: 20, minY: 0, maxY: 20, minZ: 0, maxZ: 20 };
let cam = { az: 35, el: 28, dist: 45, target: [10, 10, 10] };
let needsDraw = true;

// --- Region Box Picking & Annotation State ---
const TAG_META = {
  issue:    { label: '挑刺/待修', color: [1.0, 0.36, 0.42], hex: '#ff5c6c' },
  keep:     { label: '保留不动',  color: [0.22, 0.74, 0.97], hex: '#38bdf8' },
  landmark: { label: '保护地标',  color: [0.98, 0.75, 0.14], hex: '#fbbf24' },
  ornament: { label: '加强点缀',  color: [0.20, 0.83, 0.60], hex: '#34d399' },
  remodel:  { label: '改建区域',  color: [0.75, 0.52, 0.99], hex: '#c084fc' },
};
let pickMode = false;
let pickAnchorA = null; // { x, y, z } in base-anchored coords
let draftBox = null;    // { min: {x,y,z}, max: {x,y,z} } in base-anchored inclusive coords
let annotations = [];   // [{ id, tag, note, variant, bbox: { min, max }, createdAt }]
let selectedAnnId = null;

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.style.display = 'block';
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => { el.style.display = 'none'; }, 2200);
}

function normalizeBox(a, b) {
  return {
    min: { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), z: Math.min(a.z, b.z) },
    max: { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y), z: Math.max(a.z, b.z) },
  };
}

function formatBbox(b) {
  return \`[\${b.min.x}..\${b.max.x}, Y=\${b.min.y}..\${b.max.y}, \${b.min.z}..\${b.max.z}]\`;
}

function rebuildAnnotationGeometry() {
  const lVerts = [], lCols = [], tVerts = [], tCols = [];
  const pushBox = (bbox, rgb, lineAlpha, fillAlpha, inflate = 0.03) => {
    const x0 = bbox.min.x + refBaseOffset.x - inflate;
    const y0 = bbox.min.y + refBaseOffset.y - inflate;
    const z0 = bbox.min.z + refBaseOffset.z - inflate;
    const x1 = bbox.max.x + 1 + refBaseOffset.x + inflate;
    const y1 = bbox.max.y + 1 + refBaseOffset.y + inflate;
    const z1 = bbox.max.z + 1 + refBaseOffset.z + inflate;
    const c = [[x0,y0,z0],[x1,y0,z0],[x1,y0,z1],[x0,y0,z1],[x0,y1,z0],[x1,y1,z0],[x1,y1,z1],[x0,y1,z1]];
    const edges = [[0,1],[1,2],[2,3],[3,0],[4,5],[5,6],[6,7],[7,4],[0,4],[1,5],[2,6],[3,7]];
    for (const [i, j] of edges) {
      lVerts.push(c[i][0], c[i][1], c[i][2], c[j][0], c[j][1], c[j][2]);
      lCols.push(rgb[0], rgb[1], rgb[2], lineAlpha, rgb[0], rgb[1], rgb[2], lineAlpha);
    }
    const faces = [
      [0,1,2,0,2,3], [4,6,5,4,7,6],
      [0,4,5,0,5,1], [2,6,7,2,7,3],
      [0,3,7,0,7,4], [1,5,6,1,6,2],
    ];
    for (const f of faces) {
      for (const idx of f) {
        tVerts.push(c[idx][0], c[idx][1], c[idx][2]);
        tCols.push(rgb[0], rgb[1], rgb[2], fillAlpha);
      }
    }
  };

  if (document.getElementById('chk-show-anns').checked) {
    for (const a of annotations) {
      const m = TAG_META[a.tag] || TAG_META.issue;
      const isSel = a.id === selectedAnnId;
      pushBox(a.bbox, m.color, isSel ? 1.0 : 0.78, isSel ? 0.22 : 0.09, isSel ? 0.05 : 0.025);
    }
  }
  if (draftBox) {
    pushBox(draftBox, [0.13, 0.85, 0.94], 1.0, 0.20, 0.045);
  } else if (pickAnchorA) {
    pushBox({ min: pickAnchorA, max: pickAnchorA }, [0.98, 0.85, 0.22], 1.0, 0.28, 0.05);
  }

  const upload = (prevVao, verts, cols) => {
    if (prevVao) gl.deleteVertexArray(prevVao);
    if (verts.length === 0) return { vao: null, count: 0 };
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const bp = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, bp); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    const bc = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, bc); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(cols), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    return { vao, count: verts.length / 3 };
  };
  const l = upload(annLineVao, lVerts, lCols); annLineVao = l.vao; annLineVertCount = l.count;
  const t = upload(annTriVao, tVerts, tCols); annTriVao = t.vao; annTriVertCount = t.count;
  needsDraw = true;
}

function getCameraEyeAndBasis() {
  const az = cam.az * Math.PI / 180;
  const el = cam.el * Math.PI / 180;
  const eye = [
    cam.target[0] + cam.dist * Math.cos(el) * Math.sin(az),
    cam.target[1] + cam.dist * Math.sin(el),
    cam.target[2] + cam.dist * Math.cos(el) * Math.cos(az),
  ];
  let zx = eye[0] - cam.target[0], zy = eye[1] - cam.target[1], zz = eye[2] - cam.target[2];
  const zl = Math.hypot(zx, zy, zz) || 1; zx /= zl; zy /= zl; zz /= zl;
  let xx = zz, xy = 0, xz = -zx;
  let xl = Math.hypot(xx, xy, xz);
  if (xl < 1e-5) { xx = 1; xy = 0; xz = 0; xl = 1; }
  xx /= xl; xy /= xl; xz /= xl;
  const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
  return { eye, right: [xx, xy, xz], up: [yx, yy, yz], forward: [-zx, -zy, -zz] };
}

function pickVoxelAtClientPos(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
  const ndcY = 1 - ((clientY - rect.top) / rect.height) * 2;
  const aspect = rect.width / Math.max(1, rect.height);
  const tanHalf = Math.tan((38 * Math.PI / 180) / 2);
  const { eye, right, up, forward } = getCameraEyeAndBasis();
  let dx = forward[0] + ndcX * aspect * tanHalf * right[0] + ndcY * tanHalf * up[0];
  let dy = forward[1] + ndcX * aspect * tanHalf * right[1] + ndcY * tanHalf * up[1];
  let dz = forward[2] + ndcX * aspect * tanHalf * right[2] + ndcY * tanHalf * up[2];
  const dl = Math.hypot(dx, dy, dz) || 1;
  dx /= dl; dy /= dl; dz /= dl;

  let bestT = Infinity;
  const ox = meshOffset[0], oy = meshOffset[1], oz = meshOffset[2];
  const eps = 1e-6;
  const testMesh = (m) => {
    if (!m) return;
    const pos = m.pos, idx = m.idx;
    for (let i = 0; i < idx.length; i += 3) {
      const i0 = idx[i] * 3, i1 = idx[i + 1] * 3, i2 = idx[i + 2] * 3;
      const v0x = pos[i0] + ox, v0y = pos[i0 + 1] + oy, v0z = pos[i0 + 2] + oz;
      const e1x = pos[i1] + ox - v0x, e1y = pos[i1 + 1] + oy - v0y, e1z = pos[i1 + 2] + oz - v0z;
      const e2x = pos[i2] + ox - v0x, e2y = pos[i2 + 1] + oy - v0y, e2z = pos[i2 + 2] + oz - v0z;
      const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
      const det = e1x * px + e1y * py + e1z * pz;
      if (Math.abs(det) < eps) continue;
      const invDet = 1 / det;
      const tx = eye[0] - v0x, ty = eye[1] - v0y, tz = eye[2] - v0z;
      const u = (tx * px + ty * py + tz * pz) * invDet;
      if (u < -1e-4 || u > 1 + 1e-4) continue;
      const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
      const v = (dx * qx + dy * qy + dz * qz) * invDet;
      if (v < -1e-4 || u + v > 1 + 1e-4) continue;
      const t = (e2x * qx + e2y * qy + e2z * qz) * invDet;
      if (t <= 0.1 || t >= bestT) continue;
      const hx = eye[0] + dx * t, hy = eye[1] + dy * t, hz = eye[2] + dz * t;
      if (hx < clip.minX - 0.01 || hx > clip.maxX + 0.01 || hy < clip.minY - 0.01 || hy > clip.maxY + 0.01 || hz < clip.minZ - 0.01 || hz > clip.maxZ + 0.01) continue;
      bestT = t;
    }
  };
  testMesh(pickGeom.opaque);
  testMesh(pickGeom.transparent);
  if (!Number.isFinite(bestT)) return null;
  let wx = Math.floor(eye[0] + dx * (bestT + 0.02));
  let wy = Math.floor(eye[1] + dy * (bestT + 0.02));
  let wz = Math.floor(eye[2] + dz * (bestT + 0.02));
  if (wx < clip.minX || wx >= clip.maxX || wy < clip.minY || wy >= clip.maxY || wz < clip.minZ || wz >= clip.maxZ) {
    wx = Math.floor(eye[0] + dx * Math.max(0.05, bestT - 0.02));
    wy = Math.floor(eye[1] + dy * Math.max(0.05, bestT - 0.02));
    wz = Math.floor(eye[2] + dz * Math.max(0.05, bestT - 0.02));
  }
  return { x: wx - refBaseOffset.x, y: wy - refBaseOffset.y, z: wz - refBaseOffset.z };
}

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
    const readMesh = (info, saveKey) => {
      const pos = new Float32Array(buf, off, info.vCount * 3); off += pos.byteLength;
      const uv = new Float32Array(buf, off, info.vCount * 2); off += uv.byteLength;
      const col = new Float32Array(buf, off, info.vCount * 4); off += col.byteLength;
      const idx = new Uint32Array(buf, off, info.iCount); off += idx.byteLength;
      if (saveKey) pickGeom[saveKey] = info.iCount > 0 ? { pos: new Float32Array(pos), idx: new Uint32Array(idx) } : null;
      return uploadSubMesh(pos, uv, col, idx);
    };
    disposeSubMesh(sceneBuffers.opaque);
    disposeSubMesh(sceneBuffers.transparent);
    disposeSubMesh(sceneBuffers.overlay);
    sceneBuffers = {
      opaque: readMesh(hdr.opaque, 'opaque'),
      transparent: readMesh(hdr.transparent, 'transparent'),
      overlay: readMesh(hdr.overlay, null),
    };

    // Align base variant cleanly inside latest iteration's coordinate frame so Spacebar Before/After never jumps!
    const refOffset = curEntry.variants[curEntry.variants.length - 1]?.baseOffset ?? { x: 0, y: 0, z: 0 };
    refBaseOffset = refOffset;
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
    rebuildAnnotationGeometry();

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
  if (annTriVao || annLineVao) {
    gl.useProgram(lineProg);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniformMatrix4fv(uLineMvp, false, mvp);
    if (annTriVao) {
      gl.depthMask(false);
      gl.bindVertexArray(annTriVao);
      gl.drawArrays(gl.TRIANGLES, 0, annTriVertCount);
      gl.depthMask(true);
    }
    if (annLineVao) {
      gl.bindVertexArray(annLineVao);
      gl.drawArrays(gl.LINES, 0, annLineVertCount);
    }
  }

  document.getElementById('hud-cam').textContent = \`方位 \${Math.round(((cam.az%360)+360)%360)}° · 仰角 \${Math.round(cam.el)}° · 距离 \${cam.dist.toFixed(1)}\`;
}

// --- Orbit / Zoom / Pan & Click-Pick Controls ---
let dragMode = null, lastX = 0, lastY = 0, downX = 0, downY = 0, downBtn = 0;
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  dragMode = (e.button === 2 || e.shiftKey) ? 'pan' : 'orbit';
  lastX = downX = e.clientX; lastY = downY = e.clientY; downBtn = e.button;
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
canvas.addEventListener('pointerup', (e) => {
  const moved = Math.hypot(e.clientX - downX, e.clientY - downY);
  const wasLeftClick = downBtn === 0 && !e.shiftKey;
  dragMode = null;
  if (pickMode && wasLeftClick && moved < 5) {
    const hit = pickVoxelAtClientPos(e.clientX, e.clientY);
    if (!hit) { showToast('未命中方块，请点在建筑体素上'); return; }
    if (!pickAnchorA) {
      pickAnchorA = hit;
      draftBox = { min: { ...hit }, max: { ...hit } };
      syncDraftEditor(true);
      document.getElementById('pick-status').textContent = \`已选第 1 角 (\${hit.x}, \${hit.y}, \${hit.z})，再点第 2 角拉出区域（或直接写单点批注）\`;
    } else {
      draftBox = normalizeBox(pickAnchorA, hit);
      pickAnchorA = null;
      syncDraftEditor(true);
      document.getElementById('pick-status').textContent = \`已框选 \${formatBbox(draftBox)}，写批注后点保存（或继续点选新角）\`;
    }
    rebuildAnnotationGeometry();
  }
});
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  cam.dist = Math.max(3, Math.min(350, cam.dist * (e.deltaY > 0 ? 1.11 : 0.90)));
  needsDraw = true;
}, { passive: false });
window.addEventListener('resize', () => { needsDraw = true; });
window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;
  if (e.code === 'Space' && curEntry && curEntry.variants.length >= 2) {
    e.preventDefault();
    const latest = curEntry.variants[curEntry.variants.length - 1];
    selectVariant(curVariant.id === 'base' ? latest.id : 'base');
  } else if (e.key === 'r' || e.key === 'R') {
    resetCam();
  } else if (e.key === 'Escape' && pickMode) {
    setPickMode(false);
  }
});

// --- Annotation UI & Persistence ---
function setPickMode(on) {
  pickMode = on;
  if (!on) pickAnchorA = null;
  document.getElementById('btn-pick-mode').classList.toggle('warn-active', on);
  document.getElementById('btn-pick-mode').textContent = on ? '退出框选' : '3D 点击框选';
  canvas.classList.toggle('picking', on);
  const st = document.getElementById('pick-status');
  st.style.display = on ? 'block' : 'none';
  if (on) st.textContent = '框选已开启：轻点第 1 个角方块（拖动仍可旋转视角，Esc 退出）';
  rebuildAnnotationGeometry();
}

function syncDraftEditor(open) {
  const ed = document.getElementById('draft-editor');
  if (!open || !draftBox) { ed.style.display = 'none'; return; }
  ed.style.display = 'flex';
  document.getElementById('box-x1').value = String(draftBox.min.x);
  document.getElementById('box-x2').value = String(draftBox.max.x);
  document.getElementById('box-y1').value = String(draftBox.min.y);
  document.getElementById('box-y2').value = String(draftBox.max.y);
  document.getElementById('box-z1').value = String(draftBox.min.z);
  document.getElementById('box-z2').value = String(draftBox.max.z);
}

for (const id of ['box-x1', 'box-x2', 'box-y1', 'box-y2', 'box-z1', 'box-z2']) {
  document.getElementById(id).addEventListener('change', () => {
    const x1 = Math.trunc(Number(document.getElementById('box-x1').value) || 0);
    const x2 = Math.trunc(Number(document.getElementById('box-x2').value) || 0);
    const y1 = Math.trunc(Number(document.getElementById('box-y1').value) || 0);
    const y2 = Math.trunc(Number(document.getElementById('box-y2').value) || 0);
    const z1 = Math.trunc(Number(document.getElementById('box-z1').value) || 0);
    const z2 = Math.trunc(Number(document.getElementById('box-z2').value) || 0);
    draftBox = normalizeBox({ x: x1, y: y1, z: z1 }, { x: x2, y: y2, z: z2 });
    syncDraftEditor(true);
    rebuildAnnotationGeometry();
  });
}

async function saveAnnotationsToDisk() {
  if (!curEntry) return;
  const res = await fetch('/api/annotations?entry=' + encodeURIComponent(curEntry.id), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entryId: curEntry.id, label: curEntry.label, annotations }),
  });
  if (res.ok) {
    const info = await res.json();
    showToast(\`已保存 \${annotations.length} 条批注 → \${info.fileName}\`);
  }
}

async function loadAnnotationsForEntry() {
  annotations = [];
  selectedAnnId = null;
  draftBox = null;
  pickAnchorA = null;
  syncDraftEditor(false);
  if (!curEntry) { renderAnnotationList(); return; }
  try {
    const res = await fetch('/api/annotations?entry=' + encodeURIComponent(curEntry.id));
    if (res.ok) {
      const data = await res.json();
      annotations = Array.isArray(data.annotations) ? data.annotations : [];
    }
  } catch { /* ignore */ }
  renderAnnotationList();
  rebuildAnnotationGeometry();
}

function renderAnnotationList() {
  document.getElementById('ann-count').textContent = \`\${annotations.length} 条\`;
  const list = document.getElementById('ann-list');
  list.innerHTML = '';
  if (annotations.length === 0) {
    list.innerHTML = '<div style="font-size:11px;color:var(--muted);padding:4px 2px">暂无批注：点上方「3D 点击框选」或「切面转选框」标记区域</div>';
    return;
  }
  annotations.forEach((a, idx) => {
    const meta = TAG_META[a.tag] || TAG_META.issue;
    const item = document.createElement('div');
    item.className = 'ann-item' + (a.id === selectedAnnId ? ' selected' : '');
    item.style.borderLeftColor = meta.hex;
    item.onclick = () => {
      selectedAnnId = (selectedAnnId === a.id) ? null : a.id;
      if (selectedAnnId) {
        const b = a.bbox;
        cam.target = [
          (b.min.x + b.max.x + 1) * 0.5 + refBaseOffset.x,
          (b.min.y + b.max.y + 1) * 0.5 + refBaseOffset.y,
          (b.min.z + b.max.z + 1) * 0.5 + refBaseOffset.z,
        ];
      }
      renderAnnotationList();
      rebuildAnnotationGeometry();
    };
    const head = document.createElement('div');
    head.className = 'ann-head';
    const tagSpan = document.createElement('span');
    tagSpan.className = 'ann-tag';
    tagSpan.style.background = meta.hex + '28';
    tagSpan.style.color = meta.hex;
    tagSpan.textContent = \`#\${idx + 1} \${meta.label}\`;
    const delBtn = document.createElement('button');
    delBtn.className = 'danger';
    delBtn.style.padding = '1px 6px';
    delBtn.style.fontSize = '10px';
    delBtn.textContent = '删除';
    delBtn.onclick = async (ev) => {
      ev.stopPropagation();
      annotations = annotations.filter((x) => x.id !== a.id);
      if (selectedAnnId === a.id) selectedAnnId = null;
      renderAnnotationList();
      rebuildAnnotationGeometry();
      await saveAnnotationsToDisk();
    };
    head.appendChild(tagSpan);
    head.appendChild(delBtn);

    const coords = document.createElement('div');
    coords.className = 'ann-coords';
    coords.textContent = \`\${formatBbox(a.bbox)} · \${a.variant || 'base'}\`;

    const note = document.createElement('div');
    note.className = 'ann-note';
    note.textContent = a.note || '(无文字说明)';

    item.appendChild(head);
    item.appendChild(coords);
    item.appendChild(note);
    list.appendChild(item);
  });
}

document.getElementById('btn-pick-mode').onclick = () => setPickMode(!pickMode);
document.getElementById('btn-slice-to-box').onclick = () => {
  const bMin = { x: clip.minX - refBaseOffset.x, y: clip.minY - refBaseOffset.y, z: clip.minZ - refBaseOffset.z };
  const bMax = {
    x: Math.max(bMin.x, clip.maxX - 1 - refBaseOffset.x),
    y: Math.max(bMin.y, clip.maxY - 1 - refBaseOffset.y),
    z: Math.max(bMin.z, clip.maxZ - 1 - refBaseOffset.z),
  };
  pickAnchorA = null;
  draftBox = normalizeBox(bMin, bMax);
  syncDraftEditor(true);
  rebuildAnnotationGeometry();
  showToast('已将当前剖面转为选框');
};
document.getElementById('btn-clear-draft').onclick = () => {
  draftBox = null; pickAnchorA = null; syncDraftEditor(false); rebuildAnnotationGeometry();
};
document.getElementById('chk-show-anns').onchange = rebuildAnnotationGeometry;
document.getElementById('btn-add-ann').onclick = async () => {
  if (!draftBox) { showToast('请先框选区域'); return; }
  const tag = document.getElementById('ann-tag').value;
  const note = document.getElementById('ann-note').value.trim();
  const entry = {
    id: 'ann_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
    tag,
    note,
    variant: curVariant ? curVariant.id : 'base',
    bbox: draftBox,
    createdAt: new Date().toISOString(),
  };
  annotations.push(entry);
  selectedAnnId = entry.id;
  draftBox = null;
  pickAnchorA = null;
  document.getElementById('ann-note').value = '';
  syncDraftEditor(false);
  renderAnnotationList();
  rebuildAnnotationGeometry();
  await saveAnnotationsToDisk();
};

function buildFeedbackMarkdown() {
  const lines = [\`### 3D 区域批注（\${curEntry?.label || ''}）\`];
  annotations.forEach((a, i) => {
    const m = TAG_META[a.tag] || TAG_META.issue;
    lines.push(\`\${i + 1}. **[\${m.label}]** \` + '\`' + formatBbox(a.bbox) + '\`' + \`（\${a.variant || 'base'}）：\${a.note || '无说明'}\`);
  });
  return lines.join('\\n');
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    showToast('已复制 ' + label);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
    showToast('已复制 ' + label);
  }
}

document.getElementById('btn-copy-md').onclick = () => {
  if (annotations.length === 0) { showToast('暂无批注可复制'); return; }
  copyText(buildFeedbackMarkdown(), 'Markdown 反馈');
};
document.getElementById('btn-copy-json').onclick = () => {
  if (annotations.length === 0) { showToast('暂无批注可复制'); return; }
  copyText(JSON.stringify({ entryId: curEntry?.id, label: curEntry?.label, annotations }, null, 2), 'JSON');
};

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
  loadAnnotationsForEntry();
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

  function resolveAnnotationPath(entryId) {
    const entry = entries.find((e) => e.id === entryId) ?? entries[0];
    if (entry?.workdir && fs.existsSync(entry.workdir)) {
      return path.join(entry.workdir, "user_annotations.json");
    }
    const dir = path.join(REPO_ROOT, "temp", "viewer_annotations");
    fs.mkdirSync(dir, { recursive: true });
    const safeName = String(entryId || "default").replace(/[^a-zA-Z0-9._-]+/g, "_");
    return path.join(dir, `${safeName}.json`);
  }

  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on("data", (chunk) => {
        total += chunk.length;
        if (total > 2 * 1024 * 1024) { reject(new Error("Body too large")); req.destroy(); return; }
        chunks.push(chunk);
      });
      req.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
        catch (err) { reject(err); }
      });
      req.on("error", reject);
    });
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
      if (u.pathname === "/api/annotations") {
        const entryId = u.searchParams.get("entry") || entries[0].id;
        const filePath = resolveAnnotationPath(entryId);
        if (req.method === "GET") {
          const payload = fs.existsSync(filePath)
            ? JSON.parse(fs.readFileSync(filePath, "utf8"))
            : { entryId, annotations: [] };
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          res.end(JSON.stringify(payload));
          return;
        }
        if (req.method === "POST") {
          const body = await readJsonBody(req);
          const list = Array.isArray(body.annotations) ? body.annotations : [];
          const out = {
            schemaVer: 1,
            entryId,
            label: typeof body.label === "string" ? body.label : entryId,
            updatedAt: new Date().toISOString(),
            annotations: list,
          };
          fs.writeFileSync(filePath, JSON.stringify(out, null, 2), "utf8");
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, fileName: path.basename(filePath), path: filePath, count: list.length }));
          return;
        }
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
