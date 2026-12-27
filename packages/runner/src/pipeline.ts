import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Type, type Message, type Tool, type ToolResultMessage } from "@earendil-works/pi-ai";
import type {
  BuildProfile,
  CanonicalVoxelIR,
  HorizontalDir,
  PaletteMetricsSummary,
  RunBundleManifest,
  StageReceipt,
  Vec3,
} from "@renoblock/contracts";
import { loadMc12111Snapshot, readLitematic } from "@renoblock/io";
import {
  collectBaseDefectFingerprints,
  createBaseAnalysisSnapshot,
  findLocks,
  formatCompactAgentSkeleton,
  probeRegion,
  sliceRegion,
  type FindLocksResult,
} from "@renoblock/core";
import {
  createResourceStack,
  ensureVanillaAssets,
  inspectPackBlocks,
  normalizeViewAngle,
  normalizeViewMode,
  normalizeViewPitch,
  PersistentWebGLRenderer,
  renderCustomViews,
  renderDiagnosticBundle,
  type CustomViewRequest,
} from "@renoblock/render";
import {
  callPiModel,
  pngBytesToImageContent,
  runVisualPreflight,
  textBlock,
  type LlmCallReceipt,
} from "./pi-client.js";
import type { RunnerModelProfile } from "./profiles.js";
import {
  executeRenovationScriptSubprocess,
  runRuleBasedRetextureBaseline,
  type SubprocessExecutionResult,
} from "./sandbox.js";

export type RenovationStyleMode = "preserve_lineage" | "retheme";

export interface DesignBriefReceipt {
  readonly renovationMode: RenovationStyleMode;
  readonly recycledAnchors: readonly string[];
  readonly geometricUpgrade: string;
  readonly lightingPlan: string;
}

export interface GradedComprehensionReceipt {
  readonly baseVolumeHash: string;
  readonly floorsEstimate: number;
  readonly mainEntranceFacings: readonly string[];
  readonly protectedWallAnchors: readonly Vec3[];
  readonly packVisualSummary?: string;
  readonly designBrief?: DesignBriefReceipt;
  readonly autoGrade: {
    readonly passed: boolean;
    readonly floorsOk: boolean;
    readonly entranceOk: boolean;
    readonly packSummaryOk: boolean;
    readonly designBriefOk: boolean;
    readonly notes: readonly string[];
  };
}

export interface RunPipelineOptions {
  readonly buildPath: string;
  readonly buildName: string;
  readonly runDir: string;
  readonly profile: RunnerModelProfile;
  readonly userRequest: string;
  readonly buildProfile?: BuildProfile;
  readonly renovationMode?: RenovationStyleMode;
  readonly groundY?: number;
  readonly packPaths?: readonly string[];
  readonly keepPoints?: readonly string[];
  readonly improvePoints?: readonly string[];
  readonly seed?: number;
  readonly maxTurns?: number;
  readonly maxScriptIterations?: number;
  readonly includeStyleDna?: boolean;
  readonly includeDesignBrief?: boolean;
  readonly skipVisualPreflight?: boolean;
  /** Optional 1-turn post-completion hot-cache ergonomics debrief saved to 04_plan_and_script/debrief.json. */
  readonly debrief?: boolean;
  readonly cacheDir?: string;
  readonly apiKey?: string;
  readonly log?: (msg: string) => void;
}

export interface RunPipelineResult {
  readonly ok: boolean;
  readonly runDir: string;
  readonly baseVolumeHash: string;
  readonly finalIter: number;
  readonly finalLitematicPath?: string;
  readonly debriefPath?: string;
  readonly auditPassed: boolean;
  readonly paletteMetrics?: PaletteMetricsSummary;
  readonly totalCost: { readonly total: number; readonly currency: "USD" | "CNY"; readonly calls: number };
  readonly comprehension: GradedComprehensionReceipt;
  readonly error?: string;
}

function shaShort(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 12);
}

async function writeFileSafe(filePath: string, data: string | Uint8Array): Promise<void> {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  for (let i = 0; i < 4; i++) {
    try {
      fs.writeFileSync(filePath, data);
      return;
    } catch (err) {
      if (i === 3) throw err;
      await new Promise((r) => setTimeout(r, 120 * (i + 1)));
    }
  }
}

