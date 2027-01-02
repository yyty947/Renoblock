import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import zlib from "node:zlib";
import { gzipSync } from "fflate";
import {
  encodeWorldMapTileBinary,
  isValidDimensionId,
  normalizeDimensionId,
  WORLD_MAP_ELIG_RED,
  WORLD_MAP_EMPTY_HEIGHT,
  WORLD_MAP_TILE_SIZE,
  type DimensionId,
  type WorldMapRenderMode,
  type WorldMapTileData,
} from "@renoblock/contracts";
import { gunzipConcatSafe } from "./gzip.js";
import { resolveDimensionSubdirs } from "./mca-reader.js";
import { readWorldMapLevelMetadata } from "./world-map-scanner.js";
import {
  renderWorldMapTile,
  WorldMapTileCancelledError,
  type WorldMapVisualResolver,
} from "./world-map-tile.js";

// ---------------------------------------------------------------------------
// Constants & Data Types
// ---------------------------------------------------------------------------

/** `"RBPY"` little-endian magic header for `.rbpy` region pyramid persistence files. */
export const REGION_PYRAMID_MAGIC = 0x59504252;
export const REGION_PYRAMID_VERSION = 1;

export const REGION_PYRAMID_LEVEL4_SIZE = 128 as const;
export const REGION_PYRAMID_ELIG_SIDE = 16 as const;
export const REGION_PYRAMID_ELIG_BYTES = REGION_PYRAMID_ELIG_SIDE * REGION_PYRAMID_ELIG_SIDE; // 256
export const DEFAULT_REGION_PYRAMID_MAX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024; // 128 MiB

const MCA_FULL_HEADER_BYTES = 8192;
const VALID_SURFACE_HEIGHT_THRESHOLD = -32000;

const RBPY_FILE_HEADER_BYTES = 16;
const RBPY_ENTRY_HEADER_BYTES = 32;
const LEVEL4_PIXEL_COUNT = REGION_PYRAMID_LEVEL4_SIZE * REGION_PYRAMID_LEVEL4_SIZE; // 16,384
const LEVEL4_COLOR_BYTES = LEVEL4_PIXEL_COUNT * 4; // 65,536
const LEVEL4_HEIGHT_BYTES = LEVEL4_PIXEL_COUNT * 2; // 32,768
const LEVEL4_LIGHT_BYTES = LEVEL4_PIXEL_COUNT * 2; // 32,768

/** Fixed uncompressed byte size per region entry in `.rbpy` (32 + 256 + 65,536 + 32,768 + 32,768 + 32,768 = 164,128). */
export const REGION_PYRAMID_ENTRY_BYTES =
  RBPY_ENTRY_HEADER_BYTES +
  REGION_PYRAMID_ELIG_BYTES +
  LEVEL4_COLOR_BYTES +
  LEVEL4_HEIGHT_BYTES +
  LEVEL4_HEIGHT_BYTES +
  LEVEL4_LIGHT_BYTES;

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER_FATAL = new TextDecoder("utf-8", { fatal: true });

export type RegionPyramidZoom = 4 | 8 | 16;
export type RegionPyramidLevelSize = 128 | 64 | 32;

export interface RegionPyramidLevelData {
  readonly size: RegionPyramidLevelSize;
  /** `size * size * 4` RGBA base color bytes. */
  readonly colorRgba: Uint8Array;
  /** `size * size` Int16 top surface height (`WORLD_MAP_EMPTY_HEIGHT` for empty). */
  readonly surfaceHeight: Int16Array;
  /** `size * size` Int16 seabed height (`WORLD_MAP_EMPTY_HEIGHT` for empty). */
  readonly seabedHeight: Int16Array;
  /** `size * size * 2` RG8 light bytes (`R = blockLight*17, G = skyLight*17`). */
  readonly lightRg: Uint8Array;
  /** `16 * 16 = 256` bytes (1 cell per 2x2 chunk block, worst-severity RED=3 > YELLOW=2 > GREEN=1 > EMPTY=0). */
  readonly eligibility16: Uint8Array;
}

export interface RegionPyramidEntry {
  readonly rx: number;
  readonly rz: number;
  readonly mtimeMs: number;
  readonly fileSize: number;
  readonly minY: number;
  readonly maxY: number;
  /** Exact zoom=4 (`128x128`, 4 blocks/px) representation of one `r.<rx>.<rz>.mca` region. */
  readonly level4: RegionPyramidLevelData;
  /** Lazily derived `64x64` zoom=8 pyramid level. */
  level8?: RegionPyramidLevelData;
  /** Lazily derived `32x32` zoom=16 pyramid level. */
  level16?: RegionPyramidLevelData;
}

