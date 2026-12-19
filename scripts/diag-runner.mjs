#!/usr/bin/env node
/**
 * Renoblock Phase B Diagnostic Sandbox & Telemetry Runner (`scripts/diag-runner.mjs`)
 *
 * Subcommands:
 *   init   --build <file.litematic> --workdir <dir> --name <label> [--pack <path>] [--profile survival_base|creative_landmark] [--ground-y <n>] [--no-api-doc]
 *   probe  --workdir <dir> --min x,y,z --max x,y,z
 *   slice  --workdir <dir> --axis y|x|z --coord <n> [--min x,y,z --max x,y,z] [--mode blocks|locks|both] [--iter <n>]
 *   locks  --workdir <dir> [--min x,y,z --max x,y,z]
 *   view   --workdir <dir> --panels "angle[:pitch[:mode[:yMin..yMax[:x1,y1,z1..x2,y2,z2]]]],..." [--iter <n>] [--out <name.png>]
 *   trace  --workdir <dir> --pos x,y,z [--kind auto|rail|redstone|waterway|stair_shaft]
 *   run    --workdir <dir> --script <file.mjs> [--note "..."] [--cut-y <n>] [--ground-y <n>]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  makeBlockState,
  PermissionCode,
  voxelIndex,
} from "../packages/contracts/dist/index.js";
import { loadMc12111Snapshot, readLitematic, writeLitematic } from "../packages/io/dist/index.js";
import {
  auditSurvival,
  canReskinLockedVoxel,
  collectBaseDefectFingerprints,
  computeDeliveryBom,
  computePaletteMetrics,
  createBaseAnalysisSnapshot,
  findLocks,
  formatCompactAgentSkeleton,
  materialize,
  probeRegion,
  RenoblockScriptContext,
  sliceRegion,
  traceNetwork,
} from "../packages/core/dist/index.js";
import {
  createResourceStack,
  ensureVanillaAssets,
  renderCustomViews,
  renderDiagnosticBundle,
} from "../packages/render/dist/index.js";

function parseArgs(argv) {
  const cmd = argv[0] ?? "";
  const flags = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) flags[key] = true;
      else { flags[key] = next; i++; }
    }
  }
  return { cmd, flags };
}

function parseVec3(str, flagName) {
  const parts = String(str ?? "").split(",").map((s) => Number(s.trim()));
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    throw new Error(`Invalid --${flagName} "${str}". Expected x,y,z integers.`);
  }
  return { x: Math.trunc(parts[0]), y: Math.trunc(parts[1]), z: Math.trunc(parts[2]) };
}

async function writeFileSafe(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.writeFileSync(filePath, data);
      return;
    } catch (err) {
      if (attempt === 4) throw err;
      await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
    }
  }
}

function appendTrace(workdir, entry) {
  const tracePath = path.join(workdir, "diag_trace.jsonl");
  fs.appendFileSync(tracePath, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n", "utf8");
}

function countTraceEvents(workdir, eventName) {
  const tracePath = path.join(workdir, "diag_trace.jsonl");
  if (!fs.existsSync(tracePath)) return 0;
  return fs
    .readFileSync(tracePath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .reduce((n, l) => {
      try { return JSON.parse(l).event === eventName ? n + 1 : n; } catch { return n; }
    }, 0);
}

function permName(code) {
  if (code === PermissionCode.RED) return "RED";
  if (code === PermissionCode.YELLOW) return "YELLOW";
  if (code === PermissionCode.ORANGE_RESKIN) return "ORANGE_RESKIN";
  if (code === PermissionCode.READONLY) return "READONLY";
  if (code === PermissionCode.CUSTOM_STATE) return "CUSTOM_STATE";
  return "GREEN";
}

function summarizeLocksInBounds(ir, lockResult, bounds) {
  const minX = Math.max(0, bounds.min.x);
  const minY = Math.max(0, bounds.min.y);
  const minZ = Math.max(0, bounds.min.z);
  const maxX = Math.min(ir.size.x - 1, bounds.max.x);
  const maxY = Math.min(ir.size.y - 1, bounds.max.y);
  const maxZ = Math.min(ir.size.z - 1, bounds.max.z);

  const counts = { GREEN: 0, ORANGE_RESKIN: 0, YELLOW: 0, RED: 0, READONLY: 0, CUSTOM_STATE: 0 };
  const reasonCounts = {};
  for (let y = minY; y <= maxY; y++) {
    for (let z = minZ; z <= maxZ; z++) {
      for (let x = minX; x <= maxX; x++) {
        const idx = voxelIndex(x, y, z, ir.size);
        const code = lockResult.permissionMask[idx];
        counts[permName(code)]++;
        if (code === PermissionCode.RED || code === PermissionCode.YELLOW || code === PermissionCode.ORANGE_RESKIN) {
          const r = lockResult.lockReasons.get(idx) ?? "locked";
          reasonCounts[r] = (reasonCounts[r] ?? 0) + 1;
        }
      }
    }
  }
  return { counts, reasonCounts };
}

function buildApiCheatsheet(workdir) {
  const scriptDest = path.join(workdir, "renovate.mjs");
  return `# Renoblock Renovation Script API (Phase B+ L1 Cheatsheet)

Export an ES module \`renovate.mjs\` in your workdir:
\`\`\`js
export default function renovate(ctx, { makeBlockState }) {
  // Always group logical parts so players can toggle/revert each independently:
  ctx.inGroup("c1/walls", () => { ... });
  // Put outward-expanded additions (porticos/balconies/plinths/fins) in their own group (e.g. "c1/ext_portico")!
}
\`\`\`

## 1. CLI Inspection & Execution Commands (run from repo root)
- **Ruled ASCII Slice (<50ms, <=48x48, shows block legend + R/O/Y/G lock map; supports post-edit \`--iter N\`!)**:
  \`node scripts/diag-runner.mjs slice --workdir "${workdir}" --axis y --coord 12 [--iter 1] [--min x1,y1,z1 --max x2,y2,z2] [--mode both|blocks|locks]\`
- **Exact Lock Coordinates (grouped by reason)**:
  \`node scripts/diag-runner.mjs locks --workdir "${workdir}" [--min x1,y1,z1 --max x2,y2,z2]\`
- **Probe Sub-Region Summary**:
  \`node scripts/diag-runner.mjs probe --workdir "${workdir}" --min x1,y1,z1 --max x2,y2,z2\`
- **On-Demand Batched Semantic Camera (1..4 panels in ONE PNG; max 3 calls/task)**:
  \`node scripts/diag-runner.mjs view --workdir "${workdir}" --panels "W:eye:textured,top:high:textured,NW:iso:manmade,SE:iso:textured:10..20" [--iter 1]\`
  - Angles: \`N|S|E|W|NE|NW|SE|SW|top\` | Pitch: \`eye|iso|high\` | Mode: \`textured|locks|clay|manmade\` | Optional \`yMin..yMax\` slab clip!
- **Run, Audit & Render Script**:
  \`node scripts/diag-runner.mjs run --workdir "${workdir}" --script "${scriptDest}" --note "short change note"\`

## 2. Coordinate System, 4-Tier Locks & Safety Rules
- Original coordinates: \`0 <= x < ctx.base.size.x\`, \`0 <= y < ctx.base.size.y\`, \`0 <= z < ctx.base.size.z\` (\`+Y\` up, \`-Z\` north, \`+Z\` south, \`+X\` east, \`-X\` west). All audit finding coordinates are also returned in these **original base-anchored coordinates**.
- **Null-safety & BlockStateSpec note**: \`ctx.baseAt(x, y, z)\` and \`ctx.currentAt(x, y, z)\` return \`{ blockId, properties, stateStr } | null\` (**use \`.properties\`, NOT \`.props\`**; \`null\` for air/OOB — guard with \`cell?.blockId\`). \`ctx.pick(...)\` returns \`{ blockId, props? }\`.
- **Outward Expansion (\`ctx.expandBounds(pad, opts?)\`)**: Script coordinates STAY anchored to original \`0..size-1\`! After calling \`ctx.expandBounds({ negX: 2, posX: 2, posY: 6, negZ: 2, posZ: 2 })\`, write directly to negative/outer coords (e.g. \`x = -2\`, \`y = 38\`). Default horizontal soft cap is \`<= 8\` per side (pass \`{ allowLargeExpand: true }\` to unlock up to \`48\`, \`posY\` up to \`96\`); export auto-trims unused all-air outer slices!
- **No \`Math.random()\`** — use \`ctx.rng(salt)()\` (returns a generator \`() => number\` — CALL it!) or \`ctx.noise3D(x, y, z, scale)\`.
- **4-Tier Lock System (zero Dalmatian spots, 100% mechanism safety)**:
  - **GREEN / CUSTOM_STATE**: Freely editable.
  - **ORANGE_RESKIN (🟠)**: Inert solid walls behind paintings/signs/redstone/QC/fluids/climbing-wire cutoffs, movable inert solid blocks in \`piston_push_chain_movable\`, and full glass behind paintings/fluids. **Allows in-place reskinning to any inert full solid opaque conductor** (movable non-destroy solids on piston chains; glass -> stained glass), forbids clearing to air or swapping to slabs/stairs/functional blocks!
  - **YELLOW (🟡)**: Allows strict **1:1 collision- & state-equivalent swaps** on: (a) animal pen \`mob_buffer\`/\`mob_floor\`/\`armor_stand_floor\` (e.g. \`oak_fence -> birch_fence\` or \`spruce_fence -> dark_oak_fence\`), (b) inert stairs in \`piston_push_chain_stair\`/\`qc_stair_reskin\` (exact same \`facing/half/shape/waterlogged\`), and (c) \`fluid_wooden_door\` (wooden door <-> wooden door, exact same states). All other YELLOW locks (chest lid air, fluids, climbing-wire air, QC air) stay strictly protected.
  - **RED (🔴)**: Strictly immutable (redstone, chests/BEs, entities, observer watched face, noteblock base, non-inert piston targets, crops).
- **Style Lineage, Era Diversity & MC 1.21.11 Practical Gotchas**:
  - **Respect original genre unless asked to re-theme**: Inspect \`styleDna\` in \`input_skeleton.json\`. Unless the player asks to re-theme, elevate the build *within its original architectural genre and lighting family* (e.g. keep clean modern/futuristic builds sleek using architectural emitters like \`sea_lantern\`/\`end_rod\`/lit \`redstone_lamp\` or concealed lighting under carpets/slabs/trapdoors, rather than reflexively defaulting to deepslate roofs + spruce + hanging lanterns).
  - **Vanilla shape-companion note**: \`*_concrete\` and \`*_terracotta\` have no stairs/slabs/walls, and \`iron_trapdoor\` needs power to stand vertically — pair modern/classic builds with \`smooth_quartz\`, \`smooth_stone_slab\`, \`polished_andesite\`/\`polished_diorite\`, \`cut_sandstone\`, \`prismarine_brick\`, \`iron_bars\`, \`birch_trapdoor\`, or glass-pane fins instead of sliding into \`deepslate\` stairs.
  - **Never replace 45° diagonal corners with thin \`*_glass_pane\` / \`iron_bars\`** (panes cannot connect diagonally — use full glass blocks or corner posts; audit flags \`UNSEALED_PANE_DIAGONAL_GAP\`).
  - **Flush vertical trapdoor panels/louvers**: \`open: "true"\` lies flush against a wall when \`facing\` points OUTWARD from the wall.
  - **Attachment grounding**: \`hanging: "true"\` lanterns MUST have a solid block directly at \`y+1\`, standing fixtures MUST have support at \`y-1\` (avoid placing \`end_rod\`/\`lantern\`/\`lightning_rod\` atop a \`type: "bottom"\` slab; audit checks \`UNSUPPORTED_ATTACHMENT\`).
  - **Always inspect interiors & all 4 sides** before declaring done (use the multi-story \`cut3d\` card + \`view\` + \`slice --iter N\`).
  - **Standalone schematic boundary context**: When \`boundaryContext\` shows cropped edges touching natural terrain or exterior doors starting above \`Y=0\`, check whether lower rock-bordered tiers are buried basements or ground-flush terrain before punching exterior windows.

## 3. \`ctx\` Methods (Composable Light Primitives — Free Loops Always Welcome!)

### Quick Idiomatic Snippets (Copy-Ready Conventions)
\`\`\`js
// 1. Even-width symmetry (e.g. z in 0..23 -> pivot z: 11.5; auto-flips facing/hinge/axis/shape & respects ORANGE locks):
ctx.withSymmetry({ z: 11.5 }, { mirrorZ: true }, (symSet) => {
  symSet(2, 12, 3, "minecraft:smooth_quartz_stairs", { facing: "north", half: "top" });
});
// 2. Facade local frame (u=left->right looking at wall, v=0 at bounds.min.y upward, d=+1 OUTWARD / d=-1 INWARD):
ctx.onFacade({ min: { x: 0, y: 11, z: 0 }, max: { x: 0, y: 19, z: 23 } }, "west", (f) => {
  f.set(2, 3, 1, "minecraft:polished_andesite_slab", { type: "top" }); // protrudes 1 block west
});
// 3. Bulk lock-safe swap across GREEN + ORANGE_RESKIN in 1 line:
ctx.preserveReplace(bounds, ["minecraft:quartz_block"], ctx.pat.solid("minecraft:smooth_quartz"), { includeReskinnable: true });
\`\`\`

### Layer 0 — Queries, Expansion & Geometry Samplers
- \`ctx.base.size\`, \`ctx.getBounds()\`, \`ctx.expandBounds({ negX?, posX?, negY?, posY?, negZ?, posZ? }, { allowLargeExpand? }?)\`
- \`ctx.inBounds(x, y, z)\`, \`ctx.baseAt(x, y, z)\` (-> \`Spec | null\`), \`ctx.currentAt(x, y, z)\` (-> \`Spec | null\`), \`ctx.isAir(x, y, z)\`
- \`ctx.isGreen(x, y, z)\`, \`ctx.isReskinnable(x, y, z)\`, \`ctx.lockAt(x, y, z)\`, \`ctx.hasLockedNeighbor(x, y, z, rx?, ry?, rz?)\`
- \`ctx.exposedFaces(x, y, z)\`, \`ctx.surfaceY(x, z)\`, \`ctx.findBlocks(bounds, maskFn, limit?)\`
- \`ctx.rng(salt)\` (-> \`() => number\`, CALL IT!), \`ctx.noise3D(x, y, z, scale = 0.25)\`
- \`ctx.geo.line3D(a, b)\`, \`ctx.geo.arch3D(a, b, apexHeight)\`, \`ctx.geo.bezier3D(p0, p1, p2, p3?)\`, \`ctx.geo.catenary(a, b, sag)\` -> \`Vec3[]\`

### Layer 1 — Grouping, Writing, Symmetry, Facades & Region Ops
- \`ctx.inGroup(groupId, () => { ... })\`
- \`ctx.set(x, y, z, blockIdOrSpec, props?, writePolicy?, expectedBlockId?)\` (auto-sets \`persistent: "true"\` on new \`*_leaves\`!)
- \`ctx.swap(x, y, z, targetOrWeightedList, extraProps?, writePolicy?, scale?)\` — single-cell schema-safe swap preserving compatible states & safely dropping unsupported props!
- \`ctx.pick(x, y, z, [{ blockId, weight, props? }, ...], scale?)\` -> \`{ blockId, props? }\` deterministic clustered picker
- \`ctx.clear(x, y, z)\`, \`ctx.setDoor(x, y, z, id, facing, hinge?, open?)\`, \`ctx.setBed(x, y, z, id, facing)\`
- \`ctx.fill(bounds, patternOrId, maskFn?, writePolicy?)\`
- \`ctx.withSymmetry({ x?, z? }, { mirrorX?, mirrorZ? }, (symSet, symClear) => { ... })\`
- \`ctx.onFacade(bounds, facing, (f) => { /* f.width, f.height, f.set(u,v,d, id, { facing: "out"|"in"|"left"|"right" }), f.swap, f.at, f.dir */ })\`
- \`ctx.cloneRegion(srcBounds, dstMin, d4?, { skipAir?, writePolicy?, maskFn? }?)\`
- \`ctx.stackRegion(srcBounds, stepVec, count, opts?)\`, \`ctx.moveRegion(srcBounds, deltaVec, opts?)\`

### Layer 2 — Selection & Palette Wing (\`ctx.mask.*\` & \`ctx.pat.*\`)
- Masks: \`onlyGreen()\`, \`reskinnable()\`, \`block(...ids)\`, \`baseBlock(...ids)\`, \`family(...fams)\`, \`colorNear(refId, maxDeltaE?)\`, \`connectedFrom(seeds, { match?, maxVoxels?, bounds?, diagonal? }?)\`, \`belowRoof()\`, \`exposed()\`, \`and\`, \`or\`, \`not\`
- Patterns: \`solid(id, props?)\`, \`preserve(id, extraProps?)\`, \`familySwap(targetFamily)\`, \`cluster([{ blockId, weight, props? }], scale?)\`, \`paletteMatch(targetId, { jitter?, scale? }?)\`, \`autoshade(yMin, yMax, ids, noiseStrength?)\`

### Layer 3 — High-Leverage Optional Shortcuts
- \`ctx.preserveReplace(bounds, fromIds, pattern, { exposedOnly?, writePolicy?, exclude?, matchAgainst?: "current"|"base", includeReskinnable?: true }?)\`
- \`ctx.recladAndExtendRoof(roofBounds, { fromRoofBlocks, bodyPattern, slabPattern?, trimStairBlock?, trimPattern?, backingBlock?, extendEaves?, exclude? }?)\`
- \`ctx.planarFrameAndBand(bounds, { pillarBlock?, bandYLevels?, bandBlock?, exclude? })\`
- \`ctx.recessedOpening(openingBounds, facing, { glassBlock?, sillStairBlock?, lintelSlabBlock? })\`
- \`ctx.distanceFieldRoof(footprintBounds, baseY, { stairBlock, backingBlock, ridgeSlabBlock?, maxHeight? })\`
- \`ctx.autoSpawnProofLight(bounds, { maxLanterns?, lanternBlock? }?)\` (pass \`lanternBlock: "minecraft:sea_lantern"\` / \`"minecraft:end_rod"\` / \`"minecraft:lantern"\` to match build style; inspect \`ctx.lastLightDiag\` if 0 placed!)
`;
}

