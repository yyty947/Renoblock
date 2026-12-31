import test from "node:test";
import assert from "node:assert/strict";
import {
  makeBlockState,
  PermissionCode,
  voxelIndex,
  VoxelPresence,
  type BlockStateSpec,
  type CanonicalVoxelIR,
  type DesensitizedEntityMeta,
} from "@renoblock/contracts";
import {
  auditSurvival,
  collectBaseDefectFingerprints,
  computeBlockLight3D,
  computeCompactWriteDiff,
  computeSkyColumnLight,
  computeSpawnableDarkSpots,
  createBaseAnalysisSnapshot,
  extractHardFactSkeleton,
  facadeElevationSheet,
  formatCompactAgentSkeleton,
  lintRenovationScript,
  materialize,
  RenoblockScriptContext,
  renderAllFacadeElevations,
  sliceRegion,
  trialRevertGroup,
} from "../index.js";

function createTestIR(
  size: { x: number; y: number; z: number },
  blocks: Array<{ x: number; y: number; z: number; spec: BlockStateSpec }>,
  entities: Array<{ meta: DesensitizedEntityMeta; rawNbt: unknown }> = [],
): CanonicalVoxelIR {
  const vol = size.x * size.y * size.z;
  const presence = new Uint8Array(vol).fill(VoxelPresence.AIR);
  const palette: BlockStateSpec[] = [makeBlockState("minecraft:air")];
  const paletteMap = new Map<string, number>([["minecraft:air", 0]]);
  const paletteIndices = new Uint16Array(vol);

  const intern = (spec: BlockStateSpec): number => {
    const existing = paletteMap.get(spec.stateStr);
    if (existing !== undefined) return existing;
    const idx = palette.length;
    palette.push(spec);
    paletteMap.set(spec.stateStr, idx);
    return idx;
  };

  for (const b of blocks) {
    const i = voxelIndex(b.x, b.y, b.z, size);
    presence[i] = VoxelPresence.BLOCK;
    paletteIndices[i] = intern(b.spec);
  }

  return {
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
      regionName: "test",
      originalPosition: { x: 0, y: 0, z: 0 },
      originalSignedSize: size,
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    sidecar: { blockEntities: [], entities, pendingBlockTicks: [], pendingFluidTicks: [] },
  };
}

test("Step 5a core: orthogonal 2D facade elevation sheet projects N/S/E/W with shared legend and recess depth", () => {
  const stone = makeBlockState("minecraft:stone_bricks");
  const glass = makeBlockState("minecraft:glass");
  const oak = makeBlockState("minecraft:oak_planks");
  const blocks: Array<{ x: number; y: number; z: number; spec: BlockStateSpec }> = [];

  // Build a box x=2..7, y=0..5, z=2..7 with a protruding cornice at z=1 (y=5) and a recessed glass window at z=3 (x=4..5, y=2..3)
  for (let y = 0; y <= 5; y++) {
    for (let x = 2; x <= 7; x++) {
      for (let z = 2; z <= 7; z++) {
        const isWall = x === 2 || x === 7 || z === 2 || z === 7 || y === 0 || y === 5;
        if (!isWall) continue;
        if (z === 2 && x >= 4 && x <= 5 && y >= 2 && y <= 3) continue; // window opening
        blocks.push({ x, y, z, spec: y === 5 ? oak : stone });
      }
    }
  }
  // Protruding cornice on north face (z=1, y=5)
  for (let x = 2; x <= 7; x++) blocks.push({ x, y: 5, z: 1, spec: oak });
  // Recessed glass window 1 block inward (z=3)
  for (let y = 2; y <= 3; y++) {
    for (let x = 4; x <= 5; x++) blocks.push({ x, y, z: 3, spec: glass });
  }

  const ir = createTestIR({ x: 10, y: 7, z: 10 }, blocks);
  const shared = new Map<string, string>();
  const all = renderAllFacadeElevations(ir, undefined, { sharedSymbols: shared });
  const north = all.facades.north;

  assert.equal(north.outermostPlaneCoord, 1, "Cornice at z=1 should be depth=0");
  assert.equal(north.depthStepSign, 1);
  assert.ok(north.depthAscii, "Expected depth relief ASCII map");

  // Verify depth at y=5 (cornice z=1 -> '0'), wall y=1 (z=2 -> '1'), recessed window y=2 (z=3 -> '2')
  const depthLines = north.depthAscii!.split("\n");
  const y5Depth = depthLines.find((l) => l.startsWith("y=  5 |"))!;
  const y2Depth = depthLines.find((l) => l.startsWith("y=  2 |"))!;
  assert.ok(y5Depth.includes("000000"), `Expected depth 0 on cornice, got: ${y5Depth}`);
  assert.ok(y2Depth.includes("112211"), `Expected depth 1 wall + 2 recessed window, got: ${y2Depth}`);

  // Verify shared legend stays consistent with sliceRegion!
  const sl = sliceRegion(ir, undefined, { axis: "y", coord: 2, sharedSymbols: shared });
  assert.equal(shared.get("stone_bricks"), Object.keys(north.legend).find((k) => north.legend[k]!.startsWith("stone_bricks")));
  assert.ok(sl.legend[shared.get("stone_bricks")!]?.startsWith("stone_bricks"));

  // Verify coordOffset shifts displayed rulers cleanly
  const shifted = facadeElevationSheet(ir, undefined, { facing: "north", coordOffset: { x: 1, y: 0, z: 1 } });
  assert.equal(shifted.outermostPlaneCoord, 0);
});