export interface RegionPyramidFileMeta {
  readonly worldId: string;
  readonly dimensionId: DimensionId;
  readonly mode: WorldMapRenderMode;
  readonly cutY?: number;
  readonly packFingerprint: string;
}

export interface DecodedRegionPyramidFile {
  readonly meta: RegionPyramidFileMeta;
  readonly entries: Map<string, RegionPyramidEntry>;
}

export interface RenderSingleRegionPyramidEntryOptions {
  readonly worldDir: string;
  readonly dimensionId?: DimensionId | string;
  readonly dataVersion?: number;
  readonly rx: number;
  readonly rz: number;
  readonly mode?: WorldMapRenderMode;
  readonly cutY?: number;
  readonly visualResolver?: WorldMapVisualResolver;
  readonly maxChunkDecompressedBytes?: number;
  readonly opaqueSeagrass?: boolean;
  readonly shouldCancel?: () => boolean;
}

export interface RenderSingleRegionPyramidEntryResult {
  readonly entry: RegionPyramidEntry;
  readonly sampledChunkCount: number;
  readonly populatedPixelCount: number;
  readonly elapsedMs: number;
}

export interface AssembleTileFromRegionPyramidOptions {
  readonly zoomLevel: RegionPyramidZoom;
  readonly tileX: number;
  readonly tileZ: number;
  readonly minY: number;
  readonly maxY: number;
  readonly getRegion: (rx: number, rz: number) => RegionPyramidEntry | undefined;
}

export interface AssembleTileFromRegionPyramidResult {
  readonly tile: WorldMapTileData;
  readonly binary: Uint8Array;
  readonly hitRegionCount: number;
}

/** Canonical `"rx,rz"` lookup key used in `DecodedRegionPyramidFile.entries`. */
export function regionPyramidKey(rx: number, rz: number): string {
  return `${Math.trunc(rx)},${Math.trunc(rz)}`;
}

// ---------------------------------------------------------------------------
// 1. Single-Region Exact Zoom=4 Renderer (`renderSingleRegionPyramidEntry`)
// ---------------------------------------------------------------------------

/**
 * Renders a single `.mca` region `(rx, rz)` into an exact `128x128` (`zoom=4`, 4 blocks/px = 512 blocks)
 * `RegionPyramidEntry` by delegating directly to `renderWorldMapTile` with zero duplicated rendering logic.
 * Returns `null` if `r.<rx>.<rz>.mca` does not exist or is smaller than the 8,192-byte MCA header.
 */
export async function renderSingleRegionPyramidEntry(
  opts: RenderSingleRegionPyramidEntryOptions,
): Promise<RenderSingleRegionPyramidEntryResult | null> {
  const t0 = performance.now();
  if (opts.shouldCancel?.()) {
    throw new WorldMapTileCancelledError();
  }
  if (!Number.isSafeInteger(opts.rx) || !Number.isSafeInteger(opts.rz)) {
    throw new RangeError(`Invalid region coordinates (${opts.rx}, ${opts.rz})`);
  }

  const resolvedWorldDir = path.resolve(opts.worldDir);
  const dimensionId = normalizeDimensionId(opts.dimensionId ?? "minecraft:overworld");
  let dataVersion = opts.dataVersion;
  if (dataVersion === undefined) {
    const meta = await readWorldMapLevelMetadata(resolvedWorldDir);
    dataVersion = meta.dataVersion;
  }
  if (opts.shouldCancel?.()) {
    throw new WorldMapTileCancelledError();
  }

  const { regionDir } = resolveDimensionSubdirs(
    resolvedWorldDir,
    dimensionId,
    dataVersion,
  );
  const mcaPath = path.join(regionDir, `r.${opts.rx}.${opts.rz}.mca`);

  let st: fs.Stats;
  try {
    st = fs.statSync(mcaPath);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size < MCA_FULL_HEADER_BYTES) {
    return null;
  }

  const mtimeMs = Math.round(st.mtimeMs);
  const fileSize = st.size;

  const rendered = await renderWorldMapTile({
    worldDir: resolvedWorldDir,
    dimensionId,
    ...(dataVersion !== undefined ? { dataVersion } : {}),
    tileX: opts.rx,
    tileZ: opts.rz,
    zoomLevel: 4,
    tileSize: REGION_PYRAMID_LEVEL4_SIZE,
    ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
    ...(opts.cutY !== undefined ? { cutY: opts.cutY } : {}),
    includeTopTex: false,
    ...(opts.visualResolver !== undefined ? { visualResolver: opts.visualResolver } : {}),
    ...(opts.maxChunkDecompressedBytes !== undefined
      ? { maxChunkDecompressedBytes: opts.maxChunkDecompressedBytes }
      : {}),
    ...(opts.opaqueSeagrass !== undefined ? { opaqueSeagrass: opts.opaqueSeagrass } : {}),
    ...(opts.shouldCancel !== undefined ? { shouldCancel: opts.shouldCancel } : {}),
  });

  const level4: RegionPyramidLevelData = {
    size: REGION_PYRAMID_LEVEL4_SIZE,
    colorRgba: rendered.tile.colorRgba,
    surfaceHeight: rendered.tile.surfaceHeight!,
    seabedHeight: rendered.tile.seabedHeight!,
    lightRg: rendered.tile.lightRg!,
    eligibility16: rendered.tile.eligibilityGrid,
  };

  const entry: RegionPyramidEntry = {
    rx: opts.rx,
    rz: opts.rz,
    mtimeMs,
    fileSize,
    minY: rendered.tile.minY,
    maxY: rendered.tile.maxY,
    level4,
  };

  const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
  return {
    entry,
    sampledChunkCount: rendered.sampledChunkCount,
    populatedPixelCount: rendered.populatedPixelCount,
    elapsedMs,
  };
}

