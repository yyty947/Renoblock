import assert from "node:assert/strict";
import test from "node:test";
import {
  makeBlockState,
  PermissionCode,
  voxelIndex,
  VoxelPresence,
  type CanonicalVoxelIR,
  type Size3,
} from "@renoblock/contracts";
import { loadMc12111Snapshot, writeLitematic, readLitematic } from "@renoblock/io";
import {
  auditSurvival,
  canReskinLockedVoxel,
  collectBaseDefectFingerprints,
  computeDeliveryBom,
  computeTopologicalPermissionMask,
  createBaseAnalysisSnapshot,
  extractHardFactSkeleton,
  findLocks,
  materialize,
  RenoblockScriptContext,
  sliceRegion,
  trialRevertGroup,
} from "../index.js";

function makeTinyIr(size: Size3) {
  const vol = size.x * size.y * size.z;
  const palette = [makeBlockState("minecraft:air")];
  const pMap = new Map<string, number>([["minecraft:air", 0]]);
  const presence = new Uint8Array(vol).fill(VoxelPresence.AIR);
  const paletteIndices = new Uint16Array(vol);

  const set = (x: number, y: number, z: number, id: string, props: Record<string, string> = {}) => {
    const spec = makeBlockState(id.includes(":") ? id : `minecraft:${id}`, props);
    let pIdx = pMap.get(spec.stateStr);
    if (pIdx === undefined) { pIdx = palette.length; palette.push(spec); pMap.set(spec.stateStr, pIdx); }
    const i = voxelIndex(x, y, z, size);
    presence[i] = pIdx === 0 ? VoxelPresence.AIR : VoxelPresence.BLOCK;
    paletteIndices[i] = pIdx;
  };

  const ir: CanonicalVoxelIR = {
    edition: "java", versionId: "1.21.11", dataVersion: 4671, size, palette, presence, paletteIndices,
    originalFrame: {
      format: "litematic", sourceDataVersion: 4671, litematicVersion: 7, litematicSubVersion: 1,
      regionName: "PhaseBTest", originalPosition: { x: 0, y: 0, z: 0 },
      originalSignedSize: size, negativeShift: { x: 0, y: 0, z: 0 },
    },
    sidecar: { blockEntities: [], entities: [], pendingBlockTicks: [], pendingFluidTicks: [] },
  };
  return { ir, set };
}

