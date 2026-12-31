/**
 * Milestone D1 Gate 3 transactional write-back engine:
 * - Two-step `preview` -> `commit` bound by cryptographic `previewDigest`.
 * - Per-touched-region surgical backup & crash-recovery journal inside `<projectDir>/world_backups/<txId>/`
 *   (NEVER copies multi-GB worlds, NEVER leaves clutter in user saves, NEVER touches Voxy/DH).
 * - Explicit `prepared -> staged -> replacing -> committed / aborted / rolled_back / manual_intervention_required`
 *   state machine held strictly under OS-level exclusive `session.lock`.
 * - Read-only startup/status pending-transaction detection (NEVER silently writes to disk on daemon startup).
 * - Explicit player-triggered `recover` (3-state SHA-256 verification; refuses unknown 3rd hash!) and
 *   `rollback` (only when live `.mca` still matches `committedNewMcaSha256`, else guides to `reconcile_live`).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  Bounds3,
  CanonicalVoxelIR,
  DimensionId,
  ProjectId,
  Vec3,
  WorldWriteBackJournal,
  WorldWriteBackPreview,
  WorldWriteBackReceipt,
} from "@renoblock/contracts";
import {
  auditMcaRegionBufferLayout,
  prepareSingleRegionWriteBack,
  verifyWrittenMcaDualLayer,
  type McVersionSnapshot,
} from "@renoblock/io";
import { assertPathInside } from "./paths.js";
import {
  acquireWorldSessionLock,
  writeAndFsyncBytes,
  writeJsonAtomicFsync,
  type WorldSessionLockHandle,
} from "./world-lock.js";

export type WorldWriteBackDebugFault =
  | "crash_after_prepared"
  | "crash_after_staged"
  | "crash_after_replacing_before_swap"
  | "crash_after_replacing_after_swap"
  | "corrupt_target_after_swap";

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

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function getWorldBackupsDir(projectDir: string): string {
  return assertPathInside(projectDir, path.join(projectDir, "world_backups"));
}

function getTxDir(projectDir: string, txId: string): string {
  if (!/^tx_[a-zA-Z0-9_-]{4,64}$/.test(txId)) {
    throw new Error(`INVALID_TX_ID: Unsafe transaction ID "${txId}"`);
  }
  return assertPathInside(getWorldBackupsDir(projectDir), path.join(getWorldBackupsDir(projectDir), txId));
}

function getJournalPath(projectDir: string, txId: string): string {
  return path.join(getTxDir(projectDir, txId), "journal.json");
}

export function allocateWorldWriteBackTxId(): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const rand = crypto.randomBytes(4).toString("hex");
  return `tx_${stamp}_${rand}`;
}

export function computeWorldWriteBackPreviewDigest(params: {
  readonly projectId: ProjectId;
  readonly revision: number;
  readonly worldDir: string;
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
    worldDir: path.resolve(params.worldDir),
    dimensionId: params.dimensionId,
    targetRegionFile: params.targetRegionFile,
    originalMcaSha256: params.originalMcaSha256,
    newMcaSha256: params.newMcaSha256,
    netChangedVoxels: params.netChangedVoxels,
    modifiedChunkCoords: params.modifiedChunkCoords,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

/**
 * Strictly read-only listing of all persisted D1 write-back journals for a project (newest first).
 * NEVER writes to disk.
 */
export function listWorldWriteBackJournals(projectDir: string): readonly WorldWriteBackJournal[] {
  const backupsDir = getWorldBackupsDir(projectDir);
  if (!fs.existsSync(backupsDir)) return [];
  const entries = fs.readdirSync(backupsDir, { withFileTypes: true });
  const journals: WorldWriteBackJournal[] = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const jPath = path.join(backupsDir, ent.name, "journal.json");
    if (!fs.existsSync(jPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(jPath, "utf8")) as WorldWriteBackJournal;
      if (parsed && parsed.schemaVersion === 1 && typeof parsed.txId === "string") {
        journals.push(parsed);
      }
    } catch {
      // Skip malformed non-journal subdirectories
    }
  }
  journals.sort((a, b) => b.createdAtIso.localeCompare(a.createdAtIso));
  return journals;
}

