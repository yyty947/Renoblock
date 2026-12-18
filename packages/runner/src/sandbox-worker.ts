import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { makeBlockState } from "@renoblock/contracts";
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

async function main() {
  const [basePath, scriptPath, outLitematicPath, outJsonPath, profileRaw, seedRaw] = process.argv.slice(2);
  if (!basePath || !scriptPath || !outLitematicPath || !outJsonPath) {
    throw new Error("Usage: sandbox-worker <base.litematic> <script.mjs> <out.litematic> <out.json> <profile> <seed>");
  }
  const profile = profileRaw === "creative_landmark" ? "creative_landmark" : "survival_base";
  const seed = Number(seedRaw ?? 42);

  try {
    const mcSnap = loadMc12111Snapshot();
    const baseIr = await readLitematic(new Uint8Array(fs.readFileSync(basePath)));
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
    const trialRevertChecks = groups
      .slice(0, 6)
      .map((g) => trialRevertGroup(snapshot, baseIr, groups, g.groupId, lockResult, mcSnap));

    fs.mkdirSync(path.dirname(outLitematicPath), { recursive: true });
    fs.writeFileSync(outLitematicPath, await writeLitematic(mat.ir));

    const payload = {
      ok: true,
      finalSize: mat.ir.size,
      baseOffset: mat.baseOffset,
      editedVoxels: mat.editedIndices.size,
      groups: groups.map((g) => ({ groupId: g.groupId, ops: g.ops.length })),
      audit,
      bom,
      paletteMetrics,
      trialRevertChecks,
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