test("Step 5a core: skeleton tags majority-glazing story floors as skylight_deck", () => {
  const concrete = makeBlockState("minecraft:white_concrete");
  const blueGlass = makeBlockState("minecraft:blue_stained_glass");
  const blocks: Array<{ x: number; y: number; z: number; spec: BlockStateSpec }> = [];

  // 2-story 10x10 building:
  // Story 1: solid concrete floor at y=0, air y=1..3
  // Story 2: blue stained glass skylight deck floor at y=4 (perimeter concrete + interior 6x6 glass!), air y=5..7, roof y=8
  for (let z = 1; z <= 10; z++) {
    for (let x = 1; x <= 10; x++) {
      const edge = x === 1 || x === 10 || z === 1 || z === 10;
      blocks.push({ x, y: 0, z, spec: concrete });
      blocks.push({ x, y: 4, z, spec: edge || x === 2 || x === 9 || z === 2 || z === 9 ? concrete : blueGlass });
      blocks.push({ x, y: 8, z, spec: concrete });
      if (edge) {
        for (const y of [1, 2, 3, 5, 6, 7]) blocks.push({ x, y, z, spec: concrete });
      }
    }
  }
  const ir = createTestIR({ x: 12, y: 10, z: 12 }, blocks);
  const skel = extractHardFactSkeleton(ir);
  assert.ok(skel.stories && skel.stories.length >= 2, `Expected >=2 stories, got ${skel.stories?.length}`);
  const s1 = skel.stories!.find((s) => s.yFloor === 1)!;
  const s2 = skel.stories!.find((s) => s.yFloor === 5)!;
  assert.ok(s1 && s2, "Expected stories at yFloor=1 and yFloor=5");
  assert.equal(s1.floorTag, undefined);
  assert.equal(s2.floorTag, "skylight_deck");
  assert.ok((s2.skylightRatio ?? 0) >= 0.4);
  const compactStr = formatCompactAgentSkeleton(skel);
  assert.ok(compactStr.includes('"floorTag": "skylight_deck"'));
});

