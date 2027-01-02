import { parentPort, workerData } from "node:worker_threads";
import type { DimensionId, WorldMapRenderMode, WorldMapZoomLevel } from "@renoblock/contracts";
import {
  renderSingleRegionPyramidEntry,
  renderWorldMapTile,
  WorldMapTileCancelledError,
} from "@renoblock/io";
import {
  buildStatic3DBlockAtlas,
  buildWorldMapPalette,
  Chunk3DResourceCache,
  ChunkMesh3DCancelledError,
  createResourceStack,
  loadPackLayer,
  meshWorldChunk3D,
  resolveWorldMapBlockEmission,
  resolveWorldMapBlockKind,
  type PackAssetLayer,
  type ResolvedResourceStack,
  type SerializedStatic3DAtlasMeta,
  type WorldMapBlockKind,
  type WorldMapBlockVisual,
  type WorldMapPalette,
} from "@renoblock/render";

export const WORLD_MAP_PALETTE_BIOME_LIST: readonly string[] = [
  "plains",
  "sunflower_plains",
  "meadow",
  "cherry_grove",
  "forest",
  "flower_forest",
  "birch_forest",
  "old_growth_birch_forest",
  "dark_forest",
  "pale_garden",
  "taiga",
  "old_growth_spruce_taiga",
  "old_growth_pine_taiga",
  "snowy_taiga",
  "snowy_plains",
  "ice_spikes",
  "grove",
  "snowy_slopes",
  "frozen_peaks",
  "jagged_peaks",
  "stony_peaks",
  "windswept_hills",
  "windswept_forest",
  "windswept_gravelly_hills",
  "swamp",
  "mangrove_swamp",
  "jungle",
  "bamboo_jungle",
  "sparse_jungle",
  "savanna",
  "savanna_plateau",
  "windswept_savanna",
  "desert",
  "badlands",
  "wooded_badlands",
  "eroded_badlands",
  "warm_ocean",
  "lukewarm_ocean",
  "deep_lukewarm_ocean",
  "ocean",
  "deep_ocean",
  "cold_ocean",
  "deep_cold_ocean",
  "frozen_ocean",
  "deep_frozen_ocean",
  "river",
  "frozen_river",
  "beach",
  "snowy_beach",
  "stony_shore",
  "mushroom_fields",
  "lush_caves",
  "dripstone_caves",
  "deep_dark",
  "nether_wastes",
  "crimson_forest",
  "warped_forest",
  "basalt_deltas",
  "soul_sand_valley",
  "the_end",
  "end_highlands",
  "end_midlands",
  "small_end_islands",
  "end_barrens",
  "the_void",
];

export interface CompactWorldMapPaletteSnapshot {
  readonly packFingerprint: string;
  readonly biomeNames: readonly string[];
  /** biomeCount * 12 bytes: [grassRGB, foliageRGB, waterRGB, dryFoliageRGB] per biome. */
  readonly biomeTintsRgb: Uint8Array;
  /** Short block IDs (without "minecraft:" prefix). */
  readonly blockIds: readonly string[];
  /**
   * 2 Uint32s per block:
   * - word0: r | (g << 8) | (b << 16) | (a << 24) (plains / untinted visual RGBA)
   * - word1: (topTexIndex & 0xFFFF) | ((defaultEmission & 0xF) << 16) | ((kindCode & 0x7) << 20)
   */
  readonly blockPacked: Uint32Array;
  /** Subset of short block IDs whose RGB depends on biome tint. */
  readonly tintedBlockIds: readonly string[];
  /** tintedBlockIds.length * biomeNames.length * 3 bytes: exact precomputed RGB per (tintedBlock, biome). */
  readonly tintedRgbByBiome: Uint8Array;
}

export interface TileWorkerSetPaletteMessage {
  readonly type: "set_palette";
  readonly packFingerprint: string;
  readonly snapshot: CompactWorldMapPaletteSnapshot;
}

