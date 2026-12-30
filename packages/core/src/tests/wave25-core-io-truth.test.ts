import assert from "node:assert/strict";
import test from "node:test";
import {
  makeBlockState,
  PermissionCode,
  voxelIndex,
  VoxelPresence,
  type CanonicalVoxelIR,
  type DesensitizedBlockEntityMeta,
  type DesensitizedEntityMeta,
  type GroupedPatchArtifact,
  type Size3,
} from "@renoblock/contracts";
import {
  createBoundedPaletteInterner,
  expandVolumeBounds,
  loadMc12111Snapshot,
  MAX_LITEMATIC_PALETTE_LENGTH,
  readLitematic,
  writeLitematic,
} from "@renoblock/io";
import {
  auditSurvival,
  collectBaseDefectFingerprints,
  computeBlockLight3D,
  computeDeliveryBom,
  computeSiteIdentityDigest,
  computeTopologicalPermissionMask,
  convertScriptResultToGroupedPatch,
  createBaseAnalysisSnapshot,
  getHangingEntityFootprint,
  materializeGroupedPatch,
  postEditSnap2Hop,
  RenoblockScriptContext,
  settleIndirectConnections,
  trialRevertGroup,
  trialRevertGroupedPatch,
} from "../index.js";

function makeIr(size: Size3, fillPresence: number = VoxelPresence.AIR) {
  const vol = size.x * size.y * size.z;
  const palette = [makeBlockState("minecraft:air")];
  const pMap = new Map<string, number>([["minecraft:air", 0]]);
  const presence = new Uint8Array(vol).fill(fillPresence);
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

  const setPresence = (x: number, y: number, z: number, pres: number) => {
    const i = voxelIndex(x, y, z, size);
    presence[i] = pres;
    paletteIndices[i] = 0;
  };

  const blockEntities: Array<{
    pos: { x: number; y: number; z: number };
    meta: DesensitizedBlockEntityMeta;
    rawNbt: unknown;
  }> = [];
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
      regionName: "Wave25Truth",
      originalPosition: { x: 0, y: 64, z: 0 },
      originalSignedSize: { ...size },
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    sidecar: { blockEntities, entities, pendingBlockTicks, pendingFluidTicks },
  };

  return { ir, set, setPresence, blockEntities, entities, pendingBlockTicks, pendingFluidTicks };
}