async function cmdInit(flags) {
  const buildPath = path.resolve(String(flags.build ?? ""));
  const workdir = path.resolve(String(flags.workdir ?? ""));
  const buildName = String(flags.name ?? path.basename(buildPath, ".litematic"));
  const profile = String(flags.profile ?? "survival_base");
  const groundY = flags["ground-y"] !== undefined ? Number(flags["ground-y"]) : undefined;
  const packPaths = typeof flags.pack === "string" && flags.pack ? flags.pack.split(",").filter(Boolean).map((p) => path.resolve(p)) : [];
  const noApiDoc = Boolean(flags["no-api-doc"]);

  if (!buildPath || !fs.existsSync(buildPath)) throw new Error(`Missing --build file: ${buildPath}`);
  if (!workdir) throw new Error("Missing --workdir");

  fs.mkdirSync(workdir, { recursive: true });
  const mcSnap = loadMc12111Snapshot();
  const baseIr = await readLitematic(new Uint8Array(fs.readFileSync(buildPath)));
  const baseDefects = collectBaseDefectFingerprints(baseIr, mcSnap);
  const { snapshot, lockResult } = createBaseAnalysisSnapshot(baseIr, {
    buildProfile: profile,
    baseDefectFingerprints: baseDefects,
    snapshot: mcSnap,
  });

  const vanilla = await ensureVanillaAssets({ versionId: "1.21.11", acceptMojangEula: true, mirror: "auto" });
  const stack = createResourceStack(vanilla.cacheZipPath, packPaths);
  const bundle = await renderDiagnosticBundle(baseIr, stack, {
    buildName,
    ...(groundY !== undefined ? { groundY } : {}),
  });

  await writeFileSafe(path.join(workdir, "input_card.png"), bundle.diagnosticCardPng);
  await writeFileSafe(path.join(workdir, "input_cut3d.png"), bundle.cut3dPng);
  if (bundle.xrayPng) {
    await writeFileSafe(path.join(workdir, "input_xray.png"), bundle.xrayPng);
  }
  if (packPaths.length > 0) {
    await writeFileSafe(path.join(workdir, "input_pack_compare.png"), bundle.packComparison.pngBytes);
  }

  const compactSkel = formatCompactAgentSkeleton(snapshot.skeleton);
  const fullBounds = { min: { x: 0, y: 0, z: 0 }, max: { x: baseIr.size.x - 1, y: baseIr.size.y - 1, z: baseIr.size.z - 1 } };
  const lockSummary = summarizeLocksInBounds(baseIr, lockResult, fullBounds);

  await writeFileSafe(
    path.join(workdir, "input_skeleton.json"),
    typeof compactSkel === "string" ? compactSkel : JSON.stringify(compactSkel, null, 2),
  );
  await writeFileSafe(path.join(workdir, "input_lock_summary.json"), JSON.stringify(lockSummary, null, 2));

  if (!noApiDoc) {
    await writeFileSafe(path.join(workdir, "API_CHEATSHEET.md"), buildApiCheatsheet(workdir));
  }

  const meta = {
    buildPath,
    buildName,
    profile,
    ...(groundY !== undefined ? { groundY } : {}),
    packPaths,
    size: baseIr.size,
    dataVersion: baseIr.dataVersion,
    baseVolumeHash: snapshot.baseVolumeHash,
    lockSummary: lockSummary.counts,
    storiesCount: snapshot.skeleton.stories?.length ?? 0,
    primaryFrontFacing: bundle.primaryFrontFacing,
    hasXray: Boolean(bundle.xrayPng),
    createdAt: new Date().toISOString(),
  };
  await writeFileSafe(path.join(workdir, "meta.json"), JSON.stringify(meta, null, 2));
  await writeFileSafe(path.join(workdir, "diag_trace.jsonl"), "");
  appendTrace(workdir, { event: "init", buildName, size: baseIr.size, profile, lockCounts: lockSummary.counts });

  console.log(JSON.stringify({ ok: true, workdir, ...meta }, null, 2));
}