export interface TileWorkerSetAtlas3DMessage {
  readonly type: "set_atlas_3d";
  readonly cacheKey: string;
  readonly meta: SerializedStatic3DAtlasMeta;
}

export interface TileWorkerMeshChunk3DRequest {
  readonly type: "mesh_chunk_3d";
  readonly reqId: number;
  readonly worldDir: string;
  readonly dimensionId: DimensionId;
  readonly dataVersion?: number;
  readonly chunkX: number;
  readonly chunkZ: number;
  readonly mode: "textured" | "semantic_clay";
  readonly hideFluids: boolean;
  readonly packFingerprint: string;
  readonly atlasCacheKey: string;
  readonly vanillaCacheZipPath?: string;
  readonly customPackPaths: readonly string[];
  readonly uncommittedEntries?: readonly (readonly [string, string | null])[];
}

export interface TileWorkerRenderRequest {
  readonly type: "render_tile";
  readonly reqId: number;
  readonly worldDir: string;
  readonly dimensionId: DimensionId;
  readonly dataVersion?: number;
  readonly tileX: number;
  readonly tileZ: number;
  readonly zoomLevel: WorldMapZoomLevel;
  readonly mode: WorldMapRenderMode;
  readonly cutY?: number;
  readonly includeTopTex: boolean;
  readonly packFingerprint: string;
  readonly vanillaCacheZipPath?: string;
  readonly customPackPaths: readonly string[];
  readonly uncommittedEntries?: readonly (readonly [string, string | null])[];
}

export interface TileWorkerRegionPyramidRequest {
  readonly type: "render_region_pyramid";
  readonly reqId: number;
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
}

export interface TileWorkerTopAtlasRequest {
  readonly type: "build_top_atlas";
  readonly reqId: number;
  readonly packFingerprint: string;
  readonly vanillaCacheZipPath?: string;
  readonly customPackPaths: readonly string[];
}

export type TileWorkerRequest =
  | TileWorkerRenderRequest
  | TileWorkerRegionPyramidRequest
  | TileWorkerTopAtlasRequest
  | TileWorkerSetPaletteMessage
  | TileWorkerSetAtlas3DMessage
  | TileWorkerMeshChunk3DRequest;

export interface TileWorkerRenderResponse {
  readonly type: "tile_result";
  readonly reqId: number;
  readonly ok: boolean;
  readonly binaryBuffer?: ArrayBuffer;
  readonly sampledChunkCount?: number;
  readonly populatedPixelCount?: number;
  readonly elapsedMs?: number;
  readonly error?: string;
}

export interface TileWorkerRegionPyramidResponse {
  readonly type: "region_pyramid_result";
  readonly reqId: number;
  readonly ok: boolean;
  readonly empty?: boolean;
  readonly rx: number;
  readonly rz: number;
  readonly mtimeMs?: number;
  readonly fileSize?: number;
  readonly minY?: number;
  readonly maxY?: number;
  readonly elapsedMs?: number;
  readonly colorRgbaBuffer?: ArrayBuffer;
  readonly surfaceHeightBuffer?: ArrayBuffer;
  readonly seabedHeightBuffer?: ArrayBuffer;
  readonly lightRgBuffer?: ArrayBuffer;
  readonly eligibility16Buffer?: ArrayBuffer;
  readonly error?: string;
}

export interface TileWorkerCancelledResponse {
  readonly type: "tile_cancelled";
  readonly reqId: number;
}

export interface TileWorkerTopAtlasResponse {
  readonly type: "top_atlas_result";
  readonly reqId: number;
  readonly ok: boolean;
  readonly binaryBuffer?: ArrayBuffer;
  readonly layerCount?: number;
  readonly error?: string;
}

