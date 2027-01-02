import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import zlib from "node:zlib";
import * as NBT from "nbtify";
import {
  makeBlockState,
  normalizeDimensionId,
  VoxelPresence,
  type BlockStateSpec,
  type Bounds3,
  type CanonicalVoxelIR,
  type CardinalDir,
  type ChunkDataState,
  type CoverageRegionSpec,
  type DesensitizedBlockEntityMeta,
  type DesensitizedEntityMeta,
  type DimensionId,
  type EntityPosAnchor,
  type ItemCategoryBucket,
  type OriginalSchematicFrame,
  type RawNbtSidecar,
  type Size3,
  type Vec3,
} from "@renoblock/contracts";
import {
  DEFAULT_MAX_DECOMPRESSED_BYTES,
  DecompressionLimitError,
  gunzipConcatSafe,
} from "./gzip.js";
import {
  assertValidVolumeBudget,
  DEFAULT_MAX_VOXELS,
  HARD_MAX_VOXELS,
  MAX_LITEMATIC_PALETTE_LENGTH,
} from "./litematic.js";
import {
  classifyItem,
  getVersionContext,
  isCanonicalAirBlockId,
  loadVersionSnapshotOrFallbackReadOnly,
  SUPPORTED_RENOVATION_DATA_VERSION,
  SUPPORTED_RENOVATION_VERSION_ID,
  type McVersionSnapshot,
} from "./snapshot.js";

const MCA_HEADER_BYTES = 8192;
const MCA_SECTOR_BYTES = 4096;
const MCA_CHUNKS_PER_REGION = 1024;
const DEFAULT_MAX_CHUNK_DECOMPRESSED_BYTES = 64 * 1024 * 1024; // 64 MiB anti-zip-bomb breaker per chunk
const DEFAULT_MAX_CHUNKS_PER_REGION_SAMPLE = 64;
const DEFAULT_MAX_TRACE_DEPTH = 64;
const AUTO_HEADER_CHECK_SMALL_FILE_BYTES = 64 * 1024;
const AUTO_HEADER_CHECK_SMALL_WORLD_MAX_FILES = 8;
const AUTO_HEADER_CHECK_SMALL_WORLD_MAX_BYTES = 16 * 1024 * 1024;
const SURFACE_SECTION_MIN_Y = 3; // sy >= 3 => Y >= 48

const MCA_FILENAME_RE = /^r\.(-?\d+)\.(-?\d+)\.mca$/;
const MCC_FILENAME_RE = /^c\.(-?\d+)\.(-?\d+)\.mcc$/;

const BYTE_FACING_3D: readonly CardinalDir[] = ["down", "up", "north", "south", "west", "east"];
const BYTE_FACING_2D: readonly CardinalDir[] = ["south", "west", "north", "east"];

const REDSTONE_COMPONENT_IDS: ReadonlySet<string> = new Set([
  "minecraft:redstone_wire",
  "minecraft:repeater",
  "minecraft:comparator",
  "minecraft:observer",
  "minecraft:piston",
  "minecraft:sticky_piston",
  "minecraft:redstone_torch",
  "minecraft:redstone_wall_torch",
  "minecraft:target",
  "minecraft:lever",
  "minecraft:hopper",
  "minecraft:redstone_block",
  // Codex C1 unified functional mechanisms
  "minecraft:crafter",
  "minecraft:daylight_detector",
  "minecraft:dispenser",
  "minecraft:dropper",
  "minecraft:calibrated_sculk_sensor",
  "minecraft:sculk_sensor",
  "minecraft:copper_bulb",
  "minecraft:waxed_copper_bulb",
  "minecraft:exposed_copper_bulb",
  "minecraft:waxed_exposed_copper_bulb",
  "minecraft:weathered_copper_bulb",
  "minecraft:waxed_weathered_copper_bulb",
  "minecraft:oxidized_copper_bulb",
  "minecraft:waxed_oxidized_copper_bulb",
  "minecraft:trial_spawner",
  "minecraft:tripwire_hook",
  "minecraft:tripwire",
  "minecraft:note_block",
  "minecraft:tnt",
]);

const WALL_SIGNAL_RECEIVER_IDS: ReadonlySet<string> = new Set([
  ...REDSTONE_COMPONENT_IDS,
  "minecraft:redstone_lamp",
]);

export function isMcaRedstoneComponentId(blockId: string): boolean {
  if (blockId.endsWith("_ore")) return false;
  return (
    REDSTONE_COMPONENT_IDS.has(blockId) ||
    blockId.endsWith("_button") ||
    blockId.endsWith("_pressure_plate") ||
    blockId.includes("copper_bulb") ||
    blockId.includes("sculk_sensor")
  );
}

function isMcaWallSignalReceiverId(blockId: string): boolean {
  if (blockId.endsWith("_ore")) return false;
  return isMcaRedstoneComponentId(blockId) || WALL_SIGNAL_RECEIVER_IDS.has(blockId);
}

export interface DimensionSubdirs {
  readonly dimensionId: DimensionId;
  readonly regionDir: string;
  readonly entitiesDir: string;
  readonly poiDir: string;
}

export interface WorldLevelMetadata {
  readonly levelName?: string;
  readonly dataVersion?: number;
  readonly versionName?: string;
  readonly playerPos?: Vec3;
  readonly playerDimension?: DimensionId;
  readonly spawnPos?: Vec3;
  readonly spawnDimension?: DimensionId;
}

/**
 * D-34 / P0-4 unified chunk stability classification & 3-tier player traffic light:
 * - `green`: `stable` (complete, same-version, modern format, no pending retrogen/upgrade; `blending_data` allowed!)
 * - `yellow`: `empty_slot | incomplete | retrogen_pending | legacy_unconverted` (read-only preview/reserve, never writable)
 * - `red`: `slot_mismatch | corrupt | unsupported_version` (hard read-only protection)
 */
export type ChunkStabilityState =
  | "stable"
  | "empty_slot"
  | "incomplete"
  | "retrogen_pending"
  | "legacy_unconverted"
  | "slot_mismatch"
  | "corrupt"
  | "unsupported_version";

export type ChunkTrafficLight = "green" | "yellow" | "red";

export interface ChunkEligibilityReport {
  readonly stability: ChunkStabilityState;
  readonly trafficLight: ChunkTrafficLight;
  readonly writable: boolean;
  readonly canFillAbsentSectionsAsAir: boolean;
  readonly status: string;
  readonly dataVersion: number;
  readonly hasBlendingData: boolean;
  readonly hasBelowZeroRetrogen: boolean;
  readonly hasLegacySections: boolean;
  readonly reason: string;
}

export interface RegionCoord {
  readonly rx: number;
  readonly rz: number;
}

export interface ScanWorldProgressEvent {
  readonly phase: "headers" | "sampling" | "done";
  readonly processedRegions: number;
  readonly totalRegions: number;
  readonly currentRegion?: string;
  readonly populatedChunkSlots: number;
  readonly corruptRegionCount: number;
  readonly elapsedMs: number;
}

export type RegionSamplingStrategy = "populated_first" | "spatially_dispersed";

export interface ScanWorldRegionsOptions {
  readonly dimensionId?: DimensionId | string;
  readonly sampleRegionCoords?: readonly RegionCoord[];
  readonly maxRegionsToSample?: number;
  readonly maxChunksPerRegion?: number;
  readonly inspectChunkHeaders?: boolean;
  readonly maxChunkDecompressedBytes?: number;
  readonly onProgress?: (event: ScanWorldProgressEvent) => void;
  /** Optional 0-based pagination offset into `regionSummaries` (Codex C6). Default: 0. */
  readonly regionOffset?: number;
  /** Optional page size cap for `regionSummaries` (omit to return all regions from `regionOffset`). */
  readonly regionLimit?: number;
  /** Region selection strategy when `maxRegionsToSample > 0` without explicit `sampleRegionCoords`. Default: `"populated_first"`. */
  readonly samplingStrategy?: RegionSamplingStrategy;
}

export type CorruptRegionReason =
  | "truncated_region_file"
  | "invalid_chunk_offset"
  | "external_mcc_chunk"
  | "unsupported_compression"
  | "corrupt_chunk_payload";

export interface CorruptRegionEntry {
  readonly fileName: string;
  readonly rx: number;
  readonly rz: number;
  readonly fileSizeBytes: number;
  readonly reason: CorruptRegionReason;
  readonly corruptChunkCount: number;
  readonly detail: string;
}

export interface RegionYBandSummary {
  readonly yRange: readonly [number, number];
  readonly nonAirSectionCount: number;
  readonly candidateBlockCounts: Readonly<Record<string, number>>;
}

export interface RegionPaletteSample {
  /** Palette matches are candidate hints only; never assert palette match == player base. */
  readonly candidateHintsOnly: true;
  readonly sampledChunkCount: number;
  readonly corruptChunkCount: number;
  readonly incompleteChunkCount: number;
  readonly dataVersions: Readonly<Record<string, number>>;
  readonly chunkStatusHistogram: Readonly<Record<string, number>>;
  readonly minNonAirY?: number;
  readonly maxNonAirY?: number;
  readonly surfaceYBand: RegionYBandSummary;
  readonly undergroundYBand: RegionYBandSummary;
  readonly candidateBlockCounts: Readonly<Record<string, number>>;
}

export interface RegionScanSummary {
  readonly fileName: string;
  readonly rx: number;
  readonly rz: number;
  readonly fileSizeBytes: number;
  readonly worldBoundsXZ: {
    readonly minX: number;
    readonly maxX: number;
    readonly minZ: number;
    readonly maxZ: number;
  };
  readonly populatedChunkSlots: number;
  readonly emptyChunkSlots: number;
  readonly corruptChunkSlots: number;
  readonly minTimestampSec: number | null;
  readonly maxTimestampSec: number | null;
  readonly isTruncatedFile: boolean;
  readonly sample?: RegionPaletteSample;
}

export interface ScanWorldRegionsResult {
  readonly worldDir: string;
  readonly dimensionId: DimensionId;
  readonly regionDir: string;
  readonly entitiesDir: string;
  readonly levelName?: string;
  readonly dataVersion?: number;
  readonly versionName?: string;
  readonly playerPos?: Vec3;
  readonly playerDimension?: DimensionId;
  readonly spawnPos?: Vec3;
  readonly spawnDimension?: DimensionId;
  readonly regionCount: number;
  /** Explicit total region denominator (always equal to total `.mca` files in dimension, unaffected by pagination). */
  readonly totalRegionCount: number;
  /** Number of regions whose chunk sections were palette-sampled in this call (numerator for `totalRegionCount`). */
  readonly sampledRegionCount: number;
  readonly regionOffset: number;
  readonly regionLimit: number | null;
  readonly hasMoreRegions: boolean;
  readonly nextRegionOffset: number | null;
  readonly samplingStrategy: RegionSamplingStrategy | "explicit_coords";
  readonly validRegionCount: number;
  readonly populatedChunkSlots: number;
  readonly emptyChunkSlots: number;
  readonly corruptRegions: readonly CorruptRegionEntry[];
  readonly regionSummaries: readonly RegionScanSummary[];
  readonly coverage: readonly CoverageRegionSpec[];
  readonly elapsedMs: number;
  readonly warnings: readonly string[];
}

export interface ExtractWorldWindowOptions {
  readonly dimensionId?: DimensionId | string;
  readonly maxVoxels?: number;
  readonly includeEntities?: boolean;
  readonly regionName?: string;
  readonly snapshot?: McVersionSnapshot;
  readonly maxChunkDecompressedBytes?: number;
}

export interface ExtractWorldWindowResult {
  readonly ir: CanonicalVoxelIR;
  readonly origin: Vec3;
  readonly dimensionId: DimensionId;
  readonly coverage: readonly CoverageRegionSpec[];
  readonly chunkStatusCounts: Readonly<Record<string, number>>;
  readonly incompleteChunkCount: number;
  readonly missingChunkSlotCount: number;
  readonly corruptChunkCount: number;
  readonly preservedEntityCount: number;
  readonly preservedBlockEntityCount: number;
  readonly preservedBlockTickCount: number;
  readonly preservedFluidTickCount: number;
  /** Sorted distinct DataVersions observed across chunks/level.dat when mixed-era chunks are present. */
  readonly mixedDataVersions?: readonly number[];
  /** Number of overlapping entity chunks that were truncated/corrupt/malformed (excludes 0-byte vanilla placeholders). */
  readonly corruptEntityChunkCount?: number;
  readonly warnings: readonly string[];
}

export type BoundaryDependencyKind =
  | "vertical_wall_signal_column"
  | "rail_corridor"
  | "redstone_circuit";

export type BoundaryTraceTerminationReason =
  | "receiver_found"
  | "natural_end"
  | "budget_exhausted"
  | "missing_chunk";

export interface RailBoundaryPortMetadata {
  /** Outward tangent direction as the track crosses the selection box boundary. */
  readonly direction: CardinalDir;
  /** Track vertical slope across the boundary exit. */
  readonly slope: "flat" | "ascending" | "descending";
  /** Exact Minecraft rail `shape` property at the entry block when present. */
  readonly entryShape?: string;
  /** Required vertical air clearance above the rail surface (2 blocks flat, 3 blocks sloped). */
  readonly requiredClearance: {
    readonly aboveBlocks: number;
    readonly minClearYWorld: number;
    readonly maxClearYWorld: number;
  };
}

export interface BoundaryDependency {
  readonly kind: BoundaryDependencyKind;
  readonly face: CardinalDir;
  readonly entryPosWorld: Vec3;
  readonly entryPosLocal: Vec3;
  readonly entryBlockId: string;
  readonly outsideLength: number;
  readonly terminalBlockId: string;
  readonly terminalPosWorld: Vec3;
  readonly hasObserverOrRedstoneReceiver: boolean;
  readonly truncatedByMissingChunk: boolean;
  readonly truncatedByBudget: boolean;
  readonly terminationReason: BoundaryTraceTerminationReason;
  readonly note: string;
  /** Populated on every `rail_corridor` dependency (Codex B5). */
  readonly railPort?: RailBoundaryPortMetadata;
}

export interface TraceOutOfBoxBoundaryDepsOptions {
  readonly dimensionId?: DimensionId | string;
  readonly maxTraceDepth?: number;
  readonly maxChunkDecompressedBytes?: number;
}

export interface TraceOutOfBoxBoundaryDepsResult {
  readonly dependencies: readonly BoundaryDependency[];
  readonly inspectedBoundaryBlocks: number;
  readonly outsideChunksLoaded: number;
  readonly truncatedByMissingChunkCount: number;
  readonly truncatedByBudgetCount: number;
  /** Total `rail_corridor` boundary ports detected across the 6 faces (Codex B5). */
  readonly railPortCount: number;
  /** Number of `rail_corridor` boundary ports truncated before confirmed end (`missing_chunk` or `budget_exhausted`). */
  readonly unverifiedRailPortCount: number;
}

// ---------------------------------------------------------------------------
// Dimension resolution & shared low-level helpers
// ---------------------------------------------------------------------------

function dimensionYLimits(dimensionId: DimensionId): readonly [number, number] {
  if (dimensionId === "minecraft:the_nether") return [0, 255];
  if (dimensionId === "minecraft:the_end") return [0, 255];
  return [-64, 319];
}

/** Java Edition 26.1+ DataVersion threshold where all dimensions moved under `dimensions/<ns>/<path>/`. */
export const JAVA_26_1_MIGRATED_DIMENSION_DATA_VERSION = 4780;

/**
 * Resolves read-only `region/`, `entities/`, and `poi/` subdirectories for any standard or custom dimension.
 * - Legacy (`dataVersion === undefined || dataVersion < 4780`): `region/`, `DIM-1/region`, `DIM1/region`, `dimensions/<ns>/<path>/region`.
 * - Java 26.1+ (`dataVersion >= 4780`): ALL dimensions (overworld/nether/end/custom) live under `dimensions/<ns>/<path>/{region,entities,poi}`.
 */
export function resolveDimensionSubdirs(
  worldDir: string,
  dimensionId?: DimensionId | string,
  dataVersion?: number,
): DimensionSubdirs {
  const normalized = normalizeDimensionId(dimensionId ?? "minecraft:overworld");
  const useMigrated261Layout =
    dataVersion !== undefined &&
    Number.isFinite(dataVersion) &&
    dataVersion >= JAVA_26_1_MIGRATED_DIMENSION_DATA_VERSION;

  if (!useMigrated261Layout) {
    if (normalized === "minecraft:overworld") {
      return {
        dimensionId: normalized,
        regionDir: path.join(worldDir, "region"),
        entitiesDir: path.join(worldDir, "entities"),
        poiDir: path.join(worldDir, "poi"),
      };
    }
    if (normalized === "minecraft:the_nether") {
      return {
        dimensionId: normalized,
        regionDir: path.join(worldDir, "DIM-1", "region"),
        entitiesDir: path.join(worldDir, "DIM-1", "entities"),
        poiDir: path.join(worldDir, "DIM-1", "poi"),
      };
    }
    if (normalized === "minecraft:the_end") {
      return {
        dimensionId: normalized,
        regionDir: path.join(worldDir, "DIM1", "region"),
        entitiesDir: path.join(worldDir, "DIM1", "entities"),
        poiDir: path.join(worldDir, "DIM1", "poi"),
      };
    }
  }

  const colonIdx = normalized.indexOf(":");
  const ns = normalized.slice(0, colonIdx);
  const dimPath = normalized.slice(colonIdx + 1);
  const pathSegments = dimPath.split("/");
  if (
    !ns ||
    ns === "." ||
    ns === ".." ||
    pathSegments.some((seg) => !seg || seg === "." || seg === "..")
  ) {
    throw new RangeError(`Unsafe custom DimensionId "${normalized}": invalid path segment`);
  }
  const baseDimDir = path.join(worldDir, "dimensions", ns, ...pathSegments);
  return {
    dimensionId: normalized,
    regionDir: path.join(baseDimDir, "region"),
    entitiesDir: path.join(baseDimDir, "entities"),
    poiDir: path.join(baseDimDir, "poi"),
  };
}

function floorDiv(n: number, d: number): number {
  return Math.floor(n / d);
}