test("Wave 2.5 P0-01: Full-chain UNSET/SKIP protection across export, locks, script-ctx, indirect-impact & audit", async () => {
  const mcSnap = loadMc12111Snapshot();
  const m = makeIr({ x: 6, y: 5, z: 6 });
  for (let x = 0; x < 6; x++) {
    for (let z = 0; z < 6; z++) m.set(x, 0, z, "minecraft:stone");
  }
  // Mark (2,1,2) UNSET and (3,1,2) SKIP
  m.setPresence(2, 1, 2, VoxelPresence.UNSET);
  m.setPresence(3, 1, 2, VoxelPresence.SKIP);
  // Place packed_ice under UNSET at (2,0,2) and a piston facing UNSET at (1,1,2)
  m.set(2, 0, 2, "minecraft:packed_ice");
  m.set(1, 1, 2, "minecraft:piston", { facing: "east", extended: "false" });
  // Place a GREEN oak_fence at (2,1,3) bordering UNSET (2,1,2) on its north face
  m.set(2, 1, 3, "minecraft:oak_fence", {
    north: "false",
    south: "false",
    east: "false",
    west: "false",
    waterlogged: "false",
  });

  // 1) writeLitematic rejects UNSET/SKIP by default with exact count & first coordinate
  await assert.rejects(
    () => writeLitematic(m.ir),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes("UNSET_VOXELS_IN_EXPORT"), err.message);
      assert.ok(err.message.includes("2 UNSET/SKIP"), err.message);
      assert.ok(err.message.includes("(2,1,2)"), err.message);
      return true;
    },
  );
  // Opt-in { allowUnsetAsAir: true } succeeds explicitly
  const exported = await writeLitematic(m.ir, { allowUnsetAsAir: true });
  const reread = await readLitematic(exported);
  assert.equal(reread.presence[voxelIndex(2, 1, 2, reread.size)], VoxelPresence.AIR);

  // 2) locks.ts marks UNSET/SKIP as READONLY("unknown_coverage_unset") and never assumes confirmed dry air
  const { snapshot, lockResult } = createBaseAnalysisSnapshot(m.ir, { snapshot: mcSnap });
  const unsetIdx = voxelIndex(2, 1, 2, m.ir.size);
  const skipIdx = voxelIndex(3, 1, 2, m.ir.size);
  assert.equal(lockResult.permissionMask[unsetIdx], PermissionCode.READONLY);
  assert.equal(lockResult.lockReasons.get(unsetIdx), "unknown_coverage_unset");
  assert.equal(lockResult.permissionMask[skipIdx], PermissionCode.READONLY);
  assert.equal(lockResult.lockReasons.get(skipIdx), "unknown_coverage_unset");
  // Packed ice directly under UNSET must NOT be classified as ice_boatway_surface (unknown != confirmed 2-tall air)
  assert.notEqual(
    lockResult.lockReasons.get(voxelIndex(2, 0, 2, m.ir.size)),
    "ice_boatway_surface",
  );

  // 3) script-ctx: isAir() is false for UNSET/SKIP; writes are blocked with exact RejectedOpDetail
  const ctx = new RenoblockScriptContext(m.ir, snapshot, 42, mcSnap, lockResult);
  assert.equal(ctx.isAir(2, 1, 2), false, "UNSET must not report isAir=true");
  assert.equal(ctx.isAir(3, 1, 2), false, "SKIP must not report isAir=true");
  assert.equal(ctx.isAir(4, 1, 4), true, "Confirmed AIR must still report isAir=true");
  ctx.inGroup("g/try_unset", () => {
    assert.equal(ctx.set(2, 1, 2, "minecraft:stone"), false);
    assert.equal(ctx.safeSet(3, 1, 2, "minecraft:stone"), false);
    assert.equal(ctx.clear(2, 1, 2), false);
    assert.equal(ctx.placeAttached(2, 1, 2, "minecraft:torch"), false);
  });
  const sum = ctx.getExecutionSummary();
  assert.equal(sum.blockedByLockCount, 4);
  assert.equal(sum.preSkippedCount, 4);
  assert.equal(sum.rejectedOpsSample?.length, 4);
  assert.equal(sum.rejectedOpsSample?.[0]?.reason, "unknown_coverage_unset");
  assert.deepEqual(sum.rejectedOpsSample?.[0]?.pos, { x: 2, y: 1, z: 2 });

  // 4) materializeGroupedPatch rejects UNSET writes EVEN if given an all-GREEN permission mask
  const baseDigest = computeSiteIdentityDigest(m.ir, "1".repeat(64));
  const unsetPatch: GroupedPatchArtifact = {
    schemaVersion: 1,
    artifactId: "patch_unset_write",
    projectId: "proj_00000001",
    expectedRevision: 1,
    producer: "external_patch",
    baseSiteIdentity: baseDigest,
    coordinateFrame: {
      origin: { x: 0, y: 64, z: 0 },
      signedSize: m.ir.size,
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    palette: [makeBlockState("minecraft:stone")],
    groups: [
      {
        groupId: "g/write_unset",
        order: 0,
        description: "Attempt write into UNSET",
        ops: [{ pos: { x: 2, y: 1, z: 2 }, newPresence: VoxelPresence.BLOCK, newStateIdx: 0 }],
      },
    ],
  };
  const emptyMaskLock = {
    permissionMask: new Uint8Array(m.ir.presence.length),
    lockReasons: new Map<number, string>(),
    observerWatchedIndices: new Set<number>(),
    stats: { red: 0, yellow: 0, orangeReskin: 0, customState: 0, readonly: 0, green: m.ir.presence.length },
  };
  const matUnset = materializeGroupedPatch(m.ir, unsetPatch, emptyMaskLock, {
    baseSiteIdentity: baseDigest,
    snapshot: mcSnap,
  });
  assert.equal(matUnset.impact.allRequestedPromisesMet, false);
  assert.equal(matUnset.impact.blockedByLockCount, 1);
  assert.equal(matUnset.impact.rejectedOpsSample?.[0]?.reason, "unknown_coverage_unset");

  // 5) indirect-impact: connection-family fence bordering UNSET emits `unknown_neighbor` and pauses!
  const direct = makeIr({ x: 6, y: 5, z: 6 });
  for (let x = 0; x < 6; x++) for (let z = 0; z < 6; z++) direct.set(x, 0, z, "minecraft:stone");
  direct.setPresence(2, 1, 2, VoxelPresence.UNSET);
  direct.setPresence(3, 1, 2, VoxelPresence.SKIP);
  direct.set(2, 0, 2, "minecraft:packed_ice");
  direct.set(1, 1, 2, "minecraft:piston", { facing: "east", extended: "false" });
  direct.set(2, 1, 3, "minecraft:oak_fence", {
    north: "false",
    south: "false",
    east: "false",
    west: "false",
    waterlogged: "false",
  });
  // Explicit edit places stone on east side (3,1,3) of fence (2,1,3), which borders UNSET (2,1,2) on north
  direct.set(3, 1, 3, "minecraft:stone");
  const settled = settleIndirectConnections({
    baseIr: m.ir,
    directIr: direct.ir,
    explicitChangedIndices: new Set([voxelIndex(3, 1, 3, direct.ir.size)]),
    permissionMask: lockResult.permissionMask,
    lockReasons: lockResult.lockReasons,
    snapshot: mcSnap,
  });
  assert.equal(settled.pausedRiskBranches.length, 1);
  assert.equal(settled.pausedRiskBranches[0]!.kind, "unknown_neighbor");
  assert.deepEqual(settled.pausedRiskBranches[0]!.affectedPos, { x: 2, y: 1, z: 3 });
  assert.equal(
    settled.ir.palette[settled.ir.paletteIndices[voxelIndex(2, 1, 3, direct.ir.size)]!]!.properties.east,
    "false",
    "Fence bordering UNSET must remain paused and unmutated",
  );

  // 6) audit.ts: unanchored block bordering UNSET emits UNVERIFIED_UNSET_COVERAGE (not false FLOATING_26ADJ),
  // and overwriting an UNSET cell emits UNVERIFIED_UNSET_COVERAGE ERROR
  const auditCand = makeIr({ x: 6, y: 5, z: 6 });
  for (let x = 0; x < 6; x++) for (let z = 0; z < 6; z++) auditCand.set(x, 0, z, "minecraft:stone");
  auditCand.setPresence(2, 1, 2, VoxelPresence.UNSET);
  auditCand.set(2, 2, 2, "minecraft:stone"); // Unanchored block directly above UNSET (2,1,2)
  const auditRep = auditSurvival(
    m.ir,
    auditCand.ir,
    snapshot,
    new Set([voxelIndex(2, 2, 2, auditCand.ir.size)]),
    mcSnap,
  );
  assert.equal(auditRep.offline_checks.passed, false);
  assert.equal(
    auditRep.offline_checks.new_regressions.some((f) => f.ruleId === "UNVERIFIED_UNSET_COVERAGE"),
    true,
    "Unanchored block bordering UNSET must emit UNVERIFIED_UNSET_COVERAGE ERROR",
  );
  assert.equal(
    auditRep.offline_checks.new_regressions.some((f) => f.ruleId === "FLOATING_26ADJ"),
    false,
    "Must NOT misclassify UNSET-adjacent block as confirmed FLOATING_26ADJ",
  );
});

