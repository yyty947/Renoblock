import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync, zlibSync } from "fflate";
import * as NBT from "nbtify";
import {
  voxelIndex,
  VoxelPresence,
  type Bounds3,
} from "@renoblock/contracts";
import {
  classifyDecodedChunkEligibility,
  DEFAULT_MAX_VOXELS,
  extractWorldWindowToIr,
  readLitematic,
  resolveDimensionSubdirs,
  scanWorldRegionsProgressive,
  traceOutOfBoxBoundaryDeps,
  writeLitematic,
  type ScanWorldProgressEvent,
} from "../index.js";

// ---------------------------------------------------------------------------
// Synthetic Anvil .mca / level.dat test builders (purely in os.tmpdir())
// ---------------------------------------------------------------------------

interface SyntheticChunkSlotInput {
  readonly lx: number;
  readonly lz: number;
  readonly timestampSec?: number;
  readonly compressionType: 1 | 2 | 3 | number;
  readonly nbt?: Record<string, unknown>;
  readonly rawChunkOverride?: {
    readonly lengthField: number;
    readonly compressionByte: number;
    readonly payload?: Uint8Array;
  };
}

function packMcaNonSpanningBlockStates(
  indices: readonly number[],
  paletteLength: number,
): BigInt64Array {
  assert.equal(indices.length, 4096);
  const bitsPerEntry = Math.max(4, Math.ceil(Math.log2(Math.max(2, paletteLength))));
  const entriesPerLong = Math.floor(64 / bitsPerEntry);
  const longCount = Math.ceil(4096 / entriesPerLong);
  const out = new BigInt64Array(longCount);
  let idx = 0;
  for (let li = 0; li < longCount; li++) {
    let word = 0n;
    for (let j = 0; j < entriesPerLong && idx < 4096; j++, idx++) {
      word |= BigInt(indices[idx]!) << BigInt(j * bitsPerEntry);
    }
    out[li] = BigInt.asIntN(64, word);
  }
  return out;
}

function makeSection(
  sy: number,
  blocks: ReadonlyArray<{
    readonly lx: number;
    readonly ly: number;
    readonly lz: number;
    readonly Name: string;
    readonly Properties?: Record<string, string>;
  }>,
  fillBlock: { readonly Name: string; readonly Properties?: Record<string, string> } = {
    Name: "minecraft:air",
  },
): Record<string, unknown> {
  const palette: Array<{ Name: string; Properties?: Record<string, string> }> = [fillBlock];
  const paletteMap = new Map<string, number>();
  const keyOf = (b: { Name: string; Properties?: Record<string, string> }): string =>
    b.Properties
      ? `${b.Name}[${Object.keys(b.Properties)
          .sort()
          .map((k) => `${k}=${b.Properties![k]}`)
          .join(",")}]`
      : b.Name;
  paletteMap.set(keyOf(fillBlock), 0);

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
    indices[b.ly * 256 + b.lz * 16 + b.lx] = pIdx;
  }

  const blockStates: Record<string, unknown> = { palette };
  if (palette.length > 1) {
    blockStates.data = packMcaNonSpanningBlockStates(indices, palette.length);
  }
  return {
    Y: new NBT.Int8(sy),
    block_states: blockStates,
  };
}

async function buildSyntheticMcaBuffer(
  slots: readonly SyntheticChunkSlotInput[],
): Promise<Buffer> {
  const header = Buffer.alloc(8192);
  const sectorChunks: Buffer[] = [];
  let nextSector = 2;

  for (const slot of slots) {
    const slotIdx = slot.lx + slot.lz * 32;
    let bodyBuf: Buffer;

    if (slot.rawChunkOverride) {
      const payload = slot.rawChunkOverride.payload ?? new Uint8Array(0);
      bodyBuf = Buffer.alloc(5 + payload.byteLength);
      bodyBuf.writeUInt32BE(slot.rawChunkOverride.lengthField, 0);
      bodyBuf[4] = slot.rawChunkOverride.compressionByte;
      if (payload.byteLength > 0) {
        Buffer.from(payload).copy(bodyBuf, 5);
      }
    } else {
      assert.ok(slot.nbt, "Expected nbt payload for synthetic chunk");
      const rawNbt = await NBT.write(slot.nbt as unknown as NBT.RootTagLike, {
        endian: "big",
        compression: null,
        bedrockLevel: false,
        rootName: "",
      });
      let compressed: Uint8Array;
      if (slot.compressionType === 2) {
        compressed = zlibSync(rawNbt);
      } else if (slot.compressionType === 1) {
        compressed = gzipSync(rawNbt);
      } else {
        compressed = rawNbt;
      }
      bodyBuf = Buffer.alloc(5 + compressed.byteLength);
      bodyBuf.writeUInt32BE(compressed.byteLength + 1, 0);
      bodyBuf[4] = slot.compressionType;
      Buffer.from(compressed).copy(bodyBuf, 5);
    }

    const sectors = Math.max(1, Math.ceil(bodyBuf.length / 4096));
    const padded = Buffer.alloc(sectors * 4096);
    bodyBuf.copy(padded, 0);

    const loc = ((nextSector & 0xffffff) << 8) | (sectors & 0xff);
    header.writeUInt32BE(loc >>> 0, slotIdx * 4);
    header.writeUInt32BE((slot.timestampSec ?? 1700000000) >>> 0, 4096 + slotIdx * 4);
    sectorChunks.push(padded);
    nextSector += sectors;
  }

  return Buffer.concat([header, ...sectorChunks]);
}

async function writeSyntheticLevelDat(
  worldDir: string,
  levelName: string,
  dataVersion = 4671,
  versionName = "1.21.11",
): Promise<void> {
  const nbt = {
    Data: {
      LevelName: levelName,
      DataVersion: new NBT.Int32(dataVersion),
      Version: {
        Id: new NBT.Int32(dataVersion),
        Name: versionName,
        Series: "main",
        Snapshot: new NBT.Int8(0),
      },
    },
  };
  const raw = await NBT.write(nbt as unknown as NBT.RootTagLike, {
    endian: "big",
    compression: null,
    bedrockLevel: false,
    rootName: "",
  });
  fs.writeFileSync(path.join(worldDir, "level.dat"), gzipSync(raw));
}

function makeTempWorldDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `renoblock-${prefix}-`));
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

// ---------------------------------------------------------------------------
// Synthetic Self-Contained Unit Tests (Always Run)
// ---------------------------------------------------------------------------

test("resolveDimensionSubdirs maps overworld, nether, end, custom dimensions for legacy (<4780) and Java 26.1+ (>=4780), and rejects unsafe paths", () => {
  const root = path.resolve("/fake/world");
  // Legacy (undefined and <4780, e.g., 1.21.11 dv=4671)
  for (const legacyDv of [undefined, 4671, 4779] as const) {
    assert.deepEqual(resolveDimensionSubdirs(root, undefined, legacyDv), {
      dimensionId: "minecraft:overworld",
      regionDir: path.join(root, "region"),
      entitiesDir: path.join(root, "entities"),
      poiDir: path.join(root, "poi"),
    });
    assert.deepEqual(resolveDimensionSubdirs(root, "the_nether", legacyDv), {
      dimensionId: "minecraft:the_nether",
      regionDir: path.join(root, "DIM-1", "region"),
      entitiesDir: path.join(root, "DIM-1", "entities"),
      poiDir: path.join(root, "DIM-1", "poi"),
    });
    assert.deepEqual(resolveDimensionSubdirs(root, "minecraft:the_end", legacyDv), {
      dimensionId: "minecraft:the_end",
      regionDir: path.join(root, "DIM1", "region"),
      entitiesDir: path.join(root, "DIM1", "entities"),
      poiDir: path.join(root, "DIM1", "poi"),
    });
    assert.deepEqual(resolveDimensionSubdirs(root, "twilightforest:twilight_forest", legacyDv), {
      dimensionId: "twilightforest:twilight_forest",
      regionDir: path.join(root, "dimensions", "twilightforest", "twilight_forest", "region"),
      entitiesDir: path.join(root, "dimensions", "twilightforest", "twilight_forest", "entities"),
      poiDir: path.join(root, "dimensions", "twilightforest", "twilight_forest", "poi"),
    });
  }

  // Java 26.1+ (>=4780, e.g., 26.1 dv=4780 and 26.2 dv=4903): ALL dimensions under dimensions/<ns>/<path>/
  for (const modernDv of [4780, 4903] as const) {
    assert.deepEqual(resolveDimensionSubdirs(root, undefined, modernDv), {
      dimensionId: "minecraft:overworld",
      regionDir: path.join(root, "dimensions", "minecraft", "overworld", "region"),
      entitiesDir: path.join(root, "dimensions", "minecraft", "overworld", "entities"),
      poiDir: path.join(root, "dimensions", "minecraft", "overworld", "poi"),
    });
    assert.deepEqual(resolveDimensionSubdirs(root, "the_nether", modernDv), {
      dimensionId: "minecraft:the_nether",
      regionDir: path.join(root, "dimensions", "minecraft", "the_nether", "region"),
      entitiesDir: path.join(root, "dimensions", "minecraft", "the_nether", "entities"),
      poiDir: path.join(root, "dimensions", "minecraft", "the_nether", "poi"),
    });
    assert.deepEqual(resolveDimensionSubdirs(root, "minecraft:the_end", modernDv), {
      dimensionId: "minecraft:the_end",
      regionDir: path.join(root, "dimensions", "minecraft", "the_end", "region"),
      entitiesDir: path.join(root, "dimensions", "minecraft", "the_end", "entities"),
      poiDir: path.join(root, "dimensions", "minecraft", "the_end", "poi"),
    });
    assert.deepEqual(resolveDimensionSubdirs(root, "twilightforest:twilight_forest", modernDv), {
      dimensionId: "twilightforest:twilight_forest",
      regionDir: path.join(root, "dimensions", "twilightforest", "twilight_forest", "region"),
      entitiesDir: path.join(root, "dimensions", "twilightforest", "twilight_forest", "entities"),
      poiDir: path.join(root, "dimensions", "twilightforest", "twilight_forest", "poi"),
    });
  }

  assert.throws(() => resolveDimensionSubdirs(root, "mod:../escape"), RangeError);
  assert.throws(() => resolveDimensionSubdirs(root, "mod:../escape", 4903), RangeError);
});

