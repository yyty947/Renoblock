import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import {
  makeBlockState,
  posKey,
  voxelIndex,
  VoxelPresence,
  type BlockStateSpec,
  type CanonicalVoxelIR,
  type CompactPatchOp,
  type DesensitizedBlockEntityMeta,
  type DesensitizedEntityMeta,
  type GroupedPatchArtifact,
  type Size3,
  type Vec3,
} from "@renoblock/contracts";
import { loadMc12111Snapshot, readLitematic, writeLitematic } from "@renoblock/io";
import {
  auditSurvival,
  computeBlockLight3D,
  computeRemainingDeliveryBom,
  computeSkyColumnLight,
  computeSpawnableDarkSpots,
} from "../audit.js";
import { reconcileConstructionLedger } from "../ledger.js";
import {
  computeCanonicalIrContentDigest,
  computeSiteIdentityDigest,
  computeStableSiteIdentityDigest,
  createBaseAnalysisSnapshot,
} from "../locks.js";
import { queryDarkSpots } from "../probes.js";

function makeIr(
  size: Size3,
  opts: {
    readonly origin?: Vec3;
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly dataVersion?: number;
  } = {},
) {
  const origin = opts.origin ?? { x: 10, y: 64, z: 20 };
  const dataVersion = opts.dataVersion ?? 4671;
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

  const setPresence = (x: number, y: number, z: number, pres: number) => {
    const i = voxelIndex(x, y, z, size);
    presence[i] = pres;
    paletteIndices[i] = 0;
  };

  const blockEntities: Array<{ pos: Vec3; meta: DesensitizedBlockEntityMeta; rawNbt: unknown }> = [];
  const entities: Array<{ meta: DesensitizedEntityMeta; rawNbt: unknown }> = [];
  const pendingBlockTicks: unknown[] = [];
  const pendingFluidTicks: unknown[] = [];

  const ir: CanonicalVoxelIR = {
    edition: "java",
    versionId: "1.21.11",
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
      regionName: "D1ReturnLoop",
      originalPosition: { ...origin },
      originalSignedSize: { ...size },
      negativeShift: { x: 0, y: 0, z: 0 },
      ...(opts.metadata ? { metadata: opts.metadata } : {}),
    },
    sidecar: {
      blockEntities,
      entities,
      pendingBlockTicks,
      pendingFluidTicks,
    },
  };

  return { ir, set, setPresence, blockEntities, entities, pendingBlockTicks, pendingFluidTicks };
}

function makeSurvivalHut32Wall(builtCount: number) {
  // 9x5x9 box: perimeter 32-block oak_planks wall at y=1..2 along north (z=1) & south (z=7) walls (x=1..8 -> 8*2*2 = 32 blocks!)
  // Floor at y=0 (stone), open interior at x=2..7, z=2..6
  const size: Size3 = { x: 10, y: 5, z: 9 };
  const m = makeIr(size, { origin: { x: 100, y: 64, z: 200 } });
  for (let z = 0; z < size.z; z++) {
    for (let x = 0; x < size.x; x++) {
      m.set(x, 0, z, "minecraft:stone");
    }
  }
  const wallPositions: Vec3[] = [];
  for (let y = 1; y <= 2; y++) {
    for (let x = 1; x <= 8; x++) {
      wallPositions.push({ x, y, z: 1 });
      wallPositions.push({ x, y, z: 7 });
    }
  }
  assert.equal(wallPositions.length, 32);
  wallPositions.forEach((p, idx) => {
    m.set(p.x, p.y, p.z, idx < builtCount ? "minecraft:bricks" : "minecraft:oak_planks");
  });
  return { ...m, wallPositions };
}

function makeWallPatch(baseIr: CanonicalVoxelIR, wallPositions: readonly Vec3[]): GroupedPatchArtifact {
  const palette: BlockStateSpec[] = [
    makeBlockState("minecraft:air"),
    makeBlockState("minecraft:oak_planks"),
    makeBlockState("minecraft:bricks"),
  ];
  const ops: CompactPatchOp[] = wallPositions.map((pos) => ({
    pos,
    expectedOldPresence: VoxelPresence.BLOCK,
    expectedOldStateIdx: 1,
    newPresence: VoxelPresence.BLOCK,
    newStateIdx: 2,
  }));
  return {
    schemaVersion: 1,
    artifactId: "patch_wall_32",
    projectId: "proj_d100d100",
    expectedRevision: 3,
    producer: "script_apply",
    baseSiteIdentity: computeStableSiteIdentityDigest(baseIr, { dimensionId: "minecraft:overworld" }),
    coordinateFrame: {
      origin: { ...baseIr.originalFrame.originalPosition },
      signedSize: { ...baseIr.originalFrame.originalSignedSize },
      negativeShift: { ...baseIr.originalFrame.negativeShift },
    },
    palette,
    groups: [
      {
        groupId: "wall_masonry",
        order: 0,
        description: "Replace 32 oak planks wall blocks with bricks",
        ops,
      },
    ],
  };
}

