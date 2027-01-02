/**
 * Milestone D1: Single-version Java 1.21.11 (DataVersion 4671) surgical single-`.mca` region writer
 * & dual-layer read-back verifier.
 *
 * Pure bytes / NBT / read-only world-inspection layer:
 * - NEVER mutates disk files directly (caller holds exclusive `session.lock` + atomic replace).
 * - Preserves untouched chunk slots byte-for-byte (including unrelated `.mcc` external pointers!).
 * - Enforces Gate 2 "Read > Write" safe subset:
 *   1. Strict `level.dat` + chunk `DataVersion === 4671`, `Status === "minecraft:full"`, exact `(xPos,zPos)`.
 *   2. Single `.mca` region file only (`MULTI_REGION_WRITEBACK_UNSUPPORTED_IN_D1`).
 *   3. No edits outside extracted `worldBounds` (`WRITEBACK_OUTSIDE_EXTRACTED_BOUNDS`).
 *   4. Per-voxel optimistic CAS (`liveBlock === expectedBaseBlock`) to prevent clobbering hand edits.
 *   5. Zero `entities/` or `poi/` mutations: rejects BE blocks, POI blocks, non-`minecraft:` blocks,
 *      live `block_entities` collisions, live `entities/` collisions, live `poi/` collisions, and
 *      single-player `level.dat` `Data.Player.Pos` collisions.
 *   6. Clean `Heightmaps` + `isLightOn` + section light invalidation (preserving light-only boundary
 *      sections) and surgical `block_ticks` / `fluid_ticks` pruning on modified coordinates only.
 *   7. Read-only detection of `voxy/` and Distant Horizons LOD caches (NEVER touches or deletes them).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import * as NBT from "nbtify";
import {
  makeBlockState,
  normalizeDimensionId,
  posKey,
  VoxelPresence,
  type BlockStateSpec,
  type Bounds3,
  type CanonicalVoxelIR,
  type DimensionId,
  type StaleModLodCacheNotice,
  type Vec3,
  type WorldWindowFreshnessCheck,
  type WorldWindowRegionStamp,
  type WorldWriteBackBlocker,
} from "@renoblock/contracts";
import { DEFAULT_MAX_DECOMPRESSED_BYTES, gunzipConcatSafe } from "./gzip.js";
import {
  extractWorldWindowToIr,
  resolveDimensionSubdirs,
  type RegionCoord,
} from "./mca-reader.js";
import {
  getBlockPhysics,
  isCanonicalAirBlockId,
  isValidBlockState,
  loadMc12111Snapshot,
  SUPPORTED_RENOVATION_DATA_VERSION,
  type McVersionSnapshot,
} from "./snapshot.js";

const MCA_SECTOR_BYTES = 4096;
const MCA_HEADER_BYTES = 8192;
const MCA_MAX_SECTORS_PER_CHUNK = 255;
const DEFAULT_MAX_CHUNK_DECOMPRESSED_BYTES = 32 * 1024 * 1024;
const WINDOWS_MAX_PATH_CHARS = 260;
/**
 * Longest sibling atomic-swap filename generated alongside `r.<rx>.<rz>.mca` is
 * `.rb_rollback_tmp_tx_YYYYMMDDHHMMSS_xxxxxxxx` (~43 chars); reserve 48 chars (+ Win32 NUL)
 * so every commit/recover/rollback temp path stays strictly under Windows `MAX_PATH` (260).
 */
const WINDOWS_LONGEST_SIBLING_SUFFIX_CHARS = 48;
const MCA_REGION_FILENAME_RE = /^r\.(-?\d+)\.(-?\d+)\.mca$/;
const D1_SUPPORTED_DIMENSIONS: ReadonlySet<DimensionId> = new Set<DimensionId>([
  "minecraft:overworld",
  "minecraft:the_nether",
  "minecraft:the_end",
]);
/**
 * D-34 / P0-4: Dimensions that have passed live Minecraft Java 1.21.11 server write-back verification.
 * New write-back commits in unverified dimensions (`the_nether`, `the_end`) are blocked at the execution
 * layer until per-dimension live server drills pass (existing rollback/recovery remains unblocked via
 * `D1_SUPPORTED_DIMENSIONS`).
 */
export const VERIFIED_LIVE_WRITEBACK_DIMENSIONS: ReadonlySet<DimensionId> = new Set<DimensionId>([
  "minecraft:overworld",
]);

// ---------------------------------------------------------------------------
// Complete MC Java 1.21.11 (DataVersion 4671) BlockEntity & POI block tables
// ---------------------------------------------------------------------------

const D1_EXACT_BLOCK_ENTITY_IDS = new Set<string>([
  "minecraft:barrel",
  "minecraft:beacon",
  "minecraft:bee_nest",
  "minecraft:beehive",
  "minecraft:bell",
  "minecraft:blast_furnace",
  "minecraft:brewing_stand",
  "minecraft:calibrated_sculk_sensor",
  "minecraft:campfire",
  "minecraft:chain_command_block",
  "minecraft:chest",
  "minecraft:chiseled_bookshelf",
  "minecraft:command_block",
  "minecraft:comparator",
  "minecraft:conduit",
  "minecraft:copper_chest",
  "minecraft:copper_golem_statue",
  "minecraft:crafter",
  "minecraft:creaking_heart",
  "minecraft:daylight_detector",
  "minecraft:decorated_pot",
  "minecraft:dispenser",
  "minecraft:dropper",
  "minecraft:enchanting_table",
  "minecraft:end_gateway",
  "minecraft:end_portal",
  "minecraft:ender_chest",
  "minecraft:furnace",
  "minecraft:hopper",
  "minecraft:jigsaw",
  "minecraft:jukebox",
  "minecraft:lectern",
  "minecraft:moving_piston",
  "minecraft:repeating_command_block",
  "minecraft:sculk_catalyst",
  "minecraft:sculk_sensor",
  "minecraft:sculk_shrieker",
  "minecraft:shulker_box",
  "minecraft:smoker",
  "minecraft:soul_campfire",
  "minecraft:spawner",
  "minecraft:structure_block",
  "minecraft:suspicious_gravel",
  "minecraft:suspicious_sand",
  "minecraft:test_block",
  "minecraft:test_instance_block",
  "minecraft:trapped_chest",
  "minecraft:trial_spawner",
  "minecraft:vault",
]);

const D1_EXACT_POI_IDS = new Set<string>([
  "minecraft:barrel",
  "minecraft:bee_nest",
  "minecraft:beehive",
  "minecraft:bell",
  "minecraft:blast_furnace",
  "minecraft:brewing_stand",
  "minecraft:cartography_table",
  "minecraft:cauldron",
  "minecraft:composter",
  "minecraft:fletching_table",
  "minecraft:grindstone",
  "minecraft:lava_cauldron",
  "minecraft:lectern",
  "minecraft:lightning_rod",
  "minecraft:lodestone",
  "minecraft:loom",
  "minecraft:nether_portal",
  "minecraft:powder_snow_cauldron",
  "minecraft:smithing_table",
  "minecraft:smoker",
  "minecraft:stonecutter",
  "minecraft:test_instance_block",
  "minecraft:water_cauldron",
]);

/** Returns true if `blockId` requires or creates a BlockEntity in MC Java 1.21.11. */
export function isD1BlockEntityBlockId(blockId: string): boolean {
  const id = blockId.includes(":") ? blockId : `minecraft:${blockId}`;
  // `minecraft:piston_head` is NOT a BlockEntity (only `minecraft:moving_piston` is); exclude from `_head` wildcard!
  if (id === "minecraft:piston_head") return false;
  if (D1_EXACT_BLOCK_ENTITY_IDS.has(id)) return true;
  if (
    id.endsWith("_sign") ||
    id.endsWith("_hanging_sign") ||
    id.endsWith("_banner") ||
    id.endsWith("_bed") ||
    id.endsWith("_shulker_box") ||
    id.endsWith("_skull") ||
    id.endsWith("_head") ||
    id.endsWith("_shelf") ||
    id.endsWith("_copper_chest") ||
    id.endsWith("_copper_golem_statue")
  ) {
    return true;
  }
  return false;
}

/** Returns true if `blockId` is tracked in Minecraft 1.21.11 `poi/` (villager beds, workstations, portals, hives, lodestone, lightning rods). */
export function isD1PoiBlockId(blockId: string): boolean {
  const id = blockId.includes(":") ? blockId : `minecraft:${blockId}`;
  if (D1_EXACT_POI_IDS.has(id)) return true;
  if (id.endsWith("_bed") || id.endsWith("_lightning_rod")) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Read-only helpers: Voxy/DH detection, strict level.dat, math, canonical state
// ---------------------------------------------------------------------------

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

function isStrictNbtInt(v: unknown): boolean {
  if (typeof v === "number") return Number.isSafeInteger(v);
  if (typeof v === "bigint") return true;
  if (v instanceof NBT.Int8 || v instanceof NBT.Int16 || v instanceof NBT.Int32) {
    return Number.isSafeInteger(v.valueOf());
  }
  return false;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function dimensionYLimits(dimensionId: DimensionId): readonly [number, number] {
  // MC Java 1.21.11 buildable height: Overworld [-64..319], Nether [0..255] (logical_height=128, height=256), End [0..255]
  if (dimensionId === "minecraft:the_nether") return [0, 255];
  if (dimensionId === "minecraft:the_end") return [0, 255];
  return [-64, 319];
}

function normalizePathForContainment(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isRealPathInside(realRoot: string, realCandidate: string): boolean {
  const normRoot = normalizePathForContainment(realRoot);
  const normCand = normalizePathForContainment(realCandidate);
  const rel = path.relative(normRoot, normCand);
  if (rel === "") return true;
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  return true;
}

export interface ResolvedRealWorldPathsOk {
  readonly ok: true;
  readonly realWorldDir: string;
  readonly dimensionId: DimensionId;
  readonly realDimensionDir: string;
  readonly realRegionDir: string;
  readonly realEntitiesDir: string | null;
  readonly realPoiDir: string | null;
  readonly realTargetMcaPath?: string;
}

export interface ResolvedRealWorldPathsFail {
  readonly ok: false;
  readonly code:
    | "WORLD_DIR_MISSING"
    | "WORLD_PATH_SYMLINK_ESCAPE"
    | "TARGET_REGION_FILE_MISSING"
    | "TARGET_REGION_NOT_REGULAR_FILE"
    | "HARDLINKED_REGION_FILE_REJECTED";
  readonly message: string;
  readonly humanLabel: string;
}

export type ResolveRealWorldPathsResult =
  | ResolvedRealWorldPathsOk
  | ResolvedRealWorldPathsFail;

function checkOptionalSubdirInsideRealWorld(
  realWorldDir: string,
  candidateDir: string,
  label: string,
): { readonly ok: true; readonly realPath: string | null } | ResolvedRealWorldPathsFail {
  const rel = path.relative(realWorldDir, candidateDir);
  if (rel === "") {
    return { ok: true, realPath: realWorldDir };
  }
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return {
      ok: false,
      code: "WORLD_PATH_SYMLINK_ESCAPE",
      message: `Refusing D1 write-back: ${label} (${candidateDir}) escapes world root ${realWorldDir}.`,
      humanLabel: `存档子目录 ${label} 路径越界到存档根目录之外，已拒绝直写`,
    };
  }

  // Walk every intermediate segment so junctions on parent dirs (e.g. DIM-1 or dimensions/ns) are caught!
  const segments = rel.split(path.sep).filter((s) => s.length > 0);
  let cur = realWorldDir;
  for (let i = 0; i < segments.length; i++) {
    cur = path.join(cur, segments[i]!);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { ok: true, realPath: null };
      }
      return {
        ok: false,
        code: "WORLD_PATH_SYMLINK_ESCAPE",
        message: `Refusing D1 write-back: unable to lstat ${label} segment (${cur}): ${err instanceof Error ? err.message : String(err)}`,
        humanLabel: `无法安全核验存档子目录 ${label} 路径，已拒绝直写`,
      };
    }
    if (lst.isSymbolicLink()) {
      return {
        ok: false,
        code: "WORLD_PATH_SYMLINK_ESCAPE",
        message: `Refusing D1 write-back: ${label} (${cur}) is a symlink or Windows directory junction.`,
        humanLabel: `存档子目录 ${label} 是符号链接或目录联接（可能指向另一存档），已拒绝直写`,
      };
    }
    let realCur: string;
    try {
      realCur = fs.realpathSync(cur);
    } catch (err) {
      return {
        ok: false,
        code: "WORLD_PATH_SYMLINK_ESCAPE",
        message: `Refusing D1 write-back: failed to resolve realpath for ${label} (${cur}): ${err instanceof Error ? err.message : String(err)}`,
        humanLabel: `无法解析存档子目录 ${label} 的真实路径，已拒绝直写`,
      };
    }
    if (!isRealPathInside(realWorldDir, realCur)) {
      return {
        ok: false,
        code: "WORLD_PATH_SYMLINK_ESCAPE",
        message: `Refusing D1 write-back: ${label} (${cur}) resolves to ${realCur}, outside real world root ${realWorldDir}.`,
        humanLabel: `存档子目录 ${label} 真实路径指向当前存档目录之外，已拒绝直写`,
      };
    }
    if (!lst.isDirectory()) {
      return {
        ok: false,
        code: "WORLD_PATH_SYMLINK_ESCAPE",
        message: `Refusing D1 write-back: ${label} (${cur}) is not a regular directory.`,
        humanLabel: `存档子目录 ${label} 不是普通目录，已拒绝直写`,
      };
    }
  }

  return { ok: true, realPath: fs.realpathSync(candidateDir) };
}

function checkRegularFileInsideRealWorld(
  realWorldDir: string,
  filePath: string,
  label: string,
): { readonly ok: true; readonly realPath: string; readonly stat: fs.Stats } | ResolvedRealWorldPathsFail {
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return {
        ok: false,
        code: "TARGET_REGION_FILE_MISSING",
        message: `Target file does not exist: ${filePath}`,
        humanLabel: `目标文件 ${label} 不存在`,
      };
    }
    return {
      ok: false,
      code: "TARGET_REGION_NOT_REGULAR_FILE",
      message: `Failed to lstat ${label} (${filePath}): ${err instanceof Error ? err.message : String(err)}`,
      humanLabel: `无法读取 ${label} 文件属性，已拒绝直写`,
    };
  }
  if (lst.isSymbolicLink()) {
    let escapes = true;
    try {
      const realTarget = fs.realpathSync(filePath);
      escapes = !isRealPathInside(realWorldDir, realTarget);
    } catch {
      escapes = true;
    }
    if (escapes) {
      return {
        ok: false,
        code: "WORLD_PATH_SYMLINK_ESCAPE",
        message: `Refusing D1 write-back: ${label} (${filePath}) is a symlink redirecting outside ${realWorldDir}.`,
        humanLabel: `目标文件 ${label} 是指向存档外部的符号链接，已拒绝直写`,
      };
    }
    return {
      ok: false,
      code: "TARGET_REGION_NOT_REGULAR_FILE",
      message: `Refusing D1 write-back: ${label} (${filePath}) is a symbolic link.`,
      humanLabel: `目标文件 ${label} 是符号链接而非普通本地文件，已拒绝直写`,
    };
  }
  let realFile: string;
  try {
    realFile = fs.realpathSync(filePath);
  } catch (err) {
    return {
      ok: false,
      code: "WORLD_PATH_SYMLINK_ESCAPE",
      message: `Refusing D1 write-back: failed to resolve realpath of ${label} (${filePath}): ${err instanceof Error ? err.message : String(err)}`,
      humanLabel: `无法解析目标文件 ${label} 的真实路径，已拒绝直写`,
    };
  }
  if (!isRealPathInside(realWorldDir, realFile)) {
    return {
      ok: false,
      code: "WORLD_PATH_SYMLINK_ESCAPE",
      message: `Refusing D1 write-back: ${label} (${filePath}) resolves to ${realFile} outside real world root ${realWorldDir}.`,
      humanLabel: `目标文件 ${label} 真实路径越界到当前存档目录之外，已拒绝直写`,
    };
  }
  if (!lst.isFile()) {
    return {
      ok: false,
      code: "TARGET_REGION_NOT_REGULAR_FILE",
      message: `Refusing D1 write-back: ${label} (${filePath}) is not a regular file.`,
      humanLabel: `目标文件 ${label} 不是普通本地文件，已拒绝直写`,
    };
  }
  if (lst.nlink !== 1) {
    return {
      ok: false,
      code: "HARDLINKED_REGION_FILE_REJECTED",
      message: `Refusing D1 write-back: ${label} (${filePath}) has nlink=${lst.nlink} (hardlinked file could silently mutate another copy).`,
      humanLabel: `目标文件 ${label} 存在硬链接（nlink=${lst.nlink}），为防污染其他副本已拒绝直写`,
    };
  }
  return { ok: true, realPath: realFile, stat: lst };
}

/**
 * P0-01 Realpath / Junction / Hardlink containment validator for a Minecraft world directory.
 * Resolves `fs.realpathSync` on `worldDir`, dimension dir, `regionDir`, `entitiesDir`, `poiDir`
 * (when present), and optional `targetRegionFile`, rejecting any Windows directory junction or
 * symlink redirecting outside `realpath(worldDir)` (`WORLD_PATH_SYMLINK_ESCAPE`) as well as any
 * non-regular or hardlinked (`nlink !== 1`) target `.mca`.
 */
export function resolveRealWorldPathsChecked(
  worldDir: string,
  dimensionId?: DimensionId | string,
  targetRegionFile?: string,
): ResolveRealWorldPathsResult {
  const resolvedInput = path.resolve(worldDir);
  let realWorldDir: string;
  try {
    const st = fs.statSync(resolvedInput);
    if (!st.isDirectory()) {
      return {
        ok: false,
        code: "WORLD_DIR_MISSING",
        message: `World path is not a directory: ${resolvedInput}`,
        humanLabel: "目标存档路径不是目录",
      };
    }
    realWorldDir = fs.realpathSync(resolvedInput);
  } catch {
    return {
      ok: false,
      code: "WORLD_DIR_MISSING",
      message: `World directory does not exist: ${resolvedInput}`,
      humanLabel: "目标存档文件夹不存在",
    };
  }

  let subdirs: ReturnType<typeof resolveDimensionSubdirs>;
  try {
    subdirs = resolveDimensionSubdirs(realWorldDir, dimensionId);
  } catch (err) {
    return {
      ok: false,
      code: "WORLD_PATH_SYMLINK_ESCAPE",
      message: err instanceof Error ? err.message : String(err),
      humanLabel: "维度路径非法，已拒绝直写",
    };
  }

  const dimDir =
    subdirs.dimensionId === "minecraft:overworld"
      ? realWorldDir
      : path.dirname(subdirs.regionDir);

  const dimCheck = checkOptionalSubdirInsideRealWorld(realWorldDir, dimDir, "dimensionDir");
  if (!dimCheck.ok) return dimCheck;

  const regCheck = checkOptionalSubdirInsideRealWorld(realWorldDir, subdirs.regionDir, "region");
  if (!regCheck.ok) return regCheck;

  const entCheck = checkOptionalSubdirInsideRealWorld(realWorldDir, subdirs.entitiesDir, "entities");
  if (!entCheck.ok) return entCheck;

  const poiCheck = checkOptionalSubdirInsideRealWorld(realWorldDir, subdirs.poiDir, "poi");
  if (!poiCheck.ok) return poiCheck;

  const realDimensionDir = dimCheck.realPath ?? dimDir;
  const realRegionDir = regCheck.realPath ?? subdirs.regionDir;

  let realTargetMcaPath: string | undefined;
  if (targetRegionFile !== undefined) {
    if (!MCA_REGION_FILENAME_RE.test(targetRegionFile)) {
      return {
        ok: false,
        code: "WORLD_PATH_SYMLINK_ESCAPE",
        message: `Refusing D1 write-back: invalid target region filename "${targetRegionFile}".`,
        humanLabel: `目标区域文件名非法（${targetRegionFile}），已拒绝直写`,
      };
    }
    if (regCheck.realPath === null) {
      return {
        ok: false,
        code: "TARGET_REGION_FILE_MISSING",
        message: `Target region directory does not exist: ${subdirs.regionDir}`,
        humanLabel: `目标区域目录不存在（${targetRegionFile}）`,
      };
    }
    const candidateTarget = path.join(realRegionDir, targetRegionFile);
    const targetCheck = checkRegularFileInsideRealWorld(realWorldDir, candidateTarget, targetRegionFile);
    if (!targetCheck.ok) return targetCheck;
    realTargetMcaPath = targetCheck.realPath;
  }

  return {
    ok: true,
    realWorldDir,
    dimensionId: subdirs.dimensionId,
    realDimensionDir,
    realRegionDir,
    realEntitiesDir: entCheck.realPath,
    realPoiDir: poiCheck.realPath,
    ...(realTargetMcaPath !== undefined ? { realTargetMcaPath } : {}),
  };
}

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/**
 * Strictly read-only detection of third-party LOD caches (`voxy/`, Distant Horizons SQLite/dirs).
 * NEVER opens, reads, mutates, or deletes anything inside these paths!
 */
export function detectStaleModLodCaches(worldDir: string): readonly StaleModLodCacheNotice[] {
  const resolved = path.resolve(worldDir);
  const notices: StaleModLodCacheNotice[] = [];
  const seen = new Set<string>();

  const checkCandidate = (mod: "voxy" | "distant_horizons", relPath: string): void => {
    const full = path.join(resolved, relPath);
    if (fs.existsSync(full) && !seen.has(full)) {
      seen.add(full);
      notices.push({
        mod,
        detectedPath: full,
        notice:
          mod === "voxy"
            ? "检测到存档含 Voxy 远景缓存目录（voxy/）。Renoblock 严守不碰第三方 Mod 缓存原则；进游戏走近翻新区域后远景会自动刷新，或可在 Voxy 菜单中手动刷新。"
            : "检测到存档含 Distant Horizons 远景缓存。Renoblock 未触碰该文件；进游戏走近翻新区域后远景会自动刷新。",
      });
    }
  };

  checkCandidate("voxy", "voxy");
  checkCandidate("distant_horizons", "DistantHorizons");
  checkCandidate("distant_horizons", "distant_horizons");
  checkCandidate("distant_horizons", path.join("data", "DistantHorizons.sqlite"));
  checkCandidate("distant_horizons", path.join("DIM-1", "data", "DistantHorizons.sqlite"));
  checkCandidate("distant_horizons", path.join("DIM1", "data", "DistantHorizons.sqlite"));

  return notices;
}

export type StrictWorldLevelDatResult =
  | {
      readonly ok: true;
      readonly dataVersion: number;
      readonly versionName?: string;
      readonly levelName?: string;
      /** Exact floating-point single-player `Data.Player.Pos` from `level.dat` (never floored, preserves edge AABB!). */
      readonly playerPos?: Vec3;
      readonly playerDimension?: DimensionId;
      /** Optional `Data.Player.RootVehicle.Entity` when logged out while riding a boat/minecart/mob. */
      readonly playerRootVehicle?: Record<string, unknown>;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
    };

/**
 * Strict `level.dat` validator for D1 write-back.
 * Unlike read-only scanning, missing/corrupt `level.dat`, missing `Data.DataVersion`,
 * `Data.DataVersion !== 4671`, or `Data.Version.Id !== 4671` (when present) is a HARD BLOCKER.
 */
