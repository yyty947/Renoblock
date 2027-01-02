#!/usr/bin/env node
/**
 * Comprehensive out-of-tree clean single-package E2E verification harness (`npm pack` -> `npm install <tgz>`).
 * Covers all 7 checks from `docs/WAVE1_2_AUDIT_CODEX_20261230.md` Section 4.2 without importing any source
 * modules from repo `packages/*`, using:
 *   - Isolated temp stage dir (zero repo dirt in `dist-pkg/`)
 *   - Isolated out-of-tree system temp dir (`fs.mkdtempSync(os.tmpdir()/rb_clean_e2e_*)`)
 *   - Isolated `RENOBLOCK_HOME` + cold `LOCALAPPDATA` / `XDG_CACHE_HOME` + empty CWD
 *   - OS-allocated free localhost port (NEVER 19417, no PRNG)
 *   - Guaranteed `finally` teardown & cleanup (zero orphan daemon processes or temp dirs)
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import zlib from "node:zlib";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const PACK_SCRIPT = path.join(REPO_ROOT, "scripts", "pack-single-pkg.mjs");
const DEFAULT_DEV_PORT = 19417;
const SIGN_SECRET = "E2E_SIGN_SECRET_DO_NOT_LEAK_9917";
const STRICT_WAVE35 =
  process.argv.includes("--strict-p0") || process.env.RENOBLOCK_E2E_STRICT_WAVE35 === "1";

const VoxelPresence = Object.freeze({
  UNSET: 0,
  AIR: 1,
  BLOCK: 2,
  SKIP: 3,
});

const REQUIRED_DATA_FILES = [
  "data/mc-1.21.11/blocks-physics.json",
  "data/mc-1.21.11/blocks-whitelist.json",
  "data/mc-1.21.11/item-categories.json",
  "data/mc-26.2/blocks-physics.json",
  "data/mc-26.2/blocks-whitelist.json",
  "data/mc-26.2/item-categories.json",
];

const REQUIRED_CRAFT_GUIDE_FILES = [
  "aesthetics.md",
  "anti_ai_slop.md",
  "palette_and_light.md",
  "roof_and_openings.md",
  "survival_rules.md",
];

const REQUIRED_SKILL_FILES = [
  "skills/renoblock/SKILL.md",
  ...REQUIRED_CRAFT_GUIDE_FILES.map((f) => `skills/renoblock/references/${f}`),
];

const ALL_GUIDE_TOPICS = [
  "aesthetics",
  "anti_ai_slop",
  "roof_and_openings",
  "palette_and_light",
  "survival_rules",
  "api_cheatsheet",
  "all",
];

const EXPECTED_9_MCP_TOOLS = [
  "projects",
  "inspect_space",
  "render_view",
  "propose_plan",
  "script_apply",
  "script_history",
  "manage_groups",
  "export_delivery",
  "get_guide",
];

const FORBIDDEN_TAR_RULES = [
  { label: "packages/runner", re: /^packages\/runner(\/|$)/i },
  { label: "pi-ai / pi-agent", re: /pi-ai|pi-agent/i },
  { label: "tests directory or *.test.js", re: /(^|\/)tests(\/|$)|\.test\.js$/i },
  { label: "temp directory", re: /(^|\/)temp(\/|$)/i },
  { label: "vanilla or stray .png texture", re: /\.png$/i },
  { label: "api-key file", re: /api[-_]?key/i },
  { label: "schematic / world / jar binary", re: /\.(litematic|schem|mca|jar)$/i },
  { label: "pack stage ownership marker", re: /(^|\/)\.renoblock_pack_stage$/i },
];

function logCheck(checkNum, title, detail) {
  console.log(`[PASS ${checkNum}/7] ${title}${detail ? ` — ${detail}` : ""}`);
}

function runNpmSync(args, cwd, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  if (process.platform === "win32") {
    return execFileSync("cmd.exe", ["/c", "npm", ...args], {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
    });
  }
  return execFileSync("npm", args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
  });
}

function readCString(buf, start, end) {
  let stop = start;
  while (stop < end && buf[stop] !== 0) stop++;
  return buf.subarray(start, stop).toString("utf8");
}

function parsePaxPath(paxPayload) {
  const text = paxPayload.toString("utf8");
  let idx = 0;
  while (idx < text.length) {
    const sp = text.indexOf(" ", idx);
    if (sp < 0) break;
    const len = Number(text.slice(idx, sp));
    if (!Number.isInteger(len) || len <= 0) break;
    const record = text.slice(sp + 1, idx + len);
    if (record.startsWith("path=")) {
      return record.slice("path=".length).replace(/\n$/, "");
    }
    idx += len;
  }
  return null;
}

function readTarballEntries(tgzPath) {
  const tarBuf = zlib.gunzipSync(fs.readFileSync(tgzPath));
  const files = new Map();
  let offset = 0;
  let nextPaxPath = null;
  let nextGnuLongName = null;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = readCString(header, 0, 100);
    const rawPrefix = readCString(header, 345, 500);
    const rawSize = readCString(header, 124, 136).trim();
    const size = rawSize ? parseInt(rawSize, 8) : 0;
    const typeflag = String.fromCharCode(header[156] || 0);
    offset += 512;

    const data = tarBuf.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;

    if (typeflag === "x") {
      nextPaxPath = parsePaxPath(data);
      continue;
    }
    if (typeflag === "L") {
      nextGnuLongName = data.toString("utf8").replace(/\0+$/, "");
      continue;
    }

    let fullName = nextPaxPath ?? nextGnuLongName ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    nextPaxPath = null;
    nextGnuLongName = null;

    if (typeflag === "5" || fullName.endsWith("/")) continue;
    fullName = fullName.replace(/^\.\//, "").replace(/^package\//, "");
    files.set(fullName, Buffer.from(data));
  }
  return files;
}

/** Allocates an ephemeral free localhost port strictly != 19417 via OS socket binding. */
async function allocateFreeLocalPort(forbiddenPort = DEFAULT_DEV_PORT) {
  const heldServers = [];
  try {
    for (let attempt = 0; attempt < 16; attempt++) {
      const srv = net.createServer();
      await new Promise((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(0, "127.0.0.1", resolve);
      });
      const addr = srv.address();
      assert.ok(addr && typeof addr === "object", "Failed to bind ephemeral localhost port");
      if (addr.port !== forbiddenPort) {
        const chosen = addr.port;
        await new Promise((resolve) => srv.close(resolve));
        return chosen;
      }
      heldServers.push(srv);
    }
    throw new Error(`Could not allocate a free localhost port other than ${forbiddenPort}`);
  } finally {
    await Promise.all(heldServers.map((s) => new Promise((resolve) => s.close(resolve))));
  }
}

async function isPortOpen(port) {
  return await new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.setTimeout(500);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

async function rmDirWithRetry(dirPath, retries = 8) {
  for (let i = 0; i <= retries; i++) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      if (!fs.existsSync(dirPath)) return;
    } catch (err) {
      if (i === retries) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 120 * (i + 1)));
  }
}

