import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { gzipSync } from "fflate";
import {
  decodeWorldMapTileBinary,
  WORLD_MAP_TILE_SIZE,
  type DimensionId,
  type WorldMapRenderMode,
  type WorldMapTileData,
  type WorldMapZoomLevel,
} from "@renoblock/contracts";
import {
  downsampleFourRbt2TilesToParent,
  resolveDimensionSubdirs,
} from "@renoblock/io";
import {
  buildWorldMapPalette,
  createResourceStack,
  loadPackLayer,
  type PackAssetLayer,
  type ResolvedResourceStack,
  type WorldMapBlockKind,
  type WorldMapPalette,
} from "@renoblock/render";
import {
  WORLD_MAP_PALETTE_BIOME_LIST,
  type CompactWorldMapPaletteSnapshot,
  type TileWorkerRenderRequest,
  type TileWorkerRequest,
  type TileWorkerResponse,
  type TileWorkerSetPaletteMessage,
} from "./world-tile-worker.js";

const DEFAULT_MEMORY_CACHE_MAX_BYTES = 256 * 1024 * 1024; // 256 MiB bounded byte LRU
const MAX_SHARED_PALETTE_CACHE_ENTRIES = 8;
const TILE_REGION_MTIME_CACHE_TTL_MS = 1000;
const TILE_REGION_MTIME_CACHE_MAX_ENTRIES = 4096;

interface TileRegionStatCacheEntry {
  readonly expiresAtMs: number;
  readonly stamp: string | null;
}

const tileRegionMtimeCache = new Map<string, TileRegionStatCacheEntry>();
const tileWireGzipCache = new WeakMap<Uint8Array, Uint8Array | null>();

/** Clears the 1,000ms per-file `.mca` stat cache so post-writeback / reload reads see disk changes immediately. */
export function invalidateTileRegionMtimeCache(): void {
  tileRegionMtimeCache.clear();
}

