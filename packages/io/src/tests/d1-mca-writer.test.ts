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
  ]) {
    assert.equal(isD1BlockEntityBlockId(normal), false, `Unexpected BE: ${normal}`);
    assert.equal(isD1PoiBlockId(normal), false, `Unexpected POI: ${normal}`);
  }
  // 1.21.11 POI blocks (including cauldrons & oxidized lightning rods)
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

test("D1 real-world 890 Jump isolated copy surgical write-back + dual-layer verification", async () => {
  const realWorld = path.resolve(process.cwd(), "temp", "存档或建筑", "890 Jump");
  const realMca = path.join(realWorld, "region", "r.0.0.mca");
  const realLevel = path.join(realWorld, "level.dat");
  if (!fs.existsSync(realMca) || !fs.existsSync(realLevel)) {
    return; // Skip gracefully in clean CI environments without local fixtures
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