export interface TileWorkerMeshChunk3DResponse {
  readonly type: "chunk_mesh_3d_result";
  readonly reqId: number;
  readonly ok: boolean;
  readonly binaryBuffer?: ArrayBuffer;
  readonly minY?: number;
  readonly maxY?: number;
  readonly sizeY?: number;
  readonly empty?: boolean;
  readonly opaqueQuads?: number;
  readonly transparentQuads?: number;
  readonly elapsedMs?: number;
  readonly error?: string;
}

export type TileWorkerResponse =
  | TileWorkerRenderResponse
  | TileWorkerRegionPyramidResponse
  | TileWorkerTopAtlasResponse
  | TileWorkerMeshChunk3DResponse
  | TileWorkerCancelledResponse;

type VisualResolverFn = (
  blockId: string,
  biomeId: string,
  properties?: Readonly<Record<string, string>>,
) => WorldMapBlockVisual;

const KIND_TABLE: readonly WorldMapBlockKind[] = [
  "solid",
  "air",
  "water",
  "seagrass",
  "glass",
  "foliage",
];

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

function stripMcNs(ref: string): string {
  return ref.startsWith("minecraft:") ? ref.slice("minecraft:".length) : ref;
}

function clampByte(n: number): number {
  return n <= 0 ? 0 : n >= 255 ? 255 : Math.round(n);
}

function getUnknownTintChannelOffset(shortId: string): number {
  if (WATER_BLOCKS.has(shortId) || shortId === "water_cauldron") return 6;
  if (shortId === "leaf_litter") return 9;
  if (GRASS_TINT_BLOCKS.has(shortId)) return 0;
  if (FOLIAGE_TINT_BLOCKS.has(shortId)) return 3;
  if (shortId.endsWith("_leaves") && !STATIC_LEAVES_SET.has(shortId)) return 3;
  return -1;
}

function isPropertyDependentEmission(shortId: string): boolean {
  return (
    shortId === "campfire" ||
    shortId === "soul_campfire" ||
    shortId === "redstone_lamp" ||
    shortId === "redstone_torch" ||
    shortId === "redstone_wall_torch" ||
    shortId === "furnace" ||
    shortId === "blast_furnace" ||
    shortId === "smoker" ||
    shortId === "redstone_ore" ||
    shortId === "deepslate_redstone_ore" ||
    shortId === "copper_bulb" ||
    shortId === "waxed_copper_bulb" ||
    shortId === "exposed_copper_bulb" ||
    shortId === "waxed_exposed_copper_bulb" ||
    shortId === "weathered_copper_bulb" ||
    shortId === "waxed_weathered_copper_bulb" ||
    shortId === "oxidized_copper_bulb" ||
    shortId === "waxed_oxidized_copper_bulb" ||
    shortId === "respawn_anchor" ||
    shortId === "cave_vines" ||
    shortId === "cave_vines_plant" ||
    shortId === "sea_pickle" ||
    shortId === "glow_lichen" ||
    shortId === "light" ||
    shortId === "trial_spawner" ||
    shortId === "vault" ||
    shortId === "candle" ||
    shortId.endsWith("_candle") ||
    shortId === "candle_cake" ||
    shortId.endsWith("_candle_cake")
  );
}

