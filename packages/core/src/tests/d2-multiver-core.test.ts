import assert from "node:assert/strict";
import test from "node:test";
import {
  makeBlockState,
  PermissionCode,
  voxelIndex,
  VoxelPresence,
  type BlockStateSpec,
  type CanonicalVoxelIR,
  type CompactPatchOp,
  type GroupedPatchArtifact,
  type IntentPatchGroup,
  type Size3,
  type Vec3,
} from "@renoblock/contracts";
import {
  getBlockPhysics,
  isValidBlockState,
  loadVersionSnapshot,
  MC_26_2_DATA_VERSION,
  SUPPORTED_RENOVATION_DATA_VERSION,
} from "@renoblock/io";
import {
  auditSurvival,
  collectBaseDefectFingerprints,
  computeBlockLight3D,
  computeDeliveryBom,
  computeRemainingDeliveryBom,
  computeSkyColumnLight,
  computeSpawnableDarkSpots,
} from "../audit.js";
import { extractExemplarTransferTriple, planExemplarTransfer } from "../exemplar.js";
import { settleIndirectConnections } from "../indirect-impact.js";
import { reconcileConstructionLedger } from "../ledger.js";
import {
  canReskinLockedVoxel,
  computeSiteIdentityDigest,
  computeTopologicalPermissionMask,
  createBaseAnalysisSnapshot,
  isInertSolidConductor,
  isMovableInertSolidConductor,
} from "../locks.js";
import {
  convertScriptResultToGroupedPatch,
  materialize,
  materializeGroupedPatch,
  RenoblockScriptContext,
  trialRevertGroup,
  trialRevertGroupedPatch,
} from "../script-ctx.js";
import { extractHardFactSkeleton } from "../skeleton.js";

const DV_12111 = SUPPORTED_RENOVATION_DATA_VERSION; // 4671
const DV_262 = MC_26_2_DATA_VERSION; // 4903
const DV_LEGACY_1201 = 3465;

function discoverReal262OnlyBlocks() {
  const snap12111 = loadVersionSnapshot(DV_12111);
  const snap262 = loadVersionSnapshot(DV_262);

  const onlyIn262 = Object.keys(snap262.blocks)
    .filter((id) => !(id in snap12111.blocks))
    .sort();

  assert.ok(onlyIn262.length > 0, "Expected authentic Java 26.2 snapshot to contain blocks absent from 1.21.11");

  const solidFullCube = onlyIn262.find((id) => {
    const entry = snap262.blocks[id]!;
    if (Object.keys(entry.properties).length > 0) return false;
    if (id.endsWith("_slab") || id.endsWith("_stairs") || id.endsWith("_wall")) return false;
    const phys = getBlockPhysics(snap262, makeBlockState(id));
    return (
      phys.survivalClass === "A_NORMAL" &&
      phys.occludes &&
      phys.lightBlock === 15 &&
      phys.isRedstoneConductor &&
      phys.isValidSpawn &&
      phys.isFaceSturdyUp &&
      phys.isFaceSturdyDown &&
      phys.isFaceSturdySide &&
      !phys.isAir &&
      !phys.isFluid
    );
  });

  const bricksBlock = onlyIn262.find((id) => {
    if (!id.endsWith("_bricks")) return false;
    const phys = getBlockPhysics(snap262, makeBlockState(id));
    return phys.survivalClass === "A_NORMAL" && phys.occludes && phys.isValidSpawn;
  });

  const wallBlock = onlyIn262.find((id) => {
    if (!id.endsWith("_wall")) return false;
    const phys = getBlockPhysics(snap262, makeBlockState(id));
    return phys.survivalClass === "A_NORMAL";
  });

  const stairsBlock = onlyIn262.find((id) => {
    if (!id.endsWith("_stairs")) return false;
    const phys = getBlockPhysics(snap262, makeBlockState(id));
    return phys.survivalClass === "A_NORMAL";
  });

  const transparentBlock = onlyIn262.find((id) => {
    const entry = snap262.blocks[id]!;
    if (Object.keys(entry.properties).length > 0) return false;
    const phys = getBlockPhysics(snap262, makeBlockState(id));
    return (
      phys.survivalClass === "A_NORMAL" &&
      !phys.occludes &&
      phys.lightBlock === 0 &&
      !phys.isRedstoneConductor &&
      !phys.isFaceSturdySide &&
      !phys.isFluid
    );
  });

  assert.ok(solidFullCube, "Expected at least one 26.2-only solid full-cube A_NORMAL block");
  assert.ok(bricksBlock, "Expected at least one 26.2-only *_bricks A_NORMAL block");
  assert.ok(wallBlock, "Expected at least one 26.2-only *_wall A_NORMAL block");
  assert.ok(stairsBlock, "Expected at least one 26.2-only *_stairs A_NORMAL block");
  assert.ok(transparentBlock, "Expected at least one 26.2-only transparent non-conductor A_NORMAL block");

  return {
    snap12111,
    snap262,
    onlyIn262,
    solidFullCube,
    bricksBlock,
    wallBlock,
    stairsBlock,
    transparentBlock,
  };
}

