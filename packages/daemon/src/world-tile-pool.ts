import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import zlib from "node:zlib";
import {
  decodeWorldMapTileBinary,
  WORLD_MAP_TILE_SIZE,
  type DimensionId,
  type WorldMapRenderMode,
  type WorldMapTileData,
  type WorldMapZoomLevel,
} from "@renoblock/contracts";
import {
  assembleTileFromRegionPyramid,
  decodeRegionPyramidFile,
  downsampleFourRbt2TilesToParent,
  encodeRegionPyramidFile,
  getWorldDimensionYRange,
  regionPyramidKey,
  REGION_PYRAMID_LEVEL4_SIZE,
  resolveDimensionSubdirs,
  type RegionPyramidEntry,
  type RegionPyramidFileMeta,
  type RegionPyramidZoom,
} from "@renoblock/io";
import {
  buildStatic3DBlockAtlas,
  buildWorldMapPalette,
  createResourceStack,
  loadPackLayer,
  type BuiltStatic3DBlockAtlas,
  type PackAssetLayer,
  type ResolvedResourceStack,
  type WorldMapBlockKind,
  type WorldMapPalette,
} from "@renoblock/render";
import {
  WORLD_MAP_PALETTE_BIOME_LIST,
  type CompactWorldMapPaletteSnapshot,
  type TileWorkerMeshChunk3DRequest,
  type TileWorkerRegionPyramidRequest,
  type TileWorkerRenderRequest,
  type TileWorkerRequest,
  type TileWorkerResponse,
  type TileWorkerSetAtlas3DMessage,
  type TileWorkerSetPaletteMessage,
} from "./world-tile-worker.js";

const DEFAULT_MEMORY_CACHE_MAX_BYTES = 256 * 1024 * 1024; // 256 MiB bounded byte LRU
const DEFAULT_CHUNK_3D_CACHE_MAX_BYTES = 128 * 1024 * 1024; // 128 MiB bounded RBM3 RAM LRU
const MAX_SHARED_PALETTE_CACHE_ENTRIES = 8;
const MAX_STATIC_ATLAS_3D_CACHE_ENTRIES = 8;
const MAX_PYRAMID_CACHE_ENTRIES = 4;
const PYRAMID_RESCAN_THROTTLE_MS = 1000;
const MCA_FILE_RE = /^r\.(-?\d+)\.(-?\d+)\.mca$/;
const MCA_MIN_VALID_BYTES = 8192;
const TILE_REGION_MTIME_CACHE_TTL_MS = 1000;
const TILE_REGION_MTIME_CACHE_MAX_ENTRIES = 4096;

interface TileRegionStatCacheEntry {
  readonly expiresAtMs: number;
  readonly stamp: string | null;
}

const tileRegionMtimeCache = new Map<string, TileRegionStatCacheEntry>();
const tileWireGzipCache = new WeakMap<Uint8Array, Uint8Array | null>();
const chunk3DWireGzipCache = new WeakMap<Uint8Array, Uint8Array | null>();
let globalRegionMtimeEpoch = 0;

/** Clears the 1,000ms per-file `.mca` stat cache and busts dimension pyramid rescan throttles immediately. */
export function invalidateTileRegionMtimeCache(): void {
  tileRegionMtimeCache.clear();
  globalRegionMtimeEpoch++;
}

/**
 * Compresses an RBT2 tile binary for HTTP wire transport using native C gzip-1 (`zlib.gzipSync`),
 * cached in a `WeakMap` keyed by the cached raw `Uint8Array` (auto-GCs on LRU eviction).
 * Returns `frameType: 3` only when gzip saves >15% (`gz.byteLength < raw.byteLength * 0.85`);
 * otherwise falls back to `frameType: 1` with the raw buffer.
 */
export function compressTileForWire(raw: Uint8Array): {
  readonly frameType: 1 | 3;
  readonly payload: Uint8Array;
} {
  if (tileWireGzipCache.has(raw)) {
    const cached = tileWireGzipCache.get(raw);
    return cached ? { frameType: 3, payload: cached } : { frameType: 1, payload: raw };
  }
  const gzBuf = zlib.gzipSync(raw, { level: 1 });
  if (gzBuf.byteLength < raw.byteLength * 0.85) {
    const gz = new Uint8Array(gzBuf.buffer, gzBuf.byteOffset, gzBuf.byteLength);
    tileWireGzipCache.set(raw, gz);
    return { frameType: 3, payload: gz };
  }
  tileWireGzipCache.set(raw, null);
  return { frameType: 1, payload: raw };
}

/**
 * Compresses an RBM3 3D chunk mesh binary for HTTP wire transport using native C gzip-1 (`zlib.gzipSync`),
 * cached in a `WeakMap` keyed by the cached raw `Uint8Array` (auto-GCs on LRU eviction).
 * Returns `frameType: 3` only when gzip saves >15% (`gz.byteLength < raw.byteLength * 0.85`);
 * otherwise falls back to `frameType: 1` with the raw buffer.
 */
export function compressChunk3DForWire(raw: Uint8Array): {
  readonly frameType: 1 | 3;
  readonly payload: Uint8Array;
} {
  if (chunk3DWireGzipCache.has(raw)) {
    const cached = chunk3DWireGzipCache.get(raw);
    return cached ? { frameType: 3, payload: cached } : { frameType: 1, payload: raw };
  }
  const gzBuf = zlib.gzipSync(raw, { level: 1 });
  if (gzBuf.byteLength < raw.byteLength * 0.85) {
    const gz = new Uint8Array(gzBuf.buffer, gzBuf.byteOffset, gzBuf.byteLength);
    chunk3DWireGzipCache.set(raw, gz);
    return { frameType: 3, payload: gz };
  }
  chunk3DWireGzipCache.set(raw, null);
  return { frameType: 1, payload: raw };
}

const WORKER_SCRIPT_URL = new URL("./world-tile-worker.js", import.meta.url);

export class TileRequestCancelledError extends Error {
  readonly code: "TILE_REQUEST_CANCELLED_STALE_GENERATION" | "TILE_REQUEST_ABORTED";
  constructor(
    code: "TILE_REQUEST_CANCELLED_STALE_GENERATION" | "TILE_REQUEST_ABORTED" = "TILE_REQUEST_CANCELLED_STALE_GENERATION",
  ) {
    super(code);
    this.name = "TileRequestCancelledError";
    this.code = code;
  }
}

export function getCpuThreadCount(): number {
  const raw = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, Number.isFinite(raw) ? Math.trunc(raw) : 1);
}

export function computeEffectiveMapRenderThreads(configured?: number): {
  readonly cpuThreads: number;
  readonly configuredThreads: number;
  readonly effectiveThreads: number;
} {
  const cpuThreads = getCpuThreadCount();
  const cfg =
    typeof configured === "number" && Number.isFinite(configured)
      ? Math.max(0, Math.trunc(configured))
      : 0;
  const autoDefault =
    cpuThreads <= 6
      ? Math.max(1, Math.floor(cpuThreads / 2))
      : Math.min(20, Math.max(4, cpuThreads - 4));
  const effectiveThreads = cfg > 0 ? Math.max(1, Math.min(cfg, cpuThreads)) : autoDefault;
  return { cpuThreads, configuredThreads: cfg, effectiveThreads };
}

export interface WorldTilePoolOptions {
  readonly homeDir: string;
  readonly configuredThreads?: number;
  readonly maxMemoryCacheBytes?: number;
  readonly maxChunk3DCacheBytes?: number;
}

export interface WorldTileRequest {
  readonly worldId: string;
  readonly bindingEpoch: number;
  readonly worldDir: string;
  readonly dimensionId: DimensionId;
  readonly dataVersion?: number;
  readonly mode: WorldMapRenderMode;
  readonly cutY?: number;
  readonly zoomLevel: WorldMapZoomLevel;
  readonly tileX: number;
  readonly tileZ: number;
  readonly includeTopTex: boolean;
  readonly packFingerprint: string;
  readonly vanillaCacheZipPath?: string;
  readonly customPackPaths: readonly string[];
  readonly deltaDigest: string;
  readonly uncommittedEntries?: readonly (readonly [string, string | null])[];
  /** Optional priority hint (smaller = higher priority, e.g. squared distance from viewport center). */
  readonly priority?: number;
  /** Optional monotonic viewport generation for offscreen cancellation (higher = newer). */
  readonly generation?: number;
  /** Optional scope key grouping generation cancellations (e.g. `${projectId}:${dimensionId}`). */
  readonly scopeKey?: string;
  /** Optional AbortSignal to cancel this request immediately if caller disconnects. */
  readonly signal?: AbortSignal;
}

export interface WorldTileResult {
  readonly binary: Uint8Array;
  readonly cacheHit: boolean;
  readonly cacheKey: string;
  readonly elapsedMs?: number;
  readonly synthesizedFromChildren?: boolean;
}

export interface WorldTopAtlasRequest {
  readonly packFingerprint: string;
  readonly vanillaCacheZipPath?: string;
  readonly customPackPaths: readonly string[];
}

export interface WorldTopAtlasResult {
  readonly binary: Uint8Array;
  readonly atlasKey: string;
  readonly cacheHit: boolean;
}

export interface WorldChunk3DRequest {
  readonly worldId: string;
  readonly bindingEpoch: number;
  readonly worldDir: string;
  readonly dimensionId: DimensionId;
  readonly dataVersion?: number;
  readonly chunkX: number;
  readonly chunkZ: number;
  readonly mode: "textured" | "semantic_clay";
  readonly hideFluids: boolean;
  readonly packFingerprint: string;
  readonly vanillaCacheZipPath?: string;
  readonly customPackPaths: readonly string[];
  readonly deltaDigest: string;
  readonly uncommittedEntries?: readonly (readonly [string, string | null])[];
  /** Optional priority hint (smaller = higher priority, e.g. squared distance from camera). */
  readonly priority?: number;
  /** Optional monotonic viewport generation for offscreen cancellation (higher = newer). */
  readonly generation?: number;
  /** Optional scope key grouping 3D chunk generation cancellations (e.g. `chunk3d:${projectId}:${dimensionId}`). */
  readonly scopeKey?: string;
  /** Optional AbortSignal to cancel this request immediately if caller disconnects. */
  readonly signal?: AbortSignal;
}

export interface WorldChunk3DResult {
  readonly binary: Uint8Array;
  readonly cacheHit: boolean;
  readonly cacheKey: string;
  readonly atlasKey: string;
  readonly elapsedMs?: number;
}

export interface LoadedDimensionPyramid {
  readonly pyramidKey: string;
  readonly diskPath: string;
  readonly meta: RegionPyramidFileMeta;
  readonly entries: Map<string, RegionPyramidEntry>;
  /** Short hash of all region `(rx,rz,mtimeMs,fileSize)` entries so tile RAM cache auto-invalidates on incremental refresh. */
  readonly versionStamp: string;
  /** `performance.now()` timestamp of last verified disk scan (`0` when invalidated). */
  verifiedAtMs: number;
  /** `globalRegionMtimeEpoch` observed at `verifiedAtMs`. */
  verifiedGlobalEpoch: number;
  /** Pool-local `pyramidInvalidationEpoch` observed at `verifiedAtMs`. */
  verifiedLocalEpoch: number;
}

export interface WorldTilePyramidStats {
  readonly cachedDimensions: number;
  readonly inFlightBuilds: number;
  readonly totalRegionsRendered: number;
  readonly totalDiskHits: number;
  readonly totalIncrementalRefreshes: number;
  readonly lastBuildRegionsRendered: number;
  readonly lastBuildLoadedFromDisk: boolean;
  readonly lastBuildElapsedMs: number;
}

interface DiskRegionInfo {
  readonly key: string;
  readonly rx: number;
  readonly rz: number;
  readonly mtimeMs: number;
  readonly fileSize: number;
}

interface SharedPaletteCacheEntry {
  readonly snapshot: CompactWorldMapPaletteSnapshot;
  readonly topAtlasBinary: Uint8Array;
  readonly atlasKey: string;
}

interface TileWaiter {
  readonly resolve: (value: Uint8Array) => void;
  readonly reject: (err: Error) => void;
  readonly cleanup: () => void;
}

interface WorkerSlot {
  readonly id: number;
  readonly worker: Worker;
  readonly cancelSab: SharedArrayBuffer;
  readonly cancelView: Int32Array;
  readonly sentPaletteFingerprints: Set<string>;
  readonly sentAtlas3DKeys: Set<string>;
  busy: boolean;
  retireAfterIdle: boolean;
  activeReqId: number | null;
}

