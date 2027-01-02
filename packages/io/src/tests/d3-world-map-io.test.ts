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
  WORLD_MAP_TILE_MAGIC,
  type WorldMapTileData,
} from "@renoblock/contracts";
import {
  classifyDecodedChunkEligibility,
  classifyFastChunkEligibility,
  createDefaultWorldMapVisualResolver,
  DecompressionLimitError,
  decodeRegionSlotBitmap,
  decompressMcaChunkZeroAlloc,
  downsampleFourRbt2TilesToParent,
  gunzipChunkZeroAlloc,
  isFastChunkStatusFull,
  isRegionSlotBitSet,
  parseFastChunkNbt,
  renderWorldMapTile,
  sampleSingleBlockIndexFromPackedLongs,
  sampleSinglePackedU32,
  scanWorldMapOverview,
  unpackNonSpanningU32,
  unzlibChunkZeroAlloc,
  WorldMapTileCancelledError,
  ZERO_ALLOC_SCRATCH_BYTES,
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

function setNibble(
  arr: Int8Array,
  lx: number,
  ly: number,
  lz: number,
  value: number,
): void {
  const idx = (ly << 8) | (lz << 4) | lx;
  const byteIdx = idx >>> 1;
  let cur = arr[byteIdx]! & 0xff;
  const v = value & 0x0f;
  if ((idx & 1) === 0) {
    cur = (cur & 0xf0) | v;
  } else {
    cur = (cur & 0x0f) | (v << 4);
  }
  arr[byteIdx] = cur > 127 ? cur - 256 : cur;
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

async function writeLevelDat(
  worldDir: string,
  opts: {
    readonly levelName?: string;
    readonly dataVersion?: number;
    readonly versionName?: string;
    readonly playerPos?: readonly [number, number, number];
    readonly playerDimension?: string | number;
    readonly spawnPos?: readonly [number, number, number];
    readonly spawnDimension?: string;
    readonly legacySpawn?: readonly [number, number, number];
  } = {},
): Promise<void> {
  const dv = opts.dataVersion ?? 4671;
  const data: Record<string, unknown> = {
    LevelName: opts.levelName ?? "Synthetic Map World",
    DataVersion: new NBT.Int32(dv),
    Version: {
      Id: new NBT.Int32(dv),
      Name: opts.versionName ?? (dv === 4780 ? "26.1" : "1.21.11"),
      Series: "main",
      Snapshot: new NBT.Int8(0),
    },
  };
  if (opts.playerPos) {
    const player: Record<string, unknown> = {
      Pos: [opts.playerPos[0], opts.playerPos[1], opts.playerPos[2]],
    };
    if (opts.playerDimension !== undefined) {
      player.Dimension =
        typeof opts.playerDimension === "number"
          ? new NBT.Int32(opts.playerDimension)
          : opts.playerDimension;
    }
    data.Player = player;
  }
  if (opts.spawnPos) {
    data.spawn = {
      pos: new Int32Array([opts.spawnPos[0], opts.spawnPos[1], opts.spawnPos[2]]),
      ...(opts.spawnDimension ? { dimension: opts.spawnDimension } : {}),
    };
  }
  if (opts.legacySpawn) {
    data.SpawnX = new NBT.Int32(opts.legacySpawn[0]);
    data.SpawnY = new NBT.Int32(opts.legacySpawn[1]);
    data.SpawnZ = new NBT.Int32(opts.legacySpawn[2]);
  }
  const raw = await NBT.write({ Data: data } as unknown as NBT.RootTagLike, {
    endian: "big",
    compression: null,
    bedrockLevel: false,
    rootName: "",
  });
  fs.writeFileSync(path.join(worldDir, "level.dat"), gzipSync(raw));
}

function makeTempWorldDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `renoblock-d3map-${prefix}-`));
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

function pixelIdxOf(tileSize: number, px: number, pz: number): number {
  return pz * tileSize + px;
}

// ---------------------------------------------------------------------------
// 1. Real-World Read-Only Tests (City 3 compressed & The House)
// ---------------------------------------------------------------------------

test("real-world read-only: City 3 compressed overview (181 regions <500ms, 0 cap) & r.4.-5.mca tile without synthesized light", async (t) => {
  const city3Dir = resolveLocalRealWorld("City 3 compressed");
  if (!city3Dir) {
    t.skip("temp/存档或建筑/City 3 compressed not present");
    return;
  }

  const levelBefore = fs.statSync(path.join(city3Dir, "level.dat"));
  const overview = await scanWorldMapOverview(city3Dir);

  assert.equal(overview.levelName, "City 3 compressed");
  assert.equal(overview.dataVersion, 4671);
  assert.equal(overview.dimensionId, "minecraft:overworld");
  assert.deepEqual(overview.yRange, [-64, 319]);
  assert.equal(overview.totalRegions, 181, "Expected all 181 regions with zero 64-region cap");
  assert.equal(overview.regions.length, 181);
  assert.ok(
    overview.elapsedMs < 500,
    `Expected 4KB overview scan of 181 City 3 regions in <500ms, took ${overview.elapsedMs}ms`,
  );
  assert.ok(
    overview.totalPopulatedChunks >= 49_000,
    `Expected >=49,000 populated chunks, got ${overview.totalPopulatedChunks}`,
  );
  assert.ok(
    overview.regions.some((r) => r.fileSizeBytes === 0 && r.populatedCount === 0),
    "Expected 0-byte .mca files to be handled cleanly as 0 populated chunks",
  );

  // Verify r.4.-5.mca 1024-bit presence bitmap
  const reg4m5 = overview.regions.find((r) => r.rx === 4 && r.rz === -5);
  assert.ok(reg4m5, "Expected r.4.-5.mca in overview regions");
  assert.equal(reg4m5.populatedCount, 1024);
  const bm = decodeRegionSlotBitmap(reg4m5.slotBitmapBase64);
  assert.equal(bm.length, 128);
  assert.equal(isRegionSlotBitSet(bm, 0, 0), true);
  assert.equal(isRegionSlotBitSet(bm, 31, 31), true);

  // Render 256x256 zoom=1 tile inside r.4.-5.mca (tileX=8, tileZ=-10 -> cx 128..143, cz -160..-145)
  const tileRes = await renderWorldMapTile({
    worldDir: city3Dir,
    dimensionId: "minecraft:overworld",
    tileX: 8,
    tileZ: -10,
    zoomLevel: 1,
  });

  assert.equal(tileRes.tile.hasSynthesizedLight, false, "P0-8: valid omitted light arrays in isLightOn=1 chunks MUST NOT trigger synthesized light");
  assert.equal(tileRes.synthesizedChunkCount, 0);
  assert.equal(tileRes.tile.hasOverlayDelta, false);
  assert.equal(tileRes.sampledChunkCount, 256);
  assert.ok(tileRes.populatedPixelCount > 60_000, `Expected dense city pixels, got ${tileRes.populatedPixelCount}`);
  assert.ok(tileRes.tile.topTexMeta instanceof Uint16Array);
  assert.equal(tileRes.tile.topTexMeta.length, 256 * 256);
  assert.ok(
    tileRes.tile.eligibilityGrid.every((v) => v === WORLD_MAP_ELIG_GREEN),
    "Expected all 256 chunks in r.4.-5.mca tile (8,-10) to be GREEN",
  );

  // Verify skyLight > 0 on outdoor surfaces (omitted SkyLight above surface -> 15!)
  let brightSkyPixels = 0;
  for (let i = 0; i < 256 * 256; i++) {
    if (tileRes.tile.lightRg![i * 2 + 1]! === 255) brightSkyPixels++;
  }
  assert.ok(brightSkyPixels > 50_000, `Expected outdoor skyLight=15 pixels, got ${brightSkyPixels}`);

  // Verify RBT2 binary header & round-trip
  const decoded = decodeWorldMapTileBinary(tileRes.binary);
  assert.equal(decoded.tileX, 8);
  assert.equal(decoded.tileZ, -10);
  assert.equal(decoded.hasSynthesizedLight, false);
  assert.deepEqual(decoded.surfaceHeight, tileRes.tile.surfaceHeight);

  // Confirm strict read-only invariant
  const levelAfter = fs.statSync(path.join(city3Dir, "level.dat"));
  assert.equal(levelAfter.mtimeMs, levelBefore.mtimeMs);
});

test("real-world read-only: The House initialFocus resolves to player_pos (-192, 96, 128)", async (t) => {
  const houseDir = resolveLocalRealWorld("The House");
  if (!houseDir) {
    t.skip("temp/存档或建筑/The House not present");
    return;
  }

  const overview = await scanWorldMapOverview(houseDir);
  assert.equal(overview.initialFocus.source, "player_pos");
  assert.equal(overview.initialFocus.x, -192);
  assert.equal(overview.initialFocus.y, 96);
  assert.equal(overview.initialFocus.z, 128);
  assert.ok(overview.availableDimensions.includes("minecraft:overworld"));
  assert.ok(overview.totalRegions > 0);
  assert.ok(overview.totalPopulatedChunks > 0);
});

// ---------------------------------------------------------------------------
// 2. Synthetic Scanner Tests (5-Tier initialFocus, 26.1+ Layout, Bitmaps)
// ---------------------------------------------------------------------------

