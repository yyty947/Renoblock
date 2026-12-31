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
  type ZoneIntentRule,
} from "@renoblock/contracts";
import { loadMc12111Snapshot } from "@renoblock/io";
import {
  applyDecorativeRedstoneUnlock,
  auditSurvival,
  canReskinLockedVoxel,
  collectBaseDefectFingerprints,
  computeSiteIdentityDigest,
  computeTopologicalPermissionMask,
  convertScriptResultToGroupedPatch,
  createBaseAnalysisSnapshot,
  getHumanLabelForRule,
  lintRenovationScript,
  materializeGroupedPatch,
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
      regionName: "Wave4ACoreRules",
      originalPosition: { x: 0, y: 64, z: 0 },
      originalSignedSize: { ...size },
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    sidecar: { blockEntities, entities, pendingBlockTicks: [], pendingFluidTicks: [] },
  };

  return { ir, set, setPresence, blockEntities, entities };
}

test("Wave 4A Task 1: Omitted script connection props auto-settle cleanly while explicit wrong props & external patches STILL fail P0-03", () => {
  const mcSnap = loadMc12111Snapshot();
  const m = makeIr({ x: 10, y: 5, z: 10 });
  for (let x = 0; x < 10; x++) for (let z = 0; z < 10; z++) m.set(x, 0, z, "minecraft:stone");
  m.set(3, 1, 2, "minecraft:stone"); // solid anchor next to fence/pane/wall
  m.set(6, 1, 2, "minecraft:oak_stairs", { facing: "west", half: "bottom", shape: "straight", waterlogged: "false" });
  m.set(2, 1, 6, "minecraft:oak_fence", { east: "true", west: "false", north: "false", south: "false", waterlogged: "false" });
  m.set(3, 1, 6, "minecraft:stone");

  const { snapshot, lockResult } = createBaseAnalysisSnapshot(m.ir, { snapshot: mcSnap });
  const baseDigest = computeSiteIdentityDigest(m.ir, "a".repeat(64));

  // 1) Normal script omitting connection props on stairs, fence, glass_pane, iron_bars, wall, and GREEN swap -> PASSES!
  const ctxOk = new RenoblockScriptContext(m.ir, snapshot, 42, mcSnap, lockResult);
  ctxOk.inGroup("g/omitted_conn", () => {
    assert.equal(ctxOk.set(2, 1, 2, "minecraft:oak_fence"), true); // east auto-settles true
    assert.equal(ctxOk.set(4, 1, 2, "minecraft:glass_pane"), true); // west auto-settles true
    assert.equal(ctxOk.set(3, 1, 3, "minecraft:stone_brick_wall"), true); // north/up auto-settle
    assert.equal(ctxOk.set(6, 1, 3, "minecraft:oak_stairs", { facing: "north", half: "bottom" }), true); // shape auto-settles outer_left
    assert.equal(ctxOk.swap(2, 1, 6, "minecraft:spruce_fence"), true);
    assert.equal(ctxOk.clear(3, 1, 6), true); // fence east becomes false cleanly
  });
  const okPatch = convertScriptResultToGroupedPatch({
    projectId: "proj_00004a01",
    expectedRevision: 1,
    baseIr: m.ir,
    baseSiteIdentity: baseDigest,
    groups: ctxOk.getGroups(),
    producer: "script_apply",
  });
  const matOk = materializeGroupedPatch(m.ir, okPatch, lockResult, { baseSiteIdentity: baseDigest, snapshot: mcSnap });
  assert.equal(matOk.impact.modifiedCandidateStateCount, 0, `Expected 0 modifiedCandidateStateCount, got ${JSON.stringify(matOk.impact.modifiedCandidateSamples)}`);
  assert.equal(matOk.impact.allRequestedPromisesMet, true);
  assert.equal(matOk.ir.palette[matOk.ir.paletteIndices[voxelIndex(2, 1, 2, m.ir.size)]!]!.properties.east, "true");
  assert.equal(matOk.ir.palette[matOk.ir.paletteIndices[voxelIndex(6, 1, 3, m.ir.size)]!]!.properties.shape, "outer_left");
  assert.equal(matOk.ir.palette[matOk.ir.paletteIndices[voxelIndex(2, 1, 6, m.ir.size)]!]!.properties.east, "false");

  // 2) Script that EXPLICITLY passed `east: "false"` on a fence next to stone -> STILL fails P0-03!
  const ctxExplicitWrong = new RenoblockScriptContext(m.ir, snapshot, 42, mcSnap, lockResult);
  ctxExplicitWrong.inGroup("g/explicit_wrong", () => {
    assert.equal(ctxExplicitWrong.set(2, 1, 2, "minecraft:oak_fence", { east: "false" }), true);
  });
  const wrongScriptPatch = convertScriptResultToGroupedPatch({
    projectId: "proj_00004a01",
    expectedRevision: 1,
    baseIr: m.ir,
    baseSiteIdentity: baseDigest,
    groups: ctxExplicitWrong.getGroups(),
    producer: "script_apply",
  });
  const matExplicitWrong = materializeGroupedPatch(m.ir, wrongScriptPatch, lockResult, { baseSiteIdentity: baseDigest, snapshot: mcSnap });
  assert.equal(matExplicitWrong.impact.modifiedCandidateStateCount, 1);
  assert.equal(matExplicitWrong.impact.allRequestedPromisesMet, false);
  assert.ok(matExplicitWrong.impact.unverifiedReasons.includes("MODIFIED_CANDIDATE_STATES:1"));

  // 3) External patch / full litematic candidate with wrong/omitted connection state -> STILL fails P0-03!
  const extPatch: GroupedPatchArtifact = {
    schemaVersion: 1,
    artifactId: "patch_ext_p003",
    projectId: "proj_00004a01",
    expectedRevision: 1,
    producer: "external_full_litematic",
    baseSiteIdentity: baseDigest,
    coordinateFrame: {
      origin: { x: 0, y: 64, z: 0 },
      signedSize: m.ir.size,
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    palette: [makeBlockState("minecraft:oak_fence", {})],
    groups: [
      {
        groupId: "g/ext_fence",
        order: 0,
        description: "External fence missing connection props",
        ops: [{ pos: { x: 2, y: 1, z: 2 }, newPresence: VoxelPresence.BLOCK, newStateIdx: 0 }],
      },
    ],
  };
  const matExt = materializeGroupedPatch(m.ir, extPatch, lockResult, { baseSiteIdentity: baseDigest, snapshot: mcSnap });
  assert.equal(matExt.impact.modifiedCandidateStateCount, 1);
  assert.equal(matExt.impact.allRequestedPromisesMet, false);
});

test("Wave 4A Task 2: Creative isolated decorative pistons emit zero QC cloud + notice; survival stays locked; player unlockDecorativeRedstone works", () => {
  const mcSnap = loadMc12111Snapshot();
  const m = makeIr({ x: 14, y: 6, z: 8 });
  for (let x = 0; x < 14; x++) for (let z = 0; z < 8; z++) m.set(x, 0, z, "minecraft:stone");

  // 1) Isolated decorative pistons side-by-side at (2,1,2) and (3,1,2) (zero redstone triggers within Manhattan 2)
  m.set(2, 1, 2, "minecraft:piston", { facing: "up", extended: "false" });
  m.set(3, 1, 2, "minecraft:sticky_piston", { facing: "up", extended: "false" });
  // 2) Active piston at (9,1,2) with lever at (10,1,2) (within Manhattan 2 -> MUST keep full RED + QC cloud!)
  m.set(9, 1, 2, "minecraft:piston", { facing: "east", extended: "false" });
  m.set(10, 1, 2, "minecraft:lever", { face: "floor", facing: "north", powered: "false" });
  // 3) Chest at (2,1,5) inside unlock zone -> MUST remain RED even when unlockDecorativeRedstone=true!
  m.set(2, 1, 5, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
  m.blockEntities.push({
    pos: { x: 2, y: 1, z: 5 },
    meta: { id: "minecraft:chest", pos: { x: 2, y: 1, z: 5 }, isNonEmpty: true, filledSlots: 1, hasSignText: false },
    rawNbt: { id: "minecraft:chest", Items: [{ Slot: 0, id: "minecraft:diamond", count: 1 }] },
  });

  const crea = computeTopologicalPermissionMask(m.ir, mcSnap, { buildProfile: "creative_landmark" });
  const surv = computeTopologicalPermissionMask(m.ir, mcSnap, { buildProfile: "survival_base" });

  // Creative isolated pistons: ORANGE_RESKIN + decorativePistonNotice, ZERO QC cloud around (2,2,2)/(2,1,1)/(2,3,2)!
  assert.equal(crea.permissionMask[voxelIndex(2, 1, 2, m.ir.size)], PermissionCode.ORANGE_RESKIN);
  assert.equal(crea.lockReasons.get(voxelIndex(2, 1, 2, m.ir.size)), "decorative_piston_creative");
  assert.equal(crea.permissionMask[voxelIndex(3, 1, 2, m.ir.size)], PermissionCode.ORANGE_RESKIN);
  assert.equal(crea.permissionMask[voxelIndex(2, 2, 2, m.ir.size)], PermissionCode.GREEN, "Creative decorative piston must NOT radiate qc_zone above");
  assert.equal(crea.permissionMask[voxelIndex(2, 1, 1, m.ir.size)], PermissionCode.GREEN, "Creative decorative piston must NOT radiate qc_neighbor");
  assert.equal(crea.permissionMask[voxelIndex(2, 3, 2, m.ir.size)], PermissionCode.GREEN, "Creative decorative piston must NOT radiate qc_upper_buffer");
  assert.ok(crea.decorativePistonNotice);
  assert.equal(crea.decorativePistonNotice.count, 2);

  // Active piston at (9,1,2) keeps RED + QC cloud even in creative_landmark!
  assert.equal(crea.permissionMask[voxelIndex(9, 1, 2, m.ir.size)], PermissionCode.RED);
  assert.equal(crea.permissionMask[voxelIndex(9, 2, 2, m.ir.size)], PermissionCode.RED);

  // Survival keeps FULL piston + QC protection on isolated piston at (2,1,2)!
  assert.equal(surv.permissionMask[voxelIndex(2, 1, 2, m.ir.size)], PermissionCode.RED);
  assert.equal(surv.permissionMask[voxelIndex(2, 2, 2, m.ir.size)], PermissionCode.RED);
  assert.equal(surv.decorativePistonNotice, undefined);

  // Player-only ZoneIntentRule.unlockDecorativeRedstone === true unlocks pistons & QC in zone, preserves chest!
  const unlockRule: ZoneIntentRule = {
    id: "z_unlock_deco",
    bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 5, y: 5, z: 7 } },
    intensity: "light_remodel",
    unlockDecorativeRedstone: true,
  };
  const unlockedCrea = applyDecorativeRedstoneUnlock(m.ir, crea, [unlockRule]);
  assert.equal(unlockedCrea.permissionMask[voxelIndex(2, 1, 2, m.ir.size)], PermissionCode.GREEN);
  assert.equal(unlockedCrea.lockReasons.get(voxelIndex(2, 1, 2, m.ir.size)), "player_unlocked_decorative_redstone");
  assert.equal(unlockedCrea.permissionMask[voxelIndex(2, 1, 5, m.ir.size)], PermissionCode.RED, "Chest must stay RED even inside unlockDecorativeRedstone zone");

  const unlockedSurv = computeTopologicalPermissionMask(m.ir, mcSnap, {
    buildProfile: "survival_base",
    zoneRules: [unlockRule],
  });
  assert.equal(unlockedSurv.permissionMask[voxelIndex(2, 1, 2, m.ir.size)], PermissionCode.GREEN);
  assert.equal(unlockedSurv.permissionMask[voxelIndex(2, 2, 2, m.ir.size)], PermissionCode.GREEN);
  assert.equal(unlockedSurv.permissionMask[voxelIndex(2, 1, 5, m.ir.size)], PermissionCode.RED);

  // Safety regression (#78): hopper/dispenser/crafter/lectern WITHOUT sidecar BE, entity anchors, READONLY cells,
  // mod blocks, and unresolved clusterId-only rules must NEVER be unlocked!
  const s = makeIr({ x: 10, y: 8, z: 8 });
  for (let x = 0; x < 10; x++) for (let z = 0; z < 8; z++) s.set(x, 0, z, "minecraft:stone");
  // Cluster 1 (x=1..5): decorative piston + container redstone blocks with ZERO sidecar BE entries + mod block + entity
  s.set(1, 1, 2, "minecraft:piston", { facing: "up", extended: "false" });
  s.set(2, 1, 2, "minecraft:hopper", { enabled: "true", facing: "down" }); // NO BE sidecar!
  s.set(3, 1, 2, "minecraft:dispenser", { facing: "north", triggered: "false" }); // NO BE sidecar!
  s.set(4, 1, 2, "minecraft:crafter", { orientation: "north_up", crafting: "false", triggered: "false" }); // NO BE sidecar!
  s.set(5, 1, 2, "minecraft:lectern", { facing: "north", has_book: "false", powered: "false" }); // NO BE sidecar!
  s.set(2, 1, 4, "create:mechanical_bearing"); // non-vanilla mod block
  s.set(3, 1, 4, "minecraft:barrier"); // protected special block
  // Wall-signal column at (4, 1..6, 5) with observer at (4, 7, 5) -> horizontal neighbor (5, 3, 5) is READONLY!
  for (let y = 1; y <= 6; y++) s.set(4, y, 5, "minecraft:stone_brick_wall", { east: "none", west: "none", north: "none", south: "none", up: "true", waterlogged: "false" });
  s.set(4, 7, 5, "minecraft:observer", { facing: "down", powered: "false" });
  // Armor stand entity at (1, 1, 5) next to piston
  s.entities.push({
    meta: { id: "minecraft:armor_stand", pos: { x: 1, y: 1, z: 5 }, anchor: { kind: "block_pos", pos: { x: 1, y: 1, z: 5 } } },
    rawNbt: { id: "minecraft:armor_stand" },
  });
  // Cluster 2 (x=8): separate piston outside cluster 1
  s.set(8, 1, 2, "minecraft:piston", { facing: "up", extended: "false" });

  const sLocks = computeTopologicalPermissionMask(s.ir, mcSnap, { buildProfile: "survival_base" });
  assert.equal(sLocks.permissionMask[voxelIndex(5, 3, 5, s.ir.size)], PermissionCode.READONLY);

  // 1) Unresolved clusterId-only rule (no bounds, no matching cluster) MUST NOT expand to 0..size-1!
  const clusterOnlyRule: ZoneIntentRule = {
    id: "z_cluster_only",
    clusterId: "cluster_1",
    intensity: "light_remodel",
    unlockDecorativeRedstone: true,
  };
  const noExpand = applyDecorativeRedstoneUnlock(s.ir, sLocks, [clusterOnlyRule]);
  assert.equal(noExpand.permissionMask[voxelIndex(1, 1, 2, s.ir.size)], PermissionCode.RED, "Unresolved clusterId-only rule must not unlock cluster 1");
  assert.equal(noExpand.permissionMask[voxelIndex(8, 1, 2, s.ir.size)], PermissionCode.RED, "Unresolved clusterId-only rule must never leak into other clusters");

  // 2) With explicit cluster bounds lookup, ONLY cluster 1's pure piston unlocks; hopper/dispenser/crafter/lectern (no BE),
  // mod block, barrier, entity anchor, READONLY neighbor, and cluster 2's piston ALL stay strictly protected!
  const withClusterBounds = applyDecorativeRedstoneUnlock(s.ir, sLocks, [clusterOnlyRule], [
    { clusterId: "cluster_1", bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 6, y: 7, z: 7 } } },
  ]);
  assert.equal(withClusterBounds.permissionMask[voxelIndex(1, 1, 2, s.ir.size)], PermissionCode.GREEN, "Pure piston in cluster_1 unlocks cleanly");
  assert.equal(withClusterBounds.permissionMask[voxelIndex(2, 1, 2, s.ir.size)], PermissionCode.RED, "Hopper without BE must stay RED");
  assert.equal(withClusterBounds.permissionMask[voxelIndex(3, 1, 2, s.ir.size)], PermissionCode.RED, "Dispenser without BE must stay RED");
  assert.equal(withClusterBounds.permissionMask[voxelIndex(4, 1, 2, s.ir.size)], PermissionCode.RED, "Crafter without BE must stay RED");
  assert.equal(withClusterBounds.permissionMask[voxelIndex(5, 1, 2, s.ir.size)], PermissionCode.RED, "Lectern without BE must stay RED");
  assert.equal(withClusterBounds.permissionMask[voxelIndex(2, 1, 4, s.ir.size)], PermissionCode.RED, "Mod block must stay RED");
  assert.equal(withClusterBounds.permissionMask[voxelIndex(3, 1, 4, s.ir.size)], PermissionCode.RED, "Barrier must stay RED");
  assert.equal(withClusterBounds.permissionMask[voxelIndex(1, 1, 5, s.ir.size)], PermissionCode.RED, "Entity anchor must stay RED");
  assert.equal(withClusterBounds.permissionMask[voxelIndex(5, 3, 5, s.ir.size)], PermissionCode.READONLY, "READONLY cell must stay READONLY");
  assert.equal(withClusterBounds.permissionMask[voxelIndex(8, 1, 2, s.ir.size)], PermissionCode.RED, "Other cluster piston must stay RED");
});