function runPackExpectFailure(args, cwd, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  if (!("RENOBLOCK_PACK_STAGE_DIR" in extraEnv)) {
    delete env.RENOBLOCK_PACK_STAGE_DIR;
  }
  try {
    execFileSync(process.execPath, [PACK_SCRIPT, ...args], {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const stdout = err?.stdout ? String(err.stdout) : "";
    const stderr = err?.stderr ? String(err.stderr) : "";
    return { status: err?.status ?? 1, output: `${stdout}\n${stderr}` };
  }
  throw new Error(`Expected pack-single-pkg.mjs to fail for args=${JSON.stringify(args)}, but it succeeded!`);
}

function packLitematicaBlockStates(paletteIndices, paletteSize) {
  const bitsPerEntry = Math.max(2, Math.ceil(Math.log2(Math.max(1, paletteSize))));
  const mask64 = (1n << 64n) - 1n;
  const longCount = Number((BigInt(paletteIndices.length) * BigInt(bitsPerEntry) + 63n) / 64n);
  const unsigned = new BigUint64Array(longCount);

  for (let i = 0; i < paletteIndices.length; i++) {
    const val = BigInt(paletteIndices[i]);
    const startBit = i * bitsPerEntry;
    const startLong = Math.floor(startBit / 64);
    const bitOffset = startBit - startLong * 64;
    unsigned[startLong] = (unsigned[startLong] | ((val << BigInt(bitOffset)) & mask64)) & mask64;
    if (bitOffset + bitsPerEntry > 64) {
      unsigned[startLong + 1] = (unsigned[startLong + 1] | (val >> BigInt(64 - bitOffset))) & mask64;
    }
  }

  const signed = new BigInt64Array(longCount);
  for (let i = 0; i < longCount; i++) {
    signed[i] = BigInt.asIntN(64, unsigned[i]);
  }
  return signed;
}

function unpackLitematicaBlockNameAt(region, x, y, z) {
  const sx = Math.abs(Number(region.Size.x));
  const sy = Math.abs(Number(region.Size.y));
  const sz = Math.abs(Number(region.Size.z));
  assert.ok(
    x >= 0 && y >= 0 && z >= 0 && x < sx && y < sy && z < sz,
    `Coord (${x},${y},${z}) out of exported region bounds ${sx}x${sy}x${sz}`,
  );
  const palette = region.BlockStatePalette ?? [];
  if (palette.length <= 1) return palette[0]?.Name ?? "minecraft:air";
  const bitsPerEntry = Math.max(2, Math.ceil(Math.log2(palette.length)));
  const mask = (1n << BigInt(bitsPerEntry)) - 1n;
  const idx = (y * sz + z) * sx + x;
  const startBit = idx * bitsPerEntry;
  const startLong = Math.floor(startBit / 64);
  const bitOffset = startBit - startLong * 64;
  const blockStates = region.BlockStates;
  const lo = BigInt.asUintN(64, BigInt(blockStates[startLong]));
  let val = (lo >> BigInt(bitOffset)) & mask;
  if (bitOffset + bitsPerEntry > 64) {
    const hi = BigInt.asUintN(64, BigInt(blockStates[startLong + 1]));
    val = (val | (hi << BigInt(64 - bitOffset))) & mask;
  }
  return palette[Number(val)]?.Name ?? "minecraft:air";
}

/**
 * Synthesizes a valid Java 1.21.11 (DataVersion 4671) `.litematic` file using `nbtify`
 * loaded strictly from the out-of-tree installed `node_modules` (zero repo `packages/*` imports).
 */
async function createSyntheticLitematic(NBT, { addCandidateBlock = false, extraBlocks = [] } = {}) {
  const size = { x: 8, y: 5, z: 8 };
  const volume = size.x * size.y * size.z;
  const presence = new Uint8Array(volume).fill(VoxelPresence.AIR);
  const paletteIndices = new Uint16Array(volume);
  const palette = [{ Name: "minecraft:air" }];
  const paletteMap = new Map([["minecraft:air", 0]]);

  const internBlock = (blockId, props = undefined) => {
    const sortedKeys = props ? Object.keys(props).sort() : [];
    const key =
      sortedKeys.length > 0
        ? `${blockId}[${sortedKeys.map((k) => `${k}=${props[k]}`).join(",")}]`
        : blockId;
    const existing = paletteMap.get(key);
    if (existing !== undefined) return existing;
    const idx = palette.length;
    palette.push(sortedKeys.length > 0 ? { Name: blockId, Properties: { ...props } } : { Name: blockId });
    paletteMap.set(key, idx);
    return idx;
  };

  const setVoxel = (x, y, z, blockId, props) => {
    const idx = (y * size.z + z) * size.x + x;
    presence[idx] = blockId === "minecraft:air" ? VoxelPresence.AIR : VoxelPresence.BLOCK;
    paletteIndices[idx] = internBlock(blockId, props);
  };

  // Solid 8x8 stone floor at y=0
  for (let x = 0; x < size.x; x++) {
    for (let z = 0; z < size.z; z++) {
      setVoxel(x, 0, z, "minecraft:stone");
    }
  }
  // North cobblestone wall at z=0, x=1..6, y=1..2
  for (let x = 1; x <= 6; x++) {
    setVoxel(x, 1, 0, "minecraft:cobblestone");
    setVoxel(x, 2, 0, "minecraft:cobblestone");
  }
  // Locked non-empty chest at (6,1,4) with unobstructed lid at (6,2,4)
  setVoxel(6, 1, 4, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
  // Oak sign at (2,1,2) carrying secret text that MUST NOT leak while global text read is OFF
  setVoxel(2, 1, 2, "minecraft:oak_sign", { rotation: "0", waterlogged: "false" });

  if (addCandidateBlock) {
    setVoxel(1, 1, 5, "minecraft:stone_bricks");
  }
  for (const extra of extraBlocks) {
    setVoxel(extra.x, extra.y, extra.z, extra.blockId, extra.props);
  }

  let totalBlocks = 0;
  for (let i = 0; i < volume; i++) {
    if (presence[i] === VoxelPresence.BLOCK) totalBlocks++;
  }

  const blockStates = packLitematicaBlockStates(paletteIndices, palette.length);
  const nowMs = BigInt(Date.now());
  const rootNbt = {
    Metadata: {
      Author: "CleanPackE2E",
      Description: "Synthetic 1.21.11 E2E fixture",
      EnclosingSize: { x: new NBT.Int32(size.x), y: new NBT.Int32(size.y), z: new NBT.Int32(size.z) },
      Name: addCandidateBlock ? "CleanPackE2ECandidate" : "CleanPackE2EBase",
      RegionCount: new NBT.Int32(1),
      TimeCreated: nowMs,
      TimeModified: nowMs,
      TotalBlocks: new NBT.Int32(totalBlocks),
      TotalVolume: new NBT.Int32(volume),
    },
    MinecraftDataVersion: new NBT.Int32(4671),
    Regions: {
      CleanE2ERegion: {
        BlockStatePalette: palette,
        BlockStates: blockStates,
        Entities: [],
        PendingBlockTicks: [],
        PendingFluidTicks: [],
        Position: { x: new NBT.Int32(0), y: new NBT.Int32(0), z: new NBT.Int32(0) },
        Size: { x: new NBT.Int32(size.x), y: new NBT.Int32(size.y), z: new NBT.Int32(size.z) },
        TileEntities: [
          {
            id: "minecraft:chest",
            x: new NBT.Int32(6),
            y: new NBT.Int32(1),
            z: new NBT.Int32(4),
            Items: [
              {
                Slot: new NBT.Int8(0),
                id: "minecraft:diamond",
                count: new NBT.Int32(1),
              },
            ],
          },
          {
            id: "minecraft:oak_sign",
            x: new NBT.Int32(2),
            y: new NBT.Int32(1),
            z: new NBT.Int32(2),
            front_text: {
              messages: [`"${SIGN_SECRET}"`, '""', '""', '""'],
            },
            back_text: {
              messages: ['""', '""', '""', '""'],
            },
          },
        ],
      },
    },
    SubVersion: new NBT.Int32(1),
    Version: new NBT.Int32(7),
  };

  const rawNbt = await NBT.write(rootNbt, {
    endian: "big",
    compression: null,
    bedrockLevel: false,
    rootName: "",
  });
  return zlib.gzipSync(Buffer.from(rawNbt));
}

function packMcaNonSpanningBlockStates(indices, paletteLength) {
  assert.equal(indices.length, 4096);
  const bitsPerEntry = Math.max(4, Math.ceil(Math.log2(Math.max(2, paletteLength))));
  const entriesPerLong = Math.floor(64 / bitsPerEntry);
  const longCount = Math.ceil(4096 / entriesPerLong);
  const out = new BigInt64Array(longCount);
  let idx = 0;
  for (let li = 0; li < longCount; li++) {
    let word = 0n;
    for (let j = 0; j < entriesPerLong && idx < 4096; j++, idx++) {
      word |= BigInt(indices[idx]) << BigInt(j * bitsPerEntry);
    }
    out[li] = BigInt.asIntN(64, word);
  }
  return out;
}

function makeMcaSection(NBT, sy, blocks, fillBlock = { Name: "minecraft:air" }) {
  const palette = [fillBlock];
  const paletteMap = new Map();
  const keyOf = (b) =>
    b.Properties
      ? `${b.Name}[${Object.keys(b.Properties)
          .sort()
          .map((k) => `${k}=${b.Properties[k]}`)
          .join(",")}]`
      : b.Name;
  paletteMap.set(keyOf(fillBlock), 0);

  const indices = new Array(4096).fill(0);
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

  const blockStates = { palette };
  if (palette.length > 1) {
    blockStates.data = packMcaNonSpanningBlockStates(indices, palette.length);
  }
  return {
    Y: new NBT.Int8(sy),
    block_states: blockStates,
  };
}

async function buildSyntheticMcaBuffer(NBT, slots) {
  const header = Buffer.alloc(8192);
  const sectorChunks = [];
  let nextSector = 2;

  for (const slot of slots) {
    const slotIdx = slot.lx + slot.lz * 32;
    const rawNbt = await NBT.write(slot.nbt, {
      endian: "big",
      compression: null,
      bedrockLevel: false,
      rootName: "",
    });
    const compressed = zlib.deflateSync(Buffer.from(rawNbt));
    const bodyBuf = Buffer.alloc(5 + compressed.byteLength);
    bodyBuf.writeUInt32BE(compressed.byteLength + 1, 0);
    bodyBuf[4] = 2; // zlib
    compressed.copy(bodyBuf, 5);

    const sectors = Math.max(1, Math.ceil(bodyBuf.length / 4096));
    const padded = Buffer.alloc(sectors * 4096);
    bodyBuf.copy(padded, 0);

    const loc = ((nextSector & 0xffffff) << 8) | (sectors & 0xff);
    header.writeUInt32BE(loc >>> 0, slotIdx * 4);
    header.writeUInt32BE(1700000000 >>> 0, 4096 + slotIdx * 4);
    sectorChunks.push(padded);
    nextSector += sectors;
  }

  return Buffer.concat([header, ...sectorChunks]);
}

/**
 * Synthesizes a valid Java 1.21.11 Anvil `.mca` world (level.dat + region/r.0.0.mca)
 * with chunk (0,0) populated — including a 4-block cropped wall stub at Y=64..67 above
 * a deep underground wall column + observer at (4,56,5) — and chunk (1,0) intentionally
 * missing so UNSET rejection is also exercised end-to-end.
 */
async function createSyntheticMcaWorld(NBT, worldDir) {
  fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
  const levelNbt = {
    Data: {
      DataVersion: new NBT.Int32(4671),
      LevelName: "CleanPackE2ESyntheticWorld",
      Version: {
        Id: new NBT.Int32(4671),
        Name: "1.21.11",
        Series: "main",
        Snapshot: new NBT.Int8(0),
      },
    },
  };
  const rawLevel = await NBT.write(levelNbt, {
    endian: "big",
    compression: null,
    bedrockLevel: false,
    rootName: "",
  });
  fs.writeFileSync(path.join(worldDir, "level.dat"), zlib.gzipSync(Buffer.from(rawLevel)));

  // Section Y=3 (world Y=48..63): wall column at (5,55..63,5) + observer at (4,56,5) watching (5,56,5)
  const sec3Blocks = [];
  for (let wy = 55; wy <= 63; wy++) {
    sec3Blocks.push({
      lx: 5,
      ly: wy - 48,
      lz: 5,
      Name: "minecraft:cobblestone_wall",
      Properties: { east: "none", north: "none", south: "none", up: "true", waterlogged: "false", west: "none" },
    });
  }
  sec3Blocks.push({
    lx: 4,
    ly: 56 - 48,
    lz: 5,
    Name: "minecraft:observer",
    Properties: { facing: "west", powered: "false" },
  });

  // Section Y=4 (world Y=64..79): stone floor at Y=64, 4-block wall stub at (5,64..67,5), oak_planks at (8..9,65,8)
  const sec4Blocks = [];
  for (let z = 0; z < 16; z++) {
    for (let x = 0; x < 16; x++) {
      if (x === 5 && z === 5) continue;
      sec4Blocks.push({ lx: x, ly: 0, lz: z, Name: "minecraft:stone" });
    }
  }
  for (let wy = 64; wy <= 67; wy++) {
    sec4Blocks.push({
      lx: 5,
      ly: wy - 64,
      lz: 5,
      Name: "minecraft:cobblestone_wall",
      Properties: { east: "none", north: "none", south: "none", up: "true", waterlogged: "false", west: "none" },
    });
  }
  sec4Blocks.push({ lx: 8, ly: 1, lz: 8, Name: "minecraft:oak_planks" });
  sec4Blocks.push({ lx: 9, ly: 1, lz: 8, Name: "minecraft:oak_planks" });

  const chunk00 = {
    DataVersion: new NBT.Int32(4671),
    Status: "minecraft:full",
    xPos: new NBT.Int32(0),
    zPos: new NBT.Int32(0),
    yPos: new NBT.Int32(-4),
    sections: [makeMcaSection(NBT, 3, sec3Blocks), makeMcaSection(NBT, 4, sec4Blocks)],
    block_entities: [],
  };

  const mcaBuf = await buildSyntheticMcaBuffer(NBT, [{ lx: 0, lz: 0, nbt: chunk00 }]);
  const mcaPath = path.join(worldDir, "region", "r.0.0.mca");
  fs.writeFileSync(mcaPath, mcaBuf);
  return { mcaPath };
}

let rpcSeq = 1;
async function callMcpRpc(mcpUrl, method, params = {}) {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: rpcSeq++,
      method,
      params,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  assert.equal(res.status, 200, `MCP HTTP ${method} expected 200, got ${res.status}`);
  const payload = await res.json();
  assert.ok(payload.result, `MCP ${method} missing result: ${JSON.stringify(payload)}`);
  return payload.result;
}

async function callMcpTool(mcpUrl, name, args = {}, { parseJson = true } = {}) {
  const result = await callMcpRpc(mcpUrl, "tools/call", { name, arguments: args });
  const textItem = Array.isArray(result.content) ? result.content.find((c) => c.type === "text") : undefined;
  const rawText = textItem?.text ?? "";
  let json = null;
  if (parseJson && rawText) {
    try {
      json = JSON.parse(rawText);
    } catch {
      json = null;
    }
  }
  return {
    isError: Boolean(result.isError),
    rawText,
    json,
    content: result.content ?? [],
  };
}

function ensureBuildArtifactsPresent() {
  const requiredBuilt = [
    "packages/contracts/dist/index.js",
    "packages/io/dist/index.js",
    "packages/core/dist/index.js",
    "packages/render/dist/index.js",
    "packages/daemon/dist/index.js",
    "packages/daemon/dist/cli.js",
    "packages/daemon/dist/gametest.js",
    "packages/daemon/dist/script-worker.js",
  ];
  const missingBackend = requiredBuilt.filter((rel) => !fs.existsSync(path.join(REPO_ROOT, rel)));
  if (missingBackend.length > 0) {
    console.log(`[build] Missing ${missingBackend.length} backend build artifact(s); running \`npm run build\`...`);
    runNpmSync(["run", "build"], REPO_ROOT);
  }

  const webIndex = path.join(REPO_ROOT, "packages", "web", "dist", "index.html");
  const webAssets = path.join(REPO_ROOT, "packages", "web", "dist", "assets");
  const hasWebJs =
    fs.existsSync(webIndex) &&
    fs.existsSync(webAssets) &&
    fs.readdirSync(webAssets).some((f) => f.endsWith(".js"));
  if (!hasWebJs) {
    console.log("[build] Missing @renoblock/web dist artifacts; running `npm --workspace @renoblock/web run build`...");
    runNpmSync(["--workspace", "@renoblock/web", "run", "build"], REPO_ROOT);
  }
}

async function waitForDaemonHealth(port, child, getStderr) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Installed daemon exited prematurely (code=${child.exitCode}): ${getStderr()}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        return await res.json();
      }
    } catch {
      // keep waiting until listening
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for installed daemon on port ${port}. stderr=${getStderr()}`);
}

async function stopDaemonCleanly(child, port, homeDir) {
  if (!child || child.exitCode !== null) return;
  const exitPromise = new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve();
      return;
    }
    child.once("close", () => resolve());
    child.once("exit", () => resolve());
  });

  // 1. Prefer graceful authenticated /api/shutdown using daemon.json shutdownSecret
  try {
    const infoPath = path.join(homeDir, "daemon.json");
    if (fs.existsSync(infoPath)) {
      const info = JSON.parse(fs.readFileSync(infoPath, "utf8"));
      if (typeof info.shutdownSecret === "string" && info.shutdownSecret.length > 0) {
        await fetch(`http://127.0.0.1:${port}/api/shutdown`, {
          method: "POST",
          headers: { "X-Renoblock-Shutdown": info.shutdownSecret },
          signal: AbortSignal.timeout(3000),
        }).catch(() => {});
      }
    }
  } catch {
    // fall through to process signal
  }

  // 2. Wait up to 5s for graceful exit, then force terminate
  const exitedGracefully = await Promise.race([
    exitPromise.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
  ]);
  if (!exitedGracefully && child.exitCode === null) {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
    const exitedTerm = await Promise.race([
      exitPromise.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 2500)),
    ]);
    if (!exitedTerm && child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      await Promise.race([exitPromise, new Promise((resolve) => setTimeout(resolve, 2000))]);
    }
  }
}