// ---------------------------------------------------------------------------
// 2. Fast <0.15ms 2x2 Region Level Downsampling
// ---------------------------------------------------------------------------

function medianOfValidHeights(
  count: number,
  h0: number,
  h1: number,
  h2: number,
  h3: number,
): number {
  if (count === 1) return h0;
  if (count === 2) return h0 >= h1 ? h0 : h1;
  if (count === 3) {
    let a = h0;
    let b = h1;
    let c = h2;
    if (a > b) {
      const t = a;
      a = b;
      b = t;
    }
    if (b > c) {
      const t = b;
      b = c;
      c = t;
    }
    if (a > b) {
      const t = a;
      a = b;
      b = t;
    }
    return b;
  }
  let a = h0;
  let b = h1;
  let c = h2;
  let d = h3;
  if (a > b) {
    const t = a;
    a = b;
    b = t;
  }
  if (c > d) {
    const t = c;
    c = d;
    d = t;
  }
  if (a > c) {
    const t = a;
    a = c;
    c = t;
  }
  if (b > d) {
    const t = b;
    b = d;
    d = t;
  }
  return (b + c) >> 1;
}

/**
 * Fast `<0.15ms` 2x2 valid-pixel box filter (`128->64` or `64->32`) matching
 * `downsampleFourRbt2TilesToParent` filtering semantics exactly:
 * - Valid pixel: `surfaceHeight[idx] > -32000`
 * - Color RGBA: rounded mean of valid pixels
 * - Surface / seabed height: median of valid pixels, clamping `seabed <= surface`
 * - Light RG: max `blockLight`, rounded mean `skyLight`
 * - `eligibility16`: preserved unchanged (256B, folded during tile assembly)
 */
