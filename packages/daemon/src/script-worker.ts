import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import v8 from "node:v8";
import {
  formatStateStr,
  makeBlockState,
  type BaseAnalysisSnapshot,
  type BlockProperties,
  type BlockStateSpec,
  type Bounds3,
  type BoundsPad,
  type CanonicalVoxelIR,
  type IntentPatchGroup,
  type RejectedOpDetail,
} from "@renoblock/contracts";
import { assertVersionCapability, loadVersionSnapshot } from "@renoblock/io";
import { RenoblockScriptContext, type AutoLightDiagnostics, type LockComputationResult } from "@renoblock/core";

export interface WorkerCachePayload {
  readonly baseIr: CanonicalVoxelIR;
  readonly baseSnapshot: BaseAnalysisSnapshot;
  readonly lockResult: LockComputationResult;
}

export interface WorkerExecutionOutput {
  readonly ok: boolean;
  readonly error?: string;
  readonly scriptMs: number;
  readonly groups: readonly IntentPatchGroup[];
  readonly blockedOpsCount: number;
  readonly preSkippedCount: number;
  readonly blockedByLockCount: number;
  readonly blockedByPolicyCount: number;
  readonly invalidBlockStateCount: number;
  readonly rejectedOpsSample: readonly RejectedOpDetail[];
  readonly expandWarnings: readonly string[];
  readonly expandedBounds?: Bounds3;
  readonly lastLightDiag?: AutoLightDiagnostics;
  readonly logs: readonly string[];
}

const MAX_LOG_LINES = 50;
const MAX_LOG_LINE_CHARS = 240;
const MAX_REJECTED_OPS_SAMPLE = 64;
const SAFE_MINECRAFT_ID_RE = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/;

/**
 * Builds a strictly desensitized read-only `CanonicalVoxelIR` copy for `script-worker.ts` (P0-09):
 * - Strips ALL `rawNbt` from `blockEntities` and `entities` (preventing script access to raw sign text,
 *   written books, item/entity CustomName, or command strings) while keeping safe allowlisted metadata
 *   (`id`, `pos`, `isNonEmpty`, `hasSignText`, `filledSlots`, `itemCategoryBuckets`, entity anchors,
 *   and allowlisted painting variant/width/height/facing footprint info).
 * - Strips `originalFrame.metadata` prose and `pendingBlockTicks`/`pendingFluidTicks`.
 */
