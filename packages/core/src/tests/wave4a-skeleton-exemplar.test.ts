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
  type Size3,
  type Vec3,
} from "@renoblock/contracts";
import { loadMc12111Snapshot } from "@renoblock/io";
import {
  computeBlockLight3D,
  computeNaturalHeightmap,
  computeSkyColumnLight,
  computeSpawnableDarkSpots,
  computeTopologicalPermissionMask,
  extractExemplarTransferTriple,
  extractHardFactSkeleton,
  findColorJitterCandidates,
  formatCompactAgentSkeleton,
  getBlockOklabWithPack,
  isColorNearWithPack,
  isNaturalTerrainBlock,
  mapBlockToFamily,
  mapBlockToFamilyDetailed,
  planExemplarTransfer,
  probeRegion,
  queryDarkSpots,
  traceNetwork,
  type SkeletonTopologyJSON,
} from "../index.js";

function makeIr(size: Size3, origin: Vec3 = { x: 0, y: 64, z: 0 }) {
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

  const fillBox = (
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    id: string,
    props: Record<string, string> = {},
  ) => {
    for (let y = y0; y <= y1; y++) {
      for (let z = z0; z <= z1; z++) {
        for (let x = x0; x <= x1; x++) {
          set(x, y, z, id, props);
        }
      }
    }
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
      regionName: "Wave4aTest",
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

  return { ir, set, fillBox };
}

// ---------------------------------------------------------------------------
// Task 1: Exemplar Outward-Hull False Positive Fix + reconcileBrief + humanLabel
// ---------------------------------------------------------------------------

test("Wave 4a Task 1A: outward hull expansion builds sealed new shell -> 0 false thin_shared_wall_breach; unsealed hole still blocked", () => {
  const mcSnap = loadMc12111Snapshot();

  // Floating starship hull (no floor outside the ship, testing mid-air outdoor air too!):
  // Ship interior spans X=11..22, Y=4..5, Z=5..12 (floor Y=3, ceiling Y=6, West hull X=10, East hull X=23, end bulkheads Z=4 & Z=13)
  const buildShipHull = () => {
    const m = makeIr({ x: 34, y: 10, z: 18 });
    // Floor at Y=3, ceiling at Y=6
    m.fillBox(10, 3, 4, 23, 3, 13, "minecraft:stone");
    m.fillBox(10, 6, 4, 23, 6, 13, "minecraft:stone");
    // End bulkheads at Z=4 and Z=13
    m.fillBox(10, 4, 4, 23, 5, 4, "minecraft:stone");
    m.fillBox(10, 4, 13, 23, 5, 13, "minecraft:stone");
    // West & East outer hull walls at X=10 and X=23 (unlocked GREEN stone)
    m.fillBox(10, 4, 5, 10, 5, 12, "minecraft:stone");
    m.fillBox(23, 4, 5, 23, 5, 12, "minecraft:stone");
    return m;
  };

  const before = buildShipHull();
  const afterSealed = buildShipHull();

  // Remaster East bay window (X=23..25, Y=3..6, Z=5..12):
  // Delete 12 unlocked GREEN outer wall blocks at X=23, Y=4..5, Z=6..11 (stone -> AIR),
  // AND build a complete sealed 2-block outward bay window at X=24..25:
  // - Floor X=24..25, Y=3, Z=5..12
  // - Roof X=24..25, Y=6, Z=5..12
  // - End ribs X=24..25, Y=4..5, Z=5 and Z=12
  // - Outer glass face X=25, Y=4..5, Z=6..11 (leaving X=24, Y=4..5, Z=6..11 as expanded interior air!)
  afterSealed.fillBox(23, 4, 6, 23, 5, 11, "minecraft:air");
  afterSealed.fillBox(24, 3, 5, 25, 3, 12, "minecraft:stone_bricks");
  afterSealed.fillBox(24, 6, 5, 25, 6, 12, "minecraft:stone_bricks");
  afterSealed.fillBox(24, 4, 5, 25, 5, 5, "minecraft:stone_bricks");
  afterSealed.fillBox(24, 4, 12, 25, 5, 12, "minecraft:stone_bricks");
  afterSealed.fillBox(25, 4, 6, 25, 5, 11, "minecraft:glass");

  const selBounds: Bounds3 = { min: { x: 23, y: 3, z: 5 }, max: { x: 25, y: 6, z: 12 } };
  const sealedTriple = extractExemplarTransferTriple({
    exemplarId: "starship_sealed_bay",
    projectId: "proj_4a000001",
    beforeIr: before.ir,
    afterIr: afterSealed.ir,
    targetSelectionBounds: selBounds,
    keepNotes: ["Keep airtight hull seal"],
    changeNotes: ["Expand bay window outward by 2 blocks"],
    avoidNotes: [],
  });

  const targetLocks = computeTopologicalPermissionMask(before.ir, mcSnap);

  // Mirror East (X=23..25) -> West (X=8..10) via mirrorX: true
  const sealedPlan = planExemplarTransfer({
    targetIr: before.ir,
    targetLocks,
    triple: sealedTriple,
    targetAnchor: { x: 8, y: 3, z: 5 },
    transformD4: { rotY: 0, mirrorX: true },
    snapshot: mcSnap,
  });

  assert.equal(
    sealedPlan.exceptionCountsByKind.thin_shared_wall_breach,
    0,
    `Sealed outward hull expansion must have 0 thin_shared_wall_breach, got: ${JSON.stringify(sealedPlan.exceptions)}`,
  );
  assert.equal(sealedPlan.exceptions.length, 0);
  assert.equal(sealedPlan.appliedOpCount, sealedPlan.totalSourceOps);
  assert.equal(sealedPlan.reconcileBrief.shellMatchSummary.shellCleanRatio, 1);
  assert.equal(sealedPlan.reconcileBrief.shellMatchSummary.conflictingShellOps, 0);
  assert.equal(sealedPlan.reconcileBrief.recommendedStrategy, "apply_patch");

  // Negative control: same outward bay expansion WITHOUT roof blocks -> unsealed hole to sky MUST be blocked!
  const afterUnsealed = buildShipHull();
  afterUnsealed.fillBox(23, 4, 6, 23, 5, 11, "minecraft:air");
  afterUnsealed.fillBox(24, 3, 5, 25, 3, 12, "minecraft:stone_bricks");
  // Intentionally omit roof at Y=6!
  afterUnsealed.fillBox(24, 4, 5, 25, 5, 5, "minecraft:stone_bricks");
  afterUnsealed.fillBox(24, 4, 12, 25, 5, 12, "minecraft:stone_bricks");
  afterUnsealed.fillBox(25, 4, 6, 25, 5, 11, "minecraft:glass");

  const unsealedTriple = extractExemplarTransferTriple({
    exemplarId: "starship_unsealed_bay",
    projectId: "proj_4a000001",
    beforeIr: before.ir,
    afterIr: afterUnsealed.ir,
    targetSelectionBounds: selBounds,
    keepNotes: [],
    changeNotes: [],
    avoidNotes: [],
  });
  const unsealedPlan = planExemplarTransfer({
    targetIr: before.ir,
    targetLocks,
    triple: unsealedTriple,
    targetAnchor: { x: 8, y: 3, z: 5 },
    transformD4: { rotY: 0, mirrorX: true },
    snapshot: mcSnap,
  });

  assert.equal(
    unsealedPlan.exceptionCountsByKind.thin_shared_wall_breach,
    12,
    "Unsealed outward hull deletion missing roof must block all 12 removed wall blocks",
  );
  assert.ok(
    unsealedPlan.exceptions.every((e) => typeof e.humanLabel === "string" && e.humanLabel.length > 0),
    "Every ExemplarTransferException must include a non-empty plain-Chinese humanLabel",
  );
});

test("Wave 4a Task 1B: asymmetric-interior reconcileBrief detects inTargetOnly/inSourceOnly/shared partitions, groups locks, and blocks room-merge breach", () => {
  const mcSnap = loadMc12111Snapshot();

  // Starship with asymmetric East vs West interiors (modeled on 建筑16 Z=183 / Z=193!):
  // Hull span: X=10..23, Y=3..6, Z=4..24
  // - Shared interior partition at Z=8 (both East X=19..22 and West X=11..14)
  // - East-only (inSourceOnly) interior partition at Z=19 (X=19..22, Y=4..5)
  // - West-only (inTargetOnly) interior partition at Z=14 (X=11..14, Y=4..5) splitting West into Room A (Z=9..13) & Room B (Z=15..22)
  //   plus a complete separating spine at X=16 so West Room A & Room B are genuinely disconnected from East!
  // - West has a sticky_piston at (11, 4, 11) causing ORANGE_RESKIN lock on hull (10, 4, 11)
  const buildAsymmetricShip = () => {
    const m = makeIr({ x: 34, y: 10, z: 28 });
    m.fillBox(10, 3, 4, 23, 3, 24, "minecraft:stone"); // floor
    m.fillBox(10, 6, 4, 23, 6, 24, "minecraft:stone"); // ceiling
    m.fillBox(10, 4, 4, 23, 5, 4, "minecraft:stone"); // north bulkhead
    m.fillBox(10, 4, 24, 23, 5, 24, "minecraft:stone"); // south bulkhead
    m.fillBox(10, 4, 5, 10, 5, 23, "minecraft:stone"); // West hull
    m.fillBox(23, 4, 5, 23, 5, 23, "minecraft:stone"); // East hull
    m.fillBox(16, 4, 5, 16, 5, 23, "minecraft:stone"); // central spine dividing East vs West

    // Shared partition at Z=8 on both sides
    m.fillBox(11, 4, 8, 15, 5, 8, "minecraft:stone");
    m.fillBox(17, 4, 8, 22, 5, 8, "minecraft:stone");
    // East-only partition at Z=19 (source only!)
    m.fillBox(17, 4, 19, 22, 5, 19, "minecraft:stone");
    // West-only partition at Z=14 (target only! splits West Z=9..13 and Z=15..23!)
    m.fillBox(11, 4, 14, 15, 5, 14, "minecraft:stone");
    // West interior piston locking adjacent hull block (10,4,11) as ORANGE_RESKIN
    m.set(11, 4, 11, "minecraft:sticky_piston", { facing: "west", extended: "false" });
    return m;
  };

  const before = buildAsymmetricShip();
  const after = buildAsymmetricShip();

  // On East side (X=23..25, Y=3..6, Z=8..20), expand one continuous bay window across Z=9..18
  // (works cleanly on East because East has NO divider at Z=14!)
  after.fillBox(23, 4, 9, 23, 5, 18, "minecraft:air");
  after.fillBox(24, 3, 8, 25, 3, 19, "minecraft:stone_bricks");
  after.fillBox(24, 6, 8, 25, 6, 19, "minecraft:stone_bricks");
  after.fillBox(24, 4, 8, 25, 5, 8, "minecraft:stone_bricks");
  after.fillBox(24, 4, 19, 25, 5, 19, "minecraft:stone_bricks");
  after.fillBox(25, 4, 9, 25, 5, 18, "minecraft:glass");

  const triple = extractExemplarTransferTriple({
    exemplarId: "asymmetric_bay_east",
    projectId: "proj_4a000002",
    beforeIr: before.ir,
    afterIr: after.ir,
    targetSelectionBounds: { min: { x: 23, y: 3, z: 8 }, max: { x: 25, y: 6, z: 20 } },
    keepNotes: ["Keep room separation intact"],
    changeNotes: ["Expand hull bay outward"],
    avoidNotes: [],
  });

  const locks = computeTopologicalPermissionMask(before.ir, mcSnap);
  const plan = planExemplarTransfer({
    targetIr: before.ir,
    targetLocks: locks,
    triple,
    targetAnchor: { x: 8, y: 3, z: 8 },
    transformD4: { rotY: 0, mirrorX: true },
    snapshot: mcSnap,
  });

  // 1. Expanding continuously past West's Z=14 wall merges West Room A (Z=9..13) & Room B (Z=15..23) -> MUST be caught!
  assert.ok(
    plan.exceptionCountsByKind.thin_shared_wall_breach > 0,
    "Bypassing West Z=14 interior wall to merge Room A & Room B must trigger thin_shared_wall_breach",
  );
  const mergeEx = plan.exceptions.find(
    (e) => e.kind === "thin_shared_wall_breach" && e.reason.includes("merges_distinct_interior_room"),
  );
  assert.ok(mergeEx, `Expected merges_distinct_interior_room exception, got: ${JSON.stringify(plan.exceptions.map((e) => e.reason))}`);
  assert.ok(mergeEx.humanLabel.includes("房间"), `Expected plain-Chinese humanLabel, got: ${mergeEx.humanLabel}`);

  // 2. reconcileBrief reports exact asymmetric interior partition diff (inTargetOnly Z=14, inSourceOnly Z=19, shared Z=8)!
  const brief = plan.reconcileBrief;
  assert.equal(brief.interiorPartitionDiff.sourceScanned, true);
  assert.ok(
    brief.interiorPartitionDiff.inTargetOnly.some((p) => p.axis === "z" && p.coord === 14),
    `Expected inTargetOnly Z=14, got: ${JSON.stringify(brief.interiorPartitionDiff)}`,
  );
  assert.ok(
    brief.interiorPartitionDiff.inSourceOnly.some((p) => p.axis === "z" && p.coord === 19),
    `Expected inSourceOnly Z=19, got: ${JSON.stringify(brief.interiorPartitionDiff)}`,
  );
  assert.ok(
    brief.interiorPartitionDiff.shared.some((p) => p.axis === "z" && p.coord === 8),
    `Expected shared Z=8, got: ${JSON.stringify(brief.interiorPartitionDiff)}`,
  );

  // 3. Concise lockGroupsByFeature grouped by (reason, yBand) + parametric_script recommendation
  assert.ok(brief.lockGroupsByFeature.length >= 1, "Expected target piston lock group in reconcileBrief");
  assert.ok(brief.lockGroupsByFeature.every((g) => g.humanLabel.length > 0 && g.yBand.length === 2));
  assert.equal(brief.recommendedStrategy, "parametric_script");
  assert.ok(plan.exceptions.every((e) => e.humanLabel.length > 0));
});

// ---------------------------------------------------------------------------
// Task 2: Codex C1–C8 Core Fixes
// ---------------------------------------------------------------------------

test("Wave 4a C1: unified mechanism registry recognizes crafter/daylight_detector/sculk/copper_bulb/trial_spawner; traceNetwork auto returns 'unknown' (never 'stair_shaft')", () => {
  const m = makeIr({ x: 14, y: 5, z: 6 });
  m.set(1, 1, 2, "minecraft:crafter", { orientation: "north_up", crafting: "false", triggered: "false" });
  m.set(2, 1, 2, "minecraft:daylight_detector", { inverted: "false", power: "0" });
  m.set(3, 1, 2, "minecraft:dispenser", { facing: "north", triggered: "false" });
  m.set(4, 1, 2, "minecraft:dropper", { facing: "north", triggered: "false" });
  m.set(5, 1, 2, "minecraft:calibrated_sculk_sensor");
  m.set(6, 1, 2, "minecraft:sculk_sensor");
  m.set(7, 1, 2, "minecraft:copper_bulb", { lit: "false", powered: "false" });
  m.set(8, 1, 2, "minecraft:trial_spawner");
  // Redstone ore must NEVER be miscounted as a redstone mechanism!
  m.set(10, 1, 2, "minecraft:redstone_ore");
  m.set(12, 1, 2, "minecraft:stone");

  const probe = probeRegion(m.ir, { min: { x: 0, y: 0, z: 0 }, max: { x: 13, y: 4, z: 5 } });
  assert.equal(probe.redstoneCount, 8, `Expected all 8 C1 devices (excluding redstone_ore), got ${probe.redstoneCount}`);

  // traceNetwork("auto") from crafter -> kind="redstone" tracing connected devices!
  const tracedCrafter = traceNetwork(m.ir, { x: 1, y: 1, z: 2 }, "auto");
  assert.equal(tracedCrafter.kind, "redstone");
  assert.equal(tracedCrafter.nodeCount, 8);

  // traceNetwork("auto") from unrecognized block (stone) -> kind="unknown" (NEVER "stair_shaft"!)
  const tracedUnknown = traceNetwork(m.ir, { x: 12, y: 1, z: 2 }, "auto");
  assert.equal(tracedUnknown.kind, "unknown");
  assert.equal(tracedUnknown.nodeCount, 0);
  assert.ok(tracedUnknown.diagnosticNote && tracedUnknown.diagnosticNote.includes("minecraft:stone"));

  // traceNetwork("auto") from air -> kind="unknown"
  const tracedAir = traceNetwork(m.ir, { x: 12, y: 3, z: 2 }, "auto");
  assert.equal(tracedAir.kind, "unknown");
  assert.equal(tracedAir.nodeCount, 0);
  assert.ok(tracedAir.diagnosticNote);
});

test("Wave 4a C2: artificial stone pavilion & cobblestone house != 0 clusters; pure stone slab triggers explicit fallbackNote", () => {
  const mcSnap = loadMc12111Snapshot();

  // 1) Codex C2 exact counterexample: artificial all-stone floor + 4 stone pillars + stone roof
  const stonePav = makeIr({ x: 9, y: 7, z: 9 });
  stonePav.fillBox(1, 0, 1, 7, 0, 7, "minecraft:stone");
  stonePav.fillBox(1, 4, 1, 7, 4, 7, "minecraft:stone");
  for (let y = 1; y <= 3; y++) {
    stonePav.set(1, y, 1, "minecraft:stone");
    stonePav.set(7, y, 1, "minecraft:stone");
    stonePav.set(1, y, 7, "minecraft:stone");
    stonePav.set(7, y, 7, "minecraft:stone");
  }
  const skStone = extractHardFactSkeleton(stonePav.ir, mcSnap);
  assert.ok(skStone.clusters.length >= 1, "Artificial stone pavilion must NOT yield 0 clusters");
  assert.ok((skStone.stories?.length ?? 0) >= 1, "Artificial stone pavilion must NOT yield 0 stories");
  assert.ok((skStone.naturalRatio ?? 1) < 0.2, `Expected low naturalRatio for artificial stone pavilion, got ${skStone.naturalRatio}`);

  // 2) Artificial cobblestone house (stone floor + cobblestone walls + cobblestone roof)
  const cobbleHouse = makeIr({ x: 9, y: 7, z: 9 });
  cobbleHouse.fillBox(1, 0, 1, 7, 0, 7, "minecraft:stone");
  cobbleHouse.fillBox(1, 4, 1, 7, 4, 7, "minecraft:cobblestone");
  for (let y = 1; y <= 3; y++) {
    for (let x = 1; x <= 7; x++) {
      cobbleHouse.set(x, y, 1, "minecraft:cobblestone");
      cobbleHouse.set(x, y, 7, "minecraft:cobblestone");
    }
    for (let z = 1; z <= 7; z++) {
      cobbleHouse.set(1, y, z, "minecraft:cobblestone");
      cobbleHouse.set(7, y, z, "minecraft:cobblestone");
    }
  }
  const skCobble = extractHardFactSkeleton(cobbleHouse.ir, mcSnap);
  assert.equal(skCobble.clusters.length, 1);
  assert.ok((skCobble.stories?.length ?? 0) >= 1);

  // 3) Pure flat natural-block platform with 0 primary architectural evidence -> fallback cluster + explicit fallbackNote!
  const flatStone = makeIr({ x: 8, y: 4, z: 8 });
  flatStone.fillBox(1, 0, 1, 6, 0, 6, "minecraft:stone");
  const skFallback: SkeletonTopologyJSON = extractHardFactSkeleton(flatStone.ir, mcSnap);
  assert.equal(skFallback.clusters.length, 1, "Non-empty build must fall back to full non-air bounds instead of clusters: []");
  assert.ok(skFallback.fallbackNote && skFallback.fallbackNote.length > 0, "Zero-cluster fallback must emit explicit fallbackNote");
});

test("Wave 4a C3: adjacent wood + glass pavilions produce separate stories (no false 50% skylight merge) and 27-high tall hall is preserved with above_scan_cap", () => {
  const mcSnap = loadMc12111Snapshot();

  // 1) Codex C3 exact counterexample: X=1..5 wooden pavilion & X=12..16 glass pavilion at identical Y!
  const twinPav = makeIr({ x: 18, y: 7, z: 8 });
  // Wood pavilion (X=1..5, Z=1..5, floor Y=0, roof Y=4)
  twinPav.fillBox(1, 0, 1, 5, 0, 5, "minecraft:oak_planks");
  twinPav.fillBox(1, 4, 1, 5, 4, 5, "minecraft:oak_planks");
  for (let y = 1; y <= 3; y++) {
    twinPav.set(1, y, 1, "minecraft:oak_log");
    twinPav.set(5, y, 1, "minecraft:oak_log");
    twinPav.set(1, y, 5, "minecraft:oak_log");
    twinPav.set(5, y, 5, "minecraft:oak_log");
  }
  // Glass pavilion (X=12..16, Z=1..5, glass floor Y=0, concrete roof Y=4)
  twinPav.fillBox(12, 0, 1, 16, 0, 5, "minecraft:glass");
  twinPav.fillBox(12, 4, 1, 16, 4, 5, "minecraft:white_concrete");
  for (let y = 1; y <= 3; y++) {
    twinPav.set(12, y, 1, "minecraft:white_concrete");
    twinPav.set(16, y, 1, "minecraft:white_concrete");
    twinPav.set(12, y, 5, "minecraft:white_concrete");
    twinPav.set(16, y, 5, "minecraft:white_concrete");
  }

  const skTwin = extractHardFactSkeleton(twinPav.ir, mcSnap);
  assert.equal(skTwin.stories?.length, 2, `Expected 2 distinct stories for wood & glass pavilions, got ${JSON.stringify(skTwin.stories)}`);
  const woodStory = skTwin.stories!.find((s) => s.bounds.max.x <= 6);
  const glassStory = skTwin.stories!.find((s) => s.bounds.min.x >= 11);
  assert.ok(woodStory && glassStory, "Expected separate woodStory and glassStory");
  assert.equal(woodStory.floorTag, undefined, "Wooden pavilion must NOT be tagged skylight_deck");
  assert.equal(glassStory.floorTag, "skylight_deck");
  assert.equal(glassStory.skylightRatio, 1);
  assert.ok(glassStory.skylightBounds && glassStory.skylightBounds.min.x >= 12);

  // 2) Tall hall with floor at y=0 (yFloor=1) and roof at y=27 (headroom=26 > 24-block primary scan cap!)
  const tallHall = makeIr({ x: 9, y: 30, z: 9 });
  tallHall.fillBox(1, 0, 1, 7, 0, 7, "minecraft:stone_bricks");
  tallHall.fillBox(1, 27, 1, 7, 27, 7, "minecraft:stone_bricks");
  for (let y = 1; y <= 26; y++) {
    tallHall.set(1, y, 1, "minecraft:stone_bricks");
    tallHall.set(7, y, 1, "minecraft:stone_bricks");
    tallHall.set(1, y, 7, "minecraft:stone_bricks");
    tallHall.set(7, y, 7, "minecraft:stone_bricks");
  }
  const skTall = extractHardFactSkeleton(tallHall.ir, mcSnap);
  assert.ok((skTall.stories?.length ?? 0) >= 1, "27-high hall must NOT be dropped by 24-block vertical scan cap");
  const hallStory = skTall.stories![0]!;
  assert.equal(hallStory.yFloor, 1);
  assert.equal(hallStory.ceilingY, 27);
  assert.equal(hallStory.ceilingStatus, "above_scan_cap");
  assert.ok(formatCompactAgentSkeleton(skTall).includes('"ceilingStatus": "above_scan_cap"'));
});

test("Wave 4a C4: honest facadeGuessBasis, symmetric doorless pavilion not falsely crowned primary, and truncatedClusterCount", () => {
  const mcSnap = loadMc12111Snapshot();

  // Symmetric doorless square stone_brick box -> all 4 faces tied -> NO false "primary" facade!
  const sym = makeIr({ x: 10, y: 6, z: 10 });
  sym.fillBox(2, 0, 2, 7, 0, 7, "minecraft:stone_bricks");
  sym.fillBox(2, 4, 2, 7, 4, 7, "minecraft:stone_bricks");
  for (let y = 1; y <= 3; y++) {
    for (let x = 2; x <= 7; x++) {
      sym.set(x, y, 2, "minecraft:stone_bricks");
      sym.set(x, y, 7, "minecraft:stone_bricks");
    }
    for (let z = 2; z <= 7; z++) {
      sym.set(2, y, z, "minecraft:stone_bricks");
      sym.set(7, y, z, "minecraft:stone_bricks");
    }
  }
  const skSym = extractHardFactSkeleton(sym.ir, mcSnap);
  assert.equal(skSym.facades.length, 4);
  assert.ok(skSym.facades.every((f) => f.facadeGuessBasis === "largest_unblocked_wall"));
  assert.equal(
    skSym.facades.some((f) => f.prominence === "primary"),
    false,
    "Symmetric doorless pavilion must NOT arbitrarily crown one wall as primary",
  );
  assert.ok(skSym.facades.every((f) => f.prominenceAmbiguous === true));
  assert.equal(skSym.styleDna?.roofPitchedMetricBasis, "top_block_stair_share");
  assert.equal(skSym.truncatedClusterCount, 0);

  // Add a door on south wall -> south becomes door_verified primary!
  sym.set(4, 1, 7, "minecraft:oak_door", { facing: "north", half: "lower", hinge: "left", open: "false", powered: "false" });
  sym.set(4, 2, 7, "minecraft:oak_door", { facing: "north", half: "upper", hinge: "left", open: "false", powered: "false" });
  const skDoor = extractHardFactSkeleton(sym.ir, mcSnap);
  const southFace = skDoor.facades.find((f) => f.facing === "south");
  assert.equal(southFace?.prominence, "primary");
  assert.equal(southFace?.facadeGuessBasis, "door_verified");
});

test("Wave 4a C5: dimension-aware natural terrain (calcite, netherrack/basalt/soul_sand, end_stone) and zero night_only dark spots in Nether/End", () => {
  const mcSnap = loadMc12111Snapshot();

  // 1) Nether 9x9 floor of netherrack / basalt / soul_sand
  const nether = makeIr({ x: 9, y: 5, z: 9 });
  nether.fillBox(0, 0, 0, 8, 0, 2, "minecraft:netherrack");
  nether.fillBox(0, 0, 3, 8, 0, 5, "minecraft:basalt");
  nether.fillBox(0, 0, 6, 8, 0, 8, "minecraft:soul_sand");

  const netherHm = computeNaturalHeightmap(nether.ir, { dimensionId: "minecraft:the_nether" });
  assert.equal(netherHm.minGroundY, 0);
  assert.equal(netherHm.maxGroundY, 0);
  assert.equal(netherHm.dimensionId, "minecraft:the_nether");

  const blN = computeBlockLight3D(nether.ir, mcSnap);
  const slN = computeSkyColumnLight(nether.ir, mcSnap);
  const dsN = computeSpawnableDarkSpots(nether.ir, blN, slN, mcSnap);
  const qNetherAll = queryDarkSpots(dsN, { dimensionId: "minecraft:the_nether" });
  assert.equal(qNetherAll.nightOnlyMatched, 0, "Nether must NEVER report night_only dark spots");
  assert.equal(qNetherAll.hasSkyLight, false);
  assert.ok(qNetherAll.enclosedMatched > 0);
  const qNetherNight = queryDarkSpots(dsN, { kind: "night_only", dimensionId: "minecraft:the_nether" });
  assert.equal(qNetherNight.totalMatched, 0);

  // 2) End 9x9 end_stone floor
  const endBuild = makeIr({ x: 9, y: 5, z: 9 });
  endBuild.fillBox(0, 0, 0, 8, 0, 8, "minecraft:end_stone");
  const endHm = computeNaturalHeightmap(endBuild.ir, { dimensionId: "minecraft:the_end" });
  assert.equal(endHm.minGroundY, 0);
  assert.equal(endHm.maxGroundY, 0);
  const blE = computeBlockLight3D(endBuild.ir, mcSnap);
  const slE = computeSkyColumnLight(endBuild.ir, mcSnap);
  const dsE = computeSpawnableDarkSpots(endBuild.ir, blE, slE, mcSnap);
  const qEnd = queryDarkSpots(dsE, { dimensionId: "minecraft:the_end" });
  assert.equal(qEnd.nightOnlyMatched, 0, "End must NEVER report night_only dark spots");
  assert.equal(qEnd.hasSkyLight, false);

  // 3) Overworld calcite ground unified across skeleton.ts & probes.ts + explicit hasSkyLight=false override
  assert.equal(isNaturalTerrainBlock("minecraft:calcite", "minecraft:overworld"), true);
  assert.equal(isNaturalTerrainBlock("minecraft:end_stone", "minecraft:the_end"), true);
  assert.equal(isNaturalTerrainBlock("minecraft:basalt", "minecraft:the_nether"), true);
  const qNoSky = queryDarkSpots(dsE, { hasSkyLight: false });
  assert.equal(qNoSky.nightOnlyMatched, 0);
  assert.equal(qNoSky.hasSkyLight, false);
});

test("Wave 4a C7: parallel 7-block straight rails stay separate (7 nodes / 2 endpoints each); boundary cuts separate lava vs water, keep 3-wide paths & distinct rail ports", () => {
  const mcSnap = loadMc12111Snapshot();

  // 1) Codex C7 exact counterexample: two parallel 7-block north_south straight tracks side-by-side at x=2 & x=3
  const rails = makeIr({ x: 8, y: 5, z: 10 });
  rails.fillBox(0, 0, 0, 7, 0, 9, "minecraft:stone");
  for (let z = 1; z <= 7; z++) {
    rails.set(2, 1, z, "minecraft:rail", { shape: "north_south", waterlogged: "false" });
    rails.set(3, 1, z, "minecraft:rail", { shape: "north_south", waterlogged: "false" });
  }
  const trackA = traceNetwork(rails.ir, { x: 2, y: 1, z: 4 }, "rail");
  assert.equal(trackA.kind, "rail");
  assert.equal(trackA.nodeCount, 7, `Expected 7 nodes on parallel Track A, got ${trackA.nodeCount}`);
  assert.equal(trackA.endpoints.length, 2, `Expected 2 endpoints on Track A, got ${JSON.stringify(trackA.endpoints)}`);
  assert.equal(trackA.bounds.min.x, 2);
  assert.equal(trackA.bounds.max.x, 2);

  const trackB = traceNetwork(rails.ir, { x: 3, y: 1, z: 1 }, "rail");
  assert.equal(trackB.nodeCount, 7);
  assert.equal(trackB.endpoints.length, 2);
  assert.equal(trackB.bounds.min.x, 3);
  assert.equal(trackB.bounds.max.x, 3);

  // Sloped rail climbing ascending_east -> flat east_west at y+1 connects cleanly!
  const slopeIr = makeIr({ x: 6, y: 5, z: 4 });
  slopeIr.set(1, 0, 2, "minecraft:stone");
  slopeIr.set(2, 0, 2, "minecraft:stone");
  slopeIr.set(2, 1, 2, "minecraft:stone");
  slopeIr.set(3, 1, 2, "minecraft:stone");
  slopeIr.set(1, 1, 2, "minecraft:rail", { shape: "ascending_east", waterlogged: "false" });
  slopeIr.set(2, 2, 2, "minecraft:rail", { shape: "east_west", waterlogged: "false" });
  slopeIr.set(3, 2, 2, "minecraft:rail", { shape: "east_west", waterlogged: "false" });
  const slopeTrace = traceNetwork(slopeIr.ir, { x: 1, y: 1, z: 2 }, "rail");
  assert.equal(slopeTrace.nodeCount, 3);
  assert.equal(slopeTrace.endpoints.length, 2);

  // 2) Boundary cut interfaces: 4-block lava on west edge (x=0), 3-wide dirt_path on south edge (z=9),
  //    2 parallel east_west rails exiting east edge (x=9, z=3 & z=4)
  const bnd = makeIr({ x: 10, y: 6, z: 10 });
  bnd.fillBox(1, 0, 1, 8, 0, 8, "minecraft:oak_planks");
  // 4 lava blocks on west edge (x=0, y=1, z=2..5)
  for (let z = 2; z <= 5; z++) bnd.set(0, 1, z, "minecraft:lava", { level: "0" });
  // 3-wide dirt_path on south edge (x=3..5, y=0, z=9) with air above
  for (let x = 3; x <= 5; x++) bnd.set(x, 0, 9, "minecraft:dirt_path");
  // 2 parallel east_west rails on east edge (x=9, y=1, z=3 and z=4)
  bnd.set(9, 0, 3, "minecraft:stone");
  bnd.set(9, 0, 4, "minecraft:stone");
  bnd.set(9, 1, 3, "minecraft:rail", { shape: "east_west", waterlogged: "false" });
  bnd.set(9, 1, 4, "minecraft:powered_rail", { shape: "east_west", powered: "false", waterlogged: "false" });

  const skBnd = extractHardFactSkeleton(bnd.ir, mcSnap);
  const cuts = skBnd.boundaryContext?.boundaryCutInterfaces ?? [];
  assert.equal(
    cuts.some((c) => c.edge === "west" && (c.kind as string) === "water"),
    false,
    "Lava boundary MUST NEVER be labeled as 'water'",
  );
  assert.ok(
    cuts.some((c) => c.edge === "west" && (c.kind as string) === "lava" && c.count === 4),
    `Expected west lava cut interface, got: ${JSON.stringify(cuts)}`,
  );
  assert.ok(
    cuts.some((c) => c.edge === "south" && c.kind === "path_or_road" && c.count === 3),
    `Expected 3-wide dirt_path cut interface to be preserved, got: ${JSON.stringify(cuts)}`,
  );
  const eastRails = cuts.filter((c) => c.edge === "east" && c.kind === "rail");
  assert.equal(eastRails.length, 2, "Two parallel boundary rail exits must stay distinct instead of merging into count=2");
  assert.equal(skBnd.boundaryContext?.railCutPorts?.length, 2);
});

test("Wave 4a C8: shape-safe mapBlockToFamily refuses silent stair->cube downgrade; packOklabLookup unifies jitter/colorNear & packCoverageRatio", () => {
  const mcSnap = loadMc12111Snapshot();

  // 1) oak_stairs -> white_concrete (no concrete stairs!) refuses silent cube downgrade by default
  assert.equal(mapBlockToFamily("minecraft:oak_stairs", "white_concrete", mcSnap), "minecraft:oak_stairs");
  assert.equal(
    mapBlockToFamily("minecraft:oak_stairs", "white_concrete", mcSnap, { returnNullOnMissingShape: true }),
    null,
  );
  const det = mapBlockToFamilyDetailed("minecraft:oak_stairs", "white_concrete", mcSnap);
  assert.equal(det.matched, false);
  assert.equal(det.fallbackBlockId, null);
  assert.equal(det.shapePreserved, true);
  assert.equal(det.downgraded, false);

  // Explicit opt-in allowShapeDowngrade: true permits cube fallback
  assert.equal(
    mapBlockToFamily("minecraft:oak_stairs", "white_concrete", mcSnap, { allowShapeDowngrade: true }),
    "minecraft:white_concrete",
  );
  // Valid same-shape mapping still works identically
  assert.equal(mapBlockToFamily("minecraft:oak_stairs", "spruce", mcSnap), "minecraft:spruce_stairs");
  assert.equal(mapBlockToFamily("minecraft:oak_slab", "deepslate_tiles", mcSnap), "minecraft:deepslate_tile_slab");

  // 2) Resource-pack OKLab lookup unifies colorNear, findColorJitterCandidates, and styleDna.albedoOklab.packCoverageRatio
  const packMap: Record<string, readonly [number, number, number]> = {
    "minecraft:bricks": [0.85, 0.0, 0.0],
    "minecraft:white_concrete": [0.85, 0.0, 0.0],
  };
  const packLookup = (id: string) => packMap[id] ?? null;

  assert.equal(isColorNearWithPack("minecraft:bricks", "minecraft:white_concrete", 0.05), false);
  assert.equal(isColorNearWithPack("minecraft:bricks", "minecraft:white_concrete", 0.05, packLookup), true);
  assert.equal(getBlockOklabWithPack("minecraft:bricks", packLookup).source, "resource_pack");

  const jitterPack = findColorJitterCandidates("minecraft:bricks", 0.05, mcSnap, 5, packLookup);
  assert.ok(
    jitterPack.includes("minecraft:white_concrete"),
    `Expected pack-matched white_concrete in jitter candidates, got: ${JSON.stringify(jitterPack)}`,
  );

  // Partial pack coverage (50% bricks overridden, 50% oak_planks vanilla fallback) reports packCoverageRatio = 0.5
  const mixed = makeIr({ x: 6, y: 4, z: 6 });
  mixed.fillBox(1, 1, 1, 2, 1, 4, "minecraft:bricks"); // 8 voxels overridden by pack
  mixed.fillBox(3, 1, 1, 4, 1, 4, "minecraft:oak_planks"); // 8 voxels vanilla fallback
  const skMixed = extractHardFactSkeleton(mixed.ir, mcSnap, { packOklabLookup: packLookup });
  assert.equal(skMixed.styleDna?.albedoOklab.packCoverageRatio, 0.5);
  assert.equal(skMixed.styleDna?.albedoOklab.source, "resource_pack");
});

test("Wave 4B-fix: multi-room deck aggregation prevents story explosion & filters 1-block wall slits", () => {
  // Two rooms separated by an interior stone partition on the same deck + a 1-block-wide hollow bulkhead slit
  const b = makeIr({ x: 20, y: 10, z: 12 });
  // Ground floor at Y=1, ceiling at Y=5
  b.fillBox(1, 1, 1, 18, 1, 10, "minecraft:stone_bricks");
  b.fillBox(1, 5, 1, 18, 5, 10, "minecraft:stone_bricks");
  // Outer walls
  b.fillBox(1, 2, 1, 18, 4, 1, "minecraft:stone_bricks");
  b.fillBox(1, 2, 10, 18, 4, 10, "minecraft:stone_bricks");
  b.fillBox(1, 2, 1, 1, 4, 10, "minecraft:stone_bricks");
  b.fillBox(18, 2, 1, 18, 4, 10, "minecraft:stone_bricks");
  // Solid interior partition splitting deck into Room A (X=2..8) and Room B (X=10..15)
  b.fillBox(9, 2, 1, 9, 4, 10, "minecraft:stone_bricks");
  // 1-block-wide hollow wall slit at X=17 (X=16 solid wall, X=17 air slit, X=18 outer wall)
  b.fillBox(16, 2, 1, 16, 4, 10, "minecraft:stone_bricks");

  const sk = extractHardFactSkeleton(b.ir);
  const stories = sk.stories ?? [];
  assert.equal(stories.length, 1, `Two sibling rooms + 1-wide wall slit on same deck MUST aggregate to 1 story, got ${stories.length}`);
  assert.equal(stories[0]!.yFloor, 2);
});