test("Phase B 4-tier locks: ORANGE_RESKIN & YELLOW mob collision-equivalent reskin work safely while blocking air/slabs/observers", () => {
  const mcSnap = loadMc12111Snapshot();
  const { ir, set } = makeTinyIr({ x: 8, y: 6, z: 8 });
  // Ground + redstone wire on quartz_block (inert solid conductor -> ORANGE_RESKIN)
  for (let z = 0; z < 8; z++) for (let x = 0; x < 8; x++) set(x, 0, z, "stone");
  set(2, 1, 2, "quartz_block");
  set(2, 2, 2, "redstone_wire");
  // Observer facing east watches (5,1,2) -> MUST stay strictly RED!
  set(4, 1, 2, "observer", { facing: "east" });
  set(5, 1, 2, "quartz_block");
  // Cow at (3,1,5) with spruce_fence pen at (4,1,5) -> YELLOW mob_buffer
  set(4, 1, 5, "spruce_fence");
  (ir.sidecar.entities as Array<unknown>).push({
    meta: { id: "minecraft:cow", pos: { x: 3.5, y: 1, z: 5.5 }, anchor: { kind: "double_pos", pos: { x: 3, y: 1, z: 5 } } },
    rawNbt: { id: "minecraft:cow", Pos: [3.5, 1, 5.5] },
  });

  const { snapshot, lockResult } = createBaseAnalysisSnapshot(ir, { snapshot: mcSnap });
  const redSupportIdx = voxelIndex(2, 1, 2, ir.size);
  const obsWatchIdx = voxelIndex(5, 1, 2, ir.size);
  const fenceIdx = voxelIndex(4, 1, 5, ir.size);

  assert.equal(lockResult.permissionMask[redSupportIdx], PermissionCode.ORANGE_RESKIN);
  assert.equal(lockResult.permissionMask[obsWatchIdx], PermissionCode.RED);
  assert.equal(lockResult.permissionMask[fenceIdx], PermissionCode.YELLOW);

  // Whitelist enforcement
  assert.equal(canReskinLockedVoxel(PermissionCode.ORANGE_RESKIN, "redstone_support_floor", makeBlockState("minecraft:quartz_block"), makeBlockState("minecraft:deepslate_bricks"), mcSnap), true);
  assert.equal(canReskinLockedVoxel(PermissionCode.ORANGE_RESKIN, "redstone_support_floor", makeBlockState("minecraft:quartz_block"), makeBlockState("minecraft:oak_slab"), mcSnap), false);
  assert.equal(canReskinLockedVoxel(PermissionCode.ORANGE_RESKIN, "redstone_support_floor", makeBlockState("minecraft:quartz_block"), null, mcSnap), false);
  assert.equal(canReskinLockedVoxel(PermissionCode.YELLOW, "mob_buffer:minecraft:cow", makeBlockState("minecraft:spruce_fence"), makeBlockState("minecraft:dark_oak_fence"), mcSnap), true);
  assert.equal(canReskinLockedVoxel(PermissionCode.YELLOW, "mob_buffer:minecraft:cow", makeBlockState("minecraft:spruce_fence"), makeBlockState("minecraft:stone"), mcSnap), false);

  const ctx = new RenoblockScriptContext(ir, snapshot, 42, mcSnap, lockResult);
  ctx.inGroup("c1/reskin", () => {
    assert.equal(ctx.set(2, 1, 2, "deepslate_bricks"), true); // ORANGE inert solid swap succeeds!
    assert.equal(ctx.set(2, 1, 2, "oak_slab"), false); // slab rejected on ORANGE!
    assert.equal(ctx.clear(2, 1, 2), false); // clear rejected on ORANGE!
    assert.equal(ctx.set(5, 1, 2, "deepslate_bricks"), false); // observer-watched RED stays immutable!
    assert.equal(ctx.swap(4, 1, 5, "dark_oak_fence"), true); // YELLOW mob fence -> fence succeeds!
    assert.equal(ctx.clear(4, 1, 5), false); // clearing mob fence blocked!
  });
  const mat = ctx.compile(lockResult);
  assert.equal(mat.ir.palette[mat.ir.paletteIndices[redSupportIdx]!]!.blockId, "minecraft:deepslate_bricks");
  assert.equal(mat.ir.palette[mat.ir.paletteIndices[obsWatchIdx]!]!.blockId, "minecraft:quartz_block");
  assert.equal(mat.ir.palette[mat.ir.paletteIndices[fenceIdx]!]!.blockId, "minecraft:dark_oak_fence");
});