/** Strictly read-only detection of unfinished or manual-intervention write-back transactions. */
export function detectPendingWorldWriteBacks(projectDir: string): readonly WorldWriteBackJournal[] {
  return listWorldWriteBackJournals(projectDir).filter(
    (j) =>
      j.phase === "prepared" ||
      j.phase === "staged" ||
      j.phase === "replacing" ||
      j.phase === "manual_intervention_required",
  );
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
  readonly extraBlockers?: readonly WorldWriteBackPreview["blockers"][number][];
}): Promise<WorldWriteBackPreview> {
  const pending = detectPendingWorldWriteBacks(opts.projectDir);
  const preBlockers = [...(opts.extraBlockers ?? [])];
  if (pending.length > 0) {
    preBlockers.push({
      code: "PENDING_WRITEBACK_TX_REQUIRES_RECOVERY",
      message: `Found ${pending.length} unfinished D1 write-back transaction(s) (${pending.map((p) => `${p.txId}:${p.phase}`).join(", ")}). Run explicit world write-back recovery first.`,
      humanLabel: `检测到 ${pending.length} 笔未完成的存档直写事务，请先执行崩溃恢复（world recover）再启动新直写`,
    });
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
      dimensionId: prep.dimensionId,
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
    dimensionId: prep.dimensionId,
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
  /** Internal fault-injection hook strictly for crash/corruption recovery tests! */
  readonly _debugFaultInjection?: WorldWriteBackDebugFault;
}): Promise<WorldWriteBackReceipt> {
  const pending = detectPendingWorldWriteBacks(opts.projectDir);
  if (pending.length > 0) {
    throw new Error(
      `PENDING_WRITEBACK_TX_REQUIRES_RECOVERY: ${pending.length} unfinished transaction(s) [${pending.map((p) => `${p.txId}:${p.phase}`).join(", ")}]. Run recover before committing a new write-back.`,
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
    // Gate 1: Acquire real OS-level exclusive `session.lock` BEFORE reading final live state!
    lock = await acquireWorldSessionLock(opts.worldDir);

    // Gate 2 (Re-verified INSIDE exclusive lock — eliminates TOCTOU drift!):
    // First compute with `nowEpochSeconds: 0` to verify cryptographic previewDigest 1:1
    const prepForDigest = await prepareSingleRegionWriteBack({
      worldDir: opts.worldDir,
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
      worldDir: prepForDigest.worldDir,
      dimensionId: prepForDigest.dimensionId,
      targetRegionFile: prepForDigest.targetRegionFile,
      originalMcaSha256: prepForDigest.originalMcaSha256,
      newMcaSha256: prepForDigest.newMcaSha256,
      netChangedVoxels: prepForDigest.netChanges.length,
      modifiedChunkCoords: prepForDigest.modifiedChunkCoords,
    });
    if (livePreviewDigest !== opts.expectedPreviewDigest) {
      throw new Error(
        `PREVIEW_DIGEST_MISMATCH: Live world or project state changed since preview (expected ${opts.expectedPreviewDigest}, got ${livePreviewDigest}). Re-run preview before committing.`,
      );
    }

    // Re-pack with real current Unix seconds timestamp for modified chunks
    const prep = await prepareSingleRegionWriteBack({
      worldDir: opts.worldDir,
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

    const txId = allocateWorldWriteBackTxId();
    txDir = getTxDir(opts.projectDir, txId);
    fs.mkdirSync(txDir, { recursive: true });
    journalPath = getJournalPath(opts.projectDir, txId);

    const backupMcaPath = path.join(txDir, `backup_${prep.targetRegionFile}`);
    const stagedTmpPath = `${prep.targetMcaPath}.rb_tmp_${txId}`;
    const sameVolBackupPath = `${prep.targetMcaPath}.rb_bak_${txId}`;

    // Gate 3 Phase 1: `prepared` — fsync verified byte-for-byte backup inside `<projectDir>/world_backups/<txId>/`
    const originalBytes = fs.readFileSync(prep.targetMcaPath);
    const actualOrigSha = crypto.createHash("sha256").update(originalBytes).digest("hex");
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
      worldDir: prep.worldDir,
      dimensionId: prep.dimensionId,
      targetRegionFile: prep.targetRegionFile,
      targetMcaPath: prep.targetMcaPath,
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
      worldDir: prep.worldDir,
      dimensionId: prep.dimensionId,
      worldBounds: opts.worldBounds,
      targetRegionCoord: prep.targetRegionCoord,
      expectedChanges: prep.netChanges,
      expectedUntouchedSlotHashes: prep.originalUntouchedSlotHashes,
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

    if (opts._debugFaultInjection === "crash_after_replacing_before_swap") {
      throw new Error(`DEBUG_SIMULATED_CRASH:${txId}:replacing_before_swap`);
    }

    await lock.replaceFileAtomic(stagedTmpPath, prep.targetMcaPath, sameVolBackupPath);

    if (opts._debugFaultInjection === "crash_after_replacing_after_swap") {
      throw new Error(`DEBUG_SIMULATED_CRASH:${txId}:replacing_after_swap`);
    }

    if (opts._debugFaultInjection === "corrupt_target_after_swap") {
      // Simulate post-replace corruption to verify automatic in-lock rollback from backup!
      writeAndFsyncBytes(prep.targetMcaPath, Buffer.alloc(128, 0xee));
    }

    // Gate 3 Phase 4: Post-replace dual-layer live verification (STILL HOLDING session.lock!)
    const liveVerify = await verifyWrittenMcaDualLayer({
      mcaPath: prep.targetMcaPath,
      worldDir: prep.worldDir,
      dimensionId: prep.dimensionId,
      worldBounds: opts.worldBounds,
      targetRegionCoord: prep.targetRegionCoord,
      expectedChanges: prep.netChanges,
      expectedUntouchedSlotHashes: prep.originalUntouchedSlotHashes,
      verifyLiveWorldExtractor: true,
      snapshot: opts.snapshot,
    });

    if (!liveVerify.ok || liveVerify.mcaSha256 !== prep.newMcaSha256) {
      // Immediate in-lock automatic restoration from verified backup!
      const restoreTmp = `${prep.targetMcaPath}.rb_restore_${txId}`;
      const restoreBak = `${prep.targetMcaPath}.rb_rbak_${txId}`;
      try {
        writeAndFsyncBytes(restoreTmp, fs.readFileSync(backupMcaPath));
        await lock.replaceFileAtomic(restoreTmp, prep.targetMcaPath, restoreBak);
        try {
          fs.rmSync(restoreBak, { force: true });
          fs.rmSync(sameVolBackupPath, { force: true });
        } catch {
          // ignore
        }
        const restoredSha = sha256File(prep.targetMcaPath);
        if (restoredSha === prep.originalMcaSha256) {
          saveJournal({
            ...journal!,
            phase: "rolled_back",
            rolledBackAtIso: new Date().toISOString(),
            updatedAtIso: new Date().toISOString(),
            lastError: liveVerify.error ?? "Post-replace SHA mismatch",
            recoveryNote: "Post-replace read-back failed; automatically restored exact original backup while holding session.lock.",
          });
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
      throw new Error(`POST_REPLACE_VERIFY_FAILED: ${liveVerify.error ?? "Live SHA-256 mismatch"} (auto-rollback attempted)`);
    }

    // Success! Remove same-volume transient backup (we keep durable backup inside `<projectDir>/world_backups/<txId>/`)
    try {
      fs.rmSync(sameVolBackupPath, { force: true });
    } catch {
      // Non-fatal; target is already verified
    }

    const committedAtIso = new Date().toISOString();
    saveJournal({
      ...journal!,
      phase: "committed",
      committedAtIso,
      updatedAtIso: committedAtIso,
    });

    return {
      txId,
      projectId: opts.projectId,
      revision: opts.revision,
      phase: "committed",
      worldDir: prep.worldDir,
      dimensionId: prep.dimensionId,
      targetRegionFile: prep.targetRegionFile,
      targetMcaPath: prep.targetMcaPath,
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
 * Explicit player-triggered crash recovery for an incomplete D1 write-back transaction.
 * Strict 3-state SHA-256 inspection under exclusive `session.lock`:
 * - live === originalMcaSha256 -> clean up temp files, mark `aborted`
 * - live === stagedNewMcaSha256 (and passes 1024-slot audit) -> clean up temp files, mark `committed`
 * - live missing AND backup intact -> restore original backup atomically, mark `rolled_back`
 * - live has unknown 3rd hash (e.g., player loaded & saved world in MC!) -> NEVER overwrite! Mark `manual_intervention_required`.
 */
export async function recoverWorldWriteBackTransaction(opts: {
  readonly projectDir: string;
  readonly txId?: string;
}): Promise<WorldWriteBackRecoveryResult> {
  const targetJournal = opts.txId
    ? (JSON.parse(fs.readFileSync(getJournalPath(opts.projectDir, opts.txId), "utf8")) as WorldWriteBackJournal)
    : detectPendingWorldWriteBacks(opts.projectDir)[0];

  if (!targetJournal) {
    throw new Error("NO_PENDING_WRITEBACK_TX: No pending D1 write-back transaction found to recover.");
  }

  const jPath = getJournalPath(opts.projectDir, targetJournal.txId);
  const previousPhase = targetJournal.phase;
  if (
    previousPhase !== "prepared" &&
    previousPhase !== "staged" &&
    previousPhase !== "replacing" &&
    previousPhase !== "manual_intervention_required"
  ) {
    return {
      txId: targetJournal.txId,
      previousPhase,
      finalPhase: previousPhase,
      targetMcaPath: targetJournal.targetMcaPath,
      liveSha256: fs.existsSync(targetJournal.targetMcaPath) ? sha256File(targetJournal.targetMcaPath) : null,
      note: `Transaction ${targetJournal.txId} is already in terminal phase "${previousPhase}".`,
      journal: targetJournal,
    };
  }

  const lock = await acquireWorldSessionLock(targetJournal.worldDir);
  try {
    // Always safe to remove abandoned sibling staged temp file
    if (fs.existsSync(targetJournal.stagedTmpPath)) {
      fs.rmSync(targetJournal.stagedTmpPath, { force: true });
    }

    const targetExists = fs.existsSync(targetJournal.targetMcaPath);
    const liveSha = targetExists ? sha256File(targetJournal.targetMcaPath) : null;
    const nowIso = new Date().toISOString();

    // Case 1: Live target is missing — restore from verified backup if intact
    if (!targetExists) {
      const backupCandidate =
        fs.existsSync(targetJournal.backupMcaPath) &&
        sha256File(targetJournal.backupMcaPath) === targetJournal.originalMcaSha256
          ? targetJournal.backupMcaPath
          : fs.existsSync(targetJournal.sameVolBackupPath) &&
              sha256File(targetJournal.sameVolBackupPath) === targetJournal.originalMcaSha256
            ? targetJournal.sameVolBackupPath
            : null;

      if (!backupCandidate) {
        const updated: WorldWriteBackJournal = {
          ...targetJournal,
          phase: "manual_intervention_required",
          updatedAtIso: nowIso,
          recoveryNote:
            "目标 .mca 缺失且本地备份哈希校验未通过，已停止自动恢复，请用你自备的总备份手动恢复该区域文件。",
        };
        writeJsonAtomicFsync(jPath, updated);
        return {
          txId: updated.txId,
          previousPhase,
          finalPhase: updated.phase,
          targetMcaPath: updated.targetMcaPath,
          liveSha256: null,
          note: updated.recoveryNote!,
          journal: updated,
        };
      }

      const restoreTmp = `${targetJournal.targetMcaPath}.rb_recover_${targetJournal.txId}`;
      writeAndFsyncBytes(restoreTmp, fs.readFileSync(backupCandidate));
      fs.renameSync(restoreTmp, targetJournal.targetMcaPath);
      if (fs.existsSync(targetJournal.sameVolBackupPath)) {
        fs.rmSync(targetJournal.sameVolBackupPath, { force: true });
      }
      const restoredSha = sha256File(targetJournal.targetMcaPath);
      if (restoredSha !== targetJournal.originalMcaSha256) {
        throw new Error(`RECOVER_RESTORE_SHA_MISMATCH: expected ${targetJournal.originalMcaSha256}, got ${restoredSha}`);
      }
      const updated: WorldWriteBackJournal = {
        ...targetJournal,
        phase: "rolled_back",
        rolledBackAtIso: nowIso,
        updatedAtIso: nowIso,
        recoveryNote: "检测到替换中断导致目标文件缺失，已从逐字节校验通过的局部备份完整还原原区域文件。",
      };
      writeJsonAtomicFsync(jPath, updated);
      return {
        txId: updated.txId,
        previousPhase,
        finalPhase: updated.phase,
        targetMcaPath: updated.targetMcaPath,
        liveSha256: restoredSha,
        note: updated.recoveryNote!,
        journal: updated,
      };
    }

    // Case 2: Live target still matches exact originalMcaSha256 -> abort cleanly
    if (liveSha === targetJournal.originalMcaSha256) {
      if (fs.existsSync(targetJournal.sameVolBackupPath)) {
        fs.rmSync(targetJournal.sameVolBackupPath, { force: true });
      }
      const updated: WorldWriteBackJournal = {
        ...targetJournal,
        phase: "aborted",
        updatedAtIso: nowIso,
        recoveryNote: "核验目标 .mca 仍与写前原件逐字节一致，已清理临时文件并将事务标记为 aborted。",
      };
      writeJsonAtomicFsync(jPath, updated);
      return {
        txId: updated.txId,
        previousPhase,
        finalPhase: updated.phase,
        targetMcaPath: updated.targetMcaPath,
        liveSha256: liveSha,
        note: updated.recoveryNote!,
        journal: updated,
      };
    }

    // Case 3: Live target matches stagedNewMcaSha256 -> verify 1024-slot layout & finalize committed
    if (targetJournal.stagedNewMcaSha256 && liveSha === targetJournal.stagedNewMcaSha256) {
      const layout = auditMcaRegionBufferLayout(fs.readFileSync(targetJournal.targetMcaPath));
      if (layout.ok && layout.is4KbAligned) {
        if (fs.existsSync(targetJournal.sameVolBackupPath)) {
          fs.rmSync(targetJournal.sameVolBackupPath, { force: true });
        }
        const updated: WorldWriteBackJournal = {
          ...targetJournal,
          phase: "committed",
          committedAtIso: nowIso,
          updatedAtIso: nowIso,
          recoveryNote: "核验原子替换实际已在中断前落盘且 1024 槽位布局健康，已补完收口并标记为 committed。",
        };
        writeJsonAtomicFsync(jPath, updated);
        return {
          txId: updated.txId,
          previousPhase,
          finalPhase: updated.phase,
          targetMcaPath: updated.targetMcaPath,
          liveSha256: liveSha,
          note: updated.recoveryNote!,
          journal: updated,
        };
      }
    }

    // Case 4: Unknown 3rd hash (e.g. player played & saved in MC or external corruption) -> NEVER blindly overwrite!
    const updated: WorldWriteBackJournal = {
      ...targetJournal,
      phase: "manual_intervention_required",
      updatedAtIso: nowIso,
      recoveryNote: `目标 .mca 当前 SHA-256 (${liveSha}) 既不等于写前原件也不等于待提交新件（可能你已在游戏内游玩保存过，或文件已被外部修改）。为防误覆盖新进度，已拒绝自动覆写；原始局部备份保存在：${targetJournal.backupMcaPath}`,
    };
    writeJsonAtomicFsync(jPath, updated);
    return {
      txId: updated.txId,
      previousPhase,
      finalPhase: updated.phase,
      targetMcaPath: updated.targetMcaPath,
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
 * Refuses to overwrite if the live `.mca` SHA-256 no longer matches `stagedNewMcaSha256`
 * (meaning the player has already opened/saved the world in Minecraft -> must use `reconcile_live`!).
 */
export async function rollbackWorldWriteBackTransaction(opts: {
  readonly projectDir: string;
  readonly txId: string;
}): Promise<WorldWriteBackRollbackResult> {
  const jPath = getJournalPath(opts.projectDir, opts.txId);
  if (!fs.existsSync(jPath)) {
    throw new Error(`WRITEBACK_TX_NOT_FOUND: Transaction journal not found for txId="${opts.txId}"`);
  }
  const journal = JSON.parse(fs.readFileSync(jPath, "utf8")) as WorldWriteBackJournal;
  if (journal.phase !== "committed") {
    throw new Error(
      `WRITEBACK_ROLLBACK_INVALID_PHASE: Only "committed" transactions can be rolled back (tx "${opts.txId}" is in phase "${journal.phase}").`,
    );
  }
  if (!fs.existsSync(journal.backupMcaPath)) {
    throw new Error(`WRITEBACK_BACKUP_MISSING: Backup file missing at ${journal.backupMcaPath}`);
  }
  if (sha256File(journal.backupMcaPath) !== journal.originalMcaSha256) {
    throw new Error("WRITEBACK_BACKUP_CORRUPT: Local backup .mca SHA-256 does not match originalMcaSha256.");
  }

  const lock = await acquireWorldSessionLock(journal.worldDir);
  try {
    if (!fs.existsSync(journal.targetMcaPath)) {
      throw new Error(`WRITEBACK_TARGET_MISSING: Target region file missing at ${journal.targetMcaPath}`);
    }
    const liveSha = sha256File(journal.targetMcaPath);
    if (!journal.stagedNewMcaSha256 || liveSha !== journal.stagedNewMcaSha256) {
      throw new Error(
        `LIVE_WORLD_MODIFIED_SINCE_WRITEBACK: Live ${journal.targetRegionFile} SHA-256 (${liveSha}) no longer matches committed write-back (${journal.stagedNewMcaSha256 ?? "unknown"}). Refusing file-level overwrite so newer Minecraft gameplay/edits are never lost; use reconcile_live instead.`,
      );
    }

    const restoreTmp = `${journal.targetMcaPath}.rb_rollback_tmp_${journal.txId}`;
    const restoreBak = `${journal.targetMcaPath}.rb_rollback_bak_${journal.txId}`;
    writeAndFsyncBytes(restoreTmp, fs.readFileSync(journal.backupMcaPath));
    try {
      await lock.replaceFileAtomic(restoreTmp, journal.targetMcaPath, restoreBak);
      try {
        fs.rmSync(restoreBak, { force: true });
      } catch {
        // ignore
      }
    } catch (err) {
      try {
        fs.rmSync(restoreTmp, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }

    const restoredSha = sha256File(journal.targetMcaPath);
    if (restoredSha !== journal.originalMcaSha256) {
      throw new Error(
        `ROLLBACK_VERIFY_FAILED: Restored ${journal.targetRegionFile} SHA-256 (${restoredSha}) !== original (${journal.originalMcaSha256})`,
      );
    }

    const rolledBackAtIso = new Date().toISOString();
    const updated: WorldWriteBackJournal = {
      ...journal,
      phase: "rolled_back",
      rolledBackAtIso,
      updatedAtIso: rolledBackAtIso,
      recoveryNote: "玩家显式触发回滚，已按原始校验哈希完整还原写前区域文件。",
    };
    writeJsonAtomicFsync(jPath, updated);

    return {
      txId: journal.txId,
      projectId: journal.projectId,
      targetMcaPath: journal.targetMcaPath,
      restoredSha256: restoredSha,
      rolledBackAtIso,
      journal: updated,
    };
  } finally {
    await lock.release();
  }
}
