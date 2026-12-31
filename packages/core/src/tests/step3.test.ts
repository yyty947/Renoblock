import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  makeBlockState,
  PermissionCode,
  voxelIndex,
  VoxelPresence,
  type CanonicalVoxelIR,
} from "@renoblock/contracts";
import { readLitematic } from "@renoblock/io";
import {
  auditSurvival,
  collectBaseDefectFingerprints,
  computeBlockLight3D,
  computeDeliveryBom,
  computeTopologicalPermissionMask,
  createBaseAnalysisSnapshot,
  materialize,
  postEditSnap2Hop,
  RenoblockScriptContext,
  trialRevertGroup,
} from "../index.js";

function makeTinyIr(size = { x: 10, y: 10, z: 10 }): {
  ir: CanonicalVoxelIR;
  set: (x: number, y: number, z: number, id: string, props?: Record<string, string>) => void;
} {
  const vol = size.x * size.y * size.z;
  const palette = [makeBlockState("minecraft:air")];
  const map = new Map([["minecraft:air", 0]]);
  const presence = new Uint8Array(vol).fill(VoxelPresence.AIR);
  const paletteIndices = new Uint16Array(vol).fill(0);

  const set = (x: number, y: number, z: number, id: string, props: Record<string, string> = {}) => {
    const spec = makeBlockState(id, props);
    let pIdx = map.get(spec.stateStr);
    if (pIdx === undefined) {
      pIdx = palette.length;
      palette.push(spec);
      map.set(spec.stateStr, pIdx);
    }
    const i = voxelIndex(x, y, z, size);
    presence[i] = pIdx === 0 ? VoxelPresence.AIR : VoxelPresence.BLOCK;
    paletteIndices[i] = pIdx;
  };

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
      regionName: "Test",
      originalPosition: { x: 0, y: 0, z: 0 },
      originalSignedSize: size,
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    sidecar: { blockEntities: [], entities: [], pendingBlockTicks: [], pendingFluidTicks: [] },
  };
  return { ir, set };
}

test("3-color topological locks protect redstone, QC, observer watch face, painting back wall, farmland & mod blocks", async () => {
  const fixPath = path.resolve(process.cwd(), "fixtures/synthetic/01_chiral_redstone_and_containers.litematic");
  const ir = await readLitematic(new Uint8Array(fs.readFileSync(fixPath)));
  const locks = computeTopologicalPermissionMask(ir);

  // Observer at (4,1,8) facing west watches (3,1,8) -> RED + in observerWatchedIndices
  assert.equal(locks.permissionMask[voxelIndex(4, 1, 8, ir.size)], PermissionCode.RED);
  assert.equal(locks.permissionMask[voxelIndex(3, 1, 8, ir.size)], PermissionCode.RED);
  assert.equal(locks.observerWatchedIndices.has(voxelIndex(3, 1, 8, ir.size)), true);

  // Sticky piston at (7,1,8) -> QC zone above (7,2,8) is RED; slime at (8,1,8) is RED
  assert.equal(locks.permissionMask[voxelIndex(7, 2, 8, ir.size)], PermissionCode.RED);
  assert.equal(locks.permissionMask[voxelIndex(8, 1, 8, ir.size)], PermissionCode.RED);

  // Chest at (7,1,3) is RED, lid clearance (7,2,3) is YELLOW
  assert.equal(locks.permissionMask[voxelIndex(7, 1, 3, ir.size)], PermissionCode.RED);
  assert.equal(locks.permissionMask[voxelIndex(7, 2, 3, ir.size)], PermissionCode.YELLOW);

  // Painting at (7,3,3) facing south -> inert solid support wall at (7,3,2) is ORANGE_RESKIN (allows solid reskin, blocks air/slab!)
  assert.equal(locks.permissionMask[voxelIndex(7, 3, 2, ir.size)], PermissionCode.ORANGE_RESKIN);

  // Mod firewall (D-13): non-minecraft:* block RED + 1-block YELLOW buffer
  const { ir: modIr, set } = makeTinyIr({ x: 6, y: 6, z: 6 });
  set(3, 2, 3, "create:mechanical_bearing");
  set(4, 2, 3, "minecraft:stone");
  const modLocks = computeTopologicalPermissionMask(modIr);
  assert.equal(modLocks.permissionMask[voxelIndex(3, 2, 3, modIr.size)], PermissionCode.RED);
  assert.equal(modLocks.permissionMask[voxelIndex(4, 2, 3, modIr.size)], PermissionCode.YELLOW);
});