test("Phase B expandBounds + auto tight-trim keeps BOM, negativeShift, floating check & trialRevertGroup 100% aligned", async () => {
  const mcSnap = loadMc12111Snapshot();
  const { ir, set } = makeTinyIr({ x: 6, y: 5, z: 6 });
  for (let z = 1; z <= 4; z++) for (let x = 1; x <= 4; x++) set(x, 0, z, "stone");
  for (let y = 1; y <= 3; y++) {
    set(1, y, 1, "oak_planks"); set(4, y, 1, "oak_planks");
    set(1, y, 4, "oak_planks"); set(4, y, 4, "oak_planks");
  }
  const baseDefects = collectBaseDefectFingerprints(ir, mcSnap);
  const { snapshot, lockResult } = createBaseAnalysisSnapshot(ir, { baseDefectFingerprints: baseDefects, snapshot: mcSnap });
  const ctx = new RenoblockScriptContext(ir, snapshot, 42, mcSnap, lockResult);

  // Request pad=3 on negX/posY, but only actually build at x=-1 and y=5 (x=-3,-2 and y=6,7 stay air -> tight-trimmed!)
  ctx.expandBounds({ negX: 3, posY: 3 });
  ctx.inGroup("c1/ext_portico", () => {
    assert.equal(ctx.set(-1, 0, 2, "polished_deepslate"), true);
    assert.equal(ctx.set(-1, 1, 2, "polished_deepslate"), true);
    assert.equal(ctx.set(0, 0, 2, "polished_deepslate"), true);
    assert.equal(ctx.set(1, 4, 1, "smooth_quartz"), true);
    assert.equal(ctx.set(1, 5, 1, "smooth_quartz"), true);
  });

  const mat = ctx.compile(lockResult);
  // Tight-trim should yield size x=7 (1 negX + 6 base, NOT 9!), y=6 (5 base + 1 posY, NOT 8!)
  assert.equal(mat.ir.size.x, 7);
  assert.equal(mat.ir.size.y, 6);
  assert.equal(mat.baseOffset.x, 1);
  assert.equal(mat.ir.originalFrame.negativeShift.x, -1);

  const audit = auditSurvival(ir, mat.ir, snapshot, mat.editedIndices, mcSnap, { baseOffset: mat.baseOffset });
  assert.equal(audit.offline_checks.passed, true);
  assert.equal(audit.offline_checks.new_regressions.length, 0);

  const bom = computeDeliveryBom(ir, mat.ir, true, mat.baseOffset);
  assert.equal(bom.demolish.length, 0); // Strictly additive!
  assert.equal(bom.netPlace.reduce((s, x) => s + x.count, 0), 5);

  const rev = trialRevertGroup(snapshot, ir, ctx.getGroups(), "c1/ext_portico", lockResult, mcSnap);
  assert.equal(rev.impactedRemainingVoxels, 5);
  assert.equal(rev.newRegressions.length, 0);

  // Round-trip exported expanded schematic preserves exact negativeShift
  const rt = await readLitematic(await writeLitematic(mat.ir));
  assert.equal(rt.size.x, 7);
  assert.equal(rt.originalFrame.originalPosition.x, -1);
});

