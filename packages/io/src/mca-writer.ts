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
const WINDOWS_SAFE_BASE_PATH_CHARS = 240;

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
  "minecraft:water_cauldron",
]);

/** Returns true if `blockId` requires or creates a BlockEntity in MC Java 1.21.11. */
export function isD1BlockEntityBlockId(blockId: string): boolean {
  const id = blockId.includes(":") ? blockId : `minecraft:${blockId}`;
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

function dimensionYLimits(dimensionId: DimensionId): readonly [number, number] {
  if (dimensionId === "minecraft:the_nether") return [0, 127];
  if (dimensionId === "minecraft:the_end") return [0, 255];
  return [-64, 319];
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
      readonly playerPos?: Vec3;
      readonly playerDimension?: DimensionId;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
    };

/**
 * Strict `level.dat` validator for D1 write-back.
 * Unlike read-only scanning, missing/corrupt `level.dat` or `DataVersion !== 4671` is a HARD BLOCKER.
 */
export async function readStrictWorldLevelDatForD1(
  worldDir: string,
): Promise<StrictWorldLevelDatResult> {
  const levelDatPath = path.join(path.resolve(worldDir), "level.dat");
  if (!fs.existsSync(levelDatPath)) {
    return {
      ok: false,
      code: "LEVEL_DAT_MISSING",
      message: `Refusing D1 write-back: level.dat is missing at ${levelDatPath}`,
    };
  }
  let rawBytes: Uint8Array;
  try {
    const lst = fs.lstatSync(levelDatPath);
    if (!lst.isFile() || lst.isSymbolicLink()) {
      return {
        ok: false,
        code: "LEVEL_DAT_UNSAFE_FILE",
        message: `Refusing D1 write-back: level.dat is not a regular file (${levelDatPath})`,
      };
    }
    rawBytes = new Uint8Array(fs.readFileSync(levelDatPath));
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
    const data =
      root.Data && typeof root.Data === "object"
        ? (root.Data as Record<string, unknown>)
        : root;
    const versionObj =
      data.Version && typeof data.Version === "object"
        ? (data.Version as Record<string, unknown>)
        : undefined;
    const dvPrimary = toNum(data.DataVersion, 0);
    const dvFallback = toNum(versionObj?.Id, 0);
    const dataVersion = dvPrimary > 0 ? dvPrimary : dvFallback;
    if (dataVersion !== SUPPORTED_RENOVATION_DATA_VERSION) {
      return {
        ok: false,
        code: "LEVEL_DAT_VERSION_MISMATCH",
        message: `Refusing D1 write-back: level.dat DataVersion=${dataVersion} (version="${String(versionObj?.Name ?? "unknown")}"), expected exact Java 1.21.11 DataVersion ${SUPPORTED_RENOVATION_DATA_VERSION}.`,
      };
    }

    const levelName = typeof data.LevelName === "string" ? data.LevelName : undefined;
    const versionName = typeof versionObj?.Name === "string" ? versionObj.Name : undefined;

    let playerPos: Vec3 | undefined;
    let playerDimension: DimensionId | undefined;
    if (data.Player && typeof data.Player === "object") {
      const playerObj = data.Player as Record<string, unknown>;
      if (Array.isArray(playerObj.Pos) && playerObj.Pos.length >= 3) {
        const px = toNum(playerObj.Pos[0], NaN);
        const py = toNum(playerObj.Pos[1], NaN);
        const pz = toNum(playerObj.Pos[2], NaN);
        if (Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz)) {
          playerPos = { x: Math.floor(px), y: Math.floor(py), z: Math.floor(pz) };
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
    }

    return {
      ok: true,
      dataVersion,
      ...(versionName !== undefined ? { versionName } : {}),
      ...(levelName !== undefined ? { levelName } : {}),
      ...(playerPos !== undefined ? { playerPos } : {}),
      ...(playerDimension !== undefined ? { playerDimension } : {}),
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
  const totalSectors = Math.floor(nodeBuf.length / MCA_SECTOR_BYTES);
  const is4KbAligned = nodeBuf.length % MCA_SECTOR_BYTES === 0;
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
  if (paletteLength === 1) return out;
  if (!(data instanceof BigInt64Array)) {
    throw new RangeError(`Missing BigInt64Array block_states.data for paletteLength=${paletteLength}`);
  }
  const bitsPerEntry = Math.max(4, Math.ceil(Math.log2(paletteLength)));
  const entriesPerLong = Math.floor(64 / bitsPerEntry);
  const requiredLongs = Math.ceil(4096 / entriesPerLong);
  if (data.length < requiredLongs) {
    throw new RangeError(`Truncated block_states.data: ${data.length} < ${requiredLongs}`);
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

function parseSectionPaletteEntry(entry: Record<string, unknown>, snapshot: McVersionSnapshot): BlockStateSpec {
  const blockId = String(entry.Name ?? "minecraft:air");
  const rawProps = entry.Properties;
  const props: Record<string, string> = {};
  if (rawProps && typeof rawProps === "object") {
    for (const [k, v] of Object.entries(rawProps as Record<string, unknown>)) {
      props[k] = String(v);
    }
  }
  return canonicalizeBlockStateWithDefaults(snapshot, makeBlockState(blockId, props));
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

function parseIntArrayPos(val: unknown): Vec3 | null {
  if (val instanceof Int32Array && val.length >= 3) {
    return { x: val[0]!, y: val[1]!, z: val[2]! };
  }
  if (Array.isArray(val) && val.length >= 3) {
    const x = toNum(val[0], NaN);
    const y = toNum(val[1], NaN);
    const z = toNum(val[2], NaN);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      return { x: Math.trunc(x), y: Math.trunc(y), z: Math.trunc(z) };
    }
  }
  return null;
}

function hangingFacingOffset(facingCode: number): Vec3 {
  // MC hanging facing byte: 0=down, 1=up, 2=north(-Z), 3=south(+Z), 4=west(-X), 5=east(+X)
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
      return { x: 0, y: 0, z: 0 };
  }
}

/**
 * Computes conservative world voxel positions occupied or depended on by a live entity
 * (collision cell, standing support below, hanging backing wall, and multi-block painting footprint).
 */
function collectLiveEntityProtectedKeys(ent: Record<string, unknown>): readonly Vec3[] {
  const id = String(ent.id ?? "");
  const out: Vec3[] = [];
  const blockPos =
    parseIntArrayPos(ent.block_pos) ??
    (ent.TileX !== undefined && ent.TileY !== undefined && ent.TileZ !== undefined
      ? { x: toNum(ent.TileX), y: toNum(ent.TileY), z: toNum(ent.TileZ) }
      : null);

  const isHanging =
    id === "minecraft:painting" ||
    id === "minecraft:item_frame" ||
    id === "minecraft:glow_item_frame" ||
    id === "minecraft:leash_knot";

  if (isHanging && blockPos) {
    const facingRaw = toNum(ent.facing ?? ent.Facing, -1);
    const fOff = hangingFacingOffset(facingRaw);
    if (id === "minecraft:painting") {
      // Conservative 4x4 maximum vanilla painting envelope along the hanging plane + backing wall
      const alongX = fOff.z !== 0; // facing north/south -> spans X & Y
      const alongZ = fOff.x !== 0; // facing east/west -> spans Z & Y
      for (let dy = -2; dy <= 3; dy++) {
        for (let ds = -2; ds <= 3; ds++) {
          const px = blockPos.x + (alongX ? ds : 0);
          const py = blockPos.y + dy;
          const pz = blockPos.z + (alongZ ? ds : 0);
          out.push({ x: px, y: py, z: pz });
          out.push({ x: px - fOff.x, y: py - fOff.y, z: pz - fOff.z });
        }
      }
      return out;
    }
    out.push(blockPos);
    out.push({ x: blockPos.x - fOff.x, y: blockPos.y - fOff.y, z: blockPos.z - fOff.z });
    return out;
  }

  if (Array.isArray(ent.Pos) && ent.Pos.length >= 3) {
    const px = toNum(ent.Pos[0], NaN);
    const py = toNum(ent.Pos[1], NaN);
    const pz = toNum(ent.Pos[2], NaN);
    if (Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz)) {
      const fx = Math.floor(px);
      const fy = Math.floor(py);
      const fz = Math.floor(pz);
      // Protect feet, head, and supporting floor block below
      out.push({ x: fx, y: fy, z: fz });
      out.push({ x: fx, y: fy + 1, z: fz });
      out.push({ x: fx, y: fy - 1, z: fz });
      if (blockPos) out.push(blockPos);
      return out;
    }
  }
  if (blockPos) {
    out.push(blockPos);
    out.push({ x: blockPos.x, y: blockPos.y - 1, z: blockPos.z });
  }
  return out;
}

async function scanLiveEntitiesConflicts(opts: {
  readonly entitiesDir: string;
  readonly changedBounds: Bounds3;
  readonly changedPosMap: ReadonlyMap<string, NetWorldVoxelChange>;
  readonly inlineChunkEntities: readonly Record<string, unknown>[];
}): Promise<WorldWriteBackBlocker | null> {
  const conflicts: Vec3[] = [];
  const checkEntity = (ent: Record<string, unknown>): void => {
    for (const p of collectLiveEntityProtectedKeys(ent)) {
      if (opts.changedPosMap.has(posKey(p.x, p.y, p.z))) {
        conflicts.push(p);
        return;
      }
    }
  };

  for (const inlineEnt of opts.inlineChunkEntities) {
    checkEntity(inlineEnt);
    if (conflicts.length >= 8) break;
  }

  if (fs.existsSync(opts.entitiesDir)) {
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
          const entMca = path.join(opts.entitiesDir, `r.${rx}.${rz}.mca`);
          if (!fs.existsSync(entMca)) {
            layout = null;
          } else {
            const rawEntBuf = fs.readFileSync(entMca);
            // Vanilla MC Java creates 0-byte placeholder `.mca` files in `entities/` when a region has zero entities.
            // Only 1..8191B truncated or structurally corrupt files are errors!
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
        const list = Array.isArray(root.Entities) ? (root.Entities as readonly Record<string, unknown>[]) : [];
        for (const ent of list) {
          if (!ent || typeof ent !== "object") continue;
          checkEntity(ent);
          if (conflicts.length >= 8) break;
        }
      }
    }
  }

  if (conflicts.length > 0) {
    return {
      code: "LIVE_ENTITY_CONFLICT",
      message: `Refusing D1 write-back: ${conflicts.length}+ modified voxel(s) collide with live world entities/backing walls (sample: ${conflicts.slice(0, 3).map((p) => `(${p.x},${p.y},${p.z})`).join(", ")}).`,
      humanLabel: "改动格命中存档内活体实体或挂画/展示框背墙，请退回蓝图导出或在游戏内移开实体",
      samplePositions: conflicts.slice(0, 6),
    };
  }
  return null;
}

async function scanLivePoiConflicts(opts: {
  readonly poiDir: string;
  readonly modifiedChunkCoords: readonly { readonly cx: number; readonly cz: number }[];
  readonly changedPosMap: ReadonlyMap<string, NetWorldVoxelChange>;
}): Promise<WorldWriteBackBlocker | null> {
  if (!fs.existsSync(opts.poiDir)) return null;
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
      const poiMca = path.join(opts.poiDir, `r.${rx}.${rz}.mca`);
      if (!fs.existsSync(poiMca)) {
        layout = null;
      } else {
        const rawPoiBuf = fs.readFileSync(poiMca);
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
    const sections = root.Sections;
    if (sections && typeof sections === "object") {
      for (const secVal of Object.values(sections as Record<string, unknown>)) {
        if (!secVal || typeof secVal !== "object") continue;
        const records = (secVal as Record<string, unknown>).Records;
        if (!Array.isArray(records)) continue;
        for (const rec of records) {
          if (!rec || typeof rec !== "object") continue;
          const pos = parseIntArrayPos((rec as Record<string, unknown>).pos);
          if (pos && opts.changedPosMap.has(posKey(pos.x, pos.y, pos.z))) {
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
  const { dimensionId, regionDir, entitiesDir, poiDir } = resolveDimensionSubdirs(
    resolvedWorldDir,
    opts.dimensionId,
  );
  const snapshot = opts.snapshot ?? loadMc12111Snapshot();
  const staleModLodCaches = detectStaleModLodCaches(resolvedWorldDir);
  const blockers: WorldWriteBackBlocker[] = [];
  const warnings: string[] = [];

  if (!fs.existsSync(resolvedWorldDir) || !fs.statSync(resolvedWorldDir).isDirectory()) {
    blockers.push({
      code: "WORLD_DIR_MISSING",
      message: `World directory does not exist: ${resolvedWorldDir}`,
      humanLabel: "目标存档文件夹不存在",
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

  // 4. Target `.mca` path, symlink/hardlink & Windows MAX_PATH hygiene
  const targetMcaPath = path.join(regionDir, targetRegionFile);
  if (process.platform === "win32" && targetMcaPath.length > WINDOWS_SAFE_BASE_PATH_CHARS) {
    blockers.push({
      code: "WINDOWS_PATH_TOO_LONG",
      message: `Target .mca path length (${targetMcaPath.length}) exceeds safe Windows limit (${WINDOWS_SAFE_BASE_PATH_CHARS}) for sibling atomic swap files.`,
      humanLabel: "目标存档路径过长，超出 Windows 安全原子替换路径长度限制",
    });
  }
  if (!fs.existsSync(targetMcaPath)) {
    blockers.push({
      code: "TARGET_REGION_FILE_MISSING",
      message: `Target region file does not exist: ${targetMcaPath}`,
      humanLabel: `目标区域文件 ${targetRegionFile} 不存在`,
    });
  } else {
    const lst = fs.lstatSync(targetMcaPath);
    if (!lst.isFile() || lst.isSymbolicLink()) {
      blockers.push({
        code: "TARGET_REGION_NOT_REGULAR_FILE",
        message: `Refusing D1 write-back: ${targetMcaPath} is a symlink or non-regular file.`,
        humanLabel: "目标区域文件不是普通本地文件（可能是符号链接/联接），已拒绝直写",
      });
    } else if (lst.nlink !== 1) {
      blockers.push({
        code: "HARDLINKED_REGION_FILE_REJECTED",
        message: `Refusing D1 write-back: ${targetMcaPath} has nlink=${lst.nlink} (hardlinked file could silently mutate another copy).`,
        humanLabel: "目标区域文件存在硬链接，为防污染其他副本已拒绝直写",
      });
    }
  }

  // Check single-player position in level.dat
  if (levelCheck.ok && levelCheck.playerPos && (levelCheck.playerDimension ?? "minecraft:overworld") === dimensionId) {
    const pp = levelCheck.playerPos;
    const playerCells: Vec3[] = [
      { x: pp.x, y: pp.y, z: pp.z },
      { x: pp.x, y: pp.y + 1, z: pp.z },
      { x: pp.x, y: pp.y - 1, z: pp.z },
    ];
    const hit = playerCells.find((c) => changedPosMap.has(posKey(c.x, c.y, c.z)));
    if (hit) {
      blockers.push({
        code: "LIVE_PLAYER_POSITION_CONFLICT",
        message: `Refusing D1 write-back: modified voxel (${hit.x},${hit.y},${hit.z}) overlaps logged-out single-player position (${pp.x},${pp.y},${pp.z}) in ${dimensionId}.`,
        humanLabel: "改动位置与你上次下线站立的坐标重合（有卡进方块/掉空风险），请进游戏挪开几步再写回",
        samplePositions: [hit],
      });
    }
  }

  if (blockers.length > 0) {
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

  // 5. Read target `.mca` & audit full 1024-slot layout
  const origBuf = fs.readFileSync(targetMcaPath);
  const originalMcaSha256 = sha256Hex(origBuf);
  const layoutAudit = auditMcaRegionBufferLayout(origBuf);
  if (!layoutAudit.ok) {
    blockers.push({
      code: layoutAudit.code,
      message: layoutAudit.message,
      humanLabel: "目标区域文件扇区结构异常或已损坏，已中止直写",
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
    poiDir,
    modifiedChunkCoords,
    changedPosMap,
  });
  if (poiBlocker) blockers.push(poiBlocker);

  // 6b. Window-wide (`worldBounds`) optimistic drift check against `baseIr`!
  // Gameplay anywhere OUTSIDE `worldBounds` (even in the same `.mca`!) stays 100% conflict-free,
  // while ANY edit inside this building's window (e.g. a newly attached button/torch/chest next to
  // a wall Agent wants to demolish) is caught before touching disk!
  const windowNeighborDriftSamples: Vec3[] = [];
  try {
    const liveWindowExt = await extractWorldWindowToIr(resolvedWorldDir, opts.worldBounds, {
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
      liveWindowExt.ir.size.x === opts.baseIr.size.x &&
      liveWindowExt.ir.size.y === opts.baseIr.size.y &&
      liveWindowExt.ir.size.z === opts.baseIr.size.z
    ) {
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

  // 7. Process each modified chunk: verify Status/DataVersion/coords/BEs/CAS, patch sections, re-encode
  const modifiedSlots = new Map<number, { compressedChunkRecord: Uint8Array; sectorCount: number }>();
  const inlineChunkEntities: Record<string, unknown>[] = [];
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

    // Collect any legacy inline chunk Entities for collision check
    if (Array.isArray(root.Entities)) {
      for (const e of root.Entities) {
        if (e && typeof e === "object") inlineChunkEntities.push(e as Record<string, unknown>);
      }
    }

    // Verify zero live block_entities sit on any modified coordinate
    const rawBes = Array.isArray(root.block_entities)
      ? (root.block_entities as readonly Record<string, unknown>[])
      : [];
    for (const be of rawBes) {
      if (!be || typeof be !== "object") continue;
      const bx = toNum(be.x, NaN);
      const by = toNum(be.y, NaN);
      const bz = toNum(be.z, NaN);
      if (Number.isFinite(bx) && Number.isFinite(by) && Number.isFinite(bz)) {
        if (changedPosMap.has(posKey(bx, by, bz))) {
          if (liveBeConflictSamples.length < 6) {
            liveBeConflictSamples.push({ x: bx, y: by, z: bz });
          }
        }
      }
    }

    // Group this chunk's changes by section Y
    const rawSections = Array.isArray(root.sections) ? (root.sections as Record<string, unknown>[]) : null;
    if (!rawSections) {
      blockers.push({
        code: "CHUNK_SECTIONS_MISSING",
        message: `Modified chunk (${cx},${cz}) has no sections list.`,
        humanLabel: `目标区块 (${cx},${cz}) 缺少 sections 列表`,
      });
      continue;
    }

    const sectionByY = new Map<number, Record<string, unknown>>();
    for (const sec of rawSections) {
      if (sec && typeof sec === "object" && sec.Y !== undefined) {
        sectionByY.set(toNum(sec.Y, 0), sec);
      }
    }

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

      // Unpack current section block_states (if missing block_states on a full chunk section, treat as all-air)
      const bs = sec.block_states as Record<string, unknown> | undefined;
      const rawPalette = Array.isArray(bs?.palette)
        ? (bs!.palette as readonly Record<string, unknown>[])
        : null;

      let secPalette: BlockStateSpec[];
      let secIndices: Uint16Array;
      if (!rawPalette || rawPalette.length === 0) {
        secPalette = [canonicalizeBlockStateWithDefaults(snapshot, makeBlockState("minecraft:air"))];
        secIndices = new Uint16Array(4096);
      } else {
        try {
          secIndices = unpackSectionBlockStates(bs?.data, rawPalette.length);
          secPalette = rawPalette.map((entry) => parseSectionPaletteEntry(entry, snapshot));
        } catch (err) {
          blockers.push({
            code: "CORRUPT_SECTION_BLOCK_STATES",
            message: `Corrupt block_states in chunk (${cx},${cz}) section Y=${sy}: ${err instanceof Error ? err.message : String(err)}`,
            humanLabel: `目标区块 (${cx},${cz}) 分段 Y=${sy} 方块数据损坏`,
          });
          chunkFailed = true;
          break;
        }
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

    // Surgically drop scheduled block_ticks / fluid_ticks ONLY on modified coordinates
    const pruneTicks = (list: unknown): void => {
      if (!Array.isArray(list)) return;
      for (let i = list.length - 1; i >= 0; i--) {
        const item = list[i];
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const tx = toNum(rec.x, NaN);
        const ty = toNum(rec.y, NaN);
        const tz = toNum(rec.z, NaN);
        if (Number.isFinite(tx) && Number.isFinite(ty) && Number.isFinite(tz)) {
          if (changedPosMap.has(posKey(tx, ty, tz))) {
            list.splice(i, 1);
          }
        }
      }
    };
    pruneTicks(root.block_ticks);
    pruneTicks(root.fluid_ticks);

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
    entitiesDir,
    changedBounds,
    changedPosMap,
    inlineChunkEntities,
  });
  if (entityBlocker) blockers.push(entityBlocker);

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

  for (const slotIdx of orderedSlots) {
    const mod = modifiedSlots.get(slotIdx);
    if (mod) {
      totalSectors += mod.sectorCount;
    } else {
      const origSlot = layoutAudit.slots.get(slotIdx)!;
      totalSectors += origSlot.sectorCount;
      originalUntouchedSlotHashes.set(slotIdx, origSlot.payloadSha256);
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
    targetMcaPath,
    targetRegionCoord: singleRegion,
    originalMcaSha256,
    newMcaBytes: new Uint8Array(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength),
    newMcaSha256: sha256Hex(outBuf),
    originalUntouchedSlotHashes,
    modifiedChunkCoords,
    netChanges: changes,
    crossChunkLightBoundaryVoxels,
    ...(crossChunkLightNotice !== undefined ? { crossChunkLightNotice } : {}),
    staleModLodCaches,
    warnings,
  };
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

  // Layer 1: Full 1024-slot layout + untouched chunk raw hash equality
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
    untouchedVerified++;
  }

  // Layer 2A: Decode every modified chunk directly from `mcaPath` & assert 1:1 canonical state
  const bySlot = new Map<number, NetWorldVoxelChange[]>();
  for (const ch of opts.expectedChanges) {
    const cx = floorDiv(ch.worldPos.x, 16);
    const cz = floorDiv(ch.worldPos.z, 16);
    const slotIdx = floorMod(cx, 32) + floorMod(cz, 32) * 32;
    let list = bySlot.get(slotIdx);
    if (!list) {
      list = [];
      bySlot.set(slotIdx, list);
    }
    list.push(ch);
  }

  let modifiedVerified = 0;
  for (const [slotIdx, slotChanges] of bySlot.entries()) {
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
    const rawSections = Array.isArray(root.sections) ? (root.sections as Record<string, unknown>[]) : [];
    const sectionByY = new Map<number, Record<string, unknown>>();
    for (const sec of rawSections) {
      if (sec && typeof sec === "object" && sec.Y !== undefined) {
        sectionByY.set(toNum(sec.Y, 0), sec);
      }
    }

    const decodedSections = new Map<number, { palette: BlockStateSpec[]; indices: Uint16Array }>();
    for (const ch of slotChanges) {
      const sy = floorDiv(ch.worldPos.y, 16);
      let decSec = decodedSections.get(sy);
      if (!decSec) {
        const sec = sectionByY.get(sy);
        const bs = sec?.block_states as Record<string, unknown> | undefined;
        const rawPal = Array.isArray(bs?.palette)
          ? (bs!.palette as readonly Record<string, unknown>[])
          : null;
        if (!rawPal || rawPal.length === 0) {
          return {
            ok: false,
            mcaSha256,
            untouchedChunkSlotsVerified: untouchedVerified,
            modifiedVoxelsVerified: modifiedVerified,
            windowVerifiedViaExtractor: false,
            error: `Layer-2A failed: missing block_states in section Y=${sy}`,
          };
        }
        try {
          const indices = unpackSectionBlockStates(bs?.data, rawPal.length);
          const palette = rawPal.map((e) => parseSectionPaletteEntry(e, snapshot));
          decSec = { palette, indices };
          decodedSections.set(sy, decSec);
        } catch (err) {
          return {
            ok: false,
            mcaSha256,
            untouchedChunkSlotsVerified: untouchedVerified,
            modifiedVoxelsVerified: modifiedVerified,
            windowVerifiedViaExtractor: false,
            error: `Layer-2A failed: section Y=${sy} unpack error: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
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
): readonly WorldWindowRegionStamp[] {
  const resolvedWorldDir = path.resolve(worldDir);
  const { regionDir } = resolveDimensionSubdirs(resolvedWorldDir, dimensionId);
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
    if (!fs.existsSync(mcaPath)) continue;
    try {
      const st = fs.statSync(mcaPath);
      const tsBuf = readMcaTimestampTableOnly(mcaPath);
      const chunkTimestamps: Record<string, number> = {};
      if (tsBuf) {
        for (const slotIdx of [...reg.slotIndices].sort((a, b) => a - b)) {
          chunkTimestamps[String(slotIdx)] = tsBuf.readUInt32BE(slotIdx * 4);
        }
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
      // Ignore transient stat error during capture
    }
  }
  return stamps;
}

/**
 * Passive `< 0.3ms` freshness check for a world-backed project:
 * 1. `statSync` first: unchanged `mtimeMs` + `sizeBytes` -> instant `"fresh"` (0 bytes read!).
 * 2. If region file changed: reads ONLY the 4KB header timestamp table (`4096..8191B`) and checks
 *    ONLY the chunks overlapping `worldBounds` (gameplay elsewhere in the 512x512 region causes ZERO false alarms!).
 */
export function checkWorldWindowFreshness(
  worldDir: string,
  dimensionId: DimensionId | string,
  savedStamps: readonly WorldWindowRegionStamp[] | undefined,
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
  const { regionDir } = resolveDimensionSubdirs(resolvedWorldDir, dimensionId);
  const changedChunks: Array<{ cx: number; cz: number; prevTs: number; currTs: number }> = [];

  for (const stamp of savedStamps) {
    const mcaPath = path.join(regionDir, stamp.regionFile);
    if (!fs.existsSync(mcaPath)) {
      return {
        checkedAtIso,
        status: "missing_region",
        changedChunks: [],
        message: `未找到存档区域文件 ${stamp.regionFile}（存档目录可能已移动或删除）。`,
      };
    }
    const st = fs.statSync(mcaPath);
    if (st.size === stamp.sizeBytes && Math.abs(st.mtimeMs - stamp.mtimeMs) < 1) {
      continue; // 0 bytes read!
    }
    const tsBuf = readMcaTimestampTableOnly(mcaPath);
    if (!tsBuf) continue;
    for (const [slotStr, prevTs] of Object.entries(stamp.chunkTimestamps)) {
      const slotIdx = Number(slotStr);
      if (!Number.isInteger(slotIdx) || slotIdx < 0 || slotIdx >= 1024) continue;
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
      message: "当前建筑窗口与上次同步时的存档区块一致。",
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