test("Step 5a core: static script linter catches rng() <, .props, infinite loops, shrink, and allows valid ctx.pick", () => {
  const badScript = `
import fs from "node:fs";
export function renovate(ctx) {
  if (ctx.rng("salt") < 0.3) {
    const b = ctx.baseAt(1, 2, 3);
    const f = b?.props?.facing;
  }
  while (true) {
    ctx.set(1, 1, 1, "minecraft:stone");
  }
  for (let x = 0; x <= 10; x--) {
    ctx.set(x, 1, 1, "minecraft:stone");
  }
}
`;
  const res = lintRenovationScript(badScript);
  assert.equal(res.ok, false);
  const codes = new Set(res.errors.map((e) => e.code));
  assert.ok(codes.has("FORBIDDEN_IMPORT"));
  assert.ok(codes.has("RNG_WRONG_CALL"));
  assert.ok(codes.has("WRONG_PROPS_ACCESS"));
  assert.ok(codes.has("UNBOUNDED_LOOP"));
  assert.ok(codes.has("REVERSED_LOOP_STEP"));
  assert.ok(res.durationMs < 50, `Expected millisecond linter, took ${res.durationMs}ms`);

  // Valid script using ctx.pick (entry.props passed as arg) + proper ctx.rng("s")() + bounded while with break
  const goodScript = `
export function renovate(ctx) {
  const rand = ctx.rng("trim");
  const pickEntries = [{ blockId: "minecraft:oak_planks", weight: 7, props: { } }];
  for (let x = 0; x < 5; x++) {
    if (rand() < 0.5) {
      const chosen = ctx.pick(x, 1, 1, pickEntries);
      ctx.set(x, 1, 1, chosen.blockId, chosen.props);
    }
  }
  let guard = 0;
  while (true) {
    if (++guard > 3) break;
  }
}
`;
  const goodRes = lintRenovationScript(goodScript);
  assert.equal(goodRes.ok, true, `Expected clean lint, got errors: ${JSON.stringify(goodRes.errors)}`);

  // Waist-cut shrink guard (>50% drop from >=20 code lines)
  const bigPrev = `export function renovate(ctx) {\n${Array.from({ length: 24 }, (_, i) => `  ctx.set(${i}, 1, 1, "minecraft:stone");`).join("\n")}\n}`;
  const tinyNext = `export function renovate(ctx) {\n  ctx.set(0, 1, 1, "minecraft:stone");\n}`;
  const shrinkRes = lintRenovationScript(tinyNext, { previousSource: bigPrev });
  assert.equal(shrinkRes.ok, false);
  assert.ok(shrinkRes.errors.some((e) => e.code === "SCRIPT_TRUNCATED_SHRINK"));
  assert.equal(lintRenovationScript(tinyNext, { previousSource: bigPrev, allowShrink: true }).ok, true);
});

