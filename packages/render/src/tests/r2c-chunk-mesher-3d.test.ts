import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { performance } from "node:perf_hooks";
import { deflateSync } from "node:zlib";
import { encode as encodePng } from "fast-png";
import { packSectionBlockStates, scanWorldMapOverview } from "@renoblock/io";
import * as browserEntry from "../browser.js";
import {
  BINARY_CHUNK_MESH_MAGIC,
  buildStatic3DBlockAtlas,
  Chunk3DResourceCache,
  createResourceStack,
  createStatic3DAtlasProvider,
  decodeBinaryChunkMesh,
  encodeBinaryChunkMesh,
  getDefaultVanillaCacheDir,
  meshWorldChunk3D,
  pickVoxelDDA,
  type EncodableMeshLike,
  type PackAssetLayer,
  type ResolvedResourceStack,
} from "../index.js";

// ---------------------------------------------------------------------------
// Minimal Pure-JS Big-Endian NBT & MCA Fixture Builder (Zero External Deps)
// ---------------------------------------------------------------------------

class NbtWriter {
  private readonly chunks: Buffer[] = [];

  writeU8(v: number): void {
    const b = Buffer.allocUnsafe(1);
    b[0] = v & 0xff;
    this.chunks.push(b);
  }

  writeI8(v: number): void {
    const b = Buffer.allocUnsafe(1);
    b.writeInt8(v, 0);
    this.chunks.push(b);
  }

  writeU16BE(v: number): void {
    const b = Buffer.allocUnsafe(2);
    b.writeUInt16BE(v, 0);
    this.chunks.push(b);
  }

  writeI32BE(v: number): void {
    const b = Buffer.allocUnsafe(4);
    b.writeInt32BE(v, 0);
    this.chunks.push(b);
  }

  writeStringPayload(s: string): void {
    const utf8 = Buffer.from(s, "utf8");
    this.writeU16BE(utf8.length);
    this.chunks.push(utf8);
  }

  writeTagHeader(tagType: number, name: string): void {
    this.writeU8(tagType);
    this.writeStringPayload(name);
  }

  writeByte(name: string, v: number): void {
    this.writeTagHeader(1, name);
    this.writeI8(v);
  }

  writeInt(name: string, v: number): void {
    this.writeTagHeader(3, name);
    this.writeI32BE(v);
  }

  writeString(name: string, v: string): void {
    this.writeTagHeader(8, name);
    this.writeStringPayload(v);
  }

  writeByteArray(name: string, bytes: Uint8Array): void {
    this.writeTagHeader(7, name);
    this.writeI32BE(bytes.byteLength);
    this.chunks.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  }

  writeLongArray(name: string, longs: BigInt64Array): void {
    this.writeTagHeader(12, name);
    this.writeI32BE(longs.length);
    const buf = Buffer.allocUnsafe(longs.length * 8);
    for (let i = 0; i < longs.length; i++) {
      buf.writeBigInt64BE(longs[i]!, i * 8);
    }
    this.chunks.push(buf);
  }

  writeEnd(): void {
    this.writeU8(0);
  }

  toBuffer(): Buffer {
    return Buffer.concat(this.chunks);
  }
}

interface SyntheticBlock {
  readonly lx: number;
  readonly wy: number;
  readonly lz: number;
  readonly name: string;
  readonly properties?: Record<string, string>;
}

interface SyntheticChunkSpec {
  readonly cx: number;
  readonly cz: number;
  readonly dataVersion?: number;
  readonly isLightOn?: boolean;
  readonly omitSkyLight?: boolean;
  readonly biome?: string;
  readonly blocks: readonly SyntheticBlock[];
}