async function loadWorkdirState(workdir, iterNum) {
  const metaPath = path.join(workdir, "meta.json");
  if (!fs.existsSync(metaPath)) throw new Error(`Workdir not initialized (missing meta.json): ${workdir}`);
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  const mcSnap = loadMc12111Snapshot();
  const litematicPath =
    iterNum !== undefined
      ? path.join(workdir, `iter_${String(iterNum).padStart(2, "0")}.litematic`)
      : meta.buildPath;
  if (!fs.existsSync(litematicPath)) throw new Error(`Schematic not found: ${litematicPath}`);
  const baseIr = await readLitematic(new Uint8Array(fs.readFileSync(litematicPath)));
  const baseDefects = collectBaseDefectFingerprints(baseIr, mcSnap);
  const { snapshot, lockResult } = createBaseAnalysisSnapshot(baseIr, {
    buildProfile: meta.profile,
    baseDefectFingerprints: baseDefects,
    snapshot: mcSnap,
  });
  return { meta, mcSnap, baseIr, snapshot, lockResult };
}

async function cmdProbe(flags) {
  const workdir = path.resolve(String(flags.workdir ?? ""));
  const min = parseVec3(flags.min, "min");
  const max = parseVec3(flags.max, "max");
  const bounds = { min, max };
  const { baseIr, lockResult } = await loadWorkdirState(workdir);
  const res = probeRegion(baseIr, bounds);
  const locksInRegion = summarizeLocksInBounds(baseIr, lockResult, bounds);

  appendTrace(workdir, {
    event: "probe",
    bounds: res.bounds,
    solidCount: res.solidCount,
    redstoneCount: res.redstoneCount,
    lockCounts: locksInRegion.counts,
  });

  console.log(JSON.stringify({ ...res, locksInRegion }, null, 2));
}