test("Wave 2.5 Command-Block & Special-Block Smart Grading: active RED vs creative isolated GREEN+notice vs survival RED", () => {
  const mcSnap = loadMc12111Snapshot();
  const m = makeIr({ x: 14, y: 4, z: 6 });
  for (let x = 0; x < 14; x++) for (let z = 0; z < 6; z++) m.set(x, 0, z, "minecraft:stone");

  // 1) Active command_block with non-empty Command at (1,1,1) + chained empty chain_command_block at (2,1,1)
  m.set(1, 1, 1, "minecraft:command_block");
  m.blockEntities.push({
    pos: { x: 1, y: 1, z: 1 },
    meta: { id: "minecraft:command_block", pos: { x: 1, y: 1, z: 1 }, isNonEmpty: false, hasSignText: false },
    rawNbt: { id: "minecraft:command_block", Command: "say hello", auto: 0 },
  });
  m.set(2, 1, 1, "minecraft:chain_command_block");
  m.blockEntities.push({
    pos: { x: 2, y: 1, z: 1 },
    meta: { id: "minecraft:chain_command_block", pos: { x: 2, y: 1, z: 1 }, isNonEmpty: false, hasSignText: false },
    rawNbt: { id: "minecraft:chain_command_block", Command: "", auto: 0 },
  });

  // 2) Active repeating_command_block with auto=1 at (4,1,1)
  m.set(4, 1, 1, "minecraft:repeating_command_block");
  m.blockEntities.push({
    pos: { x: 4, y: 1, z: 1 },
    meta: { id: "minecraft:repeating_command_block", pos: { x: 4, y: 1, z: 1 }, isNonEmpty: false, hasSignText: false },
    rawNbt: { id: "minecraft:repeating_command_block", Command: "", auto: 1 },
  });

  // 3) Empty command_block adjacent to redstone_wire at (6,1,1)
  m.set(6, 1, 1, "minecraft:command_block");
  m.set(7, 1, 1, "minecraft:redstone_wire", { east: "none", north: "none", south: "none", west: "none", power: "0" });

  // 4) Active structure_block with non-empty name at (9,1,1) & active jigsaw adjacent to lever at (11,1,1)
  m.set(9, 1, 1, "minecraft:structure_block");
  m.blockEntities.push({
    pos: { x: 9, y: 1, z: 1 },
    meta: { id: "minecraft:structure_block", pos: { x: 9, y: 1, z: 1 }, isNonEmpty: false, hasSignText: false },
    rawNbt: { id: "minecraft:structure_block", name: "minecraft:tower" },
  });
  m.set(11, 1, 1, "minecraft:jigsaw");
  m.set(12, 1, 1, "minecraft:lever", { face: "floor", facing: "north", powered: "false" });

  // 5) Isolated empty decorative special blocks along z=4 (zero redstone, empty Command/name/target/pool, auto=0)
  m.set(1, 1, 4, "minecraft:command_block"); // with empty BE
  m.blockEntities.push({
    pos: { x: 1, y: 1, z: 4 },
    meta: { id: "minecraft:command_block", pos: { x: 1, y: 1, z: 4 }, isNonEmpty: false, hasSignText: false },
    rawNbt: { id: "minecraft:command_block", Command: "", auto: 0 },
  });
  m.set(3, 1, 4, "minecraft:command_block"); // without BE
  m.set(5, 1, 4, "minecraft:structure_block");
  m.set(7, 1, 4, "minecraft:jigsaw");

  // 6) barrier & light at (9,1,4) & (11,1,4) -> ALWAYS RED in BOTH profiles!
  m.set(9, 1, 4, "minecraft:barrier");
  m.set(11, 1, 4, "minecraft:light", { level: "15", waterlogged: "false" });

  const surv = computeTopologicalPermissionMask(m.ir, mcSnap, { buildProfile: "survival_base" });
  const crea = computeTopologicalPermissionMask(m.ir, mcSnap, { buildProfile: "creative_landmark" });

  // Active command blocks -> RED ("active_command_block") in BOTH profiles
  for (const [x, y, z] of [[1, 1, 1], [2, 1, 1], [4, 1, 1], [6, 1, 1]] as const) {
    const vi = voxelIndex(x, y, z, m.ir.size);
    assert.equal(surv.permissionMask[vi], PermissionCode.RED, `survival active cmd (${x},${y},${z})`);
    assert.equal(surv.lockReasons.get(vi), "active_command_block");
    assert.equal(crea.permissionMask[vi], PermissionCode.RED, `creative active cmd (${x},${y},${z})`);
    assert.equal(crea.lockReasons.get(vi), "active_command_block");
  }
  // Active structure_block & jigsaw -> RED in BOTH profiles
  for (const [x, y, z] of [[9, 1, 1], [11, 1, 1]] as const) {
    const vi = voxelIndex(x, y, z, m.ir.size);
    assert.equal(surv.permissionMask[vi], PermissionCode.RED);
    assert.equal(crea.permissionMask[vi], PermissionCode.RED);
  }
  // Barrier & light -> RED in BOTH profiles
  for (const [x, y, z] of [[9, 1, 4], [11, 1, 4]] as const) {
    const vi = voxelIndex(x, y, z, m.ir.size);
    assert.equal(surv.permissionMask[vi], PermissionCode.RED);
    assert.equal(crea.permissionMask[vi], PermissionCode.RED);
  }

  // Isolated empty command/structure/jigsaw:
  // survival_base -> RED ("protected_special_block:..."), no decorative notice
  assert.equal(surv.decorativeSpecialBlockNotice, undefined);
  for (const [x, y, z] of [[1, 1, 4], [3, 1, 4], [5, 1, 4], [7, 1, 4]] as const) {
    const vi = voxelIndex(x, y, z, m.ir.size);
    assert.equal(surv.permissionMask[vi], PermissionCode.RED);
    assert.ok(surv.lockReasons.get(vi)?.startsWith("protected_special_block"));
  }
  // creative_landmark -> GREEN + decorativeSpecialBlockNotice with count=4 and samplePositions!
  assert.ok(crea.decorativeSpecialBlockNotice);
  assert.equal(crea.decorativeSpecialBlockNotice.count, 4);
  assert.equal(crea.decorativeSpecialBlockNotice.samplePositions.length, 4);
  for (const [x, y, z] of [[1, 1, 4], [3, 1, 4], [5, 1, 4], [7, 1, 4]] as const) {
    const vi = voxelIndex(x, y, z, m.ir.size);
    assert.equal(crea.permissionMask[vi], PermissionCode.GREEN, `creative decorative special (${x},${y},${z}) must be GREEN`);
  }
});