function makeIr(
  size: Size3,
  dataVersion: number,
  opts: { readonly origin?: Vec3; readonly versionId?: string } = {},
) {
  const origin = opts.origin ?? { x: 0, y: 64, z: 0 };
  const versionId =
    opts.versionId ?? (dataVersion === DV_12111 ? "1.21.11" : dataVersion === DV_262 ? "26.2" : `dv-${dataVersion}`);
  const vol = size.x * size.y * size.z;
  const palette: BlockStateSpec[] = [makeBlockState("minecraft:air")];
  const pMap = new Map<string, number>([["minecraft:air", 0]]);
  const presence = new Uint8Array(vol).fill(VoxelPresence.AIR);
  const paletteIndices = new Uint16Array(vol);

  const set = (x: number, y: number, z: number, id: string, props: Record<string, string> = {}) => {
    const fullId = id.includes(":") ? id : `minecraft:${id}`;
    const spec = makeBlockState(fullId, props);
    let pIdx = pMap.get(spec.stateStr);
    if (pIdx === undefined) {
      pIdx = palette.length;
      palette.push(spec);
      pMap.set(spec.stateStr, pIdx);
    }
    const i = voxelIndex(x, y, z, size);
    presence[i] = fullId === "minecraft:air" ? VoxelPresence.AIR : VoxelPresence.BLOCK;
    paletteIndices[i] = pIdx;
  };

  const get = (x: number, y: number, z: number): BlockStateSpec | null => {
    const i = voxelIndex(x, y, z, size);
    if (presence[i] !== VoxelPresence.BLOCK) return null;
    return palette[paletteIndices[i]!]!;
  };

  const ir: CanonicalVoxelIR = {
    edition: "java",
    versionId,
    dataVersion,
    size,
    palette,
    presence,
    paletteIndices,
    originalFrame: {
      format: "litematic",
      sourceDataVersion: dataVersion,
      litematicVersion: 7,
      litematicSubVersion: 1,
      regionName: `D2MultiVer_${dataVersion}`,
      originalPosition: { ...origin },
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

  return { ir, set, get };
}

function buildSmallHouse(dataVersion: number, origin: Vec3 = { x: 10, y: 64, z: 20 }) {
  // 9x6x9 grounded, well-lit survival house with doorway on south wall (z=7, x=4, y=1..2)
  const size: Size3 = { x: 9, y: 6, z: 9 };
  const built = makeIr(size, dataVersion, { origin });
  const { set } = built;

  // Ground floor at y=0
  for (let z = 0; z < size.z; z++) {
    for (let x = 0; x < size.x; x++) {
      set(x, 0, z, "minecraft:stone");
    }
  }
  // Walls at x=1..7, z=1..7, y=1..3
  for (let y = 1; y <= 3; y++) {
    for (let x = 1; x <= 7; x++) {
      set(x, y, 1, "minecraft:oak_planks");
      set(x, y, 7, "minecraft:oak_planks");
    }
    for (let z = 2; z <= 6; z++) {
      set(1, y, z, "minecraft:oak_planks");
      set(7, y, z, "minecraft:oak_planks");
    }
  }
  // Flat roof at y=4
  for (let z = 1; z <= 7; z++) {
    for (let x = 1; x <= 7; x++) {
      set(x, 4, z, "minecraft:stone_bricks");
    }
  }
  // Doorway on south wall (x=4, z=7, y=1..2)
  set(4, 1, 7, "minecraft:oak_door", { facing: "north", half: "lower", hinge: "left", open: "false", powered: "false" });
  set(4, 2, 7, "minecraft:oak_door", { facing: "north", half: "upper", hinge: "left", open: "false", powered: "false" });

  // Interior + exterior torches so base and renovated floors are spawn-proof
  set(4, 1, 4, "minecraft:torch");
  set(0, 1, 0, "minecraft:torch");
  set(8, 1, 0, "minecraft:torch");
  set(0, 1, 8, "minecraft:torch");
  set(8, 1, 8, "minecraft:torch");

  return built;
}

function cloneIr(ir: CanonicalVoxelIR): CanonicalVoxelIR {
  return {
    ...ir,
    size: { ...ir.size },
    palette: ir.palette.map((p) => ({ ...p, properties: { ...p.properties } })),
    presence: new Uint8Array(ir.presence),
    paletteIndices: new Uint16Array(ir.paletteIndices),
    originalFrame: {
      ...ir.originalFrame,
      originalPosition: { ...ir.originalFrame.originalPosition },
      originalSignedSize: { ...ir.originalFrame.originalSignedSize },
      negativeShift: { ...ir.originalFrame.negativeShift },
    },
    sidecar: {
      blockEntities: [...ir.sidecar.blockEntities],
      entities: [...ir.sidecar.entities],
      pendingBlockTicks: [...ir.sidecar.pendingBlockTicks],
      pendingFluidTicks: [...ir.sidecar.pendingFluidTicks],
    },
  };
}

test("D2 Multi-Version · 1.21.11 (dv=4671) rejects 26.2-only blocks across script-ctx, materialize, and materializeGroupedPatch", () => {
  const { snap12111, snap262, solidFullCube, bricksBlock, wallBlock, stairsBlock } = discoverReal262OnlyBlocks();

  assert.equal(isValidBlockState(snap262, makeBlockState(solidFullCube)), true);
  assert.equal(isValidBlockState(snap12111, makeBlockState(solidFullCube)), false);

  const { ir: baseIr12111 } = buildSmallHouse(DV_12111);
  // Omit snapshot everywhere: core MUST auto-resolve 1.21.11 from baseIr12111.dataVersion
  const { snapshot: baseSnap12111, lockResult: locks12111 } = createBaseAnalysisSnapshot(baseIr12111);
  assert.equal(baseSnap12111.versionPair.targetDataVersion, DV_12111);
  assert.equal(baseSnap12111.availablePaletteByRole.wall?.includes(bricksBlock), false);
  assert.equal(baseSnap12111.availablePaletteByRole.roof?.includes(stairsBlock), false);
  assert.equal(baseSnap12111.availablePaletteByRole.trim?.includes(wallBlock), false);

  // 1. RenoblockScriptContext without mcSnapshot rejects 26.2-only block as invalid_block_state
  const ctx = new RenoblockScriptContext(baseIr12111, baseSnap12111, 42, undefined, locks12111);
  ctx.inGroup("try/262_block", () => {
    const ok = ctx.set(2, 1, 1, solidFullCube);
    assert.equal(ok, false, `1.21.11 script must reject 26.2-only block ${solidFullCube}`);
  });
  assert.equal(ctx.invalidBlockStateCount, 1);
  assert.equal(ctx.blockedOpsCount, 1);
  const rejected = ctx.getRejectedOps();
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0]!.reason, "invalid_block_state");

  // 2. Direct materialize() without mcSnapshot rejects 26.2-only block
  const rawGroups: IntentPatchGroup[] = [
    {
      groupId: "try/direct_262",
      order: 0,
      ops: [
        {
          pos: { x: 2, y: 1, z: 1 },
          presence: VoxelPresence.BLOCK,
          state: makeBlockState(solidFullCube),
          writePolicy: "green_replace",
        },
      ],
    },
  ];
  const mat = materialize(baseSnap12111, baseIr12111, rawGroups, undefined, locks12111);
  assert.equal(mat.invalidBlockStateCount, 1);
  assert.equal(mat.blockedOpsCount, 1);
  assert.equal(mat.editedIndices.size, 0);

  // 3. Direct materializeGroupedPatch() without snapshot rejects 26.2-only block as invalid_block_state
  const baseId12111 = computeSiteIdentityDigest(baseIr12111, "d2-test-12111");
  const patch = convertScriptResultToGroupedPatch({
    projectId: "proj-d2-12111",
    expectedRevision: 0,
    baseIr: baseIr12111,
    baseSiteIdentity: baseId12111,
    groups: rawGroups,
  });
  const patchMat = materializeGroupedPatch(baseIr12111, patch, locks12111, {
    baseSiteIdentity: baseId12111,
  });
  assert.equal(patchMat.invalidBlockStateCount, 1);
  assert.equal(patchMat.impact.invalidBlockStateCount, 1);
  assert.equal(patchMat.impact.allRequestedPromisesMet, false);
  assert.ok((patchMat.impact.rejectedOpsSample ?? []).some((r) => r.reason === "invalid_block_state"));
});

