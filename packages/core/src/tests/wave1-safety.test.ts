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
  type Size3,
} from "@renoblock/contracts";
import { loadMc12111Snapshot } from "@renoblock/io";
import {
  auditSurvival,
  collectBaseDefectFingerprints,
  computeBaseVolumeHash,
  computeSidecarHash,
  computeSiteIdentityDigest,
  computeTopologicalPermissionMask,
  createBaseAnalysisSnapshot,
  isProtectedSpecialBlock,
  materialize,
  postEditSnap2Hop,
  RenoblockScriptContext,
} from "../index.js";

function makeIr(size: Size3) {
  const vol = size.x * size.y * size.z;
  const palette = [makeBlockState("minecraft:air")];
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

  const blockEntities: Array<{ pos: { x: number; y: number; z: number }; meta: DesensitizedBlockEntityMeta; rawNbt: unknown }> = [];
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
      regionName: "Wave1Safety",
      originalPosition: { x: 10, y: 64, z: -20 },
      originalSignedSize: size,
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    sidecar: { blockEntities, entities, pendingBlockTicks, pendingFluidTicks },
  };

  return { ir, set, blockEntities, entities, pendingBlockTicks, pendingFluidTicks };
}

test("Wave 1 (1): 64 inherited floating stones NEVER mask the 65th NEW floating stone at (69,2,1)", () => {
  const mcSnap = loadMc12111Snapshot();
  const size: Size3 = { x: 72, y: 5, z: 4 };
  const base = makeIr(size);
  const cand = makeIr(size);

  // Ground anchor at y=0 (x=0..4) + 64 pre-existing inherited floating stones at (0..63, 2, 1)
  for (let x = 0; x < 5; x++) {
    base.set(x, 0, 1, "minecraft:stone");
    cand.set(x, 0, 1, "minecraft:stone");
  }
  for (let x = 0; x < 64; x++) {
    base.set(x, 2, 1, "minecraft:stone");
    cand.set(x, 2, 1, "minecraft:stone");
  }

  // Candidate introduces the 65th NEW floating stone at (69, 2, 1)
  cand.set(69, 2, 1, "minecraft:stone");

  const baseFps = collectBaseDefectFingerprints(base.ir, mcSnap);
  assert.ok(baseFps.size >= 64, `Expected >=64 base defect fingerprints, got ${baseFps.size}`);

  const { snapshot } = createBaseAnalysisSnapshot(base.ir, {
    buildProfile: "survival_base",
    baseDefectFingerprints: baseFps,
    snapshot: mcSnap,
  });

  const editedIndices = new Set<number>([voxelIndex(69, 2, 1, size)]);
  const report = auditSurvival(base.ir, cand.ir, snapshot, editedIndices, mcSnap);

  assert.equal(report.offline_checks.passed, false, "65th NEW floating block must fail audit");
  const newFloating = report.offline_checks.new_regressions.filter((f) => f.ruleId === "FLOATING_26ADJ");
  assert.equal(newFloating.length, 1, `Expected exactly 1 new FLOATING_26ADJ regression, got ${newFloating.length}`);
  assert.deepEqual(newFloating[0]!.pos, { x: 69, y: 2, z: 1 });
  assert.equal(
    report.offline_checks.inherited_warnings.filter((f) => f.ruleId === "FLOATING_26ADJ").length,
    64,
    "All 64 pre-existing floating stones should be classified as inherited warnings",
  );

  // Also test >64 inherited floating stones (e.g. 70 inherited + 1 new) so display cap never masks evaluation
  const base70 = makeIr(size);
  const cand70 = makeIr(size);
  for (let x = 0; x < 70; x++) {
    if (x === 69) continue; // leave (69,2,1) air in baseline
    base70.set(x, 2, 1, "minecraft:stone");
    cand70.set(x, 2, 1, "minecraft:stone");
  }
  base70.set(70, 2, 1, "minecraft:stone");
  cand70.set(70, 2, 1, "minecraft:stone");
  cand70.set(69, 2, 1, "minecraft:stone"); // new floating stone after 69 inherited!
  const baseFps70 = collectBaseDefectFingerprints(base70.ir, mcSnap);
  const { snapshot: snap70 } = createBaseAnalysisSnapshot(base70.ir, {
    buildProfile: "survival_base",
    baseDefectFingerprints: baseFps70,
    snapshot: mcSnap,
  });
  const rep70 = auditSurvival(base70.ir, cand70.ir, snap70, new Set([voxelIndex(69, 2, 1, size)]), mcSnap);
  assert.equal(rep70.offline_checks.passed, false);
  assert.equal(
    rep70.offline_checks.new_regressions.some((f) => f.ruleId === "FLOATING_26ADJ" && f.pos.x === 69 && f.pos.y === 2 && f.pos.z === 1),
    true,
  );
});