export function downsampleRegionLevel2x2(
  src: RegionPyramidLevelData,
): RegionPyramidLevelData {
  const srcSize = src.size;
  if (srcSize !== 128 && srcSize !== 64) {
    throw new RangeError(
      `downsampleRegionLevel2x2 expects size 128 or 64, got ${String(srcSize)}`,
    );
  }
  const srcPixels = srcSize * srcSize;
  if (
    src.colorRgba.length !== srcPixels * 4 ||
    src.surfaceHeight.length !== srcPixels ||
    src.seabedHeight.length !== srcPixels ||
    src.lightRg.length !== srcPixels * 2 ||
    src.eligibility16.length !== REGION_PYRAMID_ELIG_BYTES
  ) {
    throw new RangeError(
      `downsampleRegionLevel2x2 buffer length mismatch for size ${srcSize}`,
    );
  }

  const dstSize = (srcSize >>> 1) as 64 | 32;
  const dstPixels = dstSize * dstSize;
  const colorRgba = new Uint8Array(dstPixels * 4);
  const surfaceHeight = new Int16Array(dstPixels);
  const seabedHeight = new Int16Array(dstPixels);
  const lightRg = new Uint8Array(dstPixels * 2);

  surfaceHeight.fill(WORLD_MAP_EMPTY_HEIGHT);
  seabedHeight.fill(WORLD_MAP_EMPTY_HEIGHT);

  const cColor = src.colorRgba;
  const cSurf = src.surfaceHeight;
  const cBed = src.seabedHeight;
  const cLight = src.lightRg;

  for (let dz = 0; dz < dstSize; dz++) {
    const srcRow0 = dz * 2 * srcSize;
    const srcRow1 = srcRow0 + srcSize;
    const dstRow = dz * dstSize;

    for (let dx = 0; dx < dstSize; dx++) {
      const sx = dx * 2;
      const i0 = srcRow0 + sx;
      const i1 = i0 + 1;
      const i2 = srcRow1 + sx;
      const i3 = i2 + 1;

      let validCount = 0;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;
      let maxBl = 0;
      let sumSl = 0;

      let sh0 = 0;
      let sh1 = 0;
      let sh2 = 0;
      let sh3 = 0;
      let sb0 = 0;
      let sb1 = 0;
      let sb2 = 0;
      let sb3 = 0;

      const h0 = cSurf[i0]!;
      if (h0 > VALID_SURFACE_HEIGHT_THRESHOLD) {
        const cOff = i0 * 4;
        sumR += cColor[cOff]!;
        sumG += cColor[cOff + 1]!;
        sumB += cColor[cOff + 2]!;
        sumA += cColor[cOff + 3]!;
        sh0 = h0;
        sb0 = cBed[i0]!;
        const bl = cLight[i0 * 2]!;
        if (bl > maxBl) maxBl = bl;
        sumSl += cLight[i0 * 2 + 1]!;
        validCount++;
      }

      const h1 = cSurf[i1]!;
      if (h1 > VALID_SURFACE_HEIGHT_THRESHOLD) {
        const cOff = i1 * 4;
        sumR += cColor[cOff]!;
        sumG += cColor[cOff + 1]!;
        sumB += cColor[cOff + 2]!;
        sumA += cColor[cOff + 3]!;
        const b = cBed[i1]!;
        if (validCount === 0) {
          sh0 = h1;
          sb0 = b;
        } else {
          sh1 = h1;
          sb1 = b;
        }
        const bl = cLight[i1 * 2]!;
        if (bl > maxBl) maxBl = bl;
        sumSl += cLight[i1 * 2 + 1]!;
        validCount++;
      }

      const h2 = cSurf[i2]!;
      if (h2 > VALID_SURFACE_HEIGHT_THRESHOLD) {
        const cOff = i2 * 4;
        sumR += cColor[cOff]!;
        sumG += cColor[cOff + 1]!;
        sumB += cColor[cOff + 2]!;
        sumA += cColor[cOff + 3]!;
        const b = cBed[i2]!;
        if (validCount === 0) {
          sh0 = h2;
          sb0 = b;
        } else if (validCount === 1) {
          sh1 = h2;
          sb1 = b;
        } else {
          sh2 = h2;
          sb2 = b;
        }
        const bl = cLight[i2 * 2]!;
        if (bl > maxBl) maxBl = bl;
        sumSl += cLight[i2 * 2 + 1]!;
        validCount++;
      }

      const h3 = cSurf[i3]!;
      if (h3 > VALID_SURFACE_HEIGHT_THRESHOLD) {
        const cOff = i3 * 4;
        sumR += cColor[cOff]!;
        sumG += cColor[cOff + 1]!;
        sumB += cColor[cOff + 2]!;
        sumA += cColor[cOff + 3]!;
        const b = cBed[i3]!;
        if (validCount === 0) {
          sh0 = h3;
          sb0 = b;
        } else if (validCount === 1) {
          sh1 = h3;
          sb1 = b;
        } else if (validCount === 2) {
          sh2 = h3;
          sb2 = b;
        } else {
          sh3 = h3;
          sb3 = b;
        }
        const bl = cLight[i3 * 2]!;
        if (bl > maxBl) maxBl = bl;
        sumSl += cLight[i3 * 2 + 1]!;
        validCount++;
      }

      if (validCount === 0) continue;

      const dstIdx = dstRow + dx;
      const dstRgba = dstIdx * 4;
      const halfV = validCount >>> 1;
      colorRgba[dstRgba] = ((sumR + halfV) / validCount) | 0;
      colorRgba[dstRgba + 1] = ((sumG + halfV) / validCount) | 0;
      colorRgba[dstRgba + 2] = ((sumB + halfV) / validCount) | 0;
      colorRgba[dstRgba + 3] = ((sumA + halfV) / validCount) | 0;

      const outSurf = medianOfValidHeights(validCount, sh0, sh1, sh2, sh3);
      let outBed = medianOfValidHeights(validCount, sb0, sb1, sb2, sb3);
      if (outBed > outSurf) outBed = outSurf;
      surfaceHeight[dstIdx] = outSurf;
      seabedHeight[dstIdx] = outBed;

      lightRg[dstIdx * 2] = maxBl;
      lightRg[dstIdx * 2 + 1] = ((sumSl + halfV) / validCount) | 0;
    }
  }

  return {
    size: dstSize,
    colorRgba,
    surfaceHeight,
    seabedHeight,
    lightRg,
    eligibility16: src.eligibility16,
  };
}

/**
 * Returns the requested zoom level (`4 | 8 | 16`) for a `RegionPyramidEntry`, lazily deriving
 * and caching `level8` (`64x64`) from `level4` and `level16` (`32x32`) from `level8`.
 */