test("Phase B two-wing tools: withSymmetry, cloneRegion/stackRegion, onFacade, swap, familySwap, geo & diagonal pane gap audit", () => {
  const mcSnap = loadMc12111Snapshot();
  const { ir, set } = makeTinyIr({ x: 11, y: 10, z: 11 });
  for (let z = 0; z < 11; z++) for (let x = 0; x < 11; x++) set(x, 0, z, "stone");
  // Place oak variants + 45-deg diagonal glass_pane gap to test familySwap & UNSEALED_PANE_DIAGONAL_GAP
  set(2, 1, 2, "oak_stairs", { facing: "north", half: "bottom" });
  set(3, 1, 2, "oak_slab", { type: "top" });
  const { snapshot, lockResult } = createBaseAnalysisSnapshot(ir, { snapshot: mcSnap });
  const ctx = new RenoblockScriptContext(ir, snapshot, 42, mcSnap, lockResult);

  ctx.inGroup("c1/symmetry_and_family", () => {
    // Family swap: oak_stairs -> dark_oak_stairs, oak_slab -> dark_oak_slab preserving states!
    const full = ctx.getBounds();
    ctx.fill(full, ctx.pat.familySwap("dark_oak"), ctx.mask.family("oak"));

    // withSymmetry across x=5 mirrors east-facing stair at x=2 -> west-facing stair at x=8!
    ctx.withSymmetry({ x: 5 }, { mirrorX: true }, (symSet) => {
      symSet(2, 2, 5, "spruce_stairs", { facing: "east", half: "bottom" });
    });

    // stackRegion repeats y=2 stair at y=4 and y=6
    ctx.stackRegion({ min: { x: 2, y: 2, z: 5 }, max: { x: 8, y: 2, z: 5 } }, { x: 0, y: 2, z: 0 }, 2);

    // onFacade places outward-facing stair on north wall using relative facing="out"
    ctx.onFacade({ min: { x: 4, y: 1, z: 1 }, max: { x: 6, y: 3, z: 1 } }, "north", (f) => {
      f.set(1, 0, 0, "stone_brick_stairs", { facing: "out", half: "top" });
    });

    // Deliberately create a 45-deg diagonal glass_pane gap at (5,1,7) <-> (6,1,8)
    ctx.set(5, 1, 7, "light_blue_stained_glass_pane");
    ctx.set(6, 1, 8, "light_blue_stained_glass_pane");
    // Leaves auto-get persistent="true"
    ctx.set(9, 1, 9, "oak_leaves");
  });

  // Pure coordinate samplers
  const line = ctx.geo.line3D({ x: 0, y: 0, z: 0 }, { x: 4, y: 4, z: 0 });
  assert.ok(line.length >= 5);
  const arch = ctx.geo.arch3D({ x: 0, y: 0, z: 0 }, { x: 6, y: 0, z: 0 }, 3);
  assert.ok(arch.some((p) => p.y === 3));

  const mat = ctx.compile(lockResult);
  const blockAt = (x: number, y: number, z: number) => mat.ir.palette[mat.ir.paletteIndices[voxelIndex(x, y, z, mat.ir.size)]!]!;
  assert.equal(blockAt(2, 1, 2).blockId, "minecraft:dark_oak_stairs");
  assert.equal(blockAt(2, 1, 2).properties.facing, "north");
  assert.equal(blockAt(3, 1, 2).blockId, "minecraft:dark_oak_slab");
  assert.equal(blockAt(3, 1, 2).properties.type, "top");
  assert.equal(blockAt(8, 2, 5).properties.facing, "west"); // Auto-mirrored!
  assert.equal(blockAt(8, 6, 5).properties.facing, "west"); // Auto-stacked!
  assert.equal(blockAt(5, 1, 1).properties.facing, "north"); // onFacade "out" resolved!
  assert.equal(blockAt(9, 1, 9).properties.persistent, "true"); // Auto-persistent leaves!

  const audit = auditSurvival(ir, mat.ir, snapshot, mat.editedIndices, mcSnap);
  assert.ok(audit.offline_checks.advisories.some((a) => a.ruleId === "UNSEALED_PANE_DIAGONAL_GAP"));
});

test("Phase B skeleton detects open-air shelter stories, threshold doors, and sliceRegion / findLocks", () => {
  const { ir, set } = makeTinyIr({ x: 10, y: 8, z: 10 });
  // Open-air pavilion (0 side walls! just 4 corner pillars + flat stone floor at y=0 + glass canopy at y=4)
  for (let z = 1; z <= 8; z++) for (let x = 1; x <= 8; x++) {
    set(x, 0, z, "stone_bricks");
    set(x, 4, z, "glass");
  }
  for (let y = 1; y <= 3; y++) {
    set(1, y, 1, "quartz_pillar"); set(8, y, 1, "quartz_pillar");
    set(1, y, 8, "quartz_pillar"); set(8, y, 8, "quartz_pillar");
  }
  const sk = extractHardFactSkeleton(ir);
  assert.ok((sk.stories?.length ?? 0) >= 1, "Open-air glass canopy should be detected as a semi_open story");
  assert.equal(sk.stories![0]!.enclosure, "semi_open");
  assert.equal(sk.stories![0]!.yFloor, 1);

  const locks = computeTopologicalPermissionMask(ir);
  const sl = sliceRegion(ir, locks, { axis: "y", coord: 1, mode: "both" });
  assert.ok(sl.blocksAscii?.includes("z=  1"));
  assert.ok(sl.locksAscii?.includes("z=  1"));
  const fl = findLocks(ir, locks);
  assert.equal(fl.counts.RED, 0);
});
