import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  BaseAnalysisSnapshot,
  CanonicalVoxelIR,
  DeliveryBom,
  IntentPatchGroup,
  PaletteMetricsSummary,
  TrialRevertResult,
  Vec3,
  VerifyAndDeliveryReport,
} from "@renoblock/contracts";
import { loadMc12111Snapshot, readLitematic, writeLitematic, type McVersionSnapshot } from "@renoblock/io";
import {
  auditSurvival,
  computeDeliveryBom,
  computePaletteMetrics,
  RenoblockScriptContext,
  trialRevertGroup,
  type LockComputationResult,
} from "@renoblock/core";

export interface SubprocessExecutionResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly scriptMs: number;
  readonly hasMathRandom: boolean;
  readonly scriptLines: number;
  readonly finalSize?: { readonly x: number; readonly y: number; readonly z: number };
  readonly baseOffset?: Vec3;
  readonly editedVoxels?: number;
  readonly blockedOpsCount?: number;
  readonly expandWarnings?: readonly string[];
  readonly lastLightDiag?: {
    readonly placed: number;
    readonly darkSpotsFound: number;
    readonly skippedReasons: Readonly<Record<string, number>>;
  };
  readonly materialDeltaTop?: {
    readonly added: readonly { readonly blockId: string; readonly count: number }[];
    readonly removed: readonly { readonly blockId: string; readonly count: number }[];
  };
  readonly groups?: readonly { readonly groupId: string; readonly ops: number }[];
  readonly audit?: VerifyAndDeliveryReport;
  readonly bom?: DeliveryBom;
  readonly paletteMetrics?: PaletteMetricsSummary;
  readonly trialRevertChecks?: readonly TrialRevertResult[];
  readonly trialRevertSkippedGroups?: number;
  readonly outputLitematicPath?: string;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT_PATH = path.join(__dirname, "sandbox-worker.js");

/**
 * M0 Isolated Node Child-Process Renovation Script Runner (per IMPLEMENTATION_PLAN §1):
 * Runs untrusted/AI-authored `renovate.mjs` in a fresh child process with a strict timeout,
 * enforces no `Math.random()`, runs full `materialize()` + `auditSurvival()` + `computeDeliveryBom()` +
 * `computePaletteMetrics()` + per-group `trialRevertGroup()`, and writes the trimmed `.litematic`.
 */