export function getRegionPyramidLevel(
  entry: RegionPyramidEntry,
  zoom: RegionPyramidZoom,
): RegionPyramidLevelData {
  if (zoom === 4) return entry.level4;
  if (zoom === 8) {
    if (!entry.level8) {
      entry.level8 = downsampleRegionLevel2x2(entry.level4);
    }
    return entry.level8;
  }
  if (zoom === 16) {
    if (!entry.level16) {
      const l8 = entry.level8 ?? (entry.level8 = downsampleRegionLevel2x2(entry.level4));
      entry.level16 = downsampleRegionLevel2x2(l8);
    }
    return entry.level16;
  }
  throw new RangeError(`Unsupported region pyramid zoom level: ${String(zoom)}`);
}

// ---------------------------------------------------------------------------
// 3. Ultra-Fast <0.5ms Tile Assembly (`assembleTileFromRegionPyramid`)
// ---------------------------------------------------------------------------

/**
 * Assembles a standard `256x256` `RBT2` tile at `zoom=4 | 8 | 16` in `<0.5ms` by row-blitting
 * cached per-region pyramid levels (`2x2` / `4x4` / `8x8` regions) and folding each region's
 * `16x16` `eligibility16` grid with worst-severity priority (`RED=3 > YELLOW=2 > GREEN=1 > EMPTY=0`).
 */
export function assembleTileFromRegionPyramid(
  opts: AssembleTileFromRegionPyramidOptions,
): AssembleTileFromRegionPyramidResult {
  const { zoomLevel, tileX, tileZ, minY, maxY, getRegion } = opts;
  if (zoomLevel !== 4 && zoomLevel !== 8 && zoomLevel !== 16) {
    throw new RangeError(
      `assembleTileFromRegionPyramid supports zoomLevel 4 | 8 | 16, got ${String(zoomLevel)}`,
    );
  }
  if (!Number.isSafeInteger(tileX) || !Number.isSafeInteger(tileZ)) {
    throw new RangeError(`Invalid tile coordinates (${tileX}, ${tileZ})`);
  }

  const tileSize = WORLD_MAP_TILE_SIZE; // 256
  const totalPixels = tileSize * tileSize; // 65,536
  const eligibilityGridSize = REGION_PYRAMID_ELIG_SIDE; // 16

  const colorRgba = new Uint8Array(totalPixels * 4);
  const surfaceHeight = new Int16Array(totalPixels);
  const seabedHeight = new Int16Array(totalPixels);
  const lightRg = new Uint8Array(totalPixels * 2);
  const eligibilityGrid = new Uint8Array(eligibilityGridSize * eligibilityGridSize);

  surfaceHeight.fill(WORLD_MAP_EMPTY_HEIGHT);
  seabedHeight.fill(WORLD_MAP_EMPTY_HEIGHT);

  const regionsPerAxis = zoomLevel >>> 1; // 4->2, 8->4, 16->8
  const subSize = tileSize / regionsPerAxis; // 128, 64, 32
  const eligBlock = regionsPerAxis; // 2, 4, 8
  const eligPerRegion = eligibilityGridSize / regionsPerAxis; // 8, 4, 2
  const baseRx = tileX * regionsPerAxis;
  const baseRz = tileZ * regionsPerAxis;

  let hitRegionCount = 0;

  for (let dz = 0; dz < regionsPerAxis; dz++) {
    const rz = baseRz + dz;
    const dstOffZ = dz * subSize;
    const dstEligOffZ = dz * eligPerRegion;

    for (let dx = 0; dx < regionsPerAxis; dx++) {
      const rx = baseRx + dx;
      const entry = getRegion(rx, rz);
      if (!entry) continue;
      hitRegionCount++;

      const level = getRegionPyramidLevel(entry, zoomLevel);
      const dstOffX = dx * subSize;

      // Fast row-wise native memcpy blit for all 4 raster channels
      const srcColor = level.colorRgba;
      const srcSurf = level.surfaceHeight;
      const srcBed = level.seabedHeight;
      const srcLight = level.lightRg;

      for (let row = 0; row < subSize; row++) {
        const srcPix0 = row * subSize;
        const srcPix1 = srcPix0 + subSize;
        const dstPix0 = (dstOffZ + row) * tileSize + dstOffX;
        colorRgba.set(srcColor.subarray(srcPix0 * 4, srcPix1 * 4), dstPix0 * 4);
        surfaceHeight.set(srcSurf.subarray(srcPix0, srcPix1), dstPix0);
        seabedHeight.set(srcBed.subarray(srcPix0, srcPix1), dstPix0);
        lightRg.set(srcLight.subarray(srcPix0 * 2, srcPix1 * 2), dstPix0 * 2);
      }

      // Fold region 16x16 eligibility16 into tile 16x16 eligibilityGrid (RED=3 > YELLOW=2 > GREEN=1 > EMPTY=0)
      const srcElig = level.eligibility16;
      const dstEligOffX = dx * eligPerRegion;
      for (let gz = 0; gz < eligPerRegion; gz++) {
        const srcZ0 = gz * eligBlock;
        const dstRow = (dstEligOffZ + gz) * eligibilityGridSize + dstEligOffX;
        for (let gx = 0; gx < eligPerRegion; gx++) {
          const srcX0 = gx * eligBlock;
          let worst = 0;
          for (let bz = 0; bz < eligBlock; bz++) {
            const rowBase = (srcZ0 + bz) * REGION_PYRAMID_ELIG_SIDE + srcX0;
            for (let bx = 0; bx < eligBlock; bx++) {
              const v = srcElig[rowBase + bx]!;
              if (v > worst) {
                worst = v;
                if (worst === WORLD_MAP_ELIG_RED) break;
              }
            }
            if (worst === WORLD_MAP_ELIG_RED) break;
          }
          eligibilityGrid[dstRow + gx] = worst;
        }
      }
    }
  }

  const tile: WorldMapTileData = {
    tileSize,
    zoomLevel,
    tileX,
    tileZ,
    minY,
    maxY,
    hasOverlayDelta: false,
    hasSynthesizedLight: false,
    eligibilityGridSize,
    eligibilityGrid,
    colorRgba,
    surfaceHeight,
    seabedHeight,
    lightRg,
  };

  const binary = encodeWorldMapTileBinary(tile);
  return { tile, binary, hitRegionCount };
}