test("D1 P1-09: computeCanonicalIrContentDigest is deterministic across volatile metadata timestamps, sourceFileSha256, and palette ordering", async () => {
  const a = makeIr(
    { x: 5, y: 4, z: 5 },
    { metadata: { TimeCreated: 1700000001000n, TimeModified: 1700000001000n, Description: "run-1" } },
  );
  const b = makeIr(
    { x: 5, y: 4, z: 5 },
    { metadata: { TimeCreated: 1799999999999n, TimeModified: 1799999999999n, Description: "run-2" } },
  );

  // Build identical voxel grids in OPPOSITE palette registration order (+ extra unused entry in b!)
  a.set(1, 1, 1, "minecraft:stone");
  a.set(2, 1, 1, "minecraft:oak_planks");
  a.set(3, 1, 1, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
  a.blockEntities.push({
    pos: { x: 3, y: 1, z: 1 },
    meta: { id: "minecraft:chest", pos: { x: 3, y: 1, z: 1 }, isNonEmpty: true, filledSlots: 1, hasSignText: false },
    rawNbt: { id: "minecraft:chest", Items: [{ Slot: 0, id: "minecraft:iron_ingot", count: 9 }] },
  });

  // Register unused block first and reverse registration order in b
  b.set(0, 0, 0, "minecraft:diamond_block");
  b.set(0, 0, 0, "minecraft:air");
  b.set(3, 1, 1, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
  b.set(2, 1, 1, "minecraft:oak_planks");
  b.set(1, 1, 1, "minecraft:stone");
  b.blockEntities.push({
    pos: { x: 3, y: 1, z: 1 },
    meta: { id: "minecraft:chest", pos: { x: 3, y: 1, z: 1 }, isNonEmpty: true, filledSlots: 1, hasSignText: false },
    rawNbt: { Items: [{ count: 9, id: "minecraft:iron_ingot", Slot: 0 }], id: "minecraft:chest" },
  });

  const digestA = computeCanonicalIrContentDigest(a.ir, { dimensionId: "minecraft:overworld" });
  const digestB = computeCanonicalIrContentDigest(b.ir, { dimensionId: "minecraft:overworld" });
  assert.equal(digestA.length, 64);
  assert.equal(digestA, digestB, "Content digest must ignore metadata timestamps & palette insertion order");

  // Round-trip through writeLitematic twice at different wall-clock times (producing different gzip bytes/SHAs!)
  const bytes1 = await writeLitematic(a.ir, { description: "capture-1" });
  await new Promise((r) => setTimeout(r, 15));
  const bytes2 = await writeLitematic(a.ir, { description: "capture-2" });
  const fileSha1 = crypto.createHash("sha256").update(bytes1).digest("hex");
  const fileSha2 = crypto.createHash("sha256").update(bytes2).digest("hex");
  assert.notEqual(fileSha1, fileSha2, "Expected raw .litematic bytes to differ across wall-clock timestamps");
  const rt1 = await readLitematic(bytes1);
  const rt2 = await readLitematic(bytes2);
  assert.equal(
    computeCanonicalIrContentDigest(rt1, { dimensionId: "minecraft:overworld" }),
    computeCanonicalIrContentDigest(rt2, { dimensionId: "minecraft:overworld" }),
    "Repeated .litematic round-trips at different wall-clock times must yield identical canonical content digest",
  );
  // Pure block IR matches identically before & after .litematic round-trip (zero metadata/palette drift)
  const blockOnly = makeIr({ x: 4, y: 3, z: 4 });
  blockOnly.set(1, 1, 1, "minecraft:stone_bricks");
  blockOnly.set(2, 1, 2, "minecraft:oak_planks");
  const rtBlockOnly = await readLitematic(await writeLitematic(blockOnly.ir));
  assert.equal(
    computeCanonicalIrContentDigest(rtBlockOnly, { dimensionId: "minecraft:overworld" }),
    computeCanonicalIrContentDigest(blockOnly.ir, { dimensionId: "minecraft:overworld" }),
    "Round-tripped block IR must match in-memory IR canonical content digest",
  );

  // computeSiteIdentityDigest({ contentOnly: true }) & computeStableSiteIdentityDigest ignore volatile sourceFileSha256
  const stable1 = computeSiteIdentityDigest(a.ir, "1".repeat(64), "minecraft:overworld", { contentOnly: true });
  const stable2 = computeSiteIdentityDigest(b.ir, "2".repeat(64), "minecraft:overworld", { contentOnly: true });
  const stableHelper = computeStableSiteIdentityDigest(a.ir, { dimensionId: "minecraft:overworld" });
  assert.equal(stable1.compositeDigest, digestA);
  assert.equal(stable1.compositeDigest, stable2.compositeDigest);
  assert.equal(stable1.compositeDigest, stableHelper.compositeDigest);
  assert.equal(stable1.sourceFileSha256, stable2.sourceFileSha256);

  // Default computeSiteIdentityDigest remains 100% backward compatible (binds sourceFileSha256)
  const legacy1 = computeSiteIdentityDigest(a.ir, "1".repeat(64), "minecraft:overworld");
  const legacy2 = computeSiteIdentityDigest(a.ir, "2".repeat(64), "minecraft:overworld");
  assert.notEqual(legacy1.compositeDigest, legacy2.compositeDigest);

  // Any real content / dimension / bounds / frame / sidecar change MUST change computeCanonicalIrContentDigest
  assert.notEqual(
    computeCanonicalIrContentDigest(a.ir, { dimensionId: "minecraft:overworld" }),
    computeCanonicalIrContentDigest(a.ir, { dimensionId: "minecraft:the_nether" }),
  );
  assert.notEqual(
    computeCanonicalIrContentDigest(a.ir, {
      dimensionId: "minecraft:overworld",
      worldBounds: { min: { x: 10, y: 64, z: 20 }, max: { x: 14, y: 67, z: 24 } },
    }),
    computeCanonicalIrContentDigest(a.ir, {
      dimensionId: "minecraft:overworld",
      worldBounds: { min: { x: 11, y: 64, z: 20 }, max: { x: 15, y: 67, z: 24 } },
    }),
  );

  // Cave air vs normal air remains distinct
  const c = makeIr({ x: 5, y: 4, z: 5 });
  c.set(1, 1, 1, "minecraft:stone");
  c.set(2, 1, 1, "minecraft:oak_planks");
  c.set(3, 1, 1, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
  c.set(0, 1, 0, "minecraft:cave_air");
  c.blockEntities.push(a.blockEntities[0]!);
  assert.notEqual(
    computeCanonicalIrContentDigest(c.ir, { dimensionId: "minecraft:overworld" }),
    digestA,
    "cave_air must be distinguishable from plain air in canonical digest",
  );

  // Repeated reconcileConstructionLedger calls with different volatile liveSourceFileSha256 yield identical digests
  const hutBase = makeSurvivalHut32Wall(0);
  const hutLive = makeSurvivalHut32Wall(16);
  const patch = makeWallPatch(hutBase.ir, hutBase.wallPositions);
  const r1 = reconcileConstructionLedger({
    lastConfirmedBaseIr: hutBase.ir,
    previousPatch: patch,
    currentLiveSiteIr: hutLive.ir,
    liveSourceFileSha256: "a".repeat(64),
    stableLiveContentDigest: true,
  });
  const r2 = reconcileConstructionLedger({
    lastConfirmedBaseIr: hutBase.ir,
    previousPatch: patch,
    currentLiveSiteIr: hutLive.ir,
    liveSourceFileSha256: "b".repeat(64),
    stableLiveContentDigest: true,
  });
  assert.equal(r1.frameAligned, true);
  assert.equal(r1.liveSiteDigest, r2.liveSiteDigest);
  assert.equal(r1.liveContentDigest, r2.liveContentDigest);
});

test("D1 World-Audit B: Codex real survival scenario separates daily-play runtime noise from architectural hand-edits without blocking continuation", () => {
  const base = makeSurvivalHut32Wall(0);
  const live = makeSurvivalHut32Wall(16);

  // Untouched interior features in BOTH base & live:
  // 1) Wheat crop at (3, 1, 3): age 2 -> 3
  base.set(3, 0, 3, "minecraft:farmland", { moisture: "7" });
  live.set(3, 0, 3, "minecraft:farmland", { moisture: "4" }); // farmland moisture also changed!
  base.set(3, 1, 3, "minecraft:wheat", { age: "2" });
  live.set(3, 1, 3, "minecraft:wheat", { age: "3" });

  // 2) Trapdoor at (5, 1, 3): toggled open false -> true
  base.set(5, 1, 3, "minecraft:oak_trapdoor", { facing: "north", half: "bottom", open: "false", powered: "false", waterlogged: "false" });
  live.set(5, 1, 3, "minecraft:oak_trapdoor", { facing: "north", half: "bottom", open: "true", powered: "false", waterlogged: "false" });

  // 3) Untouched chest at (6, 1, 4): iron_ingot 9 -> 20
  base.set(6, 1, 4, "minecraft:chest", { facing: "west", type: "single", waterlogged: "false" });
  live.set(6, 1, 4, "minecraft:chest", { facing: "west", type: "single", waterlogged: "false" });
  base.blockEntities.push({
    pos: { x: 6, y: 1, z: 4 },
    meta: { id: "minecraft:chest", pos: { x: 6, y: 1, z: 4 }, isNonEmpty: true, filledSlots: 1, hasSignText: false },
    rawNbt: { id: "minecraft:chest", Items: [{ Slot: 0, id: "minecraft:iron_ingot", count: 9 }] },
  });
  live.blockEntities.push({
    pos: { x: 6, y: 1, z: 4 },
    meta: { id: "minecraft:chest", pos: { x: 6, y: 1, z: 4 }, isNonEmpty: true, filledSlots: 1, hasSignText: false },
    rawNbt: { id: "minecraft:chest", Items: [{ Slot: 0, id: "minecraft:iron_ingot", count: 20 }] },
  });

  // 4) Cow walked 1 block inside interior from (4, 1, 4) -> (4, 1, 5) (away from wall ops at z=1 & z=7)
  base.entities.push({
    meta: {
      id: "minecraft:cow",
      pos: { x: 4.5, y: 1, z: 4.5 },
      anchor: { kind: "double_pos", pos: { x: 4, y: 1, z: 4 } },
    },
    rawNbt: { id: "minecraft:cow", Pos: [4.5, 1.0, 4.5] },
  });
  live.entities.push({
    meta: {
      id: "minecraft:cow",
      pos: { x: 4.5, y: 1, z: 5.5 },
      anchor: { kind: "double_pos", pos: { x: 4, y: 1, z: 5 } },
    },
    rawNbt: { id: "minecraft:cow", Pos: [4.5, 1.0, 5.5] },
  });

  // 5) Genuine player architectural hand-edit: 1 new bricks block placed at (2, 1, 4)
  live.set(2, 1, 4, "minecraft:bricks");

  const patch = makeWallPatch(base.ir, base.wallPositions);
  const report = reconcileConstructionLedger({
    lastConfirmedBaseIr: base.ir,
    previousPatch: patch,
    currentLiveSiteIr: live.ir,
  });

  assert.equal(report.frameAligned, true);
  assert.equal(report.summary.builtAsPlannedCount, 16);
  assert.equal(report.summary.unbuiltPendingCount, 16);
  assert.equal(report.summary.playerHandEditedCount, 1);
  assert.equal(report.summary.architecturalHandEditCount, 1);
  assert.equal(report.summary.runtimeStateOnlyCount, 6); // farmland moisture + wheat age + trapdoor open + chest Items + cow old + cow new
  assert.equal(report.runtimeStateOnlyPositions.length, 6);
  assert.equal(report.summary.ambiguousConflictCount, 0);
  assert.equal(report.summary.hasBlockingConflicts, false);
  assert.equal(report.summary.canAutoContinue, true);
  assert.deepEqual(report.protectedHandEditPositions, [{ x: 2, y: 1, z: 4 }]);

  const byKey = new Map(report.entries.map((e) => [posKey(e.pos.x, e.pos.y, e.pos.z), e]));
  assert.equal(byKey.get(posKey(2, 1, 4))?.status, "player_hand_edited");
  assert.equal(byKey.get(posKey(3, 1, 3))?.status, "runtime_state_only");
  assert.equal(byKey.get(posKey(5, 1, 3))?.status, "runtime_state_only");
  assert.equal(byKey.get(posKey(6, 1, 4))?.status, "runtime_state_only");
  assert.equal(byKey.get(posKey(6, 1, 4))?.sidecarChanged, true);
  assert.equal(byKey.get(posKey(4, 1, 4))?.status, "runtime_state_only");
  assert.equal(byKey.get(posKey(4, 1, 5))?.status, "runtime_state_only");

  // Extra runtime properties check: furnace lit+Items, grass snowy, composter level, cake bites, beehive honey_level, sapling stage, campfire lit, candle lit
  const baseRt = makeIr({ x: 10, y: 4, z: 6 });
  const liveRt = makeIr({ x: 10, y: 4, z: 6 });
  baseRt.set(1, 1, 1, "minecraft:furnace", { facing: "north", lit: "false" });
  liveRt.set(1, 1, 1, "minecraft:furnace", { facing: "north", lit: "true" });
  baseRt.blockEntities.push({
    pos: { x: 1, y: 1, z: 1 },
    meta: { id: "minecraft:furnace", pos: { x: 1, y: 1, z: 1 }, isNonEmpty: false, hasSignText: false },
    rawNbt: { id: "minecraft:furnace", BurnTime: 0, CookTime: 0, Items: [] },
  });
  liveRt.blockEntities.push({
    pos: { x: 1, y: 1, z: 1 },
    meta: { id: "minecraft:furnace", pos: { x: 1, y: 1, z: 1 }, isNonEmpty: true, filledSlots: 1, hasSignText: false },
    rawNbt: { id: "minecraft:furnace", BurnTime: 200, CookTime: 40, Items: [{ Slot: 0, id: "minecraft:raw_iron", count: 8 }] },
  });
  baseRt.set(2, 1, 1, "minecraft:grass_block", { snowy: "false" });
  liveRt.set(2, 1, 1, "minecraft:grass_block", { snowy: "true" });
  baseRt.set(3, 1, 1, "minecraft:composter", { level: "1" });
  liveRt.set(3, 1, 1, "minecraft:composter", { level: "5" });
  baseRt.set(4, 1, 1, "minecraft:cake", { bites: "0" });
  liveRt.set(4, 1, 1, "minecraft:cake", { bites: "3" });
  baseRt.set(5, 1, 1, "minecraft:beehive", { facing: "south", honey_level: "0" });
  liveRt.set(5, 1, 1, "minecraft:beehive", { facing: "south", honey_level: "5" });
  baseRt.set(6, 1, 1, "minecraft:oak_sapling", { stage: "0" });
  liveRt.set(6, 1, 1, "minecraft:oak_sapling", { stage: "1" });
  baseRt.set(7, 1, 1, "minecraft:campfire", { facing: "north", lit: "true", signal_fire: "false", waterlogged: "false" });
  liveRt.set(7, 1, 1, "minecraft:campfire", { facing: "north", lit: "false", signal_fire: "false", waterlogged: "false" });
  baseRt.set(8, 1, 1, "minecraft:white_candle", { candles: "2", lit: "false", waterlogged: "false" });
  liveRt.set(8, 1, 1, "minecraft:white_candle", { candles: "2", lit: "true", waterlogged: "false" });

  // Architectural edits in same scene MUST still classify as player_hand_edited:
  // - rotated trapdoor facing north -> south
  baseRt.set(1, 1, 3, "minecraft:oak_trapdoor", { facing: "north", half: "bottom", open: "false", powered: "false", waterlogged: "false" });
  liveRt.set(1, 1, 3, "minecraft:oak_trapdoor", { facing: "south", half: "bottom", open: "false", powered: "false", waterlogged: "false" });
  // - redstone_lamp lit changed (redstone state, NOT harmless daily noise!)
  baseRt.set(2, 1, 3, "minecraft:redstone_lamp", { lit: "false" });
  liveRt.set(2, 1, 3, "minecraft:redstone_lamp", { lit: "true" });
  // - new button placed
  liveRt.set(3, 1, 3, "minecraft:stone_button", { face: "floor", facing: "north", powered: "false" });

  const rtPatch: GroupedPatchArtifact = {
    schemaVersion: 1,
    artifactId: "patch_rt_check",
    projectId: "proj_d100d101",
    expectedRevision: 1,
    producer: "script_apply",
    baseSiteIdentity: computeStableSiteIdentityDigest(baseRt.ir),
    coordinateFrame: {
      origin: { ...baseRt.ir.originalFrame.originalPosition },
      signedSize: { ...baseRt.ir.originalFrame.originalSignedSize },
      negativeShift: { ...baseRt.ir.originalFrame.negativeShift },
    },
    palette: [makeBlockState("minecraft:air")],
    groups: [],
  };

  const rtRep = reconcileConstructionLedger({
    lastConfirmedBaseIr: baseRt.ir,
    previousPatch: rtPatch,
    currentLiveSiteIr: liveRt.ir,
  });
  assert.equal(rtRep.summary.runtimeStateOnlyCount, 8);
  assert.equal(rtRep.summary.playerHandEditedCount, 3);
  assert.equal(rtRep.summary.architecturalHandEditCount, 3);
  assert.equal(rtRep.summary.ambiguousConflictCount, 0);
  assert.equal(rtRep.summary.canAutoContinue, true);
});

test("D1 World-Audit B Safety Invariants: owned chest, colliding mobile entity, non-inventory BE, and hanging entities STILL trigger ambiguous_conflict", () => {
  // Case 1: Chest OWNED by an active planned op whose Items changed -> MUST trigger ambiguous_conflict!
  const base1 = makeIr({ x: 6, y: 4, z: 6 });
  const live1 = makeIr({ x: 6, y: 4, z: 6 });
  base1.set(2, 1, 2, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
  live1.set(2, 1, 2, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
  base1.blockEntities.push({
    pos: { x: 2, y: 1, z: 2 },
    meta: { id: "minecraft:chest", pos: { x: 2, y: 1, z: 2 }, isNonEmpty: true, filledSlots: 1, hasSignText: false },
    rawNbt: { id: "minecraft:chest", Items: [{ Slot: 0, id: "minecraft:iron_ingot", count: 9 }] },
  });
  live1.blockEntities.push({
    pos: { x: 2, y: 1, z: 2 },
    meta: { id: "minecraft:chest", pos: { x: 2, y: 1, z: 2 }, isNonEmpty: true, filledSlots: 1, hasSignText: false },
    rawNbt: { id: "minecraft:chest", Items: [{ Slot: 0, id: "minecraft:iron_ingot", count: 20 }] },
  });
  const ownedChestPatch: GroupedPatchArtifact = {
    schemaVersion: 1,
    artifactId: "patch_owned_chest",
    projectId: "proj_d100d102",
    expectedRevision: 1,
    producer: "script_apply",
    baseSiteIdentity: computeStableSiteIdentityDigest(base1.ir),
    coordinateFrame: {
      origin: { ...base1.ir.originalFrame.originalPosition },
      signedSize: { ...base1.ir.originalFrame.originalSignedSize },
      negativeShift: { ...base1.ir.originalFrame.negativeShift },
    },
    palette: [makeBlockState("minecraft:air"), makeBlockState("minecraft:barrel", { facing: "up", open: "false" })],
    groups: [
      {
        groupId: "storage_swap",
        order: 0,
        description: "Swap chest to barrel",
        ops: [{ pos: { x: 2, y: 1, z: 2 }, newPresence: VoxelPresence.BLOCK, newStateIdx: 1 }],
      },
    ],
  };
  const ownedRep = reconcileConstructionLedger({
    lastConfirmedBaseIr: base1.ir,
    previousPatch: ownedChestPatch,
    currentLiveSiteIr: live1.ir,
  });
  assert.equal(ownedRep.summary.ambiguousConflictCount, 1);
  assert.equal(ownedRep.ambiguousConflicts[0]?.reason, "sidecar_modified");
  assert.equal(ownedRep.summary.canAutoContinue, false);

  // Case 2: Cow walks directly onto an active planned op cell (head-height collision at y+1 AND direct cell) -> MUST trigger ambiguous_conflict!
  const base2 = makeIr({ x: 8, y: 5, z: 8 });
  const live2 = makeIr({ x: 8, y: 5, z: 8 });
  base2.set(3, 0, 3, "minecraft:stone");
  live2.set(3, 0, 3, "minecraft:stone");
  base2.entities.push({
    meta: { id: "minecraft:cow", pos: { x: 1.5, y: 1, z: 3.5 }, anchor: { kind: "double_pos", pos: { x: 1, y: 1, z: 3 } } },
    rawNbt: { id: "minecraft:cow", Pos: [1.5, 1.0, 3.5] },
  });
  // Cow walks to (3, 1, 3), whose head cell (3, 2, 3) is owned by an active planned op!
  live2.entities.push({
    meta: { id: "minecraft:cow", pos: { x: 3.5, y: 1, z: 3.5 }, anchor: { kind: "double_pos", pos: { x: 3, y: 1, z: 3 } } },
    rawNbt: { id: "minecraft:cow", Pos: [3.5, 1.0, 3.5] },
  });
  const headOpPatch: GroupedPatchArtifact = {
    schemaVersion: 1,
    artifactId: "patch_cow_head",
    projectId: "proj_d100d103",
    expectedRevision: 1,
    producer: "script_apply",
    baseSiteIdentity: computeStableSiteIdentityDigest(base2.ir),
    coordinateFrame: {
      origin: { ...base2.ir.originalFrame.originalPosition },
      signedSize: { ...base2.ir.originalFrame.originalSignedSize },
      negativeShift: { ...base2.ir.originalFrame.negativeShift },
    },
    palette: [makeBlockState("minecraft:air"), makeBlockState("minecraft:stone_bricks")],
    groups: [
      {
        groupId: "arch_beam",
        order: 0,
        description: "Add overhead beam at (3,2,3)",
        ops: [{ pos: { x: 3, y: 2, z: 3 }, newPresence: VoxelPresence.BLOCK, newStateIdx: 1 }],
      },
    ],
  };
  const cowCollideRep = reconcileConstructionLedger({
    lastConfirmedBaseIr: base2.ir,
    previousPatch: headOpPatch,
    currentLiveSiteIr: live2.ir,
  });
  assert.equal(cowCollideRep.summary.ambiguousConflictCount, 1);
  assert.equal(cowCollideRep.ambiguousConflicts[0]?.pos.x, 3);
  assert.equal(cowCollideRep.ambiguousConflicts[0]?.pos.y, 1);
  assert.equal(cowCollideRep.ambiguousConflicts[0]?.pos.z, 3);
  assert.equal(cowCollideRep.summary.canAutoContinue, false);

  // Case 3: Hanging painting added on untouched wall -> MUST STILL trigger ambiguous_conflict (NEVER runtime_state_only!)
  const base3 = makeIr({ x: 6, y: 4, z: 6 });
  const live3 = makeIr({ x: 6, y: 4, z: 6 });
  base3.set(2, 1, 3, "minecraft:stone");
  live3.set(2, 1, 3, "minecraft:stone");
  live3.entities.push({
    meta: {
      id: "minecraft:painting",
      pos: { x: 2, y: 1, z: 2 },
      anchor: { kind: "block_pos", pos: { x: 2, y: 1, z: 2 } },
      facing: "north",
    },
    rawNbt: { id: "minecraft:painting", variant: "minecraft:kebab" },
  });
  const emptyPatch3: GroupedPatchArtifact = {
    schemaVersion: 1,
    artifactId: "patch_painting_guard",
    projectId: "proj_d100d104",
    expectedRevision: 1,
    producer: "script_apply",
    baseSiteIdentity: computeStableSiteIdentityDigest(base3.ir),
    coordinateFrame: {
      origin: { ...base3.ir.originalFrame.originalPosition },
      signedSize: { ...base3.ir.originalFrame.originalSignedSize },
      negativeShift: { ...base3.ir.originalFrame.negativeShift },
    },
    palette: [makeBlockState("minecraft:air")],
    groups: [],
  };
  const paintingRep = reconcileConstructionLedger({
    lastConfirmedBaseIr: base3.ir,
    previousPatch: emptyPatch3,
    currentLiveSiteIr: live3.ir,
  });
  assert.equal(paintingRep.summary.ambiguousConflictCount, 1);
  assert.equal(paintingRep.summary.runtimeStateOnlyCount, 0);
  assert.equal(paintingRep.summary.canAutoContinue, false);

  // Case 4: Untouched chest CustomName changed (non-inventory NBT!) -> MUST trigger ambiguous_conflict!
  const base4 = makeIr({ x: 5, y: 4, z: 5 });
  const live4 = makeIr({ x: 5, y: 4, z: 5 });
  base4.set(2, 1, 2, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
  live4.set(2, 1, 2, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
  base4.blockEntities.push({
    pos: { x: 2, y: 1, z: 2 },
    meta: { id: "minecraft:chest", pos: { x: 2, y: 1, z: 2 }, isNonEmpty: false, hasSignText: false },
    rawNbt: { id: "minecraft:chest", CustomName: '"Tools"', Items: [] },
  });
  live4.blockEntities.push({
    pos: { x: 2, y: 1, z: 2 },
    meta: { id: "minecraft:chest", pos: { x: 2, y: 1, z: 2 }, isNonEmpty: false, hasSignText: false },
    rawNbt: { id: "minecraft:chest", CustomName: '"Treasure"', Items: [] },
  });
  const customNameRep = reconcileConstructionLedger({
    lastConfirmedBaseIr: base4.ir,
    previousPatch: {
      ...emptyPatch3,
      artifactId: "patch_chest_name",
      baseSiteIdentity: computeStableSiteIdentityDigest(base4.ir),
      coordinateFrame: {
        origin: { ...base4.ir.originalFrame.originalPosition },
        signedSize: { ...base4.ir.originalFrame.originalSignedSize },
        negativeShift: { ...base4.ir.originalFrame.negativeShift },
      },
    },
    currentLiveSiteIr: live4.ir,
  });
  assert.equal(customNameRep.summary.ambiguousConflictCount, 1);
  assert.equal(customNameRep.summary.canAutoContinue, false);

  // Case 5: Fractional cow hitbox (x=4.9) overlapping adjacent active wall op at x=5 -> MUST trigger ambiguous_conflict!
  const base5 = makeIr({ x: 8, y: 5, z: 6 });
  const live5 = makeIr({ x: 8, y: 5, z: 6 });
  base5.set(5, 1, 3, "minecraft:oak_planks");
  live5.set(5, 1, 3, "minecraft:oak_planks");
  live5.entities.push({
    meta: { id: "minecraft:cow", pos: { x: 4.9, y: 1, z: 3.5 }, anchor: { kind: "double_pos", pos: { x: 4, y: 1, z: 3 } } },
    rawNbt: { id: "minecraft:cow", Pos: [4.9, 1.0, 3.5] },
  });
  const fracCowRep = reconcileConstructionLedger({
    lastConfirmedBaseIr: base5.ir,
    previousPatch: {
      schemaVersion: 1,
      artifactId: "patch_frac_cow",
      projectId: "proj_d100d105",
      expectedRevision: 1,
      producer: "script_apply",
      baseSiteIdentity: computeStableSiteIdentityDigest(base5.ir),
      coordinateFrame: {
        origin: { ...base5.ir.originalFrame.originalPosition },
        signedSize: { ...base5.ir.originalFrame.originalSignedSize },
        negativeShift: { ...base5.ir.originalFrame.negativeShift },
      },
      palette: [makeBlockState("minecraft:air"), makeBlockState("minecraft:stone_bricks")],
      groups: [
        {
          groupId: "wall_edit",
          order: 0,
          description: "Reskin wall at x=5",
          ops: [{ pos: { x: 5, y: 1, z: 3 }, newPresence: VoxelPresence.BLOCK, newStateIdx: 1 }],
        },
      ],
    },
    currentLiveSiteIr: live5.ir,
  });
  assert.equal(fracCowRep.summary.ambiguousConflictCount, 1);
  assert.equal(fracCowRep.summary.canAutoContinue, false);

  // Case 6: Active planned op demolishes floor directly under a live cow -> MUST trigger ambiguous_conflict!
  const base6 = makeIr({ x: 6, y: 5, z: 6 });
  const live6 = makeIr({ x: 6, y: 5, z: 6 });
  base6.set(2, 0, 2, "minecraft:stone");
  live6.set(2, 0, 2, "minecraft:stone");
  live6.entities.push({
    meta: { id: "minecraft:cow", pos: { x: 2.5, y: 1, z: 2.5 }, anchor: { kind: "double_pos", pos: { x: 2, y: 1, z: 2 } } },
    rawNbt: { id: "minecraft:cow", Pos: [2.5, 1.0, 2.5] },
  });
  const floorDemolishRep = reconcileConstructionLedger({
    lastConfirmedBaseIr: base6.ir,
    previousPatch: {
      schemaVersion: 1,
      artifactId: "patch_cow_floor",
      projectId: "proj_d100d106",
      expectedRevision: 1,
      producer: "script_apply",
      baseSiteIdentity: computeStableSiteIdentityDigest(base6.ir),
      coordinateFrame: {
        origin: { ...base6.ir.originalFrame.originalPosition },
        signedSize: { ...base6.ir.originalFrame.originalSignedSize },
        negativeShift: { ...base6.ir.originalFrame.negativeShift },
      },
      palette: [makeBlockState("minecraft:air")],
      groups: [
        {
          groupId: "pit_dig",
          order: 0,
          description: "Dig pit under cow",
          ops: [{ pos: { x: 2, y: 0, z: 2 }, newPresence: VoxelPresence.AIR }],
        },
      ],
    },
    currentLiveSiteIr: live6.ir,
  });
  assert.equal(floorDemolishRep.summary.ambiguousConflictCount, 1);
  assert.equal(floorDemolishRep.summary.canAutoContinue, false);
});

test("D1 World-Audit C: computeRemainingDeliveryBom computes exact remaining materials for 0/32, 16/32, 32/32 and live recycle-first", () => {
  const target = makeSurvivalHut32Wall(32);
  const live0 = makeSurvivalHut32Wall(0);
  const live16 = makeSurvivalHut32Wall(16);
  const live32 = makeSurvivalHut32Wall(32);

  // Also add harmless runtime diffs on live16 (wheat age + trapdoor open) -> ZERO effect on remaining BOM!
  target.set(3, 1, 3, "minecraft:wheat", { age: "2" });
  live16.set(3, 1, 3, "minecraft:wheat", { age: "3" });
  target.set(5, 1, 3, "minecraft:oak_trapdoor", { facing: "north", half: "bottom", open: "false", powered: "false", waterlogged: "false" });
  live16.set(5, 1, 3, "minecraft:oak_trapdoor", { facing: "north", half: "bottom", open: "true", powered: "false", waterlogged: "false" });

  // 0/32 built -> 32 bricks
  const bom0 = computeRemainingDeliveryBom(live0.ir, target.ir, true);
  assert.equal(bom0.netPlace.find((x) => x.blockId === "minecraft:bricks")?.count, 32);
  assert.equal(bom0.demolish.find((x) => x.blockId === "minecraft:oak_planks")?.count, 32);

  // 16/32 built -> 16 bricks
  const bom16 = computeRemainingDeliveryBom(live16.ir, target.ir, true);
  assert.equal(bom16.netPlace.find((x) => x.blockId === "minecraft:bricks")?.count, 16);
  assert.equal(bom16.demolish.find((x) => x.blockId === "minecraft:oak_planks")?.count, 16);
  assert.equal(bom16.netPlace.length, 1);

  // 32/32 built -> 0 bricks (completely cleared!)
  target.set(3, 1, 3, "minecraft:air");
  target.set(5, 1, 3, "minecraft:air");
  const bom32 = computeRemainingDeliveryBom(live32.ir, target.ir, true);
  assert.deepEqual(bom32.netPlace, []);
  assert.deepEqual(bom32.demolish, []);
  assert.deepEqual(bom32.inPlaceToolConvert, []);
  assert.equal(bom32.recycleSavingsCount, 0);

  // Recycle-First re-evaluation against actual live blocks (NEVER percentage-scaled, NEVER assumes demolished logs are in bag!)
  const recTarget = makeIr({ x: 12, y: 3, z: 6 });
  const recLiveAllLogs = makeIr({ x: 12, y: 3, z: 6 });
  const recLiveHalfDemolished = makeIr({ x: 12, y: 3, z: 6 });
  const recLiveHalfBuilt = makeIr({ x: 12, y: 3, z: 6 });

  // 10 oak_log at z=1 (x=1..10) demolished, 40 oak_planks placed at z=2..5 (x=1..10)
  for (let x = 1; x <= 10; x++) {
    recLiveAllLogs.set(x, 1, 1, "minecraft:oak_log", { axis: "y" });
    if (x > 5) {
      recLiveHalfDemolished.set(x, 1, 1, "minecraft:oak_log", { axis: "y" });
      recLiveHalfBuilt.set(x, 1, 1, "minecraft:oak_log", { axis: "y" });
    }
    for (let z = 2; z <= 5; z++) {
      recTarget.set(x, 1, z, "minecraft:oak_planks");
      if (x <= 5) {
        recLiveHalfBuilt.set(x, 1, z, "minecraft:oak_planks");
      }
    }
  }
  // 0/10 done: 10 standing logs recycle -> 40 planks (0 netPlace, 40 savings)
  const recBom0 = computeRemainingDeliveryBom(recLiveAllLogs.ir, recTarget.ir, true);
  assert.equal(recBom0.recycleSavingsCount, 40);
  assert.deepEqual(recBom0.netPlace, []);

  // 5 logs already demolished to air (0 planks placed): only 5 standing logs can recycle -> 20 savings, MUST ask for 20 oak_planks!
  const recBomHalfDem = computeRemainingDeliveryBom(recLiveHalfDemolished.ir, recTarget.ir, true);
  assert.equal(recBomHalfDem.demolish.find((x) => x.blockId === "minecraft:oak_log")?.count, 5);
  assert.equal(recBomHalfDem.recycleSavingsCount, 20);
  assert.equal(recBomHalfDem.netPlace.find((x) => x.blockId === "minecraft:oak_planks")?.count, 20);

  // 5 logs demolished AND 20 planks already placed: 5 standing logs cover remaining 20 planks -> 0 netPlace!
  const recBomHalfBuilt = computeRemainingDeliveryBom(recLiveHalfBuilt.ir, recTarget.ir, true);
  assert.equal(recBomHalfBuilt.demolish.find((x) => x.blockId === "minecraft:oak_log")?.count, 5);
  assert.equal(recBomHalfBuilt.recycleSavingsCount, 20);
  assert.deepEqual(recBomHalfBuilt.netPlace, []);

  // In-place tool conversion remaining count: 8 oak_log -> stripped_oak_log, 3 already stripped -> 5 remaining
  const toolTarget = makeIr({ x: 10, y: 3, z: 3 });
  const toolLive = makeIr({ x: 10, y: 3, z: 3 });
  for (let x = 1; x <= 8; x++) {
    toolTarget.set(x, 1, 1, "minecraft:stripped_oak_log", { axis: "y" });
    toolLive.set(x, 1, 1, x <= 3 ? "minecraft:stripped_oak_log" : "minecraft:oak_log", { axis: "y" });
  }
  const toolBom = computeRemainingDeliveryBom(toolLive.ir, toolTarget.ir, true);
  assert.equal(toolBom.inPlaceToolConvert.length, 1);
  assert.equal(toolBom.inPlaceToolConvert[0]?.tool, "axe_strip");
  assert.equal(toolBom.inPlaceToolConvert[0]?.count, 5);
  assert.deepEqual(toolBom.netPlace, []);

  // ignoreBasePositions skips preserved player hand-edit without scheduling its demolition
  const liveWithHandEdit = makeSurvivalHut32Wall(16);
  liveWithHandEdit.set(2, 1, 4, "minecraft:gold_block");
  const bomPreserve = computeRemainingDeliveryBom(liveWithHandEdit.ir, target.ir, true, { x: 0, y: 0, z: 0 }, {
    ignoreBasePositions: [{ x: 2, y: 1, z: 4 }],
  });
  assert.equal(bomPreserve.demolish.find((x) => x.blockId === "minecraft:gold_block"), undefined);
  assert.equal(bomPreserve.netPlace.find((x) => x.blockId === "minecraft:bricks")?.count, 16);

  // Expanded target with non-zero baseOffset + UNSET unknown-coverage cell skipped cleanly
  const smallLive = makeIr({ x: 3, y: 3, z: 3 });
  smallLive.set(1, 1, 1, "minecraft:oak_planks");
  smallLive.setPresence(2, 1, 1, VoxelPresence.UNSET);
  const expandedTarget = makeIr({ x: 5, y: 4, z: 5 });
  expandedTarget.set(2, 1, 2, "minecraft:bricks"); // maps to live (1,1,1) with baseOffset=(1,0,1)
  expandedTarget.set(3, 1, 2, "minecraft:bricks"); // maps to live (2,1,1) UNSET -> skipped!
  expandedTarget.set(0, 1, 0, "minecraft:stone_bricks"); // expanded outside live -> netPlace 1!
  const bomExpanded = computeRemainingDeliveryBom(smallLive.ir, expandedTarget.ir, true, { x: 1, y: 0, z: 1 });
  assert.equal(bomExpanded.netPlace.find((x) => x.blockId === "minecraft:bricks")?.count, 1);
  assert.equal(bomExpanded.netPlace.find((x) => x.blockId === "minecraft:stone_bricks")?.count, 1);
  assert.equal(bomExpanded.demolish.find((x) => x.blockId === "minecraft:oak_planks")?.count, 1);
});

test("D1 World-Audit A: Nether/End dark-spot classification is unified (nightOnly === 0) across computeSkyColumnLight, computeSpawnableDarkSpots, queryDarkSpots, and auditSurvival", () => {
  const mcSnap = loadMc12111Snapshot();

  // 5x5 open-top Nether netherrack floor (25 spawnable spots)
  const nether = makeIr({ x: 5, y: 4, z: 5 });
  for (let z = 0; z < 5; z++) {
    for (let x = 0; x < 5; x++) {
      nether.set(x, 0, z, "minecraft:netherrack");
    }
  }
  const bl = computeBlockLight3D(nether.ir, mcSnap);

  // 1) Explicit dimensionId: "minecraft:the_nether"
  const slNether = computeSkyColumnLight(nether.ir, mcSnap, { dimensionId: "minecraft:the_nether" });
  assert.equal(slNether.every((v) => v === 0), true, "Nether sky column light must be all 0");
  const dsNether = computeSpawnableDarkSpots(nether.ir, bl, slNether, mcSnap, { dimensionId: "minecraft:the_nether" });
  assert.equal(dsNether.count, 25);
  assert.equal(dsNether.enclosedCount, 25);
  assert.equal(dsNether.nightOnlyCount, 0);
  assert.equal(dsNether.hasSkyLight, false);

  // 2) Even if caller passes a precomputed non-zero skyLight array, computeSpawnableDarkSpots with hasSkyLight=false or Nether dimensionId MUST yield nightOnlyCount === 0!
  const nonZeroSky = computeSkyColumnLight(nether.ir, mcSnap); // Overworld default = 15
  assert.ok(nonZeroSky.some((v) => v > 0));
  const dsForcedNoSky = computeSpawnableDarkSpots(nether.ir, bl, nonZeroSky, mcSnap, { hasSkyLight: false });
  assert.equal(dsForcedNoSky.count, 25);
  assert.equal(dsForcedNoSky.enclosedCount, 25);
  assert.equal(dsForcedNoSky.nightOnlyCount, 0);
  assert.equal(dsForcedNoSky.skyExposed.every((v) => v === 0), true);

  // Verify 100% agreement with AI queryDarkSpots
  const qNether = queryDarkSpots(dsForcedNoSky, { dimensionId: "minecraft:the_nether" });
  assert.equal(qNether.totalMatched, dsForcedNoSky.count);
  assert.equal(qNether.enclosedMatched, dsForcedNoSky.enclosedCount);
  assert.equal(qNether.nightOnlyMatched, dsForcedNoSky.nightOnlyCount);
  assert.equal(qNether.nightOnlyMatched, 0);

  // 3) End dimension also yields nightOnlyCount === 0
  const dsEnd = computeSpawnableDarkSpots(nether.ir, bl, nonZeroSky, mcSnap, { dimensionId: "minecraft:the_end" });
  assert.equal(dsEnd.count, 25);
  assert.equal(dsEnd.enclosedCount, 25);
  assert.equal(dsEnd.nightOnlyCount, 0);

  // 4) World-extracted Nether IR with Renoblock provenance metadata automatically sets nightOnlyCount === 0 even when opts are omitted (fixes WebUI detail vs AI query split!)
  const netherWorldExtract = makeIr(
    { x: 5, y: 4, z: 5 },
    { metadata: { Author: "Renoblock", Description: "Read-only world extract (minecraft:the_nether)", Name: "nether_hub" } },
  );
  for (let z = 0; z < 5; z++) {
    for (let x = 0; x < 5; x++) {
      netherWorldExtract.set(x, 0, z, "minecraft:netherrack");
    }
  }
  const slAuto = computeSkyColumnLight(netherWorldExtract.ir, mcSnap);
  const dsAuto = computeSpawnableDarkSpots(netherWorldExtract.ir, bl, slAuto, mcSnap);
  assert.equal(dsAuto.count, 25);
  assert.equal(dsAuto.enclosedCount, 25);
  assert.equal(dsAuto.nightOnlyCount, 0);
  assert.equal(dsAuto.hasSkyLight, false);

  // 5) Overworld open-top floor still reports nightOnlyCount === 25, enclosedCount === 0 (no Overworld regression!)
  const overworld = makeIr({ x: 5, y: 4, z: 5 });
  for (let z = 0; z < 5; z++) {
    for (let x = 0; x < 5; x++) {
      overworld.set(x, 0, z, "minecraft:stone");
    }
  }
  const blOw = computeBlockLight3D(overworld.ir, mcSnap);
  const slOw = computeSkyColumnLight(overworld.ir, mcSnap, { dimensionId: "minecraft:overworld" });
  const dsOw = computeSpawnableDarkSpots(overworld.ir, blOw, slOw, mcSnap, { dimensionId: "minecraft:overworld" });
  assert.equal(dsOw.count, 25);
  assert.equal(dsOw.nightOnlyCount, 25);
  assert.equal(dsOw.enclosedCount, 0);

  // 6) auditSurvival CHECK 15 (NEW_INDOOR_DARK_SPOTS) respects Nether hasSkyLight=false when removing a glowstone on an open-top Nether pad!
  const netherLitBase = makeIr({ x: 5, y: 4, z: 5 });
  const netherDarkEdited = makeIr({ x: 5, y: 4, z: 5 });
  for (let z = 0; z < 5; z++) {
    for (let x = 0; x < 5; x++) {
      netherLitBase.set(x, 0, z, "minecraft:netherrack");
      netherDarkEdited.set(x, 0, z, "minecraft:netherrack");
    }
  }
  netherLitBase.set(2, 0, 2, "minecraft:glowstone");
  netherDarkEdited.set(2, 0, 2, "minecraft:netherrack");
  const { snapshot: baseSnap } = createBaseAnalysisSnapshot(netherLitBase.ir, { buildProfile: "survival_base", snapshot: mcSnap });
  const editedSet = new Set<number>([voxelIndex(2, 0, 2, netherDarkEdited.ir.size)]);
  const auditNether = auditSurvival(netherLitBase.ir, netherDarkEdited.ir, baseSnap, editedSet, mcSnap, {
    dimensionId: "minecraft:the_nether",
  });
  const allFindings = [
    ...auditNether.offline_checks.new_regressions,
    ...auditNether.offline_checks.inherited_warnings,
    ...auditNether.offline_checks.advisories,
  ];
  assert.ok(
    allFindings.some((f) => f.ruleId === "NEW_INDOOR_DARK_SPOTS"),
    "Removing light on an open-top Nether platform must trigger NEW_INDOOR_DARK_SPOTS when hasSkyLight=false",
  );
});
