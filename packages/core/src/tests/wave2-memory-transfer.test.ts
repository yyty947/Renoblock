import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  makeBlockState,
  PermissionCode,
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
import { loadMc12111Snapshot, readLitematic } from "@renoblock/io";
import { computeSiteIdentityDigest, computeTopologicalPermissionMask } from "../locks.js";
import { reconcileConstructionLedger } from "../ledger.js";
import { extractExemplarTransferTriple, planExemplarTransfer } from "../exemplar.js";
import { postEditSnap2Hop } from "../update-shape.js";

function resolveLocalRealAsset(assetName: string): string | null {
  const direct = path.resolve(process.cwd(), "temp/存档或建筑", assetName);
  if (fs.existsSync(direct)) return direct;
  const dotGit = path.resolve(process.cwd(), ".git");
  if (fs.existsSync(dotGit) && fs.statSync(dotGit).isFile()) {
    const text = fs.readFileSync(dotGit, "utf8").trim();
    const match = /^gitdir:\s*(.+)$/m.exec(text);
    if (match) {
      const gitDir = path.resolve(process.cwd(), match[1]!.trim());
      const mainRepo = path.resolve(gitDir, "../../..");
      const viaMain = path.resolve(mainRepo, "temp/存档或建筑", assetName);
      if (fs.existsSync(viaMain)) return viaMain;
    }
  }
  return null;
}

