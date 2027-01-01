/**
 * Milestone D1 Gate 3 transactional write-back engine (hardened for Codex P0-01/02/04/05/06/08, P1-11/12):
 * - Two-step `preview` -> `commit` bound by cryptographic `previewDigest` + `worldIdentityFingerprint`
 *   (and single-use `confirmationNonce` managed by `ProjectStore`); NEVER leaks `livePreviewDigest` on mismatch.
 * - Realpath containment across `worldDir`, dimension subdirs, `regionDir`, `targetMcaPath`, and `level.dat`
 *   so Windows directory junctions or symlinks can NEVER redirect writes outside the locked physical world.
 * - Never trusts absolute paths stored inside `journal.json`: reconstructs ALL tx/backup/target/temp paths
 *   strictly from the current project's trusted `projectDir`, `projectId`, `worldSource`, `txId`, and
 *   validated `targetRegionFile` (`/^r\.-?\d+\.-?\d+\.mca$/`), halting with `JOURNAL_PROJECT_MISMATCH`
 *   without touching a single file on any discrepancy.
 * - Corrupt/truncated `journal.json` surfaces as a blocking `manual_intervention_required` transaction.
 * - TOCTOU 3rd-version preservation before swap, displaced-file verification after swap (`displaced_live_<txId>.mca`),
 *   exclusive create-only (`O_CREAT | O_EXCL`) missing-target restore, single-read verified rollback with
 *   explicit `"rolling_back"` persisted phase, P0-08 rollback `level.dat` version & single-player AABB check,
 *   and strict cleanup-after-verification ordering.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { inflateSync } from "node:zlib";
import * as NBT from "nbtify";
import {
  normalizeDimensionId,
  type Bounds3,
  type CanonicalVoxelIR,
  type DimensionId,
  type ProjectId,
  type Vec3,
  type WorldWriteBackBlocker,
  type WorldWriteBackJournal,
  type WorldWriteBackPreview,
  type WorldWriteBackReceipt,
  type WorldWriteBackTxPhase,
} from "@renoblock/contracts";
import {
  auditLiveWorldSafetyForRollback,
  auditMcaRegionBufferLayout,
  gunzipConcatSafe,
  isCanonicalAirBlockId,
  prepareSingleRegionWriteBack,
  resolveDimensionSubdirs,
  SUPPORTED_RENOVATION_DATA_VERSION,
  verifyWrittenMcaDualLayer,
  type McVersionSnapshot,
} from "@renoblock/io";
import { assertPathInside } from "./paths.js";
import {
  acquireWorldSessionLock,
  assertRealPathInsideDir,
  fsyncDirSync,
  normalizePathForCompare,
  resolveRealPathWithAncestors,
  writeAndFsyncBytes,
  writeJsonAtomicFsync,
  type WorldSessionLockHandle,
} from "./world-lock.js";

const TX_ID_RE = /^tx_[a-zA-Z0-9_-]{4,64}$/;
const REGION_FILE_RE = /^r\.(-?\d+)\.(-?\d+)\.mca$/;
const VALID_TX_PHASES = new Set<WorldWriteBackTxPhase>([
  "prepared",
  "staged",
  "replacing",
  "rolling_back",
  "committed",
  "aborted",
  "rolled_back",
  "manual_intervention_required",
]);

export type WorldWriteBackDebugFault =
  | "crash_after_prepared"
  | "crash_after_staged"
  | "crash_after_replacing_before_swap"
  | "crash_after_replacing_after_swap"
  | "corrupt_target_after_swap"
  | "crash_after_rolling_back_before_swap"
  | "crash_after_rolling_back_after_swap"
  | "fail_post_commit_state_save";

export interface WorldWriteBackDebugHooks {
  /** Called right after `replacing` journal is persisted and BEFORE pre-swap SHA check + swap. */
  readonly onAfterReplacingBeforeSwap?: (ctx: {
    readonly txId: string;
    readonly targetMcaPath: string;
    readonly sameVolBackupPath: string;
    readonly backupMcaPath: string;
    readonly stagedTmpPath: string;
  }) => void;
  /** Called right after `replaceFileAtomic` succeeds and BEFORE displaced-backup check / live verify. */
  readonly onAfterSwapBeforeVerify?: (ctx: {
    readonly txId: string;
    readonly targetMcaPath: string;
    readonly sameVolBackupPath: string;
    readonly backupMcaPath: string;
  }) => void;
  /** Called right before exclusive `openSync("wx")` in missing-target recovery. */
  readonly onBeforeMissingTargetRestoreCreate?: (targetMcaPath: string) => void;
  /** Called after backup single-read verification during rollback, BEFORE `replaceFileAtomic`. */
  readonly onRollbackAfterReadBeforeSwap?: (ctx: {
    readonly backupMcaPath: string;
    readonly targetMcaPath: string;
  }) => void;
}

export interface TrustedWorldSourceContext {
  readonly worldDir: string;
  readonly dimensionId: DimensionId;
  readonly bounds: Bounds3;
}

export interface WorldWriteBackRecoveryResult {
  readonly txId: string;
  readonly previousPhase: WorldWriteBackJournal["phase"];
  readonly finalPhase: WorldWriteBackJournal["phase"];
  readonly targetMcaPath: string;
  readonly liveSha256: string | null;
  readonly note: string;
  readonly journal: WorldWriteBackJournal;
}

export interface WorldWriteBackRollbackResult {
  readonly txId: string;
  readonly projectId: ProjectId;
  readonly targetMcaPath: string;
  readonly restoredSha256: string;
  readonly rolledBackAtIso: string;
  readonly journal: WorldWriteBackJournal;
}

interface ReconstructedTxPaths {
  readonly txDir: string;
  readonly journalPath: string;
  readonly realWorldDir: string;
  readonly realRegionDir: string;
  readonly targetRegionFile: string;
  readonly targetRegionCoord: { readonly rx: number; readonly rz: number };
  readonly targetMcaPath: string;
  readonly backupMcaPath: string;
  readonly stagedTmpPath: string;
  readonly sameVolBackupPath: string;
  readonly sameVolRollbackBackupPath: string;
  readonly displacedLivePath: string;
}

interface ParsedLevelDatInfo {
  readonly dataVersion: number | null;
  readonly versionId: number | null;
  readonly versionName?: string;
  readonly levelName?: string;
  readonly seedToken: string;
  readonly playerPosRaw?: readonly [number, number, number];
  readonly playerDimension?: DimensionId;
}

function sha256Bytes(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function sha256File(filePath: string): string {
  return sha256Bytes(fs.readFileSync(filePath));
}

function floorDiv(n: number, d: number): number {
  return Math.floor(n / d);
}

function floorMod(n: number, d: number): number {
  return ((n % d) + d) % d;
}

function toNum(v: unknown, fallback = NaN): number {
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  if (v && typeof v === "object" && "valueOf" in v) {
    const prim = (v as { valueOf(): unknown }).valueOf();
    if (typeof prim === "number") return prim;
    if (typeof prim === "bigint") return Number(prim);
  }
  return fallback;
}

function getWorldBackupsDir(projectDir: string): string {
  return assertPathInside(projectDir, path.join(projectDir, "world_backups"));
}

function assertValidTxId(txId: unknown): string {
  if (typeof txId !== "string" || !txId.trim()) {
    throw new Error("WRITEBACK_TX_ID_REQUIRED: Explicit non-empty string `txId` is required.");
  }
  const trimmed = txId.trim();
  if (!TX_ID_RE.test(trimmed)) {
    throw new Error(`INVALID_TX_ID: Unsafe transaction ID "${trimmed}"`);
  }
  return trimmed;
}

function getTxDir(projectDir: string, txId: string): string {
  const cleanTxId = assertValidTxId(txId);
  const backupsDir = getWorldBackupsDir(projectDir);
  return assertPathInside(backupsDir, path.join(backupsDir, cleanTxId));
}

function getJournalPath(projectDir: string, txId: string): string {
  return path.join(getTxDir(projectDir, txId), "journal.json");
}

export function allocateWorldWriteBackTxId(): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const rand = crypto.randomBytes(4).toString("hex");
  return `tx_${stamp}_${rand}`;
}

/**
 * Verifies that `worldDir`, `level.dat`, `session.lock`, dimension subdirs (`region`, `entities`, `poi`),
 * and any existing `.mca` files overlapping `worldBounds` resolve strictly inside `realpath(worldDir)`
 * without Windows directory junctions or symlinks (P0-01).
 */