test("D2 Multi-Version · Java 26.2 (dv=4903) full core pipeline passes with authentic 26.2-only blocks without explicit snapshot", () => {
  const { solidFullCube, bricksBlock, wallBlock, stairsBlock, transparentBlock } = discoverReal262OnlyBlocks();

  const { ir: baseIr262 } = buildSmallHouse(DV_262);
  // Pre-seed base defect fingerprints WITHOUT passing snapshot
  const baseDefects = collectBaseDefectFingerprints(baseIr262);

  // 1. createBaseAnalysisSnapshot (no snapshot passed)
  const { snapshot: baseSnap262, lockResult: locks262 } = createBaseAnalysisSnapshot(baseIr262, {
    baseDefectFingerprints: baseDefects,
  });
  assert.equal(baseSnap262.versionPair.targetDataVersion, DV_262);
  assert.equal(baseSnap262.versionPair.versionId, "26.2");
  assert.ok(
    baseSnap262.availablePaletteByRole.wall?.includes(bricksBlock),
    `26.2 availablePaletteByRole.wall should include ${bricksBlock}`,
  );
  assert.ok(
    baseSnap262.availablePaletteByRole.roof?.includes(stairsBlock),
    `26.2 availablePaletteByRole.roof should include ${stairsBlock}`,
  );
  assert.ok(
    baseSnap262.availablePaletteByRole.trim?.includes(wallBlock),
    `26.2 availablePaletteByRole.trim should include ${wallBlock}`,
  );

  // 2. computeTopologicalPermissionMask (no snapshot passed)
  const standaloneLocks262 = computeTopologicalPermissionMask(baseIr262);
  assert.equal(standaloneLocks262.permissionMask.length, locks262.permissionMask.length);

  // 3. extractHardFactSkeleton (no snapshot passed)
  const skeleton262 = extractHardFactSkeleton(baseIr262);
  assert.equal(skeleton262.dataVersion, DV_262);
  assert.ok(skeleton262.clusters.length >= 1, "Expected 26.2 house to cluster cleanly in skeleton");

  // 4. RenoblockScriptContext (no mcSnapshot passed) places multiple authentic 26.2-only blocks across 2 groups
  const ctx = new RenoblockScriptContext(baseIr262, baseSnap262, 42, undefined, locks262);
  ctx.inGroup("facade/262_masonry", () => {
    // Replace north wall sections at z=1 with 26.2-only solidFullCube & bricksBlock
    for (let x = 2; x <= 6; x++) {
      assert.equal(ctx.set(x, 1, 1, solidFullCube), true, `26.2 script should accept ${solidFullCube}`);
      assert.equal(ctx.set(x, 2, 1, bricksBlock), true, `26.2 script should accept ${bricksBlock}`);
    }
  });
  ctx.inGroup("trim/262_roof_accents", () => {
    // Add 26.2-only stairs & connected walls along the north roof edge (y=5)
    assert.equal(ctx.set(2, 5, 1, stairsBlock, { facing: "south", half: "bottom" }), true);
    assert.equal(ctx.set(3, 5, 1, wallBlock), true);
    assert.equal(ctx.set(4, 5, 1, wallBlock), true);
    assert.equal(ctx.set(5, 5, 1, transparentBlock), true);
  });

  assert.equal(ctx.invalidBlockStateCount, 0);
  assert.equal(ctx.blockedOpsCount, 0);
  assert.equal(ctx.getRejectedOps().length, 0);

  const groups = ctx.getGroups();
  assert.equal(groups.length, 2);

  // 5. materialize() (no mcSnapshot passed)
  const mat = materialize(baseSnap262, baseIr262, groups, undefined, locks262);
  assert.equal(mat.invalidBlockStateCount, 0);
  assert.equal(mat.blockedOpsCount, 0);
  assert.equal(mat.editedIndices.size, 14);
  const sampleIdx = voxelIndex(2, 1, 1, mat.ir.size);
  assert.equal(mat.ir.palette[mat.ir.paletteIndices[sampleIdx]!]!.blockId, solidFullCube);
  // Wall auto-connection settled cleanly between (3,5,1) and (4,5,1)
  const wall3Idx = voxelIndex(3, 5, 1, mat.ir.size);
  const wall3Spec = mat.ir.palette[mat.ir.paletteIndices[wall3Idx]!]!;
  assert.equal(wall3Spec.blockId, wallBlock);
  assert.equal(wall3Spec.properties.east, "low");

  // 6. convertScriptResultToGroupedPatch + materializeGroupedPatch() (no options.snapshot passed)
  const baseIdentity262 = computeSiteIdentityDigest(baseIr262, "d2-test-262-house");
  const groupedPatch = convertScriptResultToGroupedPatch({
    projectId: "proj-d2-262",
    expectedRevision: 0,
    baseIr: baseIr262,
    baseSiteIdentity: baseIdentity262,
    groups,
  });
  const patchMat = materializeGroupedPatch(baseIr262, groupedPatch, locks262, {
    baseSiteIdentity: baseIdentity262,
  });
  assert.equal(patchMat.invalidBlockStateCount, 0);
  assert.equal(patchMat.blockedOpsCount, 0);
  assert.equal(patchMat.impact.allRequestedPromisesMet, true);
  assert.equal(patchMat.impact.pausedRiskBranches.length, 0);

  // 7. auditSurvival() (no snapshot passed)
  const auditReport = auditSurvival(baseIr262, patchMat.ir, baseSnap262, patchMat.editedIndices);
  assert.equal(
    auditReport.offline_checks.passed,
    true,
    `Expected 26.2 auditSurvival to pass, got regressions: ${JSON.stringify(auditReport.offline_checks.new_regressions)}`,
  );
  assert.equal(auditReport.offline_checks.new_regressions.length, 0);

  // 8. trialRevertGroup() & trialRevertGroupedPatch() (no mcSnapshot passed)
  const revIntent = trialRevertGroup(baseSnap262, baseIr262, groups, "trim/262_roof_accents", locks262);
  assert.equal(revIntent.canRevertIndependently, true);
  assert.equal(revIntent.remainingPromisesMet, true);
  assert.equal(revIntent.newRegressions.length, 0);

  const revPatch = trialRevertGroupedPatch(
    baseSnap262,
    baseIr262,
    groupedPatch,
    "trim/262_roof_accents",
    locks262,
    undefined,
    patchMat,
    { baseSiteIdentity: baseIdentity262 },
  );
  assert.equal(revPatch.canRevertIndependently, true);
  assert.equal(revPatch.remainingPromisesMet, true);
  assert.equal(revPatch.newRegressions.length, 0);

  // 9. computeDeliveryBom() & computeRemainingDeliveryBom()
  const totalBom = computeDeliveryBom(baseIr262, patchMat.ir);
  const solidTotalEntry = totalBom.netPlace.find((e) => e.blockId === solidFullCube);
  const bricksTotalEntry = totalBom.netPlace.find((e) => e.blockId === bricksBlock);
  assert.equal(solidTotalEntry?.count, 5);
  assert.equal(bricksTotalEntry?.count, 5);

  // Simulate player having built ONLY the first group ("facade/262_masonry") on their live 26.2 site
  const partialMat = materializeGroupedPatch(baseIr262, groupedPatch, locks262, {
    baseSiteIdentity: baseIdentity262,
    enabledGroupIds: new Set(["facade/262_masonry"]),
  });
  const livePartialIr: CanonicalVoxelIR = {
    ...cloneIr(baseIr262),
    palette: partialMat.ir.palette,
    presence: partialMat.ir.presence,
    paletteIndices: partialMat.ir.paletteIndices,
  };

  const remainingBom = computeRemainingDeliveryBom(livePartialIr, patchMat.ir);
  assert.equal(remainingBom.netPlace.find((e) => e.blockId === solidFullCube), undefined);
  assert.equal(remainingBom.netPlace.find((e) => e.blockId === bricksBlock), undefined);
  assert.equal(remainingBom.netPlace.find((e) => e.blockId === wallBlock)?.count, 2);
  assert.equal(remainingBom.netPlace.find((e) => e.blockId === stairsBlock)?.count, 1);

  // 10. reconcileConstructionLedger() (no snapshot passed)
  const ledger = reconcileConstructionLedger({
    lastConfirmedBaseIr: baseIr262,
    previousPatch: groupedPatch,
    lastMaterializedIr: patchMat.ir,
    currentLiveSiteIr: livePartialIr,
    baseSourceFileSha256: baseIdentity262.sourceFileSha256,
  });
  assert.equal(ledger.frameAligned, true);
  assert.equal(ledger.summary.builtAsPlannedCount, 10);
  assert.equal(ledger.summary.unbuiltPendingCount, 4);
  assert.equal(ledger.summary.hasBlockingConflicts, false);
  assert.equal(ledger.summary.canAutoContinue, true);
  assert.equal(ledger.groupProgress["facade/262_masonry"]?.completionRatio, 1);
  assert.equal(ledger.groupProgress["trim/262_roof_accents"]?.completionRatio, 0);

  // 11. extractExemplarTransferTriple() + planExemplarTransfer() (no snapshot passed)
  const triple = extractExemplarTransferTriple({
    exemplarId: "d2-262-north-wall",
    projectId: "proj-d2-262",
    beforeIr: baseIr262,
    afterIr: patchMat.ir,
    targetSelectionBounds: {
      min: { x: 2, y: 1, z: 1 },
      max: { x: 6, y: 2, z: 1 },
    },
    keepNotes: ["Keep doorway clear"],
    changeNotes: ["Upgrade north wall to 26.2 masonry"],
    avoidNotes: [],
  });

  const { ir: targetIr262 } = buildSmallHouse(DV_262, { x: 50, y: 64, z: 80 });
  const targetLocks262 = computeTopologicalPermissionMask(targetIr262);
  const transferPlan = planExemplarTransfer({
    targetIr: targetIr262,
    targetLocks: targetLocks262,
    triple,
    targetAnchor: { x: 2, y: 1, z: 1 },
  });
  assert.equal(transferPlan.appliedOpCount, 10);
  assert.equal(transferPlan.skippedByExceptionCount, 0);
  assert.equal(transferPlan.hasCriticalExceptions, false);
  assert.ok(transferPlan.transferablePatch.palette.some((p) => p.blockId === solidFullCube));
  assert.ok(transferPlan.transferablePatch.palette.some((p) => p.blockId === bricksBlock));

  // Materialize the transferred 26.2 patch onto targetIr262 WITHOUT passing snapshot!
  const transferMat = materializeGroupedPatch(targetIr262, transferPlan.transferablePatch, targetLocks262);
  assert.equal(transferMat.impact.allRequestedPromisesMet, true);
  assert.equal(transferMat.invalidBlockStateCount, 0);
  assert.equal(
    transferMat.ir.palette[transferMat.ir.paletteIndices[voxelIndex(2, 1, 1, transferMat.ir.size)]!]!.blockId,
    solidFullCube,
  );
});