function floorMod(n: number, d: number): number {
  return ((n % d) + d) % d;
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

function isAirBlockId(blockId: string): boolean {
  return isCanonicalAirBlockId(blockId);
}

function isChunkStatusFull(status: string): boolean {
  return status === "minecraft:full" || status === "full";
}

function isWallBlockId(blockId: string): boolean {
  return blockId.endsWith("_wall");
}

function isRailBlockId(blockId: string): boolean {
  return blockId === "minecraft:rail" || blockId.endsWith("_rail");
}

function validateBounds(bounds: Bounds3): Size3 {
  const coords = [
    bounds.min.x,
    bounds.min.y,
    bounds.min.z,
    bounds.max.x,
    bounds.max.y,
    bounds.max.z,
  ];
  for (const c of coords) {
    if (!Number.isSafeInteger(c)) {
      throw new RangeError(`Invalid bounds coordinate ${String(c)}: expected finite safe integer`);
    }
  }
  if (
    bounds.min.x > bounds.max.x ||
    bounds.min.y > bounds.max.y ||
    bounds.min.z > bounds.max.z
  ) {
    throw new RangeError(
      `Invalid inverted bounds: min=[${bounds.min.x},${bounds.min.y},${bounds.min.z}] > max=[${bounds.max.x},${bounds.max.y},${bounds.max.z}]`,
    );
  }
  return {
    x: bounds.max.x - bounds.min.x + 1,
    y: bounds.max.y - bounds.min.y + 1,
    z: bounds.max.z - bounds.min.z + 1,
  };
}

const IS_LITTLE_ENDIAN =
  new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;

function isZlibOutputLimitError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (code === "ERR_BUFFER_TOO_LARGE") return true;
  return err instanceof RangeError;
}

function unzlibSafe(input: Uint8Array, maxBytes: number): Uint8Array {
  try {
    return zlib.inflateSync(input, { maxOutputLength: maxBytes });
  } catch (err) {
    if (isZlibOutputLimitError(err)) {
      throw new DecompressionLimitError(maxBytes);
    }
    throw err;
  }
}

function gunzipSafe(input: Uint8Array, maxBytes: number): Uint8Array {
  try {
    return zlib.gunzipSync(input, { maxOutputLength: maxBytes });
  } catch (err) {
    if (isZlibOutputLimitError(err)) {
      throw new DecompressionLimitError(maxBytes);
    }
    throw err;
  }
}

async function readWorldLevelDat(
  worldDir: string,
  warnings: string[],
): Promise<WorldLevelMetadata> {
  const levelDatPath = path.join(worldDir, "level.dat");
  if (!fs.existsSync(levelDatPath)) return {};
  try {
    const rawBytes = new Uint8Array(fs.readFileSync(levelDatPath));
    let inflated: Uint8Array;
    if (rawBytes.length >= 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b) {
      try {
        inflated = gunzipSafe(rawBytes, DEFAULT_MAX_DECOMPRESSED_BYTES);
      } catch (err) {
        if (err instanceof DecompressionLimitError) throw err;
        inflated = gunzipConcatSafe(rawBytes, DEFAULT_MAX_DECOMPRESSED_BYTES);
      }
    } else {
      inflated = rawBytes;
    }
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
    const versionName =
      typeof versionObj?.Name === "string" ? versionObj.Name : undefined;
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
        playerDimension = normalizeDimensionId(playerObj.Dimension);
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
      spawnDimension = normalizeDimensionId(spawnObj.dimension);
    }
    if (spawnObj && spawnObj.pos && typeof (spawnObj.pos as { length?: number }).length === "number") {
      const arr = spawnObj.pos as ArrayLike<unknown>;
      if (arr.length >= 3) {
        const sx = toNum(arr[0], Number.NaN);
        const sy = toNum(arr[1], Number.NaN);
        const sz = toNum(arr[2], Number.NaN);
        if (Number.isFinite(sx) && Number.isFinite(sy) && Number.isFinite(sz)) {
          spawnPos = { x: Math.floor(sx), y: Math.floor(sy), z: Math.floor(sz) };
        }
      }
    } else if (data.SpawnX !== undefined && data.SpawnY !== undefined && data.SpawnZ !== undefined) {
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
  } catch (err) {
    warnings.push(`Failed to parse level.dat: ${err instanceof Error ? err.message : String(err)}`);
    return {};
  }
}

type ChunkPayloadInspectResult =
  | { readonly ok: true; readonly compressionType: number; readonly payload: Uint8Array }
  | {
      readonly ok: false;
      readonly state: "missing_slot" | "corrupt_or_unsupported";
      readonly reason: CorruptRegionReason | "missing_slot";
      readonly detail: string;
    };

function inspectChunkHeaderInRegionBuffer(
  buf: Buffer,
  lx: number,
  lz: number,
): ChunkPayloadInspectResult {
  if (buf.length < MCA_HEADER_BYTES) {
    return {
      ok: false,
      state: "corrupt_or_unsupported",
      reason: "truncated_region_file",
      detail: `truncated_region_file:${buf.length}B`,
    };
  }
  const slotIdx = lx + lz * 32;
  const loc = buf.readUInt32BE(slotIdx * 4);
  if (loc === 0) {
    return {
      ok: false,
      state: "missing_slot",
      reason: "missing_slot",
      detail: "missing_chunk_slot",
    };
  }
  const sectorOffset = loc >>> 8;
  const byteOffset = sectorOffset * MCA_SECTOR_BYTES;
  if (sectorOffset < 2 || byteOffset + 5 > buf.length) {
    return {
      ok: false,
      state: "corrupt_or_unsupported",
      reason: "invalid_chunk_offset",
      detail: `invalid_chunk_offset:sector=${sectorOffset},fileBytes=${buf.length}`,
    };
  }
  const length = buf.readUInt32BE(byteOffset);
  const compressionType = buf[byteOffset + 4]!;
  if ((compressionType & 0x80) !== 0) {
    return {
      ok: false,
      state: "corrupt_or_unsupported",
      reason: "external_mcc_chunk",
      detail: `external_mcc_chunk:compression=0x${compressionType.toString(16)}`,
    };
  }
  if (compressionType !== 1 && compressionType !== 2 && compressionType !== 3) {
    return {
      ok: false,
      state: "corrupt_or_unsupported",
      reason: "unsupported_compression",
      detail: `unsupported_compression:${compressionType}`,
    };
  }
  if (length <= 1 || byteOffset + 4 + length > buf.length) {
    return {
      ok: false,
      state: "corrupt_or_unsupported",
      reason: "corrupt_chunk_payload",
      detail: `truncated_chunk_payload:len=${length},offset=${byteOffset},fileBytes=${buf.length}`,
    };
  }
  return {
    ok: true,
    compressionType,
    payload: buf.subarray(byteOffset + 5, byteOffset + 4 + length),
  };
}

type DecodedChunkNbtResult =
  | { readonly ok: true; readonly nbt: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly state: "missing_slot" | "corrupt_or_unsupported";
      readonly reason: CorruptRegionReason | "missing_slot";
      readonly detail: string;
    };

async function decodeChunkNbtFromRegionBuffer(
  buf: Buffer,
  lx: number,
  lz: number,
  maxChunkDecompressedBytes: number,
): Promise<DecodedChunkNbtResult> {
  const inspected = inspectChunkHeaderInRegionBuffer(buf, lx, lz);
  if (!inspected.ok) return inspected;

  let raw: Uint8Array;
  try {
    if (inspected.compressionType === 2) {
      raw = unzlibSafe(inspected.payload, maxChunkDecompressedBytes);
    } else if (inspected.compressionType === 1) {
      raw = gunzipSafe(inspected.payload, maxChunkDecompressedBytes);
    } else {
      if (inspected.payload.byteLength > maxChunkDecompressedBytes) {
        throw new DecompressionLimitError(maxChunkDecompressedBytes);
      }
      raw = inspected.payload;
    }
  } catch (err) {
    return {
      ok: false,
      state: "corrupt_or_unsupported",
      reason: "corrupt_chunk_payload",
      detail: `decompress_error:${err instanceof Error ? err.message : String(err)}`,
    };
  }

  try {
    const parsed = await NBT.read(raw, {
      endian: "big",
      compression: null,
      bedrockLevel: false,
    });
    if (!parsed.data || typeof parsed.data !== "object") {
      return {
        ok: false,
        state: "corrupt_or_unsupported",
        reason: "corrupt_chunk_payload",
        detail: "nbt_root_not_compound",
      };
    }
    return { ok: true, nbt: parsed.data as Record<string, unknown> };
  } catch (err) {
    return {
      ok: false,
      state: "corrupt_or_unsupported",
      reason: "corrupt_chunk_payload",
      detail: `nbt_parse_error:${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function isStrictNbtInt(v: unknown): boolean {
  if (typeof v === "number") return Number.isSafeInteger(v);
  if (typeof v === "bigint") return true;
  if (v instanceof NBT.Int8 || v instanceof NBT.Int16 || v instanceof NBT.Int32) {
    return Number.isSafeInteger(v.valueOf());
  }
  return false;
}

/**
 * Unpacks MC Java 1.16+ non-spanning 64-bit `block_states.data` for a 16x16x16 section (4096 entries).
 * Single-entry palettes MUST omit `data` and fill all 4096 entries with index 0.
 * Multi-entry palettes MUST have exact `data.length === requiredLongs`.
 */
function unpackMcaSectionBlockStates(
  data: unknown,
  paletteLength: number,
): Uint16Array {
  if (!Number.isSafeInteger(paletteLength) || paletteLength < 1) {
    throw new RangeError(`Invalid MCA section palette length ${paletteLength}`);
  }
  const out = new Uint16Array(4096);
  if (paletteLength === 1) {
    if (data !== undefined) {
      throw new RangeError(
        `Corrupt MCA block_states: single-entry palette must omit data`,
      );
    }
    return out;
  }
  if (!(data instanceof BigInt64Array)) {
    throw new RangeError(
      `Missing or invalid MCA block_states.data for paletteLength=${paletteLength}`,
    );
  }
  const bitsPerEntry = Math.max(4, Math.ceil(Math.log2(paletteLength)));
  const entriesPerLong = Math.floor(64 / bitsPerEntry);
  const requiredLongs = Math.ceil(4096 / entriesPerLong);
  if (data.length !== requiredLongs) {
    throw new RangeError(
      `Corrupt MCA block_states.data length: got ${data.length} longs, expected exact ${requiredLongs} (paletteLength=${paletteLength}, bits=${bitsPerEntry})`,
    );
  }

  const u32 = new Uint32Array(data.buffer, data.byteOffset, requiredLongs * 2);
  const loOff = IS_LITTLE_ENDIAN ? 0 : 1;
  const hiOff = IS_LITTLE_ENDIAN ? 1 : 0;

  // Fast path for the dominant 4-bit case (paletteLength <= 16: 256 longs * 16 entries = 4096 exact)
  if (bitsPerEntry === 4) {
    if (paletteLength === 16) {
      for (let li = 0, idx = 0; li < 256; li++) {
        const base = li << 1;
        const lo = u32[base + loOff]!;
        const hi = u32[base + hiOff]!;
        out[idx] = lo & 0xf;
        out[idx + 1] = (lo >>> 4) & 0xf;
        out[idx + 2] = (lo >>> 8) & 0xf;
        out[idx + 3] = (lo >>> 12) & 0xf;
        out[idx + 4] = (lo >>> 16) & 0xf;
        out[idx + 5] = (lo >>> 20) & 0xf;
        out[idx + 6] = (lo >>> 24) & 0xf;
        out[idx + 7] = (lo >>> 28) & 0xf;
        out[idx + 8] = hi & 0xf;
        out[idx + 9] = (hi >>> 4) & 0xf;
        out[idx + 10] = (hi >>> 8) & 0xf;
        out[idx + 11] = (hi >>> 12) & 0xf;
        out[idx + 12] = (hi >>> 16) & 0xf;
        out[idx + 13] = (hi >>> 20) & 0xf;
        out[idx + 14] = (hi >>> 24) & 0xf;
        out[idx + 15] = (hi >>> 28) & 0xf;
        idx += 16;
      }
      return out;
    }
    for (let li = 0, idx = 0; li < 256; li++) {
      const base = li << 1;
      let w = u32[base + loOff]!;
      for (let j = 0; j < 8; j++, idx++) {
        const pIdx = w & 0xf;
        if (pIdx >= paletteLength) {
          throw new RangeError(
            `Corrupt MCA block_states: palette index ${pIdx} >= paletteLength ${paletteLength} at section voxel ${idx}`,
          );
        }
        out[idx] = pIdx;
        w >>>= 4;
      }
      w = u32[base + hiOff]!;
      for (let j = 0; j < 8; j++, idx++) {
        const pIdx = w & 0xf;
        if (pIdx >= paletteLength) {
          throw new RangeError(
            `Corrupt MCA block_states: palette index ${pIdx} >= paletteLength ${paletteLength} at section voxel ${idx}`,
          );
        }
        out[idx] = pIdx;
        w >>>= 4;
      }
    }
    return out;
  }

  // General fast 32-bit Uint32 unpacker for all non-spanning bit widths (5..30)
  const mask = (1 << bitsPerEntry) - 1;
  const loCount = Math.floor(32 / bitsPerEntry);
  const straddleBit = loCount * bitsPerEntry;
  const hasStraddle = straddleBit < 32 && loCount < entriesPerLong;
  const loRem = 32 - straddleBit;
  const hiConsume = bitsPerEntry - loRem;
  const hiCount = entriesPerLong - loCount - (hasStraddle ? 1 : 0);

  let idx = 0;
  for (let li = 0; li < requiredLongs && idx < 4096; li++) {
    const base = li << 1;
    let lo = u32[base + loOff]!;
    let hi = u32[base + hiOff]!;

    for (let j = 0; j < loCount && idx < 4096; j++, idx++) {
      const pIdx = lo & mask;
      if (pIdx >= paletteLength) {
        throw new RangeError(
          `Corrupt MCA block_states: palette index ${pIdx} >= paletteLength ${paletteLength} at section voxel ${idx}`,
        );
      }
      out[idx] = pIdx;
      lo >>>= bitsPerEntry;
    }

    if (hasStraddle && idx < 4096) {
      const pIdx = (lo | (hi << loRem)) & mask;
      if (pIdx >= paletteLength) {
        throw new RangeError(
          `Corrupt MCA block_states: palette index ${pIdx} >= paletteLength ${paletteLength} at section voxel ${idx}`,
        );
      }
      out[idx] = pIdx;
      idx++;
      hi >>>= hiConsume;
    }

    for (let j = 0; j < hiCount && idx < 4096; j++, idx++) {
      const pIdx = hi & mask;
      if (pIdx >= paletteLength) {
        throw new RangeError(
          `Corrupt MCA block_states: palette index ${pIdx} >= paletteLength ${paletteLength} at section voxel ${idx}`,
        );
      }
      out[idx] = pIdx;
      hi >>>= bitsPerEntry;
    }
  }
  return out;
}

function indexChunkSectionsStrict(
  nbt: Record<string, unknown>,
): Map<number, Record<string, unknown>> {
  let rawSections: unknown;
  if (nbt.sections !== undefined) {
    rawSections = nbt.sections;
  } else if (nbt.Sections !== undefined) {
    rawSections = nbt.Sections;
  } else if (nbt.Level && typeof nbt.Level === "object" && (nbt.Level as Record<string, unknown>).Sections !== undefined) {
    rawSections = (nbt.Level as Record<string, unknown>).Sections;
  } else {
    return new Map();
  }

  if (!Array.isArray(rawSections)) {
    throw new RangeError("Corrupt MCA chunk: sections field is not an array");
  }

  const map = new Map<number, Record<string, unknown>>();
  for (let i = 0; i < rawSections.length; i++) {
    const sec = rawSections[i];
    if (!sec || typeof sec !== "object" || Array.isArray(sec)) {
      throw new RangeError(`Corrupt MCA chunk: section[${i}] is not a compound object`);
    }
    const secObj = sec as Record<string, unknown>;
    if (!isStrictNbtInt(secObj.Y)) {
      throw new RangeError(`Corrupt MCA chunk: section[${i}] has missing or non-integer Y`);
    }
    const sy = toNum(secObj.Y, NaN);
    if (map.has(sy)) {
      throw new RangeError(`Corrupt MCA chunk: duplicate section Y=${sy}`);
    }
    map.set(sy, secObj);
  }
  return map;
}

function extractChunkStatus(nbt: Record<string, unknown>): string {
  if (typeof nbt.Status === "string" && nbt.Status.length > 0) return nbt.Status;
  const level = nbt.Level;
  if (level && typeof level === "object") {
    const st = (level as Record<string, unknown>).Status;
    if (typeof st === "string" && st.length > 0) return st;
  }
  return "unknown";
}

/** First Java 1.18 DataVersion introducing `sections[].block_states` (21w43a). */
const JAVA_1_18_MODERN_SECTIONS_DATA_VERSION = 2844;

function isLegacyPre118Section(sec: Record<string, unknown> | undefined): boolean {
  if (!sec || sec.block_states !== undefined) return false;
  return sec.Palette !== undefined || sec.BlockStates !== undefined || sec.Blocks !== undefined;
}

function getChunkTagContainer(nbt: Record<string, unknown>): Record<string, unknown> {
  if (nbt.Level && typeof nbt.Level === "object" && !Array.isArray(nbt.Level) && nbt.sections === undefined) {
    return nbt.Level as Record<string, unknown>;
  }
  return nbt;
}

function hasBelowZeroRetrogenTag(nbt: Record<string, unknown>): boolean {
  const c = getChunkTagContainer(nbt);
  return nbt.below_zero_retrogen !== undefined || c.below_zero_retrogen !== undefined;
}

function hasNonEmptyUpgradeDataTag(nbt: Record<string, unknown>): boolean {
  const c = getChunkTagContainer(nbt);
  for (const cand of [nbt.UpgradeData, c.UpgradeData]) {
    if (cand && typeof cand === "object" && !Array.isArray(cand) && Object.keys(cand as Record<string, unknown>).length > 0) {
      return true;
    }
  }
  return false;
}

function hasBlendingDataTag(nbt: Record<string, unknown>): boolean {
  const c = getChunkTagContainer(nbt);
  return nbt.blending_data !== undefined || c.blending_data !== undefined;
}

/**
 * Shared D-34 / P0-4 chunk stability & eligibility classifier.
 * Strictly separates "what can be decoded read-only" from "what is stable & eligible for editing/writing".
 * - Complete `blending_data` chunks WITHOUT `below_zero_retrogen` stay `stable` (`green`).
 * - Legacy pre-1.18 `Level.Sections` (`Palette`/`BlockStates`/`Blocks`), pending `below_zero_retrogen`,
 *   non-empty `UpgradeData`, or non-`full` chunks are classified `yellow` (NEVER fill absent sections as `AIR`!).
 * - Slot coordinate mismatches (`xPos !== cx || zPos !== cz`) or corrupt sections are `red`.
 */
export function classifyDecodedChunkEligibility(
  nbt: Record<string, unknown>,
  expectedCx: number,
  expectedCz: number,
  expectedDataVersion?: number,
): ChunkEligibilityReport {
  const chunkDv = toNum(nbt.DataVersion, 0);
  const status = extractChunkStatus(nbt);
  const hasBlendingData = hasBlendingDataTag(nbt);
  const hasBelowZeroRetrogen = hasBelowZeroRetrogenTag(nbt);
  const hasUpgradeData = hasNonEmptyUpgradeDataTag(nbt);

  const container = getChunkTagContainer(nbt);
  const rawXPos = nbt.xPos !== undefined ? nbt.xPos : container.xPos;
  const rawZPos = nbt.zPos !== undefined ? nbt.zPos : container.zPos;
  if (
    (rawXPos !== undefined && (!isStrictNbtInt(rawXPos) || toNum(rawXPos, NaN) !== expectedCx)) ||
    (rawZPos !== undefined && (!isStrictNbtInt(rawZPos) || toNum(rawZPos, NaN) !== expectedCz))
  ) {
    return {
      stability: "slot_mismatch",
      trafficLight: "red",
      writable: false,
      canFillAbsentSectionsAsAir: false,
      status,
      dataVersion: chunkDv,
      hasBlendingData,
      hasBelowZeroRetrogen,
      hasLegacySections: false,
      reason: `chunk_slot_mismatch:expected=(${expectedCx},${expectedCz}),actual=(${String(rawXPos)},${String(rawZPos)})`,
    };
  }

  let hasLegacySections = false;
  let sectionByY: Map<number, Record<string, unknown>>;
  try {
    sectionByY = indexChunkSectionsStrict(nbt);
    for (const sec of sectionByY.values()) {
      if (isLegacyPre118Section(sec)) {
        hasLegacySections = true;
        break;
      }
    }
  } catch (err) {
    return {
      stability: "corrupt",
      trafficLight: "red",
      writable: false,
      canFillAbsentSectionsAsAir: false,
      status,
      dataVersion: chunkDv,
      hasBlendingData,
      hasBelowZeroRetrogen,
      hasLegacySections: false,
      reason: `corrupt_sections:${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (hasLegacySections || (chunkDv > 0 && chunkDv < JAVA_1_18_MODERN_SECTIONS_DATA_VERSION) || (nbt.Level !== undefined && nbt.sections === undefined)) {
    return {
      stability: "legacy_unconverted",
      trafficLight: "yellow",
      writable: false,
      canFillAbsentSectionsAsAir: false,
      status,
      dataVersion: chunkDv,
      hasBlendingData,
      hasBelowZeroRetrogen,
      hasLegacySections: true,
      reason: `legacy_unconverted_chunk:dv=${chunkDv}`,
    };
  }

  if (chunkDv <= 0) {
    return {
      stability: "unsupported_version",
      trafficLight: "red",
      writable: false,
      canFillAbsentSectionsAsAir: false,
      status,
      dataVersion: 0,
      hasBlendingData,
      hasBelowZeroRetrogen,
      hasLegacySections: false,
      reason: "missing_chunk_data_version",
    };
  }

  if (expectedDataVersion !== undefined && expectedDataVersion > 0 && chunkDv !== expectedDataVersion) {
    return {
      stability: "unsupported_version",
      trafficLight: "red",
      writable: false,
      canFillAbsentSectionsAsAir: false,
      status,
      dataVersion: chunkDv,
      hasBlendingData,
      hasBelowZeroRetrogen,
      hasLegacySections: false,
      reason: `mismatched_chunk_data_version:${chunkDv}!=${expectedDataVersion}`,
    };
  }

  if (hasBelowZeroRetrogen) {
    return {
      stability: "retrogen_pending",
      trafficLight: "yellow",
      writable: false,
      canFillAbsentSectionsAsAir: false,
      status,
      dataVersion: chunkDv,
      hasBlendingData,
      hasBelowZeroRetrogen: true,
      hasLegacySections: false,
      reason: `below_zero_retrogen_pending:status=${status}`,
    };
  }

  if (hasUpgradeData) {
    return {
      stability: "retrogen_pending",
      trafficLight: "yellow",
      writable: false,
      canFillAbsentSectionsAsAir: false,
      status,
      dataVersion: chunkDv,
      hasBlendingData,
      hasBelowZeroRetrogen: false,
      hasLegacySections: false,
      reason: `upgrade_data_pending:status=${status}`,
    };
  }

  if (!isChunkStatusFull(status)) {
    return {
      stability: "incomplete",
      trafficLight: "yellow",
      writable: false,
      canFillAbsentSectionsAsAir: false,
      status,
      dataVersion: chunkDv,
      hasBlendingData,
      hasBelowZeroRetrogen: false,
      hasLegacySections: false,
      reason: `chunk_status:${status}`,
    };
  }

  return {
    stability: "stable",
    trafficLight: "green",
    writable: true,
    canFillAbsentSectionsAsAir: true,
    status,
    dataVersion: chunkDv,
    hasBlendingData,
    hasBelowZeroRetrogen: false,
    hasLegacySections: false,
    reason: "stable",
  };
}

function parsePaletteEntryToSpec(entry: unknown): BlockStateSpec {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new RangeError("Corrupt MCA block_states palette entry: expected compound object");
  }
  const obj = entry as Record<string, unknown>;
  if (typeof obj.Name !== "string" || obj.Name.length === 0) {
    throw new RangeError("Corrupt MCA block_states palette entry: missing non-empty string Name");
  }
  const blockId = obj.Name;
  const rawProps = obj.Properties;
  if (rawProps !== undefined) {
    if (!rawProps || typeof rawProps !== "object" || Array.isArray(rawProps)) {
      throw new RangeError(`Corrupt MCA block_states palette entry "${blockId}": Properties is not a compound`);
    }
    const strProps: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawProps as Record<string, unknown>)) {
      strProps[k] = String(v);
    }
    return makeBlockState(blockId, strProps);
  }
  return makeBlockState(blockId);
}

