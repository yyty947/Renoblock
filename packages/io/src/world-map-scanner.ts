import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import * as NBT from "nbtify";
import {
  normalizeDimensionId,
  type DimensionId,
  type Vec3,
  type WorldMapHeaderRegionEntry,
  type WorldMapOverviewSummary,
} from "@renoblock/contracts";
import { DEFAULT_MAX_DECOMPRESSED_BYTES, gunzipConcatSafe } from "./gzip.js";
import {
  JAVA_26_1_MIGRATED_DIMENSION_DATA_VERSION,
  resolveDimensionSubdirs,
  type WorldLevelMetadata,
} from "./mca-reader.js";
import { getVersionContext } from "./snapshot.js";

const MCA_LOCATION_HEADER_BYTES = 4096;
const MCA_FULL_HEADER_BYTES = 8192;
const MCA_CHUNKS_PER_REGION = 1024;
const MCA_SLOT_BITMAP_BYTES = 128;
const MCA_FILENAME_RE = /^r\.(-?\d+)\.(-?\d+)\.mca$/;

const EMPTY_SLOT_BITMAP_BASE64 = Buffer.alloc(MCA_SLOT_BITMAP_BYTES).toString("base64");

const STANDARD_DIMENSIONS: readonly DimensionId[] = [
  "minecraft:overworld",
  "minecraft:the_nether",
  "minecraft:the_end",
];

export interface ScanWorldMapOverviewOptions {
  readonly worldId?: string;
  readonly dimensionId?: DimensionId | string;
  readonly lastLocation?: Vec3;
}

function toNum(v: unknown, fallback = 0): number {
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  if (v && typeof v === "object" && "valueOf" in v) {
    const prim = (v as { valueOf(): unknown }).valueOf();
    if (typeof prim === "number") return prim;
    if (typeof prim === "bigint") return Number(prim);
  }
  return fallback;
}

export function getWorldDimensionYRange(dimensionId: DimensionId): readonly [number, number] {
  if (dimensionId === "minecraft:the_nether") return [0, 255];
  if (dimensionId === "minecraft:the_end") return [0, 255];
  return [-64, 319];
}

export function deriveDeterministicWorldId(resolvedWorldDir: string): string {
  const normalized = process.platform === "win32" ? resolvedWorldDir.toLowerCase() : resolvedWorldDir;
  const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  return `world_${hash}`;
}

/**
 * Decodes a 128-byte (1024-bit) LSB-first `slotBitmapBase64` string produced by `scanWorldMapOverview`.
 */