export function assertWorldWriteBackPathsSafe(opts: {
  readonly worldDir: string;
  readonly dimensionId: DimensionId;
  readonly worldBounds?: Bounds3;
  readonly targetRegionFile?: string;
}): {
  readonly realWorldDir: string;
  readonly realRegionDir: string;
} {
  const resolvedWorld = path.resolve(opts.worldDir);
  if (!fs.existsSync(resolvedWorld) || !fs.statSync(resolvedWorld).isDirectory()) {
    throw new Error(`WORLD_DIR_MISSING: World directory does not exist: ${resolvedWorld}`);
  }
  const realWorldDir = fs.realpathSync(resolvedWorld);

  // Check level.dat & session.lock (if present) are regular non-symlink files inside realWorldDir
  for (const leaf of ["level.dat", "session.lock"]) {
    const p = path.join(realWorldDir, leaf);
    try {
      const lst = fs.lstatSync(p);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new Error(`WORLD_PATH_SYMLINK_ESCAPE: ${leaf} is not a regular file (${p}).`);
      }
      assertRealPathInsideDir(realWorldDir, p, { errorCode: "WORLD_PATH_SYMLINK_ESCAPE" });
      if (leaf === "session.lock" && typeof lst.nlink === "number" && lst.nlink !== 1) {
        throw new Error(
          `SESSION_LOCK_HARDLINK_REJECTED: session.lock has hardlink count ${lst.nlink} (expected 1).`,
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
  }

  const subdirs = resolveDimensionSubdirs(realWorldDir, opts.dimensionId);
  const realRegionDir = assertRealPathInsideDir(realWorldDir, subdirs.regionDir, {
    errorCode: "WORLD_PATH_SYMLINK_ESCAPE",
  });
  for (const auxDir of [subdirs.entitiesDir, subdirs.poiDir]) {
    if (fs.existsSync(auxDir)) {
      assertRealPathInsideDir(realWorldDir, auxDir, { errorCode: "WORLD_PATH_SYMLINK_ESCAPE" });
    }
  }

  const checkRegionMca = (regionFile: string): void => {
    const m = REGION_FILE_RE.exec(regionFile);
    if (!m) {
      throw new Error(`WORLD_PATH_SYMLINK_ESCAPE: Invalid region filename "${regionFile}".`);
    }
    const mcaPath = path.join(realRegionDir, regionFile);
    try {
      const lst = fs.lstatSync(mcaPath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new Error(`WORLD_PATH_SYMLINK_ESCAPE: Region file "${mcaPath}" is not a regular file.`);
      }
      assertRealPathInsideDir(realWorldDir, mcaPath, { errorCode: "WORLD_PATH_SYMLINK_ESCAPE" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
  };

  if (opts.targetRegionFile) {
    checkRegionMca(opts.targetRegionFile);
  }
  if (opts.worldBounds) {
    const minRx = floorDiv(floorDiv(opts.worldBounds.min.x, 16), 32);
    const maxRx = floorDiv(floorDiv(opts.worldBounds.max.x, 16), 32);
    const minRz = floorDiv(floorDiv(opts.worldBounds.min.z, 16), 32);
    const maxRz = floorDiv(floorDiv(opts.worldBounds.max.z, 16), 32);
    const span = (maxRx - minRx + 1) * (maxRz - minRz + 1);
    if (span <= 64) {
      for (let rx = minRx; rx <= maxRx; rx++) {
        for (let rz = minRz; rz <= maxRz; rz++) {
          checkRegionMca(`r.${rx}.${rz}.mca`);
        }
      }
    }
  }

  return { realWorldDir, realRegionDir };
}

/**
 * Self-contained strict `level.dat` parser for world identity fingerprinting & P0-08 rollback safety
 * (extracts raw float `Data.Player.Pos`, exact `Data.DataVersion` AND `Data.Version.Id`, and local seed token).
 * Coordinator may unify with `@renoblock/io` after parallel merge if desired.
 */
async function readLevelDatDetailed(realWorldDir: string): Promise<ParsedLevelDatInfo> {
  const levelDatPath = assertRealPathInsideDir(realWorldDir, path.join(realWorldDir, "level.dat"), {
    errorCode: "WORLD_PATH_SYMLINK_ESCAPE",
  });
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(levelDatPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new Error(`LEVEL_DAT_MISSING: level.dat is missing at ${levelDatPath}`);
    }
    throw err;
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`LEVEL_DAT_UNSAFE_FILE: level.dat is not a regular file (${levelDatPath})`);
  }
  const rawBytes = new Uint8Array(fs.readFileSync(levelDatPath));
  const inflated =
    rawBytes.length >= 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b
      ? gunzipConcatSafe(rawBytes, 32 * 1024 * 1024)
      : rawBytes;
  const parsed = await NBT.read(inflated, {
    endian: "big",
    compression: null,
    bedrockLevel: false,
  });
  const root = parsed.data as Record<string, unknown>;
  const data =
    root.Data && typeof root.Data === "object" ? (root.Data as Record<string, unknown>) : root;
  const versionObj =
    data.Version && typeof data.Version === "object"
      ? (data.Version as Record<string, unknown>)
      : undefined;

  const dvPrimary = toNum(data.DataVersion, NaN);
  const dvVersionId = toNum(versionObj?.Id, NaN);
  const dataVersion = Number.isFinite(dvPrimary) ? Math.trunc(dvPrimary) : null;
  const versionId = Number.isFinite(dvVersionId) ? Math.trunc(dvVersionId) : null;
  const versionName = typeof versionObj?.Name === "string" ? versionObj.Name : undefined;
  const levelName = typeof data.LevelName === "string" ? data.LevelName : undefined;

  let seedToken = "none";
  const wgs =
    data.WorldGenSettings && typeof data.WorldGenSettings === "object"
      ? (data.WorldGenSettings as Record<string, unknown>)
      : undefined;
  if (wgs && wgs.seed !== undefined && wgs.seed !== null) {
    seedToken = String(wgs.seed);
  } else if (data.RandomSeed !== undefined && data.RandomSeed !== null) {
    seedToken = String(data.RandomSeed);
  }

  let playerPosRaw: readonly [number, number, number] | undefined;
  let playerDimension: DimensionId | undefined;
  if (data.Player && typeof data.Player === "object") {
    const playerObj = data.Player as Record<string, unknown>;
    if (Array.isArray(playerObj.Pos) && playerObj.Pos.length >= 3) {
      const px = toNum(playerObj.Pos[0], NaN);
      const py = toNum(playerObj.Pos[1], NaN);
      const pz = toNum(playerObj.Pos[2], NaN);
      if (Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz)) {
        playerPosRaw = [px, py, pz];
      }
    }
    if (typeof playerObj.Dimension === "string") {
      try {
        playerDimension = normalizeDimensionId(playerObj.Dimension);
      } catch {
        // leave undefined if exotic non-standard dimension
      }
    } else if (typeof playerObj.Dimension === "number" || playerObj.Dimension instanceof NBT.Int32) {
      const dimNum = toNum(playerObj.Dimension, 0);
      playerDimension =
        dimNum === -1
          ? "minecraft:the_nether"
          : dimNum === 1
            ? "minecraft:the_end"
            : "minecraft:overworld";
    } else if (playerPosRaw) {
      playerDimension = "minecraft:overworld";
    }
  }

  return {
    dataVersion,
    versionId,
    ...(versionName !== undefined ? { versionName } : {}),
    ...(levelName !== undefined ? { levelName } : {}),
    seedToken,
    ...(playerPosRaw !== undefined ? { playerPosRaw } : {}),
    ...(playerDimension !== undefined ? { playerDimension } : {}),
  };
}

/**
 * Computes a local-only stable identity fingerprint for a physical Minecraft world directory.
 * Combines canonical realpath, directory dev/ino identity, DataVersion, and hashed local seed
 * (never emits raw seed; stays constant across normal chunk saves).
 */
export async function computeWorldIdentityFingerprint(worldDir: string): Promise<{
  readonly fingerprint: string;
  readonly realWorldDir: string;
  readonly levelName?: string;
  readonly dataVersion: number | null;
  readonly versionId: number | null;
}> {
  const realWorldDir = fs.realpathSync(path.resolve(worldDir));
  const dirStat = fs.statSync(realWorldDir);
  let levelInfo: ParsedLevelDatInfo | null = null;
  try {
    levelInfo = await readLevelDatDetailed(realWorldDir);
  } catch {
    levelInfo = null;
  }
  const canonical = JSON.stringify({
    realWorldDir: normalizePathForCompare(realWorldDir),
    dev: Number(dirStat.dev ?? 0),
    ino: Number(dirStat.ino ?? 0),
    dataVersion: levelInfo?.dataVersion ?? null,
    versionId: levelInfo?.versionId ?? null,
    seedToken: levelInfo?.seedToken ?? "missing",
  });
  const fingerprint = crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 32);
  return {
    fingerprint,
    realWorldDir,
    ...(levelInfo?.levelName ? { levelName: levelInfo.levelName } : {}),
    dataVersion: levelInfo?.dataVersion ?? null,
    versionId: levelInfo?.versionId ?? null,
  };
}

/**
 * Self-contained 1.16+ non-spanning section block_states unpacker for P0-08 rollback player AABB verification.
 */
function unpackSectionBlockIndex(
  data: unknown,
  paletteLength: number,
  secIdx: number,
): number {
  if (paletteLength <= 1) return 0;
  const bits = Math.max(4, Math.ceil(Math.log2(paletteLength)));
  const valuesPerLong = Math.floor(64 / bits);
  const longIdx = Math.floor(secIdx / valuesPerLong);
  const bitOffset = BigInt((secIdx % valuesPerLong) * bits);
  const mask = (1n << BigInt(bits)) - 1n;
  let word = 0n;
  if (data instanceof BigInt64Array || data instanceof BigUint64Array) {
    if (longIdx >= data.length) return 0;
    word = BigInt.asUintN(64, data[longIdx]!);
  } else if (Array.isArray(data)) {
    if (longIdx >= data.length) return 0;
    const raw = data[longIdx];
    word = BigInt.asUintN(64, typeof raw === "bigint" ? raw : BigInt(toNum(raw, 0)));
  } else {
    return 0;
  }
  return Number((word >> bitOffset) & mask);
}

/** Decodes block IDs at specific world coordinates from an in-memory `.mca` buffer (for P0-08 rollback safety). */
async function readBlocksFromMcaBuffer(
  mcaBuf: Uint8Array,
  targetRegionCoord: { readonly rx: number; readonly rz: number },
  worldPositions: readonly Vec3[],
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const layout = auditMcaRegionBufferLayout(mcaBuf);
  if (!layout.ok) {
    throw new Error(`ROLLBACK_MCA_LAYOUT_INVALID: ${layout.message}`);
  }

  const bySlot = new Map<number, Vec3[]>();
  for (const pos of worldPositions) {
    const cx = floorDiv(pos.x, 16);
    const cz = floorDiv(pos.z, 16);
    const rx = floorDiv(cx, 32);
    const rz = floorDiv(cz, 32);
    if (rx !== targetRegionCoord.rx || rz !== targetRegionCoord.rz) continue;
    const slotIdx = floorMod(cx, 32) + floorMod(cz, 32) * 32;
    let list = bySlot.get(slotIdx);
    if (!list) {
      list = [];
      bySlot.set(slotIdx, list);
    }
    list.push(pos);
  }

  for (const [slotIdx, positions] of bySlot.entries()) {
    const slot = layout.slots.get(slotIdx);
    if (!slot || slot.isExternalMcc) continue;
    const payload = slot.rawSectorBytes.subarray(5, 4 + slot.payloadLength);
    let rawChunk: Uint8Array;
    if (slot.compressionType === 1) {
      rawChunk = gunzipConcatSafe(payload, 32 * 1024 * 1024);
    } else if (slot.compressionType === 2) {
      rawChunk = new Uint8Array(inflateSync(payload));
    } else if (slot.compressionType === 3) {
      rawChunk = payload;
    } else {
      continue;
    }
    const parsed = await NBT.read(rawChunk, {
      endian: "big",
      compression: null,
      bedrockLevel: false,
    });
    const root = parsed.data as Record<string, unknown>;
    const sections = Array.isArray(root.sections) ? (root.sections as Record<string, unknown>[]) : [];
    const secByY = new Map<number, Record<string, unknown>>();
    for (const sec of sections) {
      const sy = toNum(sec.Y, NaN);
      if (Number.isFinite(sy)) secByY.set(Math.trunc(sy), sec);
    }
    for (const pos of positions) {
      const sy = floorDiv(pos.y, 16);
      const sec = secByY.get(sy);
      const key = `${pos.x},${pos.y},${pos.z}`;
      if (!sec) {
        result.set(key, "minecraft:air");
        continue;
      }
      const bs = sec.block_states as Record<string, unknown> | undefined;
      const palette = Array.isArray(bs?.palette) ? (bs!.palette as Record<string, unknown>[]) : [];
      if (palette.length === 0) {
        result.set(key, "minecraft:air");
        continue;
      }
      const secIdx = floorMod(pos.y, 16) * 256 + floorMod(pos.z, 16) * 16 + floorMod(pos.x, 16);
      const pIdx = unpackSectionBlockIndex(bs?.data, palette.length, secIdx);
      const entry = palette[pIdx] ?? palette[0];
      const name = typeof entry?.Name === "string" ? entry.Name : "minecraft:air";
      result.set(key, name);
    }
  }
  return result;
}

/**
 * P0-08 Rollback pre-flight safety verification:
 * 1. Verifies `level.dat` is still exact Java 1.21.11 (`Data.DataVersion === 4671` and matching `Version.Id`).
 * 2. Verifies logged-out single-player `Data.Player.Pos` AABB (width 0.60, height 1.80) does NOT collide
 *    with any non-air block being restored from `backupBuf` that differs from `liveBuf`!
 */
async function verifyRollbackWorldSafety(opts: {
  readonly realWorldDir: string;
  readonly dimensionId: DimensionId;
  readonly targetRegionCoord: { readonly rx: number; readonly rz: number };
  readonly liveBuf: Uint8Array;
  readonly backupBuf: Uint8Array;
}): Promise<void> {
  const levelInfo = await readLevelDatDetailed(opts.realWorldDir);
  if (
    levelInfo.dataVersion !== SUPPORTED_RENOVATION_DATA_VERSION ||
    (levelInfo.versionId !== null && levelInfo.versionId !== SUPPORTED_RENOVATION_DATA_VERSION)
  ) {
    throw new Error(
      `LEVEL_DAT_VERSION_MISMATCH: Refusing rollback because world level.dat DataVersion=${String(levelInfo.dataVersion)} / Version.Id=${String(levelInfo.versionId)} (version="${levelInfo.versionName ?? "unknown"}") is not exact Java 1.21.11 DataVersion ${SUPPORTED_RENOVATION_DATA_VERSION}.`,
    );
  }

  if (levelInfo.playerPosRaw && levelInfo.playerDimension === opts.dimensionId) {
    const [px, py, pz] = levelInfo.playerPosRaw;
    const minX = Math.floor(px - 0.3);
    const maxX = Math.floor(px + 0.3 - 1e-9);
    const minY = Math.floor(py);
    const maxY = Math.floor(py + 1.8 - 1e-9);
    const minZ = Math.floor(pz - 0.3);
    const maxZ = Math.floor(pz + 0.3 - 1e-9);
    const aabbBlocks: Vec3[] = [];
    for (let y = minY; y <= maxY; y++) {
      for (let z = minZ; z <= maxZ; z++) {
        for (let x = minX; x <= maxX; x++) {
          aabbBlocks.push({ x, y, z });
        }
      }
    }
    const [liveBlocks, backupBlocks] = await Promise.all([
      readBlocksFromMcaBuffer(opts.liveBuf, opts.targetRegionCoord, aabbBlocks),
      readBlocksFromMcaBuffer(opts.backupBuf, opts.targetRegionCoord, aabbBlocks),
    ]);
    for (const pos of aabbBlocks) {
      const key = `${pos.x},${pos.y},${pos.z}`;
      const liveId = liveBlocks.get(key) ?? "minecraft:air";
      const restoredId = backupBlocks.get(key) ?? "minecraft:air";
      if (restoredId !== liveId && !isCanonicalAirBlockId(restoredId)) {
        throw new Error(
          `ROLLBACK_PLAYER_POSITION_CONFLICT: Logged-out single-player Pos=(${px.toFixed(2)}, ${py.toFixed(2)}, ${pz.toFixed(2)}) overlaps block (${pos.x},${pos.y},${pos.z}) that rollback would restore from "${liveId}" to "${restoredId}". Move the player clear of this space before rolling back.`,
        );
      }
    }
  }
}

export function computeWorldWriteBackPreviewDigest(params: {
  readonly projectId: ProjectId;
  readonly revision: number;
  readonly worldDir: string;
  readonly worldIdentityFingerprint?: string;
  readonly dimensionId: DimensionId;
  readonly targetRegionFile: string | null;
  readonly originalMcaSha256: string | null;
  readonly newMcaSha256: string | null;
  readonly netChangedVoxels: number;
  readonly modifiedChunkCoords: readonly { readonly cx: number; readonly cz: number }[];
}): string {
  const canonical = JSON.stringify({
    projectId: params.projectId,
    revision: params.revision,
    worldDir: normalizePathForCompare(resolveRealPathWithAncestors(params.worldDir)),
    ...(params.worldIdentityFingerprint ? { worldIdentityFingerprint: params.worldIdentityFingerprint } : {}),
    dimensionId: params.dimensionId,
    targetRegionFile: params.targetRegionFile,
    originalMcaSha256: params.originalMcaSha256,
    newMcaSha256: params.newMcaSha256,
    netChangedVoxels: params.netChangedVoxels,
    modifiedChunkCoords: params.modifiedChunkCoords,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

function isValidPersistedJournal(parsed: unknown, expectedTxDirName: string): parsed is WorldWriteBackJournal {
  if (!parsed || typeof parsed !== "object") return false;
  const j = parsed as Partial<WorldWriteBackJournal>;
  return (
    j.schemaVersion === 1 &&
    typeof j.txId === "string" &&
    j.txId === expectedTxDirName &&
    TX_ID_RE.test(j.txId) &&
    typeof j.projectId === "string" &&
    j.projectId.length > 0 &&
    typeof j.phase === "string" &&
    VALID_TX_PHASES.has(j.phase as WorldWriteBackTxPhase) &&
    typeof j.worldDir === "string" &&
    j.worldDir.length > 0 &&
    typeof j.dimensionId === "string" &&
    j.dimensionId.length > 0 &&
    typeof j.targetRegionFile === "string" &&
    REGION_FILE_RE.test(j.targetRegionFile) &&
    typeof j.originalMcaSha256 === "string" &&
    j.originalMcaSha256.length >= 16 &&
    typeof j.createdAtIso === "string" &&
    typeof j.updatedAtIso === "string"
  );
}

function buildCorruptJournalEntry(
  projectDir: string,
  txDirName: string,
  reason: string,
): WorldWriteBackJournal {
  const backupsDir = getWorldBackupsDir(projectDir);
  const txDir = path.join(backupsDir, txDirName);
  let fallbackIso = new Date(0).toISOString();
  try {
    fallbackIso = fs.statSync(txDir).mtime.toISOString();
  } catch {
    // ignore
  }
  return {
    schemaVersion: 1,
    txId: txDirName,
    projectId: path.basename(projectDir) as ProjectId,
    revision: 0,
    previewDigest: "",
    phase: "manual_intervention_required",
    worldDir: "",
    dimensionId: "minecraft:overworld",
    targetRegionFile: "corrupt_journal.mca",
    targetMcaPath: "",
    backupMcaPath: txDir,
    sameVolBackupPath: "",
    stagedTmpPath: "",
    originalMcaSha256: "",
    netChangedVoxels: 0,
    modifiedChunkCoords: [],
    createdAtIso: fallbackIso,
    updatedAtIso: fallbackIso,
    lastError: `CORRUPT_OR_TRUNCATED_JOURNAL: ${reason}`,
    recoveryNote:
      "事务日志 journal.json 损坏、被截断或字段缺失，已按待人工介入阻断新的直写与工程删除；请保留该备份目录并人工核对区域文件。",
  };
}

/**
 * Strictly read-only listing of all persisted D1 write-back journals for a project (newest first).
 * NEVER writes to disk. Treats corrupt/truncated `journal.json` inside `world_backups/<txId>/`
 * as a blocking `manual_intervention_required` transaction (P1-12) instead of silently ignoring it!
 */
export function listWorldWriteBackJournals(projectDir: string): readonly WorldWriteBackJournal[] {
  const backupsDir = getWorldBackupsDir(projectDir);
  if (!fs.existsSync(backupsDir)) return [];
  const entries = fs.readdirSync(backupsDir, { withFileTypes: true });
  const journals: WorldWriteBackJournal[] = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const jPath = path.join(backupsDir, ent.name, "journal.json");
    const looksLikeTxDir = TX_ID_RE.test(ent.name);
    const hasJournalFile = fs.existsSync(jPath);
    if (!looksLikeTxDir && !hasJournalFile) continue;
    if (!hasJournalFile) {
      journals.push(buildCorruptJournalEntry(projectDir, ent.name, "journal.json missing in tx directory"));
      continue;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(jPath, "utf8")) as unknown;
      if (isValidPersistedJournal(parsed, ent.name)) {
        journals.push(parsed);
      } else {
        journals.push(
          buildCorruptJournalEntry(projectDir, ent.name, "journal.json failed schema or txId directory validation"),
        );
      }
    } catch (err) {
      journals.push(
        buildCorruptJournalEntry(
          projectDir,
          ent.name,
          err instanceof Error ? err.message : String(err),
        ),
      );
    }
  }
  journals.sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso));
  return journals;
}