export function stripRawSidecarForWorker(baseIr: CanonicalVoxelIR): CanonicalVoxelIR {
  const safeBlockEntities = baseIr.sidecar.blockEntities.map((be) => ({
    pos: { x: be.pos.x, y: be.pos.y, z: be.pos.z },
    meta: {
      id: String(be.meta.id),
      pos: { x: be.meta.pos.x, y: be.meta.pos.y, z: be.meta.pos.z },
      isNonEmpty: Boolean(be.meta.isNonEmpty),
      ...(typeof be.meta.filledSlots === "number" ? { filledSlots: be.meta.filledSlots } : {}),
      hasSignText: Boolean(be.meta.hasSignText),
      ...(be.meta.itemCategoryBuckets ? { itemCategoryBuckets: { ...be.meta.itemCategoryBuckets } } : {}),
    },
    rawNbt: null,
  }));

  const safeEntities = baseIr.sidecar.entities.map((ent) => {
    let safeRawNbt: unknown = null;
    if (ent.meta.id === "minecraft:painting" && ent.rawNbt && typeof ent.rawNbt === "object") {
      const rawObj = ent.rawNbt as Record<string, unknown>;
      const safePainting: Record<string, unknown> = {};
      if (typeof rawObj.variant === "string" && SAFE_MINECRAFT_ID_RE.test(rawObj.variant)) {
        safePainting.variant = rawObj.variant;
      } else if (rawObj.variant && typeof rawObj.variant === "object") {
        const vo = rawObj.variant as Record<string, unknown>;
        const w = Number(vo.width);
        const h = Number(vo.height);
        if (Number.isInteger(w) && w >= 1 && w <= 16 && Number.isInteger(h) && h >= 1 && h <= 16) {
          safePainting.variant = { width: w, height: h };
        }
      }
      const rawFacing = rawObj.facing ?? rawObj.Facing;
      if (typeof rawFacing === "number" || rawFacing instanceof Number) {
        const f = Math.trunc(Number(rawFacing));
        if (f >= 0 && f <= 5) safePainting.facing = f;
      }
      if (Object.keys(safePainting).length > 0) {
        safeRawNbt = safePainting;
      }
    }

    const safeAnchor = {
      kind: ent.meta.anchor.kind,
      pos: { x: ent.meta.anchor.pos.x, y: ent.meta.anchor.pos.y, z: ent.meta.anchor.pos.z },
      ...(ent.meta.anchor.legacyTileSynced !== undefined
        ? { legacyTileSynced: Boolean(ent.meta.anchor.legacyTileSynced) }
        : {}),
      ...(ent.meta.anchor.extraBlockPositions
        ? {
            extraBlockPositions: Object.fromEntries(
              Object.entries(ent.meta.anchor.extraBlockPositions).map(([k, v]) => [
                k,
                { x: v.x, y: v.y, z: v.z },
              ]),
            ),
          }
        : {}),
    };

    return {
      meta: {
        id: String(ent.meta.id),
        pos: { x: ent.meta.pos.x, y: ent.meta.pos.y, z: ent.meta.pos.z },
        anchor: safeAnchor,
        ...(ent.meta.facing ? { facing: ent.meta.facing } : {}),
        ...(ent.meta.boundingSize
          ? {
              boundingSize: {
                x: ent.meta.boundingSize.x,
                y: ent.meta.boundingSize.y,
                z: ent.meta.boundingSize.z,
              },
            }
          : {}),
      },
      rawNbt: safeRawNbt,
    };
  });

  return {
    ...baseIr,
    originalFrame: {
      format: baseIr.originalFrame.format,
      sourceDataVersion: baseIr.originalFrame.sourceDataVersion,
      ...(baseIr.originalFrame.litematicVersion !== undefined
        ? { litematicVersion: baseIr.originalFrame.litematicVersion }
        : {}),
      ...(baseIr.originalFrame.litematicSubVersion !== undefined
        ? { litematicSubVersion: baseIr.originalFrame.litematicSubVersion }
        : {}),
      ...(baseIr.originalFrame.schemVersion !== undefined
        ? { schemVersion: baseIr.originalFrame.schemVersion }
        : {}),
      ...(baseIr.originalFrame.paletteCount !== undefined
        ? { paletteCount: baseIr.originalFrame.paletteCount }
        : {}),
      regionName: baseIr.originalFrame.regionName,
      ...(baseIr.originalFrame.sourceRegionCount !== undefined
        ? { sourceRegionCount: baseIr.originalFrame.sourceRegionCount }
        : {}),
      ...(baseIr.originalFrame.sourceRegionNames !== undefined
        ? { sourceRegionNames: [...baseIr.originalFrame.sourceRegionNames] }
        : {}),
      originalPosition: { ...baseIr.originalFrame.originalPosition },
      originalSignedSize: { ...baseIr.originalFrame.originalSignedSize },
      negativeShift: { ...baseIr.originalFrame.negativeShift },
    },
    sidecar: {
      blockEntities: safeBlockEntities,
      entities: safeEntities,
      pendingBlockTicks: [],
      pendingFluidTicks: [],
    },
  };
}

function stripBaseSnapshotForWorker(snapshot: BaseAnalysisSnapshot): BaseAnalysisSnapshot {
  return {
    ...snapshot,
    versionPair: {
      ...snapshot.versionPair,
      renderAssetSource: {
        ...snapshot.versionPair.renderAssetSource,
        customPackPaths: [],
      },
    },
  };
}

function formatAttemptedTarget(
  target: BlockStateSpec | string | readonly { readonly blockId: string }[],
  props?: BlockProperties,
): string {
  if (typeof target === "string") {
    const cleanId = target.includes(":") ? target : `minecraft:${target}`;
    return props && Object.keys(props).length > 0 ? formatStateStr(cleanId, props) : cleanId;
  }
  if (Array.isArray(target)) {
    return target
      .slice(0, 3)
      .map((e) => e.blockId)
      .join("|");
  }
  return (target as BlockStateSpec).stateStr;
}