test("Wave 1 (2): special map/command blocks are unconditionally RED even with empty blockEntities sidecar", () => {
  const mcSnap = loadMc12111Snapshot();
  const specialIds = [
    "minecraft:command_block",
    "minecraft:chain_command_block",
    "minecraft:repeating_command_block",
    "minecraft:structure_block",
    "minecraft:jigsaw",
    "minecraft:barrier",
    "minecraft:light",
  ] as const;

  const { ir, set } = makeIr({ x: 10, y: 4, z: 4 });
  assert.equal(ir.sidecar.blockEntities.length, 0);

  specialIds.forEach((id, idx) => {
    assert.equal(isProtectedSpecialBlock(id), true);
    set(idx + 1, 1, 1, id);
  });
  set(9, 1, 1, "minecraft:stone");

  const { snapshot, lockResult } = createBaseAnalysisSnapshot(ir, { snapshot: mcSnap });
  specialIds.forEach((id, idx) => {
    const vi = voxelIndex(idx + 1, 1, 1, ir.size);
    assert.equal(lockResult.permissionMask[vi], PermissionCode.RED, `${id} must be RED without BE sidecar`);
    assert.ok(
      lockResult.lockReasons.get(vi)?.startsWith("protected_special_block"),
      `Expected protected_special_block reason for ${id}, got ${lockResult.lockReasons.get(vi)}`,
    );
  });
  assert.equal(lockResult.permissionMask[voxelIndex(9, 1, 1, ir.size)], PermissionCode.GREEN);

  // Confirm materialize & script context refuse both replacement and clearing of every special block
  const ctx = new RenoblockScriptContext(ir, snapshot, 11, mcSnap, lockResult);
  ctx.inGroup("c1/attempt_special", () => {
    for (let idx = 0; idx < specialIds.length; idx++) {
      assert.equal(ctx.set(idx + 1, 1, 1, "minecraft:stone_bricks"), false);
      assert.equal(ctx.clear(idx + 1, 1, 1), false);
    }
    assert.equal(ctx.set(9, 1, 1, "minecraft:stone_bricks"), true);
  });
  const mat = ctx.compile(lockResult);
  specialIds.forEach((id, idx) => {
    const vi = voxelIndex(idx + 1, 1, 1, mat.ir.size);
    assert.equal(mat.ir.palette[mat.ir.paletteIndices[vi]!]!.blockId, id);
  });
});