function deterministicFallbackRgb(shortId: string): readonly [number, number, number] {
  let h = 2166136261;
  for (let i = 0; i < shortId.length; i++) {
    h ^= shortId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const r = 92 + ((h >>> 0) % 72);
  const g = 92 + ((h >>> 8) % 72);
  const b = 92 + ((h >>> 16) % 72);
  return [r, g, b];
}

function buildVisualResolverFromSnapshot(snapshot: CompactWorldMapPaletteSnapshot): VisualResolverFn {
  const biomeCount = snapshot.biomeNames.length;
  const biomeIndexMap = new Map<string, number>();
  for (let i = 0; i < biomeCount; i++) {
    biomeIndexMap.set(snapshot.biomeNames[i]!, i);
  }

  const blockIndexMap = new Map<string, number>();
  for (let i = 0; i < snapshot.blockIds.length; i++) {
    blockIndexMap.set(snapshot.blockIds[i]!, i);
  }

  const tintedIndexMap = new Map<string, number>();
  for (let i = 0; i < snapshot.tintedBlockIds.length; i++) {
    tintedIndexMap.set(snapshot.tintedBlockIds[i]!, i);
  }

  const { blockPacked, tintedRgbByBiome, biomeTintsRgb } = snapshot;
  const visualCache = new Map<string, WorldMapBlockVisual>();

  return (
    blockId: string,
    biomeId: string,
    properties?: Readonly<Record<string, string>>,
  ): WorldMapBlockVisual => {
    const shortBlock = stripMcNs(blockId);
    const shortBiome = stripMcNs(biomeId || "plains");
    const cacheKey = `${shortBlock}|${shortBiome}`;

    let baseVis = visualCache.get(cacheKey);
    if (!baseVis) {
      const bIdx = blockIndexMap.get(shortBlock);
      if (bIdx !== undefined) {
        const w0 = blockPacked[bIdx * 2]!;
        const w1 = blockPacked[bIdx * 2 + 1]!;
        let r = w0 & 0xff;
        let g = (w0 >>> 8) & 0xff;
        let b = (w0 >>> 16) & 0xff;
        const a = (w0 >>> 24) & 0xff;
        const topTexIndex = w1 & 0xffff;
        const emission = (w1 >>> 16) & 0xf;
        const kind = KIND_TABLE[(w1 >>> 20) & 0x7] ?? "solid";

        const tIdx = tintedIndexMap.get(shortBlock);
        if (tIdx !== undefined && biomeCount > 0) {
          const bi = biomeIndexMap.get(shortBiome) ?? 0;
          const off = (tIdx * biomeCount + bi) * 3;
          r = tintedRgbByBiome[off]!;
          g = tintedRgbByBiome[off + 1]!;
          b = tintedRgbByBiome[off + 2]!;
        }

        baseVis = { r, g, b, a, topTexIndex, emission, kind };
      } else {
        const kind = resolveWorldMapBlockKind(shortBlock);
        const emission = resolveWorldMapBlockEmission(shortBlock);
        if (kind === "air") {
          baseVis = { r: 0, g: 0, b: 0, a: 0, topTexIndex: 0, emission, kind };
        } else {
          const fb = deterministicFallbackRgb(shortBlock);
          let r = fb[0];
          let g = fb[1];
          let b = fb[2];
          const tintOff = getUnknownTintChannelOffset(shortBlock);
          if (tintOff >= 0 && biomeCount > 0) {
            const bi = biomeIndexMap.get(shortBiome) ?? 0;
            const bo = bi * 12 + tintOff;
            r = clampByte((r * biomeTintsRgb[bo]!) / 255);
            g = clampByte((g * biomeTintsRgb[bo + 1]!) / 255);
            b = clampByte((b * biomeTintsRgb[bo + 2]!) / 255);
          }
          const a = kind === "water" ? 180 : kind === "glass" ? 128 : kind === "seagrass" ? 185 : 255;
          baseVis = { r, g, b, a, topTexIndex: 0, emission, kind };
        }
      }
      visualCache.set(cacheKey, baseVis);
    }

    if (properties && isPropertyDependentEmission(shortBlock)) {
      const emission = resolveWorldMapBlockEmission(shortBlock, properties);
      if (emission !== baseVis.emission) {
        return { ...baseVis, emission };
      }
    }
    return baseVis;
  };
}

const MAX_WORKER_PALETTES = 4;
const MAX_WORKER_3D_PACKS = 4;
const MAX_WORKER_3D_ATLASES = 8;
const MAX_WORKER_3D_RESOURCE_CACHES_PER_PACK = 8;

interface Worker3DPackCacheEntry {
  readonly stack: ResolvedResourceStack;
  readonly resourceCaches: Map<string, Chunk3DResourceCache>;
}

const snapshotResolverCache = new Map<string, VisualResolverFn>();
const paletteCache = new Map<string, WorldMapPalette>();
const pack3DCache = new Map<string, Worker3DPackCacheEntry>();
const atlasMeta3DByKey = new Map<string, SerializedStatic3DAtlasMeta>();

function buildWorkerResourceStack(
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

function installStaticAtlas3DMeta(cacheKey: string, meta: SerializedStatic3DAtlasMeta): void {
  if (atlasMeta3DByKey.has(cacheKey)) {
    atlasMeta3DByKey.delete(cacheKey);
  }
  while (atlasMeta3DByKey.size >= MAX_WORKER_3D_ATLASES) {
    const oldest = atlasMeta3DByKey.keys().next().value;
    if (oldest === undefined) break;
    atlasMeta3DByKey.delete(oldest);
  }
  atlasMeta3DByKey.set(cacheKey, meta);
}

function getOrBuild3DPackEntry(
  packFingerprint: string,
  vanillaCacheZipPath: string | undefined,
  customPackPaths: readonly string[],
): Worker3DPackCacheEntry {
  const existing = pack3DCache.get(packFingerprint);
  if (existing) {
    pack3DCache.delete(packFingerprint);
    pack3DCache.set(packFingerprint, existing);
    return existing;
  }

  const stack = buildWorkerResourceStack(vanillaCacheZipPath, customPackPaths);
  const entry: Worker3DPackCacheEntry = {
    stack,
    resourceCaches: new Map<string, Chunk3DResourceCache>(),
  };
  while (pack3DCache.size >= MAX_WORKER_3D_PACKS) {
    const oldest = pack3DCache.keys().next().value;
    if (oldest === undefined) break;
    pack3DCache.delete(oldest);
  }
  pack3DCache.set(packFingerprint, entry);
  return entry;
}

function getOrCreateWorker3DResourceCache(
  packEntry: Worker3DPackCacheEntry,
  atlasMeta: SerializedStatic3DAtlasMeta,
  mode: "textured" | "semantic_clay",
  dataVersion: number,
): Chunk3DResourceCache {
  const variantKey = `${atlasMeta.atlasKey}|${mode}|${dataVersion}`;
  const existing = packEntry.resourceCaches.get(variantKey);
  if (existing) {
    packEntry.resourceCaches.delete(variantKey);
    packEntry.resourceCaches.set(variantKey, existing);
    return existing;
  }
  const created = new Chunk3DResourceCache(packEntry.stack, atlasMeta, mode, dataVersion);
  while (packEntry.resourceCaches.size >= MAX_WORKER_3D_RESOURCE_CACHES_PER_PACK) {
    const oldest = packEntry.resourceCaches.keys().next().value;
    if (oldest === undefined) break;
    packEntry.resourceCaches.delete(oldest);
  }
  packEntry.resourceCaches.set(variantKey, created);
  return created;
}

function installPaletteSnapshot(packFingerprint: string, snapshot: CompactWorldMapPaletteSnapshot): void {
  const resolver = buildVisualResolverFromSnapshot(snapshot);
  if (snapshotResolverCache.has(packFingerprint)) {
    snapshotResolverCache.delete(packFingerprint);
  }
  while (snapshotResolverCache.size >= MAX_WORKER_PALETTES) {
    const oldest = snapshotResolverCache.keys().next().value;
    if (oldest === undefined) break;
    snapshotResolverCache.delete(oldest);
  }
  snapshotResolverCache.set(packFingerprint, resolver);
}

function getOrBuildLocalPalette(
  packFingerprint: string,
  vanillaCacheZipPath: string | undefined,
  customPackPaths: readonly string[],
): WorldMapPalette {
  const existing = paletteCache.get(packFingerprint);
  if (existing) {
    paletteCache.delete(packFingerprint);
    paletteCache.set(packFingerprint, existing);
    return existing;
  }

  const stack = buildWorkerResourceStack(vanillaCacheZipPath, customPackPaths);
  const palette = buildWorldMapPalette(stack);
  while (paletteCache.size >= MAX_WORKER_PALETTES) {
    const oldest = paletteCache.keys().next().value;
    if (oldest === undefined) break;
    paletteCache.delete(oldest);
  }
  paletteCache.set(packFingerprint, palette);
  return palette;
}

function getVisualResolver(
  packFingerprint: string,
  vanillaCacheZipPath: string | undefined,
  customPackPaths: readonly string[],
): VisualResolverFn {
  const shared = snapshotResolverCache.get(packFingerprint);
  if (shared) {
    // LRU promote
    snapshotResolverCache.delete(packFingerprint);
    snapshotResolverCache.set(packFingerprint, shared);
    return shared;
  }
  // Graceful fallback if worker was invoked without a prior set_palette broadcast
  return getOrBuildLocalPalette(packFingerprint, vanillaCacheZipPath, customPackPaths).resolveVisual;
}

function copyToArrayBuffer(view: ArrayBufferView): ArrayBuffer {
  const copy = new ArrayBuffer(view.byteLength);
  new Uint8Array(copy).set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
  return copy;
}

/**
 * Zero-copy transfer when `view` owns its entire `ArrayBuffer` (fresh per-tile allocation);
 * falls back to copying for subarrays or `SharedArrayBuffer`.
 * NEVER pass cached worker buffers (e.g. `palette.topAtlasBinary`) to this helper.
 */
function toOwnedArrayBuffer(view: ArrayBufferView): ArrayBuffer {
  if (
    view.byteOffset === 0 &&
    view.byteLength === view.buffer.byteLength &&
    view.buffer instanceof ArrayBuffer
  ) {
    return view.buffer;
  }
  return copyToArrayBuffer(view);
}

const rawWorkerData = workerData as { readonly cancelSab?: SharedArrayBuffer } | null | undefined;
const cancelView: Int32Array | null =
  rawWorkerData && rawWorkerData.cancelSab instanceof SharedArrayBuffer
    ? new Int32Array(rawWorkerData.cancelSab)
    : null;

const port = parentPort;
if (port) {
  port.on("message", (msg: TileWorkerRequest) => {
    if (msg.type === "set_palette") {
      try {
        installPaletteSnapshot(msg.packFingerprint, msg.snapshot);
      } catch {
        // Non-fatal: render_tile will gracefully fall back to local palette build if needed
      }
      return;
    }

    if (msg.type === "set_atlas_3d") {
      try {
        installStaticAtlas3DMeta(msg.cacheKey, msg.meta);
      } catch {
        // Non-fatal: mesh_chunk_3d will gracefully fall back to local static atlas build if needed
      }
      return;
    }

    void (async () => {
      if (msg.type === "build_top_atlas") {
        try {
          const palette = getOrBuildLocalPalette(
            msg.packFingerprint,
            msg.vanillaCacheZipPath,
            msg.customPackPaths,
          );
          const buf = copyToArrayBuffer(palette.topAtlasBinary);
          const res: TileWorkerTopAtlasResponse = {
            type: "top_atlas_result",
            reqId: msg.reqId,
            ok: true,
            binaryBuffer: buf,
            layerCount: palette.topAtlas.layerCount,
          };
          port.postMessage(res, [buf]);
        } catch (err) {
          const res: TileWorkerTopAtlasResponse = {
            type: "top_atlas_result",
            reqId: msg.reqId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
          port.postMessage(res);
        }
        return;
      }

      if (msg.type === "render_tile") {
        const jobId = msg.reqId;
        const shouldCancel = cancelView
          ? () => Atomics.load(cancelView, 0) === jobId
          : undefined;
        try {
          if (shouldCancel?.()) {
            throw new WorldMapTileCancelledError();
          }
          const visualResolver = getVisualResolver(
            msg.packFingerprint,
            msg.vanillaCacheZipPath,
            msg.customPackPaths,
          );
          const uncommittedDeltas =
            msg.uncommittedEntries && msg.uncommittedEntries.length > 0
              ? new Map<string, string | null>(msg.uncommittedEntries)
              : undefined;
          const rendered = await renderWorldMapTile({
            worldDir: msg.worldDir,
            dimensionId: msg.dimensionId,
            dataVersion: msg.dataVersion,
            tileX: msg.tileX,
            tileZ: msg.tileZ,
            zoomLevel: msg.zoomLevel,
            mode: msg.mode,
            cutY: msg.cutY,
            includeTopTex: msg.includeTopTex,
            visualResolver,
            uncommittedDeltas,
            shouldCancel,
          });
          const buf = toOwnedArrayBuffer(rendered.binary);
          const res: TileWorkerRenderResponse = {
            type: "tile_result",
            reqId: jobId,
            ok: true,
            binaryBuffer: buf,
            sampledChunkCount: rendered.sampledChunkCount,
            populatedPixelCount: rendered.populatedPixelCount,
            elapsedMs: rendered.elapsedMs,
          };
          port.postMessage(res, [buf]);
        } catch (err) {
          if (err instanceof WorldMapTileCancelledError) {
            const cancelled: TileWorkerCancelledResponse = {
              type: "tile_cancelled",
              reqId: jobId,
            };
            port.postMessage(cancelled);
            return;
          }
          const res: TileWorkerRenderResponse = {
            type: "tile_result",
            reqId: jobId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
          port.postMessage(res);
        }
        return;
      }

      if (msg.type === "render_region_pyramid") {
        const jobId = msg.reqId;
        const shouldCancel = cancelView
          ? () => Atomics.load(cancelView, 0) === jobId
          : undefined;
        try {
          if (shouldCancel?.()) {
            throw new WorldMapTileCancelledError();
          }
          const visualResolver = getVisualResolver(
            msg.packFingerprint,
            msg.vanillaCacheZipPath,
            msg.customPackPaths,
          );
          const rendered = await renderSingleRegionPyramidEntry({
            worldDir: msg.worldDir,
            dimensionId: msg.dimensionId,
            dataVersion: msg.dataVersion,
            rx: msg.rx,
            rz: msg.rz,
            mode: msg.mode,
            cutY: msg.cutY,
            visualResolver,
            shouldCancel,
          });
          if (rendered === null) {
            const res: TileWorkerRegionPyramidResponse = {
              type: "region_pyramid_result",
              reqId: jobId,
              ok: true,
              empty: true,
              rx: msg.rx,
              rz: msg.rz,
            };
            port.postMessage(res);
            return;
          }
          const { entry, elapsedMs } = rendered;
          const { level4 } = entry;
          const colorRgbaBuffer = toOwnedArrayBuffer(level4.colorRgba);
          const surfaceHeightBuffer = toOwnedArrayBuffer(level4.surfaceHeight);
          const seabedHeightBuffer = toOwnedArrayBuffer(level4.seabedHeight);
          const lightRgBuffer = toOwnedArrayBuffer(level4.lightRg);
          const eligibility16Buffer = toOwnedArrayBuffer(level4.eligibility16);
          const transferList: ArrayBuffer[] = [
            colorRgbaBuffer,
            surfaceHeightBuffer,
            seabedHeightBuffer,
            lightRgBuffer,
            eligibility16Buffer,
          ];
          const res: TileWorkerRegionPyramidResponse = {
            type: "region_pyramid_result",
            reqId: jobId,
            ok: true,
            rx: entry.rx,
            rz: entry.rz,
            mtimeMs: entry.mtimeMs,
            fileSize: entry.fileSize,
            minY: entry.minY,
            maxY: entry.maxY,
            elapsedMs,
            colorRgbaBuffer,
            surfaceHeightBuffer,
            seabedHeightBuffer,
            lightRgBuffer,
            eligibility16Buffer,
          };
          port.postMessage(res, transferList);
        } catch (err) {
          if (err instanceof WorldMapTileCancelledError) {
            const cancelled: TileWorkerCancelledResponse = {
              type: "tile_cancelled",
              reqId: jobId,
            };
            port.postMessage(cancelled);
            return;
          }
          const res: TileWorkerRegionPyramidResponse = {
            type: "region_pyramid_result",
            reqId: jobId,
            ok: false,
            rx: msg.rx,
            rz: msg.rz,
            error: err instanceof Error ? err.message : String(err),
          };
          port.postMessage(res);
        }
        return;
      }

      if (msg.type === "mesh_chunk_3d") {
        const jobId = msg.reqId;
        const shouldCancel = cancelView
          ? () => Atomics.load(cancelView, 0) === jobId
          : undefined;
        try {
          if (shouldCancel?.()) {
            throw new WorldMapTileCancelledError();
          }
          const packEntry = getOrBuild3DPackEntry(
            msg.packFingerprint,
            msg.vanillaCacheZipPath,
            msg.customPackPaths,
          );
          let atlasMeta = atlasMeta3DByKey.get(msg.atlasCacheKey);
          if (atlasMeta) {
            // LRU touch
            atlasMeta3DByKey.delete(msg.atlasCacheKey);
            atlasMeta3DByKey.set(msg.atlasCacheKey, atlasMeta);
          } else {
            const built = buildStatic3DBlockAtlas(packEntry.stack, msg.mode);
            atlasMeta = built.meta;
            installStaticAtlas3DMeta(msg.atlasCacheKey, atlasMeta);
          }

          const resourceCache =
            msg.dataVersion && msg.dataVersion > 0
              ? getOrCreateWorker3DResourceCache(packEntry, atlasMeta, msg.mode, msg.dataVersion)
              : undefined;

          const uncommittedDeltas =
            msg.uncommittedEntries && msg.uncommittedEntries.length > 0
              ? new Map<string, string | null>(msg.uncommittedEntries)
              : undefined;

          const rendered = meshWorldChunk3D({
            worldDir: msg.worldDir,
            dimensionId: msg.dimensionId,
            dataVersion: msg.dataVersion,
            chunkX: msg.chunkX,
            chunkZ: msg.chunkZ,
            mode: msg.mode,
            hideFluids: msg.hideFluids,
            stack: packEntry.stack,
            atlasMeta,
            resourceCache,
            uncommittedDeltas,
            shouldCancel,
          });

          const buf = toOwnedArrayBuffer(rendered.binary);
          const res: TileWorkerMeshChunk3DResponse = {
            type: "chunk_mesh_3d_result",
            reqId: jobId,
            ok: true,
            binaryBuffer: buf,
            minY: rendered.minY,
            maxY: rendered.maxY,
            sizeY: rendered.sizeY,
            empty: rendered.empty,
            opaqueQuads: rendered.opaqueQuads,
            transparentQuads: rendered.transparentQuads,
            elapsedMs: rendered.elapsedMs,
          };
          port.postMessage(res, [buf]);
        } catch (err) {
          if (
            err instanceof WorldMapTileCancelledError ||
            err instanceof ChunkMesh3DCancelledError
          ) {
            const cancelled: TileWorkerCancelledResponse = {
              type: "tile_cancelled",
              reqId: jobId,
            };
            port.postMessage(cancelled);
            return;
          }
          const res: TileWorkerMeshChunk3DResponse = {
            type: "chunk_mesh_3d_result",
            reqId: jobId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
          port.postMessage(res);
        }
      }
    })();
  });
}