async function cmdSlice(flags) {
  const workdir = path.resolve(String(flags.workdir ?? ""));
  const axis = String(flags.axis ?? "y");
  const coord = Number(flags.coord ?? 0);
  const mode = String(flags.mode ?? "both");
  const iterNum = flags.iter !== undefined ? Number(flags.iter) : undefined;
  const bbox = flags.min && flags.max ? { min: parseVec3(flags.min, "min"), max: parseVec3(flags.max, "max") } : undefined;
  const { baseIr, lockResult } = await loadWorkdirState(workdir, iterNum);
  const res = sliceRegion(baseIr, lockResult, { axis, coord, bbox, mode });
  appendTrace(workdir, { event: "slice", axis, coord, mode, iter: iterNum ?? 0, clamped: res.clamped });
  console.log(`=== SLICE ${axis.toUpperCase()}=${res.coord} [iter=${iterNum ?? 0}, size=${baseIr.size.x}x${baseIr.size.y}x${baseIr.size.z}] (${res.uAxis}:${res.uRange[0]}..${res.uRange[1]}, ${res.vAxis}:${res.vRange[0]}..${res.vRange[1]}${res.clamped ? " [CLAMPED<=48]" : ""}) ===`);
  console.log("Legend:", JSON.stringify(res.legend));
  if (res.blocksAscii) console.log("\n[BLOCKS]\n" + res.blocksAscii);
  if (res.locksAscii) console.log("\n[LOCKS: R=RED O=ORANGE_RESKIN Y=YELLOW .=GREEN]\n" + res.locksAscii);
}