test("Wave 2.5 P0-02 & P1-12: preSkippedCount, RejectedOpDetail, placeAttached, atomic setDoor/setBed, modifiedCandidateStateCount & painting clamp", () => {
  const mcSnap = loadMc12111Snapshot();
  const m = makeIr({ x: 8, y: 5, z: 6 });
  for (let x = 0; x < 8; x++) for (let z = 0; z < 6; z++) m.set(x, 0, z, "minecraft:stone");
  // Locked chest at (6,1,4)
  m.set(6, 1, 4, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
  // Locked barrier at (1,2,1) (upper door cell!) & locked barrier at (3,1,2) (bed head cell!)
  m.set(1, 2, 1, "minecraft:barrier");
  m.set(3, 1, 2, "minecraft:barrier");
  // Stone at (4,1,2) for modifiedCandidateStateCount fence snap test
  m.set(4, 1, 2, "minecraft:stone");

  const { snapshot, lockResult } = createBaseAnalysisSnapshot(m.ir, { snapshot: mcSnap });
  const ctx = new RenoblockScriptContext(m.ir, snapshot, 42, mcSnap, lockResult);

  ctx.inGroup("g/mixed", () => {
    assert.equal(ctx.set(1, 1, 3, "minecraft:stone"), true); // valid op
    assert.equal(ctx.safeSet(6, 1, 4, "minecraft:stone"), false); // locked chest
    assert.equal(ctx.set(2, 1, 3, "minecraft:nonexistent_block_xyz"), false); // invalid block
    assert.equal(ctx.placeAttached(5, 3, 3, "minecraft:lantern", { hanging: "true" }), false); // missing ceiling support
    // Atomic setDoor: upper cell (1,2,1) is RED barrier -> MUST NOT leave lower half-door at (1,1,1)!
    assert.equal(ctx.setDoor(1, 1, 1, "minecraft:oak_door", "north"), false);
    // Atomic setBed: head cell (3,1,2) is RED barrier -> MUST NOT leave foot half-bed at (3,1,1)!
    assert.equal(ctx.setBed(3, 1, 1, "minecraft:red_bed", "south"), false);
  });

  // Verify ZERO half-door and ZERO half-bed written to overlay or groups!
  assert.equal(ctx.currentAt(1, 1, 1), null, "Atomic setDoor must leave lower cell untouched when upper is locked");
  assert.equal(ctx.currentAt(3, 1, 1), null, "Atomic setBed must leave foot cell untouched when head is locked");

  const execSum = ctx.getExecutionSummary();
  assert.equal(execSum.preSkippedCount, 5);
  assert.equal(execSum.blockedOpsCount, 5);
  assert.equal(execSum.rejectedOpsSample?.length, 5);
  // Every rejected op has exact coordinate (never placeholder (0,0,0)!)
  const rejectedCoords = execSum.rejectedOpsSample!.map((r) => `${r.pos.x},${r.pos.y},${r.pos.z}`);
  assert.deepEqual(rejectedCoords, ["6,1,4", "2,1,3", "5,3,3", "1,2,1", "3,1,2"]);
  assert.equal(execSum.rejectedOpsSample![2]!.reason, "place_attached:missing_ceiling_support");

  // Materialize with preSkippedCount -> allRequestedPromisesMet MUST be false!
  const baseDigest = computeSiteIdentityDigest(m.ir, "2".repeat(64));
  const patch = convertScriptResultToGroupedPatch({
    projectId: "proj_00000002",
    expectedRevision: 1,
    baseIr: m.ir,
    baseSiteIdentity: baseDigest,
    groups: ctx.getGroups(),
  });
  const mat = materializeGroupedPatch(m.ir, patch, lockResult, {
    baseSiteIdentity: baseDigest,
    snapshot: mcSnap,
    preSkippedCount: execSum.preSkippedCount,
    preRejectedOpsSample: execSum.rejectedOpsSample,
  });
  assert.equal(mat.impact.allRequestedPromisesMet, false);
  assert.equal(mat.impact.preSkippedCount, 5);
  assert.ok(mat.impact.unverifiedReasons.includes("PRE_SKIPPED_OPS:5"));
  assert.equal(mat.impact.rejectedOpsSample?.length, 5);

  // Positive atomic setDoor & setBed control when both cells are GREEN
  const ctxOk = new RenoblockScriptContext(m.ir, snapshot, 42, mcSnap, lockResult);
  ctxOk.inGroup("g/ok_pair", () => {
    assert.equal(ctxOk.setDoor(5, 1, 1, "minecraft:oak_door", "north"), true);
    assert.equal(ctxOk.setBed(5, 1, 3, "minecraft:red_bed", "east"), true);
  });
  assert.equal(ctxOk.currentAt(5, 1, 1)?.properties.half, "lower");
  assert.equal(ctxOk.currentAt(5, 2, 1)?.properties.half, "upper");
  assert.equal(ctxOk.currentAt(5, 1, 3)?.properties.part, "foot");
  assert.equal(ctxOk.currentAt(6, 1, 3)?.properties.part, "head");

  // P0-02/P0-03 modifiedCandidateStateCount: fence placed with east=false next to stone at (4,1,2) -> snapped to east=true
  const fencePatch: GroupedPatchArtifact = {
    schemaVersion: 1,
    artifactId: "patch_fence_mod",
    projectId: "proj_00000002",
    expectedRevision: 1,
    producer: "external_patch",
    baseSiteIdentity: baseDigest,
    coordinateFrame: {
      origin: { x: 0, y: 64, z: 0 },
      signedSize: m.ir.size,
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    palette: [
      makeBlockState("minecraft:oak_fence", {
        east: "false",
        north: "false",
        south: "false",
        west: "false",
        waterlogged: "false",
      }),
    ],
    groups: [
      {
        groupId: "g/fence",
        order: 0,
        description: "Place unconnected fence next to stone",
        ops: [{ pos: { x: 3, y: 1, z: 2 }, newPresence: VoxelPresence.BLOCK, newStateIdx: 0 }],
      },
    ],
  };
  // Use (3,1,3) next to stone? Wait: (3,1,2) has barrier; place fence at (4,1,3) south of stone (4,1,2)!
  const fencePatchSouth: GroupedPatchArtifact = {
    ...fencePatch,
    groups: [
      {
        groupId: "g/fence",
        order: 0,
        description: "Place unconnected fence south of stone",
        ops: [{ pos: { x: 4, y: 1, z: 3 }, newPresence: VoxelPresence.BLOCK, newStateIdx: 0 }],
      },
    ],
  };
  const matModStrict = materializeGroupedPatch(m.ir, fencePatchSouth, lockResult, {
    baseSiteIdentity: baseDigest,
    snapshot: mcSnap,
  });
  assert.equal(matModStrict.impact.modifiedCandidateStateCount, 1);
  assert.equal(matModStrict.impact.allRequestedPromisesMet, false);
  assert.ok(matModStrict.impact.unverifiedReasons.includes("MODIFIED_CANDIDATE_STATES:1"));
  assert.equal(matModStrict.impact.modifiedCandidateSamples?.length, 1);
  assert.deepEqual(matModStrict.impact.modifiedCandidateSamples![0]!.pos, { x: 4, y: 1, z: 3 });
  assert.ok(matModStrict.impact.modifiedCandidateSamples![0]!.materializedStateStr.includes("north=true"));

  const matModOptIn = materializeGroupedPatch(m.ir, fencePatchSouth, lockResult, {
    baseSiteIdentity: baseDigest,
    snapshot: mcSnap,
    allowImplicitStateNormalization: true,
  });
  assert.equal(matModOptIn.impact.modifiedCandidateStateCount, 1);
  assert.equal(matModOptIn.impact.allRequestedPromisesMet, true);

  // P1-12: Malformed huge custom object painting dimensions clamp to 1..16 (max 256 cells, zero OOM!)
  const hugeFootprint = getHangingEntityFootprint({
    meta: {
      id: "minecraft:painting",
      pos: { x: 4, y: 2, z: 4 },
      anchor: { kind: "block_pos", pos: { x: 4, y: 2, z: 4 } },
      facing: "north",
    },
    rawNbt: { id: "minecraft:painting", variant: { width: 1_000_000, height: 1_000_000 } },
  });
  assert.equal(hugeFootprint.length, 256);
});

test("Wave 2.5 P0-04: Cross-group re-entry call order (A -> B -> A) and canonical air = 0 BOM", () => {
  const mcSnap = loadMc12111Snapshot();
  const m = makeIr({ x: 6, y: 4, z: 6 });
  for (let x = 0; x < 6; x++) for (let z = 0; z < 6; z++) m.set(x, 0, z, "minecraft:stone");
  const { snapshot, lockResult } = createBaseAnalysisSnapshot(m.ir, { snapshot: mcSnap });

  // 1) Cross-group re-entry: A(stone) -> B(gold_block) -> A(iron_block) on same voxel (2,1,2)
  const ctx = new RenoblockScriptContext(m.ir, snapshot, 42, mcSnap, lockResult);
  ctx.inGroup("grp/A", () => {
    assert.equal(ctx.set(2, 1, 2, "minecraft:stone"), true);
  });
  ctx.inGroup("grp/B", () => {
    assert.equal(ctx.set(2, 1, 2, "minecraft:gold_block"), true);
  });
  ctx.inGroup("grp/A", () => {
    assert.equal(ctx.set(2, 1, 2, "minecraft:iron_block"), true);
  });
  assert.equal(ctx.currentAt(2, 1, 2)?.blockId, "minecraft:iron_block");

  // Compile (materialize) matches ctx.currentAt 1:1
  const compiled = ctx.compile(lockResult);
  const vIdx = voxelIndex(2, 1, 2, compiled.ir.size);
  assert.equal(compiled.ir.palette[compiled.ir.paletteIndices[vIdx]!]!.blockId, "minecraft:iron_block");

  // GroupedPatchArtifact materialization ALSO matches ctx.currentAt 1:1!
  const baseDigest = computeSiteIdentityDigest(m.ir, "4".repeat(64));
  const patch = convertScriptResultToGroupedPatch({
    projectId: "proj_00000004",
    expectedRevision: 1,
    baseIr: m.ir,
    baseSiteIdentity: baseDigest,
    groups: ctx.getGroups(),
  });
  const matAll = materializeGroupedPatch(m.ir, patch, lockResult, {
    baseSiteIdentity: baseDigest,
    snapshot: mcSnap,
  });
  assert.equal(matAll.impact.allRequestedPromisesMet, true);
  assert.equal(matAll.impact.modifiedCandidateStateCount, 0);
  assert.equal(
    matAll.ir.palette[matAll.ir.paletteIndices[vIdx]!]!.blockId,
    "minecraft:iron_block",
    "A -> B -> A must materialize iron_block (last call), not gold_block",
  );

  // 2) Canonical air semantics: setting air / cave_air / void_air on AIR = 0 net changes & 0 BOM!
  const ctxAir = new RenoblockScriptContext(m.ir, snapshot, 42, mcSnap, lockResult);
  ctxAir.inGroup("grp/air_noop", () => {
    assert.equal(ctxAir.set(1, 1, 1, "minecraft:air"), true);
    assert.equal(ctxAir.set(2, 1, 1, "minecraft:cave_air"), true);
    assert.equal(ctxAir.set(3, 1, 1, "minecraft:void_air"), true);
  });
  const airPatch = convertScriptResultToGroupedPatch({
    projectId: "proj_00000004",
    expectedRevision: 1,
    baseIr: m.ir,
    baseSiteIdentity: baseDigest,
    groups: ctxAir.getGroups(),
  });
  const matAir = materializeGroupedPatch(m.ir, airPatch, lockResult, {
    baseSiteIdentity: baseDigest,
    snapshot: mcSnap,
  });
  assert.equal(matAir.impact.allRequestedPromisesMet, true);
  assert.equal(matAir.impact.explicitNetChangedCount, 0);
  assert.equal(matAir.impact.appliedDirectCount, 0);
  assert.equal(matAir.impact.noOpSameValueCount, 3);
  const bomAir = computeDeliveryBom(m.ir, matAir.ir, true, matAir.baseOffset);
  assert.deepEqual(bomAir.netPlace, []);
  assert.deepEqual(bomAir.demolish, []);

  // External patch sending newPresence=BLOCK with minecraft:cave_air on AIR -> still 0 BOM & 0 net changes!
  const extAirPatch: GroupedPatchArtifact = {
    schemaVersion: 1,
    artifactId: "patch_ext_air",
    projectId: "proj_00000004",
    expectedRevision: 1,
    producer: "external_patch",
    baseSiteIdentity: baseDigest,
    coordinateFrame: {
      origin: { x: 0, y: 64, z: 0 },
      signedSize: m.ir.size,
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    palette: [makeBlockState("minecraft:cave_air")],
    groups: [
      {
        groupId: "grp/ext_air",
        order: 0,
        description: "Set cave_air on air",
        ops: [{ pos: { x: 4, y: 1, z: 4 }, newPresence: VoxelPresence.BLOCK, newStateIdx: 0 }],
      },
    ],
  };
  const matExtAir = materializeGroupedPatch(m.ir, extAirPatch, lockResult, {
    baseSiteIdentity: baseDigest,
    snapshot: mcSnap,
  });
  assert.equal(matExtAir.impact.explicitNetChangedCount, 0);
  assert.equal(matExtAir.impact.noOpSameValueCount, 1);
  assert.deepEqual(computeDeliveryBom(m.ir, matExtAir.ir, true, matExtAir.baseOffset).netPlace, []);
});

test("Wave 2.5 P0-06: Absolute dependency closure in trialRevertGroup & trialRevertGroupedPatch", () => {
  const mcSnap = loadMc12111Snapshot();
  const m = makeIr({ x: 6, y: 4, z: 6 });
  for (let x = 0; x < 6; x++) for (let z = 0; z < 6; z++) m.set(x, 0, z, "minecraft:stone");
  const { snapshot, lockResult } = createBaseAnalysisSnapshot(m.ir, { snapshot: mcSnap });
  const baseDigest = computeSiteIdentityDigest(m.ir, "6".repeat(64));

  const ctx = new RenoblockScriptContext(m.ir, snapshot, 42, mcSnap, lockResult);
  ctx.inGroup("A", () => { ctx.set(1, 1, 1, "minecraft:stone"); });
  ctx.inGroup("B", () => { ctx.set(2, 1, 1, "minecraft:stone_bricks"); });
  ctx.inGroup("C", () => { ctx.set(4, 1, 4, "minecraft:oak_planks"); });

  const dependsOn = new Map<string, readonly string[]>([["B", ["A"]]]);
  const patch = convertScriptResultToGroupedPatch({
    projectId: "proj_00000006",
    expectedRevision: 1,
    baseIr: m.ir,
    baseSiteIdentity: baseDigest,
    groups: ctx.getGroups(),
    dependsOnByGroupId: dependsOn,
  });

  // Hide A, keep enabled B (depends on A!) and unrelated C -> trial-revert C!
  const enabledWithoutA = new Set<string>(["B", "C"]);
  const revPatchC = trialRevertGroupedPatch(snapshot, m.ir, patch, "C", lockResult, mcSnap, undefined, {
    baseSiteIdentity: baseDigest,
    currentlyEnabledGroupIds: enabledWithoutA,
  });
  assert.equal(
    revPatchC.remainingPromisesMet,
    false,
    "Trial-reverting C while enabled B already misses disabled prerequisite A MUST report remainingPromisesMet=false",
  );
  assert.ok(revPatchC.unmetRemainingGroupIds.includes("B"));
  assert.ok(revPatchC.unverifiedReasons?.includes("MISSING_GROUP_DEPENDENCY:B->A"));

  const revGroupC = trialRevertGroup(snapshot, m.ir, ctx.getGroups(), "C", lockResult, mcSnap, undefined, {
    currentlyEnabledGroupIds: enabledWithoutA,
    dependsOnByGroupId: dependsOn,
  });
  assert.equal(revGroupC.remainingPromisesMet, false);
  assert.ok(revGroupC.unmetRemainingGroupIds.includes("B"));
  assert.ok(revGroupC.unverifiedReasons?.includes("MISSING_GROUP_DEPENDENCY:B->A"));

  // Positive control: A & B & C all enabled -> trial-revert C keeps A+B intact -> remainingPromisesMet=true!
  const revCleanC = trialRevertGroupedPatch(snapshot, m.ir, patch, "C", lockResult, mcSnap, undefined, {
    baseSiteIdentity: baseDigest,
    currentlyEnabledGroupIds: new Set(["A", "B", "C"]),
  });
  assert.equal(revCleanC.remainingPromisesMet, true);
  assert.deepEqual(revCleanC.unmetRemainingGroupIds, []);
});

test("Wave 2.5 P0-10: Negative-expand old-defect fingerprint collision fixed + base-anchored banned coords", () => {
  const mcSnap = loadMc12111Snapshot();
  // Codex exact counterexample: 10x5x7 floor, pre-existing floating stone at (5,3,3)
  const base = makeIr({ x: 10, y: 5, z: 7 });
  for (let x = 0; x < 10; x++) for (let z = 0; z < 7; z++) base.set(x, 0, z, "minecraft:stone");
  base.set(5, 3, 3, "minecraft:stone"); // old floating defect

  const baseFps = collectBaseDefectFingerprints(base.ir, mcSnap);
  assert.ok(baseFps.has("FLOATING_26ADJ|5,3,3|minecraft:stone"));
  const { snapshot, lockResult } = createBaseAnalysisSnapshot(base.ir, {
    buildProfile: "survival_base",
    baseDefectFingerprints: baseFps,
    snapshot: mcSnap,
  });

  // Expand negatively at (-2, 0, 1) -> baseOffset = (2, 0, 0), and place NEW floating stone at base (3, 3, 3)
  // whose expanded array coordinate is (5, 3, 3) — colliding with base's old (5, 3, 3)!
  const ctx = new RenoblockScriptContext(base.ir, snapshot, 42, mcSnap, lockResult);
  ctx.expandBounds({ negX: 2 });
  ctx.inGroup("g/neg_expand_float", () => {
    assert.equal(ctx.set(-2, 0, 1, "minecraft:stone"), true);
    assert.equal(ctx.set(3, 3, 3, "minecraft:stone"), true);
  });
  const mat = ctx.compile(lockResult);
  assert.deepEqual(mat.baseOffset, { x: 2, y: 0, z: 0 });

  const rep = auditSurvival(base.ir, mat.ir, snapshot, mat.editedIndices, mcSnap, {
    baseOffset: mat.baseOffset,
  });
  assert.equal(rep.offline_checks.passed, false, "New floating stone at base (3,3,3) must NEVER be masked by base (5,3,3)");
  const newFloats = rep.offline_checks.new_regressions.filter((f) => f.ruleId === "FLOATING_26ADJ");
  assert.equal(newFloats.length, 1);
  assert.deepEqual(newFloats[0]!.pos, { x: 3, y: 3, z: 3 });
  assert.equal(newFloats[0]!.fingerprint, "FLOATING_26ADJ|3,3,3|minecraft:stone");

  const inheritedFloats = rep.offline_checks.inherited_warnings.filter((f) => f.ruleId === "FLOATING_26ADJ");
  assert.equal(inheritedFloats.length, 1);
  assert.deepEqual(inheritedFloats[0]!.pos, { x: 5, y: 3, z: 3 });

  // Also verify USER_BANNED_BLOCK under negative expand reports exact base-anchored pos & fingerprint
  const repBan = auditSurvival(base.ir, mat.ir, snapshot, mat.editedIndices, mcSnap, {
    baseOffset: mat.baseOffset,
    bannedBlockIds: ["minecraft:stone"],
  });
  const banNeg = repBan.offline_checks.new_regressions.find(
    (f) => f.ruleId === "USER_BANNED_BLOCK" && f.pos.x === -2 && f.pos.y === 0 && f.pos.z === 1,
  );
  assert.ok(banNeg, "USER_BANNED_BLOCK at (-2,0,1) must carry exact base-anchored coordinates");
  assert.equal(banNeg.fingerprint, "USER_BANNED_BLOCK|-2,0,1|banned:minecraft:stone");
});

test("Wave 2.5 P0-11: negativeShift distinguishes left vs right SiteIdentityDigest + volume budget & 65535 palette guard", () => {
  const mcSnap = loadMc12111Snapshot();
  const base = makeIr({ x: 1, y: 1, z: 1 });
  base.set(0, 0, 0, "minecraft:stone");
  const srcSha = "b".repeat(64);
  const baseDigest = computeSiteIdentityDigest(base.ir, srcSha);
  const { snapshot, lockResult } = createBaseAnalysisSnapshot(base.ir, { snapshot: mcSnap });

  // Expand left (-1,0,0) vs expand right (+1,0,0) -> identical 2x1x1 all-stone arrays, DIFFERENT effective origin!
  const ctxLeft = new RenoblockScriptContext(base.ir, snapshot, 42, mcSnap, lockResult);
  ctxLeft.expandBounds({ negX: 1 });
  ctxLeft.inGroup("g/left", () => { ctxLeft.set(-1, 0, 0, "minecraft:stone"); });
  const patchLeft = convertScriptResultToGroupedPatch({
    projectId: "proj_00000011",
    expectedRevision: 1,
    baseIr: base.ir,
    baseSiteIdentity: baseDigest,
    groups: ctxLeft.getGroups(),
  });
  const matLeft = materializeGroupedPatch(base.ir, patchLeft, lockResult, {
    baseSiteIdentity: baseDigest,
    snapshot: mcSnap,
  });

  const ctxRight = new RenoblockScriptContext(base.ir, snapshot, 42, mcSnap, lockResult);
  ctxRight.expandBounds({ posX: 1 });
  ctxRight.inGroup("g/right", () => { ctxRight.set(1, 0, 0, "minecraft:stone"); });
  const patchRight = convertScriptResultToGroupedPatch({
    projectId: "proj_00000011",
    expectedRevision: 1,
    baseIr: base.ir,
    baseSiteIdentity: baseDigest,
    groups: ctxRight.getGroups(),
  });
  const matRight = materializeGroupedPatch(base.ir, patchRight, lockResult, {
    baseSiteIdentity: baseDigest,
    snapshot: mcSnap,
  });

  assert.deepEqual(matLeft.ir.size, { x: 2, y: 1, z: 1 });
  assert.deepEqual(matRight.ir.size, { x: 2, y: 1, z: 1 });
  assert.notEqual(
    matLeft.impact.resultSiteDigest,
    matRight.impact.resultSiteDigest,
    "Left vs right expansion MUST produce distinct resultSiteDigest via negativeShift/effectiveMinCorner",
  );

  // Unified volume budget guard before allocation (throws VOXEL_LIMIT_EXCEEDED!)
  assert.throws(
    () => expandVolumeBounds(base.ir, { posX: 199, posY: 199, posZ: 199 }),
    /VOXEL_LIMIT_EXCEEDED/,
  );

  // Bounded palette interner: compacts unused entries cleanly, throws PALETTE_LIMIT_EXCEEDED when all 65535 are active (zero wraparound!)
  {
    const fullPalette = Array.from({ length: MAX_LITEMATIC_PALETTE_LENGTH }, (_, i) =>
      makeBlockState(`minecraft:synth_${i}`),
    );
    const presence = new Uint8Array(MAX_LITEMATIC_PALETTE_LENGTH).fill(VoxelPresence.BLOCK);
    const indices = new Uint16Array(MAX_LITEMATIC_PALETTE_LENGTH);
    for (let i = 0; i < MAX_LITEMATIC_PALETTE_LENGTH; i++) indices[i] = i;

    // Make last 5 entries unused -> compaction frees them and allows interning 2 new states!
    for (let i = MAX_LITEMATIC_PALETTE_LENGTH - 5; i < MAX_LITEMATIC_PALETTE_LENGTH; i++) {
      indices[i] = 0;
    }
    const internerComp = createBoundedPaletteInterner(fullPalette, indices, presence);
    const newA = internerComp.intern(makeBlockState("minecraft:stone"));
    const newB = internerComp.intern(makeBlockState("minecraft:granite"));
    assert.ok(newA < MAX_LITEMATIC_PALETTE_LENGTH);
    assert.ok(newB < MAX_LITEMATIC_PALETTE_LENGTH);
    assert.ok(fullPalette.length <= MAX_LITEMATIC_PALETTE_LENGTH);
  }
  {
    // All 65535 entries actively used -> attempting a 65536th entry MUST throw PALETTE_LIMIT_EXCEEDED!
    const fullPalette = Array.from({ length: MAX_LITEMATIC_PALETTE_LENGTH }, (_, i) =>
      makeBlockState(`minecraft:active_${i}`),
    );
    const presence = new Uint8Array(MAX_LITEMATIC_PALETTE_LENGTH).fill(VoxelPresence.BLOCK);
    const indices = new Uint16Array(MAX_LITEMATIC_PALETTE_LENGTH);
    for (let i = 0; i < MAX_LITEMATIC_PALETTE_LENGTH; i++) indices[i] = i;
    const internerFull = createBoundedPaletteInterner(fullPalette, indices, presence);
    assert.throws(
      () => internerFull.intern(makeBlockState("minecraft:stone")),
      /PALETTE_LIMIT_EXCEEDED/,
    );
    assert.equal(fullPalette.length, MAX_LITEMATIC_PALETTE_LENGTH);
  }
});

test("Wave 2.5 P0-12 (Audit): DOOR_REMOVED_OR_BROKEN catches replacing full door with glass or leaving half-door", () => {
  const mcSnap = loadMc12111Snapshot();
  const buildBase = () => {
    const m = makeIr({ x: 7, y: 5, z: 7 });
    for (let x = 0; x < 7; x++) for (let z = 0; z < 7; z++) m.set(x, 0, z, "minecraft:stone");
    m.set(3, 1, 3, "minecraft:oak_door", { facing: "north", half: "lower", hinge: "left", open: "false", powered: "false" });
    m.set(3, 2, 3, "minecraft:oak_door", { facing: "north", half: "upper", hinge: "left", open: "false", powered: "false" });
    return m;
  };

  const base = buildBase();
  const baseFps = collectBaseDefectFingerprints(base.ir, mcSnap);
  const { snapshot } = createBaseAnalysisSnapshot(base.ir, {
    buildProfile: "survival_base",
    baseDefectFingerprints: baseFps,
    snapshot: mcSnap,
  });

  // 1) Replace BOTH door halves with glass -> MUST fail with DOOR_REMOVED_OR_BROKEN!
  const glassCand = buildBase();
  glassCand.set(3, 1, 3, "minecraft:glass");
  glassCand.set(3, 2, 3, "minecraft:glass");
  const repGlass = auditSurvival(
    base.ir,
    glassCand.ir,
    snapshot,
    new Set([voxelIndex(3, 1, 3, base.ir.size), voxelIndex(3, 2, 3, base.ir.size)]),
    mcSnap,
  );
  assert.equal(repGlass.offline_checks.passed, false);
  assert.equal(
    repGlass.offline_checks.new_regressions.some((f) => f.ruleId === "DOOR_REMOVED_OR_BROKEN"),
    true,
    "Replacing an entire door with glass must fail DOOR_REMOVED_OR_BROKEN",
  );

  // 2) Replace only upper half with air (single half-door) -> MUST fail with DOOR_REMOVED_OR_BROKEN!
  const halfCand = buildBase();
  halfCand.set(3, 2, 3, "minecraft:air");
  const repHalf = auditSurvival(
    base.ir,
    halfCand.ir,
    snapshot,
    new Set([voxelIndex(3, 2, 3, base.ir.size)]),
    mcSnap,
  );
  assert.equal(repHalf.offline_checks.passed, false);
  assert.equal(
    repHalf.offline_checks.new_regressions.some((f) => f.ruleId === "DOOR_REMOVED_OR_BROKEN"),
    true,
    "Breaking a door into a single half must fail DOOR_REMOVED_OR_BROKEN",
  );

  // 3) Positive control: reskinning BOTH halves cleanly from oak_door -> spruce_door MUST pass!
  const reskinCand = buildBase();
  reskinCand.set(3, 1, 3, "minecraft:spruce_door", { facing: "north", half: "lower", hinge: "left", open: "false", powered: "false" });
  reskinCand.set(3, 2, 3, "minecraft:spruce_door", { facing: "north", half: "upper", hinge: "left", open: "false", powered: "false" });
  const repReskin = auditSurvival(
    base.ir,
    reskinCand.ir,
    snapshot,
    new Set([voxelIndex(3, 1, 3, base.ir.size), voxelIndex(3, 2, 3, base.ir.size)]),
    mcSnap,
  );
  assert.equal(
    repReskin.offline_checks.new_regressions.some((f) => f.ruleId === "DOOR_REMOVED_OR_BROKEN"),
    false,
    "Clean 2-half door material swap must pass",
  );
});

test("Wave 2.5 P1-07: Direct wall edit & wall removal on y=0 with boundaryTruncated=true pause + shared 4-family parity", () => {
  const mcSnap = loadMc12111Snapshot();
  // Codex exact counterexample: 5x4x5 box, (2,0,2) stone_brick_wall, (3,0,2) stone
  const base = makeIr({ x: 5, y: 4, z: 5 });
  base.set(2, 0, 2, "minecraft:stone_brick_wall", {
    east: "low",
    west: "none",
    north: "none",
    south: "none",
    up: "true",
    waterlogged: "false",
  });
  base.set(3, 0, 2, "minecraft:stone");

  const lockResult = computeTopologicalPermissionMask(base.ir, mcSnap);
  const baseDigest = computeSiteIdentityDigest(base.ir, "7".repeat(64));

  // Direct replacement of (2,0,2) with unconnected cobblestone_wall while boundaryTruncated=true
  const directWallPatch: GroupedPatchArtifact = {
    schemaVersion: 1,
    artifactId: "patch_direct_wall_edge",
    projectId: "proj_00000007",
    expectedRevision: 1,
    producer: "external_patch",
    baseSiteIdentity: baseDigest,
    coordinateFrame: {
      origin: { x: 0, y: 64, z: 0 },
      signedSize: base.ir.size,
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    palette: [
      makeBlockState("minecraft:cobblestone_wall", {
        east: "none",
        west: "none",
        north: "none",
        south: "none",
        up: "true",
        waterlogged: "false",
      }),
    ],
    groups: [
      {
        groupId: "g/direct_wall",
        order: 0,
        description: "Directly edit wall at y=0 boundary",
        ops: [{ pos: { x: 2, y: 0, z: 2 }, newPresence: VoxelPresence.BLOCK, newStateIdx: 0 }],
      },
    ],
  };

  const matTrunc = materializeGroupedPatch(base.ir, directWallPatch, lockResult, {
    baseSiteIdentity: baseDigest,
    boundaryTruncated: true,
    snapshot: mcSnap,
  });
  assert.equal(matTrunc.impact.allRequestedPromisesMet, false);
  assert.equal(matTrunc.impact.pausedRiskBranches.length, 1);
  assert.equal(matTrunc.impact.pausedRiskBranches[0]!.kind, "boundary_truncated");
  assert.equal(
    matTrunc.ir.palette[matTrunc.ir.paletteIndices[voxelIndex(2, 0, 2, base.ir.size)]!]!.properties.east,
    "none",
    "Direct wall on truncated boundary must NOT be silently rewritten to east=low",
  );

  // Removing the y=0 wall completely while boundaryTruncated=true MUST ALSO pause with boundary_truncated!
  const removeWallPatch: GroupedPatchArtifact = {
    ...directWallPatch,
    artifactId: "patch_remove_wall_edge",
    palette: [],
    groups: [
      {
        groupId: "g/remove_wall",
        order: 0,
        description: "Remove wall at y=0 boundary",
        ops: [{ pos: { x: 2, y: 0, z: 2 }, newPresence: VoxelPresence.AIR }],
      },
    ],
  };
  const matRemoveTrunc = materializeGroupedPatch(base.ir, removeWallPatch, lockResult, {
    baseSiteIdentity: baseDigest,
    boundaryTruncated: true,
    snapshot: mcSnap,
  });
  assert.equal(matRemoveTrunc.impact.allRequestedPromisesMet, false);
  assert.equal(matRemoveTrunc.impact.pausedRiskBranches[0]!.kind, "boundary_truncated");

  // Shared 4-family parity check: postEditSnap2Hop and settleIndirectConnections match 1:1 on fence + stair + wall
  const pBase = makeIr({ x: 6, y: 4, z: 6 });
  const pDirect = makeIr({ x: 6, y: 4, z: 6 });
  pBase.set(2, 1, 2, "minecraft:oak_fence", { north: "false", south: "false", east: "false", west: "false", waterlogged: "false" });
  pDirect.set(2, 1, 2, "minecraft:oak_fence", { north: "false", south: "false", east: "false", west: "false", waterlogged: "false" });
  pBase.set(2, 1, 4, "minecraft:nether_brick_fence", { north: "false", south: "false", east: "false", west: "false", waterlogged: "false" });
  pDirect.set(2, 1, 4, "minecraft:nether_brick_fence", { north: "false", south: "false", east: "false", west: "false", waterlogged: "false" });
  pDirect.set(3, 1, 2, "minecraft:oak_fence", { north: "false", south: "false", east: "false", west: "false", waterlogged: "false" });
  pDirect.set(3, 1, 4, "minecraft:oak_fence", { north: "false", south: "false", east: "false", west: "false", waterlogged: "false" });
  const expIdx = new Set([voxelIndex(3, 1, 2, pBase.ir.size), voxelIndex(3, 1, 4, pBase.ir.size)]);
  const greenMask = new Uint8Array(pBase.ir.presence.length);
  const snapRes = postEditSnap2Hop(pDirect.ir, expIdx, greenMask, new Set(), mcSnap);
  const settleRes = settleIndirectConnections({
    baseIr: pBase.ir,
    directIr: pDirect.ir,
    explicitChangedIndices: expIdx,
    permissionMask: greenMask,
    snapshot: mcSnap,
  });
  for (const [x, y, z] of [[2, 1, 2], [3, 1, 2], [2, 1, 4], [3, 1, 4]] as const) {
    const i = voxelIndex(x, y, z, pBase.ir.size);
    assert.equal(
      snapRes.palette[snapRes.paletteIndices[i]!]!.stateStr,
      settleRes.ir.palette[settleRes.ir.paletteIndices[i]!]!.stateStr,
      `Shared connection solver parity mismatch at (${x},${y},${z})`,
    );
  }
  // Wooden fence connects to wooden fence, NOT to nether_brick_fence!
  assert.equal(
    settleRes.ir.palette[settleRes.ir.paletteIndices[voxelIndex(2, 1, 2, pBase.ir.size)]!]!.properties.east,
    "true",
  );
  assert.equal(
    settleRes.ir.palette[settleRes.ir.paletteIndices[voxelIndex(2, 1, 4, pBase.ir.size)]!]!.properties.east,
    "false",
  );
});

test("Wave 2.5 P1-11: 16-bucket descending computeBlockLight3D decays 12x1x1 multi-source corridor cleanly (15..4)", () => {
  const mcSnap = loadMc12111Snapshot();
  // Codex exact counterexample: 12x1x1 air corridor with light levels 15, 11, 7, 3 at x=0, 2, 4, 6
  const m = makeIr({ x: 12, y: 1, z: 1 });
  m.set(0, 0, 0, "minecraft:light", { level: "15", waterlogged: "false" });
  m.set(2, 0, 0, "minecraft:light", { level: "11", waterlogged: "false" });
  m.set(4, 0, 0, "minecraft:light", { level: "7", waterlogged: "false" });
  m.set(6, 0, 0, "minecraft:light", { level: "3", waterlogged: "false" });

  const light = computeBlockLight3D(m.ir, mcSnap);
  const actual = Array.from(light);
  assert.deepEqual(actual, [15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4]);
});
