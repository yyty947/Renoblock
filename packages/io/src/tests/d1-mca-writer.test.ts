import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { deflateSync, gzipSync, inflateSync } from "node:zlib";
import * as NBT from "nbtify";
import {
  makeBlockState,
  VoxelPresence,
  type BlockStateSpec,
  type Bounds3,
  type CanonicalVoxelIR,
  type Vec3,
} from "@renoblock/contracts";
import {
  auditLiveWorldSafetyForRollback,
  auditMcaRegionBufferLayout,
  captureWorldWindowStamp,
  checkWorldWindowFreshness,
  detectStaleModLodCaches,
  extractWorldWindowToIr,
  isD1BlockEntityBlockId,
  isD1PoiBlockId,
  loadMc12111Snapshot,
  packSectionBlockStates,
  prepareSingleRegionWriteBack,
  readStrictWorldLevelDatForD1,
  resolveRealWorldPathsChecked,
  verifyWrittenMcaDualLayer,
} from "../index.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function writeSyntheticLevelDat(
  worldDir: string,
  opts: {
    readonly dataVersion?: number;
    readonly levelName?: string;
    readonly playerPos?: readonly [number, number, number];
    readonly playerDimension?: string;
  } = {},
): Promise<void> {
  const data: Record<string, unknown> = {
    DataVersion: new NBT.Int32(opts.dataVersion ?? 4671),
    LevelName: opts.levelName ?? "D1TestWorld",
    Version: {
      Id: new NBT.Int32(opts.dataVersion ?? 4671),
      Name: "1.21.11",
    },
  };
  if (opts.playerPos) {
    data.Player = {
      Pos: [opts.playerPos[0], opts.playerPos[1], opts.playerPos[2]],
      Dimension: opts.playerDimension ?? "minecraft:overworld",
    };
  }
  const raw = await NBT.write(
    new NBT.NBTData({ Data: data }, { endian: "big", compression: null, bedrockLevel: false }),
    { endian: "big", compression: null, bedrockLevel: false },
  );
  fs.writeFileSync(path.join(worldDir, "level.dat"), gzipSync(Buffer.from(raw)));
}

function buildSectionNbt(
  sy: number,
  fillBlock: string,
  overrides: ReadonlyArray<{ readonly lx: number; readonly ly: number; readonly lz: number; readonly block: string; readonly props?: Record<string, string> }> = [],
  includeLight = true,
): Record<string, unknown> {
  const palette: Record<string, unknown>[] = [{ Name: fillBlock }];
  const indices = new Uint16Array(4096);
  for (const ov of overrides) {
    const entry: Record<string, unknown> = ov.props
      ? { Name: ov.block, Properties: ov.props }
      : { Name: ov.block };
    const key = JSON.stringify(entry);
    let pIdx = palette.findIndex((p) => JSON.stringify(p) === key);
    if (pIdx < 0) {
      pIdx = palette.length;
      palette.push(entry);
    }
    indices[ov.ly * 256 + ov.lz * 16 + ov.lx] = pIdx;
  }
  const blockStates: Record<string, unknown> =
    palette.length === 1
      ? { palette }
      : { palette, data: packSectionBlockStates(indices, palette.length) };
  const sec: Record<string, unknown> = {
    Y: new NBT.Int8(sy),
    biomes: { palette: ["minecraft:plains"] },
    block_states: blockStates,
  };
  if (includeLight) {
    sec.BlockLight = new Int8Array(2048);
    sec.SkyLight = new Int8Array(2048).fill(-1);
  }
  return sec;
}

async function buildChunkNbt(opts: {
  readonly cx: number;
  readonly cz: number;
  readonly dataVersion?: number;
  readonly status?: string;
  readonly sections?: Record<string, unknown>[];
  readonly blockEntities?: Record<string, unknown>[];
  readonly blockTicks?: Record<string, unknown>[];
  readonly fluidTicks?: Record<string, unknown>[];
  readonly includeBoundaryLightSections?: boolean;
  readonly belowZeroRetrogen?: Record<string, unknown>;
  readonly upgradeData?: Record<string, unknown>;
}): Promise<Uint8Array> {
  const sections: Record<string, unknown>[] = opts.sections
    ? [...opts.sections]
    : [
        buildSectionNbt(3, "minecraft:stone"),
        buildSectionNbt(4, "minecraft:air", [
          { lx: 2, ly: 0, lz: 2, block: "minecraft:stone" },
          { lx: 3, ly: 0, lz: 2, block: "minecraft:oak_planks" },
          { lx: 0, ly: 0, lz: 2, block: "minecraft:stone" },
        ]),
      ];
  if (opts.includeBoundaryLightSections) {
    sections.unshift({ Y: new NBT.Int8(-5), SkyLight: new Int8Array(2048) });
    sections.push({ Y: new NBT.Int8(20), SkyLight: new Int8Array(2048) });
  }
  const root: Record<string, unknown> = {
    DataVersion: new NBT.Int32(opts.dataVersion ?? 4671),
    Status: opts.status ?? "minecraft:full",
    xPos: new NBT.Int32(opts.cx),
    zPos: new NBT.Int32(opts.cz),
    yPos: new NBT.Int32(-4),
    LastUpdate: 100n,
    InhabitedTime: 50n,
    isLightOn: new NBT.Int8(1),
    Heightmaps: {
      WORLD_SURFACE: new BigInt64Array(37),
      MOTION_BLOCKING: new BigInt64Array(37),
    },
    sections,
    block_entities: opts.blockEntities ?? [],
    block_ticks: opts.blockTicks ?? [],
    fluid_ticks: opts.fluidTicks ?? [],
    PostProcessing: [],
    structures: { starts: {}, References: {} },
  };
  if (opts.belowZeroRetrogen) root.below_zero_retrogen = opts.belowZeroRetrogen;
  if (opts.upgradeData) root.UpgradeData = opts.upgradeData;

  const raw = await NBT.write(
    new NBT.NBTData(root, { endian: "big", compression: null, bedrockLevel: false }),
    { endian: "big", compression: null, bedrockLevel: false },
  );
  return new Uint8Array(raw);
}

function packMcaFromSlots(
  entries: ReadonlyArray<{
    readonly lx: number;
    readonly lz: number;
    readonly rawNbt?: Uint8Array;
    readonly externalMcc?: boolean;
    readonly timestamp?: number;
  }>,
): Buffer {
  const records: Array<{ slotIdx: number; buf: Buffer; sectors: number; timestamp: number }> = [];
  let totalSectors = 2;
  for (const e of entries) {
    const slotIdx = e.lx + e.lz * 32;
    let recBuf: Buffer;
    if (e.externalMcc) {
      recBuf = Buffer.alloc(4096);
      recBuf.writeUInt32BE(1, 0);
      recBuf[4] = 0x82; // external .mcc Zlib flag
    } else {
      const comp = deflateSync(Buffer.from(e.rawNbt!));
      const payloadLen = comp.byteLength + 1;
      const sectors = Math.ceil((4 + payloadLen) / 4096);
      recBuf = Buffer.alloc(sectors * 4096);
      recBuf.writeUInt32BE(payloadLen, 0);
      recBuf[4] = 2;
      comp.copy(recBuf, 5);
    }
    const sectors = recBuf.length / 4096;
    records.push({ slotIdx, buf: recBuf, sectors, timestamp: e.timestamp ?? 1700000000 });
    totalSectors += sectors;
  }

  const out = Buffer.alloc(totalSectors * 4096);
  let nextSec = 2;
  for (const r of records) {
    r.buf.copy(out, nextSec * 4096);
    out.writeUInt32BE(((nextSec << 8) | r.sectors) >>> 0, r.slotIdx * 4);
    out.writeUInt32BE(r.timestamp >>> 0, 4096 + r.slotIdx * 4);
    nextSec += r.sectors;
  }
  return out;
}

function cloneIrWithOverrides(
  baseIr: CanonicalVoxelIR,
  overrides: ReadonlyArray<{ readonly localPos: Vec3; readonly spec: BlockStateSpec | null }>,
): CanonicalVoxelIR {
  const palette = [...baseIr.palette];
  const palMap = new Map(palette.map((s, i) => [s.stateStr, i]));
  const presence = new Uint8Array(baseIr.presence);
  const paletteIndices = new Uint16Array(baseIr.paletteIndices);

  for (const ov of overrides) {
    const idx = (ov.localPos.y * baseIr.size.z + ov.localPos.z) * baseIr.size.x + ov.localPos.x;
    if (ov.spec === null || ov.spec.blockId === "minecraft:air") {
      presence[idx] = VoxelPresence.AIR;
      paletteIndices[idx] = 0;
    } else {
      let pIdx = palMap.get(ov.spec.stateStr);
      if (pIdx === undefined) {
        pIdx = palette.length;
        palette.push(ov.spec);
        palMap.set(ov.spec.stateStr, pIdx);
      }
      presence[idx] = VoxelPresence.BLOCK;
      paletteIndices[idx] = pIdx;
    }
  }
  return {
    ...baseIr,
    palette,
    presence,
    paletteIndices,
  };
}

test("D1 BlockEntity & POI tables cover MC 1.21.11 variants accurately", () => {
  // 1.21.4–1.21.11 BEs
  for (const be of [
    "minecraft:chest",
    "minecraft:copper_chest",
    "minecraft:waxed_oxidized_copper_chest",
    "minecraft:oak_shelf",
    "minecraft:pale_oak_shelf",
    "minecraft:copper_golem_statue",
    "minecraft:waxed_exposed_copper_golem_statue",
    "minecraft:creaking_heart",
    "minecraft:crafter",
    "minecraft:trial_spawner",
    "minecraft:vault",
    "minecraft:test_block",
    "minecraft:test_instance_block",
    "minecraft:comparator",
    "minecraft:daylight_detector",
    "minecraft:calibrated_sculk_sensor",
    "minecraft:decorated_pot",
    "minecraft:suspicious_sand",
    "minecraft:campfire",
    "minecraft:white_banner",
    "minecraft:creeper_wall_head",
    "minecraft:red_bed",
  ]) {
    assert.equal(isD1BlockEntityBlockId(be), true, `Expected BE: ${be}`);
  }
  // Normal blocks are NOT BEs
  for (const normal of [
    "minecraft:stone_bricks",
    "minecraft:deepslate_tiles",
    "minecraft:oak_stairs",
    "minecraft:sea_lantern",
    "minecraft:bookshelf",
    "minecraft:note_block",
    "minecraft:piston",
    "minecraft:piston_head",
  ]) {
    assert.equal(isD1BlockEntityBlockId(normal), false, `Unexpected BE: ${normal}`);
    assert.equal(isD1PoiBlockId(normal), false, `Unexpected POI: ${normal}`);
  }
  // 1.21.11 POI blocks (including cauldrons, oxidized lightning rods, and test_instance_block)
  for (const poi of [
    "minecraft:cauldron",
    "minecraft:water_cauldron",
    "minecraft:lava_cauldron",
    "minecraft:powder_snow_cauldron",
    "minecraft:lightning_rod",
    "minecraft:exposed_lightning_rod",
    "minecraft:waxed_oxidized_lightning_rod",
    "minecraft:blue_bed",
    "minecraft:barrel",
    "minecraft:lectern",
    "minecraft:composter",
    "minecraft:nether_portal",
    "minecraft:lodestone",
    "minecraft:bell",
    "minecraft:test_instance_block",
  ]) {
    assert.equal(isD1PoiBlockId(poi), true, `Expected POI: ${poi}`);
  }
});