async function cmdLocks(flags) {
  const workdir = path.resolve(String(flags.workdir ?? ""));
  const bbox = flags.min && flags.max ? { min: parseVec3(flags.min, "min"), max: parseVec3(flags.max, "max") } : undefined;
  const { baseIr, lockResult } = await loadWorkdirState(workdir);
  const res = findLocks(baseIr, lockResult, bbox);
  appendTrace(workdir, { event: "locks", bounds: res.bounds, counts: res.counts });
  console.log(JSON.stringify(res, null, 2));
}

function parsePanelsSpec(str) {
  // Format per panel: "angle[:pitch[:mode[:yMin..yMax[:x1,y1,z1..x2,y2,z2]]]]"
  return String(str ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 4)
    .map((token) => {
      const parts = token.split(":");
      const angle = parts[0] || "SE";
      const pitch = parts[1] || "iso";
      const mode = parts[2] || "textured";
      let cutY;
      if (parts[3] && parts[3].includes("..")) {
        const [a, b] = parts[3].split("..").map(Number);
        cutY = {
          ...(Number.isFinite(a) ? { min: a } : {}),
          ...(Number.isFinite(b) ? { max: b } : {}),
        };
      }
      let target = "full";
      if (parts[4] && parts[4].includes("..")) {
        const [p1, p2] = parts[4].split("..");
        target = { min: parseVec3(p1, "panel.min"), max: parseVec3(p2, "panel.max") };
      }
      return { angle, pitch, mode, ...(cutY ? { cutY } : {}), target };
    });
}