test("postEditSnap2Hop updates stair corners & stacked walls top-down while hard-clamping RED/observer voxels", () => {
  const { ir, set } = makeTinyIr({ x: 8, y: 6, z: 8 });
  // Two orthogonal stairs forming an outer corner at (3,1,3)
  set(3, 1, 3, "minecraft:oak_stairs", { facing: "north", half: "bottom", shape: "straight", waterlogged: "false" });
  set(3, 1, 2, "minecraft:oak_stairs", { facing: "west", half: "bottom", shape: "straight", waterlogged: "false" });
  // Stacked cobblestone walls at (5,1,5) and (5,2,5) next to solid stone at (6,1,5) & (6,2,5)
  set(5, 1, 5, "minecraft:cobblestone_wall", { east: "none", north: "none", south: "none", up: "true", waterlogged: "false", west: "none" });
  set(5, 2, 5, "minecraft:cobblestone_wall", { east: "none", north: "none", south: "none", up: "true", waterlogged: "false", west: "none" });
  set(6, 1, 5, "minecraft:stone");
  set(6, 2, 5, "minecraft:stone");
  // Observer at (1,1,1) facing east watches fence at (2,1,1) -> MUST NOT BE TOUCHED!
  set(1, 1, 1, "minecraft:observer", { facing: "east", powered: "false" });
  set(2, 1, 1, "minecraft:oak_fence", { east: "false", north: "false", south: "false", waterlogged: "false", west: "false" });
  set(3, 1, 1, "minecraft:stone");

  const locks = computeTopologicalPermissionMask(ir);
  const edited = new Set([
    voxelIndex(3, 1, 3, ir.size),
    voxelIndex(6, 1, 5, ir.size),
    voxelIndex(6, 2, 5, ir.size),
    voxelIndex(3, 1, 1, ir.size),
  ]);
  const snapped = postEditSnap2Hop(ir, edited, locks.permissionMask, locks.observerWatchedIndices);

  const cornerStair = snapped.palette[snapped.paletteIndices[voxelIndex(3, 1, 3, ir.size)]!]!;
  assert.equal(cornerStair.properties.shape, "outer_left");

  const lowWall = snapped.palette[snapped.paletteIndices[voxelIndex(5, 1, 5, ir.size)]!]!;
  const highWall = snapped.palette[snapped.paletteIndices[voxelIndex(5, 2, 5, ir.size)]!]!;
  assert.equal(highWall.properties.east, "low");
  assert.equal(lowWall.properties.east, "tall"); // Top-down cascade!

  // Observer-watched fence at (2,1,1) MUST stay completely untouched (`east="false"`)!
  const watchedFence = snapped.palette[snapped.paletteIndices[voxelIndex(2, 1, 1, ir.size)]!]!;
  assert.equal(watchedFence.properties.east, "false");
});

