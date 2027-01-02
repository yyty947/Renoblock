import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { gzipSync, zlibSync } from "fflate";
import * as NBT from "nbtify";
import {
  decodeWorldMapTileBinary,
  WORLD_MAP_ELIG_EMPTY,
  WORLD_MAP_ELIG_GREEN,
  WORLD_MAP_ELIG_RED,
  WORLD_MAP_ELIG_YELLOW,
  WORLD_MAP_EMPTY_HEIGHT,
  type WorldMapTileData,
} from "@renoblock/contracts";
import {
  assembleTileFromRegionPyramid,
  decodeRegionPyramidFile,
  downsampleRegionLevel2x2,
  encodeRegionPyramidFile,
  getRegionPyramidLevel,
  gunzipConcatSafe,
  REGION_PYRAMID_ENTRY_BYTES,
  REGION_PYRAMID_MAGIC,
  REGION_PYRAMID_VERSION,
  regionPyramidKey,
  renderSingleRegionPyramidEntry,
  renderWorldMapTile,
  WorldMapTileCancelledError,
  type RegionPyramidEntry,
  type RegionPyramidFileMeta,
  type RegionPyramidLevelData,
} from "../index.js";

// ---------------------------------------------------------------------------
// Synthetic Anvil .mca & level.dat Test Helpers (Strictly in os.tmpdir())
// ---------------------------------------------------------------------------

interface BlockPlacement {
  readonly lx: number;
  readonly ly: number;
  readonly lz: number;
  readonly Name: string;
  readonly Properties?: Record<string, string>;
}

function packNonSpanning(
  indices: readonly number[],
  bitsPerEntry: number,
): BigInt64Array {
  const entriesPerLong = Math.floor(64 / bitsPerEntry);
  const longCount = Math.ceil(indices.length / entriesPerLong);
  const out = new BigInt64Array(longCount);
  let idx = 0;
  for (let li = 0; li < longCount; li++) {
    let word = 0n;
    for (let j = 0; j < entriesPerLong && idx < indices.length; j++, idx++) {
      word |= BigInt(indices[idx]!) << BigInt(j * bitsPerEntry);
    }
    out[li] = BigInt.asIntN(64, word);
  }
  return out;
}

function makeNibbleArray(fill = 0): Int8Array {
  const arr = new Int8Array(2048);
  const packedByte = ((fill & 0x0f) << 4) | (fill & 0x0f);
  const signedByte = packedByte > 127 ? packedByte - 256 : packedByte;
  arr.fill(signedByte);
  return arr;
}

function makeSection(
  sy: number,
  blocks: readonly BlockPlacement[],
  opts: {
    readonly fillBlock?: { readonly Name: string; readonly Properties?: Record<string, string> };
    readonly biomePalette?: readonly string[];
    readonly biomeIndices?: readonly number[];
    readonly blockLight?: Int8Array;
    readonly skyLight?: Int8Array;
  } = {},
): Record<string, unknown> {
  const fill = opts.fillBlock ?? { Name: "minecraft:air" };
  const palette: Array<{ Name: string; Properties?: Record<string, string> }> = [fill];
  const paletteMap = new Map<string, number>();
  const keyOf = (b: { Name: string; Properties?: Record<string, string> }): string =>
    b.Properties
      ? `${b.Name}[${Object.keys(b.Properties)
          .sort()
          .map((k) => `${k}=${b.Properties![k]}`)
          .join(",")}]`
      : b.Name;
  paletteMap.set(keyOf(fill), 0);

  const indices = new Array<number>(4096).fill(0);
  for (const b of blocks) {
    const entry = b.Properties ? { Name: b.Name, Properties: b.Properties } : { Name: b.Name };
    const k = keyOf(entry);
    let pIdx = paletteMap.get(k);
    if (pIdx === undefined) {
      pIdx = palette.length;
      palette.push(entry);
      paletteMap.set(k, pIdx);
    }
    indices[(b.ly << 8) | (b.lz << 4) | b.lx] = pIdx;
  }

  const blockStates: Record<string, unknown> = { palette };
  if (palette.length > 1) {
    const bits = Math.max(4, Math.ceil(Math.log2(palette.length)));
    blockStates.data = packNonSpanning(indices, bits);
  }

  const biomePal = opts.biomePalette ?? ["minecraft:plains"];
  const biomes: Record<string, unknown> = { palette: [...biomePal] };
  if (biomePal.length > 1 && opts.biomeIndices) {
    const bBits = Math.max(1, Math.ceil(Math.log2(biomePal.length)));
    biomes.data = packNonSpanning(opts.biomeIndices, bBits);
  }

  const sec: Record<string, unknown> = {
    Y: new NBT.Int8(sy),
    block_states: blockStates,
    biomes,
  };
  if (opts.blockLight) sec.BlockLight = opts.blockLight;
  if (opts.skyLight) sec.SkyLight = opts.skyLight;
  return sec;
}

function makeFlatFloorSection(
  sy: number,
  ly: number,
  blockName: string,
  extraBlocks: readonly BlockPlacement[] = [],
  opts: {
    readonly biomePalette?: readonly string[];
    readonly biomeIndices?: readonly number[];
    readonly blockLight?: Int8Array;
    readonly skyLight?: Int8Array;
  } = {},
): Record<string, unknown> {
  const placements: BlockPlacement[] = [];
  for (let lz = 0; lz < 16; lz++) {
    for (let lx = 0; lx < 16; lx++) {
      placements.push({ lx, ly, lz, Name: blockName });
    }
  }
  for (const b of extraBlocks) placements.push(b);
  return makeSection(sy, placements, opts);
}

function makeChunkNbt(
  cx: number,
  cz: number,
  sections: readonly Record<string, unknown>[],
  opts: {
    readonly dataVersion?: number;
    readonly status?: string;
    readonly isLightOn?: number;
    readonly xPosOverride?: number;
    readonly zPosOverride?: number;
    readonly belowZeroRetrogen?: Record<string, unknown>;
  } = {},
): Record<string, unknown> {
  const chunk: Record<string, unknown> = {
    DataVersion: new NBT.Int32(opts.dataVersion ?? 4671),
    xPos: new NBT.Int32(opts.xPosOverride ?? cx),
    zPos: new NBT.Int32(opts.zPosOverride ?? cz),
    yPos: new NBT.Int32(-4),
    Status: opts.status ?? "minecraft:full",
    isLightOn: new NBT.Int8(opts.isLightOn ?? 1),
    sections: [...sections],
  };
  if (opts.belowZeroRetrogen) {
    chunk.below_zero_retrogen = opts.belowZeroRetrogen;
  }
  return chunk;
}