async function cmdView(flags) {
  const workdir = path.resolve(String(flags.workdir ?? ""));
  const iterNum = flags.iter !== undefined ? Number(flags.iter) : undefined;
  const used = countTraceEvents(workdir, "view");
  if (used >= 3 && !flags.force) {
    throw new Error("On-demand view budget reached (3/3 calls used). Batch up to 4 panels per call!");
  }
  const reqs = parsePanelsSpec(flags.panels);
  if (reqs.length === 0) throw new Error("Missing --panels (e.g. \"W:eye:textured,top:high:textured,NW:iso:manmade\")");
  const { meta, baseIr, lockResult } = await loadWorkdirState(workdir, iterNum);
  const vanilla = await ensureVanillaAssets({ versionId: "1.21.11", acceptMojangEula: true, mirror: "auto" });
  const stack = createResourceStack(vanilla.cacheZipPath, meta.packPaths ?? []);
  const png = await renderCustomViews(baseIr, stack, reqs, {
    buildName: `${meta.buildName}${iterNum !== undefined ? ` [iter_${String(iterNum).padStart(2, "0")}]` : ""}`,
    permissionMask: lockResult.permissionMask,
  });
  const outName = String(flags.out ?? `view_${String(used + 1).padStart(2, "0")}.png`);
  const outPath = path.join(workdir, outName);
  await writeFileSafe(outPath, png);
  appendTrace(workdir, { event: "view", call: used + 1, iter: iterNum ?? 0, panels: reqs, outPath });
  console.log(JSON.stringify({ ok: true, call: used + 1, budgetRemaining: Math.max(0, 2 - used), outPath, panels: reqs }, null, 2));
}

async function cmdTrace(flags) {
  const workdir = path.resolve(String(flags.workdir ?? ""));
  const pos = parseVec3(flags.pos, "pos");
  const kind = String(flags.kind ?? "auto");
  const { baseIr } = await loadWorkdirState(workdir);
  const res = traceNetwork(baseIr, pos, kind);
  appendTrace(workdir, { event: "trace", pos, kind: res.kind, nodeCount: res.nodeCount, capped: res.capped });
  console.log(JSON.stringify(res, null, 2));
}

function nextIterationNumber(workdir) {
  const tracePath = path.join(workdir, "diag_trace.jsonl");
  if (!fs.existsSync(tracePath)) return 1;
  const lines = fs.readFileSync(tracePath, "utf8").split(/\r?\n/).filter(Boolean);
  let maxIter = 0;
  for (const l of lines) {
    try {
      const o = JSON.parse(l);
      if (o.event === "run" && typeof o.iter === "number" && o.iter > maxIter) maxIter = o.iter;
    } catch { /* ignore */ }
  }
  return maxIter + 1;
}

