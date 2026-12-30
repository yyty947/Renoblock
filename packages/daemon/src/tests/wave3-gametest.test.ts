import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gunzipSync } from "fflate";
import { Int8, Int32, read as readNbt } from "nbtify";
import {
  makeBlockState,
  voxelIndex,
  VoxelPresence,
  type BlockStateSpec,
  type CanonicalVoxelIR,
  type Size3,
} from "@renoblock/contracts";
import { readLitematic } from "@renoblock/io";
import {
  assertNoUntrustedControlBlocks,
  buildGameTestStructureAndFunction,
  buildMultiTileGameTestArtifacts,
  chooseTileSplits,
  cleanupIsolatedGameTestBatchDir,
  computeDisjointArenaLayouts,
  createIsolatedGameTestBatchDir,
  evaluateJunitCasesAgainstPlan,
  extractRbFailReasonsFromStdout,
  GAMETEST_BATCH_MARKER_FILE,
  parseJunitXml,
  runHeadlessGameTests,
  scanUntrustedControlBlocks,
  shiftEntityForStructure,
  type RedstoneActionContract,
} from "../gametest.js";

function makeIr(size: Size3): {
  ir: CanonicalVoxelIR;
  set: (x: number, y: number, z: number, blockId: string, props?: Record<string, string>) => void;
} {
  const volume = size.x * size.y * size.z;
  const presence = new Uint8Array(volume).fill(VoxelPresence.AIR);
  const paletteIndices = new Uint16Array(volume);
  const palette: BlockStateSpec[] = [makeBlockState("minecraft:air")];
  const paletteMap = new Map<string, number>([[palette[0]!.stateStr, 0]]);

  const set = (x: number, y: number, z: number, blockId: string, props: Record<string, string> = {}) => {
    const idx = voxelIndex(x, y, z, size);
    if (blockId === "minecraft:air") {
      presence[idx] = VoxelPresence.AIR;
      paletteIndices[idx] = 0;
      return;
    }
    const spec = makeBlockState(blockId, props);
    let pIdx = paletteMap.get(spec.stateStr);
    if (pIdx === undefined) {
      pIdx = palette.length;
      palette.push(spec);
      paletteMap.set(spec.stateStr, pIdx);
    }
    presence[idx] = VoxelPresence.BLOCK;
    paletteIndices[idx] = pIdx;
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
      regionName: "test_region",
      originalPosition: { x: 0, y: 0, z: 0 },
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

  return { ir, set };
}

function resolveBuilding15Paths(): { rawPath: string | null; repairedPath: string | null } {
  const rawCandidates = [
    path.resolve("temp/存档或建筑/建筑15-复杂红石.litematic"),
    "C:/Users/y/Desktop/vibecoding/Renoblock/temp/存档或建筑/建筑15-复杂红石.litematic",
  ];
  const repCandidates = [
    "C:/Users/y/Desktop/vibecoding/Renoblock_test/probe_b1_real_codex/repaired.litematic",
  ];
  const rawPath = rawCandidates.find((p) => fs.existsSync(p)) ?? null;
  const repairedPath = repCandidates.find((p) => fs.existsSync(p)) ?? null;
  return { rawPath, repairedPath };
}

function buildBuilding15ActionContract(): RedstoneActionContract {
  return {
    settleTicks: 25,
    steps: [
      { kind: "assert_no_dropped_items", label: "init_no_drops" },
      { kind: "assert_entity_count", entityId: "minecraft:item_frame", minCount: 2, maxCount: 2, label: "init_item_frames" },
      { kind: "assert_entity_count", entityId: "minecraft:painting", minCount: 3, maxCount: 3, label: "init_paintings" },
      // Initial closed state of Door A & Door B (repaired starts closed; raw broken starts AIR!)
      { kind: "assert_block", pos: { x: 20, y: 9, z: 21 }, blockId: "minecraft:white_concrete", label: "door_a_init_closed" },
      { kind: "assert_block", pos: { x: 20, y: 10, z: 21 }, blockId: "minecraft:white_concrete", label: "door_a_top_init_closed" },
      { kind: "assert_block", pos: { x: 20, y: 9, z: 31 }, blockId: "minecraft:white_concrete", label: "door_b_init_closed" },
      { kind: "assert_block", pos: { x: 20, y: 10, z: 31 }, blockId: "minecraft:white_concrete", label: "door_b_top_init_closed" },
      // Open Door A via A_out lever (22,10,19) and 1-tick poll Note Block A (20,8,23)
      { kind: "toggle_lever", pos: { x: 22, y: 10, z: 19 }, label: "open_a_out" },
      {
        kind: "poll_every_tick",
        pos: { x: 20, y: 8, z: 23 },
        blockId: "minecraft:note_block",
        properties: { powered: "true" },
        durationTicks: 40,
        minHits: 1,
        label: "note_block_a_pulse",
      },
      { kind: "wait_ticks", ticks: 10, label: "settle_a_open" },
      { kind: "assert_block", pos: { x: 20, y: 9, z: 21 }, blockId: "minecraft:air", label: "door_a_opened" },
      { kind: "assert_block", pos: { x: 20, y: 10, z: 21 }, blockId: "minecraft:air", label: "door_a_top_opened" },
      // Interlock: while Door A is open, toggling B_in (21,10,30) MUST NOT open Door B!
      { kind: "toggle_lever", pos: { x: 21, y: 10, z: 30 }, label: "try_b_in_while_a_open" },
      { kind: "wait_ticks", ticks: 30, label: "wait_interlock" },
      { kind: "assert_block", pos: { x: 20, y: 9, z: 31 }, blockId: "minecraft:white_concrete", label: "door_b_interlocked" },
      // Restore B_in and close Door A via A_in (21,10,22)
      { kind: "toggle_lever", pos: { x: 21, y: 10, z: 30 }, label: "restore_b_in" },
      { kind: "toggle_lever", pos: { x: 21, y: 10, z: 22 }, label: "close_a_in" },
      { kind: "wait_ticks", ticks: 40, label: "wait_a_close" },
      { kind: "assert_block", pos: { x: 20, y: 9, z: 21 }, blockId: "minecraft:white_concrete", label: "door_a_reclosed" },
      // Open Door B via B_out (22,10,33) and 1-tick poll Note Block B (20,8,29)
      { kind: "toggle_lever", pos: { x: 22, y: 10, z: 33 }, label: "open_b_out" },
      {
        kind: "poll_every_tick",
        pos: { x: 20, y: 8, z: 29 },
        blockId: "minecraft:note_block",
        properties: { powered: "true" },
        durationTicks: 40,
        minHits: 1,
        label: "note_block_b_pulse",
      },
      { kind: "wait_ticks", ticks: 10, label: "settle_b_open" },
      { kind: "assert_block", pos: { x: 20, y: 9, z: 31 }, blockId: "minecraft:air", label: "door_b_opened" },
      { kind: "assert_block", pos: { x: 20, y: 10, z: 31 }, blockId: "minecraft:air", label: "door_b_top_opened" },
      // Final survival & hanging-entity integrity check
      { kind: "assert_no_dropped_items", label: "final_no_drops" },
      { kind: "assert_entity_count", entityId: "minecraft:item_frame", minCount: 2, maxCount: 2, label: "final_item_frames" },
      { kind: "assert_entity_count", entityId: "minecraft:painting", minCount: 3, maxCount: 3, label: "final_paintings" },
    ],
  };
}

test("Wave 3 · P0-15 isolated batch directory preserves sibling sentinels & verifies marker before cleanup", () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-w3-workdir-"));
  try {
    // Pre-existing sibling files/folders that old gametest.ts would have wiped!
    const sentinelFile = path.join(workDir, "user_precious_sentinel.txt");
    const existingPacksDir = path.join(workDir, "packs");
    const existingPacksSentinel = path.join(existingPacksDir, "keep_me.txt");
    const existingJunit = path.join(workDir, "junit.xml");
    fs.writeFileSync(sentinelFile, "DO_NOT_DELETE", "utf8");
    fs.mkdirSync(existingPacksDir, { recursive: true });
    fs.writeFileSync(existingPacksSentinel, "SIBLING_PACK", "utf8");
    fs.writeFileSync(existingJunit, "<sentinel/>", "utf8");

    const batch = createIsolatedGameTestBatchDir(workDir);
    assert.ok(path.basename(batch.batchDir).startsWith("rb_gt_batch_"));
    assert.ok(fs.existsSync(batch.markerPath));
    assert.equal(path.basename(batch.markerPath), GAMETEST_BATCH_MARKER_FILE);
    fs.writeFileSync(path.join(batch.batchDir, "payload.txt"), "temp", "utf8");

    // Refuses to delete workDir itself or any directory without marker!
    assert.throws(() => cleanupIsolatedGameTestBatchDir(workDir), /GAMETEST_UNSAFE_CLEANUP_TARGET/);
    const unmarkedFakeBatch = path.join(workDir, "rb_gt_batch_unmarked");
    fs.mkdirSync(unmarkedFakeBatch);
    assert.throws(() => cleanupIsolatedGameTestBatchDir(unmarkedFakeBatch), /GAMETEST_UNSAFE_CLEANUP_TARGET/);
    assert.ok(fs.existsSync(unmarkedFakeBatch), "Unmarked directory must NEVER be deleted");

    // Marker-verified cleanup deletes ONLY the isolated batch dir!
    const removed = cleanupIsolatedGameTestBatchDir(batch.batchDir);
    assert.equal(removed, true);
    assert.equal(fs.existsSync(batch.batchDir), false);
    assert.equal(fs.readFileSync(sentinelFile, "utf8"), "DO_NOT_DELETE");
    assert.equal(fs.readFileSync(existingPacksSentinel, "utf8"), "SIBLING_PACK");
    assert.equal(fs.readFileSync(existingJunit, "utf8"), "<sentinel/>");
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("Wave 3 · P0-15 active control-block gate rejects active command/structure/jigsaw/test/minecart & allows stripped decorative empty command blocks", async () => {
  // 1) Active command block (Command: "say hi") -> REJECTED
  const activeCmd = makeIr({ x: 5, y: 4, z: 5 });
  activeCmd.set(2, 1, 2, "minecraft:command_block", { conditional: "false", facing: "north" });
  const activeCmdIr: CanonicalVoxelIR = {
    ...activeCmd.ir,
    sidecar: {
      ...activeCmd.ir.sidecar,
      blockEntities: [
        {
          pos: { x: 2, y: 1, z: 2 },
          meta: { pos: { x: 2, y: 1, z: 2 }, id: "minecraft:command_block", isNonEmpty: true, hasSignText: false },
          rawNbt: { id: "minecraft:command_block", x: 2, y: 1, z: 2, Command: "say hi", auto: new Int8(0) },
        },
      ],
    },
  };
  assert.throws(() => assertNoUntrustedControlBlocks(activeCmdIr, "active_cmd"), /GAMETEST_UNTRUSTED_CONTROL_BLOCK/);
  await assert.rejects(
    async () => await buildGameTestStructureAndFunction({ testId: "active_cmd", ir: activeCmdIr }),
    /GAMETEST_UNTRUSTED_CONTROL_BLOCK/,
  );

  // 2) Repeating command block with empty Command but auto: 1 -> REJECTED
  const autoCmd = makeIr({ x: 5, y: 4, z: 5 });
  autoCmd.set(2, 1, 2, "minecraft:repeating_command_block", { conditional: "false", facing: "north" });
  const autoCmdIr: CanonicalVoxelIR = {
    ...autoCmd.ir,
    sidecar: {
      ...autoCmd.ir.sidecar,
      blockEntities: [
        {
          pos: { x: 2, y: 1, z: 2 },
          meta: { pos: { x: 2, y: 1, z: 2 }, id: "minecraft:repeating_command_block", isNonEmpty: false, hasSignText: false },
          rawNbt: { id: "minecraft:repeating_command_block", x: 2, y: 1, z: 2, Command: "", auto: new Int8(1) },
        },
      ],
    },
  };
  assert.throws(() => assertNoUntrustedControlBlocks(autoCmdIr, "auto_cmd"), /ACTIVE_COMMAND_BLOCK/);

  // 3) structure_block with non-empty name, jigsaw with non-empty target, test_block, test_instance_block, command_block_minecart -> ALL REJECTED
  const sb = makeIr({ x: 5, y: 4, z: 5 });
  sb.set(1, 1, 1, "minecraft:structure_block", { mode: "load" });
  sb.set(2, 1, 1, "minecraft:jigsaw", { orientation: "north_up" });
  sb.set(3, 1, 1, "minecraft:test_block", { mode: "accept" });
  sb.set(4, 1, 1, "minecraft:test_instance_block");
  const badMixIr: CanonicalVoxelIR = {
    ...sb.ir,
    sidecar: {
      ...sb.ir.sidecar,
      blockEntities: [
        {
          pos: { x: 1, y: 1, z: 1 },
          meta: { pos: { x: 1, y: 1, z: 1 }, id: "minecraft:structure_block", isNonEmpty: false, hasSignText: false },
          rawNbt: { id: "minecraft:structure_block", x: 1, y: 1, z: 1, name: "evil:payload" },
        },
        {
          pos: { x: 2, y: 1, z: 1 },
          meta: { pos: { x: 2, y: 1, z: 1 }, id: "minecraft:jigsaw", isNonEmpty: false, hasSignText: false },
          rawNbt: { id: "minecraft:jigsaw", x: 2, y: 1, z: 1, target: "evil:target" },
        },
      ],
      entities: [
        {
          meta: {
            id: "minecraft:boat",
            pos: { x: 2, y: 2, z: 2 },
            anchor: { kind: "double_pos", pos: { x: 2, y: 2, z: 2 } },
          },
          rawNbt: {
            id: "minecraft:boat",
            Pos: [2.5, 2.0, 2.5],
            Passengers: [{ id: "minecraft:command_block_minecart", Command: "op @a" }],
          },
        },
      ],
    },
  };
  const findings = scanUntrustedControlBlocks(badMixIr);
  const codes = new Set(findings.map((f) => f.code));
  assert.ok(codes.has("ACTIVE_STRUCTURE_BLOCK"));
  assert.ok(codes.has("ACTIVE_JIGSAW_BLOCK"));
  assert.ok(codes.has("UNTRUSTED_TEST_BLOCK"));
  assert.ok(codes.has("UNTRUSTED_TEST_INSTANCE_BLOCK"));
  assert.ok(codes.has("UNTRUSTED_COMMAND_BLOCK_MINECART"));

  // 4) Empty decorative command_block (Command: "", auto: 0) -> ALLOWED and its BE is STRIPPED from StructureTemplate!
  const deco = makeIr({ x: 5, y: 4, z: 5 });
  for (let x = 0; x < 5; x++) for (let z = 0; z < 5; z++) deco.set(x, 0, z, "minecraft:stone");
  deco.set(2, 1, 2, "minecraft:command_block", { conditional: "false", facing: "north" });
  const decoIr: CanonicalVoxelIR = {
    ...deco.ir,
    sidecar: {
      ...deco.ir.sidecar,
      blockEntities: [
        {
          pos: { x: 2, y: 1, z: 2 },
          meta: { pos: { x: 2, y: 1, z: 2 }, id: "minecraft:command_block", isNonEmpty: false, hasSignText: false },
          rawNbt: {
            id: "minecraft:command_block",
            x: 2,
            y: 1,
            z: 2,
            Command: "",
            auto: new Int8(0),
            LastOutput: "should_be_stripped",
          },
        },
      ],
    },
  };
  assert.equal(scanUntrustedControlBlocks(decoIr).length, 0);
  const builtDeco = await buildGameTestStructureAndFunction({ testId: "deco_rack", ir: decoIr });
  const decoded = await readNbt(gunzipSync(builtDeco.structureNbtGzip), { endian: "big", compression: null, bedrockLevel: false });
  const root = decoded.data as { blocks: Array<{ pos: Int32[]; nbt?: Record<string, unknown> }> };
  // Build voxel (2,1,2) sits at structure pos (2,2,2) (y+1 floor offset)
  const decoBlock = root.blocks.find((b) => Number(b.pos[0]) === 2 && Number(b.pos[1]) === 2 && Number(b.pos[2]) === 2);
  assert.ok(decoBlock, "Decorative command_block should remain in StructureTemplate blocks");
  assert.equal(decoBlock.nbt, undefined, "Decorative command_block BE MUST be stripped before writing StructureTemplate");
});

test("Wave 3 · Entity security & fidelity: painting injection neutralized, item_frame Item+ItemRotation preserved, recursive Passengers stripped", async () => {
  const base = makeIr({ x: 6, y: 5, z: 6 });
  for (let x = 0; x < 6; x++) for (let z = 0; z < 6; z++) base.set(x, 0, z, "minecraft:stone");
  base.set(2, 2, 2, "minecraft:stone");
  const ir: CanonicalVoxelIR = {
    ...base.ir,
    sidecar: {
      ...base.ir.sidecar,
      entities: [
        // 1) Malicious painting with command-injection newline & out-of-range facing!
        {
          meta: { id: "minecraft:painting", pos: { x: 2, y: 2, z: 3 }, anchor: { kind: "block_pos", pos: { x: 2, y: 2, z: 3 } }, facing: "south" },
          rawNbt: {
            id: "minecraft:painting",
            facing: 99,
            variant: 'minecraft:void"\nsay PWNED',
            block_pos: [2, 2, 3],
          },
        },
        // 2) Legitimate item_frame with allowlisted Item + ItemRotation
        {
          meta: { id: "minecraft:item_frame", pos: { x: 3, y: 2, z: 3 }, anchor: { kind: "block_pos", pos: { x: 3, y: 2, z: 3 } }, facing: "west" },
          rawNbt: {
            id: "minecraft:item_frame",
            Facing: 4,
            ItemRotation: 2,
            Item: { id: "minecraft:red_stained_glass_pane", count: 1, components: { "minecraft:custom_name": '"UNTRUSTED"' } },
          },
        },
        // 3) Malicious item_frame with injected Item.id & out-of-range rotation/facing
        {
          meta: { id: "minecraft:glow_item_frame", pos: { x: 4, y: 2, z: 3 }, anchor: { kind: "block_pos", pos: { x: 4, y: 2, z: 3 } }, facing: "east" },
          rawNbt: {
            id: "minecraft:glow_item_frame",
            Facing: -3,
            ItemRotation: 42,
            Item: { id: 'minecraft:stone",Evil:1}\nsay HACKED', count: 1 },
          },
        },
      ],
    },
  };

  const built = await buildGameTestStructureAndFunction({ testId: "ent_sec", ir });
  // Zero injected commands!
  assert.equal(built.setupMcfunction.includes("say PWNED"), false);
  assert.equal(built.setupMcfunction.includes("say HACKED"), false);
  assert.equal(built.setupMcfunction.includes("UNTRUSTED"), false);
  // Malicious painting fell back to safe variant + facing clamped to 3
  assert.ok(built.setupMcfunction.includes('{facing:3b,variant:"minecraft:kebab"}'));
  // Valid item_frame preserved Item.id + count:1 + ItemRotation:2b
  assert.ok(
    built.setupMcfunction.includes(
      '{Facing:4b,Fixed:0b,ItemRotation:2b,Item:{id:"minecraft:red_stained_glass_pane",count:1}}',
    ),
  );
  // Malicious glow_item_frame dropped invalid Item.id and clamped Facing/ItemRotation
  assert.ok(built.setupMcfunction.includes("summon minecraft:glow_item_frame"));
  assert.ok(built.setupMcfunction.includes("{Facing:0b,Fixed:0b,ItemRotation:7b}"));

  // Recursive Passengers stripping in shiftEntityForStructure (2 nested levels!)
  const shifted = shiftEntityForStructure(
    {
      id: "minecraft:oak_boat",
      Pos: [2.5, 1.0, 3.5],
      block_pos: [2, 1, 3],
      TileX: 2,
      TileY: 1,
      TileZ: 3,
      UUID: [1, 2, 3, 4],
      UUIDMost: 111n,
      UUIDLeast: 222n,
      Type: "oak",
      Passengers: [
        {
          id: "minecraft:villager",
          Pos: [2.5, 1.4, 3.5],
          block_pos: [2, 1, 3],
          TileX: 2,
          TileY: 1,
          TileZ: 3,
          UUID: [5, 6, 7, 8],
          NoAI: new Int8(1),
          Passengers: [
            {
              id: "minecraft:parrot",
              Pos: [2.5, 2.2, 3.5],
              block_pos: [2, 2, 3],
              TileX: 2,
              TileY: 2,
              TileZ: 3,
              UUIDMost: 333n,
              UUIDLeast: 444n,
              Variant: 3,
            },
          ],
        },
      ],
    },
    1,
    -2,
    -1,
  );
  assert.ok(shifted);
  assert.deepEqual(shifted.pos, [0.5, 2.0, 2.5]);
  assert.deepEqual(shifted.blockPos.map(Number), [0, 2, 2]);
  assert.equal("Pos" in shifted.nbt, false);
  assert.equal("block_pos" in shifted.nbt, false);
  assert.equal("TileX" in shifted.nbt, false);
  assert.equal("UUID" in shifted.nbt, false);
  const p1 = (shifted.nbt.Passengers as Array<Record<string, unknown>>)[0]!;
  assert.equal(p1.id, "minecraft:villager");
  assert.equal("Pos" in p1, false);
  assert.equal("block_pos" in p1, false);
  assert.equal("TileX" in p1, false);
  assert.equal("UUID" in p1, false);
  const p2 = (p1.Passengers as Array<Record<string, unknown>>)[0]!;
  assert.equal(p2.id, "minecraft:parrot");
  assert.equal(p2.Variant, 3);
  assert.equal("Pos" in p2, false);
  assert.equal("block_pos" in p2, false);
  assert.equal("TileY" in p2, false);
  assert.equal("UUIDMost" in p2, false);
  assert.equal("UUIDLeast" in p2, false);
});

test("Wave 3 · chooseTileSplits DP, arena budget limit, and real 建筑15 (36x15x50) zero-redstone seam & item frames", async () => {
  // 1) Oversized starship (>512k voxels) throws explicit GAMETEST_ARENA_LIMIT_EXCEEDED
  const fakeHugeIr: CanonicalVoxelIR = {
    ...makeIr({ x: 2, y: 2, z: 2 }).ir,
    size: { x: 137, y: 38, z: 222 }, // 1,155,732 voxels!
  };
  assert.throws(() => chooseTileSplits(fakeHugeIr), /GAMETEST_ARENA_LIMIT_EXCEEDED/);

  // 2) Interval DP across > 2*maxTile axis (100 blocks along X, maxTile=48 -> needs >=3 tiles)
  const dpTest = makeIr({ x: 100, y: 4, z: 4 });
  for (let x = 0; x < 100; x++) {
    for (let z = 0; z < 4; z++) {
      // Leave two clean full-air gaps at x=30..31 and x=70..71; put redstone everywhere else
      if (x === 30 || x === 31 || x === 70 || x === 71) continue;
      dpTest.set(x, 0, z, "minecraft:stone");
      dpTest.set(x, 1, z, "minecraft:redstone_wire", { north: "none", south: "none", east: "side", west: "side", power: "0" });
    }
  }
  const dpPlan = chooseTileSplits(dpTest.ir, 48);
  assert.equal(dpPlan.splitsX.length, 2, `Expected 2 X splits for length 100, got ${JSON.stringify(dpPlan.splitsX)}`);
  assert.equal(dpPlan.seamCrossings.length, 0, "DP must cut through the 0-cost air gaps at x=31 & x=71");
  for (const t of dpPlan.tiles) {
    assert.ok(t.size.x <= 48 && t.size.y <= 47 && t.size.z <= 48);
  }

  // 3) Real 建筑15-复杂红石.litematic (36x15x50, guarded by fs.existsSync)
  const { rawPath } = resolveBuilding15Paths();
  if (rawPath) {
    const b15Ir = await readLitematic(new Uint8Array(fs.readFileSync(rawPath)), { requireSupportedDataVersion: true });
    assert.deepEqual(b15Ir.size, { x: 36, y: 15, z: 50 });

    const plan = chooseTileSplits(b15Ir, 48);
    assert.deepEqual(plan.splitsX, []);
    assert.deepEqual(plan.splitsY, []);
    assert.equal(plan.splitsZ.length, 1, `Expected 2-tile Z split on Building 15, got ${JSON.stringify(plan.splitsZ)}`);
    assert.equal(plan.tiles.length, 2);
    assert.ok(
      plan.splitsZ[0] === 45 || plan.splitsZ[0] === 46,
      `Expected Z=44|45 (45) or Z=45|46 (46) on Building 15, got split=${plan.splitsZ[0]}`,
    );
    assert.equal(
      plan.seamCrossings.length,
      0,
      `Expected 0 redstone/BE/entity seam crossings on Building 15, got ${JSON.stringify(plan.seamCrossings)}`,
    );

    // Verify both Building 15 stained-glass item frames (21,9,26) & (20,9,26) are preserved in generated hanging-entity mcfunction!
    const [arena] = computeDisjointArenaLayouts([{ testId: "b15_check", ir: b15Ir }]);
    const multi = await buildMultiTileGameTestArtifacts({ testId: "b15_check", ir: b15Ir }, arena!);
    const setupFn = multi.functions["setup_b15_check"]!;
    const spawnEntFn = multi.functions["spawn_ent_b15_check"]!;
    assert.ok(spawnEntFn, "Multi-tile builds with hanging entities must emit deferred spawn_ent_<id> after tile placement");
    assert.ok(
      spawnEntFn.includes('~21 ~10 ~26 {Facing:4b,Fixed:0b,ItemRotation:0b,Item:{id:"minecraft:red_stained_glass_pane",count:1}}'),
      "Building 15 item_frame (21,9,26) must preserve red_stained_glass_pane & ItemRotation=0",
    );
    assert.ok(
      spawnEntFn.includes('~20 ~10 ~26 {Facing:5b,Fixed:0b,ItemRotation:2b,Item:{id:"minecraft:red_stained_glass_pane",count:1}}'),
      "Building 15 item_frame (20,9,26) must preserve red_stained_glass_pane & ItemRotation=2",
    );
    // Hanging entities must be scheduled AFTER all `/place template` calls!
    const lastPlaceIdx = setupFn.lastIndexOf("place template ");
    const scheduleSpawnIdx = setupFn.indexOf("schedule function renoblock:spawn_ent_b15_check 2t append");
    assert.ok(lastPlaceIdx > 0 && scheduleSpawnIdx > lastPlaceIdx, "Hanging entities must be scheduled AFTER all tiles are placed");
  }
});

test("Wave 3 · Disjoint multi-case arena layout & declarative RedstoneActionContract codegen + negative-control judge", async () => {
  const b1 = makeIr({ x: 36, y: 15, z: 50 });
  const b2 = makeIr({ x: 40, y: 12, z: 52 });
  for (let x = 0; x < 10; x++) for (let z = 0; z < 10; z++) b1.set(x, 0, z, "minecraft:stone");
  b1.set(4, 2, 4, "minecraft:white_concrete");
  b1.set(3, 2, 4, "minecraft:lever", { face: "wall", facing: "west", powered: "false" });
  b1.set(5, 2, 4, "minecraft:stone_button", { face: "wall", facing: "east", powered: "false" });
  b1.set(6, 2, 4, "minecraft:note_block", { instrument: "bit", note: "0", powered: "false" });
  b1.set(7, 2, 4, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });

  // 1) Disjoint arena bounding boxes & forceload boxes for 3 concurrent tests
  const layouts = computeDisjointArenaLayouts([
    { testId: "case_a", ir: b1.ir },
    { testId: "case_b", ir: b2.ir },
    { testId: "case_c", ir: b1.ir },
  ]);
  assert.equal(layouts.length, 3);
  assert.deepEqual(layouts[0]!.arenaOrigin, { x: 512, y: 64, z: 512 });
  assert.deepEqual(layouts[1]!.arenaOrigin, { x: 512 + (40 + 64), y: 64, z: 512 });
  assert.deepEqual(layouts[2]!.arenaOrigin, { x: 512 + 2 * (40 + 64), y: 64, z: 512 });
  for (let i = 0; i < layouts.length; i++) {
    for (let j = i + 1; j < layouts.length; j++) {
      const a = layouts[i]!;
      const b = layouts[j]!;
      const disjointX = a.forceloadMax.x < b.forceloadMin.x || b.forceloadMax.x < a.forceloadMin.x;
      const disjointZ = a.forceloadMax.z < b.forceloadMin.z || b.forceloadMax.z < a.forceloadMin.z;
      assert.ok(disjointX || disjointZ, `Arenas ${i} and ${j} must have disjoint forceload boxes`);
    }
  }

  // 2) Declarative actionContract generation: toggle_lever neighbor refresh + press_button + poll_every_tick + assert_block + container
  const contract: RedstoneActionContract = {
    settleTicks: 20,
    steps: [
      { kind: "toggle_lever", pos: { x: 3, y: 2, z: 4 }, label: "flip_main" },
      { kind: "press_button", pos: { x: 5, y: 2, z: 4 }, pulseTicks: 20, label: "tap_btn" },
      {
        kind: "poll_every_tick",
        pos: { x: 6, y: 2, z: 4 },
        blockId: "minecraft:note_block",
        properties: { powered: "true" },
        durationTicks: 10,
        minHits: 1,
        label: "nb_hit",
      },
      { kind: "wait_ticks", ticks: 15, label: "wait_settle" },
      { kind: "assert_block", pos: { x: 4, y: 2, z: 4 }, blockId: "minecraft:white_concrete", label: "wall_ok" },
      { kind: "assert_container_non_empty", pos: { x: 7, y: 2, z: 4 }, minSlots: 2, label: "chest_ok" },
      { kind: "assert_entity_count", entityId: "minecraft:item_frame", minCount: 0, maxCount: 2, label: "frames_ok" },
      { kind: "assert_no_dropped_items", label: "no_drops" },
    ],
  };

  const artifacts = await buildMultiTileGameTestArtifacts(
    { testId: "case_a", ir: b1.ir, actionContract: contract },
    layouts[0]!,
  );
  const allFnText = Object.values(artifacts.functions).join("\n");
  // Lever strong-power neighbor refresh on support block (4,2,4) -> ~4 ~3 ~4
  assert.ok(allFnText.includes("setblock ~4 ~3 ~4 minecraft:stone replace"), "toggle_lever must refresh support block");
  assert.ok(allFnText.includes("setblock ~4 ~3 ~4 minecraft:white_concrete replace"), "toggle_lever must restore original support block");
  // Button scheduled release
  assert.ok(allFnText.includes("act_case_a_btnrel_1 20t append"));
  // 1-tick poll loop scheduled 1t..10t + evaluation at 11t
  assert.ok(allFnText.includes("schedule function renoblock:act_case_a_poll_2 1t append"));
  assert.ok(allFnText.includes("schedule function renoblock:act_case_a_poll_2 10t append"));
  assert.ok(allFnText.includes("schedule function renoblock:act_case_a_peval_2 11t append"));
  // Assertions
  assert.ok(allFnText.includes("execute unless block ~4 ~3 ~4 minecraft:white_concrete run say [RB-FAIL:case_a] assert_block_failed_wall_ok_4_2_4"));
  assert.ok(allFnText.includes("execute unless data block ~7 ~3 ~4 Items[1] run say [RB-FAIL:case_a] container_empty_chest_ok_7_2_4"));

  // 3) Reject command injection attempts inside declarative actionContract
  await assert.rejects(
    async () =>
      await buildMultiTileGameTestArtifacts(
        {
          testId: "bad_contract",
          ir: b1.ir,
          actionContract: {
            steps: [{ kind: "assert_block", pos: { x: 1, y: 1, z: 1 }, blockId: "minecraft:stone\nsay PWNED" }],
          },
        },
        layouts[0]!,
      ),
    /GAMETEST_INVALID_IDENTIFIER/,
  );

  // 4) Negative-control judge matches exact [RB-FAIL] reason ONLY when genuine FAIL:<id> fired (never on timeout!)
  const fakeStdout = `[Server] [RB-FAIL:neg_case] assert_block_failed_door_a_init_closed_20_9_21\n`;
  const failReasons = extractRbFailReasonsFromStdout(fakeStdout);
  const xmlGoodNeg = `<testsuite><testcase name="renoblock:neg_case" time="5.0"><failure message="FAIL:neg_case"/></testcase></testsuite>`;
  const evalGoodNeg = evaluateJunitCasesAgainstPlan(
    parseJunitXml(xmlGoodNeg),
    [{ testId: "neg_case", expectPass: false, expectedFailureMatch: "door_a_init_closed" }],
    failReasons,
  );
  assert.equal(evalGoodNeg.passed, true);
  assert.ok(evalGoodNeg.cases[0]!.failureMessage?.includes("door_a_init_closed"));

  // Wrong expectedFailureMatch MUST NOT pass negative control
  const evalWrongReason = evaluateJunitCasesAgainstPlan(
    parseJunitXml(xmlGoodNeg),
    [{ testId: "neg_case", expectPass: false, expectedFailureMatch: "some_other_assertion" }],
    failReasons,
  );
  assert.equal(evalWrongReason.passed, false);

  // Timeout MUST NEVER pass negative control even if stdout happened to contain an [RB-FAIL] line!
  const xmlTimeout = `<testsuite><testcase name="renoblock:neg_case" time="12.0"><failure message="Didn't succeed or fail within 200 ticks"/></testcase></testsuite>`;
  const evalTimeout = evaluateJunitCasesAgainstPlan(
    parseJunitXml(xmlTimeout),
    [{ testId: "neg_case", expectPass: false, expectedFailureMatch: "door_a_init_closed" }],
    failReasons,
  );
  assert.equal(evalTimeout.passed, false);
});

test(
  "Wave 3 · LIVE MC 1.21.11 GameTest multi-tile disjoint-arena batch on 建筑15 (repaired PASS + raw broken FAIL)",
  { skip: process.env.RENOBLOCK_LIVE_GAMETEST !== "1" },
  async () => {
    const { rawPath, repairedPath } = resolveBuilding15Paths();
    assert.ok(rawPath && fs.existsSync(rawPath), "Missing raw Building 15 litematic for live GameTest");
    assert.ok(repairedPath && fs.existsSync(repairedPath), "Missing repaired Building 15 litematic for live GameTest");

    const rawIr = await readLitematic(new Uint8Array(fs.readFileSync(rawPath)), { requireSupportedDataVersion: true });
    const repIr = await readLitematic(new Uint8Array(fs.readFileSync(repairedPath)), { requireSupportedDataVersion: true });
    const contract = buildBuilding15ActionContract();

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-w3-live-b15-"));
    const siblingSentinel = path.join(workDir, "keep_sibling.txt");
    fs.writeFileSync(siblingSentinel, "LIVE_SENTINEL", "utf8");

    try {
      const summary = await runHeadlessGameTests({
        builds: [
          {
            testId: "b15_repaired_ok",
            ir: repIr,
            expectPass: true,
            actionContract: contract,
          },
          {
            testId: "b15_raw_broken",
            ir: rawIr,
            expectPass: false,
            expectedFailureMatch: "door_a_init_closed",
            actionContract: contract,
          },
        ],
        workDir,
        acceptMojangEula: true,
        cleanupBatchDir: true,
        log: (m) => console.log(m),
      });

      assert.equal(summary.passed, true, `Live MC 1.21.11 batch failed: ${JSON.stringify(summary, null, 2)}`);
      assert.equal(summary.cases.length, 2);

      const posCase = summary.cases.find((c) => c.testId === "b15_repaired_ok");
      const negCase = summary.cases.find((c) => c.testId === "b15_raw_broken");
      assert.ok(posCase && negCase);
      assert.equal(posCase.status, "passed");
      assert.equal(posCase.matchesExpectation, true);
      assert.equal(posCase.tileCount, 2);
      assert.equal(posCase.seamCrossings?.length, 0);

      assert.equal(negCase.status, "failed");
      assert.equal(negCase.matchesExpectation, true);
      assert.equal(negCase.tileCount, 2);
      assert.equal(negCase.seamCrossings?.length, 0);
      assert.ok(negCase.failureMessage?.includes("door_a_init_closed"), `Unexpected neg failure: ${negCase.failureMessage}`);

      // Disjoint arenas proven in live run!
      assert.ok(posCase.arenaOrigin && negCase.arenaOrigin);
      assert.notEqual(posCase.arenaOrigin.x, negCase.arenaOrigin.x);

      // Isolated cleanup left sibling untouched and removed batchDir!
      assert.equal(fs.readFileSync(siblingSentinel, "utf8"), "LIVE_SENTINEL");
      assert.equal(fs.existsSync(summary.batchDir), false);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  },
);