export async function readStrictWorldLevelDatForD1(
  worldDir: string,
): Promise<StrictWorldLevelDatResult> {
  const resolvedWorld = path.resolve(worldDir);
  let realWorldDir: string;
  try {
    realWorldDir = fs.realpathSync(resolvedWorld);
  } catch {
    return {
      ok: false,
      code: "LEVEL_DAT_MISSING",
      message: `Refusing D1 write-back: world directory does not exist at ${resolvedWorld}`,
    };
  }
  const levelDatPath = path.join(realWorldDir, "level.dat");
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(levelDatPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return {
        ok: false,
        code: "LEVEL_DAT_MISSING",
        message: `Refusing D1 write-back: level.dat is missing at ${levelDatPath}`,
      };
    }
    return {
      ok: false,
      code: "LEVEL_DAT_READ_FAILED",
      message: `Failed to lstat level.dat: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  let rawBytes: Uint8Array;
  try {
    if (!lst.isFile() || lst.isSymbolicLink() || lst.nlink !== 1) {
      return {
        ok: false,
        code: "LEVEL_DAT_UNSAFE_FILE",
        message: `Refusing D1 write-back: level.dat is not a regular single-link file (${levelDatPath}, nlink=${lst.nlink})`,
      };
    }
    const realLevelDat = fs.realpathSync(levelDatPath);
    if (!isRealPathInside(realWorldDir, realLevelDat)) {
      return {
        ok: false,
        code: "WORLD_PATH_SYMLINK_ESCAPE",
        message: `Refusing D1 write-back: level.dat resolves outside world root (${realLevelDat})`,
      };
    }
    rawBytes = new Uint8Array(fs.readFileSync(realLevelDat));
  } catch (err) {
    return {
      ok: false,
      code: "LEVEL_DAT_READ_FAILED",
      message: `Failed to read level.dat: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  try {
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
    if (!isPlainRecord(root.Data)) {
      return {
        ok: false,
        code: "LEVEL_DAT_CORRUPT",
        message: "Refusing D1 write-back: level.dat is missing Data compound.",
      };
    }
    const data = root.Data;
    let versionObj: Record<string, unknown> | undefined;
    if (data.Version !== undefined) {
      if (!isPlainRecord(data.Version)) {
        return {
          ok: false,
          code: "LEVEL_DAT_CORRUPT",
          message: "Refusing D1 write-back: level.dat Data.Version is not a compound.",
        };
      }
      versionObj = data.Version;
    }

    // Strict P1-15 version check: Data.DataVersion MUST be present AND === 4671,
    // AND if Data.Version.Id is present it MUST ALSO === 4671!
    if (!isStrictNbtInt(data.DataVersion)) {
      return {
        ok: false,
        code: "LEVEL_DAT_VERSION_MISMATCH",
        message: `Refusing D1 write-back: level.dat is missing integer Data.DataVersion (expected exact Java 1.21.11 DataVersion ${SUPPORTED_RENOVATION_DATA_VERSION}).`,
      };
    }
    const dvPrimary = toNum(data.DataVersion, 0);
    if (dvPrimary !== SUPPORTED_RENOVATION_DATA_VERSION) {
      return {
        ok: false,
        code: "LEVEL_DAT_VERSION_MISMATCH",
        message: `Refusing D1 write-back: level.dat Data.DataVersion=${dvPrimary} (version="${String(versionObj?.Name ?? "unknown")}"), expected exact Java 1.21.11 DataVersion ${SUPPORTED_RENOVATION_DATA_VERSION}.`,
      };
    }
    if (versionObj && versionObj.Id !== undefined) {
      if (!isStrictNbtInt(versionObj.Id) || toNum(versionObj.Id, 0) !== SUPPORTED_RENOVATION_DATA_VERSION) {
        return {
          ok: false,
          code: "LEVEL_DAT_VERSION_MISMATCH",
          message: `Refusing D1 write-back: level.dat Data.DataVersion=${dvPrimary} conflicts with Data.Version.Id=${String(versionObj.Id)} (expected ${SUPPORTED_RENOVATION_DATA_VERSION}).`,
        };
      }
    }

    const levelName = typeof data.LevelName === "string" ? data.LevelName : undefined;
    const versionName = typeof versionObj?.Name === "string" ? versionObj.Name : undefined;

    let playerPos: Vec3 | undefined;
    let playerDimension: DimensionId | undefined;
    let playerRootVehicle: Record<string, unknown> | undefined;
    if (isPlainRecord(data.Player)) {
      const playerObj = data.Player;
      if (Array.isArray(playerObj.Pos) && playerObj.Pos.length >= 3) {
        const px = toNum(playerObj.Pos[0], NaN);
        const py = toNum(playerObj.Pos[1], NaN);
        const pz = toNum(playerObj.Pos[2], NaN);
        if (Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz)) {
          // Preserve exact floating-point coordinates so player AABB (0.60w x 1.80h) catches edge overlap!
          playerPos = { x: px, y: py, z: pz };
        }
      }
      if (typeof playerObj.Dimension === "string") {
        try {
          playerDimension = normalizeDimensionId(playerObj.Dimension);
        } catch {
          // Ignore exotic non-standard player dimension string
        }
      } else if (typeof playerObj.Dimension === "number" || playerObj.Dimension instanceof NBT.Int32) {
        const dimNum = toNum(playerObj.Dimension, 0);
        playerDimension =
          dimNum === -1
            ? "minecraft:the_nether"
            : dimNum === 1
              ? "minecraft:the_end"
              : "minecraft:overworld";
      }
      if (isPlainRecord(playerObj.RootVehicle) && isPlainRecord(playerObj.RootVehicle.Entity)) {
        playerRootVehicle = playerObj.RootVehicle.Entity;
      }
    }

    return {
      ok: true,
      dataVersion: dvPrimary,
      ...(versionName !== undefined ? { versionName } : {}),
      ...(levelName !== undefined ? { levelName } : {}),
      ...(playerPos !== undefined ? { playerPos } : {}),
      ...(playerDimension !== undefined ? { playerDimension } : {}),
      ...(playerRootVehicle !== undefined ? { playerRootVehicle } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      code: "LEVEL_DAT_CORRUPT",
      message: `Refusing D1 write-back: failed to parse level.dat (${err instanceof Error ? err.message : String(err)})`,
    };
  }
}

/**
 * Expands omitted default block properties using the offline 1.21.11 whitelist so
 * Base vs Target vs Live MCA comparisons and NBT palette entries are 100% canonical.
 */
export function canonicalizeBlockStateWithDefaults(
  snapshot: McVersionSnapshot,
  spec: BlockStateSpec,
): BlockStateSpec {
  const entry = snapshot.blocks[spec.blockId];
  if (!entry) return spec;
  const merged: Record<string, string> = { ...entry.defaultProperties };
  for (const [k, v] of Object.entries(spec.properties)) {
    merged[k] = v;
  }
  return makeBlockState(spec.blockId, merged);
}

// ---------------------------------------------------------------------------
// Anvil `.mca` 1024-slot layout audit & raw untouched-slot passthrough
// ---------------------------------------------------------------------------

export interface McaRawSlotEntry {
  readonly slotIdx: number;
  readonly lx: number;
  readonly lz: number;
  readonly sectorOffset: number;
  readonly sectorCount: number;
  readonly timestamp: number;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly payloadLength: number;
  readonly compressionType: number;
  readonly isExternalMcc: boolean;
  readonly rawSectorBytes: Uint8Array;
  readonly payloadSha256: string;
}

export type McaRegionLayoutAuditResult =
  | {
      readonly ok: true;
      readonly is4KbAligned: boolean;
      readonly slots: ReadonlyMap<number, McaRawSlotEntry>;
      readonly populatedCount: number;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
    };

/**
 * Audits all 1024 slots of a `.mca` region buffer for structural integrity (no out-of-bounds
 * sectors, no overlapping sector ranges, valid chunk byte headers) while keeping untouched
 * slots (including external `.mcc` pointers) as verbatim raw byte slices.
 */
export function auditMcaRegionBufferLayout(buf: Uint8Array): McaRegionLayoutAuditResult {
  if (buf.byteLength < MCA_HEADER_BYTES) {
    return {
      ok: false,
      code: "CORRUPT_MCA_TRUNCATED_HEADER",
      message: `Region file truncated: ${buf.byteLength} bytes (< ${MCA_HEADER_BYTES}B header)`,
    };
  }
  const nodeBuf = Buffer.isBuffer(buf)
    ? buf
    : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const is4KbAligned = nodeBuf.length % MCA_SECTOR_BYTES === 0;
  if (!is4KbAligned) {
    return {
      ok: false,
      code: "CORRUPT_MCA_UNALIGNED_TRAILING_BYTES",
      message: `Region file length ${nodeBuf.length}B is not 4096-byte aligned (${nodeBuf.length % MCA_SECTOR_BYTES} trailing byte(s))`,
    };
  }
  const totalSectors = Math.floor(nodeBuf.length / MCA_SECTOR_BYTES);
  const occupiedBySector = new Map<number, number>();
  const slots = new Map<number, McaRawSlotEntry>();

  for (let slotIdx = 0; slotIdx < 1024; slotIdx++) {
    const loc = nodeBuf.readUInt32BE(slotIdx * 4);
    if (loc === 0) continue;
    const sectorOffset = loc >>> 8;
    const sectorCount = loc & 0xff;
    const lx = slotIdx & 31;
    const lz = slotIdx >>> 5;
    if (sectorOffset < 2 || sectorCount < 1) {
      return {
        ok: false,
        code: "CORRUPT_MCA_INVALID_SLOT",
        message: `Corrupt MCA slot (${lx},${lz}): sectorOffset=${sectorOffset}, sectorCount=${sectorCount}`,
      };
    }
    const byteOffset = sectorOffset * MCA_SECTOR_BYTES;
    const byteLength = sectorCount * MCA_SECTOR_BYTES;
    if (sectorOffset + sectorCount > totalSectors || byteOffset + byteLength > nodeBuf.length) {
      // Check if last sector is slightly shorter only on unaligned legacy files; still reject out-of-bounds
      return {
        ok: false,
        code: "CORRUPT_MCA_SECTOR_OUT_OF_BOUNDS",
        message: `Corrupt MCA slot (${lx},${lz}): sectors [${sectorOffset}..${sectorOffset + sectorCount - 1}] exceed file size ${nodeBuf.length}B`,
      };
    }
    for (let s = sectorOffset; s < sectorOffset + sectorCount; s++) {
      const prevSlot = occupiedBySector.get(s);
      if (prevSlot !== undefined) {
        return {
          ok: false,
          code: "CORRUPT_MCA_OVERLAPPING_SECTORS",
          message: `Corrupt MCA: sector ${s} claimed by both slot ${prevSlot} and slot ${slotIdx}`,
        };
      }
      occupiedBySector.set(s, slotIdx);
    }

    const payloadLength = nodeBuf.readUInt32BE(byteOffset);
    const compressionType = nodeBuf[byteOffset + 4]!;
    const isExternalMcc = (compressionType & 0x80) !== 0;
    if (payloadLength < 1 || 4 + payloadLength > byteLength) {
      return {
        ok: false,
        code: "CORRUPT_MCA_PAYLOAD_EXCEEDS_SECTORS",
        message: `Corrupt MCA slot (${lx},${lz}): declared payload length=${payloadLength} exceeds allocated ${byteLength}B`,
      };
    }
    if (!isExternalMcc && payloadLength <= 1) {
      return {
        ok: false,
        code: "CORRUPT_MCA_EMPTY_PAYLOAD",
        message: `Corrupt MCA slot (${lx},${lz}): non-external chunk has payloadLength=${payloadLength}`,
      };
    }

    const timestamp = nodeBuf.readUInt32BE(MCA_SECTOR_BYTES + slotIdx * 4);
    const rawSectorBytes = nodeBuf.subarray(byteOffset, byteOffset + byteLength);
    // Hash the exact declared chunk header+payload bytes (independent of trailing sector padding)
    const declaredBytes = nodeBuf.subarray(byteOffset, byteOffset + 4 + payloadLength);
    slots.set(slotIdx, {
      slotIdx,
      lx,
      lz,
      sectorOffset,
      sectorCount,
      timestamp,
      byteOffset,
      byteLength,
      payloadLength,
      compressionType,
      isExternalMcc,
      rawSectorBytes,
      payloadSha256: sha256Hex(declaredBytes),
    });
  }

  return {
    ok: true,
    is4KbAligned,
    slots,
    populatedCount: slots.size,
  };
}

// ---------------------------------------------------------------------------
// Net world voxel diff computation (`baseIr` vs `targetIr` with `baseOffset`)
// ---------------------------------------------------------------------------

export interface NetWorldVoxelChange {
  readonly worldPos: Vec3;
  readonly expectedOldState: BlockStateSpec;
  readonly newState: BlockStateSpec;
}

export function computeNetWorldVoxelChanges(opts: {
  readonly baseIr: CanonicalVoxelIR;
  readonly targetIr: CanonicalVoxelIR;
  readonly worldBounds: Bounds3;
  readonly baseOffset: Vec3;
  readonly snapshot?: McVersionSnapshot;
}): {
  readonly changes: readonly NetWorldVoxelChange[];
  readonly outOfBoundsChanges: readonly Vec3[];
} {
  const snapshot = opts.snapshot ?? loadMc12111Snapshot();
  const airSpec = canonicalizeBlockStateWithDefaults(snapshot, makeBlockState("minecraft:air"));
  const baseCache = opts.baseIr.palette.map((s) => canonicalizeBlockStateWithDefaults(snapshot, s));
  const targetCache = opts.targetIr.palette.map((s) => canonicalizeBlockStateWithDefaults(snapshot, s));

  const readBaseState = (bx: number, by: number, bz: number): BlockStateSpec => {
    const { size, presence, paletteIndices } = opts.baseIr;
    if (bx < 0 || by < 0 || bz < 0 || bx >= size.x || by >= size.y || bz >= size.z) {
      return airSpec;
    }
    const idx = (by * size.z + bz) * size.x + bx;
    if (presence[idx] !== VoxelPresence.BLOCK) {
      const pIdx = paletteIndices[idx]!;
      const spec = baseCache[pIdx] ?? airSpec;
      return isCanonicalAirBlockId(spec.blockId) ? spec : airSpec;
    }
    return baseCache[paletteIndices[idx]!] ?? airSpec;
  };

  const readTargetState = (tx: number, ty: number, tz: number): BlockStateSpec => {
    const { size, presence, paletteIndices } = opts.targetIr;
    if (tx < 0 || ty < 0 || tz < 0 || tx >= size.x || ty >= size.y || tz >= size.z) {
      return airSpec;
    }
    const idx = (ty * size.z + tz) * size.x + tx;
    if (presence[idx] !== VoxelPresence.BLOCK) {
      const pIdx = paletteIndices[idx]!;
      const spec = targetCache[pIdx] ?? airSpec;
      return isCanonicalAirBlockId(spec.blockId) ? spec : airSpec;
    }
    return targetCache[paletteIndices[idx]!] ?? airSpec;
  };

  const minBx = Math.min(0, -opts.baseOffset.x);
  const maxBx = Math.max(opts.baseIr.size.x - 1, opts.targetIr.size.x - 1 - opts.baseOffset.x);
  const minBy = Math.min(0, -opts.baseOffset.y);
  const maxBy = Math.max(opts.baseIr.size.y - 1, opts.targetIr.size.y - 1 - opts.baseOffset.y);
  const minBz = Math.min(0, -opts.baseOffset.z);
  const maxBz = Math.max(opts.baseIr.size.z - 1, opts.targetIr.size.z - 1 - opts.baseOffset.z);

  const changes: NetWorldVoxelChange[] = [];
  const outOfBoundsChanges: Vec3[] = [];

  for (let by = minBy; by <= maxBy; by++) {
    const ty = by + opts.baseOffset.y;
    const wy = opts.worldBounds.min.y + by;
    for (let bz = minBz; bz <= maxBz; bz++) {
      const tz = bz + opts.baseOffset.z;
      const wz = opts.worldBounds.min.z + bz;
      for (let bx = minBx; bx <= maxBx; bx++) {
        const tx = bx + opts.baseOffset.x;
        const wx = opts.worldBounds.min.x + bx;
        const inBase =
          bx >= 0 &&
          by >= 0 &&
          bz >= 0 &&
          bx < opts.baseIr.size.x &&
          by < opts.baseIr.size.y &&
          bz < opts.baseIr.size.z;
        const oldSpec = inBase ? readBaseState(bx, by, bz) : airSpec;
        const newSpec = readTargetState(tx, ty, tz);

        if (oldSpec.stateStr === newSpec.stateStr) continue;
        const worldPos: Vec3 = { x: wx, y: wy, z: wz };
        const inWorldBounds =
          wx >= opts.worldBounds.min.x &&
          wx <= opts.worldBounds.max.x &&
          wy >= opts.worldBounds.min.y &&
          wy <= opts.worldBounds.max.y &&
          wz >= opts.worldBounds.min.z &&
          wz <= opts.worldBounds.max.z;

        if (!inBase || !inWorldBounds) {
          if (!isCanonicalAirBlockId(newSpec.blockId)) {
            outOfBoundsChanges.push(worldPos);
          }
          continue;
        }
        changes.push({
          worldPos,
          expectedOldState: oldSpec,
          newState: newSpec,
        });
      }
    }
  }

  return { changes, outOfBoundsChanges };
}

// ---------------------------------------------------------------------------
// Anvil chunk NBT decoding, section block_states pack/unpack, live entity/POI checks
// ---------------------------------------------------------------------------

async function decodeSlotChunkNbt(
  slot: McaRawSlotEntry,
  maxBytes = DEFAULT_MAX_CHUNK_DECOMPRESSED_BYTES,
): Promise<{ readonly ok: true; readonly parsed: NBT.NBTData<NBT.RootTag> } | { readonly ok: false; readonly reason: string }> {
  if (slot.isExternalMcc) {
    return { ok: false, reason: `external_mcc_chunk:compression=0x${slot.compressionType.toString(16)}` };
  }
  const payload = slot.rawSectorBytes.subarray(5, 4 + slot.payloadLength);
  let raw: Uint8Array;
  try {
    if (slot.compressionType === 2) {
      raw = inflateSync(payload, { maxOutputLength: maxBytes });
    } else if (slot.compressionType === 1) {
      raw = gunzipConcatSafe(payload, maxBytes);
    } else if (slot.compressionType === 3) {
      if (payload.byteLength > maxBytes) {
        return { ok: false, reason: `uncompressed_chunk_exceeds_limit:${payload.byteLength}` };
      }
      raw = payload;
    } else {
      return { ok: false, reason: `unsupported_compression:${slot.compressionType}` };
    }
  } catch (err) {
    return { ok: false, reason: `decompress_error:${err instanceof Error ? err.message : String(err)}` };
  }

  try {
    const parsed = await NBT.read(raw, {
      endian: "big",
      compression: null,
      bedrockLevel: false,
    });
    if (!parsed.data || typeof parsed.data !== "object") {
      return { ok: false, reason: "nbt_root_not_compound" };
    }
    return { ok: true, parsed };
  } catch (err) {
    return { ok: false, reason: `nbt_parse_error:${err instanceof Error ? err.message : String(err)}` };
  }
}

function unpackSectionBlockStates(data: unknown, paletteLength: number): Uint16Array {
  if (!Number.isSafeInteger(paletteLength) || paletteLength < 1) {
    throw new RangeError(`Invalid section palette length ${paletteLength}`);
  }
  const out = new Uint16Array(4096);
  if (paletteLength === 1) {
    if (data !== undefined) {
      throw new RangeError(`Corrupt block_states: single-entry palette must omit data`);
    }
    return out;
  }
  if (!(data instanceof BigInt64Array)) {
    throw new RangeError(`Missing BigInt64Array block_states.data for paletteLength=${paletteLength}`);
  }
  const bitsPerEntry = Math.max(4, Math.ceil(Math.log2(paletteLength)));
  const entriesPerLong = Math.floor(64 / bitsPerEntry);
  const requiredLongs = Math.ceil(4096 / entriesPerLong);
  if (data.length !== requiredLongs) {
    throw new RangeError(
      `Corrupt block_states.data length: got ${data.length}, expected exact ${requiredLongs} (paletteLength=${paletteLength}, bits=${bitsPerEntry})`,
    );
  }
  const mask = (1n << BigInt(bitsPerEntry)) - 1n;
  const shift = BigInt(bitsPerEntry);
  let idx = 0;
  for (let li = 0; li < requiredLongs && idx < 4096; li++) {
    let word = BigInt.asUintN(64, data[li]!);
    for (let j = 0; j < entriesPerLong && idx < 4096; j++, idx++) {
      const pIdx = Number(word & mask);
      if (pIdx >= paletteLength) {
        throw new RangeError(`Corrupt block_states: palette index ${pIdx} >= ${paletteLength}`);
      }
      out[idx] = pIdx;
      word >>= shift;
    }
  }
  return out;
}

/**
 * Packs 4096 section palette indices (Y-Z-X order) into MC Java 1.16+ non-spanning 64-bit longs.
 * Caller MUST omit `block_states.data` whenever `paletteLength === 1`.
 */
export function packSectionBlockStates(indices: Uint16Array, paletteLength: number): BigInt64Array {
  if (indices.length !== 4096) {
    throw new RangeError(`packSectionBlockStates requires 4096 entries, got ${indices.length}`);
  }
  if (paletteLength < 2) {
    throw new RangeError(`packSectionBlockStates must not be called for paletteLength=${paletteLength}`);
  }
  const bitsPerEntry = Math.max(4, Math.ceil(Math.log2(paletteLength)));
  const entriesPerLong = Math.floor(64 / bitsPerEntry);
  const totalLongs = Math.ceil(4096 / entriesPerLong);
  const out = new BigInt64Array(totalLongs);
  const shift = BigInt(bitsPerEntry);

  let idx = 0;
  for (let li = 0; li < totalLongs; li++) {
    let word = 0n;
    for (let j = 0; j < entriesPerLong && idx < 4096; j++, idx++) {
      const pIdx = indices[idx]!;
      if (pIdx >= paletteLength) {
        throw new RangeError(`Palette index ${pIdx} >= paletteLength ${paletteLength}`);
      }
      word |= BigInt(pIdx) << (BigInt(j) * shift);
    }
    out[li] = BigInt.asIntN(64, word);
  }
  return out;
}

function parseSectionPaletteEntry(entry: unknown, snapshot: McVersionSnapshot): BlockStateSpec {
  if (!isPlainRecord(entry)) {
    throw new RangeError("Corrupt section palette entry: expected compound object");
  }
  if (typeof entry.Name !== "string" || entry.Name.length === 0) {
    throw new RangeError("Corrupt section palette entry: missing non-empty string Name");
  }
  const blockId = entry.Name;
  const rawProps = entry.Properties;
  const props: Record<string, string> = {};
  if (rawProps !== undefined) {
    if (!isPlainRecord(rawProps)) {
      throw new RangeError(`Corrupt section palette entry "${blockId}": Properties is not a compound`);
    }
    for (const [k, v] of Object.entries(rawProps)) {
      props[k] = String(v);
    }
  }
  return canonicalizeBlockStateWithDefaults(snapshot, makeBlockState(blockId, props));
}

function indexChunkSectionsStrictWriter(
  rawSections: unknown,
): Map<number, Record<string, unknown>> {
  if (!Array.isArray(rawSections)) {
    throw new RangeError("Chunk sections list is missing or not an array");
  }
  const map = new Map<number, Record<string, unknown>>();
  for (let i = 0; i < rawSections.length; i++) {
    const sec = rawSections[i];
    if (!isPlainRecord(sec)) {
      throw new RangeError(`Corrupt chunk section[${i}]: expected compound object`);
    }
    if (!isStrictNbtInt(sec.Y)) {
      throw new RangeError(`Corrupt chunk section[${i}]: missing or non-integer Y`);
    }
    const sy = toNum(sec.Y, NaN);
    if (map.has(sy)) {
      throw new RangeError(`Corrupt chunk sections: duplicate section Y=${sy}`);
    }
    map.set(sy, sec);
  }
  return map;
}

/**
 * Strictly distinguishes:
 * - valid light-only boundary section (`sec.block_states === undefined`) -> returns `null`
 * - valid uniform section (`palette.length === 1 && data === undefined`)
 * - valid multi-entry section (`palette.length >= 2 && data.length === requiredLongs`)
 * - ANY corrupt section (empty palette, missing Name, single-entry with data, wrong data length) -> throws `RangeError`!
 */
function validateAndDecodeSectionBlockStatesWriter(
  sec: Record<string, unknown>,
  snapshot: McVersionSnapshot,
): { readonly palette: BlockStateSpec[]; readonly indices: Uint16Array } | null {
  if (sec.block_states === undefined) return null;
  if (!isPlainRecord(sec.block_states)) {
    throw new RangeError("Corrupt section: block_states is not a compound object");
  }
  const bs = sec.block_states;
  if (!Array.isArray(bs.palette) || bs.palette.length === 0) {
    throw new RangeError("Corrupt section: block_states present with missing or empty palette");
  }
  const palette = bs.palette.map((entry) => parseSectionPaletteEntry(entry, snapshot));
  const indices = unpackSectionBlockStates(bs.data, palette.length);
  return { palette, indices };
}

function encodeSectionPaletteEntry(spec: BlockStateSpec, snapshot: McVersionSnapshot): Record<string, unknown> {
  const canonical = canonicalizeBlockStateWithDefaults(snapshot, spec);
  const propKeys = Object.keys(canonical.properties);
  if (propKeys.length === 0) {
    return { Name: canonical.blockId };
  }
  const propsObj: Record<string, string> = {};
  for (const k of propKeys.sort()) {
    propsObj[k] = canonical.properties[k]!;
  }
  return {
    Name: canonical.blockId,
    Properties: propsObj,
  };
}

function parseStrictInt3Pos(val: unknown): Vec3 | null {
  if (val instanceof Int32Array) {
    if (val.length !== 3) return null;
    return { x: val[0]!, y: val[1]!, z: val[2]! };
  }
  if (Array.isArray(val)) {
    if (val.length !== 3) return null;
    if (!isStrictNbtInt(val[0]) || !isStrictNbtInt(val[1]) || !isStrictNbtInt(val[2])) {
      return null;
    }
    return { x: toNum(val[0]), y: toNum(val[1]), z: toNum(val[2]) };
  }
  return null;
}

/**
 * Minecraft Java `painting` 4-way horizontal facing byte:
 * 0 = south (+Z), 1 = west (-X), 2 = north (-Z), 3 = east (+X).
 * Distinct from `item_frame` / `glow_item_frame` 6-way facing!
 */
function paintingFacingOffset(facingCode: number): Vec3 | null {
  switch (facingCode) {
    case 0:
      return { x: 0, y: 0, z: 1 }; // south (+Z) -> backing wall at z - 1
    case 1:
      return { x: -1, y: 0, z: 0 }; // west (-X) -> backing wall at x + 1
    case 2:
      return { x: 0, y: 0, z: -1 }; // north (-Z) -> backing wall at z + 1
    case 3:
      return { x: 1, y: 0, z: 0 }; // east (+X) -> backing wall at x - 1
    default:
      return null;
  }
}

/**
 * Minecraft Java `item_frame` / `glow_item_frame` 6-way facing byte:
 * 0 = down (-Y), 1 = up (+Y), 2 = north (-Z), 3 = south (+Z), 4 = west (-X), 5 = east (+X).
 */
function itemFrameFacingOffset(facingCode: number): Vec3 | null {
  switch (facingCode) {
    case 0:
      return { x: 0, y: -1, z: 0 };
    case 1:
      return { x: 0, y: 1, z: 0 };
    case 2:
      return { x: 0, y: 0, z: -1 };
    case 3:
      return { x: 0, y: 0, z: 1 };
    case 4:
      return { x: -1, y: 0, z: 0 };
    case 5:
      return { x: 1, y: 0, z: 0 };
    default:
      return null;
  }
}

/**
 * Real MC Java 1.21.11 entity AABB dimensions (width x height) for collision & suffocation safety.
 */
function getEntityAabbDimensions(entityId: string): { readonly width: number; readonly height: number } {
  const id = entityId.includes(":") ? entityId : `minecraft:${entityId}`;
  if (id === "minecraft:player") return { width: 0.60, height: 1.80 };
  if (id === "minecraft:minecart" || id.endsWith("_minecart")) return { width: 0.98, height: 0.70 };
  if (id === "minecraft:armor_stand") return { width: 0.50, height: 1.975 };
  if (
    id === "minecraft:boat" ||
    id === "minecraft:chest_boat" ||
    id.endsWith("_boat") ||
    id.endsWith("_chest_boat") ||
    id.endsWith("_raft") ||
    id.endsWith("_chest_raft")
  ) {
    return { width: 1.375, height: 0.5625 };
  }
  if (id === "minecraft:iron_golem") return { width: 1.40, height: 2.70 };
  if (
    id === "minecraft:horse" ||
    id === "minecraft:donkey" ||
    id === "minecraft:mule" ||
    id === "minecraft:skeleton_horse" ||
    id === "minecraft:zombie_horse"
  ) {
    return { width: 1.40, height: 1.60 };
  }
  if (id === "minecraft:camel") return { width: 1.70, height: 2.375 };
  if (id === "minecraft:sniffer") return { width: 1.90, height: 1.75 };
  if (id === "minecraft:ravager") return { width: 1.95, height: 2.20 };
  if (id === "minecraft:ghast" || id === "minecraft:happy_ghast") return { width: 4.00, height: 4.00 };
  if (id === "minecraft:enderman") return { width: 0.60, height: 2.90 };
  if (
    id === "minecraft:villager" ||
    id === "minecraft:wandering_trader" ||
    id === "minecraft:zombie" ||
    id === "minecraft:skeleton"
  ) {
    return { width: 0.80, height: 1.95 };
  }
  // Conservative default for all other entities
  return { width: 0.80, height: 1.80 };
}

function collectAabbBodyCells(
  px: number,
  py: number,
  pz: number,
  width: number,
  height: number,
): Vec3[] {
  const hw = width / 2;
  const minX = Math.floor(px - hw);
  const maxX = Math.floor(px + hw);
  const minY = Math.floor(py);
  const maxY = Math.floor(py + height - 1e-6);
  const minZ = Math.floor(pz - hw);
  const maxZ = Math.floor(pz + hw);
  const out: Vec3[] = [];
  for (let x = minX; x <= maxX; x++) {
    for (let z = minZ; z <= maxZ; z++) {
      for (let y = minY; y <= maxY; y++) {
        out.push({ x, y, z });
      }
    }
  }
  return out;
}

function collectAabbProtectedCells(
  px: number,
  py: number,
  pz: number,
  width: number,
  height: number,
): Vec3[] {
  const hw = width / 2;
  const minX = Math.floor(px - hw);
  const maxX = Math.floor(px + hw);
  const minY = Math.floor(py);
  const maxY = Math.floor(py + height - 1e-6);
  const minZ = Math.floor(pz - hw);
  const maxZ = Math.floor(pz + hw);
  const floorY = minY - 1;
  const out: Vec3[] = [];
  for (let x = minX; x <= maxX; x++) {
    for (let z = minZ; z <= maxZ; z++) {
      out.push({ x, y: floorY, z });
      for (let y = minY; y <= maxY; y++) {
        out.push({ x, y, z });
      }
    }
  }
  return out;
}

interface CollectedEntityFootprint {
  readonly protectedCells: readonly Vec3[];
  readonly bodyCells: readonly Vec3[];
}

/**
 * Computes real AABB + hanging backing-wall + recursive `Passengers` cells for a live entity.
 * Throws `RangeError` if the entity structure or `Passengers` is malformed (never silently skips!).
 */
function collectLiveEntityFootprintStrict(
  ent: unknown,
  depth = 0,
  fallbackPos?: Vec3,
): CollectedEntityFootprint {
  if (depth > 16) {
    throw new RangeError("Corrupt entity hierarchy: Passengers nesting depth exceeded 16");
  }
  if (!isPlainRecord(ent)) {
    throw new RangeError("Malformed entity entry: expected compound object");
  }
  const id = typeof ent.id === "string" ? ent.id : "";
  const protectedCells: Vec3[] = [];
  const bodyCells: Vec3[] = [];

  let blockPos: Vec3 | null = null;
  if (ent.block_pos !== undefined) {
    blockPos = parseStrictInt3Pos(ent.block_pos);
    if (!blockPos) {
      throw new RangeError(`Malformed entity "${id}": invalid block_pos (expected 3 integers)`);
    }
  } else if (ent.TileX !== undefined || ent.TileY !== undefined || ent.TileZ !== undefined) {
    if (!isStrictNbtInt(ent.TileX) || !isStrictNbtInt(ent.TileY) || !isStrictNbtInt(ent.TileZ)) {
      throw new RangeError(`Malformed entity "${id}": non-integer TileX/TileY/TileZ`);
    }
    blockPos = { x: toNum(ent.TileX), y: toNum(ent.TileY), z: toNum(ent.TileZ) };
  }

  let exactPos: Vec3 | null = null;
  if (ent.Pos !== undefined) {
    if (!Array.isArray(ent.Pos) || ent.Pos.length !== 3) {
      throw new RangeError(`Malformed entity "${id}": Pos must be a 3-element numeric list`);
    }
    const px = toNum(ent.Pos[0], NaN);
    const py = toNum(ent.Pos[1], NaN);
    const pz = toNum(ent.Pos[2], NaN);
    if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) {
      throw new RangeError(`Malformed entity "${id}": non-finite Pos coordinates`);
    }
    exactPos = { x: px, y: py, z: pz };
  }

  const isHanging =
    id === "minecraft:painting" ||
    id === "minecraft:item_frame" ||
    id === "minecraft:glow_item_frame" ||
    id === "minecraft:leash_knot";

  if (isHanging && blockPos) {
    const facingRaw = toNum(ent.facing ?? ent.Facing, -1);
    if (id === "minecraft:painting") {
      // Painting uses 4-way horizontal facing: 0=south(+Z), 1=west(-X), 2=north(-Z), 3=east(+X)
      const fOff = paintingFacingOffset(facingRaw);
      const facingsToProtect: readonly Vec3[] = fOff
        ? [fOff]
        : [
            { x: 0, y: 0, z: 1 },
            { x: -1, y: 0, z: 0 },
            { x: 0, y: 0, z: -1 },
            { x: 1, y: 0, z: 0 },
          ];
      // Conservative 4x4 maximum vanilla painting envelope along the hanging plane + backing wall
      for (const fo of facingsToProtect) {
        const alongX = fo.z !== 0; // facing north/south -> spans X & Y
        const alongZ = fo.x !== 0; // facing east/west -> spans Z & Y
        for (let dy = -2; dy <= 3; dy++) {
          for (let ds = -2; ds <= 3; ds++) {
            const px = blockPos.x + (alongX ? ds : 0);
            const py = blockPos.y + dy;
            const pz = blockPos.z + (alongZ ? ds : 0);
            protectedCells.push({ x: px, y: py, z: pz });
            protectedCells.push({ x: px - fo.x, y: py - fo.y, z: pz - fo.z });
          }
        }
      }
    } else if (id === "minecraft:item_frame" || id === "minecraft:glow_item_frame") {
      const fOff = itemFrameFacingOffset(facingRaw);
      protectedCells.push(blockPos);
      if (fOff) {
        protectedCells.push({
          x: blockPos.x - fOff.x,
          y: blockPos.y - fOff.y,
          z: blockPos.z - fOff.z,
        });
      } else {
        // Unknown facing on item_frame -> conservatively protect all 6 adjacent faces
        for (const [ox, oy, oz] of [
          [1, 0, 0],
          [-1, 0, 0],
          [0, 1, 0],
          [0, -1, 0],
          [0, 0, 1],
          [0, 0, -1],
        ] as const) {
          protectedCells.push({ x: blockPos.x + ox, y: blockPos.y + oy, z: blockPos.z + oz });
        }
      }
    } else {
      // leash_knot attaches directly to fence at blockPos
      protectedCells.push(blockPos);
    }
  } else {
    const posToUse = exactPos ?? fallbackPos;
    if (posToUse) {
      const dims = getEntityAabbDimensions(id);
      const cells = collectAabbProtectedCells(
        posToUse.x,
        posToUse.y,
        posToUse.z,
        dims.width,
        dims.height,
      );
      const bCells = collectAabbBodyCells(
        posToUse.x,
        posToUse.y,
        posToUse.z,
        dims.width,
        dims.height,
      );
      for (const c of cells) protectedCells.push(c);
      for (const c of bCells) bodyCells.push(c);
      if (blockPos) protectedCells.push(blockPos);
    } else if (blockPos) {
      protectedCells.push(blockPos);
      protectedCells.push({ x: blockPos.x, y: blockPos.y - 1, z: blockPos.z });
    } else {
      throw new RangeError(
        `Malformed entity "${id}": missing Pos, block_pos, and TileX/TileY/TileZ`,
      );
    }
  }

  // Recursively inspect nested `Passengers` (e.g. riders in minecarts, boats, horses)
  if (ent.Passengers !== undefined) {
    if (!Array.isArray(ent.Passengers)) {
      throw new RangeError(`Malformed entity "${id}": Passengers is not an array`);
    }
    const parentFallback =
      exactPos ??
      (blockPos ? { x: blockPos.x + 0.5, y: blockPos.y, z: blockPos.z + 0.5 } : fallbackPos);
    for (const passenger of ent.Passengers) {
      const childFp = collectLiveEntityFootprintStrict(passenger, depth + 1, parentFallback);
      for (const c of childFp.protectedCells) protectedCells.push(c);
      for (const c of childFp.bodyCells) bodyCells.push(c);
    }
  }

  return { protectedCells, bodyCells };
}