export function buildRunnerCheatsheet(includeLineageGuidance: boolean): string {
  return `# Renoblock Renovation Script API (M0 L1 Cheatsheet)
Export an ES module \`export default function renovate(ctx, { makeBlockState }) { ... }\`.
Always wrap logical parts in \`ctx.inGroup("c1/part_name", () => { ... })\` so players can toggle or revert groups independently.

## CRITICAL EXECUTION CONTRACT (STATELESS!)
- **Every \`run_script\` executes from scratch against the PRISTINE ORIGINAL build** (iterations do NOT accumulate!). Always submit the **COMPLETE** \`renovate.mjs\` script on every iteration — NEVER a partial delta patch!

## Coordinate System & Safety Rules
- Original coords: \`0 <= x < ctx.base.size.x\`, \`0 <= y < ctx.base.size.y\`, \`0 <= z < ctx.base.size.z\` (+Y up, -Z north, +Z south, +X east, -X west). All audit & post-edit \`slice_region\` coords are base-anchored.
- \`ctx.baseAt(x,y,z)\` & \`ctx.currentAt(x,y,z)\` return \`BlockStateSpec | null\` where \`BlockStateSpec = { blockId: string, properties: Record<string, string>, stateStr: string }\` (**use \`.properties\`, NOT \`.props\`!**; returns \`null\` on air/OOB — guard with \`cell?.blockId\`).
- \`ctx.rng(salt)\` returns a **generator function \`() => number\`** — call it like \`const rand = ctx.rng("trim"); if (rand() < 0.5) ...\` (**NEVER** compare \`ctx.rng("s") < 0.5\` directly!). \`ctx.pick(...)\` returns \`{ blockId, props? }\`.
- Outward expansion: \`ctx.expandBounds({ negX?, posX?, negY?, posY?, negZ?, posZ? }, { allowLargeExpand? }?)\` keeps script coords anchored to original \`0..size-1\` (default horizontal soft cap = 8 blocks/side, \`allowLargeExpand: true\` unlocks 48, \`posY\` up to 96; export auto-trims unused air).
- **NEVER use \`Math.random()\`** — use \`ctx.rng(salt)()\` or \`ctx.noise3D(x,y,z,scale)\`.
- **4-Tier Locks**:
  - \`GREEN\`/\`CUSTOM_STATE\`: freely editable.
  - \`ORANGE_RESKIN\`: inert solid walls behind paintings/signs/redstone/QC/fluids/climbing-wire cutoffs, movable inert solid blocks in \`piston_push_chain_movable\`, and full glass behind paintings/fluids. Allows in-place inert-solid (or glass->stained_glass) reskin; forbids air/slabs/stairs/functional/immovable/destroy-on-push blocks.
  - \`YELLOW\`: allows strict 1:1 collision/state-equivalent swaps on \`mob_buffer\`/\`mob_floor\`/\`armor_stand_floor\` (e.g. \`oak_fence->birch_fence\` or \`spruce_fence->dark_oak_fence\`), \`piston_push_chain_stair\`/\`qc_stair_reskin\` (exact same facing/half/shape/waterlogged), and \`fluid_wooden_door\` (wooden door <-> wooden door, exact states).
  - \`RED\`: strictly immutable (redstone, containers/BEs, entities, observer watched face, noteblock base, crops).
- **MC 1.21.11 Gotchas**:
  - Never use thin \`*_glass_pane\` / \`iron_bars\` at 45° diagonal wall corners (use full glass or corner posts; audit flags \`UNSEALED_PANE_DIAGONAL_GAP\`).
  - Vertical flush trapdoor panels/louvers: \`open: "true"\` lies flush when \`facing\` points OUTWARD.
  - Grounding: \`hanging: "true"\` lanterns MUST have a solid block directly at \`y+1\`; standing fixtures MUST have support at \`y-1\` (audit enforces \`UNSUPPORTED_ATTACHMENT\`).
${
  includeLineageGuidance
    ? `  - **Genre & Lighting Lineage**: Inspect \`styleDna\` in \`input_skeleton.json\`. Unless the player asks to re-theme, elevate the build *within its original architectural genre & lighting family* (e.g. keep sleek modern/futuristic builds bright/clean using \`sea_lantern\`/\`end_rod\`/lit \`redstone_lamp\` or concealed emitters under carpets/slabs/trapdoors rather than reflexively defaulting to deepslate roofs + spruce + hanging lanterns).
  - **Vanilla Shape-Companion Note**: \`*_concrete\` and \`*_terracotta\` lack stairs/slabs/walls, and \`iron_trapdoor\` requires power to stand vertically — pair modern/classic builds with \`smooth_quartz\`, \`smooth_stone_slab\`, \`polished_andesite\`/\`polished_diorite\`, \`cut_sandstone\`, \`prismarine_brick\`, \`iron_bars\`, \`birch_trapdoor\`, or glass-pane fins instead of sliding into \`deepslate\` stairs.\n`
    : ""
}
## Balanced Idiomatic Snippets (Timber / Masonry / Modern)
\`\`\`js
// 1. Timber/Cottage: symmetric gable trim + roof reclad with auto stair-orientation preservation
ctx.withSymmetry({ x: 7 }, { mirrorX: true }, (symSet) => {
  symSet(3, 10, 2, "minecraft:dark_oak_stairs", { facing: "west", half: "top" });
});
ctx.recladAndExtendRoof(bounds, ["minecraft:oak_stairs"], "minecraft:dark_oak_stairs", { extendEaves: 1 });

// 2. Masonry/Lock-Safe: bulk reskin across GREEN + ORANGE_RESKIN walls + stochastic variation
const rand = ctx.rng("plinth");
ctx.preserveReplace(bounds, ["minecraft:cobblestone"], ctx.pat.cluster([
  { blockId: "minecraft:stone_bricks", weight: 7 }, { blockId: "minecraft:cracked_stone_bricks", weight: 2 },
], 0.35), { includeReskinnable: true });
if (ctx.isReskinnable(4, 2, 1) && rand() < 0.3) ctx.set(4, 2, 1, "minecraft:polished_andesite");

// 3. Modern/Facade: outward cantilever via facade-local frame (u=left->right, v=up, d=+1 outward)
ctx.expandBounds({ negX: 1, posX: 1, negZ: 1, posZ: 1 });
ctx.onFacade({ min: { x: 0, y: 11, z: 0 }, max: { x: 0, y: 19, z: 23 } }, "west", (f) => {
  f.set(2, 3, 1, "minecraft:smooth_stone_slab", { type: "top" });
});
\`\`\`

## Key \`ctx\` Methods (Exact Signatures — Do NOT Guess!)
- Layer 0: \`ctx.base.size\`, \`ctx.getBounds() -> Bounds3\`, \`ctx.expandBounds({negX?,posX?,negY?,posY?,negZ?,posZ?}, {allowLargeExpand?}?)\`, \`ctx.inBounds(x,y,z) -> bool\`, \`ctx.inBaseBounds(x,y,z) -> bool\`, \`ctx.baseAt(x,y,z) -> {blockId,properties,stateStr}|null\`, \`ctx.currentAt(x,y,z) -> {blockId,properties,stateStr}|null\` (reflects in-script writes immediately!), \`ctx.isAir(x,y,z) -> bool\`, \`ctx.isGreen(x,y,z) -> bool\`, \`ctx.isReskinnable(x,y,z) -> bool\`, \`ctx.lockAt(x,y,z) -> {code: number (0=GREEN,3=ORANGE,4=YELLOW,5=RED — prefer isGreen/isReskinnable!), reason?}\`, \`ctx.hasLockedNeighbor(x,y,z, rx?,ry?,rz?) -> bool\`, \`ctx.exposedFaces(x,y,z) -> number (0..6, NOT an array!)\`, \`ctx.surfaceY(x,z) -> number\`, \`ctx.findBlocks(bounds, (x,y,z)=>bool, limit?) -> Vec3[]\`, \`ctx.rng(salt) -> () => number\` (CALL IT: \`ctx.rng("k")()\`), \`ctx.noise3D(x,y,z,scale?) -> number\`, \`ctx.geo.{line3D,arch3D,bezier3D,catenary}\`
- Layer 1: \`ctx.inGroup(id, fn)\`, \`ctx.set(x,y,z, blockId, props?, writePolicy?)\` (pass blockId string + props directly — no wrapper needed!), \`ctx.swap(x,y,z, targetIdOrWeightedList, extraProps?, writePolicy?, scale?)\`, \`ctx.pick(x,y,z, [{blockId,weight,props?},...], scale?) -> {blockId,props?}\`, \`ctx.clear(x,y,z)\`, \`ctx.setDoor(x,y,z, id, facing, hinge?, open?)\`, \`ctx.setBed(x,y,z, id, facing)\`, \`ctx.fill(bounds, patOrId, maskFn?, writePolicy?)\`, \`ctx.withSymmetry(pivot, opts, (symSet,symClear)=>{})\`, \`ctx.onFacade(bounds, facing, (f)=>{})\`, \`ctx.cloneRegion\`, \`ctx.stackRegion\`, \`ctx.moveRegion\`
- Layer 2: \`ctx.mask.{onlyGreen,reskinnable,block,baseBlock,family,colorNear,connectedFrom,belowRoof,exposed,and,or,not}\`, \`ctx.pat.{solid,preserve,familySwap,cluster,paletteMatch,autoshade}\`
- Layer 3: \`ctx.preserveReplace(bounds, fromIds, pat, opts?)\`, \`ctx.recladAndExtendRoof\`, \`ctx.planarFrameAndBand\`, \`ctx.recessedOpening\`, \`ctx.distanceFieldRoof\`, \`ctx.autoSpawnProofLight(bounds, { maxLanterns?, lanternBlock? }?)\` (supports both 3-tall and 4-tall ceilings!)
`;
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidate = fenced ? fenced[1]!.trim() : raw.trim();
  const first = candidate.indexOf("{");
  const last = candidate.lastIndexOf("}");
  if (first < 0 || last <= first) return null;
  try {
    return JSON.parse(candidate.slice(first, last + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function extractJsCodeBlock(raw: string): string | null {
  const fenced = /```(?:js|javascript|mjs)\s*([\s\S]*?)```/i.exec(raw);
  if (fenced && fenced[1]!.trim().length > 20) return fenced[1]!.trim();
  if (raw.includes("export default function")) return raw.trim();
  return null;
}

export function gradeComprehensionReceipt(
  parsed: Record<string, unknown> | null,
  truth: {
    readonly baseVolumeHash: string;
    readonly storiesCount: number;
    readonly doorFacings: readonly HorizontalDir[];
    readonly primaryFacings: readonly HorizontalDir[];
    readonly highDriftCount: number;
    readonly requireDesignBrief: boolean;
    readonly expectedRenovationMode: RenovationStyleMode;
  },
): GradedComprehensionReceipt {
  const notes: string[] = [];
  const floorsEstimate = Number(parsed?.floorsEstimate ?? 0);
  const rawEntrances = Array.isArray(parsed?.mainEntranceFacings)
    ? parsed!.mainEntranceFacings.map((s) => String(s).toLowerCase())
    : typeof parsed?.mainEntranceFacing === "string"
      ? [parsed.mainEntranceFacing.toLowerCase()]
      : [];
  const anchors: Vec3[] = Array.isArray(parsed?.protectedWallAnchors)
    ? (parsed!.protectedWallAnchors as Array<Record<string, unknown>>)
        .filter((p) => p && typeof p.x === "number" && typeof p.y === "number" && typeof p.z === "number")
        .map((p) => ({ x: Number(p.x), y: Number(p.y), z: Number(p.z) }))
    : [];
  const packVisualSummary = typeof parsed?.packVisualSummary === "string" ? parsed.packVisualSummary.trim() : undefined;

  const floorsOk =
    Number.isFinite(floorsEstimate) &&
    floorsEstimate >= 1 &&
    (truth.storiesCount === 0 || Math.abs(floorsEstimate - truth.storiesCount) <= Math.max(1, Math.ceil(truth.storiesCount * 0.35)));
  if (!floorsOk) notes.push(`floorsEstimate=${floorsEstimate} diverges from detected stories=${truth.storiesCount}`);

  // Set-based entrance grading (handles multi-door builds like B12 E+W cleanly!)
  let entranceOk = false;
  if (truth.doorFacings.length > 0) {
    const trueSet = new Set(truth.doorFacings);
    entranceOk = rawEntrances.some((f) => trueSet.has(f as HorizontalDir));
    if (!entranceOk) notes.push(`mainEntranceFacings=${JSON.stringify(rawEntrances)} missed true door facings ${JSON.stringify([...trueSet])}`);
  } else {
    entranceOk = rawEntrances.length > 0;
    if (!entranceOk) notes.push("No entrance facing reported");
  }

  const packSummaryOk = truth.highDriftCount === 0 || Boolean(packVisualSummary && packVisualSummary.length >= 12);
  if (!packSummaryOk) notes.push(`Missing 1-sentence packVisualSummary despite ${truth.highDriftCount} HIGH-drift blocks`);

  let designBrief: DesignBriefReceipt | undefined;
  let designBriefOk = true;
  if (truth.requireDesignBrief) {
    const db = parsed?.designBrief as Record<string, unknown> | undefined;
    const mode = db?.renovationMode === "retheme" ? "retheme" : "preserve_lineage";
    const recycledAnchors = Array.isArray(db?.recycledAnchors) ? db!.recycledAnchors.map(String) : [];
    const geometricUpgrade = typeof db?.geometricUpgrade === "string" ? db.geometricUpgrade.trim() : "";
    const lightingPlan = typeof db?.lightingPlan === "string" ? db.lightingPlan.trim() : "";
    designBrief = { renovationMode: mode, recycledAnchors, geometricUpgrade, lightingPlan };
    designBriefOk = geometricUpgrade.length >= 10 && lightingPlan.length >= 8;
    if (!designBriefOk) notes.push("designBrief missing concrete geometricUpgrade or lightingPlan");
  }

  return {
    baseVolumeHash: truth.baseVolumeHash,
    floorsEstimate,
    mainEntranceFacings: rawEntrances,
    protectedWallAnchors: anchors,
    ...(packVisualSummary ? { packVisualSummary } : {}),
    ...(designBrief ? { designBrief } : {}),
    autoGrade: {
      passed: floorsOk && entranceOk && packSummaryOk && designBriefOk,
      floorsOk,
      entranceOk,
      packSummaryOk,
      designBriefOk,
      notes,
    },
  };
}

function buildRunnerTools(): Tool[] {
  return [
    {
      name: "slice_region",
      description: "Inspect 1..10 ruled <=48x48 ASCII slices in ONE call showing block legend and R/O/Y/G lock overlay (<50ms). Pass `coords: [0,1,5,10]` to batch multiple layers in a single turn!",
      parameters: Type.Object({
        axis: Type.Union([Type.Literal("x"), Type.Literal("y"), Type.Literal("z")]),
        coord: Type.Optional(Type.Integer({ description: "Single coordinate to slice" })),
        coords: Type.Optional(Type.Array(Type.Integer(), { minItems: 1, maxItems: 10, description: "Preferred: batch up to 10 coordinates in one call!" })),
        mode: Type.Optional(Type.Union([Type.Literal("both"), Type.Literal("blocks"), Type.Literal("locks")])),
        iter: Type.Optional(Type.Integer({ description: "0 for base input, or N for post-edit iter_N" })),
        min: Type.Optional(Type.Array(Type.Integer(), { minItems: 3, maxItems: 3 })),
        max: Type.Optional(Type.Array(Type.Integer(), { minItems: 3, maxItems: 3 })),
      }),
    },
    {
      name: "find_locks",
      description: "List exact RED/YELLOW/ORANGE_RESKIN lock coordinates grouped by lock reason inside an optional bbox.",
      parameters: Type.Object({
        min: Type.Optional(Type.Array(Type.Integer(), { minItems: 3, maxItems: 3 })),
        max: Type.Optional(Type.Array(Type.Integer(), { minItems: 3, maxItems: 3 })),
      }),
    },
    {
      name: "probe_region",
      description: "Summarize block counts, redstone counts, and lock counts inside a 3D bbox (max 5 calls).",
      parameters: Type.Object({
        min: Type.Array(Type.Integer(), { minItems: 3, maxItems: 3 }),
        max: Type.Array(Type.Integer(), { minItems: 3, maxItems: 3 }),
      }),
    },
    {
      name: "render_view",
      description:
        "Render 1..4 batched custom camera panels into ONE PNG (max 3 calls/run). Each panel string: 'angle:pitch:mode[:yMin..yMax]'. Valid angles: N|S|E|W|NE|NW|SE|SW|top (case-insensitive, full names like 'west' ok). Valid pitches: eye|iso|high or degrees (-85..89). Valid modes: textured|locks|clay|manmade. Example: ['W:eye:textured','NE:iso:textured','top:high:textured','SE:iso:textured:0..12'].",
      parameters: Type.Object({
        panels: Type.Array(Type.String(), { minItems: 1, maxItems: 4 }),
        iter: Type.Optional(Type.Integer({ description: "0 for base input, or N for latest iter_N" })),
      }),
    },
    {
      name: "inspect_pack_blocks",
      description: "Render nearest-neighbor Vanilla vs Custom Resource Pack comparison strip for up to 12 specific block IDs.",
      parameters: Type.Object({
        blockIds: Type.Array(Type.String(), { minItems: 1, maxItems: 12 }),
      }),
    },
    {
      name: "run_script",
      description:
        "STATELESS: Executes your COMPLETE `renovate.mjs` ES module from scratch against the pristine original build (iterations do NOT accumulate!), audits survival/locks/geometry, and returns material deltas + rendered post-edit PNGs.",
      parameters: Type.Object({
        scriptSource: Type.String({ description: "COMPLETE ES module exporting default function renovate(ctx, { makeBlockState }) — never a partial patch!" }),
        note: Type.String({ description: "Short summary of what changed in this iteration" }),
      }),
    },
    {
      name: "finish_renovation",
      description: "Call once your latest run_script iteration has 0 regressions and all 4 sides + interiors are visually verified.",
      parameters: Type.Object({
        summary: Type.String(),
      }),
    },
  ];
}

export function parsePanelTokens(tokens: readonly string[]): CustomViewRequest[] {
  if (!Array.isArray(tokens) || tokens.length === 0) {
    throw new Error("render_view requires 1..4 panel strings, e.g. ['W:eye:textured', 'NE:iso:textured'].");
  }
  return tokens.slice(0, 4).map((raw) => {
    const parts = raw.trim().split(":");
    const angle = normalizeViewAngle(parts[0] || "SE");
    const pitch = normalizeViewPitch(parts[1] || "iso");
    const mode = normalizeViewMode(parts[2] || "textured");
    let cutY: { min?: number; max?: number } | undefined;
    if (parts[3] && parts[3].includes("..")) {
      const [lo, hi] = parts[3].split("..").map((s: string) => (s === "" ? undefined : Number(s)));
      if ((lo !== undefined && !Number.isFinite(lo)) || (hi !== undefined && !Number.isFinite(hi))) {
        throw new Error(`Invalid cutY range "${parts[3]}" in panel "${raw}". Expected e.g. "0..14".`);
      }
      cutY = { ...(lo !== undefined ? { min: lo } : {}), ...(hi !== undefined ? { max: hi } : {}) };
    }
    return { angle, pitch, mode, ...(cutY ? { cutY } : {}) };
  });
}

/**
 * Formats priority-ordered valid JSON for `find_locks` so RED & YELLOW locks are NEVER truncated away!
 */
export function formatCompactFindLocks(fl: FindLocksResult, maxChars = 5800): string {
  const entries = Object.entries(fl.byReason);
  const buildObj = (sampleCap: number, maxReasons: number) => {
    const byReason: Record<string, unknown> = {};
    const kept = entries.slice(0, maxReasons);
    for (const [k, v] of kept) {
      byReason[k] = {
        level: v.level,
        count: v.count,
        bbox: `[${v.bbox.min.x}..${v.bbox.max.x},Y=${v.bbox.min.y}..${v.bbox.max.y},${v.bbox.min.z}..${v.bbox.max.z}]`,
        sampleCoords: v.sampleCoords.slice(0, sampleCap).map((p) => `${p.x},${p.y},${p.z}`),
      };
    }
    const truncatedReasons = entries.slice(maxReasons).map(([k, v]) => `${k}(${v.level}:${v.count})`);
    return {
      bounds: fl.bounds,
      counts: fl.counts,
      byReason,
      ...(truncatedReasons.length > 0 ? { truncatedReasons } : {}),
    };
  };
  for (const sampleCap of [8, 4, 2, 1]) {
    const s = JSON.stringify(buildObj(sampleCap, entries.length), null, 2);
    if (s.length <= maxChars) return s;
  }
  for (let keep = entries.length - 1; keep >= 1; keep--) {
    const s = JSON.stringify(buildObj(2, keep));
    if (s.length <= maxChars) return s;
  }
  return JSON.stringify(buildObj(1, 1));
}

/**
 * Full 6-Stage Black-Box Renovation Pipeline (`runs/<timestamp>_<build>/`) per AGENTS.md §4 & IMPLEMENTATION_PLAN Step 4.
 */
export async function runRenovationPipeline(opts: RunPipelineOptions): Promise<RunPipelineResult> {
  const log = opts.log ?? (() => {});
  const runDir = path.resolve(opts.runDir);
  const viewsDir = path.join(runDir, "02_agent_views");
  const planDir = path.join(runDir, "04_plan_and_script");
  const afterDir = path.join(runDir, "06_after_views");
  fs.mkdirSync(viewsDir, { recursive: true });
  fs.mkdirSync(planDir, { recursive: true });
  fs.mkdirSync(afterDir, { recursive: true });

  const buildProfile: BuildProfile = opts.buildProfile ?? "survival_base";
  const renovationMode: RenovationStyleMode = opts.renovationMode ?? "preserve_lineage";
  const seed = opts.seed ?? 42;
  const includeStyleDna = opts.includeStyleDna ?? true;
  const includeDesignBrief = opts.includeDesignBrief ?? true;
  const maxTurns = opts.maxTurns ?? 10;
  const maxScriptIterations = opts.maxScriptIterations ?? 3;
  const packPaths = opts.packPaths ?? [];

  const receipts: LlmCallReceipt[] = [];
  const stages: StageReceipt[] = [];
  const appendCallReceipt = async (r: LlmCallReceipt) => {
    receipts.push(r);
    fs.appendFileSync(path.join(planDir, "llm_calls.jsonl"), JSON.stringify(r) + "\n");
  };
  const appendThinkingTurn = (stage: string, callIndex: number, res: { thinking: string; text: string; toolCalls: readonly { name: string; arguments: unknown }[] }) => {
    fs.appendFileSync(
      path.join(planDir, "thinking_transcript.jsonl"),
      JSON.stringify({
        stage,
        callIndex,
        thinkingChars: res.thinking.length,
        thinking: res.thinking,
        text: res.text,
        toolCalls: res.toolCalls.map((t) => ({ name: t.name, argKeys: Object.keys((t.arguments as Record<string, unknown>) ?? {}) })),
      }) + "\n",
    );
  };

  // --- Stage 00: Optional Visual Preflight ---
  if (!opts.skipVisualPreflight) {
    log(`[Stage 00] Running visual preflight on ${opts.profile.profileId}...`);
    const pf = await runVisualPreflight(opts.profile, { seed, apiKey: opts.apiKey });
    await appendCallReceipt(pf.receipt);
    await writeFileSafe(path.join(runDir, "00_visual_preflight.json"), JSON.stringify(pf, null, 2));
    if (!pf.passed) {
      throw new Error(`Visual preflight failed for ${opts.profile.profileId}: ${pf.reason}`);
    }
  }

  // --- Stage 01 & 02: Load Schematic, Locks, Skeleton, Renders & $0 Baseline ---
  log(`[Stage 01-02] Analyzing ${opts.buildName}...`);
  const mcSnap = loadMc12111Snapshot();
  const baseIr = await readLitematic(new Uint8Array(fs.readFileSync(opts.buildPath)), { requireSupportedDataVersion: true });
  const baseDefects = collectBaseDefectFingerprints(baseIr, mcSnap);
  const { snapshot, lockResult } = createBaseAnalysisSnapshot(baseIr, {
    buildProfile,
    baseDefectFingerprints: baseDefects,
    snapshot: mcSnap,
  });

  const vanilla = await ensureVanillaAssets({ versionId: "1.21.11", acceptMojangEula: true, mirror: "auto" });
  const stack = createResourceStack(vanilla.cacheZipPath, [...packPaths]);
  const renderer = new PersistentWebGLRenderer();

  try {
    const inputBundle = await renderDiagnosticBundle(baseIr, stack, {
      buildName: opts.buildName,
      ...(opts.groundY !== undefined ? { groundY: opts.groundY } : {}),
      renderer,
    });

    await writeFileSafe(path.join(viewsDir, "input_card.png"), inputBundle.diagnosticCardPng);
    await writeFileSafe(path.join(viewsDir, "input_cut3d.png"), inputBundle.cut3dPng);
    if (inputBundle.xrayPng) await writeFileSafe(path.join(viewsDir, "input_xray.png"), inputBundle.xrayPng);
    if (packPaths.length > 0) {
      await writeFileSafe(path.join(viewsDir, "input_pack_compare.png"), inputBundle.packComparison.pngBytes);
    }

    const skelForAgent = includeStyleDna ? snapshot.skeleton : { ...snapshot.skeleton, styleDna: undefined };
    const compactSkeletonJson = formatCompactAgentSkeleton(skelForAgent);
    const lockSummary = findLocks(baseIr, lockResult);
    const cheatsheet = buildRunnerCheatsheet(includeDesignBrief);
    await writeFileSafe(path.join(viewsDir, "input_skeleton.json"), compactSkeletonJson);
    await writeFileSafe(path.join(viewsDir, "input_lock_summary.json"), JSON.stringify(lockSummary, null, 2));
    await writeFileSafe(path.join(viewsDir, "API_CHEATSHEET.md"), cheatsheet);

    // Pre-generate `$0` Rule-Based Retexture Baseline for blind comparison
    const baseline = await runRuleBasedRetextureBaseline(baseIr, snapshot, lockResult, mcSnap);
    const baselineLitematicPath = path.join(afterDir, "baseline_retexture.litematic");
    await writeFileSafe(baselineLitematicPath, baseline.litematicBytes);
    const baseAfterBundle = await renderDiagnosticBundle(baseline.ir, stack, {
      buildName: `${opts.buildName} [$0 Retexture Baseline]`,
      ...(opts.groundY !== undefined ? { groundY: opts.groundY } : {}),
      forcedFrontFacing: inputBundle.primaryFrontFacing,
      renderer,
    });
    await writeFileSafe(path.join(afterDir, "baseline_card.png"), baseAfterBundle.diagnosticCardPng);
    await writeFileSafe(path.join(afterDir, "baseline_cut3d.png"), baseAfterBundle.cut3dPng);

    const inputTruth = {
      buildPath: path.resolve(opts.buildPath),
      buildName: opts.buildName,
      buildProfile,
      renovationMode,
      ...(opts.groundY !== undefined ? { groundY: opts.groundY } : {}),
      packPaths: [...packPaths],
      dataVersion: baseIr.dataVersion,
      size: baseIr.size,
      baseVolumeHash: snapshot.baseVolumeHash,
      primaryFrontFacing: inputBundle.primaryFrontFacing,
      lockStats: lockResult.stats,
      storiesCount: snapshot.skeleton.stories?.length ?? 0,
      highDriftBlocks: inputBundle.packComparison.highDriftBlocks,
      styleDna: snapshot.skeleton.styleDna,
      keepPoints: opts.keepPoints ?? [],
      improvePoints: opts.improvePoints ?? [],
      userRequest: opts.userRequest,
      includeStyleDna,
      includeDesignBrief,
      seed,
    };
    await writeFileSafe(path.join(runDir, "01_input_truth.json"), JSON.stringify(inputTruth, null, 2));

    stages.push({
      stage: "S2_BAY_PREVIEW",
      baseVolumeHash: snapshot.baseVolumeHash,
      status: "pass",
      timestampIso: new Date().toISOString(),
      artifactPaths: ["01_input_truth.json", "02_agent_views/input_card.png", "02_agent_views/input_cut3d.png", "02_agent_views/input_skeleton.json"],
    });

    // --- Stage 03: Cached Comprehension + M3 4-Field Pre-Edit DesignBrief ---
    const doorFacings = [...new Set(snapshot.skeleton.facades.filter((f) => f.doorCoords.length > 0).map((f) => f.facing))];
    const primaryFacings = [...new Set(snapshot.skeleton.facades.filter((f) => f.prominence === "primary").map((f) => f.facing))];
    const highDriftBlocks = inputBundle.packComparison.highDriftBlocks;

    const compCacheKey = `${snapshot.baseVolumeHash}_${opts.profile.profileId}_${renovationMode}_${includeStyleDna ? "dna1" : "dna0"}_${includeDesignBrief ? "db1" : "db0"}_${shaShort(opts.userRequest)}`;
    const compCachePath = opts.cacheDir ? path.join(opts.cacheDir, `comp_${compCacheKey}.json`) : null;
    const localCompPath = path.join(runDir, "03_comprehension.json");

    let comprehension: GradedComprehensionReceipt | null = null;
    if (fs.existsSync(localCompPath)) {
      comprehension = JSON.parse(fs.readFileSync(localCompPath, "utf8")) as GradedComprehensionReceipt;
      log(`[Stage 03] Loaded existing 03_comprehension.json from runDir.`);
    } else if (compCachePath && fs.existsSync(compCachePath)) {
      comprehension = JSON.parse(fs.readFileSync(compCachePath, "utf8")) as GradedComprehensionReceipt;
      await writeFileSafe(localCompPath, JSON.stringify(comprehension, null, 2));
      log(`[Stage 03] Cache hit (${compCacheKey})!`);
    } else {
      log(`[Stage 03] Requesting comprehension receipt${includeDesignBrief ? " + M3 DesignBrief" : ""} from ${opts.profile.profileId}...`);
      const compUserBlocks = [
        textBlock(
          [
            `Analyze the attached Minecraft 1.21.11 build "${opts.buildName}" BEFORE writing any renovation code.`,
            `Player Request: ${opts.userRequest}`,
            opts.groundY !== undefined ? `Confirmed Terrain Ground Plane: Y=${opts.groundY} (Y < ${opts.groundY} is buried below terrain).` : "",
            opts.keepPoints?.length ? `Owner Keep Points: ${opts.keepPoints.join("; ")}` : "",
            opts.improvePoints?.length ? `Owner Improve Points: ${opts.improvePoints.join("; ")}` : "",
            `Active Renovation Mode Default: "${renovationMode}" (User request overrides default if it explicitly asks to re-theme).`,
            `\n## Compact Topology Skeleton JSON\n\`\`\`json\n${compactSkeletonJson}\n\`\`\``,
            `\nReturn ONLY a valid JSON object matching this exact schema:\n{`,
            `  "floorsEstimate": <integer count of habitable stories>,`,
            `  "mainEntranceFacings": [<one or more of "north"|"south"|"east"|"west"|"unknown">],`,
            `  "protectedWallAnchors": [{"x":0,"y":0,"z":0}],`,
            highDriftBlocks.length > 0
              ? `  "packVisualSummary": "<1 concise sentence describing how the loaded custom resource pack visually transforms key blocks shown in the Vanilla vs Pack comparison sheet>",`
              : "",
            includeDesignBrief
              ? `  "designBrief": {\n    "renovationMode": "preserve_lineage" | "retheme",\n    "recycledAnchors": ["<2-4 primary shell block IDs from the original build to retain/re-compose>"],\n    "contrastTrimBlocks": ["<2-3 sanctioned contrasting trim/mullion/solid-floor block IDs (15-30% of exterior/floor for crisp shadow depth — e.g. gray_concrete/polished_andesite/smooth_stone_slab/smooth_quartz on light modern builds, or dark_oak/stone_bricks on warm builds; paletteMetrics is telemetry-only and NEVER penalizes contrasting trim!)>"],\n    "geometricUpgrade": "<1-2 sentences describing concrete facade depth, cantilevers, eaves, mullions, foundation scar cleanup, and solid interior flooring>",\n    "lightingPlan": "<1 sentence matching the build's lighting family (architectural emitters/concealed lighting vs rustic fixtures)>"\n  }`
              : "",
            `}`,
          ]
            .filter(Boolean)
            .join("\n"),
        ),
        pngBytesToImageContent(inputBundle.diagnosticCardPng),
        pngBytesToImageContent(inputBundle.cut3dPng),
        ...(inputBundle.xrayPng ? [pngBytesToImageContent(inputBundle.xrayPng)] : []),
        ...(packPaths.length > 0 ? [pngBytesToImageContent(inputBundle.packComparison.pngBytes)] : []),
      ];

      const compRes = await callPiModel(opts.profile, {
        stage: "03_comprehension",
        callIndex: receipts.length + 1,
        systemPrompt:
          "You are a senior Minecraft Java 1.21.11 architectural engineer. Read the rendered diagnostic views and structured topology skeleton accurately. Never guess coordinates not supported by the data. Output ONLY valid JSON.",
        messages: [{ role: "user", timestamp: Date.now(), content: compUserBlocks }],
        maxOutputTokens: Math.max(4096, opts.profile.minMaxOutputTokens),
        apiKey: opts.apiKey,
      });
      await appendCallReceipt(compRes.receipt);
      appendThinkingTurn("03_comprehension", compRes.receipt.callIndex, compRes);
      const parsed = extractJsonObject(compRes.text);
      comprehension = gradeComprehensionReceipt(parsed, {
        baseVolumeHash: snapshot.baseVolumeHash,
        storiesCount: snapshot.skeleton.stories?.length ?? 0,
        doorFacings,
        primaryFacings,
        highDriftCount: highDriftBlocks.length,
        requireDesignBrief: includeDesignBrief,
        expectedRenovationMode: renovationMode,
      });
      await writeFileSafe(localCompPath, JSON.stringify(comprehension, null, 2));
      if (compCachePath && comprehension.autoGrade.passed) {
        await writeFileSafe(compCachePath, JSON.stringify(comprehension, null, 2));
      }
    }

    stages.push({
      stage: "S1_COMPREHENSION",
      baseVolumeHash: snapshot.baseVolumeHash,
      status: comprehension.autoGrade.passed ? "pass" : "fail",
      timestampIso: new Date().toISOString(),
      artifactPaths: ["03_comprehension.json"],
    });

    // --- Stage 04: Bounded Tool + Script Iteration Loop ---
    log(`[Stage 04] Starting bounded renovation loop (maxTurns=${maxTurns}, maxIters=${maxScriptIterations})...`);
    const tools = buildRunnerTools();
    const systemPrompt = [
      "You are Renoblock's Minecraft 1.21.11 architectural renovation engineer.",
      "Use `slice_region` with `coords: [...]` (batching up to 10 layers in ONE call) and `find_locks` to inspect coordinates in 1-2 turns, then IMMEDIATELY call `run_script` with a complete, cleanly grouped ES module (`export default function renovate(ctx, { makeBlockState })`). Do NOT spend more than 2-3 turns inspecting before your first `run_script`!",
      "Inspect the rendered post-edit PNGs and audit JSON returned by `run_script`, fix any regressions or visual flaws, and call `finish_renovation` once satisfied (aim for 1-3 script iterations).",
      includeDesignBrief
        ? "Honor your Stage 03 `designBrief` as a quality baseline (not an edit cap!): `preserve_lineage` keeps the original genre, albedo polarity, roof typology, and lighting family unless asked to re-theme, while actively cleaning up raw terrain/dirt scars, upgrading raw clear-glass floors to solid architectural flooring, and using 15-30% contrasting trim/mullions (`paletteMetrics` is pure telemetry and never fails audit)."
        : "",
      "\n" + cheatsheet,
    ]
      .filter(Boolean)
      .join("\n");

    const messages: Message[] = [
      {
        role: "user",
        timestamp: Date.now(),
        content: [
          textBlock(
            [
              `## Build: ${opts.buildName} (${baseIr.size.x}x${baseIr.size.y}x${baseIr.size.z}, profile=${buildProfile})`,
              `## Player Request\n${opts.userRequest}`,
              opts.groundY !== undefined ? `## Confirmed Ground Surface\nY=${opts.groundY} (Y < ${opts.groundY} is buried underground; do not punch open-air exterior windows below Y=${opts.groundY}).` : "",
              opts.keepPoints?.length ? `## Keep Points\n- ${opts.keepPoints.join("\n- ")}` : "",
              opts.improvePoints?.length ? `## Improve Points\n- ${opts.improvePoints.join("\n- ")}` : "",
              `## Verified Stage 03 Comprehension Receipt\n\`\`\`json\n${JSON.stringify(comprehension, null, 2)}\n\`\`\``,
              `## Compact Topology Skeleton\n\`\`\`json\n${compactSkeletonJson}\n\`\`\``,
              `Begin by inspecting any needed slices/locks and then submit your renovation script via \`run_script\`.`,
            ]
              .filter(Boolean)
              .join("\n\n"),
          ),
          pngBytesToImageContent(inputBundle.diagnosticCardPng),
          pngBytesToImageContent(inputBundle.cut3dPng),
          ...(inputBundle.xrayPng ? [pngBytesToImageContent(inputBundle.xrayPng)] : []),
          ...(packPaths.length > 0 ? [pngBytesToImageContent(inputBundle.packComparison.pngBytes)] : []),
        ],
      },
    ];

    let iterCount = 0;
    let viewCalls = 0;
    let probeCalls = 0;
    let latestExec: SubprocessExecutionResult | null = null;
    let bestPassingIter = 0;
    let bestPassingExec: SubprocessExecutionResult | null = null;
    let latestIterIr: CanonicalVoxelIR | null = null;
    let latestIterCardPng: Uint8Array | null = null;
    let latestIterCut3dPng: Uint8Array | null = null;
    let bestPassingCardPng: Uint8Array | null = null;
    let bestPassingCut3dPng: Uint8Array | null = null;
    let bestPassingScriptLines = 0;
    const iterBaseOffsets = new Map<number, Vec3>([[0, { x: 0, y: 0, z: 0 }]]);
    let finalSummary = "";
    let finished = false;

    const loadIrForIter = async (iterNum?: number): Promise<CanonicalVoxelIR> => {
      if (!iterNum || iterNum <= 0) return baseIr;
      const p = path.join(planDir, `iter_${String(iterNum).padStart(2, "0")}.litematic`);
      if (fs.existsSync(p)) return readLitematic(new Uint8Array(fs.readFileSync(p)));
      return latestIterIr ?? baseIr;
    };

    for (let turn = 1; turn <= maxTurns && !finished; turn++) {
      log(`[Stage 04] Turn ${turn}/${maxTurns} (iters=${iterCount}/${maxScriptIterations})...`);
      const res = await callPiModel(opts.profile, {
        stage: `04_turn_${String(turn).padStart(2, "0")}`,
        callIndex: receipts.length + 1,
        systemPrompt,
        messages,
        tools,
        apiKey: opts.apiKey,
      });
      await appendCallReceipt({
        ...res.receipt,
        stage: `${res.receipt.stage}${res.toolCalls.length > 0 ? `[${res.toolCalls.map((t) => t.name).join(",")}]` : ""}`,
      });
      appendThinkingTurn(`04_turn_${String(turn).padStart(2, "0")}`, res.receipt.callIndex, res);

      if (res.receipt.stopReason === "error") {
        throw new Error(`LLM call error on turn ${turn}: ${res.receipt.errorMessage ?? "unknown"}`);
      }

      // Recover cleanly from timeout / max-output truncation instead of pushing an empty turn causing amnesia!
      if (res.toolCalls.length === 0 && (res.receipt.stopReason === "aborted" || res.receipt.stopReason === "length")) {
        const why = res.receipt.stopReason === "aborted" ? "timed out" : "hit the output token limit";
        log(`[Stage 04] Turn ${turn} ${why} with 0 tool calls — injecting concise recovery nudge.`);
        messages.push({
          role: "user",
          timestamp: Date.now(),
          content: [
            textBlock(
              `[System Recovery: Your previous turn ${why} while thinking before invoking a tool. Stop over-analyzing ASCII slices and immediately call \`run_script\` now with a clean, complete <=180-line working first draft (prefer \`ctx.preserveReplace\`, \`ctx.withSymmetry\`, \`ctx.onFacade\`, \`ctx.recladAndExtendRoof\` over verbose coordinate loops)!]`,
            ),
          ],
        });
        continue;
      }

      messages.push(res.message);

      // Fallback if model returned raw JS code block without tool call
      if (res.toolCalls.length === 0) {
        const inlineCode = extractJsCodeBlock(res.text);
        if (inlineCode && iterCount < maxScriptIterations) {
          iterCount++;
          const tag = `iter_${String(iterCount).padStart(2, "0")}`;
          const scriptPath = path.join(planDir, `${tag}_script.mjs`);
          const outLit = path.join(planDir, `${tag}.litematic`);
          const outJson = path.join(planDir, `${tag}_exec.json`);
          await writeFileSafe(scriptPath, inlineCode);
          latestExec = await executeRenovationScriptSubprocess({
            baseLitematicPath: opts.buildPath,
            scriptPath,
            outputLitematicPath: outLit,
            resultJsonPath: outJson,
            profile: buildProfile,
            seed,
          });
          if (latestExec.ok && fs.existsSync(outLit)) {
            latestIterIr = await readLitematic(new Uint8Array(fs.readFileSync(outLit)));
            const iterBundle = await renderDiagnosticBundle(latestIterIr, stack, {
              buildName: `${opts.buildName} [${tag}]`,
              ...(opts.groundY !== undefined ? { groundY: opts.groundY + (latestExec.baseOffset?.y ?? 0) } : {}),
              forcedFrontFacing: inputBundle.primaryFrontFacing,
              renderer,
            });
            latestIterCardPng = iterBundle.diagnosticCardPng;
            latestIterCut3dPng = iterBundle.cut3dPng;
            await writeFileSafe(path.join(planDir, `${tag}_card.png`), iterBundle.diagnosticCardPng);
            await writeFileSafe(path.join(planDir, `${tag}_cut3d.png`), iterBundle.cut3dPng);
            if (latestExec.audit?.offline_checks.passed) {
              finalSummary = res.text.slice(0, 800);
              finished = true;
              break;
            }
          }
          messages.push({
            role: "user",
            timestamp: Date.now(),
            content: [
              textBlock(`Inline script executed (${tag}):\n${JSON.stringify(latestExec, null, 2)}\nPlease fix any errors via \`run_script\` or call \`finish_renovation\`.`),
              ...(latestIterCardPng ? [pngBytesToImageContent(latestIterCardPng)] : []),
              ...(latestIterCut3dPng ? [pngBytesToImageContent(latestIterCut3dPng)] : []),
            ],
          });
          continue;
        }
        if (latestExec?.ok && latestExec.audit?.offline_checks.passed) {
          finalSummary = res.text.slice(0, 800);
          finished = true;
          break;
        }
        messages.push({
          role: "user",
          timestamp: Date.now(),
          content: [textBlock("Please call `run_script` with your renovation script (or `finish_renovation` if your latest iteration passed with 0 regressions).")],
        });
        continue;
      }

      for (const tc of res.toolCalls) {
        const args = tc.arguments as Record<string, unknown>;
        const pushToolResult = (content: ToolResultMessage["content"], isError = false) => {
          messages.push({
            role: "toolResult",
            toolCallId: tc.id,
            toolName: tc.name,
            content,
            isError,
            timestamp: Date.now(),
          });
        };

        try {
          if (tc.name === "slice_region") {
            const iterNum = typeof args.iter === "number" ? args.iter : 0;
            const targetIr = await loadIrForIter(iterNum);
            const targetOffset = iterBaseOffsets.get(iterNum) ?? { x: 0, y: 0, z: 0 };
            const targetLocks =
              targetIr === baseIr ? lockResult : createBaseAnalysisSnapshot(targetIr, { buildProfile, snapshot: mcSnap }).lockResult;
            const minA = Array.isArray(args.min) ? (args.min as number[]) : undefined;
            const maxA = Array.isArray(args.max) ? (args.max as number[]) : undefined;
            const bbox =
              minA && maxA
                ? { min: { x: minA[0]!, y: minA[1]!, z: minA[2]! }, max: { x: maxA[0]!, y: maxA[1]!, z: maxA[2]! } }
                : undefined;
            const coordList = Array.isArray(args.coords) && args.coords.length > 0
              ? (args.coords as number[]).slice(0, 10)
              : [Number(args.coord ?? 0)];
            // Shared symbol map across ALL slices in this batch -> zero A/B/C legend churn!
            const sharedSymbols = new Map<string, string>();
            const blocks: string[] = [];
            for (const cVal of coordList) {
              const sl = sliceRegion(targetIr, targetLocks, {
                axis: (String(args.axis ?? "y") as "x" | "y" | "z"),
                coord: Number(cVal),
                mode: (String(args.mode ?? "both") as "both" | "blocks" | "locks"),
                sharedSymbols,
                coordOffset: targetOffset,
                ...(bbox ? { bbox } : {}),
              });
              const offNote =
                targetOffset.x !== 0 || targetOffset.y !== 0 || targetOffset.z !== 0
                  ? `, baseAnchored (shifted by baseOffset=${targetOffset.x},${targetOffset.y},${targetOffset.z})`
                  : "";
              blocks.push(
                [
                  `=== SLICE ${String(args.axis).toUpperCase()}=${sl.coord} [iter=${iterNum}, size=${targetIr.size.x}x${targetIr.size.y}x${targetIr.size.z}${offNote}] ===`,
                  `Legend: ${JSON.stringify(sl.legend)}`,
                  sl.blocksAscii ? `[BLOCKS]\n${sl.blocksAscii}` : "",
                  sl.locksAscii ? `[LOCKS: R=RED O=ORANGE Y=YELLOW .=GREEN]\n${sl.locksAscii}` : "",
                ]
                  .filter(Boolean)
                  .join("\n"),
              );
            }
            const sharedLegendSummary =
              coordList.length > 1
                ? `[UNIFIED BATCH LEGEND (${coordList.length} layers share identical letters): ${JSON.stringify(Object.fromEntries([...sharedSymbols.entries()].map(([bid, ch]) => [ch, bid])))}]\n\n`
                : "";
            const budgetHint =
              iterCount === 0 && turn >= 3
                ? `\n[Budget Alert: turn ${turn}/${maxTurns}, 0 scripts run yet — stop inspecting and call run_script on your next turn!]`
                : "";
            pushToolResult([textBlock(sharedLegendSummary + blocks.join("\n\n") + budgetHint)]);
          } else if (tc.name === "find_locks") {
            const minA = Array.isArray(args.min) ? (args.min as number[]) : undefined;
            const maxA = Array.isArray(args.max) ? (args.max as number[]) : undefined;
            const bbox =
              minA && maxA
                ? { min: { x: minA[0]!, y: minA[1]!, z: minA[2]! }, max: { x: maxA[0]!, y: maxA[1]!, z: maxA[2]! } }
                : undefined;
            const fl = findLocks(baseIr, lockResult, bbox);
            pushToolResult([textBlock(formatCompactFindLocks(fl))]);
          } else if (tc.name === "probe_region") {
            if (probeCalls >= 5) {
              pushToolResult([textBlock("Budget reached: max 5 probe_region calls per run. Use slice_region instead.")], true);
              continue;
            }
            probeCalls++;
            const minA = args.min as number[];
            const maxA = args.max as number[];
            const pr = probeRegion(baseIr, {
              min: { x: minA[0]!, y: minA[1]!, z: minA[2]! },
              max: { x: maxA[0]!, y: maxA[1]!, z: maxA[2]! },
            });
            pushToolResult([textBlock(JSON.stringify(pr, null, 2))]);
          } else if (tc.name === "render_view") {
            if (viewCalls >= 3) {
              pushToolResult([textBlock("Budget reached: max 3 render_view calls per run.")], true);
              continue;
            }
            viewCalls++;
            const targetIr = await loadIrForIter(typeof args.iter === "number" ? args.iter : iterCount);
            const panelSpecs = parsePanelTokens((args.panels as string[]) ?? []);
            const targetLocks =
              panelSpecs.some((p) => p.mode === "locks")
                ? targetIr === baseIr
                  ? lockResult.permissionMask
                  : createBaseAnalysisSnapshot(targetIr, { buildProfile, snapshot: mcSnap }).lockResult.permissionMask
                : undefined;
            const viewPng = await renderCustomViews(targetIr, stack, panelSpecs, {
              buildName: `${opts.buildName} — View #${viewCalls} (iter=${args.iter ?? iterCount})`,
              ...(targetLocks ? { permissionMask: targetLocks } : {}),
              renderer,
            });
            const vp = path.join(planDir, `view_${String(viewCalls).padStart(2, "0")}.png`);
            await writeFileSafe(vp, viewPng);
            pushToolResult([textBlock(`Rendered view #${viewCalls} (${panelSpecs.length} panels).`), pngBytesToImageContent(viewPng)]);
          } else if (tc.name === "inspect_pack_blocks") {
            const ids = ((args.blockIds as string[]) ?? []).slice(0, 12);
            const comp = inspectPackBlocks(stack, ids, { title: `${opts.buildName} — Requested Pack Blocks` });
            pushToolResult([
              textBlock(`Pack drifts: ${JSON.stringify(comp.blocks)}`),
              pngBytesToImageContent(comp.pngBytes),
            ]);
          } else if (tc.name === "run_script") {
            if (iterCount >= maxScriptIterations) {
              if (bestPassingExec) {
                finished = true;
                pushToolResult([textBlock(`Iteration budget (${maxScriptIterations}) reached; preserving best passing iteration #${bestPassingIter}.`)]);
              } else {
                pushToolResult([textBlock(`Iteration budget reached (${maxScriptIterations}). Call finish_renovation if ready.`)], true);
              }
              continue;
            }
            iterCount++;
            const tag = `iter_${String(iterCount).padStart(2, "0")}`;
            const scriptSource = String(args.scriptSource ?? "");
            const note = String(args.note ?? tag);
            const scriptPath = path.join(planDir, `${tag}_script.mjs`);
            const outLit = path.join(planDir, `${tag}.litematic`);
            const outJson = path.join(planDir, `${tag}_exec.json`);
            await writeFileSafe(scriptPath, scriptSource);

            log(`[Stage 04] Executing ${tag} (${scriptSource.split(/\r?\n/).length} lines)...`);
            const execRes = await executeRenovationScriptSubprocess({
              baseLitematicPath: opts.buildPath,
              scriptPath,
              outputLitematicPath: outLit,
              resultJsonPath: outJson,
              profile: buildProfile,
              seed,
            });
            latestExec = execRes;

            if (!execRes.ok || !fs.existsSync(outLit)) {
              pushToolResult([textBlock(`Script ${tag} FAILED:\n${execRes.error ?? "unknown error"}`)], true);
              continue;
            }

            latestIterIr = await readLitematic(new Uint8Array(fs.readFileSync(outLit)));
            iterBaseOffsets.set(iterCount, execRes.baseOffset ?? { x: 0, y: 0, z: 0 });
            const iterBundle = await renderDiagnosticBundle(latestIterIr, stack, {
              buildName: `${opts.buildName} [${tag}]`,
              ...(opts.groundY !== undefined ? { groundY: opts.groundY + (execRes.baseOffset?.y ?? 0) } : {}),
              forcedFrontFacing: inputBundle.primaryFrontFacing,
              renderer,
            });
            latestIterCardPng = iterBundle.diagnosticCardPng;
            latestIterCut3dPng = iterBundle.cut3dPng;
            await writeFileSafe(path.join(planDir, `${tag}_card.png`), iterBundle.diagnosticCardPng);
            await writeFileSafe(path.join(planDir, `${tag}_cut3d.png`), iterBundle.cut3dPng);
            const isShrunkWarning =
              (execRes.editedVoxels ?? 0) === 0 ||
              (bestPassingScriptLines >= 40 && execRes.scriptLines < bestPassingScriptLines * 0.5);
            if (execRes.audit?.offline_checks.passed && !isShrunkWarning) {
              bestPassingIter = iterCount;
              bestPassingExec = execRes;
              bestPassingCardPng = iterBundle.diagnosticCardPng;
              bestPassingCut3dPng = iterBundle.cut3dPng;
              bestPassingScriptLines = execRes.scriptLines;
            } else if (execRes.audit?.offline_checks.passed && !bestPassingExec) {
              bestPassingIter = iterCount;
              bestPassingExec = execRes;
              bestPassingCardPng = iterBundle.diagnosticCardPng;
              bestPassingCut3dPng = iterBundle.cut3dPng;
              bestPassingScriptLines = execRes.scriptLines;
            }

            const summaryObj = {
              iter: iterCount,
              note,
              finalSize: execRes.finalSize,
              baseOffset: execRes.baseOffset,
              editedVoxels: execRes.editedVoxels,
              blockedOpsCount: execRes.blockedOpsCount ?? 0,
              ...(execRes.expandWarnings && execRes.expandWarnings.length > 0 ? { expandWarnings: execRes.expandWarnings } : {}),
              ...(execRes.lastLightDiag ? { lastLightDiag: execRes.lastLightDiag } : {}),
              ...(execRes.materialDeltaTop ? { materialDeltaTop: execRes.materialDeltaTop } : {}),
              ...(isShrunkWarning
                ? {
                    STATELESS_WARNING:
                      `Your script edited ${execRes.editedVoxels ?? 0} voxels (${execRes.scriptLines} lines vs prior passing ${bestPassingScriptLines} lines). Remember: EVERY run_script runs on the PRISTINE original build (NOT cumulative!). Always submit the COMPLETE renovate.mjs!`,
                  }
                : {}),
              groups: execRes.groups,
              audit: {
                passed: execRes.audit?.offline_checks.passed,
                newRegressionsCount: execRes.audit?.offline_checks.new_regressions.length ?? 0,
                inheritedWarningsCount: execRes.audit?.offline_checks.inherited_warnings.length ?? 0,
                advisoriesCount: execRes.audit?.offline_checks.advisories.length ?? 0,
                sampleRegressions: execRes.audit?.offline_checks.new_regressions.slice(0, 8) ?? [],
                sampleInheritedWarnings: execRes.audit?.offline_checks.inherited_warnings.slice(0, 4) ?? [],
                sampleAdvisories: execRes.audit?.offline_checks.advisories.slice(0, 8) ?? [],
              },
              bomSummary: {
                demolishTotal: execRes.bom?.demolish.reduce((s, x) => s + x.count, 0) ?? 0,
                netPlaceTotal: execRes.bom?.netPlace.reduce((s, x) => s + x.count, 0) ?? 0,
                recycleSavings: execRes.bom?.recycleSavingsCount ?? 0,
              },
              paletteMetrics: execRes.paletteMetrics,
              ...(iterCount >= maxScriptIterations
                ? { budgetNotice: `Iteration budget (${maxScriptIterations}/${maxScriptIterations}) reached. Call finish_renovation if satisfied.` }
                : {}),
            };
            pushToolResult([
              textBlock(`Executed ${tag} cleanly:\n${JSON.stringify(summaryObj, null, 2)}`),
              pngBytesToImageContent(iterBundle.diagnosticCardPng),
              pngBytesToImageContent(iterBundle.cut3dPng),
            ]);
          } else if (tc.name === "finish_renovation") {
            finalSummary = String(args.summary ?? "");
            finished = true;
            pushToolResult([textBlock("Renovation finalized.")]);
          } else {
            pushToolResult([textBlock(`Unknown tool: ${tc.name}`)], true);
          }
        } catch (err) {
          pushToolResult([textBlock(`Tool error (${tc.name}): ${err instanceof Error ? err.message : String(err)}`)], true);
        }
      }
    }

    // --- Optional Hot-Cache 1-Turn Ergonomics Debrief (`--debrief`, reuses warm in-memory messages[]) ---
    let debriefPath: string | undefined;
    if (opts.debrief) {
      try {
        log("[Stage 04b] Running 1-turn hot-cache tool ergonomics debrief...");
        messages.push({
          role: "user",
          timestamp: Date.now(),
          content: [
            textBlock(
              "The renovation is now saved. Out-of-character, give a brief, brutally honest 3-point tool ergonomics debrief (plain text or JSON, <=250 words):\n" +
                "1. Did you use or skip the Layer 1-3 helpers (`withSymmetry`, `onFacade`, `preserveReplace`, `recladAndExtendRoof`, `pat.*`, `mask.*`)? Be honest why.\n" +
                "2. Which tool output, coordinate convention, or visual gap slowed you down or forced guessing the most?\n" +
                "3. What ONE host/workbench capability would have noticeably raised your architectural result?",
            ),
          ],
        });
        const debriefRes = await callPiModel(opts.profile, {
          stage: "04b_debrief",
          callIndex: receipts.length + 1,
          systemPrompt,
          messages,
          maxOutputTokens: Math.max(opts.profile.probeMaxOutputTokens ?? 2048, 4096),
          timeoutMs: 120_000,
          apiKey: opts.apiKey,
        });
        await appendCallReceipt(debriefRes.receipt);
        appendThinkingTurn("04b_debrief", debriefRes.receipt.callIndex, debriefRes);
        debriefPath = path.join(planDir, "debrief.json");
        await writeFileSafe(
          debriefPath,
          JSON.stringify(
            {
              modelId: opts.profile.model.id,
              stopReason: debriefRes.receipt.stopReason,
              latencyMs: debriefRes.receipt.latencyMs,
              cost: debriefRes.receipt.cost,
              response: debriefRes.text,
            },
            null,
            2,
          ),
        );
      } catch (err) {
        log(`[Stage 04b] Debrief skipped due to error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // --- Stage 05 & 06: Persist Final Report, After Views & Manifest (prefer bestPassingExec if latest failed!) ---
    const finalExec =
      latestExec?.ok && latestExec.audit?.offline_checks.passed && (latestExec.editedVoxels ?? 0) > 0
        ? latestExec
        : (bestPassingExec ?? latestExec);
    const finalIterNum = finalExec === bestPassingExec && bestPassingIter > 0 ? bestPassingIter : iterCount;
    const finalCardPng = finalExec === bestPassingExec && bestPassingCardPng ? bestPassingCardPng : latestIterCardPng;
    const finalCut3dPng = finalExec === bestPassingExec && bestPassingCut3dPng ? bestPassingCut3dPng : latestIterCut3dPng;
    let finalLitematicPath: string | undefined;
    if (finalExec?.ok && finalExec.outputLitematicPath && fs.existsSync(finalExec.outputLitematicPath)) {
      finalLitematicPath = path.join(afterDir, "final.litematic");
      fs.copyFileSync(finalExec.outputLitematicPath, finalLitematicPath);
      const latestScript = path.join(planDir, `iter_${String(finalIterNum).padStart(2, "0")}_script.mjs`);
      if (fs.existsSync(latestScript)) {
        fs.copyFileSync(latestScript, path.join(planDir, "final_script.mjs"));
      }
      if (finalCardPng) await writeFileSafe(path.join(afterDir, "after_card.png"), finalCardPng);
      if (finalCut3dPng) await writeFileSafe(path.join(afterDir, "after_cut3d.png"), finalCut3dPng);
    }

    await writeFileSafe(path.join(planDir, "final_summary.txt"), finalSummary || "(no summary)");

    const verifyReport = {
      buildProfile,
      finalIter: finalIterNum,
      offline_checks: finalExec?.audit?.offline_checks ?? {
        passed: false,
        new_regressions: [],
        inherited_warnings: [],
        advisories: [],
      },
      bom: finalExec?.bom ?? null,
      paletteMetrics: finalExec?.paletteMetrics ?? null,
      trialRevertChecks: finalExec?.trialRevertChecks ?? [],
      baselineComparison: {
        editedVoxels: baseline.editedVoxels,
        auditPassed: baseline.audit.offline_checks.passed,
        paletteMetrics: baseline.paletteMetrics,
        recycleSavings: baseline.bom.recycleSavingsCount,
      },
    };
    await writeFileSafe(path.join(runDir, "05_verify_report.json"), JSON.stringify(verifyReport, null, 2));

    stages.push({
      stage: "S3_FULL_BUILD",
      baseVolumeHash: snapshot.baseVolumeHash,
      status: finalExec?.ok ? "pass" : "fail",
      timestampIso: new Date().toISOString(),
      artifactPaths: ["04_plan_and_script/final_script.mjs", "04_plan_and_script/llm_calls.jsonl"],
    });
    stages.push({
      stage: "S4_VERIFY_DELIVER",
      baseVolumeHash: snapshot.baseVolumeHash,
      status: finalExec?.audit?.offline_checks.passed ? "pass" : "fail",
      timestampIso: new Date().toISOString(),
      artifactPaths: ["05_verify_report.json", "06_after_views/final.litematic", "06_after_views/after_card.png", "06_after_views/after_cut3d.png"],
    });

    const totalCostVal = Number(receipts.reduce((s, r) => s + r.cost.total, 0).toFixed(6));
    const manifest: RunBundleManifest & {
      readonly modelProfile: string;
      readonly costSummary: {
        readonly calls: number;
        readonly inputTokens: number;
        readonly cacheReadTokens: number;
        readonly outputTokens: number;
        readonly totalCost: number;
        readonly currency: "USD" | "CNY";
      };
    } = {
      schema_ver: "1.0.0",
      renderer_hash: shaShort("deepslate-phaseB+-banner-pinned-front"),
      primitives_ver: "phaseB+-4tier-piston-movable",
      prompt_hash: shaShort(cheatsheet + opts.userRequest),
      seed,
      stages,
      modelProfile: opts.profile.profileId,
      costSummary: {
        calls: receipts.length,
        inputTokens: receipts.reduce((s, r) => s + r.usage.input, 0),
        cacheReadTokens: receipts.reduce((s, r) => s + r.usage.cacheRead, 0),
        outputTokens: receipts.reduce((s, r) => s + r.usage.output, 0),
        totalCost: totalCostVal,
        currency: opts.profile.currency,
      },
    };
    await writeFileSafe(path.join(runDir, "00_manifest.json"), JSON.stringify(manifest, null, 2));

    return {
      ok: Boolean(finalExec?.ok),
      runDir,
      baseVolumeHash: snapshot.baseVolumeHash,
      finalIter: finalIterNum,
      ...(finalLitematicPath ? { finalLitematicPath } : {}),
      ...(debriefPath ? { debriefPath } : {}),
      auditPassed: Boolean(finalExec?.audit?.offline_checks.passed),
      ...(finalExec?.paletteMetrics ? { paletteMetrics: finalExec.paletteMetrics } : {}),
      totalCost: { total: totalCostVal, currency: opts.profile.currency, calls: receipts.length },
      comprehension,
      ...(!finalExec?.ok ? { error: finalExec?.error ?? "No successful script iteration" } : {}),
    };
  } finally {
    await renderer.close();
  }
}

/**
 * Deterministic Single-Variable Replay (`renoblock replay --from=03|04|05` per IMPLEMENTATION_PLAN §4):
 * - `--from=05`: 0 LLM calls; re-executes saved `04_plan_and_script/final_script.mjs` against `01_input_truth.json`
 *   and re-audits + re-renders `05_verify_report.json` & `06_after_views/` cleanly!
 * - `--from=04`: Keeps cached `02` & `03`, re-runs Stage 04 -> 06.
 * - `--from=03`: Deletes `03_comprehension.json` in runDir and re-runs Stage 03 -> 06.
 */
export async function replayRun(opts: {
  readonly runDir: string;
  readonly from: "03" | "04" | "05";
  readonly profile?: RunnerModelProfile;
  readonly apiKey?: string;
  readonly log?: (msg: string) => void;
}): Promise<{ readonly ok: boolean; readonly from: "03" | "04" | "05"; readonly auditPassed: boolean; readonly reportPath: string }> {
  const runDir = path.resolve(opts.runDir);
  const truthPath = path.join(runDir, "01_input_truth.json");
  if (!fs.existsSync(truthPath)) throw new Error(`Missing 01_input_truth.json in ${runDir}`);
  const truth = JSON.parse(fs.readFileSync(truthPath, "utf8")) as {
    buildPath: string;
    buildName: string;
    buildProfile: BuildProfile;
    renovationMode: RenovationStyleMode;
    groundY?: number;
    packPaths: string[];
    primaryFrontFacing?: HorizontalDir;
    keepPoints: string[];
    improvePoints: string[];
    userRequest: string;
    includeStyleDna?: boolean;
    includeDesignBrief?: boolean;
    seed: number;
  };

  if (opts.from === "05") {
    const planDir = path.join(runDir, "04_plan_and_script");
    const afterDir = path.join(runDir, "06_after_views");
    const scriptPath = path.join(planDir, "final_script.mjs");
    if (!fs.existsSync(scriptPath)) throw new Error(`Missing ${scriptPath} for --from=05 replay`);
    const outLit = path.join(afterDir, "final.litematic");
    const outExec = path.join(planDir, "replay05_exec.json");
    const execRes = await executeRenovationScriptSubprocess({
      baseLitematicPath: truth.buildPath,
      scriptPath,
      outputLitematicPath: outLit,
      resultJsonPath: outExec,
      profile: truth.buildProfile,
      seed: truth.seed,
    });
    if (!execRes.ok) throw new Error(`Replay --from=05 failed: ${execRes.error}`);

    const afterIr = await readLitematic(new Uint8Array(fs.readFileSync(outLit)));
    const vanilla = await ensureVanillaAssets({ versionId: "1.21.11", acceptMojangEula: true, mirror: "auto" });
    const stack = createResourceStack(vanilla.cacheZipPath, truth.packPaths ?? []);
    const bundle = await renderDiagnosticBundle(afterIr, stack, {
      buildName: `${truth.buildName} [Replay 05]`,
      ...(truth.groundY !== undefined ? { groundY: truth.groundY + (execRes.baseOffset?.y ?? 0) } : {}),
      ...(truth.primaryFrontFacing ? { forcedFrontFacing: truth.primaryFrontFacing } : {}),
    });
    await writeFileSafe(path.join(afterDir, "after_card.png"), bundle.diagnosticCardPng);
    await writeFileSafe(path.join(afterDir, "after_cut3d.png"), bundle.cut3dPng);
    const reportPath = path.join(runDir, "05_verify_report.json");
    const existing = fs.existsSync(reportPath) ? JSON.parse(fs.readFileSync(reportPath, "utf8")) : {};
    await writeFileSafe(
      reportPath,
      JSON.stringify(
        {
          ...existing,
          replayedFrom05At: new Date().toISOString(),
          offline_checks: execRes.audit?.offline_checks,
          bom: execRes.bom,
          paletteMetrics: execRes.paletteMetrics,
          trialRevertChecks: execRes.trialRevertChecks,
        },
        null,
        2,
      ),
    );
    return { ok: true, from: "05", auditPassed: Boolean(execRes.audit?.offline_checks.passed), reportPath };
  }

  if (!opts.profile) throw new Error(`Profile is required for replay --from=${opts.from}`);
  if (opts.from === "03") {
    const compPath = path.join(runDir, "03_comprehension.json");
    if (fs.existsSync(compPath)) fs.rmSync(compPath, { force: true });
  }
  const res = await runRenovationPipeline({
    buildPath: truth.buildPath,
    buildName: truth.buildName,
    runDir,
    profile: opts.profile,
    userRequest: truth.userRequest,
    buildProfile: truth.buildProfile,
    renovationMode: truth.renovationMode,
    ...(truth.groundY !== undefined ? { groundY: truth.groundY } : {}),
    packPaths: truth.packPaths,
    keepPoints: truth.keepPoints,
    improvePoints: truth.improvePoints,
    seed: truth.seed,
    includeStyleDna: truth.includeStyleDna ?? true,
    includeDesignBrief: truth.includeDesignBrief ?? true,
    skipVisualPreflight: true,
    apiKey: opts.apiKey,
    log: opts.log,
  });
  return { ok: res.ok, from: opts.from, auditPassed: res.auditPassed, reportPath: path.join(runDir, "05_verify_report.json") };
}