test("auditSurvival verifies 26-adj floating vs diagonal roof, mud chest blocker, blockLight BFS & Creative passability exemption", () => {
  const { ir: baseIr, set: setBase } = makeTinyIr({ x: 8, y: 8, z: 8 });
  // Ground floor y=0, chest at (4,1,4), doorway path from edge x=0 -> (4,1,4)
  for (let z = 0; z < 8; z++) for (let x = 0; x < 8; x++) setBase(x, 0, z, "minecraft:stone");
  setBase(4, 1, 4, "minecraft:chest", { facing: "west", type: "single", waterlogged: "false" });
  // Diagonal pyramid stair stepping up from (1,1,1) -> (2,2,2) (26-adjacent connected!)
  setBase(1, 1, 1, "minecraft:oak_stairs", { facing: "east", half: "bottom", shape: "straight", waterlogged: "false" });

  const baseFps = collectBaseDefectFingerprints(baseIr);
  const { snapshot: survSnap } = createBaseAnalysisSnapshot(baseIr, { buildProfile: "survival_base", baseDefectFingerprints: baseFps });
  const { snapshot: creaSnap } = createBaseAnalysisSnapshot(baseIr, { buildProfile: "creative_landmark", baseDefectFingerprints: baseFps });

  // Edit 1: Add diagonal stair (2,2,2) [VALID 26-adj!], floating block at (6,6,6) [INVALID!], command_block at (1,1,6) [INVALID!], mud over chest at (4,2,4) [INVALID!]
  const { ir: badIr, set: setBad } = makeTinyIr({ x: 8, y: 8, z: 8 });
  for (let z = 0; z < 8; z++) for (let x = 0; x < 8; x++) setBad(x, 0, z, "minecraft:stone");
  setBad(4, 1, 4, "minecraft:chest", { facing: "west", type: "single", waterlogged: "false" });
  setBad(1, 1, 1, "minecraft:oak_stairs", { facing: "east", half: "bottom", shape: "straight", waterlogged: "false" });
  setBad(2, 2, 2, "minecraft:oak_stairs", { facing: "east", half: "bottom", shape: "straight", waterlogged: "false" }); // diagonal OK!
  setBad(6, 6, 6, "minecraft:stone"); // truly floating!
  setBad(1, 1, 6, "minecraft:command_block"); // creative-only!
  setBad(4, 2, 4, "minecraft:mud"); // conductive chest blocker!

  const edited = new Set([
    voxelIndex(2, 2, 2, baseIr.size),
    voxelIndex(6, 6, 6, baseIr.size),
    voxelIndex(1, 1, 6, baseIr.size),
    voxelIndex(4, 2, 4, baseIr.size),
  ]);
  const rep = auditSurvival(baseIr, badIr, survSnap, edited);
  assert.equal(rep.offline_checks.passed, false);
  const rules = new Set(rep.offline_checks.new_regressions.map((r) => r.ruleId));
  assert.equal(rules.has("FLOATING_26ADJ"), true);
  assert.equal(rules.has("CREATIVE_ONLY_BLOCK"), true);
  assert.equal(rules.has("CHEST_LID_BLOCKED"), true);
  // Confirm diagonal stair (2,2,2) was NOT flagged as floating!
  assert.equal(
    rep.offline_checks.new_regressions.some((r) => r.ruleId === "FLOATING_26ADJ" && r.pos.x === 2 && r.pos.y === 2),
    false,
  );

  // BuildProfile passability check: wall off chest completely with glass box (keeps lid unblocked via glass, but severs player walk route!)
  const { ir: walledIr, set: setWalled } = makeTinyIr({ x: 8, y: 8, z: 8 });
  for (let z = 0; z < 8; z++) for (let x = 0; x < 8; x++) setWalled(x, 0, z, "minecraft:stone");
  setWalled(4, 1, 4, "minecraft:chest", { facing: "west", type: "single", waterlogged: "false" });
  const wallEdited = new Set<number>();
  for (let y = 1; y <= 3; y++) {
    for (let z = 2; z <= 6; z++) {
      for (let x = 2; x <= 6; x++) {
        if (x === 2 || x === 6 || z === 2 || z === 6 || y === 3) {
          setWalled(x, y, z, "minecraft:glass");
          wallEdited.add(voxelIndex(x, y, z, baseIr.size));
        }
      }
    }
  }
  const repSurv = auditSurvival(baseIr, walledIr, survSnap, wallEdited);
  const repCrea = auditSurvival(baseIr, walledIr, creaSnap, wallEdited);
  assert.equal(repSurv.offline_checks.passed, false, "Survival mode must block severed route to reachable chest");
  assert.equal(repSurv.offline_checks.new_regressions.some((r) => r.ruleId === "BLOCKED_CORE_ROUTE"), true);
  assert.equal(repCrea.offline_checks.passed, true, "Creative Landmark must treat passability as advisory-only!");
  assert.equal(repCrea.offline_checks.advisories.some((r) => r.ruleId === "BLOCKED_CORE_ROUTE" && r.advisoryOnly), true);

  // 3D BFS blockLight check: placing a lantern illuminates nearby air >= 1
  setWalled(4, 2, 3, "minecraft:lantern", { hanging: "false", waterlogged: "false" });
  const light = computeBlockLight3D(walledIr);
  assert.equal(light[voxelIndex(4, 2, 3, baseIr.size)], 15);
  assert.ok(light[voxelIndex(4, 1, 3, baseIr.size)]! >= 14);
});