export async function executeRenovationScriptSubprocess(opts: {
  readonly baseLitematicPath: string;
  readonly scriptPath: string;
  readonly outputLitematicPath: string;
  readonly resultJsonPath: string;
  readonly profile: "survival_base" | "creative_landmark";
  readonly seed: number;
  readonly timeoutMs?: number;
}): Promise<SubprocessExecutionResult> {
  const scriptSrc = fs.readFileSync(opts.scriptPath, "utf8");
  const scriptLines = scriptSrc.split(/\r?\n/).length;
  const hasMathRandom = /\bMath\.random\s*\(/.test(scriptSrc);
  if (hasMathRandom) {
    return {
      ok: false,
      error: "Policy violation: Math.random() is forbidden in renovation scripts. Use ctx.rng(salt) or ctx.noise3D(x,y,z,scale).",
      scriptMs: 0,
      hasMathRandom: true,
      scriptLines,
    };
  }

  const timeoutMs = opts.timeoutMs ?? 30_000;
  const t0 = Date.now();

  return await new Promise<SubprocessExecutionResult>((resolve) => {
    const child = spawn(
      process.execPath,
      [
        WORKER_SCRIPT_PATH,
        opts.baseLitematicPath,
        opts.scriptPath,
        opts.outputLitematicPath,
        opts.resultJsonPath,
        opts.profile,
        String(opts.seed),
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );

    let stderr = "";
    let timedOut = false;
    child.stderr.on("data", (d) => {
      if (stderr.length < 8192) stderr += String(d);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.on("close", (code) => {
      clearTimeout(timer);
      const scriptMs = Date.now() - t0;
      if (timedOut) {
        resolve({ ok: false, error: `Script execution timed out after ${timeoutMs}ms`, scriptMs, hasMathRandom: false, scriptLines });
        return;
      }
      if (fs.existsSync(opts.resultJsonPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(opts.resultJsonPath, "utf8")) as SubprocessExecutionResult;
          resolve({ ...parsed, scriptMs, hasMathRandom: false, scriptLines });
          return;
        } catch (err) {
          resolve({
            ok: false,
            error: `Failed to parse worker result JSON: ${err instanceof Error ? err.message : String(err)}`,
            scriptMs,
            hasMathRandom: false,
            scriptLines,
          });
          return;
        }
      }
      resolve({
        ok: false,
        error: `Worker exited with code ${code}: ${stderr.trim().slice(0, 800)}`,
        scriptMs,
        hasMathRandom: false,
        scriptLines,
      });
    });
  });
}

/**
 * Gate 3 Layer 4 `$0` Rule-Based Retexture Baseline (zero LLM cost, 100% deterministic & lock-safe!):
 * Applies clean mechanical material-family upgrades (cobble/stone -> stone_bricks/andesite mix,
 * oak -> spruce accents, plain glass -> light_gray_stained_glass, quartz -> smooth_quartz)
 * with ZERO structural remodeling — used as the mandatory blind A/B baseline that AI MUST beat!
 */
export async function runRuleBasedRetextureBaseline(
  baseIr: CanonicalVoxelIR,
  snapshot: BaseAnalysisSnapshot,
  lockResult: LockComputationResult,
  mcSnap: McVersionSnapshot = loadMc12111Snapshot(),
): Promise<{
  readonly ir: CanonicalVoxelIR;
  readonly groups: readonly IntentPatchGroup[];
  readonly audit: VerifyAndDeliveryReport;
  readonly bom: DeliveryBom;
  readonly paletteMetrics: PaletteMetricsSummary;
  readonly editedVoxels: number;
  readonly litematicBytes: Uint8Array;
}> {
  const ctx = new RenoblockScriptContext(baseIr, snapshot, 101, mcSnap, lockResult);
  const full = ctx.getBounds();

  ctx.inGroup("baseline/masonry_retexture", () => {
    const cobbleCount = ctx.findBlocks(full, (x, y, z) => {
      const id = ctx.baseAt(x, y, z)?.blockId;
      return id === "minecraft:cobblestone" || id === "minecraft:stone";
    }, 500).length;
    if (cobbleCount >= 40) {
      ctx.preserveReplace(
        full,
        ["minecraft:cobblestone", "minecraft:stone"],
        ctx.pat.cluster([
          { blockId: "minecraft:stone_bricks", weight: 6 },
          { blockId: "minecraft:andesite", weight: 2 },
          { blockId: "minecraft:cracked_stone_bricks", weight: 1 },
        ], 0.35),
        { includeReskinnable: true },
      );
    } else {
      ctx.preserveReplace(
        full,
        ["minecraft:stone_bricks"],
        ctx.pat.cluster([
          { blockId: "minecraft:stone_bricks", weight: 5 },
          { blockId: "minecraft:mossy_stone_bricks", weight: 2 },
          { blockId: "minecraft:cracked_stone_bricks", weight: 2 },
          { blockId: "minecraft:polished_andesite", weight: 1 },
        ], 0.35),
        { includeReskinnable: true },
      );
    }
    ctx.preserveReplace(
      full,
      ["minecraft:quartz_block"],
      ctx.pat.solid("minecraft:smooth_quartz"),
      { includeReskinnable: true },
    );
    ctx.preserveReplace(
      full,
      ["minecraft:white_terracotta"],
      ctx.pat.cluster([
        { blockId: "minecraft:calcite", weight: 6 },
        { blockId: "minecraft:white_terracotta", weight: 4 },
      ], 0.35),
      { includeReskinnable: true },
    );
  });

  ctx.inGroup("baseline/timber_and_glass", () => {
    const oakCount = ctx.findBlocks(full, (x, y, z) => ctx.baseAt(x, y, z)?.blockId === "minecraft:oak_planks", 500).length;
    if (oakCount >= 30) {
      ctx.preserveReplace(
        full,
        ["minecraft:oak_planks"],
        ctx.pat.cluster([
          { blockId: "minecraft:spruce_planks", weight: 7 },
          { blockId: "minecraft:stripped_spruce_log", weight: 2, props: { axis: "y" } },
        ], 0.35),
        { includeReskinnable: true },
      );
      ctx.preserveReplace(full, ["minecraft:oak_stairs"], ctx.pat.preserve("minecraft:spruce_stairs"), { includeReskinnable: true });
      ctx.preserveReplace(full, ["minecraft:oak_slab"], ctx.pat.preserve("minecraft:spruce_slab"), { includeReskinnable: true });
    } else {
      ctx.preserveReplace(full, ["minecraft:spruce_stairs"], ctx.pat.preserve("minecraft:dark_oak_stairs"), { includeReskinnable: true });
      ctx.preserveReplace(full, ["minecraft:spruce_slab"], ctx.pat.preserve("minecraft:dark_oak_slab"), { includeReskinnable: true });
    }
    ctx.preserveReplace(full, ["minecraft:glass"], ctx.pat.solid("minecraft:light_gray_stained_glass"), { includeReskinnable: true });
    ctx.preserveReplace(full, ["minecraft:glass_pane"], ctx.pat.preserve("minecraft:light_gray_stained_glass_pane"), { includeReskinnable: true });
  });

  const groups = ctx.getGroups();
  const mat = ctx.compile(lockResult);
  const audit = auditSurvival(baseIr, mat.ir, snapshot, mat.editedIndices, mcSnap, { baseOffset: mat.baseOffset });
  const bom = computeDeliveryBom(baseIr, mat.ir, snapshot.palettePolicy.recycleFirst, mat.baseOffset);
  const paletteMetrics = computePaletteMetrics(baseIr, mat.ir, mat.baseOffset);
  const litematicBytes = await writeLitematic(mat.ir);

  return {
    ir: mat.ir,
    groups,
    audit,
    bom,
    paletteMetrics,
    editedVoxels: mat.editedIndices.size,
    litematicBytes,
  };
}

export async function runTrialRevertChecks(
  baseIr: CanonicalVoxelIR,
  snapshot: BaseAnalysisSnapshot,
  groups: readonly IntentPatchGroup[],
  lockResult: LockComputationResult,
  mcSnap: McVersionSnapshot = loadMc12111Snapshot(),
): Promise<readonly TrialRevertResult[]> {
  const results: TrialRevertResult[] = [];
  for (const g of groups.slice(0, 6)) {
    results.push(trialRevertGroup(snapshot, baseIr, groups, g.groupId, lockResult, mcSnap));
  }
  return results;
}

export async function loadLitematicFile(filePath: string): Promise<CanonicalVoxelIR> {
  return readLitematic(new Uint8Array(fs.readFileSync(filePath)), { requireSupportedDataVersion: true });
}