export function decodeRegionSlotBitmap(slotBitmapBase64: string): Uint8Array {
  const buf = Buffer.from(slotBitmapBase64, "base64");
  if (buf.length === MCA_SLOT_BITMAP_BYTES) {
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const out = new Uint8Array(MCA_SLOT_BITMAP_BYTES);
  out.set(buf.subarray(0, MCA_SLOT_BITMAP_BYTES));
  return out;
}

/**
 * Returns true if local chunk `(lx, lz)` (`0..31`) is marked present in the 128-byte LSB-first bitmap.
 */
export function isRegionSlotBitSet(bitmap: Uint8Array, lx: number, lz: number): boolean {
  if (lx < 0 || lx > 31 || lz < 0 || lz > 31) return false;
  const slotIdx = lx + lz * 32;
  const byteIdx = slotIdx >>> 3;
  if (byteIdx >= bitmap.length) return false;
  return (bitmap[byteIdx]! & (1 << (slotIdx & 7))) !== 0;
}

/**
 * Strictly read-only parser for Minecraft Java `level.dat` metadata needed by the 2D world overview.
 */
export async function readWorldMapLevelMetadata(worldDir: string): Promise<WorldLevelMetadata> {
  const levelDatPath = path.join(worldDir, "level.dat");
  if (!fs.existsSync(levelDatPath)) return {};
  try {
    const rawBytes = new Uint8Array(fs.readFileSync(levelDatPath));
    const inflated =
      rawBytes.length >= 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b
        ? gunzipConcatSafe(rawBytes, DEFAULT_MAX_DECOMPRESSED_BYTES)
        : rawBytes;
    const parsed = await NBT.read(inflated, {
      endian: "big",
      compression: null,
      bedrockLevel: false,
    });
    const root = parsed.data as Record<string, unknown>;
    const data =
      root.Data && typeof root.Data === "object"
        ? (root.Data as Record<string, unknown>)
        : root;
    const versionObj =
      data.Version && typeof data.Version === "object"
        ? (data.Version as Record<string, unknown>)
        : undefined;

    const levelName = typeof data.LevelName === "string" ? data.LevelName : undefined;
    const dvPrimary = toNum(data.DataVersion, 0);
    const dvFallback = toNum(versionObj?.Id, 0);
    const dataVersion = dvPrimary > 0 ? dvPrimary : dvFallback > 0 ? dvFallback : undefined;
    const versionName = typeof versionObj?.Name === "string" ? versionObj.Name : undefined;

    let playerPos: Vec3 | undefined;
    let playerDimension: DimensionId | undefined;
    const playerObj =
      data.Player && typeof data.Player === "object"
        ? (data.Player as Record<string, unknown>)
        : undefined;
    if (playerObj && Array.isArray(playerObj.Pos) && playerObj.Pos.length >= 3) {
      const px = toNum(playerObj.Pos[0], Number.NaN);
      const py = toNum(playerObj.Pos[1], Number.NaN);
      const pz = toNum(playerObj.Pos[2], Number.NaN);
      if (Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz)) {
        playerPos = { x: Math.floor(px), y: Math.floor(py), z: Math.floor(pz) };
      }
    }
    if (playerObj && playerObj.Dimension !== undefined) {
      if (typeof playerObj.Dimension === "string" && playerObj.Dimension.trim()) {
        try {
          playerDimension = normalizeDimensionId(playerObj.Dimension);
        } catch {
          // Ignore malformed dimension string in player NBT
        }
      } else {
        const legacyDim = toNum(playerObj.Dimension, Number.NaN);
        if (legacyDim === -1) playerDimension = "minecraft:the_nether";
        else if (legacyDim === 1) playerDimension = "minecraft:the_end";
        else if (legacyDim === 0) playerDimension = "minecraft:overworld";
      }
    }

    let spawnPos: Vec3 | undefined;
    let spawnDimension: DimensionId | undefined;
    const spawnObj =
      data.spawn && typeof data.spawn === "object"
        ? (data.spawn as Record<string, unknown>)
        : undefined;
    if (spawnObj && typeof spawnObj.dimension === "string" && spawnObj.dimension.trim()) {
      try {
        spawnDimension = normalizeDimensionId(spawnObj.dimension);
      } catch {
        // Ignore malformed spawn dimension
      }
    }
    if (
      spawnObj &&
      spawnObj.pos &&
      typeof (spawnObj.pos as { length?: number }).length === "number"
    ) {
      const arr = spawnObj.pos as ArrayLike<unknown>;
      if (arr.length >= 3) {
        const sx = toNum(arr[0], Number.NaN);
        const sy = toNum(arr[1], Number.NaN);
        const sz = toNum(arr[2], Number.NaN);
        if (Number.isFinite(sx) && Number.isFinite(sy) && Number.isFinite(sz)) {
          spawnPos = { x: Math.floor(sx), y: Math.floor(sy), z: Math.floor(sz) };
          if (!spawnDimension) spawnDimension = "minecraft:overworld";
        }
      }
    } else if (
      data.SpawnX !== undefined &&
      data.SpawnY !== undefined &&
      data.SpawnZ !== undefined
    ) {
      const sx = toNum(data.SpawnX, Number.NaN);
      const sy = toNum(data.SpawnY, Number.NaN);
      const sz = toNum(data.SpawnZ, Number.NaN);
      if (Number.isFinite(sx) && Number.isFinite(sy) && Number.isFinite(sz)) {
        spawnPos = { x: Math.floor(sx), y: Math.floor(sy), z: Math.floor(sz) };
        spawnDimension = "minecraft:overworld";
      }
    }

    return {
      ...(levelName !== undefined ? { levelName } : {}),
      ...(dataVersion !== undefined ? { dataVersion } : {}),
      ...(versionName !== undefined ? { versionName } : {}),
      ...(playerPos !== undefined ? { playerPos } : {}),
      ...(playerDimension !== undefined ? { playerDimension } : {}),
      ...(spawnPos !== undefined ? { spawnPos } : {}),
      ...(spawnDimension !== undefined ? { spawnDimension } : {}),
    };
  } catch {
    return {};
  }
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Detects all existing standard dimensions (`overworld`, `the_nether`, `the_end`) plus any
 * custom dimensions under `dimensions/<ns>/<path>/region`, respecting Java 26.1+ (`dv >= 4780`).
 */
export function detectAvailableWorldDimensions(
  resolvedWorldDir: string,
  dataVersion?: number,
): readonly DimensionId[] {
  const found: DimensionId[] = [];
  const seen = new Set<string>();

  for (const stdDim of STANDARD_DIMENSIONS) {
    const subdirs = resolveDimensionSubdirs(resolvedWorldDir, stdDim, dataVersion);
    if (isExistingDirectory(subdirs.regionDir)) {
      found.push(stdDim);
      seen.add(stdDim);
    }
  }

  // Also discover any custom (or migrated 26.1+ if level.dat was missing) dimensions under `dimensions/`
  const dimsRoot = path.join(resolvedWorldDir, "dimensions");
  if (isExistingDirectory(dimsRoot)) {
    const walkDimensions = (ns: string, currentDir: string, relParts: readonly string[], depth: number): void => {
      if (depth > 4) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(currentDir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        if (ent.name === "region" && relParts.length > 0) {
          const candidate = `${ns}:${relParts.join("/")}`;
          try {
            const norm = normalizeDimensionId(candidate);
            if (!seen.has(norm)) {
              // Avoid misreporting legacy non-migrated standard dim mirrors unless dv >= 4780 or standard wasn't found
              const isMigrated =
                dataVersion !== undefined &&
                Number.isFinite(dataVersion) &&
                dataVersion >= JAVA_26_1_MIGRATED_DIMENSION_DATA_VERSION;
              if (isMigrated || !STANDARD_DIMENSIONS.includes(norm)) {
                found.push(norm);
                seen.add(norm);
              }
            }
          } catch {
            // Skip invalid dimension names
          }
          continue;
        }
        if (ent.name === "entities" || ent.name === "poi" || ent.name === "data") continue;
        walkDimensions(ns, path.join(currentDir, ent.name), [...relParts, ent.name], depth + 1);
      }
    };

    try {
      const namespaces = fs
        .readdirSync(dimsRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const nsEnt of namespaces) {
        walkDimensions(nsEnt.name, path.join(dimsRoot, nsEnt.name), [], 0);
      }
    } catch {
      // Ignore unreadable custom dimensions root
    }
  }

  return found;
}

function pickRepresentativeChunkInRegion(
  region: WorldMapHeaderRegionEntry,
  bitmap: Uint8Array,
): { readonly cx: number; readonly cz: number } | null {
  let sumLx = 0;
  let sumLz = 0;
  let count = 0;
  for (let slotIdx = 0; slotIdx < MCA_CHUNKS_PER_REGION; slotIdx++) {
    if ((bitmap[slotIdx >>> 3]! & (1 << (slotIdx & 7))) !== 0) {
      sumLx += slotIdx & 31;
      sumLz += slotIdx >>> 5;
      count++;
    }
  }
  if (count === 0) return null;

  const meanLx = sumLx / count;
  const meanLz = sumLz / count;
  let bestSlot = -1;
  let bestDistSq = Number.POSITIVE_INFINITY;
  for (let slotIdx = 0; slotIdx < MCA_CHUNKS_PER_REGION; slotIdx++) {
    if ((bitmap[slotIdx >>> 3]! & (1 << (slotIdx & 7))) !== 0) {
      const lx = slotIdx & 31;
      const lz = slotIdx >>> 5;
      const dx = lx - meanLx;
      const dz = lz - meanLz;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestSlot = slotIdx;
      }
    }
  }
  if (bestSlot < 0) return null;
  const lx = bestSlot & 31;
  const lz = bestSlot >>> 5;
  return { cx: region.rx * 32 + lx, cz: region.rz * 32 + lz };
}