interface ActiveOrQueuedTileJob {
  readonly kind: "tile";
  readonly reqId: number;
  readonly cacheKey: string;
  readonly tileCoordKey: string;
  readonly diskPath: string;
  readonly packFingerprint: string;
  readonly scopeKey: string;
  generation: number;
  priority: number;
  readonly payload: TileWorkerRenderRequest;
  readonly waiters: Set<TileWaiter>;
  runningSlot: WorkerSlot | null;
  settled: boolean;
}

interface ActiveOrQueuedChunk3DJob {
  readonly kind: "chunk_3d";
  readonly reqId: number;
  readonly cacheKey: string;
  readonly chunkCoordKey: string;
  readonly packFingerprint: string;
  readonly atlasCacheKey: string;
  readonly scopeKey: string;
  generation: number;
  priority: number;
  readonly payload: TileWorkerMeshChunk3DRequest;
  readonly waiters: Set<TileWaiter>;
  runningSlot: WorkerSlot | null;
  settled: boolean;
}

interface ActiveOrQueuedPyramidJob {
  readonly kind: "region_pyramid";
  readonly reqId: number;
  readonly packFingerprint: string;
  readonly rx: number;
  readonly rz: number;
  /** Larger `.mca` fileSize sorts first (LPT = Longest Processing Time first). */
  readonly fileSize: number;
  readonly payload: TileWorkerRegionPyramidRequest;
  readonly resolve: (entry: RegionPyramidEntry | null) => void;
  readonly reject: (err: Error) => void;
  runningSlot: WorkerSlot | null;
  settled: boolean;
}

type PoolWorkerJob =
  | ActiveOrQueuedTileJob
  | ActiveOrQueuedChunk3DJob
  | ActiveOrQueuedPyramidJob;

function filterUncommittedEntriesForChunkHalo(
  entries: readonly (readonly [string, string | null])[] | undefined,
  chunkX: number,
  chunkZ: number,
): (readonly [string, string | null])[] | undefined {
  if (!entries || entries.length === 0) return undefined;
  const minWX = chunkX * 16 - 1;
  const maxWX = chunkX * 16 + 16;
  const minWZ = chunkZ * 16 - 1;
  const maxWZ = chunkZ * 16 + 16;
  let filtered: (readonly [string, string | null])[] | undefined;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const k = entry[0];
    const c1 = k.indexOf(",");
    if (c1 <= 0) continue;
    const c2 = k.indexOf(",", c1 + 1);
    if (c2 <= c1 + 1) continue;
    const x = Number(k.slice(0, c1));
    if (x < minWX || x > maxWX) continue;
    const z = Number(k.slice(c2 + 1));
    if (z >= minWZ && z <= maxWZ) {
      if (!filtered) filtered = [];
      filtered.push(entry);
    }
  }
  return filtered;
}

function hasUncommittedDeltaInTileBounds(
  entries: readonly (readonly [string, string | null])[] | undefined,
  worldX0: number,
  worldZ0: number,
  tileSpan: number,
): boolean {
  if (!entries || entries.length === 0) return false;
  const worldX1 = worldX0 + tileSpan - 1;
  const worldZ1 = worldZ0 + tileSpan - 1;
  for (let i = 0; i < entries.length; i++) {
    const k = entries[i]![0];
    const c1 = k.indexOf(",");
    if (c1 <= 0) continue;
    const c2 = k.indexOf(",", c1 + 1);
    if (c2 <= c1 + 1) continue;
    const x = Number(k.slice(0, c1));
    if (x < worldX0 || x > worldX1) continue;
    const z = Number(k.slice(c2 + 1));
    if (z >= worldZ0 && z <= worldZ1) {
      return true;
    }
  }
  return false;
}

function isMatchingPyramidMeta(
  a: RegionPyramidFileMeta,
  b: RegionPyramidFileMeta,
): boolean {
  return (
    a.worldId === b.worldId &&
    a.dimensionId === b.dimensionId &&
    a.mode === b.mode &&
    a.cutY === b.cutY &&
    a.packFingerprint === b.packFingerprint
  );
}

function computePyramidVersionStamp(entries: ReadonlyMap<string, RegionPyramidEntry>): string {
  if (entries.size === 0) return "empty";
  const keys = [...entries.keys()].sort();
  const h = crypto.createHash("sha256");
  for (let i = 0; i < keys.length; i++) {
    const e = entries.get(keys[i]!)!;
    h.update(`${e.rx},${e.rz}:${Math.round(e.mtimeMs)}:${e.fileSize};`);
  }
  return h.digest("hex").slice(0, 16);
}

async function scanDiskRegionsAsync(regionDir: string): Promise<Map<string, DiskRegionInfo>> {
  const out = new Map<string, DiskRegionInfo>();
  let names: string[];
  try {
    names = await fs.promises.readdir(regionDir);
  } catch {
    return out;
  }
  const candidates: Array<{ readonly fileName: string; readonly rx: number; readonly rz: number }> = [];
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!;
    const m = MCA_FILE_RE.exec(name);
    if (!m) continue;
    const rx = Number(m[1]);
    const rz = Number(m[2]);
    if (!Number.isSafeInteger(rx) || !Number.isSafeInteger(rz)) continue;
    candidates.push({ fileName: name, rx, rz });
  }
  if (candidates.length === 0) return out;

  const results = await Promise.all(
    candidates.map(async (c) => {
      try {
        const st = await fs.promises.stat(path.join(regionDir, c.fileName));
        if (!st.isFile() || st.size < MCA_MIN_VALID_BYTES) return null;
        return {
          key: regionPyramidKey(c.rx, c.rz),
          rx: c.rx,
          rz: c.rz,
          mtimeMs: Math.round(st.mtimeMs),
          fileSize: st.size,
        } satisfies DiskRegionInfo;
      } catch {
        return null;
      }
    }),
  );
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r) out.set(r.key, r);
  }
  return out;
}