test("D1 surgical single-MCA write-back: untouched chunks (incl. external .mcc) stay byte-identical, ticks pruned, light/Heightmaps cleared, dual-layer verify passes", async () => {
  const tmpDir = makeTempDir("rb_d1_basic_");
  try {
    fs.mkdirSync(path.join(tmpDir, "region"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "entities"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "poi"), { recursive: true });
    // Vanilla MC 1.21.11 creates 0-byte placeholder files in entities/ and poi/ for empty regions!
    fs.writeFileSync(path.join(tmpDir, "entities", "r.0.0.mca"), Buffer.alloc(0));
    fs.writeFileSync(path.join(tmpDir, "poi", "r.0.0.mca"), Buffer.alloc(0));
    fs.mkdirSync(path.join(tmpDir, "voxy"), { recursive: true }); // Must be detected read-only, never touched!
    await writeSyntheticLevelDat(tmpDir, { dataVersion: 4671 });

    const targetChunkNbt = await buildChunkNbt({
      cx: 0,
      cz: 0,
      includeBoundaryLightSections: true,
      blockTicks: [
        { i: "minecraft:stone", p: new NBT.Int32(0), t: new NBT.Int32(5), x: new NBT.Int32(2), y: new NBT.Int32(64), z: new NBT.Int32(2) },
        { i: "minecraft:oak_planks", p: new NBT.Int32(0), t: new NBT.Int32(5), x: new NBT.Int32(3), y: new NBT.Int32(64), z: new NBT.Int32(2) },
      ],
    });
    const untouchedChunkNbt = await buildChunkNbt({ cx: 1, cz: 0 });
    const mcaBuf = packMcaFromSlots([
      { lx: 0, lz: 0, rawNbt: targetChunkNbt, timestamp: 1700000001 },
      { lx: 1, lz: 0, rawNbt: untouchedChunkNbt, timestamp: 1700000002 },
      { lx: 2, lz: 0, externalMcc: true, timestamp: 1700000003 },
    ]);
    const mcaPath = path.join(tmpDir, "region", "r.0.0.mca");
    fs.writeFileSync(mcaPath, mcaBuf);

    const bounds: Bounds3 = { min: { x: 0, y: 64, z: 0 }, max: { x: 5, y: 66, z: 5 } };
    const extracted = await extractWorldWindowToIr(tmpDir, bounds);
    // Modify (2,64,2) stone -> oak_stairs[facing=north] (omitted defaults auto-expanded!) & (0,64,2) stone -> sea_lantern (chunk edge light!)
    const targetIr = cloneIrWithOverrides(extracted.ir, [
      { localPos: { x: 2, y: 0, z: 2 }, spec: makeBlockState("minecraft:oak_stairs", { facing: "north" }) },
      { localPos: { x: 0, y: 0, z: 2 }, spec: makeBlockState("minecraft:sea_lantern") },
    ]);

    const prep = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      dimensionId: "minecraft:overworld",
      worldBounds: bounds,
      baseIr: extracted.ir,
      targetIr,
      baseOffset: { x: 0, y: 0, z: 0 },
      nowEpochSeconds: 1800000000,
    });

    assert.equal(prep.ok, true, !prep.ok ? JSON.stringify(prep.blockers) : "");
    assert.equal(prep.targetRegionFile, "r.0.0.mca");
    assert.equal(prep.netChanges.length, 2);
    assert.equal(prep.modifiedChunkCoords.length, 1);
    assert.equal(prep.originalUntouchedSlotHashes.size, 2); // slot(1,0) + external .mcc slot(2,0)!
    assert.equal(prep.crossChunkLightBoundaryVoxels, 2); // sea_lantern at lx=0 + stone->oak_stairs at lx=2 (lightBlock change near border)
    assert.ok(prep.crossChunkLightNotice);
    assert.equal(prep.staleModLodCaches.length, 1);
    assert.equal(prep.staleModLodCaches[0]!.mod, "voxy");

    // Inspect modified chunk NBT directly before writing
    const outLayout = auditMcaRegionBufferLayout(prep.newMcaBytes);
    assert.equal(outLayout.ok, true);
    assert.equal(outLayout.is4KbAligned, true);
    const modSlot = outLayout.slots.get(0)!;
    assert.equal(modSlot.timestamp, 1800000000);
    // Untouched slot(1,0) and .mcc slot(2,0) keep exact original timestamps & raw payload hashes!
    assert.equal(outLayout.slots.get(1)!.timestamp, 1700000002);
    assert.equal(outLayout.slots.get(2)!.isExternalMcc, true);
    assert.equal(outLayout.slots.get(2)!.timestamp, 1700000003);

    const modPayload = modSlot.rawSectorBytes.subarray(5, 4 + modSlot.payloadLength);
    const decodedMod = await NBT.read(inflateSync(modPayload), { endian: "big", compression: null, bedrockLevel: false });
    const modRoot = decodedMod.data as Record<string, unknown>;
    assert.equal(modRoot.Heightmaps, undefined, "Heightmaps must be deleted for deterministic MC recompute");
    assert.equal((modRoot.isLightOn as NBT.Int8).valueOf(), 0, "isLightOn must be Int8(0)");
    const sections = modRoot.sections as Record<string, unknown>[];
    // Boundary light-only sections Y=-5 and Y=20 preserved (without BlockLight/SkyLight)
    assert.ok(sections.some((s) => (s.Y as NBT.Int8).valueOf() === -5));
    assert.ok(sections.some((s) => (s.Y as NBT.Int8).valueOf() === 20));
    for (const s of sections) {
      assert.equal(s.BlockLight, undefined);
      assert.equal(s.SkyLight, undefined);
    }
    // Tick at modified (2,64,2) pruned; tick at untouched (3,64,2) preserved!
    const ticks = modRoot.block_ticks as Record<string, unknown>[];
    assert.equal(ticks.length, 1);
    assert.equal((ticks[0]!.x as NBT.Int32).valueOf(), 3);

    // Stage to sibling temp file and verify dual-layer BEFORE swapping, then swap & verify live extractor!
    const tmpPath = `${mcaPath}.rb_tmp_test`;
    fs.writeFileSync(tmpPath, prep.newMcaBytes);
    const verifyStaged = await verifyWrittenMcaDualLayer({
      mcaPath: tmpPath,
      worldDir: tmpDir,
      dimensionId: "minecraft:overworld",
      worldBounds: bounds,
      targetRegionCoord: prep.targetRegionCoord,
      expectedChanges: prep.netChanges,
      expectedUntouchedSlotHashes: prep.originalUntouchedSlotHashes,
      verifyLiveWorldExtractor: false,
    });
    assert.equal(verifyStaged.ok, true, verifyStaged.error);
    assert.equal(verifyStaged.untouchedChunkSlotsVerified, 2);
    assert.equal(verifyStaged.modifiedVoxelsVerified, 2);

    fs.renameSync(tmpPath, mcaPath);
    const verifyLive = await verifyWrittenMcaDualLayer({
      mcaPath,
      worldDir: tmpDir,
      dimensionId: "minecraft:overworld",
      worldBounds: bounds,
      targetRegionCoord: prep.targetRegionCoord,
      expectedChanges: prep.netChanges,
      expectedUntouchedSlotHashes: prep.originalUntouchedSlotHashes,
      verifyLiveWorldExtractor: true,
    });
    assert.equal(verifyLive.ok, true, verifyLive.error);
    assert.equal(verifyLive.windowVerifiedViaExtractor, true);
    assert.equal(fs.existsSync(path.join(tmpDir, "voxy")), true, "voxy/ must never be touched or removed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("D1 Gate 2 hard blockers: multi-region, out-of-bounds expansion, CAS drift, BE/POI/mod blocks, live entities/poi/player, bad level.dat/status", async () => {
  const tmpDir = makeTempDir("rb_d1_blockers_");
  try {
    fs.mkdirSync(path.join(tmpDir, "region"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "entities"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "poi"), { recursive: true });
    await writeSyntheticLevelDat(tmpDir, {
      dataVersion: 4671,
      playerPos: [4.5, 65.0, 2.5], // Standing at (4,65,2), feet floor at (4,64,2)
      playerDimension: "minecraft:overworld",
    });

    const chunk00 = await buildChunkNbt({
      cx: 0,
      cz: 0,
      sections: [
        buildSectionNbt(4, "minecraft:air", [
          { lx: 2, ly: 0, lz: 2, block: "minecraft:stone" },
          { lx: 3, ly: 0, lz: 2, block: "minecraft:stone" },
          { lx: 4, ly: 0, lz: 2, block: "minecraft:stone" },
          { lx: 5, ly: 0, lz: 2, block: "minecraft:stone" },
          { lx: 6, ly: 0, lz: 2, block: "minecraft:stone" },
          { lx: 7, ly: 0, lz: 2, block: "minecraft:stone" },
        ]),
      ],
      blockEntities: [{ id: "minecraft:chest", x: new NBT.Int32(6), y: new NBT.Int32(64), z: new NBT.Int32(2) }],
    });
    const chunkIncomplete = await buildChunkNbt({
      cx: 1,
      cz: 0,
      status: "minecraft:biomes",
      sections: [buildSectionNbt(4, "minecraft:stone")],
    });
    fs.writeFileSync(
      path.join(tmpDir, "region", "r.0.0.mca"),
      packMcaFromSlots([
        { lx: 0, lz: 0, rawNbt: chunk00 },
        { lx: 1, lz: 0, rawNbt: chunkIncomplete },
      ]),
    );
    // Add live entity (painting hanging at (5,64,2) facing south -> backs onto (5,64,1))
    const entRaw = await NBT.write(
      new NBT.NBTData(
        {
          DataVersion: new NBT.Int32(4671),
          Position: new Int32Array([0, 0]),
          Entities: [
            {
              id: "minecraft:item_frame",
              block_pos: new Int32Array([5, 64, 3]),
              facing: new NBT.Int8(3), // south (+Z) -> backing wall is (5,64,2)!
            },
          ],
        },
        { endian: "big", compression: null, bedrockLevel: false },
      ),
      { endian: "big", compression: null, bedrockLevel: false },
    );
    fs.writeFileSync(
      path.join(tmpDir, "entities", "r.0.0.mca"),
      packMcaFromSlots([{ lx: 0, lz: 0, rawNbt: new Uint8Array(entRaw) }]),
    );
    // Add live POI record at (7,64,2)
    const poiRaw = await NBT.write(
      new NBT.NBTData(
        {
          DataVersion: new NBT.Int32(4671),
          Sections: {
            "4": {
              Valid: new NBT.Int8(1),
              Records: [{ pos: new Int32Array([7, 64, 2]), type: "minecraft:home", free_tickets: new NBT.Int32(1) }],
            },
          },
        },
        { endian: "big", compression: null, bedrockLevel: false },
      ),
      { endian: "big", compression: null, bedrockLevel: false },
    );
    fs.writeFileSync(
      path.join(tmpDir, "poi", "r.0.0.mca"),
      packMcaFromSlots([{ lx: 0, lz: 0, rawNbt: new Uint8Array(poiRaw) }]),
    );

    const bounds: Bounds3 = { min: { x: 0, y: 64, z: 0 }, max: { x: 8, y: 65, z: 4 } };
    const extracted = await extractWorldWindowToIr(tmpDir, bounds);

    // 1. Out-of-bounds expansion (non-zero baseOffset placing block outside extracted bounds)
    const expandedIr: CanonicalVoxelIR = {
      ...extracted.ir,
      size: { x: extracted.ir.size.x + 2, y: extracted.ir.size.y, z: extracted.ir.size.z },
      presence: new Uint8Array((extracted.ir.size.x + 2) * extracted.ir.size.y * extracted.ir.size.z).fill(VoxelPresence.AIR),
      paletteIndices: new Uint16Array((extracted.ir.size.x + 2) * extracted.ir.size.y * extracted.ir.size.z),
      palette: [makeBlockState("minecraft:air"), makeBlockState("minecraft:stone")],
    };
    (expandedIr.presence as Uint8Array)[0] = VoxelPresence.BLOCK;
    (expandedIr.paletteIndices as Uint16Array)[0] = 1;
    const oob = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: bounds,
      baseIr: extracted.ir,
      targetIr: expandedIr,
      baseOffset: { x: 1, y: 0, z: 0 }, // local (0,0,0) -> world (-1,64,0) outside bounds.min.x=0!
    });
    assert.equal(oob.ok, false);
    assert.ok(oob.blockers.some((b) => b.code === "WRITEBACK_OUTSIDE_EXTRACTED_BOUNDS"));

    // 2. Multi-region rejection (window straddling x=-1 in r.-1.0 and x=0 in r.0.0)
    const straddleBounds: Bounds3 = { min: { x: -1, y: 64, z: 0 }, max: { x: 1, y: 64, z: 0 } };
    const smallBase: CanonicalVoxelIR = {
      ...extracted.ir,
      size: { x: 3, y: 1, z: 1 },
      presence: new Uint8Array([VoxelPresence.BLOCK, VoxelPresence.AIR, VoxelPresence.BLOCK]),
      paletteIndices: new Uint16Array([1, 0, 1]),
      palette: [makeBlockState("minecraft:air"), makeBlockState("minecraft:stone")],
    };
    const smallTarget = cloneIrWithOverrides(smallBase, [
      { localPos: { x: 0, y: 0, z: 0 }, spec: makeBlockState("minecraft:deepslate") },
      { localPos: { x: 2, y: 0, z: 0 }, spec: makeBlockState("minecraft:deepslate") },
    ]);
    const multiReg = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: straddleBounds,
      baseIr: smallBase,
      targetIr: smallTarget,
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(multiReg.ok, false);
    assert.ok(multiReg.blockers.some((b) => b.code === "MULTI_REGION_WRITEBACK_UNSUPPORTED_IN_D1"));

    // 3. BE + POI + Non-vanilla rejection
    const badBlocksTarget = cloneIrWithOverrides(extracted.ir, [
      { localPos: { x: 2, y: 0, z: 2 }, spec: makeBlockState("minecraft:exposed_copper_chest") },
      { localPos: { x: 3, y: 0, z: 2 }, spec: makeBlockState("minecraft:water_cauldron") },
      { localPos: { x: 4, y: 0, z: 2 }, spec: makeBlockState("bedrockstuff:glow_obsidian") },
    ]);
    const badBlocksRes = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: bounds,
      baseIr: extracted.ir,
      targetIr: badBlocksTarget,
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(badBlocksRes.ok, false);
    assert.ok(badBlocksRes.blockers.some((b) => b.code === "BLOCK_ENTITY_MUTATION_UNSUPPORTED_IN_D1"));
    assert.ok(badBlocksRes.blockers.some((b) => b.code === "POI_MUTATION_UNSUPPORTED_IN_D1"));
    assert.ok(badBlocksRes.blockers.some((b) => b.code === "NON_VANILLA_BLOCK_UNSUPPORTED_IN_D1"));

    // 4. Logged-out player position conflict at (4,64,2)
    const playerHit = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: bounds,
      baseIr: extracted.ir,
      targetIr: cloneIrWithOverrides(extracted.ir, [
        { localPos: { x: 4, y: 0, z: 2 }, spec: makeBlockState("minecraft:deepslate") },
      ]),
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(playerHit.ok, false);
    assert.ok(playerHit.blockers.some((b) => b.code === "LIVE_PLAYER_POSITION_CONFLICT"));

    // 5. Live item_frame backing wall conflict at (5,64,2)
    const entHit = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: bounds,
      baseIr: extracted.ir,
      targetIr: cloneIrWithOverrides(extracted.ir, [
        { localPos: { x: 5, y: 0, z: 2 }, spec: makeBlockState("minecraft:deepslate") },
      ]),
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(entHit.ok, false);
    assert.ok(entHit.blockers.some((b) => b.code === "LIVE_ENTITY_CONFLICT"));

    // 6. Live block_entity coordinate conflict at (6,64,2)
    const beHit = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: bounds,
      baseIr: extracted.ir,
      targetIr: cloneIrWithOverrides(extracted.ir, [
        { localPos: { x: 6, y: 0, z: 2 }, spec: makeBlockState("minecraft:deepslate") },
      ]),
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(beHit.ok, false);
    assert.ok(beHit.blockers.some((b) => b.code === "LIVE_BLOCK_ENTITY_CONFLICT"));

    // 7. Live POI record conflict at (7,64,2)
    const poiHit = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: bounds,
      baseIr: extracted.ir,
      targetIr: cloneIrWithOverrides(extracted.ir, [
        { localPos: { x: 7, y: 0, z: 2 }, spec: makeBlockState("minecraft:deepslate") },
      ]),
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(poiHit.ok, false);
    assert.ok(poiHit.blockers.some((b) => b.code === "LIVE_POI_RECORD_CONFLICT"));

    // 8. Live world CAS drift detection (player changed (2,64,2) to dirt in-game!)
    const driftedBase = cloneIrWithOverrides(extracted.ir, [
      { localPos: { x: 2, y: 0, z: 2 }, spec: makeBlockState("minecraft:dirt") },
    ]);
    const driftRes = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: bounds,
      baseIr: driftedBase,
      targetIr: cloneIrWithOverrides(driftedBase, [
        { localPos: { x: 2, y: 0, z: 2 }, spec: makeBlockState("minecraft:deepslate") },
      ]),
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(driftRes.ok, false);
    assert.ok(driftRes.blockers.some((b) => b.code === "LIVE_WORLD_DRIFT_DETECTED"));

    // 9. Missing / wrong-version level.dat hard rejection
    await writeSyntheticLevelDat(tmpDir, { dataVersion: 4903 });
    const badDv = await readStrictWorldLevelDatForD1(tmpDir);
    assert.equal(badDv.ok, false);
    assert.equal(badDv.code, "LEVEL_DAT_VERSION_MISMATCH");
    fs.rmSync(path.join(tmpDir, "level.dat"));
    const missingLvl = await readStrictWorldLevelDatForD1(tmpDir);
    assert.equal(missingLvl.ok, false);
    assert.equal(missingLvl.code, "LEVEL_DAT_MISSING");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("D1 real-world 890 Jump isolated copy surgical write-back + dual-layer verification", async (t) => {
  const realWorld = path.resolve(process.cwd(), "temp", "存档或建筑", "890 Jump");
  const realMca = path.join(realWorld, "region", "r.0.0.mca");
  const realLevel = path.join(realWorld, "level.dat");
  if (!fs.existsSync(realMca) || !fs.existsSync(realLevel)) {
    t.skip("temp/存档或建筑/890 Jump fixture not present");
    return;
  }

  const tmpDir = makeTempDir("rb_d1_890jump_");
  try {
    fs.mkdirSync(path.join(tmpDir, "region"), { recursive: true });
    fs.copyFileSync(realLevel, path.join(tmpDir, "level.dat"));
    fs.copyFileSync(realMca, path.join(tmpDir, "region", "r.0.0.mca"));

    // Pick a tiny 4x4x4 air/solid window inside chunk (0,0) of 890 Jump r.0.0.mca (1024 full chunks!)
    const bounds: Bounds3 = { min: { x: 2, y: 120, z: 2 }, max: { x: 5, y: 123, z: 5 } };
    const extracted = await extractWorldWindowToIr(tmpDir, bounds);
    assert.equal(extracted.incompleteChunkCount, 0);
    assert.equal(extracted.corruptChunkCount, 0);

    const targetIr = cloneIrWithOverrides(extracted.ir, [
      { localPos: { x: 0, y: 0, z: 0 }, spec: makeBlockState("minecraft:polished_deepslate") },
      { localPos: { x: 1, y: 0, z: 0 }, spec: makeBlockState("minecraft:sea_lantern") },
    ]);

    const prep = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      dimensionId: "minecraft:overworld",
      worldBounds: bounds,
      baseIr: extracted.ir,
      targetIr,
      baseOffset: { x: 0, y: 0, z: 0 },
      snapshot: loadMc12111Snapshot(),
    });
    assert.equal(prep.ok, true, !prep.ok ? JSON.stringify(prep.blockers) : "");
    assert.equal(prep.originalUntouchedSlotHashes.size, 1023, "All 1023 untouched chunks in r.0.0.mca must be hashed");

    fs.writeFileSync(path.join(tmpDir, "region", "r.0.0.mca"), prep.newMcaBytes);
    const verified = await verifyWrittenMcaDualLayer({
      mcaPath: path.join(tmpDir, "region", "r.0.0.mca"),
      worldDir: tmpDir,
      dimensionId: "minecraft:overworld",
      worldBounds: bounds,
      targetRegionCoord: prep.targetRegionCoord,
      expectedChanges: prep.netChanges,
      expectedUntouchedSlotHashes: prep.originalUntouchedSlotHashes,
      verifyLiveWorldExtractor: true,
    });
    assert.equal(verified.ok, true, verified.error);
    assert.equal(verified.untouchedChunkSlotsVerified, 1023);
    assert.equal(verified.modifiedVoxelsVerified, 2);
    assert.equal(verified.windowVerifiedViaExtractor, true);
    assert.deepEqual(detectStaleModLodCaches(tmpDir), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("D1 polish: window-wide drift catches untouched neighbor edits inside worldBounds while allowing outside-window gameplay + <0.3ms chunk-timestamp freshness filters remote chunk noise", async () => {
  const tmpDir = makeTempDir("rb_d1_window_drift_");
  try {
    fs.mkdirSync(path.join(tmpDir, "region"), { recursive: true });
    await writeSyntheticLevelDat(tmpDir, { dataVersion: 4671 });

    const chunk00 = await buildChunkNbt({
      cx: 0,
      cz: 0,
      sections: [
        buildSectionNbt(4, "minecraft:air", [
          { lx: 2, ly: 0, lz: 2, block: "minecraft:stone" }, // inside window [0..5]
          { lx: 12, ly: 0, lz: 12, block: "minecraft:stone" }, // outside window [0..5], same chunk!
        ]),
      ],
    });
    const chunk10 = await buildChunkNbt({
      cx: 1,
      cz: 0,
      sections: [buildSectionNbt(4, "minecraft:stone")],
    });
    const mcaPath = path.join(tmpDir, "region", "r.0.0.mca");
    fs.writeFileSync(
      mcaPath,
      packMcaFromSlots([
        { lx: 0, lz: 0, rawNbt: chunk00, timestamp: 1700000010 },
        { lx: 1, lz: 0, rawNbt: chunk10, timestamp: 1700000020 },
      ]),
    );

    const bounds: Bounds3 = { min: { x: 0, y: 64, z: 0 }, max: { x: 5, y: 65, z: 5 } };
    const extracted = await extractWorldWindowToIr(tmpDir, bounds);
    const stamp = captureWorldWindowStamp(tmpDir, "minecraft:overworld", bounds);
    assert.equal(stamp.length, 1);
    assert.equal(checkWorldWindowFreshness(tmpDir, "minecraft:overworld", stamp).status, "fresh");

    // 1. Gameplay in ANOTHER chunk (1,0) of the SAME `.mca` (timestamp bumped) -> STILL `fresh` (zero false alarms!)
    const buf1 = fs.readFileSync(mcaPath);
    buf1.writeUInt32BE(1700000099, 4096 + 1 * 4); // slot (1,0) only
    fs.writeFileSync(mcaPath, buf1);
    // Bump mtime explicitly to bypass fast stat cache and exercise 4KB header scan
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(mcaPath, future, future);
    const freshRemote = checkWorldWindowFreshness(tmpDir, "minecraft:overworld", stamp);
    assert.equal(freshRemote.status, "fresh", "Edits in remote chunk (1,0) must NOT trigger stale banner!");

    // 2. Gameplay OUTSIDE `worldBounds` at (12,64,12) inside chunk (0,0) -> D1 write-back inside [0..5] STILL PASSES!
    const chunk00OutsidePlay = await buildChunkNbt({
      cx: 0,
      cz: 0,
      sections: [
        buildSectionNbt(4, "minecraft:air", [
          { lx: 2, ly: 0, lz: 2, block: "minecraft:stone" },
          { lx: 12, ly: 0, lz: 12, block: "minecraft:deepslate" }, // player built outside window!
        ]),
      ],
    });
    fs.writeFileSync(
      mcaPath,
      packMcaFromSlots([
        { lx: 0, lz: 0, rawNbt: chunk00OutsidePlay, timestamp: 1700000150 },
        { lx: 1, lz: 0, rawNbt: chunk10, timestamp: 1700000099 },
      ]),
    );
    const future2 = new Date(Date.now() + 10000);
    fs.utimesSync(mcaPath, future2, future2);
    // Freshness probe detects chunk (0,0) timestamp moved!
    const staleInWindowChunk = checkWorldWindowFreshness(tmpDir, "minecraft:overworld", stamp);
    assert.equal(staleInWindowChunk.status, "changed");
    assert.equal(staleInWindowChunk.changedChunks.length, 1);
    assert.equal(staleInWindowChunk.changedChunks[0]!.cx, 0);

    // D1 write-back editing (2,64,2) STILL succeeds because nothing inside `worldBounds [0..5]` changed!
    const targetIr = cloneIrWithOverrides(extracted.ir, [
      { localPos: { x: 2, y: 0, z: 2 }, spec: makeBlockState("minecraft:polished_deepslate") },
    ]);
    const prepOutsideOk = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      dimensionId: "minecraft:overworld",
      worldBounds: bounds,
      baseIr: extracted.ir,
      targetIr,
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(prepOutsideOk.ok, true, !prepOutsideOk.ok ? JSON.stringify(prepOutsideOk.blockers) : "");

    // 3. Player places a stone_button at untouched neighbor (3,64,2) INSIDE `worldBounds` -> MUST BLOCK!
    const chunk00NeighborButton = await buildChunkNbt({
      cx: 0,
      cz: 0,
      sections: [
        buildSectionNbt(4, "minecraft:air", [
          { lx: 2, ly: 0, lz: 2, block: "minecraft:stone" }, // unchanged target wall
          { lx: 3, ly: 0, lz: 2, block: "minecraft:stone_button", props: { face: "wall", facing: "east", powered: "false" } },
        ]),
      ],
    });
    fs.writeFileSync(
      mcaPath,
      packMcaFromSlots([
        { lx: 0, lz: 0, rawNbt: chunk00NeighborButton, timestamp: 1700000200 },
        { lx: 1, lz: 0, rawNbt: chunk10, timestamp: 1700000099 },
      ]),
    );
    const prepNeighborBlocked = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      dimensionId: "minecraft:overworld",
      worldBounds: bounds,
      baseIr: extracted.ir,
      targetIr,
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(prepNeighborBlocked.ok, false);
    assert.ok(prepNeighborBlocked.blockers.some((b) => b.code === "LIVE_WORLD_DRIFT_DETECTED"));
    assert.match(prepNeighborBlocked.blockers[0]!.humanLabel, /窗口内|按钮/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P0-01 regression: junction/symlink escape, hardlinked .mca, Windows MAX_PATH (260) sibling check, and non-4KB trailing garbage rejected", async () => {
  const tmpRoot = makeTempDir("rb_d1_p001_");
  try {
    const worldA = path.join(tmpRoot, "worldA");
    const worldB = path.join(tmpRoot, "worldB");
    fs.mkdirSync(path.join(worldB, "region"), { recursive: true });
    fs.mkdirSync(path.join(worldB, "entities"), { recursive: true });
    fs.mkdirSync(worldA, { recursive: true });
    await writeSyntheticLevelDat(worldA, { dataVersion: 4671 });
    await writeSyntheticLevelDat(worldB, { dataVersion: 4671 });

    const chunkNbt = await buildChunkNbt({ cx: 0, cz: 0 });
    const mcaBytes = packMcaFromSlots([{ lx: 0, lz: 0, rawNbt: chunkNbt }]);
    fs.writeFileSync(path.join(worldB, "region", "r.0.0.mca"), mcaBytes);

    // 1. Directory junction/symlink redirecting worldA/region -> worldB/region MUST be rejected!
    fs.symlinkSync(
      path.join(worldB, "region"),
      path.join(worldA, "region"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const jCheck = resolveRealWorldPathsChecked(worldA, "minecraft:overworld", "r.0.0.mca");
    assert.equal(jCheck.ok, false);
    assert.equal(jCheck.code, "WORLD_PATH_SYMLINK_ESCAPE");

    const bounds: Bounds3 = { min: { x: 0, y: 64, z: 0 }, max: { x: 4, y: 65, z: 4 } };
    const extB = await extractWorldWindowToIr(worldB, bounds);
    const targetB = cloneIrWithOverrides(extB.ir, [
      { localPos: { x: 2, y: 0, z: 2 }, spec: makeBlockState("minecraft:deepslate") },
    ]);
    const prepJunction = await prepareSingleRegionWriteBack({
      worldDir: worldA,
      dimensionId: "minecraft:overworld",
      worldBounds: bounds,
      baseIr: extB.ir,
      targetIr: targetB,
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(prepJunction.ok, false);
    assert.ok(prepJunction.blockers.some((b) => b.code === "WORLD_PATH_SYMLINK_ESCAPE"));

    // 2. Junction on entities/ also rejected!
    const worldEntJ = path.join(tmpRoot, "worldEntJ");
    fs.mkdirSync(path.join(worldEntJ, "region"), { recursive: true });
    await writeSyntheticLevelDat(worldEntJ, { dataVersion: 4671 });
    fs.writeFileSync(path.join(worldEntJ, "region", "r.0.0.mca"), mcaBytes);
    fs.symlinkSync(
      path.join(worldB, "entities"),
      path.join(worldEntJ, "entities"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const entJCheck = resolveRealWorldPathsChecked(worldEntJ, "minecraft:overworld");
    assert.equal(entJCheck.ok, false);
    assert.equal(entJCheck.code, "WORLD_PATH_SYMLINK_ESCAPE");

    // 3. Hardlinked target .mca (nlink === 2) rejected!
    const worldHL = path.join(tmpRoot, "worldHL");
    fs.mkdirSync(path.join(worldHL, "region"), { recursive: true });
    await writeSyntheticLevelDat(worldHL, { dataVersion: 4671 });
    const hlTarget = path.join(worldHL, "region", "r.0.0.mca");
    fs.writeFileSync(hlTarget, mcaBytes);
    fs.linkSync(hlTarget, path.join(tmpRoot, "hardlink_copy.mca"));
    const hlCheck = resolveRealWorldPathsChecked(worldHL, "minecraft:overworld", "r.0.0.mca");
    assert.equal(hlCheck.ok, false);
    assert.equal(hlCheck.code, "HARDLINKED_REGION_FILE_REJECTED");
    const prepHL = await prepareSingleRegionWriteBack({
      worldDir: worldHL,
      dimensionId: "minecraft:overworld",
      worldBounds: bounds,
      baseIr: extB.ir,
      targetIr: targetB,
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(prepHL.ok, false);
    assert.ok(prepHL.blockers.some((b) => b.code === "HARDLINKED_REGION_FILE_REJECTED"));

    // 4. Non-4KB-aligned trailing garbage (+9 bytes) rejected by BOTH auditMcaRegionBufferLayout & prepareSingleRegionWriteBack!
    const unalignedBytes = Buffer.concat([mcaBytes, Buffer.from("123456789")]);
    const unalignedAudit = auditMcaRegionBufferLayout(unalignedBytes);
    assert.equal(unalignedAudit.ok, false);
    assert.equal(unalignedAudit.code, "CORRUPT_MCA_UNALIGNED_TRAILING_BYTES");
    const worldUnaligned = path.join(tmpRoot, "worldUnaligned");
    fs.mkdirSync(path.join(worldUnaligned, "region"), { recursive: true });
    await writeSyntheticLevelDat(worldUnaligned, { dataVersion: 4671 });
    fs.writeFileSync(path.join(worldUnaligned, "region", "r.0.0.mca"), unalignedBytes);
    const prepUnaligned = await prepareSingleRegionWriteBack({
      worldDir: worldUnaligned,
      dimensionId: "minecraft:overworld",
      worldBounds: bounds,
      baseIr: extB.ir,
      targetIr: targetB,
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(prepUnaligned.ok, false);
    assert.ok(prepUnaligned.blockers.some((b) => b.code === "CORRUPT_MCA_UNALIGNED_TRAILING_BYTES"));

    // 5. Windows MAX_PATH (260) sibling suffix check: target path ~225 chars (<= 240, but +48 >= 260!) MUST reject!
    if (process.platform === "win32") {
      let deepDir = path.join(tmpRoot, "longpath");
      while (path.join(deepDir, "region", "r.0.0.mca").length < 222) {
        deepDir = path.join(deepDir, "segment_1234567890");
      }
      const deepMca = path.join(deepDir, "region", "r.0.0.mca");
      assert.ok(deepMca.length >= 220 && deepMca.length <= 240, `Expected 220..240 length, got ${deepMca.length}`);
      fs.mkdirSync(path.join(deepDir, "region"), { recursive: true });
      await writeSyntheticLevelDat(deepDir, { dataVersion: 4671 });
      fs.writeFileSync(deepMca, mcaBytes);
      const prepLong = await prepareSingleRegionWriteBack({
        worldDir: deepDir,
        dimensionId: "minecraft:overworld",
        worldBounds: bounds,
        baseIr: extB.ir,
        targetIr: targetB,
        baseOffset: { x: 0, y: 0, z: 0 },
      });
      assert.equal(prepLong.ok, false);
      assert.ok(prepLong.blockers.some((b) => b.code === "WINDOWS_PATH_TOO_LONG"));
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("P0-07 regression: corrupt sections (empty palette, duplicate Y, missing Name, single-entry with data, 257-long data) NEVER silently converted to all-air", async () => {
  const tmpDir = makeTempDir("rb_d1_p007_");
  try {
    fs.mkdirSync(path.join(tmpDir, "region"), { recursive: true });
    await writeSyntheticLevelDat(tmpDir, { dataVersion: 4671 });
    const bounds: Bounds3 = { min: { x: 0, y: 64, z: 0 }, max: { x: 4, y: 65, z: 4 } };

    // Build clean baseline IR first
    const cleanChunk = await buildChunkNbt({ cx: 0, cz: 0 });
    const mcaPath = path.join(tmpDir, "region", "r.0.0.mca");
    fs.writeFileSync(mcaPath, packMcaFromSlots([{ lx: 0, lz: 0, rawNbt: cleanChunk }]));
    const cleanExt = await extractWorldWindowToIr(tmpDir, bounds);
    const targetIr = cloneIrWithOverrides(cleanExt.ir, [
      { localPos: { x: 2, y: 0, z: 2 }, spec: makeBlockState("minecraft:bricks") },
    ]);

    const cases: Array<{ readonly name: string; readonly sections: Record<string, unknown>[] }> = [
      {
        name: "empty palette with non-empty data",
        sections: [
          buildSectionNbt(3, "minecraft:stone"),
          {
            Y: new NBT.Int8(4),
            biomes: { palette: ["minecraft:plains"] },
            block_states: { palette: [], data: new BigInt64Array(256) },
          },
        ],
      },
      {
        name: "empty palette without data",
        sections: [
          buildSectionNbt(3, "minecraft:stone"),
          {
            Y: new NBT.Int8(4),
            biomes: { palette: ["minecraft:plains"] },
            block_states: { palette: [] },
          },
        ],
      },
      {
        name: "duplicate section Y=4",
        sections: [
          buildSectionNbt(3, "minecraft:stone"),
          buildSectionNbt(4, "minecraft:air", [{ lx: 2, ly: 0, lz: 2, block: "minecraft:stone" }]),
          buildSectionNbt(4, "minecraft:air", [{ lx: 2, ly: 0, lz: 2, block: "minecraft:stone" }]),
        ],
      },
      {
        name: "palette entry missing string Name",
        sections: [
          buildSectionNbt(3, "minecraft:stone"),
          {
            Y: new NBT.Int8(4),
            biomes: { palette: ["minecraft:plains"] },
            block_states: { palette: [{ Properties: {} }] },
          },
        ],
      },
      {
        name: "single-entry palette with extraneous data array",
        sections: [
          buildSectionNbt(3, "minecraft:stone"),
          {
            Y: new NBT.Int8(4),
            biomes: { palette: ["minecraft:plains"] },
            block_states: {
              palette: [{ Name: "minecraft:air" }],
              data: new BigInt64Array(256),
            },
          },
        ],
      },
      {
        name: "2-entry palette with 257 longs instead of exact 256",
        sections: [
          buildSectionNbt(3, "minecraft:stone"),
          {
            Y: new NBT.Int8(4),
            biomes: { palette: ["minecraft:plains"] },
            block_states: {
              palette: [{ Name: "minecraft:air" }, { Name: "minecraft:stone" }],
              data: new BigInt64Array(257),
            },
          },
        ],
      },
      {
        name: "2-entry palette with truncated 255 longs",
        sections: [
          buildSectionNbt(3, "minecraft:stone"),
          {
            Y: new NBT.Int8(4),
            biomes: { palette: ["minecraft:plains"] },
            block_states: {
              palette: [{ Name: "minecraft:air" }, { Name: "minecraft:stone" }],
              data: new BigInt64Array(255),
            },
          },
        ],
      },
    ];

    for (const c of cases) {
      const corruptChunk = await buildChunkNbt({ cx: 0, cz: 0, sections: c.sections });
      fs.writeFileSync(mcaPath, packMcaFromSlots([{ lx: 0, lz: 0, rawNbt: corruptChunk }]));

      const extCorrupt = await extractWorldWindowToIr(tmpDir, bounds);
      assert.equal(extCorrupt.corruptChunkCount, 1, `Reader must flag corrupt chunk for: ${c.name}`);
      assert.equal(
        extCorrupt.ir.presence[0],
        VoxelPresence.UNSET,
        `Reader must leave corrupt section UNSET (never AIR) for: ${c.name}`,
      );

      const prepCorrupt = await prepareSingleRegionWriteBack({
        worldDir: tmpDir,
        dimensionId: "minecraft:overworld",
        worldBounds: bounds,
        baseIr: cleanExt.ir,
        targetIr,
        baseOffset: { x: 0, y: 0, z: 0 },
      });
      assert.equal(prepCorrupt.ok, false, `Writer must reject corrupt section for: ${c.name}`);
      assert.ok(
        prepCorrupt.blockers.some((b) => b.code === "CORRUPT_SECTION_BLOCK_STATES"),
        `Expected CORRUPT_SECTION_BLOCK_STATES for ${c.name}, got ${JSON.stringify(prepCorrupt.blockers)}`,
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P0-08 regression: player/minecart/armor_stand/boat AABB + Passengers, painting 4-way facing=0 south, out-of-box wall button/rail/lantern support, and auditLiveWorldSafetyForRollback", async () => {
  const tmpDir = makeTempDir("rb_d1_p008_");
  try {
    fs.mkdirSync(path.join(tmpDir, "region"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "entities"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "poi"), { recursive: true });
    await writeSyntheticLevelDat(tmpDir, { dataVersion: 4671 });

    // Build chunk with oak_planks wall at Z=2..6, stone floor at Y=64, air at Y=65..67
    const baseChunkNbt = await buildChunkNbt({
      cx: 0,
      cz: 0,
      sections: [
        buildSectionNbt(3, "minecraft:stone"),
        buildSectionNbt(4, "minecraft:air", [
          { lx: 2, ly: 1, lz: 4, block: "minecraft:oak_planks" }, // (2,65,4)
          { lx: 4, ly: 1, lz: 2, block: "minecraft:oak_planks" }, // (4,65,2) north face of bounds Z=2
          { lx: 5, ly: 1, lz: 3, block: "minecraft:oak_planks" }, // (5,65,3) east wall
          { lx: 4, ly: 0, lz: 3, block: "minecraft:stone" }, // (4,64,3) bottom face
          { lx: 4, ly: 1, lz: 3, block: "minecraft:air" },
          { lx: 4, ly: 2, lz: 3, block: "minecraft:stone" }, // (4,66,3) top face
        ]),
      ],
    });
    const mcaPath = path.join(tmpDir, "region", "r.0.0.mca");
    fs.writeFileSync(mcaPath, packMcaFromSlots([{ lx: 0, lz: 0, rawNbt: baseChunkNbt }]));

    const bounds: Bounds3 = { min: { x: 1, y: 64, z: 2 }, max: { x: 7, y: 67, z: 7 } };
    const ext = await extractWorldWindowToIr(tmpDir, bounds);
    const writeEntities = async (entities: Record<string, unknown>[]): Promise<void> => {
      const raw = await NBT.write(
        new NBT.NBTData(
          { DataVersion: new NBT.Int32(4671), Position: new Int32Array([0, 0]), Entities: entities },
          { endian: "big", compression: null, bedrockLevel: false },
        ),
        { endian: "big", compression: null, bedrockLevel: false },
      );
      fs.writeFileSync(
        path.join(tmpDir, "entities", "r.0.0.mca"),
        packMcaFromSlots([{ lx: 0, lz: 0, rawNbt: new Uint8Array(raw) }]),
      );
    };

    // 1. Player edge AABB: Pos=[4.9, 65.0, 4.5] overlaps X=5 (4.9+0.30=5.20 -> floor=5)!
    await writeSyntheticLevelDat(tmpDir, { dataVersion: 4671, playerPos: [4.9, 65.0, 4.5] });
    const editAt5_65_4 = cloneIrWithOverrides(ext.ir, [
      { localPos: { x: 5 - bounds.min.x, y: 65 - bounds.min.y, z: 4 - bounds.min.z }, spec: makeBlockState("minecraft:bricks") },
    ]);
    const pEdge = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: bounds,
      baseIr: ext.ir,
      targetIr: editAt5_65_4,
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(pEdge.ok, false);
    assert.ok(pEdge.blockers.some((b) => b.code === "LIVE_PLAYER_POSITION_CONFLICT"));

    // 2. Player half-slab height AABB: Pos=[4.5, 64.5, 4.5] reaches Y=66 (64.5+1.80-1e-6=66.299 -> floor=66)!
    await writeSyntheticLevelDat(tmpDir, { dataVersion: 4671, playerPos: [4.5, 64.5, 4.5] });
    const editAt4_66_4 = cloneIrWithOverrides(ext.ir, [
      { localPos: { x: 4 - bounds.min.x, y: 66 - bounds.min.y, z: 4 - bounds.min.z }, spec: makeBlockState("minecraft:bricks") },
    ]);
    const pHead3 = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: bounds,
      baseIr: ext.ir,
      targetIr: editAt4_66_4,
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(pHead3.ok, false);
    assert.ok(pHead3.blockers.some((b) => b.code === "LIVE_PLAYER_POSITION_CONFLICT"));

    // Clear player from level.dat for entity tests
    await writeSyntheticLevelDat(tmpDir, { dataVersion: 4671 });

    // 3. Minecart at X=4.92 (0.98w -> hw=0.49 -> 5.41 -> X=5)
    await writeEntities([{ id: "minecraft:minecart", Pos: [4.92, 65.0, 4.5] }]);
    const mcRes = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: bounds,
      baseIr: ext.ir,
      targetIr: editAt5_65_4,
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(mcRes.ok, false);
    assert.ok(mcRes.blockers.some((b) => b.code === "LIVE_ENTITY_CONFLICT"));

    // 4. Armor stand at X=4.92 (0.50w -> hw=0.25 -> 5.17 -> X=5)
    await writeEntities([{ id: "minecraft:armor_stand", Pos: [4.92, 65.0, 4.5] }]);
    const asRes = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: bounds,
      baseIr: ext.ir,
      targetIr: editAt5_65_4,
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(asRes.ok, false);
    assert.ok(asRes.blockers.some((b) => b.code === "LIVE_ENTITY_CONFLICT"));

    // 5. Boat at X=4.5 (1.375w -> hw=0.6875 -> 5.1875 -> X=5)
    await writeEntities([{ id: "minecraft:oak_boat", Pos: [4.5, 65.0, 4.5] }]);
    const boatRes = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: bounds,
      baseIr: ext.ir,
      targetIr: editAt5_65_4,
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(boatRes.ok, false);
    assert.ok(boatRes.blockers.some((b) => b.code === "LIVE_ENTITY_CONFLICT"));

    // 6. Recursive Passengers: minecart at (4.5, 65.0, 4.5) carrying villager at (4.5, 65.5, 4.5) -> reaches Y=67!
    await writeEntities([
      {
        id: "minecraft:minecart",
        Pos: [4.5, 65.0, 4.5],
        Passengers: [{ id: "minecraft:villager", Pos: [4.5, 65.5, 4.5] }],
      },
    ]);
    const editAt4_67_4 = cloneIrWithOverrides(ext.ir, [
      { localPos: { x: 4 - bounds.min.x, y: 67 - bounds.min.y, z: 4 - bounds.min.z }, spec: makeBlockState("minecraft:bricks") },
    ]);
    const passRes = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: bounds,
      baseIr: ext.ir,
      targetIr: editAt4_67_4,
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(passRes.ok, false);
    assert.ok(passRes.blockers.some((b) => b.code === "LIVE_ENTITY_CONFLICT"));

    // 7. Painting 4-way facing: facing=0 is south (+Z) -> backing wall is (4,65,2)!
    await writeEntities([
      {
        id: "minecraft:painting",
        block_pos: new Int32Array([4, 65, 3]),
        facing: new NBT.Int8(0), // south (+Z)
      },
    ]);
    const demolish4_65_2 = cloneIrWithOverrides(ext.ir, [
      { localPos: { x: 4 - bounds.min.x, y: 65 - bounds.min.y, z: 2 - bounds.min.z }, spec: null },
    ]);
    const paintSouthRes = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: bounds,
      baseIr: ext.ir,
      targetIr: demolish4_65_2,
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(paintSouthRes.ok, false);
    assert.ok(paintSouthRes.blockers.some((b) => b.code === "LIVE_ENTITY_CONFLICT"));

    // Painting facing=1 is west (-X) -> backing wall is (5,65,3)!
    await writeEntities([
      {
        id: "minecraft:painting",
        block_pos: new Int32Array([4, 65, 3]),
        facing: new NBT.Int8(1), // west (-X)
      },
    ]);
    const demolish5_65_3 = cloneIrWithOverrides(ext.ir, [
      { localPos: { x: 5 - bounds.min.x, y: 65 - bounds.min.y, z: 3 - bounds.min.z }, spec: null },
    ]);
    const paintWestRes = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: bounds,
      baseIr: ext.ir,
      targetIr: demolish5_65_3,
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(paintWestRes.ok, false);
    assert.ok(paintWestRes.blockers.some((b) => b.code === "LIVE_ENTITY_CONFLICT"));

    // Clear entities for out-of-box support & rollback tests
    fs.writeFileSync(path.join(tmpDir, "entities", "r.0.0.mca"), Buffer.alloc(0));

    // 8. Out-of-box immediate neighbor support: wall button at (4,65,1) facing north attached to (4,65,2),
    //    floor rail above top face at (4,68,3), hanging lantern below bottom face at (4,63,3)!
    const withOobBlocks = await buildChunkNbt({
      cx: 0,
      cz: 0,
      sections: [
        buildSectionNbt(3, "minecraft:stone", [
          { lx: 4, ly: 15, lz: 3, block: "minecraft:lantern", props: { hanging: "true", waterlogged: "false" } }, // (4,63,3)
        ]),
        buildSectionNbt(4, "minecraft:air", [
          { lx: 2, ly: 1, lz: 4, block: "minecraft:oak_planks" },
          { lx: 4, ly: 1, lz: 2, block: "minecraft:oak_planks" },
          { lx: 5, ly: 1, lz: 3, block: "minecraft:oak_planks" },
          { lx: 4, ly: 0, lz: 3, block: "minecraft:stone" },
          { lx: 4, ly: 2, lz: 3, block: "minecraft:stone" },
          { lx: 4, ly: 3, lz: 3, block: "minecraft:stone" }, // (4,67,3) top face of bounds
          { lx: 4, ly: 4, lz: 3, block: "minecraft:rail", props: { shape: "north_south", waterlogged: "false" } }, // (4,68,3) out-of-box!
          { lx: 4, ly: 1, lz: 1, block: "minecraft:stone_button", props: { face: "wall", facing: "north", powered: "false" } }, // (4,65,1) out-of-box!
        ]),
      ],
    });
    fs.writeFileSync(mcaPath, packMcaFromSlots([{ lx: 0, lz: 0, rawNbt: withOobBlocks }]));
    const extOob = await extractWorldWindowToIr(tmpDir, bounds);

    // 8a. Demolishing (4,65,2) to air -> MUST reject OUT_OF_BOX_SUPPORT_CONFLICT!
    const oobBtnBlock = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: bounds,
      baseIr: extOob.ir,
      targetIr: cloneIrWithOverrides(extOob.ir, [
        { localPos: { x: 4 - bounds.min.x, y: 65 - bounds.min.y, z: 2 - bounds.min.z }, spec: null },
      ]),
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(oobBtnBlock.ok, false);
    assert.ok(oobBtnBlock.blockers.some((b) => b.code === "OUT_OF_BOX_SUPPORT_CONFLICT"));

    // 8b. Swapping (4,65,2) oak_planks -> stone_bricks (keeps sturdy side!) -> ALLOWED!
    const oobSwapOk = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: bounds,
      baseIr: extOob.ir,
      targetIr: cloneIrWithOverrides(extOob.ir, [
        { localPos: { x: 4 - bounds.min.x, y: 65 - bounds.min.y, z: 2 - bounds.min.z }, spec: makeBlockState("minecraft:stone_bricks") },
      ]),
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(oobSwapOk.ok, true, !oobSwapOk.ok ? JSON.stringify(oobSwapOk.blockers) : "");

    // 8c. Demolishing top face (4,67,3) under out-of-box rail (4,68,3) -> OUT_OF_BOX_SUPPORT_CONFLICT!
    const oobRailBlock = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: bounds,
      baseIr: extOob.ir,
      targetIr: cloneIrWithOverrides(extOob.ir, [
        { localPos: { x: 4 - bounds.min.x, y: 67 - bounds.min.y, z: 3 - bounds.min.z }, spec: null },
      ]),
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(oobRailBlock.ok, false);
    assert.ok(oobRailBlock.blockers.some((b) => b.code === "OUT_OF_BOX_SUPPORT_CONFLICT"));

    // 8d. Demolishing bottom face (4,64,3) above out-of-box hanging lantern (4,63,3) -> OUT_OF_BOX_SUPPORT_CONFLICT!
    const oobLanternBlock = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: bounds,
      baseIr: extOob.ir,
      targetIr: cloneIrWithOverrides(extOob.ir, [
        { localPos: { x: 4 - bounds.min.x, y: 64 - bounds.min.y, z: 3 - bounds.min.z }, spec: null },
      ]),
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(oobLanternBlock.ok, false);
    assert.ok(oobLanternBlock.blockers.some((b) => b.code === "OUT_OF_BOX_SUPPORT_CONFLICT"));

    // 9. auditLiveWorldSafetyForRollback: demolish (2,65,4) wall -> write live `.mca` -> test rollback audit!
    const originalBackupBytes = fs.readFileSync(mcaPath);
    const demolishDoorway = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: bounds,
      baseIr: extOob.ir,
      targetIr: cloneIrWithOverrides(extOob.ir, [
        { localPos: { x: 2 - bounds.min.x, y: 65 - bounds.min.y, z: 4 - bounds.min.z }, spec: null },
      ]),
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(demolishDoorway.ok, true);
    fs.writeFileSync(mcaPath, demolishDoorway.newMcaBytes);

    // 9a. Clean world -> rollback safe
    const rbClean = await auditLiveWorldSafetyForRollback({
      worldDir: tmpDir,
      dimensionId: "minecraft:overworld",
      targetMcaPath: mcaPath,
      restoredMcaBytes: originalBackupBytes,
      worldBounds: bounds,
    });
    assert.equal(rbClean.ok, true);

    // 9b. Player walked into new opening (2.5, 65.0, 4.5) where rollback restores oak_planks -> BLOCKED!
    await writeSyntheticLevelDat(tmpDir, { dataVersion: 4671, playerPos: [2.5, 65.0, 4.5] });
    const rbPlayer = await auditLiveWorldSafetyForRollback({
      worldDir: tmpDir,
      dimensionId: "minecraft:overworld",
      targetMcaPath: mcaPath,
      restoredMcaBytes: originalBackupBytes,
      worldBounds: bounds,
    });
    assert.equal(rbPlayer.ok, false);
    assert.ok(rbPlayer.blockers.some((b) => b.code === "LIVE_PLAYER_POSITION_CONFLICT"));

    // 9c. World upgraded to DataVersion 4903 -> BLOCKED!
    await writeSyntheticLevelDat(tmpDir, { dataVersion: 4903 });
    const rbVersion = await auditLiveWorldSafetyForRollback({
      worldDir: tmpDir,
      dimensionId: "minecraft:overworld",
      targetMcaPath: mcaPath,
      restoredMcaBytes: originalBackupBytes,
      worldBounds: bounds,
    });
    assert.equal(rbVersion.ok, false);
    assert.ok(rbVersion.blockers.some((b) => b.code === "LEVEL_DAT_VERSION_MISMATCH"));

    // 9d. Live entity inside opening -> BLOCKED!
    await writeSyntheticLevelDat(tmpDir, { dataVersion: 4671 });
    await writeEntities([{ id: "minecraft:villager", Pos: [2.5, 65.0, 4.5] }]);
    const rbEnt = await auditLiveWorldSafetyForRollback({
      worldDir: tmpDir,
      dimensionId: "minecraft:overworld",
      targetMcaPath: mcaPath,
      restoredMcaBytes: originalBackupBytes,
      worldBounds: bounds,
    });
    assert.equal(rbEnt.ok, false);
    assert.ok(rbEnt.blockers.some((b) => b.code === "LIVE_ENTITY_CONFLICT"));

    // 9e. Live POI at (2,65,4) -> BLOCKED!
    fs.writeFileSync(path.join(tmpDir, "entities", "r.0.0.mca"), Buffer.alloc(0));
    const poiRaw = await NBT.write(
      new NBT.NBTData(
        {
          DataVersion: new NBT.Int32(4671),
          Sections: {
            "4": {
              Valid: new NBT.Int8(1),
              Records: [{ pos: new Int32Array([2, 65, 4]), type: "minecraft:home", free_tickets: new NBT.Int32(1) }],
            },
          },
        },
        { endian: "big", compression: null, bedrockLevel: false },
      ),
      { endian: "big", compression: null, bedrockLevel: false },
    );
    fs.writeFileSync(
      path.join(tmpDir, "poi", "r.0.0.mca"),
      packMcaFromSlots([{ lx: 0, lz: 0, rawNbt: new Uint8Array(poiRaw) }]),
    );
    const rbPoi = await auditLiveWorldSafetyForRollback({
      worldDir: tmpDir,
      dimensionId: "minecraft:overworld",
      targetMcaPath: mcaPath,
      restoredMcaBytes: originalBackupBytes,
      worldBounds: bounds,
    });
    assert.equal(rbPoi.ok, false);
    assert.ok(rbPoi.blockers.some((b) => b.code === "LIVE_POI_RECORD_CONFLICT"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P1-13, P1-15 & P2 regression: freshness unknown, bounds size mismatch, level.dat strict version, mixed-era chunks, malformed Entities/POI/BE, Nether Y=130, custom dim, fluid_ticks & verifyWrittenMcaDualLayer non-target BE/voxel tamper", async () => {
  const tmpDir = makeTempDir("rb_d1_p1p2_");
  try {
    fs.mkdirSync(path.join(tmpDir, "region"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "entities"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "poi"), { recursive: true });
    await writeSyntheticLevelDat(tmpDir, { dataVersion: 4671 });

    // 1. level.dat strict validation: missing Data.DataVersion & 4671 vs 4903 mismatch MUST fail!
    const missingDvRaw = await NBT.write(
      new NBT.NBTData(
        { Data: { LevelName: "NoDV", Version: { Id: new NBT.Int32(4671), Name: "1.21.11" } } },
        { endian: "big", compression: null, bedrockLevel: false },
      ),
      { endian: "big", compression: null, bedrockLevel: false },
    );
    fs.writeFileSync(path.join(tmpDir, "level.dat"), gzipSync(Buffer.from(missingDvRaw)));
    const resNoDv = await readStrictWorldLevelDatForD1(tmpDir);
    assert.equal(resNoDv.ok, false);
    assert.equal(resNoDv.code, "LEVEL_DAT_VERSION_MISMATCH");

    const conflictDvRaw = await NBT.write(
      new NBT.NBTData(
        {
          Data: {
            LevelName: "ConflictDV",
            DataVersion: new NBT.Int32(4671),
            Version: { Id: new NBT.Int32(4903), Name: "26.2" },
          },
        },
        { endian: "big", compression: null, bedrockLevel: false },
      ),
      { endian: "big", compression: null, bedrockLevel: false },
    );
    fs.writeFileSync(path.join(tmpDir, "level.dat"), gzipSync(Buffer.from(conflictDvRaw)));
    const resConflict = await readStrictWorldLevelDatForD1(tmpDir);
    assert.equal(resConflict.ok, false);
    assert.equal(resConflict.code, "LEVEL_DAT_VERSION_MISMATCH");

    // Restore valid 4671 level.dat
    await writeSyntheticLevelDat(tmpDir, { dataVersion: 4671 });

    // 2. Freshness "unknown" on truncated 10-byte file, missing-at-capture region later appearing, & empty stamp!
    const c00 = await buildChunkNbt({ cx: 0, cz: 0 });
    const cNeg1 = await buildChunkNbt({ cx: -1, cz: 0 });
    const mca00 = path.join(tmpDir, "region", "r.0.0.mca");
    fs.writeFileSync(mca00, packMcaFromSlots([{ lx: 0, lz: 0, rawNbt: c00 }]));
    const straddleBounds: Bounds3 = { min: { x: -1, y: 64, z: 0 }, max: { x: 2, y: 65, z: 2 } };
    const partialStamp = captureWorldWindowStamp(tmpDir, "minecraft:overworld", straddleBounds);
    // Now add the missing region r.-1.0.mca AFTER capture -> freshness MUST return "unknown" (NEVER "fresh")!
    fs.writeFileSync(
      path.join(tmpDir, "region", "r.-1.0.mca"),
      packMcaFromSlots([{ lx: 31, lz: 0, rawNbt: cNeg1 }]),
    );
    assert.equal(
      checkWorldWindowFreshness(tmpDir, "minecraft:overworld", partialStamp).status,
      "unknown",
    );

    const singleBounds: Bounds3 = { min: { x: 0, y: 64, z: 0 }, max: { x: 5, y: 65, z: 5 } };
    const validStamp = captureWorldWindowStamp(tmpDir, "minecraft:overworld", singleBounds);
    assert.equal(checkWorldWindowFreshness(tmpDir, "minecraft:overworld", validStamp).status, "fresh");
    // Truncate r.0.0.mca to 10 bytes -> freshness MUST return "unknown" (NEVER "fresh")!
    fs.writeFileSync(mca00, Buffer.alloc(10, 0xaa));
    assert.equal(checkWorldWindowFreshness(tmpDir, "minecraft:overworld", validStamp).status, "unknown");
    // Directory replacing r.0.0.mca (not a file / read error) -> "unknown"
    fs.rmSync(mca00);
    fs.mkdirSync(mca00);
    assert.equal(checkWorldWindowFreshness(tmpDir, "minecraft:overworld", validStamp).status, "unknown");
    fs.rmSync(mca00, { recursive: true });
    // Incomplete stamp with empty chunkTimestamps -> "unknown"
    assert.equal(
      checkWorldWindowFreshness(tmpDir, "minecraft:overworld", [
        { regionFile: "r.0.0.mca", rx: 0, rz: 0, sizeBytes: 12288, mtimeMs: Date.now(), chunkTimestamps: {} },
      ]).status,
      "unknown",
    );

    // 3. Mixed-era chunks: chunk (0,0)=4671 (modified) + chunk (1,0)=4500 (unmodified, inside worldBounds) -> REJECTED!
    const c10Old = await buildChunkNbt({ cx: 1, cz: 0, dataVersion: 4500 });
    fs.writeFileSync(
      mca00,
      packMcaFromSlots([
        { lx: 0, lz: 0, rawNbt: c00 },
        { lx: 1, lz: 0, rawNbt: c10Old },
      ]),
    );
    const twoChunkBounds: Bounds3 = { min: { x: 0, y: 64, z: 0 }, max: { x: 18, y: 65, z: 4 } };
    const extMixed = await extractWorldWindowToIr(tmpDir, twoChunkBounds);
    assert.deepEqual(extMixed.mixedDataVersions, [4500, 4671]);
    const prepMixed = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: twoChunkBounds,
      baseIr: extMixed.ir,
      targetIr: cloneIrWithOverrides(extMixed.ir, [
        { localPos: { x: 2, y: 0, z: 2 }, spec: makeBlockState("minecraft:deepslate") },
      ]),
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(prepMixed.ok, false);
    assert.ok(prepMixed.blockers.some((b) => b.code === "MIXED_ERA_CHUNKS_IN_WINDOW"));

    // 4. worldBounds vs baseIr.size mismatch -> REJECTED (never skips neighbor drift!)
    fs.writeFileSync(mca00, packMcaFromSlots([{ lx: 0, lz: 0, rawNbt: c00 }]));
    const extSmall = await extractWorldWindowToIr(tmpDir, singleBounds);
    const widerBounds: Bounds3 = { min: { x: 0, y: 64, z: 0 }, max: { x: 6, y: 65, z: 5 } };
    const prepSizeMismatch = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: widerBounds,
      baseIr: extSmall.ir,
      targetIr: cloneIrWithOverrides(extSmall.ir, [
        { localPos: { x: 2, y: 0, z: 2 }, spec: makeBlockState("minecraft:deepslate") },
      ]),
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(prepSizeMismatch.ok, false);
    assert.ok(prepSizeMismatch.blockers.some((b) => b.code === "WORLD_BOUNDS_BASE_IR_SIZE_MISMATCH"));

    // 5. Malformed Entities (string), POI Records[].pos (2 ints), and block_entities (string x) -> REJECTED!
    const badEntRaw = await NBT.write(
      new NBT.NBTData(
        { DataVersion: new NBT.Int32(4671), Position: new Int32Array([0, 0]), Entities: "not-a-list" },
        { endian: "big", compression: null, bedrockLevel: false },
      ),
      { endian: "big", compression: null, bedrockLevel: false },
    );
    fs.writeFileSync(
      path.join(tmpDir, "entities", "r.0.0.mca"),
      packMcaFromSlots([{ lx: 0, lz: 0, rawNbt: new Uint8Array(badEntRaw) }]),
    );
    const targetSmall = cloneIrWithOverrides(extSmall.ir, [
      { localPos: { x: 2, y: 0, z: 2 }, spec: makeBlockState("minecraft:deepslate") },
    ]);
    const prepBadEnt = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: singleBounds,
      baseIr: extSmall.ir,
      targetIr: targetSmall,
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(prepBadEnt.ok, false);
    assert.ok(prepBadEnt.blockers.some((b) => b.code === "LIVE_ENTITIES_MALFORMED"));
    fs.writeFileSync(path.join(tmpDir, "entities", "r.0.0.mca"), Buffer.alloc(0));

    const badPoiRaw = await NBT.write(
      new NBT.NBTData(
        {
          DataVersion: new NBT.Int32(4671),
          Sections: {
            "4": { Valid: new NBT.Int8(1), Records: [{ pos: new Int32Array([4, 65]), type: "minecraft:home" }] },
          },
        },
        { endian: "big", compression: null, bedrockLevel: false },
      ),
      { endian: "big", compression: null, bedrockLevel: false },
    );
    fs.writeFileSync(
      path.join(tmpDir, "poi", "r.0.0.mca"),
      packMcaFromSlots([{ lx: 0, lz: 0, rawNbt: new Uint8Array(badPoiRaw) }]),
    );
    const prepBadPoi = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: singleBounds,
      baseIr: extSmall.ir,
      targetIr: targetSmall,
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(prepBadPoi.ok, false);
    assert.ok(prepBadPoi.blockers.some((b) => b.code === "LIVE_POI_MALFORMED"));
    fs.writeFileSync(path.join(tmpDir, "poi", "r.0.0.mca"), Buffer.alloc(0));

    const badBeChunk = await buildChunkNbt({
      cx: 0,
      cz: 0,
      blockEntities: [{ id: "minecraft:chest", x: "6", y: new NBT.Int32(64), z: new NBT.Int32(2) }],
    });
    fs.writeFileSync(mca00, packMcaFromSlots([{ lx: 0, lz: 0, rawNbt: badBeChunk }]));
    const prepBadBe = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: singleBounds,
      baseIr: extSmall.ir,
      targetIr: targetSmall,
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(prepBadBe.ok, false);
    assert.ok(prepBadBe.blockers.some((b) => b.code === "LIVE_BLOCK_ENTITIES_MALFORMED"));

    // 6. P0-4 (D-34): Nether write-back is blocked by default until live 1.21.11 per-dimension drill passes,
    //    while internal harness opt-in still validates Nether Y=130 allowed (0..255!) & Y=256 rejected!
    fs.mkdirSync(path.join(tmpDir, "DIM-1", "region"), { recursive: true });
    const netherChunk = await buildChunkNbt({
      cx: 0,
      cz: 0,
      sections: [
        buildSectionNbt(8, "minecraft:air", [{ lx: 2, ly: 2, lz: 2, block: "minecraft:netherrack" }]), // Y=130
      ],
    });
    fs.writeFileSync(
      path.join(tmpDir, "DIM-1", "region", "r.0.0.mca"),
      packMcaFromSlots([{ lx: 0, lz: 0, rawNbt: netherChunk }]),
    );
    const netherBounds: Bounds3 = { min: { x: 0, y: 128, z: 0 }, max: { x: 4, y: 132, z: 4 } };
    const extNether = await extractWorldWindowToIr(tmpDir, netherBounds, { dimensionId: "minecraft:the_nether" });
    const prepNetherDefaultBlocked = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      dimensionId: "minecraft:the_nether",
      worldBounds: netherBounds,
      baseIr: extNether.ir,
      targetIr: cloneIrWithOverrides(extNether.ir, [
        { localPos: { x: 2, y: 2, z: 2 }, spec: makeBlockState("minecraft:blackstone") },
      ]),
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(prepNetherDefaultBlocked.ok, false);
    assert.ok(prepNetherDefaultBlocked.blockers.some((b) => b.code === "DIMENSION_WRITEBACK_UNVERIFIED"));

    const prepNether130 = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      dimensionId: "minecraft:the_nether",
      worldBounds: netherBounds,
      baseIr: extNether.ir,
      targetIr: cloneIrWithOverrides(extNether.ir, [
        { localPos: { x: 2, y: 2, z: 2 }, spec: makeBlockState("minecraft:blackstone") },
      ]),
      baseOffset: { x: 0, y: 0, z: 0 },
      allowUnverifiedDimensionForTest: true,
    });
    assert.equal(prepNether130.ok, true, !prepNether130.ok ? JSON.stringify(prepNether130.blockers) : "");

    // Nether Y=256 exceeds buildable [0..255] -> MUST reject Y_OUT_OF_DIMENSION_RANGE!
    const nether256Bounds: Bounds3 = { min: { x: 0, y: 255, z: 0 }, max: { x: 1, y: 256, z: 1 } };
    const nether256Base: CanonicalVoxelIR = {
      ...extNether.ir,
      size: { x: 2, y: 2, z: 2 },
      presence: new Uint8Array(8).fill(VoxelPresence.AIR),
      paletteIndices: new Uint16Array(8),
      palette: [makeBlockState("minecraft:air")],
    };
    const prepNether256 = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      dimensionId: "minecraft:the_nether",
      worldBounds: nether256Bounds,
      baseIr: nether256Base,
      targetIr: cloneIrWithOverrides(nether256Base, [
        { localPos: { x: 0, y: 1, z: 0 }, spec: makeBlockState("minecraft:blackstone") }, // Y=256
      ]),
      baseOffset: { x: 0, y: 0, z: 0 },
      allowUnverifiedDimensionForTest: true,
    });
    assert.equal(prepNether256.ok, false);
    assert.ok(prepNether256.blockers.some((b) => b.code === "Y_OUT_OF_DIMENSION_RANGE"));

    const prepCustomDim = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      dimensionId: "demo:a/b",
      worldBounds: singleBounds,
      baseIr: extSmall.ir,
      targetIr: targetSmall,
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(prepCustomDim.ok, false);
    assert.ok(prepCustomDim.blockers.some((b) => b.code === "UNSUPPORTED_CUSTOM_DIMENSION_IN_D1"));

    // 7. fluid_ticks preservation (waterlogged=true -> waterlogged=true KEEPS fluid tick; -> dry PRUNES!)
    //    AND verifyWrittenMcaDualLayer catches tampered non-target chest count & tampered untouched voxel!
    const fluidAndBeChunk = await buildChunkNbt({
      cx: 0,
      cz: 0,
      sections: [
        buildSectionNbt(3, "minecraft:stone"),
        buildSectionNbt(4, "minecraft:air", [
          { lx: 2, ly: 0, lz: 2, block: "minecraft:oak_stairs", props: { facing: "north", half: "bottom", shape: "straight", waterlogged: "true" } },
          { lx: 3, ly: 0, lz: 2, block: "minecraft:oak_stairs", props: { facing: "north", half: "bottom", shape: "straight", waterlogged: "true" } },
          { lx: 4, ly: 0, lz: 2, block: "minecraft:oak_planks" }, // untouched voxel in modified chunk
          { lx: 5, ly: 0, lz: 5, block: "minecraft:chest", props: { facing: "north", type: "single", waterlogged: "false" } },
        ]),
      ],
      blockEntities: [
        {
          id: "minecraft:chest",
          x: new NBT.Int32(5),
          y: new NBT.Int32(64),
          z: new NBT.Int32(5),
          Items: [{ Slot: new NBT.Int8(0), id: "minecraft:iron_ingot", count: new NBT.Int32(24) }],
        },
      ],
      fluidTicks: [
        { i: "minecraft:water", p: new NBT.Int32(0), t: new NBT.Int32(5), x: new NBT.Int32(2), y: new NBT.Int32(64), z: new NBT.Int32(2) },
        { i: "minecraft:water", p: new NBT.Int32(0), t: new NBT.Int32(5), x: new NBT.Int32(3), y: new NBT.Int32(64), z: new NBT.Int32(2) },
      ],
    });
    fs.writeFileSync(mca00, packMcaFromSlots([{ lx: 0, lz: 0, rawNbt: fluidAndBeChunk }]));
    const extFluid = await extractWorldWindowToIr(tmpDir, singleBounds);
    const prepFluid = await prepareSingleRegionWriteBack({
      worldDir: tmpDir,
      worldBounds: singleBounds,
      baseIr: extFluid.ir,
      targetIr: cloneIrWithOverrides(extFluid.ir, [
        // Rotate (2,64,2) while KEEPING waterlogged=true -> MUST preserve fluid_tick!
        { localPos: { x: 2, y: 0, z: 2 }, spec: makeBlockState("minecraft:oak_stairs", { facing: "south", half: "bottom", shape: "straight", waterlogged: "true" }) },
        // Replace (3,64,2) with dry stone_bricks -> MUST prune fluid_tick!
        { localPos: { x: 3, y: 0, z: 2 }, spec: makeBlockState("minecraft:stone_bricks") },
      ]),
      baseOffset: { x: 0, y: 0, z: 0 },
    });
    assert.equal(prepFluid.ok, true, !prepFluid.ok ? JSON.stringify(prepFluid.blockers) : "");

    const outFluidLayout = auditMcaRegionBufferLayout(prepFluid.newMcaBytes);
    assert.equal(outFluidLayout.ok, true);
    const outSlot0 = outFluidLayout.slots.get(0)!;
    const decodedFluid = await NBT.read(
      inflateSync(outSlot0.rawSectorBytes.subarray(5, 4 + outSlot0.payloadLength)),
      { endian: "big", compression: null, bedrockLevel: false },
    );
    const fluidTicksOut = (decodedFluid.data as Record<string, unknown>).fluid_ticks as Record<string, unknown>[];
    assert.equal(fluidTicksOut.length, 1, "Rotated waterlogged stair MUST preserve its water fluid_tick, while dry stone_bricks prunes its tick");
    assert.equal((fluidTicksOut[0]!.x as NBT.Int32).valueOf(), 2);

    // Clean dual-layer verify passes
    const goodTmp = path.join(tmpDir, "region", "r.0.0.mca.rb_tmp_good");
    fs.writeFileSync(goodTmp, prepFluid.newMcaBytes);
    const verifyGood = await verifyWrittenMcaDualLayer({
      mcaPath: goodTmp,
      worldDir: tmpDir,
      dimensionId: "minecraft:overworld",
      worldBounds: singleBounds,
      targetRegionCoord: prepFluid.targetRegionCoord,
      expectedChanges: prepFluid.netChanges,
      expectedUntouchedSlotHashes: prepFluid.originalUntouchedSlotHashes,
      expectedModifiedChunkInvariants: prepFluid.expectedModifiedChunkInvariants,
      verifyLiveWorldExtractor: false,
    });
    assert.equal(verifyGood.ok, true, verifyGood.error);

    // Tamper non-target chest count (24 -> 23) inside modified chunk -> verifyWrittenMcaDualLayer MUST FAIL!
    const tamperedBeRoot = decodedFluid.data as Record<string, unknown>;
    const beList = tamperedBeRoot.block_entities as Record<string, unknown>[];
    const itemsList = beList[0]!.Items as Record<string, unknown>[];
    itemsList[0]!.count = new NBT.Int32(23);
    const tamperedBeNbt = await NBT.write(decodedFluid, { endian: "big", compression: null, bedrockLevel: false });
    const badBeTmp = path.join(tmpDir, "region", "r.0.0.mca.rb_tmp_badbe");
    fs.writeFileSync(badBeTmp, packMcaFromSlots([{ lx: 0, lz: 0, rawNbt: new Uint8Array(tamperedBeNbt) }]));
    const verifyBadBe = await verifyWrittenMcaDualLayer({
      mcaPath: badBeTmp,
      worldDir: tmpDir,
      dimensionId: "minecraft:overworld",
      worldBounds: singleBounds,
      targetRegionCoord: prepFluid.targetRegionCoord,
      expectedChanges: prepFluid.netChanges,
      expectedUntouchedSlotHashes: prepFluid.originalUntouchedSlotHashes,
      expectedModifiedChunkInvariants: prepFluid.expectedModifiedChunkInvariants,
      verifyLiveWorldExtractor: false,
    });
    assert.equal(verifyBadBe.ok, false);
    assert.match(verifyBadBe.error ?? "", /non-target block_entities mutated/);

    // Restore chest count to 24, instead tamper untouched voxel (4,64,2) oak_planks -> dirt -> MUST FAIL!
    itemsList[0]!.count = new NBT.Int32(24);
    const secs = tamperedBeRoot.sections as Record<string, unknown>[];
    const sec4 = secs.find((s) => (s.Y as NBT.Int8).valueOf() === 4)!;
    const bs4 = sec4.block_states as { palette: Record<string, unknown>[]; data: BigInt64Array };
    const oakEntry = bs4.palette.find((p) => p.Name === "minecraft:oak_planks")!;
    oakEntry.Name = "minecraft:dirt";
    const tamperedVoxNbt = await NBT.write(decodedFluid, { endian: "big", compression: null, bedrockLevel: false });
    const badVoxTmp = path.join(tmpDir, "region", "r.0.0.mca.rb_tmp_badvox");
    fs.writeFileSync(badVoxTmp, packMcaFromSlots([{ lx: 0, lz: 0, rawNbt: new Uint8Array(tamperedVoxNbt) }]));
    const verifyBadVox = await verifyWrittenMcaDualLayer({
      mcaPath: badVoxTmp,
      worldDir: tmpDir,
      dimensionId: "minecraft:overworld",
      worldBounds: singleBounds,
      targetRegionCoord: prepFluid.targetRegionCoord,
      expectedChanges: prepFluid.netChanges,
      expectedUntouchedSlotHashes: prepFluid.originalUntouchedSlotHashes,
      expectedModifiedChunkInvariants: prepFluid.expectedModifiedChunkInvariants,
      verifyLiveWorldExtractor: false,
    });
    assert.equal(verifyBadVox.ok, false);
    assert.match(verifyBadVox.error ?? "", /untouched voxel\(s\) mutated/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