/**
 * Fast strictly read-only 4KB-header-only scanner across ALL `r.<rx>.<rz>.mca` files in a world dimension
 * (ZERO 64-region cap!). Produces `WorldMapOverviewSummary` with 1024-bit LSB-first chunk presence bitmaps
 * and deterministic 5-tier `initialFocus` resolution (`last_location -> player_pos -> spawn_pos -> densest_region -> origin`).
 */
export async function scanWorldMapOverview(
  worldDir: string,
  opts: ScanWorldMapOverviewOptions = {},
): Promise<WorldMapOverviewSummary> {
  const t0 = performance.now();
  const resolvedWorldDir = path.resolve(worldDir);
  if (!isExistingDirectory(resolvedWorldDir)) {
    throw new Error(`World directory does not exist: ${resolvedWorldDir}`);
  }

  const levelMeta = await readWorldMapLevelMetadata(resolvedWorldDir);
  const dataVersion = levelMeta.dataVersion ?? 0;
  const versionId =
    levelMeta.versionName ??
    (dataVersion > 0 ? getVersionContext(dataVersion).versionId : "unknown");
  const worldId =
    opts.worldId && opts.worldId.trim().length > 0
      ? opts.worldId.trim()
      : deriveDeterministicWorldId(resolvedWorldDir);

  const availableDimensions = detectAvailableWorldDimensions(
    resolvedWorldDir,
    levelMeta.dataVersion,
  );

  // Active dimension selection:
  // If caller omitted opts.dimensionId and single-player playerDimension exists in availableDimensions, switch to it!
  let dimensionId: DimensionId;
  if (opts.dimensionId !== undefined && String(opts.dimensionId).trim().length > 0) {
    dimensionId = normalizeDimensionId(String(opts.dimensionId));
  } else if (
    levelMeta.playerDimension !== undefined &&
    availableDimensions.includes(levelMeta.playerDimension)
  ) {
    dimensionId = levelMeta.playerDimension;
  } else if (availableDimensions.includes("minecraft:overworld")) {
    dimensionId = "minecraft:overworld";
  } else if (availableDimensions.length > 0) {
    dimensionId = availableDimensions[0]!;
  } else {
    dimensionId = "minecraft:overworld";
  }

  const yRange = getWorldDimensionYRange(dimensionId);
  const { regionDir } = resolveDimensionSubdirs(
    resolvedWorldDir,
    dimensionId,
    levelMeta.dataVersion,
  );

  interface ParsedRegionFile {
    readonly fullPath: string;
    readonly rx: number;
    readonly rz: number;
  }

  const mcaFiles: ParsedRegionFile[] = [];
  if (isExistingDirectory(regionDir)) {
    const entries = fs.readdirSync(regionDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const m = MCA_FILENAME_RE.exec(ent.name);
      if (!m) continue;
      mcaFiles.push({
        fullPath: path.join(regionDir, ent.name),
        rx: Number(m[1]),
        rz: Number(m[2]),
      });
    }
    mcaFiles.sort((a, b) => a.rx - b.rx || a.rz - b.rz);
  }

  const header4k = Buffer.allocUnsafe(MCA_LOCATION_HEADER_BYTES);
  const regions: WorldMapHeaderRegionEntry[] = [];
  let totalPopulatedChunks = 0;

  let densestRegion: WorldMapHeaderRegionEntry | null = null;
  let densestBitmap: Uint8Array | null = null;

  for (let i = 0; i < mcaFiles.length; i++) {
    const mf = mcaFiles[i]!;
    let st: fs.Stats;
    try {
      st = fs.statSync(mf.fullPath);
    } catch {
      continue;
    }
    const fileSizeBytes = st.size;
    const mtimeMs = Math.round(st.mtimeMs);

    // Handle 0-byte or truncated <8192B files cleanly as 0 populated chunks without throwing
    if (fileSizeBytes < MCA_FULL_HEADER_BYTES) {
      regions.push({
        rx: mf.rx,
        rz: mf.rz,
        fileSizeBytes,
        mtimeMs,
        populatedCount: 0,
        slotBitmapBase64: EMPTY_SLOT_BITMAP_BASE64,
      });
      continue;
    }

    let bytesRead = 0;
    let fd = -1;
    try {
      fd = fs.openSync(mf.fullPath, "r");
      bytesRead = fs.readSync(fd, header4k, 0, MCA_LOCATION_HEADER_BYTES, 0);
    } catch {
      regions.push({
        rx: mf.rx,
        rz: mf.rz,
        fileSizeBytes,
        mtimeMs,
        populatedCount: 0,
        slotBitmapBase64: EMPTY_SLOT_BITMAP_BASE64,
      });
      continue;
    } finally {
      if (fd >= 0) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close error on read-only descriptor
        }
      }
    }

    if (bytesRead < MCA_LOCATION_HEADER_BYTES) {
      regions.push({
        rx: mf.rx,
        rz: mf.rz,
        fileSizeBytes,
        mtimeMs,
        populatedCount: 0,
        slotBitmapBase64: EMPTY_SLOT_BITMAP_BASE64,
      });
      continue;
    }

    const bitmap = new Uint8Array(MCA_SLOT_BITMAP_BYTES);
    let populatedCount = 0;
    for (let slotIdx = 0; slotIdx < MCA_CHUNKS_PER_REGION; slotIdx++) {
      const loc = header4k.readUInt32BE(slotIdx * 4);
      if (loc !== 0) {
        bitmap[slotIdx >>> 3]! |= 1 << (slotIdx & 7);
        populatedCount++;
      }
    }

    const entry: WorldMapHeaderRegionEntry = {
      rx: mf.rx,
      rz: mf.rz,
      fileSizeBytes,
      mtimeMs,
      populatedCount,
      slotBitmapBase64:
        populatedCount === 0
          ? EMPTY_SLOT_BITMAP_BASE64
          : Buffer.from(bitmap.buffer, bitmap.byteOffset, bitmap.byteLength).toString("base64"),
    };
    regions.push(entry);
    totalPopulatedChunks += populatedCount;

    if (populatedCount > 0) {
      const isBetter =
        densestRegion === null ||
        populatedCount > densestRegion.populatedCount ||
        (populatedCount === densestRegion.populatedCount &&
          (mf.rx * mf.rx + mf.rz * mf.rz <
            densestRegion.rx * densestRegion.rx + densestRegion.rz * densestRegion.rz ||
            (mf.rx * mf.rx + mf.rz * mf.rz ===
              densestRegion.rx * densestRegion.rx + densestRegion.rz * densestRegion.rz &&
              (mf.rx < densestRegion.rx ||
                (mf.rx === densestRegion.rx && mf.rz < densestRegion.rz)))));
      if (isBetter) {
        densestRegion = entry;
        densestBitmap = bitmap;
      }
    }
  }

  // Deterministic 5-tier initialFocus:
  // 1) opts.lastLocation ("last_location")
  // 2) playerPos if playerDimension === dimensionId ("player_pos")
  // 3) spawnPos if spawnDimension === dimensionId ("spawn_pos")
  // 4) center of an actual populated chunk in densest region ("densest_region")
  // 5) origin fallback ("origin")
  let initialFocus: WorldMapOverviewSummary["initialFocus"];
  if (
    opts.lastLocation &&
    Number.isFinite(opts.lastLocation.x) &&
    Number.isFinite(opts.lastLocation.y) &&
    Number.isFinite(opts.lastLocation.z)
  ) {
    initialFocus = {
      x: Math.floor(opts.lastLocation.x),
      y: Math.floor(opts.lastLocation.y),
      z: Math.floor(opts.lastLocation.z),
      source: "last_location",
    };
  } else if (
    levelMeta.playerPos &&
    (levelMeta.playerDimension ?? "minecraft:overworld") === dimensionId
  ) {
    initialFocus = {
      x: levelMeta.playerPos.x,
      y: levelMeta.playerPos.y,
      z: levelMeta.playerPos.z,
      source: "player_pos",
    };
  } else if (
    levelMeta.spawnPos &&
    (levelMeta.spawnDimension ?? "minecraft:overworld") === dimensionId
  ) {
    initialFocus = {
      x: levelMeta.spawnPos.x,
      y: levelMeta.spawnPos.y,
      z: levelMeta.spawnPos.z,
      source: "spawn_pos",
    };
  } else if (densestRegion && densestBitmap) {
    const repChunk = pickRepresentativeChunkInRegion(densestRegion, densestBitmap);
    if (repChunk) {
      initialFocus = {
        x: repChunk.cx * 16 + 8,
        y: 64,
        z: repChunk.cz * 16 + 8,
        source: "densest_region",
      };
    } else {
      initialFocus = { x: 0, y: 64, z: 0, source: "origin" };
    }
  } else {
    initialFocus = { x: 0, y: 64, z: 0, source: "origin" };
  }

  const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;

  return {
    worldId,
    worldDir: resolvedWorldDir,
    ...(levelMeta.levelName !== undefined ? { levelName: levelMeta.levelName } : {}),
    dataVersion,
    versionId,
    dimensionId,
    availableDimensions,
    yRange,
    initialFocus,
    totalRegions: regions.length,
    totalPopulatedChunks,
    regions,
    elapsedMs,
  };
}