test("D2 Multi-Version · 26.2 physics accuracy proves audit/light/indirect-impact/locks resolve mc-26.2 (not UNKNOWN_MOD_PREDICATE)", () => {
  const { snap262, solidFullCube, wallBlock, transparentBlock } = discoverReal262OnlyBlocks();

  // Build a 5x5x5 26.2 room with a solid262 floor (isValidSpawn=true in 26.2, false in UNKNOWN_MOD_PREDICATE)
  // and a transparent262 block (lightBlock=0, occludes=false in 26.2; lightBlock=15, occludes=true in UNKNOWN_MOD_PREDICATE!)
  const { ir: lightIr262, set } = makeIr({ x: 5, y: 5, z: 5 }, DV_262);
  for (let z = 0; z < 5; z++) {
    for (let x = 0; x < 5; x++) {
      set(x, 0, z, solidFullCube);
    }
  }
  // Place transparent 26.2 block at (2, 3, 2) under open sky and between torch & neighbor
  set(2, 3, 2, transparentBlock);

  // 1. computeSkyColumnLight without snapshot: skylight MUST pass through transparentBlock (sky=15, NOT 0!)
  const sky262 = computeSkyColumnLight(lightIr262);
  assert.equal(
    sky262[voxelIndex(2, 1, 2, lightIr262.size)],
    15,
    `Skylight must pass through 26.2 transparent block ${transparentBlock} (expected 15, got 0 if 1.21.11 fallback was used)`,
  );

  // 2. computeSpawnableDarkSpots without snapshot: solidFullCube floor MUST register as spawnable (isValidSpawn=true!)
  const zeroLight = computeBlockLight3D(lightIr262);
  const darkSpots = computeSpawnableDarkSpots(lightIr262, zeroLight, sky262);
  assert.ok(
    darkSpots.count > 0,
    `Expected spawnable dark spots on 26.2 floor ${solidFullCube} (UNKNOWN_MOD_PREDICATE would report isValidSpawn=false!)`,
  );

  // 3. computeBlockLight3D without snapshot: torch light at (1, 3, 2) MUST pass through transparentBlock at (2, 3, 2) to (3, 3, 2)
  set(1, 3, 2, "minecraft:torch");
  const blockLight262 = computeBlockLight3D(lightIr262);
  assert.ok(
    blockLight262[voxelIndex(3, 3, 2, lightIr262.size)]! > 0,
    `Block light must pass through 26.2 transparent block ${transparentBlock}`,
  );

  // 4. settleIndirectConnections without snapshot: wall262 next to transparentBlock must NOT connect to it!
  const { ir: wallBase, set: setBase } = makeIr({ x: 5, y: 3, z: 5 }, DV_262);
  for (let z = 0; z < 5; z++) for (let x = 0; x < 5; x++) setBase(x, 0, z, "minecraft:stone");
  setBase(2, 1, 2, wallBlock, { north: "none", south: "none", east: "none", west: "none", up: "true", waterlogged: "false" });

  const transSpec = makeBlockState(transparentBlock);
  const nextPalette = [...wallBase.palette, transSpec];
  const transPalIdx = nextPalette.length - 1;
  const nextPresence = new Uint8Array(wallBase.presence);
  const nextPaletteIndices = new Uint16Array(wallBase.paletteIndices);
  const editIdx = voxelIndex(3, 1, 2, wallBase.size);
  nextPresence[editIdx] = VoxelPresence.BLOCK;
  nextPaletteIndices[editIdx] = transPalIdx;
  const wallDirect: CanonicalVoxelIR = {
    ...cloneIr(wallBase),
    palette: nextPalette,
    presence: nextPresence,
    paletteIndices: nextPaletteIndices,
  };

  const settled = settleIndirectConnections({
    baseIr: wallBase,
    directIr: wallDirect,
    explicitChangedIndices: new Set([editIdx]),
    permissionMask: new Uint8Array(wallDirect.presence.length).fill(PermissionCode.GREEN),
  });
  const wallAfter = settled.ir.palette[settled.ir.paletteIndices[voxelIndex(2, 1, 2, wallDirect.size)]!]!;
  assert.equal(
    wallAfter.properties.east,
    "none",
    `26.2 wall must NOT connect to non-occluding 26.2 block ${transparentBlock} (would falsely connect under 1.21.11 UNKNOWN_MOD_PREDICATE!)`,
  );

  // 5. Standalone non-IR helpers preserve 1.21.11 default backward compatibility AND accept explicit 26.2 snapshot
  assert.equal(isInertSolidConductor(makeBlockState("minecraft:stone")), true);
  assert.equal(isMovableInertSolidConductor(makeBlockState("minecraft:stone")), true);
  assert.equal(
    canReskinLockedVoxel(
      PermissionCode.ORANGE_RESKIN,
      "redstone_conductive_neighbor",
      makeBlockState("minecraft:stone"),
      makeBlockState("minecraft:stone_bricks"),
    ),
    true,
  );
  // 26.2 non-conductor above a chest: ALLOWED under 26.2 snapshot, DENIED under default 1.21.11 fallback
  assert.equal(
    canReskinLockedVoxel(
      PermissionCode.YELLOW,
      "chest_lid_clearance",
      null,
      makeBlockState(transparentBlock),
      snap262,
    ),
    true,
  );
  assert.equal(
    canReskinLockedVoxel(
      PermissionCode.YELLOW,
      "chest_lid_clearance",
      null,
      makeBlockState(transparentBlock),
    ),
    false,
  );
});