function normalizeEntryPath(p: string): string {
  let resolved = path.resolve(p);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    // fallback to path.resolve
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

async function main(): Promise<void> {
  const [cachePath, scriptPath, resultPath, seedRaw, maxExpandRaw] = process.argv.slice(2);
  if (!cachePath || !scriptPath || !resultPath) {
    process.stderr.write("Usage: script-worker <cacheV8> <scriptPath> <resultV8> <seed> [maxExpandBlocks]\n");
    process.exit(2);
  }
  const seed = Number.isFinite(Number(seedRaw)) ? Number(seedRaw) : 42;
  const maxExpandBlocks =
    maxExpandRaw && maxExpandRaw !== "none" && Number.isFinite(Number(maxExpandRaw))
      ? Math.max(0, Math.trunc(Number(maxExpandRaw)))
      : undefined;

  const logs: string[] = [];
  const captureLog = (...args: unknown[]) => {
    if (logs.length >= MAX_LOG_LINES) return;
    const line = args
      .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
      .join(" ")
      .slice(0, MAX_LOG_LINE_CHARS);
    logs.push(line);
  };
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = captureLog;
  console.warn = captureLog;

  const t0 = performance.now();
  try {
    const payload = v8.deserialize(fs.readFileSync(cachePath)) as WorkerCachePayload;
    const sanitizedBaseIr = stripRawSidecarForWorker(payload.baseIr);
    const sanitizedSnapshot = stripBaseSnapshotForWorker(payload.baseSnapshot);
    assertVersionCapability(sanitizedBaseIr.dataVersion, "sameVersionEdit", "script-worker");
    const mcSnapshot = loadVersionSnapshot(sanitizedBaseIr.dataVersion);
    const ctx = new RenoblockScriptContext(sanitizedBaseIr, sanitizedSnapshot, seed, mcSnapshot, payload.lockResult);

    // Track real rejected op coordinates & reasons (compatible with both f9bb728 core & post-merge w25-core-io)
    const groupStack: string[] = [];
    const currentGroupId = () => groupStack[groupStack.length - 1] ?? "default/edits";
    const recordedRejectedOps: RejectedOpDetail[] = [];
    const pushRejected = (detail: RejectedOpDetail) => {
      if (recordedRejectedOps.length < MAX_REJECTED_OPS_SAMPLE) {
        recordedRejectedOps.push(detail);
      }
    };

    const origInGroup = ctx.inGroup.bind(ctx);
    ctx.inGroup = (groupId: string, fn: () => void): void => {
      groupStack.push(groupId);
      try {
        origInGroup(groupId, fn);
      } finally {
        groupStack.pop();
      }
    };

    const origSet = ctx.set.bind(ctx);
    ctx.set = (x, y, z, specOrId, props, writePolicy, expectedBlockId) => {
      const bLock = ctx.blockedByLockCount;
      const bPol = ctx.blockedByPolicyCount;
      const bInv = ctx.invalidBlockStateCount;
      const bTot = ctx.blockedOpsCount;
      const oldStateStr = ctx.currentAt(x, y, z)?.stateStr ?? "AIR";
      const ok = origSet(x, y, z, specOrId, props, writePolicy, expectedBlockId);
      if (!ok && ctx.blockedOpsCount > bTot) {
        let reason = "BLOCKED_OP";
        if (ctx.invalidBlockStateCount > bInv) reason = "INVALID_BLOCK_STATE";
        else if (ctx.blockedByLockCount > bLock) reason = "BLOCKED_BY_LOCK";
        else if (ctx.blockedByPolicyCount > bPol) reason = "BLOCKED_BY_POLICY";
        else if (!ctx.inBounds(x, y, z)) reason = "OUT_OF_BOUNDS";
        pushRejected({
          pos: { x: Math.trunc(x), y: Math.trunc(y), z: Math.trunc(z) },
          groupId: currentGroupId(),
          reason,
          oldStateStr,
          attemptedStateStr: formatAttemptedTarget(specOrId, props),
        });
      }
      return ok;
    };

    const origClear = ctx.clear.bind(ctx);
    ctx.clear = (x, y, z) => {
      const bLock = ctx.blockedByLockCount;
      const bTot = ctx.blockedOpsCount;
      const oldStateStr = ctx.currentAt(x, y, z)?.stateStr ?? "AIR";
      const ok = origClear(x, y, z);
      if (!ok && ctx.blockedOpsCount > bTot) {
        const reason = !ctx.inBounds(x, y, z)
          ? "OUT_OF_BOUNDS"
          : ctx.blockedByLockCount > bLock
            ? "BLOCKED_BY_LOCK"
            : "BLOCKED_OP";
        pushRejected({
          pos: { x: Math.trunc(x), y: Math.trunc(y), z: Math.trunc(z) },
          groupId: currentGroupId(),
          reason,
          oldStateStr,
          attemptedStateStr: "AIR",
        });
      }
      return ok;
    };

    const origSafeSet = ctx.safeSet.bind(ctx);
    ctx.safeSet = (x, y, z, targetOrWeighted, extraProps, opts) => {
      const beforeLen = recordedRejectedOps.length;
      const bLock = ctx.blockedByLockCount;
      const bPol = ctx.blockedByPolicyCount;
      const bInv = ctx.invalidBlockStateCount;
      const oldStateStr = ctx.currentAt(x, y, z)?.stateStr ?? "AIR";
      const ok = origSafeSet(x, y, z, targetOrWeighted, extraProps, opts);
      if (!ok && recordedRejectedOps.length === beforeLen) {
        let reason = "PRE_SKIPPED";
        if (!ctx.inBounds(x, y, z)) reason = "OUT_OF_BOUNDS";
        else if (ctx.invalidBlockStateCount > bInv) reason = "INVALID_BLOCK_STATE";
        else if (ctx.blockedByLockCount > bLock) reason = "BLOCKED_BY_LOCK";
        else if (ctx.blockedByPolicyCount > bPol) reason = "BLOCKED_BY_POLICY";
        pushRejected({
          pos: { x: Math.trunc(x), y: Math.trunc(y), z: Math.trunc(z) },
          groupId: currentGroupId(),
          reason,
          oldStateStr,
          attemptedStateStr: formatAttemptedTarget(targetOrWeighted, extraProps),
        });
      }
      return ok;
    };

    const origPlaceAttached = ctx.placeAttached.bind(ctx);
    ctx.placeAttached = (x, y, z, blockId, props, writePolicy) => {
      const beforeLen = recordedRejectedOps.length;
      const bTot = ctx.blockedOpsCount;
      const bPre = ctx.preSkippedCount;
      const oldStateStr = ctx.currentAt(x, y, z)?.stateStr ?? "AIR";
      const ok = origPlaceAttached(x, y, z, blockId, props, writePolicy);
      if (!ok) {
        if (ctx.blockedOpsCount === bTot && ctx.preSkippedCount === bPre) {
          ctx.preSkippedCount++;
          ctx.blockedOpsCount++;
          if (!ctx.inBounds(x, y, z)) {
            // out of bounds
          } else if (!ctx.isGreen(x, y, z) || ctx.isProtectedBlock(x, y, z)) {
            ctx.blockedByLockCount++;
          } else {
            ctx.blockedByPolicyCount++;
          }
        }
        if (recordedRejectedOps.length === beforeLen) {
          const reason = !ctx.inBounds(x, y, z)
            ? "OUT_OF_BOUNDS"
            : !ctx.isGreen(x, y, z) || ctx.isProtectedBlock(x, y, z)
              ? "BLOCKED_BY_LOCK"
              : "UNSUPPORTED_ATTACHMENT";
          pushRejected({
            pos: { x: Math.trunc(x), y: Math.trunc(y), z: Math.trunc(z) },
            groupId: currentGroupId(),
            reason,
            oldStateStr,
            attemptedStateStr: formatAttemptedTarget(blockId, props),
          });
        }
      }
      return ok;
    };

    if (maxExpandBlocks !== undefined) {
      const origExpand = ctx.expandBounds.bind(ctx);
      ctx.expandBounds = (pad: BoundsPad, opts?: { readonly allowLargeExpand?: boolean }): Bounds3 => {
        const cap = maxExpandBlocks;
        const clamp = (name: string, val: number | undefined): number => {
          const req = Math.max(0, Math.trunc(val ?? 0));
          if (req > cap) {
            ctx.expandWarnings.push(`Project maxExpandBlocks=${cap} clamped ${name}=${req} -> ${cap}`);
            return cap;
          }
          return req;
        };
        return origExpand(
          {
            negX: clamp("negX", pad.negX),
            posX: clamp("posX", pad.posX),
            negY: clamp("negY", pad.negY),
            posY: clamp("posY", pad.posY),
            negZ: clamp("negZ", pad.negZ),
            posZ: clamp("posZ", pad.posZ),
          },
          opts,
        );
      };
    }

    const absScript = path.resolve(scriptPath);
    const modUrl = `${pathToFileURL(absScript).href}?t=${Date.now()}`;
    const mod = (await import(modUrl)) as { renovate?: unknown; default?: unknown };
    const fn =
      typeof mod.renovate === "function"
        ? (mod.renovate as (c: RenoblockScriptContext, helpers?: { makeBlockState: typeof makeBlockState }) => unknown)
        : typeof mod.default === "function"
          ? (mod.default as (c: RenoblockScriptContext, helpers?: { makeBlockState: typeof makeBlockState }) => unknown)
          : null;
    if (!fn) {
      throw new Error("Script must export `export function renovate(ctx) { ... }` (or default function)");
    }

    const ret = fn(ctx, { makeBlockState });
    if (ret && typeof (ret as Promise<unknown>).then === "function") {
      throw new Error("`renovate(ctx)` must be synchronous (async renovate is unsupported)");
    }

    // Prefer native rejectedOpsSample if core populates it, falling back to wrapper-recorded sample
    const summaryWithOptional = ctx.getExecutionSummary() as ReturnType<RenoblockScriptContext["getExecutionSummary"]> & {
      readonly rejectedOpsSample?: readonly RejectedOpDetail[];
    };
    const nativeRejected = Array.isArray(summaryWithOptional.rejectedOpsSample)
      ? summaryWithOptional.rejectedOpsSample
      : undefined;
    const rejectedOpsSample =
      nativeRejected && nativeRejected.length > 0 ? nativeRejected.slice(0, MAX_REJECTED_OPS_SAMPLE) : recordedRejectedOps;

    const output: WorkerExecutionOutput = {
      ok: true,
      scriptMs: Math.round((performance.now() - t0) * 10) / 10,
      groups: ctx.getGroups(),
      blockedOpsCount: ctx.blockedOpsCount,
      preSkippedCount: Math.max(ctx.preSkippedCount, ctx.blockedOpsCount),
      blockedByLockCount: ctx.blockedByLockCount,
      blockedByPolicyCount: ctx.blockedByPolicyCount,
      invalidBlockStateCount: ctx.invalidBlockStateCount,
      rejectedOpsSample,
      expandWarnings: [...ctx.expandWarnings],
      expandedBounds: ctx.getBounds(),
      lastLightDiag: ctx.lastLightDiag,
      logs,
    };
    fs.writeFileSync(resultPath, v8.serialize(output));
  } catch (err) {
    const message = err instanceof Error ? err.stack ?? err.message : String(err);
    const output: WorkerExecutionOutput = {
      ok: false,
      error: message,
      scriptMs: Math.round((performance.now() - t0) * 10) / 10,
      groups: [],
      blockedOpsCount: 0,
      preSkippedCount: 0,
      blockedByLockCount: 0,
      blockedByPolicyCount: 0,
      invalidBlockStateCount: 0,
      rejectedOpsSample: [],
      expandWarnings: [],
      logs,
    };
    fs.writeFileSync(resultPath, v8.serialize(output));
    process.exitCode = 1;
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }
}

const IS_MAIN =
  Boolean(process.argv[1]) &&
  normalizeEntryPath(process.argv[1]!) === normalizeEntryPath(fileURLToPath(import.meta.url));
if (IS_MAIN) {
  void main();
}