async function buildMcaBuffer(
  slots: ReadonlyArray<{ readonly lx: number; readonly lz: number; readonly nbt: Record<string, unknown> }>,
): Promise<Buffer> {
  const header = Buffer.alloc(8192);
  const sectorChunks: Buffer[] = [];
  let nextSector = 2;

  for (const slot of slots) {
    const rawNbt = await NBT.write(slot.nbt as unknown as NBT.RootTagLike, {
      endian: "big",
      compression: null,
      bedrockLevel: false,
      rootName: "",
    });
    const compressed = zlibSync(rawNbt);
    const body = Buffer.alloc(5 + compressed.byteLength);
    body.writeUInt32BE(compressed.byteLength + 1, 0);
    body[4] = 2;
    Buffer.from(compressed).copy(body, 5);

    const sectors = Math.max(1, Math.ceil(body.length / 4096));
    const padded = Buffer.alloc(sectors * 4096);
    body.copy(padded, 0);

    const slotIdx = slot.lx + slot.lz * 32;
    const loc = ((nextSector & 0xffffff) << 8) | (sectors & 0xff);
    header.writeUInt32BE(loc >>> 0, slotIdx * 4);
    header.writeUInt32BE(1700000000 >>> 0, 4096 + slotIdx * 4);
    sectorChunks.push(padded);
    nextSector += sectors;
  }

  return Buffer.concat([header, ...sectorChunks]);
}

async function writeLevelDat(worldDir: string, dataVersion = 4671): Promise<void> {
  const raw = await NBT.write(
    {
      Data: {
        LevelName: "Synthetic Pyramid World",
        DataVersion: new NBT.Int32(dataVersion),
        Version: {
          Id: new NBT.Int32(dataVersion),
          Name: "1.21.11",
          Series: "main",
          Snapshot: new NBT.Int8(0),
        },
      },
    } as unknown as NBT.RootTagLike,
    { endian: "big", compression: null, bedrockLevel: false, rootName: "" },
  );
  fs.writeFileSync(path.join(worldDir, "level.dat"), gzipSync(raw));
}

function makeTempWorldDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `renoblock-rbpy-${prefix}-`));
}

function resolveLocalRealWorld(worldName: string): string | null {
  const direct = path.resolve(process.cwd(), "temp/存档或建筑", worldName);
  if (fs.existsSync(direct)) return direct;
  const dotGit = path.resolve(process.cwd(), ".git");
  if (fs.existsSync(dotGit) && fs.statSync(dotGit).isFile()) {
    const text = fs.readFileSync(dotGit, "utf8").trim();
    const match = /^gitdir:\s*(.+)$/m.exec(text);
    if (match) {
      const gitDir = path.resolve(process.cwd(), match[1]!.trim());
      const mainRepo = path.resolve(gitDir, "../../..");
      const viaMain = path.resolve(mainRepo, "temp/存档或建筑", worldName);
      if (fs.existsSync(viaMain)) return viaMain;
    }
  }
  return null;
}

function assertTilesExactEqual(
  actual: WorldMapTileData,
  expected: WorldMapTileData,
  label: string,
): void {
  assert.equal(actual.tileSize, expected.tileSize, `${label}: tileSize`);
  assert.equal(actual.zoomLevel, expected.zoomLevel, `${label}: zoomLevel`);
  assert.equal(actual.tileX, expected.tileX, `${label}: tileX`);
  assert.equal(actual.tileZ, expected.tileZ, `${label}: tileZ`);
  assert.equal(actual.minY, expected.minY, `${label}: minY`);
  assert.equal(actual.maxY, expected.maxY, `${label}: maxY`);
  assert.equal(actual.hasOverlayDelta, expected.hasOverlayDelta, `${label}: hasOverlayDelta`);
  assert.equal(actual.hasSynthesizedLight, expected.hasSynthesizedLight, `${label}: hasSynthesizedLight`);
  assert.equal(actual.eligibilityGridSize, expected.eligibilityGridSize, `${label}: eligibilityGridSize`);
  assert.deepEqual(actual.eligibilityGrid, expected.eligibilityGrid, `${label}: eligibilityGrid`);
  assert.deepEqual(actual.colorRgba, expected.colorRgba, `${label}: colorRgba`);
  assert.deepEqual(actual.surfaceHeight, expected.surfaceHeight, `${label}: surfaceHeight`);
  assert.deepEqual(actual.seabedHeight, expected.seabedHeight, `${label}: seabedHeight`);
  assert.deepEqual(actual.lightRg, expected.lightRg, `${label}: lightRg`);
}

function countPopulatedPixels(tile: WorldMapTileData): number {
  const surf = tile.surfaceHeight!;
  let count = 0;
  for (let i = 0; i < surf.length; i++) {
    if (surf[i]! > -32000) count++;
  }
  return count;
}

function makeManualLevel4(fillR: number, fillY: number): RegionPyramidLevelData {
  const size = 128 as const;
  const n = size * size;
  const colorRgba = new Uint8Array(n * 4);
  const surfaceHeight = new Int16Array(n);
  const seabedHeight = new Int16Array(n);
  const lightRg = new Uint8Array(n * 2);
  const eligibility16 = new Uint8Array(256);

  surfaceHeight.fill(WORLD_MAP_EMPTY_HEIGHT);
  seabedHeight.fill(WORLD_MAP_EMPTY_HEIGHT);

  for (let i = 0; i < n; i++) {
    colorRgba[i * 4] = fillR;
    colorRgba[i * 4 + 1] = (i * 3) & 0xff;
    colorRgba[i * 4 + 2] = (i * 7) & 0xff;
    colorRgba[i * 4 + 3] = 255;
    surfaceHeight[i] = fillY;
    seabedHeight[i] = fillY - (i & 3);
    lightRg[i * 2] = ((i & 15) * 17) & 0xff;
    lightRg[i * 2 + 1] = 255;
  }
  return { size, colorRgba, surfaceHeight, seabedHeight, lightRg, eligibility16 };
}