/** Strictly read-only detection of unfinished, rolling-back, or manual-intervention write-back transactions. */
export function detectPendingWorldWriteBacks(projectDir: string): readonly WorldWriteBackJournal[] {
  return listWorldWriteBackJournals(projectDir).filter(
    (j) =>
      j.phase === "prepared" ||
      j.phase === "staged" ||
      j.phase === "replacing" ||
      j.phase === "rolling_back" ||
      j.phase === "manual_intervention_required",
  );
}

/**
 * P0-02 Trusted Path Reconstruction & Cross-Project/World/Bounds Binding Validator:
 * NEVER uses `journal.targetMcaPath`, `journal.backupMcaPath`, `journal.stagedTmpPath`,
 * `journal.sameVolBackupPath`, or `journal.sameVolRollbackBackupPath` as filesystem targets!
 * Reconstructs every path strictly from `(projectDir, projectId, worldSource, txId, validated targetRegionFile)`
 * and halts with `JOURNAL_PROJECT_MISMATCH` without touching a single file on ANY mismatch.
 */
async function reconstructAndVerifyTrustedTxPaths(opts: {
  readonly projectDir: string;
  readonly projectId: ProjectId;
  readonly worldSource: TrustedWorldSourceContext;
  readonly txId: string;
  readonly journal: WorldWriteBackJournal;
}): Promise<ReconstructedTxPaths> {
  const cleanTxId = assertValidTxId(opts.txId);
  const { journal, projectId, worldSource } = opts;

  if (journal.schemaVersion !== 1 || journal.txId !== cleanTxId) {
    throw new Error(
      `JOURNAL_PROJECT_MISMATCH: Journal txId "${String(journal.txId)}" does not match directory "${cleanTxId}". Refusing any file operation.`,
    );
  }
  if (journal.projectId !== projectId) {
    throw new Error(
      `JOURNAL_PROJECT_MISMATCH: Journal belongs to project "${journal.projectId}", not current project "${projectId}". Refusing any file operation.`,
    );
  }
  if (journal.dimensionId !== worldSource.dimensionId) {
    throw new Error(
      `JOURNAL_PROJECT_MISMATCH: Journal dimension "${journal.dimensionId}" does not match project worldSource dimension "${worldSource.dimensionId}". Refusing any file operation.`,
    );
  }
  const regionMatch = REGION_FILE_RE.exec(journal.targetRegionFile);
  if (!regionMatch) {
    throw new Error(
      `JOURNAL_PROJECT_MISMATCH: Journal targetRegionFile "${String(journal.targetRegionFile)}" is invalid. Refusing any file operation.`,
    );
  }
  const rx = Number(regionMatch[1]!);
  const rz = Number(regionMatch[2]!);
  const minRx = floorDiv(floorDiv(worldSource.bounds.min.x, 16), 32);
  const maxRx = floorDiv(floorDiv(worldSource.bounds.max.x, 16), 32);
  const minRz = floorDiv(floorDiv(worldSource.bounds.min.z, 16), 32);
  const maxRz = floorDiv(floorDiv(worldSource.bounds.max.z, 16), 32);
  if (rx < minRx || rx > maxRx || rz < minRz || rz > maxRz) {
    throw new Error(
      `JOURNAL_PROJECT_MISMATCH: Journal targetRegionFile "${journal.targetRegionFile}" (${rx},${rz}) lies outside project worldSource bounds region span [${minRx}..${maxRx}, ${minRz}..${maxRz}]. Refusing any file operation.`,
    );
  }

  // Verify worldDir realpath safety (blocks junctions/symlinks) & compare journal.worldDir === realWorldDir
  const { realWorldDir, realRegionDir } = assertWorldWriteBackPathsSafe({
    worldDir: worldSource.worldDir,
    dimensionId: worldSource.dimensionId,
    targetRegionFile: journal.targetRegionFile,
  });
  const realJournalWorld = resolveRealPathWithAncestors(journal.worldDir);
  if (normalizePathForCompare(realJournalWorld) !== normalizePathForCompare(realWorldDir)) {
    throw new Error(
      `JOURNAL_PROJECT_MISMATCH: Journal worldDir "${journal.worldDir}" (resolved "${realJournalWorld}") does not match current project worldDir "${realWorldDir}". Refusing any file operation.`,
    );
  }

  if (journal.worldIdentityFingerprint) {
    const liveIdentity = await computeWorldIdentityFingerprint(realWorldDir);
    if (
      liveIdentity.dataVersion !== SUPPORTED_RENOVATION_DATA_VERSION ||
      (liveIdentity.versionId !== null && liveIdentity.versionId !== SUPPORTED_RENOVATION_DATA_VERSION)
    ) {
      throw new Error(
        `LEVEL_DAT_VERSION_MISMATCH: World level.dat DataVersion=${String(liveIdentity.dataVersion)} / Version.Id=${String(liveIdentity.versionId)} is no longer exact Java 1.21.11 DataVersion ${SUPPORTED_RENOVATION_DATA_VERSION}. Refusing rollback/recovery.`,
      );
    }
    if (liveIdentity.fingerprint !== journal.worldIdentityFingerprint) {
      throw new Error(
        `JOURNAL_PROJECT_MISMATCH: World identity fingerprint changed (${liveIdentity.fingerprint} != ${journal.worldIdentityFingerprint}). Refusing automatic write/delete on mismatched world.`,
      );
    }
  }

  const realProjectDir = fs.realpathSync(path.resolve(opts.projectDir));
  const txDir = assertRealPathInsideDir(realProjectDir, path.join(realProjectDir, "world_backups", cleanTxId), {
    errorCode: "JOURNAL_PROJECT_MISMATCH",
  });
  const journalPath = path.join(txDir, "journal.json");
  const backupMcaPath = assertRealPathInsideDir(txDir, path.join(txDir, `backup_${journal.targetRegionFile}`), {
    errorCode: "JOURNAL_PROJECT_MISMATCH",
  });
  const displacedLivePath = assertRealPathInsideDir(txDir, path.join(txDir, `displaced_live_${cleanTxId}.mca`), {
    errorCode: "JOURNAL_PROJECT_MISMATCH",
  });

  const targetMcaPath = assertRealPathInsideDir(realWorldDir, path.join(realRegionDir, journal.targetRegionFile), {
    errorCode: "WORLD_PATH_SYMLINK_ESCAPE",
  });
  const stagedTmpPath = assertRealPathInsideDir(realWorldDir, `${targetMcaPath}.rb_tmp_${cleanTxId}`, {
    errorCode: "WORLD_PATH_SYMLINK_ESCAPE",
  });
  const sameVolBackupPath = assertRealPathInsideDir(realWorldDir, `${targetMcaPath}.rb_bak_${cleanTxId}`, {
    errorCode: "WORLD_PATH_SYMLINK_ESCAPE",
  });
  const sameVolRollbackBackupPath = assertRealPathInsideDir(
    realWorldDir,
    `${targetMcaPath}.rb_rollback_bak_${cleanTxId}`,
    { errorCode: "WORLD_PATH_SYMLINK_ESCAPE" },
  );

  // Cross-check stored paths inside journal so a project directory COPIED into another workspace
  // cannot delete staged files or roll back the original workspace's transaction (Audit P0-02)!
  if (
    typeof journal.backupMcaPath === "string" &&
    journal.backupMcaPath.length > 0 &&
    normalizePathForCompare(resolveRealPathWithAncestors(journal.backupMcaPath)) !==
      normalizePathForCompare(backupMcaPath)
  ) {
    throw new Error(
      `JOURNAL_PROJECT_MISMATCH: Journal backupMcaPath does not match current project's txDir ("${txDir}"). Project directory may have been copied; refusing to touch live or original files.`,
    );
  }
  if (
    typeof journal.targetMcaPath === "string" &&
    journal.targetMcaPath.length > 0 &&
    normalizePathForCompare(resolveRealPathWithAncestors(journal.targetMcaPath)) !==
      normalizePathForCompare(targetMcaPath)
  ) {
    throw new Error(
      `JOURNAL_PROJECT_MISMATCH: Journal targetMcaPath does not match trusted target "${targetMcaPath}". Refusing any file operation.`,
    );
  }

  return {
    txDir,
    journalPath,
    realWorldDir,
    realRegionDir,
    targetRegionFile: journal.targetRegionFile,
    targetRegionCoord: { rx, rz },
    targetMcaPath,
    backupMcaPath,
    stagedTmpPath,
    sameVolBackupPath,
    sameVolRollbackBackupPath,
    displacedLivePath,
  };
}

