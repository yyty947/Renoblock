import assert from "node:assert/strict";
import test from "node:test";
import {
  makeBlockState,
  posKey,
  voxelIndex,
  VoxelPresence,
  type BlockStateSpec,
  type Bounds3,
  type CanonicalVoxelIR,
  type CompactPatchOp,
  type DesensitizedBlockEntityMeta,
  type DesensitizedEntityMeta,
  type GroupDecisionRecord,
  type GroupedPatchArtifact,
  type Size3,
  type Vec3,
} from "@renoblock/contracts";
import { loadMc12111Snapshot } from "@renoblock/io";
import { computeSiteIdentityDigest, computeTopologicalPermissionMask } from "../locks.js";
import { reconcileConstructionLedger } from "../ledger.js";
import { extractExemplarTransferTriple, planExemplarTransfer } from "../exemplar.js";

function makeIr(
  size: Size3,
  origin: Vec3 = { x: 100, y: 64, z: -40 },
) {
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

  const blockEntities: Array<{ pos: Vec3; meta: DesensitizedBlockEntityMeta; rawNbt: unknown }> = [];
  const entities: Array<{ meta: DesensitizedEntityMeta; rawNbt: unknown }> = [];

  const ir: CanonicalVoxelIR = {
    edition: "java",
    versionId: "1.21.11",
    dataVersion: 4671,
    size,
    palette,
    presence,
    paletteIndices,
    originalFrame: {
      format: "litematic",
      sourceDataVersion: 4671,
      litematicVersion: 7,
      litematicSubVersion: 1,
      regionName: "Wave2MemoryTransfer",
      originalPosition: { ...origin },
      originalSignedSize: { ...size },
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    sidecar: {
      blockEntities,
      entities,
      pendingBlockTicks: [],
      pendingFluidTicks: [],
    },
  };

  return { ir, set, blockEntities, entities };
}

function computeBounds(ops: readonly CompactPatchOp[]): Bounds3 {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const op of ops) {
    if (op.pos.x < minX) minX = op.pos.x;
    if (op.pos.y < minY) minY = op.pos.y;
    if (op.pos.z < minZ) minZ = op.pos.z;
    if (op.pos.x > maxX) maxX = op.pos.x;
    if (op.pos.y > maxY) maxY = op.pos.y;
    if (op.pos.z > maxZ) maxZ = op.pos.z;
  }
  return { min: { x: minX, y: minY, z: minZ }, max: { x: maxX, y: maxY, z: maxZ } };
}

function bboxOverlapVolume(a: Bounds3, b: Bounds3): number {
  const ox = Math.max(0, Math.min(a.max.x, b.max.x) - Math.max(a.min.x, b.min.x) + 1);
  const oy = Math.max(0, Math.min(a.max.y, b.max.y) - Math.max(a.min.y, b.min.y) + 1);
  const oz = Math.max(0, Math.min(a.max.z, b.max.z) - Math.max(a.min.z, b.min.z) + 1);
  return ox * oy * oz;
}