async function scanLiveEntitiesConflicts(opts: {
  readonly realWorldDir: string;
  readonly entitiesDir: string | null;
  readonly changedBounds: Bounds3;
  readonly changedPosMap: ReadonlyMap<string, NetWorldVoxelChange>;
  readonly inlineChunkEntities: readonly Record<string, unknown>[];
  readonly extraSolidBodyCheck?: (pos: Vec3) => boolean;
}): Promise<WorldWriteBackBlocker | null> {
  const conflicts: Vec3[] = [];
  const checkEntity = (ent: unknown): string | null => {
    let fp: CollectedEntityFootprint;
    try {
      fp = collectLiveEntityFootprintStrict(ent);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    for (const p of fp.protectedCells) {
      if (opts.changedPosMap.has(posKey(p.x, p.y, p.z))) {
        conflicts.push(p);
        return null;
      }
    }
    if (opts.extraSolidBodyCheck) {
      for (const p of fp.bodyCells) {
        if (opts.extraSolidBodyCheck(p)) {
          conflicts.push(p);
          return null;
        }
      }
    }
    return null;
  };

  for (const inlineEnt of opts.inlineChunkEntities) {
    const malErr = checkEntity(inlineEnt);
    if (malErr) {
      return {
        code: "LIVE_ENTITIES_MALFORMED",
        message: `Refusing D1 write-back: malformed inline chunk entity (${malErr}).`,
        humanLabel: "存档区块内嵌实体数据畸形，已中止直写以保护实体",
      };
    }
    if (conflicts.length >= 8) break;
  }

  if (opts.entitiesDir && fs.existsSync(opts.entitiesDir)) {
    const pad = 4; // Covers max vanilla 4x4 painting overhanging adjacent chunk edge
    const cx0 = floorDiv(opts.changedBounds.min.x - pad, 16);
    const cx1 = floorDiv(opts.changedBounds.max.x + pad, 16);
    const cz0 = floorDiv(opts.changedBounds.min.z - pad, 16);
    const cz1 = floorDiv(opts.changedBounds.max.z + pad, 16);
    const regionCache = new Map<string, McaRegionLayoutAuditResult | null>();

    for (let cz = cz0; cz <= cz1; cz++) {
      const rz = floorDiv(cz, 32);
      const rlz = floorMod(cz, 32);
      for (let cx = cx0; cx <= cx1; cx++) {
        const rx = floorDiv(cx, 32);
        const rlx = floorMod(cx, 32);
        const rKey = `${rx},${rz}`;
        let layout = regionCache.get(rKey);
        if (layout === undefined) {
          const entFileName = `r.${rx}.${rz}.mca`;
          const entMca = path.join(opts.entitiesDir, entFileName);
          const fileCheck = checkRegularFileInsideRealWorld(
            opts.realWorldDir,
            entMca,
            `entities/${entFileName}`,
          );
          if (!fileCheck.ok) {
            if (fileCheck.code === "TARGET_REGION_FILE_MISSING") {
              layout = null;
            } else {
              return {
                code: fileCheck.code === "WORLD_PATH_SYMLINK_ESCAPE" ? "WORLD_PATH_SYMLINK_ESCAPE" : "LIVE_ENTITIES_CHUNK_UNREADABLE",
                message: fileCheck.message,
                humanLabel: fileCheck.humanLabel,
              };
            }
          } else {
            const rawEntBuf = fs.readFileSync(fileCheck.realPath);
            // Vanilla MC Java creates 0-byte placeholder `.mca` files in `entities/` when a region has zero entities.
            // Only non-zero truncated/unaligned or structurally corrupt files are errors!
            layout = rawEntBuf.byteLength === 0 ? null : auditMcaRegionBufferLayout(rawEntBuf);
          }
          regionCache.set(rKey, layout);
        }
        if (layout === null) continue;
        if (!layout.ok) {
          return {
            code: "LIVE_ENTITIES_CHUNK_UNREADABLE",
            message: `Live entities region r.${rx}.${rz}.mca failed layout audit: ${layout.message}`,
            humanLabel: "存档实体区文件损坏，已中止直写以保护实体",
          };
        }
        const slot = layout.slots.get(rlx + rlz * 32);
        if (!slot) continue;
        const decoded = await decodeSlotChunkNbt(slot);
        if (!decoded.ok) {
          return {
            code: "LIVE_ENTITIES_CHUNK_UNREADABLE",
            message: `Live entities chunk (${cx},${cz}) is unreadable (${decoded.reason}); refusing write-back to avoid blind entity collision.`,
            humanLabel: "存档实体区块不可读，已中止直写以防误伤实体",
          };
        }
        const root = decoded.parsed.data as Record<string, unknown>;
        if (root.Entities !== undefined && !Array.isArray(root.Entities)) {
          return {
            code: "LIVE_ENTITIES_MALFORMED",
            message: `Live entities chunk (${cx},${cz}) has malformed Entities field (expected array, got ${typeof root.Entities}).`,
            humanLabel: "存档实体区块 Entities 字段结构畸形，已中止直写",
          };
        }
        const list = Array.isArray(root.Entities) ? root.Entities : [];
        for (const ent of list) {
          const malErr = checkEntity(ent);
          if (malErr) {
            return {
              code: "LIVE_ENTITIES_MALFORMED",
              message: `Live entities chunk (${cx},${cz}) contains malformed entity entry (${malErr}).`,
              humanLabel: "存档实体区块包含畸形实体记录，已中止直写",
            };
          }
          if (conflicts.length >= 8) break;
        }
      }
    }
  }

  if (conflicts.length > 0) {
    return {
      code: "LIVE_ENTITY_CONFLICT",
      message: `Refusing D1 write-back: ${conflicts.length}+ modified voxel(s) collide with live world entities/backing walls (sample: ${conflicts.slice(0, 3).map((p) => `(${p.x},${p.y},${p.z})`).join(", ")}).`,
      humanLabel: "改动格命中存档内活体实体、乘客或挂画/展示框背墙，请退回蓝图导出或在游戏内移开实体",
      samplePositions: conflicts.slice(0, 6),
    };
  }
  return null;
}

async function scanLivePoiConflicts(opts: {
  readonly realWorldDir: string;
  readonly poiDir: string | null;
  readonly modifiedChunkCoords: readonly { readonly cx: number; readonly cz: number }[];
  readonly changedPosMap: ReadonlyMap<string, NetWorldVoxelChange>;
}): Promise<WorldWriteBackBlocker | null> {
  if (!opts.poiDir || !fs.existsSync(opts.poiDir)) return null;
  const regionCache = new Map<string, McaRegionLayoutAuditResult | null>();
  const conflicts: Vec3[] = [];

  for (const { cx, cz } of opts.modifiedChunkCoords) {
    const rx = floorDiv(cx, 32);
    const rz = floorDiv(cz, 32);
    const rlx = floorMod(cx, 32);
    const rlz = floorMod(cz, 32);
    const rKey = `${rx},${rz}`;
    let layout = regionCache.get(rKey);
    if (layout === undefined) {
      const poiFileName = `r.${rx}.${rz}.mca`;
      const poiMca = path.join(opts.poiDir, poiFileName);
      const fileCheck = checkRegularFileInsideRealWorld(
        opts.realWorldDir,
        poiMca,
        `poi/${poiFileName}`,
      );
      if (!fileCheck.ok) {
        if (fileCheck.code === "TARGET_REGION_FILE_MISSING") {
          layout = null;
        } else {
          return {
            code: fileCheck.code === "WORLD_PATH_SYMLINK_ESCAPE" ? "WORLD_PATH_SYMLINK_ESCAPE" : "LIVE_POI_CHUNK_UNREADABLE",
            message: fileCheck.message,
            humanLabel: fileCheck.humanLabel,
          };
        }
      } else {
        const rawPoiBuf = fs.readFileSync(fileCheck.realPath);
        // Vanilla MC Java creates 0-byte placeholder `.mca` files in `poi/` when a region has zero POIs.
        layout = rawPoiBuf.byteLength === 0 ? null : auditMcaRegionBufferLayout(rawPoiBuf);
      }
      regionCache.set(rKey, layout);
    }
    if (layout === null) continue;
    if (!layout.ok) {
      return {
        code: "LIVE_POI_CHUNK_UNREADABLE",
        message: `Live POI region r.${rx}.${rz}.mca failed layout audit: ${layout.message}`,
        humanLabel: "存档 POI 兴趣点文件损坏，已中止直写",
      };
    }
    const slot = layout.slots.get(rlx + rlz * 32);
    if (!slot) continue;
    const decoded = await decodeSlotChunkNbt(slot);
    if (!decoded.ok) {
      return {
        code: "LIVE_POI_CHUNK_UNREADABLE",
        message: `Live POI chunk (${cx},${cz}) is unreadable (${decoded.reason}); refusing D1 write-back.`,
        humanLabel: "存档 POI 区块不可读，已中止直写",
      };
    }
    const root = decoded.parsed.data as Record<string, unknown>;
    if (root.Sections !== undefined && !isPlainRecord(root.Sections)) {
      return {
        code: "LIVE_POI_MALFORMED",
        message: `Live POI chunk (${cx},${cz}) has malformed Sections field (expected compound).`,
        humanLabel: "存档 POI 区块 Sections 结构畸形，已中止直写",
      };
    }
    const sections = root.Sections;
    if (isPlainRecord(sections)) {
      for (const [secKey, secVal] of Object.entries(sections)) {
        if (!isPlainRecord(secVal)) {
          return {
            code: "LIVE_POI_MALFORMED",
            message: `Live POI chunk (${cx},${cz}) section "${secKey}" is not a compound.`,
            humanLabel: "存档 POI 分段结构畸形，已中止直写",
          };
        }
        const records = secVal.Records;
        if (records !== undefined && !Array.isArray(records)) {
          return {
            code: "LIVE_POI_MALFORMED",
            message: `Live POI chunk (${cx},${cz}) section "${secKey}" Records is not an array.`,
            humanLabel: "存档 POI Records 字段结构畸形，已中止直写",
          };
        }
        if (!Array.isArray(records)) continue;
        for (const rec of records) {
          if (!isPlainRecord(rec)) {
            return {
              code: "LIVE_POI_MALFORMED",
              message: `Live POI chunk (${cx},${cz}) section "${secKey}" contains non-compound record.`,
              humanLabel: "存档 POI 记录结构畸形，已中止直写",
            };
          }
          const pos = parseStrictInt3Pos(rec.pos);
          if (!pos) {
            return {
              code: "LIVE_POI_MALFORMED",
              message: `Live POI chunk (${cx},${cz}) section "${secKey}" has malformed Records[].pos (expected exact 3 integers).`,
              humanLabel: "存档 POI 记录坐标 pos 畸形（非 3 整数），已中止直写",
            };
          }
          if (opts.changedPosMap.has(posKey(pos.x, pos.y, pos.z))) {
            conflicts.push(pos);
          }
        }
      }
    }
  }

  if (conflicts.length > 0) {
    return {
      code: "LIVE_POI_RECORD_CONFLICT",
      message: `Refusing D1 write-back: ${conflicts.length} modified voxel(s) overlap live POI records in poi/ (sample: ${conflicts.slice(0, 3).map((p) => `(${p.x},${p.y},${p.z})`).join(", ")}).`,
      humanLabel: "改动格命中存档已登记的村民床/工作台/传送门/避雷针等 POI 记录，D1 不改 poi/，请改用蓝图导出",
      samplePositions: conflicts.slice(0, 6),
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Out-of-box immediate 1-block shell neighbor support verification (P0-08)
// ---------------------------------------------------------------------------

type Dir6Name = "north" | "south" | "east" | "west" | "up" | "down";

const DIRS_6: ReadonlyArray<{
  readonly name: Dir6Name;
  readonly opp: Dir6Name;
  readonly dx: number;
  readonly dy: number;
  readonly dz: number;
}> = [
  { name: "north", opp: "south", dx: 0, dy: 0, dz: -1 },
  { name: "south", opp: "north", dx: 0, dy: 0, dz: 1 },
  { name: "east", opp: "west", dx: 1, dy: 0, dz: 0 },
  { name: "west", opp: "east", dx: -1, dy: 0, dz: 0 },
  { name: "up", opp: "down", dx: 0, dy: 1, dz: 0 },
  { name: "down", opp: "up", dx: 0, dy: -1, dz: 0 },
];

function facingToBackDir6(facing: string | undefined): Dir6Name | null {
  switch (facing) {
    case "north":
      return "south";
    case "south":
      return "north";
    case "east":
      return "west";
    case "west":
      return "east";
    case "up":
      return "down";
    case "down":
      return "up";
    default:
      return null;
  }
}

function isFaceSturdyToward(
  snapshot: McVersionSnapshot,
  spec: BlockStateSpec,
  dir: Dir6Name,
): boolean {
  if (isCanonicalAirBlockId(spec.blockId)) return false;
  const phys = getBlockPhysics(snapshot, spec);
  if (dir === "up") return phys.isFaceSturdyUp;
  if (dir === "down") return phys.isFaceSturdyDown;
  if (!phys.isFaceSturdySide) return false;
  // Stairs only expose a full sturdy side on their back `facing` direction when straight
  if (spec.blockId.endsWith("_stairs")) {
    return spec.properties.shape === "straight" && spec.properties.facing === dir;
  }
  if (spec.blockId.endsWith("_trapdoor")) return false;
  return true;
}

const FLOOR_MOUNTED_EXACT_IDS = new Set<string>([
  "minecraft:torch",
  "minecraft:soul_torch",
  "minecraft:redstone_torch",
  "minecraft:copper_torch",
  "minecraft:rail",
  "minecraft:redstone_wire",
  "minecraft:repeater",
  "minecraft:comparator",
  "minecraft:snow",
  "minecraft:moss_carpet",
  "minecraft:pale_moss_carpet",
  "minecraft:cake",
  "minecraft:flower_pot",
  "minecraft:scaffolding",
  "minecraft:bamboo",
  "minecraft:bamboo_sapling",
  "minecraft:cactus",
  "minecraft:sugar_cane",
  "minecraft:wheat",
  "minecraft:carrots",
  "minecraft:potatoes",
  "minecraft:beetroots",
  "minecraft:nether_wart",
  "minecraft:sweet_berry_bush",
  "minecraft:melon_stem",
  "minecraft:pumpkin_stem",
  "minecraft:attached_melon_stem",
  "minecraft:attached_pumpkin_stem",
  "minecraft:red_mushroom",
  "minecraft:brown_mushroom",
  "minecraft:crimson_fungus",
  "minecraft:warped_fungus",
  "minecraft:crimson_roots",
  "minecraft:warped_roots",
  "minecraft:nether_sprouts",
  "minecraft:short_grass",
  "minecraft:tall_grass",
  "minecraft:fern",
  "minecraft:large_fern",
  "minecraft:dead_bush",
  "minecraft:bush",
  "minecraft:firefly_bush",
  "minecraft:short_dry_grass",
  "minecraft:tall_dry_grass",
  "minecraft:pink_petals",
  "minecraft:wildflowers",
  "minecraft:leaf_litter",
  "minecraft:cactus_flower",
  "minecraft:twisting_vines",
  "minecraft:twisting_vines_plant",
  "minecraft:sea_pickle",
  "minecraft:turtle_egg",
  "minecraft:sniffer_egg",
  "minecraft:dandelion",
  "minecraft:poppy",
  "minecraft:blue_orchid",
  "minecraft:allium",
  "minecraft:azure_bluet",
  "minecraft:oxeye_daisy",
  "minecraft:cornflower",
  "minecraft:lily_of_the_valley",
  "minecraft:wither_rose",
  "minecraft:torchflower",
  "minecraft:closed_eyeblossom",
  "minecraft:open_eyeblossom",
  "minecraft:sunflower",
  "minecraft:lilac",
  "minecraft:rose_bush",
  "minecraft:peony",
  "minecraft:pitcher_plant",
]);

const CEILING_MOUNTED_EXACT_IDS = new Set<string>([
  "minecraft:spore_blossom",
  "minecraft:hanging_roots",
  "minecraft:pale_hanging_moss",
  "minecraft:weeping_vines",
  "minecraft:weeping_vines_plant",
  "minecraft:cave_vines",
  "minecraft:cave_vines_plant",
]);

const GRAVITY_BLOCK_EXACT_IDS = new Set<string>([
  "minecraft:sand",
  "minecraft:red_sand",
  "minecraft:gravel",
  "minecraft:anvil",
  "minecraft:chipped_anvil",
  "minecraft:damaged_anvil",
  "minecraft:dragon_egg",
  "minecraft:suspicious_sand",
  "minecraft:suspicious_gravel",
]);

/**
 * Returns true if out-of-box block `specQ` depends structurally on neighbor `P` located in
 * direction `dirFromQToP` from `Q`.
 */
function doesOutOfBoxBlockRelyOnNeighbor(
  specQ: BlockStateSpec,
  dirFromQToP: Dir6Name,
  newStateP: BlockStateSpec,
  snapshot: McVersionSnapshot,
): boolean {
  const id = specQ.blockId;
  if (isCanonicalAirBlockId(id)) return false;
  const props = specQ.properties;

  // 1. Wall hanging signs rely on either horizontal side perpendicular to `facing`
  if (id.includes("_wall_hanging_sign")) {
    const f = props.facing ?? "north";
    if (f === "north" || f === "south") {
      return dirFromQToP === "east" || dirFromQToP === "west";
    }
    return dirFromQToP === "north" || dirFromQToP === "south";
  }

  // 2. Wall-mounted blocks whose `facing` points OUTWARD from their backing wall
  if (
    id === "minecraft:wall_torch" ||
    id === "minecraft:soul_wall_torch" ||
    id === "minecraft:redstone_wall_torch" ||
    id === "minecraft:copper_wall_torch" ||
    id.endsWith("_wall_sign") ||
    id.endsWith("_wall_banner") ||
    id === "minecraft:tripwire_hook" ||
    id === "minecraft:ladder" ||
    id.endsWith("_wall_fan") ||
    id.endsWith("_wall_skull") ||
    id.endsWith("_wall_head") ||
    id === "minecraft:amethyst_cluster" ||
    id.endsWith("_amethyst_bud")
  ) {
    return facingToBackDir6(props.facing ?? "north") === dirFromQToP;
  }

  // 3. Buttons & levers (wall / floor / ceiling)
  if (id === "minecraft:lever" || id.endsWith("_button")) {
    const face = props.face ?? "wall";
    if (face === "ceiling") return dirFromQToP === "up";
    if (face === "floor") return dirFromQToP === "down";
    return facingToBackDir6(props.facing ?? "north") === dirFromQToP;
  }

  // 4. Lanterns (floor vs hanging ceiling)
  if (
    id === "minecraft:lantern" ||
    id === "minecraft:soul_lantern" ||
    id === "minecraft:copper_lantern" ||
    id.endsWith("_copper_lantern")
  ) {
    return props.hanging === "true" ? dirFromQToP === "up" : dirFromQToP === "down";
  }

  // 5. Ceiling hanging signs
  if (id.endsWith("_hanging_sign")) {
    return dirFromQToP === "up";
  }

  // 6. Bells (floor / ceiling / single_wall / double_wall)
  if (id === "minecraft:bell") {
    const att = props.attachment ?? "floor";
    if (att === "floor") return dirFromQToP === "down";
    if (att === "ceiling") return dirFromQToP === "up";
    if (att === "single_wall") {
      return props.facing === dirFromQToP || facingToBackDir6(props.facing) === dirFromQToP;
    }
    if (att === "double_wall") {
      return props.facing === dirFromQToP || facingToBackDir6(props.facing) === dirFromQToP;
    }
  }

  // 7. Surface vines / lichen / sculk_vein / resin_clump
  if (
    id === "minecraft:vine" ||
    id === "minecraft:glow_lichen" ||
    id === "minecraft:sculk_vein" ||
    id === "minecraft:resin_clump"
  ) {
    return props[dirFromQToP] === "true";
  }

  // 8. Cocoa attaches to the jungle log in direction `facing`
  if (id === "minecraft:cocoa") {
    return props.facing === dirFromQToP;
  }

  // 9. Pointed dripstone
  if (id === "minecraft:pointed_dripstone") {
    return props.vertical_direction === "down"
      ? dirFromQToP === "up"
      : dirFromQToP === "down";
  }

  // 10. Ceiling-only plants/roots/vines
  if (dirFromQToP === "up" && CEILING_MOUNTED_EXACT_IDS.has(id)) {
    return true;
  }

  // 11. Floor-only blocks (standing signs/banners, rails, doors, pressure plates, carpets, redstone, torches, plants, gravity blocks)
  if (dirFromQToP === "down") {
    if (
      FLOOR_MOUNTED_EXACT_IDS.has(id) ||
      id.endsWith("_rail") ||
      id.endsWith("_door") ||
      id.endsWith("_pressure_plate") ||
      id.endsWith("_carpet") ||
      id.endsWith("_sign") ||
      id.endsWith("_banner") ||
      id.endsWith("_candle") ||
      id.endsWith("_sapling") ||
      id.endsWith("_crop") ||
      id.endsWith("_tulip") ||
      id.endsWith("_coral") ||
      id.endsWith("_coral_fan") ||
      id.startsWith("minecraft:potted_")
    ) {
      return true;
    }
    if (GRAVITY_BLOCK_EXACT_IDS.has(id) || id.endsWith("_concrete_powder")) {
      const newPhys = getBlockPhysics(snapshot, newStateP);
      if (isCanonicalAirBlockId(newStateP.blockId) || (!newPhys.occludes && !newPhys.isFaceSturdyUp)) {
        return true;
      }
    }
  }

  return false;
}

async function scanOutOfBoxSupportConflicts(opts: {
  readonly realWorldDir: string;
  readonly realRegionDir: string;
  readonly worldBounds: Bounds3;
  readonly targetRegionCoord: RegionCoord;
  readonly targetRegionLayout: McaRegionLayoutAuditResult & { readonly ok: true };
  readonly changes: readonly NetWorldVoxelChange[];
  readonly snapshot: McVersionSnapshot;
  readonly minDimY: number;
  readonly maxDimY: number;
}): Promise<WorldWriteBackBlocker | null> {
  const isInsideWorldBounds = (x: number, y: number, z: number): boolean =>
    x >= opts.worldBounds.min.x &&
    x <= opts.worldBounds.max.x &&
    y >= opts.worldBounds.min.y &&
    y <= opts.worldBounds.max.y &&
    z >= opts.worldBounds.min.z &&
    z <= opts.worldBounds.max.z;

  const regionCache = new Map<string, (McaRegionLayoutAuditResult & { readonly ok: true }) | null | "corrupt">();
  regionCache.set(`${opts.targetRegionCoord.rx},${opts.targetRegionCoord.rz}`, opts.targetRegionLayout);

  const chunkSectionsCache = new Map<
    string,
    Map<number, { readonly palette: BlockStateSpec[]; readonly indices: Uint16Array } | null> | null | "corrupt"
  >();

  const readLiveBlockAt = async (
    wx: number,
    wy: number,
    wz: number,
  ): Promise<{ readonly ok: true; readonly spec: BlockStateSpec | null } | { readonly ok: false; readonly reason: string }> => {
    if (wy < opts.minDimY || wy > opts.maxDimY) return { ok: true, spec: null };
    const cx = floorDiv(wx, 16);
    const cz = floorDiv(wz, 16);
    const cKey = `${cx},${cz}`;
    let secMap = chunkSectionsCache.get(cKey);
    if (secMap === undefined) {
      const rx = floorDiv(cx, 32);
      const rz = floorDiv(cz, 32);
      const rKey = `${rx},${rz}`;
      let regLayout = regionCache.get(rKey);
      if (regLayout === undefined) {
        const fileName = `r.${rx}.${rz}.mca`;
        const fullPath = path.join(opts.realRegionDir, fileName);
        const fileCheck = checkRegularFileInsideRealWorld(opts.realWorldDir, fullPath, `region/${fileName}`);
        if (!fileCheck.ok) {
          if (fileCheck.code === "TARGET_REGION_FILE_MISSING") {
            regLayout = null;
          } else {
            regionCache.set(rKey, "corrupt");
            return { ok: false, reason: fileCheck.message };
          }
        } else {
          const audit = auditMcaRegionBufferLayout(fs.readFileSync(fileCheck.realPath));
          regLayout = audit.ok ? audit : "corrupt";
        }
        regionCache.set(rKey, regLayout);
      }
      if (regLayout === "corrupt") {
        chunkSectionsCache.set(cKey, "corrupt");
        return { ok: false, reason: `Adjacent out-of-box region r.${rx}.${rz}.mca is corrupt` };
      }
      if (regLayout === null) {
        chunkSectionsCache.set(cKey, null);
        return { ok: true, spec: null };
      }
      const slot = regLayout.slots.get(floorMod(cx, 32) + floorMod(cz, 32) * 32);
      if (!slot) {
        chunkSectionsCache.set(cKey, null);
        return { ok: true, spec: null };
      }
      const decoded = await decodeSlotChunkNbt(slot);
      if (!decoded.ok) {
        chunkSectionsCache.set(cKey, "corrupt");
        return { ok: false, reason: `Adjacent out-of-box chunk (${cx},${cz}) unreadable: ${decoded.reason}` };
      }
      try {
        const root = decoded.parsed.data as Record<string, unknown>;
        const rawByY = indexChunkSectionsStrictWriter(root.sections);
        const decMap = new Map<
          number,
          { readonly palette: BlockStateSpec[]; readonly indices: Uint16Array } | null
        >();
        for (const [sy, sec] of rawByY.entries()) {
          decMap.set(sy, validateAndDecodeSectionBlockStatesWriter(sec, opts.snapshot));
        }
        secMap = decMap;
      } catch (err) {
        chunkSectionsCache.set(cKey, "corrupt");
        return {
          ok: false,
          reason: `Adjacent out-of-box chunk (${cx},${cz}) has corrupt sections: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      chunkSectionsCache.set(cKey, secMap);
    }

    if (secMap === "corrupt") {
      return { ok: false, reason: `Adjacent out-of-box chunk (${cx},${cz}) is corrupt` };
    }
    if (secMap === null) {
      return { ok: true, spec: null };
    }
    const sy = floorDiv(wy, 16);
    const sec = secMap.get(sy);
    if (!sec) return { ok: true, spec: null };
    const slx = floorMod(wx, 16);
    const sly = floorMod(wy, 16);
    const slz = floorMod(wz, 16);
    return { ok: true, spec: sec.palette[sec.indices[sly * 256 + slz * 16 + slx]!]! };
  };

  const conflictPositions: Vec3[] = [];
  const conflictDetails: string[] = [];

  for (const ch of opts.changes) {
    const p = ch.worldPos;
    for (const d of DIRS_6) {
      const qx = p.x + d.dx;
      const qy = p.y + d.dy;
      const qz = p.z + d.dz;
      if (isInsideWorldBounds(qx, qy, qz)) continue;

      const losesSupport =
        isCanonicalAirBlockId(ch.newState.blockId) ||
        !isFaceSturdyToward(opts.snapshot, ch.newState, d.name) ||
        (d.name === "up" &&
          ch.expectedOldState.blockId.endsWith("_door") &&
          ch.expectedOldState.blockId !== ch.newState.blockId) ||
        (ch.expectedOldState.blockId.includes("jungle") && !ch.newState.blockId.includes("jungle"));
      if (!losesSupport) continue;

      const liveQ = await readLiveBlockAt(qx, qy, qz);
      if (!liveQ.ok) {
        return {
          code: "OUT_OF_BOX_SUPPORT_UNREADABLE",
          message: `Refusing D1 write-back: cannot verify out-of-box neighbor support at (${qx},${qy},${qz}): ${liveQ.reason}`,
          humanLabel: "无法读取窗口外紧邻格以核验附着支撑安全，已中止直写",
          samplePositions: [{ x: qx, y: qy, z: qz }],
        };
      }
      if (!liveQ.spec) continue;
      if (doesOutOfBoxBlockRelyOnNeighbor(liveQ.spec, d.opp, ch.newState, opts.snapshot)) {
        if (conflictPositions.length < 6) {
          conflictPositions.push({ x: qx, y: qy, z: qz });
          conflictDetails.push(`${liveQ.spec.blockId}@(${qx},${qy},${qz})->(${p.x},${p.y},${p.z})`);
        }
      }
    }
  }

  if (conflictPositions.length > 0) {
    return {
      code: "OUT_OF_BOX_SUPPORT_CONFLICT",
      message: `Refusing D1 write-back: ${conflictPositions.length}+ out-of-box attached block(s) immediately outside worldBounds rely on modified boundary face(s) that become air or lose sturdiness (${conflictDetails.slice(0, 3).join(", ")}).`,
      humanLabel: "检测到选框外紧邻边界挂有按钮/火把/拉杆/告示牌/铁轨/灯笼等附着方块，本次边界改动会使其失去支撑掉落，已阻止直写",
      samplePositions: conflictPositions,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Fluid-tick preservation & Modified-chunk non-target invariant digest helpers
// ---------------------------------------------------------------------------

function getCanonicalFluidId(spec: BlockStateSpec): "minecraft:water" | "minecraft:lava" | null {
  const id = spec.blockId;
  if (
    id === "minecraft:water" ||
    id === "minecraft:bubble_column" ||
    id === "minecraft:kelp" ||
    id === "minecraft:kelp_plant" ||
    id === "minecraft:seagrass" ||
    id === "minecraft:tall_seagrass"
  ) {
    return "minecraft:water";
  }
  if (id === "minecraft:lava") return "minecraft:lava";
  if (spec.properties.waterlogged === "true") return "minecraft:water";
  return null;
}

function getTickFluidId(rawFluidName: unknown): "minecraft:water" | "minecraft:lava" | null {
  if (typeof rawFluidName !== "string") return null;
  if (rawFluidName === "minecraft:water" || rawFluidName === "minecraft:flowing_water") {
    return "minecraft:water";
  }
  if (rawFluidName === "minecraft:lava" || rawFluidName === "minecraft:flowing_lava") {
    return "minecraft:lava";
  }
  return null;
}

export interface ModifiedChunkInvariantDigest {
  readonly slotIdx: number;
  readonly cx: number;
  readonly cz: number;
  readonly blockEntitiesSha256: string;
  readonly untouchedVoxelsSha256: string;
  readonly blockEntityCount: number;
}

async function computeModifiedChunkInvariantDigest(opts: {
  readonly slotIdx: number;
  readonly cx: number;
  readonly cz: number;
  readonly root: Record<string, unknown>;
  readonly changedPosKeys: ReadonlySet<string>;
  readonly snapshot: McVersionSnapshot;
}): Promise<ModifiedChunkInvariantDigest> {
  const rawBes = Array.isArray(opts.root.block_entities) ? opts.root.block_entities : [];
  const beNbtBytes = await NBT.write(
    new NBT.NBTData({ block_entities: rawBes }, { endian: "big", compression: null, bedrockLevel: false }),
    { endian: "big", compression: null, bedrockLevel: false },
  );
  const blockEntitiesSha256 = sha256Hex(beNbtBytes);

  const sectionByY = indexChunkSectionsStrictWriter(opts.root.sections);
  const sortedYs = [...sectionByY.keys()].sort((a, b) => a - b);
  const voxHash = crypto.createHash("sha256");

  for (const sy of sortedYs) {
    const sec = sectionByY.get(sy)!;
    const decoded = validateAndDecodeSectionBlockStatesWriter(sec, opts.snapshot);
    if (decoded === null) {
      voxHash.update(`sec:${sy}:no_block_states\n`);
      continue;
    }
    voxHash.update(`sec:${sy}\n`);
    const { palette, indices } = decoded;
    const baseWx = opts.cx * 16;
    const baseWy = sy * 16;
    const baseWz = opts.cz * 16;
    for (let sly = 0; sly < 16; sly++) {
      const wy = baseWy + sly;
      const yOff = sly * 256;
      for (let slz = 0; slz < 16; slz++) {
        const wz = baseWz + slz;
        const yzOff = yOff + slz * 16;
        let rowStr = "";
        for (let slx = 0; slx < 16; slx++) {
          const wx = baseWx + slx;
          if (opts.changedPosKeys.has(posKey(wx, wy, wz))) {
            rowStr += "<CHG>|";
          } else {
            rowStr += `${palette[indices[yzOff + slx]!]!.stateStr}|`;
          }
        }
        voxHash.update(rowStr);
      }
    }
  }

  return {
    slotIdx: opts.slotIdx,
    cx: opts.cx,
    cz: opts.cz,
    blockEntitiesSha256,
    untouchedVoxelsSha256: voxHash.digest("hex"),
    blockEntityCount: rawBes.length,
  };
}

// ---------------------------------------------------------------------------
// Main Gate 2 Preparation Engine (`prepareSingleRegionWriteBack`)
// ---------------------------------------------------------------------------

export interface PrepareSingleRegionWriteBackOptions {
  readonly worldDir: string;
  readonly dimensionId?: DimensionId | string;
  readonly worldBounds: Bounds3;
  readonly baseIr: CanonicalVoxelIR;
  readonly targetIr: CanonicalVoxelIR;
  readonly baseOffset: Vec3;
  readonly snapshot?: McVersionSnapshot;
  /** Optional epoch seconds timestamp for modified chunks (defaults to current Unix seconds). */
  readonly nowEpochSeconds?: number;
  /**
   * Internal harness opt-in for synthetic dimension tests before live MC 1.21.11 per-dimension drills pass.
   * Production callers MUST leave this unset/false (enforces `VERIFIED_LIVE_WRITEBACK_DIMENSIONS`).
   */
  readonly allowUnverifiedDimensionForTest?: boolean;
}

export type PrepareSingleRegionWriteBackResult =
  | {
      readonly ok: true;
      readonly worldDir: string;
      readonly dimensionId: DimensionId;
      readonly dataVersion: number;
      readonly targetRegionFile: string;
      readonly targetMcaPath: string;
      readonly targetRegionCoord: RegionCoord;
      readonly originalMcaSha256: string;
      readonly newMcaBytes: Uint8Array;
      readonly newMcaSha256: string;
      readonly originalUntouchedSlotHashes: ReadonlyMap<number, string>;
      readonly originalUntouchedSlotTimestamps?: ReadonlyMap<number, number>;
      readonly expectedModifiedChunkInvariants?: ReadonlyMap<number, ModifiedChunkInvariantDigest>;
      readonly modifiedChunkCoords: readonly { readonly cx: number; readonly cz: number }[];
      readonly netChanges: readonly NetWorldVoxelChange[];
      readonly crossChunkLightBoundaryVoxels: number;
      readonly crossChunkLightNotice?: string;
      readonly staleModLodCaches: readonly StaleModLodCacheNotice[];
      readonly warnings: readonly string[];
    }
  | {
      readonly ok: false;
      readonly worldDir: string;
      readonly dimensionId: DimensionId;
      readonly dataVersion: number;
      readonly targetRegionFile: string | null;
      readonly targetRegionCoord: RegionCoord | null;
      readonly touchedRegionCount: number;
      readonly modifiedChunkCoords: readonly { readonly cx: number; readonly cz: number }[];
      readonly netChangedVoxels: number;
      readonly crossChunkLightBoundaryVoxels: number;
      readonly crossChunkLightNotice?: string;
      readonly staleModLodCaches: readonly StaleModLodCacheNotice[];
      readonly blockers: readonly WorldWriteBackBlocker[];
      readonly warnings: readonly string[];
    };

function buildFailureResult(params: {
  readonly worldDir: string;
  readonly dimensionId: DimensionId;
  readonly dataVersion: number;
  readonly targetRegionFile: string | null;
  readonly targetRegionCoord: RegionCoord | null;
  readonly touchedRegionCount: number;
  readonly modifiedChunkCoords: readonly { readonly cx: number; readonly cz: number }[];
  readonly netChangedVoxels: number;
  readonly staleModLodCaches: readonly StaleModLodCacheNotice[];
  readonly blockers: readonly WorldWriteBackBlocker[];
  readonly warnings: readonly string[];
}): PrepareSingleRegionWriteBackResult {
  return {
    ok: false,
    worldDir: params.worldDir,
    dimensionId: params.dimensionId,
    dataVersion: params.dataVersion,
    targetRegionFile: params.targetRegionFile,
    targetRegionCoord: params.targetRegionCoord,
    touchedRegionCount: params.touchedRegionCount,
    modifiedChunkCoords: params.modifiedChunkCoords,
    netChangedVoxels: params.netChangedVoxels,
    crossChunkLightBoundaryVoxels: 0,
    staleModLodCaches: params.staleModLodCaches,
    blockers: params.blockers,
    warnings: params.warnings,
  };
}

/**
 * Pure read-only D1 preparation: validates ALL Gate 2 safety invariants against the live world
 * and synthesizes the complete replacement `.mca` bytes in memory WITHOUT touching disk.
 */
export async function prepareSingleRegionWriteBack(
  opts: PrepareSingleRegionWriteBackOptions,
): Promise<PrepareSingleRegionWriteBackResult> {
  const resolvedWorldDir = path.resolve(opts.worldDir);
  const { dimensionId, regionDir } = resolveDimensionSubdirs(
    resolvedWorldDir,
    opts.dimensionId,
    opts.baseIr.dataVersion > 0 ? opts.baseIr.dataVersion : undefined,
  );
  const snapshot = opts.snapshot ?? loadMc12111Snapshot();
  const staleModLodCaches = detectStaleModLodCaches(resolvedWorldDir);
  const blockers: WorldWriteBackBlocker[] = [];
  const warnings: string[] = [];

  // P1-15: Reject unknown/custom dimensions in D1 write-back (keep custom dimensions read-only!)
  if (!D1_SUPPORTED_DIMENSIONS.has(dimensionId)) {
    blockers.push({
      code: "UNSUPPORTED_CUSTOM_DIMENSION_IN_D1",
      message: `Refusing D1 write-back: custom dimension "${dimensionId}" has unknown height/worldgen rules; D1 write-back supports minecraft:overworld, minecraft:the_nether, and minecraft:the_end only.`,
      humanLabel: `自定义维度 ${dimensionId} 缺少高度与环境定义，D1 直写仅支持主世界/下界/末地，请保持只读或改用蓝图导出`,
    });
    return buildFailureResult({
      worldDir: resolvedWorldDir,
      dimensionId,
      dataVersion: opts.baseIr.dataVersion,
      targetRegionFile: null,
      targetRegionCoord: null,
      touchedRegionCount: 0,
      modifiedChunkCoords: [],
      netChangedVoxels: 0,
      staleModLodCaches,
      blockers,
      warnings,
    });
  }

  // P0-4 (D-34): Execution-layer dimension gate — block new write-back in dimensions not yet live-MC verified!
  if (!VERIFIED_LIVE_WRITEBACK_DIMENSIONS.has(dimensionId) && !opts.allowUnverifiedDimensionForTest) {
    blockers.push({
      code: "DIMENSION_WRITEBACK_UNVERIFIED",
      message: `Refusing new write-back in "${dimensionId}": only [${[...VERIFIED_LIVE_WRITEBACK_DIMENSIONS].join(", ")}] has completed live Minecraft 1.21.11 server verification; use lossless blueprint export until per-dimension live verification passes.`,
      humanLabel: `维度 ${dimensionId} 尚未完成真机 1.21.11 服务端直写验收，当前新直写仅开放主世界；请改用原位蓝图导出`,
    });
    return buildFailureResult({
      worldDir: resolvedWorldDir,
      dimensionId,
      dataVersion: opts.baseIr.dataVersion,
      targetRegionFile: null,
      targetRegionCoord: null,
      touchedRegionCount: 0,
      modifiedChunkCoords: [],
      netChangedVoxels: 0,
      staleModLodCaches,
      blockers,
      warnings,
    });
  }

  // P0-01: Resolve & contain realpath on worldDir, dimensionDir, regionDir, entitiesDir, poiDir
  const preRealPaths = resolveRealWorldPathsChecked(resolvedWorldDir, dimensionId);
  if (!preRealPaths.ok) {
    blockers.push({
      code: preRealPaths.code,
      message: preRealPaths.message,
      humanLabel: preRealPaths.humanLabel,
    });
    return buildFailureResult({
      worldDir: resolvedWorldDir,
      dimensionId,
      dataVersion: opts.baseIr.dataVersion,
      targetRegionFile: null,
      targetRegionCoord: null,
      touchedRegionCount: 0,
      modifiedChunkCoords: [],
      netChangedVoxels: 0,
      staleModLodCaches,
      blockers,
      warnings,
    });
  }
  const realWorldDir = preRealPaths.realWorldDir;

  // 1. Strict DataVersion 4671 check across project IRs and level.dat
  if (
    opts.baseIr.dataVersion !== SUPPORTED_RENOVATION_DATA_VERSION ||
    opts.targetIr.dataVersion !== SUPPORTED_RENOVATION_DATA_VERSION
  ) {
    blockers.push({
      code: "PROJECT_VERSION_UNSUPPORTED_IN_D1",
      message: `D1 write-back supports Java 1.21.11 (DataVersion ${SUPPORTED_RENOVATION_DATA_VERSION}) only; got base=${opts.baseIr.dataVersion}, target=${opts.targetIr.dataVersion}.`,
      humanLabel: "D1 直写仅支持 Java 1.21.11（DataVersion 4671）同版存档",
    });
  }
  const levelCheck = await readStrictWorldLevelDatForD1(resolvedWorldDir);
  if (!levelCheck.ok) {
    blockers.push({
      code: levelCheck.code,
      message: levelCheck.message,
      humanLabel: "存档 level.dat 缺失、损坏或不是 Java 1.21.11 版本，已拒绝直写",
    });
  }

  // 2. Reject entity list divergence between baseIr & targetIr (zero entities/ writes in D1)
  const baseEntities = opts.baseIr.sidecar.entities;
  const targetEntities = opts.targetIr.sidecar.entities;
  const serializeEntityAnchors = (
    list: typeof baseEntities,
    offset: Vec3,
  ): string =>
    list
      .map(
        (e) =>
          `${e.meta.id}@${e.meta.pos.x - offset.x},${e.meta.pos.y - offset.y},${e.meta.pos.z - offset.z}:${e.meta.facing ?? ""}`,
      )
      .sort()
      .join("|");
  if (
    baseEntities.length !== targetEntities.length ||
    serializeEntityAnchors(baseEntities, { x: 0, y: 0, z: 0 }) !==
      serializeEntityAnchors(targetEntities, opts.baseOffset)
  ) {
    blockers.push({
      code: "ENTITY_MUTATION_UNSUPPORTED_IN_D1",
      message: `Target IR entities (${targetEntities.length}) differ from base IR (${baseEntities.length}); D1 never modifies entities/.`,
      humanLabel: "检测到实体列表变化，D1 不修改 entities/，请改用蓝图导出",
    });
  }

  // 2b. Never allow UNSET/SKIP presence inside baseIr or targetIr (UNSET is never safe AIR!)
  for (let i = 0; i < opts.baseIr.presence.length; i++) {
    const p = opts.baseIr.presence[i]!;
    if (p === VoxelPresence.UNSET || p === VoxelPresence.SKIP) {
      blockers.push({
        code: "BASE_IR_CONTAINS_UNSET",
        message: "Refusing D1 write-back: base IR contains UNSET/SKIP voxels.",
        humanLabel: "工程底稿包含未生成或跳过体素，拒绝直写",
      });
      break;
    }
  }
  for (let i = 0; i < opts.targetIr.presence.length; i++) {
    const p = opts.targetIr.presence[i]!;
    if (p === VoxelPresence.UNSET || p === VoxelPresence.SKIP) {
      blockers.push({
        code: "TARGET_IR_CONTAINS_UNSET",
        message: "Refusing D1 write-back: target IR contains UNSET/SKIP voxels.",
        humanLabel: "目标方案包含未生成或跳过体素，拒绝直写",
      });
      break;
    }
  }

  // 3. Compute exact net world voxel changes & reject out-of-bounds expansion
  const { changes, outOfBoundsChanges } = computeNetWorldVoxelChanges({
    baseIr: opts.baseIr,
    targetIr: opts.targetIr,
    worldBounds: opts.worldBounds,
    baseOffset: opts.baseOffset,
    snapshot,
  });

  if (outOfBoundsChanges.length > 0) {
    blockers.push({
      code: "WRITEBACK_OUTSIDE_EXTRACTED_BOUNDS",
      message: `Refusing D1 write-back: ${outOfBoundsChanges.length} expanded voxel change(s) fall outside originally extracted worldBounds [${opts.worldBounds.min.x},${opts.worldBounds.min.y},${opts.worldBounds.min.z}]..[${opts.worldBounds.max.x},${opts.worldBounds.max.y},${opts.worldBounds.max.z}].`,
      humanLabel: "翻新扩框超出了初始提取的存档窗口（框外缺少实体与区块体检基线），D1 拒绝直写，请改用蓝图导出或重新提取更大窗口",
      samplePositions: outOfBoundsChanges.slice(0, 6),
    });
  }

  if (changes.length === 0) {
    blockers.push({
      code: "NO_NET_CHANGES_TO_WRITE",
      message: "There are zero net block changes between base IR and active target IR.",
      humanLabel: "当前没有任何方块净改动，无需写回存档",
    });
  }

  // Group changes by region & chunk, and validate Y bounds + vanilla/BE/POI safe subset
  const [minDimY, maxDimY] = dimensionYLimits(dimensionId);
  const touchedRegions = new Map<string, RegionCoord>();
  const changesByChunk = new Map<string, { cx: number; cz: number; list: NetWorldVoxelChange[] }>();
  const changedPosMap = new Map<string, NetWorldVoxelChange>();
  const nonVanillaSamples: Vec3[] = [];
  const invalidStateSamples: Vec3[] = [];
  const beSamples: Vec3[] = [];
  const poiSamples: Vec3[] = [];
  const yOutSamples: Vec3[] = [];

  let minCx = Infinity;
  let maxCx = -Infinity;
  let minCy = Infinity;
  let maxCy = -Infinity;
  let minCz = Infinity;
  let maxCz = -Infinity;

  for (const ch of changes) {
    const { x, y, z } = ch.worldPos;
    changedPosMap.set(posKey(x, y, z), ch);
    if (x < minCx) minCx = x;
    if (x > maxCx) maxCx = x;
    if (y < minCy) minCy = y;
    if (y > maxCy) maxCy = y;
    if (z < minCz) minCz = z;
    if (z > maxCz) maxCz = z;

    if (y < minDimY || y > maxDimY) {
      if (yOutSamples.length < 6) yOutSamples.push(ch.worldPos);
    }

    const cx = floorDiv(x, 16);
    const cz = floorDiv(z, 16);
    const rx = floorDiv(cx, 32);
    const rz = floorDiv(cz, 32);
    const rKey = `${rx},${rz}`;
    if (!touchedRegions.has(rKey)) touchedRegions.set(rKey, { rx, rz });
    const cKey = `${cx},${cz}`;
    let bucket = changesByChunk.get(cKey);
    if (!bucket) {
      bucket = { cx, cz, list: [] };
      changesByChunk.set(cKey, bucket);
    }
    bucket.list.push(ch);

    for (const spec of [ch.expectedOldState, ch.newState]) {
      if (!spec.blockId.startsWith("minecraft:")) {
        if (nonVanillaSamples.length < 6) nonVanillaSamples.push(ch.worldPos);
      } else if (!isValidBlockState(snapshot, spec)) {
        if (invalidStateSamples.length < 6) invalidStateSamples.push(ch.worldPos);
      }
      if (isD1PoiBlockId(spec.blockId)) {
        if (poiSamples.length < 6) poiSamples.push(ch.worldPos);
      }
      if (isD1BlockEntityBlockId(spec.blockId)) {
        if (beSamples.length < 6) beSamples.push(ch.worldPos);
      }
    }
  }

  const modifiedChunkCoords = [...changesByChunk.values()]
    .map((b) => ({ cx: b.cx, cz: b.cz }))
    .sort((a, b) => a.cx - b.cx || a.cz - b.cz);

  const singleRegion = touchedRegions.size === 1 ? [...touchedRegions.values()][0]! : null;
  const targetRegionFile = singleRegion ? `r.${singleRegion.rx}.${singleRegion.rz}.mca` : null;

  if (yOutSamples.length > 0) {
    blockers.push({
      code: "Y_OUT_OF_DIMENSION_RANGE",
      message: `Modified voxel Y falls outside ${dimensionId} build height [${minDimY}..${maxDimY}].`,
      humanLabel: `改动高度超出了当前维度合法范围 [${minDimY}..${maxDimY}]`,
      samplePositions: yOutSamples,
    });
  }
  if (touchedRegions.size > 1) {
    const names = [...touchedRegions.values()]
      .sort((a, b) => a.rx - b.rx || a.rz - b.rz)
      .map((r) => `r.${r.rx}.${r.rz}.mca`);
    blockers.push({
      code: "MULTI_REGION_WRITEBACK_UNSUPPORTED_IN_D1",
      message: `Refusing D1 write-back: net changes span ${touchedRegions.size} region files (${names.join(", ")}). D1 allows single-.mca atomic replacement only.`,
      humanLabel: `本次净改动跨越了 ${touchedRegions.size} 个区域文件（${names.join("、")}），D1 为避免跨文件半提交仅放行单 .mca 直写，请拆分区域或改用蓝图导出`,
    });
  }
  if (nonVanillaSamples.length > 0) {
    blockers.push({
      code: "NON_VANILLA_BLOCK_UNSUPPORTED_IN_D1",
      message: "Refusing D1 write-back: modified voxel old/new state includes non-minecraft: mod block(s).",
      humanLabel: "改动涉及 Mod 自定义方块，D1 仅允许纯原版 1.21.11 方块直写，请改用蓝图导出",
      samplePositions: nonVanillaSamples,
    });
  }
  if (invalidStateSamples.length > 0) {
    blockers.push({
      code: "INVALID_BLOCK_STATE_FOR_1_21_11",
      message: "Refusing D1 write-back: modified voxel contains block state outside 1.21.11 whitelist.",
      humanLabel: "改动包含不符合 1.21.11 白名单的非法方块状态",
      samplePositions: invalidStateSamples,
    });
  }
  if (poiSamples.length > 0) {
    blockers.push({
      code: "POI_MUTATION_UNSUPPORTED_IN_D1",
      message: "Refusing D1 write-back: modified voxel old/new block is a Minecraft 1.21.11 POI-tracked block (bed/workstation/cauldron/bell/hive/portal/lodestone/lightning_rod). D1 never mutates poi/.",
      humanLabel: "改动涉及村民床/工作台/炼药锅/钟/蜂箱/传送门/磁石/避雷针等 POI 方块，D1 严禁修改 poi/，请改用蓝图导出",
      samplePositions: poiSamples,
    });
  }
  if (beSamples.length > 0) {
    blockers.push({
      code: "BLOCK_ENTITY_MUTATION_UNSUPPORTED_IN_D1",
      message: "Refusing D1 write-back: modified voxel old/new block is a BlockEntity block (chest/copper_chest/shelf/sign/banner/head/bed/crafter/campfire/etc.).",
      humanLabel: "改动涉及箱子/铜箱/置物架/告示牌/旗帜/头颅/营火等带 NBT 数据的方块实体，D1 仅允许纯方块状态直写，请改用蓝图导出",
      samplePositions: beSamples,
    });
  }

  // Stop early if structural/version/region blockers already occurred
  if (blockers.length > 0 || !singleRegion || !targetRegionFile) {
    return buildFailureResult({
      worldDir: resolvedWorldDir,
      dimensionId,
      dataVersion: levelCheck.ok ? levelCheck.dataVersion : opts.baseIr.dataVersion,
      targetRegionFile,
      targetRegionCoord: singleRegion,
      touchedRegionCount: touchedRegions.size,
      modifiedChunkCoords,
      netChangedVoxels: changes.length,
      staleModLodCaches,
      blockers,
      warnings,
    });
  }

  // 4. Target `.mca` realpath/junction/hardlink containment & Windows MAX_PATH (260) sibling check
  const targetMcaPath = path.join(regionDir, targetRegionFile);
  const fullRealPaths = resolveRealWorldPathsChecked(resolvedWorldDir, dimensionId, targetRegionFile);
  let realTargetMcaPath = targetMcaPath;
  if (!fullRealPaths.ok) {
    blockers.push({
      code: fullRealPaths.code,
      message: fullRealPaths.message,
      humanLabel: fullRealPaths.humanLabel,
    });
  } else if (fullRealPaths.realTargetMcaPath) {
    realTargetMcaPath = fullRealPaths.realTargetMcaPath;
  }

  const worstSiblingPathLen =
    Math.max(targetMcaPath.length, realTargetMcaPath.length) + WINDOWS_LONGEST_SIBLING_SUFFIX_CHARS;
  if (process.platform === "win32" && worstSiblingPathLen >= WINDOWS_MAX_PATH_CHARS) {
    blockers.push({
      code: "WINDOWS_PATH_TOO_LONG",
      message: `Longest generated sibling atomic-swap path (${worstSiblingPathLen} chars = base ${Math.max(targetMcaPath.length, realTargetMcaPath.length)} + ${WINDOWS_LONGEST_SIBLING_SUFFIX_CHARS} suffix) reaches/exceeds Windows MAX_PATH (${WINDOWS_MAX_PATH_CHARS}).`,
      humanLabel: "目标存档路径叠加原子替换临时后缀后超出 Windows 260 字符路径上限，请将存档移至更短路径后再直写",
    });
  }

  // Check single-player position in level.dat using exact player AABB (0.60w x 1.80h) + supporting floor
  const inlineChunkEntities: Record<string, unknown>[] = [];
  if (levelCheck.ok && (levelCheck.playerDimension ?? "minecraft:overworld") === dimensionId) {
    if (levelCheck.playerPos) {
      const pp = levelCheck.playerPos;
      const playerCells = collectAabbProtectedCells(pp.x, pp.y, pp.z, 0.60, 1.80);
      const hit = playerCells.find((c) => changedPosMap.has(posKey(c.x, c.y, c.z)));
      if (hit) {
        blockers.push({
          code: "LIVE_PLAYER_POSITION_CONFLICT",
          message: `Refusing D1 write-back: modified voxel (${hit.x},${hit.y},${hit.z}) overlaps logged-out single-player AABB at (${pp.x},${pp.y},${pp.z}) in ${dimensionId}.`,
          humanLabel: "改动位置与你上次下线站立的碰撞箱或脚下支撑格重合（有卡进方块/掉空风险），请进游戏挪开几步再写回",
          samplePositions: [hit],
        });
      }
    }
    if (levelCheck.playerRootVehicle) {
      inlineChunkEntities.push(levelCheck.playerRootVehicle);
    }
  }

  if (blockers.length > 0 || !fullRealPaths.ok) {
    return buildFailureResult({
      worldDir: resolvedWorldDir,
      dimensionId,
      dataVersion: levelCheck.ok ? levelCheck.dataVersion : opts.baseIr.dataVersion,
      targetRegionFile,
      targetRegionCoord: singleRegion,
      touchedRegionCount: 1,
      modifiedChunkCoords,
      netChangedVoxels: changes.length,
      staleModLodCaches,
      blockers,
      warnings,
    });
  }

  // 5. Read target `.mca` & audit full 1024-slot layout (incl. strict 4KB alignment)
  const origBuf = fs.readFileSync(realTargetMcaPath);
  const originalMcaSha256 = sha256Hex(origBuf);
  const layoutAudit = auditMcaRegionBufferLayout(origBuf);
  if (!layoutAudit.ok || !layoutAudit.is4KbAligned) {
    blockers.push({
      code: layoutAudit.ok ? "CORRUPT_MCA_UNALIGNED_TRAILING_BYTES" : layoutAudit.code,
      message: layoutAudit.ok
        ? `Region file length ${origBuf.length}B is not 4096-byte aligned.`
        : layoutAudit.message,
      humanLabel: "目标区域文件扇区结构异常、尾部未对齐或已损坏，已中止直写",
    });
    return buildFailureResult({
      worldDir: resolvedWorldDir,
      dimensionId,
      dataVersion: SUPPORTED_RENOVATION_DATA_VERSION,
      targetRegionFile,
      targetRegionCoord: singleRegion,
      touchedRegionCount: 1,
      modifiedChunkCoords,
      netChangedVoxels: changes.length,
      staleModLodCaches,
      blockers,
      warnings,
    });
  }

  // 6. Scan live `poi/` conflicts on modified chunks
  const poiBlocker = await scanLivePoiConflicts({
    realWorldDir,
    poiDir: fullRealPaths.realPoiDir,
    modifiedChunkCoords,
    changedPosMap,
  });
  if (poiBlocker) blockers.push(poiBlocker);

  // 6b. Window-wide (`worldBounds`) optimistic drift, mixed-era DataVersion & exact size check against `baseIr`!
  const windowNeighborDriftSamples: Vec3[] = [];
  try {
    const liveWindowExt = await extractWorldWindowToIr(realWorldDir, opts.worldBounds, {
      dimensionId,
      snapshot,
      includeEntities: false,
    });
    if (
      liveWindowExt.incompleteChunkCount > 0 ||
      liveWindowExt.missingChunkSlotCount > 0 ||
      liveWindowExt.corruptChunkCount > 0
    ) {
      blockers.push({
        code: "LIVE_WORLD_WINDOW_INCOMPLETE",
        message: `Live world window contains incomplete/missing/corrupt chunks (${liveWindowExt.incompleteChunkCount}/${liveWindowExt.missingChunkSlotCount}/${liveWindowExt.corruptChunkCount}).`,
        humanLabel: "目标建筑窗口内存在未完整生成或损坏区块，已中止直写",
      });
    } else if (
      (liveWindowExt.mixedDataVersions &&
        liveWindowExt.mixedDataVersions.some((v) => v !== SUPPORTED_RENOVATION_DATA_VERSION)) ||
      liveWindowExt.ir.dataVersion !== SUPPORTED_RENOVATION_DATA_VERSION
    ) {
      const vers = liveWindowExt.mixedDataVersions ?? [liveWindowExt.ir.dataVersion];
      blockers.push({
        code: "MIXED_ERA_CHUNKS_IN_WINDOW",
        message: `Refusing D1 write-back: window overlaps chunk(s) with non-${SUPPORTED_RENOVATION_DATA_VERSION} DataVersion (${vers.join(", ")}). Load and save the area in Java 1.21.11 first.`,
        humanLabel: `目标建筑窗口内包含非 Java 1.21.11（4671）版本的混合年代区块（检测到 ${vers.join("、")}），已中止直写`,
      });
    } else if (
      liveWindowExt.ir.size.x !== opts.baseIr.size.x ||
      liveWindowExt.ir.size.y !== opts.baseIr.size.y ||
      liveWindowExt.ir.size.z !== opts.baseIr.size.z
    ) {
      blockers.push({
        code: "WORLD_BOUNDS_BASE_IR_SIZE_MISMATCH",
        message: `Refusing D1 write-back: worldBounds dimensions (${liveWindowExt.ir.size.x}x${liveWindowExt.ir.size.y}x${liveWindowExt.ir.size.z}) do not match baseIr.size (${opts.baseIr.size.x}x${opts.baseIr.size.y}x${opts.baseIr.size.z}).`,
        humanLabel: "存档窗口尺寸与工程底稿尺寸不一致，无法安全核验邻格漂移，已中止直写",
      });
    } else {
      const airCanon = canonicalizeBlockStateWithDefaults(snapshot, makeBlockState("minecraft:air"));
      const basePalCanon = opts.baseIr.palette.map((s) => canonicalizeBlockStateWithDefaults(snapshot, s));
      const livePalCanon = liveWindowExt.ir.palette.map((s) => canonicalizeBlockStateWithDefaults(snapshot, s));
      const sx = opts.baseIr.size.x;
      const sy = opts.baseIr.size.y;
      const sz = opts.baseIr.size.z;
      for (let ly = 0; ly < sy && windowNeighborDriftSamples.length < 6; ly++) {
        for (let lz = 0; lz < sz && windowNeighborDriftSamples.length < 6; lz++) {
          const rowBase = (ly * sz + lz) * sx;
          for (let lx = 0; lx < sx && windowNeighborDriftSamples.length < 6; lx++) {
            const idx = rowBase + lx;
            const wx = opts.worldBounds.min.x + lx;
            const wy = opts.worldBounds.min.y + ly;
            const wz = opts.worldBounds.min.z + lz;
            if (changedPosMap.has(posKey(wx, wy, wz))) continue; // Modified coords checked in chunk CAS below
            const bSpec =
              opts.baseIr.presence[idx] === VoxelPresence.BLOCK
                ? basePalCanon[opts.baseIr.paletteIndices[idx]!]!
                : basePalCanon[opts.baseIr.paletteIndices[idx]!] ?? airCanon;
            const lSpec =
              liveWindowExt.ir.presence[idx] === VoxelPresence.BLOCK
                ? livePalCanon[liveWindowExt.ir.paletteIndices[idx]!]!
                : livePalCanon[liveWindowExt.ir.paletteIndices[idx]!] ?? airCanon;
            if (bSpec.stateStr !== lSpec.stateStr) {
              windowNeighborDriftSamples.push({ x: wx, y: wy, z: wz });
            }
          }
        }
      }
    }
  } catch (err) {
    blockers.push({
      code: "LIVE_WORLD_WINDOW_READ_FAILED",
      message: `Failed to verify live world window baseline: ${err instanceof Error ? err.message : String(err)}`,
      humanLabel: "无法读取目标建筑窗口实景进行防覆盖校验，已中止直写",
    });
  }

  // 7. Process each modified chunk: verify Status/DataVersion/coords/BEs/sections/CAS, patch sections, re-encode
  const modifiedSlots = new Map<number, { compressedChunkRecord: Uint8Array; sectorCount: number }>();
  const expectedModifiedChunkInvariants = new Map<number, ModifiedChunkInvariantDigest>();
  const changedPosKeys = new Set<string>(changedPosMap.keys());
  let crossChunkLightBoundaryVoxels = 0;
  const driftSamples: Vec3[] = [];
  const liveBeConflictSamples: Vec3[] = [];

  for (const { cx, cz } of modifiedChunkCoords) {
    const chunkBucket = changesByChunk.get(`${cx},${cz}`)!;
    const lx = floorMod(cx, 32);
    const lz = floorMod(cz, 32);
    const slotIdx = lx + lz * 32;
    const slot = layoutAudit.slots.get(slotIdx);
    if (!slot) {
      blockers.push({
        code: "TARGET_CHUNK_MISSING",
        message: `Modified chunk (${cx},${cz}) is missing from ${targetRegionFile}.`,
        humanLabel: `目标区块 (${cx},${cz}) 未生成，拒绝直写`,
      });
      continue;
    }
    if (slot.isExternalMcc) {
      blockers.push({
        code: "TARGET_CHUNK_EXTERNAL_MCC",
        message: `Modified chunk (${cx},${cz}) uses external .mcc storage; D1 only writes in-file .mca chunks.`,
        humanLabel: `目标区块 (${cx},${cz}) 使用外置 .mcc 文件存储，D1 不支持写回`,
      });
      continue;
    }

    const decoded = await decodeSlotChunkNbt(slot);
    if (!decoded.ok) {
      blockers.push({
        code: "TARGET_CHUNK_CORRUPT",
        message: `Modified chunk (${cx},${cz}) failed to decode: ${decoded.reason}`,
        humanLabel: `目标区块 (${cx},${cz}) 解码失败，已中止直写`,
      });
      continue;
    }

    const root = decoded.parsed.data as Record<string, unknown>;
    const chunkDv = toNum(root.DataVersion, 0);
    if (chunkDv !== SUPPORTED_RENOVATION_DATA_VERSION) {
      blockers.push({
        code: "CHUNK_VERSION_MISMATCH",
        message: `Modified chunk (${cx},${cz}) has DataVersion=${chunkDv}, expected ${SUPPORTED_RENOVATION_DATA_VERSION}.`,
        humanLabel: `目标区块 (${cx},${cz}) 数据版本为 ${chunkDv}（非 1.21.11 的 4671），拒绝直写`,
      });
      continue;
    }
    const status = typeof root.Status === "string" ? root.Status : "unknown";
    if (status !== "minecraft:full" && status !== "full") {
      blockers.push({
        code: "CHUNK_STATUS_NOT_FULL",
        message: `Modified chunk (${cx},${cz}) has Status="${status}" (expected "minecraft:full").`,
        humanLabel: `目标区块 (${cx},${cz}) 尚未完全生成（状态 ${status}），拒绝直写`,
      });
      continue;
    }
    const xPos = toNum(root.xPos, NaN);
    const zPos = toNum(root.zPos, NaN);
    if (xPos !== cx || zPos !== cz) {
      blockers.push({
        code: "CHUNK_COORD_HEADER_MISMATCH",
        message: `Modified chunk slot (${cx},${cz}) has mismatched NBT xPos=${xPos}, zPos=${zPos}.`,
        humanLabel: `目标区块 (${cx},${cz}) 坐标头与槽位不一致，拒绝直写`,
      });
      continue;
    }
    if (root.below_zero_retrogen !== undefined) {
      blockers.push({
        code: "CHUNK_BELOW_ZERO_RETROGEN_UNSUPPORTED",
        message: `Modified chunk (${cx},${cz}) contains legacy below_zero_retrogen metadata; refusing D1 write-back.`,
        humanLabel: `目标区块 (${cx},${cz}) 含有旧版地下补生成元数据，拒绝直写`,
      });
      continue;
    }
    if (root.UpgradeData && typeof root.UpgradeData === "object" && Object.keys(root.UpgradeData as Record<string, unknown>).length > 0) {
      blockers.push({
        code: "CHUNK_UPGRADE_DATA_UNSUPPORTED",
        message: `Modified chunk (${cx},${cz}) contains non-empty UpgradeData; load and save in Minecraft 1.21.11 first.`,
        humanLabel: `目标区块 (${cx},${cz}) 含有未结算的 UpgradeData，请先在 1.21.11 进档保存一次`,
      });
      continue;
    }

    // Validate & collect any legacy inline chunk Entities (reject malformed Entities instead of skipping!)
    if (root.Entities !== undefined) {
      if (!Array.isArray(root.Entities)) {
        blockers.push({
          code: "LIVE_ENTITIES_MALFORMED",
          message: `Modified chunk (${cx},${cz}) has malformed inline Entities field (expected array).`,
          humanLabel: `目标区块 (${cx},${cz}) 内嵌 Entities 结构畸形，已中止直写`,
        });
        continue;
      }
      let malformedInline = false;
      for (const e of root.Entities) {
        if (!isPlainRecord(e)) {
          malformedInline = true;
          break;
        }
        inlineChunkEntities.push(e);
      }
      if (malformedInline) {
        blockers.push({
          code: "LIVE_ENTITIES_MALFORMED",
          message: `Modified chunk (${cx},${cz}) contains non-compound entry in inline Entities.`,
          humanLabel: `目标区块 (${cx},${cz}) 内嵌 Entities 含畸形项，已中止直写`,
        });
        continue;
      }
    }

    // Strictly validate live block_entities (reject malformed entries / non-int x,y,z instead of skipping!)
    if (root.block_entities !== undefined && !Array.isArray(root.block_entities)) {
      blockers.push({
        code: "LIVE_BLOCK_ENTITIES_MALFORMED",
        message: `Modified chunk (${cx},${cz}) has malformed block_entities field (expected array).`,
        humanLabel: `目标区块 (${cx},${cz}) 方块实体列表结构畸形，已中止直写`,
      });
      continue;
    }
    const rawBes = Array.isArray(root.block_entities) ? root.block_entities : [];
    let malformedBe = false;
    for (const be of rawBes) {
      if (
        !isPlainRecord(be) ||
        !isStrictNbtInt(be.x) ||
        !isStrictNbtInt(be.y) ||
        !isStrictNbtInt(be.z)
      ) {
        malformedBe = true;
        break;
      }
      const bx = toNum(be.x);
      const by = toNum(be.y);
      const bz = toNum(be.z);
      if (changedPosMap.has(posKey(bx, by, bz))) {
        if (liveBeConflictSamples.length < 6) {
          liveBeConflictSamples.push({ x: bx, y: by, z: bz });
        }
      }
    }
    if (malformedBe) {
      blockers.push({
        code: "LIVE_BLOCK_ENTITIES_MALFORMED",
        message: `Modified chunk (${cx},${cz}) contains malformed block_entities entry (non-compound or non-integer x/y/z).`,
        humanLabel: `目标区块 (${cx},${cz}) 方块实体坐标或结构畸形，已中止直写以防损坏容器数据`,
      });
      continue;
    }

    // Strictly index sections (rejects missing sections, non-object section, non-int Y, duplicate section Y!)
    if (!Array.isArray(root.sections)) {
      blockers.push({
        code: "CHUNK_SECTIONS_MISSING",
        message: `Modified chunk (${cx},${cz}) has no sections list.`,
        humanLabel: `目标区块 (${cx},${cz}) 缺少 sections 列表`,
      });
      continue;
    }
    const rawSections = root.sections as Record<string, unknown>[];
    let sectionByY: Map<number, Record<string, unknown>>;
    const preDecodedSections = new Map<
      number,
      { readonly palette: BlockStateSpec[]; readonly indices: Uint16Array } | null
    >();
    try {
      sectionByY = indexChunkSectionsStrictWriter(rawSections);
      // Strictly validate EVERY section in this modified chunk so corrupt block_states are NEVER silently wiped to air!
      for (const [secY, sec] of sectionByY.entries()) {
        preDecodedSections.set(secY, validateAndDecodeSectionBlockStatesWriter(sec, snapshot));
      }
    } catch (err) {
      blockers.push({
        code: "CORRUPT_SECTION_BLOCK_STATES",
        message: `Corrupt sections/block_states in chunk (${cx},${cz}): ${err instanceof Error ? err.message : String(err)}`,
        humanLabel: `目标区块 (${cx},${cz}) 分段结构或方块调色板数据损坏，已中止直写以免覆盖残存数据`,
      });
      continue;
    }

    // Record pre-edit non-target block_entities + untouched voxels digest for dual-layer verification!
    expectedModifiedChunkInvariants.set(
      slotIdx,
      await computeModifiedChunkInvariantDigest({
        slotIdx,
        cx,
        cz,
        root,
        changedPosKeys,
        snapshot,
      }),
    );

    const changesBySy = new Map<number, NetWorldVoxelChange[]>();
    for (const ch of chunkBucket.list) {
      const sy = floorDiv(ch.worldPos.y, 16);
      let sList = changesBySy.get(sy);
      if (!sList) {
        sList = [];
        changesBySy.set(sy, sList);
      }
      sList.push(ch);
    }

    let chunkFailed = false;
    for (const [sy, secChanges] of changesBySy.entries()) {
      const sec = sectionByY.get(sy);
      if (!sec || !sec.biomes || typeof sec.biomes !== "object") {
        blockers.push({
          code: "MISSING_TARGET_SECTION",
          message: `Modified chunk (${cx},${cz}) is missing valid section Y=${sy} (with biomes).`,
          humanLabel: `目标区块 (${cx},${cz}) 缺少合法分段 Y=${sy}，拒绝凭空捏造群系`,
        });
        chunkFailed = true;
        break;
      }

      const decodedSec = preDecodedSections.get(sy) ?? null;
      let secPalette: BlockStateSpec[];
      let secIndices: Uint16Array;
      if (decodedSec === null) {
        // Strictly valid section with `block_states === undefined` (never corrupt empty palette!)
        secPalette = [canonicalizeBlockStateWithDefaults(snapshot, makeBlockState("minecraft:air"))];
        secIndices = new Uint16Array(4096);
      } else {
        secPalette = decodedSec.palette;
        secIndices = decodedSec.indices;
      }

      // Strict per-voxel optimistic CAS against live chunk block state!
      const nextPalette: BlockStateSpec[] = [...secPalette];
      const nextPaletteMap = new Map<string, number>();
      for (let i = 0; i < nextPalette.length; i++) {
        if (!nextPaletteMap.has(nextPalette[i]!.stateStr)) {
          nextPaletteMap.set(nextPalette[i]!.stateStr, i);
        }
      }
      const internSec = (spec: BlockStateSpec): number => {
        const canon = canonicalizeBlockStateWithDefaults(snapshot, spec);
        const existing = nextPaletteMap.get(canon.stateStr);
        if (existing !== undefined) return existing;
        const idx = nextPalette.length;
        nextPalette.push(canon);
        nextPaletteMap.set(canon.stateStr, idx);
        return idx;
      };

      for (const ch of secChanges) {
        const slx = floorMod(ch.worldPos.x, 16);
        const sly = floorMod(ch.worldPos.y, 16);
        const slz = floorMod(ch.worldPos.z, 16);
        const secIdx = sly * 256 + slz * 16 + slx;
        const liveSpec = secPalette[secIndices[secIdx]!]!;
        if (liveSpec.stateStr !== ch.expectedOldState.stateStr) {
          if (driftSamples.length < 6) driftSamples.push(ch.worldPos);
          continue;
        }
        secIndices[secIdx] = internSec(ch.newState);

        // Track cross-chunk light boundary impact (optical change able to cross into adjacent chunk)
        const edgeDist = Math.min(slx, 15 - slx, slz, 15 - slz);
        const oldPhys = getBlockPhysics(snapshot, ch.expectedOldState);
        const newPhys = getBlockPhysics(snapshot, ch.newState);
        if (
          (oldPhys.lightEmission !== newPhys.lightEmission &&
            Math.max(oldPhys.lightEmission, newPhys.lightEmission) > edgeDist) ||
          (oldPhys.lightBlock !== newPhys.lightBlock && edgeDist <= 14)
        ) {
          crossChunkLightBoundaryVoxels++;
        }
      }

      if (driftSamples.length > 0) {
        chunkFailed = true;
        break;
      }

      // Compact/deduplicate section palette to only actually referenced states
      const usedOldToNew = new Map<number, number>();
      const compactPalette: BlockStateSpec[] = [];
      for (let i = 0; i < 4096; i++) {
        const oldIdx = secIndices[i]!;
        let newIdx = usedOldToNew.get(oldIdx);
        if (newIdx === undefined) {
          const spec = nextPalette[oldIdx]!;
          // Deduplicate identical stateStr entries too
          const existingIdx = compactPalette.findIndex((p) => p.stateStr === spec.stateStr);
          if (existingIdx >= 0) {
            newIdx = existingIdx;
          } else {
            newIdx = compactPalette.length;
            compactPalette.push(spec);
          }
          usedOldToNew.set(oldIdx, newIdx);
        }
        secIndices[i] = newIdx;
      }

      const encodedPalette = compactPalette.map((s) => encodeSectionPaletteEntry(s, snapshot));
      if (encodedPalette.length === 1) {
        sec.block_states = { palette: encodedPalette };
      } else {
        sec.block_states = {
          palette: encodedPalette,
          data: packSectionBlockStates(secIndices, encodedPalette.length),
        };
      }
    }

    if (chunkFailed) continue;

    // Cleanly invalidate Heightmaps & chunk lighting so MC 1.21.11 recomputes them deterministically on load.
    // Keep light-only boundary sections (e.g. Y=-5, Y=20 without block_states) intact, stripping only BlockLight/SkyLight!
    delete root.Heightmaps;
    root.isLightOn = new NBT.Int8(0);
    for (const sec of rawSections) {
      if (sec && typeof sec === "object") {
        delete sec.BlockLight;
        delete sec.SkyLight;
      }
    }

    // Surgically drop scheduled block_ticks on modified coordinates, and preserve fluid_ticks
    // when the modified coordinate retains the exact same fluid (e.g. rotating waterlogged=true stairs!)
    const pruneBlockTicks = (list: unknown): void => {
      if (!Array.isArray(list)) return;
      for (let i = list.length - 1; i >= 0; i--) {
        const item = list[i];
        if (!isPlainRecord(item)) continue;
        if (!isStrictNbtInt(item.x) || !isStrictNbtInt(item.y) || !isStrictNbtInt(item.z)) continue;
        const tx = toNum(item.x);
        const ty = toNum(item.y);
        const tz = toNum(item.z);
        if (changedPosMap.has(posKey(tx, ty, tz))) {
          list.splice(i, 1);
        }
      }
    };
    const pruneFluidTicks = (list: unknown): void => {
      if (!Array.isArray(list)) return;
      for (let i = list.length - 1; i >= 0; i--) {
        const item = list[i];
        if (!isPlainRecord(item)) continue;
        if (!isStrictNbtInt(item.x) || !isStrictNbtInt(item.y) || !isStrictNbtInt(item.z)) continue;
        const tx = toNum(item.x);
        const ty = toNum(item.y);
        const tz = toNum(item.z);
        const ch = changedPosMap.get(posKey(tx, ty, tz));
        if (!ch) continue;
        const oldFluid = getCanonicalFluidId(ch.expectedOldState);
        const newFluid = getCanonicalFluidId(ch.newState);
        const tickFluid = getTickFluidId(item.i);
        // Keep fluid_tick when old & new state carry the exact same fluid (matching tick fluid if named)
        if (oldFluid !== null && oldFluid === newFluid && (tickFluid === null || tickFluid === newFluid)) {
          continue;
        }
        list.splice(i, 1);
      }
    };
    pruneBlockTicks(root.block_ticks);
    pruneFluidTicks(root.fluid_ticks);

    // Re-encode modified chunk NBT -> zlib (compType=2) -> 4KB-aligned record
    const reencodedNbt = await NBT.write(decoded.parsed, {
      endian: "big",
      compression: null,
      bedrockLevel: false,
    });
    const compressed = deflateSync(Buffer.from(reencodedNbt));
    const payloadLen = compressed.byteLength + 1; // +1 for compressionType byte
    const totalRecordBytes = 4 + payloadLen;
    const sectorCount = Math.ceil(totalRecordBytes / MCA_SECTOR_BYTES);
    if (sectorCount > MCA_MAX_SECTORS_PER_CHUNK) {
      blockers.push({
        code: "CHUNK_EXCEEDS_255_SECTORS",
        message: `Modified chunk (${cx},${cz}) compressed to ${sectorCount} sectors (> ${MCA_MAX_SECTORS_PER_CHUNK}); refusing to emit external .mcc file in D1.`,
        humanLabel: `目标区块 (${cx},${cz}) 压缩后超过 1 MiB（255 扇区），需拆分外置 .mcc，D1 拒绝直写`,
      });
      continue;
    }

    const paddedRecord = Buffer.alloc(sectorCount * MCA_SECTOR_BYTES);
    paddedRecord.writeUInt32BE(payloadLen, 0);
    paddedRecord[4] = 2; // Zlib
    compressed.copy(paddedRecord, 5);
    modifiedSlots.set(slotIdx, {
      compressedChunkRecord: paddedRecord,
      sectorCount,
    });
  }

  if (liveBeConflictSamples.length > 0) {
    blockers.push({
      code: "LIVE_BLOCK_ENTITY_CONFLICT",
      message: `Refusing D1 write-back: ${liveBeConflictSamples.length}+ modified coordinate(s) hold live block_entities in ${targetRegionFile}.`,
      humanLabel: "目标存档对应坐标存在实景方块实体（容器/告示牌/传感器等），已中止直写",
      samplePositions: liveBeConflictSamples,
    });
  }

  if (driftSamples.length > 0 || windowNeighborDriftSamples.length > 0) {
    const combinedSamples = [...driftSamples, ...windowNeighborDriftSamples].slice(0, 6);
    const neighborOnly = driftSamples.length === 0 && windowNeighborDriftSamples.length > 0;
    blockers.push({
      code: "LIVE_WORLD_DRIFT_DETECTED",
      message: neighborOnly
        ? `Refusing D1 write-back: live world changed inside extracted building window (${windowNeighborDriftSamples.length}+ untouched/neighbor coordinate(s), sample: ${combinedSamples.slice(0, 3).map((p) => `(${p.x},${p.y},${p.z})`).join(", ")}). Run reconcile_live / accept-live first so newly placed buttons/torches/blocks inside this build are never broken.`
        : `Refusing D1 write-back: live ${targetRegionFile} no longer matches project base IR at ${driftSamples.length}+ modified coordinate(s) (sample: ${combinedSamples.slice(0, 3).map((p) => `(${p.x},${p.y},${p.z})`).join(", ")}). Run reconcile_live / accept-live first so player hand edits are never overwritten.`,
      humanLabel: neighborOnly
        ? "检测到选定建筑窗口内（含紧邻墙/门的位置）有你在游戏里的新改动，为防把你新放的按钮/火把/方块拆悬空已暂停直写；请先同步实景（reconcile_live）"
        : "检测到目标存档现场已被修改（与工程底稿不一致），为防覆盖你的游戏内手改已中止直写；请先同步实景（reconcile_live）",
      samplePositions: combinedSamples,
    });
  }

  // 8. Scan live `entities/` + inline chunk entities around changedBounds
  const changedBounds: Bounds3 = {
    min: { x: minCx, y: minCy, z: minCz },
    max: { x: maxCx, y: maxCy, z: maxCz },
  };
  const entityBlocker = await scanLiveEntitiesConflicts({
    realWorldDir,
    entitiesDir: fullRealPaths.realEntitiesDir,
    changedBounds,
    changedPosMap,
    inlineChunkEntities,
  });
  if (entityBlocker) blockers.push(entityBlocker);

  // 8b. P0-08 Out-of-box immediate 1-block shell neighbor support verification
  const outOfBoxSupportBlocker = await scanOutOfBoxSupportConflicts({
    realWorldDir,
    realRegionDir: fullRealPaths.realRegionDir,
    worldBounds: opts.worldBounds,
    targetRegionCoord: singleRegion,
    targetRegionLayout: layoutAudit,
    changes,
    snapshot,
    minDimY,
    maxDimY,
  });
  if (outOfBoxSupportBlocker) blockers.push(outOfBoxSupportBlocker);

  if (blockers.length > 0) {
    return buildFailureResult({
      worldDir: resolvedWorldDir,
      dimensionId,
      dataVersion: SUPPORTED_RENOVATION_DATA_VERSION,
      targetRegionFile,
      targetRegionCoord: singleRegion,
      touchedRegionCount: 1,
      modifiedChunkCoords,
      netChangedVoxels: changes.length,
      staleModLodCaches,
      blockers,
      warnings,
    });
  }

  // 9. Repack the entire `.mca` cleanly: untouched slots copied verbatim (including `.mcc`),
  //    modified slots written with updated timestamps, exact 4KB total alignment!
  const nowSec =
    opts.nowEpochSeconds !== undefined && Number.isFinite(opts.nowEpochSeconds)
      ? Math.max(0, Math.trunc(opts.nowEpochSeconds)) >>> 0
      : Math.floor(Date.now() / 1000) >>> 0;

  let totalSectors = 2; // 8192B header = 2 sectors
  const orderedSlots = [...layoutAudit.slots.keys()].sort((a, b) => a - b);
  const originalUntouchedSlotHashes = new Map<number, string>();
  const originalUntouchedSlotTimestamps = new Map<number, number>();

  for (const slotIdx of orderedSlots) {
    const mod = modifiedSlots.get(slotIdx);
    if (mod) {
      totalSectors += mod.sectorCount;
    } else {
      const origSlot = layoutAudit.slots.get(slotIdx)!;
      totalSectors += origSlot.sectorCount;
      originalUntouchedSlotHashes.set(slotIdx, origSlot.payloadSha256);
      originalUntouchedSlotTimestamps.set(slotIdx, origSlot.timestamp);
    }
  }

  const outBuf = Buffer.alloc(totalSectors * MCA_SECTOR_BYTES);
  let nextSector = 2;

  for (const slotIdx of orderedSlots) {
    const mod = modifiedSlots.get(slotIdx);
    if (mod) {
      const byteOffset = nextSector * MCA_SECTOR_BYTES;
      Buffer.from(mod.compressedChunkRecord).copy(outBuf, byteOffset);
      const locVal = ((nextSector << 8) | (mod.sectorCount & 0xff)) >>> 0;
      outBuf.writeUInt32BE(locVal, slotIdx * 4);
      outBuf.writeUInt32BE(nowSec, MCA_SECTOR_BYTES + slotIdx * 4);
      nextSector += mod.sectorCount;
    } else {
      const origSlot = layoutAudit.slots.get(slotIdx)!;
      const byteOffset = nextSector * MCA_SECTOR_BYTES;
      Buffer.from(origSlot.rawSectorBytes).copy(outBuf, byteOffset);
      const locVal = ((nextSector << 8) | (origSlot.sectorCount & 0xff)) >>> 0;
      outBuf.writeUInt32BE(locVal, slotIdx * 4);
      outBuf.writeUInt32BE(origSlot.timestamp >>> 0, MCA_SECTOR_BYTES + slotIdx * 4);
      nextSector += origSlot.sectorCount;
    }
  }

  const crossChunkLightNotice =
    crossChunkLightBoundaryVoxels > 0
      ? `本次有 ${crossChunkLightBoundaryVoxels} 处发光/遮光方块改动靠近区块边界；已清除改动区块光照缓存让 1.21.11 进档重算，若邻接未改区块偶现边界光影微差，进游戏走近重刷或在游戏内优化世界即可恢复。`
      : undefined;

  return {
    ok: true,
    worldDir: resolvedWorldDir,
    dimensionId,
    dataVersion: SUPPORTED_RENOVATION_DATA_VERSION,
    targetRegionFile,
    targetMcaPath: realTargetMcaPath,
    targetRegionCoord: singleRegion,
    originalMcaSha256,
    newMcaBytes: new Uint8Array(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength),
    newMcaSha256: sha256Hex(outBuf),
    originalUntouchedSlotHashes,
    originalUntouchedSlotTimestamps,
    expectedModifiedChunkInvariants,
    modifiedChunkCoords,
    netChanges: changes,
    crossChunkLightBoundaryVoxels,
    ...(crossChunkLightNotice !== undefined ? { crossChunkLightNotice } : {}),
    staleModLodCaches,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Rollback Live-World Safety Audit (`auditLiveWorldSafetyForRollback`, P0-08)
// ---------------------------------------------------------------------------

/**
 * Verifies that restoring `restoredMcaBytes` over live `targetMcaPath` is safe against the
 * current live world state:
 * - Realpath / junction / hardlink containment (`P0-01`)
 * - Strict `level.dat` `DataVersion === 4671` (and matching `Version.Id`)
 * - Valid 4KB-aligned `.mca` layout & strict chunk sections (`P0-07`)
 * - Player AABB (`0.60w x 1.80h` + floor) collision against restored changes & restored solid blocks
 * - Live `entities/` (AABB + `Passengers` + 4-way painting facing) & live `poi/` & live `block_entities`
 * - Out-of-box immediate neighbor support check
 */
export async function auditLiveWorldSafetyForRollback(opts: {
  readonly worldDir: string;
  readonly dimensionId: DimensionId;
  readonly targetMcaPath: string;
  readonly restoredMcaBytes: Uint8Array;
  readonly worldBounds: Bounds3;
  readonly snapshot?: McVersionSnapshot;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly blockers: readonly WorldWriteBackBlocker[] }> {
  const snapshot = opts.snapshot ?? loadMc12111Snapshot();
  const blockers: WorldWriteBackBlocker[] = [];
  const normalizedDim = normalizeDimensionId(opts.dimensionId);

  if (!D1_SUPPORTED_DIMENSIONS.has(normalizedDim)) {
    blockers.push({
      code: "UNSUPPORTED_CUSTOM_DIMENSION_IN_D1",
      message: `Refusing D1 rollback: unsupported dimension "${normalizedDim}".`,
      humanLabel: `维度 ${normalizedDim} 不受 D1 回滚支持`,
    });
    return { ok: false, blockers };
  }

  const targetRegionFile = path.basename(opts.targetMcaPath);
  const regionMatch = MCA_REGION_FILENAME_RE.exec(targetRegionFile);
  if (!regionMatch) {
    blockers.push({
      code: "WORLD_PATH_SYMLINK_ESCAPE",
      message: `Refusing D1 rollback: invalid target region filename "${targetRegionFile}".`,
      humanLabel: "回滚目标区域文件名非法，已中止回滚",
    });
    return { ok: false, blockers };
  }
  const targetRegionCoord: RegionCoord = {
    rx: Number(regionMatch[1]),
    rz: Number(regionMatch[2]),
  };

  // 1. P0-01 Realpath / junction / hardlink containment
  const realPaths = resolveRealWorldPathsChecked(opts.worldDir, normalizedDim, targetRegionFile);
  if (!realPaths.ok || !realPaths.realTargetMcaPath) {
    blockers.push({
      code: realPaths.ok ? "TARGET_REGION_FILE_MISSING" : realPaths.code,
      message: realPaths.ok ? `Target region missing: ${opts.targetMcaPath}` : realPaths.message,
      humanLabel: realPaths.ok ? "目标区域文件缺失" : realPaths.humanLabel,
    });
    return { ok: false, blockers };
  }
  try {
    const resolvedArgReal = fs.realpathSync(opts.targetMcaPath);
    if (
      normalizePathForContainment(resolvedArgReal) !==
      normalizePathForContainment(realPaths.realTargetMcaPath)
    ) {
      blockers.push({
        code: "WORLD_PATH_SYMLINK_ESCAPE",
        message: `Refusing D1 rollback: targetMcaPath (${resolvedArgReal}) does not match expected region file (${realPaths.realTargetMcaPath}).`,
        humanLabel: "回滚目标路径与当前存档真实区域路径不一致，已中止回滚",
      });
      return { ok: false, blockers };
    }
  } catch (err) {
    blockers.push({
      code: "WORLD_PATH_SYMLINK_ESCAPE",
      message: `Refusing D1 rollback: failed to resolve targetMcaPath: ${err instanceof Error ? err.message : String(err)}`,
      humanLabel: "无法核验回滚目标文件真实路径，已中止回滚",
    });
    return { ok: false, blockers };
  }

  // 2. Strict level.dat DataVersion === 4671 check (+ exact floating-point playerPos)
  const levelCheck = await readStrictWorldLevelDatForD1(realPaths.realWorldDir);
  if (!levelCheck.ok) {
    blockers.push({
      code: levelCheck.code,
      message: levelCheck.message,
      humanLabel: "存档 level.dat 缺失、损坏或已升级为非 1.21.11（4671）版本，拒绝用旧版区域备份覆盖",
    });
  }

  // 3. Audit restored & live `.mca` layouts
  const restoredLayout = auditMcaRegionBufferLayout(opts.restoredMcaBytes);
  if (!restoredLayout.ok || !restoredLayout.is4KbAligned) {
    blockers.push({
      code: restoredLayout.ok ? "CORRUPT_MCA_UNALIGNED_TRAILING_BYTES" : restoredLayout.code,
      message: restoredLayout.ok
        ? "Restored backup .mca is not 4KB-aligned."
        : `Restored backup .mca failed layout audit: ${restoredLayout.message}`,
      humanLabel: "待还原的备份 .mca 文件结构损坏或未对齐，已拒绝回滚",
    });
  }
  const liveBuf = fs.readFileSync(realPaths.realTargetMcaPath);
  const liveLayout = auditMcaRegionBufferLayout(liveBuf);
  if (!liveLayout.ok || !liveLayout.is4KbAligned) {
    blockers.push({
      code: liveLayout.ok ? "CORRUPT_MCA_UNALIGNED_TRAILING_BYTES" : liveLayout.code,
      message: liveLayout.ok
        ? "Live target .mca is not 4KB-aligned."
        : `Live target .mca failed layout audit: ${liveLayout.message}`,
      humanLabel: "当前活档 .mca 结构异常，已中止自动回滚",
    });
  }
  if (blockers.length > 0 || !restoredLayout.ok || !liveLayout.ok) {
    return { ok: false, blockers };
  }

  // 4. Decode overlapping chunks in target region from BOTH live & restored `.mca`
  const airCanon = canonicalizeBlockStateWithDefaults(snapshot, makeBlockState("minecraft:air"));
  const cx0 = floorDiv(opts.worldBounds.min.x, 16);
  const cx1 = floorDiv(opts.worldBounds.max.x, 16);
  const cz0 = floorDiv(opts.worldBounds.min.z, 16);
  const cz1 = floorDiv(opts.worldBounds.max.z, 16);

  const restoredChanges: NetWorldVoxelChange[] = [];
  const restoredChangesMap = new Map<string, NetWorldVoxelChange>();
  const modifiedChunkCoords: Array<{ readonly cx: number; readonly cz: number }> = [];
  const inlineChunkEntities: Record<string, unknown>[] = [];
  const liveBeConflictSamples: Vec3[] = [];
  const restoredChunkDecoded = new Map<
    string,
    Map<number, { readonly palette: BlockStateSpec[]; readonly indices: Uint16Array } | null>
  >();

  const decodeChunkSectionsMap = async (
    slot: McaRawSlotEntry | undefined,
    label: string,
    cx: number,
    cz: number,
  ): Promise<
    | {
        readonly ok: true;
        readonly root: Record<string, unknown> | null;
        readonly sections: Map<
          number,
          { readonly palette: BlockStateSpec[]; readonly indices: Uint16Array } | null
        >;
      }
    | { readonly ok: false; readonly blocker: WorldWriteBackBlocker }
  > => {
    if (!slot) return { ok: true, root: null, sections: new Map() };
    const dec = await decodeSlotChunkNbt(slot);
    if (!dec.ok) {
      return {
        ok: false,
        blocker: {
          code: "ROLLBACK_CHUNK_UNREADABLE",
          message: `${label} chunk (${cx},${cz}) unreadable: ${dec.reason}`,
          humanLabel: `回滚安全复查失败：${label} 区块 (${cx},${cz}) 无法解码`,
        },
      };
    }
    const root = dec.parsed.data as Record<string, unknown>;
    const dv = toNum(root.DataVersion, 0);
    if (dv !== SUPPORTED_RENOVATION_DATA_VERSION) {
      return {
        ok: false,
        blocker: {
          code: "CHUNK_VERSION_MISMATCH",
          message: `${label} chunk (${cx},${cz}) has DataVersion=${dv}, expected ${SUPPORTED_RENOVATION_DATA_VERSION}.`,
          humanLabel: `回滚安全复查失败：${label} 区块 (${cx},${cz}) 数据版本为 ${dv}（非 4671）`,
        },
      };
    }
    try {
      const byY = indexChunkSectionsStrictWriter(root.sections);
      const out = new Map<
        number,
        { readonly palette: BlockStateSpec[]; readonly indices: Uint16Array } | null
      >();
      for (const [sy, sec] of byY.entries()) {
        out.set(sy, validateAndDecodeSectionBlockStatesWriter(sec, snapshot));
      }
      return { ok: true, root, sections: out };
    } catch (err) {
      return {
        ok: false,
        blocker: {
          code: "CORRUPT_SECTION_BLOCK_STATES",
          message: `${label} chunk (${cx},${cz}) has corrupt sections: ${err instanceof Error ? err.message : String(err)}`,
          humanLabel: `回滚安全复查失败：${label} 区块 (${cx},${cz}) 分段数据损坏`,
        },
      };
    }
  };

  const readFromSecMap = (
    secMap: Map<number, { readonly palette: BlockStateSpec[]; readonly indices: Uint16Array } | null>,
    wx: number,
    wy: number,
    wz: number,
  ): BlockStateSpec => {
    const sy = floorDiv(wy, 16);
    const sec = secMap.get(sy);
    if (!sec) return airCanon;
    const slx = floorMod(wx, 16);
    const sly = floorMod(wy, 16);
    const slz = floorMod(wz, 16);
    return sec.palette[sec.indices[sly * 256 + slz * 16 + slx]!]!;
  };

  const inspectedChunks: Array<{ readonly cx: number; readonly cz: number }> = [];
  for (let cz = cz0; cz <= cz1; cz++) {
    for (let cx = cx0; cx <= cx1; cx++) {
      if (floorDiv(cx, 32) !== targetRegionCoord.rx || floorDiv(cz, 32) !== targetRegionCoord.rz) {
        continue;
      }
      inspectedChunks.push({ cx, cz });
      const slotIdx = floorMod(cx, 32) + floorMod(cz, 32) * 32;
      const liveDec = await decodeChunkSectionsMap(liveLayout.slots.get(slotIdx), "live", cx, cz);
      if (!liveDec.ok) {
        blockers.push(liveDec.blocker);
        continue;
      }
      const restDec = await decodeChunkSectionsMap(
        restoredLayout.slots.get(slotIdx),
        "restored",
        cx,
        cz,
      );
      if (!restDec.ok) {
        blockers.push(restDec.blocker);
        continue;
      }
      restoredChunkDecoded.set(`${cx},${cz}`, restDec.sections);

      if (liveDec.root?.Entities !== undefined) {
        if (!Array.isArray(liveDec.root.Entities)) {
          blockers.push({
            code: "LIVE_ENTITIES_MALFORMED",
            message: `Live chunk (${cx},${cz}) has malformed inline Entities field.`,
            humanLabel: "活档区块内嵌实体结构畸形，已中止回滚",
          });
          continue;
        }
        for (const e of liveDec.root.Entities) {
          if (!isPlainRecord(e)) {
            blockers.push({
              code: "LIVE_ENTITIES_MALFORMED",
              message: `Live chunk (${cx},${cz}) contains non-compound inline entity.`,
              humanLabel: "活档区块内嵌实体记录畸形，已中止回滚",
            });
            break;
          }
          inlineChunkEntities.push(e);
        }
      }

      const wx0 = Math.max(opts.worldBounds.min.x, cx * 16);
      const wx1 = Math.min(opts.worldBounds.max.x, cx * 16 + 15);
      const wz0 = Math.max(opts.worldBounds.min.z, cz * 16);
      const wz1 = Math.min(opts.worldBounds.max.z, cz * 16 + 15);
      let chunkHasChange = false;
      for (let wy = opts.worldBounds.min.y; wy <= opts.worldBounds.max.y; wy++) {
        for (let wz = wz0; wz <= wz1; wz++) {
          for (let wx = wx0; wx <= wx1; wx++) {
            const liveSpec = readFromSecMap(liveDec.sections, wx, wy, wz);
            const restSpec = readFromSecMap(restDec.sections, wx, wy, wz);
            if (liveSpec.stateStr !== restSpec.stateStr) {
              const ch: NetWorldVoxelChange = {
                worldPos: { x: wx, y: wy, z: wz },
                expectedOldState: liveSpec,
                newState: restSpec,
              };
              restoredChanges.push(ch);
              restoredChangesMap.set(posKey(wx, wy, wz), ch);
              chunkHasChange = true;
            }
          }
        }
      }
      if (chunkHasChange) {
        modifiedChunkCoords.push({ cx, cz });
      }

      // Check live block_entities against restored changes
      if (liveDec.root?.block_entities !== undefined) {
        if (!Array.isArray(liveDec.root.block_entities)) {
          blockers.push({
            code: "LIVE_BLOCK_ENTITIES_MALFORMED",
            message: `Live chunk (${cx},${cz}) has malformed block_entities field.`,
            humanLabel: "活档方块实体列表畸形，已中止回滚",
          });
        } else {
          for (const be of liveDec.root.block_entities) {
            if (!isPlainRecord(be) || !isStrictNbtInt(be.x) || !isStrictNbtInt(be.y) || !isStrictNbtInt(be.z)) {
              blockers.push({
                code: "LIVE_BLOCK_ENTITIES_MALFORMED",
                message: `Live chunk (${cx},${cz}) contains malformed block_entity coordinates.`,
                humanLabel: "活档方块实体坐标畸形，已中止回滚",
              });
              break;
            }
            const bx = toNum(be.x);
            const by = toNum(be.y);
            const bz = toNum(be.z);
            if (restoredChangesMap.has(posKey(bx, by, bz)) && liveBeConflictSamples.length < 6) {
              liveBeConflictSamples.push({ x: bx, y: by, z: bz });
            }
          }
        }
      }
    }
  }

  if (liveBeConflictSamples.length > 0) {
    blockers.push({
      code: "LIVE_BLOCK_ENTITY_CONFLICT",
      message: `Refusing D1 rollback: ${liveBeConflictSamples.length}+ restored coordinate(s) currently hold live block_entities.`,
      humanLabel: "回滚位置在当前活档中存在方块实体（容器/告示牌等），已中止回滚",
      samplePositions: liveBeConflictSamples,
    });
  }

  const isRestoredCellSolidBlocking = (pos: Vec3): boolean => {
    const cx = floorDiv(pos.x, 16);
    const cz = floorDiv(pos.z, 16);
    const secMap = restoredChunkDecoded.get(`${cx},${cz}`);
    if (!secMap) return false;
    const spec = readFromSecMap(secMap, pos.x, pos.y, pos.z);
    if (isCanonicalAirBlockId(spec.blockId)) return false;
    const phys = getBlockPhysics(snapshot, spec);
    if (phys.isFluid) return false;
    return phys.occludes || phys.isFaceSturdyUp || phys.isFaceSturdyDown || phys.isFaceSturdySide;
  };

  // 5. Player AABB collision check against restored changes AND restored solid blocks!
  if (levelCheck.ok && (levelCheck.playerDimension ?? "minecraft:overworld") === normalizedDim) {
    if (levelCheck.playerPos) {
      const pp = levelCheck.playerPos;
      // Ensure player's chunk in restored `.mca` is decoded even if player stands slightly outside worldBounds
      const pcx = floorDiv(Math.floor(pp.x), 16);
      const pcz = floorDiv(Math.floor(pp.z), 16);
      if (
        floorDiv(pcx, 32) === targetRegionCoord.rx &&
        floorDiv(pcz, 32) === targetRegionCoord.rz &&
        !restoredChunkDecoded.has(`${pcx},${pcz}`)
      ) {
        const pSlotIdx = floorMod(pcx, 32) + floorMod(pcz, 32) * 32;
        const pRest = await decodeChunkSectionsMap(
          restoredLayout.slots.get(pSlotIdx),
          "restored",
          pcx,
          pcz,
        );
        if (pRest.ok) restoredChunkDecoded.set(`${pcx},${pcz}`, pRest.sections);
      }

      const fullAabbCells = collectAabbProtectedCells(pp.x, pp.y, pp.z, 0.60, 1.80);
      const bodyAabbCells = collectAabbBodyCells(pp.x, pp.y, pp.z, 0.60, 1.80);
      const hitChange = fullAabbCells.find((c) => restoredChangesMap.has(posKey(c.x, c.y, c.z)));
      // Only flag solid-body overlap on cells whose restored state ACTUALLY differs from live state
      // (avoids false positives on players standing on unchanged bottom slabs, farmland, dirt_path, soul_sand, or mud!).
      const hitSolid = bodyAabbCells.find(
        (c) => restoredChangesMap.has(posKey(c.x, c.y, c.z)) && isRestoredCellSolidBlocking(c),
      );
      const hit = hitChange ?? hitSolid;
      if (hit) {
        blockers.push({
          code: "LIVE_PLAYER_POSITION_CONFLICT",
          message: `Refusing D1 rollback: restored block at (${hit.x},${hit.y},${hit.z}) overlaps logged-out single-player AABB at (${pp.x},${pp.y},${pp.z}) in ${normalizedDim}.`,
          humanLabel: "检测到你当前下线位置与回滚后恢复的实体方块重合（有窒息/卡墙风险），请先在游戏内挪开后再回滚",
          samplePositions: [hit],
        });
      }
    }
    if (levelCheck.playerRootVehicle) {
      inlineChunkEntities.push(levelCheck.playerRootVehicle);
    }
  }

  // 6. Live entities check (against restoredChangesMap AND solid body collision in restored chunks)
  const entityBlocker = await scanLiveEntitiesConflicts({
    realWorldDir: realPaths.realWorldDir,
    entitiesDir: realPaths.realEntitiesDir,
    changedBounds: opts.worldBounds,
    changedPosMap: restoredChangesMap,
    inlineChunkEntities,
    extraSolidBodyCheck: (pos) =>
      restoredChangesMap.has(posKey(pos.x, pos.y, pos.z)) &&
      pos.x >= opts.worldBounds.min.x &&
      pos.x <= opts.worldBounds.max.x &&
      pos.y >= opts.worldBounds.min.y &&
      pos.y <= opts.worldBounds.max.y &&
      pos.z >= opts.worldBounds.min.z &&
      pos.z <= opts.worldBounds.max.z &&
      isRestoredCellSolidBlocking(pos),
  });
  if (entityBlocker) blockers.push(entityBlocker);

  // 7. Live POIs check across inspected chunks
  const poiBlocker = await scanLivePoiConflicts({
    realWorldDir: realPaths.realWorldDir,
    poiDir: realPaths.realPoiDir,
    modifiedChunkCoords: modifiedChunkCoords.length > 0 ? modifiedChunkCoords : inspectedChunks,
    changedPosMap: restoredChangesMap,
  });
  if (poiBlocker) blockers.push(poiBlocker);

  // 8. Out-of-box immediate neighbor support check on restored changes
  if (restoredChanges.length > 0) {
    const [minDimY, maxDimY] = dimensionYLimits(normalizedDim);
    const oobBlocker = await scanOutOfBoxSupportConflicts({
      realWorldDir: realPaths.realWorldDir,
      realRegionDir: realPaths.realRegionDir,
      worldBounds: opts.worldBounds,
      targetRegionCoord,
      targetRegionLayout: liveLayout,
      changes: restoredChanges,
      snapshot,
      minDimY,
      maxDimY,
    });
    if (oobBlocker) blockers.push(oobBlocker);
  }

  return blockers.length === 0 ? { ok: true } : { ok: false, blockers };
}

// ---------------------------------------------------------------------------
// Dual-Layer Read-Back Verification (`verifyWrittenMcaDualLayer`)
// ---------------------------------------------------------------------------

export interface DualLayerVerifyResult {
  readonly ok: boolean;
  readonly mcaSha256: string;
  readonly untouchedChunkSlotsVerified: number;
  readonly modifiedVoxelsVerified: number;
  readonly windowVerifiedViaExtractor: boolean;
  readonly error?: string;
}

/**
 * Dual-layer read-back verification (used BOTH on sibling `.rb_tmp_<txId>` BEFORE ReplaceFileW
 * AND on live `r.<rx>.<rz>.mca` AFTER ReplaceFileW while STILL holding `session.lock`):
 *
 * Layer 1: Audits full 1024-slot sector layout (4KB alignment, zero overlap, in-bounds) and
 *          asserts byte-for-byte SHA-256 identity of EVERY untouched chunk slot!
 * Layer 2: Re-decodes every modified chunk directly from `mcaPath` and asserts 1:1 canonical
 *          voxel match for every modified coordinate; when `verifyLiveWorldExtractor === true`,
 *          also runs `extractWorldWindowToIr` on `worldDir` and asserts zero UNSET/corrupt
 *          chunks and 1:1 match across the whole window!
 */
export async function verifyWrittenMcaDualLayer(opts: {
  readonly mcaPath: string;
  readonly worldDir: string;
  readonly dimensionId: DimensionId;
  readonly worldBounds: Bounds3;
  readonly targetRegionCoord: RegionCoord;
  readonly expectedChanges: readonly NetWorldVoxelChange[];
  readonly expectedUntouchedSlotHashes: ReadonlyMap<number, string>;
  readonly expectedUntouchedSlotTimestamps?: ReadonlyMap<number, number>;
  readonly expectedModifiedChunkInvariants?: ReadonlyMap<number, ModifiedChunkInvariantDigest>;
  readonly originalMcaBytes?: Uint8Array;
  readonly expectedTargetIr?: CanonicalVoxelIR;
  readonly baseOffset?: Vec3;
  readonly verifyLiveWorldExtractor?: boolean;
  readonly snapshot?: McVersionSnapshot;
}): Promise<DualLayerVerifyResult> {
  const snapshot = opts.snapshot ?? loadMc12111Snapshot();
  if (!fs.existsSync(opts.mcaPath)) {
    return {
      ok: false,
      mcaSha256: "",
      untouchedChunkSlotsVerified: 0,
      modifiedVoxelsVerified: 0,
      windowVerifiedViaExtractor: false,
      error: `Verification target missing: ${opts.mcaPath}`,
    };
  }

  const buf = fs.readFileSync(opts.mcaPath);
  const mcaSha256 = sha256Hex(buf);

  // Layer 1: Full 1024-slot layout + untouched chunk raw hash (and timestamp) equality
  const layout = auditMcaRegionBufferLayout(buf);
  if (!layout.ok) {
    return {
      ok: false,
      mcaSha256,
      untouchedChunkSlotsVerified: 0,
      modifiedVoxelsVerified: 0,
      windowVerifiedViaExtractor: false,
      error: `Layer-1 layout audit failed: ${layout.code}: ${layout.message}`,
    };
  }
  if (!layout.is4KbAligned) {
    return {
      ok: false,
      mcaSha256,
      untouchedChunkSlotsVerified: 0,
      modifiedVoxelsVerified: 0,
      windowVerifiedViaExtractor: false,
      error: `Layer-1 failed: written .mca length ${buf.length} is not 4096-byte aligned`,
    };
  }

  // If verifying a staged sibling temp file before swap and caller didn't pass explicit baseline invariants,
  // automatically load the live original `.mca` for baseline non-target BE & untouched voxel comparison!
  let baselineLayoutForAutoDiff: (McaRegionLayoutAuditResult & { readonly ok: true }) | null = null;
  if (!opts.expectedModifiedChunkInvariants) {
    if (opts.originalMcaBytes) {
      const origAudit = auditMcaRegionBufferLayout(opts.originalMcaBytes);
      if (origAudit.ok) baselineLayoutForAutoDiff = origAudit;
    } else {
      const { regionDir } = resolveDimensionSubdirs(path.resolve(opts.worldDir), opts.dimensionId);
      const liveRegionMcaPath = path.join(
        regionDir,
        `r.${opts.targetRegionCoord.rx}.${opts.targetRegionCoord.rz}.mca`,
      );
      if (
        fs.existsSync(liveRegionMcaPath) &&
        normalizePathForContainment(opts.mcaPath) !== normalizePathForContainment(liveRegionMcaPath)
      ) {
        const origAudit = auditMcaRegionBufferLayout(fs.readFileSync(liveRegionMcaPath));
        if (origAudit.ok) baselineLayoutForAutoDiff = origAudit;
      }
    }
  }

  let untouchedVerified = 0;
  for (const [slotIdx, expectedHash] of opts.expectedUntouchedSlotHashes.entries()) {
    const slot = layout.slots.get(slotIdx);
    if (!slot) {
      return {
        ok: false,
        mcaSha256,
        untouchedChunkSlotsVerified: untouchedVerified,
        modifiedVoxelsVerified: 0,
        windowVerifiedViaExtractor: false,
        error: `Layer-1 failed: untouched chunk slot ${slotIdx} vanished`,
      };
    }
    if (slot.payloadSha256 !== expectedHash) {
      return {
        ok: false,
        mcaSha256,
        untouchedChunkSlotsVerified: untouchedVerified,
        modifiedVoxelsVerified: 0,
        windowVerifiedViaExtractor: false,
        error: `Layer-1 failed: untouched chunk slot ${slotIdx} SHA-256 mismatch`,
      };
    }
    const expectedTs =
      opts.expectedUntouchedSlotTimestamps?.get(slotIdx) ??
      baselineLayoutForAutoDiff?.slots.get(slotIdx)?.timestamp;
    if (expectedTs !== undefined && slot.timestamp !== expectedTs) {
      return {
        ok: false,
        mcaSha256,
        untouchedChunkSlotsVerified: untouchedVerified,
        modifiedVoxelsVerified: 0,
        windowVerifiedViaExtractor: false,
        error: `Layer-1 failed: untouched chunk slot ${slotIdx} timestamp mismatch (${slot.timestamp} !== ${expectedTs})`,
      };
    }
    untouchedVerified++;
  }

  // Layer 2A: Decode every modified chunk directly from `mcaPath`, assert strict sections,
  //           1:1 modified voxel match, AND non-target block_entities + untouched voxels intact!
  const changedPosKeys = new Set<string>();
  const bySlot = new Map<number, { cx: number; cz: number; list: NetWorldVoxelChange[] }>();
  for (const ch of opts.expectedChanges) {
    changedPosKeys.add(posKey(ch.worldPos.x, ch.worldPos.y, ch.worldPos.z));
    const cx = floorDiv(ch.worldPos.x, 16);
    const cz = floorDiv(ch.worldPos.z, 16);
    const slotIdx = floorMod(cx, 32) + floorMod(cz, 32) * 32;
    let bucket = bySlot.get(slotIdx);
    if (!bucket) {
      bucket = { cx, cz, list: [] };
      bySlot.set(slotIdx, bucket);
    }
    bucket.list.push(ch);
  }

  let modifiedVerified = 0;
  for (const [slotIdx, bucket] of bySlot.entries()) {
    const slot = layout.slots.get(slotIdx);
    if (!slot) {
      return {
        ok: false,
        mcaSha256,
        untouchedChunkSlotsVerified: untouchedVerified,
        modifiedVoxelsVerified: modifiedVerified,
        windowVerifiedViaExtractor: false,
        error: `Layer-2A failed: modified chunk slot ${slotIdx} missing`,
      };
    }
    const decoded = await decodeSlotChunkNbt(slot);
    if (!decoded.ok) {
      return {
        ok: false,
        mcaSha256,
        untouchedChunkSlotsVerified: untouchedVerified,
        modifiedVoxelsVerified: modifiedVerified,
        windowVerifiedViaExtractor: false,
        error: `Layer-2A failed: modified chunk slot ${slotIdx} unreadable (${decoded.reason})`,
      };
    }
    const root = decoded.parsed.data as Record<string, unknown>;
    if (toNum(root.DataVersion, 0) !== SUPPORTED_RENOVATION_DATA_VERSION) {
      return {
        ok: false,
        mcaSha256,
        untouchedChunkSlotsVerified: untouchedVerified,
        modifiedVoxelsVerified: modifiedVerified,
        windowVerifiedViaExtractor: false,
        error: `Layer-2A failed: modified chunk (${bucket.cx},${bucket.cz}) has DataVersion=${toNum(root.DataVersion, 0)}`,
      };
    }
    const status = typeof root.Status === "string" ? root.Status : "unknown";
    if (status !== "minecraft:full" && status !== "full") {
      return {
        ok: false,
        mcaSha256,
        untouchedChunkSlotsVerified: untouchedVerified,
        modifiedVoxelsVerified: modifiedVerified,
        windowVerifiedViaExtractor: false,
        error: `Layer-2A failed: modified chunk (${bucket.cx},${bucket.cz}) has Status="${status}"`,
      };
    }
    if (toNum(root.xPos, NaN) !== bucket.cx || toNum(root.zPos, NaN) !== bucket.cz) {
      return {
        ok: false,
        mcaSha256,
        untouchedChunkSlotsVerified: untouchedVerified,
        modifiedVoxelsVerified: modifiedVerified,
        windowVerifiedViaExtractor: false,
        error: `Layer-2A failed: modified chunk (${bucket.cx},${bucket.cz}) has mismatched xPos/zPos`,
      };
    }

    // Strict section indexing & full-chunk section validation (catches duplicate Y & corrupt sections)
    let sectionByY: Map<number, Record<string, unknown>>;
    const decodedSections = new Map<
      number,
      { readonly palette: BlockStateSpec[]; readonly indices: Uint16Array } | null
    >();
    try {
      sectionByY = indexChunkSectionsStrictWriter(root.sections);
      for (const [secY, sec] of sectionByY.entries()) {
        decodedSections.set(secY, validateAndDecodeSectionBlockStatesWriter(sec, snapshot));
      }
    } catch (err) {
      return {
        ok: false,
        mcaSha256,
        untouchedChunkSlotsVerified: untouchedVerified,
        modifiedVoxelsVerified: modifiedVerified,
        windowVerifiedViaExtractor: false,
        error: `Layer-2A failed: modified chunk (${bucket.cx},${bucket.cz}) strict section validation failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    // Assert non-target block_entities & untouched voxels inside this modified chunk stayed 100% intact!
    let expectedInv = opts.expectedModifiedChunkInvariants?.get(slotIdx);
    if (!expectedInv && baselineLayoutForAutoDiff) {
      const origSlot = baselineLayoutForAutoDiff.slots.get(slotIdx);
      if (origSlot) {
        const origDec = await decodeSlotChunkNbt(origSlot);
        if (origDec.ok) {
          expectedInv = await computeModifiedChunkInvariantDigest({
            slotIdx,
            cx: bucket.cx,
            cz: bucket.cz,
            root: origDec.parsed.data as Record<string, unknown>,
            changedPosKeys,
            snapshot,
          });
        }
      }
    }
    if (expectedInv) {
      const actualInv = await computeModifiedChunkInvariantDigest({
        slotIdx,
        cx: bucket.cx,
        cz: bucket.cz,
        root,
        changedPosKeys,
        snapshot,
      });
      if (actualInv.blockEntitiesSha256 !== expectedInv.blockEntitiesSha256) {
        return {
          ok: false,
          mcaSha256,
          untouchedChunkSlotsVerified: untouchedVerified,
          modifiedVoxelsVerified: modifiedVerified,
          windowVerifiedViaExtractor: false,
          error: `Layer-2A failed: non-target block_entities mutated inside modified chunk (${bucket.cx},${bucket.cz})`,
        };
      }
      if (actualInv.untouchedVoxelsSha256 !== expectedInv.untouchedVoxelsSha256) {
        return {
          ok: false,
          mcaSha256,
          untouchedChunkSlotsVerified: untouchedVerified,
          modifiedVoxelsVerified: modifiedVerified,
          windowVerifiedViaExtractor: false,
          error: `Layer-2A failed: untouched voxel(s) mutated inside modified chunk (${bucket.cx},${bucket.cz})`,
        };
      }
    }

    for (const ch of bucket.list) {
      const sy = floorDiv(ch.worldPos.y, 16);
      const decSec = decodedSections.get(sy);
      if (!decSec) {
        return {
          ok: false,
          mcaSha256,
          untouchedChunkSlotsVerified: untouchedVerified,
          modifiedVoxelsVerified: modifiedVerified,
          windowVerifiedViaExtractor: false,
          error: `Layer-2A failed: missing block_states in section Y=${sy}`,
        };
      }
      const slx = floorMod(ch.worldPos.x, 16);
      const sly = floorMod(ch.worldPos.y, 16);
      const slz = floorMod(ch.worldPos.z, 16);
      const actualSpec = decSec.palette[decSec.indices[sly * 256 + slz * 16 + slx]!]!;
      const expectedCanon = canonicalizeBlockStateWithDefaults(snapshot, ch.newState);
      if (actualSpec.stateStr !== expectedCanon.stateStr) {
        return {
          ok: false,
          mcaSha256,
          untouchedChunkSlotsVerified: untouchedVerified,
          modifiedVoxelsVerified: modifiedVerified,
          windowVerifiedViaExtractor: false,
          error: `Layer-2A mismatch at (${ch.worldPos.x},${ch.worldPos.y},${ch.worldPos.z}): got ${actualSpec.stateStr}, expected ${expectedCanon.stateStr}`,
        };
      }
      modifiedVerified++;
    }
  }

  // Layer 2B: Full live-world `extractWorldWindowToIr` read-back check when verifying live target `.mca`
  let windowVerifiedViaExtractor = false;
  if (opts.verifyLiveWorldExtractor) {
    try {
      const extracted = await extractWorldWindowToIr(opts.worldDir, opts.worldBounds, {
        dimensionId: opts.dimensionId,
        snapshot,
      });
      if (
        extracted.incompleteChunkCount > 0 ||
        extracted.missingChunkSlotCount > 0 ||
        extracted.corruptChunkCount > 0
      ) {
        return {
          ok: false,
          mcaSha256,
          untouchedChunkSlotsVerified: untouchedVerified,
          modifiedVoxelsVerified: modifiedVerified,
          windowVerifiedViaExtractor: false,
          error: `Layer-2B extractor detected incomplete/missing/corrupt chunks (${extracted.incompleteChunkCount}/${extracted.missingChunkSlotCount}/${extracted.corruptChunkCount})`,
        };
      }
      const extAir = canonicalizeBlockStateWithDefaults(snapshot, makeBlockState("minecraft:air"));
      const extPal = extracted.ir.palette.map((s) => canonicalizeBlockStateWithDefaults(snapshot, s));
      for (const ch of opts.expectedChanges) {
        const lx = ch.worldPos.x - opts.worldBounds.min.x;
        const ly = ch.worldPos.y - opts.worldBounds.min.y;
        const lz = ch.worldPos.z - opts.worldBounds.min.z;
        const idx = (ly * extracted.ir.size.z + lz) * extracted.ir.size.x + lx;
        const actualSpec =
          extracted.ir.presence[idx] === VoxelPresence.BLOCK
            ? extPal[extracted.ir.paletteIndices[idx]!]!
            : extPal[extracted.ir.paletteIndices[idx]!] ?? extAir;
        const expectedCanon = canonicalizeBlockStateWithDefaults(snapshot, ch.newState);
        if (actualSpec.stateStr !== expectedCanon.stateStr) {
          return {
            ok: false,
            mcaSha256,
            untouchedChunkSlotsVerified: untouchedVerified,
            modifiedVoxelsVerified: modifiedVerified,
            windowVerifiedViaExtractor: false,
            error: `Layer-2B extractor mismatch at (${ch.worldPos.x},${ch.worldPos.y},${ch.worldPos.z}): got ${actualSpec.stateStr}, expected ${expectedCanon.stateStr}`,
          };
        }
      }
      windowVerifiedViaExtractor = true;
    } catch (err) {
      return {
        ok: false,
        mcaSha256,
        untouchedChunkSlotsVerified: untouchedVerified,
        modifiedVoxelsVerified: modifiedVerified,
        windowVerifiedViaExtractor: false,
        error: `Layer-2B extractor threw: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  return {
    ok: true,
    mcaSha256,
    untouchedChunkSlotsVerified: untouchedVerified,
    modifiedVoxelsVerified: modifiedVerified,
    windowVerifiedViaExtractor,
  };
}

// ---------------------------------------------------------------------------
// Ultra-lightweight (<0.3ms) passive chunk-timestamp freshness probe
// Zero full-file reads, zero decompression, zero background polling!
// ---------------------------------------------------------------------------

function readMcaTimestampTableOnly(mcaPath: string): Buffer | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(mcaPath, "r");
    const buf = Buffer.alloc(MCA_SECTOR_BYTES);
    const bytesRead = fs.readSync(fd, buf, 0, MCA_SECTOR_BYTES, MCA_SECTOR_BYTES);
    if (bytesRead < MCA_SECTOR_BYTES) return null;
    return buf;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Captures a tiny stat + 4KB header chunk-timestamp stamp covering ONLY the 1–4 `.mca` regions
 * and chunk slots overlapping `worldBounds` (< 0.3 ms, zero chunk decompression!).
 */
export function captureWorldWindowStamp(
  worldDir: string,
  dimensionId: DimensionId | string,
  worldBounds: Bounds3,
  dataVersion?: number,
): readonly WorldWindowRegionStamp[] {
  const resolvedWorldDir = path.resolve(worldDir);
  const { regionDir } = resolveDimensionSubdirs(resolvedWorldDir, dimensionId, dataVersion);
  const cx0 = floorDiv(worldBounds.min.x, 16);
  const cx1 = floorDiv(worldBounds.max.x, 16);
  const cz0 = floorDiv(worldBounds.min.z, 16);
  const cz1 = floorDiv(worldBounds.max.z, 16);

  const slotsByRegion = new Map<string, { rx: number; rz: number; slotIndices: Set<number> }>();
  for (let cz = cz0; cz <= cz1; cz++) {
    const rz = floorDiv(cz, 32);
    const rlz = floorMod(cz, 32);
    for (let cx = cx0; cx <= cx1; cx++) {
      const rx = floorDiv(cx, 32);
      const rlx = floorMod(cx, 32);
      const key = `${rx},${rz}`;
      let entry = slotsByRegion.get(key);
      if (!entry) {
        entry = { rx, rz, slotIndices: new Set<number>() };
        slotsByRegion.set(key, entry);
      }
      entry.slotIndices.add(rlx + rlz * 32);
    }
  }

  const stamps: WorldWindowRegionStamp[] = [];
  for (const reg of [...slotsByRegion.values()].sort((a, b) => a.rx - b.rx || a.rz - b.rz)) {
    const regionFile = `r.${reg.rx}.${reg.rz}.mca`;
    const mcaPath = path.join(regionDir, regionFile);
    if (!fs.existsSync(mcaPath)) {
      // Preserve an explicit incomplete sentinel stamp so later re-appearance of this region
      // is surfaced as `status: "unknown"` instead of silently reporting `"fresh"`!
      stamps.push({
        regionFile,
        rx: reg.rx,
        rz: reg.rz,
        sizeBytes: -1,
        mtimeMs: -1,
        chunkTimestamps: {},
      });
      continue;
    }
    try {
      const st = fs.statSync(mcaPath);
      const tsBuf = st.isFile() && st.size >= MCA_HEADER_BYTES ? readMcaTimestampTableOnly(mcaPath) : null;
      if (!tsBuf) {
        stamps.push({
          regionFile,
          rx: reg.rx,
          rz: reg.rz,
          sizeBytes: -1,
          mtimeMs: -1,
          chunkTimestamps: {},
        });
        continue;
      }
      const chunkTimestamps: Record<string, number> = {};
      for (const slotIdx of [...reg.slotIndices].sort((a, b) => a - b)) {
        chunkTimestamps[String(slotIdx)] = tsBuf.readUInt32BE(slotIdx * 4);
      }
      stamps.push({
        regionFile,
        rx: reg.rx,
        rz: reg.rz,
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
        chunkTimestamps,
      });
    } catch {
      stamps.push({
        regionFile,
        rx: reg.rx,
        rz: reg.rz,
        sizeBytes: -1,
        mtimeMs: -1,
        chunkTimestamps: {},
      });
    }
  }
  return stamps;
}

/**
 * Passive lightweight freshness check for a world-backed project:
 * 1. `statSync` first: unchanged `mtimeMs` + `sizeBytes` (>= 8192B) -> instant `"fresh"` (0 bytes read!).
 * 2. If region file changed: reads ONLY the 4KB header timestamp table (`4096..8191B`) and checks
 *    ONLY the chunks overlapping `worldBounds`.
 * 3. On ANY missing/truncated header (< 8192B), stat/read error, or incomplete stamp -> returns
 *    `status: "unknown"` (NEVER `"fresh"`!).
 */
export function checkWorldWindowFreshness(
  worldDir: string,
  dimensionId: DimensionId | string,
  savedStamps: readonly WorldWindowRegionStamp[] | undefined,
  worldBounds?: Bounds3,
  dataVersion?: number,
): WorldWindowFreshnessCheck {
  const checkedAtIso = new Date().toISOString();
  if (!savedStamps || savedStamps.length === 0) {
    return {
      checkedAtIso,
      status: "no_stamp",
      changedChunks: [],
      message: "该工程尚未记录区块时间戳基线，如需检查最新实景可手动点击同步。",
    };
  }
  const resolvedWorldDir = path.resolve(worldDir);
  let regionDir: string;
  try {
    regionDir = resolveDimensionSubdirs(resolvedWorldDir, dimensionId, dataVersion).regionDir;
  } catch (err) {
    return {
      checkedAtIso,
      status: "unknown",
      changedChunks: [],
      message: `无法解析存档维度目录：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // When worldBounds is provided, confirm savedStamps covers every overlapping region & slot
  if (worldBounds) {
    const cx0 = floorDiv(worldBounds.min.x, 16);
    const cx1 = floorDiv(worldBounds.max.x, 16);
    const cz0 = floorDiv(worldBounds.min.z, 16);
    const cz1 = floorDiv(worldBounds.max.z, 16);
    const stampByFile = new Map(savedStamps.map((s) => [s.regionFile, s]));
    for (let cz = cz0; cz <= cz1; cz++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const rx = floorDiv(cx, 32);
        const rz = floorDiv(cz, 32);
        const slotIdx = floorMod(cx, 32) + floorMod(cz, 32) * 32;
        const stEntry = stampByFile.get(`r.${rx}.${rz}.mca`);
        if (!stEntry || stEntry.chunkTimestamps[String(slotIdx)] === undefined) {
          return {
            checkedAtIso,
            status: "unknown",
            changedChunks: [],
            message: `区块时间戳基线不完整（缺少 r.${rx}.${rz}.mca 槽位 ${slotIdx}），请手动重新核对实景。`,
          };
        }
      }
    }
  }

  const changedChunks: Array<{ cx: number; cz: number; prevTs: number; currTs: number }> = [];

  for (const stamp of savedStamps) {
    const tsEntries = Object.entries(stamp.chunkTimestamps ?? {});
    if (
      !MCA_REGION_FILENAME_RE.test(stamp.regionFile) ||
      !Number.isFinite(stamp.sizeBytes) ||
      stamp.sizeBytes < MCA_HEADER_BYTES ||
      !Number.isFinite(stamp.mtimeMs) ||
      stamp.mtimeMs < 0 ||
      tsEntries.length === 0
    ) {
      return {
        checkedAtIso,
        status: "unknown",
        changedChunks: [],
        message: `区域 ${stamp.regionFile} 的基线时间戳记录不完整（捕获时区域可能缺失或损坏），无法确认是否未变，请手动重新同步实景。`,
      };
    }

    const mcaPath = path.join(regionDir, stamp.regionFile);
    let st: fs.Stats;
    try {
      st = fs.statSync(mcaPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return {
          checkedAtIso,
          status: "missing_region",
          changedChunks: [],
          message: `未找到存档区域文件 ${stamp.regionFile}（存档目录可能已移动或删除）。`,
        };
      }
      return {
        checkedAtIso,
        status: "unknown",
        changedChunks: [],
        message: `无法读取区域文件 ${stamp.regionFile} 状态（${err instanceof Error ? err.message : String(err)}），无法确认最新实景。`,
      };
    }
    if (!st.isFile() || st.size < MCA_HEADER_BYTES) {
      return {
        checkedAtIso,
        status: "unknown",
        changedChunks: [],
        message: `区域文件 ${stamp.regionFile} 头信息截断或非常规文件（${st.size}B < ${MCA_HEADER_BYTES}B），无法确认是否未变。`,
      };
    }
    if (st.size === stamp.sizeBytes && Math.abs(st.mtimeMs - stamp.mtimeMs) < 1) {
      continue; // 0 bytes read for healthy >=8KB unchanged file!
    }
    const tsBuf = readMcaTimestampTableOnly(mcaPath);
    if (!tsBuf) {
      return {
        checkedAtIso,
        status: "unknown",
        changedChunks: [],
        message: `无法读取区域文件 ${stamp.regionFile} 的 4KB 时间戳表，无法确认是否未变。`,
      };
    }
    for (const [slotStr, prevTs] of tsEntries) {
      const slotIdx = Number(slotStr);
      if (!Number.isInteger(slotIdx) || slotIdx < 0 || slotIdx >= 1024 || !Number.isFinite(prevTs)) {
        return {
          checkedAtIso,
          status: "unknown",
          changedChunks: [],
          message: `区域 ${stamp.regionFile} 基线包含无效槽位索引 "${slotStr}"，请手动重新同步实景。`,
        };
      }
      const currTs = tsBuf.readUInt32BE(slotIdx * 4);
      if (currTs !== prevTs) {
        const lx = slotIdx & 31;
        const lz = slotIdx >>> 5;
        changedChunks.push({
          cx: stamp.rx * 32 + lx,
          cz: stamp.rz * 32 + lz,
          prevTs,
          currTs,
        });
      }
    }
  }

  if (changedChunks.length === 0) {
    return {
      checkedAtIso,
      status: "fresh",
      changedChunks: [],
      message: "未发现建筑窗口对应区块的时间戳变化（注：轻检查仅核对时间戳，写回前会执行完整逐格校验）。",
    };
  }

  changedChunks.sort((a, b) => a.cx - b.cx || a.cz - b.cz);
  return {
    checkedAtIso,
    status: "changed",
    changedChunks,
    message: `检测到你在游戏里更新过这片建筑所在的 ${changedChunks.length} 个区块，点击即可一键核对并同步最新实景。`,
  };
}