/**
 * Compresses an RBT2 tile binary for HTTP wire transport using fast gzip-1 (`fflate.gzipSync`),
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
  const gz = gzipSync(raw, { level: 1, mtime: 0 });
  if (gz.byteLength < raw.byteLength * 0.85) {
    tileWireGzipCache.set(raw, gz);
    return { frameType: 3, payload: gz };
  }
  tileWireGzipCache.set(raw, null);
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
  busy: boolean;
  retireAfterIdle: boolean;
  activeReqId: number | null;
}

interface ActiveOrQueuedJob {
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
  private configuredThreads: number;
  private targetThreads: number;
  private readonly cpuThreads: number;
  private isShuttingDown = false;

  private nextWorkerId = 1;
  private nextReqId = 1;
  private readonly workers = new Map<number, WorkerSlot>();
  private readonly activeJobsByReqId = new Map<number, ActiveOrQueuedJob>();
  private readonly queue: ActiveOrQueuedJob[] = [];
  private readonly inFlightJobsByKey = new Map<string, ActiveOrQueuedJob>();

  // Bounded byte LRU in-memory tile cache
  private readonly memoryCache = new Map<string, Uint8Array>();
  private memoryCacheBytes = 0;

  // Main-thread shared palette snapshot + RBTA top-atlas cache by packFingerprint
  private readonly sharedPaletteCache = new Map<string, SharedPaletteCacheEntry>();

  // Tracked non-blocking disk cache writes so shutdown() drains cleanly without blocking streaming
  private readonly pendingDiskWrites = new Set<Promise<void>>();

  constructor(opts: WorldTilePoolOptions) {
    this.homeDir = path.resolve(opts.homeDir);
    this.maxMemoryCacheBytes = Math.max(
      1024 * 1024,
      Math.trunc(opts.maxMemoryCacheBytes ?? DEFAULT_MEMORY_CACHE_MAX_BYTES),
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
  } {
    return {
      cpuThreads: this.cpuThreads,
      configuredThreads: this.configuredThreads,
      effectiveThreads: this.targetThreads,
      activeWorkers: this.workers.size,
      queuedTasks: this.queue.length,
      inFlightCount: this.inFlightJobsByKey.size,
      memoryCacheBytes: this.memoryCacheBytes,
      memoryCacheEntries: this.memoryCache.size,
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

    // 2. Atomically preempt stale running jobs on active worker slots (promoting retained tiles)
    for (const slot of this.workers.values()) {
      if (slot.activeReqId === null) continue;
      const job = this.activeJobsByReqId.get(slot.activeReqId);
      if (job && job.scopeKey === scopeKey && job.generation < minGeneration) {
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

  /** Fast gzip-1 wire compression cached by raw tile buffer identity (`WeakMap`, auto-GC on LRU eviction). */
  compressTileForWire(raw: Uint8Array): {
    readonly frameType: 1 | 3;
    readonly payload: Uint8Array;
  } {
    return compressTileForWire(raw);
  }

  /** Clears in-memory LRU tile, shared palette, top-atlas, and 1s region mtime caches. */
  clearMemoryCaches(): void {
    this.memoryCache.clear();
    this.memoryCacheBytes = 0;
    this.sharedPaletteCache.clear();
    invalidateTileRegionMtimeCache();
    for (const slot of this.workers.values()) {
      slot.sentPaletteFingerprints.clear();
    }
  }

  private allocReqId(): number {
    const id = this.nextReqId;
    this.nextReqId = id >= 0x7ffffff0 ? 1 : id + 1;
    return id;
  }

  private cancelJobInternal(job: ActiveOrQueuedJob, err: Error): void {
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

  private detachWaiter(job: ActiveOrQueuedJob, waiter: TileWaiter, err: Error): void {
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

    const job: ActiveOrQueuedJob = {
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

  private attachWaiter(job: ActiveOrQueuedJob, signal?: AbortSignal): Promise<Uint8Array> {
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

  private insertSortedIntoQueue(job: ActiveOrQueuedJob): void {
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
          this.cancelJobInternal(
            job,
            new TileRequestCancelledError("TILE_REQUEST_CANCELLED_STALE_GENERATION"),
          );
        }
      } else if (msg.type === "tile_result") {
        if (msg.ok && msg.binaryBuffer) {
          const bytes = new Uint8Array(msg.binaryBuffer);
          if (job && !job.settled) {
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
        } else if (job && !job.settled) {
          this.cancelJobInternal(
            job,
            new Error(msg.error ?? "Tile worker failed without message"),
          );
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
          this.cancelJobInternal(job, new Error(reason));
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

  private pumpQueue(): void {
    if (this.isShuttingDown || this.queue.length === 0) return;

    while (this.queue.length > 0) {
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

      const job = this.queue.shift()!;
      if (job.settled || job.waiters.size === 0) {
        continue;
      }

      idleSlot.busy = true;
      idleSlot.activeReqId = job.reqId;
      job.runningSlot = idleSlot;
      this.activeJobsByReqId.set(job.reqId, job);

      // Clear cancel word BEFORE dispatching job to this slot
      Atomics.store(idleSlot.cancelView, 0, 0);
      this.ensureWorkerHasPalette(idleSlot, job.packFingerprint);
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

    for (const [reqId, job] of this.activeJobsByReqId) {
      this.activeJobsByReqId.delete(reqId);
      if (job.runningSlot) {
        Atomics.store(job.runningSlot.cancelView, 0, job.reqId);
        job.runningSlot = null;
      }
      this.cancelJobInternal(job, shutdownErr);
    }

    const toTerminate = [...this.workers.values()];
    this.workers.clear();
    await Promise.allSettled([
      ...toTerminate.map((slot) => slot.worker.terminate()),
      ...this.pendingDiskWrites,
    ]);
    this.memoryCache.clear();
    this.memoryCacheBytes = 0;
    this.sharedPaletteCache.clear();
    this.inFlightJobsByKey.clear();
    invalidateTileRegionMtimeCache();
  }
}