async function main() {
  const tStart = performance.now();
  const distPkgExistedBefore = fs.existsSync(path.join(REPO_ROOT, "dist-pkg"));

  let tmpStageDir = null;
  let tmpRoot = null;
  let daemonChild = null;
  let freePort = 0;
  let tmpHome = null;
  const extraCleanupDirs = [];

  try {
    // =========================================================================
    // CHECK 1: P0-05 Safe Owned Stage Isolation + Build & Pack + Tarball Hygiene
    // =========================================================================
    ensureBuildArtifactsPresent();
    tmpStageDir = fs.mkdtempSync(path.join(os.tmpdir(), "rb_pack_parent_"));

    // P0-05 Regression (a): Reject empty / whitespace / repo-root / symlink stage args WITHOUT touching CWD!
    const p05ScratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "rb_pack_p05_guard_"));
    extraCleanupDirs.push(p05ScratchDir);
    const cwdSentinel = path.join(p05ScratchDir, "cwd_must_survive.txt");
    fs.writeFileSync(cwdSentinel, "CWD_SENTINEL_INTACT_9917\n", "utf8");

    const emptyArgFail = runPackExpectFailure(["--stage-dir", ""], p05ScratchDir);
    assert.match(emptyArgFail.output, /INVALID_STAGE_DIR_ARG/, `Expected INVALID_STAGE_DIR_ARG for --stage-dir "", got: ${emptyArgFail.output}`);
    assert.equal(fs.readFileSync(cwdSentinel, "utf8"), "CWD_SENTINEL_INTACT_9917\n", "--stage-dir \"\" touched CWD!");

    const emptyEqFail = runPackExpectFailure(["--stage-dir="], p05ScratchDir);
    assert.match(emptyEqFail.output, /INVALID_STAGE_DIR_ARG/, `Expected INVALID_STAGE_DIR_ARG for --stage-dir=, got: ${emptyEqFail.output}`);
    assert.equal(fs.readFileSync(cwdSentinel, "utf8"), "CWD_SENTINEL_INTACT_9917\n", "--stage-dir= touched CWD!");

    const emptyEnvFail = runPackExpectFailure([], p05ScratchDir, { RENOBLOCK_PACK_STAGE_DIR: "   " });
    assert.match(emptyEnvFail.output, /INVALID_STAGE_DIR_ARG/, `Expected INVALID_STAGE_DIR_ARG for empty env, got: ${emptyEnvFail.output}`);
    assert.equal(fs.readFileSync(cwdSentinel, "utf8"), "CWD_SENTINEL_INTACT_9917\n", "Empty RENOBLOCK_PACK_STAGE_DIR touched CWD!");

    const repoRootFail = runPackExpectFailure(["--stage-dir", REPO_ROOT], p05ScratchDir);
    assert.match(repoRootFail.output, /INVALID_STAGE_DIR_ARG/, `Expected INVALID_STAGE_DIR_ARG for repo root, got: ${repoRootFail.output}`);

    const symlinkTargetDir = path.join(p05ScratchDir, "real_target");
    const symlinkTargetSubDir = path.join(symlinkTargetDir, "nested_sub");
    fs.mkdirSync(symlinkTargetSubDir, { recursive: true });
    const symlinkTargetSentinel = path.join(symlinkTargetDir, "target_sentinel.txt");
    fs.writeFileSync(symlinkTargetSentinel, "SYMLINK_TARGET_INTACT\n", "utf8");
    const junctionLink = path.join(p05ScratchDir, "stage_junction");
    fs.symlinkSync(symlinkTargetDir, junctionLink, process.platform === "win32" ? "junction" : "dir");
    const junctionFail = runPackExpectFailure(["--stage-dir", junctionLink], p05ScratchDir);
    assert.match(junctionFail.output, /INVALID_STAGE_DIR_ARG/, `Expected INVALID_STAGE_DIR_ARG for symlink/junction, got: ${junctionFail.output}`);
    const junctionNestedFail = runPackExpectFailure(["--stage-dir", path.join(junctionLink, "nested_sub")], p05ScratchDir);
    assert.match(junctionNestedFail.output, /INVALID_STAGE_DIR_ARG/, `Expected INVALID_STAGE_DIR_ARG for nested path under symlink/junction, got: ${junctionNestedFail.output}`);
    assert.equal(fs.readFileSync(symlinkTargetSentinel, "utf8"), "SYMLINK_TARGET_INTACT\n", "Symlink rejection touched target dir!");

    // P0-05 Regression (b): Failure cleanup must remove ONLY owned rb_pack_stage_* and preserve sibling sentinel!
    const failCleanupParent = path.join(p05ScratchDir, "fail_cleanup_parent");
    fs.mkdirSync(failCleanupParent, { recursive: true });
    const failSentinel = path.join(failCleanupParent, "keep_me_sentinel.txt");
    fs.writeFileSync(failSentinel, "SURVIVE_FAILURE_CLEANUP\n", "utf8");
    // Place a directory colliding with the tarball destination name to force a real late-stage failure
    const collidingDir = path.join(failCleanupParent, "renoblock-0.1.0-alpha.1.tgz");
    fs.mkdirSync(collidingDir, { recursive: true });
    const failPackRes = runPackExpectFailure(["--stage-dir", failCleanupParent], REPO_ROOT);
    assert.match(failPackRes.output, /INVALID_STAGE_DIR_ARG/, `Expected refusal on colliding dir target, got: ${failPackRes.output}`);
    assert.equal(fs.readFileSync(failSentinel, "utf8"), "SURVIVE_FAILURE_CLEANUP\n", "Failure cleanup deleted sibling sentinel!");
    assert.ok(fs.lstatSync(collidingDir).isDirectory(), "Failure cleanup touched colliding directory!");
    const leftoverFailStages = fs.readdirSync(failCleanupParent).filter((n) => n.startsWith("rb_pack_stage_"));
    assert.equal(leftoverFailStages.length, 0, `Failure cleanup leaked owned stage subdir(s): ${leftoverFailStages.join(", ")}`);

    // P0-05 Regression (c): --keep-stage writes owned rb_pack_stage_* + .renoblock_pack_stage marker & preserves sibling sentinel!
    const keepStageParent = path.join(p05ScratchDir, "keep_stage_parent");
    fs.mkdirSync(keepStageParent, { recursive: true });
    const keepStageSentinel = path.join(keepStageParent, "keep_me_sentinel.txt");
    fs.writeFileSync(keepStageSentinel, "KEEP_STAGE_SENTINEL_INTACT\n", "utf8");
    const keepPackOut = execFileSync(
      process.execPath,
      [PACK_SCRIPT, "--stage-dir", keepStageParent, "--keep-stage", "--json"],
      { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
    const keepPackMeta = JSON.parse(keepPackOut.split(/\r?\n/).pop());
    assert.equal(keepPackMeta.stageCleaned, false);
    assert.ok(path.basename(keepPackMeta.stageDir).startsWith("rb_pack_stage_"));
    assert.equal(fs.readFileSync(keepStageSentinel, "utf8"), "KEEP_STAGE_SENTINEL_INTACT\n");
    const markerPath = path.join(keepPackMeta.stageDir, ".renoblock_pack_stage");
    assert.ok(fs.existsSync(markerPath), `Missing ownership marker at ${markerPath}`);
    const markerJson = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    assert.equal(markerJson.owner, "renoblock-pack-single-pkg");
    assert.equal(typeof markerJson.pid, "number");
    assert.equal(typeof markerJson.createdAtIso, "string");
    assert.ok(fs.existsSync(keepPackMeta.tgzPath));

    // P0-05 Regression (d): Main clean pack (default cleanup ON) preserves sibling sentinel & unowned sibling dir!
    const mainSentinelPath = path.join(tmpStageDir, "keep_me_sentinel.txt");
    fs.writeFileSync(mainSentinelPath, "MAIN_PACK_SENTINEL_DO_NOT_DELETE\n", "utf8");
    const unownedSiblingDir = path.join(tmpStageDir, "rb_pack_stage_unowned_sibling");
    fs.mkdirSync(unownedSiblingDir, { recursive: true });
    const unownedSiblingFile = path.join(unownedSiblingDir, "sibling.txt");
    fs.writeFileSync(unownedSiblingFile, "UNOWNED_SIBLING_INTACT\n", "utf8");

    const packOut = execFileSync(process.execPath, [PACK_SCRIPT, "--stage-dir", tmpStageDir, "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const packMeta = JSON.parse(packOut.split(/\r?\n/).pop());
    const tgzPath = packMeta.tgzPath;
    assert.ok(fs.existsSync(tgzPath), `Packed tarball missing: ${tgzPath}`);
    assert.equal(packMeta.stageCleaned, true, "Default pack run must clean up its owned batch stage subdir");
    assert.equal(fs.existsSync(packMeta.stageDir), false, `Owned batch stage subdir was not cleaned: ${packMeta.stageDir}`);
    assert.equal(
      fs.readFileSync(mainSentinelPath, "utf8"),
      "MAIN_PACK_SENTINEL_DO_NOT_DELETE\n",
      "P0-05 VIOLATION: pack-single-pkg.mjs modified or deleted sibling keep_me_sentinel.txt!",
    );
    assert.equal(
      fs.readFileSync(unownedSiblingFile, "utf8"),
      "UNOWNED_SIBLING_INTACT\n",
      "P0-05 VIOLATION: pack-single-pkg.mjs deleted unowned sibling directory!",
    );

    const tarEntries = readTarballEntries(tgzPath);
    const tarPaths = [...tarEntries.keys()].sort();

    for (const reqFile of [
      "package.json",
      "packages/web/dist/index.html",
      "packages/daemon/dist/index.js",
      "packages/daemon/dist/cli.js",
      "packages/daemon/dist/gametest.js",
      "packages/daemon/dist/script-worker.js",
      ...REQUIRED_DATA_FILES,
      ...REQUIRED_SKILL_FILES,
      "LICENSE",
      "README.md",
      "THIRD_PARTY_NOTICES.md",
    ]) {
      assert.ok(tarEntries.has(reqFile), `Tarball missing required file: ${reqFile}`);
    }
    const webJsBundles = tarPaths.filter((p) => p.startsWith("packages/web/dist/assets/") && p.endsWith(".js"));
    assert.ok(webJsBundles.length >= 1, "Tarball must contain bundled WebUI JS under packages/web/dist/assets/");

    const packedPkg = JSON.parse(tarEntries.get("package.json").toString("utf8"));
    assert.equal(packedPkg.exports?.["."], "./packages/daemon/dist/index.js");
    assert.equal(packedPkg.exports?.["./gametest"], "./packages/daemon/dist/gametest.js");
    assert.equal(packedPkg.bin?.renoblock, "./packages/daemon/dist/cli.js");

    for (const rel of tarPaths) {
      for (const rule of FORBIDDEN_TAR_RULES) {
        assert.equal(rule.re.test(rel), false, `Tarball leaked forbidden entry "${rel}" (${rule.label})`);
      }
      if (rel.endsWith(".js") && !rel.startsWith("packages/web/dist/")) {
        const jsText = tarEntries.get(rel).toString("utf8");
        assert.equal(
          /(?:from\s+|import\s+|import\s*\(\s*)["']@renoblock\//.test(jsText),
          false,
          `Unresolved @renoblock/* specifier in tarball JS: ${rel}`,
        );
      }
    }
    logCheck(
      1,
      "P0-05 Safe Owned Staging + Build & Pack + Tarball Hygiene",
      `${path.basename(tgzPath)} (${(packMeta.sizeBytes / 1024).toFixed(1)} KB, ${tarPaths.length} files, ${webJsBundles.length} web JS bundles, 0 forbidden files, sibling sentinels & empty-arg/junction/failure-cleanup guards PASS)`,
    );

    // =========================================================================
    // CHECK 2: Clean Out-of-Tree Install in Completely Empty System Temp Dir
    // =========================================================================
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rb_clean_e2e_"));
    const normRoot = path.resolve(tmpRoot).toLowerCase();
    const normRepo = path.resolve(REPO_ROOT).toLowerCase();
    assert.equal(normRoot.startsWith(normRepo), false, `Temp dir must be strictly outside repo: ${tmpRoot}`);

    const tmpInstallDir = path.join(tmpRoot, "install");
    tmpHome = path.join(tmpRoot, "renoblock_home");
    const tmpColdCache = path.join(tmpRoot, "cold_cache");
    const tmpConfigRoot = path.join(tmpRoot, "host_config");
    const tmpEmptyCwd = path.join(tmpRoot, "empty_cwd");
    for (const d of [tmpInstallDir, tmpHome, tmpColdCache, tmpConfigRoot, tmpEmptyCwd]) {
      fs.mkdirSync(d, { recursive: true });
    }

    fs.writeFileSync(
      path.join(tmpInstallDir, "package.json"),
      JSON.stringify({ name: "rb-clean-pack-e2e-consumer", private: true, type: "module" }, null, 2) + "\n",
      "utf8",
    );

    runNpmSync(["install", "--no-audit", "--no-fund", "--prefer-offline", tgzPath], tmpInstallDir);

    const installedPkgDir = path.join(tmpInstallDir, "node_modules", "renoblock");
    const installedCliJs = path.join(installedPkgDir, "packages", "daemon", "dist", "cli.js");
    const binShim = path.join(
      tmpInstallDir,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "renoblock.cmd" : "renoblock",
    );
    assert.ok(fs.existsSync(installedCliJs), `Installed CLI missing: ${installedCliJs}`);
    assert.ok(fs.existsSync(binShim), `Installed npm bin shim missing: ${binShim}`);

    // Verify clean ESM exports (`.`, `./gametest`, blocked internal runner subpath) & skill sourcePath from empty CWD
    const probeScript = path.join(tmpInstallDir, "probe_exports.mjs");
    fs.writeFileSync(
      probeScript,
      `import assert from "node:assert/strict";
import path from "node:path";
import * as mainMod from "renoblock";
import * as gtMod from "renoblock/gametest";

assert.equal(typeof mainMod.RenoblockDaemonServer, "function");
assert.equal(typeof mainMod.ProjectStore, "function");
assert.equal(typeof mainMod.applyHostSetup, "function");
assert.equal(typeof mainMod.loadGuideContent, "function");
assert.equal(typeof gtMod.runHeadlessGameTests, "function");

let blockedCode = null;
try {
  await import("renoblock/packages/runner/dist/index.js");
} catch (err) {
  blockedCode = err?.code ?? String(err);
}
assert.equal(blockedCode, "ERR_PACKAGE_PATH_NOT_EXPORTED");

const guide = mainMod.loadGuideContent("anti_ai_slop");
assert.ok(guide.sourcePath && path.resolve(guide.sourcePath).toLowerCase().includes("node_modules"));
console.log(JSON.stringify({ ok: true, guideSourcePath: guide.sourcePath }));
`,
      "utf8",
    );
    const probeOut = execFileSync(process.execPath, [probeScript], {
      cwd: tmpEmptyCwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const probeJson = JSON.parse(probeOut.split(/\r?\n/).pop());
    assert.equal(probeJson.ok, true);
    fs.rmSync(probeScript, { force: true });

    logCheck(2, "Clean Out-of-Tree Install", `installed in ${tmpInstallDir}, exports "." & "./gametest" verified`);

    // =========================================================================
    // CHECK 3: Isolated Daemon Launch (Random Free Port != 19417, PID Match)
    // =========================================================================
    freePort = await allocateFreeLocalPort(DEFAULT_DEV_PORT);
    assert.notEqual(freePort, DEFAULT_DEV_PORT, "Port MUST NEVER collide with default dev port 19417");

    const isolatedEnv = {
      ...process.env,
      RENOBLOCK_HOME: tmpHome,
      LOCALAPPDATA: tmpColdCache,
      XDG_CACHE_HOME: tmpColdCache,
      XDG_DATA_HOME: tmpHome,
      NODE_OPTIONS: "",
    };

    let daemonStderr = "";
    daemonChild = spawn(process.execPath, [installedCliJs, "start", "--home", tmpHome, "--port", String(freePort)], {
      cwd: tmpEmptyCwd,
      env: isolatedEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    daemonChild.stderr.on("data", (chunk) => {
      if (daemonStderr.length < 8000) daemonStderr += chunk.toString("utf8");
    });

    const health = await waitForDaemonHealth(freePort, daemonChild, () => daemonStderr);
    assert.equal(health.ok, true);
    assert.equal(health.name, "renoblock-daemon");
    assert.equal(health.port, freePort);
    assert.equal(
      health.pid,
      daemonChild.pid,
      `Health PID (${health.pid}) MUST match spawned installed child PID (${daemonChild.pid}) — dev-server collision detected!`,
    );
    assert.equal(health.vanillaAssetsCached, false, "Cold isolated cache must report vanillaAssetsCached=false");

    // Also verify installed `.bin/renoblock` shim executes `status --json` cleanly from empty CWD
    const binStatusOut =
      process.platform === "win32"
        ? execFileSync("cmd.exe", ["/c", binShim, "status", "--home", tmpHome, "--port", String(freePort), "--json"], {
            cwd: tmpEmptyCwd,
            env: isolatedEnv,
            encoding: "utf8",
          })
        : execFileSync(binShim, ["status", "--home", tmpHome, "--port", String(freePort), "--json"], {
            cwd: tmpEmptyCwd,
            env: isolatedEnv,
            encoding: "utf8",
          });
    const binStatus = JSON.parse(binStatusOut);
    assert.equal(binStatus.running, true);
    assert.equal(binStatus.health?.pid, daemonChild.pid);

    logCheck(3, "Isolated Daemon Launch", `port=${freePort} (!=19417), health.pid=${health.pid} === child.pid`);

    // =========================================================================
    // CHECK 4: True WebUI HTML + Bootstrap Secret Isolation + Global Settings
    // =========================================================================
    const baseUrl = `http://127.0.0.1:${freePort}`;
    const indexRes = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(5000) });
    assert.equal(indexRes.status, 200);
    assert.match(indexRes.headers.get("content-type") ?? "", /text\/html/i);
    const indexHtml = await indexRes.text();
    assert.ok(indexHtml.includes('<div id="root">'), "GET / must serve real React root HTML");
    assert.ok(indexHtml.includes("/assets/"), "GET / must reference bundled /assets/ Vite output");
    assert.equal(indexHtml.includes("in Slice 3"), false, "GET / must NOT serve legacy fallback HTML");
    assert.equal(indexHtml.includes("Renoblock Local Daemon"), false, "GET / must NOT serve fallback status page");

    const assetMatch = /\/assets\/[^"'\s>]+\.js/.exec(indexHtml);
    assert.ok(assetMatch, `Could not find /assets/*.js script tag in GET / HTML`);
    const assetRes = await fetch(`${baseUrl}${assetMatch[0]}`, { signal: AbortSignal.timeout(5000) });
    assert.equal(assetRes.status, 200, `Bundled WebUI asset ${assetMatch[0]} must return HTTP 200`);
    assert.match(assetRes.headers.get("content-type") ?? "", /javascript/i);
    const assetJs = await assetRes.text();
    assert.ok(assetJs.length > 1000, `Bundled WebUI asset ${assetMatch[0]} unexpectedly small`);

    const daemonJsonPath = path.join(tmpHome, "daemon.json");
    assert.ok(fs.existsSync(daemonJsonPath), `daemon.json missing at ${daemonJsonPath}`);
    const daemonJson = JSON.parse(fs.readFileSync(daemonJsonPath, "utf8"));
    assert.equal(daemonJson.pid, daemonChild.pid);
    assert.equal(daemonJson.port, freePort);
    assert.ok(
      typeof daemonJson.cliPlayerSecret === "string" && daemonJson.cliPlayerSecret.length >= 32,
      "daemon.json must contain cliPlayerSecret",
    );
    assert.ok(
      typeof daemonJson.shutdownSecret === "string" && daemonJson.shutdownSecret.length >= 32,
      "daemon.json must contain shutdownSecret",
    );

    const bootRes = await fetch(`${baseUrl}/api/bootstrap`, { signal: AbortSignal.timeout(5000) });
    assert.equal(bootRes.status, 200);
    const bootRawText = await bootRes.text();
    const bootJson = JSON.parse(bootRawText);
    assert.ok(typeof bootJson.csrfToken === "string" && bootJson.csrfToken.length >= 32);
    assert.equal("cliPlayerSecret" in bootJson, false, "/api/bootstrap must NEVER expose cliPlayerSecret key");
    assert.equal("shutdownSecret" in bootJson, false, "/api/bootstrap must NEVER expose shutdownSecret key");
    assert.equal(bootRawText.includes(daemonJson.cliPlayerSecret), false, "/api/bootstrap leaked cliPlayerSecret value");
    assert.equal(bootRawText.includes(daemonJson.shutdownSecret), false, "/api/bootstrap leaked shutdownSecret value");
    assert.equal(bootJson.globalSettings?.allowAiBlueprintTextRead, false);

    const globalSettingsRes = await fetch(`${baseUrl}/api/settings/global`, { signal: AbortSignal.timeout(5000) });
    assert.equal(globalSettingsRes.status, 200);
    const gsJson = await globalSettingsRes.json();
    assert.equal(gsJson.allowAiBlueprintTextRead, false);
    assert.equal(gsJson.mapRenderThreads, 0);
    assert.ok(typeof gsJson.effectiveMapRenderThreads === "number" && gsJson.effectiveMapRenderThreads >= 1);
    assert.ok(typeof gsJson.cpuThreads === "number" && gsJson.cpuThreads >= 1);

    logCheck(4, "True WebUI HTML & Global Settings", `served ${assetMatch[0]}, secrets isolated, allowAiBlueprintTextRead=false`);

    // =========================================================================
    // CHECK 5: `renoblock setup` & All 7 `get_guide` Topics (From Empty CWD!)
    // =========================================================================
    const setupOut = execFileSync(
      process.execPath,
      [installedCliJs, "setup", "--host", "codex", "--apply", "--port", String(freePort), "--config-root", tmpConfigRoot],
      { cwd: tmpEmptyCwd, env: isolatedEnv, encoding: "utf8" },
    );
    assert.ok(setupOut.includes("[APPLIED] codex"), `Unexpected setup output: ${setupOut}`);

    const codexTomlPath = path.join(tmpConfigRoot, ".codex", "config.toml");
    assert.ok(fs.existsSync(codexTomlPath), `Expected Codex config at ${codexTomlPath}`);
    const codexBytes = fs.readFileSync(codexTomlPath);
    assert.equal(
      codexBytes[0] === 0xef && codexBytes[1] === 0xbb && codexBytes[2] === 0xbf,
      false,
      "Codex config.toml must be UTF-8 without BOM",
    );
    const codexText = codexBytes.toString("utf8");
    assert.ok(codexText.includes("[mcp_servers.renoblock]"));
    assert.ok(codexText.includes(`http://127.0.0.1:${freePort}/mcp?client=codex`));

    const copiedSkillRoot = path.join(tmpConfigRoot, ".codex", "skills", "renoblock");
    assert.ok(fs.existsSync(path.join(copiedSkillRoot, "SKILL.md")), "setup did not copy SKILL.md");
    for (const guideFile of REQUIRED_CRAFT_GUIDE_FILES) {
      const dstGuide = path.join(copiedSkillRoot, "references", guideFile);
      assert.ok(fs.existsSync(dstGuide), `setup did not copy references/${guideFile}`);
      const content = fs.readFileSync(dstGuide, "utf8");
      assert.ok(content.length > 100 && /[\u4e00-\u9fff]/.test(content), `Copied guide ${guideFile} is empty or non-Chinese`);
    }

    const mcpUrl = `${baseUrl}/mcp?client=codex&images=path`;
    for (const topic of ALL_GUIDE_TOPICS) {
      const g = await callMcpTool(mcpUrl, "get_guide", { topic }, { parseJson: false });
      assert.equal(g.isError, false, `get_guide(${topic}) returned error: ${g.rawText}`);
      assert.ok(g.rawText.length > 200, `get_guide(${topic}) returned unexpectedly short content`);
      assert.ok(/[\u4e00-\u9fff]/.test(g.rawText), `get_guide(${topic}) missing Chinese content`);
      assert.equal(g.rawText.includes("未找到技法卡文件"), false, `get_guide(${topic}) emitted missing-guide placeholder!`);
    }
    logCheck(5, "Setup & All 7 get_guide Topics (Empty CWD)", `copied SKILL.md + 5 guides, all 7 MCP topics clean`);

    // =========================================================================
    // CHECK 6: Full 9-Tool MCP + Script + Patch + Read-Back + Negative Guards
    // =========================================================================
    const toolsList = await callMcpRpc(mcpUrl, "tools/list", {});
    const toolNames = (toolsList.tools ?? []).map((t) => t.name);
    assert.equal(toolNames.length, 9, `Expected strictly 9 MCP tools (<10), got ${toolNames.length}: ${toolNames.join(", ")}`);
    for (const expectedName of EXPECTED_9_MCP_TOOLS) {
      assert.ok(toolNames.includes(expectedName), `Missing MCP tool "${expectedName}"`);
    }

    const projectsTool = toolsList.tools.find((t) => t.name === "projects");
    const inspectTool = toolsList.tools.find((t) => t.name === "inspect_space");
    const projectActions = projectsTool?.inputSchema?.properties?.action?.enum ?? [];
    const inspectModes = inspectTool?.inputSchema?.properties?.mode?.enum ?? [];
    // P1-2: Wave 3 modes are strictly MANDATORY (zero silent skipping!)
    assert.ok(projectActions.includes("scan_world"), `Missing mandatory Wave 3 projects action "scan_world" (got: ${projectActions.join(", ")})`);
    assert.ok(projectActions.includes("create_from_world"), `Missing mandatory Wave 3 projects action "create_from_world" (got: ${projectActions.join(", ")})`);
    assert.ok(inspectModes.includes("exemplar_preview"), `Missing mandatory Wave 3 inspect_space mode "exemplar_preview" (got: ${inspectModes.join(", ")})`);
    assert.ok(inspectModes.includes("reconcile_live"), `Missing mandatory Wave 3 inspect_space mode "reconcile_live" (got: ${inspectModes.join(", ")})`);

    // Load `nbtify` strictly from the out-of-tree installed `node_modules` (zero repo imports!)
    const installedNbtifyEntry = path.join(tmpInstallDir, "node_modules", "nbtify", "dist", "index.js");
    assert.ok(fs.existsSync(installedNbtifyEntry), `Expected nbtify in clean install at ${installedNbtifyEntry}`);
    const NBT = await import(pathToFileURL(installedNbtifyEntry).href);

    const syntheticBasePath = path.join(tmpEmptyCwd, "synthetic_build.litematic");
    const syntheticCandidatePath = path.join(tmpEmptyCwd, "candidate_ro.litematic");
    const syntheticLiveSitePath = path.join(tmpEmptyCwd, "live_site_hand_edit.litematic");
    fs.writeFileSync(syntheticBasePath, await createSyntheticLitematic(NBT, { addCandidateBlock: false }));
    fs.writeFileSync(syntheticCandidatePath, await createSyntheticLitematic(NBT, { addCandidateBlock: true }));
    fs.writeFileSync(
      syntheticLiveSitePath,
      await createSyntheticLitematic(NBT, {
        addCandidateBlock: false,
        extraBlocks: [{ x: 4, y: 1, z: 5, blockId: "minecraft:gold_block" }],
      }),
    );

    // 6.1 projects(list)
    const list0 = await callMcpTool(mcpUrl, "projects", { action: "list" });
    assert.equal(list0.isError, false, list0.rawText);
    assert.equal(Array.isArray(list0.json.projects) && list0.json.projects.length, 0);

    // 6.2 projects(create) — verify cold-machine vanillaAssetsMissing: true degrades cleanly
    const created = await callMcpTool(mcpUrl, "projects", {
      action: "create",
      schematicPath: syntheticBasePath,
      displayName: "CleanPackE2EBuild",
      buildProfile: "survival_base",
    });
    assert.equal(created.isError, false, created.rawText);
    assert.equal(created.json.vanillaAssetsMissing, true, "Cold machine MUST report vanillaAssetsMissing=true");
    const projectId = created.json.projectId;
    assert.ok(typeof projectId === "string" && projectId.startsWith("proj_"));
    let rev = created.json.syncHeader.currentRevision;

    // 6.3 projects(overview)
    const overview = await callMcpTool(mcpUrl, "projects", {
      action: "overview",
      projectId,
      skipRender: true,
    });
    assert.equal(overview.isError, false, overview.rawText);
    assert.equal(overview.json.vanillaAssetsMissing, true);
    assert.equal(overview.json.buildProfile, "survival_base");

    // 6.4 render_view (Tool #3 — verify cold-machine graceful render/fallback without crash)
    const rv = await callMcpTool(mcpUrl, "render_view", {
      projectId,
      target: "base",
      layout: "grid",
      views: [{ angle: "SE", pitch: "iso", mode: "textured" }],
    });
    assert.equal(rv.isError, false, rv.rawText);
    assert.equal(rv.json.vanillaAssetsMissing, true);

    // 6.5 inspect_space(locks, query, point, export_workspace, compare_candidate)
    const locksRes = await callMcpTool(mcpUrl, "inspect_space", { projectId, mode: "locks" });
    assert.equal(locksRes.isError, false, locksRes.rawText);
    assert.ok((locksRes.json.counts?.RED ?? 0) >= 1, `Expected locked chest RED lock, got ${locksRes.rawText}`);

    const queryRes = await callMcpTool(mcpUrl, "inspect_space", {
      projectId,
      mode: "query",
      blockIds: ["minecraft:chest", "minecraft:oak_sign", "minecraft:cobblestone"],
    });
    assert.equal(queryRes.isError, false, queryRes.rawText);
    assert.equal(queryRes.rawText.includes(SIGN_SECRET), false, "inspect_space(query) leaked sign secret!");

    const pointRes = await callMcpTool(mcpUrl, "inspect_space", {
      projectId,
      mode: "point",
      points: [
        [2, 1, 2],
        [6, 1, 4],
      ],
    });
    assert.equal(pointRes.isError, false, pointRes.rawText);
    assert.equal(pointRes.rawText.includes(SIGN_SECRET), false, "inspect_space(point) leaked sign secret!");

    // Negative Guard (a): includeText: true MUST fail with BLUEPRINT_TEXT_READ_DISABLED_BY_PLAYER
    const blockedTextRes = await callMcpTool(mcpUrl, "inspect_space", {
      projectId,
      mode: "point",
      points: [[2, 1, 2]],
      includeText: true,
    });
    assert.equal(blockedTextRes.isError, true, "includeText: true MUST fail when global setting is OFF");
    assert.match(blockedTextRes.rawText, /BLUEPRINT_TEXT_READ_DISABLED_BY_PLAYER/);

    const wsRes = await callMcpTool(mcpUrl, "inspect_space", {
      projectId,
      mode: "export_workspace",
      target: "base",
    });
    assert.equal(wsRes.isError, false, wsRes.rawText);
    assert.equal(wsRes.json.submittableForPatch, true);
    assert.ok(fs.existsSync(wsRes.json.workspaceExportPath));
    assert.ok(fs.existsSync(wsRes.json.workspaceBinaryPath));
    const wsJsonRaw = fs.readFileSync(wsRes.json.workspaceExportPath, "utf8");
    assert.equal(wsJsonRaw.includes(SIGN_SECRET), false, "Desensitized workspace.json leaked sign secret!");
    const wsDoc = JSON.parse(wsJsonRaw);
    const actualBinSha = crypto.createHash("sha256").update(fs.readFileSync(wsRes.json.workspaceBinaryPath)).digest("hex");
    assert.equal(wsDoc.binaryPayload?.sha256, actualBinSha, "workspace.json binaryPayload.sha256 mismatch");

    const cmpRes = await callMcpTool(mcpUrl, "inspect_space", {
      projectId,
      mode: "compare_candidate",
      candidateLitematicPath: syntheticCandidatePath,
    });
    assert.equal(cmpRes.isError, false, cmpRes.rawText);
    assert.equal(cmpRes.json.readOnly, true);
    assert.equal(cmpRes.json.passed, true);
    assert.equal(cmpRes.json.syncHeader.currentRevision, rev, "compare_candidate MUST be strictly read-only (no rev bump)");

    // Negative Guard (b): MCP projects(configure, requireWebUiApproval: true) MUST fail with FORBIDDEN_PLAYER_ONLY_SETTING
    const forbiddenCfg = await callMcpTool(mcpUrl, "projects", {
      action: "configure",
      projectId,
      expectedRevision: rev,
      requireWebUiApproval: true,
    });
    assert.equal(forbiddenCfg.isError, true, "MCP must NOT be allowed to change requireWebUiApproval");
    assert.match(forbiddenCfg.rawText, /FORBIDDEN_PLAYER_ONLY_SETTING/);

    // Verify player CLI channel (`renoblock player global-settings`) authenticates via daemon.json `cliPlayerSecret`
    const playerGsOut = execFileSync(
      process.execPath,
      [installedCliJs, "player", "global-settings", "--home", tmpHome, "--port", String(freePort)],
      { cwd: tmpEmptyCwd, env: isolatedEnv, encoding: "utf8" },
    );
    const playerGsJson = JSON.parse(playerGsOut);
    assert.equal(playerGsJson.allowAiBlueprintTextRead, false);
    assert.equal(playerGsJson.mapRenderThreads, 0);
    assert.ok(typeof playerGsJson.effectiveMapRenderThreads === "number" && playerGsJson.effectiveMapRenderThreads >= 1);

    // 6.6 propose_plan
    const planRes = await callMcpTool(mcpUrl, "propose_plan", {
      projectId,
      expectedRevision: rev,
      summary: "Upgrade north wall trim and add grounded courtyard plinth with negative-X expansion",
      preserveLineage: true,
      recycledAnchors: ["minecraft:cobblestone"],
      contrastTrimBlocks: ["minecraft:stone_bricks"],
      plannedGroups: [
        { groupId: "walls/trim", description: "Refine north wall trim with stone bricks" },
        { groupId: "courtyard/accent", description: "Add grounded stone brick accent and negative-X plinth" },
      ],
    });
    assert.equal(planRes.isError, false, planRes.rawText);
    rev = planRes.json.syncHeader.currentRevision;

    // 6.7 Negative Guard (c): script trying to touch locked chest MUST fail ok=false & block export_delivery!
    const badScriptPath = path.join(tmpEmptyCwd, "bad_locked_chest.mjs");
    fs.writeFileSync(
      badScriptPath,
      `export function renovate(ctx) {
  ctx.inGroup("bad/touch_chest", () => {
    ctx.set(1, 1, 5, "minecraft:stone_bricks");
    ctx.safeSet(6, 1, 4, "minecraft:stone_bricks");
  });
}
`,
      "utf8",
    );
    const badApply = await callMcpTool(mcpUrl, "script_apply", {
      projectId,
      expectedRevision: rev,
      scriptPath: badScriptPath,
      skipRender: true,
      summary: "Negative guard: attempt to modify locked chest",
    });
    assert.equal(badApply.isError, false, badApply.rawText);
    assert.equal(badApply.json.ok, false, "Script touching locked chest MUST return ok=false");
    assert.equal(badApply.json.auditSummary?.passed, false, "Locked-chest attempt MUST fail audit");
    assert.ok(
      (badApply.json.impact?.rejectedOpsSample ?? []).some(
        (r) => r.pos?.x === 6 && r.pos?.y === 1 && r.pos?.z === 4,
      ),
      `Expected locked chest coord (6,1,4) in rejectedOpsSample: ${badApply.rawText}`,
    );
    rev = badApply.json.syncHeader.currentRevision;

    // Wave 4A failed-apply isolation: activeIteration stays pinned to the last working iteration
    // (failed `bad/touch_chest` MUST NOT become active or leak into export_delivery!).
    const groupsAfterBad = await callMcpTool(mcpUrl, "manage_groups", {
      projectId,
      action: "list",
    });
    assert.equal(groupsAfterBad.isError, false, groupsAfterBad.rawText);
    const activeGroupIdsAfterBad = (groupsAfterBad.json.groups ?? []).map((g) => g.groupId);
    assert.ok(
      !activeGroupIdsAfterBad.includes("bad/touch_chest"),
      `Failed locked-chest group MUST NOT become active: ${JSON.stringify(activeGroupIdsAfterBad)}`,
    );

    // 6.8 External patch channel (`script_apply(patchPath)`) using desensitized workspace identity
    const extPatchPath = path.join(tmpEmptyCwd, "external_clean.patch.json");
    const extPatch = {
      schemaVersion: 1,
      artifactId: "clean_e2e_patch_1",
      projectId,
      expectedRevision: rev,
      producer: "external_patch",
      baseSiteIdentity: wsRes.json.baseSiteIdentity,
      coordinateFrame: {
        origin: wsDoc.origin,
        signedSize: wsRes.json.baseSiteIdentity.frameSignedSize ?? wsDoc.size,
        negativeShift: wsDoc.negativeShift,
      },
      palette: [{ blockId: "minecraft:stone_bricks", properties: {}, stateStr: "minecraft:stone_bricks" }],
      groups: [
        {
          groupId: "patch/trim",
          order: 0,
          description: "External patch trim on north wall",
          ops: [{ pos: { x: 2, y: 1, z: 0 }, newPresence: VoxelPresence.BLOCK, newStateIdx: 0 }],
        },
      ],
    };
    fs.writeFileSync(extPatchPath, JSON.stringify(extPatch, null, 2), "utf8");
    const patchApply = await callMcpTool(mcpUrl, "script_apply", {
      projectId,
      expectedRevision: rev,
      patchPath: extPatchPath,
      skipRender: true,
      summary: "Clean external GroupedPatchArtifact iteration",
    });
    assert.equal(patchApply.isError, false, patchApply.rawText);
    assert.equal(patchApply.json.ok, true, `External patch apply failed: ${patchApply.rawText}`);
    assert.equal(patchApply.json.auditSummary?.passed, true);
    assert.equal(patchApply.json.iteration?.producer, "external_patch");
    rev = patchApply.json.syncHeader.currentRevision;

    // 6.8b MANDATORY Wave 3 World Scan & Create From World (synthetic valid .mca, zero silent skipping!)
    const testWorldDir = path.join(tmpRoot, "test_world");
    const { mcaPath } = await createSyntheticMcaWorld(NBT, testWorldDir);
    const mcaBytesBefore = fs.readFileSync(mcaPath);
    const mcaShaBefore = crypto.createHash("sha256").update(mcaBytesBefore).digest("hex");

    const sw = await callMcpTool(mcpUrl, "projects", {
      action: "scan_world",
      worldDir: testWorldDir,
      sampleRegions: 1,
    });
    assert.equal(sw.isError, false, `Mandatory projects(scan_world) failed: ${sw.rawText}`);
    assert.equal(sw.json.readOnly, true);
    assert.equal(sw.json.candidateHintsOnly, true);
    assert.equal(sw.json.regionCount, 1);
    assert.equal(sw.json.populatedChunkSlots, 1);

    // Negative guard on create_from_world: crossing missing chunk (1,0) MUST fail WORLD_WINDOW_CONTAINS_UNSET_CHUNKS
    const unsetWorldRes = await callMcpTool(mcpUrl, "projects", {
      action: "create_from_world",
      worldDir: testWorldDir,
      bounds: { min: { x: 0, y: 64, z: 0 }, max: { x: 20, y: 68, z: 10 } },
      skipRender: true,
    });
    assert.equal(unsetWorldRes.isError, true, "create_from_world crossing missing chunk MUST fail");
    assert.match(unsetWorldRes.rawText, /WORLD_WINDOW_CONTAINS_UNSET_CHUNKS/);

    // Positive mandatory create_from_world on clean chunk (0,0) window containing cropped 4-block wall stub above underground observer
    const cfw = await callMcpTool(mcpUrl, "projects", {
      action: "create_from_world",
      worldDir: testWorldDir,
      bounds: { min: { x: 2, y: 64, z: 2 }, max: { x: 12, y: 69, z: 12 } },
      displayName: "CleanE2EWorldWindow",
      skipRender: true,
    });
    assert.equal(cfw.isError, false, `Mandatory projects(create_from_world) failed: ${cfw.rawText}`);
    const worldProjectId = cfw.json.projectId;
    assert.ok(typeof worldProjectId === "string" && worldProjectId.startsWith("proj_"));
    assert.deepEqual(cfw.json.origin, { x: 2, y: 64, z: 2 });
    assert.ok((cfw.json.injectedBoundaryLockCount ?? 0) >= 1, `Expected >=1 injected out-of-box boundary lock: ${cfw.rawText}`);
    assert.ok(fs.existsSync(cfw.json.sourceLitematicPath), "create_from_world source.litematic missing");

    // Verify local (3,1,3) == world (5,65,5) wall stub is RED locked and clearing it is blocked
    const worldWallPt = await callMcpTool(mcpUrl, "inspect_space", {
      projectId: worldProjectId,
      mode: "point",
      target: "base",
      points: [[3, 1, 3]],
    });
    assert.equal(worldWallPt.isError, false, worldWallPt.rawText);
    assert.equal(worldWallPt.json.points?.[0]?.lock?.level, "RED", `Expected RED lock on out-of-box wall stub: ${worldWallPt.rawText}`);

    const breakWallRes = await callMcpTool(mcpUrl, "script_apply", {
      projectId: worldProjectId,
      expectedRevision: cfw.json.syncHeader.currentRevision,
      skipRender: true,
      scriptSource: `export function renovate(ctx) { ctx.inGroup("break_stub", () => { ctx.clear(3, 1, 3); }); }`,
    });
    assert.equal(breakWallRes.isError, false, breakWallRes.rawText);
    assert.equal(breakWallRes.json.ok, false, "Clearing RED-locked out-of-box wall stub MUST fail");

    // Strict Wave 3.5 P0-03 check: short maxTraceDepth=4 MUST still conservatively RED-lock the wall stub!
    if (STRICT_WAVE35) {
      const cfwShort = await callMcpTool(mcpUrl, "projects", {
        action: "create_from_world",
        worldDir: testWorldDir,
        bounds: { min: { x: 2, y: 64, z: 2 }, max: { x: 12, y: 69, z: 12 } },
        maxTraceDepth: 4,
        displayName: "CleanE2EWorldShortTrace",
        skipRender: true,
      });
      assert.equal(cfwShort.isError, false, `Strict P0-03 create_from_world(maxTraceDepth=4) failed: ${cfwShort.rawText}`);
      assert.ok(
        (cfwShort.json.injectedBoundaryLockCount ?? 0) >= 1,
        `P0-03 VIOLATION: short maxTraceDepth=4 dropped boundary locks: ${cfwShort.rawText}`,
      );
      const shortPt = await callMcpTool(mcpUrl, "inspect_space", {
        projectId: cfwShort.json.projectId,
        mode: "point",
        target: "base",
        points: [[3, 1, 3]],
      });
      assert.equal(shortPt.isError, false, shortPt.rawText);
      assert.equal(shortPt.json.points?.[0]?.lock?.level, "RED", `P0-03 VIOLATION: wall stub turned non-RED under maxTraceDepth=4: ${shortPt.rawText}`);
      const shortBreak = await callMcpTool(mcpUrl, "script_apply", {
        projectId: cfwShort.json.projectId,
        expectedRevision: cfwShort.json.syncHeader.currentRevision,
        skipRender: true,
        scriptSource: `export function renovate(ctx) { ctx.inGroup("break_short", () => { ctx.clear(3, 1, 3); }); }`,
      });
      assert.equal(shortBreak.json.ok, false, "P0-03 VIOLATION: short maxTraceDepth=4 allowed clearing wall stub!");
    }

    // Confirm test_world .mca remained 100% read-only
    const mcaShaAfter = crypto.createHash("sha256").update(fs.readFileSync(mcaPath)).digest("hex");
    assert.equal(mcaShaAfter, mcaShaBefore, "World scan / create_from_world mutated read-only .mca file!");

    // 6.8c MANDATORY Wave 3 inspect_space(mode="exemplar_preview") + adopting returned patchPath + read-back!
    const ex = await callMcpTool(mcpUrl, "inspect_space", {
      projectId,
      mode: "exemplar_preview",
      exemplarBounds: { min: { x: 2, y: 1, z: 0 }, max: { x: 2, y: 1, z: 0 } },
      targetAnchor: { x: 5, y: 1, z: 0 },
      groupId: "exemplar/bay2",
    });
    assert.equal(ex.isError, false, `Mandatory inspect_space(exemplar_preview) failed: ${ex.rawText}`);
    assert.equal(ex.json.readOnly, true);
    assert.equal(ex.json.projectId, projectId);
    assert.equal(ex.json.expectedRevision, rev);
    assert.equal(ex.json.syncHeader?.currentRevision, rev, "exemplar_preview MUST be strictly read-only");
    assert.equal(ex.json.appliedOpCount, 1, `Expected 1 transferable op, got ${ex.rawText}`);
    assert.ok(fs.existsSync(ex.json.patchPath), `exemplar_preview patchPath missing: ${ex.json.patchPath}`);

    const exApply = await callMcpTool(mcpUrl, "script_apply", {
      projectId,
      expectedRevision: rev,
      patchPath: ex.json.patchPath,
      skipRender: true,
      summary: "Adopt exemplar_preview patch onto bay2",
    });
    assert.equal(exApply.isError, false, `Adopting exemplar_preview patch failed: ${exApply.rawText}`);
    assert.equal(exApply.json.ok, true, `Exemplar patch apply returned ok=false: ${exApply.rawText}`);
    assert.equal(exApply.json.auditSummary?.passed, true);
    rev = exApply.json.syncHeader.currentRevision;

    const exPoints = await callMcpTool(mcpUrl, "inspect_space", {
      projectId,
      mode: "point",
      target: "current",
      points: [
        [2, 1, 0],
        [5, 1, 0],
      ],
    });
    assert.equal(exPoints.isError, false, exPoints.rawText);
    assert.equal(exPoints.json.points?.[1]?.blockId, "minecraft:stone_bricks", `Expected bay2 (5,1,0) stone_bricks: ${exPoints.rawText}`);

    // Strict Wave 3.5 P0-02 check: adopting bay2 MUST preserve bay1 (2,1,0) AND allow reverting bay2 while keeping bay1!
    if (STRICT_WAVE35) {
      assert.equal(
        exPoints.json.points?.[0]?.blockId,
        "minecraft:stone_bricks",
        `P0-02 VIOLATION: adopting bay2 erased pilot bay1 (2,1,0): ${exPoints.rawText}`,
      );
      const exGroups = await callMcpTool(mcpUrl, "manage_groups", { projectId, action: "list" });
      assert.equal(exGroups.isError, false, exGroups.rawText);
      const exGroupIds = (exGroups.json.groups ?? []).map((g) => g.groupId);
      assert.ok(exGroupIds.includes("patch/trim"), `P0-02 VIOLATION: missing pilot group patch/trim: ${exGroups.rawText}`);
      assert.ok(exGroupIds.includes("exemplar/bay2"), `P0-02 VIOLATION: missing exemplar/bay2 group: ${exGroups.rawText}`);

      const disableBay2 = await callMcpTool(mcpUrl, "manage_groups", {
        projectId,
        action: "toggle",
        groupId: "exemplar/bay2",
        enabled: false,
        expectedRevision: rev,
      });
      assert.equal(disableBay2.isError, false, disableBay2.rawText);
      rev = disableBay2.json.syncHeader.currentRevision;
      const afterRevertPts = await callMcpTool(mcpUrl, "inspect_space", {
        projectId,
        mode: "point",
        target: "current",
        points: [
          [2, 1, 0],
          [5, 1, 0],
        ],
      });
      assert.equal(afterRevertPts.isError, false, afterRevertPts.rawText);
      assert.equal(afterRevertPts.json.points?.[0]?.blockId, "minecraft:stone_bricks", "P0-02: reverting bay2 must keep bay1");
      assert.equal(afterRevertPts.json.points?.[1]?.blockId, "minecraft:cobblestone", "P0-02: reverting bay2 must restore bay2");
    }

    // 6.8d MANDATORY Wave 3 inspect_space(mode="reconcile_live") + player hand-edit lock!
    const rl = await callMcpTool(mcpUrl, "inspect_space", {
      projectId,
      mode: "reconcile_live",
      liveSchematicPath: syntheticLiveSitePath,
    });
    assert.equal(rl.isError, false, `Mandatory inspect_space(reconcile_live) failed: ${rl.rawText}`);
    assert.equal(rl.json.readOnly, true);
    assert.equal(rl.json.frameAligned, true);
    assert.equal(rl.json.canAutoContinue, true);
    assert.equal(rl.json.syncHeader?.currentRevision, rev, "reconcile_live MUST be strictly read-only");
    assert.ok(
      (rl.json.protectedHandEditPositions ?? []).some((p) => p.x === 4 && p.y === 1 && p.z === 5),
      `reconcile_live missed hand-edit gold_block at (4,1,5): ${rl.rawText}`,
    );

    const cliLockHandEditsOut = execFileSync(
      process.execPath,
      [
        installedCliJs,
        "ledger",
        "reconcile",
        "--project",
        projectId,
        "--live",
        syntheticLiveSitePath,
        "--lock-hand-edits",
        "--home",
        tmpHome,
        "--port",
        String(freePort),
      ],
      { cwd: tmpEmptyCwd, env: isolatedEnv, encoding: "utf8" },
    );
    const cliLockHandEdits = JSON.parse(cliLockHandEditsOut);
    const lockInfo = cliLockHandEdits.handEditLocks ?? {};
    if (lockInfo.protectMode === "advisory") {
      assert.ok(
        (lockInfo.rebasedVoxelCount ?? lockInfo.rebasedCount ?? lockInfo.acceptedCount ?? lockInfo.lockedPositions?.length ?? 0) >= 1,
        `Expected advisory live hand-edit rebase to absorb >=1 edit: ${cliLockHandEditsOut}`,
      );
    } else {
      assert.ok(
        (lockInfo.addedRuleCount ?? 0) >= 1,
        `Expected hand-edit lock to add >=1 rule: ${cliLockHandEditsOut}`,
      );
    }
    const ovAfterHandLock = await callMcpTool(mcpUrl, "projects", {
      action: "overview",
      projectId,
      skipRender: true,
    });
    assert.equal(ovAfterHandLock.isError, false, ovAfterHandLock.rawText);
    rev = ovAfterHandLock.json.syncHeader.currentRevision;

    const handLockPt = await callMcpTool(mcpUrl, "inspect_space", {
      projectId,
      mode: "point",
      target: "base",
      points: [[4, 1, 5]],
    });
    assert.equal(handLockPt.isError, false, handLockPt.rawText);
    if (lockInfo.protectMode === "advisory") {
      assert.equal(
        handLockPt.json.points?.[0]?.blockId,
        "minecraft:gold_block",
        `Expected advisory rebased base (4,1,5) to be gold_block: ${handLockPt.rawText}`,
      );
      assert.equal(
        handLockPt.json.points?.[0]?.lock?.level,
        "GREEN",
        `Advisory hand-edit mode must keep (4,1,5) GREEN (not RED-locked): ${handLockPt.rawText}`,
      );
    } else {
      assert.equal(
        handLockPt.json.points?.[0]?.lock?.level,
        "RED",
        `Expected locked hand-edit (4,1,5) to be RED: ${handLockPt.rawText}`,
      );
    }

    const w3Notes = [
      "scan_world=PASS",
      "create_from_world=PASS",
      "exemplar_preview+apply=PASS",
      "reconcile_live+lock=PASS",
    ];

    // 6.9 script_apply(scriptPath) with expandBounds (proves Windows script-worker realpath works from node_modules/renoblock!)
    const goodScriptPath = path.join(tmpEmptyCwd, "renoblock_clean.mjs");
    fs.writeFileSync(
      goodScriptPath,
      `export function renovate(ctx) {
  ctx.expandBounds({ negX: 1 });
  ctx.inGroup("walls/trim", () => {
    ctx.safeSet(2, 1, 0, "minecraft:stone_bricks");
    ctx.safeSet(3, 1, 0, "minecraft:stone_bricks");
    ctx.safeSet(4, 1, 0, "minecraft:stone_bricks");
  });
  ctx.inGroup("courtyard/accent", () => {
    ctx.set(-1, 0, 2, "minecraft:stone");
    ctx.set(1, 1, 5, "minecraft:stone_bricks");
  });
}
`,
      "utf8",
    );
    const scriptApply = await callMcpTool(mcpUrl, "script_apply", {
      projectId,
      expectedRevision: rev,
      scriptPath: goodScriptPath,
      skipRender: true,
      summary: "Clean script iteration with expandBounds and two independent groups",
    });
    assert.equal(scriptApply.isError, false, scriptApply.rawText);
    assert.equal(scriptApply.json.ok, true, `Clean script_apply failed: ${scriptApply.rawText}`);
    assert.equal(scriptApply.json.auditSummary?.passed, true);
    assert.equal(scriptApply.json.impact?.allRequestedPromisesMet, true);
    assert.equal(scriptApply.json.diff?.totalChangedVoxels, 5);
    rev = scriptApply.json.syncHeader.currentRevision;
    const activeIterNum = scriptApply.json.iteration?.iteration;

    // 6.10 script_history(list, get)
    const histList = await callMcpTool(mcpUrl, "script_history", { projectId, action: "list" });
    assert.equal(histList.isError, false, histList.rawText);
    assert.ok((histList.json.iterations?.length ?? 0) >= 3, `Expected >=3 iterations, got ${histList.rawText}`);
    if (typeof activeIterNum === "number") {
      const histGet = await callMcpTool(mcpUrl, "script_history", {
        projectId,
        action: "get",
        iteration: activeIterNum,
      });
      assert.equal(histGet.isError, false, histGet.rawText);
    }

    // 6.11 manage_groups(list, trial_revert_all)
    const grpList = await callMcpTool(mcpUrl, "manage_groups", { projectId, action: "list" });
    assert.equal(grpList.isError, false, grpList.rawText);
    assert.equal(grpList.json.groups?.length, 2);

    const trialAll = await callMcpTool(mcpUrl, "manage_groups", { projectId, action: "trial_revert_all" });
    assert.equal(trialAll.isError, false, trialAll.rawText);
    assert.equal(trialAll.json.allPassed, true, `trial_revert_all failed: ${trialAll.rawText}`);
    assert.equal(trialAll.json.results?.length, 2);

    // 6.12 export_delivery + binary `.litematic` read-back + installed daemon re-import read-back
    const exported = await callMcpTool(mcpUrl, "export_delivery", {
      projectId,
      expectedRevision: rev,
      recycleFirst: true,
    });
    assert.equal(exported.isError, false, exported.rawText);
    assert.equal(exported.json.deliveryKind, "verified_delivery");
    assert.equal(exported.json.auditPassed, true);
    assert.ok(fs.existsSync(exported.json.litematicPath), "Exported .litematic missing");
    assert.ok(fs.existsSync(exported.json.bomJsonPath), "Exported BOM JSON missing");
    assert.ok(fs.existsSync(exported.json.bomMarkdownPath), "Exported BOM Markdown missing");

    // Read back exported `.litematic` via out-of-tree installed `nbtify` to verify blocks + lossless sidecars
    const exportedRawNbt = zlib.gunzipSync(fs.readFileSync(exported.json.litematicPath));
    const parsedExport = await NBT.read(new Uint8Array(exportedRawNbt), {
      endian: "big",
      compression: null,
      bedrockLevel: false,
    });
    const expRoot = parsedExport.data;
    assert.equal(Number(expRoot.MinecraftDataVersion), 4671, "Exported .litematic DataVersion mismatch");
    const regionValues = Object.values(expRoot.Regions ?? {});
    assert.equal(regionValues.length, 1, "Expected single exported region");
    const expRegion = regionValues[0];
    const expPaletteNames = new Set((expRegion.BlockStatePalette ?? []).map((p) => p.Name));
    assert.ok(expPaletteNames.has("minecraft:stone_bricks"), "Exported palette missing renovated stone_bricks");
    assert.ok(expPaletteNames.has("minecraft:chest"), "Exported palette missing preserved chest");
    assert.ok(expPaletteNames.has("minecraft:oak_sign"), "Exported palette missing preserved oak_sign");
    const tileEntitiesText = JSON.stringify(expRegion.TileEntities ?? [], (_k, v) =>
      typeof v === "bigint" ? v.toString() : v,
    );
    assert.ok(tileEntitiesText.includes("minecraft:diamond"), "Exported TileEntities lost chest diamond item!");
    assert.ok(tileEntitiesText.includes(SIGN_SECRET), "Exported TileEntities lost oak_sign text!");

    // Strict Wave 3.5 P0-01 check: confirmed player hand-edit gold_block at base (4,1,5) MUST be present in exported .litematic and NOT double-billed in BOM!
    if (STRICT_WAVE35) {
      assert.ok(
        expPaletteNames.has("minecraft:gold_block"),
        `P0-01 VIOLATION: exported .litematic lost confirmed player hand-edit gold_block (palette: ${[...expPaletteNames].join(", ")})`,
      );
      const regPosX = Number(expRegion.Position?.x ?? 0);
      const regPosY = Number(expRegion.Position?.y ?? 0);
      const regPosZ = Number(expRegion.Position?.z ?? 0);
      const handEditExportBlock = unpackLitematicaBlockNameAt(expRegion, 4 - regPosX, 1 - regPosY, 5 - regPosZ);
      assert.equal(
        handEditExportBlock,
        "minecraft:gold_block",
        `P0-01 VIOLATION: exported voxel at base (4,1,5) -> region (${4 - regPosX},${1 - regPosY},${5 - regPosZ}) was ${handEditExportBlock}, expected minecraft:gold_block`,
      );
      const bomDoc = JSON.parse(fs.readFileSync(exported.json.bomJsonPath, "utf8"));
      const goldBilled = (bomDoc.netPlace ?? []).some((e) => e.blockId === "minecraft:gold_block" && e.count > 0);
      assert.equal(goldBilled, false, `P0-01 VIOLATION: BOM double-billed already-placed player hand-edit gold_block: ${JSON.stringify(bomDoc.netPlace)}`);
    }

    // Re-import exported `.litematic` through the installed daemon to confirm lossless round-trip
    const reimport = await callMcpTool(mcpUrl, "projects", {
      action: "create",
      schematicPath: exported.json.litematicPath,
      displayName: "CleanPackE2EReadBack",
      skipRender: true,
    });
    assert.equal(reimport.isError, false, `Re-importing exported .litematic failed: ${reimport.rawText}`);

    // 6.13 MANDATORY Approval Gate (requireWebUiApproval=true) + P0-04 Diagnostic Draft Check
    const enableApprovalOut = execFileSync(
      process.execPath,
      [
        installedCliJs,
        "player",
        "configure",
        "--home",
        tmpHome,
        "--port",
        String(freePort),
        "--project",
        projectId,
        "--require-approval",
        "true",
        "--expected-revision",
        String(rev),
      ],
      { cwd: tmpEmptyCwd, env: isolatedEnv, encoding: "utf8" },
    );
    const enableApprovalJson = JSON.parse(enableApprovalOut);
    assert.equal(enableApprovalJson.state?.record?.requireWebUiApproval, true);
    rev = enableApprovalJson.state.record.revision;

    // Unapproved export_delivery MUST fail with APPROVAL_BINDING_INVALID
    const unapprovedExport = await callMcpTool(mcpUrl, "export_delivery", {
      projectId,
      expectedRevision: rev,
    });
    assert.equal(unapprovedExport.isError, true, "Unapproved export under requireWebUiApproval=true MUST fail");
    assert.match(unapprovedExport.rawText, /APPROVAL_BINDING_INVALID/);

    // Diagnostic draft under unapproved state: strict P0-04 asserts diagnostic_draft + _DRAFT + isolated exports/ only!
    const unapprovedDraftExport = await callMcpTool(mcpUrl, "export_delivery", {
      projectId,
      expectedRevision: rev,
      allowDiagnosticDraft: true,
    });
    assert.equal(unapprovedDraftExport.isError, false, `allowDiagnosticDraft=true failed: ${unapprovedDraftExport.rawText}`);
    assert.ok(fs.existsSync(unapprovedDraftExport.json.litematicPath), "Diagnostic draft .litematic missing");

    if (STRICT_WAVE35) {
      assert.equal(
        unapprovedDraftExport.json.deliveryKind,
        "diagnostic_draft",
        `P0-04 VIOLATION: unapproved allowDiagnosticDraft=true returned ${unapprovedDraftExport.json.deliveryKind} instead of diagnostic_draft!`,
      );
      assert.ok(
        path.basename(unapprovedDraftExport.json.litematicPath).includes("_DRAFT"),
        `P0-04 VIOLATION: diagnostic draft filename missing _DRAFT: ${unapprovedDraftExport.json.litematicPath}`,
      );
      const expectedExportsDir = path.resolve(tmpHome, "projects", projectId, "exports").toLowerCase();
      assert.ok(
        path.resolve(unapprovedDraftExport.json.litematicPath).toLowerCase().startsWith(expectedExportsDir + path.sep),
        `P0-04 VIOLATION: diagnostic draft escaped project exports/: ${unapprovedDraftExport.json.litematicPath}`,
      );
      const escapedDraftPath = path.join(tmpEmptyCwd, "escaped_unapproved_draft.litematic");
      const escapedDraftRes = await callMcpTool(mcpUrl, "export_delivery", {
        projectId,
        expectedRevision: rev,
        allowDiagnosticDraft: true,
        outputPath: escapedDraftPath,
      });
      assert.equal(escapedDraftRes.isError, true, "P0-04 VIOLATION: unapproved diagnostic draft escaped exports/ via outputPath!");
      assert.match(escapedDraftRes.rawText, /EXPORT_DIAGNOSTIC_PATH_ISOLATED/);
      assert.equal(fs.existsSync(escapedDraftPath), false, "Escaped draft path must not be written");
      w3Notes.push("strict_p0_01_02_03_04=PASS");
    } else {
      w3Notes.push(`approval_gate=PASS(draftKind=${unapprovedDraftExport.json.deliveryKind})`);
    }

    // Player approves deliverable via installed CLI -> formal verified_delivery MUST succeed!
    const approveOut = execFileSync(
      process.execPath,
      [
        installedCliJs,
        "player",
        "approve",
        "--home",
        tmpHome,
        "--port",
        String(freePort),
        "--project",
        projectId,
        "--expected-revision",
        String(rev),
        "--note",
        "CleanPackE2E approved",
      ],
      { cwd: tmpEmptyCwd, env: isolatedEnv, encoding: "utf8" },
    );
    const approveJson = JSON.parse(approveOut);
    assert.equal(approveJson.approvalBindingStatus?.valid, true);
    rev = approveJson.syncHeader.currentRevision;

    const approvedExport = await callMcpTool(mcpUrl, "export_delivery", {
      projectId,
      expectedRevision: rev,
      recycleFirst: true,
    });
    assert.equal(approvedExport.isError, false, `Approved export_delivery failed: ${approvedExport.rawText}`);
    assert.equal(approvedExport.json.deliveryKind, "verified_delivery");
    assert.equal(path.basename(approvedExport.json.litematicPath).includes("_DRAFT"), false);
    assert.ok(fs.existsSync(approvedExport.json.litematicPath));

    // Verify CLI MCP escape hatch (`renoblock call projects --json '{"action":"list"}'`) from empty CWD
    const cliCallOut = execFileSync(
      process.execPath,
      [installedCliJs, "call", "projects", "--json", '{"action":"list"}', "--home", tmpHome, "--port", String(freePort)],
      { cwd: tmpEmptyCwd, env: isolatedEnv, encoding: "utf8" },
    );
    const cliCallJson = JSON.parse(cliCallOut);
    assert.equal(Boolean(cliCallJson.isError), false, `renoblock call failed: ${cliCallOut}`);
    assert.ok(
      String(cliCallJson.content?.[0]?.text ?? "").includes(projectId),
      `renoblock call projects(list) missing projectId ${projectId}`,
    );

    logCheck(
      6,
      "Full 9-Tool MCP + Mandatory Wave 3 Modes + Approval Gate + Read-Back",
      `9/9 tools + 4 negative guards + lossless read-back + CLI call verified (Wave 3: ${w3Notes.join(", ")})`,
    );
  } finally {
    // =========================================================================
    // CHECK 7: Guaranteed Teardown & Cleanup (Zero Orphans, Zero Repo Dirt)
    // =========================================================================
    if (daemonChild && tmpHome) {
      await stopDaemonCleanly(daemonChild, freePort, tmpHome);
    }
    if (freePort > 0) {
      const stillOpen = await isPortOpen(freePort);
      if (stillOpen) {
        throw new Error(`Teardown failed: port ${freePort} is still accepting connections!`);
      }
    }
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      await rmDirWithRetry(tmpRoot);
    }
    if (tmpStageDir && fs.existsSync(tmpStageDir)) {
      await rmDirWithRetry(tmpStageDir);
    }
    for (const dir of extraCleanupDirs) {
      if (dir && fs.existsSync(dir)) {
        await rmDirWithRetry(dir);
      }
    }
  }

  assert.equal(tmpRoot && fs.existsSync(tmpRoot), false, `Temp dir was not cleaned up: ${tmpRoot}`);
  assert.equal(tmpStageDir && fs.existsSync(tmpStageDir), false, `Temp stage dir was not cleaned up: ${tmpStageDir}`);
  for (const dir of extraCleanupDirs) {
    assert.equal(fs.existsSync(dir), false, `Extra temp dir was not cleaned up: ${dir}`);
  }
  if (!distPkgExistedBefore) {
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, "dist-pkg")),
      false,
      "Clean pack E2E must NOT create dist-pkg/ in repo root",
    );
  }
  const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(1);
  logCheck(7, "Guaranteed Teardown & Cleanup", `daemon stopped, port ${freePort} closed, temp dirs deleted (${elapsedSec}s total)`);
  console.log(`\nALL 7 CLEAN-PACK E2E CHECKS PASSED in ${elapsedSec}s.${STRICT_WAVE35 ? " [STRICT WAVE 3.5 P0 MODE]" : ""}`);
}

main().catch((err) => {
  console.error("\nCLEAN-PACK E2E FAILED:");
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