/**
 * Strictly validates and decodes a section's `block_states`.
 * - Returns `null` ONLY for valid absent sections or valid light-only boundary sections (`sec.block_states === undefined`).
 * - Throws `RangeError` for ANY corrupt `block_states` (non-compound, missing/empty palette,
 *   missing string `Name`, single-entry palette with `data`, or mismatched `data.length`).
 */
function decodeStrictSectionBlockStates(
  sec: Record<string, unknown> | undefined,
): { readonly palette: readonly BlockStateSpec[]; readonly indices: Uint16Array } | null {
  if (!sec || sec.block_states === undefined) return null;
  if (!sec.block_states || typeof sec.block_states !== "object" || Array.isArray(sec.block_states)) {
    throw new RangeError("Corrupt MCA section: block_states is not a compound object");
  }
  const bs = sec.block_states as Record<string, unknown>;
  if (!Array.isArray(bs.palette) || bs.palette.length === 0) {
    throw new RangeError("Corrupt MCA section: block_states present with missing or empty palette");
  }
  const palette: BlockStateSpec[] = [];
  for (let i = 0; i < bs.palette.length; i++) {
    palette.push(parsePaletteEntryToSpec(bs.palette[i]));
  }
  const indices = unpackMcaSectionBlockStates(bs.data, palette.length);
  return { palette, indices };
}

/**
 * Fast O(palette) header validation for `scanWorldRegionsProgressive` (same strict rules as
 * `decodeStrictSectionBlockStates`, without running the 4096-entry unpack loop).
 */
function validateSectionPaletteHeaderForScan(
  sec: Record<string, unknown>,
): readonly string[] | null {
  if (sec.block_states === undefined) return null;
  if (!sec.block_states || typeof sec.block_states !== "object" || Array.isArray(sec.block_states)) {
    throw new RangeError("Corrupt MCA section: block_states is not a compound object");
  }
  const bs = sec.block_states as Record<string, unknown>;
  if (!Array.isArray(bs.palette) || bs.palette.length === 0) {
    throw new RangeError("Corrupt MCA section: block_states present with missing or empty palette");
  }
  const blockIds: string[] = [];
  for (let i = 0; i < bs.palette.length; i++) {
    const entry = bs.palette[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new RangeError("Corrupt MCA block_states palette entry: expected compound object");
    }
    const name = (entry as Record<string, unknown>).Name;
    if (typeof name !== "string" || name.length === 0) {
      throw new RangeError("Corrupt MCA block_states palette entry: missing non-empty string Name");
    }
    blockIds.push(name);
  }
  if (blockIds.length === 1) {
    if (bs.data !== undefined) {
      throw new RangeError("Corrupt MCA block_states: single-entry palette must omit data");
    }
  } else {
    if (!(bs.data instanceof BigInt64Array)) {
      throw new RangeError(`Missing or invalid MCA block_states.data for paletteLength=${blockIds.length}`);
    }
    const bitsPerEntry = Math.max(4, Math.ceil(Math.log2(blockIds.length)));
    const entriesPerLong = Math.floor(64 / bitsPerEntry);
    const requiredLongs = Math.ceil(4096 / entriesPerLong);
    if (bs.data.length !== requiredLongs) {
      throw new RangeError(
        `Corrupt MCA block_states.data length: got ${bs.data.length} longs, expected exact ${requiredLongs}`,
      );
    }
  }
  return blockIds;
}

// ---------------------------------------------------------------------------
// Deep NBT clone, sidecar translation & desensitization (matches litematic.ts)
// ---------------------------------------------------------------------------

function deepCloneNbt<T>(val: T): T {
  if (val === null || typeof val !== "object") return val;
  if (val instanceof NBT.Int8) return new NBT.Int8(val.valueOf()) as unknown as T;
  if (val instanceof NBT.Int16) return new NBT.Int16(val.valueOf()) as unknown as T;
  if (val instanceof NBT.Int32) return new NBT.Int32(val.valueOf()) as unknown as T;
  if (val instanceof NBT.Float32) return new NBT.Float32(val.valueOf()) as unknown as T;
  if (val instanceof Int8Array) return new Int8Array(val) as unknown as T;
  if (val instanceof Int32Array) return new Int32Array(val) as unknown as T;
  if (val instanceof BigInt64Array) return new BigInt64Array(val) as unknown as T;
  if (Array.isArray(val)) return val.map((item) => deepCloneNbt(item)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    out[k] = deepCloneNbt(v);
  }
  return out as T;
}

function hasNonEmptySignLines(textCompound: unknown): boolean {
  if (!textCompound || typeof textCompound !== "object") return false;
  const messages = (textCompound as Record<string, unknown>).messages;
  if (!Array.isArray(messages)) return false;
  for (const m of messages) {
    if (typeof m === "string") {
      const trimmed = m.trim();
      if (trimmed !== "" && trimmed !== '""' && trimmed !== '{"text":""}') return true;
    } else if (m && typeof m === "object") {
      const txt = (m as Record<string, unknown>).text;
      if (typeof txt === "string" && txt.trim().length > 0) return true;
    }
  }
  return false;
}

function desensitizeBlockEntity(
  rawTe: Record<string, unknown>,
  localPos: Vec3,
  snapshot: McVersionSnapshot,
): DesensitizedBlockEntityMeta {
  const id = String(rawTe.id ?? "minecraft:unknown");
  const items = Array.isArray(rawTe.Items) ? (rawTe.Items as Record<string, unknown>[]) : [];
  const buckets: Partial<Record<ItemCategoryBucket, number>> = {};
  let filledSlots = 0;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const itemId = typeof item.id === "string" ? item.id : null;
    if (!itemId) continue;
    filledSlots++;
    const count = Math.max(1, toNum(item.count ?? item.Count, 1));
    const bucket = classifyItem(snapshot, itemId);
    buckets[bucket] = (buckets[bucket] ?? 0) + count;
  }
  const hasSingleItem = Boolean(rawTe.RecordItem || rawTe.Book || rawTe.item);
  const isNonEmpty = filledSlots > 0 || hasSingleItem;
  const hasSignText =
    hasNonEmptySignLines(rawTe.front_text) ||
    hasNonEmptySignLines(rawTe.back_text) ||
    Boolean(rawTe.Text1 || rawTe.Text2 || rawTe.Text3 || rawTe.Text4);

  return {
    id,
    pos: localPos,
    isNonEmpty,
    ...(filledSlots > 0 ? { filledSlots } : {}),
    hasSignText,
    ...(Object.keys(buckets).length > 0 ? { itemCategoryBuckets: buckets } : {}),
  };
}

function parseIntArrayPos(val: unknown): Vec3 | null {
  if (val instanceof Int32Array && val.length >= 3) {
    return { x: val[0]!, y: val[1]!, z: val[2]! };
  }
  if (Array.isArray(val) && val.length >= 3) {
    return { x: toNum(val[0]), y: toNum(val[1]), z: toNum(val[2]) };
  }
  return null;
}

function isEntityInsideBounds(rawEnt: Record<string, unknown>, bounds: Bounds3): boolean {
  const blockPos = parseIntArrayPos(rawEnt.block_pos);
  if (blockPos) {
    return (
      blockPos.x >= bounds.min.x &&
      blockPos.x <= bounds.max.x &&
      blockPos.y >= bounds.min.y &&
      blockPos.y <= bounds.max.y &&
      blockPos.z >= bounds.min.z &&
      blockPos.z <= bounds.max.z
    );
  }
  if (rawEnt.TileX !== undefined && rawEnt.TileY !== undefined && rawEnt.TileZ !== undefined) {
    const tx = toNum(rawEnt.TileX);
    const ty = toNum(rawEnt.TileY);
    const tz = toNum(rawEnt.TileZ);
    return (
      tx >= bounds.min.x &&
      tx <= bounds.max.x &&
      ty >= bounds.min.y &&
      ty <= bounds.max.y &&
      tz >= bounds.min.z &&
      tz <= bounds.max.z
    );
  }
  if (Array.isArray(rawEnt.Pos) && rawEnt.Pos.length >= 3) {
    const px = toNum(rawEnt.Pos[0]);
    const py = toNum(rawEnt.Pos[1]);
    const pz = toNum(rawEnt.Pos[2]);
    return (
      px >= bounds.min.x &&
      px < bounds.max.x + 1 &&
      py >= bounds.min.y &&
      py < bounds.max.y + 1 &&
      pz >= bounds.min.z &&
      pz < bounds.max.z + 1
    );
  }
  return false;
}

function translateWorldEntityToLocal(
  clonedEnt: Record<string, unknown>,
  origin: Vec3,
): DesensitizedEntityMeta {
  const id = String(clonedEnt.id ?? "minecraft:unknown");
  const dx = -origin.x;
  const dy = -origin.y;
  const dz = -origin.z;

  const rawPosList = Array.isArray(clonedEnt.Pos) ? clonedEnt.Pos : [origin.x, origin.y, origin.z];
  const pos: Vec3 = {
    x: toNum(rawPosList[0]) + dx,
    y: toNum(rawPosList[1]) + dy,
    z: toNum(rawPosList[2]) + dz,
  };
  if (Array.isArray(clonedEnt.Pos)) {
    clonedEnt.Pos = [pos.x, pos.y, pos.z];
  }

  const extraBlockPositions: Record<string, Vec3> = {};
  for (const key of ["sleeping_pos", "home_pos", "bound_pos"] as const) {
    const parsed = parseIntArrayPos(clonedEnt[key]);
    if (parsed) {
      const shifted = { x: parsed.x + dx, y: parsed.y + dy, z: parsed.z + dz };
      extraBlockPositions[key] = shifted;
      clonedEnt[key] = new Int32Array([shifted.x, shifted.y, shifted.z]);
    }
  }

  let anchor: EntityPosAnchor;
  const rawBlockPos = parseIntArrayPos(clonedEnt.block_pos);
  const hasLegacyTile =
    clonedEnt.TileX !== undefined &&
    clonedEnt.TileY !== undefined &&
    clonedEnt.TileZ !== undefined;

  if (rawBlockPos) {
    const shifted = { x: rawBlockPos.x + dx, y: rawBlockPos.y + dy, z: rawBlockPos.z + dz };
    clonedEnt.block_pos = new Int32Array([shifted.x, shifted.y, shifted.z]);
    const legacyTileSynced =
      hasLegacyTile &&
      toNum(clonedEnt.TileX) === rawBlockPos.x &&
      toNum(clonedEnt.TileY) === rawBlockPos.y &&
      toNum(clonedEnt.TileZ) === rawBlockPos.z;
    if (legacyTileSynced) {
      clonedEnt.TileX = new NBT.Int32(shifted.x);
      clonedEnt.TileY = new NBT.Int32(shifted.y);
      clonedEnt.TileZ = new NBT.Int32(shifted.z);
    }
    anchor = {
      kind: "block_pos",
      pos: shifted,
      ...(hasLegacyTile ? { legacyTileSynced } : {}),
      ...(Object.keys(extraBlockPositions).length > 0 ? { extraBlockPositions } : {}),
    };
  } else if (hasLegacyTile) {
    const shifted = {
      x: toNum(clonedEnt.TileX) + dx,
      y: toNum(clonedEnt.TileY) + dy,
      z: toNum(clonedEnt.TileZ) + dz,
    };
    clonedEnt.TileX = new NBT.Int32(shifted.x);
    clonedEnt.TileY = new NBT.Int32(shifted.y);
    clonedEnt.TileZ = new NBT.Int32(shifted.z);
    anchor = {
      kind: "legacy_tile",
      pos: shifted,
      ...(Object.keys(extraBlockPositions).length > 0 ? { extraBlockPositions } : {}),
    };
  } else {
    anchor = {
      kind: "double_pos",
      pos: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
      ...(Object.keys(extraBlockPositions).length > 0 ? { extraBlockPositions } : {}),
    };
  }

  // Recursively translate any nested Passengers (e.g. riders in boats/minecarts)
  if (Array.isArray(clonedEnt.Passengers)) {
    for (const passenger of clonedEnt.Passengers) {
      if (passenger && typeof passenger === "object") {
        translateWorldEntityToLocal(passenger as Record<string, unknown>, origin);
      }
    }
  }

  let facing: CardinalDir | undefined;
  const rawFacing = clonedEnt.facing ?? clonedEnt.Facing;
  if (rawFacing !== undefined) {
    const fNum = toNum(rawFacing, -1);
    const table = id === "minecraft:painting" ? BYTE_FACING_2D : BYTE_FACING_3D;
    if (fNum >= 0 && fNum < table.length) facing = table[fNum];
  }

  return { id, pos, anchor, ...(facing ? { facing } : {}) };
}