// ---------------------------------------------------------------------------
// 4. Compact `.rbpy` Binary Persistence (`encodeRegionPyramidFile` / `decodeRegionPyramidFile`)
// ---------------------------------------------------------------------------

function validateRegionPyramidMeta(raw: unknown): RegionPyramidFileMeta | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.worldId !== "string" || obj.worldId.length === 0) return null;
  if (typeof obj.dimensionId !== "string" || !isValidDimensionId(obj.dimensionId)) return null;
  if (obj.mode !== "surface" && obj.mode !== "cave" && obj.mode !== "slice_y") return null;
  if (
    obj.cutY !== undefined &&
    (typeof obj.cutY !== "number" || !Number.isFinite(obj.cutY))
  ) {
    return null;
  }
  if (typeof obj.packFingerprint !== "string") return null;
  return {
    worldId: obj.worldId,
    dimensionId: obj.dimensionId,
    mode: obj.mode,
    ...(obj.cutY !== undefined ? { cutY: obj.cutY } : {}),
    packFingerprint: obj.packFingerprint,
  };
}

function isReadonlyEntryMap(
  entries: Iterable<RegionPyramidEntry> | ReadonlyMap<string, RegionPyramidEntry>,
): entries is ReadonlyMap<string, RegionPyramidEntry> {
  return (
    entries instanceof Map ||
    (typeof entries === "object" &&
      entries !== null &&
      typeof (entries as ReadonlyMap<string, RegionPyramidEntry>).get === "function" &&
      typeof (entries as ReadonlyMap<string, RegionPyramidEntry>).values === "function")
  );
}

/**
 * Serializes a world dimension's `level4` (`128x128`) region pyramid entries into a compact
 * gzip-1 `.rbpy` binary blob using aligned typed-array copies (no per-pixel DataView loops).
 */