function buildSyntheticChunkNbt(spec: SyntheticChunkSpec): Buffer {
  const bySection = new Map<number, SyntheticBlock[]>();
  for (const b of spec.blocks) {
    const sy = Math.floor(b.wy / 16);
    let list = bySection.get(sy);
    if (!list) {
      list = [];
      bySection.set(sy, list);
    }
    list.push(b);
  }

  const sortedSys = [...bySection.keys()].sort((a, b) => a - b);
  const w = new NbtWriter();
  w.writeTagHeader(10, ""); // Root compound
  w.writeInt("DataVersion", spec.dataVersion ?? 4671);
  w.writeString("Status", "minecraft:full");
  w.writeInt("xPos", spec.cx);
  w.writeInt("zPos", spec.cz);
  w.writeByte("isLightOn", spec.isLightOn === false ? 0 : 1);

  w.writeTagHeader(9, "sections");
  w.writeU8(10); // TAG_Compound
  w.writeI32BE(sortedSys.length);

  const biomeName = spec.biome ?? "minecraft:plains";
  for (const sy of sortedSys) {
    const items = bySection.get(sy)!;
    const palette: Array<{ name: string; properties?: Record<string, string> }> = [
      { name: "minecraft:air" },
    ];
    const palMap = new Map<string, number>([["minecraft:air", 0]]);
    const intern = (name: string, props?: Record<string, string>): number => {
      const key = props
        ? `${name}[${Object.keys(props)
            .sort()
            .map((k) => `${k}=${props[k]}`)
            .join(",")}]`
        : name;
      let idx = palMap.get(key);
      if (idx === undefined) {
        idx = palette.length;
        palette.push(props ? { name, properties: props } : { name });
        palMap.set(key, idx);
      }
      return idx;
    };

    const indices = new Uint16Array(4096);
    for (const b of items) {
      const ly = ((b.wy % 16) + 16) % 16;
      indices[(ly << 8) | (b.lz << 4) | b.lx] = intern(b.name, b.properties);
    }

    w.writeByte("Y", sy);

    // biomes
    w.writeTagHeader(10, "biomes");
    w.writeTagHeader(9, "palette");
    w.writeU8(8); // TAG_String
    w.writeI32BE(1);
    w.writeStringPayload(biomeName);
    w.writeEnd();

    // block_states
    w.writeTagHeader(10, "block_states");
    w.writeTagHeader(9, "palette");
    w.writeU8(10); // TAG_Compound
    w.writeI32BE(palette.length);
    for (const entry of palette) {
      w.writeString("Name", entry.name);
      if (entry.properties && Object.keys(entry.properties).length > 0) {
        w.writeTagHeader(10, "Properties");
        for (const [pk, pv] of Object.entries(entry.properties)) {
          w.writeString(pk, pv);
        }
        w.writeEnd();
      }
      w.writeEnd();
    }
    if (palette.length > 1) {
      const packed = packSectionBlockStates(indices, palette.length);
      w.writeLongArray("data", packed);
    }
    w.writeEnd();

    w.writeByteArray("BlockLight", new Uint8Array(2048));
    if (!spec.omitSkyLight) {
      w.writeByteArray("SkyLight", new Uint8Array(2048).fill(0xff));
    }
    w.writeEnd(); // end section compound
  }

  w.writeEnd(); // end root compound
  return w.toBuffer();
}

function writeSyntheticRegionMca(
  regionDir: string,
  rx: number,
  rz: number,
  chunks: readonly SyntheticChunkSpec[],
): string {
  fs.mkdirSync(regionDir, { recursive: true });
  const locHeader = Buffer.alloc(4096);
  const tsHeader = Buffer.alloc(4096);
  const bodySectors: Buffer[] = [];
  let nextSector = 2;

  for (const ch of chunks) {
    const lx = ((ch.cx % 32) + 32) % 32;
    const lz = ((ch.cz % 32) + 32) % 32;
    const slotIdx = lx + lz * 32;
    const compressed = deflateSync(buildSyntheticChunkNbt(ch));
    const chunkLen = compressed.length + 1;
    const totalBytes = 4 + chunkLen;
    const sectorCount = Math.ceil(totalBytes / 4096);
    const sectorBuf = Buffer.alloc(sectorCount * 4096);
    sectorBuf.writeUInt32BE(chunkLen, 0);
    sectorBuf[4] = 2; // Zlib
    compressed.copy(sectorBuf, 5);

    locHeader.writeUInt32BE((nextSector << 8) | (sectorCount & 0xff), slotIdx * 4);
    tsHeader.writeUInt32BE(Math.floor(Date.now() / 1000), slotIdx * 4);
    bodySectors.push(sectorBuf);
    nextSector += sectorCount;
  }

  const fullPath = path.join(regionDir, `r.${rx}.${rz}.mca`);
  fs.writeFileSync(fullPath, Buffer.concat([locHeader, tsHeader, ...bodySectors]));
  return fullPath;
}

function makeSolidPng(r: number, g: number, b: number, a = 255, w = 16, h = 16): Uint8Array {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = a;
  }
  return encodePng({ width: w, height: h, data, channels: 4, depth: 8 });
}