async function cmdRun(flags) {
  const workdir = path.resolve(String(flags.workdir ?? ""));
  const scriptPath = path.resolve(String(flags.script ?? ""));
  const note = String(flags.note ?? "");
  const cutY = flags["cut-y"] !== undefined ? Number(flags["cut-y"]) : undefined;
  const groundYFlag = flags["ground-y"] !== undefined ? Number(flags["ground-y"]) : undefined;

  if (!fs.existsSync(scriptPath)) throw new Error(`Script not found: ${scriptPath}`);
  const { meta, mcSnap, baseIr, snapshot, lockResult } = await loadWorkdirState(workdir);
  const groundY = groundYFlag ?? meta.groundY;
  const iter = nextIterationNumber(workdir);
  const iterTag = `iter_${String(iter).padStart(2, "0")}`;

  const scriptSrc = fs.readFileSync(scriptPath, "utf8");
  const scriptHash = crypto.createHash("sha256").update(scriptSrc).digest("hex").slice(0, 12);
  const scriptLines = scriptSrc.split(/\r?\n/).length;
  const snapScriptPath = path.join(workdir, `${iterTag}_script.mjs`);
  await writeFileSafe(snapScriptPath, scriptSrc);

  const hasMathRandom = /\bMath\.random\s*\(/.test(scriptSrc);
  const ctx = new RenoblockScriptContext(baseIr, snapshot, 42, mcSnap, lockResult);

  const telemetry = {
    totalSetCalls: 0,
    succeededSetCalls: 0,
    totalClearCalls: 0,
    succeededClearCalls: 0,
    blockedByRedLock: 0,
    blockedByYellowLock: 0,
    blockedByOrangeLock: 0,
    blockedByReadonlyLock: 0,
    blockedOutOfBounds: 0,
    blockedByPolicy: 0,
    orangeReskinsSucceeded: 0,
    yellowReskinsSucceeded: 0,
    blockedReasonCounts: {},
    sampleBlocked: [],
    primitiveCalls: {},
  };
  const seenBlockedKeys = new Set();

  const recordBlock = (x, y, z, triedBlock, perm, reason) => {
    const k = `${x},${y},${z}`;
    telemetry.blockedReasonCounts[reason] = (telemetry.blockedReasonCounts[reason] ?? 0) + 1;
    if (telemetry.sampleBlocked.length < 15 && !seenBlockedKeys.has(k)) {
      seenBlockedKeys.add(k);
      const existing = ctx.inBaseBounds(x, y, z) ? (ctx.baseAt(x, y, z)?.blockId ?? "minecraft:air") : "OUT_OF_BOUNDS";
      telemetry.sampleBlocked.push({ x, y, z, existing, tried: triedBlock, perm, reason });
    }
  };

  const origSet = ctx.set.bind(ctx);
  ctx.set = (x, y, z, specOrId, props, writePolicy = "green_replace", expectedBlockId) => {
    telemetry.totalSetCalls++;
    const tried = typeof specOrId === "string" ? specOrId : specOrId?.blockId ?? "unknown";
    if (!ctx.inBounds(x, y, z)) {
      telemetry.blockedOutOfBounds++;
      recordBlock(x, y, z, tried, "OOB", "out_of_bounds");
      return false;
    }
    const lock = ctx.lockAt(x, y, z);
    const prevSpec = ctx.currentAt(x, y, z);
    const ok = origSet(x, y, z, specOrId, props, writePolicy, expectedBlockId);
    if (ok) {
      telemetry.succeededSetCalls++;
      if (lock.code === PermissionCode.ORANGE_RESKIN) telemetry.orangeReskinsSucceeded++;
      else if (lock.code === PermissionCode.YELLOW) telemetry.yellowReskinsSucceeded++;
      return true;
    }
    const specForCheck = typeof specOrId === "string" ? makeBlockState(specOrId.includes(":") ? specOrId : `minecraft:${specOrId}`, props ?? {}) : specOrId;
    if (!canReskinLockedVoxel(lock.code, lock.reason, prevSpec, specForCheck, mcSnap)) {
      if (lock.code === PermissionCode.RED) telemetry.blockedByRedLock++;
      else if (lock.code === PermissionCode.YELLOW) telemetry.blockedByYellowLock++;
      else if (lock.code === PermissionCode.ORANGE_RESKIN) telemetry.blockedByOrangeLock++;
      else telemetry.blockedByReadonlyLock++;
      recordBlock(x, y, z, tried, permName(lock.code), lock.reason ?? permName(lock.code));
    } else {
      telemetry.blockedByPolicy++;
    }
    return false;
  };

  const origClear = ctx.clear.bind(ctx);
  ctx.clear = (x, y, z) => {
    telemetry.totalClearCalls++;
    if (!ctx.inBounds(x, y, z)) {
      telemetry.blockedOutOfBounds++;
      recordBlock(x, y, z, "AIR", "OOB", "out_of_bounds");
      return false;
    }
    const lock = ctx.lockAt(x, y, z);
    if (lock.code === PermissionCode.RED || lock.code === PermissionCode.YELLOW || lock.code === PermissionCode.ORANGE_RESKIN || lock.code === PermissionCode.READONLY) {
      if (lock.code === PermissionCode.RED) telemetry.blockedByRedLock++;
      else if (lock.code === PermissionCode.YELLOW) telemetry.blockedByYellowLock++;
      else if (lock.code === PermissionCode.ORANGE_RESKIN) telemetry.blockedByOrangeLock++;
      else telemetry.blockedByReadonlyLock++;
      recordBlock(x, y, z, "AIR", permName(lock.code), lock.reason ?? permName(lock.code));
      return false;
    }
    const ok = origClear(x, y, z);
    if (ok) telemetry.succeededClearCalls++;
    return ok;
  };

  for (const name of [
    "expandBounds",
    "swap",
    "pick",
    "setDoor",
    "setBed",
    "fill",
    "withFrame",
    "withSymmetry",
    "onFacade",
    "cloneRegion",
    "stackRegion",
    "moveRegion",
    "preserveReplace",
    "planarFrameAndBand",
    "recessedOpening",
    "recladAndExtendRoof",
    "distanceFieldRoof",
    "autoSpawnProofLight",
  ]) {
    const origFn = ctx[name].bind(ctx);
    ctx[name] = (...args) => {
      telemetry.primitiveCalls[name] = (telemetry.primitiveCalls[name] ?? 0) + 1;
      return origFn(...args);
    };
  }

  const t0 = Date.now();
  let runError = null;
  try {
    const mod = await import(`${pathToFileURL(snapScriptPath).href}?t=${Date.now()}`);
    const fn = mod.default ?? mod.renovate;
    if (typeof fn !== "function") {
      throw new Error("Script must export a default function or named `renovate(ctx, { makeBlockState })` function.");
    }
    await fn(ctx, { makeBlockState });
  } catch (err) {
    runError = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  }
  const scriptMs = Date.now() - t0;

  if (runError) {
    appendTrace(workdir, {
      event: "run", iter, note, scriptFile: path.basename(snapScriptPath),
      scriptHash, scriptLines, hasMathRandom, scriptMs, error: runError, telemetry,
    });
    console.log(JSON.stringify({ ok: false, iter, error: runError, telemetry }, null, 2));
    process.exit(1);
  }

  const groups = ctx.getGroups();
  const mat = materialize(snapshot, baseIr, groups, undefined, lockResult, mcSnap);
  const audit = auditSurvival(baseIr, mat.ir, snapshot, mat.editedIndices, mcSnap, { baseOffset: mat.baseOffset });
  const bom = computeDeliveryBom(baseIr, mat.ir, snapshot.palettePolicy.recycleFirst, mat.baseOffset);
  const paletteMetrics = computePaletteMetrics(baseIr, mat.ir, mat.baseOffset);

  const litematicOut = path.join(workdir, `${iterTag}.litematic`);
  await writeFileSafe(litematicOut, await writeLitematic(mat.ir));

  const vanilla = await ensureVanillaAssets({ versionId: "1.21.11", acceptMojangEula: true, mirror: "auto" });
  const stack = createResourceStack(vanilla.cacheZipPath, meta.packPaths ?? []);
  const bundle = await renderDiagnosticBundle(mat.ir, stack, {
    buildName: `${meta.buildName} [${iterTag}]`,
    ...(cutY !== undefined ? { cutY } : {}),
    ...(groundY !== undefined ? { groundY: groundY + mat.baseOffset.y } : {}),
    ...(meta.primaryFrontFacing ? { forcedFrontFacing: meta.primaryFrontFacing } : {}),
  });

  const cardOut = path.join(workdir, `${iterTag}_card.png`);
  const cut3dOut = path.join(workdir, `${iterTag}_cut3d.png`);
  await writeFileSafe(cardOut, bundle.diagnosticCardPng);
  await writeFileSafe(cut3dOut, bundle.cut3dPng);

  const groupSummary = groups.map((g) => ({ groupId: g.groupId, ops: g.ops.length }));
  const bomSummary = {
    demolishTotal: bom.demolish.reduce((s, d) => s + d.count, 0),
    inPlaceConvertTotal: bom.inPlaceToolConvert.reduce((s, d) => s + d.count, 0),
    netPlaceTotal: bom.netPlace.reduce((s, d) => s + d.count, 0),
    recycleSavings: bom.recycleSavingsCount,
    topNetPlace: bom.netPlace.slice(0, 8),
  };

  const traceEntry = {
    event: "run",
    iter,
    note,
    scriptFile: path.basename(snapScriptPath),
    scriptHash,
    scriptLines,
    hasMathRandom,
    scriptMs,
    error: null,
    finalSize: mat.ir.size,
    baseOffset: mat.baseOffset,
    groups: groupSummary,
    editedVoxels: mat.editedIndices.size,
    materializeBlockedOps: mat.blockedOpsCount,
    telemetry,
    ...(telemetry.primitiveCalls.autoSpawnProofLight ? { lightDiag: ctx.lastLightDiag } : {}),
    audit: {
      passed: audit.offline_checks.passed,
      newRegressionsCount: audit.offline_checks.new_regressions.length,
      inheritedWarningsCount: audit.offline_checks.inherited_warnings.length,
      advisoriesCount: audit.offline_checks.advisories.length,
      sampleRegressions: audit.offline_checks.new_regressions.slice(0, 10),
      sampleAdvisories: audit.offline_checks.advisories.slice(0, 12),
    },
    bom: bomSummary,
    paletteMetrics,
    renders: { card: cardOut, cut3d: cut3dOut },
  };
  appendTrace(workdir, traceEntry);

  console.log(
    JSON.stringify(
      {
        ok: true,
        iter,
        note,
        hasMathRandom,
        finalSize: mat.ir.size,
        baseOffset: mat.baseOffset,
        editedVoxels: mat.editedIndices.size,
        groups: groupSummary,
        reskinsSucceeded: { orange: telemetry.orangeReskinsSucceeded, yellowMob: telemetry.yellowReskinsSucceeded },
        blockedSummary: {
          redLock: telemetry.blockedByRedLock,
          yellowLock: telemetry.blockedByYellowLock,
          orangeLock: telemetry.blockedByOrangeLock,
          outOfBounds: telemetry.blockedOutOfBounds,
          policySkipped: telemetry.blockedByPolicy,
          reasonCounts: telemetry.blockedReasonCounts,
          sampleBlocked: telemetry.sampleBlocked.slice(0, 8),
        },
        ...(telemetry.primitiveCalls.autoSpawnProofLight ? { lightDiag: ctx.lastLightDiag } : {}),
        audit: traceEntry.audit,
        bom: bomSummary,
        paletteMetrics,
        renders: { card: cardOut, cut3d: cut3dOut },
        exportLitematic: litematicOut,
      },
      null,
      2,
    ),
  );
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  if (cmd === "init") await cmdInit(flags);
  else if (cmd === "probe") await cmdProbe(flags);
  else if (cmd === "slice") await cmdSlice(flags);
  else if (cmd === "locks") await cmdLocks(flags);
  else if (cmd === "view") await cmdView(flags);
  else if (cmd === "trace") await cmdTrace(flags);
  else if (cmd === "run") await cmdRun(flags);
  else throw new Error(`Unknown command "${cmd}". Use: init | probe | slice | locks | view | trace | run`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