export function encodeRegionPyramidFile(
  meta: RegionPyramidFileMeta,
  entries: Iterable<RegionPyramidEntry> | ReadonlyMap<string, RegionPyramidEntry>,
): Uint8Array {
  const cleanMeta: RegionPyramidFileMeta = {
    worldId: meta.worldId,
    dimensionId: normalizeDimensionId(meta.dimensionId),
    mode: meta.mode,
    ...(meta.cutY !== undefined ? { cutY: meta.cutY } : {}),
    packFingerprint: meta.packFingerprint,
  };
  const metaJsonBytes = UTF8_ENCODER.encode(JSON.stringify(cleanMeta));
  const metaPaddedLen = (metaJsonBytes.byteLength + 3) & ~3;

  const entryList: RegionPyramidEntry[] = [];
  if (isReadonlyEntryMap(entries)) {
    for (const e of entries.values()) entryList.push(e);
  } else {
    for (const e of entries) entryList.push(e);
  }
  // Deterministic spatial ordering improves gzip-1 ratio and makes output reproducible.
  entryList.sort((a, b) => a.rx - b.rx || a.rz - b.rz);

  const totalRawBytes =
    RBPY_FILE_HEADER_BYTES +
    metaPaddedLen +
    entryList.length * REGION_PYRAMID_ENTRY_BYTES;
  const raw = new Uint8Array(totalRawBytes);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);

  // 16-byte file header
  dv.setUint32(0, REGION_PYRAMID_MAGIC, true);
  dv.setUint16(4, REGION_PYRAMID_VERSION, true);
  dv.setUint16(6, 0, true); // flags
  dv.setUint32(8, entryList.length, true);
  dv.setUint32(12, metaJsonBytes.byteLength, true);

  let off = RBPY_FILE_HEADER_BYTES;
  raw.set(metaJsonBytes, off);
  off += metaPaddedLen;

  for (let i = 0; i < entryList.length; i++) {
    const entry = entryList[i]!;
    const lvl = entry.level4;
    if (
      lvl.size !== REGION_PYRAMID_LEVEL4_SIZE ||
      lvl.eligibility16.byteLength !== REGION_PYRAMID_ELIG_BYTES ||
      lvl.colorRgba.byteLength !== LEVEL4_COLOR_BYTES ||
      lvl.surfaceHeight.length !== LEVEL4_PIXEL_COUNT ||
      lvl.seabedHeight.length !== LEVEL4_PIXEL_COUNT ||
      lvl.lightRg.byteLength !== LEVEL4_LIGHT_BYTES
    ) {
      throw new RangeError(
        `Invalid level4 buffer dimensions for region (${entry.rx}, ${entry.rz})`,
      );
    }

    // 32-byte entry header
    dv.setInt32(off, entry.rx, true);
    dv.setInt32(off + 4, entry.rz, true);
    dv.setFloat64(off + 8, entry.mtimeMs, true);
    dv.setFloat64(off + 16, entry.fileSize, true);
    dv.setInt16(off + 24, entry.minY, true);
    dv.setInt16(off + 26, entry.maxY, true);
    dv.setUint32(off + 28, 0, true); // reserved
    off += RBPY_ENTRY_HEADER_BYTES;

    raw.set(lvl.eligibility16, off);
    off += REGION_PYRAMID_ELIG_BYTES;

    raw.set(lvl.colorRgba, off);
    off += LEVEL4_COLOR_BYTES;

    if (IS_LITTLE_ENDIAN) {
      raw.set(
        new Uint8Array(
          lvl.surfaceHeight.buffer,
          lvl.surfaceHeight.byteOffset,
          LEVEL4_HEIGHT_BYTES,
        ),
        off,
      );
      off += LEVEL4_HEIGHT_BYTES;
      raw.set(
        new Uint8Array(
          lvl.seabedHeight.buffer,
          lvl.seabedHeight.byteOffset,
          LEVEL4_HEIGHT_BYTES,
        ),
        off,
      );
      off += LEVEL4_HEIGHT_BYTES;
    } else {
      for (let p = 0; p < LEVEL4_PIXEL_COUNT; p++) {
        dv.setInt16(off + p * 2, lvl.surfaceHeight[p]!, true);
      }
      off += LEVEL4_HEIGHT_BYTES;
      for (let p = 0; p < LEVEL4_PIXEL_COUNT; p++) {
        dv.setInt16(off + p * 2, lvl.seabedHeight[p]!, true);
      }
      off += LEVEL4_HEIGHT_BYTES;
    }

    raw.set(lvl.lightRg, off);
    off += LEVEL4_LIGHT_BYTES;
  }

  return gzipSync(raw, { level: 1, mtime: 0 });
}

function verifySingleMemberGzipTrailer(
  gzipBytes: Uint8Array,
  raw: Uint8Array,
): boolean {
  if (gzipBytes.byteLength < 18) return false;
  const trailerView = new DataView(
    gzipBytes.buffer,
    gzipBytes.byteOffset + gzipBytes.byteLength - 8,
    8,
  );
  const expectedCrc = trailerView.getUint32(0, true);
  const expectedIsize = trailerView.getUint32(4, true);
  if ((raw.byteLength >>> 0) !== expectedIsize) return false;
  const actualCrc = zlib.crc32(raw) >>> 0;
  return actualCrc === expectedCrc;
}

/**
 * Safely decodes a gzip-compressed `.rbpy` binary file with a hard uncompressed byte cap
 * (default 128 MiB via `gunzipConcatSafe`), verifying RFC 1952 CRC32/ISIZE, magic, version,
 * metadata schema, and exact byte bounds. Returns `null` cleanly on any corrupt, truncated,
 * oversized, or version-mismatched input so callers can transparently rebuild.
 */