test("RenoblockScriptContext enforces locks, graceful recessedOpening fallback, Recycle-First BOM & trialRevertGroup", () => {
  const { ir: baseIr, set } = makeTinyIr({ x: 10, y: 8, z: 10 });
  for (let z = 0; z < 10; z++) for (let x = 0; x < 10; x++) set(x, 0, z, "minecraft:cobblestone");
  for (let y = 1; y <= 4; y++) {
    for (let x = 2; x <= 7; x++) { set(x, y, 2, "minecraft:cobblestone"); set(x, y, 7, "minecraft:oak_planks"); }
    for (let z = 3; z <= 6; z++) { set(2, y, z, "minecraft:oak_log", { axis: "y" }); set(7, y, z, "minecraft:oak_log", { axis: "y" }); }
  }
  // Chest directly behind north wall (z=2) at (4,1,3) -> innerClearance = 0!
  set(4, 1, 3, "minecraft:chest", { facing: "south", type: "single", waterlogged: "false" });

  const { snapshot, lockResult } = createBaseAnalysisSnapshot(baseIr, { buildProfile: "survival_base" });
  const ctx = new RenoblockScriptContext(baseIr, snapshot, 99);

  ctx.inGroup("c1/walls", () => {
    // Attempt to overwrite chest -> silently blocked by firewall!
    assert.equal(ctx.set(4, 1, 3, "minecraft:stone_bricks"), false);
    // Upgrade cobblestone to stone_bricks + strip oak_log in place
    ctx.preserveReplace({ min: { x: 2, y: 1, z: 2 }, max: { x: 7, y: 4, z: 2 } }, ["cobblestone"], ctx.pat.solid("stone_bricks"));
    ctx.preserveReplace({ min: { x: 2, y: 1, z: 3 }, max: { x: 2, y: 4, z: 6 } }, ["oak_log"], ctx.pat.preserve("stripped_oak_log"));
  });

  let openRes: { mode: string; changed: number } = { mode: "", changed: 0 };
  ctx.inGroup("c1/window", () => {
    // Opening at (4,1..2,2) has chest directly behind at (4,1,3) -> MUST degrade to outward_frame!
    openRes = ctx.recessedOpening({ min: { x: 4, y: 1, z: 2 }, max: { x: 4, y: 2, z: 2 } }, "north", {
      glassBlock: "minecraft:glass_pane",
      sillStairBlock: "minecraft:stone_brick_stairs",
      lintelSlabBlock: "minecraft:stone_brick_slab",
    });
  });

  // Group "c1/roof" places a block atop a newly raised wall block at (5,5,2) -> reverting wall leaves (5,6,2) floating!
  ctx.inGroup("c1/wall_top", () => { ctx.set(5, 5, 2, "minecraft:stone_bricks", {}, "air_only"); });
  ctx.inGroup("c1/roof_flag", () => { ctx.set(5, 6, 2, "minecraft:stone_brick_slab", { type: "bottom" }, "air_only"); });

  assert.equal(openRes.mode, "outward_frame");

  const mat = ctx.compile(lockResult);
  // Chest untouched
  assert.equal(mat.ir.palette[mat.ir.paletteIndices[voxelIndex(4, 1, 3, baseIr.size)]!]!.blockId, "minecraft:chest");

  // Recycle-First BOM: cobblestone -> stone_bricks gives recycle savings; oak_log -> stripped_oak_log is in-place axe_strip!
  const bom = computeDeliveryBom(baseIr, mat.ir, true);
  assert.ok(bom.recycleSavingsCount >= 10, `Expected Recycle-First savings >= 10, got ${bom.recycleSavingsCount}`);
  assert.equal(bom.inPlaceToolConvert.some((t) => t.tool === "axe_strip" && t.count >= 12), true);

  // Trial-revert "c1/wall_top" -> catches floating "c1/roof_flag" at (5,6,2)!
  const rev = trialRevertGroup(snapshot, baseIr, ctx.getGroups(), "c1/wall_top", lockResult);
  assert.equal(rev.impactedRemainingVoxels, 0);
  assert.equal(rev.removedGroupChangedVoxels, 1);
  assert.equal(rev.newRegressions.some((r) => r.ruleId === "FLOATING_26ADJ" && r.pos.x === 5 && r.pos.y === 6), true);
});