test("Wave 2 Ledger (1): B2-Hard overlapping 3D bounds (>=70 voxels), per-voxel ownership, 8 hand-edits, permanent reject vs temp hidden, and BE-only conflict", () => {
  const size: Size3 = { x: 12, y: 8, z: 10 };
  const base = makeIr(size);
  const live = makeIr(size);

  // Fill baseline masonry structure & chest with BlockEntity NBT
  for (let y = 1; y <= 5; y++) {
    for (let z = 2; z <= 5; z++) {
      for (let x = 2; x <= 7; x++) {
        base.set(x, y, z, "minecraft:stone");
        live.set(x, y, z, "minecraft:stone");
      }
    }
  }
  // Lantern positions start as air (y=6)
  // Chest at (9, 1, 8): identical block state in base & live, ONLY BE Items NBT changes in live!
  base.set(9, 1, 8, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
  live.set(9, 1, 8, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });

  const chestMetaBase: DesensitizedBlockEntityMeta = {
    id: "minecraft:chest",
    pos: { x: 9, y: 1, z: 8 },
    isNonEmpty: true,
    filledSlots: 1,
    hasSignText: false,
  };
  base.blockEntities.push({
    pos: { x: 9, y: 1, z: 8 },
    meta: chestMetaBase,
    rawNbt: {
      id: "minecraft:chest",
      Items: [{ Slot: 0, id: "minecraft:iron_ingot", count: 16 }],
    },
  });
  live.blockEntities.push({
    pos: { x: 9, y: 1, z: 8 },
    meta: chestMetaBase,
    rawNbt: {
      id: "minecraft:chest",
      Items: [{ Slot: 0, id: "minecraft:diamond", count: 16 }],
    },
  });

  const patchPalette: BlockStateSpec[] = [
    makeBlockState("minecraft:air"),
    makeBlockState("minecraft:stone"),
    makeBlockState("minecraft:stone_bricks"),
    makeBlockState("minecraft:spruce_planks"),
    makeBlockState("minecraft:lantern", { hanging: "false", waterlogged: "false" }),
  ];

  // Build 2 interleaved groups inside [2..7, 1..4, 2..5] (6*4*4 = 96 overlapping bbox voxels >= 70!):
  // - facade_upper (enabled): corners + upper/even voxels in [2..7, 1..5, 2..5]
  // - porch_trim (permanently_rejected): opposite checkerboard/trim voxels spanning the exact same [2..7, 1..4, 2..5] bbox!
  const facadeOps: CompactPatchOp[] = [];
  const porchOps: CompactPatchOp[] = [];

  for (let y = 1; y <= 5; y++) {
    for (let z = 2; z <= 5; z++) {
      for (let x = 2; x <= 7; x++) {
        const isCorner = (x === 2 || x === 7) && (z === 2 || z === 5);
        if (y === 5 && isCorner) {
          facadeOps.push({ pos: { x, y, z }, expectedOldPresence: VoxelPresence.BLOCK, expectedOldStateIdx: 1, newPresence: VoxelPresence.BLOCK, newStateIdx: 2 });
        } else if (y === 1 && isCorner) {
          // Ensure BOTH groups span full x=2..7, y=1..4, z=2..5 bounding box without colliding on the exact same voxel
          if (x === 2) {
            facadeOps.push({ pos: { x, y, z }, expectedOldPresence: VoxelPresence.BLOCK, expectedOldStateIdx: 1, newPresence: VoxelPresence.BLOCK, newStateIdx: 2 });
          } else {
            porchOps.push({ pos: { x, y, z }, expectedOldPresence: VoxelPresence.BLOCK, expectedOldStateIdx: 1, newPresence: VoxelPresence.BLOCK, newStateIdx: 3 });
          }
        } else if (y === 4 && isCorner) {
          if (x === 7) {
            facadeOps.push({ pos: { x, y, z }, expectedOldPresence: VoxelPresence.BLOCK, expectedOldStateIdx: 1, newPresence: VoxelPresence.BLOCK, newStateIdx: 2 });
          } else {
            porchOps.push({ pos: { x, y, z }, expectedOldPresence: VoxelPresence.BLOCK, expectedOldStateIdx: 1, newPresence: VoxelPresence.BLOCK, newStateIdx: 3 });
          }
        } else if (y === 2 && z === 2 && x >= 3 && x <= 6) {
          if (x % 2 === 0) {
            facadeOps.push({ pos: { x, y, z }, expectedOldPresence: VoxelPresence.BLOCK, expectedOldStateIdx: 1, newPresence: VoxelPresence.BLOCK, newStateIdx: 2 });
          } else {
            porchOps.push({ pos: { x, y, z }, expectedOldPresence: VoxelPresence.BLOCK, expectedOldStateIdx: 1, newPresence: VoxelPresence.BLOCK, newStateIdx: 3 });
          }
        } else if (y === 3 && z === 5 && x >= 3 && x <= 6) {
          if (x % 2 === 0) {
            porchOps.push({ pos: { x, y, z }, expectedOldPresence: VoxelPresence.BLOCK, expectedOldStateIdx: 1, newPresence: VoxelPresence.BLOCK, newStateIdx: 3 });
          } else {
            facadeOps.push({ pos: { x, y, z }, expectedOldPresence: VoxelPresence.BLOCK, expectedOldStateIdx: 1, newPresence: VoxelPresence.BLOCK, newStateIdx: 2 });
          }
        }
      }
    }
  }

  // Verify the 3D bounding-box overlap is genuinely >= 70 voxels (B2-Hard overlap condition!)
  const facadeBbox = computeBounds(facadeOps);
  const porchBbox = computeBounds(porchOps);
  const overlapVol = bboxOverlapVolume(facadeBbox, porchBbox);
  assert.ok(overlapVol >= 70, `Expected >=70 overlapping bbox voxels, got ${overlapVol}`);

  const lanternOps: CompactPatchOp[] = [
    { pos: { x: 2, y: 6, z: 2 }, expectedOldPresence: VoxelPresence.AIR, newPresence: VoxelPresence.BLOCK, newStateIdx: 4 },
    { pos: { x: 7, y: 6, z: 2 }, expectedOldPresence: VoxelPresence.AIR, newPresence: VoxelPresence.BLOCK, newStateIdx: 4 },
    { pos: { x: 2, y: 6, z: 5 }, expectedOldPresence: VoxelPresence.AIR, newPresence: VoxelPresence.BLOCK, newStateIdx: 4 },
  ];

  const baseIdentity = computeSiteIdentityDigest(base.ir, "b".repeat(64), "minecraft:overworld");
  const previousPatch: GroupedPatchArtifact = {
    schemaVersion: 1,
    artifactId: "patch_b2_hard_001",
    projectId: "proj_a1b2c3d4",
    expectedRevision: 1,
    producer: "script_apply",
    baseSiteIdentity: baseIdentity,
    coordinateFrame: {
      origin: { ...base.ir.originalFrame.originalPosition },
      signedSize: { ...base.ir.originalFrame.originalSignedSize },
      negativeShift: { ...base.ir.originalFrame.negativeShift },
    },
    palette: patchPalette,
    groups: [
      { groupId: "facade_upper", order: 0, description: "Upper stone brick facade", ops: facadeOps },
      { groupId: "porch_trim", order: 1, description: "Spruce porch trim", ops: porchOps },
      { groupId: "lantern_accent", order: 2, description: "Roof corner lanterns", ops: lanternOps },
    ],
  };

  // In live site:
  // 1) Build first 4 ops of facade_upper as planned (stone_bricks)
  const builtFacadeOps = facadeOps.slice(0, 4);
  for (const op of builtFacadeOps) {
    live.set(op.pos.x, op.pos.y, op.pos.z, "minecraft:stone_bricks");
  }
  // 2) Leave ops [4..facadeOps.length-3] unbuilt pending
  // 3) Hand-edit 8 distinct voxels (using birch_planks / oak_log, differing from both base & planned):
  //    - 2 owned by facade_upper (last 2 ops of facade_upper, inside overlapping bbox!)
  //    - 2 owned by porch_trim (first 2 ops of porch_trim, inside overlapping bbox!)
  //    - 2 UNTOUCHED voxels strictly INSIDE the overlapping 3D bbox (must have ownerGroupId === null!)
  //    - 2 UNTOUCHED voxels outside all groups
  const handEditCoords: Vec3[] = [
    facadeOps[facadeOps.length - 2]!.pos,
    facadeOps[facadeOps.length - 1]!.pos,
    porchOps[0]!.pos,
    porchOps[1]!.pos,
    { x: 4, y: 2, z: 3 }, // inside overlap bbox [2..7, 1..4, 2..5], owned by neither!
    { x: 5, y: 3, z: 4 }, // inside overlap bbox [2..7, 1..4, 2..5], owned by neither!
    { x: 1, y: 1, z: 1 }, // outside all groups
    { x: 10, y: 2, z: 8 }, // outside all groups
  ];
  for (const p of handEditCoords) {
    live.set(p.x, p.y, p.z, "minecraft:birch_planks");
  }

  // Remaining porch_trim ops stay untouched (stone), all lantern_accent ops stay untouched (air)
  const groupDecisions: GroupDecisionRecord[] = [
    {
      groupId: "facade_upper",
      state: "enabled",
      decidedBy: "webui_player",
      decidedAtIso: "2026-12-30T10:00:00Z",
    },
    {
      groupId: "porch_trim",
      state: "permanently_rejected",
      decidedBy: "webui_player",
      decidedAtIso: "2026-12-30T10:01:00Z",
      reason: "Player prefers original stone porch without spruce trim",
    },
    {
      groupId: "lantern_accent",
      state: "temporarily_hidden",
      decidedBy: "webui_player",
      decidedAtIso: "2026-12-30T10:02:00Z",
      reason: "Hidden temporarily during preview comparison",
    },
  ];

  const report = reconcileConstructionLedger({
    lastConfirmedBaseIr: base.ir,
    previousPatch,
    groupDecisions,
    currentLiveSiteIr: live.ir,
  });

  assert.equal(report.frameAligned, true);
  assert.notEqual(report.baseSiteDigest, report.liveSiteDigest);

  // Strict separation between permanent rejection and temporary hiding
  assert.deepEqual(report.permanentlyRejectedGroupIds, ["porch_trim"]);
  assert.deepEqual(report.temporarilyHiddenGroupIds, ["lantern_accent"]);
  assert.deepEqual(report.summary.continuationGuards.mustNotResurrectGroupIds, ["porch_trim"]);
  assert.deepEqual(report.summary.continuationGuards.deferredOrHiddenGroupIds, ["lantern_accent"]);

  const entryByKey = new Map(report.entries.map((e) => [posKey(e.pos.x, e.pos.y, e.pos.z), e]));

  // Verify exact per-voxel ownership inside overlapping bbox (ZERO bbox misattribution!)
  for (const op of builtFacadeOps) {
    const e = entryByKey.get(posKey(op.pos.x, op.pos.y, op.pos.z));
    assert.ok(e, "Built facade voxel must exist in ledger");
    assert.equal(e.ownerGroupId, "facade_upper");
    assert.equal(e.status, "built_as_planned");
  }
  for (const op of facadeOps.slice(4, facadeOps.length - 2)) {
    const e = entryByKey.get(posKey(op.pos.x, op.pos.y, op.pos.z));
    assert.ok(e, "Unbuilt facade voxel must exist in ledger");
    assert.equal(e.ownerGroupId, "facade_upper");
    assert.equal(e.status, "unbuilt_pending");
  }
  for (const op of porchOps.slice(2)) {
    const e = entryByKey.get(posKey(op.pos.x, op.pos.y, op.pos.z));
    assert.ok(e, "Untouched permanently rejected porch voxel must exist in ledger");
    assert.equal(e.ownerGroupId, "porch_trim");
    assert.equal(e.status, "permanently_rejected_respected");
  }
  for (const op of lanternOps) {
    const e = entryByKey.get(posKey(op.pos.x, op.pos.y, op.pos.z));
    assert.ok(e, "Temporarily hidden lantern voxel must exist in ledger");
    assert.equal(e.ownerGroupId, "lantern_accent");
    assert.equal(e.status, "temporarily_hidden");
  }

  // Verify untouched hand-edited voxels strictly inside overlapping bbox have ownerGroupId === null
  const insideOverlapUntouched1 = entryByKey.get(posKey(4, 2, 3));
  const insideOverlapUntouched2 = entryByKey.get(posKey(5, 3, 4));
  assert.equal(insideOverlapUntouched1?.status, "player_hand_edited");
  assert.equal(insideOverlapUntouched1?.ownerGroupId, null);
  assert.equal(insideOverlapUntouched2?.status, "player_hand_edited");
  assert.equal(insideOverlapUntouched2?.ownerGroupId, null);

  // Verify all 8 hand-edits + 1 BE-only conflict appear in protectedHandEditPositions
  const protectedKeys = new Set(report.protectedHandEditPositions.map((p) => posKey(p.x, p.y, p.z)));
  for (const p of handEditCoords) {
    const k = posKey(p.x, p.y, p.z);
    assert.equal(entryByKey.get(k)?.status, "player_hand_edited", `Hand edit ${k} must be player_hand_edited`);
    assert.equal(protectedKeys.has(k), true, `Hand edit ${k} must be protected in next round`);
  }
  assert.equal(report.summary.playerHandEditedCount, 8);

  // Verify BE-only chest change is flagged as ambiguous_conflict with reason "sidecar_modified"
  const chestEntry = entryByKey.get(posKey(9, 1, 8));
  assert.ok(chestEntry, "BE-modified chest must appear in ledger");
  assert.equal(chestEntry.status, "ambiguous_conflict");
  assert.equal(chestEntry.reason, "sidecar_modified");
  assert.equal(chestEntry.sidecarChanged, true);
  assert.equal(protectedKeys.has(posKey(9, 1, 8)), true);
  assert.equal(report.protectedHandEditPositions.length, 9);
  assert.equal(report.ambiguousConflicts.length, 1);
  assert.equal(report.summary.hasBlockingConflicts, true);
  assert.equal(report.summary.canAutoContinue, false);

  // Group progress metrics check
  assert.equal(report.groupProgress.facade_upper?.builtAsPlannedCount, 4);
  assert.equal(report.groupProgress.facade_upper?.playerHandEditedCount, 2);
  assert.equal(report.groupProgress.porch_trim?.permanentlyRejectedRespectedCount, porchOps.length - 2);
  assert.equal(report.groupProgress.porch_trim?.playerHandEditedCount, 2);
  assert.equal(report.groupProgress.lantern_accent?.temporarilyHiddenCount, 3);
});