function cloneIrWithBlockEdits(
  ir: CanonicalVoxelIR,
  edits: ReadonlyArray<readonly [number, number, number, string, Record<string, string>?]>,
): CanonicalVoxelIR {
  const palette = [...ir.palette];
  const pMap = new Map<string, number>(palette.map((p, i) => [p.stateStr, i]));
  const presence = new Uint8Array(ir.presence);
  const paletteIndices = new Uint16Array(ir.paletteIndices);
  for (const [x, y, z, id, props] of edits) {
    const i = voxelIndex(x, y, z, ir.size);
    if (id === "minecraft:air") {
      presence[i] = VoxelPresence.AIR;
      paletteIndices[i] = 0;
    } else {
      const spec = makeBlockState(id, props ?? {});
      let idx = pMap.get(spec.stateStr);
      if (idx === undefined) {
        idx = palette.length;
        palette.push(spec);
        pMap.set(spec.stateStr, idx);
      }
      presence[i] = VoxelPresence.BLOCK;
      paletteIndices[i] = idx;
    }
  }
  return { ...ir, palette, presence, paletteIndices };
}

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
  const pendingBlockTicks: unknown[] = [];
  const pendingFluidTicks: unknown[] = [];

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
      pendingBlockTicks,
      pendingFluidTicks,
    },
  };

  return { ir, set, blockEntities, entities, pendingBlockTicks, pendingFluidTicks };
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
  // Untouched chest at (9, 1, 8): identical block state in base & live, ONLY container Items NBT changed -> runtime_state_only (World-Audit B)!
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

  // Non-container BE (sign) at (9, 1, 6): identical block state, sign text NBT changed -> STILL ambiguous_conflict!
  base.set(9, 1, 6, "minecraft:oak_sign", { rotation: "0", waterlogged: "false" });
  live.set(9, 1, 6, "minecraft:oak_sign", { rotation: "0", waterlogged: "false" });
  const signMetaBase: DesensitizedBlockEntityMeta = {
    id: "minecraft:sign",
    pos: { x: 9, y: 1, z: 6 },
    isNonEmpty: false,
    hasSignText: true,
  };
  base.blockEntities.push({
    pos: { x: 9, y: 1, z: 6 },
    meta: signMetaBase,
    rawNbt: { id: "minecraft:sign", front_text: { messages: ['"Old"'] } },
  });
  live.blockEntities.push({
    pos: { x: 9, y: 1, z: 6 },
    meta: signMetaBase,
    rawNbt: { id: "minecraft:sign", front_text: { messages: ['"Edited"'] } },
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

  // Verify untouched chest inventory-only change is classified as non-blocking runtime_state_only (World-Audit B)
  const chestEntry = entryByKey.get(posKey(9, 1, 8));
  assert.ok(chestEntry, "Untouched chest inventory change must appear in ledger");
  assert.equal(chestEntry.status, "runtime_state_only");
  assert.equal(chestEntry.reason, "runtime_container_inventory_only");
  assert.equal(chestEntry.sidecarChanged, true);
  assert.equal(protectedKeys.has(posKey(9, 1, 8)), false);
  assert.equal(report.summary.runtimeStateOnlyCount, 1);
  assert.equal(report.summary.architecturalHandEditCount, 8);

  // Verify non-container BE-only sign change is STILL flagged as ambiguous_conflict with reason "sidecar_modified"
  const signEntry = entryByKey.get(posKey(9, 1, 6));
  assert.ok(signEntry, "BE-modified sign must appear in ledger");
  assert.equal(signEntry.status, "ambiguous_conflict");
  assert.equal(signEntry.reason, "sidecar_modified");
  assert.equal(signEntry.sidecarChanged, true);
  assert.equal(protectedKeys.has(posKey(9, 1, 6)), true);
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

test("Wave 2.5 P0-12 Exemplar (5): synthetic door/climbable/functional protection, coupled door/doorway atomicity, malformed/UNSET rejection, targetLocks identity check, and real envelope metadata", () => {
  const mcSnap = loadMc12111Snapshot();

  // Exemplar: 2-tall light_gray_wool -> glass (synthetic twin of 建筑16 (82,7,133)..(82,8,133))
  const exBefore = makeIr({ x: 5, y: 5, z: 5 });
  const exAfter = makeIr({ x: 5, y: 5, z: 5 });
  for (let x = 0; x < 5; x++) {
    for (let z = 0; z < 5; z++) {
      exBefore.set(x, 0, z, "minecraft:stone");
      exAfter.set(x, 0, z, "minecraft:stone");
    }
  }
  exBefore.set(2, 1, 2, "minecraft:light_gray_wool");
  exBefore.set(2, 2, 2, "minecraft:light_gray_wool");
  exAfter.set(2, 1, 2, "minecraft:glass");
  exAfter.set(2, 2, 2, "minecraft:glass");

  const woolToGlassTriple = extractExemplarTransferTriple({
    exemplarId: "p012_wool_to_glass",
    projectId: "proj_a1b2c3d4",
    beforeIr: exBefore.ir,
    afterIr: exAfter.ir,
    targetSelectionBounds: { min: { x: 2, y: 1, z: 2 }, max: { x: 2, y: 2, z: 2 } },
    keepNotes: ["Preserve cabin doors and climbables"],
    changeNotes: ["Turn wool wall panels into glass"],
    avoidNotes: ["Never overwrite doors, ladders, rails, or workstations"],
  });

  // Target with oak_door, iron_door, fence_gate+trapdoor, ladder, rail, crafting_table, and clean wool column
  const target = makeIr({ x: 16, y: 6, z: 8 });
  for (let x = 0; x < 16; x++) {
    for (let z = 0; z < 8; z++) {
      target.set(x, 0, z, "minecraft:stone");
    }
  }
  // (2,1..2,3): oak_door (GREEN in locks.ts!)
  target.set(2, 1, 3, "minecraft:oak_door", { facing: "east", half: "lower", hinge: "left", open: "false", powered: "false" });
  target.set(2, 2, 3, "minecraft:oak_door", { facing: "east", half: "upper", hinge: "left", open: "false", powered: "false" });
  // (4,1..2,3): iron_door (GREEN in locks.ts!)
  target.set(4, 1, 3, "minecraft:iron_door", { facing: "east", half: "lower", hinge: "left", open: "false", powered: "false" });
  target.set(4, 2, 3, "minecraft:iron_door", { facing: "east", half: "upper", hinge: "left", open: "false", powered: "false" });
  // (6,1..2,3): oak_fence_gate + oak_trapdoor
  target.set(6, 1, 3, "minecraft:oak_fence_gate", { facing: "north", in_wall: "false", open: "false", powered: "false" });
  target.set(6, 2, 3, "minecraft:oak_trapdoor", { facing: "north", half: "bottom", open: "true", powered: "false", waterlogged: "false" });
  // (8,1..2,3): ladders (climbable_or_rail)
  target.set(8, 1, 4, "minecraft:stone");
  target.set(8, 2, 4, "minecraft:stone");
  target.set(8, 1, 3, "minecraft:ladder", { facing: "north", waterlogged: "false" });
  target.set(8, 2, 3, "minecraft:ladder", { facing: "north", waterlogged: "false" });
  // (10,1..2,3): rail + crafting_table (climbable_or_rail + functional_or_container)
  target.set(10, 1, 3, "minecraft:rail", { shape: "north_south", waterlogged: "false" });
  target.set(10, 2, 3, "minecraft:crafting_table");
  // (12,1..2,3): clean standalone light_gray_wool column (for real envelope check)
  target.set(12, 1, 3, "minecraft:light_gray_wool");
  target.set(12, 2, 3, "minecraft:light_gray_wool");
  // (14,1,3) UNSET and (14,2,3) SKIP
  target.ir.presence[voxelIndex(14, 1, 3, target.ir.size)] = VoxelPresence.UNSET;
  target.ir.presence[voxelIndex(14, 2, 3, target.ir.size)] = VoxelPresence.SKIP;

  const targetLocks = computeTopologicalPermissionMask(target.ir, mcSnap);

  // 1) Oak door MUST be 0/2 transferable with 2 door_headroom_blocked exceptions
  const oakDoorPlan = planExemplarTransfer({
    targetIr: target.ir,
    targetLocks,
    triple: woolToGlassTriple,
    targetAnchor: { x: 2, y: 1, z: 3 },
    snapshot: mcSnap,
  });
  assert.equal(oakDoorPlan.appliedOpCount, 0);
  assert.equal(oakDoorPlan.exceptions.length, 2);
  assert.equal(oakDoorPlan.exceptionCountsByKind.door_headroom_blocked, 2);
  assert.equal(oakDoorPlan.hasCriticalExceptions, true);
  assert.equal(oakDoorPlan.requiresPlayerReview, true);

  // 2) Iron door MUST be 0/2 transferable with 2 door_headroom_blocked exceptions
  const ironDoorPlan = planExemplarTransfer({
    targetIr: target.ir,
    targetLocks,
    triple: woolToGlassTriple,
    targetAnchor: { x: 4, y: 1, z: 3 },
    snapshot: mcSnap,
  });
  assert.equal(ironDoorPlan.appliedOpCount, 0);
  assert.equal(ironDoorPlan.exceptions.length, 2);
  assert.equal(ironDoorPlan.exceptionCountsByKind.door_headroom_blocked, 2);
  assert.equal(ironDoorPlan.hasCriticalExceptions, true);

  // 3) Fence gate + trapdoor MUST be 0/2 transferable with 2 door_headroom_blocked exceptions
  const gatePlan = planExemplarTransfer({
    targetIr: target.ir,
    targetLocks,
    triple: woolToGlassTriple,
    targetAnchor: { x: 6, y: 1, z: 3 },
    snapshot: mcSnap,
  });
  assert.equal(gatePlan.appliedOpCount, 0);
  assert.equal(gatePlan.exceptionCountsByKind.door_headroom_blocked, 2);

  // 4) Ladder MUST be 0/2 transferable with 2 incompatible_host_geometry exceptions
  const ladderPlan = planExemplarTransfer({
    targetIr: target.ir,
    targetLocks,
    triple: woolToGlassTriple,
    targetAnchor: { x: 8, y: 1, z: 3 },
    snapshot: mcSnap,
  });
  assert.equal(ladderPlan.appliedOpCount, 0);
  assert.equal(ladderPlan.exceptionCountsByKind.incompatible_host_geometry, 2);

  // 5) Rail + crafting_table MUST be 0/2 transferable with 2 incompatible_host_geometry exceptions
  const funcPlan = planExemplarTransfer({
    targetIr: target.ir,
    targetLocks,
    triple: woolToGlassTriple,
    targetAnchor: { x: 10, y: 1, z: 3 },
    snapshot: mcSnap,
  });
  assert.equal(funcPlan.appliedOpCount, 0);
  assert.equal(funcPlan.exceptionCountsByKind.incompatible_host_geometry, 2);

  // 6) Target UNSET / SKIP cells MUST be withheld cleanly (0/2)
  const unsetSkipPlan = planExemplarTransfer({
    targetIr: target.ir,
    targetLocks,
    triple: woolToGlassTriple,
    targetAnchor: { x: 14, y: 1, z: 3 },
    snapshot: mcSnap,
  });
  assert.equal(unsetSkipPlan.appliedOpCount, 0);
  assert.equal(unsetSkipPlan.exceptions.length, 2);
  assert.equal(unsetSkipPlan.hasCriticalExceptions, true);

  // 7) Malformed op with newPresence=BLOCK missing newStateIdx MUST fail cleanly (incompatible_host_geometry, NEVER fallback to AIR!)
  const malformedTriple = {
    ...woolToGlassTriple,
    extractedGroupDiff: {
      ...woolToGlassTriple.extractedGroupDiff,
      groups: [
        {
          ...woolToGlassTriple.extractedGroupDiff.groups[0]!,
          ops: [
            {
              pos: { x: 0, y: 0, z: 0 },
              expectedOldPresence: VoxelPresence.BLOCK,
              expectedOldStateIdx: 1,
              newPresence: VoxelPresence.BLOCK,
              // intentionally omitted newStateIdx!
            },
            {
              pos: { x: 0, y: 1, z: 0 },
              expectedOldPresence: VoxelPresence.BLOCK,
              expectedOldStateIdx: 1,
              newPresence: VoxelPresence.BLOCK,
              newStateIdx: 999, // out-of-range palette index!
            },
          ],
        },
      ],
    },
  };
  const malformedPlan = planExemplarTransfer({
    targetIr: target.ir,
    targetLocks,
    triple: malformedTriple,
    targetAnchor: { x: 12, y: 1, z: 3 },
    snapshot: mcSnap,
  });
  assert.equal(malformedPlan.appliedOpCount, 0);
  assert.equal(malformedPlan.exceptionCountsByKind.incompatible_host_geometry, 2);
  assert.ok(malformedPlan.exceptions.every((e) => e.reason.includes("missing_or_invalid_newStateIdx")));

  // 8) Coupled 2-block door atomicity: door-to-door reskin where ONLY upper half is blocked -> BOTH halves withheld!
  const doorBefore = makeIr({ x: 3, y: 4, z: 3 });
  const doorAfter = makeIr({ x: 3, y: 4, z: 3 });
  doorBefore.set(1, 1, 1, "minecraft:oak_door", { facing: "east", half: "lower", hinge: "left", open: "false", powered: "false" });
  doorBefore.set(1, 2, 1, "minecraft:oak_door", { facing: "east", half: "upper", hinge: "left", open: "false", powered: "false" });
  doorAfter.set(1, 1, 1, "minecraft:spruce_door", { facing: "east", half: "lower", hinge: "left", open: "false", powered: "false" });
  doorAfter.set(1, 2, 1, "minecraft:spruce_door", { facing: "east", half: "upper", hinge: "left", open: "false", powered: "false" });
  const doorReskinTriple = extractExemplarTransferTriple({
    exemplarId: "door_reskin_atomic",
    projectId: "proj_a1b2c3d4",
    beforeIr: doorBefore.ir,
    afterIr: doorAfter.ir,
    targetSelectionBounds: { min: { x: 1, y: 1, z: 1 }, max: { x: 1, y: 2, z: 1 } },
    keepNotes: [],
    changeNotes: ["Reskin oak door to spruce door"],
    avoidNotes: [],
  });
  const halfBlockedDoorPlan = planExemplarTransfer({
    targetIr: target.ir,
    targetLocks,
    triple: doorReskinTriple,
    targetAnchor: { x: 2, y: 1, z: 3 },
    // Block ONLY the upper half (2,2,3) via doNotCopyBounds -> lower half (2,1,3) MUST also be withheld!
    targetDoNotCopyBounds: [{ min: { x: 2, y: 2, z: 3 }, max: { x: 2, y: 2, z: 3 } }],
    snapshot: mcSnap,
  });
  assert.equal(halfBlockedDoorPlan.appliedOpCount, 0, "Must never emit a half-reskinned broken door!");
  assert.equal(halfBlockedDoorPlan.exceptions.length, 2);
  assert.equal(halfBlockedDoorPlan.exceptionCountsByKind.do_not_copy_zone, 1);
  assert.equal(halfBlockedDoorPlan.exceptionCountsByKind.door_headroom_blocked, 1);

  // 9) Coupled 2-tall doorway carve atomicity: upper half blocked by RED lock -> lower half also withheld!
  const carveBefore = makeIr({ x: 3, y: 4, z: 3 });
  const carveAfter = makeIr({ x: 3, y: 4, z: 3 });
  carveBefore.set(1, 1, 1, "minecraft:stone");
  carveBefore.set(1, 2, 1, "minecraft:stone");
  carveAfter.set(1, 1, 1, "minecraft:air");
  carveAfter.set(1, 2, 1, "minecraft:air");
  const carveTriple = extractExemplarTransferTriple({
    exemplarId: "carve_doorway_2tall",
    projectId: "proj_a1b2c3d4",
    beforeIr: carveBefore.ir,
    afterIr: carveAfter.ir,
    targetSelectionBounds: { min: { x: 1, y: 1, z: 1 }, max: { x: 1, y: 2, z: 1 } },
    keepNotes: [],
    changeNotes: ["Carve 2-tall doorway opening"],
    avoidNotes: [],
  });
  const carveTarget = makeIr({ x: 6, y: 6, z: 6 });
  for (let x = 0; x < 6; x++) for (let z = 0; z < 6; z++) carveTarget.set(x, 0, z, "minecraft:stone");
  carveTarget.set(3, 1, 3, "minecraft:stone");
  carveTarget.set(3, 2, 3, "minecraft:stone");
  carveTarget.set(3, 3, 3, "minecraft:observer", { facing: "down", powered: "false" }); // locks (3,2,3) RED as observer_watched_face!
  const carveLocks = computeTopologicalPermissionMask(carveTarget.ir, mcSnap);
  const carvePlan = planExemplarTransfer({
    targetIr: carveTarget.ir,
    targetLocks: carveLocks,
    triple: carveTriple,
    targetAnchor: { x: 3, y: 1, z: 3 },
    snapshot: mcSnap,
  });
  assert.equal(carvePlan.appliedOpCount, 0, "Must withhold lower half when upper half of doorway carve is RED-locked");
  assert.equal(carvePlan.exceptions.length, 2);

  // 10) Real project metadata & baseSiteIdentity injection + mismatch guard + targetLocks identity mismatch guard
  const realIdentity = computeSiteIdentityDigest(target.ir, "e".repeat(64), "minecraft:overworld");
  const cleanWoolPlan = planExemplarTransfer({
    targetIr: target.ir,
    targetLocks,
    triple: woolToGlassTriple,
    targetAnchor: { x: 12, y: 1, z: 3 },
    projectId: "proj_99887766",
    expectedRevision: 7,
    baseSiteIdentity: realIdentity,
    snapshot: mcSnap,
  });
  assert.equal(cleanWoolPlan.appliedOpCount, 2);
  assert.equal(cleanWoolPlan.exceptions.length, 0);
  assert.equal(cleanWoolPlan.hasCriticalExceptions, false);
  assert.equal(cleanWoolPlan.requiresPlayerReview, false);
  assert.equal(cleanWoolPlan.transferablePatch.projectId, "proj_99887766");
  assert.equal(cleanWoolPlan.transferablePatch.expectedRevision, 7);
  assert.equal(cleanWoolPlan.transferablePatch.baseSiteIdentity.compositeDigest, realIdentity.compositeDigest);

  // Mismatched baseSiteIdentity MUST throw
  const wrongIdentity = computeSiteIdentityDigest(exBefore.ir, "e".repeat(64), "minecraft:overworld");
  assert.throws(
    () =>
      planExemplarTransfer({
        targetIr: target.ir,
        targetLocks,
        triple: woolToGlassTriple,
        targetAnchor: { x: 12, y: 1, z: 3 },
        baseSiteIdentity: wrongIdentity,
        snapshot: mcSnap,
      }),
    /baseSiteIdentity/i,
  );

  // Stale targetLocks computed from a DIFFERENT IR of identical dimensions MUST throw!
  const otherSameSize = makeIr({ x: 16, y: 6, z: 8 });
  otherSameSize.set(1, 1, 1, "minecraft:observer", { facing: "up", powered: "false" });
  const staleLocks = computeTopologicalPermissionMask(otherSameSize.ir, mcSnap);
  assert.throws(
    () =>
      planExemplarTransfer({
        targetIr: target.ir,
        targetLocks: staleLocks,
        triple: woolToGlassTriple,
        targetAnchor: { x: 12, y: 1, z: 3 },
        snapshot: mcSnap,
      }),
    /targetLocks identity mismatch/i,
  );

  // Creative-mode smart-graded isolated empty structure_block / jigsaw (GREEN in targetLocks) MUST NOT false-throw in validateTargetLocks,
  // while still preventing wall-fabric exemplar ops from overwriting them (via functional_or_container role protection)!
  const creativeSpecial = makeIr({ x: 6, y: 5, z: 6 });
  creativeSpecial.set(2, 1, 2, "minecraft:structure_block", { mode: "data" });
  creativeSpecial.set(2, 2, 2, "minecraft:jigsaw", { orientation: "north_up" });
  creativeSpecial.blockEntities.push({
    pos: { x: 2, y: 1, z: 2 },
    meta: { id: "minecraft:structure_block", pos: { x: 2, y: 1, z: 2 }, isNonEmpty: false, hasSignText: false },
    rawNbt: { id: "minecraft:structure_block", name: "" },
  });
  creativeSpecial.set(4, 1, 2, "minecraft:light_gray_wool");
  creativeSpecial.set(4, 2, 2, "minecraft:light_gray_wool");
  const creativeVol = creativeSpecial.ir.size.x * creativeSpecial.ir.size.y * creativeSpecial.ir.size.z;
  const creativeSmartLocks = {
    permissionMask: new Uint8Array(creativeVol).fill(PermissionCode.GREEN),
    lockReasons: new Map<number, string>(),
    observerWatchedIndices: new Set<number>(),
    stats: { red: 0, yellow: 0, orangeReskin: 0, customState: 0, readonly: 0, green: creativeVol },
  };
  const creativeCleanPlan = planExemplarTransfer({
    targetIr: creativeSpecial.ir,
    targetLocks: creativeSmartLocks,
    triple: woolToGlassTriple,
    targetAnchor: { x: 4, y: 1, z: 2 },
    snapshot: mcSnap,
  });
  assert.equal(creativeCleanPlan.appliedOpCount, 2);
  const creativeBlockedPlan = planExemplarTransfer({
    targetIr: creativeSpecial.ir,
    targetLocks: creativeSmartLocks,
    triple: woolToGlassTriple,
    targetAnchor: { x: 2, y: 1, z: 2 },
    snapshot: mcSnap,
  });
  assert.equal(creativeBlockedPlan.appliedOpCount, 0);
  assert.equal(creativeBlockedPlan.exceptionCountsByKind.incompatible_host_geometry, 2);
});

test("Wave 2.5 P0-12 & P1-09 Exemplar (6): real 建筑16 spaceship doors, solid interior partitions, and glass_pane dividers", async (t) => {
  const shipPath = resolveLocalRealAsset("建筑16-复杂内部-飞船.litematic");
  if (!shipPath) {
    t.skip("temp/存档或建筑/建筑16-复杂内部-飞船.litematic not present");
    return;
  }

  const mcSnap = loadMc12111Snapshot();
  const baseIr = await readLitematic(new Uint8Array(fs.readFileSync(shipPath)));
  const locks = computeTopologicalPermissionMask(baseIr, mcSnap);

  const afterGlass = cloneIrWithBlockEdits(baseIr, [
    [82, 7, 133, "minecraft:glass"],
    [82, 8, 133, "minecraft:glass"],
  ]);
  const afterAir = cloneIrWithBlockEdits(baseIr, [
    [82, 7, 133, "minecraft:air"],
    [82, 8, 133, "minecraft:air"],
  ]);
  const sel: Bounds3 = { min: { x: 82, y: 7, z: 133 }, max: { x: 82, y: 8, z: 133 } };

  const tripleGlass = extractExemplarTransferTriple({
    exemplarId: "ship16_wool_to_glass",
    projectId: "proj_16161616",
    beforeIr: baseIr,
    afterIr: afterGlass,
    targetSelectionBounds: sel,
    keepNotes: ["Keep doors and airtight cabin dividers"],
    changeNotes: ["Glaze wool wall column"],
    avoidNotes: [],
  });
  const tripleAir = extractExemplarTransferTriple({
    exemplarId: "ship16_wool_to_air",
    projectId: "proj_16161616",
    beforeIr: baseIr,
    afterIr: afterAir,
    targetSelectionBounds: sel,
    keepNotes: ["Keep doors and airtight cabin dividers"],
    changeNotes: ["Open wool wall column"],
    avoidNotes: [],
  });

  // P0-12 exact coordinates: oak_door (84,7,130) & iron_door (63,8,154) MUST produce 0/2 transferable ops and 2 exceptions!
  for (const anchor of [
    { x: 84, y: 7, z: 130 },
    { x: 63, y: 8, z: 154 },
  ]) {
    const glassPlan = planExemplarTransfer({ targetIr: baseIr, targetLocks: locks, triple: tripleGlass, targetAnchor: anchor, snapshot: mcSnap });
    assert.equal(glassPlan.appliedOpCount, 0, `Glass exemplar must NOT overwrite door at (${anchor.x},${anchor.y},${anchor.z})`);
    assert.equal(glassPlan.exceptions.length, 2);
    assert.equal(glassPlan.exceptionCountsByKind.door_headroom_blocked, 2);
    assert.equal(glassPlan.hasCriticalExceptions, true);
    assert.equal(glassPlan.requiresPlayerReview, true);

    const airPlan = planExemplarTransfer({ targetIr: baseIr, targetLocks: locks, triple: tripleAir, targetAnchor: anchor, snapshot: mcSnap });
    assert.equal(airPlan.appliedOpCount, 0, `Air exemplar must NOT overwrite door at (${anchor.x},${anchor.y},${anchor.z})`);
    assert.equal(airPlan.exceptions.length, 2);
    assert.equal(airPlan.exceptionCountsByKind.door_headroom_blocked, 2);
  }

  // P1-09 exact solid interior partitions: air opening blocked as thin_shared_wall_breach; full glass preserves collision (allowed + privacy warning)
  for (const anchor of [
    { x: 59, y: 8, z: 139 },
    { x: 59, y: 8, z: 143 },
    { x: 108, y: 13, z: 149 },
    { x: 57, y: 13, z: 52 },
    { x: 79, y: 13, z: 52 },
  ]) {
    const airPlan = planExemplarTransfer({ targetIr: baseIr, targetLocks: locks, triple: tripleAir, targetAnchor: anchor, snapshot: mcSnap });
    assert.equal(airPlan.appliedOpCount, 0, `Air breach at (${anchor.x},${anchor.y},${anchor.z}) must be blocked`);
    assert.equal(airPlan.exceptionCountsByKind.thin_shared_wall_breach, 2);
    assert.equal(airPlan.hasCriticalExceptions, true);

    const glassPlan = planExemplarTransfer({ targetIr: baseIr, targetLocks: locks, triple: tripleGlass, targetAnchor: anchor, snapshot: mcSnap });
    assert.equal(glassPlan.appliedOpCount, 2, `Full glass at (${anchor.x},${anchor.y},${anchor.z}) preserves physical collision`);
    assert.equal(glassPlan.exceptions.length, 0);
    assert.equal(glassPlan.warnings.length, 2);
    assert.equal(glassPlan.hasCriticalExceptions, false);
    assert.equal(glassPlan.requiresPlayerReview, true);
  }

  // P1-09 exact glass_pane compartment dividers (63,20,178..180): air removal MUST trigger thin_shared_wall_breach!
  for (const z of [178, 179, 180]) {
    const anchor = { x: 63, y: 20, z };
    const airPlan = planExemplarTransfer({ targetIr: baseIr, targetLocks: locks, triple: tripleAir, targetAnchor: anchor, snapshot: mcSnap });
    assert.equal(airPlan.appliedOpCount, 0, `Removing glass_pane divider at (63,20,${z}) must be blocked`);
    assert.equal(airPlan.exceptionCountsByKind.thin_shared_wall_breach, 2);
    assert.equal(airPlan.hasCriticalExceptions, true);
  }
});

test("Wave 2.5 P1-09 Exemplar (7): full glass vs air hole vs glass_pane divider vs multi-layer 2-block wall vs same-room nib wall", () => {
  const mcSnap = loadMc12111Snapshot();

  // Build synthetic multi-room arena with solid floor at y=0 and ceiling at y=4:
  // - Room A (z=1..3) and Room B (z=5..7) separated by 1-block solid stone wall at z=4 (x=1..6)
  //   with a glass_pane divider section at x=5, z=4, y=1..2
  // - Room C (z=10..12) and Room D (z=15..17) separated by 2-block-thick solid stone wall at z=13..14 (x=1..6)
  // - Open Hall E (x=10..16, z=1..7) containing a freestanding 1-block interior nib wall at x=12..13, z=4 (walkable around x=11 and x=14!)
  const arena = makeIr({ x: 18, y: 6, z: 19 });
  for (let x = 0; x < 18; x++) {
    for (let z = 0; z < 19; z++) {
      arena.set(x, 0, z, "minecraft:stone");
      arena.set(x, 4, z, "minecraft:stone");
    }
  }
  // Enclose Room A + Room B (x=0..7, z=0..8) with shared wall z=4
  for (let y = 1; y <= 3; y++) {
    for (let x = 0; x <= 7; x++) {
      arena.set(x, y, 0, "minecraft:stone");
      arena.set(x, y, 4, "minecraft:stone");
      arena.set(x, y, 8, "minecraft:stone");
    }
    for (let z = 0; z <= 8; z++) {
      arena.set(0, y, z, "minecraft:stone");
      arena.set(7, y, z, "minecraft:stone");
    }
  }
  // Glass pane divider at (5, 1..2, 4)
  arena.set(5, 1, 4, "minecraft:glass_pane", { east: "true", north: "false", south: "false", waterlogged: "false", west: "true" });
  arena.set(5, 2, 4, "minecraft:glass_pane", { east: "true", north: "false", south: "false", waterlogged: "false", west: "true" });

  // Enclose Room C + Room D (x=0..7, z=9..18) with 2-block-thick wall at z=13 AND z=14
  for (let y = 1; y <= 3; y++) {
    for (let x = 0; x <= 7; x++) {
      arena.set(x, y, 9, "minecraft:stone");
      arena.set(x, y, 13, "minecraft:stone");
      arena.set(x, y, 14, "minecraft:stone");
      arena.set(x, y, 18, "minecraft:stone");
    }
    for (let z = 9; z <= 18; z++) {
      arena.set(0, y, z, "minecraft:stone");
      arena.set(7, y, z, "minecraft:stone");
    }
  }

  // Enclose Open Hall E (x=9..17, z=0..8) with an interior decorative nib wall at x=12..13, z=4 (open passage at x=10..11 and x=14..16!)
  for (let y = 1; y <= 3; y++) {
    for (let x = 9; x <= 17; x++) {
      arena.set(x, y, 0, "minecraft:stone");
      arena.set(x, y, 8, "minecraft:stone");
    }
    for (let z = 0; z <= 8; z++) {
      arena.set(9, y, z, "minecraft:stone");
      arena.set(17, y, z, "minecraft:stone");
    }
    arena.set(12, y, 4, "minecraft:stone");
    arena.set(13, y, 4, "minecraft:stone");
  }

  const arenaLocks = computeTopologicalPermissionMask(arena.ir, mcSnap);

  // Exemplar A: 1x2x1 stone -> glass
  const b1 = makeIr({ x: 3, y: 4, z: 3 });
  const a1Glass = makeIr({ x: 3, y: 4, z: 3 });
  const a1Air = makeIr({ x: 3, y: 4, z: 3 });
  b1.set(1, 1, 1, "minecraft:stone");
  b1.set(1, 2, 1, "minecraft:stone");
  a1Glass.set(1, 1, 1, "minecraft:glass");
  a1Glass.set(1, 2, 1, "minecraft:glass");
  a1Air.set(1, 1, 1, "minecraft:air");
  a1Air.set(1, 2, 1, "minecraft:air");
  const triple1Glass = extractExemplarTransferTriple({
    exemplarId: "p109_solid_to_glass",
    projectId: "proj_10901090",
    beforeIr: b1.ir,
    afterIr: a1Glass.ir,
    targetSelectionBounds: { min: { x: 1, y: 1, z: 1 }, max: { x: 1, y: 2, z: 1 } },
    keepNotes: [],
    changeNotes: [],
    avoidNotes: [],
  });
  const triple1Air = extractExemplarTransferTriple({
    exemplarId: "p109_solid_to_air",
    projectId: "proj_10901090",
    beforeIr: b1.ir,
    afterIr: a1Air.ir,
    targetSelectionBounds: { min: { x: 1, y: 1, z: 1 }, max: { x: 1, y: 2, z: 1 } },
    keepNotes: [],
    changeNotes: [],
    avoidNotes: [],
  });

  // Exemplar B: 1x2x2 two-layer stone -> air (carves 2 layers deep!)
  const b2 = makeIr({ x: 3, y: 4, z: 4 });
  const a2Air = makeIr({ x: 3, y: 4, z: 4 });
  for (let y = 1; y <= 2; y++) {
    for (let z = 1; z <= 2; z++) {
      b2.set(1, y, z, "minecraft:stone");
      a2Air.set(1, y, z, "minecraft:air");
    }
  }
  const triple2LayerAir = extractExemplarTransferTriple({
    exemplarId: "p109_2layer_to_air",
    projectId: "proj_10901090",
    beforeIr: b2.ir,
    afterIr: a2Air.ir,
    targetSelectionBounds: { min: { x: 1, y: 1, z: 1 }, max: { x: 1, y: 2, z: 2 } },
    keepNotes: [],
    changeNotes: [],
    avoidNotes: [],
  });

  // 1) Solid 1-block shared partition (3, 1..2, 4): full glass allowed w/ warning vs air hole blocked!
  const solidGlassPlan = planExemplarTransfer({
    targetIr: arena.ir,
    targetLocks: arenaLocks,
    triple: triple1Glass,
    targetAnchor: { x: 3, y: 1, z: 4 },
    snapshot: mcSnap,
  });
  assert.equal(solidGlassPlan.appliedOpCount, 2);
  assert.equal(solidGlassPlan.exceptions.length, 0);
  assert.equal(solidGlassPlan.warnings.length, 2);
  assert.equal(solidGlassPlan.warnings[0]?.kind, "shared_wall_transparency_change");
  assert.equal(solidGlassPlan.hasCriticalExceptions, false);
  assert.equal(solidGlassPlan.requiresPlayerReview, true);

  const solidAirPlan = planExemplarTransfer({
    targetIr: arena.ir,
    targetLocks: arenaLocks,
    triple: triple1Air,
    targetAnchor: { x: 3, y: 1, z: 4 },
    snapshot: mcSnap,
  });
  assert.equal(solidAirPlan.appliedOpCount, 0);
  assert.equal(solidAirPlan.exceptionCountsByKind.thin_shared_wall_breach, 2);
  assert.equal(solidAirPlan.hasCriticalExceptions, true);

  // 2) glass_pane divider (5, 1..2, 4): removing to air MUST trigger thin_shared_wall_breach; replacing with full glass allowed!
  const paneAirPlan = planExemplarTransfer({
    targetIr: arena.ir,
    targetLocks: arenaLocks,
    triple: triple1Air,
    targetAnchor: { x: 5, y: 1, z: 4 },
    snapshot: mcSnap,
  });
  assert.equal(paneAirPlan.appliedOpCount, 0);
  assert.equal(paneAirPlan.exceptionCountsByKind.thin_shared_wall_breach, 2);

  const paneGlassPlan = planExemplarTransfer({
    targetIr: arena.ir,
    targetLocks: arenaLocks,
    triple: triple1Glass,
    targetAnchor: { x: 5, y: 1, z: 4 },
    snapshot: mcSnap,
  });
  assert.equal(paneGlassPlan.appliedOpCount, 2);
  assert.equal(paneGlassPlan.exceptions.length, 0);

  // 3) 2-block-thick wall (3, 1..2, 13..14):
  //    (a) Carving ONLY 1 layer (z=13) leaves z=14 intact -> ALLOWED (2/2, 0 exceptions)!
  const oneLayerRecess = planExemplarTransfer({
    targetIr: arena.ir,
    targetLocks: arenaLocks,
    triple: triple1Air,
    targetAnchor: { x: 3, y: 1, z: 13 },
    snapshot: mcSnap,
  });
  assert.equal(oneLayerRecess.appliedOpCount, 2, "Carving 1 layer on a 2-block thick wall leaves solid backing intact");
  assert.equal(oneLayerRecess.exceptions.length, 0);

  //    (b) Carving BOTH layers (z=13..14) in one exemplar -> BLOCKED (0/4, 4 thin_shared_wall_breach)!
  const twoLayerBreach = planExemplarTransfer({
    targetIr: arena.ir,
    targetLocks: arenaLocks,
    triple: triple2LayerAir,
    targetAnchor: { x: 3, y: 1, z: 13 },
    snapshot: mcSnap,
  });
  assert.equal(twoLayerBreach.appliedOpCount, 0, "Carving both layers of a 2-block wall between Room C and Room D must be caught!");
  assert.equal(twoLayerBreach.exceptionCountsByKind.thin_shared_wall_breach, 4);

  // 4) Same-room decorative nib wall (12, 1..2, 4) inside Open Hall E:
  //    Both sides z=3 and z=5 are already walkably connected around x=11/14 -> ALLOWED (0 false positives)!
  const nibWallPlan = planExemplarTransfer({
    targetIr: arena.ir,
    targetLocks: arenaLocks,
    triple: triple1Air,
    targetAnchor: { x: 12, y: 1, z: 4 },
    snapshot: mcSnap,
  });
  assert.equal(nibWallPlan.appliedOpCount, 2, "Interior nib wall inside a single open room must not false-trigger thin_shared_wall_breach");
  assert.equal(nibWallPlan.exceptions.length, 0);
});

test("Wave 2.5 P0-14 Ledger (8): auto-connected fence/stair/wall match, manual property edits caught, enabled+rejected same-voxel ownership, pending tick conflict, and baseSiteIdentity mismatch", () => {
  const mcSnap = loadMc12111Snapshot();

  // --- (a) Auto-connected oak_fence (east=true), oak_stairs (shape=outer_right), and cobblestone_wall ---
  const baseA = makeIr({ x: 8, y: 5, z: 8 });
  baseA.set(3, 1, 2, "minecraft:oak_fence", { east: "false", north: "false", south: "false", waterlogged: "false", west: "false" });
  baseA.set(3, 1, 5, "minecraft:oak_stairs", { facing: "north", half: "bottom", shape: "straight", waterlogged: "false" });
  baseA.set(6, 1, 2, "minecraft:cobblestone_wall", { east: "none", north: "none", south: "none", up: "true", waterlogged: "false", west: "none" });

  // Previous patch places ONLY stone at (4,1,2), east-facing stair at (3,1,4), and stone at (5,1,2)
  const patchA: GroupedPatchArtifact = {
    schemaVersion: 1,
    artifactId: "patch_p014_conn",
    projectId: "proj_01400140",
    expectedRevision: 1,
    producer: "script_apply",
    baseSiteIdentity: computeSiteIdentityDigest(baseA.ir, "f".repeat(64)),
    coordinateFrame: {
      origin: { ...baseA.ir.originalFrame.originalPosition },
      signedSize: { ...baseA.ir.originalFrame.originalSignedSize },
      negativeShift: { ...baseA.ir.originalFrame.negativeShift },
    },
    palette: [
      makeBlockState("minecraft:air"),
      makeBlockState("minecraft:stone"),
      makeBlockState("minecraft:oak_stairs", { facing: "east", half: "bottom", shape: "straight", waterlogged: "false" }),
    ],
    groups: [
      {
        groupId: "add_neighbors",
        order: 0,
        description: "Place blocks adjacent to existing fence, stairs, and wall",
        ops: [
          { pos: { x: 4, y: 1, z: 2 }, expectedOldPresence: VoxelPresence.AIR, newPresence: VoxelPresence.BLOCK, newStateIdx: 1 },
          { pos: { x: 3, y: 1, z: 4 }, expectedOldPresence: VoxelPresence.AIR, newPresence: VoxelPresence.BLOCK, newStateIdx: 2 },
          { pos: { x: 5, y: 1, z: 2 }, expectedOldPresence: VoxelPresence.AIR, newPresence: VoxelPresence.BLOCK, newStateIdx: 1 },
        ],
      },
    ],
  };

  // Materialize using Renoblock's own postEditSnap2Hop (exact P0-14 scenario: workbench output used as live site!)
  const directA = cloneIrWithBlockEdits(baseA.ir, [
    [4, 1, 2, "minecraft:stone"],
    [3, 1, 4, "minecraft:oak_stairs", { facing: "east", half: "bottom", shape: "straight", waterlogged: "false" }],
    [5, 1, 2, "minecraft:stone"],
  ]);
  const editedSetA = new Set<number>([
    voxelIndex(4, 1, 2, baseA.ir.size),
    voxelIndex(3, 1, 4, baseA.ir.size),
    voxelIndex(5, 1, 2, baseA.ir.size),
  ]);
  const greenMaskA = new Uint8Array(baseA.ir.size.x * baseA.ir.size.y * baseA.ir.size.z).fill(PermissionCode.GREEN);
  const materializedA = postEditSnap2Hop(directA, editedSetA, greenMaskA, new Set(), mcSnap);

  // Verify postEditSnap2Hop actually flipped fence east=true, stair shape=outer_right, and wall west=low!
  assert.equal(materializedA.palette[materializedA.paletteIndices[voxelIndex(3, 1, 2, baseA.ir.size)]!]?.properties.east, "true");
  assert.equal(materializedA.palette[materializedA.paletteIndices[voxelIndex(3, 1, 5, baseA.ir.size)]!]?.properties.shape, "outer_right");
  assert.equal(materializedA.palette[materializedA.paletteIndices[voxelIndex(6, 1, 2, baseA.ir.size)]!]?.properties.west, "low");

  // Reconcile WITHOUT passing lastMaterializedIr (auto-computed via postEditSnap2Hop) AND WITH passing lastMaterializedIr
  for (const passMat of [false, true]) {
    const rep = reconcileConstructionLedger({
      lastConfirmedBaseIr: baseA.ir,
      previousPatch: patchA,
      ...(passMat ? { lastMaterializedIr: materializedA } : {}),
      currentLiveSiteIr: materializedA,
      snapshot: mcSnap,
    });
    assert.equal(rep.frameAligned, true);
    assert.equal(rep.summary.playerHandEditedCount, 0, `Auto-connected neighbors must produce 0 false player_hand_edited (passMat=${passMat})`);
    assert.equal(rep.protectedHandEditPositions.length, 0);
    assert.equal(rep.summary.canAutoContinue, true);
    const byPos = new Map(rep.entries.map((e) => [posKey(e.pos.x, e.pos.y, e.pos.z), e]));
    assert.equal(byPos.get(posKey(4, 1, 2))?.status, "built_as_planned");
    assert.equal(byPos.get(posKey(3, 1, 2))?.status, "built_as_planned");
    assert.equal(byPos.get(posKey(3, 1, 2))?.note, "derived_connection_match");
    assert.equal(byPos.get(posKey(3, 1, 5))?.status, "built_as_planned");
    assert.equal(byPos.get(posKey(3, 1, 5))?.note, "derived_connection_match");
    assert.equal(byPos.get(posKey(6, 1, 2))?.status, "built_as_planned");
    assert.equal(byPos.get(posKey(6, 1, 2))?.note, "derived_connection_match");
  }

  // Genuine player changes on those same neighbors MUST STILL be caught as player_hand_edited!
  const handEditedConn = cloneIrWithBlockEdits(materializedA, [
    // Waterlogged fence (non-connection property changed!)
    [3, 1, 2, "minecraft:oak_fence", { east: "true", north: "false", south: "false", waterlogged: "true", west: "false" }],
    // Rotated stair facing (facing changed from north -> south!)
    [3, 1, 5, "minecraft:oak_stairs", { facing: "south", half: "bottom", shape: "outer_right", waterlogged: "false" }],
    // Changed wall blockId (cobblestone_wall -> stone_brick_wall!)
    [6, 1, 2, "minecraft:stone_brick_wall", { east: "none", north: "none", south: "none", up: "true", waterlogged: "false", west: "low" }],
  ]);
  const handConnRep = reconcileConstructionLedger({
    lastConfirmedBaseIr: baseA.ir,
    previousPatch: patchA,
    lastMaterializedIr: materializedA,
    currentLiveSiteIr: handEditedConn,
    snapshot: mcSnap,
  });
  assert.equal(handConnRep.summary.playerHandEditedCount, 3, "Manual waterlogged/facing/blockId edits must remain player_hand_edited");
  const handByPos = new Map(handConnRep.entries.map((e) => [posKey(e.pos.x, e.pos.y, e.pos.z), e]));
  assert.equal(handByPos.get(posKey(3, 1, 2))?.status, "player_hand_edited");
  assert.equal(handByPos.get(posKey(3, 1, 5))?.status, "player_hand_edited");
  assert.equal(handByPos.get(posKey(6, 1, 2))?.status, "player_hand_edited");

  // --- (b) Same-voxel overlap: A=stone (enabled) + B=gold_block (permanently_rejected) ---
  const baseB = makeIr({ x: 5, y: 4, z: 5 });
  baseB.set(2, 1, 2, "minecraft:dirt");
  const liveBStone = makeIr({ x: 5, y: 4, z: 5 });
  liveBStone.set(2, 1, 2, "minecraft:stone");
  const liveBGold = makeIr({ x: 5, y: 4, z: 5 });
  liveBGold.set(2, 1, 2, "minecraft:gold_block");

  const patchB: GroupedPatchArtifact = {
    schemaVersion: 1,
    artifactId: "patch_p014_overlap_reject",
    projectId: "proj_01400141",
    expectedRevision: 1,
    producer: "script_apply",
    baseSiteIdentity: computeSiteIdentityDigest(baseB.ir, "a".repeat(64)),
    coordinateFrame: {
      origin: { ...baseB.ir.originalFrame.originalPosition },
      signedSize: { ...baseB.ir.originalFrame.originalSignedSize },
      negativeShift: { ...baseB.ir.originalFrame.negativeShift },
    },
    palette: [
      makeBlockState("minecraft:air"),
      makeBlockState("minecraft:dirt"),
      makeBlockState("minecraft:stone"),
      makeBlockState("minecraft:gold_block"),
    ],
    groups: [
      {
        groupId: "group_a_stone",
        order: 0,
        description: "Accepted stone",
        ops: [{ pos: { x: 2, y: 1, z: 2 }, expectedOldPresence: VoxelPresence.BLOCK, expectedOldStateIdx: 1, newPresence: VoxelPresence.BLOCK, newStateIdx: 2 }],
      },
      {
        groupId: "group_b_gold",
        order: 1,
        description: "Rejected gold overwrite",
        ops: [{ pos: { x: 2, y: 1, z: 2 }, expectedOldPresence: VoxelPresence.BLOCK, expectedOldStateIdx: 1, newPresence: VoxelPresence.BLOCK, newStateIdx: 3 }],
      },
    ],
  };

  const overlapStoneRep = reconcileConstructionLedger({
    lastConfirmedBaseIr: baseB.ir,
    previousPatch: patchB,
    permanentlyRejectedGroupIds: ["group_b_gold"],
    currentLiveSiteIr: liveBStone.ir,
    snapshot: mcSnap,
  });
  assert.equal(overlapStoneRep.frameAligned, true);
  assert.equal(overlapStoneRep.entries.length, 1);
  assert.equal(overlapStoneRep.entries[0]?.status, "built_as_planned");
  assert.equal(overlapStoneRep.entries[0]?.ownerGroupId, "group_a_stone");
  assert.equal(overlapStoneRep.entries[0]?.decisionState, "enabled");
  assert.equal(overlapStoneRep.summary.playerHandEditedCount, 0);
  assert.equal(overlapStoneRep.summary.canAutoContinue, true);

  // If live site has the rejected gold_block instead -> ambiguous_conflict (permanently_rejected_manually_built)!
  const overlapGoldRep = reconcileConstructionLedger({
    lastConfirmedBaseIr: baseB.ir,
    previousPatch: patchB,
    permanentlyRejectedGroupIds: ["group_b_gold"],
    currentLiveSiteIr: liveBGold.ir,
    snapshot: mcSnap,
  });
  assert.equal(overlapGoldRep.entries[0]?.status, "ambiguous_conflict");
  assert.equal(overlapGoldRep.entries[0]?.reason, "permanently_rejected_manually_built");
  assert.equal(overlapGoldRep.summary.canAutoContinue, false);

  // --- (c) Pending block tick & pending fluid tick mutation -> ambiguous_conflict (sidecar_modified) ---
  const liveTickMutated = makeIr({ x: 5, y: 4, z: 5 });
  liveTickMutated.set(2, 1, 2, "minecraft:stone");
  liveTickMutated.pendingBlockTicks.push({ Block: "minecraft:repeater", Priority: 0, SubTick: 0, Time: 4, x: 1, y: 1, z: 1 });
  const tickRep = reconcileConstructionLedger({
    lastConfirmedBaseIr: baseB.ir,
    previousPatch: patchB,
    permanentlyRejectedGroupIds: ["group_b_gold"],
    currentLiveSiteIr: liveTickMutated.ir,
    snapshot: mcSnap,
  });
  assert.equal(tickRep.frameAligned, true);
  const tickEntry = tickRep.entries.find((e) => e.pos.x === 1 && e.pos.y === 1 && e.pos.z === 1);
  assert.ok(tickEntry, "Mutated pendingBlockTick voxel must appear in ledger");
  assert.equal(tickEntry.status, "ambiguous_conflict");
  assert.equal(tickEntry.reason, "sidecar_modified");
  assert.equal(tickEntry.sidecarChanged, true);
  assert.equal(tickRep.summary.hasBlockingConflicts, true);
  assert.equal(tickRep.summary.canAutoContinue, false);

  const liveFluidTickMutated = makeIr({ x: 5, y: 4, z: 5 });
  liveFluidTickMutated.set(2, 1, 2, "minecraft:stone");
  liveFluidTickMutated.pendingFluidTicks.push({ Fluid: "minecraft:water", Priority: 0, SubTick: 0, Time: 5, x: 3, y: 2, z: 3 });
  const fluidTickRep = reconcileConstructionLedger({
    lastConfirmedBaseIr: baseB.ir,
    previousPatch: patchB,
    permanentlyRejectedGroupIds: ["group_b_gold"],
    currentLiveSiteIr: liveFluidTickMutated.ir,
    snapshot: mcSnap,
  });
  const fluidTickEntry = fluidTickRep.entries.find((e) => e.pos.x === 3 && e.pos.y === 2 && e.pos.z === 3);
  assert.equal(fluidTickEntry?.status, "ambiguous_conflict");
  assert.equal(fluidTickEntry?.reason, "sidecar_modified");
  assert.equal(fluidTickRep.summary.canAutoContinue, false);

  // --- (d) Mismatched previousPatch.baseSiteIdentity -> halts safely (frameAligned=false, canAutoContinue=false) ---
  const differentBase = makeIr({ x: 5, y: 4, z: 5 });
  differentBase.set(2, 1, 2, "minecraft:cobblestone"); // differs from baseB (dirt), so compositeDigest differs!
  const mismatchIdentityRep = reconcileConstructionLedger({
    lastConfirmedBaseIr: differentBase.ir,
    previousPatch: patchB,
    permanentlyRejectedGroupIds: ["group_b_gold"],
    currentLiveSiteIr: liveBStone.ir,
    snapshot: mcSnap,
  });
  assert.equal(mismatchIdentityRep.frameAligned, false);
  assert.equal(mismatchIdentityRep.summary.hasBlockingConflicts, true);
  assert.equal(mismatchIdentityRep.summary.canAutoContinue, false);
  assert.ok(mismatchIdentityRep.ambiguousConflicts[0]?.reason?.includes("base_site_identity_mismatch"));
});