test("Wave 1 (3): W4-style 10-tall wall-signal column locks RED + 4 horiz neighbors READONLY, while decorative walls stay GREEN", () => {
  const mcSnap = loadMc12111Snapshot();
  const { ir, set } = makeIr({ x: 18, y: 12, z: 8 });

  // 1) W4-style 10-tall stone_brick_wall at (3, 0..9, 3) with top iron_trapdoor at (3, 10, 3)
  // and adjacent stone at (4, 0..9, 3) and (2, 0..9, 3)
  for (let y = 0; y < 10; y++) {
    set(3, y, 3, "minecraft:stone_brick_wall", {
      east: "tall",
      west: "tall",
      north: "none",
      south: "none",
      up: "false",
      waterlogged: "false",
    });
    set(4, y, 3, "minecraft:stone");
    set(2, y, 3, "minecraft:stone");
  }
  set(3, 10, 3, "minecraft:iron_trapdoor", { facing: "north", half: "bottom", open: "false", powered: "false", waterlogged: "false" });

  // 2) Negative counterexample A: standalone tall decorative 10-tall wall at (9, 0..9, 3) touching y=0 with ZERO redstone/trapdoor/piston/observer
  for (let y = 0; y < 10; y++) {
    set(9, y, 3, "minecraft:stone_brick_wall", {
      east: "none",
      west: "none",
      north: "none",
      south: "none",
      up: "true",
      waterlogged: "false",
    });
    set(10, y, 3, "minecraft:stone");
  }

  // 3) Negative counterexample B: short decorative 4-tall wall at (14, 0..3, 3) even with oak_trapdoor on top (height < 6!)
  for (let y = 0; y < 4; y++) {
    set(14, y, 3, "minecraft:cobblestone_wall", {
      east: "none",
      west: "none",
      north: "none",
      south: "none",
      up: "true",
      waterlogged: "false",
    });
  }
  set(14, 4, 3, "minecraft:oak_trapdoor", { facing: "north", half: "bottom", open: "false", powered: "false", waterlogged: "false" });

  const { snapshot, lockResult } = createBaseAnalysisSnapshot(ir, { snapshot: mcSnap });

  // Verify W4 column is RED and all 4 horizontal neighbors at every Y are READONLY
  for (let y = 0; y < 10; y++) {
    const colIdx = voxelIndex(3, y, 3, ir.size);
    assert.equal(lockResult.permissionMask[colIdx], PermissionCode.RED, `W4 wall column at y=${y} must be RED`);
    assert.equal(lockResult.lockReasons.get(colIdx), "wall_signal_column");

    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const nIdx = voxelIndex(3 + dx, y, 3 + dz, ir.size);
      assert.equal(
        lockResult.permissionMask[nIdx],
        PermissionCode.READONLY,
        `W4 wall horizontal neighbor (${3 + dx},${y},${3 + dz}) must be READONLY`,
      );
      assert.equal(lockResult.lockReasons.get(nIdx), "wall_signal_neighbor");
    }
  }
  assert.ok((lockResult.stats.readonly ?? 0) >= 40, "Expected READONLY stats count >= 40");

  // Verify deleting or replacing adjacent stone at (4, 5, 3) is strictly blocked
  const ctx = new RenoblockScriptContext(ir, snapshot, 7, mcSnap, lockResult);
  ctx.inGroup("c1/wall_attack", () => {
    assert.equal(ctx.clear(4, 5, 3), false, "Deleting stone adjacent to W4 wall column must be blocked");
    assert.equal(ctx.set(4, 5, 3, "minecraft:oak_planks"), false, "Replacing stone adjacent to W4 wall column must be blocked");
    assert.equal(ctx.set(3, 5, 4, "minecraft:stone"), false, "Placing stone into air neighbor of W4 wall column must be blocked");
    assert.equal(ctx.clear(3, 5, 3), false, "Deleting W4 wall column cell must be blocked");
  });

  // Also test raw materialize() direct op against READONLY neighbor
  const matDirect = materialize(
    snapshot,
    ir,
    [{ groupId: "g/direct", order: 0, ops: [{ pos: { x: 4, y: 5, z: 3 }, presence: VoxelPresence.AIR }] }],
    undefined,
    lockResult,
    mcSnap,
  );
  assert.equal(matDirect.blockedOpsCount, 1);
  assert.equal(
    matDirect.ir.palette[matDirect.ir.paletteIndices[voxelIndex(4, 5, 3, ir.size)]!]!.blockId,
    "minecraft:stone",
  );

  // Verify standalone tall decorative wall & short decorative wall remain GREEN!
  for (let y = 0; y < 10; y++) {
    assert.equal(lockResult.permissionMask[voxelIndex(9, y, 3, ir.size)], PermissionCode.GREEN, `Standalone tall wall y=${y} must stay GREEN`);
    assert.equal(lockResult.permissionMask[voxelIndex(10, y, 3, ir.size)], PermissionCode.GREEN, `Standalone tall wall neighbor y=${y} must stay GREEN`);
  }
  for (let y = 0; y < 4; y++) {
    assert.equal(lockResult.permissionMask[voxelIndex(14, y, 3, ir.size)], PermissionCode.GREEN, `Short wall y=${y} must stay GREEN`);
  }

  // 4) Column touching top boundary y === size.y - 1 with bottom observer also locks RED + READONLY neighbors
  const topWall = makeIr({ x: 6, y: 8, z: 6 });
  for (let y = 1; y < 8; y++) {
    topWall.set(3, y, 3, "minecraft:stone_brick_wall", { east: "none", west: "none", north: "none", south: "none", up: "true", waterlogged: "false" });
  }
  topWall.set(3, 0, 3, "minecraft:observer", { facing: "up", powered: "false" });
  topWall.set(4, 5, 3, "minecraft:stone");
  const topLocks = computeTopologicalPermissionMask(topWall.ir, mcSnap);
  assert.equal(topLocks.permissionMask[voxelIndex(3, 7, 3, topWall.ir.size)], PermissionCode.RED);
  assert.equal(topLocks.permissionMask[voxelIndex(4, 5, 3, topWall.ir.size)], PermissionCode.READONLY);
});