test("Wave 2 Ledger (2): permanently_rejected manually built triggers ambiguous_conflict, and frame mismatch halts safely", () => {
  const base = makeIr({ x: 6, y: 5, z: 6 }, { x: 10, y: 64, z: 20 });
  const live = makeIr({ x: 6, y: 5, z: 6 }, { x: 10, y: 64, z: 20 });
  base.set(2, 1, 2, "minecraft:stone");
  // Player manually built the exact planned block (oak_planks) on a permanently_rejected group!
  live.set(2, 1, 2, "minecraft:oak_planks");

  const patch: GroupedPatchArtifact = {
    schemaVersion: 1,
    artifactId: "patch_perm_conflict",
    projectId: "proj_11223344",
    expectedRevision: 1,
    producer: "script_apply",
    baseSiteIdentity: computeSiteIdentityDigest(base.ir, "c".repeat(64)),
    coordinateFrame: {
      origin: { ...base.ir.originalFrame.originalPosition },
      signedSize: { ...base.ir.originalFrame.originalSignedSize },
      negativeShift: { ...base.ir.originalFrame.negativeShift },
    },
    palette: [makeBlockState("minecraft:air"), makeBlockState("minecraft:stone"), makeBlockState("minecraft:oak_planks")],
    groups: [
      {
        groupId: "rejected_trim",
        order: 0,
        description: "Rejected trim",
        ops: [
          {
            pos: { x: 2, y: 1, z: 2 },
            expectedOldPresence: VoxelPresence.BLOCK,
            expectedOldStateIdx: 1,
            newPresence: VoxelPresence.BLOCK,
            newStateIdx: 2,
          },
        ],
      },
    ],
  };

  const permConflictReport = reconcileConstructionLedger({
    lastConfirmedBaseIr: base.ir,
    previousPatch: patch,
    permanentlyRejectedGroupIds: ["rejected_trim"],
    currentLiveSiteIr: live.ir,
  });
  assert.equal(permConflictReport.frameAligned, true);
  assert.equal(permConflictReport.ambiguousConflicts.length, 1);
  assert.equal(permConflictReport.ambiguousConflicts[0]?.status, "ambiguous_conflict");
  assert.equal(permConflictReport.ambiguousConflicts[0]?.reason, "permanently_rejected_manually_built");
  assert.equal(permConflictReport.summary.canAutoContinue, false);

  // Frame mismatch A: origin shifted
  const shiftedLive = makeIr({ x: 6, y: 5, z: 6 }, { x: 15, y: 64, z: 20 });
  const originMismatch = reconcileConstructionLedger({
    lastConfirmedBaseIr: base.ir,
    previousPatch: patch,
    currentLiveSiteIr: shiftedLive.ir,
  });
  assert.equal(originMismatch.frameAligned, false);
  assert.equal(originMismatch.ambiguousConflicts.length, 1);
  assert.ok(originMismatch.ambiguousConflicts[0]?.reason?.includes("origin_mismatch"));
  assert.equal(originMismatch.summary.hasBlockingConflicts, true);
  assert.equal(originMismatch.summary.canAutoContinue, false);

  // Frame mismatch B: size changed
  const resizedLive = makeIr({ x: 7, y: 5, z: 6 }, { x: 10, y: 64, z: 20 });
  const sizeMismatch = reconcileConstructionLedger({
    lastConfirmedBaseIr: base.ir,
    previousPatch: patch,
    currentLiveSiteIr: resizedLive.ir,
  });
  assert.equal(sizeMismatch.frameAligned, false);
  assert.equal(sizeMismatch.ambiguousConflicts.length, 1);
  assert.ok(sizeMismatch.ambiguousConflicts[0]?.reason?.includes("size_mismatch"));
  assert.equal(sizeMismatch.summary.canAutoContinue, false);
});