test("Wave 4A A1 & A2: Chest lid glass/slabs/stairs, empty farmland crops, and same-shape water-containment/lighting/leaves swaps", () => {
  const mcSnap = loadMc12111Snapshot();
  const m = makeIr({ x: 10, y: 5, z: 8 });
  for (let x = 0; x < 10; x++) for (let z = 0; z < 8; z++) m.set(x, 0, z, "minecraft:stone");

  // A1: Chest at (2,1,2) & empty farmland at (4,0,2) & planted farmland at (6,0,2)
  m.set(2, 1, 2, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
  m.set(4, 0, 2, "minecraft:farmland", { moisture: "7" });
  m.set(6, 0, 2, "minecraft:farmland", { moisture: "7" });
  m.set(6, 1, 2, "minecraft:wheat", { age: "7" });

  // A2: Water at (4,1,5) bordered by double slab (3,1,5), sea_lantern (5,1,5), persistent oak_leaves (4,1,4),
  // and waterlogged oak_stairs at (7,1,5)
  m.set(4, 1, 5, "minecraft:water", { level: "0" });
  m.set(3, 1, 5, "minecraft:oak_slab", { type: "double", waterlogged: "false" });
  m.set(5, 1, 5, "minecraft:sea_lantern");
  m.set(4, 1, 4, "minecraft:oak_leaves", { persistent: "true", distance: "7", waterlogged: "false" });
  m.set(7, 1, 5, "minecraft:oak_stairs", { facing: "north", half: "bottom", shape: "straight", waterlogged: "true" });

  const { snapshot, lockResult } = createBaseAnalysisSnapshot(m.ir, { snapshot: mcSnap });
  const ctx = new RenoblockScriptContext(m.ir, snapshot, 42, mcSnap, lockResult);

  // A1 checks (via canSet + set/safeSet)
  assert.equal(ctx.canSet(2, 2, 2, "minecraft:glass"), true);
  assert.equal(ctx.canSet(2, 2, 2, "minecraft:light_blue_stained_glass"), true);
  assert.equal(ctx.canSet(2, 2, 2, "minecraft:tinted_glass"), true);
  assert.equal(ctx.canSet(2, 2, 2, "minecraft:oak_slab", { type: "bottom" }), true);
  assert.equal(ctx.canSet(2, 2, 2, "minecraft:oak_stairs", { facing: "north", half: "bottom" }), true);
  assert.equal(ctx.canSet(2, 2, 2, "minecraft:stone"), false, "Conductive stone still blocked above chest");
  assert.equal(ctx.canSet(2, 2, 2, "minecraft:oak_slab", { type: "double" }), false, "Double slab still blocked above chest");

  assert.equal(ctx.canSet(4, 1, 2, "minecraft:wheat"), true);
  assert.equal(ctx.canSet(4, 1, 2, "minecraft:carrots"), true);
  assert.equal(ctx.canSet(4, 1, 2, "minecraft:torchflower_crop"), true);
  assert.equal(ctx.canSet(4, 1, 2, "minecraft:stone"), false, "Stone still blocked above farmland");
  assert.equal(ctx.canSet(6, 1, 2, "minecraft:carrots"), false, "Existing planted wheat remains RED protected");

  // A2 checks
  assert.equal(ctx.canSet(3, 1, 5, "minecraft:birch_slab", { type: "double", waterlogged: "false" }), true);
  assert.equal(ctx.canSet(3, 1, 5, "minecraft:birch_slab", { type: "bottom", waterlogged: "false" }), false);
  assert.equal(ctx.canSet(5, 1, 5, "minecraft:glowstone"), true);
  assert.equal(ctx.canSet(5, 1, 5, "minecraft:ochre_froglight", { axis: "y" }), true);
  assert.equal(ctx.canSet(4, 1, 4, "minecraft:spruce_leaves", { persistent: "true", waterlogged: "false" }), true);
  assert.equal(ctx.canSet(7, 1, 5, "minecraft:spruce_stairs", { facing: "north", half: "bottom", shape: "straight", waterlogged: "true" }), true);
  assert.equal(ctx.canSet(7, 1, 5, "minecraft:spruce_stairs", { facing: "north", half: "bottom", shape: "straight", waterlogged: "false" }), false);
  assert.equal(ctx.canSet(4, 1, 5, "minecraft:stone"), false, "Raw water remains locked");

  // Apply actual writes & verify zero pre-skips
  ctx.inGroup("g/a1_a2", () => {
    assert.equal(ctx.safeSet(2, 2, 2, "minecraft:glass"), true);
    assert.equal(ctx.safeSet(4, 1, 2, "minecraft:wheat"), true);
    assert.equal(ctx.swap(3, 1, 5, "minecraft:birch_slab"), true);
    assert.equal(ctx.swap(5, 1, 5, "minecraft:glowstone"), true);
    assert.equal(ctx.swap(4, 1, 4, "minecraft:spruce_leaves"), true);
    assert.equal(ctx.swap(7, 1, 5, "minecraft:spruce_stairs"), true);
  });
  assert.equal(ctx.preSkippedCount, 0);
  // Direct unit check on canReskinLockedVoxel
  assert.equal(
    canReskinLockedVoxel(
      PermissionCode.YELLOW,
      "fluid_retaining_wall",
      makeBlockState("minecraft:sea_lantern"),
      makeBlockState("minecraft:ochre_froglight", { axis: "y" }),
      mcSnap,
    ),
    true,
  );
});

test("Wave 4A A3 & A4: Floating reskin inheritance, clean door relocation, and inherited lava exposure", () => {
  const mcSnap = loadMc12111Snapshot();
  const base = makeIr({ x: 9, y: 6, z: 9 });
  for (let x = 0; x < 9; x++) for (let z = 0; z < 9; z++) base.set(x, 0, z, "minecraft:stone");
  // Pre-existing floating stone at (2, 4, 2)
  base.set(2, 4, 2, "minecraft:stone");
  // Pre-existing door at (4, 1..2, 4)
  base.set(4, 1, 4, "minecraft:oak_door", { facing: "north", half: "lower", hinge: "left", open: "false", powered: "false" });
  base.set(4, 2, 4, "minecraft:oak_door", { facing: "north", half: "upper", hinge: "left", open: "false", powered: "false" });
  // Pre-existing lava at (2, 1, 7) with flammable oak_planks at (4, 1, 7) and air at (3, 1, 7)
  base.set(2, 1, 7, "minecraft:lava", { level: "0" });
  base.set(4, 1, 7, "minecraft:oak_planks");

  const baseFps = collectBaseDefectFingerprints(base.ir, mcSnap);
  const { snapshot: survSnap } = createBaseAnalysisSnapshot(base.ir, {
    buildProfile: "survival_base",
    baseDefectFingerprints: baseFps,
    snapshot: mcSnap,
  });

  // 1) Reskin floating stone -> stone_bricks, relocate door 1 block east (5,1..2,4), swap exposed oak_planks -> birch_planks
  const after = makeIr({ x: 9, y: 6, z: 9 });
  for (let x = 0; x < 9; x++) for (let z = 0; z < 9; z++) after.set(x, 0, z, "minecraft:stone");
  after.set(2, 4, 2, "minecraft:stone_bricks");
  after.set(5, 1, 4, "minecraft:spruce_door", { facing: "north", half: "lower", hinge: "left", open: "false", powered: "false" });
  after.set(5, 2, 4, "minecraft:spruce_door", { facing: "north", half: "upper", hinge: "left", open: "false", powered: "false" });
  after.set(2, 1, 7, "minecraft:lava", { level: "0" });
  after.set(4, 1, 7, "minecraft:birch_planks");

  const edited = new Set([
    voxelIndex(2, 4, 2, base.ir.size),
    voxelIndex(4, 1, 4, base.ir.size),
    voxelIndex(4, 2, 4, base.ir.size),
    voxelIndex(5, 1, 4, base.ir.size),
    voxelIndex(5, 2, 4, base.ir.size),
    voxelIndex(4, 1, 7, base.ir.size),
  ]);
  const rep = auditSurvival(base.ir, after.ir, survSnap, edited, mcSnap);
  assert.equal(rep.offline_checks.passed, true, `Expected pass, got regressions: ${JSON.stringify(rep.offline_checks.new_regressions)}`);
  assert.ok(rep.offline_checks.inherited_warnings.some((f) => f.ruleId === "FLOATING_26ADJ" && f.pos.x === 2 && f.pos.y === 4));
  assert.ok(rep.offline_checks.inherited_warnings.some((f) => f.ruleId === "LAVA_FIRE_HAZARD" && f.pos.x === 4 && f.pos.z === 7));
  assert.ok(rep.offline_checks.advisories.some((f) => f.ruleId === "DOOR_REMOVED_OR_BROKEN" && f.advisoryOnly));

  // 2) Negative control: newly added oak_planks at (2, 2, 6) next to lava STILL triggers hard LAVA_FIRE_HAZARD ERROR!
  after.set(2, 2, 6, "minecraft:oak_planks");
  edited.add(voxelIndex(2, 2, 6, base.ir.size));
  const repNewLava = auditSurvival(base.ir, after.ir, survSnap, edited, mcSnap);
  assert.equal(repNewLava.offline_checks.passed, false);
  assert.ok(repNewLava.offline_checks.new_regressions.some((f) => f.ruleId === "LAVA_FIRE_HAZARD" && f.pos.x === 2 && f.pos.y === 2 && f.pos.z === 6));
});

test("Wave 4A A5, A6, A7, A8 & C9: Parallel rail isolation, side-effect-free canSet/probeSet, token-based shrink lint, trialRevert cascade split", () => {
  const mcSnap = loadMc12111Snapshot();

  // --- A5: Two parallel 7-block straight rails 1 block apart NEVER merge ---
  const railIr = makeIr({ x: 6, y: 4, z: 9 });
  for (let x = 0; x < 6; x++) for (let z = 0; z < 9; z++) railIr.set(x, 0, z, "minecraft:stone");
  railIr.set(2, 1, 1, "minecraft:powered_rail", { shape: "north_south", powered: "false", waterlogged: "false" });
  for (let z = 2; z <= 7; z++) {
    railIr.set(2, 1, z, "minecraft:rail", { shape: "north_south", waterlogged: "false" });
  }
  for (let z = 1; z <= 7; z++) {
    railIr.set(3, 1, z, "minecraft:rail", { shape: "north_south", waterlogged: "false" });
  }
  const railLocks = computeTopologicalPermissionMask(railIr.ir, mcSnap);
  for (let z = 2; z <= 7; z++) {
    assert.equal(railLocks.permissionMask[voxelIndex(2, 1, z, railIr.ir.size)], PermissionCode.RED, `Track 1 z=${z} must be RED`);
    assert.equal(railLocks.lockReasons.get(voxelIndex(2, 1, z, railIr.ir.size)), "active_rail_network");
  }
  for (let z = 1; z <= 7; z++) {
    assert.equal(railLocks.permissionMask[voxelIndex(3, 1, z, railIr.ir.size)], PermissionCode.GREEN, `Parallel Track 2 z=${z} must stay GREEN`);
  }

  // --- A6: canSet / probeSet zero side effects + isReskinnable false on AIR/UNSET ---
  const a6 = makeIr({ x: 6, y: 4, z: 6 });
  for (let x = 0; x < 6; x++) for (let z = 0; z < 6; z++) a6.set(x, 0, z, "minecraft:stone");
  a6.set(2, 1, 2, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
  a6.setPresence(4, 1, 4, VoxelPresence.UNSET);
  const { snapshot: a6Snap, lockResult: a6Lock } = createBaseAnalysisSnapshot(a6.ir, { snapshot: mcSnap });
  const a6Ctx = new RenoblockScriptContext(a6.ir, a6Snap, 1, mcSnap, a6Lock);
  assert.equal(a6Ctx.isReskinnable(1, 1, 1), false, "AIR must return isReskinnable=false");
  assert.equal(a6Ctx.isReskinnable(4, 1, 4), false, "UNSET must return isReskinnable=false");
  assert.equal(a6Ctx.isReskinnable(1, 0, 1), true, "GREEN solid block must return isReskinnable=true");
  const probeLocked = a6Ctx.probeSet(2, 1, 2, "minecraft:stone");
  assert.equal(probeLocked.ok, false);
  assert.equal(a6Ctx.canSet(2, 1, 2, "minecraft:stone"), false);
  assert.equal(a6Ctx.canSet(1, 1, 1, "minecraft:nonexistent_block_zzz"), false);
  assert.equal(a6Ctx.canSet(1, 1, 1, "minecraft:stone"), true);
  assert.equal(a6Ctx.preSkippedCount, 0, "canSet/probeSet must NOT increment preSkippedCount");
  assert.equal(a6Ctx.blockedOpsCount, 0, "canSet/probeSet must NOT increment blockedOpsCount");
  assert.equal(a6Ctx.getRejectedOps().length, 0);

  // --- A7: Reformatting/merging 24 ops onto fewer lines does NOT false-trigger SCRIPT_TRUNCATED_SHRINK ---
  const ops24 = Array.from({ length: 24 }, (_, i) => `ctx.set(${i}, 1, 1, "minecraft:stone");`);
  const prevMultiLine = `export function renovate(ctx) {\n  ${ops24.join("\n  ")}\n}`;
  const nextMerged = `export function renovate(ctx) {\n  ${ops24.join(" ")}\n}`;
  const reformatLint = lintRenovationScript(nextMerged, { previousSource: prevMultiLine });
  assert.equal(reformatLint.ok, true, `Line-merged script must not trigger shrink: ${JSON.stringify(reformatLint.errors)}`);

  const genuinelyTruncated = `export function renovate(ctx) {\n  ctx.set(0, 1, 1, "minecraft:stone");\n}`;
  const truncLint = lintRenovationScript(genuinelyTruncated, { previousSource: prevMultiLine });
  assert.equal(truncLint.ok, false);
  assert.ok(truncLint.errors.some((e) => e.code === "SCRIPT_TRUNCATED_SHRINK"));

  // --- A8 & C9: trialRevert split fields + exclude removed group's own voxels ---
  const depBase = makeIr({ x: 6, y: 4, z: 6 });
  for (let x = 0; x < 6; x++) for (let z = 0; z < 6; z++) depBase.set(x, 0, z, "minecraft:stone");
  const { snapshot: depSnap, lockResult: depLock } = createBaseAnalysisSnapshot(depBase.ir, { snapshot: mcSnap });
  const depDigest = computeSiteIdentityDigest(depBase.ir, "d".repeat(64));

  const depCtx = new RenoblockScriptContext(depBase.ir, depSnap, 42, mcSnap, depLock);
  depCtx.inGroup("A", () => { depCtx.set(1, 1, 1, "minecraft:stone"); });
  depCtx.inGroup("B", () => { depCtx.set(2, 1, 1, "minecraft:oak_fence"); }); // snaps to A's stone!
  depCtx.inGroup("C", () => { depCtx.set(4, 1, 4, "minecraft:oak_planks"); }); // independent!
  const deps = new Map<string, readonly string[]>([["B", ["A"]]]);
  const depPatch = convertScriptResultToGroupedPatch({
    projectId: "proj_00004a08",
    expectedRevision: 1,
    baseIr: depBase.ir,
    baseSiteIdentity: depDigest,
    groups: depCtx.getGroups(),
    dependsOnByGroupId: deps,
  });

  const revA = trialRevertGroupedPatch(depSnap, depBase.ir, depPatch, "A", depLock, mcSnap, undefined, { baseSiteIdentity: depDigest });
  assert.equal(revA.canRevertIndependently, false);
  assert.deepEqual(revA.minimalCascadeGroupIds, ["A", "B"]);
  assert.equal(revA.remainingBuildDeliverable, true, "Reverting A+B together leaves C cleanly deliverable!");
  assert.equal(revA.removedGroupChangedVoxels, 1);
  assert.equal(revA.impactedRemainingVoxels, 1, "B's fence at (2,1,1) unsnapped when A was removed");

  const revC = trialRevertGroupedPatch(depSnap, depBase.ir, depPatch, "C", depLock, mcSnap, undefined, { baseSiteIdentity: depDigest });
  assert.equal(revC.canRevertIndependently, true);
  assert.deepEqual(revC.minimalCascadeGroupIds, ["C"]);
  assert.equal(revC.remainingBuildDeliverable, true);
  assert.equal(revC.removedGroupChangedVoxels, 1);
  assert.equal(revC.impactedRemainingVoxels, 0, "Independent group C revert must report 0 impactedRemainingVoxels");

  const revAGroup = trialRevertGroup(depSnap, depBase.ir, depCtx.getGroups(), "A", depLock, mcSnap, undefined, { dependsOnByGroupId: deps });
  assert.equal(revAGroup.canRevertIndependently, false);
  assert.deepEqual(revAGroup.minimalCascadeGroupIds, ["A", "B"]);
  assert.equal(revAGroup.remainingBuildDeliverable, true);
});

test("Wave 4A Partition Twin (建筑16 Z=183): ROOM_PARTITION_BYPASSED & PARTITION_ABUTS_CONTINUOUS_GLASS", () => {
  const mcSnap = loadMc12111Snapshot();
  // Build two side-by-side enclosed rooms sharing solid interior partition at z=5 (X=5..9, Y=1..3)
  // with West outer hull at x=5, East wall at x=9, North wall z=1, South wall z=9, floor y=0, roof y=4
  const buildRooms = () => {
    const m = makeIr({ x: 11, y: 6, z: 11 });
    for (let z = 1; z <= 9; z++) {
      for (let x = 5; x <= 9; x++) {
        m.set(x, 0, z, "minecraft:stone");
        m.set(x, 4, z, "minecraft:stone");
      }
    }
    for (let y = 1; y <= 3; y++) {
      for (let x = 5; x <= 9; x++) {
        m.set(x, y, 1, "minecraft:white_concrete");
        m.set(x, y, 9, "minecraft:white_concrete");
        m.set(x, y, 5, "minecraft:white_concrete"); // solid interior partition Z=5 (twin of Z=183!)
      }
      for (let z = 2; z <= 8; z++) {
        m.set(5, y, z, "minecraft:white_concrete"); // west hull wall
        m.set(9, y, z, "minecraft:white_concrete"); // east hull wall
      }
    }
    return m;
  };

  const base = buildRooms();
  const baseFps = collectBaseDefectFingerprints(base.ir, mcSnap);
  const { snapshot } = createBaseAnalysisSnapshot(base.ir, {
    buildProfile: "creative_landmark",
    baseDefectFingerprints: baseFps,
    snapshot: mcSnap,
  });

  // 1) Expand bay window outward to x=3..4 across z=2..8 and remove old hull at x=5 (including z=5) WITHOUT extending partition!
  const bypassed = buildRooms();
  const ed1 = new Set<number>();
  const edit = (m: ReturnType<typeof makeIr>, setObj: Set<number>, x: number, y: number, z: number, id: string, props: Record<string, string> = {}) => {
    m.set(x, y, z, id, props);
    setObj.add(voxelIndex(x, y, z, m.ir.size));
  };
  for (let z = 2; z <= 8; z++) {
    for (let x = 3; x <= 4; x++) {
      edit(bypassed, ed1, x, 0, z, "minecraft:stone");
      edit(bypassed, ed1, x, 4, z, "minecraft:stone");
    }
    for (let y = 1; y <= 3; y++) {
      edit(bypassed, ed1, 3, y, z, "minecraft:light_blue_stained_glass"); // continuous glass bay wall!
      edit(bypassed, ed1, 5, y, z, "minecraft:air"); // remove old hull wall across Z=2..8 -> opens bypass at (4,1,5)!
    }
  }
  for (let y = 1; y <= 3; y++) {
    edit(bypassed, ed1, 4, y, 2, "minecraft:white_concrete");
    edit(bypassed, ed1, 4, y, 8, "minecraft:white_concrete");
  }

  const repBypass = auditSurvival(base.ir, bypassed.ir, snapshot, ed1, mcSnap);
  assert.equal(repBypass.offline_checks.passed, false);
  const bpFinding = repBypass.offline_checks.new_regressions.find((f) => f.ruleId === "ROOM_PARTITION_BYPASSED");
  assert.ok(bpFinding, "Must emit ROOM_PARTITION_BYPASSED ERROR when bay window bypasses Z=5 partition");
  assert.equal(bpFinding.pos.z, 5);
  assert.ok(bpFinding.pos.x === 4 || bpFinding.pos.x === 5, `Expected bypass at x=4 or 5, got (${bpFinding.pos.x},${bpFinding.pos.y},${bpFinding.pos.z})`);
  assert.ok(bpFinding.humanLabel && bpFinding.humanLabel.length > 0);

  // 2) Extend solid partition to x=4..5 at z=5 abutting continuous glass at x=3, z=5 -> fixes bypass, triggers PARTITION_ABUTS_CONTINUOUS_GLASS!
  for (let y = 1; y <= 3; y++) {
    edit(bypassed, ed1, 5, y, 5, "minecraft:white_concrete");
    edit(bypassed, ed1, 4, y, 5, "minecraft:white_concrete");
  }
  const repGlassSeam = auditSurvival(base.ir, bypassed.ir, snapshot, ed1, mcSnap);
  assert.equal(repGlassSeam.offline_checks.new_regressions.some((f) => f.ruleId === "ROOM_PARTITION_BYPASSED"), false);
  const seamWarn = repGlassSeam.offline_checks.advisories.find((f) => f.ruleId === "PARTITION_ABUTS_CONTINUOUS_GLASS");
  assert.ok(seamWarn, "Solid partition depth>=3 terminating against continuous glass must emit PARTITION_ABUTS_CONTINUOUS_GLASS WARNING");
  assert.deepEqual(seamWarn.pos, { x: 3, y: 1, z: 5 });

  // 3) Add solid mullion pillar at (3, 1..3, 5) -> clears BOTH checks cleanly!
  for (let y = 1; y <= 3; y++) edit(bypassed, ed1, 3, y, 5, "minecraft:white_concrete");
  const repSealed = auditSurvival(base.ir, bypassed.ir, snapshot, ed1, mcSnap);
  assert.equal(repSealed.offline_checks.new_regressions.some((f) => f.ruleId === "ROOM_PARTITION_BYPASSED"), false);
  assert.equal(repSealed.offline_checks.advisories.some((f) => f.ruleId === "PARTITION_ABUTS_CONTINUOUS_GLASS"), false);

  // 4) Negative control: putting a valid 2-half door into partition Z=5 does NOT false-trigger ROOM_PARTITION_BYPASSED!
  const withDoor = buildRooms();
  const edDoor = new Set<number>();
  edit(withDoor, edDoor, 7, 1, 5, "minecraft:oak_door", { facing: "north", half: "lower", hinge: "left", open: "false", powered: "false" });
  edit(withDoor, edDoor, 7, 2, 5, "minecraft:oak_door", { facing: "north", half: "upper", hinge: "left", open: "false", powered: "false" });
  const repDoor = auditSurvival(base.ir, withDoor.ir, snapshot, edDoor, mcSnap);
  assert.equal(repDoor.offline_checks.new_regressions.some((f) => f.ruleId === "ROOM_PARTITION_BYPASSED"), false);
});

test("Wave 4A B1, B3, B4, B5, B7, B8, B9: Enchanting gap, sealed barrel, unified attachment+trialRevert, power env, rail/waterway, trapdoor/door/gravity/pane/darkspots", () => {
  const mcSnap = loadMc12111Snapshot();

  // --- B1: Enchanting air gap + sealed barrel ---
  const b1 = makeIr({ x: 9, y: 5, z: 9 });
  for (let x = 0; x < 9; x++) for (let z = 0; z < 9; z++) b1.set(x, 0, z, "minecraft:stone");
  b1.set(3, 1, 4, "minecraft:enchanting_table");
  b1.set(5, 1, 4, "minecraft:bookshelf");
  b1.set(7, 1, 7, "minecraft:barrel", { facing: "up", open: "false" });
  const { snapshot: b1Snap, lockResult: b1Lock } = createBaseAnalysisSnapshot(b1.ir, { snapshot: mcSnap });
  assert.equal(b1Lock.permissionMask[voxelIndex(4, 1, 4, b1.ir.size)], PermissionCode.YELLOW);
  assert.equal(b1Lock.lockReasons.get(voxelIndex(4, 1, 4, b1.ir.size)), "enchanting_air_gap");

  const b1After = makeIr({ x: 9, y: 5, z: 9 });
  for (let x = 0; x < 9; x++) for (let z = 0; z < 9; z++) b1After.set(x, 0, z, "minecraft:stone");
  b1After.set(3, 1, 4, "minecraft:enchanting_table");
  b1After.set(4, 1, 4, "minecraft:stone"); // blocks enchanting gap!
  b1After.set(5, 1, 4, "minecraft:bookshelf");
  b1After.set(7, 1, 7, "minecraft:barrel", { facing: "up", open: "false" });
  for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -1]] as const) {
    b1After.set(7 + dx, 1 + dy, 7 + dz, "minecraft:stone"); // seals all faces of barrel!
  }
  const b1Rep = auditSurvival(b1.ir, b1After.ir, b1Snap, new Set([voxelIndex(4, 1, 4, b1.ir.size), voxelIndex(7, 2, 7, b1.ir.size)]), mcSnap);
  assert.ok(b1Rep.offline_checks.new_regressions.some((f) => f.ruleId === "ENCHANTING_AIR_GAP_BLOCKED"));
  assert.ok(b1Rep.offline_checks.new_regressions.some((f) => f.ruleId === "CONTAINER_SEALED_OFF"));

  // --- B3: Unified attachment check in final audit AND trialRevertGroup ---
  const b3 = makeIr({ x: 8, y: 6, z: 8 });
  for (let x = 0; x < 8; x++) for (let z = 0; z < 8; z++) b3.set(x, 0, z, "minecraft:stone");
  const { snapshot: b3Snap, lockResult: b3Lock } = createBaseAnalysisSnapshot(b3.ir, { snapshot: mcSnap });
  const b3Ctx = new RenoblockScriptContext(b3.ir, b3Snap, 42, mcSnap, b3Lock);
  b3Ctx.inGroup("g/wall", () => {
    b3Ctx.set(2, 1, 2, "minecraft:stone");
    b3Ctx.set(2, 2, 2, "minecraft:stone");
    b3Ctx.set(5, 3, 5, "minecraft:stone");
  });
  b3Ctx.inGroup("g/attachments", () => {
    assert.equal(b3Ctx.placeAttached(3, 2, 2, "minecraft:wall_torch", { facing: "east" }), true);
    assert.equal(b3Ctx.placeAttached(5, 2, 5, "minecraft:iron_chain", { axis: "y" }), true);
  });
  // Reverting "g/wall" leaves wall_torch & chain unsupported -> MUST fail UNSUPPORTED_ATTACHMENT in trialRevertGroup!
  const b3Rev = trialRevertGroup(b3Snap, b3.ir, b3Ctx.getGroups(), "g/wall", b3Lock, mcSnap);
  assert.equal(b3Rev.remainingPromisesMet, false);
  const b3Att = b3Rev.newRegressions.filter((f) => f.ruleId === "UNSUPPORTED_ATTACHMENT");
  assert.ok(b3Att.some((f) => f.pos.x === 3 && f.pos.y === 2 && f.pos.z === 2), "wall_torch must trigger UNSUPPORTED_ATTACHMENT");
  assert.ok(b3Att.some((f) => f.pos.x === 5 && f.pos.y === 2 && f.pos.z === 5), "chain must trigger UNSUPPORTED_ATTACHMENT");

  // Also test wall_sign, banner, carpet, lever, button losing support in direct audit
  const b3Direct = makeIr({ x: 8, y: 5, z: 6 });
  for (let x = 0; x < 8; x++) for (let z = 0; z < 6; z++) b3Direct.set(x, 0, z, "minecraft:stone");
  b3Direct.set(1, 2, 2, "minecraft:oak_wall_sign", { facing: "east", waterlogged: "false" });
  b3Direct.set(2, 2, 2, "minecraft:white_wall_banner", { facing: "east" });
  b3Direct.set(3, 2, 2, "minecraft:red_carpet");
  b3Direct.set(4, 2, 2, "minecraft:lever", { face: "wall", facing: "east", powered: "false" });
  b3Direct.set(5, 2, 2, "minecraft:stone_button", { face: "wall", facing: "east", powered: "false" });
  const b3Ed = new Set([1, 2, 3, 4, 5].map((x) => voxelIndex(x, 2, 2, b3Direct.ir.size)));
  const b3DirRep = auditSurvival(b3.ir, b3Direct.ir, b3Snap, b3Ed, mcSnap);
  assert.equal(b3DirRep.offline_checks.new_regressions.filter((f) => f.ruleId === "UNSUPPORTED_ATTACHMENT").length, 5);

  // --- B4: REDSTONE_POWER_ENV_CHANGED ---
  const b4Base = makeIr({ x: 7, y: 4, z: 7 });
  for (let x = 0; x < 7; x++) for (let z = 0; z < 7; z++) b4Base.set(x, 0, z, "minecraft:stone");
  b4Base.set(3, 1, 3, "minecraft:hopper", { enabled: "true", facing: "down" });
  const { snapshot: b4Snap } = createBaseAnalysisSnapshot(b4Base.ir, { snapshot: mcSnap });
  const b4After = makeIr({ x: 7, y: 4, z: 7 });
  for (let x = 0; x < 7; x++) for (let z = 0; z < 7; z++) b4After.set(x, 0, z, "minecraft:stone");
  b4After.set(3, 1, 3, "minecraft:hopper", { enabled: "true", facing: "down" });
  b4After.set(2, 1, 3, "minecraft:redstone_block");
  const b4Rep = auditSurvival(b4Base.ir, b4After.ir, b4Snap, new Set([voxelIndex(2, 1, 3, b4Base.ir.size)]), mcSnap);
  assert.ok(b4Rep.offline_checks.advisories.some((f) => f.ruleId === "REDSTONE_POWER_ENV_CHANGED" && f.message.includes("(3,1,3)")));

  // --- B5: RAIL_CLEARANCE_BLOCKED, RAIL_CONTINUITY_BROKEN, WATERWAY_CLEARANCE_BLOCKED ---
  const b5Base = makeIr({ x: 9, y: 6, z: 9 });
  for (let x = 0; x < 9; x++) for (let z = 0; z < 9; z++) b5Base.set(x, 0, z, "minecraft:stone");
  b5Base.set(2, 1, 2, "minecraft:powered_rail", { shape: "north_south", powered: "false", waterlogged: "false" });
  b5Base.set(4, 1, 1, "minecraft:rail", { shape: "north_south", waterlogged: "false" });
  b5Base.set(4, 1, 2, "minecraft:rail", { shape: "north_south", waterlogged: "false" });
  b5Base.set(4, 1, 3, "minecraft:rail", { shape: "north_south", waterlogged: "false" });
  b5Base.set(6, 0, 2, "minecraft:packed_ice");
  b5Base.set(7, 0, 5, "minecraft:soul_sand");
  b5Base.set(7, 1, 5, "minecraft:bubble_column", { drag: "false" });
  const { snapshot: b5Snap } = createBaseAnalysisSnapshot(b5Base.ir, { snapshot: mcSnap });
  const b5After = makeIr({ x: 9, y: 6, z: 9 });
  for (let x = 0; x < 9; x++) for (let z = 0; z < 9; z++) b5After.set(x, 0, z, "minecraft:stone");
  b5After.set(2, 1, 2, "minecraft:powered_rail", { shape: "north_south", powered: "false", waterlogged: "false" });
  b5After.set(2, 2, 2, "minecraft:stone"); // blocks above locked rail!
  b5After.set(4, 1, 1, "minecraft:rail", { shape: "north_south", waterlogged: "false" });
  // (4,1,2) removed -> cuts continuous rail span!
  b5After.set(4, 1, 3, "minecraft:rail", { shape: "north_south", waterlogged: "false" });
  b5After.set(6, 0, 2, "minecraft:packed_ice");
  b5After.set(6, 1, 2, "minecraft:stone"); // blocks ice boatway!
  b5After.set(7, 0, 5, "minecraft:soul_sand");
  b5After.set(7, 1, 5, "minecraft:bubble_column", { drag: "false" });
  b5After.set(7, 2, 5, "minecraft:stone"); // caps bubble column exit!
  const b5Rep = auditSurvival(
    b5Base.ir,
    b5After.ir,
    b5Snap,
    new Set([
      voxelIndex(2, 2, 2, b5Base.ir.size),
      voxelIndex(4, 1, 2, b5Base.ir.size),
      voxelIndex(6, 1, 2, b5Base.ir.size),
      voxelIndex(7, 2, 5, b5Base.ir.size),
    ]),
    mcSnap,
  );
  assert.ok(b5Rep.offline_checks.new_regressions.some((f) => f.ruleId === "RAIL_CLEARANCE_BLOCKED"));
  assert.ok(b5Rep.offline_checks.new_regressions.some((f) => f.ruleId === "RAIL_CONTINUITY_BROKEN"));
  assert.equal(b5Rep.offline_checks.new_regressions.filter((f) => f.ruleId === "WATERWAY_CLEARANCE_BLOCKED").length, 2);

  // --- B7: safeSet/swap inheritance & invalid prop rejection + door open mismatch ---
  const b7Base = makeIr({ x: 7, y: 5, z: 7 });
  for (let x = 0; x < 7; x++) for (let z = 0; z < 7; z++) b7Base.set(x, 0, z, "minecraft:stone");
  b7Base.set(2, 1, 2, "minecraft:oak_trapdoor", { facing: "west", half: "top", open: "true", powered: "false", waterlogged: "true" });
  const { snapshot: b7Snap, lockResult: b7Lock } = createBaseAnalysisSnapshot(b7Base.ir, { snapshot: mcSnap });
  // Unlock waterlogged trapdoor via dry cell at (4,1,2) too
  b7Base.set(4, 1, 2, "minecraft:oak_trapdoor", { facing: "west", half: "top", open: "true", powered: "false", waterlogged: "false" });
  const { snapshot: b7Snap2, lockResult: b7Lock2 } = createBaseAnalysisSnapshot(b7Base.ir, { snapshot: mcSnap });
  const b7Ctx = new RenoblockScriptContext(b7Base.ir, b7Snap2, 42, mcSnap, b7Lock2);
  b7Ctx.inGroup("g/b7", () => {
    assert.equal(b7Ctx.safeSet(4, 1, 2, "minecraft:spruce_trapdoor", { waterlogged: "false" }), true);
    assert.equal(b7Ctx.swap(4, 1, 2, "minecraft:spruce_trapdoor", { facing: "left" }), false, "Invalid facing='left' MUST fail swap");
  });
  const tdAfter = b7Ctx.currentAt(4, 1, 2)!;
  assert.equal(tdAfter.blockId, "minecraft:spruce_trapdoor");
  assert.equal(tdAfter.properties.facing, "west");
  assert.equal(tdAfter.properties.half, "top");
  assert.equal(tdAfter.properties.open, "true");
  assert.equal(b7Ctx.invalidBlockStateCount, 1);

  // Door open/powered mismatch
  const doorBad = makeIr({ x: 7, y: 5, z: 7 });
  for (let x = 0; x < 7; x++) for (let z = 0; z < 7; z++) doorBad.set(x, 0, z, "minecraft:stone");
  doorBad.set(3, 1, 3, "minecraft:oak_door", { facing: "north", half: "lower", hinge: "left", open: "true", powered: "false" });
  doorBad.set(3, 2, 3, "minecraft:oak_door", { facing: "north", half: "upper", hinge: "left", open: "false", powered: "false" });
  const doorBadRep = auditSurvival(b7Base.ir, doorBad.ir, b7Snap, new Set([voxelIndex(3, 1, 3, b7Base.ir.size), voxelIndex(3, 2, 3, b7Base.ir.size)]), mcSnap);
  assert.ok(doorBadRep.offline_checks.new_regressions.some((f) => f.ruleId === "DOOR_STATE_MISMATCH"));

  // --- B8: Gravity direct y-1 check + corner-pillar removal pane gap ---
  const b8Base = makeIr({ x: 8, y: 5, z: 8 });
  for (let x = 0; x < 8; x++) for (let z = 0; z < 8; z++) b8Base.set(x, 0, z, "minecraft:stone");
  b8Base.set(2, 1, 2, "minecraft:stone");
  b8Base.set(5, 1, 5, "minecraft:stone"); // corner pillar
  b8Base.set(4, 1, 5, "minecraft:glass_pane");
  b8Base.set(5, 1, 6, "minecraft:glass_pane");
  const { snapshot: b8Snap } = createBaseAnalysisSnapshot(b8Base.ir, { snapshot: mcSnap });
  const b8After = makeIr({ x: 8, y: 5, z: 8 });
  for (let x = 0; x < 8; x++) for (let z = 0; z < 8; z++) b8After.set(x, 0, z, "minecraft:stone");
  b8After.set(2, 1, 2, "minecraft:stone");
  b8After.set(3, 2, 2, "minecraft:sand"); // diagonally touching (2,1,2), AIR directly below (3,1,2)!
  // Corner pillar (5,1,5) removed, leaving unedited glass panes (4,1,5) & (5,1,6) with a 45° gap!
  b8After.set(4, 1, 5, "minecraft:glass_pane");
  b8After.set(5, 1, 6, "minecraft:glass_pane");
  const b8Rep = auditSurvival(b8Base.ir, b8After.ir, b8Snap, new Set([voxelIndex(3, 2, 2, b8Base.ir.size), voxelIndex(5, 1, 5, b8Base.ir.size)]), mcSnap);
  assert.ok(b8Rep.offline_checks.new_regressions.some((f) => f.ruleId === "GRAVITY_NO_SUPPORT" && f.pos.x === 3 && f.pos.y === 2));
  assert.ok(b8Rep.offline_checks.advisories.some((f) => f.ruleId === "UNSEALED_PANE_DIAGONAL_GAP"));

  // --- B9: NEW_INDOOR_DARK_SPOTS when removing central ceiling sea_lantern ---
  const b9Base = makeIr({ x: 9, y: 6, z: 9 });
  for (let x = 0; x < 9; x++) {
    for (let z = 0; z < 9; z++) {
      b9Base.set(x, 0, z, "minecraft:stone");
      b9Base.set(x, 4, z, "minecraft:stone");
    }
  }
  b9Base.set(4, 4, 4, "minecraft:sea_lantern"); // illuminates entire 9x9 enclosed room!
  const { snapshot: b9Snap } = createBaseAnalysisSnapshot(b9Base.ir, { snapshot: mcSnap });
  const b9After = makeIr({ x: 9, y: 6, z: 9 });
  for (let x = 0; x < 9; x++) {
    for (let z = 0; z < 9; z++) {
      b9After.set(x, 0, z, "minecraft:stone");
      b9After.set(x, 4, z, "minecraft:stone");
    }
  }
  b9After.set(4, 4, 4, "minecraft:bricks"); // replaced sea_lantern with bricks -> indoor dark spots appear!
  const b9Rep = auditSurvival(b9Base.ir, b9After.ir, b9Snap, new Set([voxelIndex(4, 4, 4, b9Base.ir.size)]), mcSnap);
  const darkWarn = b9Rep.offline_checks.advisories.find((f) => f.ruleId === "NEW_INDOOR_DARK_SPOTS");
  assert.ok(darkWarn, "Replacing ceiling sea_lantern with bricks must emit NEW_INDOOR_DARK_SPOTS WARNING");
  assert.ok(darkWarn.message.includes("samples:"), darkWarn.message);
});