test("D2 Multi-Version · Unbundled legacy version (1.20.1 dv=3465) allows read-only analysis but fails closed on edit whitelisting", () => {
  const { ir: legacyIr } = buildSmallHouse(DV_LEGACY_1201);

  // Read-only analysis entry points fall back safely without throwing
  const { snapshot: legacySnap, lockResult: legacyLocks } = createBaseAnalysisSnapshot(legacyIr);
  assert.equal(legacySnap.versionPair.targetDataVersion, DV_LEGACY_1201);
  assert.ok(extractHardFactSkeleton(legacyIr).clusters.length >= 1);
  assert.equal(computeBlockLight3D(legacyIr).length, legacyIr.presence.length);
  assert.equal(computeSkyColumnLight(legacyIr).length, legacyIr.presence.length);

  // Edit / whitelisting entry points MUST throw UNSUPPORTED_SNAPSHOT_VERSION (never silently fall back to 1.21.11!)
  assert.throws(
    () => new RenoblockScriptContext(legacyIr, legacySnap, 42, undefined, legacyLocks),
    /UNSUPPORTED_SNAPSHOT_VERSION/,
  );
  assert.throws(
    () => materialize(legacySnap, legacyIr, [], undefined, legacyLocks),
    /UNSUPPORTED_SNAPSHOT_VERSION/,
  );

  const legacyIdentity = computeSiteIdentityDigest(legacyIr, "d2-legacy-1201");
  const emptyLegacyPatch: GroupedPatchArtifact = {
    schemaVersion: 1,
    artifactId: "patch_legacy_test",
    projectId: "proj-legacy",
    expectedRevision: 0,
    producer: "script_apply",
    baseSiteIdentity: legacyIdentity,
    coordinateFrame: {
      origin: legacyIr.originalFrame.originalPosition,
      signedSize: legacyIr.originalFrame.originalSignedSize,
      negativeShift: legacyIr.originalFrame.negativeShift,
    },
    palette: [],
    groups: [
      {
        groupId: "noop",
        order: 0,
        description: "noop",
        ops: [] as CompactPatchOp[],
      },
    ],
  };
  assert.throws(
    () => materializeGroupedPatch(legacyIr, emptyLegacyPatch, legacyLocks, { baseSiteIdentity: legacyIdentity }),
    /UNSUPPORTED_SNAPSHOT_VERSION/,
  );
});