export function decodeRegionPyramidFile(
  bytes: Uint8Array,
  maxUncompressedBytes: number = DEFAULT_REGION_PYRAMID_MAX_UNCOMPRESSED_BYTES,
): DecodedRegionPyramidFile | null {
  try {
    if (
      !(bytes instanceof Uint8Array) ||
      bytes.byteLength < 20 ||
      bytes[0] !== 0x1f ||
      bytes[1] !== 0x8b
    ) {
      return null;
    }

    const raw = gunzipConcatSafe(bytes, maxUncompressedBytes);
    if (!verifySingleMemberGzipTrailer(bytes, raw)) {
      return null;
    }
    if (raw.byteLength < RBPY_FILE_HEADER_BYTES) {
      return null;
    }

    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const magic = dv.getUint32(0, true);
    if (magic !== REGION_PYRAMID_MAGIC) return null;

    const version = dv.getUint16(4, true);
    if (version !== REGION_PYRAMID_VERSION) return null;

    const flags = dv.getUint16(6, true);
    if (flags !== 0) return null;

    const entryCount = dv.getUint32(8, true);
    const metaJsonByteLen = dv.getUint32(12, true);
    if (
      metaJsonByteLen === 0 ||
      metaJsonByteLen > raw.byteLength - RBPY_FILE_HEADER_BYTES
    ) {
      return null;
    }

    const metaPaddedLen = (metaJsonByteLen + 3) & ~3;
    const entriesStart = RBPY_FILE_HEADER_BYTES + metaPaddedLen;
    if (entriesStart > raw.byteLength) return null;

    const remainingBytes = raw.byteLength - entriesStart;
    if (remainingBytes !== entryCount * REGION_PYRAMID_ENTRY_BYTES) {
      return null;
    }

    const metaJsonStr = UTF8_DECODER_FATAL.decode(
      raw.subarray(RBPY_FILE_HEADER_BYTES, RBPY_FILE_HEADER_BYTES + metaJsonByteLen),
    );
    const meta = validateRegionPyramidMeta(JSON.parse(metaJsonStr));
    if (!meta) return null;

    const entries = new Map<string, RegionPyramidEntry>();
    let off = entriesStart;

    for (let i = 0; i < entryCount; i++) {
      const rx = dv.getInt32(off, true);
      const rz = dv.getInt32(off + 4, true);
      const mtimeMs = dv.getFloat64(off + 8, true);
      const fileSize = dv.getFloat64(off + 16, true);
      const minY = dv.getInt16(off + 24, true);
      const maxY = dv.getInt16(off + 26, true);
      const reserved = dv.getUint32(off + 28, true);
      if (
        !Number.isFinite(mtimeMs) ||
        mtimeMs < 0 ||
        !Number.isFinite(fileSize) ||
        fileSize < 0 ||
        minY > maxY ||
        reserved !== 0
      ) {
        return null;
      }
      off += RBPY_ENTRY_HEADER_BYTES;

      const eligibility16 = raw.slice(off, off + REGION_PYRAMID_ELIG_BYTES);
      off += REGION_PYRAMID_ELIG_BYTES;

      const colorRgba = raw.slice(off, off + LEVEL4_COLOR_BYTES);
      off += LEVEL4_COLOR_BYTES;

      const surfaceHeight = new Int16Array(LEVEL4_PIXEL_COUNT);
      const seabedHeight = new Int16Array(LEVEL4_PIXEL_COUNT);
      if (IS_LITTLE_ENDIAN) {
        new Uint8Array(surfaceHeight.buffer).set(
          raw.subarray(off, off + LEVEL4_HEIGHT_BYTES),
        );
        off += LEVEL4_HEIGHT_BYTES;
        new Uint8Array(seabedHeight.buffer).set(
          raw.subarray(off, off + LEVEL4_HEIGHT_BYTES),
        );
        off += LEVEL4_HEIGHT_BYTES;
      } else {
        for (let p = 0; p < LEVEL4_PIXEL_COUNT; p++) {
          surfaceHeight[p] = dv.getInt16(off + p * 2, true);
        }
        off += LEVEL4_HEIGHT_BYTES;
        for (let p = 0; p < LEVEL4_PIXEL_COUNT; p++) {
          seabedHeight[p] = dv.getInt16(off + p * 2, true);
        }
        off += LEVEL4_HEIGHT_BYTES;
      }

      const lightRg = raw.slice(off, off + LEVEL4_LIGHT_BYTES);
      off += LEVEL4_LIGHT_BYTES;

      const entry: RegionPyramidEntry = {
        rx,
        rz,
        mtimeMs,
        fileSize,
        minY,
        maxY,
        level4: {
          size: REGION_PYRAMID_LEVEL4_SIZE,
          colorRgba,
          surfaceHeight,
          seabedHeight,
          lightRg,
          eligibility16,
        },
      };
      entries.set(regionPyramidKey(rx, rz), entry);
    }

    return { meta, entries };
  } catch {
    return null;
  }
}
