import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import {
  WORLD_MAP_TILE_SIZE,
  type DimensionId,
  type WorldMapRenderMode,
  type WorldMapZoomLevel,
} from "@renoblock/contracts";
import { resolveDimensionSubdirs } from "@renoblock/io";
import type {
  TileWorkerRenderRequest,
  TileWorkerRequest,
  TileWorkerResponse,
  TileWorkerTopAtlasRequest,
} from "./world-tile-worker.js";

const DEFAULT_MEMORY_CACHE_MAX_BYTES = 64 * 1024 * 1024; // 64 MiB bounded byte LRU
const MAX_TOP_ATLAS_CACHE_ENTRIES = 8;

const WORKER_SCRIPT_URL = new URL("./world-tile-worker.js", import.meta.url);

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
  const autoDefault = Math.max(1, Math.min(Math.floor(cpuThreads / 2), 6));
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
}

export interface WorldTileResult {
  readonly binary: Uint8Array;
  readonly cacheHit: boolean;
  readonly cacheKey: string;
  readonly elapsedMs?: number;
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

interface WorkerSlot {
  readonly id: number;
  readonly worker: Worker;
  busy: boolean;
  retireAfterIdle: boolean;
  activeReqId: number | null;
}

interface QueuedJob {
  readonly reqId: number;
  readonly kind: "render_tile" | "build_top_atlas";
  readonly cacheKey: string;
  readonly scopeKey: string;
  readonly generation: number;
  readonly priority: number;
  readonly payload: TileWorkerRequest;
  readonly resolve: (value: Uint8Array) => void;
  readonly reject: (err: Error) => void;
}

function floorDiv(n: number, d: number): number {
  return Math.floor(n / d);
}

/**
 * Computes a fast read-only region file mtime+size stamp covering all `.mca` files overlapping
 * the requested tile `(tileX, tileZ, zoomLevel)` so any disk change automatically invalidates cache.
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

  const parts: string[] = [];
  for (let rz = minRz; rz <= maxRz; rz++) {
    for (let rx = minRx; rx <= maxRx; rx++) {
      const p = path.join(regionDir, `r.${rx}.${rz}.mca`);
      try {
        const st = fs.statSync(p);
        parts.push(`${rx},${rz}:${Math.trunc(st.mtimeMs)}:${st.size}`);
      } catch {
        // Region absent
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
  private readonly activeJobsByReqId = new Map<number, QueuedJob>();
  private readonly queue: QueuedJob[] = [];
  private readonly inFlightByKey = new Map<string, Promise<Uint8Array>>();

  // Bounded byte LRU in-memory tile cache
  private readonly memoryCache = new Map<string, Uint8Array>();
  private memoryCacheBytes = 0;

  // Cached RBTA top-atlas payloads by packFingerprint
  private readonly topAtlasCache = new Map<string, { readonly binary: Uint8Array; readonly atlasKey: string }>();
  private readonly inFlightAtlas = new Map<string, Promise<{ readonly binary: Uint8Array; readonly atlasKey: string }>>();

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
      inFlightCount: this.inFlightByKey.size,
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
        // First retire idle workers immediately
        for (const slot of this.workers.values()) {
          if (excess <= 0) break;
          if (!slot.busy) {
            this.retireWorker(slot);
            excess--;
          }
        }
        // Mark remaining excess busy workers to retire on idle
        for (const slot of this.workers.values()) {
          if (excess <= 0) break;
          if (slot.busy && !slot.retireAfterIdle) {
            slot.retireAfterIdle = true;
            excess--;
          }
        }
      } else {
        // Unmark any retiring workers if capacity increased
        for (const slot of this.workers.values()) {
          slot.retireAfterIdle = false;
        }
        this.pumpQueue();
      }
    }

    return computed;
  }

  /** Cancels queued (not yet running) tile tasks belonging to older viewport generations. */
  cancelOlderGenerations(scopeKey: string, minGeneration: number): number {
    let cancelled = 0;
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const job = this.queue[i]!;
      if (job.scopeKey === scopeKey && job.generation < minGeneration) {
        this.queue.splice(i, 1);
        job.reject(new Error("TILE_REQUEST_CANCELLED_STALE_GENERATION"));
        cancelled++;
      }
    }
    return cancelled;
  }

  /** Clears in-memory LRU tile & top-atlas caches (e.g., on global resource pack refresh). */
  clearMemoryCaches(): void {
    this.memoryCache.clear();
    this.memoryCacheBytes = 0;
    this.topAtlasCache.clear();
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

  private writeDiskCacheBestEffort(diskPath: string, bytes: Uint8Array): void {
    try {
      fs.mkdirSync(path.dirname(diskPath), { recursive: true });
      const tmp = `${diskPath}.tmp_${process.pid}_${crypto.randomBytes(3).toString("hex")}`;
      fs.writeFileSync(tmp, bytes);
      try {
        fs.renameSync(tmp, diskPath);
      } catch {
        fs.rmSync(tmp, { force: true });
      }
    } catch {
      // Non-fatal disk cache write error
    }
  }

  async getTile(req: WorldTileRequest): Promise<WorldTileResult> {
    if (this.isShuttingDown) {
      throw new Error("TILE_POOL_SHUTDOWN");
    }

    const regionMtimeStamp = computeTileRegionMtimeStamp(
      req.worldDir,
      req.dimensionId,
      req.dataVersion,
      req.tileX,
      req.tileZ,
      req.zoomLevel,
    );
    const cutYKey = req.mode === "slice_y" ? String(req.cutY ?? 64) : "na";
    const fullCacheKey = [
      req.worldId,
      String(req.bindingEpoch),
      req.dimensionId,
      req.mode,
      cutYKey,
      String(req.zoomLevel),
      `${req.tileX},${req.tileZ}`,
      req.packFingerprint,
      req.deltaDigest,
      regionMtimeStamp,
      req.includeTopTex ? "tex1" : "tex0",
    ].join("|");

    // 1. Bounded byte LRU RAM hit
    const ramHit = this.memoryGet(fullCacheKey);
    if (ramHit) {
      return { binary: ramHit, cacheHit: true, cacheKey: fullCacheKey };
    }

    // 2. On-disk binary shard hit (strictly inside <homeDir>/tile_cache/<worldId>/...)
    const diskPath = this.getDiskCachePath(req.worldId, fullCacheKey);
    try {
      if (fs.existsSync(diskPath)) {
        const diskBytes = new Uint8Array(fs.readFileSync(diskPath));
        if (diskBytes.byteLength >= 32) {
          this.memorySet(fullCacheKey, diskBytes);
          return { binary: diskBytes, cacheHit: true, cacheKey: fullCacheKey };
        }
      }
    } catch {
      // Fall through to worker render
    }

    // 3. Deduplicate identical in-flight requests
    const existingInFlight = this.inFlightByKey.get(fullCacheKey);
    if (existingInFlight) {
      const binary = await existingInFlight;
      return { binary, cacheHit: true, cacheKey: fullCacheKey };
    }

    const t0 = performance.now();
    const jobPromise = new Promise<Uint8Array>((resolve, reject) => {
      const reqId = this.nextReqId++;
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
      this.enqueueJob({
        reqId,
        kind: "render_tile",
        cacheKey: fullCacheKey,
        scopeKey: req.scopeKey ?? `${req.worldId}:${req.dimensionId}`,
        generation: req.generation ?? 0,
        priority: req.priority ?? 0,
        payload,
        resolve,
        reject,
      });
    });

    this.inFlightByKey.set(fullCacheKey, jobPromise);
    try {
      const binary = await jobPromise;
      this.memorySet(fullCacheKey, binary);
      this.writeDiskCacheBestEffort(diskPath, binary);
      return {
        binary,
        cacheHit: false,
        cacheKey: fullCacheKey,
        elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
      };
    } finally {
      this.inFlightByKey.delete(fullCacheKey);
    }
  }

  async getTopAtlas(req: WorldTopAtlasRequest): Promise<WorldTopAtlasResult> {
    if (this.isShuttingDown) {
      throw new Error("TILE_POOL_SHUTDOWN");
    }

    const cached = this.topAtlasCache.get(req.packFingerprint);
    if (cached) {
      this.topAtlasCache.delete(req.packFingerprint);
      this.topAtlasCache.set(req.packFingerprint, cached);
      return { binary: cached.binary, atlasKey: cached.atlasKey, cacheHit: true };
    }

    const existing = this.inFlightAtlas.get(req.packFingerprint);
    if (existing) {
      const res = await existing;
      return { binary: res.binary, atlasKey: res.atlasKey, cacheHit: true };
    }

    const promise = (async () => {
      const binary = await new Promise<Uint8Array>((resolve, reject) => {
        const reqId = this.nextReqId++;
        const payload: TileWorkerTopAtlasRequest = {
          type: "build_top_atlas",
          reqId,
          packFingerprint: req.packFingerprint,
          vanillaCacheZipPath: req.vanillaCacheZipPath,
          customPackPaths: [...req.customPackPaths],
        };
        this.enqueueJob({
          reqId,
          kind: "build_top_atlas",
          cacheKey: `atlas|${req.packFingerprint}`,
          scopeKey: "__atlas__",
          generation: Number.MAX_SAFE_INTEGER,
          priority: -1,
          payload,
          resolve,
          reject,
        });
      });
      const atlasKey = crypto.createHash("sha256").update(binary).digest("hex").slice(0, 16);
      while (this.topAtlasCache.size >= MAX_TOP_ATLAS_CACHE_ENTRIES) {
        const oldest = this.topAtlasCache.keys().next().value;
        if (oldest === undefined) break;
        this.topAtlasCache.delete(oldest);
      }
      const entry = { binary, atlasKey };
      this.topAtlasCache.set(req.packFingerprint, entry);
      return entry;
    })();

    this.inFlightAtlas.set(req.packFingerprint, promise);
    try {
      const res = await promise;
      return { binary: res.binary, atlasKey: res.atlasKey, cacheHit: false };
    } finally {
      this.inFlightAtlas.delete(req.packFingerprint);
    }
  }

  private enqueueJob(job: QueuedJob): void {
    // Insert keeping highest generation first, then lowest priority (closest to viewport) first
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
    this.pumpQueue();
  }

  private spawnWorker(): WorkerSlot {
    const id = this.nextWorkerId++;
    const worker = new Worker(WORKER_SCRIPT_URL);
    const slot: WorkerSlot = {
      id,
      worker,
      busy: false,
      retireAfterIdle: false,
      activeReqId: null,
    };

    worker.on("message", (msg: TileWorkerResponse) => {
      const reqId = msg.reqId;
      const job = this.activeJobsByReqId.get(reqId);
      this.activeJobsByReqId.delete(reqId);
      slot.busy = false;
      slot.activeReqId = null;

      if (job) {
        if (msg.ok && msg.binaryBuffer) {
          job.resolve(new Uint8Array(msg.binaryBuffer));
        } else {
          job.reject(new Error(msg.error ?? "Tile worker failed without message"));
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
          job.reject(new Error(reason));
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
      idleSlot.busy = true;
      idleSlot.activeReqId = job.reqId;
      this.activeJobsByReqId.set(job.reqId, job);
      idleSlot.worker.postMessage(job.payload);
    }
  }

  async shutdown(): Promise<void> {
    if (this.isShuttingDown) return;
    this.isShuttingDown = true;

    while (this.queue.length > 0) {
      const job = this.queue.shift()!;
      job.reject(new Error("TILE_POOL_SHUTDOWN"));
    }

    for (const [reqId, job] of this.activeJobsByReqId) {
      this.activeJobsByReqId.delete(reqId);
      job.reject(new Error("TILE_POOL_SHUTDOWN"));
    }

    const toTerminate = [...this.workers.values()];
    this.workers.clear();
    await Promise.allSettled(toTerminate.map((slot) => slot.worker.terminate()));
    this.memoryCache.clear();
    this.memoryCacheBytes = 0;
    this.topAtlasCache.clear();
    this.inFlightByKey.clear();
    this.inFlightAtlas.clear();
  }
}