async function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return await promise;
  if (signal.aborted) {
    throw new TileRequestCancelledError("TILE_REQUEST_ABORTED");
  }
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new TileRequestCancelledError("TILE_REQUEST_ABORTED"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function floorDiv(n: number, d: number): number {
  return Math.floor(n / d);
}

function statTileRegionCached(
  filePath: string,
  rx: number,
  rz: number,
  nowMs: number,
): string | null {
  const cached = tileRegionMtimeCache.get(filePath);
  if (cached && nowMs < cached.expiresAtMs) {
    return cached.stamp;
  }
  let stamp: string | null = null;
  try {
    const st = fs.statSync(filePath);
    stamp = `${rx},${rz}:${Math.trunc(st.mtimeMs)}:${st.size}`;
  } catch {
    // Region absent
    stamp = null;
  }
  if (tileRegionMtimeCache.has(filePath)) {
    tileRegionMtimeCache.delete(filePath);
  } else if (tileRegionMtimeCache.size >= TILE_REGION_MTIME_CACHE_MAX_ENTRIES) {
    const oldestKey = tileRegionMtimeCache.keys().next().value;
    if (oldestKey !== undefined) {
      tileRegionMtimeCache.delete(oldestKey);
    }
  }
  tileRegionMtimeCache.set(filePath, {
    expiresAtMs: nowMs + TILE_REGION_MTIME_CACHE_TTL_MS,
    stamp,
  });
  return stamp;
}

/**
 * Computes a fast read-only region file mtime+size stamp covering all `.mca` files overlapping
 * the requested tile `(tileX, tileZ, zoomLevel)` so any disk change automatically invalidates cache.
 * Uses a 1,000ms per-file `statSync` cache (capped at 4096 entries) to avoid redundant syscalls across batch tiles.
 */
export function computeTileRegionMtimeStamp(
  worldDir: string,
  dimensionId: DimensionId,
  dataVersion: number | undefined,
  tileX: number,
  tileZ: number,
  zoomLevel: WorldMapZoomLevel,
): string {
  const { regionDir } = resolveDimensionSubdirs(path.resolve(worldDir), dimensionId, dataVersion);
  const blocksPerTile = WORLD_MAP_TILE_SIZE * zoomLevel;
  const minBlockX = tileX * blocksPerTile;
  const maxBlockX = minBlockX + blocksPerTile - 1;
  const minBlockZ = tileZ * blocksPerTile;
  const maxBlockZ = minBlockZ + blocksPerTile - 1;

  const minRx = floorDiv(minBlockX, 512);
  const maxRx = floorDiv(maxBlockX, 512);
  const minRz = floorDiv(minBlockZ, 512);
  const maxRz = floorDiv(maxBlockZ, 512);

  const nowMs = performance.now();
  const parts: string[] = [];
  for (let rz = minRz; rz <= maxRz; rz++) {
    for (let rx = minRx; rx <= maxRx; rx++) {
      const p = path.join(regionDir, `r.${rx}.${rz}.mca`);
      const stamp = statTileRegionCached(p, rx, rz, nowMs);
      if (stamp !== null) {
        parts.push(stamp);
      }
    }
  }
  if (parts.length === 0) return "empty";
  const raw = parts.join(";");
  return raw.length <= 96 ? raw : crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

/**
 * Computes a fast read-only region file mtime+size stamp covering the 1..4 `.mca` regions
 * touched by chunk `(cx, cz)` and its 4 cardinal neighbors `(cx±1, cz)` / `(cx, cz±1)`,
 * reusing the shared 1,000ms TTL cached per-file stat helper.
 */
export function computeChunkNeighborRegionMtimeStamp(
  worldDir: string,
  dimensionId: DimensionId,
  dataVersion: number | undefined,
  cx: number,
  cz: number,
): string {
  const resolvedDir = path.resolve(worldDir);
  let { regionDir } = resolveDimensionSubdirs(resolvedDir, dimensionId, dataVersion);
  if (!dataVersion && !fs.existsSync(regionDir)) {
    const migrated = resolveDimensionSubdirs(resolvedDir, dimensionId, 4780);
    if (fs.existsSync(migrated.regionDir)) {
      regionDir = migrated.regionDir;
    }
  }

  const coords: ReadonlyArray<readonly [number, number]> = [
    [cx, cz],
    [cx - 1, cz],
    [cx + 1, cz],
    [cx, cz - 1],
    [cx, cz + 1],
  ];
  const uniqueRegions = new Map<string, readonly [number, number]>();
  for (let i = 0; i < coords.length; i++) {
    const [qcx, qcz] = coords[i]!;
    const rx = floorDiv(qcx, 32);
    const rz = floorDiv(qcz, 32);
    const key = `${rx},${rz}`;
    if (!uniqueRegions.has(key)) {
      uniqueRegions.set(key, [rx, rz]);
    }
  }
  const sortedRegions = [...uniqueRegions.values()].sort((a, b) => a[1] - b[1] || a[0] - b[0]);

  const nowMs = performance.now();
  const parts: string[] = [];
  for (let i = 0; i < sortedRegions.length; i++) {
    const [rx, rz] = sortedRegions[i]!;
    const p = path.join(regionDir, `r.${rx}.${rz}.mca`);
    const stamp = statTileRegionCached(p, rx, rz, nowMs);
    if (stamp !== null) {
      parts.push(stamp);
    }
  }
  if (parts.length === 0) return "empty";
  const raw = parts.join(";");
  return raw.length <= 96 ? raw : crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

function sanitizePathSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 64);
  return cleaned || "world";
}

const STATIC_LEAVES_SET = new Set([
  "birch_leaves",
  "spruce_leaves",
  "cherry_leaves",
  "azalea_leaves",
  "flowering_azalea_leaves",
  "pale_oak_leaves",
]);

const GRASS_TINT_BLOCKS = new Set([
  "grass_block",
  "short_grass",
  "grass",
  "tall_grass",
  "fern",
  "large_fern",
  "sugar_cane",
  "bush",
  "potted_fern",
]);

const FOLIAGE_TINT_BLOCKS = new Set(["vine", "lily_pad"]);

const WATER_BLOCKS = new Set(["water", "flowing_water", "bubble_column"]);

const KNOWN_SEED_BLOCKS: readonly string[] = [
  "air",
  "cave_air",
  "void_air",
  "barrier",
  "light",
  "structure_void",
  "moving_piston",
  "grass_block",
  "short_grass",
  "grass",
  "tall_grass",
  "fern",
  "large_fern",
  "sugar_cane",
  "bush",
  "potted_fern",
  "vine",
  "lily_pad",
  "leaf_litter",
  "water",
  "flowing_water",
  "bubble_column",
  "water_cauldron",
  "oak_leaves",
  "jungle_leaves",
  "acacia_leaves",
  "dark_oak_leaves",
  "mangrove_leaves",
  "birch_leaves",
  "spruce_leaves",
  "cherry_leaves",
  "pale_oak_leaves",
  "azalea_leaves",
  "flowering_azalea_leaves",
  "stone",
  "cobblestone",
  "stone_bricks",
  "deepslate",
  "bedrock",
  "dirt",
  "coarse_dirt",
  "podzol",
  "mycelium",
  "mud",
  "clay",
  "sand",
  "red_sand",
  "sandstone",
  "gravel",
  "oak_planks",
  "spruce_planks",
  "birch_planks",
  "dark_oak_planks",
  "oak_log",
  "spruce_log",
  "birch_log",
  "lava",
  "flowing_lava",
  "netherrack",
  "crimson_nylium",
  "warped_nylium",
  "soul_sand",
  "soul_soil",
  "basalt",
  "blackstone",
  "obsidian",
  "end_stone",
  "snow",
  "snow_block",
  "ice",
  "packed_ice",
  "blue_ice",
  "glass",
  "glowstone",
  "sea_lantern",
  "shroomlight",
  "terracotta",
  "bricks",
  "seagrass",
  "tall_seagrass",
  "kelp",
  "kelp_plant",
  "sea_pickle",
];

function stripMcNs(ref: string): string {
  return ref.startsWith("minecraft:") ? ref.slice("minecraft:".length) : ref;
}

function encodeBlockKind(kind: WorldMapBlockKind): number {
  switch (kind) {
    case "solid":
      return 0;
    case "air":
      return 1;
    case "water":
      return 2;
    case "seagrass":
      return 3;
    case "glass":
      return 4;
    case "foliage":
      return 5;
  }
}

function isTintableShortBlock(shortId: string): boolean {
  if (WATER_BLOCKS.has(shortId) || shortId === "water_cauldron") return true;
  if (shortId === "leaf_litter") return true;
  if (GRASS_TINT_BLOCKS.has(shortId)) return true;
  if (FOLIAGE_TINT_BLOCKS.has(shortId)) return true;
  if (shortId.endsWith("_leaves") && !STATIC_LEAVES_SET.has(shortId)) return true;
  return false;
}

function extractCompactPaletteSnapshot(
  packFingerprint: string,
  stack: ResolvedResourceStack,
  palette: WorldMapPalette,
): CompactWorldMapPaletteSnapshot {
  const discoveredShorts = new Set<string>(KNOWN_SEED_BLOCKS);
  for (const key of stack.mergedFiles.keys()) {
    if (key.startsWith("assets/minecraft/blockstates/") && key.endsWith(".json")) {
      discoveredShorts.add(key.slice("assets/minecraft/blockstates/".length, -".json".length));
    } else if (key.startsWith("assets/minecraft/models/block/") && key.endsWith(".json")) {
      const name = key.slice("assets/minecraft/models/block/".length, -".json".length);
      if (!name.startsWith("cube") && !name.startsWith("template_") && !name.includes("/")) {
        discoveredShorts.add(name);
      }
    } else if (key.startsWith("assets/minecraft/textures/block/") && key.endsWith(".png")) {
      const name = key.slice("assets/minecraft/textures/block/".length, -".png".length);
      if (!name.includes("/")) {
        discoveredShorts.add(name);
      }
    }
  }
  for (const blockKey of Object.keys(palette.topAtlas.blockToLayer)) {
    discoveredShorts.add(stripMcNs(blockKey));
  }

  const biomeNames = WORLD_MAP_PALETTE_BIOME_LIST;
  const biomeCount = biomeNames.length;
  const biomeTintsRgb = new Uint8Array(biomeCount * 12);
  for (let bi = 0; bi < biomeCount; bi++) {
    const t = palette.resolveBiomeTints(biomeNames[bi]!);
    const off = bi * 12;
    biomeTintsRgb[off] = t.grass[0];
    biomeTintsRgb[off + 1] = t.grass[1];
    biomeTintsRgb[off + 2] = t.grass[2];
    biomeTintsRgb[off + 3] = t.foliage[0];
    biomeTintsRgb[off + 4] = t.foliage[1];
    biomeTintsRgb[off + 5] = t.foliage[2];
    biomeTintsRgb[off + 6] = t.water[0];
    biomeTintsRgb[off + 7] = t.water[1];
    biomeTintsRgb[off + 8] = t.water[2];
    biomeTintsRgb[off + 9] = t.dryFoliage[0];
    biomeTintsRgb[off + 10] = t.dryFoliage[1];
    biomeTintsRgb[off + 11] = t.dryFoliage[2];
  }

  const blockIds = [...discoveredShorts];
  const blockPacked = new Uint32Array(blockIds.length * 2);
  const tintedBlockIds: string[] = [];

  for (let i = 0; i < blockIds.length; i++) {
    const shortId = blockIds[i]!;
    const vis = palette.resolveVisual(shortId, "plains");
    blockPacked[i * 2] =
      ((vis.r & 0xff) | ((vis.g & 0xff) << 8) | ((vis.b & 0xff) << 16) | ((vis.a & 0xff) << 24)) >>> 0;
    blockPacked[i * 2 + 1] =
      ((vis.topTexIndex & 0xffff) |
        ((vis.emission & 0xf) << 16) |
        ((encodeBlockKind(vis.kind) & 0x7) << 20)) >>>
      0;
    if (isTintableShortBlock(shortId)) {
      tintedBlockIds.push(shortId);
    }
  }

  const tintedRgbByBiome = new Uint8Array(tintedBlockIds.length * biomeCount * 3);
  for (let ti = 0; ti < tintedBlockIds.length; ti++) {
    const shortId = tintedBlockIds[ti]!;
    for (let bi = 0; bi < biomeCount; bi++) {
      const vis = palette.resolveVisual(shortId, biomeNames[bi]!);
      const off = (ti * biomeCount + bi) * 3;
      tintedRgbByBiome[off] = vis.r;
      tintedRgbByBiome[off + 1] = vis.g;
      tintedRgbByBiome[off + 2] = vis.b;
    }
  }

  return {
    packFingerprint,
    biomeNames,
    biomeTintsRgb,
    blockIds,
    blockPacked,
    tintedBlockIds,
    tintedRgbByBiome,
  };
}

function buildResourceStackForPool(
  vanillaCacheZipPath: string | undefined,
  customPackPaths: readonly string[],
): ResolvedResourceStack {
  if (vanillaCacheZipPath) {
    return createResourceStack(vanillaCacheZipPath, customPackPaths);
  }
  const vanillaLayer: PackAssetLayer = { label: "procedural-fallback", files: new Map() };
  const customLayers = customPackPaths.map((p) => loadPackLayer(p));
  const mergedFiles = new Map<string, Uint8Array>();
  const overriddenPaths = new Set<string>();
  for (const pack of customLayers) {
    for (const [k, v] of pack.files.entries()) {
      mergedFiles.set(k, v);
      overriddenPaths.add(k);
    }
  }
  return { vanilla: vanillaLayer, customPacks: customLayers, mergedFiles, overriddenPaths };
}

export class WorldTileWorkerPool {
  private readonly homeDir: string;
  private readonly maxMemoryCacheBytes: number;
  private readonly maxChunk3DCacheBytes: number;
  private configuredThreads: number;
  private targetThreads: number;
  private readonly cpuThreads: number;
  private isShuttingDown = false;

  private nextWorkerId = 1;
  private nextReqId = 1;
  private readonly workers = new Map<number, WorkerSlot>();
  private readonly activeJobsByReqId = new Map<number, PoolWorkerJob>();
  private readonly queue: ActiveOrQueuedTileJob[] = [];
  private readonly chunk3DQueue: ActiveOrQueuedChunk3DJob[] = [];
  private readonly pyramidQueue: ActiveOrQueuedPyramidJob[] = [];
  private readonly inFlightJobsByKey = new Map<string, ActiveOrQueuedTileJob>();
  private readonly inFlightChunk3DByKey = new Map<string, ActiveOrQueuedChunk3DJob>();
  private preferChunk3DNext = false;

  // Bounded byte LRU in-memory tile cache
  private readonly memoryCache = new Map<string, Uint8Array>();
  private memoryCacheBytes = 0;

  // Bounded 128 MiB byte LRU in-memory RBM3 3D chunk mesh cache
  private readonly chunk3DCache = new Map<string, Uint8Array>();
  private chunk3DCacheBytes = 0;

  // Bounded RAM region pyramid cache (LRU max 4 dimensions) + singleflight deduplication
  private readonly pyramidCache = new Map<string, LoadedDimensionPyramid>();
  private readonly pyramidBuildInFlight = new Map<string, Promise<LoadedDimensionPyramid>>();
  private readonly pendingPyramidWritesByPath = new Map<string, Promise<void>>();
  private pyramidInvalidationEpoch = 0;
  private pyramidClearGeneration = 0;
  private pyramidRegionsRenderedTotal = 0;
  private pyramidDiskHitsTotal = 0;
  private pyramidIncrementalRefreshesTotal = 0;
  private lastPyramidBuildRegionsRendered = 0;
  private lastPyramidBuildLoadedFromDisk = false;
  private lastPyramidBuildElapsedMs = 0;

  // Main-thread shared palette snapshot + RBTA top-atlas cache by packFingerprint
  private readonly sharedPaletteCache = new Map<string, SharedPaletteCacheEntry>();

  // Main-thread persistent shared static 3D block atlas cache by `${packFingerprint}|${mode}` (LRU max 8)
  private readonly staticAtlas3DCache = new Map<string, BuiltStatic3DBlockAtlas>();

  // Tracked non-blocking disk cache writes so shutdown() drains cleanly without blocking streaming
  private readonly pendingDiskWrites = new Set<Promise<void>>();

  constructor(opts: WorldTilePoolOptions) {
    this.homeDir = path.resolve(opts.homeDir);
    this.maxMemoryCacheBytes = Math.max(
      1024 * 1024,
      Math.trunc(opts.maxMemoryCacheBytes ?? DEFAULT_MEMORY_CACHE_MAX_BYTES),
    );
    this.maxChunk3DCacheBytes = Math.max(
      1024 * 1024,
      Math.trunc(opts.maxChunk3DCacheBytes ?? DEFAULT_CHUNK_3D_CACHE_MAX_BYTES),
    );
    const computed = computeEffectiveMapRenderThreads(opts.configuredThreads);
    this.cpuThreads = computed.cpuThreads;
    this.configuredThreads = computed.configuredThreads;
    this.targetThreads = computed.effectiveThreads;
  }

  getThreadConfig(): {
    readonly cpuThreads: number;
    readonly configuredThreads: number;
    readonly effectiveThreads: number;
    readonly activeWorkers: number;
  } {
    return {
      cpuThreads: this.cpuThreads,
      configuredThreads: this.configuredThreads,
      effectiveThreads: this.targetThreads,
      activeWorkers: this.workers.size,
    };
  }

  getStats(): {
    readonly cpuThreads: number;
    readonly configuredThreads: number;
    readonly effectiveThreads: number;
    readonly activeWorkers: number;
    readonly queuedTasks: number;
    readonly inFlightCount: number;
    readonly memoryCacheBytes: number;
    readonly memoryCacheEntries: number;
    readonly chunk3DCacheBytes: number;
    readonly chunk3DCacheEntries: number;
  } {
    return {
      cpuThreads: this.cpuThreads,
      configuredThreads: this.configuredThreads,
      effectiveThreads: this.targetThreads,
      activeWorkers: this.workers.size,
      queuedTasks: this.queue.length + this.chunk3DQueue.length + this.pyramidQueue.length,
      inFlightCount:
        this.inFlightJobsByKey.size +
        this.inFlightChunk3DByKey.size +
        this.pyramidBuildInFlight.size,
      memoryCacheBytes: this.memoryCacheBytes,
      memoryCacheEntries: this.memoryCache.size,
      chunk3DCacheBytes: this.chunk3DCacheBytes,
      chunk3DCacheEntries: this.chunk3DCache.size,
    };
  }

  getPyramidStats(): WorldTilePyramidStats {
    return {
      cachedDimensions: this.pyramidCache.size,
      inFlightBuilds: this.pyramidBuildInFlight.size,
      totalRegionsRendered: this.pyramidRegionsRenderedTotal,
      totalDiskHits: this.pyramidDiskHitsTotal,
      totalIncrementalRefreshes: this.pyramidIncrementalRefreshesTotal,
      lastBuildRegionsRendered: this.lastPyramidBuildRegionsRendered,
      lastBuildLoadedFromDisk: this.lastPyramidBuildLoadedFromDisk,
      lastBuildElapsedMs: this.lastPyramidBuildElapsedMs,
    };
  }

  /**
   * Dynamically resizes worker pool when `mapRenderThreads` setting changes.
   * Excess idle workers terminate immediately; busy excess workers terminate right after finishing.
   */
  setConfiguredThreads(configured: number): {
    readonly cpuThreads: number;
    readonly configuredThreads: number;
    readonly effectiveThreads: number;
  } {
    const computed = computeEffectiveMapRenderThreads(configured);
    this.configuredThreads = computed.configuredThreads;
    this.targetThreads = computed.effectiveThreads;

    if (!this.isShuttingDown) {
      let excess = this.workers.size - this.targetThreads;
      if (excess > 0) {
        for (const slot of this.workers.values()) {
          if (excess <= 0) break;
          if (!slot.busy) {
            this.retireWorker(slot);
            excess--;
          }
        }
        for (const slot of this.workers.values()) {
          if (excess <= 0) break;
          if (slot.busy && !slot.retireAfterIdle) {
            slot.retireAfterIdle = true;
            excess--;
          }
        }
      } else {
        for (const slot of this.workers.values()) {
          slot.retireAfterIdle = false;
        }
        this.pumpQueue();
      }
    }

    return computed;
  }

  /**
   * Builds (once per `packFingerprint`) and caches the compact shared palette snapshot + RBTA top atlas
   * on the main thread so spawned workers NEVER repeat `unzipSync` or PNG decoding.
   */
  ensureSharedPalette(
    packFingerprint: string,
    vanillaCacheZipPath: string | undefined,
    customPackPaths: readonly string[],
  ): { readonly entry: SharedPaletteCacheEntry; readonly cacheHit: boolean } {
    const cached = this.sharedPaletteCache.get(packFingerprint);
    if (cached) {
      // LRU promote
      this.sharedPaletteCache.delete(packFingerprint);
      this.sharedPaletteCache.set(packFingerprint, cached);
      return { entry: cached, cacheHit: true };
    }

    const stack = buildResourceStackForPool(vanillaCacheZipPath, customPackPaths);
    const palette = buildWorldMapPalette(stack);
    const snapshot = extractCompactPaletteSnapshot(packFingerprint, stack, palette);
    const topAtlasBinary = palette.topAtlasBinary;
    const atlasKey = crypto.createHash("sha256").update(topAtlasBinary).digest("hex").slice(0, 16);

    while (this.sharedPaletteCache.size >= MAX_SHARED_PALETTE_CACHE_ENTRIES) {
      const oldest = this.sharedPaletteCache.keys().next().value;
      if (oldest === undefined) break;
      this.sharedPaletteCache.delete(oldest);
    }
    const entry: SharedPaletteCacheEntry = { snapshot, topAtlasBinary, atlasKey };
    this.sharedPaletteCache.set(packFingerprint, entry);
    return { entry, cacheHit: false };
  }

  /**
   * Builds (once per `${packFingerprint}|${mode}`) and caches the persistent shared static 3D block atlas
   * on the main thread (LRU max 8) so workers receive `SerializedStatic3DAtlasMeta` via `set_atlas_3d`
   * without ever repeating PNG atlas packing.
   */
  ensureStatic3DAtlas(
    packFingerprint: string,
    mode: "textured" | "semantic_clay",
    vanillaCacheZipPath: string | undefined,
    customPackPaths: readonly string[],
  ): {
    readonly atlas: BuiltStatic3DBlockAtlas;
    readonly cacheHit: boolean;
    readonly cacheKey: string;
  } {
    const cacheKey = `${packFingerprint}|${mode}`;
    const cached = this.staticAtlas3DCache.get(cacheKey);
    if (cached) {
      this.staticAtlas3DCache.delete(cacheKey);
      this.staticAtlas3DCache.set(cacheKey, cached);
      return { atlas: cached, cacheHit: true, cacheKey };
    }

    const stack: ResolvedResourceStack =
      mode === "semantic_clay"
        ? {
            vanilla: { label: "semantic-clay-only", files: new Map() },
            customPacks: [],
            mergedFiles: new Map(),
            overriddenPaths: new Set(),
          }
        : buildResourceStackForPool(vanillaCacheZipPath, customPackPaths);

    const atlas = buildStatic3DBlockAtlas(stack, mode);
    while (this.staticAtlas3DCache.size >= MAX_STATIC_ATLAS_3D_CACHE_ENTRIES) {
      const oldest = this.staticAtlas3DCache.keys().next().value;
      if (oldest === undefined) break;
      this.staticAtlas3DCache.delete(oldest);
    }
    this.staticAtlas3DCache.set(cacheKey, atlas);
    return { atlas, cacheHit: false, cacheKey };
  }

  /**
   * Cancels BOTH queued AND currently-running worker tile jobs belonging to older viewport generations
   * (`job.scopeKey === scopeKey && job.generation < minGeneration`) using `<10ms` SAB atomic preemption.
   * When `retainTileCoordKeys` contains `job.tileCoordKey`, preserves the job and promotes its generation
   * to `Math.max(job.generation, minGeneration)` instead of cancelling it.
   */
  cancelOlderGenerations(
    scopeKey: string,
    minGeneration: number,
    retainTileCoordKeys?: ReadonlySet<string>,
  ): number {
    let cancelled = 0;
    let promotedQueued = false;

    // 1. Reject & remove stale queued jobs (promoting retained same-zoom tiles instead of cancelling)
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const job = this.queue[i]!;
      if (job.scopeKey === scopeKey && job.generation < minGeneration) {
        if (retainTileCoordKeys?.has(job.tileCoordKey)) {
          job.generation = Math.max(job.generation, minGeneration);
          promotedQueued = true;
          continue;
        }
        this.queue.splice(i, 1);
        this.cancelJobInternal(job, new TileRequestCancelledError("TILE_REQUEST_CANCELLED_STALE_GENERATION"));
        cancelled++;
      }
    }
    if (promotedQueued && this.queue.length > 1) {
      this.queue.sort((a, b) =>
        a.generation !== b.generation ? b.generation - a.generation : a.priority - b.priority,
      );
    }

    // 2. Atomically preempt stale running jobs on active worker slots (promoting retained tiles; never cancels region_pyramid builds!)
    for (const slot of this.workers.values()) {
      if (slot.activeReqId === null) continue;
      const job = this.activeJobsByReqId.get(slot.activeReqId);
      if (job && job.kind === "tile" && job.scopeKey === scopeKey && job.generation < minGeneration) {
        if (retainTileCoordKeys?.has(job.tileCoordKey)) {
          job.generation = Math.max(job.generation, minGeneration);
          continue;
        }
        Atomics.store(slot.cancelView, 0, job.reqId);
        this.activeJobsByReqId.delete(job.reqId);
        this.cancelJobInternal(job, new TileRequestCancelledError("TILE_REQUEST_CANCELLED_STALE_GENERATION"));
        cancelled++;
      }
    }

    return cancelled;
  }

  /**
   * Cancels BOTH queued AND currently-running 3D chunk meshing jobs belonging to older viewport generations
   * (`job.scopeKey === scopeKey && job.generation < minGeneration`) using `<10ms` SAB atomic preemption.
   * When `retainChunkCoordKeys` contains `job.chunkCoordKey` (`"${cx},${cz}"`), preserves the job and promotes
   * its generation instead of cancelling it. NEVER interferes with 2D tile or region pyramid jobs.
   */
  cancelOlderChunk3DGenerations(
    scopeKey: string,
    minGeneration: number,
    retainChunkCoordKeys?: ReadonlySet<string>,
  ): number {
    let cancelled = 0;
    let promotedQueued = false;

    for (let i = this.chunk3DQueue.length - 1; i >= 0; i--) {
      const job = this.chunk3DQueue[i]!;
      if (job.scopeKey === scopeKey && job.generation < minGeneration) {
        if (retainChunkCoordKeys?.has(job.chunkCoordKey)) {
          job.generation = Math.max(job.generation, minGeneration);
          promotedQueued = true;
          continue;
        }
        this.chunk3DQueue.splice(i, 1);
        this.cancelChunk3DJobInternal(
          job,
          new TileRequestCancelledError("TILE_REQUEST_CANCELLED_STALE_GENERATION"),
        );
        cancelled++;
      }
    }
    if (promotedQueued && this.chunk3DQueue.length > 1) {
      this.chunk3DQueue.sort((a, b) =>
        a.generation !== b.generation ? b.generation - a.generation : a.priority - b.priority,
      );
    }

    for (const slot of this.workers.values()) {
      if (slot.activeReqId === null) continue;
      const job = this.activeJobsByReqId.get(slot.activeReqId);
      if (
        job &&
        job.kind === "chunk_3d" &&
        job.scopeKey === scopeKey &&
        job.generation < minGeneration
      ) {
        if (retainChunkCoordKeys?.has(job.chunkCoordKey)) {
          job.generation = Math.max(job.generation, minGeneration);
          continue;
        }
        Atomics.store(slot.cancelView, 0, job.reqId);
        this.activeJobsByReqId.delete(job.reqId);
        this.cancelChunk3DJobInternal(
          job,
          new TileRequestCancelledError("TILE_REQUEST_CANCELLED_STALE_GENERATION"),
        );
        cancelled++;
      }
    }

    return cancelled;
  }

  /** Fast gzip-1 wire compression cached by raw tile buffer identity (`WeakMap`, auto-GC on LRU eviction). */
  compressTileForWire(raw: Uint8Array): {
    readonly frameType: 1 | 3;
    readonly payload: Uint8Array;
  } {
    return compressTileForWire(raw);
  }

  /** Fast gzip-1 wire compression cached by raw RBM3 chunk mesh buffer identity (`WeakMap`, auto-GC on LRU eviction). */
  compressChunk3DForWire(raw: Uint8Array): {
    readonly frameType: 1 | 3;
    readonly payload: Uint8Array;
  } {
    return compressChunk3DForWire(raw);
  }

  /**
   * Forces immediate `.mca` mtime/size rescan on cached dimension pyramids (retaining unchanged
   * per-region entries in RAM so edited `.mca` files trigger single-region incremental refresh).
   */
  invalidateRegionPyramids(): void {
    this.pyramidInvalidationEpoch++;
    for (const pyr of this.pyramidCache.values()) {
      pyr.verifiedAtMs = 0;
    }
    invalidateTileRegionMtimeCache();
  }

  /** Alias for `invalidateRegionPyramids()`. */
  invalidateDimensionPyramids(): void {
    this.invalidateRegionPyramids();
  }

  /** Clears in-memory LRU tile, 3D chunk, shared palette, static 3D atlas, top-atlas, dimension pyramid, and 1s region mtime caches. */
  clearMemoryCaches(): void {
    this.memoryCache.clear();
    this.memoryCacheBytes = 0;
    this.chunk3DCache.clear();
    this.chunk3DCacheBytes = 0;
    this.sharedPaletteCache.clear();
    this.staticAtlas3DCache.clear();
    this.pyramidClearGeneration++;
    this.pyramidCache.clear();
    this.pyramidBuildInFlight.clear();
    this.invalidateRegionPyramids();
    for (const slot of this.workers.values()) {
      slot.sentPaletteFingerprints.clear();
      slot.sentAtlas3DKeys.clear();
    }
  }

  private allocReqId(): number {
    const id = this.nextReqId;
    this.nextReqId = id >= 0x7ffffff0 ? 1 : id + 1;
    return id;
  }

  private cancelJobInternal(job: ActiveOrQueuedTileJob, err: Error): void {
    if (job.settled) return;
    job.settled = true;
    if (this.inFlightJobsByKey.get(job.cacheKey) === job) {
      this.inFlightJobsByKey.delete(job.cacheKey);
    }
    const waiters = [...job.waiters];
    job.waiters.clear();
    for (const w of waiters) {
      w.cleanup();
      w.reject(err);
    }
  }

  private detachWaiter(job: ActiveOrQueuedTileJob, waiter: TileWaiter, err: Error): void {
    if (!job.waiters.delete(waiter)) return;
    waiter.cleanup();
    waiter.reject(err);

    // Only preempt the underlying queued/running worker job when ZERO active callers remain
    if (job.waiters.size === 0 && !job.settled) {
      job.settled = true;
      if (this.inFlightJobsByKey.get(job.cacheKey) === job) {
        this.inFlightJobsByKey.delete(job.cacheKey);
      }
      const qIdx = this.queue.indexOf(job);
      if (qIdx >= 0) {
        this.queue.splice(qIdx, 1);
      } else if (job.runningSlot && job.runningSlot.activeReqId === job.reqId) {
        Atomics.store(job.runningSlot.cancelView, 0, job.reqId);
        this.activeJobsByReqId.delete(job.reqId);
      }
    }
  }

  private cancelChunk3DJobInternal(job: ActiveOrQueuedChunk3DJob, err: Error): void {
    if (job.settled) return;
    job.settled = true;
    if (this.inFlightChunk3DByKey.get(job.cacheKey) === job) {
      this.inFlightChunk3DByKey.delete(job.cacheKey);
    }
    const waiters = [...job.waiters];
    job.waiters.clear();
    for (const w of waiters) {
      w.cleanup();
      w.reject(err);
    }
  }

  private detachChunk3DWaiter(job: ActiveOrQueuedChunk3DJob, waiter: TileWaiter, err: Error): void {
    if (!job.waiters.delete(waiter)) return;
    waiter.cleanup();
    waiter.reject(err);

    if (job.waiters.size === 0 && !job.settled) {
      job.settled = true;
      if (this.inFlightChunk3DByKey.get(job.cacheKey) === job) {
        this.inFlightChunk3DByKey.delete(job.cacheKey);
      }
      const qIdx = this.chunk3DQueue.indexOf(job);
      if (qIdx >= 0) {
        this.chunk3DQueue.splice(qIdx, 1);
      } else if (job.runningSlot && job.runningSlot.activeReqId === job.reqId) {
        Atomics.store(job.runningSlot.cancelView, 0, job.reqId);
        this.activeJobsByReqId.delete(job.reqId);
      }
    }
  }

  private buildChunk3DCacheKey(
    req: WorldChunk3DRequest,
    neighborRegionMtimeStamp: string,
  ): string {
    return [
      req.worldId,
      String(req.bindingEpoch),
      req.dimensionId,
      req.mode,
      req.hideFluids ? "1" : "0",
      `${req.chunkX},${req.chunkZ}`,
      req.packFingerprint,
      req.deltaDigest,
      neighborRegionMtimeStamp,
    ].join("|");
  }

  private chunk3DMemoryGet(cacheKey: string): Uint8Array | undefined {
    const hit = this.chunk3DCache.get(cacheKey);
    if (!hit) return undefined;
    this.chunk3DCache.delete(cacheKey);
    this.chunk3DCache.set(cacheKey, hit);
    return hit;
  }

  private chunk3DMemorySet(cacheKey: string, bytes: Uint8Array): void {
    if (bytes.byteLength > this.maxChunk3DCacheBytes) return;
    const prev = this.chunk3DCache.get(cacheKey);
    if (prev) {
      this.chunk3DCacheBytes -= prev.byteLength;
      this.chunk3DCache.delete(cacheKey);
    }
    this.chunk3DCache.set(cacheKey, bytes);
    this.chunk3DCacheBytes += bytes.byteLength;
    while (this.chunk3DCacheBytes > this.maxChunk3DCacheBytes && this.chunk3DCache.size > 0) {
      const oldestKey = this.chunk3DCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestVal = this.chunk3DCache.get(oldestKey)!;
      this.chunk3DCache.delete(oldestKey);
      this.chunk3DCacheBytes -= oldestVal.byteLength;
    }
  }

  private buildTileCacheKey(
    req: WorldTileRequest,
    zoomLevel: WorldMapZoomLevel,
    tileX: number,
    tileZ: number,
    regionMtimeStamp: string,
    includeTopTex: boolean,
  ): string {
    const cutYKey = req.mode === "slice_y" ? String(req.cutY ?? 64) : "na";
    return [
      req.worldId,
      String(req.bindingEpoch),
      req.dimensionId,
      req.mode,
      cutYKey,
      String(zoomLevel),
      `${tileX},${tileZ}`,
      req.packFingerprint,
      req.deltaDigest,
      regionMtimeStamp,
      includeTopTex ? "tex1" : "tex0",
    ].join("|");
  }

  private getDiskCachePath(worldId: string, fullCacheKey: string): string {
    const hash = crypto.createHash("sha256").update(fullCacheKey).digest("hex");
    const safeWorld = sanitizePathSegment(worldId);
    return path.join(this.homeDir, "tile_cache", safeWorld, hash.slice(0, 2), `${hash}.rbt2`);
  }

  private buildPyramidCacheKey(req: WorldTileRequest): {
    readonly pyrKey: string;
    readonly diskPath: string;
    readonly cutYNorm: number | undefined;
  } {
    const cutYNorm = req.mode === "slice_y" ? (req.cutY ?? 64) : undefined;
    const cutYKey = req.mode === "slice_y" ? String(cutYNorm) : "na";
    const pyrKey = [
      req.worldId,
      String(req.bindingEpoch),
      req.dimensionId,
      req.mode,
      cutYKey,
      req.packFingerprint,
    ].join("|");
    const safeWorld = sanitizePathSegment(req.worldId);
    const pyrHash = crypto.createHash("sha256").update(pyrKey).digest("hex").slice(0, 16);
    const diskPath = path.join(this.homeDir, "tile_cache", safeWorld, `pyramid_${pyrHash}.rbpy`);
    return { pyrKey, diskPath, cutYNorm };
  }

  private setPyramidCache(pyrKey: string, loaded: LoadedDimensionPyramid): void {
    if (this.pyramidCache.has(pyrKey)) {
      this.pyramidCache.delete(pyrKey);
    }
    while (this.pyramidCache.size >= MAX_PYRAMID_CACHE_ENTRIES) {
      const oldestKey = this.pyramidCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.pyramidCache.delete(oldestKey);
    }
    this.pyramidCache.set(pyrKey, loaded);
  }

  private writePyramidDiskCacheBestEffort(
    diskPath: string,
    meta: RegionPyramidFileMeta,
    entriesSnapshot: readonly RegionPyramidEntry[],
  ): void {
    if (this.isShuttingDown) return;
    const prevWrite = this.pendingPyramidWritesByPath.get(diskPath) ?? Promise.resolve();
    const tmp = `${diskPath}.tmp_${process.pid}_${crypto.randomBytes(3).toString("hex")}`;
    const task = prevWrite
      .catch(() => {})
      .then(async () => {
        try {
          // Yield one macrotask so waiting zoom=4/8/16 tile callers assemble & stream frames immediately!
          await new Promise<void>((resolve) => setImmediate(resolve));
          const bytes = encodeRegionPyramidFile(meta, entriesSnapshot);
          await fs.promises.mkdir(path.dirname(diskPath), { recursive: true });
          await fs.promises.writeFile(tmp, bytes);
          let renamed = false;
          for (let attempt = 0; attempt < 4; attempt++) {
            try {
              await fs.promises.rename(tmp, diskPath);
              renamed = true;
              break;
            } catch (err) {
              const code = (err as NodeJS.ErrnoException)?.code;
              if ((code === "EPERM" || code === "EACCES" || code === "EBUSY") && attempt < 3) {
                await new Promise((r) => setTimeout(r, 15 * (attempt + 1)));
                continue;
              }
              break;
            }
          }
          if (!renamed) {
            await fs.promises.rm(tmp, { force: true }).catch(() => {});
          }
        } catch {
          await fs.promises.rm(tmp, { force: true }).catch(() => {});
        }
      });

    this.pendingPyramidWritesByPath.set(diskPath, task);
    this.pendingDiskWrites.add(task);
    void task.finally(() => {
      this.pendingDiskWrites.delete(task);
      if (this.pendingPyramidWritesByPath.get(diskPath) === task) {
        this.pendingPyramidWritesByPath.delete(diskPath);
      }
    });
  }

  private enqueueRegionPyramidJob(opts: {
    readonly worldDir: string;
    readonly dimensionId: DimensionId;
    readonly dataVersion?: number;
    readonly rx: number;
    readonly rz: number;
    readonly mode: WorldMapRenderMode;
    readonly cutY?: number;
    readonly packFingerprint: string;
    readonly vanillaCacheZipPath?: string;
    readonly customPackPaths: readonly string[];
    readonly fileSize: number;
  }): Promise<RegionPyramidEntry | null> {
    if (this.isShuttingDown) {
      return Promise.reject(new Error("TILE_POOL_SHUTDOWN"));
    }
    const reqId = this.allocReqId();
    const payload: TileWorkerRegionPyramidRequest = {
      type: "render_region_pyramid",
      reqId,
      worldDir: opts.worldDir,
      dimensionId: opts.dimensionId,
      dataVersion: opts.dataVersion,
      rx: opts.rx,
      rz: opts.rz,
      mode: opts.mode,
      cutY: opts.cutY,
      packFingerprint: opts.packFingerprint,
      vanillaCacheZipPath: opts.vanillaCacheZipPath,
      customPackPaths: [...opts.customPackPaths],
    };
    return new Promise<RegionPyramidEntry | null>((resolve, reject) => {
      const job: ActiveOrQueuedPyramidJob = {
        kind: "region_pyramid",
        reqId,
        packFingerprint: opts.packFingerprint,
        rx: opts.rx,
        rz: opts.rz,
        fileSize: opts.fileSize,
        payload,
        resolve,
        reject,
        runningSlot: null,
        settled: false,
      };
      // Maintain LPT ordering (largest fileSize first) even if two dimension builds overlap
      if (
        this.pyramidQueue.length === 0 ||
        this.pyramidQueue[this.pyramidQueue.length - 1]!.fileSize >= job.fileSize
      ) {
        this.pyramidQueue.push(job);
      } else {
        let insertAt = this.pyramidQueue.length;
        for (let i = 0; i < this.pyramidQueue.length; i++) {
          if (job.fileSize > this.pyramidQueue[i]!.fileSize) {
            insertAt = i;
            break;
          }
        }
        this.pyramidQueue.splice(insertAt, 0, job);
      }
    });
  }

  /**
   * Loads or incrementally builds the single-.mca `128x128` (`zoom=4`) dimension region pyramid
   * backed by `<homeDir>/tile_cache/<safeWorldId>/pyramid_<hash>.rbpy` and a bounded 4-entry RAM LRU.
   * Never aborts on a single caller's tile `AbortSignal` (only on `isShuttingDown`) so cold builds
   * finish cleanly and persist to disk even if the user pans mid-build.
   */
  async ensureDimensionPyramid(req: WorldTileRequest): Promise<LoadedDimensionPyramid> {
    if (this.isShuttingDown) {
      throw new Error("TILE_POOL_SHUTDOWN");
    }

    const { pyrKey, diskPath, cutYNorm } = this.buildPyramidCacheKey(req);
    const existingRam = this.pyramidCache.get(pyrKey);
    const nowMs = performance.now();
    if (
      existingRam &&
      existingRam.verifiedAtMs > 0 &&
      existingRam.verifiedGlobalEpoch === globalRegionMtimeEpoch &&
      existingRam.verifiedLocalEpoch === this.pyramidInvalidationEpoch &&
      nowMs - existingRam.verifiedAtMs < PYRAMID_RESCAN_THROTTLE_MS
    ) {
      // O(1) LRU promote
      this.pyramidCache.delete(pyrKey);
      this.pyramidCache.set(pyrKey, existingRam);
      return existingRam;
    }

    const existingBuild = this.pyramidBuildInFlight.get(pyrKey);
    if (existingBuild) {
      return await existingBuild;
    }

    const buildPromise = this.buildOrRefreshDimensionPyramid(
      req,
      pyrKey,
      diskPath,
      cutYNorm,
      existingRam,
    );
    this.pyramidBuildInFlight.set(pyrKey, buildPromise);
    // Prevent UnhandledPromiseRejection if all callers abort via AbortSignal before build settles
    void buildPromise.catch(() => {});
    try {
      return await buildPromise;
    } finally {
      if (this.pyramidBuildInFlight.get(pyrKey) === buildPromise) {
        this.pyramidBuildInFlight.delete(pyrKey);
      }
    }
  }

  private async buildOrRefreshDimensionPyramid(
    req: WorldTileRequest,
    pyrKey: string,
    diskPath: string,
    cutYNorm: number | undefined,
    existingRam: LoadedDimensionPyramid | undefined,
  ): Promise<LoadedDimensionPyramid> {
    const t0 = performance.now();
    const scanStartGlobalEpoch = globalRegionMtimeEpoch;
    const scanStartLocalEpoch = this.pyramidInvalidationEpoch;
    const clearGenAtStart = this.pyramidClearGeneration;

    const resolvedWorldDir = path.resolve(req.worldDir);
    const { regionDir } = resolveDimensionSubdirs(
      resolvedWorldDir,
      req.dimensionId,
      req.dataVersion,
    );

    // Overlap async `.mca` directory stat scan with async `.rbpy` read when cold in RAM
    const diskRegionsPromise = scanDiskRegionsAsync(regionDir);
    const diskRbpyPromise: Promise<Uint8Array | null> = existingRam
      ? Promise.resolve(null)
      : fs.promises
          .readFile(diskPath)
          .then((buf) => new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
          .catch(() => null);

    const [diskRegions, diskRbpyBytes] = await Promise.all([
      diskRegionsPromise,
      diskRbpyPromise,
    ]);
    if (this.isShuttingDown) {
      throw new Error("TILE_POOL_SHUTDOWN");
    }

    const meta: RegionPyramidFileMeta = {
      worldId: req.worldId,
      dimensionId: req.dimensionId,
      mode: req.mode,
      ...(cutYNorm !== undefined ? { cutY: cutYNorm } : {}),
      packFingerprint: req.packFingerprint,
    };

    let entries: Map<string, RegionPyramidEntry>;
    let loadedFromDisk = false;
    if (existingRam) {
      entries = new Map(existingRam.entries);
    } else {
      entries = new Map<string, RegionPyramidEntry>();
      if (diskRbpyBytes) {
        const decoded = decodeRegionPyramidFile(diskRbpyBytes);
        if (decoded && isMatchingPyramidMeta(decoded.meta, meta)) {
          entries = decoded.entries;
          loadedFromDisk = true;
        }
      }
    }

    let removedCount = 0;
    for (const key of [...entries.keys()]) {
      if (!diskRegions.has(key)) {
        entries.delete(key);
        removedCount++;
      }
    }

    const staleOrMissing: DiskRegionInfo[] = [];
    for (const [key, disk] of diskRegions) {
      const prev = entries.get(key);
      if (
        !prev ||
        Math.round(prev.mtimeMs) !== disk.mtimeMs ||
        prev.fileSize !== disk.fileSize
      ) {
        staleOrMissing.push(disk);
      }
    }

    const hadPriorEntries = entries.size > 0;
    let renderedCount = 0;

    if (staleOrMissing.length > 0) {
      // Ensure shared palette ONCE before 20-core LPT parallel fan-out
      this.ensureSharedPalette(
        req.packFingerprint,
        req.vanillaCacheZipPath,
        req.customPackPaths,
      );
      if (this.isShuttingDown) {
        throw new Error("TILE_POOL_SHUTDOWN");
      }

      // LPT (Longest Processing Time first): biggest `.mca` regions start at t=0
      staleOrMissing.sort((a, b) => b.fileSize - a.fileSize || a.rx - b.rx || a.rz - b.rz);

      const jobPromises = staleOrMissing.map((disk) =>
        this.enqueueRegionPyramidJob({
          worldDir: resolvedWorldDir,
          dimensionId: req.dimensionId,
          dataVersion: req.dataVersion,
          rx: disk.rx,
          rz: disk.rz,
          mode: req.mode,
          cutY: cutYNorm,
          packFingerprint: req.packFingerprint,
          vanillaCacheZipPath: req.vanillaCacheZipPath,
          customPackPaths: req.customPackPaths,
          fileSize: disk.fileSize,
        }).then((entry) => ({ disk, entry })),
      );
      this.pumpQueue();

      const settled = await Promise.allSettled(jobPromises);
      if (this.isShuttingDown) {
        throw new Error("TILE_POOL_SHUTDOWN");
      }

      let failedCount = 0;
      let firstError: unknown = null;
      for (let i = 0; i < settled.length; i++) {
        const outcome = settled[i]!;
        if (outcome.status === "fulfilled") {
          const { disk, entry } = outcome.value;
          if (entry) {
            entries.set(disk.key, entry);
            renderedCount++;
          } else {
            entries.delete(disk.key);
          }
        } else {
          failedCount++;
          if (firstError === null) firstError = outcome.reason;
        }
      }
      if (failedCount === staleOrMissing.length && firstError !== null) {
        throw firstError instanceof Error ? firstError : new Error(String(firstError));
      }

      this.pyramidRegionsRenderedTotal += renderedCount;
      if (hadPriorEntries && renderedCount > 0) {
        this.pyramidIncrementalRefreshesTotal++;
      }
    } else if (loadedFromDisk) {
      this.pyramidDiskHitsTotal++;
    }

    const shouldPersist =
      renderedCount > 0 ||
      removedCount > 0 ||
      (!loadedFromDisk && !existingRam && entries.size > 0 && !fs.existsSync(diskPath));
    if (shouldPersist && !this.isShuttingDown) {
      this.writePyramidDiskCacheBestEffort(diskPath, meta, [...entries.values()]);
    }

    const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
    this.lastPyramidBuildRegionsRendered = renderedCount;
    this.lastPyramidBuildLoadedFromDisk = loadedFromDisk;
    this.lastPyramidBuildElapsedMs = elapsedMs;

    const invalidatedDuringBuild =
      globalRegionMtimeEpoch !== scanStartGlobalEpoch ||
      this.pyramidInvalidationEpoch !== scanStartLocalEpoch;

    const loaded: LoadedDimensionPyramid = {
      pyramidKey: pyrKey,
      diskPath,
      meta,
      entries,
      versionStamp: computePyramidVersionStamp(entries),
      verifiedAtMs: invalidatedDuringBuild ? 0 : performance.now(),
      verifiedGlobalEpoch: scanStartGlobalEpoch,
      verifiedLocalEpoch: scanStartLocalEpoch,
    };

    if (!this.isShuttingDown && this.pyramidClearGeneration === clearGenAtStart) {
      this.setPyramidCache(pyrKey, loaded);
    }

    return loaded;
  }

  private memoryGet(cacheKey: string): Uint8Array | undefined {
    const hit = this.memoryCache.get(cacheKey);
    if (!hit) return undefined;
    // O(1) LRU promotion
    this.memoryCache.delete(cacheKey);
    this.memoryCache.set(cacheKey, hit);
    return hit;
  }

  private memorySet(cacheKey: string, bytes: Uint8Array): void {
    if (bytes.byteLength > this.maxMemoryCacheBytes) return;
    const prev = this.memoryCache.get(cacheKey);
    if (prev) {
      this.memoryCacheBytes -= prev.byteLength;
      this.memoryCache.delete(cacheKey);
    }
    this.memoryCache.set(cacheKey, bytes);
    this.memoryCacheBytes += bytes.byteLength;
    while (this.memoryCacheBytes > this.maxMemoryCacheBytes && this.memoryCache.size > 0) {
      const oldestKey = this.memoryCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestVal = this.memoryCache.get(oldestKey)!;
      this.memoryCache.delete(oldestKey);
      this.memoryCacheBytes -= oldestVal.byteLength;
    }
  }

  private readDiskCacheBestEffort(diskPath: string): Uint8Array | undefined {
    try {
      if (fs.existsSync(diskPath)) {
        const diskBytes = new Uint8Array(fs.readFileSync(diskPath));
        if (diskBytes.byteLength >= 32) {
          return diskBytes;
        }
      }
    } catch {
      // Non-fatal disk cache read error
    }
    return undefined;
  }

  private writeDiskCacheBestEffort(diskPath: string, bytes: Uint8Array): void {
    if (this.isShuttingDown) return;
    const tmp = `${diskPath}.tmp_${process.pid}_${crypto.randomBytes(3).toString("hex")}`;
    const task = (async () => {
      try {
        await fs.promises.mkdir(path.dirname(diskPath), { recursive: true });
        await fs.promises.writeFile(tmp, bytes);
        try {
          await fs.promises.rename(tmp, diskPath);
        } catch {
          await fs.promises.rm(tmp, { force: true }).catch(() => {});
        }
      } catch {
        await fs.promises.rm(tmp, { force: true }).catch(() => {});
      }
    })();
    this.pendingDiskWrites.add(task);
    void task.finally(() => {
      this.pendingDiskWrites.delete(task);
    });
  }

  /**
   * Probes RAM LRU & disk cache for a cached child tile (accepting either `tex1` or `tex0` variants,
   * since parent synthesis ignores `topTexMeta`).
   */
  private findCachedTileBytes(
    req: WorldTileRequest,
    zoomLevel: WorldMapZoomLevel,
    tileX: number,
    tileZ: number,
  ): Uint8Array | undefined {
    const childMtime = computeTileRegionMtimeStamp(
      req.worldDir,
      req.dimensionId,
      req.dataVersion,
      tileX,
      tileZ,
      zoomLevel,
    );
    const texOrder: readonly boolean[] = zoomLevel === 1 ? [true, false] : [false, true];
    for (const includeTopTex of texOrder) {
      const key = this.buildTileCacheKey(req, zoomLevel, tileX, tileZ, childMtime, includeTopTex);
      const ram = this.memoryGet(key);
      if (ram) return ram;
      const disk = this.readDiskCacheBestEffort(this.getDiskCachePath(req.worldId, key));
      if (disk) {
        this.memorySet(key, disk);
        return disk;
      }
    }
    return undefined;
  }

  /**
   * Attempts `<3ms` 2x2 pyramid parent synthesis for `zoom = 2 | 4 | 8 | 16` when ALL 4 child tiles
   * at `zoom / 2` are already cached in RAM LRU or on disk (zero `.mca` worker load).
   */
  private trySynthesizeParentFromCachedChildren(req: WorldTileRequest): Uint8Array | null {
    if (
      req.zoomLevel !== 2 &&
      req.zoomLevel !== 4 &&
      req.zoomLevel !== 8 &&
      req.zoomLevel !== 16
    ) {
      return null;
    }
    const childZoom = (req.zoomLevel / 2) as WorldMapZoomLevel;
    const baseCx = req.tileX * 2;
    const baseCz = req.tileZ * 2;
    const coords: readonly (readonly [number, number])[] = [
      [baseCx, baseCz],
      [baseCx + 1, baseCz],
      [baseCx, baseCz + 1],
      [baseCx + 1, baseCz + 1],
    ];

    const childBins: Uint8Array[] = [];
    for (const [cx, cz] of coords) {
      const bin = this.findCachedTileBytes(req, childZoom, cx, cz);
      if (!bin) return null;
      childBins.push(bin);
    }

    try {
      const decoded = childBins.map((b) => decodeWorldMapTileBinary(b)) as [
        WorldMapTileData,
        WorldMapTileData,
        WorldMapTileData,
        WorldMapTileData,
      ];
      let minY = decoded[0].minY;
      let maxY = decoded[0].maxY;
      for (let i = 1; i < 4; i++) {
        if (decoded[i]!.minY < minY) minY = decoded[i]!.minY;
        if (decoded[i]!.maxY > maxY) maxY = decoded[i]!.maxY;
      }
      const { binary } = downsampleFourRbt2TilesToParent({
        children: decoded,
        parentTileX: req.tileX,
        parentTileZ: req.tileZ,
        parentZoom: req.zoomLevel,
        minY,
        maxY,
      });
      return binary;
    } catch {
      // Corrupt child cache entry -> fall through cleanly to worker render
      return null;
    }
  }

  async getTile(req: WorldTileRequest, signalArg?: AbortSignal): Promise<WorldTileResult> {
    if (this.isShuttingDown) {
      throw new Error("TILE_POOL_SHUTDOWN");
    }

    const signal = signalArg ?? req.signal;
    if (signal?.aborted) {
      throw new TileRequestCancelledError("TILE_REQUEST_ABORTED");
    }

    // Wave R2-B2: Zoom 4/8/16 fast path via single-.mca Region Pyramid + compact `.rbpy` disk cache
    // (Falls through cleanly to standard worker path whenever an uncommitted delta intersects tile bounds.)
    if (req.zoomLevel === 4 || req.zoomLevel === 8 || req.zoomLevel === 16) {
      const tileSpan = WORLD_MAP_TILE_SIZE * req.zoomLevel;
      const worldX0 = req.tileX * tileSpan;
      const worldZ0 = req.tileZ * tileSpan;
      if (!hasUncommittedDeltaInTileBounds(req.uncommittedEntries, worldX0, worldZ0, tileSpan)) {
        const tPyr0 = performance.now();
        const pyr = await awaitWithSignal(this.ensureDimensionPyramid(req), signal);
        if (signal?.aborted) {
          throw new TileRequestCancelledError("TILE_REQUEST_ABORTED");
        }
        const pyrCacheKey = this.buildTileCacheKey(
          req,
          req.zoomLevel,
          req.tileX,
          req.tileZ,
          `pyr:${pyr.versionStamp}`,
          false,
        );
        const ramHit = this.memoryGet(pyrCacheKey);
        if (ramHit) {
          return { binary: ramHit, cacheHit: true, cacheKey: pyrCacheKey };
        }
        const [dimMinY, dimMaxY] = getWorldDimensionYRange(req.dimensionId);
        const assembled = assembleTileFromRegionPyramid({
          zoomLevel: req.zoomLevel as RegionPyramidZoom,
          tileX: req.tileX,
          tileZ: req.tileZ,
          minY: dimMinY,
          maxY: dimMaxY,
          getRegion: (rx, rz) => pyr.entries.get(regionPyramidKey(rx, rz)),
        });
        this.memorySet(pyrCacheKey, assembled.binary);
        return {
          binary: assembled.binary,
          cacheHit: false,
          cacheKey: pyrCacheKey,
          elapsedMs: Math.round((performance.now() - tPyr0) * 100) / 100,
        };
      }
    }

    const regionMtimeStamp = computeTileRegionMtimeStamp(
      req.worldDir,
      req.dimensionId,
      req.dataVersion,
      req.tileX,
      req.tileZ,
      req.zoomLevel,
    );
    const fullCacheKey = this.buildTileCacheKey(
      req,
      req.zoomLevel,
      req.tileX,
      req.tileZ,
      regionMtimeStamp,
      req.includeTopTex,
    );

    // 1. Bounded byte LRU RAM hit
    const ramHit = this.memoryGet(fullCacheKey);
    if (ramHit) {
      return { binary: ramHit, cacheHit: true, cacheKey: fullCacheKey };
    }

    // 2. On-disk binary shard hit (strictly inside <homeDir>/tile_cache/<worldId>/...)
    const diskPath = this.getDiskCachePath(req.worldId, fullCacheKey);
    const diskHit = this.readDiskCacheBestEffort(diskPath);
    if (diskHit) {
      this.memorySet(fullCacheKey, diskHit);
      return { binary: diskHit, cacheHit: true, cacheKey: fullCacheKey };
    }

    // 3. Fast <3ms 2x2 pyramid parent synthesis when all 4 children at zoom/2 exist in RAM or disk cache
    if (req.zoomLevel >= 2) {
      const tSynth = performance.now();
      const synthBinary = this.trySynthesizeParentFromCachedChildren(req);
      if (synthBinary) {
        this.memorySet(fullCacheKey, synthBinary);
        this.writeDiskCacheBestEffort(diskPath, synthBinary);
        return {
          binary: synthBinary,
          cacheHit: false,
          cacheKey: fullCacheKey,
          elapsedMs: Math.round((performance.now() - tSynth) * 100) / 100,
          synthesizedFromChildren: true,
        };
      }
    }

    // 4. Deduplicate onto existing in-flight job (promoting generation/priority if newer)
    const existingJob = this.inFlightJobsByKey.get(fullCacheKey);
    if (existingJob && !existingJob.settled) {
      const reqGen = req.generation ?? 0;
      const reqPrio = req.priority ?? 0;
      if (reqGen > existingJob.generation || (reqGen === existingJob.generation && reqPrio < existingJob.priority)) {
        existingJob.generation = Math.max(existingJob.generation, reqGen);
        existingJob.priority = Math.min(existingJob.priority, reqPrio);
        const qIdx = this.queue.indexOf(existingJob);
        if (qIdx >= 0) {
          this.queue.splice(qIdx, 1);
          this.insertSortedIntoQueue(existingJob);
        }
      }
      const binary = await this.attachWaiter(existingJob, signal);
      return { binary, cacheHit: true, cacheKey: fullCacheKey };
    }

    // 5. Build shared palette ONCE on main thread before fanning out across worker slots
    this.ensureSharedPalette(req.packFingerprint, req.vanillaCacheZipPath, req.customPackPaths);
    if (signal?.aborted) {
      throw new TileRequestCancelledError("TILE_REQUEST_ABORTED");
    }

    const t0 = performance.now();
    const reqId = this.allocReqId();
    const payload: TileWorkerRenderRequest = {
      type: "render_tile",
      reqId,
      worldDir: path.resolve(req.worldDir),
      dimensionId: req.dimensionId,
      dataVersion: req.dataVersion,
      tileX: req.tileX,
      tileZ: req.tileZ,
      zoomLevel: req.zoomLevel,
      mode: req.mode,
      cutY: req.cutY,
      includeTopTex: req.includeTopTex,
      packFingerprint: req.packFingerprint,
      vanillaCacheZipPath: req.vanillaCacheZipPath,
      customPackPaths: [...req.customPackPaths],
      ...(req.uncommittedEntries && req.uncommittedEntries.length > 0
        ? { uncommittedEntries: req.uncommittedEntries }
        : {}),
    };

    const job: ActiveOrQueuedTileJob = {
      kind: "tile",
      reqId,
      cacheKey: fullCacheKey,
      tileCoordKey: `${req.zoomLevel}:${req.tileX},${req.tileZ}`,
      diskPath,
      packFingerprint: req.packFingerprint,
      scopeKey: req.scopeKey ?? `${req.worldId}:${req.dimensionId}`,
      generation: req.generation ?? 0,
      priority: req.priority ?? 0,
      payload,
      waiters: new Set(),
      runningSlot: null,
      settled: false,
    };

    this.inFlightJobsByKey.set(fullCacheKey, job);
    const waitPromise = this.attachWaiter(job, signal);
    this.insertSortedIntoQueue(job);
    this.pumpQueue();

    const binary = await waitPromise;
    return {
      binary,
      cacheHit: false,
      cacheKey: fullCacheKey,
      elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
    };
  }

  /** Alias supporting explicit AbortSignal cancellation semantics. */
  async requestTile(req: WorldTileRequest, signal?: AbortSignal): Promise<WorldTileResult> {
    return await this.getTile(req, signal);
  }

  async getTopAtlas(req: WorldTopAtlasRequest): Promise<WorldTopAtlasResult> {
    if (this.isShuttingDown) {
      throw new Error("TILE_POOL_SHUTDOWN");
    }
    const { entry, cacheHit } = this.ensureSharedPalette(
      req.packFingerprint,
      req.vanillaCacheZipPath,
      req.customPackPaths,
    );
    return {
      binary: entry.topAtlasBinary,
      atlasKey: entry.atlasKey,
      cacheHit,
    };
  }

  /**
   * Streams or serves from 128 MiB RAM LRU a full-height (`16 x sizeY x 16`) `RBM3` binary 3D chunk mesh,
   * reusing the shared 20-worker pool, persistent static 3D atlas broadcast, in-flight deduplication,
   * generation/priority scheduling, and `<10ms` SAB preemption.
   */
  async getChunkMesh3D(req: WorldChunk3DRequest, signalArg?: AbortSignal): Promise<WorldChunk3DResult> {
    if (this.isShuttingDown) {
      throw new Error("TILE_POOL_SHUTDOWN");
    }

    const signal = signalArg ?? req.signal;
    if (signal?.aborted) {
      throw new TileRequestCancelledError("TILE_REQUEST_ABORTED");
    }

    const neighborRegionMtimeStamp = computeChunkNeighborRegionMtimeStamp(
      req.worldDir,
      req.dimensionId,
      req.dataVersion,
      req.chunkX,
      req.chunkZ,
    );
    const fullCacheKey = this.buildChunk3DCacheKey(req, neighborRegionMtimeStamp);
    const atlasCacheKey = `${req.packFingerprint}|${req.mode}`;

    // 1. Bounded 128 MiB RAM LRU hit
    const ramHit = this.chunk3DMemoryGet(fullCacheKey);
    if (ramHit) {
      const existingAtlas = this.staticAtlas3DCache.get(atlasCacheKey);
      const atlasKey =
        existingAtlas?.meta.atlasKey ??
        this.ensureStatic3DAtlas(
          req.packFingerprint,
          req.mode,
          req.vanillaCacheZipPath,
          req.customPackPaths,
        ).atlas.meta.atlasKey;
      return { binary: ramHit, cacheHit: true, cacheKey: fullCacheKey, atlasKey };
    }

    // 2. Deduplicate onto existing in-flight 3D chunk job (promoting generation/priority if newer)
    const existingJob = this.inFlightChunk3DByKey.get(fullCacheKey);
    if (existingJob && !existingJob.settled) {
      const reqGen = req.generation ?? 0;
      const reqPrio = req.priority ?? 0;
      if (
        reqGen > existingJob.generation ||
        (reqGen === existingJob.generation && reqPrio < existingJob.priority)
      ) {
        existingJob.generation = Math.max(existingJob.generation, reqGen);
        existingJob.priority = Math.min(existingJob.priority, reqPrio);
        const qIdx = this.chunk3DQueue.indexOf(existingJob);
        if (qIdx >= 0) {
          this.chunk3DQueue.splice(qIdx, 1);
          this.insertSortedIntoChunk3DQueue(existingJob);
        }
      }
      const existingAtlas = this.staticAtlas3DCache.get(atlasCacheKey);
      const atlasKey =
        existingAtlas?.meta.atlasKey ??
        this.ensureStatic3DAtlas(
          req.packFingerprint,
          req.mode,
          req.vanillaCacheZipPath,
          req.customPackPaths,
        ).atlas.meta.atlasKey;
      const binary = await this.attachChunk3DWaiter(existingJob, signal);
      return { binary, cacheHit: true, cacheKey: fullCacheKey, atlasKey };
    }

    // 3. Ensure persistent static 3D atlas ONCE on main thread before dispatching across worker slots
    const ensuredAtlas = this.ensureStatic3DAtlas(
      req.packFingerprint,
      req.mode,
      req.vanillaCacheZipPath,
      req.customPackPaths,
    );
    if (signal?.aborted) {
      throw new TileRequestCancelledError("TILE_REQUEST_ABORTED");
    }

    const t0 = performance.now();
    const reqId = this.allocReqId();
    const haloEntries = filterUncommittedEntriesForChunkHalo(
      req.uncommittedEntries,
      req.chunkX,
      req.chunkZ,
    );
    const payload: TileWorkerMeshChunk3DRequest = {
      type: "mesh_chunk_3d",
      reqId,
      worldDir: path.resolve(req.worldDir),
      dimensionId: req.dimensionId,
      dataVersion: req.dataVersion,
      chunkX: req.chunkX,
      chunkZ: req.chunkZ,
      mode: req.mode,
      hideFluids: req.hideFluids,
      packFingerprint: req.packFingerprint,
      atlasCacheKey: ensuredAtlas.cacheKey,
      vanillaCacheZipPath: req.vanillaCacheZipPath,
      customPackPaths: [...req.customPackPaths],
      ...(haloEntries && haloEntries.length > 0 ? { uncommittedEntries: haloEntries } : {}),
    };

    const job: ActiveOrQueuedChunk3DJob = {
      kind: "chunk_3d",
      reqId,
      cacheKey: fullCacheKey,
      chunkCoordKey: `${req.chunkX},${req.chunkZ}`,
      packFingerprint: req.packFingerprint,
      atlasCacheKey: ensuredAtlas.cacheKey,
      scopeKey: req.scopeKey ?? `chunk3d:${req.worldId}:${req.dimensionId}`,
      generation: req.generation ?? 0,
      priority: req.priority ?? 0,
      payload,
      waiters: new Set(),
      runningSlot: null,
      settled: false,
    };

    this.inFlightChunk3DByKey.set(fullCacheKey, job);
    const waitPromise = this.attachChunk3DWaiter(job, signal);
    this.insertSortedIntoChunk3DQueue(job);
    this.pumpQueue();

    const binary = await waitPromise;
    return {
      binary,
      cacheHit: false,
      cacheKey: fullCacheKey,
      atlasKey: ensuredAtlas.atlas.meta.atlasKey,
      elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
    };
  }

  private attachChunk3DWaiter(job: ActiveOrQueuedChunk3DJob, signal?: AbortSignal): Promise<Uint8Array> {
    if (signal?.aborted) {
      return Promise.reject(new TileRequestCancelledError("TILE_REQUEST_ABORTED"));
    }
    return new Promise<Uint8Array>((resolve, reject) => {
      let onAbort: (() => void) | null = null;
      const waiter: TileWaiter = {
        resolve,
        reject,
        cleanup: () => {
          if (signal && onAbort) {
            signal.removeEventListener("abort", onAbort);
            onAbort = null;
          }
        },
      };
      if (signal) {
        onAbort = () => {
          this.detachChunk3DWaiter(
            job,
            waiter,
            new TileRequestCancelledError("TILE_REQUEST_ABORTED"),
          );
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      job.waiters.add(waiter);
    });
  }

  private insertSortedIntoChunk3DQueue(job: ActiveOrQueuedChunk3DJob): void {
    let insertAt = this.chunk3DQueue.length;
    for (let i = 0; i < this.chunk3DQueue.length; i++) {
      const cur = this.chunk3DQueue[i]!;
      if (
        job.generation > cur.generation ||
        (job.generation === cur.generation && job.priority < cur.priority)
      ) {
        insertAt = i;
        break;
      }
    }
    this.chunk3DQueue.splice(insertAt, 0, job);
  }

  private attachWaiter(job: ActiveOrQueuedTileJob, signal?: AbortSignal): Promise<Uint8Array> {
    if (signal?.aborted) {
      return Promise.reject(new TileRequestCancelledError("TILE_REQUEST_ABORTED"));
    }
    return new Promise<Uint8Array>((resolve, reject) => {
      let onAbort: (() => void) | null = null;
      const waiter: TileWaiter = {
        resolve,
        reject,
        cleanup: () => {
          if (signal && onAbort) {
            signal.removeEventListener("abort", onAbort);
            onAbort = null;
          }
        },
      };
      if (signal) {
        onAbort = () => {
          this.detachWaiter(job, waiter, new TileRequestCancelledError("TILE_REQUEST_ABORTED"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      job.waiters.add(waiter);
    });
  }

  private insertSortedIntoQueue(job: ActiveOrQueuedTileJob): void {
    // Keep highest generation first, then lowest priority (closest to viewport center) first
    let insertAt = this.queue.length;
    for (let i = 0; i < this.queue.length; i++) {
      const cur = this.queue[i]!;
      if (
        job.generation > cur.generation ||
        (job.generation === cur.generation && job.priority < cur.priority)
      ) {
        insertAt = i;
        break;
      }
    }
    this.queue.splice(insertAt, 0, job);
  }

  private spawnWorker(): WorkerSlot {
    const id = this.nextWorkerId++;
    const cancelSab = new SharedArrayBuffer(4);
    const cancelView = new Int32Array(cancelSab);
    const worker = new Worker(WORKER_SCRIPT_URL, {
      workerData: { cancelSab },
    });
    const slot: WorkerSlot = {
      id,
      worker,
      cancelSab,
      cancelView,
      sentPaletteFingerprints: new Set(),
      sentAtlas3DKeys: new Set(),
      busy: false,
      retireAfterIdle: false,
      activeReqId: null,
    };

    worker.on("message", (msg: TileWorkerResponse) => {
      const reqId = msg.reqId;
      const job = this.activeJobsByReqId.get(reqId);
      if (job) {
        this.activeJobsByReqId.delete(reqId);
        job.runningSlot = null;
      }
      if (slot.activeReqId === reqId) {
        slot.busy = false;
        slot.activeReqId = null;
      }

      if (msg.type === "tile_cancelled") {
        if (job && !job.settled) {
          if (job.kind === "tile") {
            this.cancelJobInternal(
              job,
              new TileRequestCancelledError("TILE_REQUEST_CANCELLED_STALE_GENERATION"),
            );
          } else if (job.kind === "chunk_3d") {
            this.cancelChunk3DJobInternal(
              job,
              new TileRequestCancelledError("TILE_REQUEST_CANCELLED_STALE_GENERATION"),
            );
          } else {
            job.settled = true;
            job.reject(new Error("TILE_POOL_SHUTDOWN"));
          }
        }
      } else if (msg.type === "tile_result") {
        if (msg.ok && msg.binaryBuffer) {
          const bytes = new Uint8Array(msg.binaryBuffer);
          if (job && job.kind === "tile" && !job.settled) {
            job.settled = true;
            if (this.inFlightJobsByKey.get(job.cacheKey) === job) {
              this.inFlightJobsByKey.delete(job.cacheKey);
            }
            this.memorySet(job.cacheKey, bytes);
            this.writeDiskCacheBestEffort(job.diskPath, bytes);
            const waiters = [...job.waiters];
            job.waiters.clear();
            for (const w of waiters) {
              w.cleanup();
              w.resolve(bytes);
            }
          }
        } else if (job && job.kind === "tile" && !job.settled) {
          this.cancelJobInternal(
            job,
            new Error(msg.error ?? "Tile worker failed without message"),
          );
        }
      } else if (msg.type === "chunk_mesh_3d_result") {
        if (msg.ok && msg.binaryBuffer) {
          const bytes = new Uint8Array(msg.binaryBuffer);
          if (job && job.kind === "chunk_3d" && !job.settled) {
            job.settled = true;
            if (this.inFlightChunk3DByKey.get(job.cacheKey) === job) {
              this.inFlightChunk3DByKey.delete(job.cacheKey);
            }
            this.chunk3DMemorySet(job.cacheKey, bytes);
            const waiters = [...job.waiters];
            job.waiters.clear();
            for (const w of waiters) {
              w.cleanup();
              w.resolve(bytes);
            }
          }
        } else if (job && job.kind === "chunk_3d" && !job.settled) {
          this.cancelChunk3DJobInternal(
            job,
            new Error(msg.error ?? "Chunk 3D worker failed without message"),
          );
        }
      } else if (msg.type === "region_pyramid_result") {
        if (job && job.kind === "region_pyramid" && !job.settled) {
          job.settled = true;
          if (msg.ok) {
            if (msg.empty) {
              job.resolve(null);
            } else if (
              msg.colorRgbaBuffer &&
              msg.surfaceHeightBuffer &&
              msg.seabedHeightBuffer &&
              msg.lightRgBuffer &&
              msg.eligibility16Buffer &&
              typeof msg.mtimeMs === "number" &&
              typeof msg.fileSize === "number" &&
              typeof msg.minY === "number" &&
              typeof msg.maxY === "number"
            ) {
              const entry: RegionPyramidEntry = {
                rx: msg.rx,
                rz: msg.rz,
                mtimeMs: msg.mtimeMs,
                fileSize: msg.fileSize,
                minY: msg.minY,
                maxY: msg.maxY,
                level4: {
                  size: REGION_PYRAMID_LEVEL4_SIZE,
                  colorRgba: new Uint8Array(msg.colorRgbaBuffer),
                  surfaceHeight: new Int16Array(msg.surfaceHeightBuffer),
                  seabedHeight: new Int16Array(msg.seabedHeightBuffer),
                  lightRg: new Uint8Array(msg.lightRgBuffer),
                  eligibility16: new Uint8Array(msg.eligibility16Buffer),
                },
              };
              job.resolve(entry);
            } else {
              job.reject(
                new Error(
                  `Region pyramid worker returned incomplete payload for r.${msg.rx}.${msg.rz}.mca`,
                ),
              );
            }
          } else {
            job.reject(
              new Error(msg.error ?? `Region pyramid worker failed for r.${msg.rx}.${msg.rz}.mca`),
            );
          }
        }
      }

      if (this.isShuttingDown || slot.retireAfterIdle || this.workers.size > this.targetThreads) {
        this.retireWorker(slot);
      } else {
        this.pumpQueue();
      }
    });

    const handleWorkerFailure = (reason: string) => {
      this.workers.delete(slot.id);
      if (slot.activeReqId !== null) {
        const job = this.activeJobsByReqId.get(slot.activeReqId);
        this.activeJobsByReqId.delete(slot.activeReqId);
        slot.activeReqId = null;
        if (job) {
          job.runningSlot = null;
          if (job.kind === "tile") {
            this.cancelJobInternal(job, new Error(reason));
          } else if (job.kind === "chunk_3d") {
            this.cancelChunk3DJobInternal(job, new Error(reason));
          } else if (!job.settled) {
            job.settled = true;
            job.reject(new Error(reason));
          }
        }
      }
      if (!this.isShuttingDown) {
        this.pumpQueue();
      }
    };

    worker.on("error", (err) => {
      handleWorkerFailure(`Tile worker #${slot.id} error: ${err.message}`);
    });

    worker.on("exit", (code) => {
      if (this.workers.has(slot.id)) {
        handleWorkerFailure(`Tile worker #${slot.id} exited unexpectedly (code=${code})`);
      }
    });

    this.workers.set(id, slot);
    return slot;
  }

  private retireWorker(slot: WorkerSlot): void {
    this.workers.delete(slot.id);
    void slot.worker.terminate().catch(() => {});
  }

  private ensureWorkerHasPalette(slot: WorkerSlot, packFingerprint: string): void {
    if (slot.sentPaletteFingerprints.has(packFingerprint)) return;
    const entry = this.sharedPaletteCache.get(packFingerprint);
    if (!entry) return;
    const msg: TileWorkerSetPaletteMessage = {
      type: "set_palette",
      packFingerprint,
      snapshot: entry.snapshot,
    };
    slot.worker.postMessage(msg);
    slot.sentPaletteFingerprints.add(packFingerprint);
  }

  private ensureWorkerHasAtlas3D(slot: WorkerSlot, atlasCacheKey: string): void {
    if (slot.sentAtlas3DKeys.has(atlasCacheKey)) return;
    const built = this.staticAtlas3DCache.get(atlasCacheKey);
    if (!built) return;
    const msg: TileWorkerSetAtlas3DMessage = {
      type: "set_atlas_3d",
      cacheKey: atlasCacheKey,
      meta: built.meta,
    };
    slot.worker.postMessage(msg);
    slot.sentAtlas3DKeys.add(atlasCacheKey);
  }

  private dequeueNextTileJob(): ActiveOrQueuedTileJob | undefined {
    while (this.queue.length > 0) {
      const candidate = this.queue.shift()!;
      if (!candidate.settled && candidate.waiters.size > 0) {
        return candidate;
      }
    }
    return undefined;
  }

  private dequeueNextChunk3DJob(): ActiveOrQueuedChunk3DJob | undefined {
    while (this.chunk3DQueue.length > 0) {
      const candidate = this.chunk3DQueue.shift()!;
      if (!candidate.settled && candidate.waiters.size > 0) {
        return candidate;
      }
    }
    return undefined;
  }

  private pumpQueue(): void {
    if (
      this.isShuttingDown ||
      (this.queue.length === 0 &&
        this.chunk3DQueue.length === 0 &&
        this.pyramidQueue.length === 0)
    ) {
      return;
    }

    while (
      this.queue.length > 0 ||
      this.chunk3DQueue.length > 0 ||
      this.pyramidQueue.length > 0
    ) {
      let idleSlot: WorkerSlot | undefined;
      for (const slot of this.workers.values()) {
        if (!slot.busy && !slot.retireAfterIdle) {
          idleSlot = slot;
          break;
        }
      }
      if (!idleSlot) {
        if (this.workers.size < this.targetThreads) {
          idleSlot = this.spawnWorker();
        } else {
          break;
        }
      }

      let job: PoolWorkerJob | undefined;
      if (this.preferChunk3DNext) {
        job = this.dequeueNextChunk3DJob() ?? this.dequeueNextTileJob();
      } else {
        job = this.dequeueNextTileJob() ?? this.dequeueNextChunk3DJob();
      }
      if (job) {
        this.preferChunk3DNext = !this.preferChunk3DNext;
      } else {
        while (this.pyramidQueue.length > 0) {
          const candidate = this.pyramidQueue.shift()!;
          if (!candidate.settled) {
            job = candidate;
            break;
          }
        }
      }
      if (!job) {
        break;
      }

      idleSlot.busy = true;
      idleSlot.activeReqId = job.reqId;
      job.runningSlot = idleSlot;
      this.activeJobsByReqId.set(job.reqId, job);

      // Clear cancel word BEFORE dispatching job to this slot
      Atomics.store(idleSlot.cancelView, 0, 0);
      if (job.kind === "chunk_3d") {
        this.ensureWorkerHasAtlas3D(idleSlot, job.atlasCacheKey);
      } else {
        this.ensureWorkerHasPalette(idleSlot, job.packFingerprint);
      }
      idleSlot.worker.postMessage(job.payload as TileWorkerRequest);
    }
  }

  async shutdown(): Promise<void> {
    if (this.isShuttingDown) return;
    this.isShuttingDown = true;

    const shutdownErr = new Error("TILE_POOL_SHUTDOWN");
    while (this.queue.length > 0) {
      const job = this.queue.shift()!;
      this.cancelJobInternal(job, shutdownErr);
    }
    while (this.chunk3DQueue.length > 0) {
      const cJob = this.chunk3DQueue.shift()!;
      this.cancelChunk3DJobInternal(cJob, shutdownErr);
    }
    while (this.pyramidQueue.length > 0) {
      const pJob = this.pyramidQueue.shift()!;
      if (!pJob.settled) {
        pJob.settled = true;
        pJob.reject(shutdownErr);
      }
    }

    for (const [reqId, job] of this.activeJobsByReqId) {
      this.activeJobsByReqId.delete(reqId);
      if (job.runningSlot) {
        Atomics.store(job.runningSlot.cancelView, 0, job.reqId);
        job.runningSlot = null;
      }
      if (job.kind === "tile") {
        this.cancelJobInternal(job, shutdownErr);
      } else if (job.kind === "chunk_3d") {
        this.cancelChunk3DJobInternal(job, shutdownErr);
      } else if (!job.settled) {
        job.settled = true;
        job.reject(shutdownErr);
      }
    }

    const toTerminate = [...this.workers.values()];
    this.workers.clear();
    await Promise.allSettled([
      ...toTerminate.map((slot) => slot.worker.terminate()),
      ...this.pendingDiskWrites,
    ]);
    this.memoryCache.clear();
    this.memoryCacheBytes = 0;
    this.chunk3DCache.clear();
    this.chunk3DCacheBytes = 0;
    this.sharedPaletteCache.clear();
    this.staticAtlas3DCache.clear();
    this.pyramidCache.clear();
    this.pyramidBuildInFlight.clear();
    this.pendingPyramidWritesByPath.clear();
    this.inFlightJobsByKey.clear();
    this.inFlightChunk3DByKey.clear();
    invalidateTileRegionMtimeCache();
  }
}