test("Wave 2 Exemplar (3): extract triple (excluding doNotCopyBounds), clean rotY=90 transfer on Bay 2, and all 5 exception kinds on Bay 3", () => {
  const mcSnap = loadMc12111Snapshot();

  // --- Step 1: Build Bay 1 beforeIr & afterIr (9-wide facade bay at x=1..9, y=1..4, z=1..3) ---
  // Wall sits at z=2 (rel z=1), exterior air at z=1 (rel z=0), interior air at z=3 (rel z=2).
  const baySize: Size3 = { x: 12, y: 7, z: 6 };
  const beforeBay = makeIr(baySize);
  const afterBay = makeIr(baySize);

  for (let z = 0; z < baySize.z; z++) {
    for (let x = 0; x < baySize.x; x++) {
      beforeBay.set(x, 0, z, "minecraft:stone");
      afterBay.set(x, 0, z, "minecraft:stone");
    }
  }
  for (let y = 1; y <= 4; y++) {
    for (let x = 1; x <= 9; x++) {
      beforeBay.set(x, y, 2, "minecraft:stone");
      afterBay.set(x, y, 2, "minecraft:stone");
    }
  }

  // Remaster Bay 1 in afterBay:
  // - Pillars at x=1 (rel 0) and x=9 (rel 8): stone -> stone_bricks
  for (let y = 1; y <= 4; y++) {
    afterBay.set(1, y, 2, "minecraft:stone_bricks");
    afterBay.set(9, y, 2, "minecraft:stone_bricks");
  }
  // - Clean bay at x=2 (rel 1): recessed stairs at y=1,4 + stone_bricks at y=2,3
  afterBay.set(2, 1, 2, "minecraft:stone_brick_stairs", { facing: "north", half: "bottom", shape: "straight", waterlogged: "false" });
  afterBay.set(2, 2, 2, "minecraft:stone_bricks");
  afterBay.set(2, 3, 2, "minecraft:stone_bricks");
  afterBay.set(2, 4, 2, "minecraft:stone_brick_stairs", { facing: "north", half: "top", shape: "straight", waterlogged: "false" });

  // - Exterior protruding bracket at x=3 (rel 2), y=2, z=1 (rel z=0): AIR -> stairs facing south (for doorway test in Bay 3!)
  afterBay.set(3, 2, 1, "minecraft:stone_brick_stairs", { facing: "south", half: "top", shape: "straight", waterlogged: "false" });
  afterBay.set(3, 4, 2, "minecraft:stone_bricks");

  // - Recessed window bay at x=5 (rel 4), z=2: y=1 stairs, y=2..3 glass_pane, y=4 stairs (for thin shared wall test in Bay 3!)
  afterBay.set(5, 1, 2, "minecraft:stone_brick_stairs", { facing: "north", half: "bottom", shape: "straight", waterlogged: "false" });
  afterBay.set(5, 2, 2, "minecraft:glass_pane", { east: "false", north: "false", south: "false", west: "false", waterlogged: "false" });
  afterBay.set(5, 3, 2, "minecraft:glass_pane", { east: "false", north: "false", south: "false", west: "false", waterlogged: "false" });
  afterBay.set(5, 4, 2, "minecraft:stone_brick_stairs", { facing: "north", half: "top", shape: "straight", waterlogged: "false" });

  // - Exterior protruding bracket at x=7 (rel 6), y=2, z=1 (AIR -> stairs) + backing wall reskin at (7, 2, 2) (stone -> stone_bricks)
  afterBay.set(7, 2, 1, "minecraft:stone_brick_stairs", { facing: "south", half: "top", shape: "straight", waterlogged: "false" });
  afterBay.set(7, 2, 2, "minecraft:stone_bricks");

  // - Wall trim at x=8 (rel 7), y=2..3, z=2: stone -> stone_bricks (for incompatible_host_geometry air gap in Bay 3!)
  afterBay.set(8, 2, 2, "minecraft:stone_bricks");
  afterBay.set(8, 3, 2, "minecraft:stone_bricks");

  // - Commemorative plaque at (1, 3, 1) INSIDE doNotCopyBounds -> MUST be excluded from extracted triple!
  afterBay.set(1, 3, 1, "minecraft:chiseled_stone_bricks");

  const selectionBounds: Bounds3 = { min: { x: 1, y: 1, z: 1 }, max: { x: 9, y: 4, z: 3 } };
  const doNotCopyPlaque: Bounds3 = { min: { x: 1, y: 3, z: 1 }, max: { x: 1, y: 3, z: 1 } };

  const triple = extractExemplarTransferTriple({
    exemplarId: "bay1_remaster",
    projectId: "proj_deadbeef",
    beforeIr: beforeBay.ir,
    afterIr: afterBay.ir,
    targetSelectionBounds: selectionBounds,
    doNotCopyBounds: [doNotCopyPlaque],
    keepNotes: ["Preserve flat roof silhouette and stone base tone"],
    changeNotes: ["Recess windows with glass panes and stone brick stairs", "Add protruding exterior brackets"],
    avoidNotes: ["Do not copy commemorative plaque on corner pillar"],
  });

  // Verify triple schema & doNotCopy exclusion
  assert.equal(triple.exemplarId, "bay1_remaster");
  assert.notEqual(triple.beforeSiteDigest, triple.afterSiteDigest);
  assert.equal(triple.extractedGroupDiff.schemaVersion, 1);
  assert.equal(triple.extractedGroupDiff.groups.length, 1);
  const extractedOps = triple.extractedGroupDiff.groups[0]!.ops;
  assert.ok(extractedOps.length >= 18, `Expected >=18 extracted ops, got ${extractedOps.length}`);
  assert.equal(
    extractedOps.some((op) => op.pos.x === 0 && op.pos.y === 2 && op.pos.z === 0),
    false,
    "Plaque inside doNotCopyBounds must be excluded from extractedGroupDiff",
  );

  // --- Step 2: Build target multi-bay world containing clean Bay 2 (rotated 90° CW) and tricky Bay 3 ---
  const target = makeIr({ x: 26, y: 7, z: 22 });
  for (let z = 0; z < 22; z++) {
    for (let x = 0; x < 26; x++) {
      target.set(x, 0, z, "minecraft:stone");
    }
  }

  // Clean Bay 2 at anchor2 = (18, 1, 2) rotated rotY=90:
  // Original span (9, 4, 3) -> rotated span (3, 4, 9).
  // Wall rel z=1 -> local'.x = 3 - 1 - 1 = 1 -> world x = 19, y = 1..4, z = 2..10.
  // Exterior rel z=0 -> local'.x = 2 -> world x = 20 (open exterior air).
  // Interior rel z=2 -> local'.x = 0 -> world x = 18 (open air).
  for (let y = 1; y <= 4; y++) {
    for (let z = 2; z <= 10; z++) {
      target.set(19, y, z, "minecraft:stone");
    }
  }

  // Tricky Bay 3 at anchor3 = (1, 1, 14) with rotY=0:
  // Exterior plane z=14 (rel z=0), wall plane z=15 (rel z=1), interior plane z=16 (rel z=2), x=1..9, y=1..4.
  for (let y = 1; y <= 4; y++) {
    for (let x = 1; x <= 9; x++) {
      target.set(x, y, 15, "minecraft:stone");
    }
  }

  // (a) RED redstone/observer block at (9, 4, 15) facing up (watches (9,5,15), outputs to (9,3,15) RED)
  target.set(9, 4, 15, "minecraft:observer", { facing: "up", powered: "false" });

  // (b) 1-block thin shared partition wall at x=5, y=1..4, z=15 separating TWO enclosed interior rooms:
  //     Room A encloses (5, y, 13..14) with walls at x=4, x=6, z=12 (note: x=4 leaves door at x=3 completely clear!)
  //     Room B encloses (5, y, 16..17) with walls at x=4, x=6, z=18
  for (let y = 1; y <= 4; y++) {
    // Room A walls
    target.set(4, y, 12, "minecraft:stone");
    target.set(5, y, 12, "minecraft:stone");
    target.set(6, y, 12, "minecraft:stone");
    target.set(4, y, 13, "minecraft:stone");
    target.set(6, y, 13, "minecraft:stone");
    target.set(4, y, 14, "minecraft:stone");
    target.set(6, y, 14, "minecraft:stone");
    // Room B walls
    target.set(4, y, 16, "minecraft:stone");
    target.set(6, y, 16, "minecraft:stone");
    target.set(4, y, 17, "minecraft:stone");
    target.set(6, y, 17, "minecraft:stone");
    target.set(4, y, 18, "minecraft:stone");
    target.set(5, y, 18, "minecraft:stone");
    target.set(6, y, 18, "minecraft:stone");
  }

  // (c) Doorway headroom zone at x=3, y=1..2, z=15 (facing north -> clear passage at z=14, y=1..2)
  target.set(3, 1, 15, "minecraft:oak_door", { facing: "north", half: "lower", hinge: "left", open: "false", powered: "false" });
  target.set(3, 2, 15, "minecraft:oak_door", { facing: "north", half: "upper", hinge: "left", open: "false", powered: "false" });

  // (d) Hanging painting entity on exterior face (7, 2, 14) facing north, backed by wall (7, 2, 15)
  target.entities.push({
    meta: {
      id: "minecraft:painting",
      pos: { x: 7, y: 2, z: 14 },
      anchor: { kind: "block_pos", pos: { x: 7, y: 2, z: 14 } },
      facing: "north",
    },
    rawNbt: { id: "minecraft:painting", variant: "minecraft:kebab" },
  });

  // (e) Empty air gap in Bay 3 wall where Bay 1 had solid stone: (8, 2, 15) and (8, 3, 15)
  target.set(8, 2, 15, "minecraft:air");
  target.set(8, 3, 15, "minecraft:air");

  const targetLocks = computeTopologicalPermissionMask(target.ir, mcSnap);

  // --- Test Bay 2 clean transfer with rotY: 90 ---
  const bay2Plan = planExemplarTransfer({
    targetIr: target.ir,
    targetLocks,
    triple,
    targetAnchor: { x: 18, y: 1, z: 2 },
    transformD4: { rotY: 90, mirrorX: false },
    groupId: "bay2/rotated_transfer",
    snapshot: mcSnap,
  });

  assert.equal(bay2Plan.exceptions.length, 0, `Expected 0 exceptions on clean Bay 2, got: ${JSON.stringify(bay2Plan.exceptions)}`);
  assert.equal(bay2Plan.appliedOpCount, extractedOps.length);
  assert.equal(bay2Plan.skippedByExceptionCount, 0);

  const bay2Ops = bay2Plan.transferablePatch.groups[0]!.ops;
  const bay2Palette = bay2Plan.transferablePatch.palette;
  const bay2ByPos = new Map(bay2Ops.map((op) => [posKey(op.pos.x, op.pos.y, op.pos.z), op]));

  // Verify stair facing rotated 90° CW accurately:
  // Bay 1 rel (1, 0, 1) stone_brick_stairs[facing=north, half=bottom] -> rotY 90 -> local' (1, 0, 1) -> world (19, 1, 3) with facing=east!
  const rotWallStair = bay2ByPos.get(posKey(19, 1, 3));
  assert.ok(rotWallStair, "Expected rotated wall stair at (19,1,3)");
  assert.equal(bay2Palette[rotWallStair.newStateIdx!]?.blockId, "minecraft:stone_brick_stairs");
  assert.equal(bay2Palette[rotWallStair.newStateIdx!]?.properties.facing, "east");
  assert.equal(bay2Palette[rotWallStair.newStateIdx!]?.properties.half, "bottom");

  // Bay 1 rel (2, 1, 0) protruding stair[facing=south, half=top] -> rotY 90 -> local' (2, 1, 2) -> world (20, 2, 4) with facing=west!
  const rotBracketStair = bay2ByPos.get(posKey(20, 2, 4));
  assert.ok(rotBracketStair, "Expected rotated protruding stair at (20,2,4)");
  assert.equal(bay2Palette[rotBracketStair.newStateIdx!]?.properties.facing, "west");
  assert.equal(bay2Palette[rotBracketStair.newStateIdx!]?.properties.half, "top");

  // --- Test Bay 3 tricky transfer: clean cells transfer while ALL 5 exception kinds are withheld & classified! ---
  const bay3Plan = planExemplarTransfer({
    targetIr: target.ir,
    targetLocks,
    triple,
    targetAnchor: { x: 1, y: 1, z: 14 },
    transformD4: { rotY: 0, mirrorX: false },
    groupId: "bay3/guarded_transfer",
    snapshot: mcSnap,
  });

  // Clean cells (e.g. x=1 pillar, x=2 clean recessed bay, plus ORANGE_RESKIN stone->stone_bricks behind painting at (7,2,15)) MUST transfer!
  assert.ok(bay3Plan.appliedOpCount >= 9, `Expected >=9 clean transferred ops in Bay 3, got ${bay3Plan.appliedOpCount}`);
  const bay3SafeKeys = new Set(bay3Plan.transferablePatch.groups[0]!.ops.map((op) => posKey(op.pos.x, op.pos.y, op.pos.z)));
  assert.equal(bay3SafeKeys.has(posKey(1, 1, 15)), true, "Clean Bay 3 pillar (1,1,15) should transfer");
  assert.equal(bay3SafeKeys.has(posKey(2, 1, 15)), true, "Clean Bay 3 recessed stair (2,1,15) should transfer");
  assert.equal(bay3SafeKeys.has(posKey(7, 2, 15)), true, "Inert solid reskin behind painting (7,2,15) should safely transfer via ORANGE_RESKIN");

  // Verify ALL 5 required exception kinds are caught at their exact coordinates and withheld from transferablePatch!
  const exByPos = new Map(bay3Plan.exceptions.map((ex) => [posKey(ex.targetPos.x, ex.targetPos.y, ex.targetPos.z), ex]));

  // (a) RED observer lock
  assert.equal(exByPos.get(posKey(9, 4, 15))?.kind, "locked_mechanism_or_entity");
  assert.equal(exByPos.get(posKey(9, 3, 15))?.kind, "locked_mechanism_or_entity");
  assert.equal(bay3SafeKeys.has(posKey(9, 4, 15)), false);

  // (b) 1-block thin shared partition wall between Room A and Room B
  assert.equal(exByPos.get(posKey(5, 1, 15))?.kind, "thin_shared_wall_breach");
  assert.equal(exByPos.get(posKey(5, 2, 15))?.kind, "thin_shared_wall_breach");
  assert.equal(exByPos.get(posKey(5, 3, 15))?.kind, "thin_shared_wall_breach");
  assert.equal(exByPos.get(posKey(5, 4, 15))?.kind, "thin_shared_wall_breach");
  assert.equal(bay3SafeKeys.has(posKey(5, 2, 15)), false);

  // (c) Door headroom blocked at (3, 2, 14) in front of upper oak_door (3, 2, 15)
  assert.equal(exByPos.get(posKey(3, 2, 14))?.kind, "door_headroom_blocked");
  assert.equal(bay3SafeKeys.has(posKey(3, 2, 14)), false);

  // (d) Hanging painting entity surface overlap at (7, 2, 14)
  assert.equal(exByPos.get(posKey(7, 2, 14))?.kind, "entity_surface_overlap");
  assert.equal(bay3SafeKeys.has(posKey(7, 2, 14)), false);

  // (e) Empty air gap where Bay 1 expected solid wall block at (8, 2, 15) and (8, 3, 15)
  assert.equal(exByPos.get(posKey(8, 2, 15))?.kind, "incompatible_host_geometry");
  assert.equal(exByPos.get(posKey(8, 3, 15))?.kind, "incompatible_host_geometry");
  assert.equal(bay3SafeKeys.has(posKey(8, 2, 15)), false);

  // Verify exceptionCountsByKind totals match exceptions array
  assert.ok(bay3Plan.exceptionCountsByKind.locked_mechanism_or_entity >= 2);
  assert.equal(bay3Plan.exceptionCountsByKind.thin_shared_wall_breach, 4);
  assert.equal(bay3Plan.exceptionCountsByKind.door_headroom_blocked, 1);
  assert.equal(bay3Plan.exceptionCountsByKind.entity_surface_overlap, 1);
  assert.equal(bay3Plan.exceptionCountsByKind.incompatible_host_geometry, 2);
  assert.equal(bay3Plan.appliedOpCount + bay3Plan.skippedByExceptionCount, bay3Plan.totalSourceOps);

  // --- Bonus check: targetDoNotCopyBounds + out_of_bounds exception kinds + validation errors ---
  const edgePlan = planExemplarTransfer({
    targetIr: target.ir,
    targetLocks,
    triple,
    targetAnchor: { x: 22, y: 1, z: 14 }, // extends past targetIr.size.x=26 -> out_of_bounds
    targetDoNotCopyBounds: [{ min: { x: 22, y: 1, z: 15 }, max: { x: 22, y: 4, z: 15 } }],
    snapshot: mcSnap,
  });
  assert.ok(edgePlan.exceptionCountsByKind.do_not_copy_zone >= 1, "Expected targetDoNotCopyBounds to trigger do_not_copy_zone");
  assert.ok(edgePlan.exceptionCountsByKind.out_of_bounds >= 1, "Expected edge overrun to trigger out_of_bounds");

  // Validation: extractExemplarTransferTriple must reject mismatched before/after sizes or origins
  const wrongOriginBay = makeIr(baySize, { x: 999, y: 64, z: -40 });
  assert.throws(
    () =>
      extractExemplarTransferTriple({
        exemplarId: "bad_origin",
        projectId: "proj_deadbeef",
        beforeIr: beforeBay.ir,
        afterIr: wrongOriginBay.ir,
        targetSelectionBounds: selectionBounds,
        keepNotes: [],
        changeNotes: [],
        avoidNotes: [],
      }),
    /origin/i,
  );
});