function createSyntheticResourceStack(): ResolvedResourceStack {
  const enc = (obj: unknown) => new TextEncoder().encode(JSON.stringify(obj));
  const cubeAll = enc({
    elements: [
      {
        from: [0, 0, 0],
        to: [16, 16, 16],
        faces: {
          down: { texture: "#all", cullface: "down" },
          up: { texture: "#all", cullface: "up" },
          north: { texture: "#all", cullface: "north" },
          south: { texture: "#all", cullface: "south" },
          west: { texture: "#all", cullface: "west" },
          east: { texture: "#all", cullface: "east" },
        },
      },
    ],
  });

  const files = new Map<string, Uint8Array>([
    ["assets/minecraft/models/block/cube_all.json", cubeAll],
    ["assets/minecraft/blockstates/stone.json", enc({ variants: { "": { model: "minecraft:block/stone" } } })],
    ["assets/minecraft/models/block/stone.json", enc({ parent: "minecraft:block/cube_all", textures: { all: "minecraft:block/stone" } })],
    ["assets/minecraft/textures/block/stone.png", makeSolidPng(128, 128, 128)],

    ["assets/minecraft/blockstates/bedrock.json", enc({ variants: { "": { model: "minecraft:block/bedrock" } } })],
    ["assets/minecraft/models/block/bedrock.json", enc({ parent: "minecraft:block/cube_all", textures: { all: "minecraft:block/bedrock" } })],
    ["assets/minecraft/textures/block/bedrock.png", makeSolidPng(64, 64, 64)],

    ["assets/minecraft/blockstates/bricks.json", enc({ variants: { "": { model: "minecraft:block/bricks" } } })],
    ["assets/minecraft/models/block/bricks.json", enc({ parent: "minecraft:block/cube_all", textures: { all: "minecraft:block/bricks" } })],
    ["assets/minecraft/textures/block/bricks.png", makeSolidPng(156, 92, 74)],

    ["assets/minecraft/blockstates/gold_block.json", enc({ variants: { "": { model: "minecraft:block/gold_block" } } })],
    ["assets/minecraft/models/block/gold_block.json", enc({ parent: "minecraft:block/cube_all", textures: { all: "minecraft:block/gold_block" } })],
    ["assets/minecraft/textures/block/gold_block.png", makeSolidPng(245, 208, 60)],

    ["assets/minecraft/blockstates/oak_planks.json", enc({ variants: { "": { model: "minecraft:block/oak_planks" } } })],
    ["assets/minecraft/models/block/oak_planks.json", enc({ parent: "minecraft:block/cube_all", textures: { all: "minecraft:block/oak_planks" } })],
    ["assets/minecraft/textures/block/oak_planks.png", makeSolidPng(162, 130, 78)],

    ["assets/minecraft/blockstates/blue_stained_glass.json", enc({ variants: { "": { model: "minecraft:block/blue_stained_glass" } } })],
    ["assets/minecraft/models/block/blue_stained_glass.json", enc({ parent: "minecraft:block/cube_all", textures: { all: "minecraft:block/blue_stained_glass" } })],
    ["assets/minecraft/textures/block/blue_stained_glass.png", makeSolidPng(55, 95, 220, 140)],

    ["assets/minecraft/textures/entity/chest/normal.png", makeSolidPng(150, 108, 52, 255, 64, 64)],
  ]);

  const vanilla: PackAssetLayer = { label: "synthetic_vanilla", files };
  return {
    vanilla,
    customPacks: [],
    mergedFiles: new Map(files),
    overriddenPaths: new Set(),
  };
}

function findCachedVanillaZip(): string | null {
  const dir = getDefaultVanillaCacheDir();
  if (!fs.existsSync(dir)) return null;
  const zips = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".zip"))
    .sort();
  const preferred = zips.find((f) => f.startsWith("1.21.11_")) ?? zips[0];
  return preferred ? path.join(dir, preferred) : null;
}

function locateFixtureWorldDir(folderName: string): string | null {
  const candidates: string[] = [path.resolve(process.cwd(), "temp", "存档或建筑", folderName)];
  try {
    const common = execSync("git rev-parse --git-common-dir", {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (common) {
      const mainRepo = path.dirname(path.resolve(common));
      candidates.push(path.join(mainRepo, "temp", "存档或建筑", folderName));
    }
  } catch {
    // ignore outside git repo
  }
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.existsSync(path.join(c, "level.dat"))) {
      return c;
    }
  }
  return null;
}