test("blind-review regressions: waterlogged lock, T-stair canTakeShape, fence_gate axis, pillar-removal floating & exact-ID BOM", () => {
  // 1. waterlogged block locked YELLOW; T-junction stairs stay straight via canTakeShape; fence_gate connects only perpendicular
  const { ir, set } = makeTinyIr({ x: 8, y: 6, z: 8 });
  set(2, 1, 2, "minecraft:oak_stairs", { facing: "north", half: "bottom", shape: "straight", waterlogged: "true" });
  // T-junction: center (4,1,4) facing north, front (4,1,3) facing west, AND side (5,1,4) also facing north -> canTakeShape blocks curving!
  set(4, 1, 4, "minecraft:oak_stairs", { facing: "north", half: "bottom", shape: "straight", waterlogged: "false" });
  set(4, 1, 3, "minecraft:oak_stairs", { facing: "west", half: "bottom", shape: "straight", waterlogged: "false" });
  set(5, 1, 4, "minecraft:oak_stairs", { facing: "north", half: "bottom", shape: "straight", waterlogged: "false" });
  // Fence at (2,1,5) south of fence_gate facing north (gate spans E-W, so north connection must be false!)
  set(2, 1, 4, "minecraft:oak_fence_gate", { facing: "north", in_wall: "false", open: "false", powered: "false" });
  set(2, 1, 5, "minecraft:oak_fence", { east: "false", north: "false", south: "false", waterlogged: "false", west: "false" });

  const locks = computeTopologicalPermissionMask(ir);
  assert.equal(locks.permissionMask[voxelIndex(2, 1, 2, ir.size)], PermissionCode.YELLOW);

  const snapped = postEditSnap2Hop(ir, new Set([voxelIndex(4, 1, 4, ir.size), voxelIndex(2, 1, 5, ir.size)]), locks.permissionMask);
  assert.equal(snapped.palette[snapped.paletteIndices[voxelIndex(4, 1, 4, ir.size)]!]!.properties.shape, "straight");
  assert.equal(snapped.palette[snapped.paletteIndices[voxelIndex(2, 1, 5, ir.size)]!]!.properties.north, "false");

  // 2. Deleting load-bearing pillar leaves old roof block floating -> caught by FLOATING_26ADJ!
  const { ir: pBase, set: setP } = makeTinyIr({ x: 5, y: 5, z: 5 });
  setP(2, 0, 2, "minecraft:stone");
  setP(2, 1, 2, "minecraft:stone");
  setP(2, 2, 2, "minecraft:oak_planks");
  const pFps = collectBaseDefectFingerprints(pBase);
  const { snapshot: pSnap, lockResult: pLocks } = createBaseAnalysisSnapshot(pBase, { baseDefectFingerprints: pFps });
  const pCtx = new RenoblockScriptContext(pBase, pSnap, 7);
  pCtx.inGroup("c1/cut", () => { pCtx.clear(2, 1, 2); pCtx.set(0, 0, 0, "stone_bricks"); }); // also tests bare ID normalization!
  const pMat = pCtx.compile(pLocks);
  assert.equal(pMat.ir.palette[pMat.ir.paletteIndices[voxelIndex(0, 0, 0, pBase.size)]!]!.blockId, "minecraft:stone_bricks");
  const pAudit = auditSurvival(pBase, pMat.ir, pSnap, pMat.editedIndices);
  assert.equal(pAudit.offline_checks.new_regressions.some((r) => r.ruleId === "FLOATING_26ADJ" && r.pos.y === 2), true);

  // 3. BOM exact-ID direct reuse (relocated bricks) & no illegal reverse crafting (oak_planks must NOT recycle into oak_log!)
  const { ir: bA, set: sA } = makeTinyIr({ x: 4, y: 4, z: 4 });
  sA(0, 0, 0, "minecraft:bricks");
  sA(1, 0, 0, "minecraft:oak_planks");
  const { ir: bB, set: sB } = makeTinyIr({ x: 4, y: 4, z: 4 });
  sB(2, 0, 0, "minecraft:bricks"); // moved bricks -> 100% direct recycle!
  sB(3, 0, 0, "minecraft:oak_log", { axis: "y" }); // planks CANNOT craft back into log -> 0 recycle!
  const bom = computeDeliveryBom(bA, bB, true);
  assert.equal(bom.recycleSavingsCount, 1);
  assert.equal(bom.netPlace.some((x) => x.blockId === "minecraft:oak_log" && x.count === 1), true);
  assert.equal(bom.netPlace.some((x) => x.blockId === "minecraft:bricks"), false);
});
