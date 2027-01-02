import test from "node:test";
import assert from "node:assert/strict";
import {
  makeBlockState,
  PermissionCode,
  voxelIndex,
  VoxelPresence,
  type CanonicalVoxelIR,
} from "@renoblock/contracts";
import { loadMc12111Snapshot } from "@renoblock/io";
import {
  auditSurvival,
  computeDeliveryBom,
  computeRemainingDeliveryBom,
  createBaseAnalysisSnapshot,
  RenoblockScriptContext,
} from "../index.js";

function makeBedrockTestIr(opts: {
  readonly bedrockBlockId?: string;
  readonly addFlatGrassAbove?: boolean;
}): CanonicalVoxelIR {
  const size = { x: 5, y: 5, z: 5 };
  const vol = size.x * size.y * size.z;
  const presence = new Uint8Array(vol).fill(VoxelPresence.AIR);
  const paletteIndices = new Uint16Array(vol);
  const palette = [
    makeBlockState("minecraft:air"),
    makeBlockState(opts.bedrockBlockId ?? "minecraft:bedrock"),
    makeBlockState("minecraft:dirt"),
    makeBlockState("minecraft:grass_block", { snowy: "false" }),
  ];

  for (let z = 0; z < 5; z++) {
    for (let x = 0; x < 5; x++) {
      const i1 = voxelIndex(x, 1, z, size);
      presence[i1] = VoxelPresence.BLOCK;
      paletteIndices[i1] = 1;
      if (opts.addFlatGrassAbove) {
        for (const y of [2, 3]) {
          const id = voxelIndex(x, y, z, size);
          presence[id] = VoxelPresence.BLOCK;
          paletteIndices[id] = 2;
        }
        const ig = voxelIndex(x, 4, z, size);
        presence[ig] = VoxelPresence.BLOCK;
        paletteIndices[ig] = 3;
      }
    }
  }

  return {
    edition: "java",
    dataVersion: 4671,
    versionId: "1.21.11",
    size,
    presence,
    palette,
    paletteIndices,
    originalFrame: {
      format: "litematic",
      sourceDataVersion: 4671,
      litematicVersion: 7,
      litematicSubVersion: 1,
      regionName: "t10_bedrock_fixture",
      originalPosition: { x: 0, y: -1, z: 0 },
      originalSignedSize: { ...size },
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    sidecar: {
      blockEntities: [],
      entities: [],
      pendingBlockTicks: [],
      pendingFluidTicks: [],
    },
  };
}

test("T10 (P0-10): survival mode blocks demolishing or replacing bedrock across locks, script-ctx, audit, and recycle BOM", () => {
  const snap = loadMc12111Snapshot();

  // 1. Survival single-layer bedrock + classic upgraded flat world: bedrock is RED, dirt/grass above are GREEN
  for (const addFlatGrassAbove of [false, true]) {
    const baseIr = makeBedrockTestIr({ addFlatGrassAbove });
    const { snapshot: baseSnap, lockResult } = createBaseAnalysisSnapshot(baseIr, {
      buildProfile: "survival_base",
      snapshot: snap,
    });
    const ctxClear = new RenoblockScriptContext(baseIr, baseSnap, 42, snap, lockResult);
    const lockCenter = ctxClear.lockAt(2, 1, 2);
    assert.equal(lockCenter.code, PermissionCode.RED);
    assert.equal(lockCenter.reason, "survival_unbreakable_bedrock");

    if (addFlatGrassAbove) {
      assert.equal(ctxClear.lockAt(2, 2, 2).code, PermissionCode.GREEN);
      assert.equal(ctxClear.lockAt(2, 4, 2).code, PermissionCode.GREEN);
    }

    // Script ctx.clear & ctx.set(deepslate) must both be rejected cleanly with 0 net changes
    ctxClear.inGroup("dig_tunnel", () => {
      assert.equal(ctxClear.clear(2, 1, 2), false);
    });
    assert.equal(ctxClear.compile(lockResult).editedIndices.size, 0);

    const ctxSwap = new RenoblockScriptContext(baseIr, baseSnap, 42, snap, lockResult);
    ctxSwap.inGroup("dig_tunnel", () => {
      assert.equal(ctxSwap.set(2, 1, 2, "minecraft:deepslate"), false);
    });
    assert.equal(ctxSwap.compile(lockResult).editedIndices.size, 0);
  }

  // 2. Direct external-patch / bypass check: auditSurvival MUST reject survival bedrock demolition/replacement
  //    EVEN IF excludeSurvivalUnobtainable is toggled off AND even if editedIndices is empty!
  const baseIr = makeBedrockTestIr({ addFlatGrassAbove: false });
  const { snapshot: baseSnapFilterOff } = createBaseAnalysisSnapshot(baseIr, {
    buildProfile: "survival_base",
    snapshot: snap,
    palettePolicy: {
      excludeSurvivalUnobtainable: false,
      softPenalizeExpensive: false,
      recycleFirst: true,
      excludedBlockIds: [],
      preferredBlockIds: [],
    },
  });

  // Untouched bedrock -> passes with 0 errors
  const untouchedReport = auditSurvival(baseIr, baseIr, baseSnapFilterOff, new Set(), snap);
  assert.equal(untouchedReport.offline_checks.passed, true);

  // Cleared bedrock -> MUST fail with SURVIVAL_UNBREAKABLE_DEMOLITION
  const clearedIr: CanonicalVoxelIR = {
    ...baseIr,
    presence: new Uint8Array(baseIr.presence),
    paletteIndices: new Uint16Array(baseIr.paletteIndices),
    palette: [...baseIr.palette],
  };
  const centerIdx = voxelIndex(2, 1, 2, baseIr.size);
  clearedIr.presence[centerIdx] = VoxelPresence.AIR;
  clearedIr.paletteIndices[centerIdx] = 0;

  const clearedReport = auditSurvival(baseIr, clearedIr, baseSnapFilterOff, new Set(), snap);
  assert.equal(clearedReport.offline_checks.passed, false);
  assert.ok(
    clearedReport.offline_checks.new_regressions.some(
      (f) => f.ruleId === "SURVIVAL_UNBREAKABLE_DEMOLITION" && f.pos.x === 2 && f.pos.y === 1 && f.pos.z === 2,
    ),
    `Expected SURVIVAL_UNBREAKABLE_DEMOLITION at (2,1,2), got: ${JSON.stringify(clearedReport.offline_checks.new_regressions)}`,
  );

  // Replaced bedrock with deepslate -> MUST also fail with SURVIVAL_UNBREAKABLE_DEMOLITION
  const replacedIr: CanonicalVoxelIR = {
    ...baseIr,
    presence: new Uint8Array(baseIr.presence),
    paletteIndices: new Uint16Array(baseIr.paletteIndices),
    palette: [...baseIr.palette, makeBlockState("minecraft:deepslate")],
  };
  replacedIr.paletteIndices[centerIdx] = replacedIr.palette.length - 1;
  const replacedReport = auditSurvival(baseIr, replacedIr, baseSnapFilterOff, new Set([centerIdx]), snap);
  assert.equal(replacedReport.offline_checks.passed, false);
  assert.ok(
    replacedReport.offline_checks.new_regressions.some((f) => f.ruleId === "SURVIVAL_UNBREAKABLE_DEMOLITION"),
  );

  // 3. Already-retrofitted deepslate at Y=0 is editable normally under survival
  const deepslateBase = makeBedrockTestIr({ bedrockBlockId: "minecraft:deepslate" });
  const { snapshot: dsSnap, lockResult: dsLock } = createBaseAnalysisSnapshot(deepslateBase, {
    buildProfile: "survival_base",
    snapshot: snap,
  });
  const dsCtx = new RenoblockScriptContext(deepslateBase, dsSnap, 42, snap, dsLock);
  assert.equal(dsCtx.lockAt(2, 1, 2).code, PermissionCode.GREEN);
  dsCtx.inGroup("floor", () => {
    assert.equal(dsCtx.set(2, 1, 2, "minecraft:stone_bricks"), true);
  });
  const dsMat = dsCtx.compile(dsLock);
  assert.equal(dsMat.editedIndices.size, 1);
  assert.equal(auditSurvival(deepslateBase, dsMat.ir, dsSnap, dsMat.editedIndices, snap).offline_checks.passed, true);

  // 4. Creative mode allows editing bedrock when not protected by player RED rules
  const { snapshot: creativeSnap } = createBaseAnalysisSnapshot(baseIr, {
    buildProfile: "creative_landmark",
    snapshot: snap,
  });
  const creativeCtx = new RenoblockScriptContext(baseIr, creativeSnap, 42, snap); // omit lockResult to verify buildProfile propagation!
  assert.equal(creativeCtx.lockAt(2, 1, 2).code, PermissionCode.GREEN);
  creativeCtx.inGroup("creative_cut", () => {
    assert.equal(creativeCtx.set(2, 1, 2, "minecraft:deepslate"), true);
  });
  const creativeMat = creativeCtx.compile(); // omit lockResult to verify compile() propagates buildProfile!
  assert.equal(creativeMat.editedIndices.size, 1);
  assert.equal(
    auditSurvival(baseIr, creativeMat.ir, creativeSnap, creativeMat.editedIndices, snap).offline_checks.passed,
    true,
  );

  // 5. Demolished bedrock MUST NEVER be credited as recycled material in BOM!
  const placedBedrockIr: CanonicalVoxelIR = {
    ...clearedIr,
    presence: new Uint8Array(clearedIr.presence),
    paletteIndices: new Uint16Array(clearedIr.paletteIndices),
    palette: [...clearedIr.palette],
  };
  const placeIdx = voxelIndex(2, 2, 2, baseIr.size);
  placedBedrockIr.presence[placeIdx] = VoxelPresence.BLOCK;
  placedBedrockIr.paletteIndices[placeIdx] = 1; // bedrock
  const bom = computeDeliveryBom(baseIr, placedBedrockIr, true);
  assert.equal(bom.recycleSavingsCount, 0, "Bedrock demolition must never grant recycle savings");
  const remBom = computeRemainingDeliveryBom(baseIr, placedBedrockIr, true);
  assert.equal(remBom.recycleSavingsCount, 0, "Remaining BOM must never recycle bedrock");
});