test("Wave 4A All 6 High-Level Primitives + connectedFrom(2) cap & per-seed matching", () => {
  const mcSnap = loadMc12111Snapshot();

  // 1) planarFrameAndBand: clamps bandY inside bounds & deduplicates 1-thick writes
  {
    const m = makeIr({ x: 8, y: 5, z: 6 });
    for (let x = 0; x < 8; x++) for (let z = 0; z < 6; z++) m.set(x, 0, z, "minecraft:stone");
    for (let y = 1; y <= 2; y++) for (let x = 2; x <= 6; x++) m.set(x, y, 3, "minecraft:oak_planks");
    const { snapshot, lockResult } = createBaseAnalysisSnapshot(m.ir, { snapshot: mcSnap });
    const ctx = new RenoblockScriptContext(m.ir, snapshot, 1, mcSnap, lockResult);
    const changed = ctx.planarFrameAndBand(
      { min: { x: 2, y: 1, z: 3 }, max: { x: 6, y: 2, z: 3 } },
      { pillarBlock: "minecraft:oak_log", bandYLevels: [0, 1], bandBlock: "minecraft:stone_bricks" },
    );
    assert.equal(ctx.currentAt(2, 0, 3)?.blockId, "minecraft:stone", "Out-of-bounds bandY=0 must NEVER touch foundation Y=0");
    assert.equal(changed, 7, "2 corners x 2 height (4) + 3 inner band cells at y=1 = 7 unique voxels (no double-counting!)");
  }

  // 2) recessedOpening: flush_replace / blocked_behind / validated shutters
  {
    const m = makeIr({ x: 8, y: 5, z: 6 });
    for (let x = 0; x < 8; x++) for (let z = 0; z < 6; z++) m.set(x, 0, z, "minecraft:stone");
    for (let y = 1; y <= 3; y++) {
      for (let x = 2; x <= 6; x++) m.set(x, y, 2, "minecraft:bricks");
      m.set(4, y, 3, "minecraft:stone"); // blocks recess directly behind (4,1..2,2)
    }
    const { snapshot, lockResult } = createBaseAnalysisSnapshot(m.ir, { snapshot: mcSnap });
    const ctx1 = new RenoblockScriptContext(m.ir, snapshot, 1, mcSnap, lockResult);
    const rFlush = ctx1.recessedOpening({ min: { x: 4, y: 1, z: 2 }, max: { x: 4, y: 2, z: 2 } }, "north", {
      glassBlock: "minecraft:glass_pane",
    });
    assert.equal(rFlush.mode, "flush_replace", "Blocked behind without outward frame must report flush_replace");
    assert.equal(rFlush.outwardFramePlaced, 0);

    const ctx2 = new RenoblockScriptContext(m.ir, snapshot, 1, mcSnap, lockResult);
    const rShut = ctx2.recessedOpening({ min: { x: 4, y: 1, z: 2 }, max: { x: 4, y: 2, z: 2 } }, "north", {
      glassBlock: "minecraft:glass_pane",
      shutterTrapdoor: "minecraft:spruce_trapdoor",
    });
    assert.equal(rShut.mode, "outward_frame");
    assert.equal(ctx2.currentAt(3, 1, 1)?.blockId, "minecraft:spruce_trapdoor");
    assert.equal(ctx2.currentAt(3, 1, 1)?.properties.open, "true");
    assert.equal(ctx2.currentAt(5, 2, 1)?.blockId, "minecraft:spruce_trapdoor");
  }

  // 3) recladAndExtendRoof: enforces exclude on eaves & corner backing too!
  {
    const m = makeIr({ x: 8, y: 6, z: 8 });
    for (let x = 0; x < 8; x++) for (let z = 0; z < 8; z++) m.set(x, 0, z, "minecraft:stone");
    m.set(3, 3, 3, "minecraft:oak_stairs", { facing: "north", half: "bottom", shape: "outer_left", waterlogged: "false" });
    const { snapshot, lockResult } = createBaseAnalysisSnapshot(m.ir, { snapshot: mcSnap });
    const ctx = new RenoblockScriptContext(m.ir, snapshot, 1, mcSnap, lockResult);
    ctx.recladAndExtendRoof(
      { min: { x: 2, y: 2, z: 2 }, max: { x: 5, y: 5, z: 5 } },
      {
        fromRoofBlocks: ["oak_stairs"],
        bodyPattern: ctx.pat.preserve("spruce_stairs"),
        extendEaves: true,
        backingBlock: "minecraft:spruce_planks",
        exclude: (_x, y, z) => z === 4 || y === 2,
      },
    );
    assert.equal(ctx.currentAt(3, 2, 4), null, "Excluded z=4 eave target must receive ZERO writes");
    assert.equal(ctx.currentAt(3, 2, 3), null, "Excluded y=2 corner backing must receive ZERO writes");
  }

  // 4) distanceFieldRoof: 6x6 gets clean 2x2 flat ridge!
  {
    const m = makeIr({ x: 10, y: 8, z: 10 });
    for (let x = 0; x < 10; x++) for (let z = 0; z < 10; z++) m.set(x, 0, z, "minecraft:stone");
    const { snapshot, lockResult } = createBaseAnalysisSnapshot(m.ir, { snapshot: mcSnap });
    const ctx = new RenoblockScriptContext(m.ir, snapshot, 1, mcSnap, lockResult);
    ctx.distanceFieldRoof(
      { min: { x: 2, y: 2, z: 2 }, max: { x: 7, y: 2, z: 7 } }, // 6x6 even footprint!
      2,
      { stairBlock: "minecraft:spruce_stairs", backingBlock: "minecraft:spruce_planks", ridgeSlabBlock: "minecraft:spruce_slab" },
    );
    let ridgeCount = 0;
    for (let z = 2; z <= 7; z++) {
      for (let x = 2; x <= 7; x++) {
        if (ctx.currentAt(x, 4, z)?.blockId === "minecraft:spruce_slab") ridgeCount++;
      }
    }
    assert.equal(ridgeCount, 4, "6x6 even footprint must form a clean 2x2 flat ridge (4 slabs)");
  }

  // 5) autoSpawnProofLight: valid state for sea_lantern, no y=2 head-height lantern in 3-tall room, covers negative expanded floor, accurate before/after dark counts!
  {
    const m = makeIr({ x: 8, y: 6, z: 8 });
    for (let x = 0; x < 8; x++) {
      for (let z = 0; z < 8; z++) {
        m.set(x, 0, z, "minecraft:stone");
        m.set(x, 4, z, "minecraft:stone"); // 4-tall room -> air y=1..3, ceiling y=4
      }
    }
    const { snapshot, lockResult } = createBaseAnalysisSnapshot(m.ir, { snapshot: mcSnap });
    const ctx = new RenoblockScriptContext(m.ir, snapshot, 1, mcSnap, lockResult);
    ctx.expandBounds({ negX: 4 });
    // Build a negative expanded dark room at x=-3..-1
    for (let x = -3; x <= -1; x++) {
      for (let z = 1; z <= 6; z++) {
        ctx.set(x, 0, z, "minecraft:stone");
        ctx.set(x, 4, z, "minecraft:stone");
      }
    }
    const placedNeg = ctx.autoSpawnProofLight(
      { min: { x: -3, y: 0, z: 1 }, max: { x: -1, y: 4, z: 6 } },
      { maxLanterns: 1, lanternBlock: "minecraft:sea_lantern" },
    );
    assert.equal(placedNeg, 1, "sea_lantern must place cleanly on negative expanded bounds without hanging prop");
    assert.ok((ctx.lastLightDiag.darkSpotsBefore ?? 0) > (ctx.lastLightDiag.darkSpotsAfter ?? 999));
    assert.equal(ctx.lastLightDiag.darkSpotsAfter, 0, "1 sea_lantern should illuminate the entire 3x6 dark floor");
  }

  // 6) preserveReplace(matchAgainst: "base") skips earlier-group window edits by default
  {
    const m = makeIr({ x: 8, y: 5, z: 6 });
    for (let x = 0; x < 8; x++) for (let z = 0; z < 6; z++) m.set(x, 0, z, "minecraft:stone");
    for (let y = 1; y <= 3; y++) for (let x = 1; x <= 6; x++) m.set(x, y, 2, "minecraft:bricks");
    const { snapshot, lockResult } = createBaseAnalysisSnapshot(m.ir, { snapshot: mcSnap });
    const ctx = new RenoblockScriptContext(m.ir, snapshot, 1, mcSnap, lockResult);
    ctx.inGroup("g/window", () => {
      ctx.set(3, 2, 2, "minecraft:glass");
    });
    ctx.inGroup("g/reclad", () => {
      ctx.preserveReplace(
        { min: { x: 1, y: 1, z: 2 }, max: { x: 6, y: 3, z: 2 } },
        ["bricks"],
        ctx.pat.solid("gold_block"),
        { matchAgainst: "base" },
      );
    });
    assert.equal(ctx.currentAt(3, 2, 2)?.blockId, "minecraft:glass", "Earlier-group window must NOT be clobbered by default");
    assert.equal(ctx.currentAt(2, 2, 2)?.blockId, "minecraft:gold_block");

    // Explicit opt-in overwriteEarlierGroups: true DOES overwrite
    ctx.inGroup("g/force_override", () => {
      ctx.preserveReplace(
        { min: { x: 3, y: 2, z: 2 }, max: { x: 3, y: 2, z: 2 } },
        ["bricks"],
        ctx.pat.solid("iron_block"),
        { matchAgainst: "base", overwriteEarlierGroups: true },
      );
    });
    assert.equal(ctx.currentAt(3, 2, 2)?.blockId, "minecraft:iron_block");
  }

  // 7) connectedFrom(maxVoxels: 2) strictly enforces cap=2 & matches each seed's own blockId!
  {
    const m = makeIr({ x: 8, y: 3, z: 8 });
    for (let x = 0; x < 8; x++) for (let z = 0; z < 8; z++) m.set(x, 0, z, "minecraft:stone");
    m.set(6, 0, 6, "minecraft:oak_planks");
    m.set(6, 0, 7, "minecraft:oak_planks");
    const { snapshot, lockResult } = createBaseAnalysisSnapshot(m.ir, { snapshot: mcSnap });
    const ctx = new RenoblockScriptContext(m.ir, snapshot, 1, mcSnap, lockResult);

    const mask2 = ctx.mask.connectedFrom([{ x: 2, y: 0, z: 2 }], { maxVoxels: 2 });
    const hits2 = ctx.findBlocks(ctx.getBounds(), mask2);
    assert.equal(hits2.length, 2, `connectedFrom(maxVoxels:2) must return exact cap 2, got ${hits2.length}`);
    assert.equal(mask2.truncated, true);

    // Multi-seed with stone + oak_planks expands BOTH materials (each seed matches its own blockId!)
    const maskMulti = ctx.mask.connectedFrom([{ x: 0, y: 0, z: 0 }, { x: 6, y: 0, z: 6 }], { maxVoxels: 200 });
    assert.equal(maskMulti(0, 0, 0), true);
    assert.equal(maskMulti(6, 0, 6), true);
    assert.equal(maskMulti(6, 0, 7), true, "Second seed must expand matching oak_planks, not stone!");
  }
});