/**
 * Pure read-only preview of D1 single-`.mca` write-back eligibility + cryptographic `previewDigest`.
 * Never acquires a write lock and never touches disk.
 */
export async function previewSingleRegionWriteBack(opts: {
  readonly projectId: ProjectId;
  readonly revision: number;
  readonly projectDir: string;
  readonly worldDir: string;
  readonly dimensionId: DimensionId;
  readonly worldBounds: Bounds3;
  readonly baseIr: CanonicalVoxelIR;
  readonly targetIr: CanonicalVoxelIR;
  readonly baseOffset: Vec3;
  readonly snapshot?: McVersionSnapshot;
  readonly extraBlockers?: readonly WorldWriteBackBlocker[];
}): Promise<WorldWriteBackPreview> {
  const pending = detectPendingWorldWriteBacks(opts.projectDir);
  const preBlockers: WorldWriteBackBlocker[] = [...(opts.extraBlockers ?? [])];
  if (pending.length > 0) {
    preBlockers.push({
      code: "PENDING_WRITEBACK_TX_REQUIRES_RECOVERY",
      message: `Found ${pending.length} unfinished D1 write-back transaction(s) (${pending.map((p) => `${p.txId}:${p.phase}`).join(", ")}). Run explicit world write-back recovery first.`,
      humanLabel: `检测到 ${pending.length} 笔未完成的存档直写事务，请先执行崩溃恢复（world recover）再启动新直写`,
    });
  }

  // P0-01: Verify worldDir, level.dat, session.lock, regionDir, and .mca files stay inside realpath(worldDir)
  let worldIdentityFingerprint: string | undefined;
  let worldName = path.basename(path.resolve(opts.worldDir)) || opts.worldDir;
  let pathSafe = true;
  try {
    const { realWorldDir } = assertWorldWriteBackPathsSafe({
      worldDir: opts.worldDir,
      dimensionId: opts.dimensionId,
      worldBounds: opts.worldBounds,
    });
    const identity = await computeWorldIdentityFingerprint(realWorldDir);
    worldIdentityFingerprint = identity.fingerprint;
    if (identity.levelName) worldName = identity.levelName;
    if (
      identity.dataVersion !== SUPPORTED_RENOVATION_DATA_VERSION ||
      (identity.versionId !== null && identity.versionId !== SUPPORTED_RENOVATION_DATA_VERSION)
    ) {
      preBlockers.push({
        code: "LEVEL_DAT_VERSION_MISMATCH",
        message: `Refusing D1 write-back: level.dat DataVersion=${String(identity.dataVersion)} / Version.Id=${String(identity.versionId)}, expected exact Java 1.21.11 DataVersion ${SUPPORTED_RENOVATION_DATA_VERSION}.`,
        humanLabel: `存档 level.dat 版本校验不通过（要求精确 Java 1.21.11 / DataVersion ${SUPPORTED_RENOVATION_DATA_VERSION}）`,
      });
    }
  } catch (err) {
    pathSafe = false;
    const msg = err instanceof Error ? err.message : String(err);
    const code = msg.includes("SESSION_LOCK_HARDLINK_REJECTED")
      ? "SESSION_LOCK_HARDLINK_REJECTED"
      : msg.includes("WORLD_DIR_MISSING")
        ? "WORLD_DIR_MISSING"
        : "WORLD_PATH_SYMLINK_ESCAPE";
    preBlockers.push({
      code,
      message: msg,
      humanLabel:
        code === "SESSION_LOCK_HARDLINK_REJECTED"
          ? "检测到 session.lock 为硬链接文件，出于安全原因拒绝直写"
          : code === "WORLD_DIR_MISSING"
            ? "目标存档目录不存在"
            : "检测到存档子目录或区域文件存在跨目录联接/符号链接，拒绝直写",
    });
  }

  if (!pathSafe) {
    const previewDigest = computeWorldWriteBackPreviewDigest({
      projectId: opts.projectId,
      revision: opts.revision,
      worldDir: opts.worldDir,
      worldIdentityFingerprint,
      dimensionId: opts.dimensionId,
      targetRegionFile: null,
      originalMcaSha256: null,
      newMcaSha256: null,
      netChangedVoxels: 0,
      modifiedChunkCoords: [],
    });
    return {
      readOnly: true,
      eligible: false,
      previewDigest,
      projectId: opts.projectId,
      revision: opts.revision,
      worldDir: path.resolve(opts.worldDir),
      worldName,
      dimensionId: opts.dimensionId,
      bounds: opts.worldBounds,
      dataVersion: opts.baseIr.dataVersion,
      targetRegionFile: null,
      targetRegionCoord: null,
      touchedRegionCount: 0,
      modifiedChunkCoords: [],
      netChangedVoxels: 0,
      crossChunkLightBoundaryVoxels: 0,
      staleModLodCaches: [],
      blockers: preBlockers,
      warnings: [],
    };
  }

  const prep = await prepareSingleRegionWriteBack({
    worldDir: opts.worldDir,
    dimensionId: opts.dimensionId,
    worldBounds: opts.worldBounds,
    baseIr: opts.baseIr,
    targetIr: opts.targetIr,
    baseOffset: opts.baseOffset,
    snapshot: opts.snapshot,
    nowEpochSeconds: 0, // Deterministic preview hash independent of wall-clock seconds!
  });

  if (!prep.ok) {
    const allBlockers = [...preBlockers, ...prep.blockers];
    const previewDigest = computeWorldWriteBackPreviewDigest({
      projectId: opts.projectId,
      revision: opts.revision,
      worldDir: prep.worldDir,
      worldIdentityFingerprint,
      dimensionId: prep.dimensionId,
      targetRegionFile: prep.targetRegionFile,
      originalMcaSha256: null,
      newMcaSha256: null,
      netChangedVoxels: prep.netChangedVoxels,
      modifiedChunkCoords: prep.modifiedChunkCoords,
    });
    return {
      readOnly: true,
      eligible: false,
      previewDigest,
      projectId: opts.projectId,
      revision: opts.revision,
      worldDir: prep.worldDir,
      worldName,
      dimensionId: prep.dimensionId,
      bounds: opts.worldBounds,
      dataVersion: prep.dataVersion,
      targetRegionFile: prep.targetRegionFile,
      targetRegionCoord: prep.targetRegionCoord,
      touchedRegionCount: prep.touchedRegionCount,
      modifiedChunkCoords: prep.modifiedChunkCoords,
      netChangedVoxels: prep.netChangedVoxels,
      crossChunkLightBoundaryVoxels: prep.crossChunkLightBoundaryVoxels,
      ...(prep.crossChunkLightNotice ? { crossChunkLightNotice: prep.crossChunkLightNotice } : {}),
      staleModLodCaches: prep.staleModLodCaches,
      blockers: allBlockers,
      warnings: prep.warnings,
    };
  }

  const eligible = preBlockers.length === 0;
  const previewDigest = computeWorldWriteBackPreviewDigest({
    projectId: opts.projectId,
    revision: opts.revision,
    worldDir: prep.worldDir,
    worldIdentityFingerprint,
    dimensionId: prep.dimensionId,
    targetRegionFile: prep.targetRegionFile,
    originalMcaSha256: prep.originalMcaSha256,
    newMcaSha256: prep.newMcaSha256,
    netChangedVoxels: prep.netChanges.length,
    modifiedChunkCoords: prep.modifiedChunkCoords,
  });

  return {
    readOnly: true,
    eligible,
    previewDigest,
    projectId: opts.projectId,
    revision: opts.revision,
    worldDir: prep.worldDir,
    worldName,
    dimensionId: prep.dimensionId,
    bounds: opts.worldBounds,
    dataVersion: prep.dataVersion,
    targetRegionFile: prep.targetRegionFile,
    targetRegionCoord: prep.targetRegionCoord,
    touchedRegionCount: 1,
    modifiedChunkCoords: prep.modifiedChunkCoords,
    netChangedVoxels: prep.netChanges.length,
    crossChunkLightBoundaryVoxels: prep.crossChunkLightBoundaryVoxels,
    ...(prep.crossChunkLightNotice ? { crossChunkLightNotice: prep.crossChunkLightNotice } : {}),
    staleModLodCaches: prep.staleModLodCaches,
    blockers: preBlockers,
    warnings: prep.warnings,
  };
}

/**
 * Executes the full D1 Gate 1 + Gate 2 + Gate 3 surgical single-`.mca` commit transaction
 * while holding an uninterrupted OS-level exclusive lock on `<worldDir>/session.lock`.
 */