test("Wave 2 Exemplar (4): mirrorX chiral stair flip, 2x2 painting corner overlap, solid-vs-air thin-wall reskin, and deferred ledger distinction", () => {
  const mcSnap = loadMc12111Snapshot();

  // 1) MirrorX chiral stair test + thin-wall solid reskin (allowed) vs AIR clear (blocked) + 2x2 painting non-anchor corner
  const before = makeIr({ x: 6, y: 5, z: 5 });
  const after = makeIr({ x: 6, y: 5, z: 5 });
  for (let x = 1; x <= 4; x++) {
    for (let y = 1; y <= 3; y++) {
      before.set(x, y, 2, "minecraft:stone");
      after.set(x, y, 2, "minecraft:stone");
    }
  }
  // Corner stair with chiral shape inner_left facing east at (1, 1, 2)
  after.set(1, 1, 2, "minecraft:oak_stairs", { facing: "east", half: "bottom", shape: "inner_left", waterlogged: "false" });
  // Solid-to-solid reskin at (2, 2, 2)
  after.set(2, 2, 2, "minecraft:stone_bricks");
  // Carve to AIR at (3, 2, 2)
  after.set(3, 2, 2, "minecraft:air");
  // Exterior bracket at (1, 2, 1) -> hits non-anchor corner of 2x2 painting on target!
  after.set(1, 2, 1, "minecraft:oak_slab", { type: "top", waterlogged: "false" });

  const triple = extractExemplarTransferTriple({
    exemplarId: "chiral_and_corner",
    projectId: "proj_cafebabe",
    beforeIr: before.ir,
    afterIr: after.ir,
    targetSelectionBounds: { min: { x: 1, y: 1, z: 1 }, max: { x: 4, y: 3, z: 3 } },
    keepNotes: ["Keep thin partition solid"],
    changeNotes: ["Corner trim stair"],
    avoidNotes: ["Do not cover paintings"],
  });

  // Check mirrorX on clean target: facing east -> west, shape inner_left -> inner_right!
  const cleanTarget = makeIr({ x: 8, y: 6, z: 8 });
  for (let x = 1; x <= 4; x++) {
    for (let y = 1; y <= 3; y++) {
      cleanTarget.set(x, y, 2, "minecraft:stone");
    }
  }
  const cleanLocks = computeTopologicalPermissionMask(cleanTarget.ir, mcSnap);
  const mirrorPlan = planExemplarTransfer({
    targetIr: cleanTarget.ir,
    targetLocks: cleanLocks,
    triple,
    targetAnchor: { x: 1, y: 1, z: 1 },
    transformD4: { rotY: 0, mirrorX: true },
    snapshot: mcSnap,
  });
  assert.equal(mirrorPlan.exceptions.length, 0);
  // Span x=4 -> rel x=0 mirrors to local x=3 -> world x=4, y=1, z=2!
  const mirroredStairOp = mirrorPlan.transferablePatch.groups[0]!.ops.find(
    (op) => op.pos.x === 4 && op.pos.y === 1 && op.pos.z === 2,
  );
  assert.ok(mirroredStairOp, "Mirrored stair op must land at (4,1,2)");
  const mirroredSpec = mirrorPlan.transferablePatch.palette[mirroredStairOp.newStateIdx!]!;
  assert.equal(mirroredSpec.properties.facing, "west");
  assert.equal(mirroredSpec.properties.shape, "inner_right");

  // Check thin shared wall: solid reskin at (2,2,2) allowed, AIR carve at (3,2,2) blocked, 2x2 painting corner at (1,2,1) blocked!
  const tricky = makeIr({ x: 10, y: 6, z: 10 });
  for (let y = 1; y <= 3; y++) {
    for (let x = 1; x <= 6; x++) {
      tricky.set(x, y, 4, "minecraft:stone"); // shared wall at z=4
      tricky.set(x, y, 1, "minecraft:stone"); // Room A north wall
      tricky.set(x, y, 7, "minecraft:stone"); // Room B south wall
    }
    for (let z = 1; z <= 7; z++) {
      tricky.set(1, y, z, "minecraft:stone");
      tricky.set(6, y, z, "minecraft:stone");
    }
  }
  // Open painting face at (2, 1..2, 3) backed by wall (2, 1..2, 4); 2x2 painting "match" anchored at (3, 1, 3) facing north
  // occupies (3,1,3), (2,1,3), (3,2,3), (2,2,3)!
  // Note: anchor (2,1,3) with triple at targetAnchor (2,1,3) maps rel (0,1,0) -> (2,2,3) which is the NON-ANCHOR upper-left corner of the 2x2 painting!
  tricky.entities.push({
    meta: {
      id: "minecraft:painting",
      pos: { x: 3, y: 1, z: 3 },
      anchor: { kind: "block_pos", pos: { x: 3, y: 1, z: 3 } },
      facing: "north",
    },
    rawNbt: { id: "minecraft:painting", variant: "minecraft:match" },
  });
  const trickyLocks = computeTopologicalPermissionMask(tricky.ir, mcSnap);
  const trickyPlan = planExemplarTransfer({
    targetIr: tricky.ir,
    targetLocks: trickyLocks,
    triple,
    targetAnchor: { x: 2, y: 1, z: 3 },
    transformD4: { rotY: 0, mirrorX: false },
    snapshot: mcSnap,
  });

  const exMap = new Map(trickyPlan.exceptions.map((e) => [posKey(e.targetPos.x, e.targetPos.y, e.targetPos.z), e]));
  const safeKeys = new Set(trickyPlan.transferablePatch.groups[0]!.ops.map((op) => posKey(op.pos.x, op.pos.y, op.pos.z)));
  // rel (0,1,0) -> (2,2,3): non-anchor upper-left corner of 2x2 painting!
  assert.equal(exMap.get(posKey(2, 2, 3))?.kind, "entity_surface_overlap");
  // rel (1,1,1) -> (3,2,4): solid-to-solid stone->stone_bricks on thin shared wall (behind painting support wall ORANGE_RESKIN!) -> ALLOWED!
  assert.equal(safeKeys.has(posKey(3, 2, 4)), true, "Solid-to-solid reskin on thin shared wall must be allowed");
  // rel (2,1,1) -> (4,2,4): carving solid wall to AIR between two enclosed rooms -> thin_shared_wall_breach!
  assert.equal(exMap.get(posKey(4, 2, 4))?.kind, "thin_shared_wall_breach");

  // 2) Ledger deferred vs permanently_rejected distinction + out-of-order decision timestamps
  const baseL = makeIr({ x: 5, y: 4, z: 5 });
  const liveL = makeIr({ x: 5, y: 4, z: 5 });
  baseL.set(1, 1, 1, "minecraft:stone");
  liveL.set(1, 1, 1, "minecraft:stone");
  baseL.set(2, 1, 1, "minecraft:stone");
  liveL.set(2, 1, 1, "minecraft:cobblestone"); // hand-edited in deferred group!
  const deferredPatch: GroupedPatchArtifact = {
    schemaVersion: 1,
    artifactId: "patch_deferred_test",
    projectId: "proj_cafebabe",
    expectedRevision: 1,
    producer: "script_apply",
    baseSiteIdentity: computeSiteIdentityDigest(baseL.ir, "d".repeat(64)),
    coordinateFrame: {
      origin: { ...baseL.ir.originalFrame.originalPosition },
      signedSize: { ...baseL.ir.originalFrame.originalSignedSize },
      negativeShift: { ...baseL.ir.originalFrame.negativeShift },
    },
    palette: [makeBlockState("minecraft:air"), makeBlockState("minecraft:stone"), makeBlockState("minecraft:stone_bricks")],
    groups: [
      {
        groupId: "later_phase",
        order: 0,
        description: "Deferred courtyard trim",
        ops: [
          { pos: { x: 1, y: 1, z: 1 }, expectedOldPresence: VoxelPresence.BLOCK, expectedOldStateIdx: 1, newPresence: VoxelPresence.BLOCK, newStateIdx: 2 },
          { pos: { x: 2, y: 1, z: 1 }, expectedOldPresence: VoxelPresence.BLOCK, expectedOldStateIdx: 1, newPresence: VoxelPresence.BLOCK, newStateIdx: 2 },
        ],
      },
    ],
  };

  const ledgerRep = reconcileConstructionLedger({
    lastConfirmedBaseIr: baseL.ir,
    previousPatch: deferredPatch,
    groupDecisions: [
      // Out-of-order timestamps: newer "deferred" should win over older "enabled"
      { groupId: "later_phase", state: "deferred", decidedBy: "webui_player", decidedAtIso: "2026-12-30T11:00:00Z" },
      { groupId: "later_phase", state: "enabled", decidedBy: "webui_player", decidedAtIso: "2026-12-30T10:00:00Z" },
    ],
    currentLiveSiteIr: liveL.ir,
  });
  assert.equal(ledgerRep.frameAligned, true);
  assert.deepEqual(ledgerRep.permanentlyRejectedGroupIds, []);
  assert.deepEqual(ledgerRep.summary.continuationGuards.deferredOrHiddenGroupIds, ["later_phase"]);
  assert.equal(ledgerRep.groupProgress.later_phase?.decisionState, "deferred");
  const m = new Map(ledgerRep.entries.map((e) => [posKey(e.pos.x, e.pos.y, e.pos.z), e]));
  assert.equal(m.get(posKey(1, 1, 1))?.status, "temporarily_hidden");
  assert.equal(m.get(posKey(2, 1, 1))?.status, "player_hand_edited");
  assert.equal(ledgerRep.summary.canAutoContinue, true);
});
