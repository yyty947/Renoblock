import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { makeBlockState, VoxelPresence, type CanonicalVoxelIR } from "@renoblock/contracts";
import { loadMc12111Snapshot, readLitematic, writeLitematic } from "@renoblock/io";
import {
  auditSurvival,
  collectBaseDefectFingerprints,
  computeDeliveryBom,
  computePaletteMetrics,
  createBaseAnalysisSnapshot,
  materialize,
  RenoblockScriptContext,
  trialRevertGroup,
} from "@renoblock/core";

function computeMaterialDeltaTop(
  baseIr: CanonicalVoxelIR,
  editedIr: CanonicalVoxelIR,
  topN = 10,
): {
  readonly added: readonly { readonly blockId: string; readonly count: number }[];
  readonly removed: readonly { readonly blockId: string; readonly count: number }[];
} {
  const countMap = (ir: CanonicalVoxelIR): Map<string, number> => {
    const m = new Map<string, number>();
    for (let i = 0; i < ir.presence.length; i++) {
      if (ir.presence[i] !== VoxelPresence.BLOCK) continue;
      const bid = ir.palette[ir.paletteIndices[i]!]!.blockId;
      if (bid === "minecraft:air" || bid === "minecraft:cave_air" || bid === "minecraft:void_air") continue;
      m.set(bid, (m.get(bid) ?? 0) + 1);
    }
    return m;
  };
  const before = countMap(baseIr);
  const after = countMap(editedIr);
  const keys = new Set([...before.keys(), ...after.keys()]);
  const added: Array<{ blockId: string; count: number }> = [];
  const removed: Array<{ blockId: string; count: number }> = [];
  for (const k of keys) {
    const d = (after.get(k) ?? 0) - (before.get(k) ?? 0);
    if (d > 0) added.push({ blockId: k, count: d });
    else if (d < 0) removed.push({ blockId: k, count: -d });
  }
  added.sort((a, b) => b.count - a.count || a.blockId.localeCompare(b.blockId));
  removed.sort((a, b) => b.count - a.count || a.blockId.localeCompare(b.blockId));
  return { added: added.slice(0, topN), removed: removed.slice(0, topN) };
}

async function main() {
  const [basePath, scriptPath, outLitematicPath, outJsonPath, profileRaw, seedRaw] = process.argv.slice(2);
  if (!basePath || !scriptPath || !outLitematicPath || !outJsonPath) {
    throw new Error("Usage: sandbox-worker <base.litematic> <script.mjs> <out.litematic> <out.json> <profile> <seed>");
  }
  const profile = profileRaw === "creative_landmark" ? "creative_landmark" : "survival_base";
  const seed = Number(seedRaw ?? 42);

  try {
    const mcSnap = loadMc12111Snapshot();
    const baseIr = await readLitematic(new Uint8Array(fs.readFileSync(basePath)), { requireSupportedDataVersion: true });
    const baseDefects = collectBaseDefectFingerprints(baseIr, mcSnap);
    const { snapshot, lockResult } = createBaseAnalysisSnapshot(baseIr, {
      buildProfile: profile,
      baseDefectFingerprints: baseDefects,
      snapshot: mcSnap,
    });

    const ctx = new RenoblockScriptContext(baseIr, snapshot, seed, mcSnap, lockResult);
    const mod = await import(`${pathToFileURL(path.resolve(scriptPath)).href}?t=${Date.now()}`);
    const fn = mod.default ?? mod.renovate;
    if (typeof fn !== "function") {
      throw new Error("Script must export a default function or named `renovate(ctx, { makeBlockState })` function.");
    }
    await fn(ctx, { makeBlockState });

    const groups = ctx.getGroups();
    const mat = materialize(snapshot, baseIr, groups, undefined, lockResult, mcSnap);
    const audit = auditSurvival(baseIr, mat.ir, snapshot, mat.editedIndices, mcSnap, { baseOffset: mat.baseOffset });
    const bom = computeDeliveryBom(baseIr, mat.ir, snapshot.palettePolicy.recycleFirst, mat.baseOffset);
    const paletteMetrics = computePaletteMetrics(baseIr, mat.ir, mat.baseOffset);
    const materialDeltaTop = computeMaterialDeltaTop(baseIr, mat.ir, 10);
    const maxRevertGroups = 24;
    const trialRevertChecks = groups
      .slice(0, maxRevertGroups)
      .map((g) => trialRevertGroup(snapshot, baseIr, groups, g.groupId, lockResult, mcSnap));
    const trialRevertSkippedGroups = Math.max(0, groups.length - maxRevertGroups);

    fs.mkdirSync(path.dirname(outLitematicPath), { recursive: true });
    fs.writeFileSync(outLitematicPath, await writeLitematic(mat.ir));

    const payload = {
      ok: true,
      finalSize: mat.ir.size,
      baseOffset: mat.baseOffset,
      editedVoxels: mat.editedIndices.size,
      blockedOpsCount: ctx.blockedOpsCount,
      ...(ctx.expandWarnings.length > 0 ? { expandWarnings: ctx.expandWarnings } : {}),
      ...(ctx.lastLightDiag.placed > 0 || ctx.lastLightDiag.darkSpotsFound > 0 ? { lastLightDiag: ctx.lastLightDiag } : {}),
      materialDeltaTop,
      groups: groups.map((g) => ({ groupId: g.groupId, ops: g.ops.length })),
      audit,
      bom,
      paletteMetrics,
      trialRevertChecks,
      ...(trialRevertSkippedGroups > 0 ? { trialRevertSkippedGroups } : {}),
      outputLitematicPath: outLitematicPath,
    };
    fs.mkdirSync(path.dirname(outJsonPath), { recursive: true });
    fs.writeFileSync(outJsonPath, JSON.stringify(payload, null, 2));
  } catch (err) {
    const stackLines = err instanceof Error && err.stack ? err.stack.split(/\r?\n/).slice(0, 4).join("\n") : "";
    const payload = {
      ok: false,
      error: stackLines || (err instanceof Error ? `${err.name}: ${err.message}` : String(err)),
    };
    fs.mkdirSync(path.dirname(outJsonPath), { recursive: true });
    fs.writeFileSync(outJsonPath, JSON.stringify(payload, null, 2));
    process.exitCode = 1;
  }
}

main();