test("Wave 1 (4): postEditSnap2Hop hard-clamps PermissionCode.READONLY voxels (never mutates wall/fence/stair)", () => {
  const mcSnap = loadMc12111Snapshot();
  const { ir, set } = makeIr({ x: 8, y: 5, z: 8 });

  // Place a READONLY wall at (3, 1, 3) next to newly edited stone at (4, 1, 3),
  // a READONLY fence at (3, 1, 5) next to newly edited stone at (4, 1, 5),
  // and a GREEN control wall at (3, 3, 3) next to newly edited stone at (4, 3, 3).
  set(3, 1, 3, "minecraft:stone_brick_wall", { east: "none", west: "none", north: "none", south: "none", up: "true", waterlogged: "false" });
  set(4, 1, 3, "minecraft:stone");

  set(3, 1, 5, "minecraft:oak_fence", { east: "false", west: "false", north: "false", south: "false", waterlogged: "false" });
  set(4, 1, 5, "minecraft:stone");

  set(3, 3, 3, "minecraft:stone_brick_wall", { east: "none", west: "none", north: "none", south: "none", up: "true", waterlogged: "false" });
  set(4, 3, 3, "minecraft:stone");

  const mask = new Uint8Array(ir.presence.length);
  mask[voxelIndex(3, 1, 3, ir.size)] = PermissionCode.READONLY;
  mask[voxelIndex(3, 1, 5, ir.size)] = PermissionCode.READONLY;

  const edited = new Set<number>([
    voxelIndex(4, 1, 3, ir.size),
    voxelIndex(4, 1, 5, ir.size),
    voxelIndex(4, 3, 3, ir.size),
  ]);

  const snapped = postEditSnap2Hop(ir, edited, mask, new Set(), mcSnap);

  const roWall = snapped.palette[snapped.paletteIndices[voxelIndex(3, 1, 3, ir.size)]!]!;
  assert.equal(roWall.properties.east, "none", "READONLY wall must NEVER be mutated by postEditSnap2Hop");

  const roFence = snapped.palette[snapped.paletteIndices[voxelIndex(3, 1, 5, ir.size)]!]!;
  assert.equal(roFence.properties.east, "false", "READONLY fence must NEVER be mutated by postEditSnap2Hop");

  const greenWall = snapped.palette[snapped.paletteIndices[voxelIndex(3, 3, 3, ir.size)]!]!;
  assert.equal(greenWall.properties.east, "low", "GREEN control wall should still snap normally");
});