test("Wave 4A Task 5: Plain-Chinese humanLabel & humanHint populated on getHumanLabelForRule, CheckFinding, and IndirectRiskBranch", () => {
  const mcSnap = loadMc12111Snapshot();
  const h1 = getHumanLabelForRule("chest_lid_clearance");
  assert.ok(h1.humanLabel.includes("箱盖"));
  assert.ok(h1.humanHint && h1.humanHint.length > 0);

  const h2 = getHumanLabelForRule("ROOM_PARTITION_BYPASSED");
  assert.ok(h2.humanLabel.includes("隔墙"));

  const h3 = getHumanLabelForRule("boundary_truncated");
  assert.ok(h3.humanLabel.includes("边界"));

  // Verify IndirectRiskBranch carries humanLabel
  const m = makeIr({ x: 5, y: 4, z: 5 });
  m.set(2, 0, 2, "minecraft:stone_brick_wall", { east: "low", west: "none", north: "none", south: "none", up: "true", waterlogged: "false" });
  m.set(3, 0, 2, "minecraft:stone");
  const direct = makeIr({ x: 5, y: 4, z: 5 });
  direct.set(2, 0, 2, "minecraft:cobblestone_wall", { east: "none", west: "none", north: "none", south: "none", up: "true", waterlogged: "false" });
  direct.set(3, 0, 2, "minecraft:stone");
  const settled = settleIndirectConnections({
    baseIr: m.ir,
    directIr: direct.ir,
    explicitChangedIndices: new Set([voxelIndex(2, 0, 2, m.ir.size)]),
    permissionMask: new Uint8Array(m.ir.presence.length),
    boundaryTruncated: true,
    snapshot: mcSnap,
  });
  assert.equal(settled.pausedRiskBranches.length, 1);
  assert.ok(settled.pausedRiskBranches[0]!.humanLabel && settled.pausedRiskBranches[0]!.humanLabel.length > 0);
  assert.ok(settled.pausedRiskBranches[0]!.humanHint && settled.pausedRiskBranches[0]!.humanHint.length > 0);
});