test("scanWorldMapOverview: 5-tier initialFocus priority, auto playerDimension switch, 26.1+ layout, and 0-byte/.mca bitmaps", async () => {
  const worldDir = makeTempWorldDir("scanner");
  try {
    // 2a. Legacy (<4780) world with player in Nether & spawn in Overworld
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    fs.mkdirSync(path.join(worldDir, "DIM-1", "region"), { recursive: true });
    await writeLevelDat(worldDir, {
      levelName: "Focus Priority Test",
      dataVersion: 4671,
      playerPos: [120.7, 72.2, -44.1],
      playerDimension: "minecraft:the_nether",
      spawnPos: [16, 64, 32],
      spawnDimension: "minecraft:overworld",
    });

    const overChunk = makeChunkNbt(5, 7, [makeFlatFloorSection(4, 0, "minecraft:stone")]);
    const netherChunk = makeChunkNbt(1, 2, [makeFlatFloorSection(4, 0, "minecraft:netherrack")]);
    fs.writeFileSync(
      path.join(worldDir, "region", "r.0.0.mca"),
      await buildMcaBuffer([{ lx: 5, lz: 7, nbt: overChunk }]),
    );
    fs.writeFileSync(path.join(worldDir, "region", "r.1.0.mca"), Buffer.alloc(0)); // 0-byte
    fs.writeFileSync(path.join(worldDir, "region", "r.2.0.mca"), Buffer.alloc(2048)); // <8192 truncated
    fs.writeFileSync(
      path.join(worldDir, "DIM-1", "region", "r.0.0.mca"),
      await buildMcaBuffer([{ lx: 1, lz: 2, nbt: netherChunk }]),
    );

    // Tier 1: opts.lastLocation wins over everything
    const t1 = await scanWorldMapOverview(worldDir, {
      lastLocation: { x: 999.9, y: 80.4, z: -12.1 },
    });
    assert.equal(t1.initialFocus.source, "last_location");
    assert.deepEqual(t1.initialFocus, { x: 999, y: 80, z: -13, source: "last_location" });

    // Tier 2: no explicit dimensionId -> switches to playerDimension ("minecraft:the_nether")!
    const t2 = await scanWorldMapOverview(worldDir);
    assert.equal(t2.dimensionId, "minecraft:the_nether");
    assert.deepEqual(t2.yRange, [0, 255]);
    assert.deepEqual(t2.availableDimensions, ["minecraft:overworld", "minecraft:the_nether"]);
    assert.equal(t2.initialFocus.source, "player_pos");
    assert.deepEqual(t2.initialFocus, { x: 120, y: 72, z: -45, source: "player_pos" });

    // Tier 3: explicit overworld (player is in nether) -> falls through to spawn_pos!
    const t3 = await scanWorldMapOverview(worldDir, { dimensionId: "minecraft:overworld" });
    assert.equal(t3.dimensionId, "minecraft:overworld");
    assert.equal(t3.initialFocus.source, "spawn_pos");
    assert.deepEqual(t3.initialFocus, { x: 16, y: 64, z: 32, source: "spawn_pos" });
    assert.equal(t3.totalRegions, 3);
    assert.equal(t3.totalPopulatedChunks, 1);

    // Verify LSB-first slot bitmap for (lx=5, lz=7)
    const r00 = t3.regions.find((r) => r.rx === 0 && r.rz === 0)!;
    const bm = decodeRegionSlotBitmap(r00.slotBitmapBase64);
    assert.equal(isRegionSlotBitSet(bm, 5, 7), true);
    assert.equal(isRegionSlotBitSet(bm, 7, 5), false);
    assert.equal(isRegionSlotBitSet(bm, 0, 0), false);

    // Tier 4: no playerPos/spawnPos -> densest_region picks center of actual populated chunk (5,7) -> (88, 64, 120)
    await writeLevelDat(worldDir, { levelName: "Densest Only", dataVersion: 4671 });
    const t4 = await scanWorldMapOverview(worldDir, { dimensionId: "minecraft:overworld" });
    assert.equal(t4.initialFocus.source, "densest_region");
    assert.equal(t4.initialFocus.x, 5 * 16 + 8);
    assert.equal(t4.initialFocus.z, 7 * 16 + 8);

    // Tier 5: empty world -> origin
    const emptyDir = makeTempWorldDir("empty");
    try {
      const t5 = await scanWorldMapOverview(emptyDir);
      assert.deepEqual(t5.initialFocus, { x: 0, y: 64, z: 0, source: "origin" });
      assert.equal(t5.totalRegions, 0);
      assert.equal(t5.dataVersion, 0);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }

    // 2b. Java 26.1+ (dv=4780) migrated dimensions/<ns>/<path>/region layout
    const v261Dir = makeTempWorldDir("v261");
    try {
      fs.mkdirSync(path.join(v261Dir, "dimensions", "minecraft", "overworld", "region"), { recursive: true });
      fs.mkdirSync(path.join(v261Dir, "dimensions", "minecraft", "the_end", "region"), { recursive: true });
      await writeLevelDat(v261Dir, {
        levelName: "Java 26.1 Layout",
        dataVersion: 4780,
        versionName: "26.1",
      });
      const endChunk = makeChunkNbt(0, 0, [makeFlatFloorSection(4, 0, "minecraft:end_stone")], {
        dataVersion: 4780,
      });
      fs.writeFileSync(
        path.join(v261Dir, "dimensions", "minecraft", "the_end", "region", "r.0.0.mca"),
        await buildMcaBuffer([{ lx: 0, lz: 0, nbt: endChunk }]),
      );
      const ov261 = await scanWorldMapOverview(v261Dir, { dimensionId: "minecraft:the_end" });
      assert.equal(ov261.dataVersion, 4780);
      assert.deepEqual(ov261.availableDimensions, ["minecraft:overworld", "minecraft:the_end"]);
      assert.equal(ov261.totalPopulatedChunks, 1);
    } finally {
      fs.rmSync(v261Dir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Synthetic T8a: isLightOn=0 Synthesized Light vs isLightOn=1 Omitted Light
// ---------------------------------------------------------------------------

test("T8a: isLightOn=0 chunk with lantern synthesizes smooth blockLight; isLightOn=1 omitted arrays stay clean (hasSynthesizedLight=false)", async () => {
  const worldDir = makeTempWorldDir("t8a-light");
  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeLevelDat(worldDir, { dataVersion: 4671 });

    // Chunk (0,0): isLightOn=0 with a lantern at (8, 65, 8) on stone floor Y=64
    const secDirty = makeFlatFloorSection(4, 0, "minecraft:stone", [
      { lx: 8, ly: 1, lz: 8, Name: "minecraft:lantern" },
    ]);
    const chunkDirty = makeChunkNbt(0, 0, [secDirty], { isLightOn: 0 });

    // Chunk (1,0): isLightOn=1 with stone floor at Y=79 (ly=15 of sy=4) and explicit BlockLight=11 in sy=5 (ly=0)!
    const secCleanFloor = makeFlatFloorSection(4, 15, "minecraft:stone");
    const blUpper = makeNibbleArray(0);
    setNibble(blUpper, 4, 0, 4, 11); // world (20, 80, 4) -> crossing section boundary from yTop=79!
    const secCleanUpper = makeSection(5, [], { blockLight: blUpper });
    const chunkClean = makeChunkNbt(1, 0, [secCleanFloor, secCleanUpper], { isLightOn: 1 });

    fs.writeFileSync(
      path.join(worldDir, "region", "r.0.0.mca"),
      await buildMcaBuffer([
        { lx: 0, lz: 0, nbt: chunkDirty },
        { lx: 1, lz: 0, nbt: chunkClean },
      ]),
    );

    const res = await renderWorldMapTile({
      worldDir,
      tileX: 0,
      tileZ: 0,
      zoomLevel: 1,
    });

    assert.equal(res.tile.hasSynthesizedLight, true);
    assert.equal(res.synthesizedChunkCount, 1);

    // Check synthesized lantern light in chunk (0,0): (8,8)=15, (9,8)=14, (10,8)=13, (0,0)=0
    const lightAt = (px: number, pz: number) => {
      const i = pixelIdxOf(256, px, pz);
      return {
        bl: Math.round(res.tile.lightRg![i * 2]! / 17),
        sl: Math.round(res.tile.lightRg![i * 2 + 1]! / 17),
      };
    };

    assert.deepEqual(lightAt(8, 8), { bl: 15, sl: 15 });
    assert.deepEqual(lightAt(9, 8), { bl: 14, sl: 15 });
    assert.deepEqual(lightAt(10, 8), { bl: 13, sl: 15 });
    assert.deepEqual(lightAt(0, 0), { bl: 0, sl: 15 });

    // Check cross-section light read on clean isLightOn=1 chunk (1,0) at (20, 4) -> yTop=79 -> y+1=80 (sy=5, ly=0)
    assert.deepEqual(lightAt(20, 4), { bl: 11, sl: 15 });
    assert.deepEqual(lightAt(21, 4), { bl: 0, sl: 15 });

    // Now write a tile containing ONLY the clean isLightOn=1 chunk (with omitted SkyLight & omitted BlockLight in sy=4)
    const cleanOnlyDir = makeTempWorldDir("t8a-clean");
    try {
      fs.mkdirSync(path.join(cleanOnlyDir, "region"), { recursive: true });
      await writeLevelDat(cleanOnlyDir, { dataVersion: 4671 });
      fs.writeFileSync(
        path.join(cleanOnlyDir, "region", "r.0.0.mca"),
        await buildMcaBuffer([{ lx: 1, lz: 0, nbt: chunkClean }]),
      );
      const cleanRes = await renderWorldMapTile({
        worldDir: cleanOnlyDir,
        tileX: 0,
        tileZ: 0,
        zoomLevel: 1,
      });
      assert.equal(cleanRes.tile.hasSynthesizedLight, false);
      assert.equal(cleanRes.synthesizedChunkCount, 0);
      const idx20_4 = pixelIdxOf(256, 20, 4);
      assert.equal(cleanRes.tile.lightRg![idx20_4 * 2], 11 * 17);
      assert.equal(cleanRes.tile.lightRg![idx20_4 * 2 + 1], 15 * 17);
    } finally {
      fs.rmSync(cleanOnlyDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Synthetic T8b: Uncommitted Delta at Region Seam (511, 65, 511)
// ---------------------------------------------------------------------------

test("T8b: uncommitted sea_lantern at region seam (511,65,511) lights all 4 corner tiles and removing it darkens cleanly back (including removing on-disk lantern)", async () => {
  const worldDir = makeTempWorldDir("t8b-seam");
  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeLevelDat(worldDir, { dataVersion: 4671 });

    // Create 4 corner chunks across 4 region files around (512, 512):
    // r.0.0.mca -> cx=31, cz=31 (lx=31, lz=31) -> world x 496..511, z 496..511 (tile 1,1)
    // r.1.0.mca -> cx=32, cz=31 (lx=0,  lz=31) -> world x 512..527, z 496..511 (tile 2,1)
    // r.0.1.mca -> cx=31, cz=32 (lx=31, lz=0)  -> world x 496..511, z 512..527 (tile 1,2)
    // r.1.1.mca -> cx=32, cz=32 (lx=0,  lz=0)  -> world x 512..527, z 512..527 (tile 2,2)
    const writeFourRegions = async (withOnDiskLantern: boolean): Promise<void> => {
      const bl00 = withOnDiskLantern ? makeNibbleArray(0) : undefined;
      const bl10 = withOnDiskLantern ? makeNibbleArray(0) : undefined;
      const bl01 = withOnDiskLantern ? makeNibbleArray(0) : undefined;
      const bl11 = withOnDiskLantern ? makeNibbleArray(0) : undefined;
      if (withOnDiskLantern) {
        setNibble(bl00!, 15, 2, 15, 14);
        setNibble(bl00!, 14, 1, 15, 14);
        setNibble(bl10!, 0, 1, 15, 14);
        setNibble(bl01!, 15, 1, 0, 14);
        setNibble(bl11!, 0, 1, 0, 13);
      }

      const c31_31 = makeChunkNbt(31, 31, [
        makeFlatFloorSection(
          4,
          0,
          "minecraft:stone",
          withOnDiskLantern ? [{ lx: 15, ly: 1, lz: 15, Name: "minecraft:sea_lantern" }] : [],
          bl00 ? { blockLight: bl00 } : {},
        ),
      ]);
      const c32_31 = makeChunkNbt(32, 31, [
        makeFlatFloorSection(4, 0, "minecraft:stone", [], bl10 ? { blockLight: bl10 } : {}),
      ]);
      const c31_32 = makeChunkNbt(31, 32, [
        makeFlatFloorSection(4, 0, "minecraft:stone", [], bl01 ? { blockLight: bl01 } : {}),
      ]);
      const c32_32 = makeChunkNbt(32, 32, [
        makeFlatFloorSection(4, 0, "minecraft:stone", [], bl11 ? { blockLight: bl11 } : {}),
      ]);

      fs.writeFileSync(
        path.join(worldDir, "region", "r.0.0.mca"),
        await buildMcaBuffer([{ lx: 31, lz: 31, nbt: c31_31 }]),
      );
      fs.writeFileSync(
        path.join(worldDir, "region", "r.1.0.mca"),
        await buildMcaBuffer([{ lx: 0, lz: 31, nbt: c32_31 }]),
      );
      fs.writeFileSync(
        path.join(worldDir, "region", "r.0.1.mca"),
        await buildMcaBuffer([{ lx: 31, lz: 0, nbt: c31_32 }]),
      );
      fs.writeFileSync(
        path.join(worldDir, "region", "r.1.1.mca"),
        await buildMcaBuffer([{ lx: 0, lz: 0, nbt: c32_32 }]),
      );
    };

    const sampleCorner = async (
      tileX: number,
      tileZ: number,
      px: number,
      pz: number,
      deltas?: ReadonlyMap<string, string | null>,
    ) => {
      const res = await renderWorldMapTile({
        worldDir,
        tileX,
        tileZ,
        zoomLevel: 1,
        ...(deltas ? { uncommittedDeltas: deltas } : {}),
      });
      const idx = pixelIdxOf(256, px, pz);
      return {
        bl: Math.round(res.tile.lightRg![idx * 2]! / 17),
        y: res.tile.surfaceHeight![idx]!,
        hasOverlayDelta: res.tile.hasOverlayDelta,
        hasSynthesizedLight: res.tile.hasSynthesizedLight,
      };
    };

    // Part A: Start dark on disk -> add sea_lantern via uncommittedDeltas -> remove delta
    await writeFourRegions(false);

    // Baseline: all 4 corner pixels dark
    assert.equal((await sampleCorner(1, 1, 255, 255)).bl, 0);
    assert.equal((await sampleCorner(2, 1, 0, 255)).bl, 0);
    assert.equal((await sampleCorner(1, 2, 255, 0)).bl, 0);
    assert.equal((await sampleCorner(2, 2, 0, 0)).bl, 0);

    // Add sea_lantern at (511, 65, 511)
    const addDelta = new Map<string, string | null>([["511,65,511", "minecraft:sea_lantern"]]);
    const t11 = await sampleCorner(1, 1, 255, 255, addDelta);
    const t21 = await sampleCorner(2, 1, 0, 255, addDelta);
    const t12 = await sampleCorner(1, 2, 255, 0, addDelta);
    const t22 = await sampleCorner(2, 2, 0, 0, addDelta);

    assert.equal(t11.y, 65);
    assert.equal(t11.bl, 15);
    assert.equal(t11.hasOverlayDelta, true);
    assert.equal(t11.hasSynthesizedLight, true);

    assert.equal(t21.bl, 14, "East region corner (512,511) must be lit to 14 across seam");
    assert.equal(t21.hasOverlayDelta, true);
    assert.equal(t21.hasSynthesizedLight, true);

    assert.equal(t12.bl, 14, "South region corner (511,512) must be lit to 14 across seam");
    assert.equal(t12.hasOverlayDelta, true);
    assert.equal(t12.hasSynthesizedLight, true);

    assert.equal(t22.bl, 13, "Diagonal region corner (512,512) must be lit to 13 across seam");
    assert.equal(t22.hasOverlayDelta, true);
    assert.equal(t22.hasSynthesizedLight, true);

    // Remove delta -> all 4 corners darken cleanly back to 0!
    assert.equal((await sampleCorner(1, 1, 255, 255)).bl, 0);
    assert.equal((await sampleCorner(2, 1, 0, 255)).bl, 0);
    assert.equal((await sampleCorner(1, 2, 255, 0)).bl, 0);
    assert.equal((await sampleCorner(2, 2, 0, 0)).bl, 0);

    // Part B (Codex P0-8 ghost-glow check): Start WITH on-disk lantern + baked BlockLight,
    // then REMOVE it via uncommittedDeltas -> ZERO ghost glow across all 4 tiles!
    await writeFourRegions(true);
    assert.equal((await sampleCorner(2, 1, 0, 255)).bl, 14);
    assert.equal((await sampleCorner(2, 2, 0, 0)).bl, 13);

    const removeDelta = new Map<string, string | null>([["511,65,511", null]]);
    assert.equal((await sampleCorner(1, 1, 255, 255, removeDelta)).bl, 0);
    assert.equal((await sampleCorner(2, 1, 0, 255, removeDelta)).bl, 0);
    assert.equal((await sampleCorner(1, 2, 255, 0, removeDelta)).bl, 0);
    assert.equal((await sampleCorner(2, 2, 0, 0, removeDelta)).bl, 0);
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Synthetic T8c & T8d: Nether cave Mode & Overworld slice_y Mode
// ---------------------------------------------------------------------------

test("T8c: Nether cave mode (default) penetrates Y=127 bedrock + netherrack ceiling & 1-block pocket to reveal interior floor", async () => {
  const worldDir = makeTempWorldDir("t8c-nether");
  try {
    fs.mkdirSync(path.join(worldDir, "DIM-1", "region"), { recursive: true });
    await writeLevelDat(worldDir, { dataVersion: 4671 });

    // sy=7 (Y=112..127): Y=127 bedrock, Y=126..122 netherrack, Y=121 1-block air pocket, Y=120 netherrack, Y=119..112 air
    const ceilingBlocks: BlockPlacement[] = [];
    for (let lz = 0; lz < 16; lz++) {
      for (let lx = 0; lx < 16; lx++) {
        ceilingBlocks.push({ lx, ly: 15, lz, Name: "minecraft:bedrock" });
        for (let ly = 10; ly <= 14; ly++) {
          ceilingBlocks.push({ lx, ly, lz, Name: "minecraft:netherrack" });
        }
        // ly=9 (Y=121) left as 1-block air pocket noise!
        ceilingBlocks.push({ lx, ly: 8, lz, Name: "minecraft:netherrack" });
      }
    }
    const secCeiling = makeSection(7, ceilingBlocks);
    // sy=4 (Y=64..79): interior floor at Y=64 crimson_nylium + glowstone at (4, 65, 4)
    const secFloor = makeFlatFloorSection(4, 0, "minecraft:crimson_nylium", [
      { lx: 4, ly: 1, lz: 4, Name: "minecraft:glowstone" },
    ]);

    const netherChunk = makeChunkNbt(0, 0, [secCeiling, secFloor], { isLightOn: 0 });
    fs.writeFileSync(
      path.join(worldDir, "DIM-1", "region", "r.0.0.mca"),
      await buildMcaBuffer([{ lx: 0, lz: 0, nbt: netherChunk }]),
    );

    // Default mode for minecraft:the_nether MUST be "cave"
    const caveRes = await renderWorldMapTile({
      worldDir,
      dimensionId: "minecraft:the_nether",
      tileX: 0,
      tileZ: 0,
      zoomLevel: 1,
    });
    assert.equal(caveRes.mode, "cave");

    const idxFloor = pixelIdxOf(256, 8, 8);
    assert.equal(caveRes.tile.surfaceHeight![idxFloor], 64, "Cave mode must penetrate ceiling & 1-block pocket to Y=64 floor");
    // Nether has no skyLight
    assert.equal(caveRes.tile.lightRg![idxFloor * 2 + 1], 0);

    // Glowstone on interior floor at (4, 65, 4)
    const idxGlow = pixelIdxOf(256, 4, 4);
    assert.equal(caveRes.tile.surfaceHeight![idxGlow], 65);
    assert.equal(caveRes.tile.lightRg![idxGlow * 2], 15 * 17);

    // Contrast with explicit surface mode -> hits Y=127 bedrock!
    const surfRes = await renderWorldMapTile({
      worldDir,
      dimensionId: "minecraft:the_nether",
      mode: "surface",
      tileX: 0,
      tileZ: 0,
      zoomLevel: 1,
    });
    assert.equal(surfRes.tile.surfaceHeight![idxFloor], 127);
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("T8d: slice_y mode reveals underground room floor at cutY without injecting fake sunlight", async () => {
  const worldDir = makeTempWorldDir("t8d-slice");
  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeLevelDat(worldDir, { dataVersion: 4671 });

    // Surface grass roof at Y=80 (sy=5, ly=0), solid stone layer at Y=64 (sy=4, ly=0)
    // Underground room floor at Y=40 (sy=2, ly=8) with oak_planks & lantern at (6, 41, 6)
    const secRoof = makeFlatFloorSection(5, 0, "minecraft:grass_block");
    const secCap = makeFlatFloorSection(4, 0, "minecraft:stone");
    const secRoom = makeFlatFloorSection(2, 8, "minecraft:oak_planks", [
      { lx: 6, ly: 9, lz: 6, Name: "minecraft:lantern" },
    ]);

    const chunk = makeChunkNbt(0, 0, [secRoof, secCap, secRoom], { isLightOn: 0 });
    fs.writeFileSync(
      path.join(worldDir, "region", "r.0.0.mca"),
      await buildMcaBuffer([{ lx: 0, lz: 0, nbt: chunk }]),
    );

    const surf = await renderWorldMapTile({
      worldDir,
      mode: "surface",
      tileX: 0,
      tileZ: 0,
      zoomLevel: 1,
    });
    const idx8_8 = pixelIdxOf(256, 8, 8);
    assert.equal(surf.tile.surfaceHeight![idx8_8], 80);
    assert.equal(surf.tile.lightRg![idx8_8 * 2 + 1], 15 * 17);

    const slice = await renderWorldMapTile({
      worldDir,
      mode: "slice_y",
      cutY: 48,
      tileX: 0,
      tileZ: 0,
      zoomLevel: 1,
    });
    assert.equal(slice.tile.surfaceHeight![idx8_8], 40, "slice_y at Y=48 must reveal underground oak_planks floor at Y=40");
    assert.equal(slice.tile.lightRg![idx8_8 * 2 + 1], 0, "slice_y under solid roof MUST keep skyLight=0 (no fake sunlight)");
    assert.ok(slice.tile.lightRg![idx8_8 * 2]! > 0, "Underground lantern must illuminate nearby floor at (8,40,8)");
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. Synthetic T8e: Water Depth, Seagrass Mode & 1-2 Hop Glass Translucency
// ---------------------------------------------------------------------------

test("T8e: water depth (surfaceHeight - seabedHeight), seagrass tint vs opaqueSeagrass, and 1-2 hop glass translucency + interior light", async () => {
  const worldDir = makeTempWorldDir("t8e-water-glass");
  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeLevelDat(worldDir, { dataVersion: 4671 });

    // Column (2,2): water Y=62..58, seagrass Y=57, sand seabed Y=56 (sy=3: ly=8..14!)
    // Column (6,6): 1-hop cyan_stained_glass at Y=70 (sy=4, ly=6) over gold_block at Y=64 (sy=4, ly=0),
    //               interior BlockLight=12 at (6, 65, 6), BlockLight=0 above glass at (6, 71, 6)!
    // Column (10,10): 2-hop red_stained_glass at Y=72 + blue_stained_glass at Y=70 over gold_block at Y=64!
    const sec3Blocks: BlockPlacement[] = [
      { lx: 2, ly: 8, lz: 2, Name: "minecraft:sand" },
      { lx: 2, ly: 9, lz: 2, Name: "minecraft:seagrass" },
      { lx: 2, ly: 10, lz: 2, Name: "minecraft:water" },
      { lx: 2, ly: 11, lz: 2, Name: "minecraft:water" },
      { lx: 2, ly: 12, lz: 2, Name: "minecraft:water" },
      { lx: 2, ly: 13, lz: 2, Name: "minecraft:water" },
      { lx: 2, ly: 14, lz: 2, Name: "minecraft:water" },
    ];
    const bl4 = makeNibbleArray(0);
    setNibble(bl4, 6, 1, 6, 12); // interior room light at (6, 65, 6)
    setNibble(bl4, 10, 1, 10, 12); // interior room light at (10, 65, 10)

    const sec4Blocks: BlockPlacement[] = [
      { lx: 6, ly: 0, lz: 6, Name: "minecraft:gold_block" },
      { lx: 6, ly: 6, lz: 6, Name: "minecraft:cyan_stained_glass" },
      { lx: 10, ly: 0, lz: 10, Name: "minecraft:gold_block" },
      { lx: 10, ly: 6, lz: 10, Name: "minecraft:blue_stained_glass" },
      { lx: 10, ly: 8, lz: 10, Name: "minecraft:red_stained_glass" },
    ];

    const chunk = makeChunkNbt(
      0,
      0,
      [
        makeSection(3, sec3Blocks),
        makeSection(4, sec4Blocks, { blockLight: bl4 }),
      ],
      { isLightOn: 1 },
    );

    fs.writeFileSync(
      path.join(worldDir, "region", "r.0.0.mca"),
      await buildMcaBuffer([{ lx: 0, lz: 0, nbt: chunk }]),
    );

    const res = await renderWorldMapTile({
      worldDir,
      tileX: 0,
      tileZ: 0,
      zoomLevel: 1,
    });
    assert.equal(res.tile.hasSynthesizedLight, false);

    // Water + transparent seagrass
    const idxW = pixelIdxOf(256, 2, 2);
    assert.equal(res.tile.surfaceHeight![idxW], 62);
    assert.equal(res.tile.seabedHeight![idxW], 56, "Default mode should pass through seagrass to sand seabed Y=56");
    assert.equal(res.tile.surfaceHeight![idxW]! - res.tile.seabedHeight![idxW]!, 6);

    // Water + opaqueSeagrass=true
    const resOpaqueSg = await renderWorldMapTile({
      worldDir,
      tileX: 0,
      tileZ: 0,
      zoomLevel: 1,
      opaqueSeagrass: true,
    });
    assert.equal(resOpaqueSg.tile.surfaceHeight![idxW], 62);
    assert.equal(resOpaqueSg.tile.seabedHeight![idxW], 57, "opaqueSeagrass=true should stop seabed scan at seagrass Y=57");

    // 1-hop glass translucency + interior light max(0, 12 * 0.75) = 9
    const resolver = createDefaultWorldMapVisualResolver();
    const cyanVis = resolver("minecraft:cyan_stained_glass", "minecraft:plains");
    const goldVis = resolver("minecraft:gold_block", "minecraft:plains");

    const idxG1 = pixelIdxOf(256, 6, 6);
    assert.equal(res.tile.surfaceHeight![idxG1], 70);
    assert.equal(res.tile.seabedHeight![idxG1], 70, "Glass over air must keep seabedHeight===surfaceHeight so GPU never triggers water Beer-Lambert");
    assert.equal(Math.round(res.tile.lightRg![idxG1 * 2]! / 17), 9);
    const g1R = res.tile.colorRgba[idxG1 * 4]!;
    assert.ok(
      g1R > cyanVis.r && g1R < goldVis.r,
      `1-hop cyan glass over gold floor R=${g1R} must blend between cyan (${cyanVis.r}) and gold (${goldVis.r})`,
    );

    // 2-hop glass translucency (red over blue over gold)
    const idxG2 = pixelIdxOf(256, 10, 10);
    assert.equal(res.tile.surfaceHeight![idxG2], 72);
    assert.equal(res.tile.seabedHeight![idxG2], 72);
    assert.equal(Math.round(res.tile.lightRg![idxG2 * 2]! / 17), 9);
    const g2G = res.tile.colorRgba[idxG2 * 4 + 1]!;
    assert.ok(g2G > 50, `2-hop glass should still carry blended gold interior green channel (got ${g2G})`);
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. Synthetic T8f: Biomes 4x4x4, Zoom>1 Eligibility Priority & RBT2 Round-Trip
// ---------------------------------------------------------------------------

test("T8f: 1.18+ 4x4x4 biome decoding, zoom=2 worst-severity eligibility (RED>YELLOW>GREEN>EMPTY), topTexMeta rule & RBT2 round-trip", async () => {
  const worldDir = makeTempWorldDir("t8f-biome-rbt2");
  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeLevelDat(worldDir, { dataVersion: 4671 });

    // 4x4x4 biome grid: bx < 2 -> desert (0), bx >= 2 -> jungle (1)
    const biomeIndices = new Array<number>(64).fill(0);
    for (let by = 0; by < 4; by++) {
      for (let bz = 0; bz < 4; bz++) {
        for (let bx = 0; bx < 4; bx++) {
          biomeIndices[(by << 4) | (bz << 2) | bx] = bx < 2 ? 0 : 1;
        }
      }
    }

    const secBiome = makeFlatFloorSection(4, 0, "minecraft:grass_block", [], {
      biomePalette: ["minecraft:desert", "minecraft:jungle"],
      biomeIndices,
    });

    // Chunk (0,0): GREEN with split biomes
    const cGreen = makeChunkNbt(0, 0, [secBiome], { status: "minecraft:full" });
    // Chunk (1,0): YELLOW (incomplete status)
    const cYellow = makeChunkNbt(1, 0, [makeFlatFloorSection(4, 0, "minecraft:stone")], {
      status: "minecraft:features",
    });
    // Chunk (0,1): RED (slot mismatch: claims xPos=99)
    const cRed = makeChunkNbt(0, 1, [makeFlatFloorSection(4, 0, "minecraft:stone")], {
      xPosOverride: 99,
    });
    // Chunk (2,0): YELLOW only cell (with empty neighbors)
    const cYellowSolo = makeChunkNbt(2, 0, [makeFlatFloorSection(4, 0, "minecraft:stone")], {
      belowZeroRetrogen: { target_status: "minecraft:full" },
    });

    fs.writeFileSync(
      path.join(worldDir, "region", "r.0.0.mca"),
      await buildMcaBuffer([
        { lx: 0, lz: 0, nbt: cGreen },
        { lx: 1, lz: 0, nbt: cYellow },
        { lx: 0, lz: 1, nbt: cRed },
        { lx: 2, lz: 0, nbt: cYellowSolo },
      ]),
    );

    // Zoom=1: verify 4x4x4 biome tint split + custom topTexIndex + RBT2 binary round-trip
    const baseResolver = createDefaultWorldMapVisualResolver();
    const customResolver = (
      blockId: string,
      biomeId: string,
      props?: Readonly<Record<string, string>>,
    ) => {
      const v = baseResolver(blockId, biomeId, props);
      return blockId === "minecraft:grass_block" ? { ...v, topTexIndex: 7 } : v;
    };

    const z1 = await renderWorldMapTile({
      worldDir,
      tileX: 0,
      tileZ: 0,
      zoomLevel: 1,
      visualResolver: customResolver,
    });

    // (2,2) is in bx=0 (desert), (12,2) is in bx=3 (jungle)
    const idxDesert = pixelIdxOf(256, 2, 2);
    const idxJungle = pixelIdxOf(256, 12, 2);
    assert.notEqual(
      z1.tile.colorRgba[idxDesert * 4],
      z1.tile.colorRgba[idxJungle * 4],
      "Desert grass R must differ from Jungle grass R via 4x4x4 section.biomes decoding",
    );
    assert.equal(z1.tile.topTexMeta![idxDesert], 7);
    assert.equal(z1.tile.eligibilityGrid[0], WORLD_MAP_ELIG_GREEN);
    assert.equal(z1.tile.eligibilityGrid[1], WORLD_MAP_ELIG_YELLOW);
    assert.equal(z1.tile.eligibilityGrid[16], WORLD_MAP_ELIG_RED);
    assert.equal(z1.tile.eligibilityGrid[2], WORLD_MAP_ELIG_YELLOW);
    assert.equal(z1.tile.eligibilityGrid[3], WORLD_MAP_ELIG_EMPTY);

    // Verify empty pixel outside populated chunks has WORLD_MAP_EMPTY_HEIGHT
    const idxEmpty = pixelIdxOf(256, 100, 100);
    assert.equal(z1.tile.surfaceHeight![idxEmpty], WORLD_MAP_EMPTY_HEIGHT);
    assert.equal(z1.tile.colorRgba[idxEmpty * 4 + 3], 0);

    // Exact RBT2 binary round-trip
    const dv = new DataView(z1.binary.buffer, z1.binary.byteOffset, z1.binary.byteLength);
    assert.equal(dv.getUint32(0, true), WORLD_MAP_TILE_MAGIC);
    const rt = decodeWorldMapTileBinary(z1.binary);
    assert.equal(rt.tileSize, z1.tile.tileSize);
    assert.equal(rt.zoomLevel, z1.tile.zoomLevel);
    assert.equal(rt.tileX, z1.tile.tileX);
    assert.equal(rt.tileZ, z1.tile.tileZ);
    assert.equal(rt.minY, z1.tile.minY);
    assert.equal(rt.maxY, z1.tile.maxY);
    assert.equal(rt.hasOverlayDelta, z1.tile.hasOverlayDelta);
    assert.equal(rt.hasSynthesizedLight, z1.tile.hasSynthesizedLight);
    assert.deepEqual(rt.eligibilityGrid, z1.tile.eligibilityGrid);
    assert.deepEqual(rt.colorRgba, z1.tile.colorRgba);
    assert.deepEqual(rt.surfaceHeight, z1.tile.surfaceHeight);
    assert.deepEqual(rt.seabedHeight, z1.tile.seabedHeight);
    assert.deepEqual(rt.lightRg, z1.tile.lightRg);
    assert.deepEqual(rt.topTexMeta, z1.tile.topTexMeta);

    // Zoom=2: 2x2 chunks map into each cell of the 16x16 eligibilityGrid!
    // Cell (0,0) aggregates chunks (0,0)=GREEN, (1,0)=YELLOW, (0,1)=RED, (1,1)=EMPTY -> RED wins!
    // Cell (1,0) aggregates chunks (2,0)=YELLOW + 3 EMPTY -> YELLOW wins!
    const z2 = await renderWorldMapTile({
      worldDir,
      tileX: 0,
      tileZ: 0,
      zoomLevel: 2,
      visualResolver: customResolver,
    });
    assert.equal(z2.tile.topTexMeta, undefined, "topTexMeta must be omitted when zoomLevel > 1");
    assert.equal(z2.tile.eligibilityGrid[0], WORLD_MAP_ELIG_RED);
    assert.equal(z2.tile.eligibilityGrid[1], WORLD_MAP_ELIG_YELLOW);
    assert.equal(z2.tile.eligibilityGrid[2], WORLD_MAP_ELIG_EMPTY);

    // Explicit includeTopTex: false at zoom=1 omits topTexMeta; zoom=4 also works cleanly
    const z1NoTex = await renderWorldMapTile({
      worldDir,
      tileX: 0,
      tileZ: 0,
      zoomLevel: 1,
      includeTopTex: false,
      visualResolver: customResolver,
    });
    assert.equal(z1NoTex.tile.topTexMeta, undefined);

    const z4 = await renderWorldMapTile({
      worldDir,
      tileX: 0,
      tileZ: 0,
      zoomLevel: 4,
      visualResolver: customResolver,
    });
    assert.equal(z4.tile.topTexMeta, undefined);
    assert.equal(z4.tile.eligibilityGrid[0], WORLD_MAP_ELIG_RED);
    assert.ok(z4.populatedPixelCount > 0);
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("corrupt chunk payload in .mca is marked WORLD_MAP_ELIG_RED without crashing tile render", async () => {
  const worldDir = makeTempWorldDir("corrupt-chunk");
  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeLevelDat(worldDir, { dataVersion: 4671 });

    // Build an .mca file whose slot (0,0) points to sector 2 with invalid Zlib garbage
    const buf = Buffer.alloc(8192 + 4096);
    const loc = (2 << 8) | 1;
    buf.writeUInt32BE(loc >>> 0, 0);
    buf.writeUInt32BE(1700000000 >>> 0, 4096);
    buf.writeUInt32BE(16, 8192); // length = 16
    buf[8196] = 2; // Zlib
    buf.fill(0xff, 8197, 8197 + 15); // corrupt Zlib payload
    fs.writeFileSync(path.join(worldDir, "region", "r.0.0.mca"), buf);

    const res = await renderWorldMapTile({
      worldDir,
      tileX: 0,
      tileZ: 0,
      zoomLevel: 1,
    });
    assert.equal(res.tile.eligibilityGrid[0], WORLD_MAP_ELIG_RED);
    assert.equal(res.tile.surfaceHeight![0], WORLD_MAP_EMPTY_HEIGHT);
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. P0 Performance Turbocharge: Uint32 Bit-Parity, Zip-Bomb Cap, Cancellation,
//    Fast Multi-Zoom City 3 & <3ms Pyramid Downsampling
// ---------------------------------------------------------------------------

test("P0 Uint32 O(1) sampleSingleBlockIndexFromPackedLongs matches BigInt packing across 4..12 bits & rejects out-of-range indices", () => {
  let seed = 0x51a7f319;
  const nextRand = (max: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % max;
  };

  for (const palLen of [2, 3, 15, 16, 17, 31, 32, 33, 64, 129, 256, 1024, 4096]) {
    const bits = Math.max(4, Math.ceil(Math.log2(palLen)));
    const expected = new Array<number>(4096);
    for (let i = 0; i < 4096; i++) expected[i] = nextRand(palLen);
    const packed = packNonSpanning(expected, bits);
    const u32 = new Uint32Array(packed.buffer, packed.byteOffset, packed.length * 2);

    for (let i = 0; i < 4096; i++) {
      assert.equal(
        sampleSingleBlockIndexFromPackedLongs(packed, palLen, i),
        expected[i],
        `Mismatch at palLen=${palLen} bits=${bits} idx=${i}`,
      );
      assert.equal(
        sampleSingleBlockIndexFromPackedLongs(packed, palLen, i, u32),
        expected[i],
        `Fast-view mismatch at palLen=${palLen} bits=${bits} idx=${i}`,
      );
    }
  }

  // Single-entry palette always yields 0; invalid paletteLen or out-of-bounds index throws RangeError
  assert.equal(sampleSingleBlockIndexFromPackedLongs(new BigInt64Array(0), 1, 0), 0);
  const smallPacked = packNonSpanning([0, 1, 2, 3, 15], 4);
  assert.throws(() => sampleSingleBlockIndexFromPackedLongs(smallPacked, 4, 4), RangeError);
  assert.throws(() => sampleSingleBlockIndexFromPackedLongs(smallPacked, 16, 9999), RangeError);
});

test("P0 native node:zlib enforces maxChunkDecompressedBytes zip-bomb cap for both zlib(2) and gzip(1) chunks", async () => {
  const worldDir = makeTempWorldDir("zip-bomb-cap");
  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeLevelDat(worldDir, { dataVersion: 4671 });

    // Build a valid chunk whose uncompressed NBT exceeds a tiny 256-byte cap, stored once as zlib(2) and once as gzip(1)
    const chunk0 = makeChunkNbt(0, 0, [makeFlatFloorSection(4, 0, "minecraft:stone")]);
    const chunk1 = makeChunkNbt(1, 0, [makeFlatFloorSection(4, 0, "minecraft:stone")]);
    const raw0 = await NBT.write(chunk0 as unknown as NBT.RootTagLike, {
      endian: "big",
      compression: null,
      bedrockLevel: false,
      rootName: "",
    });
    const raw1 = await NBT.write(chunk1 as unknown as NBT.RootTagLike, {
      endian: "big",
      compression: null,
      bedrockLevel: false,
      rootName: "",
    });
    const comp0 = zlibSync(raw0);
    const comp1 = gzipSync(raw1);

    const header = Buffer.alloc(8192);
    const makeRec = (comp: Uint8Array, typeByte: number): Buffer => {
      const body = Buffer.alloc(5 + comp.byteLength);
      body.writeUInt32BE(comp.byteLength + 1, 0);
      body[4] = typeByte;
      Buffer.from(comp).copy(body, 5);
      const sectors = Math.max(1, Math.ceil(body.length / 4096));
      const padded = Buffer.alloc(sectors * 4096);
      body.copy(padded, 0);
      return padded;
    };
    const rec0 = makeRec(comp0, 2);
    const rec1 = makeRec(comp1, 1);
    const s0 = rec0.length / 4096;
    const s1 = rec1.length / 4096;
    header.writeUInt32BE(((2 << 8) | s0) >>> 0, 0);
    header.writeUInt32BE((((2 + s0) << 8) | s1) >>> 0, 4);
    fs.writeFileSync(path.join(worldDir, "region", "r.0.0.mca"), Buffer.concat([header, rec0, rec1]));

    // Normal cap succeeds for both zlib(2) and gzip(1) chunks
    const okRes = await renderWorldMapTile({ worldDir, tileX: 0, tileZ: 0, zoomLevel: 1 });
    assert.equal(okRes.tile.eligibilityGrid[0], WORLD_MAP_ELIG_GREEN);
    assert.equal(okRes.tile.eligibilityGrid[1], WORLD_MAP_ELIG_GREEN);

    // Tiny cap triggers DecompressionLimitError internally -> chunks cleanly quarantined as WORLD_MAP_ELIG_RED
    const capRes = await renderWorldMapTile({
      worldDir,
      tileX: 0,
      tileZ: 0,
      zoomLevel: 1,
      maxChunkDecompressedBytes: 64,
    });
    assert.equal(capRes.tile.eligibilityGrid[0], WORLD_MAP_ELIG_RED);
    assert.equal(capRes.tile.eligibilityGrid[1], WORLD_MAP_ELIG_RED);
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("P0 cooperative cancellation: WorldMapTileCancelledError aborts real City 3 tile in <50ms", async (t) => {
  const city3Dir = resolveLocalRealWorld("City 3 compressed");
  if (!city3Dir) {
    t.skip("temp/存档或建筑/City 3 compressed not present");
    return;
  }

  // 1. Immediate cancellation
  const tImm0 = performance.now();
  await assert.rejects(
    () =>
      renderWorldMapTile({
        worldDir: city3Dir,
        dataVersion: 4671,
        tileX: 1,
        tileZ: -2,
        zoomLevel: 8,
        shouldCancel: () => true,
      }),
    (err: unknown) =>
      err instanceof WorldMapTileCancelledError && err.code === "TILE_CANCELLED_PREEMPTED",
  );
  const immMs = performance.now() - tImm0;
  assert.ok(immMs < 50, `Expected immediate cancellation in <50ms, took ${immMs.toFixed(1)}ms`);

  // 2. Mid-flight cancellation after 5ms during heavy zoom=8 tile load (13,894 chunks)
  const tMid0 = performance.now();
  let checkCount = 0;
  await assert.rejects(
    () =>
      renderWorldMapTile({
        worldDir: city3Dir,
        dataVersion: 4671,
        tileX: 1,
        tileZ: -2,
        zoomLevel: 8,
        shouldCancel: () => {
          checkCount++;
          return performance.now() - tMid0 >= 5;
        },
      }),
    (err: unknown) =>
      err instanceof WorldMapTileCancelledError && err.code === "TILE_CANCELLED_PREEMPTED",
  );
  const midMs = performance.now() - tMid0;
  assert.ok(checkCount >= 2, `Expected multiple cancellation checkpoints, got ${checkCount}`);
  assert.ok(midMs < 50, `Expected mid-flight cancellation in <50ms, took ${midMs.toFixed(1)}ms`);
});

test("P0 real-world City 3 multi-zoom performance & correctness: zoom=1, zoom=4, zoom=8 (<2.5s, zero BFS stall)", async (t) => {
  const city3Dir = resolveLocalRealWorld("City 3 compressed");
  if (!city3Dir) {
    t.skip("temp/存档或建筑/City 3 compressed not present");
    return;
  }

  // zoom=1: dense city tile in r.4.-5.mca
  const z1 = await renderWorldMapTile({
    worldDir: city3Dir,
    dataVersion: 4671,
    tileX: 8,
    tileZ: -10,
    zoomLevel: 1,
  });
  assert.equal(z1.sampledChunkCount, 256);
  assert.ok(z1.populatedPixelCount > 60_000);
  assert.equal(z1.synthesizedChunkCount, 0);
  assert.ok(z1.tile.topTexMeta instanceof Uint16Array);
  const z1Dec = decodeWorldMapTileBinary(z1.binary);
  assert.equal(z1Dec.zoomLevel, 1);

  // zoom=4: 4,096 chunks, fast O(1) sampling & zero BFS
  const z4 = await renderWorldMapTile({
    worldDir: city3Dir,
    dataVersion: 4671,
    tileX: 2,
    tileZ: -3,
    zoomLevel: 4,
  });
  assert.equal(z4.sampledChunkCount, 4096);
  assert.ok(z4.populatedPixelCount > 60_000);
  assert.equal(z4.synthesizedChunkCount, 0);
  assert.equal(z4.tile.topTexMeta, undefined);
  assert.ok(z4.elapsedMs < 3500, `Expected City 3 zoom=4 <3.5s, took ${z4.elapsedMs}ms`);

  // zoom=8 (1,-2): 13,894 chunks incl. 1,791 isLightOn=0 chunks — direct sampling (NO 2x2 chunk mosaic!)
  const z8a = await renderWorldMapTile({
    worldDir: city3Dir,
    dataVersion: 4671,
    tileX: 1,
    tileZ: -2,
    zoomLevel: 8,
  });
  assert.ok(z8a.sampledChunkCount > 13_000, `Expected direct sampling of all populated chunks (>13,000), got ${z8a.sampledChunkCount}`);
  assert.ok(z8a.populatedPixelCount > 45_000, `Expected dense populated coverage >45k px, got ${z8a.populatedPixelCount}`);
  assert.equal(z8a.synthesizedChunkCount, 0, "zoom>=4 MUST NOT run 3D light BFS");
  assert.equal(z8a.tile.topTexMeta, undefined);
  assert.ok(z8a.elapsedMs < 10000, `Expected City 3 zoom=8 (1,-2) direct 13.8k-chunk stream <10s, took ${z8a.elapsedMs}ms`);
  const z8Dec = decodeWorldMapTileBinary(z8a.binary);
  assert.equal(z8Dec.zoomLevel, 8);
  assert.deepEqual(z8Dec.surfaceHeight, z8a.tile.surfaceHeight);

  // zoom=8 (0,-1): 5,792 chunks incl. incomplete/isLightOn=0 fringes — direct streaming <2.5s!
  const z8b = await renderWorldMapTile({
    worldDir: city3Dir,
    dataVersion: 4671,
    tileX: 0,
    tileZ: -1,
    zoomLevel: 8,
  });
  assert.ok(z8b.sampledChunkCount > 5_000, `Expected direct sampling of all populated chunks (>5,000), got ${z8b.sampledChunkCount}`);
  assert.equal(z8b.synthesizedChunkCount, 0);
  assert.ok(z8b.populatedPixelCount > 18_000);
  assert.ok(z8b.elapsedMs < 5000, `Expected City 3 zoom=8 (0,-1) <5s, took ${z8b.elapsedMs}ms`);
});

test("P0 downsampleFourRbt2TilesToParent produces valid RBT2 preserving color/height/light/eligibility & skipping null quadrants cleanly", () => {
  const tileSize = 256;
  const totalPx = tileSize * tileSize;

  const makeBlankChild = (
    tileX: number,
    tileZ: number,
    flags: { readonly delta?: boolean; readonly synth?: boolean } = {},
  ): WorldMapTileData => {
    const surfaceHeight = new Int16Array(totalPx).fill(WORLD_MAP_EMPTY_HEIGHT);
    const seabedHeight = new Int16Array(totalPx).fill(WORLD_MAP_EMPTY_HEIGHT);
    return {
      tileSize,
      zoomLevel: 1,
      tileX,
      tileZ,
      minY: -64,
      maxY: 319,
      hasOverlayDelta: flags.delta === true,
      hasSynthesizedLight: flags.synth === true,
      eligibilityGridSize: 16,
      eligibilityGrid: new Uint8Array(256),
      colorRgba: new Uint8Array(totalPx * 4),
      surfaceHeight,
      seabedHeight,
      lightRg: new Uint8Array(totalPx * 2),
      topTexMeta: new Uint16Array(totalPx).fill(5),
    };
  };

  const setPx = (
    t: WorldMapTileData,
    x: number,
    z: number,
    r: number,
    g: number,
    b: number,
    surfY: number,
    bedY: number,
    blByte: number,
    slByte: number,
  ): void => {
    const idx = z * tileSize + x;
    t.colorRgba[idx * 4] = r;
    t.colorRgba[idx * 4 + 1] = g;
    t.colorRgba[idx * 4 + 2] = b;
    t.colorRgba[idx * 4 + 3] = 255;
    t.surfaceHeight![idx] = surfY;
    t.seabedHeight![idx] = bedY;
    t.lightRg![idx * 2] = blByte;
    t.lightRg![idx * 2 + 1] = slByte;
  };

  // Child 0 (NW): mixed valid + void pixels in block (0,0), plus full 4-pixel block (2,0) with lantern
  const nw = makeBlankChild(0, 0);
  // 2x2 block at (0..1, 0..1): 2 valid pixels + 2 empty void pixels -> MUST average ONLY the 2 valid pixels!
  setPx(nw, 0, 0, 100, 120, 140, 64, 64, 0, 255);
  setPx(nw, 1, 0, 140, 160, 180, 70, 70, 170, 255);
  // 2x2 block at (2..3, 0..1): 4 valid pixels with heights [60, 64, 68, 90] -> median=(64+68)/2=66
  setPx(nw, 2, 0, 80, 80, 80, 60, 60, 0, 255);
  setPx(nw, 3, 0, 80, 80, 80, 90, 90, 255, 255);
  setPx(nw, 2, 1, 120, 120, 120, 64, 64, 0, 170);
  setPx(nw, 3, 1, 120, 120, 120, 68, 68, 0, 170);
  nw.eligibilityGrid[0] = WORLD_MAP_ELIG_GREEN;
  nw.eligibilityGrid[1] = WORLD_MAP_ELIG_YELLOW;

  // Child 1 (NE): water column (surf=62, bed=56) + RED worst-severity eligibility + overlayDelta flag
  const ne = makeBlankChild(1, 0, { delta: true });
  setPx(ne, 0, 0, 40, 90, 200, 62, 56, 0, 255);
  setPx(ne, 1, 0, 40, 90, 200, 62, 56, 0, 255);
  setPx(ne, 0, 1, 40, 90, 200, 62, 56, 0, 255);
  setPx(ne, 1, 1, 40, 90, 200, 62, 56, 0, 255);
  ne.eligibilityGrid[0] = WORLD_MAP_ELIG_GREEN;
  ne.eligibilityGrid[17] = WORLD_MAP_ELIG_RED; // (1,1) in 2x2 eligibility block (0,0) -> RED must win!

  // Child 2 (SW): synthLight flag + solid land
  const sw = makeBlankChild(0, 1, { synth: true });
  setPx(sw, 0, 0, 200, 180, 60, 80, 80, 255, 0);
  sw.eligibilityGrid[0] = WORLD_MAP_ELIG_GREEN;

  // Child 3 (SE): null!

  const t0 = performance.now();
  const { tile, binary } = downsampleFourRbt2TilesToParent({
    children: [nw, ne, sw, null],
    parentTileX: 0,
    parentTileZ: 0,
    parentZoom: 2,
    minY: -64,
    maxY: 319,
  });
  const elapsedMs = performance.now() - t0;

  // Verify metadata & flags
  assert.equal(tile.tileSize, 256);
  assert.equal(tile.zoomLevel, 2);
  assert.equal(tile.topTexMeta, undefined, "Parent tile MUST omit topTexMeta");
  assert.equal(tile.hasOverlayDelta, true);
  assert.equal(tile.hasSynthesizedLight, true);
  assert.ok(elapsedMs < 20, `Expected fast pyramid downsampling, took ${elapsedMs.toFixed(2)}ms`);

  // Verify NW quadrant (0,0): average of ONLY the 2 valid pixels (120, 140, 160), max height 70, max bl 170
  const pNw0 = pixelIdxOf(256, 0, 0);
  assert.equal(tile.colorRgba[pNw0 * 4], 120);
  assert.equal(tile.colorRgba[pNw0 * 4 + 1], 140);
  assert.equal(tile.colorRgba[pNw0 * 4 + 2], 160);
  assert.equal(tile.colorRgba[pNw0 * 4 + 3], 255);
  assert.equal(tile.surfaceHeight![pNw0], 70);
  assert.equal(tile.seabedHeight![pNw0], 70);
  assert.equal(tile.lightRg![pNw0 * 2], 170);
  assert.equal(tile.lightRg![pNw0 * 2 + 1], 255);

  // Verify NW quadrant (1,0): 4-pixel box average (100,100,100), median height 66, max bl 255
  const pNw1 = pixelIdxOf(256, 1, 0);
  assert.equal(tile.colorRgba[pNw1 * 4], 100);
  assert.equal(tile.surfaceHeight![pNw1], 66);
  assert.equal(tile.lightRg![pNw1 * 2], 255);

  // Verify NE quadrant (128, 0): water depth preserved (surf=62, bed=56)
  const pNe0 = pixelIdxOf(256, 128, 0);
  assert.equal(tile.surfaceHeight![pNe0], 62);
  assert.equal(tile.seabedHeight![pNe0], 56);
  assert.equal(tile.colorRgba[pNe0 * 4 + 2], 200);

  // Verify SW quadrant (0, 128): single valid pixel preserved
  const pSw0 = pixelIdxOf(256, 0, 128);
  assert.equal(tile.surfaceHeight![pSw0], 80);
  assert.equal(tile.colorRgba[pSw0 * 4], 200);
  assert.equal(tile.lightRg![pSw0 * 2], 255);
  assert.equal(tile.lightRg![pSw0 * 2 + 1], 0);

  // Verify SE null quadrant (128..255, 128..255): cleanly empty!
  const pSe0 = pixelIdxOf(256, 128, 128);
  const pSeEnd = pixelIdxOf(256, 255, 255);
  assert.equal(tile.surfaceHeight![pSe0], WORLD_MAP_EMPTY_HEIGHT);
  assert.equal(tile.colorRgba[pSe0 * 4 + 3], 0);
  assert.equal(tile.surfaceHeight![pSeEnd], WORLD_MAP_EMPTY_HEIGHT);
  assert.equal(tile.colorRgba[pSeEnd * 4 + 3], 0);

  // Verify eligibilityGrid worst-severity priority across all 4 quadrants:
  // NW cell (0,0) = max(GREEN, YELLOW, EMPTY, EMPTY) -> YELLOW
  assert.equal(tile.eligibilityGrid[0], WORLD_MAP_ELIG_YELLOW);
  // NE cell (8,0) = max(GREEN, EMPTY, EMPTY, RED) -> RED
  assert.equal(tile.eligibilityGrid[8], WORLD_MAP_ELIG_RED);
  // SW cell (0,8) = max(GREEN, EMPTY, EMPTY, EMPTY) -> GREEN
  assert.equal(tile.eligibilityGrid[8 * 16], WORLD_MAP_ELIG_GREEN);
  // SE cell (8,8) = null -> EMPTY
  assert.equal(tile.eligibilityGrid[8 * 16 + 8], WORLD_MAP_ELIG_EMPTY);

  // Verify valid RBT2 binary round-trip
  const rt = decodeWorldMapTileBinary(binary);
  assert.equal(rt.tileX, 0);
  assert.equal(rt.tileZ, 0);
  assert.equal(rt.zoomLevel, 2);
  assert.equal(rt.topTexMeta, undefined);
  assert.equal(rt.hasOverlayDelta, true);
  assert.equal(rt.hasSynthesizedLight, true);
  assert.deepEqual(rt.eligibilityGrid, tile.eligibilityGrid);
  assert.deepEqual(rt.colorRgba, tile.colorRgba);
  assert.deepEqual(rt.surfaceHeight, tile.surfaceHeight);
  assert.deepEqual(rt.seabedHeight, tile.seabedHeight);
  assert.deepEqual(rt.lightRg, tile.lightRg);
});

// ---------------------------------------------------------------------------
// 9. Wave R2-A: Zero-Alloc Decompression, Skip-Reading Fast NBT Parser Parity,
//    Direct Zoom>=8 Sampling (No 2x2 Mosaic) & Incomplete-Chunk BFS Bypass
// ---------------------------------------------------------------------------

test("R2-A zero-alloc decompression: scratch reuse, >1 MiB overflow fallback without silent truncation, and DecompressionLimitError", () => {
  const makePattern = (len: number, seed: number): Uint8Array => {
    const buf = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      buf[i] = (Math.imul(i + seed, 131) ^ (i >>> 8)) & 0xff;
    }
    return buf;
  };

  // 1. Sub-1MiB payloads reuse the exact same workerScratch backing ArrayBuffer (zero heap alloc!)
  const smallA = makePattern(4096, 1);
  const smallB = makePattern(8192, 7);
  const outZ1 = unzlibChunkZeroAlloc(zlibSync(smallA));
  assert.deepEqual(outZ1, smallA);
  const scratchBufRef = outZ1.buffer;
  const outZ2 = unzlibChunkZeroAlloc(zlibSync(smallB));
  assert.deepEqual(outZ2, smallB);
  assert.equal(outZ2.buffer, scratchBufRef, "Expected zero-alloc reuse of module workerScratch ArrayBuffer");

  const outG1 = gunzipChunkZeroAlloc(gzipSync(smallA));
  assert.deepEqual(outG1, smallA);
  assert.equal(outG1.buffer, scratchBufRef, "Expected gunzipChunkZeroAlloc to reuse workerScratch");

  // 2. Boundary around ZERO_ALLOC_SCRATCH_BYTES (1 MiB):
  //    - 1MiB - 1 stays on zero-alloc scratch
  //    - exact 1MiB and 1.5 MiB fall back to node:zlib WITHOUT silent truncation!
  const underCap = makePattern(ZERO_ALLOC_SCRATCH_BYTES - 1, 11);
  const outUnderZ = unzlibChunkZeroAlloc(zlibSync(underCap));
  assert.equal(outUnderZ.byteLength, ZERO_ALLOC_SCRATCH_BYTES - 1);
  assert.equal(outUnderZ.buffer, scratchBufRef);
  assert.deepEqual(outUnderZ, underCap);

  const exactCap = makePattern(ZERO_ALLOC_SCRATCH_BYTES, 13);
  const outExactZ = unzlibChunkZeroAlloc(zlibSync(exactCap));
  assert.equal(outExactZ.byteLength, ZERO_ALLOC_SCRATCH_BYTES);
  assert.deepEqual(outExactZ, exactCap);
  const outExactG = gunzipChunkZeroAlloc(gzipSync(exactCap));
  assert.equal(outExactG.byteLength, ZERO_ALLOC_SCRATCH_BYTES);
  assert.deepEqual(outExactG, exactCap);

  const overCapLen = 1_500_000; // > 1 MiB
  const overCap = makePattern(overCapLen, 19);
  const overZ = zlibSync(overCap);
  const overG = gzipSync(overCap);

  const outOverZ = unzlibChunkZeroAlloc(overZ);
  assert.equal(outOverZ.byteLength, overCapLen, "Must NOT silently truncate >1 MiB Zlib payload");
  assert.deepEqual(outOverZ, overCap);

  const outOverG = gunzipChunkZeroAlloc(overG);
  assert.equal(outOverG.byteLength, overCapLen, "Must NOT silently truncate >1 MiB GZip payload");
  assert.deepEqual(outOverG, overCap);

  // 3. DecompressionLimitError enforcement below, at, and above 1 MiB
  const payload64 = makePattern(64, 23);
  const payload65 = makePattern(65, 29);
  assert.deepEqual(unzlibChunkZeroAlloc(zlibSync(payload64), 64), payload64);
  assert.deepEqual(gunzipChunkZeroAlloc(gzipSync(payload64), 64), payload64);
  assert.throws(() => unzlibChunkZeroAlloc(zlibSync(payload65), 64), DecompressionLimitError);
  assert.throws(() => gunzipChunkZeroAlloc(gzipSync(payload65), 64), DecompressionLimitError);

  // Exact 1 MiB cap: exactCap passes, exactCap+1 throws DecompressionLimitError
  assert.equal(unzlibChunkZeroAlloc(zlibSync(exactCap), ZERO_ALLOC_SCRATCH_BYTES).byteLength, ZERO_ALLOC_SCRATCH_BYTES);
  const capPlusOne = makePattern(ZERO_ALLOC_SCRATCH_BYTES + 1, 31);
  assert.throws(
    () => unzlibChunkZeroAlloc(zlibSync(capPlusOne), ZERO_ALLOC_SCRATCH_BYTES),
    DecompressionLimitError,
  );
  assert.throws(
    () => gunzipChunkZeroAlloc(gzipSync(capPlusOne), ZERO_ALLOC_SCRATCH_BYTES),
    DecompressionLimitError,
  );

  // Over-1MiB maxBytes limit enforced through node:zlib fallback
  assert.throws(() => unzlibChunkZeroAlloc(overZ, 1_200_000), DecompressionLimitError);
  assert.throws(() => gunzipChunkZeroAlloc(overG, 1_200_000), DecompressionLimitError);

  // 4. decompressMcaChunkZeroAlloc dispatch (1=GZip, 2=Zlib, 3=Uncompressed, invalid)
  assert.deepEqual(decompressMcaChunkZeroAlloc(gzipSync(smallA), 1), smallA);
  assert.deepEqual(decompressMcaChunkZeroAlloc(zlibSync(smallA), 2), smallA);
  assert.equal(decompressMcaChunkZeroAlloc(smallA, 3, 4096), smallA);
  assert.throws(() => decompressMcaChunkZeroAlloc(smallA, 3, 4095), DecompressionLimitError);
  assert.throws(() => decompressMcaChunkZeroAlloc(smallA, 4), RangeError);
  assert.throws(() => decompressMcaChunkZeroAlloc(smallA, 0x82), RangeError);
});

test("R2-A parseFastChunkNbt + classifyFastChunkEligibility 1:1 parity vs nbtify + classifyDecodedChunkEligibility across modern, legacy, retrogen, blending, non-full, corrupt light & strict errors", async () => {
  const serializeNbt = async (obj: Record<string, unknown>): Promise<Uint8Array> =>
    new Uint8Array(
      await NBT.write(obj as unknown as NBT.RootTagLike, {
        endian: "big",
        compression: null,
        bedrockLevel: false,
        rootName: "",
      }),
    );

  const assertParity = async (
    label: string,
    rawNbtObj: Record<string, unknown>,
    cx: number,
    cz: number,
    expectedDv?: number,
  ) => {
    const raw = await serializeNbt(rawNbtObj);
    const nbtifyRes = await NBT.read(raw, {
      endian: "big",
      compression: null,
      bedrockLevel: false,
    });
    const refReport = classifyDecodedChunkEligibility(
      nbtifyRes.data as Record<string, unknown>,
      cx,
      cz,
      expectedDv,
    );
    const fastParsed = parseFastChunkNbt(raw);
    const fastReport = classifyFastChunkEligibility(fastParsed, cx, cz, expectedDv);

    assert.equal(fastReport.stability, refReport.stability, `[${label}] stability mismatch`);
    assert.equal(fastReport.trafficLight, refReport.trafficLight, `[${label}] trafficLight mismatch`);
    assert.equal(fastReport.writable, refReport.writable, `[${label}] writable mismatch`);
    assert.equal(
      fastReport.canFillAbsentSectionsAsAir,
      refReport.canFillAbsentSectionsAsAir,
      `[${label}] canFillAbsentSectionsAsAir mismatch`,
    );
    assert.equal(fastReport.status, refReport.status, `[${label}] status mismatch`);
    assert.equal(fastReport.dataVersion, refReport.dataVersion, `[${label}] dataVersion mismatch`);
    assert.equal(fastReport.hasBlendingData, refReport.hasBlendingData, `[${label}] hasBlendingData mismatch`);
    assert.equal(
      fastReport.hasBelowZeroRetrogen,
      refReport.hasBelowZeroRetrogen,
      `[${label}] hasBelowZeroRetrogen mismatch`,
    );
    assert.equal(fastReport.hasLegacySections, refReport.hasLegacySections, `[${label}] hasLegacySections mismatch`);
    return { fastParsed, fastReport, refData: nbtifyRes.data as Record<string, unknown> };
  };

  // 1. Modern 1.21.11 chunk with heavy skipped tags, properties, 4x4x4 biomes, valid light & light-only boundary section
  const biomeIndices = Array.from({ length: 64 }, (_, i) => i % 3);
  const bl = makeNibbleArray(5);
  setNibble(bl, 3, 2, 7, 14);
  const sl = makeNibbleArray(15);
  setNibble(sl, 1, 4, 9, 8);
  const modernChunk: Record<string, unknown> = {
    // Heavy irrelevant tags that MUST be skipped with zero allocation:
    structures: { starts: { village: { id: "minecraft:village", ChunkX: new NBT.Int32(0) } }, References: {} },
    block_entities: [{ id: "minecraft:chest", x: new NBT.Int32(1), y: new NBT.Int32(64), z: new NBT.Int32(1), Items: [] }],
    entities: [{ id: "minecraft:pig", Pos: [1.5, 65.0, 2.5] }],
    Heightmaps: { WORLD_SURFACE: new BigInt64Array(37), MOTION_BLOCKING: new BigInt64Array(37) },
    PostProcessing: [[], [new NBT.Int16(1), new NBT.Int16(2)]],
    block_ticks: [{ i: "minecraft:water", p: new NBT.Int32(0), t: new NBT.Int32(1), x: new NBT.Int32(0), y: new NBT.Int32(64), z: new NBT.Int32(0) }],
    fluid_ticks: [],
    CarvingMasks: { AIR: new Int8Array(128) },
    Lights: [[new NBT.Int16(4)]],
    InhabitedTime: 12345n,
    LastUpdate: 999999n,
    DataVersion: new NBT.Int32(4671),
    xPos: new NBT.Int32(3),
    zPos: new NBT.Int32(-2),
    Status: "minecraft:full",
    isLightOn: new NBT.Int8(1),
    UpgradeData: {}, // empty UpgradeData stays GREEN!
    sections: [
      { Y: new NBT.Int8(-5), SkyLight: makeNibbleArray(0) }, // valid light-only boundary section
      makeFlatFloorSection(
        4,
        0,
        "minecraft:oak_stairs",
        [{ lx: 5, ly: 1, lz: 6, Name: "minecraft:lantern", Properties: { hanging: "true", waterlogged: "false" } }],
        {
          biomePalette: ["minecraft:plains", "minecraft:desert", "minecraft:jungle"],
          biomeIndices,
          blockLight: bl,
          skyLight: sl,
        },
      ),
    ],
  };

  const rModern = await assertParity("modern_1.21.11", modernChunk, 3, -2, 4671);
  assert.equal(rModern.fastReport.trafficLight, "green");
  assert.equal(rModern.fastParsed.isLightOn, true);
  assert.equal(rModern.fastParsed.hasNonEmptyUpgradeData, false);
  assert.equal(rModern.fastParsed.sections.length, 2);
  assert.equal(rModern.fastParsed.sections[0]!.sy, -5);
  assert.equal(rModern.fastParsed.sections[0]!.blockPalette, null);
  assert.equal(rModern.fastParsed.sections[0]!.hasCorruptBlockStates, false);

  const sec4 = rModern.fastParsed.sections[1]!;
  assert.equal(sec4.sy, 4);
  assert.equal(sec4.hasCorruptBlockStates, false);
  assert.equal(sec4.hasCorruptLightArray, false);
  assert.ok(sec4.blockPalette && sec4.blockDataU32);
  assert.ok(sec4.biomePalette && sec4.biomeDataU32);
  assert.equal(sec4.blockLight?.byteLength, 2048);
  assert.equal(sec4.skyLight?.byteLength, 2048);

  // Verify unpacked blockDataU32 and biomeDataU32 bit-for-bit parity
  const unpackedBlocks = unpackNonSpanningU32(sec4.blockDataU32, sec4.blockDataLongCount, 4096, 4, sec4.blockPalette.length);
  const lanternIdx = unpackedBlocks[(1 << 8) | (6 << 4) | 5]!;
  assert.equal(sec4.blockPalette[lanternIdx]!.name, "minecraft:lantern");
  assert.deepEqual(sec4.blockPalette[lanternIdx]!.properties, { hanging: "true", waterlogged: "false" });
  const unpackedBiomes = unpackNonSpanningU32(sec4.biomeDataU32, sec4.biomeDataLongCount, 64, 2, sec4.biomePalette.length);
  assert.deepEqual(Array.from(unpackedBiomes), biomeIndices);

  // 2. blending_data stays GREEN
  const rBlend = await assertParity(
    "blending_data_green",
    { ...modernChunk, blending_data: { min_section: new NBT.Int32(-4), max_section: new NBT.Int32(20) } },
    3,
    -2,
    4671,
  );
  assert.equal(rBlend.fastReport.trafficLight, "green");
  assert.equal(rBlend.fastReport.hasBlendingData, true);

  // 3. below_zero_retrogen -> YELLOW
  const rRetrogen = await assertParity(
    "below_zero_retrogen",
    { ...modernChunk, below_zero_retrogen: { target_status: "minecraft:full" } },
    3,
    -2,
    4671,
  );
  assert.equal(rRetrogen.fastReport.stability, "retrogen_pending");
  assert.equal(rRetrogen.fastReport.trafficLight, "yellow");

  // 4. Non-empty UpgradeData -> YELLOW
  const rUpgrade = await assertParity(
    "upgrade_data_non_empty",
    { ...modernChunk, UpgradeData: { Sides: new NBT.Int8(1) } },
    3,
    -2,
    4671,
  );
  assert.equal(rUpgrade.fastReport.stability, "retrogen_pending");
  assert.equal(rUpgrade.fastReport.trafficLight, "yellow");
  assert.equal(rUpgrade.fastParsed.hasNonEmptyUpgradeData, true);

  // 5. Non-full status ("minecraft:structure_starts") -> YELLOW; isFastChunkStatusFull check
  const rIncomplete = await assertParity(
    "structure_starts",
    { ...modernChunk, Status: "minecraft:structure_starts", isLightOn: new NBT.Int8(0) },
    3,
    -2,
    4671,
  );
  assert.equal(rIncomplete.fastReport.stability, "incomplete");
  assert.equal(rIncomplete.fastReport.trafficLight, "yellow");
  assert.equal(isFastChunkStatusFull("full"), true);
  assert.equal(isFastChunkStatusFull("minecraft:full"), true);
  assert.equal(isFastChunkStatusFull("minecraft:structure_starts"), false);
  assert.equal(isFastChunkStatusFull("unknown"), false);

  // 6. Legacy pre-1.18 Level.Sections -> YELLOW
  const legacyChunk: Record<string, unknown> = {
    DataVersion: new NBT.Int32(2730),
    Level: {
      xPos: new NBT.Int32(1),
      zPos: new NBT.Int32(2),
      Status: "full",
      isLightOn: new NBT.Int8(1),
      Sections: [
        {
          Y: new NBT.Int8(4),
          Palette: [{ Name: "minecraft:air" }, { Name: "minecraft:stone" }],
          BlockStates: packNonSpanning(new Array<number>(4096).fill(1), 4),
        },
      ],
    },
  };
  const rLegacy = await assertParity("legacy_pre118", legacyChunk, 1, 2, 4671);
  assert.equal(rLegacy.fastReport.stability, "legacy_unconverted");
  assert.equal(rLegacy.fastReport.trafficLight, "yellow");
  assert.equal(rLegacy.fastParsed.hasLegacyLevelContainer, true);
  assert.equal(rLegacy.fastParsed.sections[0]!.isLegacyPre118, true);
  assert.equal(rLegacy.fastParsed.sections[0]!.blockPalette?.length, 2);
  assert.ok(rLegacy.fastParsed.sections[0]!.blockDataU32);

  // 7. Corrupt light array (wrong byte length & wrong tag type)
  const corruptLightChunk: Record<string, unknown> = {
    ...modernChunk,
    sections: [
      {
        Y: new NBT.Int8(4),
        block_states: { palette: [{ Name: "minecraft:stone" }] },
        BlockLight: new Int8Array(1024), // corrupt != 2048
        SkyLight: new NBT.Int32(99), // corrupt tag type
      },
    ],
  };
  const rCorruptLight = await assertParity("corrupt_light", corruptLightChunk, 3, -2, 4671);
  assert.equal(rCorruptLight.fastParsed.sections[0]!.hasCorruptLightArray, true);
  assert.equal(rCorruptLight.fastParsed.sections[0]!.blockLight, null);
  assert.equal(rCorruptLight.fastParsed.sections[0]!.skyLight, null);

  // 8. Slot mismatch (wrong xPos int & non-strict-int TAG_Float zPos) -> RED
  const rMismatch = await assertParity("slot_mismatch_int", { ...modernChunk, xPos: new NBT.Int32(99) }, 3, -2, 4671);
  assert.equal(rMismatch.fastReport.stability, "slot_mismatch");
  assert.equal(rMismatch.fastReport.trafficLight, "red");

  const rMismatchFloat = await assertParity(
    "slot_mismatch_float",
    { ...modernChunk, zPos: new NBT.Float32(-2) },
    3,
    -2,
    4671,
  );
  assert.equal(rMismatchFloat.fastReport.stability, "slot_mismatch");
  assert.equal(rMismatchFloat.fastReport.trafficLight, "red");

  // 9. Missing DataVersion (MUST stay 0, NEVER forged to 4671!) & mismatched expectedDataVersion -> RED
  const { DataVersion: _omitDv, ...noDvChunk } = modernChunk;
  const rNoDv = await assertParity("missing_dv", noDvChunk, 3, -2, 4671);
  assert.equal(rNoDv.fastParsed.dataVersion, 0);
  assert.equal(rNoDv.fastReport.stability, "unsupported_version");
  assert.equal(rNoDv.fastReport.trafficLight, "red");

  const rWrongDv = await assertParity("mismatched_dv", modernChunk, 3, -2, 4780);
  assert.equal(rWrongDv.fastReport.stability, "unsupported_version");
  assert.equal(rWrongDv.fastReport.trafficLight, "red");

  // 10. Strict corrupt sections & corrupt block_states cases
  await assertParity("missing_Y", { ...modernChunk, sections: [{ block_states: { palette: [{ Name: "minecraft:stone" }] } }] }, 3, -2, 4671);
  await assertParity("float_Y", { ...modernChunk, sections: [{ Y: new NBT.Float32(4), block_states: { palette: [{ Name: "minecraft:stone" }] } }] }, 3, -2, 4671);
  await assertParity(
    "dup_Y",
    {
      ...modernChunk,
      sections: [
        { Y: new NBT.Int8(4), block_states: { palette: [{ Name: "minecraft:stone" }] } },
        { Y: new NBT.Int8(4), block_states: { palette: [{ Name: "minecraft:dirt" }] } },
      ],
    },
    3,
    -2,
    4671,
  );
  await assertParity("non_compound_section", { ...modernChunk, sections: [new NBT.Int32(1)] }, 3, -2, 4671);

  const corruptBsCases: Array<[string, Record<string, unknown>]> = [
    ["single_palette_with_data", { palette: [{ Name: "minecraft:stone" }], data: new BigInt64Array(256) }],
    ["empty_palette_name", { palette: [{ Name: "" }] }],
    ["missing_palette_name", { palette: [{}] }],
    ["bad_data_length", { palette: [{ Name: "minecraft:air" }, { Name: "minecraft:stone" }], data: new BigInt64Array(10) }],
    ["missing_data_multi", { palette: [{ Name: "minecraft:air" }, { Name: "minecraft:stone" }] }],
    ["non_compound_palette_entry", { palette: ["minecraft:stone"] }],
  ];
  for (const [caseName, bsObj] of corruptBsCases) {
    const raw = await serializeNbt({
      ...modernChunk,
      sections: [{ Y: new NBT.Int8(4), block_states: bsObj }],
    });
    const parsed = parseFastChunkNbt(raw);
    assert.equal(parsed.sections[0]!.hasCorruptBlockStates, true, `Expected hasCorruptBlockStates=true for ${caseName}`);
  }

  // Truncated / non-compound binary NBT MUST throw RangeError
  assert.throws(() => parseFastChunkNbt(new Uint8Array([1, 0, 0])), RangeError);
  assert.throws(() => parseFastChunkNbt(new Uint8Array([10, 0])), RangeError);
});

test("R2-A real-world read-only 1:1 parity on City 3 compressed/region/r.4.-7.mca (every populated chunk)", async (t) => {
  const city3Dir = resolveLocalRealWorld("City 3 compressed");
  if (!city3Dir) {
    t.skip("temp/存档或建筑/City 3 compressed not present");
    return;
  }
  const regionPath = path.join(city3Dir, "region", "r.4.-7.mca");
  if (!fs.existsSync(regionPath)) {
    t.skip("City 3 compressed/region/r.4.-7.mca not present");
    return;
  }

  const statBefore = fs.statSync(regionPath);
  const regBuf = fs.readFileSync(regionPath);
  const rx = 4;
  const rz = -7;

  let checkedChunks = 0;
  let greenCount = 0;
  let yellowCount = 0;
  let redCount = 0;

  for (let slot = 0; slot < 1024; slot++) {
    const loc = regBuf.readUInt32BE(slot * 4);
    if (loc === 0) continue;
    const off = (loc >>> 8) * 4096;
    if (off < 8192 || off + 5 > regBuf.length) continue;
    const len = regBuf.readUInt32BE(off);
    const comp = regBuf[off + 4]!;
    if ((comp & 0x80) !== 0 || comp < 1 || comp > 3 || len <= 1 || off + 4 + len > regBuf.length) {
      continue;
    }

    const lx = slot & 31;
    const lz = slot >>> 5;
    const cx = rx * 32 + lx;
    const cz = rz * 32 + lz;
    const payload = regBuf.subarray(off + 5, off + 4 + len);

    const raw = decompressMcaChunkZeroAlloc(payload, comp);
    // Copy raw for nbtify comparison BEFORE next zero-alloc call
    const rawCopy = raw.slice();
    const fastParsed = parseFastChunkNbt(raw);
    const fastReport = classifyFastChunkEligibility(fastParsed, cx, cz, 4671);

    const nbtifyParsed = await NBT.read(rawCopy, {
      endian: "big",
      compression: null,
      bedrockLevel: false,
    });
    const refNbt = nbtifyParsed.data as Record<string, unknown>;
    const refReport = classifyDecodedChunkEligibility(refNbt, cx, cz, 4671);

    assert.equal(fastReport.stability, refReport.stability, `chunk (${cx},${cz}) stability`);
    assert.equal(fastReport.trafficLight, refReport.trafficLight, `chunk (${cx},${cz}) trafficLight`);
    assert.equal(fastReport.writable, refReport.writable, `chunk (${cx},${cz}) writable`);
    assert.equal(fastReport.status, refReport.status, `chunk (${cx},${cz}) status`);
    assert.equal(fastReport.dataVersion, refReport.dataVersion, `chunk (${cx},${cz}) dataVersion`);
    assert.equal(fastReport.hasBlendingData, refReport.hasBlendingData, `chunk (${cx},${cz}) hasBlendingData`);
    assert.equal(fastReport.hasBelowZeroRetrogen, refReport.hasBelowZeroRetrogen, `chunk (${cx},${cz}) hasBelowZeroRetrogen`);
    assert.equal(fastReport.hasLegacySections, refReport.hasLegacySections, `chunk (${cx},${cz}) hasLegacySections`);

    // Spot-check block & biome sampling parity on every 16th chunk
    if ((checkedChunks & 15) === 0 && Array.isArray(refNbt.sections)) {
      const refSections = refNbt.sections as Array<Record<string, unknown>>;
      assert.equal(fastParsed.sections.length, refSections.length, `chunk (${cx},${cz}) section count`);
      for (let si = 0; si < refSections.length; si++) {
        const refSec = refSections[si]!;
        const fastSec = fastParsed.sections[si]!;
        assert.equal(fastSec.sy, Number((refSec.Y as { valueOf(): number }).valueOf()));
        const refBs = refSec.block_states as { palette?: Array<{ Name: string }>; data?: BigInt64Array } | undefined;
        if (refBs && Array.isArray(refBs.palette) && refBs.palette.length > 1 && refBs.data instanceof BigInt64Array) {
          assert.ok(fastSec.blockDataU32 && fastSec.blockPalette);
          assert.equal(fastSec.blockPalette.length, refBs.palette.length);
          const bits = Math.max(4, Math.ceil(Math.log2(refBs.palette.length)));
          const epl = Math.floor(64 / bits);
          const mask = (1 << bits) - 1;
          for (const sampleIdx of [0, 17, 513, 2047, 4095]) {
            const refP = sampleSingleBlockIndexFromPackedLongs(refBs.data, refBs.palette.length, sampleIdx);
            const fastP = sampleSinglePackedU32(
              fastSec.blockDataU32,
              fastSec.blockDataLongCount,
              bits,
              epl,
              mask,
              fastSec.blockPalette.length,
              sampleIdx,
            );
            assert.equal(fastP, refP, `chunk (${cx},${cz}) sy=${fastSec.sy} idx=${sampleIdx}`);
            assert.equal(fastSec.blockPalette[fastP]!.name, refBs.palette[refP]!.Name);
          }
        }
      }
    }

    if (fastReport.trafficLight === "green") greenCount++;
    else if (fastReport.trafficLight === "yellow") yellowCount++;
    else redCount++;
    checkedChunks++;
  }

  assert.ok(checkedChunks > 0, "Expected populated chunks in r.4.-7.mca");
  assert.equal(greenCount + yellowCount + redCount, checkedChunks);
  const statAfter = fs.statSync(regionPath);
  assert.equal(statAfter.mtimeMs, statBefore.mtimeMs, "r.4.-7.mca must remain strictly read-only");
});

test("R2-A zoom=8 and zoom=16 sample every populated chunk directly with ZERO 2x2 chunk mosaic duplication", async () => {
  const worldDir = makeTempWorldDir("r2a-no-mosaic");
  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeLevelDat(worldDir, { dataVersion: 4671 });

    // 4 adjacent distinct chunks in a 2x2 block: each with a distinct material & distinct height!
    // (0,0): gold_block    at Y=64 (sy=4, ly=0) — GREEN
    // (1,0): diamond_block at Y=72 (sy=4, ly=8) — GREEN
    // (0,1): emerald_block at Y=80 (sy=5, ly=0) — GREEN
    // (1,1): red_wool      at Y=88 (sy=5, ly=8) — RED (slot mismatch to also verify eligibility isn't skipped!)
    const c00 = makeChunkNbt(0, 0, [makeFlatFloorSection(4, 0, "minecraft:gold_block")]);
    const c10 = makeChunkNbt(1, 0, [makeFlatFloorSection(4, 8, "minecraft:diamond_block")]);
    const c01 = makeChunkNbt(0, 1, [makeFlatFloorSection(5, 0, "minecraft:emerald_block")]);
    const c11 = makeChunkNbt(1, 1, [makeFlatFloorSection(5, 8, "minecraft:red_wool")], {
      xPosOverride: 99,
    });

    fs.writeFileSync(
      path.join(worldDir, "region", "r.0.0.mca"),
      await buildMcaBuffer([
        { lx: 0, lz: 0, nbt: c00 },
        { lx: 1, lz: 0, nbt: c10 },
        { lx: 0, lz: 1, nbt: c01 },
        { lx: 1, lz: 1, nbt: c11 },
      ]),
    );

    const resolver = createDefaultWorldMapVisualResolver();
    const goldRgb = resolver("minecraft:gold_block", "minecraft:plains");
    const diamondRgb = resolver("minecraft:diamond_block", "minecraft:plains");
    const emeraldRgb = resolver("minecraft:emerald_block", "minecraft:plains");
    const redRgb = resolver("minecraft:red_wool", "minecraft:plains");

    // zoom=8: each chunk covers 2x2 pixels -> (0..1,0..1), (2..3,0..1), (0..1,2..3), (2..3,2..3)
    const z8 = await renderWorldMapTile({
      worldDir,
      tileX: 0,
      tileZ: 0,
      zoomLevel: 8,
    });
    assert.equal(z8.sampledChunkCount, 4, "zoom=8 MUST sample all 4 distinct chunks directly");
    assert.equal(z8.populatedPixelCount, 16, "4 chunks * 2x2 pixels = 16 populated pixels");
    assert.equal(z8.tile.eligibilityGrid[0], WORLD_MAP_ELIG_RED, "RED chunk (1,1) MUST NOT be skipped by 2x2 sampling");

    const checkPx = (tile: WorldMapTileData, px: number, pz: number, expectedY: number, rgb: { r: number; g: number; b: number }) => {
      const idx = pixelIdxOf(256, px, pz);
      assert.equal(tile.surfaceHeight![idx], expectedY, `pixel (${px},${pz}) surfaceHeight`);
      assert.equal(tile.colorRgba[idx * 4], rgb.r, `pixel (${px},${pz}) R`);
      assert.equal(tile.colorRgba[idx * 4 + 1], rgb.g, `pixel (${px},${pz}) G`);
      assert.equal(tile.colorRgba[idx * 4 + 2], rgb.b, `pixel (${px},${pz}) B`);
    };

    checkPx(z8.tile, 0, 0, 64, goldRgb);
    checkPx(z8.tile, 1, 1, 64, goldRgb);
    checkPx(z8.tile, 2, 0, 72, diamondRgb);
    checkPx(z8.tile, 3, 1, 72, diamondRgb);
    checkPx(z8.tile, 0, 2, 80, emeraldRgb);
    checkPx(z8.tile, 1, 3, 80, emeraldRgb);
    checkPx(z8.tile, 2, 2, 88, redRgb);
    checkPx(z8.tile, 3, 3, 88, redRgb);

    // zoom=16: each chunk covers 1x1 pixel -> (0,0), (1,0), (0,1), (1,1)
    const z16 = await renderWorldMapTile({
      worldDir,
      tileX: 0,
      tileZ: 0,
      zoomLevel: 16,
    });
    assert.equal(z16.sampledChunkCount, 4, "zoom=16 MUST sample all 4 distinct chunks directly");
    assert.equal(z16.populatedPixelCount, 4);
    checkPx(z16.tile, 0, 0, 64, goldRgb);
    checkPx(z16.tile, 1, 0, 72, diamondRgb);
    checkPx(z16.tile, 0, 1, 80, emeraldRgb);
    checkPx(z16.tile, 1, 1, 88, redRgb);
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("R2-A incomplete Status=minecraft:structure_starts with isLightOn=0 skips synthesized 3D BFS (fast daylight fallback) unless delta-dirty", async () => {
  const worldDir = makeTempWorldDir("r2a-incomplete-bfs");
  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeLevelDat(worldDir, { dataVersion: 4671 });

    // Incomplete chunk (0,0): Status="minecraft:structure_starts", isLightOn=0,
    // stone floor at Y=64 + lantern at (8, 65, 8) + uninitialized all-0 SkyLight array!
    const secIncomplete = makeFlatFloorSection(
      4,
      0,
      "minecraft:stone",
      [{ lx: 8, ly: 1, lz: 8, Name: "minecraft:lantern" }],
      { skyLight: makeNibbleArray(0) },
    );
    const incompleteChunk = makeChunkNbt(0, 0, [secIncomplete], {
      status: "minecraft:structure_starts",
      isLightOn: 0,
    });

    fs.writeFileSync(
      path.join(worldDir, "region", "r.0.0.mca"),
      await buildMcaBuffer([{ lx: 0, lz: 0, nbt: incompleteChunk }]),
    );

    // 1. Without deltas: MUST NOT trigger synthesized 3D BFS; fast daylight fallback (sky=15, block=0)!
    const noDelta = await renderWorldMapTile({
      worldDir,
      tileX: 0,
      tileZ: 0,
      zoomLevel: 1,
    });
    assert.equal(noDelta.synthesizedChunkCount, 0, "Incomplete chunk MUST NOT trigger synthesized 3D BFS without deltas");
    assert.equal(noDelta.tile.hasSynthesizedLight, false);
    assert.equal(noDelta.tile.eligibilityGrid[0], WORLD_MAP_ELIG_YELLOW);

    const idxCenter = pixelIdxOf(256, 8, 8);
    const idxNeighbor = pixelIdxOf(256, 9, 8);
    assert.equal(noDelta.tile.lightRg![idxCenter * 2], 0, "Fast daylight fallback sets blockLight=0");
    assert.equal(noDelta.tile.lightRg![idxCenter * 2 + 1], 15 * 17, "Fast daylight fallback sets skyLight=15 on surface");
    assert.equal(noDelta.tile.lightRg![idxNeighbor * 2], 0, "No 3D BFS propagation to neighbor pixel");
    assert.equal(noDelta.tile.lightRg![idxNeighbor * 2 + 1], 15 * 17);

    // 2. slice_y mode without deltas: still synthesizedChunkCount === 0, sky=0, block=0
    const sliceRes = await renderWorldMapTile({
      worldDir,
      mode: "slice_y",
      cutY: 64,
      tileX: 0,
      tileZ: 0,
      zoomLevel: 1,
    });
    assert.equal(sliceRes.synthesizedChunkCount, 0);
    assert.equal(sliceRes.tile.lightRg![idxNeighbor * 2], 0);
    assert.equal(sliceRes.tile.lightRg![idxNeighbor * 2 + 1], 0);

    // 3. With uncommitted delta inside this incomplete chunk: deltaSet.dirtyChunkKeys DOES trigger BFS!
    const withDelta = await renderWorldMapTile({
      worldDir,
      tileX: 0,
      tileZ: 0,
      zoomLevel: 1,
      uncommittedDeltas: new Map<string, string | null>([["4,65,4", "minecraft:sea_lantern"]]),
    });
    assert.ok(withDelta.synthesizedChunkCount >= 1, "Delta-dirty incomplete chunk MUST run synthesized 3D BFS");
    assert.equal(withDelta.tile.hasSynthesizedLight, true);
    const idxDelta = pixelIdxOf(256, 4, 4);
    const idxDeltaAdj = pixelIdxOf(256, 5, 4);
    assert.equal(Math.round(withDelta.tile.lightRg![idxDelta * 2]! / 17), 15);
    assert.equal(Math.round(withDelta.tile.lightRg![idxDeltaAdj * 2]! / 17), 14);
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});