test("synthetic .mca: Java 26.2 (dv=4903) migrated dimensions/minecraft/{overworld,the_nether}/ scanned & extracted cleanly", async () => {
  const worldDir = makeTempWorldDir("java262-migrated-dims");
  try {
    const owRegionDir = path.join(worldDir, "dimensions", "minecraft", "overworld", "region");
    const netherRegionDir = path.join(worldDir, "dimensions", "minecraft", "the_nether", "region");
    fs.mkdirSync(owRegionDir, { recursive: true });
    fs.mkdirSync(netherRegionDir, { recursive: true });
    await writeSyntheticLevelDat(worldDir, "Java262World", 4903, "26.2");

    const owChunk = {
      DataVersion: new NBT.Int32(4903),
      Status: "minecraft:full",
      xPos: new NBT.Int32(0),
      zPos: new NBT.Int32(0),
      sections: [makeSection(4, [{ lx: 1, ly: 0, lz: 1, Name: "minecraft:cinnabar_bricks" }])],
    };
    const netherChunk = {
      DataVersion: new NBT.Int32(4903),
      Status: "minecraft:full",
      xPos: new NBT.Int32(0),
      zPos: new NBT.Int32(0),
      sections: [makeSection(4, [{ lx: 2, ly: 0, lz: 2, Name: "minecraft:sulfur" }])],
    };
    fs.writeFileSync(
      path.join(owRegionDir, "r.0.0.mca"),
      await buildSyntheticMcaBuffer([{ lx: 0, lz: 0, compressionType: 2, nbt: owChunk }]),
    );
    fs.writeFileSync(
      path.join(netherRegionDir, "r.0.0.mca"),
      await buildSyntheticMcaBuffer([{ lx: 0, lz: 0, compressionType: 2, nbt: netherChunk }]),
    );

    const owScan = await scanWorldRegionsProgressive(worldDir);
    assert.equal(owScan.dataVersion, 4903);
    assert.equal(owScan.regionCount, 1);
    assert.equal(owScan.regionDir, owRegionDir);

    const owExt = await extractWorldWindowToIr(worldDir, {
      min: { x: 0, y: 64, z: 0 },
      max: { x: 3, y: 65, z: 3 },
    });
    assert.equal(owExt.ir.dataVersion, 4903);
    assert.equal(owExt.ir.versionId, "26.2");
    const cinnIdx = voxelIndex(1, 0, 1, owExt.ir.size);
    assert.equal(owExt.ir.palette[owExt.ir.paletteIndices[cinnIdx]!]!.blockId, "minecraft:cinnabar_bricks");

    const netherExt = await extractWorldWindowToIr(
      worldDir,
      { min: { x: 0, y: 64, z: 0 }, max: { x: 3, y: 65, z: 3 } },
      { dimensionId: "minecraft:the_nether" },
    );
    assert.equal(netherExt.dimensionId, "minecraft:the_nether");
    const sulfIdx = voxelIndex(2, 0, 2, netherExt.ir.size);
    assert.equal(netherExt.ir.palette[netherExt.ir.paletteIndices[sulfIdx]!]!.blockId, "minecraft:sulfur");
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("synthetic .mca: missing chunk slot -> missing_slot & VoxelPresence.UNSET (never AIR)", async () => {
  const worldDir = makeTempWorldDir("missing-slot");
  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeSyntheticLevelDat(worldDir, "MissingSlotWorld");

    // Populate ONLY chunk (0,0); chunk (1,0) slot is intentionally left empty (loc=0)
    const fullChunk = {
      DataVersion: new NBT.Int32(4671),
      Status: "minecraft:full",
      xPos: new NBT.Int32(0),
      zPos: new NBT.Int32(0),
      sections: [
        makeSection(4, [{ lx: 0, ly: 0, lz: 0, Name: "minecraft:stone_bricks" }]),
      ],
      block_entities: [],
      block_ticks: [],
      fluid_ticks: [],
    };
    const mca = await buildSyntheticMcaBuffer([
      { lx: 0, lz: 0, compressionType: 2, nbt: fullChunk },
    ]);
    fs.writeFileSync(path.join(worldDir, "region", "r.0.0.mca"), mca);

    const bounds: Bounds3 = {
      min: { x: 0, y: 64, z: 0 },
      max: { x: 20, y: 66, z: 3 },
    };
    const res = await extractWorldWindowToIr(worldDir, bounds);

    assert.equal(res.missingChunkSlotCount, 1);
    assert.equal(res.corruptChunkCount, 0);
    assert.equal(res.incompleteChunkCount, 0);
    assert.equal(res.coverage.length, 1);
    assert.equal(res.coverage[0]!.dataState, "missing_slot");
    assert.equal(res.coverage[0]!.boundarySource, "likely_ungenerated");
    assert.deepEqual(res.coverage[0]!.bounds, {
      min: { x: 16, y: 64, z: 0 },
      max: { x: 20, y: 66, z: 3 },
    });

    // Chunk (0,0): (0,64,0) is BLOCK, (1,64,0) is verified AIR
    assert.equal(res.ir.presence[voxelIndex(0, 0, 0, res.ir.size)], VoxelPresence.BLOCK);
    assert.equal(res.ir.presence[voxelIndex(1, 0, 0, res.ir.size)], VoxelPresence.AIR);

    // Chunk (1,0) missing slot: EVERY voxel MUST be UNSET (0), NEVER AIR (1)!
    for (let y = 0; y < res.ir.size.y; y++) {
      for (let z = 0; z < res.ir.size.z; z++) {
        for (let x = 16; x <= 20; x++) {
          const pres = res.ir.presence[voxelIndex(x, y, z, res.ir.size)];
          assert.equal(pres, VoxelPresence.UNSET, `Missing chunk voxel (${x},${y},${z}) must be UNSET`);
        }
      }
    }
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("synthetic .mca: incomplete chunk (Status: minecraft:structure_starts) flagged cleanly without safe AIR", async () => {
  const worldDir = makeTempWorldDir("incomplete-chunk");
  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeSyntheticLevelDat(worldDir, "IncompleteWorld");

    const fullChunk = {
      DataVersion: new NBT.Int32(4671),
      Status: "minecraft:full",
      xPos: new NBT.Int32(0),
      zPos: new NBT.Int32(0),
      sections: [makeSection(4, [{ lx: 2, ly: 0, lz: 2, Name: "minecraft:oak_planks" }])],
    };
    const incompleteChunk = {
      DataVersion: new NBT.Int32(4671),
      Status: "minecraft:structure_starts",
      xPos: new NBT.Int32(1),
      zPos: new NBT.Int32(0),
      sections: [
        // Single-entry all-air section inside an ungenerated structure_starts chunk
        makeSection(4, [], { Name: "minecraft:air" }),
      ],
    };
    const mca = await buildSyntheticMcaBuffer([
      { lx: 0, lz: 0, compressionType: 2, nbt: fullChunk },
      { lx: 1, lz: 0, compressionType: 1, nbt: incompleteChunk }, // gzip compression
    ]);
    fs.writeFileSync(path.join(worldDir, "region", "r.0.0.mca"), mca);

    const bounds: Bounds3 = {
      min: { x: 0, y: 64, z: 0 },
      max: { x: 19, y: 65, z: 3 },
    };
    const res = await extractWorldWindowToIr(worldDir, bounds);

    assert.equal(res.incompleteChunkCount, 1);
    assert.equal(res.chunkStatusCounts["minecraft:full"], 1);
    assert.equal(res.chunkStatusCounts["minecraft:structure_starts"], 1);
    const incCov = res.coverage.find((c) => c.evidenceNote === "chunk_status:minecraft:structure_starts");
    assert.ok(incCov, "Expected CoverageRegionSpec with evidenceNote=chunk_status:minecraft:structure_starts");
    assert.equal(incCov.dataState, "unloaded");
    assert.equal(incCov.boundarySource, "likely_ungenerated");

    // Incomplete chunk's air section MUST stay VoxelPresence.UNSET (never AIR!)
    for (let y = 0; y < res.ir.size.y; y++) {
      for (let z = 0; z < res.ir.size.z; z++) {
        for (let x = 16; x <= 19; x++) {
          assert.equal(
            res.ir.presence[voxelIndex(x, y, z, res.ir.size)],
            VoxelPresence.UNSET,
            `Incomplete chunk voxel (${x},${y},${z}) must not be treated as safe AIR`,
          );
        }
      }
    }
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("synthetic .mca: truncated <8192B file, external .mcc (0x82), unknown compression & mod dirs handled safely", async () => {
  const worldDir = makeTempWorldDir("corrupt-mcc");
  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    // Add third-party mod folder (must be strictly ignored)
    fs.mkdirSync(path.join(worldDir, "voxy"), { recursive: true });
    fs.writeFileSync(path.join(worldDir, "voxy", "r.99.99.mca"), Buffer.from("not-a-region"));
    await writeSyntheticLevelDat(worldDir, "CorruptTestWorld");

    // 1. Truncated < 8192 byte region file r.1.0.mca
    fs.writeFileSync(path.join(worldDir, "region", "r.1.0.mca"), Buffer.alloc(128));

    // 2. r.0.0.mca containing 1 valid chunk (0,0), 1 external .mcc chunk (1,0, comp=0x82), 1 unknown compression (2,0, comp=99)
    const validChunk = {
      DataVersion: new NBT.Int32(4671),
      Status: "minecraft:full",
      xPos: new NBT.Int32(0),
      zPos: new NBT.Int32(0),
      sections: [makeSection(4, [{ lx: 0, ly: 0, lz: 0, Name: "minecraft:copper_block" }])],
    };
    const mca = await buildSyntheticMcaBuffer([
      { lx: 0, lz: 0, compressionType: 2, nbt: validChunk },
      {
        lx: 1,
        lz: 0,
        compressionType: 0x82,
        rawChunkOverride: { lengthField: 1, compressionByte: 0x82 },
      },
      {
        lx: 2,
        lz: 0,
        compressionType: 99,
        rawChunkOverride: { lengthField: 5, compressionByte: 99, payload: new Uint8Array([1, 2, 3, 4]) },
      },
    ]);
    fs.writeFileSync(path.join(worldDir, "region", "r.0.0.mca"), mca);

    const progressEvents: ScanWorldProgressEvent[] = [];
    const scan = await scanWorldRegionsProgressive(worldDir, {
      maxRegionsToSample: 2,
      onProgress: (ev) => progressEvents.push(ev),
    });

    assert.equal(scan.levelName, "CorruptTestWorld");
    assert.equal(scan.dataVersion, 4671);
    assert.equal(scan.regionCount, 2); // voxy/ ignored!
    assert.equal(scan.validRegionCount, 1);
    assert.equal(scan.populatedChunkSlots, 3);
    assert.ok(progressEvents.some((e) => e.phase === "done"));

    // Truncated file & .mcc / unknown compression must both surface as corrupt_or_unsupported with zero crash
    assert.ok(
      scan.corruptRegions.some((c) => c.fileName === "r.1.0.mca" && c.reason === "truncated_region_file"),
      "Truncated r.1.0.mca should be reported in corruptRegions",
    );
    assert.ok(
      scan.corruptRegions.some((c) => c.fileName === "r.0.0.mca" && c.corruptChunkCount === 2),
      "External .mcc + unknown compression chunks in r.0.0.mca should be counted",
    );
    const corruptCov = scan.coverage.filter((c) => c.dataState === "corrupt_or_unsupported");
    assert.ok(corruptCov.length >= 3, `Expected >= 3 corrupt_or_unsupported coverage entries, got ${corruptCov.length}`);
    assert.ok(corruptCov.some((c) => c.evidenceNote?.includes("external_mcc_chunk")));
    assert.ok(corruptCov.some((c) => c.evidenceNote?.includes("unsupported_compression")));

    // Sampled summary carries candidateHintsOnly: true
    const r00 = scan.regionSummaries.find((r) => r.fileName === "r.0.0.mca")!;
    assert.ok(r00.sample, "r.0.0.mca should be sampled");
    assert.equal(r00.sample.candidateHintsOnly, true);
    assert.equal(r00.sample.candidateBlockCounts["minecraft:copper_block"], 1);
    assert.equal(r00.sample.surfaceYBand.nonAirSectionCount, 1);

    // Extracting across valid (0,0) + .mcc (1,0) + unknown (2,0) leaves corrupt chunks UNSET
    const ext = await extractWorldWindowToIr(worldDir, {
      min: { x: 0, y: 64, z: 0 },
      max: { x: 35, y: 64, z: 1 },
    });
    assert.equal(ext.corruptChunkCount, 2);
    assert.equal(ext.ir.presence[voxelIndex(0, 0, 0, ext.ir.size)], VoxelPresence.BLOCK);
    assert.equal(ext.ir.presence[voxelIndex(16, 0, 0, ext.ir.size)], VoxelPresence.UNSET);
    assert.equal(ext.ir.presence[voxelIndex(32, 0, 0, ext.ir.size)], VoxelPresence.UNSET);
    assert.equal(
      ext.coverage.filter((c) => c.dataState === "corrupt_or_unsupported").length,
      2,
    );
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("synthetic .mca: lossless blocks + chest BE + 1.21.5+ painting entity + ticks round-trip through writeLitematic/readLitematic", async () => {
  const worldDir = makeTempWorldDir("full-roundtrip");
  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    fs.mkdirSync(path.join(worldDir, "entities"), { recursive: true });
    await writeSyntheticLevelDat(worldDir, "RoundTripWorld");

    // Place blocks around world (10..15, 64..67, 20..25) inside chunk (0, 1) -> lx=10..15, lz=4..9
    const chunk01 = {
      DataVersion: new NBT.Int32(4671),
      Status: "minecraft:full",
      xPos: new NBT.Int32(0),
      zPos: new NBT.Int32(1),
      sections: [
        makeSection(4, [
          { lx: 11, ly: 0, lz: 5, Name: "minecraft:stone_bricks" },
          {
            lx: 12,
            ly: 1,
            lz: 6,
            Name: "minecraft:chest",
            Properties: { facing: "north", type: "single", waterlogged: "false" },
          },
          { lx: 13, ly: 2, lz: 7, Name: "minecraft:deepslate_bricks" },
        ]),
      ],
      block_entities: [
        {
          id: "minecraft:chest",
          x: new NBT.Int32(12),
          y: new NBT.Int32(65),
          z: new NBT.Int32(22),
          CustomName: '{"text":"DO NOT LEAK PROMPT"}',
          Items: [
            { Slot: new NBT.Int8(0), id: "minecraft:diamond", count: new NBT.Int32(7) },
          ],
        },
        // Out-of-bounds BE must be excluded
        {
          id: "minecraft:chest",
          x: new NBT.Int32(2),
          y: new NBT.Int32(65),
          z: new NBT.Int32(22),
          Items: [],
        },
      ],
      block_ticks: [
        { i: "minecraft:repeater", x: new NBT.Int32(11), y: new NBT.Int32(65), z: new NBT.Int32(21), t: new NBT.Int32(2), p: new NBT.Int32(0) },
      ],
      fluid_ticks: [
        { i: "minecraft:water", x: new NBT.Int32(12), y: new NBT.Int32(64), z: new NBT.Int32(21), t: new NBT.Int32(5), p: new NBT.Int32(0) },
      ],
    };

    const entChunk01 = {
      DataVersion: new NBT.Int32(4671),
      Position: new Int32Array([0, 1]),
      Entities: [
        {
          id: "minecraft:painting",
          UUID: new Int32Array([1, 2, 3, 4]),
          Pos: [13.5, 66.5, 22.03125],
          block_pos: new Int32Array([13, 66, 22]),
          facing: new NBT.Int8(2), // north
          variant: "minecraft:kebab",
        },
        // Out-of-bounds entity must be excluded
        {
          id: "minecraft:sheep",
          UUID: new Int32Array([9, 9, 9, 9]),
          Pos: [1.5, 65.0, 22.5],
        },
      ],
    };

    const terrainMca = await buildSyntheticMcaBuffer([
      { lx: 0, lz: 1, compressionType: 2, nbt: chunk01 },
    ]);
    const entityMca = await buildSyntheticMcaBuffer([
      { lx: 0, lz: 1, compressionType: 2, nbt: entChunk01 },
    ]);
    fs.writeFileSync(path.join(worldDir, "region", "r.0.0.mca"), terrainMca);
    fs.writeFileSync(path.join(worldDir, "entities", "r.0.0.mca"), entityMca);

    const bounds: Bounds3 = {
      min: { x: 10, y: 64, z: 20 },
      max: { x: 15, y: 67, z: 25 },
    };
    const res = await extractWorldWindowToIr(worldDir, bounds);

    assert.deepEqual(res.origin, bounds.min);
    assert.deepEqual(res.ir.originalFrame.originalPosition, bounds.min);
    assert.deepEqual(res.ir.originalFrame.negativeShift, { x: 0, y: 0, z: 0 });
    assert.equal(res.ir.originalFrame.litematicVersion, 7);
    assert.equal(res.ir.dataVersion, 4671);
    assert.equal(res.preservedBlockEntityCount, 1);
    assert.equal(res.preservedEntityCount, 1);
    assert.equal(res.preservedBlockTickCount, 1);
    assert.equal(res.preservedFluidTickCount, 1);

    // Local coordinates check (world - bounds.min)
    const chestBe = res.ir.sidecar.blockEntities[0]!;
    assert.deepEqual(chestBe.pos, { x: 2, y: 1, z: 2 });
    assert.equal(chestBe.meta.isNonEmpty, true);
    assert.equal(chestBe.meta.itemCategoryBuckets?.valuables, 7);
    assert.equal(JSON.stringify(chestBe.meta).includes("DO NOT LEAK"), false);

    const painting = res.ir.sidecar.entities[0]!;
    assert.equal(painting.meta.id, "minecraft:painting");
    assert.equal(painting.meta.anchor.kind, "block_pos");
    assert.deepEqual(painting.meta.anchor.pos, { x: 3, y: 2, z: 2 });
    assert.equal(painting.meta.facing, "north");

    // Round-trip through writeLitematic + readLitematic!
    const litematicBytes = await writeLitematic(res.ir);
    const reread = await readLitematic(litematicBytes);
    assert.deepEqual(reread.originalFrame.originalPosition, bounds.min);
    assert.deepEqual(reread.size, res.ir.size);
    assert.equal(reread.sidecar.blockEntities.length, 1);
    assert.deepEqual(reread.sidecar.blockEntities[0]!.pos, { x: 2, y: 1, z: 2 });
    assert.equal(reread.sidecar.entities.length, 1);
    assert.deepEqual(reread.sidecar.entities[0]!.meta.anchor.pos, { x: 3, y: 2, z: 2 });

    // Every block matches 1:1
    const chestIdx = voxelIndex(2, 1, 2, reread.size);
    assert.equal(reread.presence[chestIdx], VoxelPresence.BLOCK);
    assert.equal(reread.palette[reread.paletteIndices[chestIdx]!]!.blockId, "minecraft:chest");
    const brickIdx = voxelIndex(3, 2, 3, reread.size);
    assert.equal(reread.palette[reread.paletteIndices[brickIdx]!]!.blockId, "minecraft:deepslate_bricks");

    // includeEntities: false omits entities while preserving blocks & BEs
    const noEnt = await extractWorldWindowToIr(worldDir, bounds, { includeEntities: false });
    assert.equal(noEnt.preservedEntityCount, 0);
    assert.equal(noEnt.preservedBlockEntityCount, 1);

    // VOXEL_LIMIT_EXCEEDED check
    await assert.rejects(
      () =>
        extractWorldWindowToIr(worldDir, {
          min: { x: 0, y: 0, z: 0 },
          max: { x: 199, y: 199, z: 199 }, // 8,000,000 > DEFAULT_MAX_VOXELS (2,500,000)
        }),
      (err: unknown) => {
        assert.ok(err instanceof RangeError);
        assert.match(err.message, /VOXEL_LIMIT_EXCEEDED/);
        assert.match(err.message, /8000000/);
        assert.match(err.message, new RegExp(String(DEFAULT_MAX_VOXELS)));
        assert.match(err.message, /\[0,0,0\]\.\.\[199,199,199\]/);
        return true;
      },
    );
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("synthetic .mca: 5-bit non-spanning packing (17+ palette entries), single-entry solid section (no data), and DIM-1 nether routing", async () => {
  const worldDir = makeTempWorldDir("packing-nether");
  try {
    fs.mkdirSync(path.join(worldDir, "DIM-1", "region"), { recursive: true });
    await writeSyntheticLevelDat(worldDir, "NetherPackingWorld");

    // Build 18 distinct block IDs in section Y=4 (19 palette entries with air => 5 bits/entry, 12 per 64-bit long!)
    const distinctBlocks = Array.from({ length: 18 }, (_, i) => ({
      lx: i % 16,
      ly: Math.floor(i / 16),
      lz: 0,
      Name: `minecraft:test_block_${i}`,
    }));
    // Section Y=3: single-entry solid palette (minecraft:netherrack) with data omitted!
    const singleSolidSec = makeSection(3, [], { Name: "minecraft:netherrack" });
    assert.equal((singleSolidSec.block_states as Record<string, unknown>).data, undefined);

    // Place chunk at negative chunk coords (-1, -1) => region r.-1.-1.mca, local slot (31, 31)
    const chunkNeg = {
      DataVersion: new NBT.Int32(4671),
      Status: "minecraft:full",
      xPos: new NBT.Int32(-1),
      zPos: new NBT.Int32(-1),
      sections: [singleSolidSec, makeSection(4, distinctBlocks)],
    };
    const mca = await buildSyntheticMcaBuffer([
      { lx: 31, lz: 31, compressionType: 2, nbt: chunkNeg },
    ]);
    fs.writeFileSync(path.join(worldDir, "DIM-1", "region", "r.-1.-1.mca"), mca);

    const scan = await scanWorldRegionsProgressive(worldDir, {
      dimensionId: "minecraft:the_nether",
      maxRegionsToSample: 1,
    });
    assert.equal(scan.dimensionId, "minecraft:the_nether");
    assert.equal(scan.regionCount, 1);
    assert.equal(scan.populatedChunkSlots, 1);
    assert.equal(scan.regionSummaries[0]!.sample?.candidateHintsOnly, true);
    assert.equal(scan.regionSummaries[0]!.sample?.candidateBlockCounts["minecraft:netherrack"], 1);

    // Extract across Y=63 (single-entry netherrack) and Y=64..65 (5-bit packed distinct blocks) in negative world coords [-16..-1, 63..65, -16..-16]
    const ext = await extractWorldWindowToIr(
      worldDir,
      {
        min: { x: -16, y: 63, z: -16 },
        max: { x: -1, y: 65, z: -16 },
      },
      { dimensionId: "the_nether" },
    );
    assert.equal(ext.dimensionId, "minecraft:the_nether");
    assert.equal(ext.missingChunkSlotCount, 0);
    assert.equal(ext.corruptChunkCount, 0);

    // Y=63 (local y=0) MUST be minecraft:netherrack across all 16 X positions (single-entry omitted data)
    for (let x = 0; x < 16; x++) {
      const idx = voxelIndex(x, 0, 0, ext.ir.size);
      assert.equal(ext.ir.presence[idx], VoxelPresence.BLOCK);
      assert.equal(ext.ir.palette[ext.ir.paletteIndices[idx]!]!.blockId, "minecraft:netherrack");
    }

    // Y=64..65 (local y=1..2) MUST match all 18 5-bit non-spanning packed blocks!
    for (let i = 0; i < 18; i++) {
      const lx = i % 16;
      const ly = 1 + Math.floor(i / 16);
      const idx = voxelIndex(lx, ly, 0, ext.ir.size);
      assert.equal(ext.ir.presence[idx], VoxelPresence.BLOCK);
      assert.equal(
        ext.ir.palette[ext.ir.paletteIndices[idx]!]!.blockId,
        `minecraft:test_block_${i}`,
        `5-bit non-spanning entry ${i} mismatch`,
      );
    }
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("synthetic .mca: traceOutOfBoxBoundaryDeps catches 20-block vertical wall column to observer, rail corridor, and redstone circuit", async () => {
  const worldDir = makeTempWorldDir("boundary-deps");
  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeSyntheticLevelDat(worldDir, "BoundaryDepsWorld");

    // Crop box: X[0..15], Y[60..67], Z[0..15] (chunk 0,0)
    // 1. Vertical cobblestone_wall column at (5, Y, 5):
    //    Y=60 (inside box on bottom face) + Y=59..40 (20 wall blocks outside!) + minecraft:observer at (5, 39, 5) facing up!
    // 2. Rail corridor at (15, 62, 8) exiting +X into chunk (1,0) from X=16..20
    // 3. Redstone wire at (0, 62, 10) exiting -X into missing chunk (-1,0) -> truncatedByMissingChunk=true
    const sec2Blocks: Array<{ lx: number; ly: number; lz: number; Name: string; Properties?: Record<string, string> }> = [];
    // Section Y=2 covers world Y=32..47: observer at Y=39 (ly=7), wall at Y=40..47 (ly=8..15)
    sec2Blocks.push({ lx: 5, ly: 7, lz: 5, Name: "minecraft:observer", Properties: { facing: "up", powered: "false" } });
    for (let ly = 8; ly <= 15; ly++) {
      sec2Blocks.push({ lx: 5, ly, lz: 5, Name: "minecraft:cobblestone_wall" });
    }
    // Section Y=3 covers world Y=48..63: wall at Y=48..60 (ly=0..12)
    const sec3Blocks: Array<{ lx: number; ly: number; lz: number; Name: string; Properties?: Record<string, string> }> = [];
    for (let ly = 0; ly <= 12; ly++) {
      sec3Blocks.push({ lx: 5, ly, lz: 5, Name: "minecraft:cobblestone_wall" });
    }
    // Rail at (15, 62, 8) -> ly=14
    sec3Blocks.push({ lx: 15, ly: 14, lz: 8, Name: "minecraft:powered_rail" });
    // Redstone wire at (0, 62, 10) -> ly=14 (adjacent to missing chunk -1,0)
    sec3Blocks.push({ lx: 0, ly: 14, lz: 10, Name: "minecraft:redstone_wire" });

    const chunk00 = {
      DataVersion: new NBT.Int32(4671),
      Status: "minecraft:full",
      xPos: new NBT.Int32(0),
      zPos: new NBT.Int32(0),
      sections: [makeSection(2, sec2Blocks), makeSection(3, sec3Blocks), makeSection(4, [])],
    };

    // Outside neighbor chunk (1,0): 5 rails at X=16..20, Y=62, Z=8
    const chunk10 = {
      DataVersion: new NBT.Int32(4671),
      Status: "minecraft:full",
      xPos: new NBT.Int32(1),
      zPos: new NBT.Int32(0),
      sections: [
        makeSection(3, [
          { lx: 0, ly: 14, lz: 8, Name: "minecraft:rail" },
          { lx: 1, ly: 14, lz: 8, Name: "minecraft:rail" },
          { lx: 2, ly: 14, lz: 8, Name: "minecraft:rail" },
          { lx: 3, ly: 14, lz: 8, Name: "minecraft:rail" },
          { lx: 4, ly: 14, lz: 8, Name: "minecraft:detector_rail" },
        ]),
      ],
    };

    const mca = await buildSyntheticMcaBuffer([
      { lx: 0, lz: 0, compressionType: 2, nbt: chunk00 },
      { lx: 1, lz: 0, compressionType: 2, nbt: chunk10 },
    ]);
    fs.writeFileSync(path.join(worldDir, "region", "r.0.0.mca"), mca);

    const bounds: Bounds3 = {
      min: { x: 0, y: 60, z: 0 },
      max: { x: 15, y: 67, z: 15 },
    };
    const trace = await traceOutOfBoxBoundaryDeps(worldDir, bounds);

    assert.ok(trace.inspectedBoundaryBlocks > 0);
    assert.equal(trace.outsideChunksLoaded, 1); // Only chunk (1,0) loaded outside bounds

    const wallDep = trace.dependencies.find((d) => d.kind === "vertical_wall_signal_column");
    assert.ok(wallDep, "Expected vertical_wall_signal_column dependency");
    assert.equal(wallDep.face, "down");
    assert.deepEqual(wallDep.entryPosWorld, { x: 5, y: 60, z: 5 });
    assert.deepEqual(wallDep.entryPosLocal, { x: 5, y: 0, z: 5 });
    assert.equal(wallDep.outsideLength, 20);
    assert.equal(wallDep.terminalBlockId, "minecraft:observer");
    assert.deepEqual(wallDep.terminalPosWorld, { x: 5, y: 39, z: 5 });
    assert.equal(wallDep.hasObserverOrRedstoneReceiver, true);
    assert.equal(wallDep.truncatedByMissingChunk, false);
    assert.equal(wallDep.truncatedByBudget, false);
    assert.equal(wallDep.terminationReason, "receiver_found");

    const railDep = trace.dependencies.find((d) => d.kind === "rail_corridor");
    assert.ok(railDep, "Expected rail_corridor dependency");
    assert.equal(railDep.face, "east");
    assert.deepEqual(railDep.entryPosWorld, { x: 15, y: 62, z: 8 });
    assert.equal(railDep.outsideLength, 5);
    assert.equal(railDep.terminalBlockId, "minecraft:detector_rail");
    assert.deepEqual(railDep.terminalPosWorld, { x: 20, y: 62, z: 8 });
    assert.equal(railDep.hasObserverOrRedstoneReceiver, true);
    assert.equal(railDep.truncatedByBudget, false);
    assert.equal(railDep.terminationReason, "receiver_found");

    const rsDep = trace.dependencies.find((d) => d.kind === "redstone_circuit");
    assert.ok(rsDep, "Expected truncated redstone_circuit dependency into missing chunk (-1,0)");
    assert.equal(rsDep.face, "west");
    assert.equal(rsDep.truncatedByMissingChunk, true);
    assert.equal(rsDep.truncatedByBudget, false);
    assert.equal(rsDep.terminationReason, "missing_chunk");
    assert.equal(trace.truncatedByMissingChunkCount, 1);
    assert.equal(trace.truncatedByBudgetCount, 0);
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("synthetic .mca (P0-03): traceOutOfBoxBoundaryDeps strictly distinguishes receiver_found, natural_end, budget_exhausted, and missing_chunk", async () => {
  const worldDir = makeTempWorldDir("boundary-termination-reasons");
  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeSyntheticLevelDat(worldDir, "TerminationReasonsWorld");

    // Crop box: X[0..15], Y[60..67], Z[0..15] inside chunk (0,0)
    // Inside chunk (0,0):
    // 1. Short decorative wall at (2,60,2): extends 3 wall blocks outside (Y=59,58,57), ends on plain stone at Y=56 -> natural_end!
    // 2. Exact-depth decorative wall at (4,60,2): extends 4 wall blocks outside (Y=59..56), ends on plain stone at Y=55 -> natural_end even at maxTraceDepth=4!
    // 3. Deep signal wall at (6,60,2): extends 10 wall blocks outside (Y=59..50), observer at Y=49 -> budget_exhausted at depth=4, receiver_found at depth=64!
    // 4. Plain rail corridor exiting +X at (15,62,4) into chunk (1,0): 8 plain minecraft:rail (X=16..23) -> budget_exhausted at depth=4, natural_end at depth=64!
    // 5. Dense 3x4 rail pad exiting +X at (15,62,10) into chunk (1,0) (X=16..18, Z=9..12 = 12 rails) -> hits BFS maxVisited=8 at maxTraceDepth=2 -> budget_exhausted!
    // 6. Plain 8-block redstone_wire exiting +Z at (8,62,15) into chunk (0,1) (Z=16..23) -> budget_exhausted at depth=4, natural_end at depth=64!
    // 7. Short 2-block redstone_wire exiting +Z at (12,62,15) into chunk (0,1) (Z=16..17) + redstone_lamp at Z=18 -> receiver_found!
    // 8. Wall column at (0,60,12) adjacent to missing chunk (-1,0) -> horizontal neighbor unknown -> missing_chunk!
    const sec3Blocks: Array<{ lx: number; ly: number; lz: number; Name: string; Properties?: Record<string, string> }> = [];
    // Section Y=3 covers Y=48..63 (ly = wy - 48)
    // Wall 1 (x=2, z=2): wall at Y=60,59,58,57 (ly=12..9), stone at Y=56 (ly=8)
    for (let wy = 57; wy <= 60; wy++) {
      sec3Blocks.push({ lx: 2, ly: wy - 48, lz: 2, Name: "minecraft:stone_brick_wall" });
    }
    sec3Blocks.push({ lx: 2, ly: 56 - 48, lz: 2, Name: "minecraft:stone" });

    // Wall 2 (x=4, z=2): wall at Y=60,59,58,57,56 (ly=12..8), stone at Y=55 (ly=7)
    for (let wy = 56; wy <= 60; wy++) {
      sec3Blocks.push({ lx: 4, ly: wy - 48, lz: 2, Name: "minecraft:stone_brick_wall" });
    }
    sec3Blocks.push({ lx: 4, ly: 55 - 48, lz: 2, Name: "minecraft:stone" });

    // Wall 3 (x=6, z=2): wall at Y=60..50 (ly=12..2), observer at Y=49 (ly=1)
    for (let wy = 50; wy <= 60; wy++) {
      sec3Blocks.push({ lx: 6, ly: wy - 48, lz: 2, Name: "minecraft:stone_brick_wall" });
    }
    sec3Blocks.push({
      lx: 6,
      ly: 49 - 48,
      lz: 2,
      Name: "minecraft:observer",
      Properties: { facing: "up", powered: "false" },
    });

    // Wall 8 (x=0, z=12): wall at Y=60,59,58 (ly=12..10), stone at Y=57 (ly=9), west neighbor is missing chunk (-1,0)!
    for (let wy = 58; wy <= 60; wy++) {
      sec3Blocks.push({ lx: 0, ly: wy - 48, lz: 12, Name: "minecraft:stone_brick_wall" });
    }
    sec3Blocks.push({ lx: 0, ly: 57 - 48, lz: 12, Name: "minecraft:stone" });

    // Boundary entries inside chunk (0,0)
    sec3Blocks.push({ lx: 15, ly: 62 - 48, lz: 4, Name: "minecraft:rail" });
    sec3Blocks.push({ lx: 15, ly: 62 - 48, lz: 10, Name: "minecraft:rail" });
    sec3Blocks.push({ lx: 8, ly: 62 - 48, lz: 15, Name: "minecraft:redstone_wire" });
    sec3Blocks.push({ lx: 12, ly: 62 - 48, lz: 15, Name: "minecraft:redstone_wire" });

    const chunk00 = {
      DataVersion: new NBT.Int32(4671),
      Status: "minecraft:full",
      xPos: new NBT.Int32(0),
      zPos: new NBT.Int32(0),
      sections: [makeSection(3, sec3Blocks), makeSection(4, [])],
    };

    // Chunk (1,0): plain 8-block rail corridor at z=4 (lx=0..7) + 3x4 dense rail pad at z=9..12 (lx=0..2)
    const c10Blocks: Array<{ lx: number; ly: number; lz: number; Name: string }> = [];
    for (let lx = 0; lx < 8; lx++) {
      c10Blocks.push({ lx, ly: 62 - 48, lz: 4, Name: "minecraft:rail" });
    }
    for (let lx = 0; lx < 3; lx++) {
      for (let lz = 9; lz <= 12; lz++) {
        c10Blocks.push({ lx, ly: 62 - 48, lz, Name: "minecraft:rail" });
      }
    }
    const chunk10 = {
      DataVersion: new NBT.Int32(4671),
      Status: "minecraft:full",
      xPos: new NBT.Int32(1),
      zPos: new NBT.Int32(0),
      sections: [makeSection(3, c10Blocks), makeSection(4, [])],
    };

    // Chunk (0,1): 8-block plain redstone_wire at x=8 (lz=0..7) + 2-block wire + lamp at x=12 (lz=0..2)
    const c01Blocks: Array<{ lx: number; ly: number; lz: number; Name: string }> = [];
    for (let lz = 0; lz < 8; lz++) {
      c01Blocks.push({ lx: 8, ly: 62 - 48, lz, Name: "minecraft:redstone_wire" });
    }
    c01Blocks.push({ lx: 12, ly: 62 - 48, lz: 0, Name: "minecraft:redstone_wire" });
    c01Blocks.push({ lx: 12, ly: 62 - 48, lz: 1, Name: "minecraft:redstone_wire" });
    c01Blocks.push({ lx: 12, ly: 62 - 48, lz: 2, Name: "minecraft:redstone_lamp" });
    const chunk01 = {
      DataVersion: new NBT.Int32(4671),
      Status: "minecraft:full",
      xPos: new NBT.Int32(0),
      zPos: new NBT.Int32(1),
      sections: [makeSection(3, c01Blocks), makeSection(4, [])],
    };

    const mca = await buildSyntheticMcaBuffer([
      { lx: 0, lz: 0, compressionType: 2, nbt: chunk00 },
      { lx: 1, lz: 0, compressionType: 2, nbt: chunk10 },
      { lx: 0, lz: 1, compressionType: 2, nbt: chunk01 },
    ]);
    fs.writeFileSync(path.join(worldDir, "region", "r.0.0.mca"), mca);

    const bounds: Bounds3 = {
      min: { x: 0, y: 60, z: 0 },
      max: { x: 15, y: 67, z: 15 },
    };

    // Pass 1: maxTraceDepth = 4
    const trace4 = await traceOutOfBoxBoundaryDeps(worldDir, bounds, { maxTraceDepth: 4 });
    const findAt = (res: typeof trace4, kind: string, wx: number, wy: number, wz: number) =>
      res.dependencies.find(
        (d) =>
          d.kind === kind &&
          d.entryPosWorld.x === wx &&
          d.entryPosWorld.y === wy &&
          d.entryPosWorld.z === wz,
      );

    const shortWall4 = findAt(trace4, "vertical_wall_signal_column", 2, 60, 2);
    assert.ok(shortWall4);
    assert.equal(shortWall4.outsideLength, 3);
    assert.equal(shortWall4.terminalBlockId, "minecraft:stone");
    assert.equal(shortWall4.terminationReason, "natural_end");
    assert.equal(shortWall4.truncatedByBudget, false);
    assert.equal(shortWall4.truncatedByMissingChunk, false);

    const exactWall4 = findAt(trace4, "vertical_wall_signal_column", 4, 60, 2);
    assert.ok(exactWall4);
    assert.equal(exactWall4.outsideLength, 4);
    assert.equal(exactWall4.terminalBlockId, "minecraft:stone");
    assert.equal(exactWall4.terminationReason, "natural_end");
    assert.equal(exactWall4.truncatedByBudget, false);

    const deepWall4 = findAt(trace4, "vertical_wall_signal_column", 6, 60, 2);
    assert.ok(deepWall4);
    assert.equal(deepWall4.outsideLength, 4);
    assert.equal(deepWall4.hasObserverOrRedstoneReceiver, false);
    assert.equal(deepWall4.truncatedByBudget, true);
    assert.equal(deepWall4.terminationReason, "budget_exhausted");

    const missingNeighborWall4 = findAt(trace4, "vertical_wall_signal_column", 0, 60, 12);
    assert.ok(missingNeighborWall4);
    assert.equal(missingNeighborWall4.truncatedByMissingChunk, true);
    assert.equal(missingNeighborWall4.terminationReason, "missing_chunk");

    const rail4 = findAt(trace4, "rail_corridor", 15, 62, 4);
    assert.ok(rail4);
    assert.equal(rail4.truncatedByBudget, true);
    assert.equal(rail4.terminationReason, "budget_exhausted");

    const wireLong4 = findAt(trace4, "redstone_circuit", 8, 62, 15);
    assert.ok(wireLong4);
    assert.equal(wireLong4.truncatedByBudget, true);
    assert.equal(wireLong4.terminationReason, "budget_exhausted");

    const wireLamp4 = findAt(trace4, "redstone_circuit", 12, 62, 15);
    assert.ok(wireLamp4);
    assert.equal(wireLamp4.hasObserverOrRedstoneReceiver, true);
    assert.equal(wireLamp4.terminalBlockId, "minecraft:redstone_lamp");
    assert.equal(wireLamp4.truncatedByBudget, false);
    assert.equal(wireLamp4.terminationReason, "receiver_found");

    assert.ok(trace4.truncatedByBudgetCount >= 3);

    // Pass 2: maxTraceDepth = 2 -> dense 12-rail pad exceeds maxVisited=8 -> budget_exhausted!
    const trace2 = await traceOutOfBoxBoundaryDeps(worldDir, bounds, { maxTraceDepth: 2 });
    const railPad2 = findAt(trace2, "rail_corridor", 15, 62, 10);
    assert.ok(railPad2);
    assert.equal(railPad2.truncatedByBudget, true);
    assert.equal(railPad2.terminationReason, "budget_exhausted");

    // Pass 3: maxTraceDepth = 64 -> deep wall finds observer; 8-block plain rail & wire reach natural_end!
    const trace64 = await traceOutOfBoxBoundaryDeps(worldDir, bounds, { maxTraceDepth: 64 });
    const deepWall64 = findAt(trace64, "vertical_wall_signal_column", 6, 60, 2);
    assert.ok(deepWall64);
    assert.equal(deepWall64.outsideLength, 10);
    assert.equal(deepWall64.terminalBlockId, "minecraft:observer");
    assert.equal(deepWall64.hasObserverOrRedstoneReceiver, true);
    assert.equal(deepWall64.truncatedByBudget, false);
    assert.equal(deepWall64.terminationReason, "receiver_found");

    const rail64 = findAt(trace64, "rail_corridor", 15, 62, 4);
    assert.ok(rail64);
    assert.equal(rail64.outsideLength, 8);
    assert.equal(rail64.truncatedByBudget, false);
    assert.equal(rail64.terminationReason, "natural_end");

    const wireLong64 = findAt(trace64, "redstone_circuit", 8, 62, 15);
    assert.ok(wireLong64);
    assert.equal(wireLong64.outsideLength, 8);
    assert.equal(wireLong64.truncatedByBudget, false);
    assert.equal(wireLong64.terminationReason, "natural_end");
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Real-World Read-Only Regression Tests (Guarded by fs.existsSync)
// ---------------------------------------------------------------------------

test("real-world read-only regression: City 3 compressed scan (<2s), W4 boundary wall columns, and W4 extraction", async (t) => {
  const city3Dir = resolveLocalRealWorld("City 3 compressed");
  if (!city3Dir) {
    t.skip("temp/存档或建筑/City 3 compressed not present");
    return;
  }

  const levelStatBefore = fs.statSync(path.join(city3Dir, "level.dat"));
  const regionCountBefore = fs.readdirSync(path.join(city3Dir, "region")).length;

  // 1. Progressive scan across all 181 regions must finish in < 2000ms
  const scan = await scanWorldRegionsProgressive(city3Dir);
  assert.ok(
    scan.elapsedMs < 2000,
    `City 3 scanWorldRegionsProgressive took ${scan.elapsedMs}ms (limit 2000ms)`,
  );
  assert.equal(scan.levelName, "City 3 compressed");
  assert.equal(scan.dataVersion, 4671);
  assert.equal(scan.regionCount, 181);
  assert.ok(
    scan.populatedChunkSlots >= 49_000,
    `Expected >= 49,000 populated chunks in City 3, got ${scan.populatedChunkSlots}`,
  );
  assert.ok(
    scan.corruptRegions.some((r) => r.reason === "truncated_region_file"),
    "Expected truncated <8192B empty .mca files in City 3 to be recorded cleanly",
  );

  // 2. Bounded sampling records candidateHintsOnly: true & status histogram
  const sampled = await scanWorldRegionsProgressive(city3Dir, {
    sampleRegionCoords: [{ rx: 0, rz: -1 }],
    maxChunksPerRegion: 16,
  });
  const sampledReg = sampled.regionSummaries.find((r) => r.rx === 0 && r.rz === -1);
  assert.ok(sampledReg?.sample, "Expected r.0.-1.mca to be sampled");
  assert.equal(sampledReg.sample.candidateHintsOnly, true);
  assert.ok(sampledReg.sample.sampledChunkCount > 0);
  assert.ok(Object.keys(sampledReg.sample.chunkStatusHistogram).length > 0);

  // 3. W4 crop: X[160..319], Y[60..127], Z[-468..-348]
  const w4Bounds: Bounds3 = {
    min: { x: 160, y: 60, z: -468 },
    max: { x: 319, y: 127, z: -348 },
  };
  const deps = await traceOutOfBoxBoundaryDeps(city3Dir, w4Bounds, { maxTraceDepth: 64 });
  const wallDeps = deps.dependencies.filter(
    (d) =>
      d.kind === "vertical_wall_signal_column" &&
      d.face === "down" &&
      d.hasObserverOrRedstoneReceiver &&
      d.terminalBlockId === "minecraft:observer",
  );
  assert.equal(
    wallDeps.length,
    3,
    `Expected all 3 City 3 W4 vertical wall columns terminating at minecraft:observer below Y=60, got ${JSON.stringify(wallDeps)}`,
  );
  for (const wd of wallDeps) {
    assert.ok(
      wd.terminalPosWorld.y >= 20 && wd.terminalPosWorld.y <= 39,
      `Expected observer Y in 20..39, got ${wd.terminalPosWorld.y}`,
    );
    assert.equal(wd.terminationReason, "receiver_found");
    assert.equal(wd.truncatedByBudget, false);
    assert.equal(wd.truncatedByMissingChunk, false);
  }
  const railDeps = deps.dependencies.filter((d) => d.kind === "rail_corridor");
  assert.ok(railDeps.length >= 2, `Expected W4 rail corridor exits, got ${railDeps.length}`);

  // 3b. P0-03 regression on real City 3 W4: at maxTraceDepth=4, W4's wall columns MUST report
  //     terminationReason === "budget_exhausted" and truncatedByBudget === true (NEVER "natural_end"!)
  const w4ShortTrace = await traceOutOfBoxBoundaryDeps(city3Dir, w4Bounds, { maxTraceDepth: 4 });
  const w4ShortWalls = w4ShortTrace.dependencies.filter(
    (d) => d.kind === "vertical_wall_signal_column" && d.face === "down",
  );
  assert.ok(w4ShortWalls.length >= 3, `Expected >= 3 W4 downward wall columns at depth=4, got ${w4ShortWalls.length}`);
  for (const expectedCol of wallDeps) {
    const matched = w4ShortWalls.find(
      (d) =>
        d.entryPosWorld.x === expectedCol.entryPosWorld.x &&
        d.entryPosWorld.y === expectedCol.entryPosWorld.y &&
        d.entryPosWorld.z === expectedCol.entryPosWorld.z,
    );
    assert.ok(
      matched,
      `Expected W4 wall column at (${expectedCol.entryPosWorld.x},${expectedCol.entryPosWorld.y},${expectedCol.entryPosWorld.z}) in maxTraceDepth=4 trace`,
    );
    assert.equal(matched.outsideLength, 4);
    assert.equal(matched.terminationReason, "budget_exhausted");
    assert.equal(matched.truncatedByBudget, true);
    assert.notEqual(matched.terminationReason, "natural_end");
  }
  assert.ok(w4ShortTrace.truncatedByBudgetCount >= 3);

  // Also check Codex audit's exact cropped W4 box (303,60,-373)..(309,63,-369) at depth 4 vs 64
  const w4StubBounds: Bounds3 = {
    min: { x: 303, y: 60, z: -373 },
    max: { x: 309, y: 63, z: -369 },
  };
  const stubTrace4 = await traceOutOfBoxBoundaryDeps(city3Dir, w4StubBounds, { maxTraceDepth: 4 });
  const stubWalls4 = stubTrace4.dependencies.filter(
    (d) => d.kind === "vertical_wall_signal_column" && d.face === "down",
  );
  assert.equal(stubWalls4.length, 2, `Expected 2 wall columns in cropped W4 box, got ${JSON.stringify(stubWalls4)}`);
  for (const sw of stubWalls4) {
    assert.equal(sw.terminationReason, "budget_exhausted");
    assert.equal(sw.truncatedByBudget, true);
    assert.equal(sw.truncatedByMissingChunk, false);
  }
  const stubTrace64 = await traceOutOfBoxBoundaryDeps(city3Dir, w4StubBounds, { maxTraceDepth: 64 });
  const stubWalls64 = stubTrace64.dependencies.filter(
    (d) => d.kind === "vertical_wall_signal_column" && d.face === "down",
  );
  assert.equal(stubWalls64.length, 2);
  for (const sw of stubWalls64) {
    assert.equal(sw.terminationReason, "receiver_found");
    assert.equal(sw.truncatedByBudget, false);
    assert.equal(sw.hasObserverOrRedstoneReceiver, true);
    assert.equal(sw.terminalBlockId, "minecraft:observer");
  }

  // 4. W4 extraction preserves real entities & flags incomplete structure_starts / initialize_light chunks as UNSET (never AIR)
  const ext = await extractWorldWindowToIr(city3Dir, w4Bounds);
  assert.equal(ext.ir.dataVersion, 4671);
  assert.deepEqual(ext.origin, w4Bounds.min);
  assert.deepEqual(ext.ir.originalFrame.originalPosition, w4Bounds.min);
  assert.ok(ext.preservedEntityCount >= 8, `Expected >= 8 real entities in W4, got ${ext.preservedEntityCount}`);
  assert.ok(ext.preservedBlockEntityCount >= 20, `Expected >= 20 real BEs in W4, got ${ext.preservedBlockEntityCount}`);
  assert.equal(ext.incompleteChunkCount, 10);
  assert.equal(ext.chunkStatusCounts["minecraft:structure_starts"], 9);
  assert.equal(ext.chunkStatusCounts["minecraft:initialize_light"], 1);
  assert.ok(
    ext.coverage.some((c) => c.evidenceNote === "chunk_status:minecraft:structure_starts"),
    "W4 coverage must flag minecraft:structure_starts chunks",
  );
  assert.ok(
    ext.coverage.some((c) => c.evidenceNote === "chunk_status:minecraft:initialize_light"),
    "W4 coverage must flag minecraft:initialize_light chunk",
  );

  // Verify ZERO voxels in any incomplete chunk are falsely marked VoxelPresence.AIR!
  for (const cov of ext.coverage) {
    if (!cov.evidenceNote?.startsWith("chunk_status:")) continue;
    let unsetInChunk = 0;
    for (let wy = cov.bounds.min.y; wy <= cov.bounds.max.y; wy++) {
      for (let wz = cov.bounds.min.z; wz <= cov.bounds.max.z; wz++) {
        for (let wx = cov.bounds.min.x; wx <= cov.bounds.max.x; wx++) {
          const pres =
            ext.ir.presence[
              voxelIndex(
                wx - w4Bounds.min.x,
                wy - w4Bounds.min.y,
                wz - w4Bounds.min.z,
                ext.ir.size,
              )
            ];
          assert.notEqual(
            pres,
            VoxelPresence.AIR,
            `Incomplete chunk voxel (${wx},${wy},${wz}) in ${cov.evidenceNote} must NEVER be VoxelPresence.AIR`,
          );
          if (pres === VoxelPresence.UNSET) unsetInChunk++;
        }
      }
    }
    assert.ok(unsetInChunk > 0, `Expected UNSET voxels inside incomplete chunk ${cov.evidenceNote}`);
  }

  // Strictly read-only sanity check
  const levelStatAfter = fs.statSync(path.join(city3Dir, "level.dat"));
  const regionCountAfter = fs.readdirSync(path.join(city3Dir, "region")).length;
  assert.equal(levelStatAfter.mtimeMs, levelStatBefore.mtimeMs);
  assert.equal(regionCountAfter, regionCountBefore);
});

test("real-world read-only regression: 890 Jump scan finishes in <2000ms with zero errors", async (t) => {
  const jumpDir = resolveLocalRealWorld("890 Jump");
  if (!jumpDir) {
    t.skip("temp/存档或建筑/890 Jump not present");
    return;
  }

  const scan = await scanWorldRegionsProgressive(jumpDir);
  assert.ok(
    scan.elapsedMs < 2000,
    `890 Jump scanWorldRegionsProgressive took ${scan.elapsedMs}ms (limit 2000ms)`,
  );
  assert.equal(scan.levelName, "890 Jump");
  assert.equal(scan.dataVersion, 4671);
  assert.ok(scan.regionCount >= 180, `Expected >= 180 regions in 890 Jump, got ${scan.regionCount}`);
  assert.ok(
    scan.populatedChunkSlots >= 20_000,
    `Expected >= 20,000 populated chunk slots in 890 Jump, got ${scan.populatedChunkSlots}`,
  );
  assert.equal(scan.corruptRegions.length, 0);
  assert.equal(scan.warnings.length, 0);
});

test("Wave 4a C6 + B5 + C1: region pagination & spatially_dispersed sampling + railPort metadata / unverifiedRailPortCount + crafter/copper_bulb boundary trace", async () => {
  const worldDir = makeTempWorldDir("wave4a-c6-b5-c1");
  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeSyntheticLevelDat(worldDir, "Wave4aWorld");

    // 1) Create 5 regions: 3 dense core regions (0,0), (0,1), (1,0) + 2 sparse outlying bases (-4,-4) & (4,4)
    const makeDenseRegion = async (rx: number, rz: number, blockId: string, slotsCount: number) => {
      const slots: SyntheticChunkSlotInput[] = [];
      for (let i = 0; i < slotsCount; i++) {
        const lx = i % 32;
        const lz = Math.floor(i / 32);
        slots.push({
          lx,
          lz,
          compressionType: 2,
          nbt: {
            DataVersion: new NBT.Int32(4671),
            Status: "minecraft:full",
            xPos: new NBT.Int32(rx * 32 + lx),
            zPos: new NBT.Int32(rz * 32 + lz),
            sections: [makeSection(4, [{ lx: 1, ly: 0, lz: 1, Name: blockId }])],
          },
        });
      }
      fs.writeFileSync(
        path.join(worldDir, "region", `r.${rx}.${rz}.mca`),
        await buildSyntheticMcaBuffer(slots),
      );
    };

    await makeDenseRegion(0, 0, "minecraft:stone_bricks", 8);
    await makeDenseRegion(0, 1, "minecraft:stone_bricks", 7);
    await makeDenseRegion(1, 0, "minecraft:stone_bricks", 6);
    await makeDenseRegion(-4, -4, "minecraft:oak_planks", 1);
    await makeDenseRegion(4, 4, "minecraft:copper_block", 1);

    // Pagination across all 5 regions with regionOffset & regionLimit + totalRegionCount denominator
    const p1 = await scanWorldRegionsProgressive(worldDir, { regionOffset: 0, regionLimit: 2 });
    assert.equal(p1.totalRegionCount, 5);
    assert.equal(p1.regionCount, 5);
    assert.equal(p1.sampledRegionCount, 0);
    assert.equal(p1.regionSummaries.length, 2);
    assert.equal(p1.hasMoreRegions, true);
    assert.equal(p1.nextRegionOffset, 2);

    const p2 = await scanWorldRegionsProgressive(worldDir, { regionOffset: 2, regionLimit: 2 });
    assert.equal(p2.regionSummaries.length, 2);
    assert.equal(p2.hasMoreRegions, true);
    assert.equal(p2.nextRegionOffset, 4);

    const p3 = await scanWorldRegionsProgressive(worldDir, { regionOffset: 4, regionLimit: 2 });
    assert.equal(p3.regionSummaries.length, 1);
    assert.equal(p3.hasMoreRegions, false);
    assert.equal(p3.nextRegionOffset, null);

    // Spatially dispersed sampling picks outlying (-4,-4) & (4,4) instead of only core dense regions!
    const dispersed = await scanWorldRegionsProgressive(worldDir, {
      maxRegionsToSample: 3,
      samplingStrategy: "spatially_dispersed",
    });
    assert.equal(dispersed.totalRegionCount, 5);
    assert.equal(dispersed.sampledRegionCount, 3);
    assert.equal(dispersed.samplingStrategy, "spatially_dispersed");
    const sampledKeys = new Set(
      dispersed.regionSummaries.filter((r) => r.sample !== undefined).map((r) => `${r.rx},${r.rz}`),
    );
    assert.equal(sampledKeys.size, 3);
    assert.ok(sampledKeys.has("-4,-4") || sampledKeys.has("4,4"), `Expected outlying base sampled, got: ${[...sampledKeys].join(", ")}`);
    assert.ok(sampledKeys.has("-4,-4") && sampledKeys.has("4,4"), `Expected BOTH opposite corners sampled, got: ${[...sampledKeys].join(", ")}`);

    // 2) B5 railPort metadata + unverifiedRailPortCount + C1 crafter/copper_bulb boundary trace
    const b5Dir = makeTempWorldDir("wave4a-b5-c1");
    try {
      fs.mkdirSync(path.join(b5Dir, "region"), { recursive: true });
      await writeSyntheticLevelDat(b5Dir, "RailPortAndCrafterWorld");

      // Box: X[0..15], Y[60..67], Z[0..15] (chunk 0,0)
      // - Flat east_west rail at (15,62,4) exiting east into 6 rails in chunk (1,0)
      // - Ascending rail at (8,62,0) with shape="ascending_north" exiting north into (8,63,-1) in chunk (0,-1)
      // - C1 crafter at (15,62,10) adjacent to copper_bulb outside at (16,62,10) in chunk (1,0)
      const c00 = {
        DataVersion: new NBT.Int32(4671),
        Status: "minecraft:full",
        xPos: new NBT.Int32(0),
        zPos: new NBT.Int32(0),
        sections: [
          makeSection(3, [
            { lx: 15, ly: 14, lz: 4, Name: "minecraft:rail", Properties: { shape: "east_west", waterlogged: "false" } },
            { lx: 8, ly: 14, lz: 0, Name: "minecraft:rail", Properties: { shape: "ascending_north", waterlogged: "false" } },
            { lx: 15, ly: 14, lz: 10, Name: "minecraft:crafter", Properties: { orientation: "east_up", crafting: "false", triggered: "false" } },
          ]),
        ],
      };
      const c10 = {
        DataVersion: new NBT.Int32(4671),
        Status: "minecraft:full",
        xPos: new NBT.Int32(1),
        zPos: new NBT.Int32(0),
        sections: [
          makeSection(3, [
            ...Array.from({ length: 6 }, (_, lx) => ({
              lx,
              ly: 14,
              lz: 4,
              Name: "minecraft:rail",
              Properties: { shape: "east_west", waterlogged: "false" },
            })),
            { lx: 0, ly: 14, lz: 10, Name: "minecraft:copper_bulb", Properties: { lit: "false", powered: "false" } },
          ]),
        ],
      };
      // Chunk (0, -1) lives in r.0.-1.mca at slot (0, 31)
      const c0neg1 = {
        DataVersion: new NBT.Int32(4671),
        Status: "minecraft:full",
        xPos: new NBT.Int32(0),
        zPos: new NBT.Int32(-1),
        sections: [
          makeSection(3, [
            { lx: 8, ly: 15, lz: 15, Name: "minecraft:rail", Properties: { shape: "north_south", waterlogged: "false" } },
          ]),
        ],
      };

      fs.writeFileSync(
        path.join(b5Dir, "region", "r.0.0.mca"),
        await buildSyntheticMcaBuffer([
          { lx: 0, lz: 0, compressionType: 2, nbt: c00 },
          { lx: 1, lz: 0, compressionType: 2, nbt: c10 },
        ]),
      );
      fs.writeFileSync(
        path.join(b5Dir, "region", "r.0.-1.mca"),
        await buildSyntheticMcaBuffer([{ lx: 0, lz: 31, compressionType: 2, nbt: c0neg1 }]),
      );

      const bounds: Bounds3 = { min: { x: 0, y: 60, z: 0 }, max: { x: 15, y: 67, z: 15 } };
      const traceShort = await traceOutOfBoxBoundaryDeps(b5Dir, bounds, { maxTraceDepth: 3 });
      assert.equal(traceShort.railPortCount, 2);
      assert.equal(traceShort.unverifiedRailPortCount, 1, "6-block east rail must be counted as unverifiedRailPortCount at maxTraceDepth=3");

      const eastRail = traceShort.dependencies.find((d) => d.kind === "rail_corridor" && d.face === "east");
      assert.ok(eastRail?.railPort);
      assert.equal(eastRail.railPort.direction, "east");
      assert.equal(eastRail.railPort.slope, "flat");
      assert.equal(eastRail.railPort.requiredClearance.aboveBlocks, 2);

      const northRail = traceShort.dependencies.find((d) => d.kind === "rail_corridor" && d.face === "north");
      assert.ok(northRail?.railPort);
      assert.equal(northRail.railPort.direction, "north");
      assert.equal(northRail.railPort.slope, "ascending");
      assert.equal(northRail.railPort.requiredClearance.aboveBlocks, 3);

      // C1: crafter -> copper_bulb across boundary must be traced as redstone_circuit!
      const crafterDep = traceShort.dependencies.find(
        (d) => d.kind === "redstone_circuit" && d.entryBlockId === "minecraft:crafter",
      );
      assert.ok(crafterDep, "Boundary crafter coupled to outside copper_bulb must be detected as redstone_circuit");
      assert.equal(crafterDep.terminalBlockId, "minecraft:copper_bulb");
      assert.equal(crafterDep.hasObserverOrRedstoneReceiver, true);
      assert.equal(crafterDep.terminationReason, "receiver_found");

      const traceDeep = await traceOutOfBoxBoundaryDeps(b5Dir, bounds, { maxTraceDepth: 16 });
      assert.equal(traceDeep.railPortCount, 2);
      assert.equal(traceDeep.unverifiedRailPortCount, 0);
    } finally {
      fs.rmSync(b5Dir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("P0-07 & World-Audit D: strict corrupt sections vs light-only boundary sections, 0-byte vs truncated entities/, and mixedDataVersions", async () => {
  const worldDir = makeTempWorldDir("p007-world-audit-d");
  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    fs.mkdirSync(path.join(worldDir, "entities"), { recursive: true });
    await writeSyntheticLevelDat(worldDir, "AuditDWorld", 4671);

    // 1. Valid light-only boundary section (Y=-5, block_states === undefined) + valid full section + 0-byte vanilla entities/ placeholder
    const chunk00 = {
      DataVersion: new NBT.Int32(4671),
      Status: "minecraft:full",
      xPos: new NBT.Int32(0),
      zPos: new NBT.Int32(0),
      sections: [
        { Y: new NBT.Int8(-5), SkyLight: new Int8Array(2048) }, // valid light-only boundary section!
        makeSection(4, [{ lx: 1, ly: 0, lz: 1, Name: "minecraft:stone_bricks" }]),
      ],
    };
    const chunk10Old = {
      DataVersion: new NBT.Int32(3465),
      Status: "minecraft:full",
      xPos: new NBT.Int32(1),
      zPos: new NBT.Int32(0),
      sections: [makeSection(4, [{ lx: 0, ly: 0, lz: 0, Name: "minecraft:oak_planks" }])],
    };
    fs.writeFileSync(
      path.join(worldDir, "region", "r.0.0.mca"),
      await buildSyntheticMcaBuffer([
        { lx: 0, lz: 0, compressionType: 2, nbt: chunk00 },
        { lx: 1, lz: 0, compressionType: 2, nbt: chunk10Old },
      ]),
    );
    // 0-byte vanilla placeholder in entities/ -> MUST NOT count as corruptEntityChunkCount!
    fs.writeFileSync(path.join(worldDir, "entities", "r.0.0.mca"), Buffer.alloc(0));

    const mixedBounds: Bounds3 = { min: { x: 0, y: 64, z: 0 }, max: { x: 18, y: 65, z: 2 } };
    const extZeroEnt = await extractWorldWindowToIr(worldDir, mixedBounds);
    assert.equal(extZeroEnt.corruptChunkCount, 0);
    assert.equal(extZeroEnt.corruptEntityChunkCount, 0);
    assert.deepEqual(extZeroEnt.mixedDataVersions, [3465, 4671]);
    assert.ok(extZeroEnt.warnings.some((w) => w.includes("Mixed chunk/world DataVersions")));

    // 2. Truncated 8202-byte entities/r.0.0.mca -> MUST increment corruptEntityChunkCount (NEVER silent entity loss!)
    const validEntMca = await buildSyntheticMcaBuffer([
      {
        lx: 0,
        lz: 0,
        compressionType: 2,
        nbt: {
          DataVersion: new NBT.Int32(4671),
          Position: new Int32Array([0, 0]),
          Entities: [{ id: "minecraft:cow", Pos: [1.5, 65.0, 1.5] }],
        },
      },
    ]);
    fs.writeFileSync(path.join(worldDir, "entities", "r.0.0.mca"), validEntMca.subarray(0, 8202));
    const extTruncEnt = await extractWorldWindowToIr(worldDir, {
      min: { x: 0, y: 64, z: 0 },
      max: { x: 3, y: 65, z: 3 },
    });
    assert.equal(extTruncEnt.corruptChunkCount, 0);
    assert.equal(extTruncEnt.corruptEntityChunkCount, 1);
    assert.ok(extTruncEnt.warnings.some((w) => w.includes("Corrupt or unsupported entities chunk")));

    // 3. Corrupt sections (empty palette, duplicate Y, missing Name, 1-entry with data, 257-long data) -> corruptChunkCount === 1 & UNSET!
    const corruptCases = [
      {
        label: "empty palette",
        sections: [{ Y: new NBT.Int8(4), block_states: { palette: [], data: new BigInt64Array(256) } }],
      },
      {
        label: "duplicate Y",
        sections: [makeSection(4, []), makeSection(4, [])],
      },
      {
        label: "missing Name",
        sections: [{ Y: new NBT.Int8(4), block_states: { palette: [{}] } }],
      },
      {
        label: "single-entry with data",
        sections: [
          { Y: new NBT.Int8(4), block_states: { palette: [{ Name: "minecraft:air" }], data: new BigInt64Array(256) } },
        ],
      },
      {
        label: "257-long data",
        sections: [
          {
            Y: new NBT.Int8(4),
            block_states: {
              palette: [{ Name: "minecraft:air" }, { Name: "minecraft:stone" }],
              data: new BigInt64Array(257),
            },
          },
        ],
      },
    ];
    fs.writeFileSync(path.join(worldDir, "entities", "r.0.0.mca"), Buffer.alloc(0));
    for (const cc of corruptCases) {
      fs.writeFileSync(
        path.join(worldDir, "region", "r.0.0.mca"),
        await buildSyntheticMcaBuffer([
          {
            lx: 0,
            lz: 0,
            compressionType: 2,
            nbt: {
              DataVersion: new NBT.Int32(4671),
              Status: "minecraft:full",
              xPos: new NBT.Int32(0),
              zPos: new NBT.Int32(0),
              sections: cc.sections,
            },
          },
        ]),
      );
      const extC = await extractWorldWindowToIr(worldDir, {
        min: { x: 0, y: 64, z: 0 },
        max: { x: 2, y: 64, z: 2 },
      });
      assert.equal(extC.corruptChunkCount, 1, `Expected corruptChunkCount=1 for ${cc.label}`);
      assert.equal(
        extC.ir.presence[voxelIndex(0, 0, 0, extC.ir.size)],
        VoxelPresence.UNSET,
        `Corrupt section (${cc.label}) must stay UNSET, never AIR`,
      );
    }
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("scanWorldRegionsProgressive extracts optional playerPos, playerDimension, and 1.21.9+ spawn.pos from level.dat", async () => {
  const worldDir = fs.mkdtempSync(path.join(os.tmpdir(), "renoblock-level-pos-"));
  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    const levelNbt = await NBT.write(
      {
        Data: {
          LevelName: "PosHintWorld",
          DataVersion: new NBT.Int32(4671),
          Version: { Id: new NBT.Int32(4671), Name: "1.21.11" },
          Player: {
            Pos: [-192.4, 96.2, 128.9],
            Dimension: "minecraft:overworld",
          },
          spawn: {
            pos: new Int32Array([-208, 64, 108]),
            dimension: "minecraft:overworld",
          },
        },
      },
      { endian: "big", compression: null, bedrockLevel: false },
    );
    fs.writeFileSync(path.join(worldDir, "level.dat"), gzipSync(levelNbt));

    const scan = await scanWorldRegionsProgressive(worldDir);
    assert.equal(scan.levelName, "PosHintWorld");
    assert.equal(scan.dataVersion, 4671);
    assert.deepEqual(scan.playerPos, { x: -193, y: 96, z: 128 });
    assert.equal(scan.playerDimension, "minecraft:overworld");
    assert.deepEqual(scan.spawnPos, { x: -208, y: 64, z: 108 });
    assert.equal(scan.spawnDimension, "minecraft:overworld");
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("P0-4 (D-34): legacy pre-1.18 sections never turn into AIR, below_zero_retrogen stays UNSET, blending_data full stays green, slot mismatch & missing DataVersion rejected", async () => {
  const worldDir = fs.mkdtempSync(path.join(os.tmpdir(), "renoblock-p04-probes-"));
  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeSyntheticLevelDat(worldDir, "P04World");

    // 1. Legacy 1.17.1 (dv=2730) Level.Sections with Palette -> MUST stay UNSET (NEVER AIR!)
    const legacyNbt = {
      DataVersion: new NBT.Int32(2730),
      Level: {
        Status: "full",
        xPos: new NBT.Int32(0),
        zPos: new NBT.Int32(0),
        Sections: [
          {
            Y: new NBT.Int8(0),
            Palette: [{ Name: "minecraft:stone" }],
          },
        ],
      },
    };
    assert.equal(classifyDecodedChunkEligibility(legacyNbt, 0, 0).stability, "legacy_unconverted");
    assert.equal(classifyDecodedChunkEligibility(legacyNbt, 0, 0).trafficLight, "yellow");

    fs.writeFileSync(
      path.join(worldDir, "region", "r.0.0.mca"),
      await buildSyntheticMcaBuffer([{ lx: 0, lz: 0, compressionType: 2, nbt: legacyNbt }]),
    );
    const extLegacy = await extractWorldWindowToIr(worldDir, {
      min: { x: 0, y: -1, z: 0 },
      max: { x: 0, y: 0, z: 0 },
    });
    assert.equal(extLegacy.incompleteChunkCount, 1);
    assert.equal(extLegacy.ir.presence[voxelIndex(0, 0, 0, extLegacy.ir.size)], VoxelPresence.UNSET);
    assert.equal(extLegacy.ir.presence[voxelIndex(0, 1, 0, extLegacy.ir.size)], VoxelPresence.UNSET);

    // 2. Contradictory 4671 full chunk WITH below_zero_retrogen -> yellow retrogen_pending, absent Y=-1 stays UNSET!
    const retrogenNbt = {
      DataVersion: new NBT.Int32(4671),
      Status: "minecraft:full",
      xPos: new NBT.Int32(0),
      zPos: new NBT.Int32(0),
      below_zero_retrogen: { target_status: "minecraft:spawn" },
      sections: [makeSection(0, [], { Name: "minecraft:stone" })],
    };
    assert.equal(classifyDecodedChunkEligibility(retrogenNbt, 0, 0).stability, "retrogen_pending");
    assert.equal(classifyDecodedChunkEligibility(retrogenNbt, 0, 0).trafficLight, "yellow");
    fs.writeFileSync(
      path.join(worldDir, "region", "r.0.0.mca"),
      await buildSyntheticMcaBuffer([{ lx: 0, lz: 0, compressionType: 2, nbt: retrogenNbt }]),
    );
    const extRetrogen = await extractWorldWindowToIr(worldDir, {
      min: { x: 0, y: -1, z: 0 },
      max: { x: 0, y: 0, z: 0 },
    });
    assert.equal(extRetrogen.incompleteChunkCount, 1);
    assert.equal(extRetrogen.ir.presence[voxelIndex(0, 0, 0, extRetrogen.ir.size)], VoxelPresence.UNSET);
    assert.equal(extRetrogen.ir.presence[voxelIndex(0, 1, 0, extRetrogen.ir.size)], VoxelPresence.BLOCK);

    // 3. Complete 4671 full chunk WITH blending_data (NO below_zero_retrogen) -> GREEN stable!
    const blendingFullNbt = {
      DataVersion: new NBT.Int32(4671),
      Status: "minecraft:full",
      xPos: new NBT.Int32(0),
      zPos: new NBT.Int32(0),
      blending_data: { min_section: new NBT.Int32(-4), max_section: new NBT.Int32(20) },
      sections: [makeSection(0, [], { Name: "minecraft:stone" })],
    };
    const blendElig = classifyDecodedChunkEligibility(blendingFullNbt, 0, 0, 4671);
    assert.equal(blendElig.stability, "stable");
    assert.equal(blendElig.trafficLight, "green");
    assert.equal(blendElig.writable, true);

    // 4. Slot mismatch (xPos=7 inside slot 0,0) -> RED corruptChunkCount=1, UNSET!
    const mismatchNbt = {
      DataVersion: new NBT.Int32(4671),
      Status: "minecraft:full",
      xPos: new NBT.Int32(7),
      zPos: new NBT.Int32(0),
      sections: [makeSection(0, [], { Name: "minecraft:stone" })],
    };
    assert.equal(classifyDecodedChunkEligibility(mismatchNbt, 0, 0).stability, "slot_mismatch");
    assert.equal(classifyDecodedChunkEligibility(mismatchNbt, 0, 0).trafficLight, "red");
    fs.writeFileSync(
      path.join(worldDir, "region", "r.0.0.mca"),
      await buildSyntheticMcaBuffer([{ lx: 0, lz: 0, compressionType: 2, nbt: mismatchNbt }]),
    );
    const extMismatch = await extractWorldWindowToIr(worldDir, {
      min: { x: 0, y: 0, z: 0 },
      max: { x: 0, y: 0, z: 0 },
    });
    assert.equal(extMismatch.corruptChunkCount, 1);
    assert.equal(extMismatch.ir.presence[0], VoxelPresence.UNSET);

    // 5. Missing DataVersion in BOTH level.dat and chunk -> ir.dataVersion === 0 (NEVER silently 4671!)
    fs.rmSync(path.join(worldDir, "level.dat"), { force: true });
    const noDvNbt = {
      Status: "minecraft:full",
      xPos: new NBT.Int32(0),
      zPos: new NBT.Int32(0),
      sections: [makeSection(0, [], { Name: "minecraft:stone" })],
    };
    fs.writeFileSync(
      path.join(worldDir, "region", "r.0.0.mca"),
      await buildSyntheticMcaBuffer([{ lx: 0, lz: 0, compressionType: 2, nbt: noDvNbt }]),
    );
    const extNoDv = await extractWorldWindowToIr(worldDir, {
      min: { x: 0, y: 0, z: 0 },
      max: { x: 0, y: 0, z: 0 },
    });
    assert.equal(extNoDv.ir.dataVersion, 0);
    assert.equal(extNoDv.ir.versionId, "unknown");
    assert.equal(extNoDv.incompleteChunkCount, 1);
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});