// ---------------------------------------------------------------------------
// 1. Synthetic 2x2-Region World: 100% Pixel-Identical Equality at zoom=4
// ---------------------------------------------------------------------------

test("synthetic 2x2-region world: renderSingleRegionPyramidEntry + assembleTileFromRegionPyramid matches direct renderWorldMapTile(zoom=4) 100% pixel-for-pixel (positive & negative coords, water, glass, lights, eligibility, slice_y)", async () => {
  const worldDir = makeTempWorldDir("exact-z4");
  try {
    const regionDir = path.join(worldDir, "region");
    fs.mkdirSync(regionDir, { recursive: true });
    await writeLevelDat(worldDir, 4671);

    // Region (0,0): grass plains (Y=64), water pond with sand seabed (Y=68..64) + seagrass, and YELLOW retrogen chunk
    const r00WaterBlocks: BlockPlacement[] = [];
    for (let lz = 0; lz < 16; lz++) {
      for (let lx = 0; lx < 16; lx++) {
        r00WaterBlocks.push({ lx, ly: 0, lz, Name: "minecraft:sand" });
        r00WaterBlocks.push({ lx, ly: 1, lz, Name: "minecraft:seagrass" });
        r00WaterBlocks.push({ lx, ly: 2, lz, Name: "minecraft:water" });
        r00WaterBlocks.push({ lx, ly: 3, lz, Name: "minecraft:water" });
        r00WaterBlocks.push({ lx, ly: 4, lz, Name: "minecraft:water" });
      }
    }
    const r00Slots = [
      {
        lx: 0,
        lz: 0,
        nbt: makeChunkNbt(0, 0, [
          makeFlatFloorSection(4, 0, "minecraft:grass_block", [], {
            biomePalette: ["minecraft:plains"],
            blockLight: makeNibbleArray(6),
            skyLight: makeNibbleArray(15),
          }),
        ]),
      },
      {
        lx: 7,
        lz: 5,
        nbt: makeChunkNbt(7, 5, [
          makeSection(4, r00WaterBlocks, { biomePalette: ["minecraft:warm_ocean"] }),
        ]),
      },
      {
        lx: 31,
        lz: 31,
        nbt: makeChunkNbt(31, 31, [makeFlatFloorSection(5, 2, "minecraft:gold_block")], {
          belowZeroRetrogen: { target_status: "minecraft:full" },
        }),
      },
    ];

    // Region (1,0): translucent red stained glass over glowstone floor + RED slot-mismatch chunk
    const r10GlassBlocks: BlockPlacement[] = [];
    for (let lz = 0; lz < 16; lz++) {
      for (let lx = 0; lx < 16; lx++) {
        r10GlassBlocks.push({ lx, ly: 0, lz, Name: "minecraft:glowstone" });
        r10GlassBlocks.push({ lx, ly: 6, lz, Name: "minecraft:red_stained_glass" });
      }
    }
    const r10Slots = [
      {
        lx: 0,
        lz: 0,
        nbt: makeChunkNbt(32, 0, [makeSection(4, r10GlassBlocks, { biomePalette: ["minecraft:desert"] })]),
      },
      {
        lx: 15,
        lz: 10,
        nbt: makeChunkNbt(47, 10, [makeFlatFloorSection(6, 0, "minecraft:diamond_block")], {
          xPosOverride: 999, // RED eligibility!
        }),
      },
    ];

    // Region (0,1): deep negative-Y deepslate floor (sy=-3 -> Y=-44) + swamp grass
    const r01Slots = [
      {
        lx: 4,
        lz: 8,
        nbt: makeChunkNbt(4, 40, [
          makeFlatFloorSection(-3, 4, "minecraft:deepslate_bricks", [], {
            blockLight: makeNibbleArray(12),
            skyLight: makeNibbleArray(3),
          }),
        ]),
      },
      {
        lx: 20,
        lz: 24,
        nbt: makeChunkNbt(20, 56, [
          makeFlatFloorSection(4, 5, "minecraft:grass_block", [], {
            biomePalette: ["minecraft:swamp"],
          }),
        ]),
      },
    ];

    // Region (1,1): incomplete YELLOW chunk (isLightOn=0) + copper roof
    const r11Slots = [
      {
        lx: 12,
        lz: 14,
        nbt: makeChunkNbt(44, 46, [makeFlatFloorSection(5, 8, "minecraft:oxidized_copper")], {
          status: "minecraft:structure_starts",
          isLightOn: 0,
        }),
      },
      {
        lx: 30,
        lz: 30,
        nbt: makeChunkNbt(62, 62, [makeFlatFloorSection(4, 10, "minecraft:sea_lantern")], {
          isLightOn: 0,
        }),
      },
    ];

    // Negative-coordinate 2x2 regions for tile (-1, -1): (-2,-2), (-1,-2), (-2,-1), (-1,-1)
    const rm2m2Slots = [
      {
        lx: 10,
        lz: 12,
        nbt: makeChunkNbt(-64 + 10, -64 + 12, [
          makeFlatFloorSection(4, 3, "minecraft:emerald_block", [], {
            biomePalette: ["minecraft:cherry_grove"],
          }),
        ]),
      },
    ];
    const rm1m1Slots = [
      {
        lx: 28,
        lz: 29,
        nbt: makeChunkNbt(-32 + 28, -32 + 29, [makeFlatFloorSection(5, 1, "minecraft:amethyst_block")], {
          xPosOverride: 12345, // RED
        }),
      },
    ];

    fs.writeFileSync(path.join(regionDir, "r.0.0.mca"), await buildMcaBuffer(r00Slots));
    fs.writeFileSync(path.join(regionDir, "r.1.0.mca"), await buildMcaBuffer(r10Slots));
    fs.writeFileSync(path.join(regionDir, "r.0.1.mca"), await buildMcaBuffer(r01Slots));
    fs.writeFileSync(path.join(regionDir, "r.1.1.mca"), await buildMcaBuffer(r11Slots));
    fs.writeFileSync(path.join(regionDir, "r.-2.-2.mca"), await buildMcaBuffer(rm2m2Slots));
    fs.writeFileSync(path.join(regionDir, "r.-1.-1.mca"), await buildMcaBuffer(rm1m1Slots));
    // Edge files: 0-byte and truncated (< 8192B) must return null cleanly
    fs.writeFileSync(path.join(regionDir, "r.2.0.mca"), Buffer.alloc(0));
    fs.writeFileSync(path.join(regionDir, "r.3.0.mca"), Buffer.alloc(4096));

    assert.equal(await renderSingleRegionPyramidEntry({ worldDir, rx: 9, rz: 9 }), null);
    assert.equal(await renderSingleRegionPyramidEntry({ worldDir, rx: 2, rz: 0 }), null);
    assert.equal(await renderSingleRegionPyramidEntry({ worldDir, rx: 3, rz: 0 }), null);

    // Cooperative cancellation check
    await assert.rejects(
      () =>
        renderSingleRegionPyramidEntry({
          worldDir,
          rx: 0,
          rz: 0,
          shouldCancel: () => true,
        }),
      WorldMapTileCancelledError,
    );

    // Render all 4 positive regions and assemble zoom=4 tile (0,0)
    const map = new Map<string, RegionPyramidEntry>();
    for (const [rx, rz] of [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
      [-2, -2],
      [-1, -1],
    ] as const) {
      const res = await renderSingleRegionPyramidEntry({ worldDir, rx, rz, dataVersion: 4671 });
      assert.ok(res, `Expected rendered region (${rx},${rz})`);
      assert.equal(res.entry.rx, rx);
      assert.equal(res.entry.rz, rz);
      assert.equal(res.entry.level4.size, 128);
      assert.ok(res.sampledChunkCount > 0);
      assert.ok(res.populatedPixelCount > 0);
      map.set(regionPyramidKey(rx, rz), res.entry);
    }

    const assembledPos = assembleTileFromRegionPyramid({
      zoomLevel: 4,
      tileX: 0,
      tileZ: 0,
      minY: -64,
      maxY: 319,
      getRegion: (rx, rz) => map.get(regionPyramidKey(rx, rz)),
    });
    const directPos = await renderWorldMapTile({
      worldDir,
      dataVersion: 4671,
      tileX: 0,
      tileZ: 0,
      zoomLevel: 4,
      tileSize: 256,
    });

    assert.equal(assembledPos.hitRegionCount, 4);
    assertTilesExactEqual(assembledPos.tile, directPos.tile, "zoom=4 positive (0,0)");
    assert.deepEqual(
      assembledPos.binary,
      directPos.binary,
      "zoom=4 positive (0,0) RBT2 binary must match direct renderWorldMapTile byte-for-byte",
    );

    // Verify negative tile (-1, -1) with sparse 2/4 present regions matches direct renderWorldMapTile byte-for-byte
    const assembledNeg = assembleTileFromRegionPyramid({
      zoomLevel: 4,
      tileX: -1,
      tileZ: -1,
      minY: -64,
      maxY: 319,
      getRegion: (rx, rz) => map.get(regionPyramidKey(rx, rz)),
    });
    const directNeg = await renderWorldMapTile({
      worldDir,
      dataVersion: 4671,
      tileX: -1,
      tileZ: -1,
      zoomLevel: 4,
      tileSize: 256,
    });
    assert.equal(assembledNeg.hitRegionCount, 2);
    assertTilesExactEqual(assembledNeg.tile, directNeg.tile, "zoom=4 negative (-1,-1)");
    assert.deepEqual(assembledNeg.binary, directNeg.binary);

    // Verify slice_y mode parity as well (cutY=66 slices below water top Y=68 and below glass Y=70!)
    const sliceMap = new Map<string, RegionPyramidEntry>();
    for (const [rx, rz] of [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ] as const) {
      const res = await renderSingleRegionPyramidEntry({
        worldDir,
        rx,
        rz,
        dataVersion: 4671,
        mode: "slice_y",
        cutY: 66,
      });
      assert.ok(res);
      sliceMap.set(regionPyramidKey(rx, rz), res.entry);
    }
    const assembledSlice = assembleTileFromRegionPyramid({
      zoomLevel: 4,
      tileX: 0,
      tileZ: 0,
      minY: -64,
      maxY: 319,
      getRegion: (rx, rz) => sliceMap.get(regionPyramidKey(rx, rz)),
    });
    const directSlice = await renderWorldMapTile({
      worldDir,
      dataVersion: 4671,
      tileX: 0,
      tileZ: 0,
      zoomLevel: 4,
      tileSize: 256,
      mode: "slice_y",
      cutY: 66,
    });
    assert.equal(assembledSlice.hitRegionCount, 4);
    assertTilesExactEqual(assembledSlice.tile, directSlice.tile, "zoom=4 slice_y cutY=66");
    assert.deepEqual(assembledSlice.binary, directSlice.binary);

    // Verify Nether cave mode parity (bedrock ceiling at Y=127 -> penetrates to crimson_nylium interior floor)
    const netherRegionDir = path.join(worldDir, "DIM-1", "region");
    fs.mkdirSync(netherRegionDir, { recursive: true });
    const ceilingBlocks: BlockPlacement[] = [];
    for (let lz = 0; lz < 16; lz++) {
      for (let lx = 0; lx < 16; lx++) {
        ceilingBlocks.push({ lx, ly: 15, lz, Name: "minecraft:bedrock" });
        ceilingBlocks.push({ lx, ly: 14, lz, Name: "minecraft:netherrack" });
        ceilingBlocks.push({ lx, ly: 13, lz, Name: "minecraft:netherrack" });
      }
    }
    const netherChunk = makeChunkNbt(0, 0, [
      makeSection(7, ceilingBlocks),
      makeFlatFloorSection(4, 0, "minecraft:crimson_nylium"),
    ]);
    fs.writeFileSync(
      path.join(netherRegionDir, "r.0.0.mca"),
      await buildMcaBuffer([{ lx: 0, lz: 0, nbt: netherChunk }]),
    );
    const netherEntry = await renderSingleRegionPyramidEntry({
      worldDir,
      dimensionId: "minecraft:the_nether",
      dataVersion: 4671,
      rx: 0,
      rz: 0,
    });
    assert.ok(netherEntry);
    const assembledNether = assembleTileFromRegionPyramid({
      zoomLevel: 4,
      tileX: 0,
      tileZ: 0,
      minY: 0,
      maxY: 255,
      getRegion: (rx, rz) => (rx === 0 && rz === 0 ? netherEntry.entry : undefined),
    });
    const directNether = await renderWorldMapTile({
      worldDir,
      dimensionId: "minecraft:the_nether",
      dataVersion: 4671,
      tileX: 0,
      tileZ: 0,
      zoomLevel: 4,
      tileSize: 256,
    });
    assertTilesExactEqual(assembledNether.tile, directNether.tile, "zoom=4 nether cave");
    assert.deepEqual(assembledNether.binary, directNether.binary);
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. Downsampling Semantics, Lazy Cache, zoom=8/16 Assembly & Eligibility Folding
// ---------------------------------------------------------------------------

test("downsampleRegionLevel2x2, lazy level8/level16 caching, zoom=8/16 assembly & worst-severity eligibility folding", () => {
  // Construct controlled 128x128 level4 with distinct 2x2 valid pixel cases:
  const level4: RegionPyramidLevelData = {
    size: 128,
    colorRgba: new Uint8Array(128 * 128 * 4),
    surfaceHeight: new Int16Array(128 * 128).fill(WORLD_MAP_EMPTY_HEIGHT),
    seabedHeight: new Int16Array(128 * 128).fill(WORLD_MAP_EMPTY_HEIGHT),
    lightRg: new Uint8Array(128 * 128 * 2),
    eligibility16: new Uint8Array(256),
  };

  const setPx = (
    x: number,
    z: number,
    rgba: readonly [number, number, number, number],
    surf: number,
    bed: number,
    bl: number,
    sl: number,
  ) => {
    const idx = z * 128 + x;
    level4.colorRgba[idx * 4] = rgba[0];
    level4.colorRgba[idx * 4 + 1] = rgba[1];
    level4.colorRgba[idx * 4 + 2] = rgba[2];
    level4.colorRgba[idx * 4 + 3] = rgba[3];
    level4.surfaceHeight[idx] = surf;
    level4.seabedHeight[idx] = bed;
    level4.lightRg[idx * 2] = bl;
    level4.lightRg[idx * 2 + 1] = sl;
  };

  // Block (0,0) in level8 -> 4 valid pixels (2 water + 2 land), tests median, bed<=surf clamp, max bl, mean sl
  setPx(0, 0, [100, 120, 140, 255], 60, 50, 17, 255);
  setPx(1, 0, [120, 140, 160, 255], 70, 70, 170, 187);
  setPx(0, 1, [140, 160, 180, 255], 80, 80, 51, 221);
  setPx(1, 1, [160, 180, 200, 255], 90, 85, 34, 255);

  // Block (1,0) in level8 -> 1 valid pixel (negative Y cave floor) + 3 empty pixels
  setPx(2, 0, [42, 84, 126, 255], -45, -45, 255, 0);

  // Block (2,0) in level8 -> 2 valid pixels + 2 empty (median of 2 = max!)
  setPx(4, 0, [10, 20, 30, 255], 50, 48, 85, 170);
  setPx(5, 1, [30, 40, 50, 255], 62, 62, 34, 255);

  // Block (3,0) in level8 -> 3 valid pixels (median of 3 = middle!) + deliberate bed > surf clamping case
  setPx(6, 0, [90, 90, 90, 255], 62, 50, 0, 255);
  setPx(7, 0, [90, 90, 90, 255], 62, 62, 17, 255);
  setPx(6, 1, [90, 90, 90, 255], 70, 70, 0, 255);

  // Seed eligibility16 with worst-severity test points:
  // Quadrant (0..7, 0..7) has GREEN + YELLOW -> zoom=16 cell (0,0) must become YELLOW
  level4.eligibility16[0 * 16 + 0] = WORLD_MAP_ELIG_GREEN;
  level4.eligibility16[3 * 16 + 3] = WORLD_MAP_ELIG_YELLOW;
  // Quadrant (8..15, 0..7) has GREEN + YELLOW + RED -> zoom=16 cell (1,0) must become RED
  level4.eligibility16[0 * 16 + 8] = WORLD_MAP_ELIG_GREEN;
  level4.eligibility16[1 * 16 + 9] = WORLD_MAP_ELIG_YELLOW;
  level4.eligibility16[7 * 16 + 15] = WORLD_MAP_ELIG_RED;
  // Quadrant (0..7, 8..15) has ONLY GREEN -> zoom=16 cell (0,1) must become GREEN
  level4.eligibility16[12 * 16 + 4] = WORLD_MAP_ELIG_GREEN;
  // Quadrant (8..15, 8..15) stays EMPTY -> zoom=16 cell (1,1) stays EMPTY

  const entry: RegionPyramidEntry = {
    rx: 1,
    rz: 2,
    mtimeMs: 1700000000000,
    fileSize: 65536,
    minY: -64,
    maxY: 319,
    level4,
  };

  assert.equal(entry.level8, undefined);
  assert.equal(entry.level16, undefined);
  assert.equal(getRegionPyramidLevel(entry, 4), level4);

  const l8 = getRegionPyramidLevel(entry, 8);
  assert.equal(l8.size, 64);
  assert.equal(entry.level8, l8);
  assert.equal(getRegionPyramidLevel(entry, 8), l8, "level8 must be lazily cached");
  assert.equal(l8.eligibility16, level4.eligibility16, "eligibility16 kept unchanged on downsampled level");

  // Check block (0,0): mean RGBA = (130, 150, 170, 255), median surf = (70+80)>>1 = 75, median bed = (70+80)>>1 = 75, maxBl=170, meanSl=((918+2)/4)|0 = 230
  assert.deepEqual(Array.from(l8.colorRgba.subarray(0, 4)), [130, 150, 170, 255]);
  assert.equal(l8.surfaceHeight[0], 75);
  assert.equal(l8.seabedHeight[0], 75);
  assert.equal(l8.lightRg[0], 170);
  assert.equal(l8.lightRg[1], 230);

  // Check block (1,0): single valid negative-Y pixel preserved cleanly
  assert.deepEqual(Array.from(l8.colorRgba.subarray(4, 8)), [42, 84, 126, 255]);
  assert.equal(l8.surfaceHeight[1], -45);
  assert.equal(l8.seabedHeight[1], -45);
  assert.equal(l8.lightRg[2], 255);
  assert.equal(l8.lightRg[3], 0);

  // Check block (2,0): 2 valid pixels -> mean RGBA=(20,30,40,255), max surf=62, max bed=62, maxBl=85, meanSl=((425+1)/2)|0 = 213
  assert.deepEqual(Array.from(l8.colorRgba.subarray(8, 12)), [20, 30, 40, 255]);
  assert.equal(l8.surfaceHeight[2], 62);
  assert.equal(l8.seabedHeight[2], 62);
  assert.equal(l8.lightRg[4], 85);
  assert.equal(l8.lightRg[5], 213);

  // Check block (3,0): 3 valid pixels -> median surf=62, median bed=62
  assert.equal(l8.surfaceHeight[3], 62);
  assert.equal(l8.seabedHeight[3], 62);

  // Check empty block (4,0): stays WORLD_MAP_EMPTY_HEIGHT & alpha=0
  assert.equal(l8.surfaceHeight[4], WORLD_MAP_EMPTY_HEIGHT);
  assert.equal(l8.seabedHeight[4], WORLD_MAP_EMPTY_HEIGHT);
  assert.equal(l8.colorRgba[4 * 4 + 3], 0);

  // Lazy level16 derivation directly on a fresh entry (also populates level8!)
  const entry2: RegionPyramidEntry = { ...entry, level8: undefined, level16: undefined };
  const l16 = getRegionPyramidLevel(entry2, 16);
  assert.equal(l16.size, 32);
  assert.ok(entry2.level8, "deriving level16 must also populate level8 cache");
  assert.equal(getRegionPyramidLevel(entry2, 16), l16);
  assert.throws(() => downsampleRegionLevel2x2(l16), RangeError);

  // Assemble zoom=8 tile (0,0) containing region (1,2) -> dx=1, dz=2 -> pixels (64..127, 128..191)
  const z8 = assembleTileFromRegionPyramid({
    zoomLevel: 8,
    tileX: 0,
    tileZ: 0,
    minY: -64,
    maxY: 319,
    getRegion: (rx, rz) => (rx === 1 && rz === 2 ? entry : undefined),
  });
  assert.equal(z8.hitRegionCount, 1);
  assert.ok(countPopulatedPixels(z8.tile) === 4);
  const z8Decoded = decodeWorldMapTileBinary(z8.binary);
  assert.equal(z8Decoded.zoomLevel, 8);
  assert.equal(z8Decoded.surfaceHeight![128 * 256 + 64], 75);
  assert.equal(z8Decoded.surfaceHeight![128 * 256 + 65], -45);
  // Check zoom=8 eligibility folding (4x4 blocks -> 4x4 cells at dx*4=4..7, dz*4=8..11)
  // (0,0) of region -> (4,8) = max(GREEN, YELLOW) = YELLOW
  assert.equal(z8Decoded.eligibilityGrid[8 * 16 + 4], WORLD_MAP_ELIG_YELLOW);
  // (2,0) of region (src x=8..11, z=0..3) -> (6,8) = max(GREEN, YELLOW) = YELLOW
  assert.equal(z8Decoded.eligibilityGrid[8 * 16 + 6], WORLD_MAP_ELIG_YELLOW);
  // (3,1) of region (src x=12..15, z=4..7) -> (7,9) = RED (from 15,7)
  assert.equal(z8Decoded.eligibilityGrid[9 * 16 + 7], WORLD_MAP_ELIG_RED);
  // (1,3) of region (src x=4..7, z=12..15) -> (5,11) = GREEN (from 4,12)
  assert.equal(z8Decoded.eligibilityGrid[11 * 16 + 5], WORLD_MAP_ELIG_GREEN);
  // (3,3) of region -> (7,11) = EMPTY
  assert.equal(z8Decoded.eligibilityGrid[11 * 16 + 7], WORLD_MAP_ELIG_EMPTY);

  // Assemble zoom=16 tile (0,0) containing region (1,2) -> dx=1, dz=2 -> pixels (32..63, 64..95)
  const z16 = assembleTileFromRegionPyramid({
    zoomLevel: 16,
    tileX: 0,
    tileZ: 0,
    minY: -64,
    maxY: 319,
    getRegion: (rx, rz) => (rx === 1 && rz === 2 ? entry2 : undefined),
  });
  assert.equal(z16.hitRegionCount, 1);
  assert.equal(countPopulatedPixels(z16.tile), 2); // (0,0) & (1,0) in level16
  const z16Decoded = decodeWorldMapTileBinary(z16.binary);
  assert.equal(z16Decoded.zoomLevel, 16);
  // Check zoom=16 eligibility folding (8x8 blocks -> 2x2 cells at dx*2=2..3, dz*2=4..5)
  assert.equal(z16Decoded.eligibilityGrid[4 * 16 + 2], WORLD_MAP_ELIG_YELLOW);
  assert.equal(z16Decoded.eligibilityGrid[4 * 16 + 3], WORLD_MAP_ELIG_RED);
  assert.equal(z16Decoded.eligibilityGrid[5 * 16 + 2], WORLD_MAP_ELIG_GREEN);
  assert.equal(z16Decoded.eligibilityGrid[5 * 16 + 3], WORLD_MAP_ELIG_EMPTY);
  // Untouched regions stay EMPTY
  assert.equal(z16Decoded.eligibilityGrid[0], WORLD_MAP_ELIG_EMPTY);
});

// ---------------------------------------------------------------------------
// 3. `.rbpy` Binary Persistence Round-Trip, Exact Layout & Corrupt/Truncated Guard
// ---------------------------------------------------------------------------

test(".rbpy encodeRegionPyramidFile / decodeRegionPyramidFile round-trip, exact 164,128B entry layout & corruption resilience", () => {
  const meta: RegionPyramidFileMeta = {
    worldId: "world_deadbeef12345678",
    dimensionId: "minecraft:overworld",
    mode: "slice_y",
    cutY: 72,
    packFingerprint: "vanilla:1.21.11+pack_abc",
  };

  const eA: RegionPyramidEntry = {
    rx: 4,
    rz: -5,
    mtimeMs: 1735829398123,
    fileSize: 9_876_543,
    minY: -64,
    maxY: 319,
    level4: makeManualLevel4(180, 64),
  };
  eA.level4.eligibility16[0] = WORLD_MAP_ELIG_GREEN;
  eA.level4.eligibility16[255] = WORLD_MAP_ELIG_RED;
  // Populate lazy caches before encoding to verify only level4 is persisted
  getRegionPyramidLevel(eA, 16);

  const eB: RegionPyramidEntry = {
    rx: -12,
    rz: 7,
    mtimeMs: 1700000000456,
    fileSize: 123_456,
    minY: 0,
    maxY: 255,
    level4: makeManualLevel4(45, -12),
  };
  eB.level4.eligibility16[17] = WORLD_MAP_ELIG_YELLOW;

  const encoded = encodeRegionPyramidFile(meta, [eA, eB]);
  assert.equal(encoded[0], 0x1f);
  assert.equal(encoded[1], 0x8b);

  // Inspect raw uncompressed binary layout directly
  const raw = gunzipConcatSafe(encoded);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  assert.equal(dv.getUint32(0, true), REGION_PYRAMID_MAGIC);
  assert.equal(dv.getUint16(4, true), REGION_PYRAMID_VERSION);
  assert.equal(dv.getUint16(6, true), 0);
  assert.equal(dv.getUint32(8, true), 2);
  const metaLen = dv.getUint32(12, true);
  const metaPadded = (metaLen + 3) & ~3;
  assert.equal(REGION_PYRAMID_ENTRY_BYTES, 164_128);
  assert.equal(raw.byteLength, 16 + metaPadded + 2 * 164_128);

  // Full decode round-trip (also test non-zero byteOffset slice!)
  const padded = new Uint8Array(encoded.byteLength + 13);
  padded.set(encoded, 7);
  const subEncoded = padded.subarray(7, 7 + encoded.byteLength);
  const decoded = decodeRegionPyramidFile(subEncoded);
  assert.ok(decoded);
  assert.deepEqual(decoded.meta, meta);
  assert.equal(decoded.entries.size, 2);

  const dA = decoded.entries.get("4,-5")!;
  const dB = decoded.entries.get("-12,7")!;
  assert.ok(dA && dB);
  assert.equal(dA.rx, 4);
  assert.equal(dA.rz, -5);
  assert.equal(dA.mtimeMs, eA.mtimeMs);
  assert.equal(dA.fileSize, eA.fileSize);
  assert.equal(dA.minY, -64);
  assert.equal(dA.maxY, 319);
  assert.equal(dA.level8, undefined);
  assert.equal(dA.level16, undefined);
  assert.deepEqual(dA.level4.colorRgba, eA.level4.colorRgba);
  assert.deepEqual(dA.level4.surfaceHeight, eA.level4.surfaceHeight);
  assert.deepEqual(dA.level4.seabedHeight, eA.level4.seabedHeight);
  assert.deepEqual(dA.level4.lightRg, eA.level4.lightRg);
  assert.deepEqual(dA.level4.eligibility16, eA.level4.eligibility16);

  assert.equal(dB.rx, -12);
  assert.equal(dB.rz, 7);
  assert.equal(dB.mtimeMs, eB.mtimeMs);
  assert.equal(dB.fileSize, eB.fileSize);
  assert.deepEqual(dB.level4.surfaceHeight, eB.level4.surfaceHeight);

  // Map input overload + empty entry round-trip
  const emptyMeta: RegionPyramidFileMeta = {
    worldId: "world_empty",
    dimensionId: "minecraft:the_nether",
    mode: "cave",
    packFingerprint: "vanilla",
  };
  const emptyEncoded = encodeRegionPyramidFile(emptyMeta, new Map());
  const emptyDecoded = decodeRegionPyramidFile(emptyEncoded);
  assert.ok(emptyDecoded);
  assert.deepEqual(emptyDecoded.meta, emptyMeta);
  assert.equal(emptyDecoded.entries.size, 0);

  // Corrupt / truncated / version-mismatch / zip-bomb cases MUST all return null cleanly!
  assert.equal(decodeRegionPyramidFile(new Uint8Array(0)), null, "empty buffer");
  assert.equal(decodeRegionPyramidFile(new Uint8Array([1, 2, 3, 4, 5])), null, "non-gzip garbage");
  assert.equal(
    decodeRegionPyramidFile(encoded.subarray(0, encoded.byteLength - 1)),
    null,
    "1-byte truncated gzip trailer",
  );
  assert.equal(
    decodeRegionPyramidFile(encoded.subarray(0, encoded.byteLength - 4)),
    null,
    "4-byte truncated gzip ISIZE",
  );
  assert.equal(
    decodeRegionPyramidFile(encoded.subarray(0, encoded.byteLength >> 1)),
    null,
    "half-truncated gzip payload",
  );

  // Flipped bit in gzip trailer
  const badTrailer = encoded.slice();
  badTrailer[badTrailer.length - 6]! ^= 0x01;
  assert.equal(decodeRegionPyramidFile(badTrailer), null, "corrupt gzip CRC32");

  // Wrong magic
  const badMagicRaw = raw.slice();
  new DataView(badMagicRaw.buffer).setUint32(0, 0x12345678, true);
  assert.equal(decodeRegionPyramidFile(gzipSync(badMagicRaw, { level: 1 })), null, "wrong magic");

  // Version mismatch
  const badVerRaw = raw.slice();
  new DataView(badVerRaw.buffer).setUint16(4, 2, true);
  assert.equal(decodeRegionPyramidFile(gzipSync(badVerRaw, { level: 1 })), null, "version mismatch");

  // Unsupported flags
  const badFlagsRaw = raw.slice();
  new DataView(badFlagsRaw.buffer).setUint16(6, 1, true);
  assert.equal(decodeRegionPyramidFile(gzipSync(badFlagsRaw, { level: 1 })), null, "nonzero flags");

  // Truncated raw entry payload inside valid gzip
  const truncRaw = raw.slice(0, raw.byteLength - 32);
  assert.equal(decodeRegionPyramidFile(gzipSync(truncRaw, { level: 1 })), null, "truncated entry payload");

  // Max uncompressed safety cap enforcement
  assert.equal(decodeRegionPyramidFile(encoded, 1024), null, "exceeds maxUncompressedBytes cap");
});

// ---------------------------------------------------------------------------
// 4. Real-World Read-Only Spot Test (`City 3 compressed`, r.4.-5.mca)
// ---------------------------------------------------------------------------

test("real-world read-only: City 3 compressed r.4.-5.mca renders <300ms, compresses cleanly in .rbpy, and assembles zoom=4/8/16 in <2ms", async (t) => {
  const city3Dir = resolveLocalRealWorld("City 3 compressed");
  if (!city3Dir) {
    t.skip("temp/存档或建筑/City 3 compressed not present");
    return;
  }
  const mcaPath = path.join(city3Dir, "region", "r.4.-5.mca");
  if (!fs.existsSync(mcaPath)) {
    t.skip("City 3 compressed/region/r.4.-5.mca not present");
    return;
  }

  const statBefore = fs.statSync(mcaPath);

  // Render r.4.-5.mca as single-region pyramid entry (128x128 @ zoom=4)
  const rendered = await renderSingleRegionPyramidEntry({
    worldDir: city3Dir,
    dimensionId: "minecraft:overworld",
    dataVersion: 4671,
    rx: 4,
    rz: -5,
    mode: "surface",
  });
  assert.ok(rendered, "Expected r.4.-5.mca to render");
  assert.equal(rendered.sampledChunkCount, 1024);
  assert.ok(rendered.populatedPixelCount > 15_000, `Expected dense pixels, got ${rendered.populatedPixelCount}`);
  assert.ok(
    rendered.elapsedMs < 300,
    `Expected r.4.-5.mca single-region pyramid render <300ms, took ${rendered.elapsedMs}ms`,
  );

  // Verify .rbpy gzip-1 compression & lossless round-trip
  const meta: RegionPyramidFileMeta = {
    worldId: "city3_spot",
    dimensionId: "minecraft:overworld",
    mode: "surface",
    packFingerprint: "vanilla:1.21.11",
  };
  const tEnc0 = performance.now();
  const rbpyBytes = encodeRegionPyramidFile(meta, [rendered.entry]);
  const encMs = Math.round((performance.now() - tEnc0) * 100) / 100;

  const tDec0 = performance.now();
  const decoded = decodeRegionPyramidFile(rbpyBytes);
  const decMs = Math.round((performance.now() - tDec0) * 100) / 100;

  assert.ok(decoded, "Expected .rbpy decode success");
  const entry = decoded.entries.get("4,-5")!;
  assert.ok(entry);
  assert.deepEqual(entry.level4.colorRgba, rendered.entry.level4.colorRgba);
  assert.deepEqual(entry.level4.surfaceHeight, rendered.entry.level4.surfaceHeight);
  assert.deepEqual(entry.level4.seabedHeight, rendered.entry.level4.seabedHeight);
  assert.deepEqual(entry.level4.lightRg, rendered.entry.level4.lightRg);
  assert.deepEqual(entry.level4.eligibility16, rendered.entry.level4.eligibility16);

  const compressionRatio = rbpyBytes.byteLength / REGION_PYRAMID_ENTRY_BYTES;
  assert.ok(
    compressionRatio < 0.75,
    `Expected meaningful .rbpy gzip-1 compression (<0.75), got ${(compressionRatio * 100).toFixed(1)}% (${rbpyBytes.byteLength}B / ${REGION_PYRAMID_ENTRY_BYTES}B)`,
  );

  // Measure explicit 2x2 downsampling (128->64 and 64->32) + zoom=4/8/16 tile assembly (<2ms each!)
  const tDs8 = performance.now();
  const l8 = downsampleRegionLevel2x2(entry.level4);
  const ds8Ms = Math.round((performance.now() - tDs8) * 1000) / 1000;
  const tDs16 = performance.now();
  const l16 = downsampleRegionLevel2x2(l8);
  const ds16Ms = Math.round((performance.now() - tDs16) * 1000) / 1000;
  assert.equal(l8.size, 64);
  assert.equal(l16.size, 32);

  // r.4.-5.mca lands in:
  //   zoom=4  -> tile (2, -3), dx=0, dz=1
  //   zoom=8  -> tile (1, -2), dx=0, dz=3
  //   zoom=16 -> tile (0, -1), dx=4, dz=3
  const getRegion = (rx: number, rz: number) =>
    rx === 4 && rz === -5 ? entry : undefined;

  const timings: Record<number, number> = {};
  for (const [zoomLevel, tileX, tileZ] of [
    [4, 2, -3],
    [8, 1, -2],
    [16, 0, -1],
  ] as const) {
    const t0 = performance.now();
    const assembled = assembleTileFromRegionPyramid({
      zoomLevel,
      tileX,
      tileZ,
      minY: -64,
      maxY: 319,
      getRegion,
    });
    const dt = Math.round((performance.now() - t0) * 1000) / 1000;
    timings[zoomLevel] = dt;

    assert.equal(assembled.hitRegionCount, 1);
    assert.ok(countPopulatedPixels(assembled.tile) > 0);
    const rt = decodeWorldMapTileBinary(assembled.binary);
    assert.equal(rt.zoomLevel, zoomLevel);
    assert.equal(rt.tileX, tileX);
    assert.equal(rt.tileZ, tileZ);
    assert.ok(dt < 2, `Expected zoom=${zoomLevel} assembly <2ms, took ${dt}ms`);
  }

  // Strictly read-only verification
  const statAfter = fs.statSync(mcaPath);
  assert.equal(statAfter.mtimeMs, statBefore.mtimeMs);

  t.diagnostic(
    `City 3 r.4.-5.mca: render=${rendered.elapsedMs}ms (${rendered.populatedPixelCount}px), .rbpy=${rbpyBytes.byteLength}B (${(compressionRatio * 100).toFixed(1)}% of ${REGION_PYRAMID_ENTRY_BYTES}B, enc=${encMs}ms, dec=${decMs}ms), ds 128->64=${ds8Ms}ms 64->32=${ds16Ms}ms, assemble z4=${timings[4]}ms z8=${timings[8]}ms z16=${timings[16]}ms`,
  );
});