function getEntityUuidKey(rawEnt: Record<string, unknown>): string | null {
  const uuid = rawEnt.UUID;
  if (uuid instanceof Int32Array && uuid.length === 4) {
    return `${uuid[0]},${uuid[1]},${uuid[2]},${uuid[3]}`;
  }
  if (Array.isArray(uuid) && uuid.length === 4) {
    return `${toNum(uuid[0])},${toNum(uuid[1])},${toNum(uuid[2])},${toNum(uuid[3])}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 1. Progressive Read-Only Region Scanner
// ---------------------------------------------------------------------------

function makeRegionBounds(rx: number, rz: number, minY: number, maxY: number): Bounds3 {
  return {
    min: { x: rx * 512, y: minY, z: rz * 512 },
    max: { x: rx * 512 + 511, y: maxY, z: rz * 512 + 511 },
  };
}

function makeChunkBounds(cx: number, cz: number, minY: number, maxY: number): Bounds3 {
  return {
    min: { x: cx * 16, y: minY, z: cz * 16 },
    max: { x: cx * 16 + 15, y: maxY, z: cz * 16 + 15 },
  };
}

function selectDeterministicIndices(total: number, maxCount: number): number[] {
  if (total <= maxCount) {
    const all: number[] = [];
    for (let i = 0; i < total; i++) all.push(i);
    return all;
  }
  const picked: number[] = [];
  for (let i = 0; i < maxCount; i++) {
    picked.push(Math.floor((i * total) / maxCount));
  }
  return picked;
}

function sortRecordDescendingByCount(counts: Map<string, number>): Record<string, number> {
  const entries = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const out: Record<string, number> = {};
  for (const [k, v] of entries) out[k] = v;
  return out;
}

/**
 * Strictly read-only progressive scanner across Anvil `.mca` region headers + optional bounded
 * section-palette sampling. Ignores third-party Mod directories completely.
 */
export async function scanWorldRegionsProgressive(
  worldDir: string,
  options: ScanWorldRegionsOptions = {},
): Promise<ScanWorldRegionsResult> {
  const t0 = performance.now();
  const resolvedWorldDir = path.resolve(worldDir);
  if (!fs.existsSync(resolvedWorldDir) || !fs.statSync(resolvedWorldDir).isDirectory()) {
    throw new Error(`World directory does not exist: ${resolvedWorldDir}`);
  }

  const warnings: string[] = [];
  const levelMeta = await readWorldLevelDat(resolvedWorldDir, warnings);

  const { dimensionId, regionDir, entitiesDir } = resolveDimensionSubdirs(
    resolvedWorldDir,
    options.dimensionId,
    levelMeta.dataVersion,
  );
  const [dimMinY, dimMaxY] = dimensionYLimits(dimensionId);
  const maxChunkBytes = options.maxChunkDecompressedBytes ?? DEFAULT_MAX_CHUNK_DECOMPRESSED_BYTES;
  const maxChunksPerRegion = Math.max(
    1,
    options.maxChunksPerRegion ?? DEFAULT_MAX_CHUNKS_PER_REGION_SAMPLE,
  );

  if (!fs.existsSync(regionDir) || !fs.statSync(regionDir).isDirectory()) {
    warnings.push(`Region directory not found for ${dimensionId}: ${regionDir}`);
    const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
    options.onProgress?.({
      phase: "done",
      processedRegions: 0,
      totalRegions: 0,
      populatedChunkSlots: 0,
      corruptRegionCount: 0,
      elapsedMs,
    });
    const requestedStrategy: RegionSamplingStrategy | "explicit_coords" =
      options.sampleRegionCoords && options.sampleRegionCoords.length > 0
        ? "explicit_coords"
        : (options.samplingStrategy ?? "populated_first");
    const pageOffset = Math.max(0, Math.trunc(options.regionOffset ?? 0));
    const pageLimit =
      options.regionLimit !== undefined ? Math.max(0, Math.trunc(options.regionLimit)) : null;
    return {
      worldDir: resolvedWorldDir,
      dimensionId,
      regionDir,
      entitiesDir,
      ...(levelMeta.levelName !== undefined ? { levelName: levelMeta.levelName } : {}),
      ...(levelMeta.dataVersion !== undefined ? { dataVersion: levelMeta.dataVersion } : {}),
      ...(levelMeta.versionName !== undefined ? { versionName: levelMeta.versionName } : {}),
      ...(levelMeta.playerPos !== undefined ? { playerPos: levelMeta.playerPos } : {}),
      ...(levelMeta.playerDimension !== undefined ? { playerDimension: levelMeta.playerDimension } : {}),
      ...(levelMeta.spawnPos !== undefined ? { spawnPos: levelMeta.spawnPos } : {}),
      ...(levelMeta.spawnDimension !== undefined ? { spawnDimension: levelMeta.spawnDimension } : {}),
      regionCount: 0,
      totalRegionCount: 0,
      sampledRegionCount: 0,
      regionOffset: pageOffset,
      regionLimit: pageLimit,
      hasMoreRegions: false,
      nextRegionOffset: null,
      samplingStrategy: requestedStrategy,
      validRegionCount: 0,
      populatedChunkSlots: 0,
      emptyChunkSlots: 0,
      corruptRegions: [],
      regionSummaries: [],
      coverage: [],
      elapsedMs,
      warnings,
    };
  }

  // Strictly match r.<rx>.<rz>.mca and c.<cx>.<cz>.mcc inside regionDir only (ignore mod folders)
  const dirEntries = fs.readdirSync(regionDir, { withFileTypes: true });
  interface RegionFileRecord {
    readonly fileName: string;
    readonly fullPath: string;
    readonly rx: number;
    readonly rz: number;
    readonly fileSizeBytes: number;
  }
  const regionFiles: RegionFileRecord[] = [];
  const externalMccFiles: { readonly fileName: string; readonly cx: number; readonly cz: number }[] = [];
  let totalRegionBytes = 0;

  for (const ent of dirEntries) {
    if (!ent.isFile()) continue;
    const mcaMatch = MCA_FILENAME_RE.exec(ent.name);
    if (mcaMatch) {
      const fullPath = path.join(regionDir, ent.name);
      const st = fs.statSync(fullPath);
      totalRegionBytes += st.size;
      regionFiles.push({
        fileName: ent.name,
        fullPath,
        rx: Number(mcaMatch[1]),
        rz: Number(mcaMatch[2]),
        fileSizeBytes: st.size,
      });
      continue;
    }
    const mccMatch = MCC_FILENAME_RE.exec(ent.name);
    if (mccMatch) {
      externalMccFiles.push({
        fileName: ent.name,
        cx: Number(mccMatch[1]),
        cz: Number(mccMatch[2]),
      });
    }
  }

  // Deterministic ordering by (rx, rz)
  regionFiles.sort((a, b) => a.rx - b.rx || a.rz - b.rz);
  externalMccFiles.sort((a, b) => a.cx - b.cx || a.cz - b.cz);

  const isSmallWorldAutoCheck =
    options.inspectChunkHeaders === undefined &&
    regionFiles.length <= AUTO_HEADER_CHECK_SMALL_WORLD_MAX_FILES &&
    totalRegionBytes <= AUTO_HEADER_CHECK_SMALL_WORLD_MAX_BYTES;

  const corruptRegions: CorruptRegionEntry[] = [];
  const coverage: CoverageRegionSpec[] = [];
  const coveredCorruptChunkKeys = new Set<string>();
  const regionSummariesMutable: Array<{
    summary: RegionScanSummary;
    file: RegionFileRecord;
    populatedLocalSlots: number[];
    headerChecked: boolean;
  }> = [];

  // Record any external c.<cx>.<cz>.mcc sibling files immediately
  for (const mcc of externalMccFiles) {
    const key = `${mcc.cx},${mcc.cz}`;
    coveredCorruptChunkKeys.add(key);
    coverage.push({
      bounds: makeChunkBounds(mcc.cx, mcc.cz, dimMinY, dimMaxY),
      dataState: "corrupt_or_unsupported",
      boundarySource: "unknown",
      evidenceNote: `external_mcc_file:${mcc.fileName}`,
    });
    const mccRx = floorDiv(mcc.cx, 32);
    const mccRz = floorDiv(mcc.cz, 32);
    const existingIdx = corruptRegions.findIndex((c) => c.rx === mccRx && c.rz === mccRz);
    if (existingIdx >= 0) {
      const prev = corruptRegions[existingIdx]!;
      corruptRegions[existingIdx] = {
        ...prev,
        corruptChunkCount: prev.corruptChunkCount + 1,
      };
    } else {
      corruptRegions.push({
        fileName: `r.${mccRx}.${mccRz}.mca`,
        rx: mccRx,
        rz: mccRz,
        fileSizeBytes: 0,
        reason: "external_mcc_chunk",
        corruptChunkCount: 1,
        detail: `external_mcc_file:${mcc.fileName}`,
      });
    }
  }

  let validRegionCount = 0;
  let totalPopulatedSlots = 0;
  let totalEmptySlots = 0;
  const headerBuf = Buffer.allocUnsafe(MCA_HEADER_BYTES);

  // Phase 1: Fast 8KB header pass across all region files
  for (let i = 0; i < regionFiles.length; i++) {
    const rf = regionFiles[i]!;
    const worldBoundsXZ = {
      minX: rf.rx * 512,
      maxX: rf.rx * 512 + 511,
      minZ: rf.rz * 512,
      maxZ: rf.rz * 512 + 511,
    };

    if (rf.fileSizeBytes < MCA_HEADER_BYTES) {
      const detail = `truncated_region_file:${rf.fileName}:${rf.fileSizeBytes}B`;
      corruptRegions.push({
        fileName: rf.fileName,
        rx: rf.rx,
        rz: rf.rz,
        fileSizeBytes: rf.fileSizeBytes,
        reason: "truncated_region_file",
        corruptChunkCount: 0,
        detail,
      });
      coverage.push({
        bounds: makeRegionBounds(rf.rx, rf.rz, dimMinY, dimMaxY),
        dataState: "corrupt_or_unsupported",
        boundarySource: "unknown",
        evidenceNote: detail,
      });
      regionSummariesMutable.push({
        summary: {
          fileName: rf.fileName,
          rx: rf.rx,
          rz: rf.rz,
          fileSizeBytes: rf.fileSizeBytes,
          worldBoundsXZ,
          populatedChunkSlots: 0,
          emptyChunkSlots: 0,
          corruptChunkSlots: 0,
          minTimestampSec: null,
          maxTimestampSec: null,
          isTruncatedFile: true,
        },
        file: rf,
        populatedLocalSlots: [],
        headerChecked: true,
      });
      options.onProgress?.({
        phase: "headers",
        processedRegions: i + 1,
        totalRegions: regionFiles.length,
        currentRegion: rf.fileName,
        populatedChunkSlots: totalPopulatedSlots,
        corruptRegionCount: corruptRegions.length,
        elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
      });
      continue;
    }

    validRegionCount++;
    const shouldCheckChunkHeadersNow =
      options.inspectChunkHeaders === true ||
      isSmallWorldAutoCheck ||
      (options.inspectChunkHeaders === undefined &&
        rf.fileSizeBytes <= AUTO_HEADER_CHECK_SMALL_FILE_BYTES);

    let fullBuf: Buffer | null = null;
    let hdrView: Buffer;
    if (shouldCheckChunkHeadersNow) {
      fullBuf = fs.readFileSync(rf.fullPath);
      hdrView = fullBuf;
    } else {
      const fd = fs.openSync(rf.fullPath, "r");
      try {
        const bytesRead = fs.readSync(fd, headerBuf, 0, MCA_HEADER_BYTES, 0);
        if (bytesRead < MCA_HEADER_BYTES) {
          throw new Error(`Short read on ${rf.fileName}: ${bytesRead}B`);
        }
      } finally {
        fs.closeSync(fd);
      }
      hdrView = headerBuf;
    }

    let regPopulated = 0;
    let regEmpty = 0;
    let regCorrupt = 0;
    let minTs: number | null = null;
    let maxTs: number | null = null;
    let firstCorruptReason: CorruptRegionReason | null = null;
    let firstCorruptDetail = "";
    const populatedLocalSlots: number[] = [];

    for (let slotIdx = 0; slotIdx < MCA_CHUNKS_PER_REGION; slotIdx++) {
      const loc = hdrView.readUInt32BE(slotIdx * 4);
      if (loc === 0) {
        regEmpty++;
        continue;
      }
      regPopulated++;
      populatedLocalSlots.push(slotIdx);

      const ts = hdrView.readUInt32BE(MCA_SECTOR_BYTES + slotIdx * 4);
      if (ts > 0) {
        if (minTs === null || ts < minTs) minTs = ts;
        if (maxTs === null || ts > maxTs) maxTs = ts;
      }

      const lx = slotIdx & 31;
      const lz = slotIdx >>> 5;
      const cx = rf.rx * 32 + lx;
      const cz = rf.rz * 32 + lz;

      if (fullBuf) {
        const chk = inspectChunkHeaderInRegionBuffer(fullBuf, lx, lz);
        if (!chk.ok && chk.reason !== "missing_slot") {
          regCorrupt++;
          if (!firstCorruptReason) {
            firstCorruptReason = chk.reason;
            firstCorruptDetail = `${chk.detail}:chunk=${cx},${cz}`;
          }
          const ck = `${cx},${cz}`;
          if (!coveredCorruptChunkKeys.has(ck)) {
            coveredCorruptChunkKeys.add(ck);
            coverage.push({
              bounds: makeChunkBounds(cx, cz, dimMinY, dimMaxY),
              dataState: "corrupt_or_unsupported",
              boundarySource: "unknown",
              evidenceNote: `${chk.detail}:chunk=${cx},${cz}`,
            });
          }
        }
      } else {
        const sectorOffset = loc >>> 8;
        const byteOffset = sectorOffset * MCA_SECTOR_BYTES;
        if (sectorOffset < 2 || byteOffset + 5 > rf.fileSizeBytes) {
          regCorrupt++;
          const detail = `invalid_chunk_offset:sector=${sectorOffset},fileBytes=${rf.fileSizeBytes}:chunk=${cx},${cz}`;
          if (!firstCorruptReason) {
            firstCorruptReason = "invalid_chunk_offset";
            firstCorruptDetail = detail;
          }
          const ck = `${cx},${cz}`;
          if (!coveredCorruptChunkKeys.has(ck)) {
            coveredCorruptChunkKeys.add(ck);
            coverage.push({
              bounds: makeChunkBounds(cx, cz, dimMinY, dimMaxY),
              dataState: "corrupt_or_unsupported",
              boundarySource: "unknown",
              evidenceNote: detail,
            });
          }
        }
      }
    }

    totalPopulatedSlots += regPopulated;
    totalEmptySlots += regEmpty;

    if (regCorrupt > 0 && firstCorruptReason) {
      corruptRegions.push({
        fileName: rf.fileName,
        rx: rf.rx,
        rz: rf.rz,
        fileSizeBytes: rf.fileSizeBytes,
        reason: firstCorruptReason,
        corruptChunkCount: regCorrupt,
        detail: firstCorruptDetail,
      });
    }

    regionSummariesMutable.push({
      summary: {
        fileName: rf.fileName,
        rx: rf.rx,
        rz: rf.rz,
        fileSizeBytes: rf.fileSizeBytes,
        worldBoundsXZ,
        populatedChunkSlots: regPopulated,
        emptyChunkSlots: regEmpty,
        corruptChunkSlots: regCorrupt,
        minTimestampSec: minTs,
        maxTimestampSec: maxTs,
        isTruncatedFile: false,
      },
      file: rf,
      populatedLocalSlots,
      headerChecked: fullBuf !== null,
    });

    options.onProgress?.({
      phase: "headers",
      processedRegions: i + 1,
      totalRegions: regionFiles.length,
      currentRegion: rf.fileName,
      populatedChunkSlots: totalPopulatedSlots,
      corruptRegionCount: corruptRegions.length,
      elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
    });
  }

  // Phase 2: Optional bounded per-region section-palette sampling (supports populated_first & spatially_dispersed, Codex C6)
  const sampleTargets: number[] = [];
  let effectiveSamplingStrategy: RegionSamplingStrategy | "explicit_coords" =
    options.samplingStrategy ?? "populated_first";
  if (options.sampleRegionCoords && options.sampleRegionCoords.length > 0) {
    effectiveSamplingStrategy = "explicit_coords";
    const coordSet = new Set(options.sampleRegionCoords.map((c) => `${c.rx},${c.rz}`));
    const cap = options.maxRegionsToSample ?? options.sampleRegionCoords.length;
    for (let i = 0; i < regionSummariesMutable.length && sampleTargets.length < cap; i++) {
      const item = regionSummariesMutable[i]!;
      if (!item.summary.isTruncatedFile && coordSet.has(`${item.summary.rx},${item.summary.rz}`)) {
        sampleTargets.push(i);
      }
    }
  } else if ((options.maxRegionsToSample ?? 0) > 0) {
    const cap = options.maxRegionsToSample!;
    const candidates = regionSummariesMutable
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => !item.summary.isTruncatedFile && item.summary.populatedChunkSlots > 0);

    if (effectiveSamplingStrategy === "spatially_dispersed" && candidates.length > cap) {
      // Deterministic farthest-point sampling in (rx, rz) region coordinates so sparse outlying bases are never hidden behind dense urban cores!
      const sortedForSeed = [...candidates].sort(
        (a, b) =>
          a.item.summary.rx * a.item.summary.rx +
            a.item.summary.rz * a.item.summary.rz -
            (b.item.summary.rx * b.item.summary.rx + b.item.summary.rz * b.item.summary.rz) ||
          b.item.summary.populatedChunkSlots - a.item.summary.populatedChunkSlots ||
          a.item.summary.rx - b.item.summary.rx ||
          a.item.summary.rz - b.item.summary.rz,
      );
      const picked: Array<{ item: (typeof regionSummariesMutable)[number]; idx: number }> = [sortedForSeed[0]!];
      const pickedSet = new Set<number>([sortedForSeed[0]!.idx]);
      while (picked.length < cap) {
        let bestCand: (typeof candidates)[number] | null = null;
        let bestMinDistSq = -1;
        for (const cand of candidates) {
          if (pickedSet.has(cand.idx)) continue;
          let minDistSq = Number.POSITIVE_INFINITY;
          for (const p of picked) {
            const dx = cand.item.summary.rx - p.item.summary.rx;
            const dz = cand.item.summary.rz - p.item.summary.rz;
            const d2 = dx * dx + dz * dz;
            if (d2 < minDistSq) minDistSq = d2;
          }
          if (
            minDistSq > bestMinDistSq ||
            (minDistSq === bestMinDistSq &&
              bestCand !== null &&
              (cand.item.summary.populatedChunkSlots > bestCand.item.summary.populatedChunkSlots ||
                (cand.item.summary.populatedChunkSlots === bestCand.item.summary.populatedChunkSlots &&
                  (cand.item.summary.rx < bestCand.item.summary.rx ||
                    (cand.item.summary.rx === bestCand.item.summary.rx &&
                      cand.item.summary.rz < bestCand.item.summary.rz)))))
          ) {
            bestMinDistSq = minDistSq;
            bestCand = cand;
          }
        }
        if (!bestCand) break;
        picked.push(bestCand);
        pickedSet.add(bestCand.idx);
      }
      for (const p of picked) sampleTargets.push(p.idx);
    } else {
      const ranked = [...candidates].sort(
        (a, b) =>
          b.item.summary.populatedChunkSlots - a.item.summary.populatedChunkSlots ||
          a.item.summary.rx - b.item.summary.rx ||
          a.item.summary.rz - b.item.summary.rz,
      );
      for (let i = 0; i < ranked.length && sampleTargets.length < cap; i++) {
        sampleTargets.push(ranked[i]!.idx);
      }
    }
  }

  let inferredDataVersion = levelMeta.dataVersion;

  for (let sIdx = 0; sIdx < sampleTargets.length; sIdx++) {
    const targetIdx = sampleTargets[sIdx]!;
    const entry = regionSummariesMutable[targetIdx]!;
    const buf = fs.readFileSync(entry.file.fullPath);

    // If 5-byte headers weren't checked in Phase 1, check all populated slots now while buffer is loaded
    let extraCorruptSlots = 0;
    let extraFirstReason: CorruptRegionReason | null = null;
    let extraFirstDetail = "";

    if (!entry.headerChecked) {
      for (const slotIdx of entry.populatedLocalSlots) {
        const lx = slotIdx & 31;
        const lz = slotIdx >>> 5;
        const cx = entry.summary.rx * 32 + lx;
        const cz = entry.summary.rz * 32 + lz;
        const chk = inspectChunkHeaderInRegionBuffer(buf, lx, lz);
        if (!chk.ok && chk.reason !== "missing_slot") {
          const ck = `${cx},${cz}`;
          if (!coveredCorruptChunkKeys.has(ck)) {
            coveredCorruptChunkKeys.add(ck);
            extraCorruptSlots++;
            if (!extraFirstReason) {
              extraFirstReason = chk.reason;
              extraFirstDetail = `${chk.detail}:chunk=${cx},${cz}`;
            }
            coverage.push({
              bounds: makeChunkBounds(cx, cz, dimMinY, dimMaxY),
              dataState: "corrupt_or_unsupported",
              boundarySource: "unknown",
              evidenceNote: `${chk.detail}:chunk=${cx},${cz}`,
            });
          }
        }
      }
    }

    const pickedPosIndices = selectDeterministicIndices(
      entry.populatedLocalSlots.length,
      maxChunksPerRegion,
    );

    const dataVersions: Record<string, number> = {};
    const statusHistogram: Record<string, number> = {};
    const allCandidateBlocks = new Map<string, number>();
    const surfaceCandidateBlocks = new Map<string, number>();
    const undergroundCandidateBlocks = new Map<string, number>();
    let surfaceNonAirSections = 0;
    let undergroundNonAirSections = 0;
    let minNonAirY: number | undefined;
    let maxNonAirY: number | undefined;
    let sampledChunkCount = 0;
    let sampleCorruptCount = 0;
    let sampleIncompleteCount = 0;

    for (const posIdx of pickedPosIndices) {
      const slotIdx = entry.populatedLocalSlots[posIdx]!;
      const lx = slotIdx & 31;
      const lz = slotIdx >>> 5;
      const cx = entry.summary.rx * 32 + lx;
      const cz = entry.summary.rz * 32 + lz;

      const decoded = await decodeChunkNbtFromRegionBuffer(buf, lx, lz, maxChunkBytes);
      if (!decoded.ok) {
        if (decoded.reason !== "missing_slot") {
          sampleCorruptCount++;
          const ck = `${cx},${cz}`;
          if (!coveredCorruptChunkKeys.has(ck)) {
            coveredCorruptChunkKeys.add(ck);
            extraCorruptSlots++;
            if (!extraFirstReason) {
              extraFirstReason = decoded.reason;
              extraFirstDetail = `${decoded.detail}:chunk=${cx},${cz}`;
            }
            coverage.push({
              bounds: makeChunkBounds(cx, cz, dimMinY, dimMaxY),
              dataState: "corrupt_or_unsupported",
              boundarySource: "unknown",
              evidenceNote: `${decoded.detail}:chunk=${cx},${cz}`,
            });
          }
        }
        continue;
      }

      sampledChunkCount++;
      const nbt = decoded.nbt;
      const dv = toNum(nbt.DataVersion, 0);
      if (dv > 0) {
        const dvKey = String(dv);
        dataVersions[dvKey] = (dataVersions[dvKey] ?? 0) + 1;
        if (inferredDataVersion === undefined) inferredDataVersion = dv;
      }

      const eligibility = classifyDecodedChunkEligibility(nbt, cx, cz);
      const status = eligibility.status;
      statusHistogram[status] = (statusHistogram[status] ?? 0) + 1;
      if (!eligibility.writable) {
        if (eligibility.trafficLight === "red") {
          sampleCorruptCount++;
          const ck = `${cx},${cz}`;
          if (!coveredCorruptChunkKeys.has(ck)) {
            coveredCorruptChunkKeys.add(ck);
            extraCorruptSlots++;
            if (!extraFirstReason) {
              extraFirstReason = "corrupt_chunk_payload";
              extraFirstDetail = `${eligibility.reason}:chunk=${cx},${cz}`;
            }
            coverage.push({
              bounds: makeChunkBounds(cx, cz, dimMinY, dimMaxY),
              dataState: "corrupt_or_unsupported",
              boundarySource: "unknown",
              evidenceNote: `${eligibility.reason}:chunk=${cx},${cz}`,
            });
          }
          continue;
        }
        sampleIncompleteCount++;
        coverage.push({
          bounds: makeChunkBounds(cx, cz, dimMinY, dimMaxY),
          dataState: "unloaded",
          boundarySource: "likely_ungenerated",
          evidenceNote: eligibility.reason,
        });
        if (eligibility.stability === "legacy_unconverted") {
          continue;
        }
      }

      let sectionByY: Map<number, Record<string, unknown>>;
      const validatedSections: Array<{ readonly sy: number; readonly blockIds: readonly string[] }> = [];
      let scanSectionError: string | null = null;
      try {
        sectionByY = indexChunkSectionsStrict(nbt);
        for (const [sy, sec] of sectionByY.entries()) {
          const blockIds = validateSectionPaletteHeaderForScan(sec);
          if (blockIds) validatedSections.push({ sy, blockIds });
        }
      } catch (err) {
        scanSectionError = err instanceof Error ? err.message : String(err);
      }

      if (scanSectionError !== null) {
        sampleCorruptCount++;
        const ck = `${cx},${cz}`;
        if (!coveredCorruptChunkKeys.has(ck)) {
          coveredCorruptChunkKeys.add(ck);
          extraCorruptSlots++;
          const detail = `corrupt_block_states:${scanSectionError}:chunk=${cx},${cz}`;
          if (!extraFirstReason) {
            extraFirstReason = "corrupt_chunk_payload";
            extraFirstDetail = detail;
          }
          coverage.push({
            bounds: makeChunkBounds(cx, cz, dimMinY, dimMaxY),
            dataState: "corrupt_or_unsupported",
            boundarySource: "unknown",
            evidenceNote: detail,
          });
        }
        continue;
      }

      for (const { sy, blockIds } of validatedSections) {
        const nonAirIdsInSection = new Set<string>();
        for (const bid of blockIds) {
          if (!isAirBlockId(bid)) nonAirIdsInSection.add(bid);
        }
        if (nonAirIdsInSection.size === 0) continue;

        const secMinY = sy * 16;
        const secMaxY = sy * 16 + 15;
        if (minNonAirY === undefined || secMinY < minNonAirY) minNonAirY = secMinY;
        if (maxNonAirY === undefined || secMaxY > maxNonAirY) maxNonAirY = secMaxY;

        const isSurface = sy >= SURFACE_SECTION_MIN_Y;
        if (isSurface) surfaceNonAirSections++;
        else undergroundNonAirSections++;

        for (const bid of nonAirIdsInSection) {
          allCandidateBlocks.set(bid, (allCandidateBlocks.get(bid) ?? 0) + 1);
          if (isSurface) {
            surfaceCandidateBlocks.set(bid, (surfaceCandidateBlocks.get(bid) ?? 0) + 1);
          } else {
            undergroundCandidateBlocks.set(bid, (undergroundCandidateBlocks.get(bid) ?? 0) + 1);
          }
        }
      }
    }

    if (extraCorruptSlots > 0 && extraFirstReason) {
      const existingIdx = corruptRegions.findIndex(
        (c) => c.rx === entry.summary.rx && c.rz === entry.summary.rz,
      );
      if (existingIdx >= 0) {
        const prev = corruptRegions[existingIdx]!;
        corruptRegions[existingIdx] = {
          ...prev,
          corruptChunkCount: prev.corruptChunkCount + extraCorruptSlots,
        };
      } else {
        corruptRegions.push({
          fileName: entry.summary.fileName,
          rx: entry.summary.rx,
          rz: entry.summary.rz,
          fileSizeBytes: entry.summary.fileSizeBytes,
          reason: extraFirstReason,
          corruptChunkCount: extraCorruptSlots,
          detail: extraFirstDetail,
        });
      }
    }

    const sample: RegionPaletteSample = {
      candidateHintsOnly: true,
      sampledChunkCount,
      corruptChunkCount: sampleCorruptCount,
      incompleteChunkCount: sampleIncompleteCount,
      dataVersions,
      chunkStatusHistogram: statusHistogram,
      ...(minNonAirY !== undefined ? { minNonAirY } : {}),
      ...(maxNonAirY !== undefined ? { maxNonAirY } : {}),
      surfaceYBand: {
        yRange: [SURFACE_SECTION_MIN_Y * 16, dimMaxY],
        nonAirSectionCount: surfaceNonAirSections,
        candidateBlockCounts: sortRecordDescendingByCount(surfaceCandidateBlocks),
      },
      undergroundYBand: {
        yRange: [dimMinY, SURFACE_SECTION_MIN_Y * 16 - 1],
        nonAirSectionCount: undergroundNonAirSections,
        candidateBlockCounts: sortRecordDescendingByCount(undergroundCandidateBlocks),
      },
      candidateBlockCounts: sortRecordDescendingByCount(allCandidateBlocks),
    };

    entry.summary = {
      ...entry.summary,
      corruptChunkSlots: entry.summary.corruptChunkSlots + extraCorruptSlots,
      sample,
    };

    options.onProgress?.({
      phase: "sampling",
      processedRegions: sIdx + 1,
      totalRegions: sampleTargets.length,
      currentRegion: entry.summary.fileName,
      populatedChunkSlots: totalPopulatedSlots,
      corruptRegionCount: corruptRegions.length,
      elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
    });
  }

  const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;
  options.onProgress?.({
    phase: "done",
    processedRegions: regionFiles.length,
    totalRegions: regionFiles.length,
    populatedChunkSlots: totalPopulatedSlots,
    corruptRegionCount: corruptRegions.length,
    elapsedMs,
  });

  const allRegionSummaries = regionSummariesMutable.map((r) => r.summary);
  const pageOffset = Math.max(0, Math.trunc(options.regionOffset ?? 0));
  const pageLimit =
    options.regionLimit !== undefined ? Math.max(0, Math.trunc(options.regionLimit)) : null;
  const pagedRegionSummaries =
    pageLimit !== null
      ? allRegionSummaries.slice(pageOffset, pageOffset + pageLimit)
      : pageOffset > 0
        ? allRegionSummaries.slice(pageOffset)
        : allRegionSummaries;
  const hasMoreRegions = pageOffset + pagedRegionSummaries.length < allRegionSummaries.length;
  const nextRegionOffset = hasMoreRegions ? pageOffset + pagedRegionSummaries.length : null;

  return {
    worldDir: resolvedWorldDir,
    dimensionId,
    regionDir,
    entitiesDir,
    ...(levelMeta.levelName !== undefined ? { levelName: levelMeta.levelName } : {}),
    ...(inferredDataVersion !== undefined ? { dataVersion: inferredDataVersion } : {}),
    ...(levelMeta.versionName !== undefined ? { versionName: levelMeta.versionName } : {}),
    ...(levelMeta.playerPos !== undefined ? { playerPos: levelMeta.playerPos } : {}),
    ...(levelMeta.playerDimension !== undefined ? { playerDimension: levelMeta.playerDimension } : {}),
    ...(levelMeta.spawnPos !== undefined ? { spawnPos: levelMeta.spawnPos } : {}),
    ...(levelMeta.spawnDimension !== undefined ? { spawnDimension: levelMeta.spawnDimension } : {}),
    regionCount: regionFiles.length,
    totalRegionCount: regionFiles.length,
    sampledRegionCount: sampleTargets.length,
    regionOffset: pageOffset,
    regionLimit: pageLimit,
    hasMoreRegions,
    nextRegionOffset,
    samplingStrategy: effectiveSamplingStrategy,
    validRegionCount,
    populatedChunkSlots: totalPopulatedSlots,
    emptyChunkSlots: totalEmptySlots,
    corruptRegions,
    regionSummaries: pagedRegionSummaries,
    coverage,
    elapsedMs,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// 2. Lossless Read-Only World Window Extractor
// ---------------------------------------------------------------------------

interface CachedRegionFile {
  readonly exists: boolean;
  readonly buf: Buffer | null;
}

function createReadOnlyRegionCache(dir: string): (rx: number, rz: number) => CachedRegionFile {
  const cache = new Map<string, CachedRegionFile>();
  return (rx: number, rz: number): CachedRegionFile => {
    const key = `${rx},${rz}`;
    const hit = cache.get(key);
    if (hit) return hit;
    const fullPath = path.join(dir, `r.${rx}.${rz}.mca`);
    if (!fs.existsSync(fullPath)) {
      const miss: CachedRegionFile = { exists: false, buf: null };
      cache.set(key, miss);
      return miss;
    }
    const buf = fs.readFileSync(fullPath);
    const loaded: CachedRegionFile = { exists: true, buf };
    cache.set(key, loaded);
    return loaded;
  };
}

/**
 * Extracts a bounded 3D window from a Minecraft Java Anvil world strictly read-only into a
 * `CanonicalVoxelIR` ready for in-place `writeLitematic(ir)` export.
 *
 * Missing chunk slots, corrupt/`.mcc` chunks, and incomplete (`Status !== minecraft:full`) empty
 * sections are NEVER treated as safe air — they stay `VoxelPresence.UNSET` and are explicitly
 * reported in `coverage`.
 */
export async function extractWorldWindowToIr(
  worldDir: string,
  bounds: Bounds3,
  options: ExtractWorldWindowOptions = {},
): Promise<ExtractWorldWindowResult> {
  const resolvedWorldDir = path.resolve(worldDir);
  if (!fs.existsSync(resolvedWorldDir) || !fs.statSync(resolvedWorldDir).isDirectory()) {
    throw new Error(`World directory does not exist: ${resolvedWorldDir}`);
  }

  const size = validateBounds(bounds);
  const maxVoxels = options.maxVoxels ?? DEFAULT_MAX_VOXELS;
  const volume = assertValidVolumeBudget(
    size,
    maxVoxels,
    `world window [${bounds.min.x},${bounds.min.y},${bounds.min.z}]..[${bounds.max.x},${bounds.max.y},${bounds.max.z}]`,
  );

  const warnings: string[] = [];
  const levelMeta = await readWorldLevelDat(resolvedWorldDir, warnings);

  const { dimensionId, regionDir, entitiesDir } = resolveDimensionSubdirs(
    resolvedWorldDir,
    options.dimensionId,
    levelMeta.dataVersion,
  );
  const includeEntities = options.includeEntities !== false;
  const maxChunkBytes = options.maxChunkDecompressedBytes ?? DEFAULT_MAX_CHUNK_DECOMPRESSED_BYTES;

  const loadTerrainRegion = createReadOnlyRegionCache(regionDir);
  const loadEntitiesRegion = createReadOnlyRegionCache(entitiesDir);

  // Initialize ALL voxels to VoxelPresence.UNSET (0) so unknown/missing/incomplete air is NEVER safe AIR
  const presence = new Uint8Array(volume); // VoxelPresence.UNSET === 0
  const paletteIndices = new Uint16Array(volume);
  const airSpec = makeBlockState("minecraft:air");
  const palette: BlockStateSpec[] = [airSpec];
  const paletteMap = new Map<string, number>([[airSpec.stateStr, 0]]);

  const internState = (spec: BlockStateSpec): number => {
    const existing = paletteMap.get(spec.stateStr);
    if (existing !== undefined) return existing;
    const idx = palette.length;
    if (idx >= MAX_LITEMATIC_PALETTE_LENGTH) {
      throw new RangeError(
        `PALETTE_LIMIT_EXCEEDED: World window palette length exceeds maximum supported Uint16 size (${MAX_LITEMATIC_PALETTE_LENGTH})`,
      );
    }
    palette.push(spec);
    paletteMap.set(spec.stateStr, idx);
    return idx;
  };

  const coverage: CoverageRegionSpec[] = [];
  const chunkStatusCounts: Record<string, number> = {};
  let incompleteChunkCount = 0;
  let missingChunkSlotCount = 0;
  let corruptChunkCount = 0;
  let corruptEntityChunkCount = 0;
  let detectedDataVersion = levelMeta.dataVersion;
  const observedDataVersions = new Set<number>();

  const blockEntities: Array<{
    readonly pos: Vec3;
    readonly meta: DesensitizedBlockEntityMeta;
    readonly rawNbt: unknown;
  }> = [];
  const entities: Array<{
    readonly meta: DesensitizedEntityMeta;
    readonly rawNbt: unknown;
  }> = [];
  const seenEntityUuids = new Set<string>();
  const pendingBlockTicks: unknown[] = [];
  const pendingFluidTicks: unknown[] = [];

  let cachedSnapshot: McVersionSnapshot | null = options.snapshot ?? null;
  const getSnapshot = (): McVersionSnapshot => {
    if (!cachedSnapshot) {
      cachedSnapshot = loadVersionSnapshotOrFallbackReadOnly(
        detectedDataVersion ?? SUPPORTED_RENOVATION_DATA_VERSION,
      );
    }
    return cachedSnapshot;
  };

  const cx0 = floorDiv(bounds.min.x, 16);
  const cx1 = floorDiv(bounds.max.x, 16);
  const cz0 = floorDiv(bounds.min.z, 16);
  const cz1 = floorDiv(bounds.max.z, 16);
  const sy0 = floorDiv(bounds.min.y, 16);
  const sy1 = floorDiv(bounds.max.y, 16);

  const origin: Vec3 = { x: bounds.min.x, y: bounds.min.y, z: bounds.min.z };

  const collectEntitiesFromList = (rawList: unknown): void => {
    if (!Array.isArray(rawList)) return;
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      const ent = item as Record<string, unknown>;
      if (!isEntityInsideBounds(ent, bounds)) continue;
      const uuidKey = getEntityUuidKey(ent);
      if (uuidKey) {
        if (seenEntityUuids.has(uuidKey)) continue;
        seenEntityUuids.add(uuidKey);
      }
      const cloned = deepCloneNbt(ent);
      const meta = translateWorldEntityToLocal(cloned, origin);
      entities.push({ meta, rawNbt: cloned });
    }
  };

  for (let cz = cz0; cz <= cz1; cz++) {
    const chunkMinZ = Math.max(bounds.min.z, cz * 16);
    const chunkMaxZ = Math.min(bounds.max.z, cz * 16 + 15);
    const rz = floorDiv(cz, 32);
    const rlz = floorMod(cz, 32);

    for (let cx = cx0; cx <= cx1; cx++) {
      const chunkMinX = Math.max(bounds.min.x, cx * 16);
      const chunkMaxX = Math.min(bounds.max.x, cx * 16 + 15);
      const rx = floorDiv(cx, 32);
      const rlx = floorMod(cx, 32);

      const chunkClippedBounds: Bounds3 = {
        min: { x: chunkMinX, y: bounds.min.y, z: chunkMinZ },
        max: { x: chunkMaxX, y: bounds.max.y, z: chunkMaxZ },
      };

      const reg = loadTerrainRegion(rx, rz);
      if (!reg.exists || !reg.buf) {
        missingChunkSlotCount++;
        coverage.push({
          bounds: chunkClippedBounds,
          dataState: "missing_slot",
          boundarySource: "likely_ungenerated",
          evidenceNote: `missing_region_file:r.${rx}.${rz}.mca`,
        });
        continue;
      }

      const decoded = await decodeChunkNbtFromRegionBuffer(reg.buf, rlx, rlz, maxChunkBytes);
      if (!decoded.ok) {
        if (decoded.state === "missing_slot") {
          missingChunkSlotCount++;
          coverage.push({
            bounds: chunkClippedBounds,
            dataState: "missing_slot",
            boundarySource: "likely_ungenerated",
            evidenceNote: `missing_chunk_slot:${cx},${cz}`,
          });
        } else {
          corruptChunkCount++;
          const note = `${decoded.detail}:chunk=${cx},${cz}`;
          warnings.push(`Corrupt or unsupported chunk (${cx},${cz}): ${decoded.detail}`);
          coverage.push({
            bounds: chunkClippedBounds,
            dataState: "corrupt_or_unsupported",
            boundarySource: "unknown",
            evidenceNote: note,
          });
        }
        continue;
      }

      const nbt = decoded.nbt;
      const chunkDv = toNum(nbt.DataVersion, 0);
      if (chunkDv > 0) {
        observedDataVersions.add(chunkDv);
        if (detectedDataVersion === undefined) {
          detectedDataVersion = chunkDv;
        }
      } else {
        observedDataVersions.add(0);
      }

      const eligibility = classifyDecodedChunkEligibility(nbt, cx, cz);
      const status = eligibility.status;
      chunkStatusCounts[status] = (chunkStatusCounts[status] ?? 0) + 1;

      if (eligibility.stability === "slot_mismatch" || eligibility.stability === "corrupt") {
        corruptChunkCount++;
        warnings.push(`Rejected chunk (${cx},${cz}): ${eligibility.reason}`);
        coverage.push({
          bounds: chunkClippedBounds,
          dataState: "corrupt_or_unsupported",
          boundarySource: "unknown",
          evidenceNote: `${eligibility.reason}:chunk=${cx},${cz}`,
        });
        continue;
      }

      if (eligibility.stability === "legacy_unconverted") {
        incompleteChunkCount++;
        warnings.push(
          `Legacy pre-1.18 chunk (${cx},${cz}) has unconverted Level.Sections (dv=${chunkDv}); leaving voxels UNSET instead of AIR.`,
        );
        coverage.push({
          bounds: chunkClippedBounds,
          dataState: "unloaded",
          boundarySource: "likely_ungenerated",
          evidenceNote: `${eligibility.reason}:chunk=${cx},${cz}`,
        });
        continue;
      }

      const canFillAbsentAsAir = eligibility.canFillAbsentSectionsAsAir;

      // Decode & strictly validate sections (incl. duplicate Y & corrupt block_states) BEFORE mutating presence/paletteIndices
      interface DecodedSectionWork {
        readonly sy: number;
        readonly indices: Uint16Array;
        readonly globalPaletteIdx: Uint16Array;
        readonly isAirMask: Uint8Array;
      }

      const sectionWork: Array<DecodedSectionWork | { readonly sy: number; readonly empty: true }> = [];
      let sectionCorruptError: string | null = null;

      try {
        const sectionByY = indexChunkSectionsStrict(nbt);
        for (let sy = sy0; sy <= sy1; sy++) {
          const sec = sectionByY.get(sy);
          const decodedSec = decodeStrictSectionBlockStates(sec);
          if (decodedSec === null) {
            // Valid absent section or valid light-only boundary section (block_states === undefined)
            sectionWork.push({ sy, empty: true });
            continue;
          }
          const { palette: secPalette, indices } = decodedSec;
          const globalPaletteIdx = new Uint16Array(secPalette.length);
          const isAirMask = new Uint8Array(secPalette.length);
          for (let pi = 0; pi < secPalette.length; pi++) {
            const spec = secPalette[pi]!;
            const air = isAirBlockId(spec.blockId);
            isAirMask[pi] = air ? 1 : 0;
            globalPaletteIdx[pi] = air && spec.blockId === "minecraft:air" ? 0 : internState(spec);
          }
          sectionWork.push({ sy, indices, globalPaletteIdx, isAirMask });
        }
      } catch (err) {
        sectionCorruptError = err instanceof Error ? err.message : String(err);
      }

      if (sectionCorruptError !== null) {
        corruptChunkCount++;
        warnings.push(`Corrupt block_states in chunk (${cx},${cz}): ${sectionCorruptError}`);
        coverage.push({
          bounds: chunkClippedBounds,
          dataState: "corrupt_or_unsupported",
          boundarySource: "unknown",
          evidenceNote: `corrupt_block_states:${sectionCorruptError}:chunk=${cx},${cz}`,
        });
        continue;
      }

      if (!eligibility.writable) {
        incompleteChunkCount++;
        coverage.push({
          bounds: chunkClippedBounds,
          dataState: "unloaded",
          boundarySource: "likely_ungenerated",
          evidenceNote: eligibility.reason,
        });
      }

      // Write decoded section voxels into IR arrays
      for (const work of sectionWork) {
        const wy0 = Math.max(bounds.min.y, work.sy * 16);
        const wy1 = Math.min(bounds.max.y, work.sy * 16 + 15);
        if ("empty" in work) {
          if (canFillAbsentAsAir) {
            for (let wy = wy0; wy <= wy1; wy++) {
              const lyOut = wy - bounds.min.y;
              for (let wz = chunkMinZ; wz <= chunkMaxZ; wz++) {
                const lzOut = wz - bounds.min.z;
                const rowBase = (lyOut * size.z + lzOut) * size.x;
                for (let wx = chunkMinX; wx <= chunkMaxX; wx++) {
                  const outIdx = rowBase + (wx - bounds.min.x);
                  presence[outIdx] = VoxelPresence.AIR;
                  paletteIndices[outIdx] = 0;
                }
              }
            }
          }
          // For !canFillAbsentAsAir (incomplete / below_zero_retrogen / missing DataVersion), leave UNSET!
          continue;
        }

        const { indices, globalPaletteIdx, isAirMask } = work;
        for (let wy = wy0; wy <= wy1; wy++) {
          const lySec = floorMod(wy, 16);
          const lyOut = wy - bounds.min.y;
          const secYBase = lySec * 256;
          for (let wz = chunkMinZ; wz <= chunkMaxZ; wz++) {
            const lzSec = floorMod(wz, 16);
            const lzOut = wz - bounds.min.z;
            const secYZBase = secYBase + lzSec * 16;
            const outRowBase = (lyOut * size.z + lzOut) * size.x;
            for (let wx = chunkMinX; wx <= chunkMaxX; wx++) {
              const lxSec = floorMod(wx, 16);
              const pLocal = indices[secYZBase + lxSec]!;
              const outIdx = outRowBase + (wx - bounds.min.x);
              if (isAirMask[pLocal] === 1) {
                if (canFillAbsentAsAir) {
                  presence[outIdx] = VoxelPresence.AIR;
                  paletteIndices[outIdx] = globalPaletteIdx[pLocal]!;
                }
                // For !canFillAbsentAsAir, intentionally leave presence[outIdx] === VoxelPresence.UNSET!
              } else {
                presence[outIdx] = VoxelPresence.BLOCK;
                paletteIndices[outIdx] = globalPaletteIdx[pLocal]!;
              }
            }
          }
        }
      }

      // Losslessly preserve block_entities inside bounds (local coords 0..size-1)
      const rawBlockEntities = Array.isArray(nbt.block_entities)
        ? (nbt.block_entities as readonly Record<string, unknown>[])
        : Array.isArray(nbt.TileEntities)
          ? (nbt.TileEntities as readonly Record<string, unknown>[])
          : [];
      for (const be of rawBlockEntities) {
        if (!be || typeof be !== "object") continue;
        const bx = toNum(be.x, NaN);
        const by = toNum(be.y, NaN);
        const bz = toNum(be.z, NaN);
        if (
          bx >= bounds.min.x &&
          bx <= bounds.max.x &&
          by >= bounds.min.y &&
          by <= bounds.max.y &&
          bz >= bounds.min.z &&
          bz <= bounds.max.z
        ) {
          const localPos: Vec3 = {
            x: bx - bounds.min.x,
            y: by - bounds.min.y,
            z: bz - bounds.min.z,
          };
          const cloned = deepCloneNbt(be);
          cloned.x = new NBT.Int32(localPos.x);
          cloned.y = new NBT.Int32(localPos.y);
          cloned.z = new NBT.Int32(localPos.z);
          const meta = desensitizeBlockEntity(cloned, localPos, getSnapshot());
          blockEntities.push({ pos: localPos, meta, rawNbt: cloned });
        }
      }

      // Losslessly preserve block_ticks and fluid_ticks inside bounds
      const rawBlockTicks = Array.isArray(nbt.block_ticks)
        ? (nbt.block_ticks as readonly Record<string, unknown>[])
        : Array.isArray(nbt.TileTicks)
          ? (nbt.TileTicks as readonly Record<string, unknown>[])
          : [];
      for (const tick of rawBlockTicks) {
        if (!tick || typeof tick !== "object") continue;
        const tx = toNum(tick.x, NaN);
        const ty = toNum(tick.y, NaN);
        const tz = toNum(tick.z, NaN);
        if (
          tx >= bounds.min.x &&
          tx <= bounds.max.x &&
          ty >= bounds.min.y &&
          ty <= bounds.max.y &&
          tz >= bounds.min.z &&
          tz <= bounds.max.z
        ) {
          const cloned = deepCloneNbt(tick);
          cloned.x = new NBT.Int32(tx - bounds.min.x);
          cloned.y = new NBT.Int32(ty - bounds.min.y);
          cloned.z = new NBT.Int32(tz - bounds.min.z);
          pendingBlockTicks.push(cloned);
        }
      }

      const rawFluidTicks = Array.isArray(nbt.fluid_ticks)
        ? (nbt.fluid_ticks as readonly Record<string, unknown>[])
        : Array.isArray(nbt.LiquidTicks)
          ? (nbt.LiquidTicks as readonly Record<string, unknown>[])
          : [];
      for (const tick of rawFluidTicks) {
        if (!tick || typeof tick !== "object") continue;
        const tx = toNum(tick.x, NaN);
        const ty = toNum(tick.y, NaN);
        const tz = toNum(tick.z, NaN);
        if (
          tx >= bounds.min.x &&
          tx <= bounds.max.x &&
          ty >= bounds.min.y &&
          ty <= bounds.max.y &&
          tz >= bounds.min.z &&
          tz <= bounds.max.z
        ) {
          const cloned = deepCloneNbt(tick);
          cloned.x = new NBT.Int32(tx - bounds.min.x);
          cloned.y = new NBT.Int32(ty - bounds.min.y);
          cloned.z = new NBT.Int32(tz - bounds.min.z);
          pendingFluidTicks.push(cloned);
        }
      }

      // Losslessly preserve entities from entities/r.<rx>.<rz>.mca (plus inline legacy Entities if any)
      if (includeEntities) {
        const entReg = loadEntitiesRegion(rx, rz);
        // Vanilla MC Java creates 0-byte placeholder `.mca` files in `entities/` for empty regions.
        // Non-zero byte truncated or corrupt entity files MUST increment `corruptEntityChunkCount`!
        if (entReg.exists && entReg.buf && entReg.buf.length > 0) {
          const entDecoded = await decodeChunkNbtFromRegionBuffer(
            entReg.buf,
            rlx,
            rlz,
            maxChunkBytes,
          );
          if (entDecoded.ok) {
            if (entDecoded.nbt.Entities !== undefined && !Array.isArray(entDecoded.nbt.Entities)) {
              corruptEntityChunkCount++;
              warnings.push(
                `Malformed Entities list in entities chunk (${cx},${cz}): expected array`,
              );
            } else if (Array.isArray(entDecoded.nbt.Entities)) {
              if (
                entDecoded.nbt.Entities.some(
                  (item) => !item || typeof item !== "object" || Array.isArray(item),
                )
              ) {
                corruptEntityChunkCount++;
                warnings.push(
                  `Malformed entity entry in entities chunk (${cx},${cz}): non-compound item`,
                );
              }
              collectEntitiesFromList(entDecoded.nbt.Entities);
            }
          } else if (entDecoded.state === "corrupt_or_unsupported") {
            corruptEntityChunkCount++;
            warnings.push(
              `Corrupt or unsupported entities chunk (${cx},${cz}): ${entDecoded.detail}`,
            );
          }
        }
        if (nbt.Entities !== undefined && !Array.isArray(nbt.Entities)) {
          corruptEntityChunkCount++;
          warnings.push(
            `Malformed inline Entities list in terrain chunk (${cx},${cz}): expected array`,
          );
        } else {
          collectEntitiesFromList(nbt.Entities);
        }
      }
    }
  }

  const allObservedDataVersions = new Set<number>(observedDataVersions);
  if (levelMeta.dataVersion !== undefined) {
    allObservedDataVersions.add(levelMeta.dataVersion);
  }
  const mixedDataVersions =
    allObservedDataVersions.size > 1
      ? [...allObservedDataVersions].sort((a, b) => a - b)
      : undefined;
  if (mixedDataVersions) {
    warnings.push(
      `Mixed chunk/world DataVersions detected across extracted window: [${mixedDataVersions.join(", ")}]`,
    );
  }

  // P0-4 (D-34): NEVER silently forge 4671 when neither level.dat nor any chunk declared a valid DataVersion!
  const finalDataVersion = detectedDataVersion ?? 0;
  const finalVersionId =
    finalDataVersion === SUPPORTED_RENOVATION_DATA_VERSION
      ? SUPPORTED_RENOVATION_VERSION_ID
      : finalDataVersion > 0
        ? (levelMeta.versionName ?? getVersionContext(finalDataVersion).versionId)
        : "unknown";
  const resolvedRegionName =
    options.regionName ??
    `${levelMeta.levelName ?? path.basename(resolvedWorldDir)}_${bounds.min.x}_${bounds.min.y}_${bounds.min.z}`;

  const originalFrame: OriginalSchematicFrame = {
    format: "litematic",
    sourceDataVersion: finalDataVersion,
    litematicVersion: 7,
    litematicSubVersion: 1,
    regionName: resolvedRegionName,
    sourceRegionCount: 1,
    sourceRegionNames: [resolvedRegionName],
    originalPosition: { ...origin },
    originalSignedSize: { ...size },
    negativeShift: { x: 0, y: 0, z: 0 },
    metadata: {
      Author: "Renoblock",
      Description: `Read-only world extract (${dimensionId})`,
      Name: resolvedRegionName,
    },
  };

  const sidecar: RawNbtSidecar = {
    blockEntities,
    entities,
    pendingBlockTicks,
    pendingFluidTicks,
  };

  const ir: CanonicalVoxelIR = {
    edition: "java",
    versionId: finalVersionId,
    dataVersion: finalDataVersion,
    size,
    palette,
    presence,
    paletteIndices,
    originalFrame,
    sidecar,
  };

  return {
    ir,
    origin,
    dimensionId,
    coverage,
    chunkStatusCounts,
    incompleteChunkCount,
    missingChunkSlotCount,
    corruptChunkCount,
    preservedEntityCount: entities.length,
    preservedBlockEntityCount: blockEntities.length,
    preservedBlockTickCount: pendingBlockTicks.length,
    preservedFluidTickCount: pendingFluidTicks.length,
    ...(mixedDataVersions !== undefined ? { mixedDataVersions } : {}),
    corruptEntityChunkCount,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// 3. Out-of-Box Boundary Functional Dependency Tracer
// ---------------------------------------------------------------------------

interface LazySectionDecoded {
  readonly palette: readonly BlockStateSpec[];
  readonly indices: Uint16Array;
}

interface LazyChunkRecord {
  readonly state: "full" | "incomplete" | "missing_slot" | "corrupt_or_unsupported";
  readonly status?: string;
  readonly rawSections: Map<number, Record<string, unknown>>;
  readonly decodedSections: Map<number, LazySectionDecoded | null | "corrupt">;
}

interface WorldBlockProbe {
  readonly state: ChunkDataState;
  readonly blockId: string;
  readonly properties: Readonly<Record<string, string>>;
  readonly isUnknownOrIncomplete: boolean;
}

function isInsideBounds(x: number, y: number, z: number, b: Bounds3): boolean {
  return (
    x >= b.min.x &&
    x <= b.max.x &&
    y >= b.min.y &&
    y <= b.max.y &&
    z >= b.min.z &&
    z <= b.max.z
  );
}

function resolveBoundaryTerminationReason(params: {
  readonly hasObserverOrRedstoneReceiver: boolean;
  readonly truncatedByMissingChunk: boolean;
  readonly truncatedByBudget: boolean;
}): BoundaryTraceTerminationReason {
  if (params.hasObserverOrRedstoneReceiver) return "receiver_found";
  if (params.truncatedByMissingChunk) return "missing_chunk";
  if (params.truncatedByBudget) return "budget_exhausted";
  return "natural_end";
}

function observerFacesToward(
  obsPos: Vec3,
  obsProps: Readonly<Record<string, string>>,
  targetPos: Vec3,
): boolean {
  const facing = obsProps.facing;
  if (!facing) return true; // If facing property absent, conservatively treat as potentially observing
  const dx = targetPos.x - obsPos.x;
  const dy = targetPos.y - obsPos.y;
  const dz = targetPos.z - obsPos.z;
  if (dx === 1 && dy === 0 && dz === 0) return facing === "east";
  if (dx === -1 && dy === 0 && dz === 0) return facing === "west";
  if (dx === 0 && dy === 1 && dz === 0) return facing === "up";
  if (dx === 0 && dy === -1 && dz === 0) return facing === "down";
  if (dx === 0 && dy === 0 && dz === 1) return facing === "south";
  if (dx === 0 && dy === 0 && dz === -1) return facing === "north";
  return false;
}

/**
 * Inspects the 6 faces of `bounds` and traces continuous out-of-box functional chains
 * (vertical `*_wall` signal columns, rail corridors, and redstone circuits) on-demand
 * up to `maxTraceDepth` blocks outside `bounds`, strictly read-only.
 */
export async function traceOutOfBoxBoundaryDeps(
  worldDir: string,
  bounds: Bounds3,
  options: TraceOutOfBoxBoundaryDepsOptions = {},
): Promise<TraceOutOfBoxBoundaryDepsResult> {
  const resolvedWorldDir = path.resolve(worldDir);
  if (!fs.existsSync(resolvedWorldDir) || !fs.statSync(resolvedWorldDir).isDirectory()) {
    throw new Error(`World directory does not exist: ${resolvedWorldDir}`);
  }
  validateBounds(bounds);

  const maxTraceDepth = options.maxTraceDepth ?? DEFAULT_MAX_TRACE_DEPTH;
  if (!Number.isSafeInteger(maxTraceDepth) || maxTraceDepth < 1) {
    throw new RangeError(`Invalid maxTraceDepth ${maxTraceDepth}: must be an integer >= 1`);
  }
  const maxChunkBytes = options.maxChunkDecompressedBytes ?? DEFAULT_MAX_CHUNK_DECOMPRESSED_BYTES;
  const levelMeta = await readWorldLevelDat(resolvedWorldDir, []);
  const { regionDir } = resolveDimensionSubdirs(
    resolvedWorldDir,
    options.dimensionId,
    levelMeta.dataVersion,
  );

  const loadRegion = createReadOnlyRegionCache(regionDir);
  const chunkCache = new Map<string, LazyChunkRecord>();
  const boxCx0 = floorDiv(bounds.min.x, 16);
  const boxCx1 = floorDiv(bounds.max.x, 16);
  const boxCz0 = floorDiv(bounds.min.z, 16);
  const boxCz1 = floorDiv(bounds.max.z, 16);
  let outsideChunksLoaded = 0;

  const getChunk = async (cx: number, cz: number): Promise<LazyChunkRecord> => {
    const key = `${cx},${cz}`;
    const cached = chunkCache.get(key);
    if (cached) return cached;

    const isOutsideBoxXZ = cx < boxCx0 || cx > boxCx1 || cz < boxCz0 || cz > boxCz1;
    const rx = floorDiv(cx, 32);
    const rz = floorDiv(cz, 32);
    const rlx = floorMod(cx, 32);
    const rlz = floorMod(cz, 32);

    const reg = loadRegion(rx, rz);
    if (!reg.exists || !reg.buf) {
      const rec: LazyChunkRecord = {
        state: "missing_slot",
        rawSections: new Map(),
        decodedSections: new Map(),
      };
      chunkCache.set(key, rec);
      return rec;
    }

    const decoded = await decodeChunkNbtFromRegionBuffer(reg.buf, rlx, rlz, maxChunkBytes);
    if (!decoded.ok) {
      const rec: LazyChunkRecord = {
        state: decoded.state,
        rawSections: new Map(),
        decodedSections: new Map(),
      };
      chunkCache.set(key, rec);
      return rec;
    }

    if (isOutsideBoxXZ) outsideChunksLoaded++;
    const status = extractChunkStatus(decoded.nbt);
    let rawSections: Map<number, Record<string, unknown>>;
    try {
      rawSections = indexChunkSectionsStrict(decoded.nbt);
    } catch {
      const rec: LazyChunkRecord = {
        state: "corrupt_or_unsupported",
        rawSections: new Map(),
        decodedSections: new Map(),
      };
      chunkCache.set(key, rec);
      return rec;
    }
    const rec: LazyChunkRecord = {
      state: isChunkStatusFull(status) ? "full" : "incomplete",
      status,
      rawSections,
      decodedSections: new Map(),
    };
    chunkCache.set(key, rec);
    return rec;
  };

  const probeWorldBlock = async (wx: number, wy: number, wz: number): Promise<WorldBlockProbe> => {
    const cx = floorDiv(wx, 16);
    const cz = floorDiv(wz, 16);
    const chunk = await getChunk(cx, cz);
    if (chunk.state === "missing_slot") {
      return {
        state: "missing_slot",
        blockId: "minecraft:air",
        properties: {},
        isUnknownOrIncomplete: true,
      };
    }
    if (chunk.state === "corrupt_or_unsupported") {
      return {
        state: "corrupt_or_unsupported",
        blockId: "minecraft:air",
        properties: {},
        isUnknownOrIncomplete: true,
      };
    }

    const sy = floorDiv(wy, 16);
    let secDec = chunk.decodedSections.get(sy);
    if (secDec === undefined) {
      const rawSec = chunk.rawSections.get(sy);
      try {
        secDec = decodeStrictSectionBlockStates(rawSec);
      } catch {
        secDec = "corrupt";
      }
      chunk.decodedSections.set(sy, secDec);
    }

    if (secDec === "corrupt") {
      return {
        state: "corrupt_or_unsupported",
        blockId: "minecraft:air",
        properties: {},
        isUnknownOrIncomplete: true,
      };
    }
    if (secDec === null) {
      return chunk.state === "full"
        ? {
            state: "known_air",
            blockId: "minecraft:air",
            properties: {},
            isUnknownOrIncomplete: false,
          }
        : {
            state: "unloaded",
            blockId: "minecraft:air",
            properties: {},
            isUnknownOrIncomplete: true,
          };
    }

    const lx = floorMod(wx, 16);
    const ly = floorMod(wy, 16);
    const lz = floorMod(wz, 16);
    const spec = secDec.palette[secDec.indices[ly * 256 + lz * 16 + lx]!]!;
    const air = isAirBlockId(spec.blockId);
    if (air) {
      return chunk.state === "full"
        ? {
            state: "known_air",
            blockId: spec.blockId,
            properties: spec.properties,
            isUnknownOrIncomplete: false,
          }
        : {
            state: "unloaded",
            blockId: spec.blockId,
            properties: spec.properties,
            isUnknownOrIncomplete: true,
          };
    }
    return {
      state: "known_block",
      blockId: spec.blockId,
      properties: spec.properties,
      isUnknownOrIncomplete: false,
    };
  };

  const dependencies: BoundaryDependency[] = [];
  let inspectedBoundaryBlocks = 0;

  const toLocal = (wx: number, wy: number, wz: number): Vec3 => ({
    x: wx - bounds.min.x,
    y: wy - bounds.min.y,
    z: wz - bounds.min.z,
  });

  // Helper: trace vertical *_wall column extending below bounds.min.y or above bounds.max.y
  const traceVerticalWall = async (
    face: "down" | "up",
    entryPosWorld: Vec3,
    entryBlockId: string,
  ): Promise<BoundaryDependency | null> => {
    const dy = face === "down" ? -1 : 1;
    let outsideLength = 0;
    let lastWallPos: Vec3 | null = null;
    let lastWallBlockId = entryBlockId;
    let truncatedByMissingChunk = false;
    let truncatedByBudget = false;
    let continuedPosWorld: Vec3 | null = null;

    interface ReceiverHit {
      readonly blockId: string;
      readonly pos: Vec3;
      readonly priority: number; // 3 = inward-facing observer, 2 = other observer, 1 = other redstone receiver
    }
    let inlineReceiver: ReceiverHit | null = null;
    let sideReceiver: ReceiverHit | null = null;
    let endBlock: { readonly blockId: string; readonly pos: Vec3 } | null = null;

    const pickBetterReceiver = (
      current: ReceiverHit | null,
      nbPos: Vec3,
      wallPos: Vec3,
      nb: WorldBlockProbe,
    ): ReceiverHit | null => {
      if (nb.isUnknownOrIncomplete || !isMcaWallSignalReceiverId(nb.blockId)) return current;
      let priority = 1;
      if (nb.blockId === "minecraft:observer") {
        priority = observerFacesToward(nbPos, nb.properties, wallPos) ? 3 : 2;
      }
      // Prefer higher priority, or deeper along the shaft on equal priority
      if (!current || priority >= current.priority) {
        return { blockId: nb.blockId, pos: nbPos, priority };
      }
      return current;
    };

    for (let step = 1; step <= maxTraceDepth; step++) {
      const wy = entryPosWorld.y + dy * step;
      const probe = await probeWorldBlock(entryPosWorld.x, wy, entryPosWorld.z);
      if (probe.isUnknownOrIncomplete) {
        truncatedByMissingChunk = true;
        break;
      }
      if (isWallBlockId(probe.blockId)) {
        outsideLength++;
        lastWallBlockId = probe.blockId;
        lastWallPos = { x: entryPosWorld.x, y: wy, z: entryPosWorld.z };

        // Check 4 horizontal neighbors around this wall block for observers/redstone receivers
        const horizOffsets: readonly (readonly [number, number])[] = [
          [-1, 0],
          [1, 0],
          [0, -1],
          [0, 1],
        ];
        for (const [ox, oz] of horizOffsets) {
          const nbPos: Vec3 = { x: entryPosWorld.x + ox, y: wy, z: entryPosWorld.z + oz };
          const nb = await probeWorldBlock(nbPos.x, nbPos.y, nbPos.z);
          if (nb.isUnknownOrIncomplete) {
            truncatedByMissingChunk = true;
          } else {
            sideReceiver = pickBetterReceiver(sideReceiver, nbPos, lastWallPos, nb);
          }
        }
      } else {
        const curPos: Vec3 = { x: entryPosWorld.x, y: wy, z: entryPosWorld.z };
        endBlock = { blockId: probe.blockId, pos: curPos };
        if (isMcaWallSignalReceiverId(probe.blockId)) {
          const pri =
            probe.blockId === "minecraft:observer"
              ? observerFacesToward(curPos, probe.properties, lastWallPos ?? entryPosWorld)
                ? 3
                : 2
              : 1;
          inlineReceiver = { blockId: probe.blockId, pos: curPos, priority: pri };
        }
        break;
      }
    }

    if (outsideLength === 0 && !inlineReceiver && !truncatedByMissingChunk) {
      return null;
    }

    // Check one axial step beyond maxTraceDepth when all maxTraceDepth steps were wall blocks
    // to distinguish confirmed inert natural termination vs continuing column (budget_exhausted)
    // vs immediate receiver vs missing/incomplete chunk.
    if (outsideLength === maxTraceDepth && !inlineReceiver && !endBlock) {
      const beyondY = entryPosWorld.y + dy * (maxTraceDepth + 1);
      const beyondPos: Vec3 = { x: entryPosWorld.x, y: beyondY, z: entryPosWorld.z };
      const beyond = await probeWorldBlock(beyondPos.x, beyondPos.y, beyondPos.z);
      if (beyond.isUnknownOrIncomplete) {
        truncatedByMissingChunk = true;
      } else if (isMcaWallSignalReceiverId(beyond.blockId)) {
        const pri =
          beyond.blockId === "minecraft:observer"
            ? observerFacesToward(beyondPos, beyond.properties, lastWallPos ?? entryPosWorld)
              ? 3
              : 2
            : 1;
        inlineReceiver = {
          blockId: beyond.blockId,
          pos: beyondPos,
          priority: pri,
        };
      } else if (isWallBlockId(beyond.blockId)) {
        truncatedByBudget = true;
        continuedPosWorld = beyondPos;
      } else {
        endBlock = { blockId: beyond.blockId, pos: beyondPos };
      }
    }

    let terminalBlockId: string;
    let terminalPosWorld: Vec3;
    let hasObserverOrRedstoneReceiver = false;

    const chosenReceiver =
      inlineReceiver && sideReceiver
        ? inlineReceiver.priority >= sideReceiver.priority
          ? inlineReceiver
          : sideReceiver
        : (inlineReceiver ?? sideReceiver);

    if (chosenReceiver) {
      terminalBlockId = chosenReceiver.blockId;
      terminalPosWorld = chosenReceiver.pos;
      hasObserverOrRedstoneReceiver = true;
    } else if (endBlock) {
      terminalBlockId = endBlock.blockId;
      terminalPosWorld = endBlock.pos;
    } else {
      terminalBlockId = lastWallBlockId;
      terminalPosWorld = lastWallPos ?? entryPosWorld;
    }

    const terminationReason = resolveBoundaryTerminationReason({
      hasObserverOrRedstoneReceiver,
      truncatedByMissingChunk,
      truncatedByBudget,
    });

    const note =
      terminationReason === "receiver_found"
        ? `Vertical wall column extends ${outsideLength} blocks ${face} from Y=${entryPosWorld.y} and couples to ${terminalBlockId} at (${terminalPosWorld.x},${terminalPosWorld.y},${terminalPosWorld.z}).`
        : terminationReason === "missing_chunk"
          ? `Vertical wall column extends ${outsideLength} blocks ${face} from Y=${entryPosWorld.y} and is truncated by missing/incomplete chunk.`
          : terminationReason === "budget_exhausted"
            ? `Vertical wall column extends ${outsideLength} blocks ${face} from Y=${entryPosWorld.y} and exhausted maxTraceDepth=${maxTraceDepth} while wall continues at (${(continuedPosWorld ?? terminalPosWorld).x},${(continuedPosWorld ?? terminalPosWorld).y},${(continuedPosWorld ?? terminalPosWorld).z}).`
            : `Vertical wall column extends ${outsideLength} blocks ${face} from Y=${entryPosWorld.y}, terminating naturally at ${terminalBlockId} (${terminalPosWorld.x},${terminalPosWorld.y},${terminalPosWorld.z}).`;

    return {
      kind: "vertical_wall_signal_column",
      face,
      entryPosWorld,
      entryPosLocal: toLocal(entryPosWorld.x, entryPosWorld.y, entryPosWorld.z),
      entryBlockId,
      outsideLength,
      terminalBlockId,
      terminalPosWorld,
      hasObserverOrRedstoneReceiver,
      truncatedByMissingChunk,
      truncatedByBudget,
      terminationReason,
      note,
    };
  };

  const RAIL_PORTS_MCA: Readonly<
    Record<string, { readonly dirs: ReadonlySet<string>; readonly asc: string | null }>
  > = {
    north_south: { dirs: new Set(["north", "south"]), asc: null },
    east_west: { dirs: new Set(["east", "west"]), asc: null },
    ascending_north: { dirs: new Set(["north", "south"]), asc: "north" },
    ascending_south: { dirs: new Set(["north", "south"]), asc: "south" },
    ascending_east: { dirs: new Set(["east", "west"]), asc: "east" },
    ascending_west: { dirs: new Set(["east", "west"]), asc: "west" },
    north_east: { dirs: new Set(["north", "east"]), asc: null },
    north_west: { dirs: new Set(["north", "west"]), asc: null },
    south_east: { dirs: new Set(["south", "east"]), asc: null },
    south_west: { dirs: new Set(["south", "west"]), asc: null },
  };
  const OPP_CARDINAL: Readonly<Record<string, string>> = {
    north: "south",
    south: "north",
    east: "west",
    west: "east",
    up: "down",
    down: "up",
  };
  const railsConnectByShape = (
    shapeA: string | undefined,
    dxStep: number,
    dyStep: number,
    dzStep: number,
    shapeB: string | undefined,
  ): boolean => {
    const dirAB =
      dxStep === 1 && dzStep === 0
        ? "east"
        : dxStep === -1 && dzStep === 0
          ? "west"
          : dxStep === 0 && dzStep === 1
            ? "south"
            : dxStep === 0 && dzStep === -1
              ? "north"
              : null;
    if (!dirAB) return false;
    const dirBA = OPP_CARDINAL[dirAB]!;
    const pA = shapeA ? RAIL_PORTS_MCA[shapeA] : undefined;
    const pB = shapeB ? RAIL_PORTS_MCA[shapeB] : undefined;
    if (pA) {
      if (!pA.dirs.has(dirAB)) return false;
      if (dyStep === 1 && pA.asc !== dirAB) return false;
      if (dyStep <= 0 && pA.asc === dirAB) return false;
    }
    if (pB) {
      if (!pB.dirs.has(dirBA)) return false;
      if (dyStep === -1 && pB.asc !== dirBA) return false;
      if (dyStep >= 0 && pB.asc === dirBA) return false;
    }
    return true;
  };

  // Helper: trace rail corridor crossing a boundary face (Codex B5 + C7 rail port metadata & shape connectivity)
  const traceRailCorridor = async (
    face: CardinalDir,
    outDir: readonly [number, number, number],
    entryPosWorld: Vec3,
    entryBlockId: string,
    entryProps: Readonly<Record<string, string>>,
  ): Promise<BoundaryDependency | null> => {
    const [dx, dy, dz] = outDir;
    const entryShape = entryProps.shape;
    const seeds: Array<{ readonly pos: Vec3; readonly blockId: string; readonly shape?: string; readonly depth: number }> = [];
    let truncatedByMissingChunk = false;
    let truncatedByBudget = false;

    const candidateSteps: Vec3[] =
      dy === 0
        ? [
            { x: entryPosWorld.x + dx, y: entryPosWorld.y, z: entryPosWorld.z + dz },
            { x: entryPosWorld.x + dx, y: entryPosWorld.y + 1, z: entryPosWorld.z + dz },
            { x: entryPosWorld.x + dx, y: entryPosWorld.y - 1, z: entryPosWorld.z + dz },
          ]
        : [{ x: entryPosWorld.x, y: entryPosWorld.y + dy, z: entryPosWorld.z }];

    for (const cPos of candidateSteps) {
      if (isInsideBounds(cPos.x, cPos.y, cPos.z, bounds)) continue;
      const probe = await probeWorldBlock(cPos.x, cPos.y, cPos.z);
      if (probe.isUnknownOrIncomplete) {
        truncatedByMissingChunk = true;
      } else if (isRailBlockId(probe.blockId)) {
        const sdx = cPos.x - entryPosWorld.x;
        const sdy = cPos.y - entryPosWorld.y;
        const sdz = cPos.z - entryPosWorld.z;
        if (dy !== 0 || railsConnectByShape(entryShape, sdx, sdy, sdz, probe.properties.shape)) {
          seeds.push({
            pos: cPos,
            blockId: probe.blockId,
            ...(probe.properties.shape ? { shape: probe.properties.shape } : {}),
            depth: 1,
          });
        }
      }
    }

    if (seeds.length === 0 && !truncatedByMissingChunk) return null;

    const maxVisited = maxTraceDepth * 4;
    const visited = new Set<string>();
    const queue: Array<{ readonly pos: Vec3; readonly blockId: string; readonly shape?: string; readonly depth: number }> = [];
    for (const s of seeds) {
      const k = `${s.pos.x},${s.pos.y},${s.pos.z}`;
      if (!visited.has(k)) {
        if (visited.size >= maxVisited) {
          truncatedByBudget = true;
        } else {
          visited.add(k);
          queue.push(s);
        }
      }
    }

    let maxDepthReached = seeds.length > 0 ? 1 : 0;
    let terminalBlockId = seeds[0]?.blockId ?? entryBlockId;
    let terminalPosWorld: Vec3 = seeds[0]?.pos ?? {
      x: entryPosWorld.x + dx,
      y: entryPosWorld.y + dy,
      z: entryPosWorld.z + dz,
    };
    let hasObserverOrRedstoneReceiver = entryBlockId === "minecraft:detector_rail";

    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++]!;
      if (cur.depth >= maxDepthReached) {
        maxDepthReached = cur.depth;
        terminalBlockId = cur.blockId;
        terminalPosWorld = cur.pos;
      }
      if (cur.blockId === "minecraft:detector_rail") {
        hasObserverOrRedstoneReceiver = true;
      }

      // Check immediate redstone receivers adjacent to rail (e.g., observer/torch/block powering/reading rail)
      const adjDirs: readonly (readonly [number, number, number])[] = [
        [1, 0, 0],
        [-1, 0, 0],
        [0, 1, 0],
        [0, -1, 0],
        [0, 0, 1],
        [0, 0, -1],
      ];
      for (const [ax, ay, az] of adjDirs) {
        const nx = cur.pos.x + ax;
        const ny = cur.pos.y + ay;
        const nz = cur.pos.z + az;
        if (isInsideBounds(nx, ny, nz, bounds)) continue;
        const nb = await probeWorldBlock(nx, ny, nz);
        if (nb.isUnknownOrIncomplete) {
          truncatedByMissingChunk = true;
        } else if (isMcaRedstoneComponentId(nb.blockId)) {
          hasObserverOrRedstoneReceiver = true;
        }
      }

      const atDepthCap = cur.depth >= maxTraceDepth;

      const horizSteps: readonly (readonly [number, number])[] = [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ];
      for (const [hx, hz] of horizSteps) {
        for (const hy of [0, 1, -1] as const) {
          const nx = cur.pos.x + hx;
          const ny = cur.pos.y + hy;
          const nz = cur.pos.z + hz;
          if (isInsideBounds(nx, ny, nz, bounds)) continue;
          const k = `${nx},${ny},${nz}`;
          if (visited.has(k)) continue;
          const nb = await probeWorldBlock(nx, ny, nz);
          if (nb.isUnknownOrIncomplete) {
            truncatedByMissingChunk = true;
          } else if (isRailBlockId(nb.blockId) && railsConnectByShape(cur.shape, hx, hy, hz, nb.properties.shape)) {
            if (atDepthCap || visited.size >= maxVisited) {
              truncatedByBudget = true;
            } else {
              visited.add(k);
              queue.push({
                pos: { x: nx, y: ny, z: nz },
                blockId: nb.blockId,
                ...(nb.properties.shape ? { shape: nb.properties.shape } : {}),
                depth: cur.depth + 1,
              });
            }
          }
        }
      }
    }

    const firstSeedDy = seeds[0] ? seeds[0].pos.y - entryPosWorld.y : 0;
    const slope: "flat" | "ascending" | "descending" =
      firstSeedDy > 0 || entryShape === `ascending_${face}`
        ? "ascending"
        : firstSeedDy < 0 || (OPP_CARDINAL[face] !== undefined && entryShape === `ascending_${OPP_CARDINAL[face]}`)
          ? "descending"
          : "flat";
    const clearanceAbove = slope === "flat" ? 2 : 3;
    const railPort: RailBoundaryPortMetadata = {
      direction: face,
      slope,
      ...(entryShape ? { entryShape } : {}),
      requiredClearance: {
        aboveBlocks: clearanceAbove,
        minClearYWorld: entryPosWorld.y + 1,
        maxClearYWorld: entryPosWorld.y + clearanceAbove,
      },
    };

    const terminationReason = resolveBoundaryTerminationReason({
      hasObserverOrRedstoneReceiver,
      truncatedByMissingChunk,
      truncatedByBudget,
    });

    const note =
      terminationReason === "missing_chunk"
        ? `Rail corridor exits ${face} face (${slope}, clearance=${clearanceAbove}) at (${entryPosWorld.x},${entryPosWorld.y},${entryPosWorld.z}), traced ${maxDepthReached} blocks outside before hitting missing/incomplete chunk.`
        : terminationReason === "budget_exhausted"
          ? `Rail corridor exits ${face} face (${slope}, clearance=${clearanceAbove}) at (${entryPosWorld.x},${entryPosWorld.y},${entryPosWorld.z}), exhausted trace budget (maxTraceDepth=${maxTraceDepth}, maxVisited=${maxVisited}) while rails continue past (${terminalPosWorld.x},${terminalPosWorld.y},${terminalPosWorld.z}).`
          : `Rail corridor exits ${face} face (${slope}, clearance=${clearanceAbove}) at (${entryPosWorld.x},${entryPosWorld.y},${entryPosWorld.z}), traced ${maxDepthReached} blocks outside to ${terminalBlockId} at (${terminalPosWorld.x},${terminalPosWorld.y},${terminalPosWorld.z}).`;

    return {
      kind: "rail_corridor",
      face,
      entryPosWorld,
      entryPosLocal: toLocal(entryPosWorld.x, entryPosWorld.y, entryPosWorld.z),
      entryBlockId,
      outsideLength: maxDepthReached,
      terminalBlockId,
      terminalPosWorld,
      hasObserverOrRedstoneReceiver,
      truncatedByMissingChunk,
      truncatedByBudget,
      terminationReason,
      note,
      railPort,
    };
  };

  // Helper: trace redstone component circuit crossing a boundary face
  const traceRedstoneCircuit = async (
    face: CardinalDir,
    outDir: readonly [number, number, number],
    entryPosWorld: Vec3,
    entryBlockId: string,
  ): Promise<BoundaryDependency | null> => {
    const [dx, dy, dz] = outDir;
    const candidateSteps: Vec3[] =
      entryBlockId === "minecraft:redstone_wire" && dy === 0
        ? [
            { x: entryPosWorld.x + dx, y: entryPosWorld.y, z: entryPosWorld.z + dz },
            { x: entryPosWorld.x + dx, y: entryPosWorld.y + 1, z: entryPosWorld.z + dz },
            { x: entryPosWorld.x + dx, y: entryPosWorld.y - 1, z: entryPosWorld.z + dz },
          ]
        : [{ x: entryPosWorld.x + dx, y: entryPosWorld.y + dy, z: entryPosWorld.z + dz }];

    const seeds: Array<{ readonly pos: Vec3; readonly blockId: string; readonly depth: number }> = [];
    let truncatedByMissingChunk = false;
    let truncatedByBudget = false;
    let hasObserverOrRedstoneReceiver = false;
    let immediateReceiver: { readonly blockId: string; readonly pos: Vec3 } | null = null;

    for (const cPos of candidateSteps) {
      if (isInsideBounds(cPos.x, cPos.y, cPos.z, bounds)) continue;
      const probe = await probeWorldBlock(cPos.x, cPos.y, cPos.z);
      if (probe.isUnknownOrIncomplete) {
        truncatedByMissingChunk = true;
      } else if (isMcaRedstoneComponentId(probe.blockId)) {
        seeds.push({ pos: cPos, blockId: probe.blockId, depth: 1 });
        if (probe.blockId !== "minecraft:redstone_wire") {
          hasObserverOrRedstoneReceiver = true;
        }
      } else if (isMcaWallSignalReceiverId(probe.blockId)) {
        hasObserverOrRedstoneReceiver = true;
        if (!immediateReceiver) {
          immediateReceiver = { blockId: probe.blockId, pos: cPos };
        }
      }
    }

    if (seeds.length === 0 && !immediateReceiver && !truncatedByMissingChunk) return null;

    const maxVisited = maxTraceDepth * 4;
    const visited = new Set<string>();
    const queue: Array<{ readonly pos: Vec3; readonly blockId: string; readonly depth: number }> = [];
    for (const s of seeds) {
      const k = `${s.pos.x},${s.pos.y},${s.pos.z}`;
      if (!visited.has(k)) {
        if (visited.size >= maxVisited) {
          truncatedByBudget = true;
        } else {
          visited.add(k);
          queue.push(s);
        }
      }
    }

    let maxDepthReached = seeds.length > 0 || immediateReceiver ? 1 : 0;
    let terminalBlockId = seeds[0]?.blockId ?? immediateReceiver?.blockId ?? entryBlockId;
    let terminalPosWorld: Vec3 =
      seeds[0]?.pos ??
      immediateReceiver?.pos ?? {
        x: entryPosWorld.x + dx,
        y: entryPosWorld.y + dy,
        z: entryPosWorld.z + dz,
      };
    let receiverTerminal: { readonly blockId: string; readonly pos: Vec3 } | null = immediateReceiver;

    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++]!;
      if (cur.depth >= maxDepthReached) {
        maxDepthReached = cur.depth;
        terminalBlockId = cur.blockId;
        terminalPosWorld = cur.pos;
      }
      if (cur.blockId !== "minecraft:redstone_wire") {
        hasObserverOrRedstoneReceiver = true;
        receiverTerminal = { blockId: cur.blockId, pos: cur.pos };
      }

      const atDepthCap = cur.depth >= maxTraceDepth;

      const stepDirs: Array<readonly [number, number, number]> = [
        [1, 0, 0],
        [-1, 0, 0],
        [0, 1, 0],
        [0, -1, 0],
        [0, 0, 1],
        [0, 0, -1],
      ];
      if (cur.blockId === "minecraft:redstone_wire") {
        stepDirs.push(
          [1, 1, 0],
          [1, -1, 0],
          [-1, 1, 0],
          [-1, -1, 0],
          [0, 1, 1],
          [0, -1, 1],
          [0, 1, -1],
          [0, -1, -1],
        );
      }
      for (const [sx, sy, sz] of stepDirs) {
        const nx = cur.pos.x + sx;
        const ny = cur.pos.y + sy;
        const nz = cur.pos.z + sz;
        if (isInsideBounds(nx, ny, nz, bounds)) continue;
        const k = `${nx},${ny},${nz}`;
        if (visited.has(k)) continue;
        const nb = await probeWorldBlock(nx, ny, nz);
        if (nb.isUnknownOrIncomplete) {
          truncatedByMissingChunk = true;
        } else if (isMcaRedstoneComponentId(nb.blockId)) {
          if (nb.blockId !== "minecraft:redstone_wire") {
            hasObserverOrRedstoneReceiver = true;
            receiverTerminal = { blockId: nb.blockId, pos: { x: nx, y: ny, z: nz } };
          }
          if (atDepthCap || visited.size >= maxVisited) {
            truncatedByBudget = true;
          } else {
            visited.add(k);
            queue.push({ pos: { x: nx, y: ny, z: nz }, blockId: nb.blockId, depth: cur.depth + 1 });
          }
        } else if (
          Math.abs(sx) + Math.abs(sy) + Math.abs(sz) === 1 &&
          isMcaWallSignalReceiverId(nb.blockId)
        ) {
          hasObserverOrRedstoneReceiver = true;
          receiverTerminal = { blockId: nb.blockId, pos: { x: nx, y: ny, z: nz } };
        }
      }
    }

    if (receiverTerminal) {
      terminalBlockId = receiverTerminal.blockId;
      terminalPosWorld = receiverTerminal.pos;
    }

    const terminationReason = resolveBoundaryTerminationReason({
      hasObserverOrRedstoneReceiver,
      truncatedByMissingChunk,
      truncatedByBudget,
    });

    const note =
      terminationReason === "missing_chunk"
        ? `Redstone circuit (${entryBlockId}) exits ${face} face at (${entryPosWorld.x},${entryPosWorld.y},${entryPosWorld.z}), truncated by missing/incomplete chunk after ${maxDepthReached} blocks.`
        : terminationReason === "budget_exhausted"
          ? `Redstone circuit (${entryBlockId}) exits ${face} face at (${entryPosWorld.x},${entryPosWorld.y},${entryPosWorld.z}), exhausted trace budget (maxTraceDepth=${maxTraceDepth}, maxVisited=${maxVisited}) while circuit continues past (${terminalPosWorld.x},${terminalPosWorld.y},${terminalPosWorld.z}).`
          : `Redstone circuit (${entryBlockId}) exits ${face} face at (${entryPosWorld.x},${entryPosWorld.y},${entryPosWorld.z}), traced ${maxDepthReached} blocks outside to ${terminalBlockId} at (${terminalPosWorld.x},${terminalPosWorld.y},${terminalPosWorld.z}).`;

    return {
      kind: "redstone_circuit",
      face,
      entryPosWorld,
      entryPosLocal: toLocal(entryPosWorld.x, entryPosWorld.y, entryPosWorld.z),
      entryBlockId,
      outsideLength: maxDepthReached,
      terminalBlockId,
      terminalPosWorld,
      hasObserverOrRedstoneReceiver,
      truncatedByMissingChunk,
      truncatedByBudget,
      terminationReason,
      note,
    };
  };

  const inspectBoundaryCell = async (
    face: CardinalDir,
    outDir: readonly [number, number, number],
    wx: number,
    wy: number,
    wz: number,
  ): Promise<void> => {
    inspectedBoundaryBlocks++;
    const probe = await probeWorldBlock(wx, wy, wz);
    if (probe.state !== "known_block") return;

    const entryPosWorld: Vec3 = { x: wx, y: wy, z: wz };
    if ((face === "down" || face === "up") && isWallBlockId(probe.blockId)) {
      const dep = await traceVerticalWall(face, entryPosWorld, probe.blockId);
      if (dep) dependencies.push(dep);
      return;
    }
    if (isRailBlockId(probe.blockId)) {
      const dep = await traceRailCorridor(face, outDir, entryPosWorld, probe.blockId, probe.properties);
      if (dep) dependencies.push(dep);
      return;
    }
    if (isMcaRedstoneComponentId(probe.blockId)) {
      const dep = await traceRedstoneCircuit(face, outDir, entryPosWorld, probe.blockId);
      if (dep) dependencies.push(dep);
    }
  };

  // Face 1: down (-Y, y = bounds.min.y)
  for (let wz = bounds.min.z; wz <= bounds.max.z; wz++) {
    for (let wx = bounds.min.x; wx <= bounds.max.x; wx++) {
      await inspectBoundaryCell("down", [0, -1, 0], wx, bounds.min.y, wz);
    }
  }
  // Face 2: up (+Y, y = bounds.max.y)
  for (let wz = bounds.min.z; wz <= bounds.max.z; wz++) {
    for (let wx = bounds.min.x; wx <= bounds.max.x; wx++) {
      await inspectBoundaryCell("up", [0, 1, 0], wx, bounds.max.y, wz);
    }
  }
  // Face 3: west (-X, x = bounds.min.x)
  for (let wy = bounds.min.y; wy <= bounds.max.y; wy++) {
    for (let wz = bounds.min.z; wz <= bounds.max.z; wz++) {
      await inspectBoundaryCell("west", [-1, 0, 0], bounds.min.x, wy, wz);
    }
  }
  // Face 4: east (+X, x = bounds.max.x)
  for (let wy = bounds.min.y; wy <= bounds.max.y; wy++) {
    for (let wz = bounds.min.z; wz <= bounds.max.z; wz++) {
      await inspectBoundaryCell("east", [1, 0, 0], bounds.max.x, wy, wz);
    }
  }
  // Face 5: north (-Z, z = bounds.min.z)
  for (let wy = bounds.min.y; wy <= bounds.max.y; wy++) {
    for (let wx = bounds.min.x; wx <= bounds.max.x; wx++) {
      await inspectBoundaryCell("north", [0, 0, -1], wx, wy, bounds.min.z);
    }
  }
  // Face 6: south (+Z, z = bounds.max.z)
  for (let wy = bounds.min.y; wy <= bounds.max.y; wy++) {
    for (let wx = bounds.min.x; wx <= bounds.max.x; wx++) {
      await inspectBoundaryCell("south", [0, 0, 1], wx, wy, bounds.max.z);
    }
  }

  let truncatedByMissingChunkCount = 0;
  let truncatedByBudgetCount = 0;
  let railPortCount = 0;
  let unverifiedRailPortCount = 0;
  for (const dep of dependencies) {
    if (dep.truncatedByMissingChunk) truncatedByMissingChunkCount++;
    if (dep.truncatedByBudget) truncatedByBudgetCount++;
    if (dep.kind === "rail_corridor") {
      railPortCount++;
      if (dep.truncatedByMissingChunk || dep.truncatedByBudget) {
        unverifiedRailPortCount++;
      }
    }
  }

  return {
    dependencies,
    inspectedBoundaryBlocks,
    outsideChunksLoaded,
    truncatedByMissingChunkCount,
    truncatedByBudgetCount,
    railPortCount,
    unverifiedRailPortCount,
  };
}