export async function executeSingleRegionWriteBackTransaction(opts: {
  readonly projectId: ProjectId;
  readonly revision: number;
  readonly projectDir: string;
  readonly worldDir: string;
  readonly dimensionId: DimensionId;
  readonly worldBounds: Bounds3;
  readonly baseIr: CanonicalVoxelIR;
  readonly targetIr: CanonicalVoxelIR;
  readonly baseOffset: Vec3;
  readonly expectedPreviewDigest: string;
  readonly snapshot?: McVersionSnapshot;
  /** Optional callback executed AFTER acquiring `session.lock` to re-verify persisted project revision & approval (P0-03). */
  readonly onVerifyProjectStateInLock?: () => Promise<void> | void;
  /** Internal fault-injection hook strictly for crash/corruption recovery tests! */
  readonly _debugFaultInjection?: WorldWriteBackDebugFault;
  /** Internal test hooks for TOCTOU / swap / backup verification drills. */
  readonly _debugHooks?: WorldWriteBackDebugHooks;
}): Promise<WorldWriteBackReceipt> {
  const pending = detectPendingWorldWriteBacks(opts.projectDir);
  if (pending.length > 0) {
    throw new Error(
      `PENDING_WRITEBACK_TX_REQUIRES_RECOVERY: ${pending.length} unfinished transaction(s) [${pending.map((p) => `${p.txId}:${p.phase}`).join(", ")}]. Run recover before committing a new write-back.`,
    );
  }

  // P0-01: Validate realpath containment & hardlink/symlink safety BEFORE touching session.lock!
  const { realWorldDir } = assertWorldWriteBackPathsSafe({
    worldDir: opts.worldDir,
    dimensionId: opts.dimensionId,
    worldBounds: opts.worldBounds,
  });

  // Strict level.dat version check before acquiring lock (rejects DataVersion/Version.Id mismatch)
  const preLevelIdentity = await computeWorldIdentityFingerprint(realWorldDir);
  if (
    preLevelIdentity.dataVersion !== SUPPORTED_RENOVATION_DATA_VERSION ||
    (preLevelIdentity.versionId !== null && preLevelIdentity.versionId !== SUPPORTED_RENOVATION_DATA_VERSION)
  ) {
    throw new Error(
      `LEVEL_DAT_VERSION_MISMATCH: level.dat DataVersion=${String(preLevelIdentity.dataVersion)} / Version.Id=${String(preLevelIdentity.versionId)}, expected exact ${SUPPORTED_RENOVATION_DATA_VERSION}.`,
    );
  }

  let lock: WorldSessionLockHandle | null = null;
  let txDir = "";
  let journalPath = "";
  let journal: WorldWriteBackJournal | null = null;

  const saveJournal = (next: WorldWriteBackJournal): void => {
    journal = next;
    writeJsonAtomicFsync(journalPath, next);
  };

  try {
    // Gate 1: Acquire real OS-level exclusive `session.lock` on verified `realWorldDir`
    lock = await acquireWorldSessionLock(realWorldDir);

    // P0-03: Re-verify persisted project.json revision & approval binding INSIDE exclusive lock!
    if (opts.onVerifyProjectStateInLock) {
      await opts.onVerifyProjectStateInLock();
    }

    // Re-verify realpath containment inside lock
    assertWorldWriteBackPathsSafe({
      worldDir: realWorldDir,
      dimensionId: opts.dimensionId,
      worldBounds: opts.worldBounds,
    });
    const lockedIdentity = await computeWorldIdentityFingerprint(realWorldDir);
    if (
      lockedIdentity.dataVersion !== SUPPORTED_RENOVATION_DATA_VERSION ||
      (lockedIdentity.versionId !== null && lockedIdentity.versionId !== SUPPORTED_RENOVATION_DATA_VERSION)
    ) {
      throw new Error(
        `LEVEL_DAT_VERSION_MISMATCH: level.dat DataVersion changed inside lock (${String(lockedIdentity.dataVersion)}/${String(lockedIdentity.versionId)}).`,
      );
    }

    // Gate 2 (Re-verified INSIDE exclusive lock — eliminates TOCTOU drift!):
    const prepForDigest = await prepareSingleRegionWriteBack({
      worldDir: realWorldDir,
      dimensionId: opts.dimensionId,
      worldBounds: opts.worldBounds,
      baseIr: opts.baseIr,
      targetIr: opts.targetIr,
      baseOffset: opts.baseOffset,
      snapshot: opts.snapshot,
      nowEpochSeconds: 0,
    });
    if (!prepForDigest.ok) {
      throw new Error(
        `WRITEBACK_GATE2_BLOCKED: ${prepForDigest.blockers.map((b) => `${b.code}:${b.message}`).join(" | ")}`,
      );
    }

    const livePreviewDigest = computeWorldWriteBackPreviewDigest({
      projectId: opts.projectId,
      revision: opts.revision,
      worldDir: realWorldDir,
      worldIdentityFingerprint: lockedIdentity.fingerprint,
      dimensionId: prepForDigest.dimensionId,
      targetRegionFile: prepForDigest.targetRegionFile,
      originalMcaSha256: prepForDigest.originalMcaSha256,
      newMcaSha256: prepForDigest.newMcaSha256,
      netChangedVoxels: prepForDigest.netChanges.length,
      modifiedChunkCoords: prepForDigest.modifiedChunkCoords,
    });
    if (livePreviewDigest !== opts.expectedPreviewDigest) {
      // P1-11: NEVER leak current `livePreviewDigest` in error message!
      throw new Error(
        "PREVIEW_DIGEST_MISMATCH: Live world or project state changed since preview. Re-run preview before committing.",
      );
    }

    // Re-pack with real current Unix seconds timestamp for modified chunks
    const prep = await prepareSingleRegionWriteBack({
      worldDir: realWorldDir,
      dimensionId: opts.dimensionId,
      worldBounds: opts.worldBounds,
      baseIr: opts.baseIr,
      targetIr: opts.targetIr,
      baseOffset: opts.baseOffset,
      snapshot: opts.snapshot,
    });
    if (!prep.ok) {
      throw new Error(
        `WRITEBACK_GATE2_BLOCKED: ${prep.blockers.map((b) => `${b.code}:${b.message}`).join(" | ")}`,
      );
    }
    if (prep.originalMcaSha256 !== prepForDigest.originalMcaSha256) {
      throw new Error("LIVE_WORLD_DRIFT_DURING_LOCK: Unexpected target .mca change while holding session.lock.");
    }

    // Verify target .mca realpath stays strictly inside realWorldDir
    const verifiedTargetMcaPath = assertRealPathInsideDir(realWorldDir, prep.targetMcaPath, {
      errorCode: "WORLD_PATH_SYMLINK_ESCAPE",
    });

    const txId = allocateWorldWriteBackTxId();
    txDir = getTxDir(opts.projectDir, txId);
    fs.mkdirSync(txDir, { recursive: true });
    fsyncDirSync(path.dirname(txDir));
    journalPath = getJournalPath(opts.projectDir, txId);

    const backupMcaPath = path.join(txDir, `backup_${prep.targetRegionFile}`);
    const displacedLivePath = path.join(txDir, `displaced_live_${txId}.mca`);
    const stagedTmpPath = `${verifiedTargetMcaPath}.rb_tmp_${txId}`;
    const sameVolBackupPath = `${verifiedTargetMcaPath}.rb_bak_${txId}`;

    // Gate 3 Phase 1: `prepared` — single-read verified byte-for-byte backup inside `<projectDir>/world_backups/<txId>/`
    const originalBytes = fs.readFileSync(verifiedTargetMcaPath);
    const actualOrigSha = sha256Bytes(originalBytes);
    if (actualOrigSha !== prep.originalMcaSha256) {
      throw new Error("BACKUP_SOURCE_SHA_MISMATCH: Target .mca changed during backup read.");
    }
    writeAndFsyncBytes(backupMcaPath, originalBytes);
    if (sha256File(backupMcaPath) !== prep.originalMcaSha256) {
      throw new Error("BACKUP_VERIFY_FAILED: Persisted backup .mca SHA-256 does not match original.");
    }

    const createdAtIso = new Date().toISOString();
    saveJournal({
      schemaVersion: 1,
      txId,
      projectId: opts.projectId,
      revision: opts.revision,
      previewDigest: livePreviewDigest,
      phase: "prepared",
      worldDir: realWorldDir,
      worldIdentityFingerprint: lockedIdentity.fingerprint,
      dimensionId: prep.dimensionId,
      targetRegionFile: prep.targetRegionFile,
      targetMcaPath: verifiedTargetMcaPath,
      backupMcaPath,
      sameVolBackupPath,
      stagedTmpPath,
      originalMcaSha256: prep.originalMcaSha256,
      netChangedVoxels: prep.netChanges.length,
      modifiedChunkCoords: prep.modifiedChunkCoords,
      createdAtIso,
      updatedAtIso: createdAtIso,
    });

    if (opts._debugFaultInjection === "crash_after_prepared") {
      throw new Error(`DEBUG_SIMULATED_CRASH:${txId}:prepared`);
    }

    // Gate 3 Phase 2: `staged` — write sibling temp + fsync + dual-layer verify BEFORE replacing target!
    writeAndFsyncBytes(stagedTmpPath, prep.newMcaBytes);
    const stagedVerify = await verifyWrittenMcaDualLayer({
      mcaPath: stagedTmpPath,
      worldDir: realWorldDir,
      dimensionId: prep.dimensionId,
      worldBounds: opts.worldBounds,
      targetRegionCoord: prep.targetRegionCoord,
      expectedChanges: prep.netChanges,
      expectedUntouchedSlotHashes: prep.originalUntouchedSlotHashes,
      expectedModifiedChunkInvariants: prep.expectedModifiedChunkInvariants,
      verifyLiveWorldExtractor: false,
      snapshot: opts.snapshot,
    });
    if (!stagedVerify.ok || stagedVerify.mcaSha256 !== prep.newMcaSha256) {
      try {
        fs.rmSync(stagedTmpPath, { force: true });
      } catch {
        // ignore
      }
      saveJournal({
        ...journal!,
        phase: "aborted",
        updatedAtIso: new Date().toISOString(),
        lastError: stagedVerify.error ?? "Staged SHA-256 mismatch",
      });
      throw new Error(`STAGED_VERIFY_FAILED: ${stagedVerify.error ?? "SHA-256 mismatch"}`);
    }

    saveJournal({
      ...journal!,
      phase: "staged",
      stagedNewMcaSha256: prep.newMcaSha256,
      updatedAtIso: new Date().toISOString(),
    });

    if (opts._debugFaultInjection === "crash_after_staged") {
      throw new Error(`DEBUG_SIMULATED_CRASH:${txId}:staged`);
    }

    // Gate 3 Phase 3: `replacing` — fsync journal BEFORE calling same-volume atomic replace!
    saveJournal({
      ...journal!,
      phase: "replacing",
      updatedAtIso: new Date().toISOString(),
    });

    if (opts._debugHooks?.onAfterReplacingBeforeSwap) {
      opts._debugHooks.onAfterReplacingBeforeSwap({
        txId,
        targetMcaPath: verifiedTargetMcaPath,
        sameVolBackupPath,
        backupMcaPath,
        stagedTmpPath,
      });
    }

    if (opts._debugFaultInjection === "crash_after_replacing_before_swap") {
      throw new Error(`DEBUG_SIMULATED_CRASH:${txId}:replacing_before_swap`);
    }

    // P0-04: Re-check realpath AND exact live target SHA-256 immediately BEFORE swap!
    assertWorldWriteBackPathsSafe({
      worldDir: realWorldDir,
      dimensionId: prep.dimensionId,
      targetRegionFile: prep.targetRegionFile,
    });
    const preSwapSha = fs.existsSync(verifiedTargetMcaPath) ? sha256File(verifiedTargetMcaPath) : null;
    if (preSwapSha !== prep.originalMcaSha256) {
      saveJournal({
        ...journal!,
        phase: "manual_intervention_required",
        updatedAtIso: new Date().toISOString(),
        lastError: `THIRD_VERSION_DETECTED_BEFORE_SWAP: live target changed right before replace (${preSwapSha ?? "missing"} != ${prep.originalMcaSha256})`,
        recoveryNote:
          "替换前最终校验发现目标 .mca 已被外部修改（第三版本），已立即中止替换并保全现场、暂存件与原始备份。",
      });
      throw new Error(
        `THIRD_VERSION_DETECTED_BEFORE_SWAP: Target ${prep.targetRegionFile} changed right before atomic swap; aborted safely without overwriting.`,
      );
    }

    await lock.replaceFileAtomic(stagedTmpPath, verifiedTargetMcaPath, sameVolBackupPath);

    if (opts._debugFaultInjection === "crash_after_replacing_after_swap") {
      throw new Error(`DEBUG_SIMULATED_CRASH:${txId}:replacing_after_swap`);
    }

    if (opts._debugHooks?.onAfterSwapBeforeVerify) {
      opts._debugHooks.onAfterSwapBeforeVerify({
        txId,
        targetMcaPath: verifiedTargetMcaPath,
        sameVolBackupPath,
        backupMcaPath,
      });
    }

    // P0-04: Verify the actually displaced same-volume backup matches `originalMcaSha256`!
    // If a 3rd version slipped into the target at the exact swap instant, PRESERVE it in `displaced_live_<txId>.mca`!
    if (fs.existsSync(sameVolBackupPath)) {
      const displacedBytes = fs.readFileSync(sameVolBackupPath);
      const displacedSha = sha256Bytes(displacedBytes);
      if (displacedSha !== prep.originalMcaSha256) {
        writeAndFsyncBytes(displacedLivePath, displacedBytes);
        if (sha256File(displacedLivePath) === displacedSha) {
          try {
            fs.rmSync(sameVolBackupPath, { force: true });
          } catch {
            // ignore
          }
        }
        saveJournal({
          ...journal!,
          phase: "manual_intervention_required",
          updatedAtIso: new Date().toISOString(),
          lastError: `THIRD_VERSION_DISPLACED_DURING_SWAP: displaced file SHA (${displacedSha}) != original (${prep.originalMcaSha256})`,
          recoveryNote: `原子替换瞬间检测到第三方并发写入！被替换下来的第三版本已完整保全至：${displacedLivePath}，已停止自动清理并转人工核对。`,
        });
        throw new Error(
          `THIRD_VERSION_DISPLACED_DURING_SWAP: A concurrent 3rd version was displaced during swap and preserved at ${displacedLivePath}.`,
        );
      }
    }

    if (opts._debugFaultInjection === "corrupt_target_after_swap") {
      // Simulate post-replace corruption to verify automatic in-lock rollback from backup!
      writeAndFsyncBytes(verifiedTargetMcaPath, Buffer.alloc(128, 0xee));
    }

    // Gate 3 Phase 4: Post-replace dual-layer live verification (STILL HOLDING session.lock!)
    const liveVerify = await verifyWrittenMcaDualLayer({
      mcaPath: verifiedTargetMcaPath,
      worldDir: realWorldDir,
      dimensionId: prep.dimensionId,
      worldBounds: opts.worldBounds,
      targetRegionCoord: prep.targetRegionCoord,
      expectedChanges: prep.netChanges,
      expectedUntouchedSlotHashes: prep.originalUntouchedSlotHashes,
      expectedModifiedChunkInvariants: prep.expectedModifiedChunkInvariants,
      verifyLiveWorldExtractor: true,
      snapshot: opts.snapshot,
    });

    if (!liveVerify.ok || liveVerify.mcaSha256 !== prep.newMcaSha256) {
      // P0-04: If live target is a VALID `.mca` layout with an unknown 3rd hash (neither original nor new),
      // NEVER blindly overwrite it with auto-rollback — preserve all evidence and escalate!
      const liveBytesNow = fs.existsSync(verifiedTargetMcaPath) ? fs.readFileSync(verifiedTargetMcaPath) : null;
      const liveShaNow = liveBytesNow ? sha256Bytes(liveBytesNow) : null;
      const isValidThirdMca =
        liveBytesNow !== null &&
        liveShaNow !== prep.originalMcaSha256 &&
        liveShaNow !== prep.newMcaSha256 &&
        auditMcaRegionBufferLayout(liveBytesNow).ok;

      if (isValidThirdMca) {
        saveJournal({
          ...journal!,
          phase: "manual_intervention_required",
          updatedAtIso: new Date().toISOString(),
          lastError: `THIRD_VERSION_DETECTED_AFTER_SWAP: valid 3rd-version .mca (${liveShaNow}) observed before verification`,
          recoveryNote:
            "替换后首次回读检测到合法的第三版本区域文件，为防覆盖新进度已禁止自动回滚，并保留全部同卷与工程备份，请人工核对。",
        });
        throw new Error(
          `THIRD_VERSION_DETECTED_AFTER_SWAP: Valid 3rd-version .mca detected after swap (${liveShaNow}); refusing auto-rollback.`,
        );
      }

      // P0-05: Single-read verified backup selection (try durable backup first, then sameVolBackupPath)
      let verifiedBackupBuf: Buffer | null = null;
      let usedSameVolFallback = false;
      if (fs.existsSync(backupMcaPath)) {
        const cand = fs.readFileSync(backupMcaPath);
        if (sha256Bytes(cand) === prep.originalMcaSha256) {
          verifiedBackupBuf = cand;
        }
      }
      if (!verifiedBackupBuf && fs.existsSync(sameVolBackupPath)) {
        const cand = fs.readFileSync(sameVolBackupPath);
        if (sha256Bytes(cand) === prep.originalMcaSha256) {
          verifiedBackupBuf = cand;
          usedSameVolFallback = true;
        }
      }

      if (!verifiedBackupBuf) {
        // NEVER write corrupt bytes & NEVER delete sameVolBackupPath when backup verification fails!
        saveJournal({
          ...journal!,
          phase: "manual_intervention_required",
          updatedAtIso: new Date().toISOString(),
          lastError: `POST_REPLACE_VERIFY_FAILED_AND_BACKUP_UNVERIFIED: ${liveVerify.error ?? "live verify failed"}`,
          recoveryNote:
            "写后回读校验失败且本地备份哈希校验未通过，已停止自动回滚并保留全部现场文件，请用你自备的总备份手动恢复。",
        });
        throw new Error(
          `POST_REPLACE_VERIFY_FAILED: ${liveVerify.error ?? "Live SHA-256 mismatch"} (auto-rollback aborted because no verified backup matched originalMcaSha256)`,
        );
      }

      const restoreTmp = `${verifiedTargetMcaPath}.rb_restore_${txId}`;
      const restoreBak = `${verifiedTargetMcaPath}.rb_rbak_${txId}`;
      try {
        if (usedSameVolFallback) {
          writeAndFsyncBytes(backupMcaPath, verifiedBackupBuf);
        }
        writeAndFsyncBytes(restoreTmp, verifiedBackupBuf);
        if (sha256File(restoreTmp) !== prep.originalMcaSha256) {
          throw new Error("AUTO_RESTORE_TMP_SHA_MISMATCH");
        }
        saveJournal({
          ...journal!,
          phase: "rolling_back",
          sameVolRollbackBackupPath: restoreBak,
          updatedAtIso: new Date().toISOString(),
          lastError: liveVerify.error ?? "Post-replace SHA mismatch",
        });
        await lock.replaceFileAtomic(restoreTmp, verifiedTargetMcaPath, restoreBak);
        const restoredSha = sha256File(verifiedTargetMcaPath);
        const durableBackupOk = fs.existsSync(backupMcaPath) && sha256File(backupMcaPath) === prep.originalMcaSha256;
        if (restoredSha === prep.originalMcaSha256) {
          saveJournal({
            ...journal!,
            phase: "rolled_back",
            rolledBackAtIso: new Date().toISOString(),
            updatedAtIso: new Date().toISOString(),
            lastError: liveVerify.error ?? "Post-replace SHA mismatch",
            recoveryNote:
              "Post-replace read-back failed; automatically restored exact verified original backup while holding session.lock.",
          });
          // Clean transient backups ONLY AFTER journal `rolled_back` & durable backup are verified!
          try {
            fs.rmSync(restoreBak, { force: true });
            if (durableBackupOk) fs.rmSync(sameVolBackupPath, { force: true });
          } catch {
            // ignore
          }
        } else {
          saveJournal({
            ...journal!,
            phase: "manual_intervention_required",
            updatedAtIso: new Date().toISOString(),
            lastError: `Post-replace verify failed AND auto-restore SHA mismatch (${restoredSha})`,
          });
        }
      } catch (restoreErr) {
        saveJournal({
          ...journal!,
          phase: "manual_intervention_required",
          updatedAtIso: new Date().toISOString(),
          lastError: `Post-replace verify failed (${liveVerify.error}) AND auto-restore threw: ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
        });
      }
      throw new Error(
        `POST_REPLACE_VERIFY_FAILED: ${liveVerify.error ?? "Live SHA-256 mismatch"} (auto-rollback attempted)`,
      );
    }

    // Verify durable backup is still intact BEFORE committing & removing sameVolBackupPath!
    const durableBackupIntact =
      fs.existsSync(backupMcaPath) && sha256File(backupMcaPath) === prep.originalMcaSha256;
    if (!durableBackupIntact && fs.existsSync(sameVolBackupPath)) {
      const sameBuf = fs.readFileSync(sameVolBackupPath);
      if (sha256Bytes(sameBuf) === prep.originalMcaSha256) {
        writeAndFsyncBytes(backupMcaPath, sameBuf);
      }
    }

    const committedAtIso = new Date().toISOString();
    saveJournal({
      ...journal!,
      phase: "committed",
      committedAtIso,
      updatedAtIso: committedAtIso,
    });

    // Remove transient same-volume backup ONLY AFTER `committed` journal is persisted AND durable backup verified!
    if (fs.existsSync(backupMcaPath) && sha256File(backupMcaPath) === prep.originalMcaSha256) {
      try {
        fs.rmSync(sameVolBackupPath, { force: true });
      } catch {
        // Non-fatal; target and journal are already verified
      }
    }

    return {
      txId,
      projectId: opts.projectId,
      revision: opts.revision,
      phase: "committed",
      worldDir: realWorldDir,
      dimensionId: prep.dimensionId,
      targetRegionFile: prep.targetRegionFile,
      targetMcaPath: verifiedTargetMcaPath,
      backupMcaPath,
      originalMcaSha256: prep.originalMcaSha256,
      committedNewMcaSha256: liveVerify.mcaSha256,
      netChangedVoxels: prep.netChanges.length,
      modifiedChunkCount: prep.modifiedChunkCoords.length,
      untouchedChunkSlotsVerified: liveVerify.untouchedChunkSlotsVerified,
      ...(prep.crossChunkLightNotice ? { crossChunkLightNotice: prep.crossChunkLightNotice } : {}),
      staleModLodCaches: prep.staleModLodCaches,
      committedAtIso,
    };
  } finally {
    if (lock) {
      await lock.release();
    }
  }
}

/**
 * Ensures durable `backupMcaPath` matches `expectedOriginalSha` (repairing from `sameVolBackupPath` if intact).
 * Returns true iff durable `backupMcaPath` is verified intact on disk.
 */
function ensureDurableBackupIntact(
  backupMcaPath: string,
  sameVolBackupPath: string,
  expectedOriginalSha: string,
): boolean {
  if (fs.existsSync(backupMcaPath) && sha256File(backupMcaPath) === expectedOriginalSha) {
    return true;
  }
  if (fs.existsSync(sameVolBackupPath)) {
    const buf = fs.readFileSync(sameVolBackupPath);
    if (sha256Bytes(buf) === expectedOriginalSha) {
      writeAndFsyncBytes(backupMcaPath, buf);
      return sha256File(backupMcaPath) === expectedOriginalSha;
    }
  }
  return false;
}

/**
 * Explicit player-triggered crash recovery for an incomplete D1 write-back transaction.
 * Strict P0-02/04/05/06/08 hardened recovery:
 * - REQUIRES explicit non-empty string `txId` + trusted `(projectDir, projectId, worldSource)` (never guesses txId or trusts journal paths!).
 * - Handles corrupt/truncated `journal.json` cleanly as `manual_intervention_required` without deleting anything.
 * - Cleanly resumes `"rolling_back"` as well as `"prepared" | "staged" | "replacing" | "manual_intervention_required"`.
 * - Missing-target restore uses exclusive create-only `fs.openSync(targetMcaPath, "wx")` so a newly reappeared 3rd version can NEVER be overwritten!
 * - NEVER deletes `stagedTmpPath`, `sameVolBackupPath`, or `sameVolRollbackBackupPath` until live target, durable backup, and final journal are all verified!
 */
export async function recoverWorldWriteBackTransaction(opts: {
  readonly projectDir: string;
  readonly projectId: ProjectId;
  readonly worldSource: TrustedWorldSourceContext;
  readonly txId: string;
  readonly _debugHooks?: WorldWriteBackDebugHooks;
}): Promise<WorldWriteBackRecoveryResult> {
  const cleanTxId = assertValidTxId(opts.txId);
  const jPath = getJournalPath(opts.projectDir, cleanTxId);
  const txDir = getTxDir(opts.projectDir, cleanTxId);

  if (!fs.existsSync(jPath)) {
    if (fs.existsSync(txDir)) {
      const corrupt = buildCorruptJournalEntry(opts.projectDir, cleanTxId, "journal.json missing");
      return {
        txId: cleanTxId,
        previousPhase: "manual_intervention_required",
        finalPhase: "manual_intervention_required",
        targetMcaPath: "",
        liveSha256: null,
        note: corrupt.recoveryNote!,
        journal: corrupt,
      };
    }
    throw new Error(`WRITEBACK_TX_NOT_FOUND: Transaction journal not found for txId="${cleanTxId}"`);
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(fs.readFileSync(jPath, "utf8")) as unknown;
  } catch (err) {
    // P1-12: Corrupt/truncated journal -> preserve evidence untouched & report manual_intervention_required!
    const corrupt = buildCorruptJournalEntry(
      opts.projectDir,
      cleanTxId,
      err instanceof Error ? err.message : String(err),
    );
    return {
      txId: cleanTxId,
      previousPhase: "manual_intervention_required",
      finalPhase: "manual_intervention_required",
      targetMcaPath: "",
      liveSha256: null,
      note: corrupt.recoveryNote!,
      journal: corrupt,
    };
  }

  if (!isValidPersistedJournal(parsedRaw, cleanTxId)) {
    const corrupt = buildCorruptJournalEntry(
      opts.projectDir,
      cleanTxId,
      "journal.json failed schema validation",
    );
    return {
      txId: cleanTxId,
      previousPhase: "manual_intervention_required",
      finalPhase: "manual_intervention_required",
      targetMcaPath: "",
      liveSha256: null,
      note: corrupt.recoveryNote!,
      journal: corrupt,
    };
  }

  // P0-02: Reconstruct ALL paths strictly from trusted project + worldSource (halts on ANY mismatch without touching disk!)
  const paths = await reconstructAndVerifyTrustedTxPaths({
    projectDir: opts.projectDir,
    projectId: opts.projectId,
    worldSource: opts.worldSource,
    txId: cleanTxId,
    journal: parsedRaw,
  });

  const lock = await acquireWorldSessionLock(paths.realWorldDir);
  try {
    // P0-02: Re-read journal INSIDE exclusive lock!
    const freshParsed = JSON.parse(fs.readFileSync(paths.journalPath, "utf8")) as unknown;
    if (!isValidPersistedJournal(freshParsed, cleanTxId)) {
      throw new Error(`CORRUPT_OR_TRUNCATED_JOURNAL: Journal "${cleanTxId}" became unreadable inside lock.`);
    }
    const targetJournal = freshParsed;
    const previousPhase = targetJournal.phase;

    if (
      previousPhase !== "prepared" &&
      previousPhase !== "staged" &&
      previousPhase !== "replacing" &&
      previousPhase !== "rolling_back" &&
      previousPhase !== "manual_intervention_required"
    ) {
      return {
        txId: targetJournal.txId,
        previousPhase,
        finalPhase: previousPhase,
        targetMcaPath: paths.targetMcaPath,
        liveSha256: fs.existsSync(paths.targetMcaPath) ? sha256File(paths.targetMcaPath) : null,
        note: `Transaction ${targetJournal.txId} is already in terminal phase "${previousPhase}".`,
        journal: targetJournal,
      };
    }

    // Re-check path safety inside lock
    assertWorldWriteBackPathsSafe({
      worldDir: paths.realWorldDir,
      dimensionId: opts.worldSource.dimensionId,
      targetRegionFile: paths.targetRegionFile,
    });

    const restoreTmpPaths = [
      `${paths.targetMcaPath}.rb_rollback_tmp_${cleanTxId}`,
      `${paths.targetMcaPath}.rb_restore_${cleanTxId}`,
    ];
    const extraRollbackBakPath = `${paths.targetMcaPath}.rb_rbak_${cleanTxId}`;
    const cleanupVerifiedTransients = (durableBackupOk: boolean): void => {
      try {
        if (fs.existsSync(paths.stagedTmpPath)) fs.rmSync(paths.stagedTmpPath, { force: true });
      } catch {
        // ignore
      }
      for (const p of restoreTmpPaths) {
        try {
          if (fs.existsSync(p)) fs.rmSync(p, { force: true });
        } catch {
          // ignore
        }
      }
      try {
        if (fs.existsSync(paths.sameVolRollbackBackupPath)) {
          fs.rmSync(paths.sameVolRollbackBackupPath, { force: true });
        }
        if (fs.existsSync(extraRollbackBakPath)) {
          fs.rmSync(extraRollbackBakPath, { force: true });
        }
      } catch {
        // ignore
      }
      // ONLY delete sameVolBackupPath once durable backupMcaPath is verified intact!
      if (durableBackupOk) {
        try {
          if (fs.existsSync(paths.sameVolBackupPath)) fs.rmSync(paths.sameVolBackupPath, { force: true });
        } catch {
          // ignore
        }
      }
      fsyncDirSync(paths.realRegionDir);
    };

    const targetExists = fs.existsSync(paths.targetMcaPath);
    const liveSha = targetExists ? sha256File(paths.targetMcaPath) : null;
    const nowIso = new Date().toISOString();

    // Case 1: Live target is missing — single-read verified backup + exclusive `O_CREAT | O_EXCL` ("wx") create!
    if (!targetExists) {
      let backupBuf: Buffer | null = null;
      if (fs.existsSync(paths.backupMcaPath)) {
        const cand = fs.readFileSync(paths.backupMcaPath);
        if (sha256Bytes(cand) === targetJournal.originalMcaSha256) backupBuf = cand;
      }
      if (!backupBuf && fs.existsSync(paths.sameVolBackupPath)) {
        const cand = fs.readFileSync(paths.sameVolBackupPath);
        if (sha256Bytes(cand) === targetJournal.originalMcaSha256) backupBuf = cand;
      }

      if (!backupBuf) {
        const updated: WorldWriteBackJournal = {
          ...targetJournal,
          phase: "manual_intervention_required",
          updatedAtIso: nowIso,
          recoveryNote:
            "目标 .mca 缺失且本地备份哈希校验未通过，已停止自动恢复并保留全部现场文件，请用你自备的总备份手动恢复该区域文件。",
        };
        writeJsonAtomicFsync(paths.journalPath, updated);
        return {
          txId: updated.txId,
          previousPhase,
          finalPhase: updated.phase,
          targetMcaPath: paths.targetMcaPath,
          liveSha256: null,
          note: updated.recoveryNote!,
          journal: updated,
        };
      }

      // Repair durable backup first if needed
      if (!fs.existsSync(paths.backupMcaPath) || sha256File(paths.backupMcaPath) !== targetJournal.originalMcaSha256) {
        writeAndFsyncBytes(paths.backupMcaPath, backupBuf);
      }

      // Persist `rolling_back` before exclusive create
      writeJsonAtomicFsync(paths.journalPath, {
        ...targetJournal,
        phase: "rolling_back",
        updatedAtIso: nowIso,
      });

      if (opts._debugHooks?.onBeforeMissingTargetRestoreCreate) {
        opts._debugHooks.onBeforeMissingTargetRestoreCreate(paths.targetMcaPath);
      }

      // P0-04: Exclusive create-only ("wx" -> O_CREAT | O_EXCL) so a newly reappeared 3rd version can NEVER be overwritten!
      let fd: number | null = null;
      try {
        fd = fs.openSync(paths.targetMcaPath, "wx");
        let offset = 0;
        while (offset < backupBuf.byteLength) {
          const written = fs.writeSync(fd, backupBuf, offset, backupBuf.byteLength - offset);
          if (written <= 0) throw new Error("Short write during exclusive missing-target restore");
          offset += written;
        }
        fs.fsyncSync(fd);
      } catch (openErr) {
        if ((openErr as NodeJS.ErrnoException)?.code === "EEXIST") {
          const reappearedSha = fs.existsSync(paths.targetMcaPath) ? sha256File(paths.targetMcaPath) : null;
          const updated: WorldWriteBackJournal = {
            ...targetJournal,
            phase: "manual_intervention_required",
            updatedAtIso: new Date().toISOString(),
            lastError: `THIRD_VERSION_REAPPEARED_ON_RESTORE: target reappeared before exclusive restore (${reappearedSha})`,
            recoveryNote:
              "缺失恢复落盘瞬间目标 .mca 重新出现，独占创建已拒绝覆盖该文件并保全所有暂存与备份，请人工核对。",
          };
          writeJsonAtomicFsync(paths.journalPath, updated);
          return {
            txId: updated.txId,
            previousPhase,
            finalPhase: updated.phase,
            targetMcaPath: paths.targetMcaPath,
            liveSha256: reappearedSha,
            note: updated.recoveryNote!,
            journal: updated,
          };
        }
        throw openErr;
      } finally {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {
            // ignore
          }
        }
      }
      fsyncDirSync(paths.realRegionDir);

      const restoredSha = sha256File(paths.targetMcaPath);
      if (restoredSha !== targetJournal.originalMcaSha256) {
        throw new Error(`RECOVER_RESTORE_SHA_MISMATCH: expected ${targetJournal.originalMcaSha256}, got ${restoredSha}`);
      }
      const durableOk = ensureDurableBackupIntact(
        paths.backupMcaPath,
        paths.sameVolBackupPath,
        targetJournal.originalMcaSha256,
      );
      const updated: WorldWriteBackJournal = {
        ...targetJournal,
        phase: "rolled_back",
        rolledBackAtIso: new Date().toISOString(),
        updatedAtIso: new Date().toISOString(),
        recoveryNote: "检测到替换中断导致目标文件缺失，已通过独占创建从逐字节校验通过的局部备份完整还原原区域文件。",
      };
      writeJsonAtomicFsync(paths.journalPath, updated);
      cleanupVerifiedTransients(durableOk);
      return {
        txId: updated.txId,
        previousPhase,
        finalPhase: updated.phase,
        targetMcaPath: paths.targetMcaPath,
        liveSha256: restoredSha,
        note: updated.recoveryNote!,
        journal: updated,
      };
    }

    // Case 2: Live target matches exact `originalMcaSha256`
    if (liveSha === targetJournal.originalMcaSha256) {
      // Ensure durable backup is intact (can even repair from verified live original if backup was moved!)
      let durableOk = ensureDurableBackupIntact(
        paths.backupMcaPath,
        paths.sameVolBackupPath,
        targetJournal.originalMcaSha256,
      );
      if (!durableOk) {
        const liveOrigBuf = fs.readFileSync(paths.targetMcaPath);
        if (sha256Bytes(liveOrigBuf) === targetJournal.originalMcaSha256) {
          writeAndFsyncBytes(paths.backupMcaPath, liveOrigBuf);
          durableOk = sha256File(paths.backupMcaPath) === targetJournal.originalMcaSha256;
        }
      }

      if (previousPhase === "rolling_back") {
        // Interrupted AFTER rollback swap already restored original! Finalize `rolled_back` then clean up!
        const updated: WorldWriteBackJournal = {
          ...targetJournal,
          phase: "rolled_back",
          rolledBackAtIso: nowIso,
          updatedAtIso: nowIso,
          recoveryNote: "续做中断的回滚事务：核验活档已与写前原件逐字节一致，已补完 rolled_back 终态并清理临时文件。",
        };
        writeJsonAtomicFsync(paths.journalPath, updated);
        cleanupVerifiedTransients(durableOk);
        return {
          txId: updated.txId,
          previousPhase,
          finalPhase: updated.phase,
          targetMcaPath: paths.targetMcaPath,
          liveSha256: liveSha,
          note: updated.recoveryNote!,
          journal: updated,
        };
      }

      const updated: WorldWriteBackJournal = {
        ...targetJournal,
        phase: "aborted",
        updatedAtIso: nowIso,
        recoveryNote: "核验目标 .mca 仍与写前原件逐字节一致，已将事务标记为 aborted 并清理临时文件。",
      };
      writeJsonAtomicFsync(paths.journalPath, updated);
      cleanupVerifiedTransients(durableOk);
      return {
        txId: updated.txId,
        previousPhase,
        finalPhase: updated.phase,
        targetMcaPath: paths.targetMcaPath,
        liveSha256: liveSha,
        note: updated.recoveryNote!,
        journal: updated,
      };
    }

    // Case 3: Live target matches `stagedNewMcaSha256`
    if (targetJournal.stagedNewMcaSha256 && liveSha === targetJournal.stagedNewMcaSha256) {
      if (previousPhase === "rolling_back") {
        // P0-05: Interrupted rollback BEFORE swap took effect — cleanly resume single-read verified rollback!
        const liveBuf = fs.readFileSync(paths.targetMcaPath);
        let backupBuf: Buffer | null = null;
        if (fs.existsSync(paths.backupMcaPath)) {
          const cand = fs.readFileSync(paths.backupMcaPath);
          if (sha256Bytes(cand) === targetJournal.originalMcaSha256) backupBuf = cand;
        }
        if (!backupBuf && fs.existsSync(paths.sameVolBackupPath)) {
          const cand = fs.readFileSync(paths.sameVolBackupPath);
          if (sha256Bytes(cand) === targetJournal.originalMcaSha256) backupBuf = cand;
        }
        if (!backupBuf) {
          const updated: WorldWriteBackJournal = {
            ...targetJournal,
            phase: "manual_intervention_required",
            updatedAtIso: nowIso,
            recoveryNote: "续做回滚失败：原始备份缺失或哈希不符，已保留全部现场并转人工介入。",
          };
          writeJsonAtomicFsync(paths.journalPath, updated);
          return {
            txId: updated.txId,
            previousPhase,
            finalPhase: updated.phase,
            targetMcaPath: paths.targetMcaPath,
            liveSha256: liveSha,
            note: updated.recoveryNote!,
            journal: updated,
          };
        }

        // P0-08: Verify level.dat DataVersion === 4671, player AABB, live entities, POIs & out-of-box support before resumed rollback!
        try {
          await verifyRollbackWorldSafety({
            realWorldDir: paths.realWorldDir,
            dimensionId: opts.worldSource.dimensionId,
            targetRegionCoord: paths.targetRegionCoord,
            liveBuf,
            backupBuf,
          });
          const fullRollbackAudit = await auditLiveWorldSafetyForRollback({
            worldDir: paths.realWorldDir,
            dimensionId: opts.worldSource.dimensionId,
            targetMcaPath: paths.targetMcaPath,
            restoredMcaBytes: backupBuf,
            worldBounds: opts.worldSource.bounds,
          });
          if (!fullRollbackAudit.ok) {
            throw new Error(
              `ROLLBACK_SAFETY_BLOCKED: ${fullRollbackAudit.blockers.map((b) => `${b.code}:${b.message}`).join(" | ")}`,
            );
          }
        } catch (safetyErr) {
          const msg = safetyErr instanceof Error ? safetyErr.message : String(safetyErr);
          const updated: WorldWriteBackJournal = {
            ...targetJournal,
            phase: "manual_intervention_required",
            updatedAtIso: nowIso,
            lastError: msg,
            recoveryNote: `续做回滚前安全复核未通过（${msg}），已中止自动覆盖并保留现场。`,
          };
          writeJsonAtomicFsync(paths.journalPath, updated);
          return {
            txId: updated.txId,
            previousPhase,
            finalPhase: updated.phase,
            targetMcaPath: paths.targetMcaPath,
            liveSha256: liveSha,
            note: updated.recoveryNote!,
            journal: updated,
          };
        }

        const restoreTmp = `${paths.targetMcaPath}.rb_rollback_tmp_${cleanTxId}`;
        writeAndFsyncBytes(restoreTmp, backupBuf);
        if (sha256File(restoreTmp) !== targetJournal.originalMcaSha256) {
          throw new Error("RECOVER_ROLLBACK_STAGED_SHA_MISMATCH");
        }
        await lock.replaceFileAtomic(restoreTmp, paths.targetMcaPath, paths.sameVolRollbackBackupPath);
        const restoredSha = sha256File(paths.targetMcaPath);
        if (restoredSha !== targetJournal.originalMcaSha256) {
          throw new Error(`RECOVER_ROLLBACK_VERIFY_FAILED: ${restoredSha} != ${targetJournal.originalMcaSha256}`);
        }
        const durableOk = ensureDurableBackupIntact(
          paths.backupMcaPath,
          paths.sameVolBackupPath,
          targetJournal.originalMcaSha256,
        );
        const updated: WorldWriteBackJournal = {
          ...targetJournal,
          phase: "rolled_back",
          rolledBackAtIso: new Date().toISOString(),
          updatedAtIso: new Date().toISOString(),
          recoveryNote: "已续做中断的回滚事务，逐字节验证并完整还原原始区域文件。",
        };
        writeJsonAtomicFsync(paths.journalPath, updated);
        cleanupVerifiedTransients(durableOk);
        return {
          txId: updated.txId,
          previousPhase,
          finalPhase: updated.phase,
          targetMcaPath: paths.targetMcaPath,
          liveSha256: restoredSha,
          note: updated.recoveryNote!,
          journal: updated,
        };
      }

      // Normal interrupted commit that actually landed on disk: verify 1024-slot layout AND preserve/repair durable backup!
      const layout = auditMcaRegionBufferLayout(fs.readFileSync(paths.targetMcaPath));
      if (layout.ok && layout.is4KbAligned) {
        // P0-05 Row 1: NEVER delete sameVolBackupPath if durable backupMcaPath is missing — repair durable backup first!
        const durableOk = ensureDurableBackupIntact(
          paths.backupMcaPath,
          paths.sameVolBackupPath,
          targetJournal.originalMcaSha256,
        );
        const updated: WorldWriteBackJournal = {
          ...targetJournal,
          phase: "committed",
          committedAtIso: nowIso,
          updatedAtIso: nowIso,
          recoveryNote: durableOk
            ? "核验原子替换已在中断前落盘、1024 槽位布局健康且局部备份完好，已补完收口并标记为 committed。"
            : "核验原子替换已在中断前落盘且 1024 槽位布局健康，但原局部备份缺失；已标记为 committed 且未删除任何残留备份文件。",
        };
        writeJsonAtomicFsync(paths.journalPath, updated);
        cleanupVerifiedTransients(durableOk);
        return {
          txId: updated.txId,
          previousPhase,
          finalPhase: updated.phase,
          targetMcaPath: paths.targetMcaPath,
          liveSha256: liveSha,
          note: updated.recoveryNote!,
          journal: updated,
        };
      }
    }

    // Case 4: Unknown 3rd hash — NEVER overwrite live target AND NEVER delete stagedTmpPath or sameVolBackupPath!
    const updated: WorldWriteBackJournal = {
      ...targetJournal,
      phase: "manual_intervention_required",
      updatedAtIso: nowIso,
      recoveryNote: `目标 .mca 当前 SHA-256 (${liveSha}) 既不等于写前原件也不等于待提交新件（可能你已在游戏内游玩保存过，或文件已被外部修改）。为防误覆盖新进度，已拒绝自动覆写并保留全部暂存与备份证据；原始局部备份位于：${paths.backupMcaPath}`,
    };
    writeJsonAtomicFsync(paths.journalPath, updated);
    return {
      txId: updated.txId,
      previousPhase,
      finalPhase: updated.phase,
      targetMcaPath: paths.targetMcaPath,
      liveSha256: liveSha,
      note: updated.recoveryNote!,
      journal: updated,
    };
  } finally {
    await lock.release();
  }
}

/**
 * Explicit player-triggered file-level rollback of a `"committed"` D1 write-back transaction.
 * Hardened for P0-02/03/05/08:
 * - Reconstructs ALL paths strictly from trusted project + worldSource (never trusts journal absolute paths).
 * - Re-reads journal & re-verifies project state INSIDE `session.lock`.
 * - Single-read verifies `backupMcaPath` into `Buffer` ONCE, verifies `level.dat` DataVersion === 4671
 *   and single-player `Data.Player.Pos` AABB collision (P0-08), writes `restoreTmp` from that exact buffer,
 *   verifies `restoreTmp` SHA-256, persists `phase: "rolling_back"` BEFORE swapping, verifies live SHA-256,
 *   persists `phase: "rolled_back"`, and ONLY THEN deletes `sameVolRollbackBackupPath`!
 */
export async function rollbackWorldWriteBackTransaction(opts: {
  readonly projectDir: string;
  readonly projectId: ProjectId;
  readonly worldSource: TrustedWorldSourceContext;
  readonly txId: string;
  readonly onVerifyProjectStateInLock?: () => Promise<void> | void;
  readonly _debugFaultInjection?: WorldWriteBackDebugFault;
  readonly _debugHooks?: WorldWriteBackDebugHooks;
}): Promise<WorldWriteBackRollbackResult> {
  const cleanTxId = assertValidTxId(opts.txId);
  const jPath = getJournalPath(opts.projectDir, cleanTxId);
  if (!fs.existsSync(jPath)) {
    throw new Error(`WRITEBACK_TX_NOT_FOUND: Transaction journal not found for txId="${cleanTxId}"`);
  }
  const initialParsed = JSON.parse(fs.readFileSync(jPath, "utf8")) as unknown;
  if (!isValidPersistedJournal(initialParsed, cleanTxId)) {
    throw new Error(`CORRUPT_OR_TRUNCATED_JOURNAL: Transaction journal "${cleanTxId}" is corrupt or invalid.`);
  }

  // P0-02: Validate & reconstruct all paths from trusted project + worldSource BEFORE locking!
  const paths = await reconstructAndVerifyTrustedTxPaths({
    projectDir: opts.projectDir,
    projectId: opts.projectId,
    worldSource: opts.worldSource,
    txId: cleanTxId,
    journal: initialParsed,
  });

  if (initialParsed.phase !== "committed") {
    throw new Error(
      `WRITEBACK_ROLLBACK_INVALID_PHASE: Only "committed" transactions can be rolled back (tx "${cleanTxId}" is in phase "${initialParsed.phase}").`,
    );
  }

  const lock = await acquireWorldSessionLock(paths.realWorldDir);
  try {
    // Re-read journal INSIDE exclusive lock
    const freshParsed = JSON.parse(fs.readFileSync(paths.journalPath, "utf8")) as unknown;
    if (!isValidPersistedJournal(freshParsed, cleanTxId)) {
      throw new Error(`CORRUPT_OR_TRUNCATED_JOURNAL: Transaction journal "${cleanTxId}" is invalid.`);
    }
    const journal = freshParsed;
    if (journal.phase !== "committed") {
      throw new Error(
        `WRITEBACK_ROLLBACK_INVALID_PHASE: Only "committed" transactions can be rolled back (tx "${cleanTxId}" is now in phase "${journal.phase}").`,
      );
    }

    if (opts.onVerifyProjectStateInLock) {
      await opts.onVerifyProjectStateInLock();
    }

    // Re-verify realpath safety inside lock
    assertWorldWriteBackPathsSafe({
      worldDir: paths.realWorldDir,
      dimensionId: opts.worldSource.dimensionId,
      targetRegionFile: paths.targetRegionFile,
    });

    if (!fs.existsSync(paths.targetMcaPath)) {
      throw new Error(`WRITEBACK_TARGET_MISSING: Target region file missing at ${paths.targetMcaPath}`);
    }
    const liveBuf = fs.readFileSync(paths.targetMcaPath);
    const liveSha = sha256Bytes(liveBuf);
    if (!journal.stagedNewMcaSha256 || liveSha !== journal.stagedNewMcaSha256) {
      throw new Error(
        `LIVE_WORLD_MODIFIED_SINCE_WRITEBACK: Live ${journal.targetRegionFile} SHA-256 (${liveSha}) no longer matches committed write-back (${journal.stagedNewMcaSha256 ?? "unknown"}). Refusing file-level overwrite so newer Minecraft gameplay/edits are never lost; use reconcile_live instead.`,
      );
    }

    // P0-05: Single-read verified backup buffer (NEVER double-read backupMcaPath!)
    if (!fs.existsSync(paths.backupMcaPath)) {
      throw new Error(`WRITEBACK_BACKUP_MISSING: Backup file missing at ${paths.backupMcaPath}`);
    }
    const backupBuf = fs.readFileSync(paths.backupMcaPath);
    if (sha256Bytes(backupBuf) !== journal.originalMcaSha256) {
      throw new Error("WRITEBACK_BACKUP_CORRUPT: Local backup .mca SHA-256 does not match originalMcaSha256.");
    }

    // P0-08: Verify level.dat DataVersion === 4671, player AABB, live entities, POIs & out-of-box support before rollback!
    await verifyRollbackWorldSafety({
      realWorldDir: paths.realWorldDir,
      dimensionId: opts.worldSource.dimensionId,
      targetRegionCoord: paths.targetRegionCoord,
      liveBuf,
      backupBuf,
    });
    const fullRollbackAudit = await auditLiveWorldSafetyForRollback({
      worldDir: paths.realWorldDir,
      dimensionId: opts.worldSource.dimensionId,
      targetMcaPath: paths.targetMcaPath,
      restoredMcaBytes: backupBuf,
      worldBounds: opts.worldSource.bounds,
    });
    if (!fullRollbackAudit.ok) {
      throw new Error(
        `ROLLBACK_SAFETY_BLOCKED: ${fullRollbackAudit.blockers.map((b) => `${b.code}:${b.message}`).join(" | ")}`,
      );
    }

    const restoreTmp = `${paths.targetMcaPath}.rb_rollback_tmp_${cleanTxId}`;
    const restoreBak = paths.sameVolRollbackBackupPath;

    // Write restoreTmp from the exact already-verified single-read `backupBuf` & re-verify written SHA!
    writeAndFsyncBytes(restoreTmp, backupBuf);
    if (sha256File(restoreTmp) !== journal.originalMcaSha256) {
      try {
        fs.rmSync(restoreTmp, { force: true });
      } catch {
        // ignore
      }
      throw new Error("ROLLBACK_STAGED_VERIFY_FAILED: Written rollback temp file SHA-256 mismatch.");
    }

    // P0-05: Persist `phase: "rolling_back"` + fsync BEFORE calling `replaceFileAtomic`!
    const rollingBackJournal: WorldWriteBackJournal = {
      ...journal,
      phase: "rolling_back",
      sameVolRollbackBackupPath: restoreBak,
      updatedAtIso: new Date().toISOString(),
    };
    writeJsonAtomicFsync(paths.journalPath, rollingBackJournal);

    if (opts._debugHooks?.onRollbackAfterReadBeforeSwap) {
      opts._debugHooks.onRollbackAfterReadBeforeSwap({
        backupMcaPath: paths.backupMcaPath,
        targetMcaPath: paths.targetMcaPath,
      });
    }

    if (opts._debugFaultInjection === "crash_after_rolling_back_before_swap") {
      throw new Error(`DEBUG_SIMULATED_CRASH:${cleanTxId}:rolling_back_before_swap`);
    }

    try {
      await lock.replaceFileAtomic(restoreTmp, paths.targetMcaPath, restoreBak);
    } catch (err) {
      try {
        fs.rmSync(restoreTmp, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }

    if (opts._debugFaultInjection === "crash_after_rolling_back_after_swap") {
      throw new Error(`DEBUG_SIMULATED_CRASH:${cleanTxId}:rolling_back_after_swap`);
    }

    const restoredSha = sha256File(paths.targetMcaPath);
    if (restoredSha !== journal.originalMcaSha256) {
      throw new Error(
        `ROLLBACK_VERIFY_FAILED: Restored ${journal.targetRegionFile} SHA-256 (${restoredSha}) !== original (${journal.originalMcaSha256})`,
      );
    }

    const rolledBackAtIso = new Date().toISOString();
    const updated: WorldWriteBackJournal = {
      ...rollingBackJournal,
      phase: "rolled_back",
      rolledBackAtIso,
      updatedAtIso: rolledBackAtIso,
      recoveryNote: "玩家显式触发回滚，已按原始校验哈希完整还原写前区域文件。",
    };
    writeJsonAtomicFsync(paths.journalPath, updated);

    // P0-05: ONLY remove `sameVolRollbackBackupPath` AFTER `rolled_back` journal is durably persisted!
    try {
      fs.rmSync(restoreBak, { force: true });
      fsyncDirSync(paths.realRegionDir);
    } catch {
      // Non-fatal; live target & journal are already verified
    }

    return {
      txId: updated.txId,
      projectId: updated.projectId,
      targetMcaPath: paths.targetMcaPath,
      restoredSha256: restoredSha,
      rolledBackAtIso,
      journal: updated,
    };
  } finally {
    await lock.release();
  }
}