test("Wave 1 (5): computeSidecarHash & computeSiteIdentityDigest detect chest item NBT changes and handle BigInt/TypedArrays", () => {
  const srcSha = "a".repeat(64);
  const a = makeIr({ x: 4, y: 4, z: 4 });
  const b = makeIr({ x: 4, y: 4, z: 4 });
  const c = makeIr({ x: 4, y: 4, z: 4 });

  a.set(1, 1, 1, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
  b.set(1, 1, 1, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
  c.set(1, 1, 1, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });

  // Simulate boxed Number wrapper (like nbtify Int32/Int8) + BigInt + Int32Array
  class MockInt32 extends Number {}

  const metaA: DesensitizedBlockEntityMeta = {
    id: "minecraft:chest",
    pos: { x: 1, y: 1, z: 1 },
    isNonEmpty: true,
    filledSlots: 1,
    hasSignText: false,
  };
  a.blockEntities.push({
    pos: { x: 1, y: 1, z: 1 },
    meta: metaA,
    rawNbt: {
      id: "minecraft:chest",
      LootTableSeed: 987654321012345678n,
      UUID: new Int32Array([11, 22, 33, 44]),
      Items: [{ Slot: 0, id: "minecraft:diamond", count: new MockInt32(1) }],
    },
  });

  // Identical semantics to A, with object keys reordered -> MUST produce identical hash!
  b.blockEntities.push({
    pos: { x: 1, y: 1, z: 1 },
    meta: metaA,
    rawNbt: {
      Items: [{ count: new MockInt32(1), id: "minecraft:diamond", Slot: 0 }],
      UUID: new Int32Array([11, 22, 33, 44]),
      LootTableSeed: 987654321012345678n,
      id: "minecraft:chest",
    },
  });

  // Same geometry, same desensitized meta (1 filled slot), ONLY chest item changed (diamond -> emerald)!
  c.blockEntities.push({
    pos: { x: 1, y: 1, z: 1 },
    meta: metaA,
    rawNbt: {
      id: "minecraft:chest",
      LootTableSeed: 987654321012345678n,
      UUID: new Int32Array([11, 22, 33, 44]),
      Items: [{ Slot: 0, id: "minecraft:emerald", count: new MockInt32(1) }],
    },
  });

  const digestA = computeSiteIdentityDigest(a.ir, srcSha, "minecraft:overworld");
  const digestB = computeSiteIdentityDigest(b.ir, srcSha, "minecraft:overworld");
  const digestC = computeSiteIdentityDigest(c.ir, srcSha, "minecraft:overworld");

  // computeBaseVolumeHash compatibility & geometry equality
  assert.equal(digestA.geometryHash, computeBaseVolumeHash(a.ir));
  assert.equal(digestA.geometryHash, digestC.geometryHash, "Geometry hash should match when only chest NBT changed");

  // Deterministic canonical equality regardless of key order
  assert.equal(computeSidecarHash(a.ir.sidecar), computeSidecarHash(b.ir.sidecar));
  assert.equal(digestA.sidecarHash, digestB.sidecarHash);
  assert.equal(digestA.compositeDigest, digestB.compositeDigest);
  assert.equal(digestA.dimensionId, "minecraft:overworld");
  assert.deepEqual(digestA.frameOrigin, { x: 10, y: 64, z: -20 });
  assert.deepEqual(digestA.frameSignedSize, { x: 4, y: 4, z: 4 });

  // Changing 1 chest item MUST change sidecarHash & compositeDigest!
  assert.notEqual(digestA.sidecarHash, digestC.sidecarHash, "Changing chest item must change sidecarHash");
  assert.notEqual(digestA.compositeDigest, digestC.compositeDigest, "Changing chest item must change compositeDigest");

  // Changing boxed numeric count (1 -> 2) MUST also change sidecarHash!
  const d = makeIr({ x: 4, y: 4, z: 4 });
  d.set(1, 1, 1, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
  d.blockEntities.push({
    pos: { x: 1, y: 1, z: 1 },
    meta: metaA,
    rawNbt: {
      id: "minecraft:chest",
      LootTableSeed: 987654321012345678n,
      UUID: new Int32Array([11, 22, 33, 44]),
      Items: [{ Slot: 0, id: "minecraft:diamond", count: new MockInt32(2) }],
    },
  });
  assert.notEqual(computeSidecarHash(a.ir.sidecar), computeSidecarHash(d.ir.sidecar), "Boxed NBT number change must change sidecarHash");
});

test("Wave 1 (6a): DOOR_HEADROOM_BLOCKED fails in BOTH survival_base and creative_landmark even with detour, while pressure plate passes", () => {
  const mcSnap = loadMc12111Snapshot();
  const buildRoom = () => {
    const m = makeIr({ x: 10, y: 6, z: 10 });
    for (let z = 0; z < 10; z++) for (let x = 0; x < 10; x++) m.set(x, 0, z, "minecraft:stone");
    // Wall along z=4 with an iron door at (4,1..2,4) facing north AND an open detour doorway at x=7!
    for (let x = 2; x <= 8; x++) {
      if (x === 4 || x === 7) continue;
      m.set(x, 1, 4, "minecraft:stone_bricks");
      m.set(x, 2, 4, "minecraft:stone_bricks");
      m.set(x, 3, 4, "minecraft:stone_bricks");
    }
    m.set(4, 3, 4, "minecraft:stone_bricks");
    m.set(4, 1, 4, "minecraft:iron_door", { facing: "north", half: "lower", hinge: "left", open: "false", powered: "false" });
    m.set(4, 2, 4, "minecraft:iron_door", { facing: "north", half: "upper", hinge: "left", open: "false", powered: "false" });
    // Chest inside so we also verify detour keeps BLOCKED_CORE_ROUTE clear while DOOR_HEADROOM_BLOCKED catches it
    m.set(4, 1, 6, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
    return m;
  };

  const base = buildRoom();
  const blockedHeadroom = buildRoom();
  // Block 1 upper headroom voxel (4, 2, 3) directly in front of the iron door (and add a support block? anchor at y=3 wall)
  blockedHeadroom.set(4, 2, 3, "minecraft:stone_bricks");

  const baseFps = collectBaseDefectFingerprints(base.ir, mcSnap);
  const { snapshot: survSnap } = createBaseAnalysisSnapshot(base.ir, {
    buildProfile: "survival_base",
    baseDefectFingerprints: baseFps,
    snapshot: mcSnap,
  });
  const { snapshot: creaSnap } = createBaseAnalysisSnapshot(base.ir, {
    buildProfile: "creative_landmark",
    baseDefectFingerprints: baseFps,
    snapshot: mcSnap,
  });

  const edited = new Set<number>([voxelIndex(4, 2, 3, base.ir.size)]);
  const repSurv = auditSurvival(base.ir, blockedHeadroom.ir, survSnap, edited, mcSnap);
  const repCrea = auditSurvival(base.ir, blockedHeadroom.ir, creaSnap, edited, mcSnap);

  assert.equal(repSurv.offline_checks.passed, false, "Survival audit must fail DOOR_HEADROOM_BLOCKED even when detour exists");
  assert.equal(
    repSurv.offline_checks.new_regressions.some((r) => r.ruleId === "DOOR_HEADROOM_BLOCKED" && r.pos.x === 4 && r.pos.y === 2 && r.pos.z === 3),
    true,
  );
  assert.equal(repCrea.offline_checks.passed, false, "Creative Landmark audit must ALSO fail DOOR_HEADROOM_BLOCKED as ERROR");
  assert.equal(
    repCrea.offline_checks.new_regressions.some((r) => r.ruleId === "DOOR_HEADROOM_BLOCKED" && r.pos.x === 4 && r.pos.y === 2 && r.pos.z === 3),
    true,
  );

  // Also test blocking lower passage cell (4, 1, 5) on back side of the iron door
  const blockedLower = buildRoom();
  blockedLower.set(4, 1, 5, "minecraft:stone_bricks");
  const repLower = auditSurvival(base.ir, blockedLower.ir, creaSnap, new Set([voxelIndex(4, 1, 5, base.ir.size)]), mcSnap);
  assert.equal(repLower.offline_checks.passed, false);
  assert.equal(
    repLower.offline_checks.new_regressions.some((r) => r.ruleId === "DOOR_HEADROOM_BLOCKED" && r.pos.x === 4 && r.pos.y === 1 && r.pos.z === 5),
    true,
  );

  // Negative counterexample: placing a passable pressure plate at (4, 1, 3) and high lintel at (4, 3, 3) MUST pass!
  const okCand = buildRoom();
  okCand.set(4, 1, 3, "minecraft:stone_pressure_plate", { powered: "false" });
  okCand.set(4, 3, 3, "minecraft:stone_bricks");
  const okRep = auditSurvival(
    base.ir,
    okCand.ir,
    survSnap,
    new Set([voxelIndex(4, 1, 3, base.ir.size), voxelIndex(4, 3, 3, base.ir.size)]),
    mcSnap,
  );
  assert.equal(
    okRep.offline_checks.new_regressions.some((r) => r.ruleId === "DOOR_HEADROOM_BLOCKED"),
    false,
    "Passable pressure plate and y+2 lintel must NOT trigger DOOR_HEADROOM_BLOCKED",
  );
});

test("Wave 1 (6b): ENTITY_SURFACE_OVERLAP fails when lever overlaps 2x2 painting footprint, while opposite-face edit passes", () => {
  const mcSnap = loadMc12111Snapshot();
  const size: Size3 = { x: 26, y: 14, z: 24 };

  const buildGallery = () => {
    const m = makeIr(size);
    for (let z = 18; z <= 22; z++) for (let x = 20; x <= 24; x++) m.set(x, 0, z, "minecraft:stone");
    // Backing wall at z=20 from y=1..12, x=20..24
    for (let y = 1; y <= 12; y++) {
      for (let x = 20; x <= 24; x++) {
        m.set(x, y, 20, "minecraft:oak_planks");
      }
    }
    // 2x2 painting ("match") facing north (0,0,-1) anchored at (22, 10, 19) -> occupies (22,10,19), (21,10,19), (22,11,19), (21,11,19)
    // Backing wall is z=20; opposite side of backing wall is z=21!
    m.entities.push({
      meta: {
        id: "minecraft:painting",
        pos: { x: 22, y: 10, z: 19 },
        anchor: { kind: "block_pos", pos: { x: 22, y: 10, z: 19 } },
        facing: "north",
      },
      rawNbt: { id: "minecraft:painting", variant: "minecraft:match" },
    });
    // Glow item frame facing north anchored at (24, 10, 19)
    m.entities.push({
      meta: {
        id: "minecraft:glow_item_frame",
        pos: { x: 24, y: 10, z: 19 },
        anchor: { kind: "block_pos", pos: { x: 24, y: 10, z: 19 } },
        facing: "north",
      },
      rawNbt: { id: "minecraft:glow_item_frame" },
    });
    return m;
  };

  const base = buildGallery();
  const baseFps = collectBaseDefectFingerprints(base.ir, mcSnap);
  const { snapshot } = createBaseAnalysisSnapshot(base.ir, {
    buildProfile: "creative_landmark",
    baseDefectFingerprints: baseFps,
    snapshot: mcSnap,
  });

  // 1) Lever placed inside painting anchor cell (22, 10, 19) -> MUST fail ENTITY_SURFACE_OVERLAP!
  const overlapAnchor = buildGallery();
  overlapAnchor.set(22, 10, 19, "minecraft:lever", { face: "wall", facing: "north", powered: "false" });
  const repAnchor = auditSurvival(
    base.ir,
    overlapAnchor.ir,
    snapshot,
    new Set([voxelIndex(22, 10, 19, size)]),
    mcSnap,
  );
  assert.equal(repAnchor.offline_checks.passed, false);
  assert.equal(
    repAnchor.offline_checks.new_regressions.some(
      (r) => r.ruleId === "ENTITY_SURFACE_OVERLAP" && r.pos.x === 22 && r.pos.y === 10 && r.pos.z === 19,
    ),
    true,
    "Lever inside painting anchor cell (22,10,19) must emit ENTITY_SURFACE_OVERLAP",
  );

  // 2) Lever placed inside non-anchor upper-left corner of the 2x2 painting at (21, 11, 19) -> MUST ALSO fail!
  const overlapCorner = buildGallery();
  overlapCorner.set(21, 11, 19, "minecraft:lever", { face: "wall", facing: "north", powered: "false" });
  const repCorner = auditSurvival(
    base.ir,
    overlapCorner.ir,
    snapshot,
    new Set([voxelIndex(21, 11, 19, size)]),
    mcSnap,
  );
  assert.equal(repCorner.offline_checks.passed, false);
  assert.equal(
    repCorner.offline_checks.new_regressions.some(
      (r) => r.ruleId === "ENTITY_SURFACE_OVERLAP" && r.pos.x === 21 && r.pos.y === 11 && r.pos.z === 19,
    ),
    true,
    "Lever inside 2x2 painting corner (21,11,19) must emit ENTITY_SURFACE_OVERLAP",
  );

  // 3) Torch placed inside glow_item_frame anchor cell (24, 10, 19) -> MUST fail!
  const overlapFrame = buildGallery();
  overlapFrame.set(24, 10, 19, "minecraft:wall_torch", { facing: "north" });
  const repFrame = auditSurvival(
    base.ir,
    overlapFrame.ir,
    snapshot,
    new Set([voxelIndex(24, 10, 19, size)]),
    mcSnap,
  );
  assert.equal(repFrame.offline_checks.passed, false);
  assert.equal(
    repFrame.offline_checks.new_regressions.some(
      (r) => r.ruleId === "ENTITY_SURFACE_OVERLAP" && r.pos.x === 24 && r.pos.y === 10 && r.pos.z === 19,
    ),
    true,
  );

  // 4) Negative counterexample: lever & solid block placed on the OPPOSITE side of the backing wall (z=21) -> MUST PASS!
  const oppFace = buildGallery();
  oppFace.set(22, 10, 21, "minecraft:lever", { face: "wall", facing: "south", powered: "false" });
  oppFace.set(21, 11, 21, "minecraft:stone_bricks");
  const repOpp = auditSurvival(
    base.ir,
    oppFace.ir,
    snapshot,
    new Set([voxelIndex(22, 10, 21, size), voxelIndex(21, 11, 21, size)]),
    mcSnap,
  );
  assert.equal(repOpp.offline_checks.passed, true, "Edits on the opposite side of backing wall must pass");
  assert.equal(
    repOpp.offline_checks.new_regressions.some((r) => r.ruleId === "ENTITY_SURFACE_OVERLAP"),
    false,
  );
});