test("Step 5a core: ctx.copyState, compact write diff & fast trialRevertGroup with precomputedFullMat", () => {
  const stair = makeBlockState("minecraft:oak_stairs", { facing: "east", half: "top", shape: "straight", waterlogged: "false" });
  const stone = makeBlockState("minecraft:stone");
  const chest = makeBlockState("minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
  const ir = createTestIR({ x: 8, y: 6, z: 8 }, [
    { x: 2, y: 0, z: 2, spec: stone },
    { x: 2, y: 1, z: 2, spec: stair },
    { x: 3, y: 0, z: 2, spec: stone },
    { x: 4, y: 0, z: 2, spec: stone },
    { x: 4, y: 1, z: 2, spec: chest },
  ]);
  const { snapshot: snap, lockResult: lockRes } = createBaseAnalysisSnapshot(ir, { buildProfile: "survival_base" });
  const ctx = new RenoblockScriptContext(ir, snap, 42, undefined, lockRes);

  ctx.inGroup("c1/trim", () => {
    assert.equal(ctx.copyState(2, 1, 2, 3, 1, 2), true);
    assert.equal(ctx.copyState(2, 1, 2, 3, 2, 2, { overrideProps: { half: "bottom" } }), true);
    // Copying onto RED chest must be blocked!
    assert.equal(ctx.copyState(2, 1, 2, 4, 1, 2), false);
  });
  ctx.inGroup("c1/floor", () => {
    ctx.set(5, 0, 2, "minecraft:stone_bricks");
  });

  const groups = ctx.getGroups();
  const fullMat = materialize(snap, ir, groups, undefined, lockRes);
  const copied = fullMat.ir.palette[fullMat.ir.paletteIndices[voxelIndex(3, 1, 2, fullMat.ir.size)]!]!;
  assert.equal(copied.blockId, "minecraft:oak_stairs");
  assert.equal(copied.properties.facing, "east");
  assert.equal(copied.properties.half, "top");

  const diff = computeCompactWriteDiff(ir, fullMat.ir, groups, { baseOffset: fullMat.baseOffset });
  assert.equal(diff.totalChangedVoxels, 3);
  assert.equal(diff.addedCount, 3);
  assert.ok(diff.materialDeltaTop.some((m) => m.blockId === "minecraft:oak_stairs" && m.delta === 2));
  assert.ok(diff.compactText.includes("3 voxels changed"));

  // Compare trialRevertGroup with vs without precomputedFullMat
  const revSlow = trialRevertGroup(snap, ir, groups, "c1/trim", lockRes);
  const revFast = trialRevertGroup(snap, ir, groups, "c1/trim", lockRes, undefined, fullMat);
  assert.equal(revFast.impactedRemainingVoxels, revSlow.impactedRemainingVoxels);
  assert.equal(revFast.impactedRemainingVoxels, 0);
  assert.equal(revFast.removedGroupChangedVoxels, 2);
});

test("Step 5a core: computeSkyColumnLight & uncapped computeSpawnableDarkSpots (>64 spots)", () => {
  const stone = makeBlockState("minecraft:stone");
  const glass = makeBlockState("minecraft:glass");
  const blocks: Array<{ x: number; y: number; z: number; spec: BlockStateSpec }> = [];

  // 12x12 floor at y=0 (144 spawnable cells!), solid roof at y=4 over x=0..5 (enclosed), glass skylight at y=4 over x=6..8, open sky x=9..11
  for (let z = 0; z < 12; z++) {
    for (let x = 0; x < 12; x++) {
      blocks.push({ x, y: 0, z, spec: stone });
      if (x <= 5) blocks.push({ x, y: 4, z, spec: stone });
      else if (x <= 8) blocks.push({ x, y: 4, z, spec: glass });
    }
  }
  const ir = createTestIR({ x: 12, y: 8, z: 12 }, blocks);
  const bl = computeBlockLight3D(ir);
  const sl = computeSkyColumnLight(ir);

  assert.equal(sl[voxelIndex(2, 1, 2, ir.size)], 0, "Under solid roof must have skyLight=0");
  assert.equal(sl[voxelIndex(7, 1, 2, ir.size)], 15, "Under glass skylight must preserve skyLight=15");
  assert.equal(sl[voxelIndex(10, 1, 2, ir.size)], 15, "Open air must have skyLight=15");

  const darkSpots = computeSpawnableDarkSpots(ir, bl, sl);
  assert.ok(darkSpots.count >= 144, `Expected uncapped >=144 dark spots (floor + roof), got ${darkSpots.count}`);
  assert.equal(darkSpots.enclosedCount, 6 * 12, "Expected exactly 72 enclosed dark floor spots under roof");
  assert.ok(darkSpots.nightOnlyCount >= 6 * 12, "Expected night-only spots under glass/open sky and roof top");
});

test("Step 5a core: auditSurvival detects LAVA_FIRE_HAZARD (zero false positive on stone-sealed lava) & VILLAGER_STALL_BREACH", () => {
  const stone = makeBlockState("minecraft:stone");
  const planks = makeBlockState("minecraft:oak_planks");
  const lava = makeBlockState("minecraft:lava");
  const lectern = makeBlockState("minecraft:lectern", { facing: "south", has_book: "false", powered: "false" });
  const trapdoor = makeBlockState("minecraft:oak_trapdoor", { facing: "north", half: "top", open: "false", powered: "false", waterlogged: "false" });

  // 1. Lava fireplace test: sealed stone hearth has 0 lava hazards; placing oak_planks next to exposed lava triggers LAVA_FIRE_HAZARD
  const baseLavaBlocks: Array<{ x: number; y: number; z: number; spec: BlockStateSpec }> = [];
  for (let z = 0; z < 7; z++) {
    for (let x = 0; x < 7; x++) baseLavaBlocks.push({ x, y: 0, z, spec: stone });
  }
  baseLavaBlocks.push({ x: 3, y: 1, z: 3, spec: lava });
  const baseLavaIr = createTestIR({ x: 7, y: 6, z: 7 }, baseLavaBlocks);
  const { snapshot: baseLavaSnap, lockResult: baseLavaLocks } = createBaseAnalysisSnapshot(baseLavaIr, { buildProfile: "survival_base" });

  // Sealed hearth: stone enclosing lava at y=1 and y=2 -> oak planks outside stone must NOT trigger false positive
  const sealedCtx = new RenoblockScriptContext(baseLavaIr, baseLavaSnap, 42, undefined, baseLavaLocks);
  sealedCtx.inGroup("c1/seal", () => {
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx !== 0 || dz !== 0) sealedCtx.set(3 + dx, 1, 3 + dz, "minecraft:stone");
        sealedCtx.set(3 + dx, 2, 3 + dz, "minecraft:stone");
        sealedCtx.set(3 + dx, 3, 3 + dz, "minecraft:stone");
      }
    }
    sealedCtx.set(3, 4, 3, "minecraft:oak_planks");
  });
  const sealedMat = materialize(baseLavaSnap, baseLavaIr, sealedCtx.getGroups(), undefined, baseLavaLocks);
  const sealedAudit = auditSurvival(baseLavaIr, sealedMat.ir, baseLavaSnap, sealedMat.editedIndices);
  assert.equal(sealedAudit.offline_checks.new_regressions.filter((f) => f.ruleId === "LAVA_FIRE_HAZARD").length, 0);

  // Exposed lava + oak planks at (4, 2, 3) with air above lava -> MUST trigger LAVA_FIRE_HAZARD ERROR!
  const hazardCtx = new RenoblockScriptContext(baseLavaIr, baseLavaSnap, 42, undefined, baseLavaLocks);
  hazardCtx.inGroup("c1/wood_near_lava", () => {
    hazardCtx.set(4, 1, 3, "minecraft:stone");
    hazardCtx.set(4, 2, 3, "minecraft:oak_planks");
  });
  const hazardMat = materialize(baseLavaSnap, baseLavaIr, hazardCtx.getGroups(), undefined, baseLavaLocks);
  const hazardAudit = auditSurvival(baseLavaIr, hazardMat.ir, baseLavaSnap, hazardMat.editedIndices);
  assert.ok(
    hazardAudit.offline_checks.new_regressions.some((f) => f.ruleId === "LAVA_FIRE_HAZARD"),
    "Expected LAVA_FIRE_HAZARD when placing oak_planks next to exposed lava",
  );

  // 2. Villager trading stall y+1 lock & audit test
  const vilBlocks: Array<{ x: number; y: number; z: number; spec: BlockStateSpec }> = [];
  for (let z = 0; z < 6; z++) {
    for (let x = 0; x < 6; x++) vilBlocks.push({ x, y: 0, z, spec: stone });
  }
  // Villager stands at (2, 1, 2); enclosed on N/E/W at y=1 and y=2; lectern in front at (2, 1, 3); air trading window at (2, 2, 3); ceiling at (2, 3, 2)
  vilBlocks.push({ x: 2, y: 1, z: 3, spec: lectern });
  for (const [dx, dz] of [[-1, 0], [1, 0], [0, -1]] as const) {
    vilBlocks.push({ x: 2 + dx, y: 1, z: 2 + dz, spec: planks });
    vilBlocks.push({ x: 2 + dx, y: 2, z: 2 + dz, spec: trapdoor });
  }
  vilBlocks.push({ x: 2, y: 3, z: 2, spec: stone });

  const vilEnt: DesensitizedEntityMeta = {
    id: "minecraft:villager",
    pos: { x: 2.5, y: 1, z: 2.5 },
    anchor: { kind: "double_pos", pos: { x: 2, y: 1, z: 2 } },
  };
  const vilIr = createTestIR({ x: 6, y: 6, z: 6 }, vilBlocks, [{ meta: vilEnt, rawNbt: {} }]);
  const { snapshot: vilSnap, lockResult: vilLocks } = createBaseAnalysisSnapshot(vilIr, { buildProfile: "survival_base" });
  assert.equal(vilLocks.permissionMask[voxelIndex(1, 2, 2, vilIr.size)], PermissionCode.YELLOW);
  assert.equal(vilLocks.lockReasons.get(voxelIndex(1, 2, 2, vilIr.size)), "villager_stall_y1:minecraft:villager");
  assert.equal(vilLocks.lockReasons.get(voxelIndex(2, 3, 2, vilIr.size)), "villager_stall_ceiling:minecraft:villager");

  const vilCtx = new RenoblockScriptContext(vilIr, vilSnap, 42, undefined, vilLocks);
  // Script attempting to clear y+1 trapdoor must be blocked by lock!
  assert.equal(vilCtx.clear(1, 2, 2), false);
  // Script reskinning y+1 trapdoor to spruce_trapdoor with identical state must succeed!
  assert.equal(vilCtx.set(1, 2, 2, "minecraft:spruce_trapdoor", { facing: "north", half: "top", open: "false", powered: "false", waterlogged: "false" }), true);
  // Script sealing trading window at (2, 2, 3) above lectern with full solid stone -> triggers VILLAGER_STALL_BREACH!
  vilCtx.inGroup("c1/seal_window", () => {
    vilCtx.set(2, 2, 3, "minecraft:stone");
  });
  const vilMat = materialize(vilSnap, vilIr, vilCtx.getGroups(), undefined, vilLocks);
  const vilAudit = auditSurvival(vilIr, vilMat.ir, vilSnap, vilMat.editedIndices);
  assert.ok(
    vilAudit.offline_checks.new_regressions.some((f) => f.ruleId === "VILLAGER_STALL_BREACH" && f.causeSignature === "trading_window_sealed"),
    "Expected VILLAGER_STALL_BREACH when sealing villager trading window above lectern",
  );
  assert.ok(collectBaseDefectFingerprints(vilIr).size >= 0);
});