function listDirSnapshot(root: string): string[] {
  const out: string[] = [];
  for (const ent of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(root, ent.name);
    const st = fs.statSync(full);
    out.push(`${ent.name}|${ent.isDirectory() ? "D" : "F"}|${st.size}|${Math.round(st.mtimeMs)}`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Test 1: RBM3 Binary Chunk Mesh Codec Round-Trip + Safety + Browser Entry
// ---------------------------------------------------------------------------

test("R2-C1 codec: RBM3 encode/decode round-trip (non-empty, empty, unaligned slice, corrupt magic, browser-safe)", () => {
  const opaque: EncodableMeshLike = {
    positions: new Float32Array([0, 0, 1, 1, 0, 1, 1, 1, 1, 0, 1, 1]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new Float32Array([0, 1, 1, 1, 1, 0, 0, 0]),
    colors: new Float32Array([1, 0.5, 0, 1, 1, 0.5, 0, 1, 1, 0.5, 0, 1, 1, 0.5, 0, 1]),
    lights: new Uint8Array([170, 255, 170, 255, 170, 255, 170, 255]),
    indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
    quadCount: 1,
  };
  const emptyMesh: EncodableMeshLike = {
    positions: new Float32Array(0),
    normals: new Float32Array(0),
    uvs: new Float32Array(0),
    colors: new Float32Array(0),
    lights: new Uint8Array(0),
    indices: new Uint32Array(0),
    quadCount: 0,
  };
  const occBits = new Uint8Array(32); // 16x1x16 = 256 bits = 32 bytes
  occBits[0] = 0b00000101;

  const encoded = encodeBinaryChunkMesh({
    chunkX: 6250,
    chunkZ: -12500,
    minY: -64,
    maxY: -64,
    sizeY: 1,
    empty: false,
    atlasKey: "0123456789abcdef",
    hasOverlayDelta: true,
    opaque,
    transparent: emptyMesh,
    occBits,
    occOccupiedCount: 2,
  });

  assert.equal(new TextDecoder().decode(encoded.subarray(0, 4)), BINARY_CHUNK_MESH_MAGIC);
  assert.equal(encoded.byteLength % 4, 0, "RBM3 payload should be 4-byte aligned");

  // Direct Uint8Array decode
  const decoded = decodeBinaryChunkMesh(encoded);
  assert.equal(decoded.header.version, 1);
  assert.equal(decoded.header.chunkX, 6250);
  assert.equal(decoded.header.chunkZ, -12500);
  assert.equal(decoded.header.minY, -64);
  assert.equal(decoded.header.maxY, -64);
  assert.equal(decoded.header.sizeY, 1);
  assert.equal(decoded.header.empty, false);
  assert.equal(decoded.header.atlasKey, "0123456789abcdef");
  assert.equal(decoded.header.hasOverlayDelta, true);
  assert.equal(decoded.header.occOccupiedCount, 2);
  assert.equal(decoded.opaque.quadCount, 1);
  assert.equal(decoded.opaque.vertexCount, 4);
  assert.equal(decoded.opaque.indexCount, 6);
  assert.deepEqual([...decoded.opaque.positions], [...opaque.positions]);
  assert.deepEqual([...decoded.opaque.normals], [0, 0, 127, 0, 0, 127, 0, 0, 127, 0, 0, 127]);
  assert.deepEqual([...decoded.opaque.colors], [255, 128, 0, 255, 255, 128, 0, 255, 255, 128, 0, 255, 255, 128, 0, 255]);
  assert.deepEqual([...decoded.opaque.lights!], [170, 255, 170, 255, 170, 255, 170, 255]);
  assert.deepEqual([...decoded.opaque.indices], [0, 1, 2, 0, 2, 3]);
  assert.equal(decoded.transparent.quadCount, 0);
  assert.equal(decoded.transparent.positions.length, 0);
  assert.deepEqual([...decoded.occBits], [...occBits]);

  // Unaligned subarray slice (byteOffset % 4 === 1) must decode identically without throwing!
  const unalignedBacking = new Uint8Array(encoded.byteLength + 5);
  unalignedBacking.set(encoded, 1);
  const unalignedSlice = unalignedBacking.subarray(1, 1 + encoded.byteLength);
  assert.equal(unalignedSlice.byteOffset & 3, 1);
  const decodedUnaligned = decodeBinaryChunkMesh(unalignedSlice);
  assert.deepEqual([...decodedUnaligned.opaque.positions], [...opaque.positions]);
  assert.deepEqual([...decodedUnaligned.occBits], [...occBits]);

  // ArrayBuffer decode
  const ab = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer;
  const decodedAb = decodeBinaryChunkMesh(ab);
  assert.equal(decodedAb.header.chunkX, 6250);

  // Empty chunk round-trip
  const emptyEnc = encodeBinaryChunkMesh({
    chunkX: 0,
    chunkZ: 0,
    minY: 0,
    maxY: -1,
    sizeY: 0,
    empty: true,
    atlasKey: "deadbeefcafebabe",
    hasOverlayDelta: false,
    opaque: emptyMesh,
    transparent: emptyMesh,
    occBits: new Uint8Array(0),
    occOccupiedCount: 0,
  });
  const emptyDec = decodeBinaryChunkMesh(emptyEnc);
  assert.equal(emptyDec.header.empty, true);
  assert.equal(emptyDec.header.sizeY, 0);
  assert.ok(emptyDec.header.maxY < emptyDec.header.minY);
  assert.equal(emptyDec.opaque.quadCount, 0);
  assert.equal(emptyDec.transparent.quadCount, 0);
  assert.equal(emptyDec.occBits.byteLength, 0);

  // Corrupt magic / truncated rejections
  const badMagic = new Uint8Array(encoded);
  badMagic[0] = 0x58; // 'X'
  assert.throws(() => decodeBinaryChunkMesh(badMagic), /magic/i);
  assert.throws(() => decodeBinaryChunkMesh(new Uint8Array(8)), /too short/i);
  assert.throws(() => decodeBinaryChunkMesh(encoded.subarray(0, 16)), /EOF|Corrupted/i);

  // Browser entry re-export & zero Node imports verification
  assert.equal(browserEntry.BINARY_CHUNK_MESH_MAGIC, "RBM3");
  assert.equal(typeof browserEntry.encodeBinaryChunkMesh, "function");
  assert.equal(typeof browserEntry.decodeBinaryChunkMesh, "function");
  const distChunkBinary = fs.readFileSync(path.resolve(import.meta.dirname, "..", "chunk-mesh-binary.js"), "utf8");
  assert.equal(/["']node:/.test(distChunkBinary), false, "chunk-mesh-binary.js must have ZERO node:* imports!");
});

// ---------------------------------------------------------------------------
// Test 2: Shared Static 3D Block Atlas (`semantic_clay` & `textured`)
// ---------------------------------------------------------------------------

test("R2-C1 static 3D atlas: semantic_clay (<64x64) + textured on synthetic & real cached vanilla assets", () => {
  const synthStack = createSyntheticResourceStack();
  const clay = buildStatic3DBlockAtlas(synthStack, "semantic_clay");
  assert.equal(clay.meta.mode, "semantic_clay");
  assert.equal(clay.meta.width, 64);
  assert.equal(clay.meta.height, 64);
  assert.equal(clay.meta.atlasKey.length, 16);
  assert.ok(clay.meta.uvByKey["__white__"]);
  assert.ok(clay.meta.uvByKey["__missing__"]);
  assert.ok(clay.meta.uvByKey["__clay_wall__"]);
  assert.equal(clay.meta.uvByKey["minecraft:block/stone"], undefined, "semantic_clay must NOT pack block PNGs");

  const texSynth = buildStatic3DBlockAtlas(synthStack, "textured");
  assert.equal(texSynth.meta.mode, "textured");
  assert.ok(texSynth.meta.width <= 4096 && texSynth.meta.height <= 4096);
  assert.ok(texSynth.meta.uvByKey["minecraft:block/stone"]);
  assert.ok(texSynth.meta.uvByKey["minecraft:entity/chest/normal"]);
  assert.ok(texSynth.meta.translucentKeys.includes("minecraft:block/blue_stained_glass"));

  // Deterministic atlasKey on an independent stack with identical bytes
  const synthStack2 = createSyntheticResourceStack();
  const texSynth2 = buildStatic3DBlockAtlas(synthStack2, "textured");
  assert.equal(texSynth2.meta.atlasKey, texSynth.meta.atlasKey, "atlasKey must be deterministic");

  // Fast worker reconstruction (< 5ms) with zero PNG decode
  const tProv0 = performance.now();
  const provider = createStatic3DAtlasProvider(texSynth.meta);
  const provMs = performance.now() - tProv0;
  assert.ok(provMs < 20, `createStatic3DAtlasProvider should be near-instant, got ${provMs.toFixed(2)}ms`);
  assert.equal(provider.hasKey("minecraft:block/stone"), true);
  assert.equal(provider.isTranslucentTexture("minecraft:block/blue_stained_glass"), true);
  assert.equal(provider.isTranslucentTexture("minecraft:block/stone"), false);

  // Real cached vanilla assets check (if present on this machine)
  const vanillaZip = findCachedVanillaZip();
  if (vanillaZip) {
    const tReal0 = performance.now();
    const realStack = createResourceStack(vanillaZip);
    const realAtlas = buildStatic3DBlockAtlas(realStack, "textured");
    const buildMs = performance.now() - tReal0;
    assert.ok(realAtlas.meta.width <= 4096 && realAtlas.meta.height <= 4096, `Vanilla atlas must fit <=4096, got ${realAtlas.meta.width}x${realAtlas.meta.height}`);
    assert.ok(Object.keys(realAtlas.meta.uvByKey).length > 500, "Expected >500 packed vanilla block/chest textures");
    assert.ok(realAtlas.meta.uvByKey["minecraft:block/stone"]);
    assert.ok(realAtlas.meta.uvByKey["minecraft:entity/chest/normal"]);

    // Verify deterministic atlasKey across fresh build
    const realStack2 = createResourceStack(vanillaZip);
    const realAtlas2 = buildStatic3DBlockAtlas(realStack2, "textured");
    assert.equal(realAtlas2.meta.atlasKey, realAtlas.meta.atlasKey);

    const tRecon0 = performance.now();
    const realProv = createStatic3DAtlasProvider(realAtlas.meta);
    const reconMs = performance.now() - tRecon0;
    assert.equal(realProv.hasKey("minecraft:block/oak_planks"), true);
    console.log(
      `[R2-C1 vanilla atlas] ${path.basename(vanillaZip)} -> ${realAtlas.meta.width}x${realAtlas.meta.height} ` +
        `(${Object.keys(realAtlas.meta.uvByKey).length} tiles, ${(realAtlas.pngBytes.byteLength / 1024).toFixed(1)}KB PNG, ` +
        `key=${realAtlas.meta.atlasKey}, build=${buildMs.toFixed(1)}ms, workerReconstruct=${reconMs.toFixed(2)}ms)`,
    );
  }
});

// ---------------------------------------------------------------------------
// Test 3: Full-Height 285-Block Chunk + Cross-Chunk Culling + DDA + Deltas
// ---------------------------------------------------------------------------

test("R2-C1 full-height mesher: 285-block span (Y=-64..220), zero 33-block truncation, cross-chunk culling, pickVoxelDDA, & deltas", () => {
  const tmpWorld = fs.mkdtempSync(path.join(os.tmpdir(), "rb-r2c-fullheight-"));
  try {
    const regionDir = path.join(tmpWorld, "region");
    const stack = createSyntheticResourceStack();
    const atlas = buildStatic3DBlockAtlas(stack, "textured");

    // Chunk (0, 0):
    // - Y = -64 bedrock floor (single block at 8,-64,8)
    // - Y = 64 water pool (4x4 at lx=6..9, lz=6..9)
    // - Y = 64..66 opaque stone wall right on the east border (lx = 15, lz = 4..7)
    // - Y = 220 tower roof (3x3 bricks at lx=7..9, lz=7..9)
    const centerBlocks: SyntheticBlock[] = [
      { lx: 8, wy: -64, lz: 8, name: "minecraft:bedrock" },
    ];
    for (let lz = 6; lz <= 9; lz++) {
      for (let lx = 6; lx <= 9; lx++) {
        centerBlocks.push({ lx, wy: 64, lz, name: "minecraft:water", properties: { level: "0" } });
      }
    }
    for (let wy = 64; wy <= 66; wy++) {
      for (let lz = 4; lz <= 7; lz++) {
        centerBlocks.push({ lx: 15, wy, lz, name: "minecraft:stone" });
      }
    }
    for (let lz = 7; lz <= 9; lz++) {
      for (let lx = 7; lx <= 9; lx++) {
        centerBlocks.push({ lx, wy: 220, lz, name: "minecraft:bricks" });
      }
    }

    // First write ONLY chunk (0, 0) without east neighbor to measure baseline exposed east faces
    writeSyntheticRegionMca(regionDir, 0, 0, [{ cx: 0, cz: 0, blocks: centerBlocks }]);
    const isolated = meshWorldChunk3D({
      worldDir: tmpWorld,
      chunkX: 0,
      chunkZ: 0,
      stack,
      atlasMeta: atlas.meta,
    });

    assert.equal(isolated.empty, false);
    assert.equal(isolated.minY, -64, "minY must reach Y=-64 bedrock");
    assert.equal(isolated.maxY, 220, "maxY must reach Y=220 tower roof (ZERO 33-block truncation!)");
    assert.equal(isolated.sizeY, 285, "sizeY must be exact 220 - (-64) + 1 = 285");
    assert.ok(isolated.opaqueQuads > 0, "Expected opaque quads");
    assert.ok(isolated.transparentQuads > 0, "Expected transparent water quads at Y=64");

    // Decode RBM3 and inspect east-facing quads at x=16 (the lx=15 wall's +X faces!)
    const countEastBorderFaces = (rbm3: Uint8Array): number => {
      const dec = decodeBinaryChunkMesh(rbm3);
      let count = 0;
      const pos = dec.opaque.positions;
      const norm = dec.opaque.normals;
      for (let q = 0; q < dec.opaque.quadCount; q++) {
        const vOff = q * 4 * 3;
        // East normal is (+127, 0, 0) and all 4 vertices sit at local x === 16
        if (
          norm[vOff] === 127 &&
          Math.abs(pos[vOff]! - 16) < 0.01 &&
          Math.abs(pos[vOff + 3]! - 16) < 0.01 &&
          Math.abs(pos[vOff + 6]! - 16) < 0.01 &&
          Math.abs(pos[vOff + 9]! - 16) < 0.01
        ) {
          count++;
        }
      }
      return count;
    };

    const eastFacesBeforeNeighbor = countEastBorderFaces(isolated.binary);
    assert.equal(eastFacesBeforeNeighbor, 12, "Expected 3*4 = 12 exposed east wall faces before neighbor chunk exists");

    // Now add neighbor chunk (1, 0) with matching opaque stone wall at lx = 0, Y = 64..66, lz = 4..7!
    const eastNeighborBlocks: SyntheticBlock[] = [];
    for (let wy = 64; wy <= 66; wy++) {
      for (let lz = 4; lz <= 7; lz++) {
        eastNeighborBlocks.push({ lx: 0, wy, lz, name: "minecraft:stone" });
      }
    }
    writeSyntheticRegionMca(regionDir, 0, 0, [
      { cx: 0, cz: 0, blocks: centerBlocks },
      { cx: 1, cz: 0, blocks: eastNeighborBlocks },
    ]);

    const seamless = meshWorldChunk3D({
      worldDir: tmpWorld,
      chunkX: 0,
      chunkZ: 0,
      stack,
      atlasMeta: atlas.meta,
    });
    const eastFacesWithNeighbor = countEastBorderFaces(seamless.binary);
    assert.equal(
      eastFacesWithNeighbor,
      0,
      "Shared opaque wall at x=15 next to neighbor chunk (1,0) x=0 MUST emit ZERO hidden interior faces!",
    );
    assert.equal(
      isolated.opaqueQuads - seamless.opaqueQuads,
      12,
      "Exactly 12 hidden cross-chunk faces must be culled",
    );

    // Verify occBits matches pickVoxelDDA on hits at BOTH Y = 64 (water) and Y = 220 (tower roof)!
    const decSeamless = decodeBinaryChunkMesh(seamless.binary);
    assert.equal(decSeamless.header.minY, -64);
    assert.equal(decSeamless.header.maxY, 220);
    assert.equal(decSeamless.header.sizeY, 285);
    assert.equal(decSeamless.occBits.byteLength, 285 * 32);

    const ddaSlot = {
      size: { x: 16, y: decSeamless.header.sizeY, z: 16 },
      baseOffset: { x: 0, y: 0, z: 0 },
      meshOffset: { x: decSeamless.header.chunkX * 16, y: decSeamless.header.minY, z: decSeamless.header.chunkZ * 16 },
      occBits: decSeamless.occBits,
    };
    const clipWorld = {
      min: { x: 0, y: -64, z: 0 },
      max: { x: 16, y: 221, z: 16 },
    };

    // Raycast downward at (7.5, 250, 7.5) -> hits tower roof at Y = 220!
    const hitRoof = pickVoxelDDA(
      { x: 7.5, y: 250, z: 7.5 },
      { x: 0, y: -1, z: 0 },
      ddaSlot,
      clipWorld,
    );
    assert.ok(hitRoof, "Expected DDA hit on Y=220 tower roof");
    assert.equal(hitRoof.localCoord.x, 7);
    assert.equal(hitRoof.localCoord.z, 7);
    assert.equal(decSeamless.header.minY + hitRoof.localCoord.y, 220);
    assert.deepEqual(hitRoof.normal, { x: 0, y: 1, z: 0 });

    // Raycast downward at (6.5, 100, 6.5) (outside 7..9 roof footprint) -> hits water at Y = 64!
    const hitWater = pickVoxelDDA(
      { x: 6.5, y: 100, z: 6.5 },
      { x: 0, y: -1, z: 0 },
      ddaSlot,
      clipWorld,
    );
    assert.ok(hitWater, "Expected DDA hit on Y=64 water");
    assert.equal(hitWater.localCoord.x, 6);
    assert.equal(hitWater.localCoord.z, 6);
    assert.equal(decSeamless.header.minY + hitWater.localCoord.y, 64);

    // Raycast horizontally at Y = -64 -> hits bedrock at (8, -64, 8)!
    const hitBedrock = pickVoxelDDA(
      { x: 2, y: -63.5, z: 8.5 },
      { x: 1, y: 0, z: 0 },
      ddaSlot,
      clipWorld,
    );
    assert.ok(hitBedrock, "Expected DDA hit on Y=-64 bedrock");
    assert.equal(hitBedrock.localCoord.x, 8);
    assert.equal(decSeamless.header.minY + hitBedrock.localCoord.y, -64);

    // Verify uncommitted delta overlay modifies the chunk mesh & expands vertical span immediately!
    const deltas = new Map<string, string | null>([
      ["8,250,8", "minecraft:gold_block"], // spire block above roof -> expands maxY to 250!
      ["7,220,7", null], // remove one roof brick
    ]);
    const withDelta = meshWorldChunk3D({
      worldDir: tmpWorld,
      chunkX: 0,
      chunkZ: 0,
      stack,
      atlasMeta: atlas.meta,
      uncommittedDeltas: deltas,
    });
    const decDelta = decodeBinaryChunkMesh(withDelta.binary);
    assert.equal(decDelta.header.hasOverlayDelta, true);
    assert.equal(decDelta.header.minY, -64);
    assert.equal(decDelta.header.maxY, 250, "Uncommitted delta at Y=250 must expand maxY immediately");
    assert.equal(decDelta.header.sizeY, 315);
    assert.notDeepEqual(withDelta.binary, seamless.binary);

    // Hit the newly added delta block at Y=250 via DDA!
    const hitSpire = pickVoxelDDA(
      { x: 8.5, y: 260, z: 8.5 },
      { x: 0, y: -1, z: 0 },
      {
        size: { x: 16, y: decDelta.header.sizeY, z: 16 },
        baseOffset: { x: 0, y: 0, z: 0 },
        meshOffset: { x: 0, y: decDelta.header.minY, z: 0 },
        occBits: decDelta.occBits,
      },
      { min: { x: 0, y: -64, z: 0 }, max: { x: 16, y: 251, z: 16 } },
    );
    assert.ok(hitSpire);
    assert.equal(decDelta.header.minY + hitSpire.localCoord.y, 250);

    // Far-coordinate precision check: chunk (6250, -12500) -> X=100000, Z=-200000 stays chunk-local [0..16]
    const farRx = Math.floor(6250 / 32);
    const farRz = Math.floor(-12500 / 32);
    writeSyntheticRegionMca(regionDir, farRx, farRz, [
      {
        cx: 6250,
        cz: -12500,
        isLightOn: false, // also exercises isLightOn===false column skylight fallback!
        blocks: [{ lx: 3, wy: 70, lz: 5, name: "minecraft:stone" }],
      },
    ]);
    const farRes = meshWorldChunk3D({
      worldDir: tmpWorld,
      chunkX: 6250,
      chunkZ: -12500,
      stack,
      atlasMeta: atlas.meta,
    });
    const farDec = decodeBinaryChunkMesh(farRes.binary);
    assert.equal(farDec.header.chunkX, 6250);
    assert.equal(farDec.header.chunkZ, -12500);
    assert.equal(farDec.header.minY, 70);
    assert.equal(farDec.header.sizeY, 1);
    for (let i = 0; i < farDec.opaque.positions.length; i += 3) {
      const px = farDec.opaque.positions[i]!;
      const py = farDec.opaque.positions[i + 1]!;
      const pz = farDec.opaque.positions[i + 2]!;
      assert.ok(px >= 0 && px <= 16, `Chunk-local X must stay in [0..16], got ${px}`);
      assert.ok(py >= 0 && py <= 1, `Chunk-local Y must stay in [0..1], got ${py}`);
      assert.ok(pz >= 0 && pz <= 16, `Chunk-local Z must stay in [0..16], got ${pz}`);
    }
    // Verify top face of unlit chunk received skylight=255 via fast column fallback
    let sawBrightSky = false;
    const lights = farDec.opaque.lights!;
    for (let i = 0; i < lights.length; i += 2) {
      if (lights[i + 1] === 255) sawBrightSky = true;
    }
    assert.equal(sawBrightSky, true, "Unlit chunk top face must receive full skyLight=255 via column fallback");

    // Empty chunk (absent on disk) emits tiny valid empty RBM3
    const absentRes = meshWorldChunk3D({
      worldDir: tmpWorld,
      chunkX: 99,
      chunkZ: 99,
      stack,
      atlasMeta: atlas.meta,
    });
    assert.equal(absentRes.empty, true);
    assert.equal(absentRes.sizeY, 0);
    assert.equal(absentRes.opaqueQuads, 0);
    assert.equal(decodeBinaryChunkMesh(absentRes.binary).header.empty, true);
  } finally {
    fs.rmSync(tmpWorld, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test 4: Real Read-Only `City 3 compressed` 9-Chunk Full-Height Benchmark
// ---------------------------------------------------------------------------

test("R2-C1 benchmark: real read-only City 3 compressed 9 adjacent full-height chunks", async (t) => {
  const city3Dir = locateFixtureWorldDir("City 3 compressed");
  if (!city3Dir) {
    t.skip("temp/存档或建筑/City 3 compressed fixture not present in this checkout");
    return;
  }

  const beforeSnap = listDirSnapshot(city3Dir);
  const overview = await scanWorldMapOverview(city3Dir);
  const centerCx = Math.floor(overview.initialFocus.x / 16);
  const centerCz = Math.floor(overview.initialFocus.z / 16);

  const vanillaZip = findCachedVanillaZip();
  const stack = vanillaZip ? createResourceStack(vanillaZip) : createSyntheticResourceStack();
  const atlas = buildStatic3DBlockAtlas(stack, "textured");
  const cache = new Chunk3DResourceCache(
    stack,
    atlas.meta,
    "textured",
    overview.dataVersion > 0 ? overview.dataVersion : 4671,
  );

  const coords: Array<readonly [number, number]> = [];
  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      coords.push([centerCx + dx, centerCz + dz]);
    }
  }

  const results = [];
  let totalBytes = 0;
  let totalOpaqueQuads = 0;
  let totalTransQuads = 0;
  let globalMinY = Number.POSITIVE_INFINITY;
  let globalMaxY = Number.NEGATIVE_INFINITY;

  const tAll0 = performance.now();
  for (const [cx, cz] of coords) {
    const res = meshWorldChunk3D({
      worldDir: city3Dir,
      dimensionId: overview.dimensionId,
      dataVersion: overview.dataVersion > 0 ? overview.dataVersion : undefined,
      chunkX: cx,
      chunkZ: cz,
      stack,
      atlasMeta: atlas.meta,
      resourceCache: cache,
    });
    results.push(res);
    totalBytes += res.binary.byteLength;
    totalOpaqueQuads += res.opaqueQuads;
    totalTransQuads += res.transparentQuads;
    if (!res.empty) {
      if (res.minY < globalMinY) globalMinY = res.minY;
      if (res.maxY > globalMaxY) globalMaxY = res.maxY;
    }

    // Verify every emitted RBM3 decodes cleanly with valid chunk-local coordinates
    const dec = decodeBinaryChunkMesh(res.binary);
    assert.equal(dec.header.chunkX, cx);
    assert.equal(dec.header.chunkZ, cz);
    assert.equal(dec.header.atlasKey, atlas.meta.atlasKey);
    assert.equal(dec.opaque.quadCount, res.opaqueQuads);
    assert.equal(dec.transparent.quadCount, res.transparentQuads);
  }
  const totalElapsedMs = performance.now() - tAll0;

  const nonEmptyCount = results.filter((r) => !r.empty).length;
  assert.ok(nonEmptyCount >= 5, `Expected at least 5 non-empty chunks near City 3 center, got ${nonEmptyCount}`);
  assert.ok(totalOpaqueQuads > 1000, `Expected >1000 opaque quads across 9 City 3 chunks, got ${totalOpaqueQuads}`);
  assert.ok(
    globalMaxY - globalMinY + 1 > 64,
    `Expected full vertical City 3 span > 64 blocks (zero 33-block truncation!), got ${globalMinY}..${globalMaxY}`,
  );

  // Strictly read-only verification on City 3 compressed
  const afterSnap = listDirSnapshot(city3Dir);
  assert.deepEqual(afterSnap, beforeSnap, "City 3 compressed directory MUST stay 100% read-only");

  const perChunkMs = results.map((r) => r.elapsedMs);
  const coldFirstMs = perChunkMs[0]!;
  const warmAvgMs =
    perChunkMs.length > 1
      ? perChunkMs.slice(1).reduce((a, b) => a + b, 0) / (perChunkMs.length - 1)
      : coldFirstMs;
  const avgAllMs = totalElapsedMs / results.length;
  const avgBytes = Math.round(totalBytes / results.length);

  console.log(
    `[R2-C1 City 3 9-chunk benchmark] center=(${centerCx},${centerCz}) assets=${vanillaZip ? path.basename(vanillaZip) : "synthetic"} | ` +
      `nonEmpty=${nonEmptyCount}/9 | spanY=${globalMinY}..${globalMaxY} (${globalMaxY - globalMinY + 1} blocks) | ` +
      `total=${totalElapsedMs.toFixed(1)}ms | avg=${avgAllMs.toFixed(2)}ms/chunk (chunk#1=${coldFirstMs.toFixed(2)}ms, warm#2..9=${warmAvgMs.toFixed(2)}ms) | ` +
      `perChunkMs=[${perChunkMs.map((m) => m.toFixed(1)).join(",")}] | ` +
      `avgRBM3=${(avgBytes / 1024).toFixed(1)}KB (${avgBytes}B) | quads=${totalOpaqueQuads} opaque + ${totalTransQuads} trans`,
  );
});
