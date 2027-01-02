import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
} from "@renoblock/contracts";
import {
  createDefaultWorldMapVisualResolver,
  decodeRegionSlotBitmap,
  isRegionSlotBitSet,
  renderWorldMapTile,
  scanWorldMapOverview,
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
