import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  coordsFromIndex,
  isValidProjectId,
  makeBlockState,
  MC_1_21_11_VERSION_CONTEXT,
  PermissionCode,
  resolveZoneIntentRule,
  voxelIndex,
  VoxelPresence,
  type BaseAnalysisSnapshot,
  type BlockStateSpec,
  type Bounds3,
  type BuildProfile,
  type CanonicalVoxelIR,
  type CheckFinding,
  type CompactPatchOp,
  type DefectFingerprint,
  type DeliveryAuditStatus,
  type DeliveryBom,
  type DeliveryKind,
  type ExportDeliveryReceipt,
  type GlobalResourcePackEntry,
  type GroupDecisionRecord,
  type GroupedPatchArtifact,
  type GroupToggleState,
  type HorizontalDir,
  type IntentPatchGroup,
  type LandmarkProtectionLevel,
  type PalettePolicy,
  type PatchMaterializationImpact,
  type PatchProducerKind,
  type PlanProposal,
  type ProjectEdgePolicy,
  type ProjectId,
  type ProjectRecord,
  type SiteIdentityDigest,
  type SurvivalPaletteFilter,
  type SurvivalTier,
  type Vec3,
  type VerifyAndDeliveryReport,
  type VersionContext,
  type ZoneIntentRule,
} from "@renoblock/contracts";
import {
  assertSupportedRenovationVersion,
  loadMc12111Snapshot,
  readLitematic,
  writeLitematic,
  type McVersionSnapshot,
} from "@renoblock/io";
import {
  auditSurvival,
  collectBaseDefectFingerprints,
  computeBlockLight3D,
  computeCompactWriteDiff,
  computeDeliveryBom,
  computeNaturalHeightmap,
  computeSiteIdentityDigest,
  computeSkyColumnLight,
  computeSpawnableDarkSpots,
  convertScriptResultToGroupedPatch,
  createBaseAnalysisSnapshot,
  extractHardFactSkeleton,
  facadeElevationSheet,
  findLocks,
  formatCompactAgentSkeleton,
  groupedPatchToIntentGroups,
  inspectPoints,
  lintRenovationScript,
  materialize,
  materializeGroupedPatch,
  probeRegion,
  queryBlocks,
  queryDarkSpots,
  renderAllFacadeElevations,
  SiteIdentityMismatchError,
  sliceRegion,
  traceNetwork,
  trialRevertGroup,
  trialRevertGroupedPatch,
  type AutoLightDiagnostics,
  type CompactWriteDiff,
  type LockComputationResult,
  type MaterializeGroupedPatchResult,
  type MaterializeResult,
  type NetworkKind,
  type ScriptLintResult,
  type SpawnableDarkSpotSet,
  type TrialRevertDetailedResult,
} from "@renoblock/core";
import {
  BrowserUnavailableError,
  buildLocksOverlayMesh,
  buildPackOklabLookup,
  buildRemovedDiffOverlayMesh,
  buildSceneMeshes,
  computeChangedVoxelMask,
  createResourceStack,
  encodeBinaryScene,
  ensureVanillaAssets,
  getDefaultVanillaCacheDir,
  inspectPackBlocks,
  loadPackLayer,
  PersistentWebGLRenderer,
  renderCustomViewBatch,
  renderFastDiagnosticCard,
  type AssetMirrorMode,
  type CustomViewRequest,
  type FastDiagnosticCardResult,
  type FastSeparateImageItem,
  type PackAssetLayer,
  type ResolvedResourceStack,
} from "@renoblock/render";
import {
  buildStatelessSyncHeader,
  ConflictRevisionStaleError,
  EventHub,
  IdempotencyRing,
  KeyedMutex,
  type AiBusyState,
  type RevisionLogEntry,
  type StatelessSyncHeader,
} from "./concurrency.js";
import {
  allocateProjectId,
  assertPathInside,
  atomicWriteBytes,
  atomicWriteJson,
  atomicWriteText,
  getGlobalPacksConfigPath,
  getGlobalPacksDir,
  getProjectDir,
  getProjectsRoot,
  MAX_EMBEDDED_SCHEMATIC_BYTES,
} from "./paths.js";
import { runScriptInWorker, writeWorkerCache } from "./script-runner.js";

export interface IterationRecord {
  readonly iteration: number;
  readonly createdAtIso: string;
  readonly client: string;
  readonly summary: string;
  readonly seed: number;
  readonly scriptRelPath: string;
  readonly scriptSha256?: string;
  readonly patchRelPath?: string;
  readonly patchSha256?: string;
  readonly producer?: PatchProducerKind;
  readonly auditRelPath: string;
  readonly renderRelPaths: readonly string[];
  readonly groupIds: readonly string[];
  readonly totalChangedVoxels: number;
  readonly changedBounds: Bounds3 | null;
  readonly blockedOpsCount: number;
  readonly auditPassed: boolean;
  readonly newRegressionsCount: number;
  readonly inheritedWarningsCount: number;
  readonly advisoriesCount: number;
  readonly darkSpotsEnclosed: number;
  readonly darkSpotsTotal: number;
  readonly recycleSavingsCount: number;
  readonly impactSummary?: {
    readonly requestedOpCount: number;
    readonly appliedDirectCount: number;
    readonly explicitNetChangedCount: number;
    readonly indirectNetChangedCount: number;
    readonly derivedIndirectCount: number;
    readonly pausedRiskBranchesCount: number;
    readonly allRequestedPromisesMet: boolean;
  };
  readonly timingMs: {
    readonly lintMs: number;
    readonly scriptMs: number;
    readonly materializeMs: number;
    readonly auditMs: number;
    readonly renderMs: number;
    readonly totalMs: number;
  };
}

export interface PersistedProjectState {
  readonly record: ProjectRecord;
  /** Original schematic directory (for resolving workspace-relative `scriptPath` without colliding with daemon install cwd). */
  readonly sourceDir?: string;
  /** Explicitly chosen single region when source schematic had multiple regions. */
  readonly selectedRegionName?: string;
  readonly activeIteration: number | null;
  /** Effective disabled union (`temporarilyHiddenGroupIds ∪ rejectedGroupIds`) kept 100% backwards-compatible. */
  readonly disabledGroupIds: readonly string[];
  /** GroupIds temporarily hidden for live preview only (never implies permanent rejection!). */
  readonly temporarilyHiddenGroupIds?: readonly string[];
  /** Persistent set of groupIds explicitly permanently rejected by the player (survives temporary "enable all", iterations & rollbacks!). */
  readonly rejectedGroupIds?: readonly string[];
  /** Explicit player group decision records (D-29 GroupDecisionRecord). */
  readonly groupDecisions?: readonly GroupDecisionRecord[];
  readonly iterations: readonly IterationRecord[];
  readonly plans: readonly PlanProposal[];
  readonly activePlanId?: string;
  readonly revisionLog: readonly RevisionLogEntry[];
}

interface HistoricalPreviewEntry {
  readonly mat: MaterializeResult;
  readonly blockLight: Uint8Array;
  readonly skyLight: Uint8Array;
  readonly darkSpots: SpawnableDarkSpotSet;
  readonly groups: readonly IntentPatchGroup[];
  readonly analysisKey: string;
  readonly rejectedKey: string;
}

interface LoadedProjectCache {
  baseIr: CanonicalVoxelIR;
  baseSnapshot: BaseAnalysisSnapshot;
  lockResult: LockComputationResult;
  baseDefectFingerprints: ReadonlySet<DefectFingerprint>;
  workerCachePath: string;
  analysisKey: string;
  sharedSymbols: Map<string, string>;
  activeIterationLoaded: number | null;
  activeReplayError?: string;
  activePatchArtifact?: GroupedPatchArtifact;
  activeImpact?: PatchMaterializationImpact;
  activeGroups?: readonly IntentPatchGroup[];
  activeFullMat?: MaterializeResult;
  activeMat?: MaterializeResult;
  activeBlockLight?: Uint8Array;
  activeSkyLight?: Uint8Array;
  activeDarkSpots?: SpawnableDarkSpotSet;
  activeAudit?: VerifyAndDeliveryReport;
  activeBom?: DeliveryBom;
  activeBomFull?: DeliveryBom;
  activeDiff?: CompactWriteDiff;
  baseBlockLight?: Uint8Array;
  baseSkyLight?: Uint8Array;
  baseDarkSpots?: SpawnableDarkSpotSet;
  disabledKey: string;
  previewIterCache?: Map<number, HistoricalPreviewEntry>;
}

export interface SavedImageArtifact {
  readonly label: string;
  readonly filePath: string;
  readonly relPath: string;
  readonly mimeType: "image/jpeg" | "image/png";
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
  readonly bytes: Uint8Array;
}

export interface AnalysisArtifactPaths {
  readonly skeletonJsonPath: string;
  readonly locksFullJsonPath: string;
  readonly elevationsTxtPath: string;
}

const DEFAULT_SURVIVAL_FILTER: SurvivalPaletteFilter = {
  enabled: true,
  preset: "mid_nether",
  bannedBlockIds: [],
  preferredBlockIds: [],
  recycleFirst: true,
};

const MAX_REVISION_LOG = 64;

function mapSurvivalPresetToTier(preset: SurvivalPaletteFilter["preset"]): SurvivalTier {
  if (preset === "early") return "early_stone";
  if (preset === "late_end") return "endgame";
  return "post_nether";
}

function buildPalettePolicy(buildProfile: BuildProfile, filter: SurvivalPaletteFilter): Partial<PalettePolicy> {
  const active = buildProfile === "survival_base" && filter.enabled;
  return {
    excludeSurvivalUnobtainable: active,
    softPenalizeExpensive: active,
    survivalTier: mapSurvivalPresetToTier(filter.preset),
    recycleFirst: filter.recycleFirst ?? (buildProfile === "survival_base"),
    // Banned blocklist is ALWAYS enforced in both Survival & Creative modes regardless of survivalFilter.enabled!
    excludedBlockIds: [...filter.bannedBlockIds],
    preferredBlockIds: filter.preferredBlockIds ? [...filter.preferredBlockIds] : [],
  };
}

function applyZoneRulesToLocks(
  baseIr: CanonicalVoxelIR,
  baseLockResult: LockComputationResult,
  zoneRules: readonly ZoneIntentRule[],
  clusters?: readonly { readonly clusterId: string; readonly bounds: Bounds3 }[],
): { readonly lockResult: LockComputationResult; readonly warnings: readonly string[] } {
  const warnings: string[] = [];
  const clusterById = new Map<string, { readonly clusterId: string; readonly bounds: Bounds3 }>();
  if (clusters) {
    for (const c of clusters) clusterById.set(c.clusterId, c);
  }
  const resolveBounds = (r: ZoneIntentRule): Bounds3 | undefined =>
    r.bounds ?? (r.clusterId ? clusterById.get(r.clusterId)?.bounds : undefined);

  const hasHardZone = zoneRules.some(
    (r) => resolveBounds(r) !== undefined && (r.intensity === "locked" || r.landmarkProtection === "strict"),
  );
  if (!hasHardZone) {
    for (const r of zoneRules) {
      const resolved = resolveZoneIntentRule(r);
      if (resolved.downgradedWarning) warnings.push(resolved.downgradedWarning);
    }
    return { lockResult: baseLockResult, warnings };
  }

  const mask = new Uint8Array(baseLockResult.permissionMask);
  const reasons = new Map(baseLockResult.lockReasons);
  const { size } = baseIr;

  for (const rawRule of zoneRules) {
    const resolved = resolveZoneIntentRule(rawRule);
    if (resolved.downgradedWarning) warnings.push(resolved.downgradedWarning);
    const rule = resolved.rule;
    const ruleBounds = resolveBounds(rule);
    if (!ruleBounds) continue;
    const isHardLock = rule.intensity === "locked" || resolved.effectiveLandmarkProtection === "strict";
    if (!isHardLock) continue;
    const reasonTag =
      rule.intensity === "locked"
        ? `user_zone_locked:${rule.id}`
        : `user_landmark_strict:${rule.id}`;

    const minX = Math.max(0, Math.trunc(ruleBounds.min.x));
    const minY = Math.max(0, Math.trunc(ruleBounds.min.y));
    const minZ = Math.max(0, Math.trunc(ruleBounds.min.z));
    const maxX = Math.min(size.x - 1, Math.trunc(ruleBounds.max.x));
    const maxY = Math.min(size.y - 1, Math.trunc(ruleBounds.max.y));
    const maxZ = Math.min(size.z - 1, Math.trunc(ruleBounds.max.z));

    for (let y = minY; y <= maxY; y++) {
      for (let z = minZ; z <= maxZ; z++) {
        for (let x = minX; x <= maxX; x++) {
          const idx = voxelIndex(x, y, z, size);
          if (mask[idx]! < PermissionCode.RED) {
            mask[idx] = PermissionCode.RED;
          }
          if (!reasons.has(idx)) {
            reasons.set(idx, reasonTag);
          }
        }
      }
    }
  }

  let red = 0, yellow = 0, orangeReskin = 0, customState = 0, readonlyCount = 0, green = 0;
  for (let i = 0; i < mask.length; i++) {
    const p = mask[i]!;
    if (p === PermissionCode.RED) red++;
    else if (p === PermissionCode.YELLOW) yellow++;
    else if (p === PermissionCode.ORANGE_RESKIN) orangeReskin++;
    else if (p === PermissionCode.READONLY) readonlyCount++;
    else if (p === PermissionCode.CUSTOM_STATE) customState++;
    else green++;
  }

  return {
    lockResult: {
      ...baseLockResult,
      permissionMask: mask,
      lockReasons: reasons,
      stats: { red, yellow, orangeReskin, customState, readonly: readonlyCount, green },
    },
    warnings,
  };
}

/** Deterministic flat RLE encoder `[value, runLength, ...]` for compact workspace exports. */
function encodeRleFlat(arr: ArrayLike<number>): number[] {
  const len = arr.length;
  if (len === 0) return [];
  const out: number[] = [];
  let curVal = arr[0]!;
  let run = 1;
  for (let i = 1; i < len; i++) {
    const v = arr[i]!;
    if (v === curVal) {
      run++;
    } else {
      out.push(curVal, run);
      curVal = v;
      run = 1;
    }
  }
  out.push(curVal, run);
  return out;
}

/**
 * Enforces Zero Silent Alteration PASS on audit reports: whenever `impact.allRequestedPromisesMet === false`,
 * appends explicit ERROR findings and forces `offline_checks.passed = false`.
 */
function mergeImpactIntoAuditReport(
  audit: VerifyAndDeliveryReport,
  impact: PatchMaterializationImpact,
): VerifyAndDeliveryReport {
  if (impact.allRequestedPromisesMet) return audit;
  const extra: CheckFinding[] = [];
  const zeroPos: Vec3 = { x: 0, y: 0, z: 0 };
  if (impact.blockedByLockCount > 0) {
    extra.push({
      ruleId: "PATCH_BLOCKED_BY_LOCK",
      severity: "ERROR",
      pos: zeroPos,
      causeSignature: `blocked_lock:${impact.blockedByLockCount}`,
      fingerprint: `PATCH_BLOCKED_BY_LOCK|0,0,0|${impact.blockedByLockCount}`,
      message: `${impact.blockedByLockCount} requested patch op(s) were blocked by topological/user locks (Zero Silent Alteration PASS).`,
    });
  }
  if (impact.blockedByPolicyCount > 0) {
    extra.push({
      ruleId: "PATCH_BLOCKED_BY_POLICY",
      severity: "ERROR",
      pos: zeroPos,
      causeSignature: `blocked_policy:${impact.blockedByPolicyCount}`,
      fingerprint: `PATCH_BLOCKED_BY_POLICY|0,0,0|${impact.blockedByPolicyCount}`,
      message: `${impact.blockedByPolicyCount} requested patch op(s) were blocked by writePolicy/expectedOld/survival filter.`,
    });
  }
  if (impact.invalidBlockStateCount > 0) {
    extra.push({
      ruleId: "PATCH_INVALID_BLOCK_STATE",
      severity: "ERROR",
      pos: zeroPos,
      causeSignature: `invalid_state:${impact.invalidBlockStateCount}`,
      fingerprint: `PATCH_INVALID_BLOCK_STATE|0,0,0|${impact.invalidBlockStateCount}`,
      message: `${impact.invalidBlockStateCount} requested patch op(s) contained fabricated or invalid block states.`,
    });
  }
  for (const br of impact.pausedRiskBranches.slice(0, 20)) {
    const pk = `${br.affectedPos.x},${br.affectedPos.y},${br.affectedPos.z}`;
    extra.push({
      ruleId: "INDIRECT_RISK_PAUSED",
      severity: "ERROR",
      pos: br.affectedPos,
      causeSignature: `${br.kind}:${pk}`,
      fingerprint: `INDIRECT_RISK_PAUSED|${pk}|${br.kind}`,
      message: br.reason,
    });
  }
  for (const r of impact.unverifiedReasons) {
    if (r.startsWith("MISSING_GROUP_DEPENDENCY:")) {
      extra.push({
        ruleId: "PATCH_MISSING_DEPENDENCY",
        severity: "ERROR",
        pos: zeroPos,
        causeSignature: r,
        fingerprint: `PATCH_MISSING_DEPENDENCY|0,0,0|${r}`,
        message: `Enabled group is missing a required dependency (${r}).`,
      });
    }
  }
  return {
    ...audit,
    offline_checks: {
      ...audit.offline_checks,
      passed: false,
      new_regressions: [...audit.offline_checks.new_regressions, ...extra],
    },
  };
}

function computeEffectiveMinCorner(frame: CanonicalVoxelIR["originalFrame"]): Vec3 {
  const minAxis = (pos: number, signedSize: number): number =>
    signedSize < 0 ? pos + signedSize + 1 : pos;
  return {
    x: minAxis(frame.originalPosition.x, frame.originalSignedSize.x) + frame.negativeShift.x,
    y: minAxis(frame.originalPosition.y, frame.originalSignedSize.y) + frame.negativeShift.y,
    z: minAxis(frame.originalPosition.z, frame.originalSignedSize.z) + frame.negativeShift.z,
  };
}

function buildDiffPatchFromCandidateIr(params: {
  readonly projectId: ProjectId;
  readonly expectedRevision: number;
  readonly baseIr: CanonicalVoxelIR;
  readonly baseSiteIdentity: SiteIdentityDigest;
  readonly candidateIr: CanonicalVoxelIR;
  readonly candidateLabel: string;
  readonly groupId?: string;
}): GroupedPatchArtifact {
  const { baseIr, candidateIr } = params;
  if (candidateIr.dataVersion !== baseIr.dataVersion) {
    throw new Error(
      `VERSION_MISMATCH: Candidate DataVersion (${candidateIr.dataVersion}) does not match base DataVersion (${baseIr.dataVersion}). Same-version renovation only.`,
    );
  }

  const baseMin = computeEffectiveMinCorner(baseIr.originalFrame);
  const candMin = computeEffectiveMinCorner(candidateIr.originalFrame);
  const candShift: Vec3 = {
    x: candMin.x - baseMin.x,
    y: candMin.y - baseMin.y,
    z: candMin.z - baseMin.z,
  };

  const minX = Math.min(0, candShift.x);
  const minY = Math.min(0, candShift.y);
  const minZ = Math.min(0, candShift.z);
  const maxX = Math.max(baseIr.size.x - 1, candShift.x + candidateIr.size.x - 1);
  const maxY = Math.max(baseIr.size.y - 1, candShift.y + candidateIr.size.y - 1);
  const maxZ = Math.max(baseIr.size.z - 1, candShift.z + candidateIr.size.z - 1);

  const unionVol = (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1);
  if (unionVol > 4_000_000) {
    throw new RangeError(
      `Candidate alignment union volume ${unionVol.toLocaleString()} exceeds 4,000,000-voxel safety cap (check schematic origin alignment).`,
    );
  }

  const palette: BlockStateSpec[] = [];
  const paletteMap = new Map<string, number>();
  const intern = (spec: BlockStateSpec): number => {
    const canon = makeBlockState(spec.blockId, spec.properties ?? {});
    const existing = paletteMap.get(canon.stateStr);
    if (existing !== undefined) return existing;
    const idx = palette.length;
    palette.push(canon);
    paletteMap.set(canon.stateStr, idx);
    return idx;
  };

  const baseSpecAt = (bx: number, by: number, bz: number): BlockStateSpec | null => {
    if (bx < 0 || by < 0 || bz < 0 || bx >= baseIr.size.x || by >= baseIr.size.y || bz >= baseIr.size.z) return null;
    const i = voxelIndex(bx, by, bz, baseIr.size);
    return baseIr.presence[i] === VoxelPresence.BLOCK ? baseIr.palette[baseIr.paletteIndices[i]!]! : null;
  };

  const candSpecAt = (bx: number, by: number, bz: number): BlockStateSpec | null => {
    const cx = bx - candShift.x;
    const cy = by - candShift.y;
    const cz = bz - candShift.z;
    if (cx < 0 || cy < 0 || cz < 0 || cx >= candidateIr.size.x || cy >= candidateIr.size.y || cz >= candidateIr.size.z) {
      return null;
    }
    const i = voxelIndex(cx, cy, cz, candidateIr.size);
    return candidateIr.presence[i] === VoxelPresence.BLOCK ? candidateIr.palette[candidateIr.paletteIndices[i]!]! : null;
  };

  const ops: CompactPatchOp[] = [];
  for (let y = minY; y <= maxY; y++) {
    for (let z = minZ; z <= maxZ; z++) {
      for (let x = minX; x <= maxX; x++) {
        const bSpec = baseSpecAt(x, y, z);
        const cSpec = candSpecAt(x, y, z);
        const bStr = bSpec?.stateStr ?? "AIR";
        const cStr = cSpec?.stateStr ?? "AIR";
        if (bStr === cStr) continue;
        ops.push({
          pos: { x, y, z },
          expectedOldPresence: bSpec ? VoxelPresence.BLOCK : VoxelPresence.AIR,
          ...(bSpec ? { expectedOldStateIdx: intern(bSpec) } : {}),
          newPresence: cSpec ? VoxelPresence.BLOCK : VoxelPresence.AIR,
          ...(cSpec ? { newStateIdx: intern(cSpec) } : {}),
          writePolicy: "green_replace",
        });
      }
    }
  }

  const groupId = params.groupId ?? "candidate/full_litematic_diff";
  const groupEntry = {
    groupId,
    order: 0,
    description: `Read-only full .litematic candidate diff (${params.candidateLabel})`,
    ops,
  };
  const h = crypto.createHash("sha256");
  h.update(
    JSON.stringify({
      projectId: params.projectId,
      expectedRevision: params.expectedRevision,
      baseDigest: params.baseSiteIdentity.compositeDigest,
      palette: palette.map((p) => p.stateStr),
      groupEntry,
    }),
  );

  return {
    schemaVersion: 1,
    artifactId: `cand_${h.digest("hex").slice(0, 12)}`,
    projectId: params.projectId,
    expectedRevision: params.expectedRevision,
    producer: "external_full_litematic",
    baseSiteIdentity: params.baseSiteIdentity,
    coordinateFrame: {
      origin: {
        x: baseIr.originalFrame.originalPosition.x,
        y: baseIr.originalFrame.originalPosition.y,
        z: baseIr.originalFrame.originalPosition.z,
      },
      signedSize: {
        x: baseIr.originalFrame.originalSignedSize.x,
        y: baseIr.originalFrame.originalSignedSize.y,
        z: baseIr.originalFrame.originalSignedSize.z,
      },
      negativeShift: {
        x: baseIr.originalFrame.negativeShift.x,
        y: baseIr.originalFrame.negativeShift.y,
        z: baseIr.originalFrame.negativeShift.z,
      },
    },
    palette,
    groups: [groupEntry],
  };
}

export interface CompareSchematicsReadOnlyOptions {
  readonly baseRegionName?: string;
  readonly candidateRegionName?: string;
  readonly buildProfile?: BuildProfile;
  readonly survivalFilter?: SurvivalPaletteFilter;
  readonly zoneRules?: readonly ZoneIntentRule[];
  readonly boundaryTruncated?: boolean;
  readonly maxWallColumnHeight?: number;
  readonly groupId?: string;
}

export interface CompareSchematicsReadOnlyResult {
  readonly passed: boolean;
  readonly baseSiteIdentity: SiteIdentityDigest;
  readonly candidateSiteIdentity: SiteIdentityDigest;
  readonly patchArtifact: GroupedPatchArtifact;
  readonly impact: PatchMaterializationImpact;
  readonly audit: VerifyAndDeliveryReport;
  readonly bom: DeliveryBom;
  readonly diff: CompactWriteDiff;
  readonly materialization: MaterializeGroupedPatchResult;
}

/**
 * Zero-AI pure deterministic dual-schematic verifier: reads `basePath` and `candidatePath` strictly read-only,
 * diffs them into a single-group `GroupedPatchArtifact`, and executes the full lock/whitelist/indirect-impact/audit
 * pipeline with Zero Silent Alteration PASS.
 */
export async function compareSchematicsReadOnly(
  basePath: string,
  candidatePath: string,
  opts: CompareSchematicsReadOnlyOptions = {},
): Promise<CompareSchematicsReadOnlyResult> {
  const absBase = path.resolve(basePath);
  const absCand = path.resolve(candidatePath);
  if (!fs.existsSync(absBase)) throw new Error(`Base schematic not found: ${absBase}`);
  if (!fs.existsSync(absCand)) throw new Error(`Candidate schematic not found: ${absCand}`);

  const baseBytes = new Uint8Array(fs.readFileSync(absBase));
  const candBytes = new Uint8Array(fs.readFileSync(absCand));
  const baseSha = crypto.createHash("sha256").update(baseBytes).digest("hex");
  const candSha = crypto.createHash("sha256").update(candBytes).digest("hex");

  const mcSnapshot = loadMc12111Snapshot();
  const baseIr = await readLitematic(baseBytes, {
    regionName: opts.baseRegionName,
    requireSupportedDataVersion: true,
  });
  const candidateIr = await readLitematic(candBytes, {
    regionName: opts.candidateRegionName,
    requireSupportedDataVersion: true,
  });

  const baseSiteIdentity = computeSiteIdentityDigest(baseIr, baseSha);
  const candidateSiteIdentity = computeSiteIdentityDigest(candidateIr, candSha);

  const buildProfile: BuildProfile = opts.buildProfile ?? "survival_base";
  const survivalFilter: SurvivalPaletteFilter = opts.survivalFilter ?? {
    ...DEFAULT_SURVIVAL_FILTER,
    enabled: buildProfile === "survival_base",
  };
  const baseDefectFingerprints = collectBaseDefectFingerprints(baseIr, mcSnapshot);
  const palettePolicy = buildPalettePolicy(buildProfile, survivalFilter);
  const baseBuilt = createBaseAnalysisSnapshot(baseIr, {
    buildProfile,
    palettePolicy,
    baseDefectFingerprints,
    snapshot: mcSnapshot,
  });
  const appliedLocks = applyZoneRulesToLocks(
    baseIr,
    baseBuilt.lockResult,
    opts.zoneRules ?? [],
    baseBuilt.snapshot.skeleton.clusters,
  );
  const baseSnapshot: BaseAnalysisSnapshot = {
    ...baseBuilt.snapshot,
    permissionMask: appliedLocks.lockResult.permissionMask,
  };

  const patchArtifact = buildDiffPatchFromCandidateIr({
    projectId: `proj_${baseSha.slice(0, 8)}`,
    expectedRevision: 1,
    baseIr,
    baseSiteIdentity,
    candidateIr,
    candidateLabel: path.basename(absCand),
    groupId: opts.groupId,
  });

  const materialization = materializeGroupedPatch(baseIr, patchArtifact, appliedLocks.lockResult, {
    baseSiteIdentity,
    survivalFilter,
    snapshot: mcSnapshot,
    boundaryTruncated: opts.boundaryTruncated ?? false,
    maxWallColumnHeight: opts.maxWallColumnHeight ?? 128,
  });

  const rawAudit = auditSurvival(
    baseIr,
    materialization.ir,
    baseSnapshot,
    materialization.editedIndices,
    mcSnapshot,
    {
      baseOffset: materialization.baseOffset,
      bannedBlockIds: survivalFilter.bannedBlockIds,
    },
  );
  const audit = mergeImpactIntoAuditReport(rawAudit, materialization.impact);
  const bom = computeDeliveryBom(baseIr, materialization.ir, survivalFilter.recycleFirst ?? true, materialization.baseOffset);
  const diff = computeCompactWriteDiff(
    baseIr,
    materialization.ir,
    groupedPatchToIntentGroups(patchArtifact),
    { baseOffset: materialization.baseOffset },
  );

  const passed = materialization.impact.allRequestedPromisesMet && audit.offline_checks.passed;
  return {
    passed,
    baseSiteIdentity,
    candidateSiteIdentity,
    patchArtifact,
    impact: materialization.impact,
    audit,
    bom,
    diff,
    materialization,
  };
}

function resolveRealPathBestEffort(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const parts: string[] = [];
  let cur = abs;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    parts.unshift(path.basename(cur));
    cur = parent;
  }
  try {
    const realAncestor = fs.realpathSync(cur);
    return path.join(realAncestor, ...parts);
  } catch {
    return abs;
  }
}

const ZONE_INTENSITY_RANK: Readonly<Record<ZoneIntentRule["intensity"], number>> = {
  deep_rebuild: 0,
  light_remodel: 1,
  reskin: 2,
  locked: 3,
};

const LANDMARK_PROTECTION_RANK: Readonly<Record<LandmarkProtectionLevel, number>> = {
  none: 0,
  tweakable: 1,
  strict: 2,
};

function boundsCovers(outer: Bounds3, inner: Bounds3): boolean {
  return (
    outer.min.x <= inner.min.x &&
    outer.min.y <= inner.min.y &&
    outer.min.z <= inner.min.z &&
    outer.max.x >= inner.max.x &&
    outer.max.y >= inner.max.y &&
    outer.max.z >= inner.max.z
  );
}

function normalizeBlockIdForFilter(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  return trimmed.includes(":") ? trimmed : `minecraft:${trimmed}`;
}

/** True ONLY for direct player surfaces (`"webui"` or `"cli_player"`), never for AI host actors (`"mcp:*"`, etc.). */
export function isPlayerAuthorityActor(actor: string | undefined): boolean {
  return actor === "webui" || actor === "cli_player";
}

function assertAiHostConfigureAuthority(
  actor: string,
  currentRecord: ProjectRecord,
  patch: {
    readonly zoneRules?: readonly ZoneIntentRule[];
    readonly survivalFilter?: Partial<SurvivalPaletteFilter>;
    readonly requireWebUiApproval?: boolean;
  },
): void {
  if (isPlayerAuthorityActor(actor)) return;

  if (patch.requireWebUiApproval !== undefined) {
    throw new Error(
      `FORBIDDEN_PLAYER_ONLY_SETTING: AI host (${actor}) cannot change requireWebUiApproval (attempted ${String(patch.requireWebUiApproval)}). Only the player (WebUI/CLI) can modify approval gates.`,
    );
  }

  if (patch.zoneRules !== undefined) {
    const nextById = new Map<string, ZoneIntentRule>();
    for (const r of patch.zoneRules) {
      nextById.set(r.id, r);
    }
    for (const prev of currentRecord.zoneRules) {
      const next = nextById.get(prev.id);
      if (!next) {
        throw new Error(
          `FORBIDDEN_PLAYER_ONLY_SETTING: AI host (${actor}) cannot delete existing zoneRule "${prev.id}" (intensity=${prev.intensity}). Only the player (WebUI/CLI) can remove or relax zone rules.`,
        );
      }
      if (ZONE_INTENSITY_RANK[next.intensity] < ZONE_INTENSITY_RANK[prev.intensity]) {
        throw new Error(
          `FORBIDDEN_PLAYER_ONLY_SETTING: AI host (${actor}) cannot weaken zoneRule "${prev.id}" intensity (${prev.intensity} -> ${next.intensity}). Only the player (WebUI/CLI) can relax zone rules.`,
        );
      }
      const prevEffLm = resolveZoneIntentRule(prev).effectiveLandmarkProtection;
      const nextEffLm = resolveZoneIntentRule(next).effectiveLandmarkProtection;
      if (LANDMARK_PROTECTION_RANK[nextEffLm] < LANDMARK_PROTECTION_RANK[prevEffLm]) {
        throw new Error(
          `FORBIDDEN_PLAYER_ONLY_SETTING: AI host (${actor}) cannot weaken zoneRule "${prev.id}" landmarkProtection (${prevEffLm} -> ${nextEffLm}). Only the player (WebUI/CLI) can relax landmark protection.`,
        );
      }
      const prevRawLm = prev.landmarkProtection ?? "none";
      const nextRawLm = next.landmarkProtection ?? "none";
      if (LANDMARK_PROTECTION_RANK[nextRawLm] < LANDMARK_PROTECTION_RANK[prevRawLm]) {
        throw new Error(
          `FORBIDDEN_PLAYER_ONLY_SETTING: AI host (${actor}) cannot weaken zoneRule "${prev.id}" landmarkProtection (${prevRawLm} -> ${nextRawLm}). Only the player (WebUI/CLI) can relax landmark protection.`,
        );
      }
      if (prev.bounds) {
        if (!next.bounds || !boundsCovers(next.bounds, prev.bounds)) {
          throw new Error(
            `FORBIDDEN_PLAYER_ONLY_SETTING: AI host (${actor}) cannot shrink or move bounds of existing zoneRule "${prev.id}". Only the player (WebUI/CLI) can reduce protected coverage.`,
          );
        }
      }
      if (prev.clusterId && next.clusterId !== prev.clusterId) {
        throw new Error(
          `FORBIDDEN_PLAYER_ONLY_SETTING: AI host (${actor}) cannot remove or change clusterId "${prev.clusterId}" on existing zoneRule "${prev.id}".`,
        );
      }
      if ((!prev.allowMove && next.allowMove) || (!prev.allowTerrainEdit && next.allowTerrainEdit)) {
        throw new Error(
          `FORBIDDEN_PLAYER_ONLY_SETTING: AI host (${actor}) cannot relax allowMove/allowTerrainEdit on existing zoneRule "${prev.id}".`,
        );
      }
    }
  }

  if (patch.survivalFilter !== undefined) {
    if (currentRecord.survivalFilter.enabled && patch.survivalFilter.enabled === false) {
      throw new Error(
        `FORBIDDEN_PLAYER_ONLY_SETTING: AI host (${actor}) cannot disable survivalFilter.enabled. Only the player (WebUI/CLI) can disable survival constraints.`,
      );
    }
    if (patch.survivalFilter.bannedBlockIds !== undefined) {
      const nextBanned = new Set(patch.survivalFilter.bannedBlockIds.map(normalizeBlockIdForFilter));
      for (const prevBan of currentRecord.survivalFilter.bannedBlockIds) {
        if (!nextBanned.has(normalizeBlockIdForFilter(prevBan))) {
          throw new Error(
            `FORBIDDEN_PLAYER_ONLY_SETTING: AI host (${actor}) cannot remove "${prevBan}" from survivalFilter.bannedBlockIds. Only the player (WebUI/CLI) can unban blocks.`,
          );
        }
      }
    }
  }
}

function getRejectedGroupSet(state: PersistedProjectState): Set<string> {
  return new Set(state.rejectedGroupIds ?? []);
}

function getTemporarilyHiddenGroupSet(state: PersistedProjectState): Set<string> {
  if (state.temporarilyHiddenGroupIds !== undefined) {
    return new Set(state.temporarilyHiddenGroupIds);
  }
  const rej = getRejectedGroupSet(state);
  return new Set(state.disabledGroupIds.filter((id) => !rej.has(id)));
}

function computeEffectiveDisabledGroupIds(
  tempHidden: ReadonlySet<string>,
  rejected: ReadonlySet<string>,
): string[] {
  return [...new Set([...tempHidden, ...rejected])].sort();
}

function formatBomMarkdown(
  record: ProjectRecord,
  bom: DeliveryBom,
  activeGroups: readonly string[],
  regionMeta?: { readonly regionName: string; readonly sourceRegionCount: number },
): string {
  const lines: string[] = [
    `# Renoblock Survival Delivery BOM — ${record.displayName} (${record.projectId})`,
    "",
    `- **Build Profile**: \`${record.buildProfile}\``,
    `- **Revision**: \`r${record.revision}\``,
    `- **Active Groups**: ${activeGroups.length > 0 ? activeGroups.map((g) => `\`${g}\``).join(", ") : "(none)"}`,
    `- **Recycle-First Savings**: **${bom.recycleSavingsCount}** blocks reused in place`,
  ];
  if (regionMeta && regionMeta.sourceRegionCount > 1) {
    lines.push(
      `- **Single-Region Subset Notice**: Exported region \`${regionMeta.regionName}\` only (source schematic had ${regionMeta.sourceRegionCount} regions; original file untouched).`,
    );
  }
  if (bom.conditionalSavingsNote) {
    lines.push(`- **Conditional Salvage Note**: ${bom.conditionalSavingsNote}`);
  }
  lines.push("", "## 1. Net New Materials Needed (`netPlace`)", "");
  if (bom.netPlace.length === 0) {
    lines.push("_No additional blocks required beyond recycled stock._");
  } else {
    lines.push("| Block | Count | Shulker Boxes |");
    lines.push("|---|---:|---:|");
    for (const item of bom.netPlace) {
      lines.push(`| \`${item.blockId}\` | ${item.count} | ${item.shulkerBoxes.toFixed(2)} |`);
    }
  }
  lines.push("", "## 2. In-Place Tool Conversions", "");
  if (bom.inPlaceToolConvert.length === 0) {
    lines.push("_None._");
  } else {
    lines.push("| From | To | Tool | Count |");
    lines.push("|---|---|---|---:|");
    for (const item of bom.inPlaceToolConvert) {
      lines.push(`| \`${item.fromBlockId}\` | \`${item.toBlockId}\` | \`${item.tool}\` | ${item.count} |`);
    }
  }
  lines.push("", "## 3. Blocks To Demolish / Salvage", "");
  if (bom.demolish.length === 0) {
    lines.push("_None._");
  } else {
    lines.push("| Block | Count | Hazard |");
    lines.push("|---|---:|---|");
    for (const item of bom.demolish) {
      lines.push(`| \`${item.blockId}\` | ${item.count} | ${item.hazard ?? "-"} |`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

function slugifyFileSegment(raw: string): string {
  const clean = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  return clean || "panel";
}

/**
 * Replaces JS comments and string-literal interiors with spaces while keeping exact string length
 * and `\n` positions intact, so regex matching and `{`/`}` counting never trip on comments or strings.
 */
function maskJsCommentsAndStrings(src: string): string {
  const out = new Array<string>(src.length);
  let state: "normal" | "single" | "double" | "template" | "line" | "block" = "normal";
  const templateExprDepths: number[] = [];
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (state === "normal") {
      if (ch === "/" && next === "/") {
        out[i] = " ";
        out[i + 1] = " ";
        i++;
        state = "line";
      } else if (ch === "/" && next === "*") {
        out[i] = " ";
        out[i + 1] = " ";
        i++;
        state = "block";
      } else if (ch === "'") {
        out[i] = ch;
        state = "single";
      } else if (ch === '"') {
        out[i] = ch;
        state = "double";
      } else if (ch === "`") {
        out[i] = ch;
        state = "template";
      } else {
        if (templateExprDepths.length > 0) {
          if (ch === "{") {
            templateExprDepths[templateExprDepths.length - 1]!++;
            out[i] = " ";
          } else if (ch === "}") {
            const top = templateExprDepths[templateExprDepths.length - 1]! - 1;
            if (top <= 0) {
              templateExprDepths.pop();
              out[i] = " ";
              state = "template";
            } else {
              templateExprDepths[templateExprDepths.length - 1] = top;
              out[i] = " ";
            }
          } else {
            out[i] = ch;
          }
        } else {
          out[i] = ch;
        }
      }
    } else if (state === "line") {
      if (ch === "\n") {
        out[i] = "\n";
        state = "normal";
      } else {
        out[i] = " ";
      }
    } else if (state === "block") {
      if (ch === "*" && next === "/") {
        out[i] = " ";
        out[i + 1] = " ";
        i++;
        state = "normal";
      } else {
        out[i] = ch === "\n" ? "\n" : " ";
      }
    } else if (state === "single" || state === "double") {
      const quote = state === "single" ? "'" : '"';
      if (ch === "\\" && i + 1 < src.length) {
        out[i] = " ";
        out[i + 1] = next === "\n" ? "\n" : " ";
        i++;
      } else if (ch === quote) {
        out[i] = ch;
        state = "normal";
      } else {
        out[i] = ch === "\n" ? "\n" : " ";
      }
    } else {
      // template literal
      if (ch === "\\" && i + 1 < src.length) {
        out[i] = " ";
        out[i + 1] = next === "\n" ? "\n" : " ";
        i++;
      } else if (ch === "$" && next === "{") {
        out[i] = " ";
        out[i + 1] = " ";
        i++;
        templateExprDepths.push(1);
        state = "normal";
      } else if (ch === "`") {
        out[i] = ch;
        state = "normal";
      } else {
        out[i] = ch === "\n" ? "\n" : " ";
      }
    }
  }
  return out.join("");
}

function parseScriptGroupLineRanges(
  scriptSource: string,
): readonly { readonly groupId: string; readonly startLine: number; readonly endLine: number }[] {
  const masked = maskJsCommentsAndStrings(scriptSource);
  const lineStarts: number[] = [0];
  for (let i = 0; i < scriptSource.length; i++) {
    if (scriptSource[i] === "\n") lineStarts.push(i + 1);
  }
  const offsetToLine = (offset: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };

  const merged = new Map<string, { groupId: string; startLine: number; endLine: number }>();
  const re = /\bctx\.inGroup\s*\(\s*(["'`])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(masked)) !== null) {
    const quote = m[1]!;
    const qStart = m.index + m[0].length - 1;
    const qEnd = masked.indexOf(quote, qStart + 1);
    if (qEnd < 0) continue;
    const groupId = scriptSource.slice(qStart + 1, qEnd).trim();
    if (!groupId || groupId.includes("${")) continue;
    const startLine = offsetToLine(m.index);
    let depth = 0;
    let sawOpen = false;
    let endOffset = qEnd;
    for (let j = qEnd + 1; j < masked.length; j++) {
      const ch = masked[j]!;
      if (ch === "{") {
        depth++;
        sawOpen = true;
      } else if (ch === "}") {
        depth--;
        if (sawOpen && depth <= 0) {
          endOffset = j;
          break;
        }
      }
      endOffset = j;
    }
    const endLine = offsetToLine(endOffset);
    const prev = merged.get(groupId);
    if (prev) {
      prev.startLine = Math.min(prev.startLine, startLine);
      prev.endLine = Math.max(prev.endLine, endLine);
    } else {
      merged.set(groupId, { groupId, startLine, endLine });
    }
  }
  return [...merged.values()];
}

export interface ProjectStoreOptions {
  readonly homeDir: string;
  readonly vanillaCacheDir?: string;
  readonly eventHub?: EventHub;
  readonly disableBrowserRender?: boolean;
}

export class ProjectStore {
  readonly homeDir: string;
  readonly vanillaCacheDir: string;
  readonly events: EventHub;
  private readonly mcSnapshot: McVersionSnapshot;
  private readonly mutex = new KeyedMutex();
  private readonly idempotencyByProject = new Map<ProjectId, IdempotencyRing<unknown>>();
  private readonly cacheByProject = new Map<ProjectId, LoadedProjectCache>();
  private readonly packStackCache = new Map<string, ResolvedResourceStack>();
  private readonly atlasPngCache = new Map<string, Uint8Array>();
  private readonly binarySceneCache = new Map<string, { readonly bytes: Uint8Array; readonly atlasKey: string }>();
  private renderer: PersistentWebGLRenderer | null = null;
  private browserUnavailable: boolean;
  private activeWebUiProjectId: ProjectId | null = null;
  private globalPacks: GlobalResourcePackEntry[] = [];
  private readonly aiBusyByProject = new Map<
    ProjectId,
    {
      readonly client: string;
      readonly tool: string;
      readonly startedAtMs: number;
      readonly expiresAtMs: number;
      readonly timer: NodeJS.Timeout;
    }
  >();
  private readonly lastAiSyncByProject = new Map<
    ProjectId,
    {
      readonly revision: number;
      readonly globalPacksStamp: string;
      readonly syncedAtIso: string;
      readonly client: string;
    }
  >();

  constructor(opts: ProjectStoreOptions) {
    this.homeDir = path.resolve(opts.homeDir);
    this.vanillaCacheDir = opts.vanillaCacheDir ?? getDefaultVanillaCacheDir();
    this.events = opts.eventHub ?? new EventHub();
    this.mcSnapshot = loadMc12111Snapshot();
    this.browserUnavailable = Boolean(opts.disableBrowserRender);
    fs.mkdirSync(getProjectsRoot(this.homeDir), { recursive: true });
    this.globalPacks = this.readGlobalPacksFromDisk();
  }

  getGlobalPacksStamp(): string {
    const enabled = this.globalPacks
      .filter((p) => p.enabled)
      .map((p) => `${p.id}|${path.resolve(p.sourcePath)}|${p.name}`)
      .sort();
    if (enabled.length === 0) return "vanilla";
    return crypto.createHash("sha256").update(enabled.join("\n")).digest("hex").slice(0, 8);
  }

  private buildSyncHeader(state: PersistedProjectState, activePlanOverride?: PlanProposal): StatelessSyncHeader {
    return buildStatelessSyncHeader(
      state.record,
      activePlanOverride ?? this.getActivePlan(state),
      state.revisionLog,
      {
        disabledGroupIds: state.disabledGroupIds,
        globalPacksStamp: this.getGlobalPacksStamp(),
        enabledGlobalPacksCount: this.globalPacks.filter((p) => p.enabled).length,
      },
    );
  }

  beginAiBusy(projectId: ProjectId, client: string, tool: string, ttlMs = 90_000): AiBusyState {
    const prev = this.aiBusyByProject.get(projectId);
    if (prev) clearTimeout(prev.timer);
    const now = Date.now();
    const safeTtl = Math.max(2_000, Math.min(300_000, ttlMs));
    const expiresAtMs = now + safeTtl;
    const timer = setTimeout(() => {
      const cur = this.aiBusyByProject.get(projectId);
      if (cur && cur.expiresAtMs === expiresAtMs) {
        this.endAiBusy(projectId, "timeout");
      }
    }, safeTtl);
    timer.unref();
    this.aiBusyByProject.set(projectId, {
      client,
      tool,
      startedAtMs: now,
      expiresAtMs,
      timer,
    });
    const busy: AiBusyState = {
      active: true,
      projectId,
      client,
      tool,
      startedAtIso: new Date(now).toISOString(),
      expiresAtIso: new Date(expiresAtMs).toISOString(),
      reason: "active",
    };
    this.events.emit("ai.busy", { ...busy }, projectId);
    return busy;
  }

  endAiBusy(
    projectId: ProjectId,
    reason: "completed" | "timeout" | "manual_override" = "completed",
  ): AiBusyState {
    const prev = this.aiBusyByProject.get(projectId);
    if (prev) {
      clearTimeout(prev.timer);
      this.aiBusyByProject.delete(projectId);
    }
    const idle: AiBusyState = {
      active: false,
      projectId,
      reason,
    };
    if (prev || reason === "manual_override") {
      this.events.emit("ai.busy", { ...idle }, projectId);
    }
    return idle;
  }

  getAiBusyState(projectId: ProjectId): AiBusyState {
    const entry = this.aiBusyByProject.get(projectId);
    if (!entry) return { active: false, projectId };
    if (Date.now() >= entry.expiresAtMs) {
      return this.endAiBusy(projectId, "timeout");
    }
    return {
      active: true,
      projectId,
      client: entry.client,
      tool: entry.tool,
      startedAtIso: new Date(entry.startedAtMs).toISOString(),
      expiresAtIso: new Date(entry.expiresAtMs).toISOString(),
      reason: "active",
    };
  }

  getAllAiBusyStates(): Record<ProjectId, AiBusyState> {
    const out: Record<ProjectId, AiBusyState> = {};
    for (const pid of [...this.aiBusyByProject.keys()]) {
      const st = this.getAiBusyState(pid);
      if (st.active) out[pid] = st;
    }
    return out;
  }

  recordAiSync(projectId: ProjectId, client: string, revision?: number): void {
    if (!isValidProjectId(projectId)) return;
    let rev = revision;
    if (rev === undefined) {
      try {
        rev = this.readPersistedState(projectId).record.revision;
      } catch {
        return;
      }
    }
    this.lastAiSyncByProject.set(projectId, {
      revision: rev,
      globalPacksStamp: this.getGlobalPacksStamp(),
      syncedAtIso: new Date().toISOString(),
      client,
    });
  }

  getAiSyncStatus(state: PersistedProjectState): {
    readonly lastAiSyncedRevision: number | null;
    readonly lastAiSyncedClient: string | null;
    readonly pendingWebUiChangesCount: number;
    readonly globalPacksChangedSinceAi: boolean;
    readonly pendingSummaries: readonly string[];
  } {
    const mem = this.lastAiSyncByProject.get(state.record.projectId);
    let lastSyncedRev: number | null = mem ? mem.revision : null;
    let lastClient: string | null = mem ? mem.client : null;
    if (lastSyncedRev === null) {
      for (let i = state.revisionLog.length - 1; i >= 0; i--) {
        const entry = state.revisionLog[i]!;
        if (entry.actor !== "webui") {
          lastSyncedRev = entry.revision;
          lastClient = entry.actor;
          break;
        }
      }
    }
    const baselineRev = lastSyncedRev ?? 1;
    const pendingEntries = state.revisionLog.filter(
      (e) => e.actor === "webui" && e.revision > baselineRev,
    );
    const globalPacksChangedSinceAi =
      mem !== undefined && mem.globalPacksStamp !== this.getGlobalPacksStamp();
    const pendingSummaries = pendingEntries.slice(-4).map((e) => e.summary);
    if (globalPacksChangedSinceAi) {
      pendingSummaries.push("全局自定义资源包已变更");
    }
    return {
      lastAiSyncedRevision: lastSyncedRev,
      lastAiSyncedClient: lastClient,
      pendingWebUiChangesCount: pendingEntries.length + (globalPacksChangedSinceAi ? 1 : 0),
      globalPacksChangedSinceAi,
      pendingSummaries,
    };
  }

  setActiveWebUiProject(projectId: ProjectId | null): void {
    this.activeWebUiProjectId = projectId && isValidProjectId(projectId) ? projectId : null;
  }

  getActiveWebUiProject(): ProjectId | null {
    return this.activeWebUiProjectId;
  }

  /** Always returns an absolute script path so external Agents in any cwd never hit `scriptPath not found`. */
  getRecommendedScriptPath(state: PersistedProjectState): string {
    const fileName = `renoblock_${state.record.projectId}.mjs`;
    if (state.sourceDir && fs.existsSync(state.sourceDir)) {
      return path.resolve(state.sourceDir, fileName);
    }
    const wsDir = path.join(getProjectDir(this.homeDir, state.record.projectId), "workspace");
    fs.mkdirSync(wsDir, { recursive: true });
    return path.resolve(wsDir, fileName);
  }

  private readGlobalPacksFromDisk(): GlobalResourcePackEntry[] {
    const cfgPath = getGlobalPacksConfigPath(this.homeDir);
    if (!fs.existsSync(cfgPath)) return [];
    try {
      const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as unknown;
      if (!Array.isArray(raw)) return [];
      const out: GlobalResourcePackEntry[] = [];
      for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const e = item as Partial<GlobalResourcePackEntry>;
        if (typeof e.id === "string" && typeof e.sourcePath === "string" && typeof e.name === "string") {
          out.push({
            id: e.id,
            name: e.name,
            sourcePath: path.resolve(e.sourcePath),
            kind: e.kind === "dir" ? "dir" : "zip",
            managedCopy: Boolean(e.managedCopy),
            enabled: e.enabled !== false,
            ...(typeof e.fileCount === "number" ? { fileCount: e.fileCount } : {}),
            addedAtIso: typeof e.addedAtIso === "string" ? e.addedAtIso : new Date().toISOString(),
          });
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  private async saveGlobalPacksToDisk(): Promise<void> {
    await atomicWriteJson(getGlobalPacksConfigPath(this.homeDir), this.globalPacks);
  }

  listGlobalPacks(): readonly GlobalResourcePackEntry[] {
    return this.globalPacks.map((p) => ({ ...p }));
  }

  /** Effective ordered resource pack paths for a project: enabled global packs + legacy per-project custom packs (deduped). */
  resolveEffectivePackPaths(state: PersistedProjectState): readonly string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const gp of this.globalPacks) {
      if (!gp.enabled) continue;
      const abs = path.resolve(gp.sourcePath);
      if (!seen.has(abs)) {
        seen.add(abs);
        out.push(abs);
      }
    }
    for (const p of state.record.customPackPaths) {
      const abs = path.resolve(p);
      if (!seen.has(abs)) {
        seen.add(abs);
        out.push(abs);
      }
    }
    return out;
  }

  getActiveResourcePacksSummary(state: PersistedProjectState): readonly {
    readonly name: string;
    readonly kind: "zip" | "dir";
    readonly sourcePath: string;
    readonly scope: "global" | "project";
  }[] {
    const seen = new Set<string>();
    const out: Array<{ name: string; kind: "zip" | "dir"; sourcePath: string; scope: "global" | "project" }> = [];
    for (const gp of this.globalPacks) {
      if (!gp.enabled) continue;
      const abs = path.resolve(gp.sourcePath);
      if (seen.has(abs)) continue;
      seen.add(abs);
      out.push({ name: gp.name, kind: gp.kind, sourcePath: abs, scope: "global" });
    }
    for (const p of state.record.customPackPaths) {
      const abs = path.resolve(p);
      if (seen.has(abs)) continue;
      seen.add(abs);
      let kind: "zip" | "dir" = abs.toLowerCase().endsWith(".zip") ? "zip" : "dir";
      try {
        if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) kind = "dir";
      } catch {
        // ignore
      }
      out.push({ name: path.basename(abs), kind, sourcePath: abs, scope: "project" });
    }
    return out;
  }

  async addUploadedGlobalPack(opts: {
    readonly rawBytes: Uint8Array;
    readonly fileName: string;
  }): Promise<{ readonly pack: GlobalResourcePackEntry; readonly packs: readonly GlobalResourcePackEntry[] }> {
    return await this.mutex.runExclusive("__global_packs__", async () => {
      const MAX_PACK_BYTES = 64 * 1024 * 1024;
      if (opts.rawBytes.byteLength === 0) throw new Error("上传的资源包为空文件。");
      if (opts.rawBytes.byteLength > MAX_PACK_BYTES) throw new Error("资源包体积超过 64 MiB 上限。");

      const packsDir = getGlobalPacksDir(this.homeDir);
      fs.mkdirSync(packsDir, { recursive: true });
      const hash8 = crypto.createHash("sha256").update(opts.rawBytes).digest("hex").slice(0, 8);
      const baseName = path.basename(opts.fileName || "pack.zip");
      const safeSlug =
        baseName
          .replace(/\.zip$/i, "")
          .replace(/[^a-zA-Z0-9._-]+/g, "_")
          .replace(/^_+|_+$/g, "")
          .slice(0, 40) || "pack";
      const dstPath = assertPathInside(packsDir, path.join(packsDir, `${safeSlug}_${hash8}.zip`));
      await atomicWriteBytes(dstPath, opts.rawBytes);
      let layer: PackAssetLayer;
      try {
        layer = loadPackLayer(dstPath);
        if (layer.files.size === 0) {
          throw new Error("该 .zip 中未找到有效的 Minecraft 材质文件（需包含 assets/minecraft/ 目录）。");
        }
      } catch (err) {
        fs.rmSync(dstPath, { force: true });
        throw err;
      }

      const existingIdx = this.globalPacks.findIndex((p) => path.resolve(p.sourcePath) === path.resolve(dstPath));
      const entry: GlobalResourcePackEntry = {
        id: existingIdx >= 0 ? this.globalPacks[existingIdx]!.id : `pack_${crypto.randomBytes(4).toString("hex")}`,
        name: baseName,
        sourcePath: dstPath,
        kind: "zip",
        managedCopy: true,
        enabled: true,
        fileCount: layer.files.size,
        addedAtIso: new Date().toISOString(),
      };
      if (existingIdx >= 0) this.globalPacks[existingIdx] = entry;
      else this.globalPacks.push(entry);

      await this.saveGlobalPacksToDisk();
      this.packStackCache.clear();
      this.binarySceneCache.clear();
      this.events.emit("packs.updated", { action: "added", packId: entry.id, packs: this.listGlobalPacks() });
      return { pack: entry, packs: this.listGlobalPacks() };
    });
  }

  async addGlobalPackPath(packPath: string): Promise<{ readonly pack: GlobalResourcePackEntry; readonly packs: readonly GlobalResourcePackEntry[] }> {
    return await this.mutex.runExclusive("__global_packs__", async () => {
      const absPath = path.resolve(packPath.trim());
      if (!fs.existsSync(absPath)) {
        throw new Error(`资源包路径不存在：${absPath}`);
      }
      const st = fs.statSync(absPath);
      const kind: "zip" | "dir" = st.isDirectory() ? "dir" : "zip";
      if (kind === "zip" && !absPath.toLowerCase().endsWith(".zip")) {
        throw new Error("仅支持 .zip 压缩包或解压后的资源包文件夹。");
      }
      const layer = loadPackLayer(absPath);
      if (layer.files.size === 0) {
        throw new Error("该文件夹或压缩包中未找到有效的 Minecraft 材质文件（需包含 assets/minecraft/ 目录）。");
      }
      const existingIdx = this.globalPacks.findIndex((p) => path.resolve(p.sourcePath) === absPath);
      const entry: GlobalResourcePackEntry = {
        id: existingIdx >= 0 ? this.globalPacks[existingIdx]!.id : `pack_${crypto.randomBytes(4).toString("hex")}`,
        name: path.basename(absPath),
        sourcePath: absPath,
        kind,
        managedCopy: false,
        enabled: true,
        fileCount: layer.files.size,
        addedAtIso: new Date().toISOString(),
      };
      if (existingIdx >= 0) this.globalPacks[existingIdx] = entry;
      else this.globalPacks.push(entry);

      await this.saveGlobalPacksToDisk();
      this.packStackCache.clear();
      this.binarySceneCache.clear();
      this.events.emit("packs.updated", { action: "added", packId: entry.id, packs: this.listGlobalPacks() });
      return { pack: entry, packs: this.listGlobalPacks() };
    });
  }

  async setGlobalPackEnabled(packId: string, enabled: boolean): Promise<{ readonly pack: GlobalResourcePackEntry; readonly packs: readonly GlobalResourcePackEntry[] }> {
    return await this.mutex.runExclusive("__global_packs__", async () => {
      const idx = this.globalPacks.findIndex((p) => p.id === packId);
      if (idx < 0) throw new Error(`未找到资源包：${packId}`);
      const updated: GlobalResourcePackEntry = { ...this.globalPacks[idx]!, enabled };
      this.globalPacks[idx] = updated;
      await this.saveGlobalPacksToDisk();
      this.packStackCache.clear();
      this.binarySceneCache.clear();
      this.events.emit("packs.updated", { action: "toggled", packId, enabled, packs: this.listGlobalPacks() });
      return { pack: updated, packs: this.listGlobalPacks() };
    });
  }

  async removeGlobalPack(packId: string): Promise<{ readonly removed: GlobalResourcePackEntry; readonly packs: readonly GlobalResourcePackEntry[] }> {
    return await this.mutex.runExclusive("__global_packs__", async () => {
      const idx = this.globalPacks.findIndex((p) => p.id === packId);
      if (idx < 0) throw new Error(`未找到资源包：${packId}`);
      const [removed] = this.globalPacks.splice(idx, 1);
      await this.saveGlobalPacksToDisk();
      if (removed!.managedCopy && fs.existsSync(removed!.sourcePath)) {
        try {
          const packsDir = getGlobalPacksDir(this.homeDir);
          const safe = assertPathInside(packsDir, removed!.sourcePath);
          fs.rmSync(safe, { force: true });
        } catch {
          // ignore outside managed dir
        }
      }
      this.packStackCache.clear();
      this.binarySceneCache.clear();
      this.events.emit("packs.updated", { action: "removed", packId, packs: this.listGlobalPacks() });
      return { removed: removed!, packs: this.listGlobalPacks() };
    });
  }

  private getIdempotencyRing(projectId: ProjectId): IdempotencyRing<unknown> {
    let ring = this.idempotencyByProject.get(projectId);
    if (!ring) {
      ring = new IdempotencyRing(128);
      this.idempotencyByProject.set(projectId, ring);
    }
    return ring;
  }

  async close(): Promise<void> {
    for (const entry of this.aiBusyByProject.values()) {
      clearTimeout(entry.timer);
    }
    this.aiBusyByProject.clear();
    if (this.renderer) {
      const r = this.renderer;
      this.renderer = null;
      await r.close().catch(() => {});
    }
    this.events.close();
  }

  getVanillaAssetsStatus(versionId = "1.21.11"): {
    readonly cached: boolean;
    readonly versionId: string;
    readonly cacheDir: string;
    readonly cacheZipPath?: string;
  } {
    const dir = this.vanillaCacheDir;
    if (fs.existsSync(dir)) {
      const files = fs.readdirSync(dir).filter((f) => f.startsWith(`${versionId}_`) && f.endsWith(".zip"));
      if (files.length > 0) {
        return { cached: true, versionId, cacheDir: dir, cacheZipPath: path.join(dir, files[0]!) };
      }
    }
    return { cached: false, versionId, cacheDir: dir };
  }

  async downloadVanillaAssets(opts: {
    readonly versionId?: string;
    readonly acceptMojangEula: boolean;
    readonly mirror?: AssetMirrorMode;
  }): Promise<{
    readonly versionId: string;
    readonly cacheZipPath: string;
    readonly fromCache: boolean;
    readonly mirrorUsed: string;
    readonly extractedEntries: number;
  }> {
    const versionId = opts.versionId ?? "1.21.11";
    const res = await ensureVanillaAssets({
      versionId,
      acceptMojangEula: opts.acceptMojangEula,
      mirror: opts.mirror ?? "auto",
      cacheDir: this.vanillaCacheDir,
    });
    this.packStackCache.clear();
    this.events.emit("assets.status", { cached: true, versionId, mirrorUsed: res.mirrorUsed });
    return {
      versionId: res.versionId,
      cacheZipPath: res.cacheZipPath,
      fromCache: res.fromCache,
      mirrorUsed: res.mirrorUsed,
      extractedEntries: res.extractedEntries,
    };
  }

  private getPackCacheStamp(customPackPaths: readonly string[], versionId = "1.21.11"): {
    readonly status: ReturnType<ProjectStore["getVanillaAssetsStatus"]>;
    readonly stamp: string;
    readonly existingPacks: readonly string[];
  } {
    const status = this.getVanillaAssetsStatus(versionId);
    const existingPacks: string[] = [];
    const parts: string[] = [status.cacheZipPath ?? "EMPTY_PROCEDURAL"];
    for (const p of customPackPaths) {
      try {
        if (fs.existsSync(p)) {
          const st = fs.statSync(p);
          existingPacks.push(p);
          if (st.isDirectory()) {
            let subStamp = `${Math.trunc(st.mtimeMs)}`;
            for (const relProbe of ["pack.mcmeta", path.join("assets", "minecraft", "textures", "block")]) {
              const probePath = path.join(p, relProbe);
              if (fs.existsSync(probePath)) {
                const pst = fs.statSync(probePath);
                subStamp += `/${Math.trunc(pst.mtimeMs)}:${pst.size}`;
              }
            }
            parts.push(`${p}@dir:${subStamp}`);
          } else {
            parts.push(`${p}@${Math.trunc(st.mtimeMs)}:${st.size}`);
          }
        }
      } catch {
        // Ignore vanished external pack
      }
    }
    return { status, stamp: parts.join("||"), existingPacks };
  }

  private getResourceStack(customPackPaths: readonly string[], versionId = "1.21.11"): {
    readonly stack: ResolvedResourceStack;
    readonly vanillaAssetsMissing: boolean;
    readonly packStamp: string;
  } {
    const { status, stamp: cacheKey, existingPacks } = this.getPackCacheStamp(customPackPaths, versionId);
    const existing = this.packStackCache.get(cacheKey);
    if (existing) {
      return { stack: existing, vanillaAssetsMissing: !status.cached, packStamp: cacheKey };
    }
    let stack: ResolvedResourceStack;
    if (status.cached && status.cacheZipPath) {
      stack = createResourceStack(status.cacheZipPath, existingPacks);
    } else {
      const vanillaLayer: PackAssetLayer = { label: "procedural-fallback", files: new Map() };
      const customLayers = existingPacks.map((p) => loadPackLayer(p));
      const mergedFiles = new Map<string, Uint8Array>();
      const overriddenPaths = new Set<string>();
      for (const pack of customLayers) {
        for (const [k, v] of pack.files.entries()) {
          mergedFiles.set(k, v);
          overriddenPaths.add(k);
        }
      }
      stack = { vanilla: vanillaLayer, customPacks: customLayers, mergedFiles, overriddenPaths };
    }
    if (this.packStackCache.size >= 16) {
      const oldest = this.packStackCache.keys().next().value;
      if (oldest !== undefined) this.packStackCache.delete(oldest);
    }
    this.packStackCache.set(cacheKey, stack);
    return { stack, vanillaAssetsMissing: !status.cached, packStamp: cacheKey };
  }

  private async getRenderer(forceCpuFallback?: boolean): Promise<PersistentWebGLRenderer | undefined> {
    if (forceCpuFallback || this.browserUnavailable) return undefined;
    if (!this.renderer) {
      const candidate = new PersistentWebGLRenderer();
      try {
        await candidate.init();
        this.renderer = candidate;
      } catch (err) {
        await candidate.close().catch(() => {});
        if (err instanceof BrowserUnavailableError) {
          this.browserUnavailable = true;
          return undefined;
        }
        throw err;
      }
    }
    return this.renderer ?? undefined;
  }

  private getProjectJsonPath(projectId: ProjectId): string {
    return path.join(getProjectDir(this.homeDir, projectId), "project.json");
  }

  private readPersistedState(projectId: ProjectId): PersistedProjectState {
    const jsonPath = this.getProjectJsonPath(projectId);
    if (!fs.existsSync(jsonPath)) {
      throw new Error(`Project not found: ${projectId}`);
    }
    return JSON.parse(fs.readFileSync(jsonPath, "utf8")) as PersistedProjectState;
  }

  private async writePersistedState(state: PersistedProjectState): Promise<void> {
    const jsonPath = this.getProjectJsonPath(state.record.projectId);
    await atomicWriteJson(jsonPath, state);
  }

  getActivePlan(state: PersistedProjectState): PlanProposal | undefined {
    if (!state.activePlanId) return undefined;
    return state.plans.find((p) => p.planId === state.activePlanId);
  }

  private getAnalysisPaths(projectId: ProjectId): AnalysisArtifactPaths {
    const dir = path.join(getProjectDir(this.homeDir, projectId), "analysis");
    return {
      skeletonJsonPath: path.join(dir, "skeleton.json"),
      locksFullJsonPath: path.join(dir, "locks_full.json"),
      elevationsTxtPath: path.join(dir, "elevations_NSEW.txt"),
    };
  }

  private ensureBaseLightCache(cache: LoadedProjectCache): {
    readonly blockLight: Uint8Array;
    readonly skyLight: Uint8Array;
    readonly darkSpots: SpawnableDarkSpotSet;
  } {
    if (!cache.baseBlockLight || !cache.baseSkyLight || !cache.baseDarkSpots) {
      const bl = computeBlockLight3D(cache.baseIr, this.mcSnapshot);
      const sl = computeSkyColumnLight(cache.baseIr, this.mcSnapshot);
      const ds = computeSpawnableDarkSpots(cache.baseIr, bl, sl, this.mcSnapshot);
      cache.baseBlockLight = bl;
      cache.baseSkyLight = sl;
      cache.baseDarkSpots = ds;
    }
    return {
      blockLight: cache.baseBlockLight,
      skyLight: cache.baseSkyLight,
      darkSpots: cache.baseDarkSpots,
    };
  }

  private buildBaseSnapshotWithPacks(
    baseIr: CanonicalVoxelIR,
    state: PersistedProjectState,
    baseDefectFingerprints: ReadonlySet<DefectFingerprint>,
  ): { readonly snapshot: BaseAnalysisSnapshot; readonly lockResult: LockComputationResult } {
    const { record } = state;
    const effectivePacks = this.resolveEffectivePackPaths(state);
    const palettePolicy = buildPalettePolicy(record.buildProfile, record.survivalFilter);
    const baseBuilt = createBaseAnalysisSnapshot(baseIr, {
      buildProfile: record.buildProfile,
      palettePolicy,
      baseDefectFingerprints,
      snapshot: this.mcSnapshot,
      customPackPaths: effectivePacks,
    });

    let effectiveSkeleton = baseBuilt.snapshot.skeleton;
    if (effectivePacks.length > 0) {
      const { stack } = this.getResourceStack(effectivePacks, record.versionId);
      if (stack.customPacks.length > 0) {
        const packOklab = buildPackOklabLookup(stack);
        effectiveSkeleton = extractHardFactSkeleton(baseIr, this.mcSnapshot, {
          includeRecycleStock:
            record.buildProfile === "survival_base" && (palettePolicy.recycleFirst ?? true),
          packOklabLookup: (blockId) => packOklab.lookup(blockId) ?? null,
          packOverriddenRatio: packOklab.overriddenRatio,
        });
      }
    }

    const appliedLocks = applyZoneRulesToLocks(
      baseIr,
      baseBuilt.lockResult,
      record.zoneRules,
      effectiveSkeleton.clusters,
    );
    return {
      snapshot: {
        ...baseBuilt.snapshot,
        skeleton: effectiveSkeleton,
        permissionMask: appliedLocks.lockResult.permissionMask,
      },
      lockResult: appliedLocks.lockResult,
    };
  }

  private getBaseSiteIdentity(state: PersistedProjectState, cache: LoadedProjectCache): SiteIdentityDigest {
    const sourceSha = state.record.source.mode === "embedded_schematic" ? state.record.source.sha256 : "";
    return computeSiteIdentityDigest(cache.baseIr, sourceSha);
  }

  private resolveInputFilePath(state: PersistedProjectState, rawPath: string, label: string): string {
    const candidates: string[] = [];
    if (path.isAbsolute(rawPath)) {
      candidates.push(path.resolve(rawPath));
    } else {
      if (state.sourceDir) {
        candidates.push(path.resolve(state.sourceDir, rawPath));
        const parentDir = path.dirname(state.sourceDir);
        if (parentDir && parentDir !== state.sourceDir) {
          candidates.push(path.resolve(parentDir, rawPath));
        }
      }
      candidates.push(path.resolve(getProjectDir(this.homeDir, state.record.projectId), "workspace", rawPath));
      candidates.push(path.resolve(rawPath));
    }
    const resolvedPath = candidates.find((p) => fs.existsSync(p));
    if (!resolvedPath) {
      throw new Error(
        `${label} not found: "${rawPath}". Searched: ${candidates.join(" | ")}. Tip: pass the absolute path.`,
      );
    }
    return resolvedPath;
  }

  private async ensureProjectCache(state: PersistedProjectState): Promise<LoadedProjectCache> {
    const { record } = state;
    const projectDir = getProjectDir(this.homeDir, record.projectId);
    if (record.source.mode !== "embedded_schematic") {
      throw new Error(`Unsupported storage mode "${record.source.mode}" in v0.1a`);
    }
    const basePath = assertPathInside(projectDir, path.join(projectDir, record.source.relativeBasePath));
    const effectivePacks = this.resolveEffectivePackPaths(state);
    const { stamp: packStamp } = this.getPackCacheStamp(effectivePacks, record.versionId);
    const analysisKey = JSON.stringify({
      buildProfile: record.buildProfile,
      zoneRules: record.zoneRules,
      survivalFilter: record.survivalFilter,
      packStamp,
    });

    let existing = this.cacheByProject.get(record.projectId);
    let cache: LoadedProjectCache;
    if (!existing) {
      const baseBytes = new Uint8Array(fs.readFileSync(basePath));
      if (record.source.sha256) {
        const actualBaseSha = crypto.createHash("sha256").update(baseBytes).digest("hex");
        if (actualBaseSha !== record.source.sha256) {
          throw new Error(
            `BASE_INTEGRITY_MISMATCH: Project base schematic on disk (${actualBaseSha.slice(0, 12)}) does not match recorded SHA-256 (${record.source.sha256.slice(0, 12)}).`,
          );
        }
      }
      const baseIr = await readLitematic(baseBytes, {
        regionName: state.selectedRegionName,
        requireSupportedDataVersion: true,
      });
      assertSupportedRenovationVersion(record.dataVersion, `project ${record.projectId}`);
      const baseDefectFingerprints = collectBaseDefectFingerprints(baseIr, this.mcSnapshot);
      const built = this.buildBaseSnapshotWithPacks(baseIr, state, baseDefectFingerprints);
      const workerCachePath = path.join(projectDir, "analysis", ".worker_cache.v8");
      await writeWorkerCache(workerCachePath, {
        baseIr,
        baseSnapshot: built.snapshot,
        lockResult: built.lockResult,
      });
      cache = {
        baseIr,
        baseSnapshot: built.snapshot,
        lockResult: built.lockResult,
        baseDefectFingerprints,
        workerCachePath,
        analysisKey,
        sharedSymbols: new Map(),
        activeIterationLoaded: null,
        disabledKey: "",
      };
      this.cacheByProject.set(record.projectId, cache);
      await this.writeAnalysisDumps(record.projectId, cache);
    } else {
      cache = existing;
      if (cache.analysisKey !== analysisKey) {
        const built = this.buildBaseSnapshotWithPacks(cache.baseIr, state, cache.baseDefectFingerprints);
        cache.lockResult = built.lockResult;
        cache.baseSnapshot = built.snapshot;
        cache.analysisKey = analysisKey;
        await writeWorkerCache(cache.workerCachePath, {
          baseIr: cache.baseIr,
          baseSnapshot: cache.baseSnapshot,
          lockResult: cache.lockResult,
        });
        await this.writeAnalysisDumps(record.projectId, cache);
        // Force active iteration re-materialization under updated locks/filters if active
        cache.activeIterationLoaded = null;
      }
    }

    // Rehydrate active iteration cleanly: prefer persisted verified GroupedPatchArtifact (ZERO script re-execution!)
    const disabledKey = [...state.disabledGroupIds].sort().join(",");
    if (state.activeIteration === null) {
      cache.activeIterationLoaded = null;
      cache.activeReplayError = undefined;
      cache.activePatchArtifact = undefined;
      cache.activeImpact = undefined;
      cache.activeGroups = undefined;
      cache.activeFullMat = undefined;
      cache.activeMat = undefined;
      cache.activeBlockLight = undefined;
      cache.activeSkyLight = undefined;
      cache.activeDarkSpots = undefined;
      cache.activeAudit = undefined;
      cache.activeBom = undefined;
      cache.activeBomFull = undefined;
      cache.activeDiff = undefined;
      cache.disabledKey = "";
    } else if (cache.activeIterationLoaded !== state.activeIteration || cache.disabledKey !== disabledKey) {
      const iterRec = state.iterations.find((it) => it.iteration === state.activeIteration);
      if (iterRec) {
        if (cache.activeIterationLoaded !== state.activeIteration || !cache.activeGroups) {
          const clearActive = (errMsg: string) => {
            cache.activeReplayError = errMsg;
            cache.activePatchArtifact = undefined;
            cache.activeImpact = undefined;
            cache.activeGroups = undefined;
            cache.activeFullMat = undefined;
            cache.activeMat = undefined;
            cache.activeAudit = undefined;
            cache.activeBom = undefined;
            cache.activeBomFull = undefined;
            cache.activeDiff = undefined;
          };

          // Always verify saved script integrity digest when a script file was recorded (static hash only, no execution!)
          let integrityErr: string | undefined;
          if (iterRec.scriptRelPath) {
            const scriptFullPath = assertPathInside(projectDir, path.join(projectDir, iterRec.scriptRelPath));
            if (!fs.existsSync(scriptFullPath)) {
              integrityErr = `SCRIPT_INTEGRITY_MISMATCH: Saved script for iteration #${iterRec.iteration} is missing on disk.`;
            } else if (iterRec.scriptSha256) {
              const actualScriptSha = crypto.createHash("sha256").update(fs.readFileSync(scriptFullPath)).digest("hex");
              if (actualScriptSha !== iterRec.scriptSha256) {
                integrityErr = `SCRIPT_INTEGRITY_MISMATCH: Saved script for iteration #${iterRec.iteration} was modified on disk (${actualScriptSha.slice(0, 12)} != ${iterRec.scriptSha256.slice(0, 12)}).`;
              }
            }
          }

          if (integrityErr) {
            clearActive(integrityErr);
          } else if (iterRec.patchRelPath) {
            // Replay directly from persisted verified GroupedPatchArtifact without spawning script-worker!
            const patchFullPath = assertPathInside(projectDir, path.join(projectDir, iterRec.patchRelPath));
            if (!fs.existsSync(patchFullPath)) {
              clearActive(`PATCH_INTEGRITY_MISMATCH: Saved patch artifact for iteration #${iterRec.iteration} is missing on disk.`);
            } else {
              const rawPatchBytes = fs.readFileSync(patchFullPath);
              if (iterRec.patchSha256) {
                const actualPatchSha = crypto.createHash("sha256").update(rawPatchBytes).digest("hex");
                if (actualPatchSha !== iterRec.patchSha256) {
                  clearActive(
                    `PATCH_INTEGRITY_MISMATCH: Saved patch artifact for iteration #${iterRec.iteration} was modified on disk (${actualPatchSha.slice(0, 12)} != ${iterRec.patchSha256.slice(0, 12)}).`,
                  );
                }
              }
              if (!cache.activeReplayError) {
                try {
                  const patchArtifact = JSON.parse(rawPatchBytes.toString("utf8")) as GroupedPatchArtifact;
                  const baseSiteIdentity = this.getBaseSiteIdentity(state, cache);
                  const fullMat = materializeGroupedPatch(cache.baseIr, patchArtifact, cache.lockResult, {
                    baseSiteIdentity,
                    ...(patchArtifact.producer !== "script_apply" ? { survivalFilter: record.survivalFilter } : {}),
                    snapshot: this.mcSnapshot,
                    maxExpandBlocks: record.maxExpandBlocks,
                  });
                  cache.activeReplayError = undefined;
                  cache.activePatchArtifact = patchArtifact;
                  cache.activeImpact = fullMat.impact;
                  cache.activeGroups = groupedPatchToIntentGroups(patchArtifact);
                  cache.activeFullMat = fullMat;
                } catch (err) {
                  clearActive(
                    `Active iteration #${iterRec.iteration} patch replay failed: ${err instanceof Error ? err.message : String(err)}`,
                  );
                }
              }
            }
          } else {
            // Legacy iteration fallback without patchRelPath
            const scriptFullPath = assertPathInside(projectDir, path.join(projectDir, iterRec.scriptRelPath));
            const workerRes = await runScriptInWorker({
              cachePath: cache.workerCachePath,
              scriptPath: scriptFullPath,
              seed: iterRec.seed,
              maxExpandBlocks: record.maxExpandBlocks,
            });
            if (workerRes.ok) {
              cache.activeReplayError = undefined;
              cache.activePatchArtifact = undefined;
              cache.activeImpact = undefined;
              cache.activeGroups = workerRes.groups;
              cache.activeFullMat = materialize(
                cache.baseSnapshot,
                cache.baseIr,
                workerRes.groups,
                undefined,
                cache.lockResult,
                this.mcSnapshot,
              );
            } else {
              clearActive(workerRes.error ?? `Active iteration #${iterRec.iteration} replay failed`);
            }
          }
        }
        if (cache.activeGroups) {
          this.recomputeActiveDerivedState(state, cache);
          cache.activeIterationLoaded = state.activeIteration;
          cache.disabledKey = disabledKey;
        }
      } else {
        cache.activeReplayError = `Active iteration #${state.activeIteration} record missing from project state`;
        cache.activePatchArtifact = undefined;
        cache.activeImpact = undefined;
        cache.activeGroups = undefined;
        cache.activeFullMat = undefined;
        cache.activeMat = undefined;
        cache.activeAudit = undefined;
      }
    }

    return cache;
  }

  private recomputeActiveDerivedState(state: PersistedProjectState, cache: LoadedProjectCache): void {
    const groups = cache.activeGroups ?? [];
    const disabledSet = new Set(state.disabledGroupIds);
    const hasActiveDisabled = groups.some((g) => disabledSet.has(g.groupId));
    const enabledSet = new Set(groups.map((g) => g.groupId).filter((id) => !disabledSet.has(id)));

    let mat: MaterializeResult;
    let activeImpact: PatchMaterializationImpact | undefined = cache.activeImpact;
    if (cache.activePatchArtifact) {
      if (!hasActiveDisabled && cache.activeFullMat) {
        mat = cache.activeFullMat;
      } else {
        const patchMat = materializeGroupedPatch(cache.baseIr, cache.activePatchArtifact, cache.lockResult, {
          baseSiteIdentity: this.getBaseSiteIdentity(state, cache),
          enabledGroupIds: enabledSet,
          ...(cache.activePatchArtifact.producer !== "script_apply"
            ? { survivalFilter: state.record.survivalFilter }
            : {}),
          snapshot: this.mcSnapshot,
          maxExpandBlocks: state.record.maxExpandBlocks,
        });
        mat = patchMat;
        activeImpact = patchMat.impact;
      }
    } else {
      mat =
        !hasActiveDisabled && cache.activeFullMat
          ? cache.activeFullMat
          : materialize(cache.baseSnapshot, cache.baseIr, groups, enabledSet, cache.lockResult, this.mcSnapshot);
    }

    const blockLight = computeBlockLight3D(mat.ir, this.mcSnapshot);
    const skyLight = computeSkyColumnLight(mat.ir, this.mcSnapshot);
    const darkSpots = computeSpawnableDarkSpots(mat.ir, blockLight, skyLight, this.mcSnapshot);
    const rawAudit = auditSurvival(cache.baseIr, mat.ir, cache.baseSnapshot, mat.editedIndices, this.mcSnapshot, {
      baseOffset: mat.baseOffset,
      precomputedBlockLight: blockLight,
      bannedBlockIds: state.record.survivalFilter.bannedBlockIds,
    });
    const audit = activeImpact ? mergeImpactIntoAuditReport(rawAudit, activeImpact) : rawAudit;
    cache.activeAudit = audit;
    cache.activeImpact = activeImpact;
    cache.activeMat = mat;
    cache.activeBlockLight = blockLight;
    cache.activeSkyLight = skyLight;
    cache.activeDarkSpots = darkSpots;
    const enabledGroupsOnly = groups.filter((g) => enabledSet.has(g.groupId));
    cache.activeBom = computeDeliveryBom(cache.baseIr, mat.ir, true, mat.baseOffset);
    cache.activeBomFull = computeDeliveryBom(cache.baseIr, mat.ir, false, mat.baseOffset);
    cache.activeDiff = computeCompactWriteDiff(cache.baseIr, mat.ir, enabledGroupsOnly, { baseOffset: mat.baseOffset });
  }

  private async writeAnalysisDumps(projectId: ProjectId, cache: LoadedProjectCache): Promise<AnalysisArtifactPaths> {
    const paths = this.getAnalysisPaths(projectId);
    const locksSummary = findLocks(cache.baseIr, cache.lockResult);
    const elevs = renderAllFacadeElevations(cache.baseIr, cache.lockResult, {
      includeDepthMap: true,
      includeLocks: false,
      allowFullSpan: true,
      sharedSymbols: cache.sharedSymbols,
    });
    const elevLines: string[] = [];
    for (const dir of ["north", "south", "east", "west"] as const) {
      const e = elevs.facades[dir];
      elevLines.push(
        `=== FACADE ${dir.toUpperCase()} (u=${e.uAxis}[${e.uRange[0]}..${e.uRange[1]}] v=y[${e.vRange[0]}..${e.vRange[1]}] outermost_${e.depthAxis}=${e.outermostPlaneCoord ?? "none"}) ===`,
      );
      elevLines.push(`Legend: ${JSON.stringify(e.legend)}`);
      elevLines.push(e.blocksAscii);
      if (e.depthAscii) {
        elevLines.push("--- Depth Map (0=outermost) ---");
        elevLines.push(e.depthAscii);
      }
      elevLines.push("");
    }

    await Promise.all([
      atomicWriteJson(paths.skeletonJsonPath, cache.baseSnapshot.skeleton),
      atomicWriteJson(paths.locksFullJsonPath, locksSummary),
      atomicWriteText(paths.elevationsTxtPath, elevLines.join("\n")),
    ]);
    return paths;
  }

  private async saveRenderImages(
    projectId: ProjectId,
    subDirRel: string,
    prefix: string,
    items: readonly FastSeparateImageItem[],
  ): Promise<SavedImageArtifact[]> {
    const projectDir = getProjectDir(this.homeDir, projectId);
    const targetDir = assertPathInside(projectDir, path.join(projectDir, subDirRel));
    fs.mkdirSync(targetDir, { recursive: true });
    const out: SavedImageArtifact[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const ext = item.mimeType === "image/png" ? "png" : "jpg";
      const fileName = `${prefix}_${i + 1}_${slugifyFileSegment(item.label)}.${ext}`;
      const filePath = path.join(targetDir, fileName);
      await atomicWriteBytes(filePath, item.bytes);
      out.push({
        label: item.label,
        filePath,
        relPath: path.posix.join(subDirRel.replace(/\\/g, "/"), fileName),
        mimeType: item.mimeType,
        width: item.width,
        height: item.height,
        byteLength: item.bytes.byteLength,
        bytes: item.bytes,
      });
    }
    return out;
  }

  private checkExpectedRevision(state: PersistedProjectState, expectedRevision: number): void {
    if (state.record.revision !== expectedRevision) {
      const changesSinceRevision = state.revisionLog.filter((e) => e.revision > expectedRevision);
      const syncHeader = this.buildSyncHeader(state);
      throw new ConflictRevisionStaleError({
        projectId: state.record.projectId,
        expectedRevision,
        currentRevision: state.record.revision,
        changesSinceRevision,
        syncHeader,
      });
    }
  }

  private appendRevision(
    state: PersistedProjectState,
    actor: string,
    summary: string,
    changedFields: readonly string[],
    recordPatch: Partial<ProjectRecord> = {},
    statePatch: Partial<Omit<PersistedProjectState, "record" | "revisionLog">> = {},
  ): PersistedProjectState {
    const now = new Date().toISOString();
    const nextRev = state.record.revision + 1;
    const entry: RevisionLogEntry = {
      revision: nextRev,
      timestampIso: now,
      actor,
      summary,
      changedFields: [...changedFields],
    };
    const nextLog = [...state.revisionLog, entry].slice(-MAX_REVISION_LOG);
    const nextRecord: ProjectRecord = {
      ...state.record,
      ...recordPatch,
      revision: nextRev,
      updatedAtIso: now,
      lastWriter: { client: actor, updatedAtIso: now },
    };
    return {
      ...state,
      ...statePatch,
      record: nextRecord,
      revisionLog: nextLog,
    };
  }

  // ==================== Public Operations ====================

  listProjects(): readonly {
    readonly projectId: ProjectId;
    readonly displayName: string;
    readonly buildProfile: BuildProfile;
    readonly versionId: string;
    readonly revision: number;
    readonly activeIteration: number | null;
    readonly iterationCount: number;
    readonly updatedAtIso: string;
    readonly originalFileName?: string;
    readonly lastWriter?: { readonly client: string; readonly updatedAtIso: string };
    readonly isActiveInWebUi: boolean;
    readonly activePacksCount: number;
    readonly edgePolicy: ProjectEdgePolicy;
    readonly syncHeader: StatelessSyncHeader;
  }[] {
    const root = getProjectsRoot(this.homeDir);
    if (!fs.existsSync(root)) return [];
    const results = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !isValidProjectId(entry.name)) continue;
      const pJson = path.join(root, entry.name, "project.json");
      if (!fs.existsSync(pJson)) continue;
      try {
        const state = JSON.parse(fs.readFileSync(pJson, "utf8")) as PersistedProjectState;
        results.push({
          projectId: state.record.projectId,
          displayName: state.record.displayName,
          buildProfile: state.record.buildProfile,
          versionId: state.record.versionId,
          revision: state.record.revision,
          activeIteration: state.activeIteration,
          iterationCount: state.iterations.length,
          updatedAtIso: state.record.updatedAtIso,
          ...(state.record.source.mode === "embedded_schematic"
            ? { originalFileName: state.record.source.originalFileName }
            : {}),
          ...(state.record.lastWriter ? { lastWriter: state.record.lastWriter } : {}),
          isActiveInWebUi: state.record.projectId === this.activeWebUiProjectId,
          activePacksCount: this.resolveEffectivePackPaths(state).length,
          edgePolicy: state.record.edgePolicy ?? "ask_if_cut",
          syncHeader: this.buildSyncHeader(state),
        });
      } catch {
        // skip corrupted entry
      }
    }
    return results.sort((a, b) => b.updatedAtIso.localeCompare(a.updatedAtIso));
  }

  getPersistedProject(projectId: ProjectId): PersistedProjectState {
    return this.readPersistedState(projectId);
  }

  async createProject(opts: {
    readonly schematicPath: string;
    readonly regionName?: string;
    readonly displayName?: string;
    readonly buildProfile?: BuildProfile;
    readonly customPackPaths?: readonly string[];
    readonly actor?: string;
    readonly renderOverview?: boolean;
    readonly layout?: "grid" | "separate";
    readonly forceCpuFallback?: boolean;
  }): Promise<{
    readonly state: PersistedProjectState;
    readonly syncHeader: StatelessSyncHeader;
    readonly compactSkeleton: string;
    readonly analysisPaths: AnalysisArtifactPaths;
    readonly images: readonly SavedImageArtifact[];
    readonly vanillaAssetsMissing: boolean;
    readonly is2dFallback: boolean;
    readonly fallbackNotice?: string;
    readonly renderError?: string;
  }> {
    const absPath = path.resolve(opts.schematicPath);
    if (!fs.existsSync(absPath)) {
      throw new Error(`Schematic file not found: ${absPath}`);
    }
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) {
      throw new Error(`Schematic path is not a file: ${absPath}`);
    }
    if (stat.size > MAX_EMBEDDED_SCHEMATIC_BYTES) {
      throw new Error(
        `Schematic size ${(stat.size / (1024 * 1024)).toFixed(2)} MiB exceeds embedded_schematic 16 MiB limit (D-20).`,
      );
    }
    const rawBytes = new Uint8Array(fs.readFileSync(absPath));
    return await this.createProjectFromBytes({
      rawBytes,
      originalFileName: path.basename(absPath),
      sourceDir: path.dirname(absPath),
      regionName: opts.regionName,
      displayName: opts.displayName,
      buildProfile: opts.buildProfile,
      customPackPaths: opts.customPackPaths,
      actor: opts.actor,
      renderOverview: opts.renderOverview,
      layout: opts.layout,
      forceCpuFallback: opts.forceCpuFallback,
    });
  }

  /** Creates a project directly from uploaded raw `.litematic` bytes (zero temp-file leaks; 16 MiB cap). */
  async createProjectFromBytes(opts: {
    readonly rawBytes: Uint8Array;
    readonly originalFileName: string;
    readonly sourceDir?: string;
    readonly regionName?: string;
    readonly displayName?: string;
    readonly buildProfile?: BuildProfile;
    readonly customPackPaths?: readonly string[];
    readonly actor?: string;
    readonly renderOverview?: boolean;
    readonly layout?: "grid" | "separate";
    readonly forceCpuFallback?: boolean;
  }): Promise<{
    readonly state: PersistedProjectState;
    readonly syncHeader: StatelessSyncHeader;
    readonly compactSkeleton: string;
    readonly analysisPaths: AnalysisArtifactPaths;
    readonly images: readonly SavedImageArtifact[];
    readonly vanillaAssetsMissing: boolean;
    readonly is2dFallback: boolean;
    readonly fallbackNotice?: string;
    readonly renderError?: string;
  }> {
    const rawBytes = opts.rawBytes;
    if (rawBytes.byteLength === 0) {
      throw new Error("Uploaded schematic is empty.");
    }
    if (rawBytes.byteLength > MAX_EMBEDDED_SCHEMATIC_BYTES) {
      throw new Error(
        `Schematic size ${(rawBytes.byteLength / (1024 * 1024)).toFixed(2)} MiB exceeds embedded_schematic 16 MiB limit (D-20).`,
      );
    }

    // Validate DataVersion (1.21.11 / 4671) & reject silent multi-region truncation upfront before creating project directory!
    const parsedIr = await readLitematic(rawBytes, {
      regionName: opts.regionName,
      requireSupportedDataVersion: true,
    });
    const sha256 = crypto.createHash("sha256").update(rawBytes).digest("hex");

    const projectId = allocateProjectId(this.homeDir);
    const projectDir = getProjectDir(this.homeDir, projectId);
    const baseRelPath = "source/base.litematic";
    const baseDstPath = path.join(projectDir, baseRelPath);
    await atomicWriteBytes(baseDstPath, rawBytes);

    const now = new Date().toISOString();
    const origName = path.basename(opts.originalFileName || `${projectId}.litematic`);
    const displayName =
      opts.displayName?.trim() || origName.replace(/\.litematic$/i, "") || projectId;
    const buildProfile: BuildProfile = opts.buildProfile ?? "survival_base";
    const actor = opts.actor ?? "mcp:unknown";

    const record: ProjectRecord = {
      projectId,
      displayName,
      createdAtIso: now,
      updatedAtIso: now,
      buildProfile,
      edition: parsedIr.edition,
      versionId: parsedIr.versionId,
      dataVersion: parsedIr.dataVersion,
      source: {
        mode: "embedded_schematic",
        originalFileName: origName,
        relativeBasePath: baseRelPath,
        sizeBytes: rawBytes.byteLength,
        sha256,
      },
      customPackPaths: opts.customPackPaths ? opts.customPackPaths.map((p) => path.resolve(p)) : [],
      revision: 1,
      lastWriter: { client: actor, updatedAtIso: now },
      zoneRules: [],
      survivalFilter: { ...DEFAULT_SURVIVAL_FILTER, enabled: buildProfile === "survival_base" },
    };

    const state: PersistedProjectState = {
      record,
      ...(opts.sourceDir ? { sourceDir: opts.sourceDir } : {}),
      ...(opts.regionName ? { selectedRegionName: opts.regionName } : {}),
      activeIteration: null,
      disabledGroupIds: [],
      temporarilyHiddenGroupIds: [],
      rejectedGroupIds: [],
      groupDecisions: [],
      iterations: [],
      plans: [],
      revisionLog: [
        {
          revision: 1,
          timestampIso: now,
          actor,
          summary: `Created project "${displayName}" from ${origName} (${parsedIr.size.x}x${parsedIr.size.y}x${parsedIr.size.z})`,
          changedFields: ["created"],
        },
      ],
    };

    await this.writePersistedState(state);
    const cache = await this.ensureProjectCache(state);
    const analysisPaths = this.getAnalysisPaths(projectId);

    let images: SavedImageArtifact[] = [];
    let vanillaAssetsMissing = !this.getVanillaAssetsStatus(record.versionId).cached;
    let is2dFallback = false;
    let fallbackNotice: string | undefined;
    let renderError: string | undefined;

    if (opts.renderOverview !== false) {
      const rendered = await this.renderOverviewSafe(state, cache, {
        layout: opts.layout ?? "separate",
        forceCpuFallback: opts.forceCpuFallback,
        subDirRel: "analysis/render",
        prefix: "base",
      });
      images = rendered.images;
      vanillaAssetsMissing = rendered.vanillaAssetsMissing;
      is2dFallback = rendered.is2dFallback;
      fallbackNotice = rendered.fallbackNotice;
      renderError = rendered.renderError;
    }

    const syncHeader = this.buildSyncHeader(state);
    this.events.emit("project.created", { projectId, displayName, revision: 1 }, projectId);

    return {
      state,
      syncHeader,
      compactSkeleton: formatCompactAgentSkeleton(cache.baseSnapshot.skeleton),
      analysisPaths,
      images,
      vanillaAssetsMissing,
      is2dFallback,
      ...(fallbackNotice ? { fallbackNotice } : {}),
      ...(renderError ? { renderError } : {}),
    };
  }

  /**
   * Non-blocking render wrapper: if WebGL2 fails after self-healing, automatically degrades to pure-CPU 2D PNG;
   * NEVER throws away a created project or committed script iteration.
   */
  private async renderOverviewSafe(
    state: PersistedProjectState,
    cache: LoadedProjectCache,
    opts: {
      readonly layout: "grid" | "separate";
      readonly forceCpuFallback?: boolean;
      readonly subDirRel: string;
      readonly prefix: string;
      readonly target?: "base" | "current";
      readonly nightPanel4?: boolean;
      readonly hideFluids?: boolean;
      readonly focusBounds?: Bounds3;
    },
  ): Promise<{
    readonly images: SavedImageArtifact[];
    readonly vanillaAssetsMissing: boolean;
    readonly is2dFallback: boolean;
    readonly fallbackNotice?: string;
    readonly renderError?: string;
  }> {
    try {
      const res = await this.renderOverviewForState(state, cache, opts);
      return {
        images: res.images,
        vanillaAssetsMissing: res.vanillaAssetsMissing,
        is2dFallback: res.is2dFallback,
        fallbackNotice: res.fallbackNotice,
      };
    } catch (primaryErr) {
      const primaryMsg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
      try {
        const fb = await this.renderOverviewForState(state, cache, { ...opts, forceCpuFallback: true });
        return {
          images: fb.images,
          vanillaAssetsMissing: fb.vanillaAssetsMissing,
          is2dFallback: true,
          fallbackNotice: `WebGL2 render failed (${primaryMsg}); degraded cleanly to pure-CPU 2D fallback.`,
          renderError: primaryMsg,
        };
      } catch (fbErr) {
        return {
          images: [],
          vanillaAssetsMissing: !this.getVanillaAssetsStatus(state.record.versionId).cached,
          is2dFallback: true,
          renderError: `WebGL2 render failed (${primaryMsg}); 2D fallback also failed (${fbErr instanceof Error ? fbErr.message : String(fbErr)}).`,
        };
      }
    }
  }

  private async renderOverviewForState(
    state: PersistedProjectState,
    cache: LoadedProjectCache,
    opts: {
      readonly layout: "grid" | "separate";
      readonly forceCpuFallback?: boolean;
      readonly subDirRel: string;
      readonly prefix: string;
      readonly target?: "base" | "current";
      readonly nightPanel4?: boolean;
      readonly hideFluids?: boolean;
      readonly focusBounds?: Bounds3;
    },
  ): Promise<{
    readonly images: SavedImageArtifact[];
    readonly result: FastDiagnosticCardResult;
    readonly vanillaAssetsMissing: boolean;
    readonly is2dFallback: boolean;
    readonly fallbackNotice?: string;
  }> {
    const useCurrent = opts.target !== "base" && cache.activeMat !== undefined;
    const ir = useCurrent ? cache.activeMat!.ir : cache.baseIr;
    const { stack, vanillaAssetsMissing } = this.getResourceStack(
      this.resolveEffectivePackPaths(state),
      state.record.versionId,
    );
    const baseLights = useCurrent ? null : this.ensureBaseLightCache(cache);
    const blockLight = useCurrent
      ? (cache.activeBlockLight ?? computeBlockLight3D(ir, this.mcSnapshot))
      : baseLights!.blockLight;
    const skyLight = useCurrent
      ? (cache.activeSkyLight ?? computeSkyColumnLight(ir, this.mcSnapshot))
      : baseLights!.skyLight;
    const darkSpots = useCurrent
      ? (cache.activeDarkSpots ?? computeSpawnableDarkSpots(ir, blockLight, skyLight, this.mcSnapshot))
      : baseLights!.darkSpots;

    const card = await this.mutex.runExclusive("__webgl_renderer__", async () => {
      const renderer = await this.getRenderer(opts.forceCpuFallback);
      return await renderFastDiagnosticCard(ir, stack, {
        buildName: `${state.record.displayName} (${state.record.projectId})`,
        permissionMask: useCurrent ? undefined : cache.lockResult.permissionMask,
        blockLight,
        skyLight,
        darkSpots,
        skeleton: useCurrent ? undefined : cache.baseSnapshot.skeleton,
        layout: opts.layout,
        nightPanel4: opts.nightPanel4,
        showDarkSpotsOnPanel4: Boolean(opts.nightPanel4),
        hideFluids: opts.hideFluids,
        focusBounds: opts.focusBounds,
        renderer,
        forceCpuFallback: opts.forceCpuFallback || !renderer,
      });
    });

    const images = await this.saveRenderImages(state.record.projectId, opts.subDirRel, opts.prefix, card.images);
    return {
      images,
      result: card,
      vanillaAssetsMissing,
      is2dFallback: card.is2dFallback,
      fallbackNotice: card.fallbackNotice,
    };
  }

  async getProjectOverview(opts: {
    readonly projectId: ProjectId;
    readonly layout?: "grid" | "separate";
    readonly target?: "current" | "base";
    readonly forceCpuFallback?: boolean;
    readonly skipRender?: boolean;
  }): Promise<{
    readonly state: PersistedProjectState;
    readonly syncHeader: StatelessSyncHeader;
    readonly compactSkeleton: string;
    readonly analysisPaths: AnalysisArtifactPaths;
    readonly images: readonly SavedImageArtifact[];
    readonly vanillaAssetsMissing: boolean;
    readonly is2dFallback: boolean;
    readonly fallbackNotice?: string;
    readonly renderError?: string;
    readonly activeGroups?: readonly { readonly groupId: string; readonly startLine?: number; readonly endLine?: number }[];
    readonly latestAuditSummary?: {
      readonly iteration: number;
      readonly auditPassed: boolean;
      readonly newRegressionsCount: number;
      readonly darkSpotsEnclosed: number;
      readonly groupIds: readonly string[];
      readonly disabledGroupIds: readonly string[];
    };
  }> {
    const state = this.readPersistedState(opts.projectId);
    const cache = await this.ensureProjectCache(state);
    const analysisPaths = this.getAnalysisPaths(opts.projectId);
    const syncHeader = this.buildSyncHeader(state);

    let images: SavedImageArtifact[] = [];
    let vanillaAssetsMissing = !this.getVanillaAssetsStatus(state.record.versionId).cached;
    let is2dFallback = false;
    let fallbackNotice: string | undefined;
    let renderError: string | undefined;

    if (!opts.skipRender) {
      const target = opts.target ?? (state.activeIteration !== null ? "current" : "base");
      const rendered = await this.renderOverviewSafe(state, cache, {
        layout: opts.layout ?? "separate",
        target,
        forceCpuFallback: opts.forceCpuFallback,
        subDirRel: "analysis/render",
        prefix: target === "current" ? `overview_iter${state.activeIteration}` : "overview_base",
      });
      images = rendered.images;
      vanillaAssetsMissing = rendered.vanillaAssetsMissing;
      is2dFallback = rendered.is2dFallback;
      fallbackNotice = rendered.fallbackNotice;
      renderError = rendered.renderError;
    }

    const activeIter =
      state.activeIteration !== null
        ? state.iterations.find((it) => it.iteration === state.activeIteration)
        : undefined;

    let activeGroups: Array<{ groupId: string; startLine?: number; endLine?: number }> | undefined;
    if (activeIter) {
      const projectDir = getProjectDir(this.homeDir, opts.projectId);
      const scriptAbs = activeIter.scriptRelPath
        ? assertPathInside(projectDir, path.join(projectDir, activeIter.scriptRelPath))
        : null;
      const parsed =
        scriptAbs && fs.existsSync(scriptAbs) ? parseScriptGroupLineRanges(fs.readFileSync(scriptAbs, "utf8")) : [];
      const rangeByGroup = new Map(parsed.map((p) => [p.groupId, p]));
      activeGroups = activeIter.groupIds.map((gid) => {
        const r = rangeByGroup.get(gid);
        return r ? { groupId: gid, startLine: r.startLine, endLine: r.endLine } : { groupId: gid };
      });
    }

    return {
      state,
      syncHeader,
      compactSkeleton: formatCompactAgentSkeleton(cache.baseSnapshot.skeleton),
      analysisPaths,
      images,
      vanillaAssetsMissing,
      is2dFallback,
      ...(fallbackNotice ? { fallbackNotice } : {}),
      ...(renderError ? { renderError } : {}),
      ...(cache.activeReplayError ? { activeReplayError: cache.activeReplayError } : {}),
      ...(activeGroups ? { activeGroups } : {}),
      ...(activeIter
        ? {
            latestAuditSummary: {
              iteration: activeIter.iteration,
              auditPassed: cache.activeReplayError
                ? false
                : (cache.activeAudit?.offline_checks.passed ?? false),
              newRegressionsCount: cache.activeReplayError
                ? Math.max(1, activeIter.newRegressionsCount)
                : (cache.activeAudit?.offline_checks.new_regressions.length ?? activeIter.newRegressionsCount),
              darkSpotsEnclosed: cache.activeDarkSpots?.enclosedCount ?? activeIter.darkSpotsEnclosed,
              groupIds: activeIter.groupIds,
              disabledGroupIds: state.disabledGroupIds,
              ...(cache.activeReplayError ? { replayError: cache.activeReplayError } : {}),
            },
          }
        : {}),
    };
  }

  async configureProject(opts: {
    readonly projectId: ProjectId;
    readonly expectedRevision: number;
    readonly opId?: string;
    readonly actor: string;
    readonly patch: {
      readonly displayName?: string;
      readonly buildProfile?: BuildProfile;
      readonly customPackPaths?: readonly string[];
      readonly zoneRules?: readonly ZoneIntentRule[];
      readonly survivalFilter?: Partial<SurvivalPaletteFilter>;
      readonly maxExpandBlocks?: number | null;
      readonly requireWebUiApproval?: boolean;
      readonly edgePolicy?: ProjectEdgePolicy;
    };
  }): Promise<{
    readonly state: PersistedProjectState;
    readonly syncHeader: StatelessSyncHeader;
    readonly warnings: readonly string[];
    readonly replayedFromOpId?: boolean;
  }> {
    return await this.mutex.runExclusive(opts.projectId, async () => {
      const ring = this.getIdempotencyRing(opts.projectId);
      if (opts.opId && ring.has(opts.opId)) {
        const cached = ring.get(opts.opId) as {
          readonly state: PersistedProjectState;
          readonly syncHeader: StatelessSyncHeader;
          readonly warnings: readonly string[];
        };
        return { ...cached, replayedFromOpId: true };
      }

      const state = this.readPersistedState(opts.projectId);
      assertAiHostConfigureAuthority(opts.actor, state.record, opts.patch);
      this.checkExpectedRevision(state, opts.expectedRevision);

      const changedFields: string[] = [];
      const summaryParts: string[] = [];
      const warnings: string[] = [];
      const recordPatch: { -readonly [K in keyof ProjectRecord]?: ProjectRecord[K] } = {};

      if (opts.patch.displayName !== undefined) {
        const clean = opts.patch.displayName.trim();
        if (!clean) throw new Error("displayName cannot be empty");
        recordPatch.displayName = clean;
        changedFields.push("displayName");
        summaryParts.push(`renamed to "${clean}"`);
      }
      if (opts.patch.buildProfile !== undefined) {
        recordPatch.buildProfile = opts.patch.buildProfile;
        changedFields.push("buildProfile");
        summaryParts.push(`profile=${opts.patch.buildProfile}`);
      }
      if (opts.patch.customPackPaths !== undefined) {
        recordPatch.customPackPaths = opts.patch.customPackPaths.map((p) => path.resolve(p));
        changedFields.push("customPackPaths");
        summaryParts.push(`packs=${recordPatch.customPackPaths.length}`);
      }
      if (opts.patch.zoneRules !== undefined) {
        const normalizedRules: ZoneIntentRule[] = [];
        for (const r of opts.patch.zoneRules) {
          const res = resolveZoneIntentRule(r);
          if (res.downgradedWarning) warnings.push(res.downgradedWarning);
          normalizedRules.push(res.rule);
        }
        recordPatch.zoneRules = normalizedRules;
        changedFields.push("zoneRules");
        const lockedCount = normalizedRules.filter((r) => r.intensity === "locked").length;
        summaryParts.push(`zones=${normalizedRules.length} (${lockedCount} locked)`);
      }
      if (opts.patch.survivalFilter !== undefined) {
        recordPatch.survivalFilter = {
          ...state.record.survivalFilter,
          ...opts.patch.survivalFilter,
        };
        changedFields.push("survivalFilter");
        summaryParts.push(
          `survival=${recordPatch.survivalFilter.enabled ? recordPatch.survivalFilter.preset : "off"} (banned=${recordPatch.survivalFilter.bannedBlockIds.length})`,
        );
      }
      if (opts.patch.maxExpandBlocks !== undefined) {
        recordPatch.maxExpandBlocks =
          opts.patch.maxExpandBlocks === null ? undefined : Math.max(0, Math.trunc(opts.patch.maxExpandBlocks));
        changedFields.push("maxExpandBlocks");
        summaryParts.push(`maxExpand=${recordPatch.maxExpandBlocks ?? "default"}`);
      }
      if (opts.patch.requireWebUiApproval !== undefined) {
        recordPatch.requireWebUiApproval = opts.patch.requireWebUiApproval;
        changedFields.push("requireWebUiApproval");
        summaryParts.push(`strictApproval=${opts.patch.requireWebUiApproval}`);
      }
      if (opts.patch.edgePolicy !== undefined) {
        recordPatch.edgePolicy = opts.patch.edgePolicy;
        changedFields.push("edgePolicy");
        summaryParts.push(`edgePolicy=${opts.patch.edgePolicy}`);
      }

      if (changedFields.length === 0) {
        const syncHeader = this.buildSyncHeader(state);
        return { state, syncHeader, warnings };
      }

      const nextState = this.appendRevision(
        state,
        opts.actor,
        `Updated ${summaryParts.join(", ")}`,
        changedFields,
        recordPatch,
      );
      await this.writePersistedState(nextState);
      await this.ensureProjectCache(nextState);

      const syncHeader = this.buildSyncHeader(nextState);
      this.events.emit(
        "project.updated",
        {
          projectId: opts.projectId,
          revision: nextState.record.revision,
          changedFields,
          summary: summaryParts.join(", "),
        },
        opts.projectId,
      );
      const result = { state: nextState, syncHeader, warnings };
      if (opts.opId) ring.set(opts.opId, result);
      return result;
    });
  }

  /** WebUI-only delete (NEVER exposed as an MCP tool per D-20!). */
  async deleteProject(projectId: ProjectId, actor = "webui"): Promise<{ readonly deleted: true; readonly projectId: ProjectId }> {
    return await this.mutex.runExclusive(projectId, async () => {
      const dir = getProjectDir(this.homeDir, projectId);
      if (!fs.existsSync(dir)) {
        throw new Error(`Project not found: ${projectId}`);
      }
      fs.rmSync(dir, { recursive: true, force: true });
      if (this.activeWebUiProjectId === projectId) {
        this.activeWebUiProjectId = null;
      }
      this.cacheByProject.delete(projectId);
      this.idempotencyByProject.delete(projectId);
      for (const key of [...this.binarySceneCache.keys()]) {
        if (key.startsWith(`${projectId}|`)) this.binarySceneCache.delete(key);
      }
      this.events.emit("project.deleted", { projectId, actor }, projectId);
      return { deleted: true, projectId };
    });
  }

  /** WebUI-only clone project into a fresh `proj_<8hex>`. */
  async cloneProject(projectId: ProjectId, displayName?: string, actor = "webui"): Promise<PersistedProjectState> {
    const srcState = this.readPersistedState(projectId);
    if (srcState.record.source.mode !== "embedded_schematic") {
      throw new Error("Only embedded_schematic projects can be cloned in v0.1a");
    }
    const srcDir = getProjectDir(this.homeDir, projectId);
    const srcBase = assertPathInside(srcDir, path.join(srcDir, srcState.record.source.relativeBasePath));
    const created = await this.createProject({
      schematicPath: srcBase,
      regionName: srcState.selectedRegionName,
      displayName: displayName?.trim() || `${srcState.record.displayName} (Copy)`,
      buildProfile: srcState.record.buildProfile,
      customPackPaths: srcState.record.customPackPaths,
      actor,
      renderOverview: false,
    });
    const updated = await this.configureProject({
      projectId: created.state.record.projectId,
      expectedRevision: created.state.record.revision,
      actor,
      patch: {
        zoneRules: srcState.record.zoneRules,
        survivalFilter: srcState.record.survivalFilter,
        maxExpandBlocks: srcState.record.maxExpandBlocks ?? null,
        requireWebUiApproval: srcState.record.requireWebUiApproval,
        ...(srcState.record.edgePolicy ? { edgePolicy: srcState.record.edgePolicy } : {}),
      },
    });
    return updated.state;
  }

  /**
   * Exports a compact, strictly desensitized local workspace bundle under `<projectDir>/workspace_export/`
   * for Python/NumPy/external patch builders (ZERO raw sign text, written book text, item CustomName, or pack prose!).
   */
  async exportDesensitizedWorkspace(
    projectId: ProjectId,
    opts?: { readonly target?: "base" | "current" },
  ): Promise<{
    readonly workspaceExportPath: string;
    readonly workspaceBinaryPath: string;
    readonly siteIdentity: SiteIdentityDigest;
    readonly size: Vec3;
    readonly paletteLength: number;
    readonly target: "base" | "current";
    readonly revision: number;
    readonly desensitizedCounts: {
      readonly blockEntities: number;
      readonly nonEmptyContainers: number;
      readonly signsWithText: number;
      readonly entities: number;
    };
  }> {
    const state = this.readPersistedState(projectId);
    const cache = await this.ensureProjectCache(state);
    const useCurrent = opts?.target === "current" && cache.activeMat !== undefined;
    const ir = useCurrent ? cache.activeMat!.ir : cache.baseIr;
    const baseOffset = useCurrent ? cache.activeMat!.baseOffset : { x: 0, y: 0, z: 0 };
    const sourceSha = state.record.source.mode === "embedded_schematic" ? state.record.source.sha256 : "";
    const siteIdentity = computeSiteIdentityDigest(ir, sourceSha);

    const vol = ir.size.x * ir.size.y * ir.size.z;
    const alignedPermMask = new Uint8Array(vol);
    if (!useCurrent && ir.size.x === cache.baseIr.size.x && ir.size.y === cache.baseIr.size.y && ir.size.z === cache.baseIr.size.z) {
      alignedPermMask.set(cache.lockResult.permissionMask);
    } else {
      for (let y = 0; y < cache.baseIr.size.y; y++) {
        for (let z = 0; z < cache.baseIr.size.z; z++) {
          for (let x = 0; x < cache.baseIr.size.x; x++) {
            const dx = x + baseOffset.x;
            const dy = y + baseOffset.y;
            const dz = z + baseOffset.z;
            if (dx >= 0 && dy >= 0 && dz >= 0 && dx < ir.size.x && dy < ir.size.y && dz < ir.size.z) {
              alignedPermMask[voxelIndex(dx, dy, dz, ir.size)] =
                cache.lockResult.permissionMask[voxelIndex(x, y, z, cache.baseIr.size)]!;
            }
          }
        }
      }
    }

    const locks = findLocks(cache.baseIr, cache.lockResult);
    const lockReasonsSummary = {
      counts: locks.counts,
      byReason: Object.fromEntries(
        Object.entries(locks.byReason).map(([k, v]) => [
          k,
          {
            level: v.level,
            count: v.count,
            bbox: v.bbox,
          },
        ]),
      ),
    };

    // Strict allowlist desensitization: NEVER emit rawNbt, sign text, book text, item CustomName, or schematic metadata prose!
    const blockEntitiesSummary = ir.sidecar.blockEntities
      .map((be) => ({
        pos: { x: be.meta.pos.x, y: be.meta.pos.y, z: be.meta.pos.z },
        id: String(be.meta.id),
        isNonEmpty: Boolean(be.meta.isNonEmpty),
        ...(typeof be.meta.filledSlots === "number" ? { filledSlots: be.meta.filledSlots } : {}),
        hasSignText: Boolean(be.meta.hasSignText),
        ...(be.meta.itemCategoryBuckets ? { itemCategoryBuckets: { ...be.meta.itemCategoryBuckets } } : {}),
      }))
      .sort((a, b) => a.pos.y - b.pos.y || a.pos.z - b.pos.z || a.pos.x - b.pos.x || a.id.localeCompare(b.id));

    const entitiesSummary = ir.sidecar.entities
      .map((ent) => ({
        id: String(ent.meta.id),
        pos: { x: ent.meta.pos.x, y: ent.meta.pos.y, z: ent.meta.pos.z },
        ...(ent.meta.facing ? { facing: ent.meta.facing } : {}),
      }))
      .sort((a, b) => a.pos.y - b.pos.y || a.pos.z - b.pos.z || a.pos.x - b.pos.x || a.id.localeCompare(b.id));

    const versionContext: VersionContext = {
      ...MC_1_21_11_VERSION_CONTEXT,
      edition: state.record.edition,
      versionId: state.record.versionId,
      dataVersion: state.record.dataVersion,
    };

    const projectDir = getProjectDir(this.homeDir, projectId);
    const exportDir = assertPathInside(projectDir, path.join(projectDir, "workspace_export"));
    fs.mkdirSync(exportDir, { recursive: true });
    const workspaceExportPath = assertPathInside(exportDir, path.join(exportDir, "workspace.json"));
    const workspaceBinaryPath = assertPathInside(exportDir, path.join(exportDir, "voxels.bin"));

    // Pack aligned little-endian binary payload for instant NumPy `np.fromfile` loading
    const presenceOffset = 0;
    const presenceBytesLen = ir.presence.byteLength;
    const paletteOffset = (presenceBytesLen + 1) & ~1; // 2-byte aligned for uint16le
    const paletteBytesLen = ir.paletteIndices.length * 2;
    const permOffset = paletteOffset + paletteBytesLen;
    const permBytesLen = alignedPermMask.byteLength;
    const binBuf = new Uint8Array(permOffset + permBytesLen);
    binBuf.set(ir.presence, presenceOffset);
    const dv = new DataView(binBuf.buffer, binBuf.byteOffset + paletteOffset, paletteBytesLen);
    for (let i = 0; i < ir.paletteIndices.length; i++) {
      dv.setUint16(i * 2, ir.paletteIndices[i]!, true);
    }
    binBuf.set(alignedPermMask, permOffset);

    const workspaceDoc = {
      schemaVersion: 1 as const,
      projectId,
      revision: state.record.revision,
      target: useCurrent ? ("current" as const) : ("base" as const),
      versionContext,
      siteIdentity,
      size: { x: ir.size.x, y: ir.size.y, z: ir.size.z },
      origin: {
        x: ir.originalFrame.originalPosition.x,
        y: ir.originalFrame.originalPosition.y,
        z: ir.originalFrame.originalPosition.z,
      },
      negativeShift: {
        x: ir.originalFrame.negativeShift.x,
        y: ir.originalFrame.negativeShift.y,
        z: ir.originalFrame.negativeShift.z,
      },
      baseOffset,
      indexOrder: "yzx" as const,
      palette: ir.palette.map((p) => ({
        blockId: p.blockId,
        properties: p.properties,
        stateStr: p.stateStr,
      })),
      voxelPresence: {
        encoding: "rle_flat_u8" as const,
        length: ir.presence.length,
        rle: encodeRleFlat(ir.presence),
      },
      paletteIndices: {
        encoding: "rle_flat_u16" as const,
        length: ir.paletteIndices.length,
        rle: encodeRleFlat(ir.paletteIndices),
      },
      permissionMask: {
        encoding: "rle_flat_u8" as const,
        length: alignedPermMask.length,
        legend: {
          "0": "GREEN",
          "1": "READONLY",
          "2": "CUSTOM_STATE",
          "3": "ORANGE_RESKIN",
          "4": "YELLOW",
          "5": "RED",
        },
        rle: encodeRleFlat(alignedPermMask),
      },
      binaryPayload: {
        file: "voxels.bin",
        presence: { offset: presenceOffset, byteLength: presenceBytesLen, dtype: "uint8" as const },
        paletteIndices: { offset: paletteOffset, byteLength: paletteBytesLen, dtype: "uint16le" as const },
        permissionMask: { offset: permOffset, byteLength: permBytesLen, dtype: "uint8" as const },
      },
      lockReasonsSummary,
      blockEntitiesSummary,
      entitiesSummary,
    };

    await Promise.all([
      atomicWriteBytes(workspaceBinaryPath, binBuf),
      atomicWriteJson(workspaceExportPath, workspaceDoc),
    ]);

    return {
      workspaceExportPath,
      workspaceBinaryPath,
      siteIdentity,
      size: ir.size,
      paletteLength: ir.palette.length,
      target: useCurrent ? "current" : "base",
      revision: state.record.revision,
      desensitizedCounts: {
        blockEntities: blockEntitiesSummary.length,
        nonEmptyContainers: blockEntitiesSummary.filter((b) => b.isNonEmpty).length,
        signsWithText: blockEntitiesSummary.filter((b) => b.hasSignText).length,
        entities: entitiesSummary.length,
      },
    };
  }

  /**
   * Read-only zero-AI inspection of an external full `.litematic` candidate against an existing project's
   * base, locks, zone rules, and survival filter (never mutates project state or candidate file!).
   */
  async inspectCandidateLitematic(
    projectId: ProjectId,
    candidateLitematicPath: string,
    opts?: {
      readonly candidateRegionName?: string;
      readonly boundaryTruncated?: boolean;
      readonly maxWallColumnHeight?: number;
      readonly groupId?: string;
    },
  ): Promise<CompareSchematicsReadOnlyResult & { readonly syncHeader: StatelessSyncHeader }> {
    const state = this.readPersistedState(projectId);
    const cache = await this.ensureProjectCache(state);
    const syncHeader = this.buildSyncHeader(state);
    const resolvedCand = this.resolveInputFilePath(state, candidateLitematicPath, "candidateLitematicPath");
    const candBytes = new Uint8Array(fs.readFileSync(resolvedCand));
    const candSha = crypto.createHash("sha256").update(candBytes).digest("hex");
    const candidateIr = await readLitematic(candBytes, {
      regionName: opts?.candidateRegionName,
      requireSupportedDataVersion: true,
    });
    const baseSiteIdentity = this.getBaseSiteIdentity(state, cache);
    const candidateSiteIdentity = computeSiteIdentityDigest(candidateIr, candSha);

    const patchArtifact = buildDiffPatchFromCandidateIr({
      projectId,
      expectedRevision: state.record.revision,
      baseIr: cache.baseIr,
      baseSiteIdentity,
      candidateIr,
      candidateLabel: path.basename(resolvedCand),
      groupId: opts?.groupId,
    });

    const materialization = materializeGroupedPatch(cache.baseIr, patchArtifact, cache.lockResult, {
      baseSiteIdentity,
      survivalFilter: state.record.survivalFilter,
      snapshot: this.mcSnapshot,
      boundaryTruncated: opts?.boundaryTruncated ?? false,
      maxWallColumnHeight: opts?.maxWallColumnHeight ?? 128,
      maxExpandBlocks: state.record.maxExpandBlocks,
    });

    const rawAudit = auditSurvival(
      cache.baseIr,
      materialization.ir,
      cache.baseSnapshot,
      materialization.editedIndices,
      this.mcSnapshot,
      {
        baseOffset: materialization.baseOffset,
        bannedBlockIds: state.record.survivalFilter.bannedBlockIds,
      },
    );
    const audit = mergeImpactIntoAuditReport(rawAudit, materialization.impact);
    const bom = computeDeliveryBom(
      cache.baseIr,
      materialization.ir,
      state.record.survivalFilter.recycleFirst ?? true,
      materialization.baseOffset,
    );
    const diff = computeCompactWriteDiff(
      cache.baseIr,
      materialization.ir,
      groupedPatchToIntentGroups(patchArtifact),
      { baseOffset: materialization.baseOffset },
    );

    const passed = materialization.impact.allRequestedPromisesMet && audit.offline_checks.passed;
    return {
      passed,
      syncHeader,
      baseSiteIdentity,
      candidateSiteIdentity,
      patchArtifact,
      impact: materialization.impact,
      audit,
      bom,
      diff,
      materialization,
    };
  }

  async inspectSpace(opts: {
    readonly projectId: ProjectId;
    readonly mode:
      | "slice"
      | "elevation"
      | "locks"
      | "probe"
      | "trace"
      | "pack_blocks"
      | "query"
      | "point"
      | "dark_spots"
      | "heightmap"
      | "export_workspace";
    readonly target?: "current" | "base";
    readonly axis?: "x" | "y" | "z";
    readonly coord?: number;
    readonly coords?: readonly number[];
    readonly sliceMode?: "blocks" | "locks" | "both";
    readonly facing?: HorizontalDir | "all";
    readonly includeDepthMap?: boolean;
    readonly includeLocks?: boolean;
    readonly skipNatural?: boolean;
    readonly bbox?: Bounds3;
    readonly start?: Vec3;
    readonly networkKind?: NetworkKind;
    readonly blockIds?: readonly string[];
    readonly maxSpan?: number;
    readonly points?: readonly Vec3[];
    readonly minY?: number;
    readonly maxY?: number;
    readonly darkSpotKind?: "enclosed" | "night_only" | "all";
    readonly skipFoliage?: boolean;
    readonly skipManmade?: boolean;
    readonly maxCoordsPerBlock?: number;
  }): Promise<{
    readonly syncHeader: StatelessSyncHeader;
    readonly data: Record<string, unknown>;
    readonly images?: readonly SavedImageArtifact[];
  }> {
    if (opts.mode === "export_workspace") {
      const state = this.readPersistedState(opts.projectId);
      const syncHeader = this.buildSyncHeader(state);
      const exported = await this.exportDesensitizedWorkspace(opts.projectId, {
        target: opts.target ?? "base",
      });
      return {
        syncHeader,
        data: {
          mode: "export_workspace",
          ...exported,
        },
      };
    }

    const state = this.readPersistedState(opts.projectId);
    const cache = await this.ensureProjectCache(state);
    const syncHeader = this.buildSyncHeader(state);
    const useCurrent = opts.target !== "base" && cache.activeMat !== undefined;
    const ir = useCurrent ? cache.activeMat!.ir : cache.baseIr;
    const coordOffset = useCurrent ? cache.activeMat!.baseOffset : { x: 0, y: 0, z: 0 };
    const lockForTarget = useCurrent ? undefined : cache.lockResult;

    if (opts.mode === "slice") {
      const axis = opts.axis ?? "y";
      const coordList =
        opts.coords && opts.coords.length > 0
          ? opts.coords.slice(0, 6)
          : [opts.coord ?? Math.floor(cache.baseIr.size[axis] / 2)];
      const slices = coordList.map((c) =>
        sliceRegion(ir, lockForTarget, {
          axis,
          coord: c,
          bbox: opts.bbox,
          mode: opts.sliceMode ?? (useCurrent ? "blocks" : "both"),
          maxSpan: opts.maxSpan,
          sharedSymbols: cache.sharedSymbols,
          coordOffset,
        }),
      );
      return { syncHeader, data: { mode: "slice", target: useCurrent ? "current" : "base", slices } };
    }

    if (opts.mode === "elevation") {
      const facing = opts.facing ?? "all";
      if (facing === "all") {
        const all = renderAllFacadeElevations(ir, lockForTarget, {
          bbox: opts.bbox,
          maxSpan: opts.maxSpan,
          includeDepthMap: opts.includeDepthMap ?? true,
          includeLocks: opts.includeLocks ?? false,
          skipNatural: opts.skipNatural ?? false,
          sharedSymbols: cache.sharedSymbols,
          coordOffset,
        });
        return { syncHeader, data: { mode: "elevation", target: useCurrent ? "current" : "base", elevations: all } };
      }
      const single = facadeElevationSheet(ir, lockForTarget, {
        facing,
        bbox: opts.bbox,
        maxSpan: opts.maxSpan,
        includeDepthMap: opts.includeDepthMap ?? true,
        includeLocks: opts.includeLocks ?? false,
        skipNatural: opts.skipNatural ?? false,
        sharedSymbols: cache.sharedSymbols,
        coordOffset,
      });
      return { syncHeader, data: { mode: "elevation", target: useCurrent ? "current" : "base", elevation: single } };
    }

    if (opts.mode === "locks") {
      const locks = findLocks(cache.baseIr, cache.lockResult, opts.bbox);
      const compactByReason: Record<
        string,
        { level: string; count: number; bbox: readonly [number, number, number, number, number, number]; samples: readonly (readonly [number, number, number])[] }
      > = {};
      for (const [k, v] of Object.entries(locks.byReason)) {
        compactByReason[k] = {
          level: v.level,
          count: v.count,
          bbox: [v.bbox.min.x, v.bbox.min.y, v.bbox.min.z, v.bbox.max.x, v.bbox.max.y, v.bbox.max.z],
          samples: v.sampleCoords.map((p) => [p.x, p.y, p.z]),
        };
      }
      return {
        syncHeader,
        data: {
          mode: "locks",
          locksFullJsonPath: this.getAnalysisPaths(opts.projectId).locksFullJsonPath,
          bounds: locks.bounds,
          counts: locks.counts,
          byReason: compactByReason,
        },
      };
    }

    if (opts.mode === "probe") {
      const shiftedBox: Bounds3 = opts.bbox
        ? {
            min: {
              x: Math.max(0, opts.bbox.min.x + coordOffset.x),
              y: Math.max(0, opts.bbox.min.y + coordOffset.y),
              z: Math.max(0, opts.bbox.min.z + coordOffset.z),
            },
            max: {
              x: Math.min(ir.size.x - 1, opts.bbox.max.x + coordOffset.x),
              y: Math.min(ir.size.y - 1, opts.bbox.max.y + coordOffset.y),
              z: Math.min(ir.size.z - 1, opts.bbox.max.z + coordOffset.z),
            },
          }
        : {
            min: { x: 0, y: 0, z: 0 },
            max: { x: ir.size.x - 1, y: ir.size.y - 1, z: ir.size.z - 1 },
          };
      const res = probeRegion(ir, shiftedBox);
      const yLayerNonAirBase: Record<string, number> = {};
      for (const [yk, cnt] of Object.entries(res.yLayerNonAir)) {
        yLayerNonAirBase[String(Number(yk) - coordOffset.y)] = cnt;
      }
      return {
        syncHeader,
        data: {
          mode: "probe",
          target: useCurrent ? "current" : "base",
          bounds: {
            min: {
              x: res.bounds.min.x - coordOffset.x,
              y: res.bounds.min.y - coordOffset.y,
              z: res.bounds.min.z - coordOffset.z,
            },
            max: {
              x: res.bounds.max.x - coordOffset.x,
              y: res.bounds.max.y - coordOffset.y,
              z: res.bounds.max.z - coordOffset.z,
            },
          },
          totalVoxels: res.totalVoxels,
          solidCount: res.solidCount,
          allBlocks: res.allBlocks,
          yLayerNonAir: yLayerNonAirBase,
          doorCoords: res.doorCoords.slice(0, 32).map((d) => [d.x - coordOffset.x, d.y - coordOffset.y, d.z - coordOffset.z]),
          stairYRange: res.stairYRange
            ? [res.stairYRange[0] - coordOffset.y, res.stairYRange[1] - coordOffset.y]
            : null,
          redstoneCount: res.redstoneCount,
          containerCount: res.containers.length,
          containersByType: res.containersByType,
          containerSamples: res.containers.slice(0, 12).map((c) => ({
            ...c,
            pos: {
              x: c.pos.x - coordOffset.x,
              y: c.pos.y - coordOffset.y,
              z: c.pos.z - coordOffset.z,
            },
          })),
          entityCount: res.entities.length,
          entitiesByType: res.entitiesByType,
        },
      };
    }

    if (opts.mode === "query") {
      const res = queryBlocks(ir, {
        bbox: opts.bbox,
        blockIds: opts.blockIds,
        maxCoordsPerBlock: opts.maxCoordsPerBlock,
        coordOffset,
      });
      return { syncHeader, data: { mode: "query", target: useCurrent ? "current" : "base", ...res } };
    }

    if (opts.mode === "point") {
      if (!opts.points || opts.points.length === 0) {
        throw new Error('inspect_space(mode="point") requires non-empty `points` (1..32 [x,y,z] or {x,y,z})');
      }
      const res = inspectPoints(ir, lockForTarget ?? cache.lockResult, opts.points, coordOffset, cache.baseIr.size);
      return { syncHeader, data: { mode: "point", target: useCurrent ? "current" : "base", points: res } };
    }

    if (opts.mode === "heightmap") {
      const res = computeNaturalHeightmap(ir, {
        bbox: opts.bbox,
        skipFoliage: opts.skipFoliage ?? true,
        skipManmade: opts.skipManmade ?? true,
        coordOffset,
      });
      return { syncHeader, data: { mode: "heightmap", target: useCurrent ? "current" : "base", ...res } };
    }

    if (opts.mode === "dark_spots") {
      const bl = useCurrent && cache.activeBlockLight ? cache.activeBlockLight : computeBlockLight3D(ir, this.mcSnapshot);
      const sl = useCurrent && cache.activeSkyLight ? cache.activeSkyLight : computeSkyColumnLight(ir, this.mcSnapshot);
      const ds =
        useCurrent && cache.activeDarkSpots
          ? cache.activeDarkSpots
          : computeSpawnableDarkSpots(ir, bl, sl, this.mcSnapshot);
      const res = queryDarkSpots(ds, {
        bbox: opts.bbox,
        minY: opts.minY,
        maxY: opts.maxY,
        kind: opts.darkSpotKind ?? "all",
        baseOffset: coordOffset,
      });
      return { syncHeader, data: { mode: "dark_spots", target: useCurrent ? "current" : "base", ...res } };
    }

    if (opts.mode === "trace") {
      if (!opts.start) {
        throw new Error('inspect_space(mode="trace") requires `start: { x, y, z }`');
      }
      const shiftedStart: Vec3 = {
        x: opts.start.x + coordOffset.x,
        y: opts.start.y + coordOffset.y,
        z: opts.start.z + coordOffset.z,
      };
      const res = traceNetwork(ir, shiftedStart, opts.networkKind ?? "auto");
      return { syncHeader, data: { mode: "trace", target: useCurrent ? "current" : "base", ...res } };
    }

    // mode === "pack_blocks"
    const blockIds = (opts.blockIds ?? []).slice(0, 16);
    if (blockIds.length === 0) {
      throw new Error('inspect_space(mode="pack_blocks") requires non-empty `blockIds[]`');
    }
    const { stack, vanillaAssetsMissing } = this.getResourceStack(
      this.resolveEffectivePackPaths(state),
      state.record.versionId,
    );
    const sheet = inspectPackBlocks(stack, blockIds);
    const saved = await this.saveRenderImages(opts.projectId, "analysis/render", "pack_blocks", [
      {
        label: "pack_compare",
        bytes: sheet.pngBytes,
        mimeType: "image/png",
        width: sheet.width,
        height: sheet.height,
      },
    ]);
    return {
      syncHeader,
      data: {
        mode: "pack_blocks",
        vanillaAssetsMissing,
        blocks: sheet.blocks,
        highDriftBlocks: sheet.highDriftBlocks,
      },
      images: saved,
    };
  }

  async renderView(opts: {
    readonly projectId: ProjectId;
    readonly views?: readonly (CustomViewRequest & { readonly storyId?: string })[];
    readonly target?: "current" | "base";
    readonly layout?: "grid" | "separate";
    readonly nightOverview?: boolean;
    readonly hideFluids?: boolean;
    readonly spectatorCut?: boolean;
    readonly focusBounds?: Bounds3;
    readonly forceCpuFallback?: boolean;
  }): Promise<{
    readonly syncHeader: StatelessSyncHeader;
    readonly layout: "grid" | "separate";
    readonly images: readonly SavedImageArtifact[];
    readonly vanillaAssetsMissing: boolean;
    readonly totalBytes: number;
    readonly is2dFallback?: boolean;
    readonly fallbackNotice?: string;
  }> {
    const state = this.readPersistedState(opts.projectId);
    const cache = await this.ensureProjectCache(state);
    const syncHeader = this.buildSyncHeader(state);
    const layout = opts.layout ?? "separate";
    const useCurrent = opts.target !== "base" && cache.activeMat !== undefined;

    if (opts.nightOverview || !opts.views || opts.views.length === 0) {
      const rendered = await this.renderOverviewForState(state, cache, {
        layout,
        target: useCurrent ? "current" : "base",
        nightPanel4: opts.nightOverview ?? false,
        hideFluids: opts.hideFluids,
        focusBounds: opts.focusBounds,
        forceCpuFallback: opts.forceCpuFallback,
        subDirRel: "analysis/render",
        prefix: opts.nightOverview ? "night_overview" : "overview",
      });
      return {
        syncHeader,
        layout: rendered.result.layout,
        images: rendered.images,
        vanillaAssetsMissing: rendered.vanillaAssetsMissing,
        totalBytes: rendered.result.totalBytes,
        is2dFallback: rendered.is2dFallback,
        ...(rendered.fallbackNotice ? { fallbackNotice: rendered.fallbackNotice } : {}),
      };
    }

    const ir = useCurrent ? cache.activeMat!.ir : cache.baseIr;
    const baseOff = useCurrent ? cache.activeMat!.baseOffset : { x: 0, y: 0, z: 0 };
    const { stack, vanillaAssetsMissing } = this.getResourceStack(
      this.resolveEffectivePackPaths(state),
      state.record.versionId,
    );
    const baseLights = useCurrent ? null : this.ensureBaseLightCache(cache);
    const blockLight = useCurrent
      ? (cache.activeBlockLight ?? computeBlockLight3D(ir, this.mcSnapshot))
      : baseLights!.blockLight;
    const skyLight = useCurrent
      ? (cache.activeSkyLight ?? computeSkyColumnLight(ir, this.mcSnapshot))
      : baseLights!.skyLight;
    const darkSpots = useCurrent
      ? (cache.activeDarkSpots ?? computeSpawnableDarkSpots(ir, blockLight, skyLight, this.mcSnapshot))
      : baseLights!.darkSpots;

    const stories = cache.baseSnapshot.skeleton.stories ?? [];
    const shiftedViews: CustomViewRequest[] = opts.views.slice(0, 4).map((rawV) => {
      let target = rawV.target;
      let cutY = rawV.cutY;
      let label = rawV.label;
      if (rawV.storyId) {
        const story = stories.find((s) => s.storyId === rawV.storyId);
        if (!story) {
          const valid = stories.map((s) => s.storyId);
          throw new Error(
            valid.length > 0
              ? `Unknown storyId "${rawV.storyId}". Available storyIds: ${valid.join(", ")}`
              : `Unknown storyId "${rawV.storyId}": this build has no detected habitable stories.`,
          );
        }
        if (!target) target = story.bounds;
        if (!cutY) cutY = { min: story.yFloor, max: Math.max(story.yFloor, story.ceilingY - 1) };
        if (!label) label = `Story ${story.storyId} (Y=${cutY.min}..${cutY.max})`;
      }
      const shiftedTarget =
        target && target !== "full"
          ? {
              min: { x: target.min.x + baseOff.x, y: target.min.y + baseOff.y, z: target.min.z + baseOff.z },
              max: { x: target.max.x + baseOff.x, y: target.max.y + baseOff.y, z: target.max.z + baseOff.z },
            }
          : target;
      const shiftedCutY = cutY
        ? {
            ...(cutY.min !== undefined ? { min: cutY.min + baseOff.y } : {}),
            ...(cutY.max !== undefined ? { max: cutY.max + baseOff.y } : {}),
          }
        : undefined;
      const shiftedEye = rawV.eye
        ? { x: rawV.eye.x + baseOff.x, y: rawV.eye.y + baseOff.y, z: rawV.eye.z + baseOff.z }
        : undefined;
      const shiftedLookAt = rawV.lookAt
        ? { x: rawV.lookAt.x + baseOff.x, y: rawV.lookAt.y + baseOff.y, z: rawV.lookAt.z + baseOff.z }
        : undefined;
      return {
        ...rawV,
        ...(label ? { label } : {}),
        ...(shiftedTarget ? { target: shiftedTarget } : {}),
        ...(shiftedCutY ? { cutY: shiftedCutY } : {}),
        ...(shiftedEye ? { eye: shiftedEye } : {}),
        ...(shiftedLookAt ? { lookAt: shiftedLookAt } : {}),
      };
    });

    const batch = await this.mutex.runExclusive("__webgl_renderer__", async () => {
      const renderer = await this.getRenderer(opts.forceCpuFallback);
      return await renderCustomViewBatch(ir, stack, shiftedViews, {
        buildName: `${state.record.displayName} (${state.record.projectId})`,
        permissionMask: useCurrent ? undefined : cache.lockResult.permissionMask,
        blockLight,
        skyLight,
        darkSpots,
        hideFluids: opts.hideFluids,
        spectatorCut: opts.spectatorCut,
        renderer,
        layout,
        format: "jpeg",
        forceCpuFallback: opts.forceCpuFallback || !renderer,
      });
    });

    const saved = await this.saveRenderImages(
      opts.projectId,
      "analysis/render",
      `custom_${Date.now().toString(36)}`,
      batch.images,
    );
    return {
      syncHeader,
      layout,
      images: saved,
      vanillaAssetsMissing,
      totalBytes: batch.totalBytes,
    };
  }

  async proposePlan(opts: {
    readonly projectId: ProjectId;
    readonly expectedRevision: number;
    readonly opId?: string;
    readonly actor: string;
    readonly summary: string;
    readonly preserveLineage: boolean;
    readonly recycledAnchors: readonly string[];
    readonly contrastTrimBlocks: readonly string[];
    readonly plannedGroups: readonly {
      readonly groupId: string;
      readonly description: string;
      readonly bounds?: Bounds3;
    }[];
    readonly registeredLandmarks?: readonly {
      readonly label: string;
      readonly bounds: Bounds3;
      readonly protection: LandmarkProtectionLevel;
    }[];
  }): Promise<{
    readonly plan: PlanProposal;
    readonly syncHeader: StatelessSyncHeader;
    readonly warnings: readonly string[];
    readonly replayedFromOpId?: boolean;
  }> {
    return await this.mutex.runExclusive(opts.projectId, async () => {
      const ring = this.getIdempotencyRing(opts.projectId);
      if (opts.opId && ring.has(opts.opId)) {
        const cached = ring.get(opts.opId) as {
          readonly plan: PlanProposal;
          readonly syncHeader: StatelessSyncHeader;
          readonly warnings: readonly string[];
        };
        return { ...cached, replayedFromOpId: true };
      }

      const state = this.readPersistedState(opts.projectId);
      this.checkExpectedRevision(state, opts.expectedRevision);

      const now = new Date().toISOString();
      const planId = `plan_${crypto.randomBytes(4).toString("hex")}`;
      const approvalMode = state.record.requireWebUiApproval ? "strict_webui" : "chat_or_ui";
      const plan: PlanProposal = {
        planId,
        projectId: opts.projectId,
        baseRevision: state.record.revision,
        createdAtIso: now,
        proposedByClient: opts.actor,
        summary: opts.summary,
        preserveLineage: opts.preserveLineage,
        recycledAnchors: [...opts.recycledAnchors],
        contrastTrimBlocks: [...opts.contrastTrimBlocks],
        plannedGroups: opts.plannedGroups.map((g) => ({
          groupId: g.groupId,
          description: g.description,
          ...(g.bounds ? { bounds: g.bounds } : {}),
        })),
        ...(opts.registeredLandmarks ? { registeredLandmarks: [...opts.registeredLandmarks] } : {}),
        approvalMode,
        status: "proposed",
      };

      const warnings: string[] = [];
      let nextZoneRules = state.record.zoneRules;
      if (opts.registeredLandmarks && opts.registeredLandmarks.length > 0) {
        const added: ZoneIntentRule[] = opts.registeredLandmarks.map((lm, idx) => {
          const raw: ZoneIntentRule = {
            id: `landmark_${planId}_${idx + 1}`,
            label: lm.label,
            bounds: lm.bounds,
            intensity: lm.protection === "strict" ? "locked" : "reskin",
            landmarkProtection: lm.protection,
            note: `Registered by plan ${planId}`,
          };
          const resolved = resolveZoneIntentRule(raw);
          if (resolved.downgradedWarning) warnings.push(resolved.downgradedWarning);
          return resolved.rule;
        });
        nextZoneRules = [...state.record.zoneRules, ...added];
      }

      const supersededPlans = state.plans.map((p) =>
        p.status === "proposed" ? { ...p, status: "superseded" as const } : p,
      );

      const nextState = this.appendRevision(
        state,
        opts.actor,
        `Proposed plan ${planId}: ${opts.summary.slice(0, 80)}`,
        ["activePlan", ...(nextZoneRules !== state.record.zoneRules ? ["zoneRules"] : [])],
        nextZoneRules !== state.record.zoneRules ? { zoneRules: nextZoneRules } : {},
        {
          plans: [...supersededPlans, plan],
          activePlanId: planId,
        },
      );

      await this.writePersistedState(nextState);
      if (nextZoneRules !== state.record.zoneRules) {
        await this.ensureProjectCache(nextState);
      }

      const syncHeader = this.buildSyncHeader(nextState, plan);
      this.events.emit("plan.proposed", { plan, revision: nextState.record.revision }, opts.projectId);
      const res = { plan, syncHeader, warnings };
      if (opts.opId) ring.set(opts.opId, res);
      return res;
    });
  }

  /** WebUI approval or change-request decision on an active plan. */
  async decidePlan(opts: {
    readonly projectId: ProjectId;
    readonly planId: string;
    readonly decision: "approved" | "changes_requested";
    readonly feedback?: string;
    readonly actor?: string;
  }): Promise<{ readonly plan: PlanProposal; readonly syncHeader: StatelessSyncHeader }> {
    return await this.mutex.runExclusive(opts.projectId, async () => {
      const state = this.readPersistedState(opts.projectId);
      const idx = state.plans.findIndex((p) => p.planId === opts.planId);
      if (idx < 0) throw new Error(`Plan not found: ${opts.planId}`);
      const now = new Date().toISOString();
      const updatedPlan: PlanProposal = {
        ...state.plans[idx]!,
        status: opts.decision,
        ...(opts.feedback ? { userFeedback: opts.feedback } : {}),
        decidedAtIso: now,
      };
      const nextPlans = state.plans.map((p, i) => (i === idx ? updatedPlan : p));
      const nextState = this.appendRevision(
        state,
        opts.actor ?? "webui",
        `Plan ${opts.planId} ${opts.decision}${opts.feedback ? `: ${opts.feedback.slice(0, 80)}` : ""}`,
        ["planDecision"],
        {},
        { plans: nextPlans, activePlanId: updatedPlan.planId },
      );
      await this.writePersistedState(nextState);
      const syncHeader = this.buildSyncHeader(nextState, updatedPlan);
      this.events.emit("plan.decided", { plan: updatedPlan, revision: nextState.record.revision }, opts.projectId);
      return { plan: updatedPlan, syncHeader };
    });
  }

  async applyScript(opts: {
    readonly projectId: ProjectId;
    readonly expectedRevision: number;
    readonly opId?: string;
    readonly actor: string;
    readonly scriptPath?: string;
    readonly scriptSource?: string;
    readonly patchPath?: string;
    readonly candidateLitematicPath?: string;
    readonly boundaryTruncated?: boolean;
    readonly summary?: string;
    readonly seed?: number;
    readonly layout?: "grid" | "separate";
    readonly nightPanel4?: boolean;
    readonly skipRender?: boolean;
    readonly forceCpuFallback?: boolean;
    readonly timeoutMs?: number;
  }): Promise<{
    readonly ok: boolean;
    readonly iteration?: IterationRecord;
    readonly lint: ScriptLintResult;
    readonly workerError?: string;
    readonly impact?: PatchMaterializationImpact;
    readonly diff?: CompactWriteDiff;
    readonly auditSummary?: {
      readonly passed: boolean;
      readonly newRegressions: readonly CheckFinding[];
      readonly inheritedWarningsCount: number;
      readonly advisories: readonly CheckFinding[];
      readonly darkSpotsEnclosed: number;
      readonly darkSpotsNightOnly: number;
      readonly darkSpotsTotal: number;
      readonly builtAreaDarkSpots: { readonly enclosed: number; readonly nightOnly: number; readonly total: number };
      readonly inheritedUndergroundDarkSpots: number;
      readonly auditFullJsonPath: string;
    };
    readonly bomSummary?: {
      readonly recycleSavingsCount: number;
      readonly netPlaceTop: readonly { readonly blockId: string; readonly count: number; readonly shulkerBoxes: number }[];
      readonly toolConvertCount: number;
      readonly demolishCount: number;
    };
    readonly lightDiag?: AutoLightDiagnostics;
    readonly expandWarnings?: readonly string[];
    readonly logs?: readonly string[];
    readonly images: readonly SavedImageArtifact[];
    readonly vanillaAssetsMissing?: boolean;
    readonly is2dFallback?: boolean;
    readonly fallbackNotice?: string;
    readonly renderError?: string;
    readonly syncHeader: StatelessSyncHeader;
    readonly replayedFromOpId?: boolean;
  }> {
    return await this.mutex.runExclusive(opts.projectId, async () => {
      const ring = this.getIdempotencyRing(opts.projectId);
      if (opts.opId && ring.has(opts.opId)) {
        const cached = ring.get(opts.opId) as Record<string, unknown>;
        return { ...cached, replayedFromOpId: true } as unknown as {
          readonly ok: boolean;
          readonly lint: ScriptLintResult;
          readonly images: readonly SavedImageArtifact[];
          readonly syncHeader: StatelessSyncHeader;
          readonly replayedFromOpId?: boolean;
        };
      }

      const tTotal0 = performance.now();
      const state = this.readPersistedState(opts.projectId);
      this.checkExpectedRevision(state, opts.expectedRevision);

      const emptyPassLint: ScriptLintResult = {
        ok: true,
        errors: [],
        warnings: [],
        lineCount: 0,
        nonEmptyLineCount: 0,
        durationMs: 0,
      };

      if (state.record.requireWebUiApproval) {
        const activePlan = this.getActivePlan(state);
        if (!activePlan || activePlan.status !== "approved") {
          const syncHeader = this.buildSyncHeader(state, activePlan);
          return {
            ok: false,
            lint: emptyPassLint,
            workerError:
              "Project has `requireWebUiApproval: true`. Propose a plan via `propose_plan` and wait for the user to approve it in WebUI before calling `script_apply`.",
            images: [],
            syncHeader,
          };
        }
      }

      const hasScript = Boolean(opts.scriptPath) || opts.scriptSource !== undefined;
      const hasPatch = Boolean(opts.patchPath);
      const hasCand = Boolean(opts.candidateLitematicPath);
      const modeCount = (hasScript ? 1 : 0) + (hasPatch ? 1 : 0) + (hasCand ? 1 : 0);
      if (modeCount === 0) {
        throw new Error(
          "script_apply requires one of `scriptPath` (preferred), `scriptSource`, `patchPath`, or `candidateLitematicPath`",
        );
      }
      if (modeCount > 1) {
        throw new Error(
          "script_apply accepts only one input mode at a time (`scriptPath`/`scriptSource`, `patchPath`, or `candidateLitematicPath`)",
        );
      }

      const projectDir = getProjectDir(this.homeDir, opts.projectId);
      const cache = await this.ensureProjectCache(state);
      const baseSiteIdentity = this.getBaseSiteIdentity(state, cache);

      // --- Unified Patch / Read-Only Full .litematic Candidate Ingest Path (Zero Silent Alteration PASS!) ---
      if (hasPatch || hasCand) {
        let patchArtifact: GroupedPatchArtifact;
        try {
          if (hasPatch) {
            const resolvedPatch = this.resolveInputFilePath(state, opts.patchPath!, "patchPath");
            const rawText = fs.readFileSync(resolvedPatch, "utf8");
            const parsed = JSON.parse(rawText) as Partial<GroupedPatchArtifact>;
            if (
              !parsed ||
              parsed.schemaVersion !== 1 ||
              !Array.isArray(parsed.palette) ||
              !Array.isArray(parsed.groups) ||
              !parsed.baseSiteIdentity
            ) {
              throw new Error(
                "Invalid GroupedPatchArtifact JSON: requires schemaVersion=1, baseSiteIdentity, palette[], and groups[].",
              );
            }
            patchArtifact = parsed as GroupedPatchArtifact;
          } else {
            const resolvedCand = this.resolveInputFilePath(
              state,
              opts.candidateLitematicPath!,
              "candidateLitematicPath",
            );
            const candBytes = new Uint8Array(fs.readFileSync(resolvedCand));
            const candidateIr = await readLitematic(candBytes, { requireSupportedDataVersion: true });
            patchArtifact = buildDiffPatchFromCandidateIr({
              projectId: opts.projectId,
              expectedRevision: opts.expectedRevision,
              baseIr: cache.baseIr,
              baseSiteIdentity,
              candidateIr,
              candidateLabel: path.basename(resolvedCand),
            });
          }
        } catch (err) {
          const syncHeader = this.buildSyncHeader(state);
          return {
            ok: false,
            lint: emptyPassLint,
            workerError: err instanceof Error ? err.message : String(err),
            images: [],
            syncHeader,
          };
        }

        const tMat0 = performance.now();
        let fullMat: MaterializeGroupedPatchResult;
        try {
          fullMat = materializeGroupedPatch(cache.baseIr, patchArtifact, cache.lockResult, {
            baseSiteIdentity,
            survivalFilter: state.record.survivalFilter,
            snapshot: this.mcSnapshot,
            boundaryTruncated: opts.boundaryTruncated ?? false,
            maxExpandBlocks: state.record.maxExpandBlocks,
          });
        } catch (err) {
          const syncHeader = this.buildSyncHeader(state);
          return {
            ok: false,
            lint: emptyPassLint,
            workerError: err instanceof SiteIdentityMismatchError || err instanceof Error ? err.message : String(err),
            images: [],
            syncHeader,
          };
        }
        const materializeMs = Math.round((performance.now() - tMat0) * 10) / 10;

        const tAudit0 = performance.now();
        const blockLight = computeBlockLight3D(fullMat.ir, this.mcSnapshot);
        const skyLight = computeSkyColumnLight(fullMat.ir, this.mcSnapshot);
        const darkSpots = computeSpawnableDarkSpots(fullMat.ir, blockLight, skyLight, this.mcSnapshot);
        const rawAudit = auditSurvival(
          cache.baseIr,
          fullMat.ir,
          cache.baseSnapshot,
          fullMat.editedIndices,
          this.mcSnapshot,
          {
            baseOffset: fullMat.baseOffset,
            precomputedBlockLight: blockLight,
            bannedBlockIds: state.record.survivalFilter.bannedBlockIds,
          },
        );
        const effectiveAudit = mergeImpactIntoAuditReport(rawAudit, fullMat.impact);
        const intentGroups = groupedPatchToIntentGroups(patchArtifact);
        const bom = computeDeliveryBom(cache.baseIr, fullMat.ir, true, fullMat.baseOffset);
        const diff = computeCompactWriteDiff(cache.baseIr, fullMat.ir, intentGroups, {
          baseOffset: fullMat.baseOffset,
        });
        const auditMs = Math.round((performance.now() - tAudit0) * 10) / 10;

        const ab = cache.baseSnapshot.skeleton.activeBuiltBounds;
        const cb = diff.changedBounds;
        const builtCheckBox: Bounds3 = {
          min: {
            x: Math.min(ab.min.x, cb ? cb.min.x : ab.min.x) - 2,
            y: Math.min(ab.min.y, cb ? cb.min.y : ab.min.y) - 2,
            z: Math.min(ab.min.z, cb ? cb.min.z : ab.min.z) - 2,
          },
          max: {
            x: Math.max(ab.max.x, cb ? cb.max.x : ab.max.x) + 2,
            y: Math.max(ab.max.y, cb ? cb.max.y : ab.max.y) + 2,
            z: Math.max(ab.max.z, cb ? cb.max.z : ab.max.z) + 2,
          },
        };
        const builtDs = queryDarkSpots(darkSpots, {
          bbox: builtCheckBox,
          baseOffset: fullMat.baseOffset,
          limit: 1,
        });

        const cleanPass = fullMat.impact.allRequestedPromisesMet && effectiveAudit.offline_checks.passed;
        if (!cleanPass) {
          const rejectAuditPath = path.join(projectDir, "analysis", "last_rejected_patch_audit.json");
          await atomicWriteJson(rejectAuditPath, {
            producer: patchArtifact.producer,
            artifactId: patchArtifact.artifactId,
            impact: fullMat.impact,
            diff,
            bom,
            report: effectiveAudit,
          });
          const syncHeader = this.buildSyncHeader(state);
          const reasons =
            fullMat.impact.unverifiedReasons.length > 0
              ? fullMat.impact.unverifiedReasons.join("; ")
              : `Audit failed with ${effectiveAudit.offline_checks.new_regressions.length} new regression(s)`;
          const failResp = {
            ok: false,
            lint: emptyPassLint,
            workerError: `PATCH_VERIFICATION_FAILED: ${reasons}`,
            impact: fullMat.impact,
            diff,
            auditSummary: {
              passed: false,
              newRegressions: effectiveAudit.offline_checks.new_regressions.slice(0, 20),
              inheritedWarningsCount: effectiveAudit.offline_checks.inherited_warnings.length,
              advisories: effectiveAudit.offline_checks.advisories.slice(0, 12),
              darkSpotsEnclosed: darkSpots.enclosedCount,
              darkSpotsNightOnly: darkSpots.nightOnlyCount,
              darkSpotsTotal: darkSpots.count,
              builtAreaDarkSpots: {
                enclosed: builtDs.enclosedMatched,
                nightOnly: builtDs.nightOnlyMatched,
                total: builtDs.totalMatched,
              },
              inheritedUndergroundDarkSpots: Math.max(0, darkSpots.enclosedCount - builtDs.enclosedMatched),
              auditFullJsonPath: rejectAuditPath,
            },
            bomSummary: {
              recycleSavingsCount: bom.recycleSavingsCount,
              netPlaceTop: bom.netPlace.slice(0, 12),
              toolConvertCount: bom.inPlaceToolConvert.reduce((s, e) => s + e.count, 0),
              demolishCount: bom.demolish.reduce((s, e) => s + e.count, 0),
            },
            images: [],
            syncHeader,
          };
          if (opts.opId) ring.set(opts.opId, failResp);
          return failResp;
        }

        // Clean verified patch / candidate commit!
        const nextIterNum =
          state.iterations.length > 0 ? Math.max(...state.iterations.map((i) => i.iteration)) + 1 : 1;
        const iterDirRel = `iterations/iter_${String(nextIterNum).padStart(4, "0")}`;
        const iterDirAbs = path.join(projectDir, iterDirRel);
        fs.mkdirSync(iterDirAbs, { recursive: true });
        const patchRelPath = `${iterDirRel}/patch.json`;
        const patchFullPath = path.join(projectDir, patchRelPath);
        await atomicWriteJson(patchFullPath, patchArtifact);
        const patchSha256 = crypto.createHash("sha256").update(fs.readFileSync(patchFullPath)).digest("hex");

        cache.activeReplayError = undefined;
        cache.activePatchArtifact = patchArtifact;
        cache.activeImpact = fullMat.impact;
        cache.activeGroups = intentGroups;
        cache.activeFullMat = fullMat;
        const tempHiddenSet = getTemporarilyHiddenGroupSet(state);
        const rejectedSet = getRejectedGroupSet(state);
        const preservedDisabled = computeEffectiveDisabledGroupIds(tempHiddenSet, rejectedSet);
        const nextTempHidden = [...tempHiddenSet].sort();
        const nextRejected = [...rejectedSet].sort();
        const nextStateDraft: PersistedProjectState = {
          ...state,
          activeIteration: nextIterNum,
          disabledGroupIds: preservedDisabled,
          temporarilyHiddenGroupIds: nextTempHidden,
          rejectedGroupIds: nextRejected,
        };
        this.recomputeActiveDerivedState(nextStateDraft, cache);
        cache.activeIterationLoaded = nextIterNum;
        cache.disabledKey = preservedDisabled.join(",");

        const finalAudit = cache.activeAudit!;
        const finalDarkSpots = cache.activeDarkSpots!;
        const finalBom = cache.activeBom!;
        const finalDiff = cache.activeDiff!;
        const finalImpact = cache.activeImpact ?? fullMat.impact;

        const auditRelPath = `${iterDirRel}/audit_full.json`;
        const auditFullPath = path.join(projectDir, auditRelPath);
        await atomicWriteJson(auditFullPath, {
          iteration: nextIterNum,
          producer: patchArtifact.producer,
          artifactId: patchArtifact.artifactId,
          impact: finalImpact,
          diff: finalDiff,
          darkSpots: {
            total: finalDarkSpots.count,
            enclosedCount: finalDarkSpots.enclosedCount,
            nightOnlyCount: finalDarkSpots.nightOnlyCount,
          },
          bom: finalBom,
          report: finalAudit,
        });

        let images: SavedImageArtifact[] = [];
        let vanillaAssetsMissing = !this.getVanillaAssetsStatus(state.record.versionId).cached;
        let is2dFallback = false;
        let fallbackNotice: string | undefined;
        let renderError: string | undefined;
        let renderMs = 0;

        if (!opts.skipRender) {
          const tRender0 = performance.now();
          const rendered = await this.renderOverviewSafe(nextStateDraft, cache, {
            layout: opts.layout ?? "grid",
            target: "current",
            nightPanel4: opts.nightPanel4 ?? false,
            forceCpuFallback: opts.forceCpuFallback,
            subDirRel: `${iterDirRel}/render`,
            prefix: `iter${nextIterNum}`,
          });
          renderMs = Math.round((performance.now() - tRender0) * 10) / 10;
          images = rendered.images;
          vanillaAssetsMissing = rendered.vanillaAssetsMissing;
          is2dFallback = rendered.is2dFallback;
          fallbackNotice = rendered.fallbackNotice;
          renderError = rendered.renderError;
        }
        const totalMs = Math.round((performance.now() - tTotal0) * 10) / 10;

        const iterRec: IterationRecord = {
          iteration: nextIterNum,
          createdAtIso: new Date().toISOString(),
          client: opts.actor,
          summary:
            opts.summary?.trim() ||
            `Patch iter #${nextIterNum} (${patchArtifact.producer}, ${finalDiff.totalChangedVoxels} changed voxels)`,
          seed: opts.seed ?? 42,
          scriptRelPath: "",
          patchRelPath,
          patchSha256,
          producer: patchArtifact.producer,
          auditRelPath,
          renderRelPaths: images.map((im) => im.relPath),
          groupIds: intentGroups.map((g) => g.groupId),
          totalChangedVoxels: finalDiff.totalChangedVoxels,
          changedBounds: finalDiff.changedBounds,
          blockedOpsCount: fullMat.blockedOpsCount,
          auditPassed: finalAudit.offline_checks.passed,
          newRegressionsCount: finalAudit.offline_checks.new_regressions.length,
          inheritedWarningsCount: finalAudit.offline_checks.inherited_warnings.length,
          advisoriesCount: finalAudit.offline_checks.advisories.length,
          darkSpotsEnclosed: finalDarkSpots.enclosedCount,
          darkSpotsTotal: finalDarkSpots.count,
          recycleSavingsCount: finalBom.recycleSavingsCount,
          impactSummary: {
            requestedOpCount: finalImpact.requestedOpCount,
            appliedDirectCount: finalImpact.appliedDirectCount,
            explicitNetChangedCount: finalImpact.explicitNetChangedCount,
            indirectNetChangedCount: finalImpact.indirectNetChangedCount,
            derivedIndirectCount: finalImpact.derivedIndirectCount,
            pausedRiskBranchesCount: finalImpact.pausedRiskBranches.length,
            allRequestedPromisesMet: finalImpact.allRequestedPromisesMet,
          },
          timingMs: {
            lintMs: 0,
            scriptMs: 0,
            materializeMs,
            auditMs,
            renderMs,
            totalMs,
          },
        };

        const nextState = this.appendRevision(
          state,
          opts.actor,
          `Applied patch iter #${nextIterNum}: ${iterRec.summary} (${finalDiff.totalChangedVoxels} voxels, audit=${iterRec.auditPassed ? "PASS" : `FAIL(${iterRec.newRegressionsCount})`})`,
          ["activeIteration", "iterations"],
          {},
          {
            activeIteration: nextIterNum,
            disabledGroupIds: preservedDisabled,
            temporarilyHiddenGroupIds: nextTempHidden,
            rejectedGroupIds: nextRejected,
            iterations: [...state.iterations, iterRec],
          },
        );
        await this.writePersistedState(nextState);
        const syncHeader = this.buildSyncHeader(nextState);
        this.events.emit(
          "iteration.applied",
          { projectId: opts.projectId, revision: nextState.record.revision, iteration: iterRec },
          opts.projectId,
        );

        const finalBuiltDs = queryDarkSpots(finalDarkSpots, {
          bbox: builtCheckBox,
          baseOffset: cache.activeMat!.baseOffset,
          limit: 1,
        });
        const response = {
          ok: finalAudit.offline_checks.passed && finalImpact.allRequestedPromisesMet,
          iteration: iterRec,
          lint: emptyPassLint,
          impact: finalImpact,
          diff: finalDiff,
          auditSummary: {
            passed: finalAudit.offline_checks.passed,
            newRegressions: finalAudit.offline_checks.new_regressions.slice(0, 20),
            inheritedWarningsCount: finalAudit.offline_checks.inherited_warnings.length,
            advisories: finalAudit.offline_checks.advisories.slice(0, 12),
            darkSpotsEnclosed: finalDarkSpots.enclosedCount,
            darkSpotsNightOnly: finalDarkSpots.nightOnlyCount,
            darkSpotsTotal: finalDarkSpots.count,
            builtAreaDarkSpots: {
              enclosed: finalBuiltDs.enclosedMatched,
              nightOnly: finalBuiltDs.nightOnlyMatched,
              total: finalBuiltDs.totalMatched,
            },
            inheritedUndergroundDarkSpots: Math.max(0, finalDarkSpots.enclosedCount - finalBuiltDs.enclosedMatched),
            auditFullJsonPath: auditFullPath,
          },
          bomSummary: {
            recycleSavingsCount: finalBom.recycleSavingsCount,
            netPlaceTop: finalBom.netPlace.slice(0, 12),
            toolConvertCount: finalBom.inPlaceToolConvert.reduce((s, e) => s + e.count, 0),
            demolishCount: finalBom.demolish.reduce((s, e) => s + e.count, 0),
          },
          images,
          vanillaAssetsMissing,
          is2dFallback,
          ...(fallbackNotice ? { fallbackNotice } : {}),
          ...(renderError ? { renderError } : {}),
          syncHeader,
        };
        if (opts.opId) ring.set(opts.opId, response);
        return response;
      }

      // --- Standard Script Execution Path (100% backwards-compatible + persists verified GroupedPatchArtifact!) ---
      let source: string;
      if (opts.scriptPath) {
        const resolvedPath = this.resolveInputFilePath(state, opts.scriptPath, "scriptPath");
        source = fs.readFileSync(resolvedPath, "utf8");
      } else {
        source = opts.scriptSource!;
      }

      let previousSource: string | undefined;
      if (state.activeIteration !== null) {
        const prevRec = state.iterations.find((it) => it.iteration === state.activeIteration);
        if (prevRec && prevRec.scriptRelPath) {
          const prevPath = assertPathInside(projectDir, path.join(projectDir, prevRec.scriptRelPath));
          if (fs.existsSync(prevPath)) previousSource = fs.readFileSync(prevPath, "utf8");
        }
      }

      const tLint0 = performance.now();
      const lint = lintRenovationScript(source, { previousSource });
      const lintMs = Math.round((performance.now() - tLint0) * 10) / 10;
      if (!lint.ok) {
        const syncHeader = this.buildSyncHeader(state);
        return {
          ok: false,
          lint,
          workerError: `Static script linter rejected script (${lint.errors.length} error(s)). Fix lint issues before running.`,
          images: [],
          syncHeader,
        };
      }

      const nextIterNum =
        state.iterations.length > 0 ? Math.max(...state.iterations.map((i) => i.iteration)) + 1 : 1;
      const iterDirRel = `iterations/iter_${String(nextIterNum).padStart(4, "0")}`;
      const iterDirAbs = path.join(projectDir, iterDirRel);
      fs.mkdirSync(iterDirAbs, { recursive: true });
      const savedScriptRel = `${iterDirRel}/script.mjs`;
      const savedScriptAbs = path.join(projectDir, savedScriptRel);
      await atomicWriteText(savedScriptAbs, source);
      const scriptSha256 = crypto.createHash("sha256").update(fs.readFileSync(savedScriptAbs)).digest("hex");

      const seed = opts.seed ?? 42;
      const workerRes = await runScriptInWorker({
        cachePath: cache.workerCachePath,
        scriptPath: savedScriptAbs,
        seed,
        maxExpandBlocks: state.record.maxExpandBlocks,
        timeoutMs: opts.timeoutMs,
      });

      if (!workerRes.ok) {
        // Keep failed directory cleaned so failed scripts don't pollute iteration numbers
        fs.rmSync(iterDirAbs, { recursive: true, force: true });
        const syncHeader = this.buildSyncHeader(state);
        return {
          ok: false,
          lint,
          workerError: workerRes.error ?? "Unknown worker error",
          expandWarnings: workerRes.expandWarnings,
          logs: workerRes.logs,
          images: [],
          syncHeader,
        };
      }

      // Convert script output to deterministic GroupedPatchArtifact and persist alongside script.mjs
      const patchArtifact = convertScriptResultToGroupedPatch({
        projectId: opts.projectId,
        expectedRevision: opts.expectedRevision,
        baseIr: cache.baseIr,
        baseSiteIdentity,
        groups: workerRes.groups,
        producer: "script_apply",
        opId: opts.opId,
      });
      const patchRelPath = `${iterDirRel}/patch.json`;
      const patchFullPath = path.join(projectDir, patchRelPath);
      await atomicWriteJson(patchFullPath, patchArtifact);
      const patchSha256 = crypto.createHash("sha256").update(fs.readFileSync(patchFullPath)).digest("hex");

      const tMat0 = performance.now();
      const fullMat = materializeGroupedPatch(cache.baseIr, patchArtifact, cache.lockResult, {
        baseSiteIdentity,
        snapshot: this.mcSnapshot,
        boundaryTruncated: opts.boundaryTruncated ?? false,
        maxExpandBlocks: state.record.maxExpandBlocks,
        preSkippedCount: workerRes.blockedOpsCount,
      });
      const materializeMs = Math.round((performance.now() - tMat0) * 10) / 10;

      const tAudit0 = performance.now();
      cache.activeReplayError = undefined;
      cache.activePatchArtifact = patchArtifact;
      cache.activeImpact = fullMat.impact;
      cache.activeGroups = workerRes.groups;
      cache.activeFullMat = fullMat;
      // Preserve BOTH temporarilyHiddenGroupIds and permanently rejectedGroupIds separately; disabledGroupIds = union.
      const tempHiddenSet = getTemporarilyHiddenGroupSet(state);
      const rejectedSet = getRejectedGroupSet(state);
      const preservedDisabled = computeEffectiveDisabledGroupIds(tempHiddenSet, rejectedSet);
      const nextTempHidden = [...tempHiddenSet].sort();
      const nextRejected = [...rejectedSet].sort();
      const nextStateDraft: PersistedProjectState = {
        ...state,
        activeIteration: nextIterNum,
        disabledGroupIds: preservedDisabled,
        temporarilyHiddenGroupIds: nextTempHidden,
        rejectedGroupIds: nextRejected,
      };
      this.recomputeActiveDerivedState(nextStateDraft, cache);
      cache.activeIterationLoaded = nextIterNum;
      cache.disabledKey = preservedDisabled.join(",");
      const auditMs = Math.round((performance.now() - tAudit0) * 10) / 10;

      const audit = cache.activeAudit!;
      const darkSpots = cache.activeDarkSpots!;
      const bom = cache.activeBom!;
      const diff = cache.activeDiff!;
      const activeImpact = cache.activeImpact ?? fullMat.impact;

      const auditRelPath = `${iterDirRel}/audit_full.json`;
      const auditFullPath = path.join(projectDir, auditRelPath);
      await atomicWriteJson(auditFullPath, {
        iteration: nextIterNum,
        seed,
        lint,
        impact: activeImpact,
        diff,
        darkSpots: {
          total: darkSpots.count,
          enclosedCount: darkSpots.enclosedCount,
          nightOnlyCount: darkSpots.nightOnlyCount,
        },
        bom,
        report: audit,
      });

      // Render is strictly decoupled from iteration commit: never lose a valid iteration on render crash!
      let images: SavedImageArtifact[] = [];
      let vanillaAssetsMissing = !this.getVanillaAssetsStatus(state.record.versionId).cached;
      let is2dFallback = false;
      let fallbackNotice: string | undefined;
      let renderError: string | undefined;
      let renderMs = 0;

      if (!opts.skipRender) {
        const tRender0 = performance.now();
        const rendered = await this.renderOverviewSafe(nextStateDraft, cache, {
          layout: opts.layout ?? "grid",
          target: "current",
          nightPanel4: opts.nightPanel4 ?? false,
          forceCpuFallback: opts.forceCpuFallback,
          subDirRel: `${iterDirRel}/render`,
          prefix: `iter${nextIterNum}`,
        });
        renderMs = Math.round((performance.now() - tRender0) * 10) / 10;
        images = rendered.images;
        vanillaAssetsMissing = rendered.vanillaAssetsMissing;
        is2dFallback = rendered.is2dFallback;
        fallbackNotice = rendered.fallbackNotice;
        renderError = rendered.renderError;
      }
      const totalMs = Math.round((performance.now() - tTotal0) * 10) / 10;

      const iterRec: IterationRecord = {
        iteration: nextIterNum,
        createdAtIso: new Date().toISOString(),
        client: opts.actor,
        summary: opts.summary?.trim() || `Iteration ${nextIterNum} (${diff.totalChangedVoxels} changed voxels)`,
        seed,
        scriptRelPath: savedScriptRel,
        scriptSha256,
        patchRelPath,
        patchSha256,
        producer: "script_apply",
        auditRelPath,
        renderRelPaths: images.map((im) => im.relPath),
        groupIds: workerRes.groups.map((g) => g.groupId),
        totalChangedVoxels: diff.totalChangedVoxels,
        changedBounds: diff.changedBounds,
        blockedOpsCount: workerRes.blockedOpsCount + fullMat.blockedOpsCount,
        auditPassed: audit.offline_checks.passed,
        newRegressionsCount: audit.offline_checks.new_regressions.length,
        inheritedWarningsCount: audit.offline_checks.inherited_warnings.length,
        advisoriesCount: audit.offline_checks.advisories.length,
        darkSpotsEnclosed: darkSpots.enclosedCount,
        darkSpotsTotal: darkSpots.count,
        recycleSavingsCount: bom.recycleSavingsCount,
        impactSummary: {
          requestedOpCount: activeImpact.requestedOpCount,
          appliedDirectCount: activeImpact.appliedDirectCount,
          explicitNetChangedCount: activeImpact.explicitNetChangedCount,
          indirectNetChangedCount: activeImpact.indirectNetChangedCount,
          derivedIndirectCount: activeImpact.derivedIndirectCount,
          pausedRiskBranchesCount: activeImpact.pausedRiskBranches.length,
          allRequestedPromisesMet: activeImpact.allRequestedPromisesMet,
        },
        timingMs: {
          lintMs,
          scriptMs: workerRes.scriptMs,
          materializeMs,
          auditMs,
          renderMs,
          totalMs,
        },
      };

      const nextState = this.appendRevision(
        state,
        opts.actor,
        `Applied iter #${nextIterNum}: ${iterRec.summary} (${diff.totalChangedVoxels} voxels, audit=${iterRec.auditPassed ? "PASS" : `FAIL(${iterRec.newRegressionsCount})`})`,
        ["activeIteration", "iterations"],
        {},
        {
          activeIteration: nextIterNum,
          disabledGroupIds: preservedDisabled,
          temporarilyHiddenGroupIds: nextTempHidden,
          rejectedGroupIds: nextRejected,
          iterations: [...state.iterations, iterRec],
        },
      );
      await this.writePersistedState(nextState);

      const syncHeader = this.buildSyncHeader(nextState);
      this.events.emit(
        "iteration.applied",
        {
          projectId: opts.projectId,
          revision: nextState.record.revision,
          iteration: iterRec,
        },
        opts.projectId,
      );

      const ab = cache.baseSnapshot.skeleton.activeBuiltBounds;
      const cb = diff.changedBounds;
      const builtCheckBox: Bounds3 = {
        min: {
          x: Math.min(ab.min.x, cb ? cb.min.x : ab.min.x) - 2,
          y: Math.min(ab.min.y, cb ? cb.min.y : ab.min.y) - 2,
          z: Math.min(ab.min.z, cb ? cb.min.z : ab.min.z) - 2,
        },
        max: {
          x: Math.max(ab.max.x, cb ? cb.max.x : ab.max.x) + 2,
          y: Math.max(ab.max.y, cb ? cb.max.y : ab.max.y) + 2,
          z: Math.max(ab.max.z, cb ? cb.max.z : ab.max.z) + 2,
        },
      };
      const builtDs = queryDarkSpots(darkSpots, {
        bbox: builtCheckBox,
        baseOffset: cache.activeMat!.baseOffset,
        limit: 1,
      });

      const response = {
        ok: activeImpact.pausedRiskBranches.length === 0,
        iteration: iterRec,
        lint,
        impact: activeImpact,
        diff,
        auditSummary: {
          passed: audit.offline_checks.passed,
          newRegressions: audit.offline_checks.new_regressions.slice(0, 20),
          inheritedWarningsCount: audit.offline_checks.inherited_warnings.length,
          advisories: audit.offline_checks.advisories.slice(0, 12),
          darkSpotsEnclosed: darkSpots.enclosedCount,
          darkSpotsNightOnly: darkSpots.nightOnlyCount,
          darkSpotsTotal: darkSpots.count,
          builtAreaDarkSpots: {
            enclosed: builtDs.enclosedMatched,
            nightOnly: builtDs.nightOnlyMatched,
            total: builtDs.totalMatched,
          },
          inheritedUndergroundDarkSpots: Math.max(0, darkSpots.enclosedCount - builtDs.enclosedMatched),
          auditFullJsonPath: auditFullPath,
        },
        bomSummary: {
          recycleSavingsCount: bom.recycleSavingsCount,
          netPlaceTop: bom.netPlace.slice(0, 12),
          toolConvertCount: bom.inPlaceToolConvert.reduce((s, e) => s + e.count, 0),
          demolishCount: bom.demolish.reduce((s, e) => s + e.count, 0),
        },
        ...(workerRes.lastLightDiag &&
        (workerRes.lastLightDiag.placed > 0 ||
          workerRes.lastLightDiag.darkSpotsFound > 0 ||
          Object.keys(workerRes.lastLightDiag.skippedReasons).length > 0)
          ? { lightDiag: workerRes.lastLightDiag }
          : {}),
        expandWarnings: workerRes.expandWarnings,
        logs: workerRes.logs,
        images,
        vanillaAssetsMissing,
        is2dFallback,
        ...(fallbackNotice ? { fallbackNotice } : {}),
        ...(renderError ? { renderError } : {}),
        syncHeader,
      };
      if (opts.opId) ring.set(opts.opId, response);
      return response;
    });
  }

  async getScriptHistory(opts: {
    readonly projectId: ProjectId;
    readonly action: "list" | "get" | "rollback";
    readonly iteration?: number;
    readonly expectedRevision?: number;
    readonly opId?: string;
    readonly actor?: string;
  }): Promise<Record<string, unknown>> {
    if (opts.action === "list") {
      const state = this.readPersistedState(opts.projectId);
      const syncHeader = this.buildSyncHeader(state);
      return {
        syncHeader,
        activeIteration: state.activeIteration,
        iterations: state.iterations,
      };
    }

    if (opts.action === "get") {
      const state = this.readPersistedState(opts.projectId);
      const targetNum = opts.iteration ?? state.activeIteration;
      if (targetNum === null || targetNum === undefined) {
        throw new Error("No active iteration to inspect");
      }
      const iter = state.iterations.find((i) => i.iteration === targetNum);
      if (!iter) throw new Error(`Iteration #${targetNum} not found`);
      const projectDir = getProjectDir(this.homeDir, opts.projectId);
      const scriptAbs = iter.scriptRelPath
        ? assertPathInside(projectDir, path.join(projectDir, iter.scriptRelPath))
        : "";
      const patchAbs = iter.patchRelPath
        ? assertPathInside(projectDir, path.join(projectDir, iter.patchRelPath))
        : undefined;
      const auditAbs = assertPathInside(projectDir, path.join(projectDir, iter.auditRelPath));
      const syncHeader = this.buildSyncHeader(state);
      return {
        syncHeader,
        iteration: iter,
        scriptPath: scriptAbs,
        ...(patchAbs ? { patchPath: patchAbs } : {}),
        auditFullJsonPath: auditAbs,
        scriptSource: scriptAbs && fs.existsSync(scriptAbs) ? fs.readFileSync(scriptAbs, "utf8") : "",
      };
    }

    // action === "rollback"
    return await this.mutex.runExclusive(opts.projectId, async () => {
      const ring = this.getIdempotencyRing(opts.projectId);
      if (opts.opId && ring.has(opts.opId)) {
        return { ...(ring.get(opts.opId) as Record<string, unknown>), replayedFromOpId: true };
      }
      const state = this.readPersistedState(opts.projectId);
      if (opts.expectedRevision === undefined) {
        throw new Error('script_history(action="rollback") requires `expectedRevision`');
      }
      this.checkExpectedRevision(state, opts.expectedRevision);

      let nextActive: number | null;
      if (opts.iteration === 0 || opts.iteration === undefined) {
        nextActive = null;
      } else {
        const exists = state.iterations.some((i) => i.iteration === opts.iteration);
        if (!exists) throw new Error(`Iteration #${opts.iteration} not found`);
        nextActive = opts.iteration;
      }

      const tempHiddenSet = getTemporarilyHiddenGroupSet(state);
      const rejectedSet = getRejectedGroupSet(state);
      const nextTempHidden = [...tempHiddenSet].sort();
      const nextRejected = [...rejectedSet].sort();
      const nextDisabled = computeEffectiveDisabledGroupIds(tempHiddenSet, rejectedSet);

      const nextState = this.appendRevision(
        state,
        opts.actor ?? "mcp:unknown",
        nextActive === null ? "Rolled back to unmodified base build" : `Rolled back active iteration to #${nextActive}`,
        ["activeIteration", "disabledGroupIds"],
        {},
        {
          activeIteration: nextActive,
          disabledGroupIds: nextDisabled,
          temporarilyHiddenGroupIds: nextTempHidden,
          rejectedGroupIds: nextRejected,
        },
      );
      await this.writePersistedState(nextState);
      await this.ensureProjectCache(nextState);
      const syncHeader = this.buildSyncHeader(nextState);
      this.events.emit(
        "project.updated",
        { projectId: opts.projectId, revision: nextState.record.revision, activeIteration: nextActive },
        opts.projectId,
      );
      const result = { syncHeader, rolledBackToIteration: nextActive };
      if (opts.opId) ring.set(opts.opId, result);
      return result;
    });
  }

  async manageGroups(opts: {
    readonly projectId: ProjectId;
    readonly action: "list" | "toggle" | "trial_revert" | "trial_revert_all";
    readonly groupId?: string;
    readonly enabled?: boolean;
    readonly enabledGroupIds?: readonly string[];
    readonly permanentReject?: boolean;
    readonly restoreRejected?: boolean;
    readonly decision?: GroupToggleState;
    readonly reason?: string;
    readonly expectedRevision?: number;
    readonly opId?: string;
    readonly actor?: string;
  }): Promise<Record<string, unknown>> {
    if (opts.action === "list") {
      const state = this.readPersistedState(opts.projectId);
      const cache = await this.ensureProjectCache(state);
      const syncHeader = this.buildSyncHeader(state);
      const tempHidden = getTemporarilyHiddenGroupSet(state);
      const rejected = getRejectedGroupSet(state);
      const disabledList = computeEffectiveDisabledGroupIds(tempHidden, rejected);
      const disabled = new Set(disabledList);
      const groups = (cache.activeGroups ?? []).map((g) => {
        const toggleState: GroupToggleState = rejected.has(g.groupId)
          ? "permanently_rejected"
          : tempHidden.has(g.groupId)
            ? "temporarily_hidden"
            : "enabled";
        return {
          groupId: g.groupId,
          order: g.order,
          opCount: g.ops.length,
          enabled: !disabled.has(g.groupId),
          state: toggleState,
        };
      });
      return {
        syncHeader,
        activeIteration: state.activeIteration,
        groups,
        disabledGroupIds: disabledList,
        temporarilyHiddenGroupIds: [...tempHidden].sort(),
        rejectedGroupIds: [...rejected].sort(),
      };
    }

    if (opts.action === "trial_revert_all") {
      const state = this.readPersistedState(opts.projectId);
      const cache = await this.ensureProjectCache(state);
      const syncHeader = this.buildSyncHeader(state);
      if (!cache.activeGroups || cache.activeGroups.length === 0) {
        throw new Error("No active renovation groups to trial-revert");
      }
      const disabledSet = new Set(state.disabledGroupIds);
      const enabledSet = new Set(cache.activeGroups.map((g) => g.groupId).filter((id) => !disabledSet.has(id)));
      const baseSiteIdentity = this.getBaseSiteIdentity(state, cache);
      const t0 = performance.now();
      const results: TrialRevertDetailedResult[] = cache.activeGroups
        .filter((g) => enabledSet.has(g.groupId))
        .map((g) =>
          cache.activePatchArtifact
            ? trialRevertGroupedPatch(
                cache.baseSnapshot,
                cache.baseIr,
                cache.activePatchArtifact,
                g.groupId,
                cache.lockResult,
                this.mcSnapshot,
                cache.activeMat,
                {
                  baseSiteIdentity,
                  currentlyEnabledGroupIds: enabledSet,
                  bannedBlockIds: state.record.survivalFilter.bannedBlockIds,
                },
              )
            : trialRevertGroup(
                cache.baseSnapshot,
                cache.baseIr,
                cache.activeGroups!,
                g.groupId,
                cache.lockResult,
                this.mcSnapshot,
                cache.activeMat,
                {
                  currentlyEnabledGroupIds: enabledSet,
                  bannedBlockIds: state.record.survivalFilter.bannedBlockIds,
                },
              ),
        );
      const allPassed = results.every(
        (r) =>
          r.newRegressions.length === 0 &&
          r.remainingPromisesMet !== false &&
          r.affectedDependentGroupIds.length === 0,
      );
      return {
        syncHeader,
        revision: state.record.revision,
        evaluatedFromEnabledGroupIds: [...enabledSet],
        allPassed,
        totalMs: Math.round((performance.now() - t0) * 10) / 10,
        results: results.map((r) => ({
          removedGroupId: r.removedGroupId,
          impactedRemainingVoxels: r.impactedRemainingVoxels,
          remainingPromisesMet: r.remainingPromisesMet,
          unmetRemainingOpsCount: r.unmetRemainingOpsCount,
          ...(r.unmetRemainingGroupIds.length > 0 ? { unmetRemainingGroupIds: r.unmetRemainingGroupIds } : {}),
          ...(r.affectedDependentGroupIds.length > 0 ? { affectedDependentGroupIds: r.affectedDependentGroupIds } : {}),
          newRegressionsCount: r.newRegressions.length,
          ...(r.newRegressions.length > 0 ? { newRegressions: r.newRegressions.slice(0, 6) } : {}),
        })),
      };
    }

    if (opts.action === "trial_revert") {
      if (!opts.groupId) throw new Error('manage_groups(action="trial_revert") requires `groupId`');
      const state = this.readPersistedState(opts.projectId);
      const cache = await this.ensureProjectCache(state);
      const syncHeader = this.buildSyncHeader(state);
      if (!cache.activeGroups || cache.activeGroups.length === 0) {
        throw new Error("No active renovation groups to trial-revert");
      }
      if (!cache.activeGroups.some((g) => g.groupId === opts.groupId)) {
        throw new Error(`Group not found: ${opts.groupId}`);
      }
      const disabledSet = new Set(state.disabledGroupIds);
      const enabledSet = new Set(cache.activeGroups.map((g) => g.groupId).filter((id) => !disabledSet.has(id)));
      const baseSiteIdentity = this.getBaseSiteIdentity(state, cache);
      const t0 = performance.now();
      const trial: TrialRevertDetailedResult = cache.activePatchArtifact
        ? trialRevertGroupedPatch(
            cache.baseSnapshot,
            cache.baseIr,
            cache.activePatchArtifact,
            opts.groupId,
            cache.lockResult,
            this.mcSnapshot,
            cache.activeMat,
            {
              baseSiteIdentity,
              currentlyEnabledGroupIds: enabledSet,
              bannedBlockIds: state.record.survivalFilter.bannedBlockIds,
            },
          )
        : trialRevertGroup(
            cache.baseSnapshot,
            cache.baseIr,
            cache.activeGroups,
            opts.groupId,
            cache.lockResult,
            this.mcSnapshot,
            cache.activeMat,
            {
              currentlyEnabledGroupIds: enabledSet,
              bannedBlockIds: state.record.survivalFilter.bannedBlockIds,
            },
          );
      return {
        syncHeader,
        revision: state.record.revision,
        trialMs: Math.round((performance.now() - t0) * 10) / 10,
        ...trial,
      };
    }

    // action === "toggle"
    return await this.mutex.runExclusive(opts.projectId, async () => {
      const ring = this.getIdempotencyRing(opts.projectId);
      if (opts.opId && ring.has(opts.opId)) {
        return { ...(ring.get(opts.opId) as Record<string, unknown>), replayedFromOpId: true };
      }
      const state = this.readPersistedState(opts.projectId);
      const actor = opts.actor ?? "mcp:unknown";
      const isPlayer = isPlayerAuthorityActor(actor);
      const wantsPermanentReject = opts.permanentReject === true || opts.decision === "permanently_rejected";
      const wantsRestoreRejected = opts.restoreRejected === true;

      if (!isPlayer && (wantsPermanentReject || wantsRestoreRejected)) {
        throw new Error(
          `FORBIDDEN_PLAYER_ONLY_SETTING: AI host (${actor}) cannot permanently reject or restore permanently rejected groups. Only the player (WebUI/CLI) can perform permanent group decisions.`,
        );
      }

      if (opts.expectedRevision === undefined) {
        throw new Error('manage_groups(action="toggle") requires `expectedRevision`');
      }
      this.checkExpectedRevision(state, opts.expectedRevision);
      const cache = await this.ensureProjectCache(state);
      const allGroupIds = (cache.activeGroups ?? []).map((g) => g.groupId);
      if (allGroupIds.length === 0) {
        throw new Error("No active renovation groups to toggle");
      }

      const tempHidden = getTemporarilyHiddenGroupSet(state);
      const rejected = getRejectedGroupSet(state);
      const nextDecisions = [...(state.groupDecisions ?? [])];
      const nowIso = new Date().toISOString();
      const decidedBy: "webui_player" | "cli_explicit" = actor === "webui" ? "webui_player" : "cli_explicit";

      if (opts.enabledGroupIds !== undefined) {
        const keep = new Set(opts.enabledGroupIds);
        if (!isPlayer) {
          const attemptedRestore = [...rejected].filter((id) => keep.has(id));
          if (attemptedRestore.length > 0) {
            throw new Error(
              `FORBIDDEN_PLAYER_ONLY_SETTING: AI host (${actor}) cannot restore permanently rejected group(s): ${attemptedRestore.join(", ")}. Only the player (WebUI/CLI) can restore rejected groups.`,
            );
          }
        }
        for (const id of allGroupIds) {
          if (keep.has(id)) {
            tempHidden.delete(id);
            if (wantsRestoreRejected && isPlayer && rejected.has(id)) {
              rejected.delete(id);
              nextDecisions.push({
                groupId: id,
                state: "enabled",
                decidedBy,
                decidedAtIso: nowIso,
                ...(opts.reason ? { reason: opts.reason } : {}),
              });
            }
          } else {
            if (wantsPermanentReject && isPlayer) {
              rejected.add(id);
              tempHidden.delete(id);
              nextDecisions.push({
                groupId: id,
                state: "permanently_rejected",
                decidedBy,
                decidedAtIso: nowIso,
                ...(opts.reason ? { reason: opts.reason } : {}),
              });
            } else if (!rejected.has(id)) {
              tempHidden.add(id);
            }
          }
        }
      } else if (opts.groupId) {
        const gid = opts.groupId;
        if (!allGroupIds.includes(gid)) {
          throw new Error(`Group not found: ${gid}`);
        }
        const curDisabled = tempHidden.has(gid) || rejected.has(gid);
        const targetDecision: GroupToggleState =
          opts.decision ??
          (wantsPermanentReject
            ? "permanently_rejected"
            : (opts.enabled ?? curDisabled)
              ? "enabled"
              : "temporarily_hidden");

        if (targetDecision === "permanently_rejected") {
          if (!isPlayer) {
            throw new Error(
              `FORBIDDEN_PLAYER_ONLY_SETTING: AI host (${actor}) cannot permanently reject group "${gid}".`,
            );
          }
          rejected.add(gid);
          tempHidden.delete(gid);
          nextDecisions.push({
            groupId: gid,
            state: "permanently_rejected",
            decidedBy,
            decidedAtIso: nowIso,
            ...(opts.reason ? { reason: opts.reason } : {}),
          });
        } else if (targetDecision === "enabled") {
          if (rejected.has(gid)) {
            if (!isPlayer) {
              throw new Error(
                `FORBIDDEN_PLAYER_ONLY_SETTING: AI host (${actor}) cannot restore permanently rejected group "${gid}". Only the player (WebUI/CLI) can restore rejected groups.`,
              );
            }
            if (wantsRestoreRejected) {
              rejected.delete(gid);
              tempHidden.delete(gid);
              nextDecisions.push({
                groupId: gid,
                state: "enabled",
                decidedBy,
                decidedAtIso: nowIso,
                ...(opts.reason ? { reason: opts.reason } : {}),
              });
            } else {
              // Regular preview toggle NEVER clears rejectedGroupIds!
              tempHidden.delete(gid);
            }
          } else {
            tempHidden.delete(gid);
          }
        } else {
          // "temporarily_hidden" or "deferred" -> temporary preview hide ONLY, NEVER touches rejectedGroupIds!
          if (!rejected.has(gid)) {
            tempHidden.add(gid);
          }
        }
      } else {
        throw new Error('manage_groups(action="toggle") requires `groupId` or `enabledGroupIds`');
      }

      const nextTempHidden = [...tempHidden].sort();
      const nextRejected = [...rejected].sort();
      const nextDisabled = computeEffectiveDisabledGroupIds(tempHidden, rejected);
      const nextDisabledSet = new Set(nextDisabled);
      const nextState = this.appendRevision(
        state,
        actor,
        `Toggled groups (disabled=${nextDisabled.length}/${allGroupIds.length}, tempHidden=${nextTempHidden.length}, rejected=${nextRejected.length})`,
        ["disabledGroupIds"],
        {},
        {
          disabledGroupIds: nextDisabled,
          temporarilyHiddenGroupIds: nextTempHidden,
          rejectedGroupIds: nextRejected,
          groupDecisions: nextDecisions,
        },
      );
      await this.writePersistedState(nextState);
      this.recomputeActiveDerivedState(nextState, cache);
      cache.disabledKey = nextDisabled.join(",");

      const syncHeader = this.buildSyncHeader(nextState);
      this.events.emit(
        "groups.updated",
        {
          projectId: opts.projectId,
          revision: nextState.record.revision,
          disabledGroupIds: nextDisabled,
          temporarilyHiddenGroupIds: nextTempHidden,
          rejectedGroupIds: nextRejected,
          auditPassed: cache.activeAudit?.offline_checks.passed ?? true,
        },
        opts.projectId,
      );
      const result = {
        syncHeader,
        enabledGroupIds: allGroupIds.filter((id) => !nextDisabledSet.has(id)),
        disabledGroupIds: nextDisabled,
        temporarilyHiddenGroupIds: nextTempHidden,
        rejectedGroupIds: nextRejected,
        auditPassed: cache.activeAudit?.offline_checks.passed ?? true,
        newRegressionsCount: cache.activeAudit?.offline_checks.new_regressions.length ?? 0,
        recycleSavingsCount: cache.activeBom?.recycleSavingsCount ?? 0,
      };
      if (opts.opId) ring.set(opts.opId, result);
      return result;
    });
  }

  async exportDelivery(opts: {
    readonly projectId: ProjectId;
    readonly outputPath?: string;
    readonly recycleFirst?: boolean;
    readonly expectedRevision: number;
    readonly allowDiagnosticDraft?: boolean;
  }): Promise<ExportDeliveryReceipt & { readonly syncHeader: StatelessSyncHeader }> {
    return await this.mutex.runExclusive(opts.projectId, async () => {
      if (typeof opts.expectedRevision !== "number" || !Number.isInteger(opts.expectedRevision) || opts.expectedRevision < 1) {
        throw new Error("EXPORT_REVISION_REQUIRED: exportDelivery requires an explicit integer `expectedRevision`.");
      }
      if (opts.allowDiagnosticDraft !== undefined && typeof opts.allowDiagnosticDraft !== "boolean") {
        throw new Error("EXPORT_INVALID_OPTION: `allowDiagnosticDraft` must be a strict boolean.");
      }
      const allowDiagnosticDraft = opts.allowDiagnosticDraft === true;
      const state = this.readPersistedState(opts.projectId);
      this.checkExpectedRevision(state, opts.expectedRevision);
      assertSupportedRenovationVersion(state.record.dataVersion, "export_delivery");
      const cache = await this.ensureProjectCache(state);
      const syncHeader = this.buildSyncHeader(state);

      if (state.activeIteration !== null) {
        if (cache.activeReplayError) {
          throw new Error(
            `EXPORT_REPLAY_FAILED: Active iteration #${state.activeIteration} failed to replay cleanly (${cache.activeReplayError}). Refusing to export stale base schematic as current delivery.`,
          );
        }
        if (!cache.activeMat || !cache.activeAudit) {
          throw new Error(
            `EXPORT_AUDIT_MISSING: Active iteration #${state.activeIteration} has no materialized audit report. Refusing to treat missing audit as passed.`,
          );
        }
      }

      const isBaseOriginal = state.activeIteration === null;
      const newRegressionsCount = isBaseOriginal ? 0 : cache.activeAudit!.offline_checks.new_regressions.length;
      const auditPassed = isBaseOriginal ? true : cache.activeAudit!.offline_checks.passed;
      const auditStatus: DeliveryAuditStatus = isBaseOriginal
        ? "base_unmodified"
        : auditPassed
          ? "passed"
          : "failed";

      if (!auditPassed && !allowDiagnosticDraft) {
        const topReasons = cache.activeAudit!.offline_checks.new_regressions
          .slice(0, 3)
          .map((r) => `${r.ruleId}@(${r.pos.x},${r.pos.y},${r.pos.z})`)
          .join("; ");
        throw new Error(
          `EXPORT_BLOCKED_AUDIT_FAILED: Current build has ${newRegressionsCount} failing audit regression(s) [${topReasons}]. Fix regressions or pass allowDiagnosticDraft=true to export an unverified diagnostic draft.`,
        );
      }

      const deliveryKind: DeliveryKind = isBaseOriginal
        ? "base_original"
        : auditPassed
          ? "verified_delivery"
          : "diagnostic_draft";

      const ir = cache.activeMat ? cache.activeMat.ir : cache.baseIr;
      const baseOffset = cache.activeMat ? cache.activeMat.baseOffset : { x: 0, y: 0, z: 0 };
      const disabled = new Set(state.disabledGroupIds);
      const activeGroupIds = (cache.activeGroups ?? []).map((g) => g.groupId).filter((id) => !disabled.has(id));
      const disabledGroupIds = (cache.activeGroups ?? []).map((g) => g.groupId).filter((id) => disabled.has(id));
      const recycleFirst = opts.recycleFirst ?? state.record.survivalFilter.recycleFirst ?? true;
      const bom = computeDeliveryBom(cache.baseIr, ir, recycleFirst, baseOffset);

      const projectDir = getProjectDir(this.homeDir, opts.projectId);
      const exportsDir = path.join(projectDir, "exports");
      fs.mkdirSync(exportsDir, { recursive: true });
      const stampMs = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23);
      const rand4 = crypto.randomBytes(2).toString("hex");
      const kindSuffix = deliveryKind === "diagnostic_draft" ? "_DRAFT" : "";
      const deliveryId = `${state.record.projectId}_r${state.record.revision}_${stampMs}_${rand4}${kindSuffix}`;
      const litematicPath = opts.outputPath ? path.resolve(opts.outputPath) : path.join(exportsDir, `${deliveryId}.litematic`);

      // Realpath-aware non-destructive guardrails (defeats Windows junctions, parent/sibling project overwrites, and browser-upload original overwrites!)
      const normReal = (p: string) => {
        const rp = resolveRealPathBestEffort(p);
        return process.platform === "win32" ? rp.toLowerCase() : rp;
      };
      const targetRealNorm = normReal(litematicPath);
      const projectsRootNorm = normReal(getProjectsRoot(this.homeDir));
      const exportsDirNorm = normReal(exportsDir);
      const isInsideDir = (child: string, dir: string) =>
        child === dir || child.startsWith(dir + path.sep);

      if (deliveryKind === "diagnostic_draft" && !isInsideDir(targetRealNorm, exportsDirNorm)) {
        throw new Error(
          "EXPORT_DIAGNOSTIC_PATH_ISOLATED: Unverified diagnostic drafts can only be written inside the project's isolated exports directory.",
        );
      }
      if (isInsideDir(targetRealNorm, projectsRootNorm) && !isInsideDir(targetRealNorm, exportsDirNorm)) {
        throw new Error(
          "EXPORT_PROTECTED_PATH: Refusing to write inside protected Renoblock project storage (own/parent/sibling project files).",
        );
      }
      if (state.record.source.mode === "embedded_schematic" && state.sourceDir) {
        const origSourcePath = path.join(state.sourceDir, state.record.source.originalFileName);
        if (targetRealNorm === normReal(origSourcePath)) {
          throw new Error(
            "EXPORT_PROTECTED_PATH: Refusing to overwrite the read-only original user schematic. Choose a new output path.",
          );
        }
      }
      if (/[\\/]\.minecraft[\\/]saves(?:[\\/]|$)/i.test(litematicPath) || /[\\/]\.minecraft[\\/]saves(?:[\\/]|$)/i.test(targetRealNorm)) {
        throw new Error("EXPORT_PROTECTED_PATH: Refusing to write directly inside read-only .minecraft/saves.");
      }
      // Strict new-file-only policy (S1/P1): NEVER silently overwrite an existing file (protects browser-uploaded or cloned-parent originals!).
      if (fs.existsSync(litematicPath)) {
        throw new Error(
          `EXPORT_FILE_EXISTS: Target output path already exists (${litematicPath}). Refusing to overwrite existing files; choose a new output filename.`,
        );
      }

      const bomJsonPath = path.join(exportsDir, `${deliveryId}_bom.json`);
      const bomMarkdownPath = path.join(exportsDir, `${deliveryId}_bom.md`);

      const litematicBytes = await writeLitematic(ir, {
        name: `${state.record.displayName} (Renoblock r${state.record.revision}${deliveryKind === "diagnostic_draft" ? " DRAFT" : ""})`,
        author: "Renoblock",
      });

      const receipt: ExportDeliveryReceipt & { readonly syncHeader: StatelessSyncHeader } = {
        syncHeader,
        deliveryId,
        projectId: opts.projectId,
        revision: state.record.revision,
        dataVersion: ir.dataVersion,
        versionId: ir.versionId,
        regionName: ir.originalFrame.regionName,
        sourceRegionCount: ir.originalFrame.sourceRegionCount ?? 1,
        deliveryKind,
        litematicPath,
        outputPath: litematicPath,
        byteLength: litematicBytes.byteLength,
        bomJsonPath,
        bomMarkdownPath,
        exportedSize: ir.size,
        baseOffset,
        activeGroupIds,
        enabledGroupIds: activeGroupIds,
        disabledGroupIds,
        bom,
        auditPassed,
        auditStatus,
        newRegressionsCount,
      };

      // Write primary .litematic FIRST so a write failure never leaves orphan BOM files behind.
      await atomicWriteBytes(litematicPath, litematicBytes);
      await Promise.all([
        atomicWriteJson(bomJsonPath, {
          deliveryId,
          projectId: opts.projectId,
          revision: state.record.revision,
          dataVersion: ir.dataVersion,
          regionName: ir.originalFrame.regionName,
          sourceRegionCount: receipt.sourceRegionCount,
          deliveryKind,
          auditStatus,
          auditPassed,
          activeGroupIds,
          disabledGroupIds,
          bom,
        }),
        atomicWriteText(
          bomMarkdownPath,
          formatBomMarkdown(state.record, bom, activeGroupIds, {
            regionName: receipt.regionName,
            sourceRegionCount: receipt.sourceRegionCount,
          }),
        ),
      ]);

      return receipt;
    });
  }

  /** Lightweight mesh / occupancy summary endpoint for Slice 3 WebUI integration. */
  async getProjectRenderMeta(projectId: ProjectId, target: "current" | "base" = "current"): Promise<{
    readonly size: Vec3;
    readonly baseOffset: Vec3;
    readonly solidMeshVertices: number;
    readonly darkSpotsTotal: number;
    readonly darkSpotsEnclosed: number;
    readonly vanillaAssetsMissing: boolean;
  }> {
    const state = this.readPersistedState(projectId);
    const cache = await this.ensureProjectCache(state);
    const useCurrent = target !== "base" && cache.activeMat !== undefined;
    const ir = useCurrent ? cache.activeMat!.ir : cache.baseIr;
    const baseOffset = useCurrent ? cache.activeMat!.baseOffset : { x: 0, y: 0, z: 0 };
    const { stack, vanillaAssetsMissing } = this.getResourceStack(
      this.resolveEffectivePackPaths(state),
      state.record.versionId,
    );
    const baseLights = useCurrent ? null : this.ensureBaseLightCache(cache);
    const scene = buildSceneMeshes(ir, stack, {
      mode: "textured",
      blockLight: useCurrent ? cache.activeBlockLight : baseLights!.blockLight,
      skyLight: useCurrent ? cache.activeSkyLight : baseLights!.skyLight,
    });
    return {
      size: ir.size,
      baseOffset,
      solidMeshVertices: scene.opaque.quadCount * 4,
      darkSpotsTotal: cache.activeDarkSpots?.count ?? 0,
      darkSpotsEnclosed: cache.activeDarkSpots?.enclosedCount ?? 0,
      vanillaAssetsMissing,
    };
  }

  /** Resolves a historical iteration read-only without mutating `cache.active*` (safe under concurrent MCP!). */
  private async resolveReadOnlyIterationPreview(
    state: PersistedProjectState,
    cache: LoadedProjectCache,
    iteration: number,
  ): Promise<HistoricalPreviewEntry> {
    if (!cache.previewIterCache) cache.previewIterCache = new Map();
    const disabledList = computeEffectiveDisabledGroupIds(
      getTemporarilyHiddenGroupSet(state),
      getRejectedGroupSet(state),
    );
    const rejectedSet = new Set(disabledList);
    const rejectedKey = disabledList.join(",");
    const existing = cache.previewIterCache.get(iteration);
    if (existing && existing.analysisKey === cache.analysisKey && existing.rejectedKey === rejectedKey) {
      return existing;
    }
    const iterRec = state.iterations.find((it) => it.iteration === iteration);
    if (!iterRec) {
      throw new Error(`Iteration #${iteration} not found`);
    }
    const projectDir = getProjectDir(this.homeDir, state.record.projectId);
    let mat: MaterializeResult;
    let groups: readonly IntentPatchGroup[];

    // Check script integrity digest if a script file was recorded (static hash check, ZERO execution!)
    if (iterRec.scriptRelPath && iterRec.scriptSha256) {
      const scriptFullPath = assertPathInside(projectDir, path.join(projectDir, iterRec.scriptRelPath));
      const actualSha = crypto.createHash("sha256").update(fs.readFileSync(scriptFullPath)).digest("hex");
      if (actualSha !== iterRec.scriptSha256) {
        throw new Error(`SCRIPT_INTEGRITY_MISMATCH: Historical iteration #${iteration} script was modified on disk.`);
      }
    }

    if (iterRec.patchRelPath) {
      // Materialize historical preview directly from persisted verified GroupedPatchArtifact without re-running worker!
      const patchFullPath = assertPathInside(projectDir, path.join(projectDir, iterRec.patchRelPath));
      if (!fs.existsSync(patchFullPath)) {
        throw new Error(`PATCH_INTEGRITY_MISMATCH: Historical iteration #${iteration} patch artifact is missing on disk.`);
      }
      const rawPatchBytes = fs.readFileSync(patchFullPath);
      if (iterRec.patchSha256) {
        const actualPatchSha = crypto.createHash("sha256").update(rawPatchBytes).digest("hex");
        if (actualPatchSha !== iterRec.patchSha256) {
          throw new Error(`PATCH_INTEGRITY_MISMATCH: Historical iteration #${iteration} patch artifact was modified on disk.`);
        }
      }
      const patchArtifact = JSON.parse(rawPatchBytes.toString("utf8")) as GroupedPatchArtifact;
      const baseSiteIdentity = this.getBaseSiteIdentity(state, cache);
      mat = materializeGroupedPatch(cache.baseIr, patchArtifact, cache.lockResult, {
        baseSiteIdentity,
        ...(rejectedSet.size > 0 ? { disabledGroupIds: rejectedSet } : {}),
        ...(patchArtifact.producer !== "script_apply" ? { survivalFilter: state.record.survivalFilter } : {}),
        snapshot: this.mcSnapshot,
        maxExpandBlocks: state.record.maxExpandBlocks,
      });
      groups = groupedPatchToIntentGroups(patchArtifact);
    } else {
      const scriptFullPath = assertPathInside(projectDir, path.join(projectDir, iterRec.scriptRelPath));
      const workerRes = await runScriptInWorker({
        cachePath: cache.workerCachePath,
        scriptPath: scriptFullPath,
        seed: iterRec.seed,
        maxExpandBlocks: state.record.maxExpandBlocks,
      });
      if (!workerRes.ok) {
        throw new Error(`Failed to materialize preview for iteration #${iteration}: ${workerRes.error ?? "worker failed"}`);
      }
      const enabledSet =
        rejectedSet.size > 0
          ? new Set(workerRes.groups.map((g) => g.groupId).filter((id) => !rejectedSet.has(id)))
          : undefined;
      mat = materialize(
        cache.baseSnapshot,
        cache.baseIr,
        workerRes.groups,
        enabledSet,
        cache.lockResult,
        this.mcSnapshot,
      );
      groups = workerRes.groups;
    }

    const blockLight = computeBlockLight3D(mat.ir, this.mcSnapshot);
    const skyLight = computeSkyColumnLight(mat.ir, this.mcSnapshot);
    const darkSpots = computeSpawnableDarkSpots(mat.ir, blockLight, skyLight, this.mcSnapshot);
    const entry: HistoricalPreviewEntry = {
      mat,
      blockLight,
      skyLight,
      darkSpots,
      groups,
      analysisKey: cache.analysisKey,
      rejectedKey,
    };
    if (cache.previewIterCache.size >= 3) {
      const oldest = cache.previewIterCache.keys().next().value;
      if (oldest !== undefined) cache.previewIterCache.delete(oldest);
    }
    cache.previewIterCache.set(iteration, entry);
    return entry;
  }

  /** Rich single-call project detail payload for WebUI tab switch (zero request waterfall). */
  async getProjectDetail(projectId: ProjectId): Promise<Record<string, unknown>> {
    const state = this.readPersistedState(projectId);
    const cache = await this.ensureProjectCache(state);
    const activePlan = this.getActivePlan(state);
    const syncHeader = this.buildSyncHeader(state, activePlan);
    const vanillaAssetsMissing = !this.getVanillaAssetsStatus(state.record.versionId).cached;

    const tempHiddenSet = getTemporarilyHiddenGroupSet(state);
    const rejectedSet = getRejectedGroupSet(state);
    const disabledSet = new Set(computeEffectiveDisabledGroupIds(tempHiddenSet, rejectedSet));
    const activeGroups = (cache.activeGroups ?? []).map((g) => {
      let minX = 1e9, minY = 1e9, minZ = 1e9;
      let maxX = -1e9, maxY = -1e9, maxZ = -1e9;
      for (const op of g.ops) {
        const { x, y, z } = op.pos;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
      }
      const bounds: Bounds3 | null =
        g.ops.length > 0 && minX <= maxX
          ? { min: { x: minX, y: minY, z: minZ }, max: { x: maxX, y: maxY, z: maxZ } }
          : null;
      const toggleState: GroupToggleState = rejectedSet.has(g.groupId)
        ? "permanently_rejected"
        : tempHiddenSet.has(g.groupId)
          ? "temporarily_hidden"
          : "enabled";
      return {
        groupId: g.groupId,
        order: g.order,
        opCount: g.ops.length,
        enabled: !disabledSet.has(g.groupId),
        state: toggleState,
        bounds,
      };
    });

    const baseLights = this.ensureBaseLightCache(cache);
    const baseDs = baseLights.darkSpots;
    const activeDs = cache.activeDarkSpots ?? baseDs;
    const baseOffset = cache.activeMat?.baseOffset ?? { x: 0, y: 0, z: 0 };

    const skel = cache.baseSnapshot.skeleton;
    const ab = skel.activeBuiltBounds;
    const cb = cache.activeDiff?.changedBounds ?? null;
    const builtCheckBox: Bounds3 = {
      min: {
        x: Math.min(ab.min.x, cb ? cb.min.x : ab.min.x) - 2,
        y: Math.min(ab.min.y, cb ? cb.min.y : ab.min.y) - 1,
        z: Math.min(ab.min.z, cb ? cb.min.z : ab.min.z) - 2,
      },
      max: {
        x: Math.max(ab.max.x, cb ? cb.max.x : ab.max.x) + 2,
        y: Math.max(ab.max.y, cb ? cb.max.y : ab.max.y) + 2,
        z: Math.max(ab.max.z, cb ? cb.max.z : ab.max.z) + 2,
      },
    };

    const builtEnclosed: Array<{ x: number; y: number; z: number; skyExposed: boolean; inBuiltArea: boolean }> = [];
    const builtNight: Array<{ x: number; y: number; z: number; skyExposed: boolean; inBuiltArea: boolean }> = [];
    const outsideSamples: Array<{ x: number; y: number; z: number; skyExposed: boolean; inBuiltArea: boolean }> = [];
    let builtEnclosedCount = 0;
    let builtNightCount = 0;
    let inheritedUndergroundCount = 0;
    for (let i = 0; i < activeDs.count; i++) {
      const bx = activeDs.coords[i * 3]! - baseOffset.x;
      const by = activeDs.coords[i * 3 + 1]! - baseOffset.y;
      const bz = activeDs.coords[i * 3 + 2]! - baseOffset.z;
      const skyExposed = activeDs.skyExposed[i]! === 1;
      const inBuiltArea =
        bx >= builtCheckBox.min.x && bx <= builtCheckBox.max.x &&
        by >= builtCheckBox.min.y && by <= builtCheckBox.max.y &&
        bz >= builtCheckBox.min.z && bz <= builtCheckBox.max.z;
      if (inBuiltArea) {
        if (skyExposed) {
          builtNightCount++;
          if (builtNight.length < 80) builtNight.push({ x: bx, y: by, z: bz, skyExposed, inBuiltArea });
        } else {
          builtEnclosedCount++;
          if (builtEnclosed.length < 100) builtEnclosed.push({ x: bx, y: by, z: bz, skyExposed, inBuiltArea });
        }
      } else {
        if (!skyExposed) inheritedUndergroundCount++;
        if (outsideSamples.length < 40) outsideSamples.push({ x: bx, y: by, z: bz, skyExposed, inBuiltArea });
      }
    }
    const samples = [...builtEnclosed, ...builtNight, ...outsideSamples].slice(0, 160);
    const darkCoords: Array<readonly [number, number, number]> = samples.slice(0, 60).map((s) => [s.x, s.y, s.z]);

    return {
      project: state,
      activePlan,
      syncHeader,
      vanillaAssetsMissing,
      globalPacks: this.listGlobalPacks(),
      aiBusy: this.getAiBusyState(projectId),
      aiSyncStatus: this.getAiSyncStatus(state),
      detail: {
        baseSize: cache.baseIr.size,
        currentSize: cache.activeMat?.ir.size ?? cache.baseIr.size,
        baseOffset,
        hasActiveIteration: state.activeIteration !== null && cache.activeMat !== undefined,
        ...(cache.activeReplayError ? { activeReplayError: cache.activeReplayError } : {}),
        stories: skel.stories ?? [],
        clusters: skel.clusters ?? [],
        boundaryContext: skel.boundaryContext,
        naturalRatio: skel.naturalRatio ?? 0,
        activeBuiltBounds: skel.activeBuiltBounds,
        recycleStock: skel.styleDna?.recycleStock ?? [],
        lockStats: cache.lockResult.stats,
        activeGroups,
        activeAudit: cache.activeAudit
          ? {
              passed: cache.activeAudit.offline_checks.passed,
              newRegressions: cache.activeAudit.offline_checks.new_regressions.slice(0, 60),
              inheritedWarnings: cache.activeAudit.offline_checks.inherited_warnings.slice(0, 40),
              advisories: cache.activeAudit.offline_checks.advisories.slice(0, 30),
            }
          : null,
        activeBom: cache.activeBom ?? null,
        activeBomFull: cache.activeBomFull ?? null,
        activeDiff: cache.activeDiff ?? null,
        darkSpotsSummary: {
          total: activeDs.count,
          enclosed: activeDs.enclosedCount,
          nightOnly: activeDs.nightOnlyCount,
          builtArea: {
            total: builtEnclosedCount + builtNightCount,
            enclosed: builtEnclosedCount,
            nightOnly: builtNightCount,
          },
          inheritedUnderground: inheritedUndergroundCount,
          coords: darkCoords,
          samples,
        },
        baseDarkSpotsSummary: {
          total: baseDs.count,
          enclosed: baseDs.enclosedCount,
          nightOnly: baseDs.nightOnlyCount,
        },
      },
    };
  }

  /**
   * Builds and caches a 4-byte-aligned `RBS3` binary WebGL2 scene + content-addressed atlas PNG.
   * - Supports `base`, `current`, and read-only historical `iter=<n>` previews.
   * - Always anchors `locksOverlay` to `baseIr` (`uOffset=[0,0,0]`) so expanded builds never misalign.
   * - Partitions `opaque`/`transparent` into unchanged vs changed indices for 0-VRAM Diff Overlay.
   */
  async getBinaryScene(
    projectId: ProjectId,
    opts?: {
      readonly target?: "base" | "current";
      readonly iter?: number;
      readonly mode?: "textured" | "manmade" | "clay";
      readonly hideFluids?: boolean;
    },
  ): Promise<{ readonly bytes: Uint8Array; readonly atlasKey: string }> {
    const state = this.readPersistedState(projectId);
    const cache = await this.ensureProjectCache(state);
    const mode = opts?.mode ?? "textured";
    const hideFluids = Boolean(opts?.hideFluids);

    let effectiveTarget: "base" | "current" = opts?.target === "base" ? "base" : "current";
    let requestedIter: number | null = null;
    let isHistoricalPreview = false;

    if (opts?.iter !== undefined) {
      if (opts.iter === 0) {
        effectiveTarget = "base";
        requestedIter = null;
      } else if (opts.iter === state.activeIteration) {
        effectiveTarget = "current";
        requestedIter = state.activeIteration;
      } else {
        effectiveTarget = "current";
        requestedIter = opts.iter;
        isHistoricalPreview = true;
      }
    } else if (effectiveTarget === "current") {
      if (state.activeIteration === null || !cache.activeMat) {
        effectiveTarget = "base";
        requestedIter = null;
      } else {
        requestedIter = state.activeIteration;
      }
    }

    const { stack, vanillaAssetsMissing, packStamp } = this.getResourceStack(
      this.resolveEffectivePackPaths(state),
      state.record.versionId,
    );
    const disabledPart = isHistoricalPreview || effectiveTarget === "base" ? "" : cache.disabledKey;
    const sceneCacheKey = `${projectId}|${effectiveTarget}|${requestedIter ?? 0}|${disabledPart}|${mode}|${hideFluids ? 1 : 0}|${cache.analysisKey}|${packStamp}`;
    const cached = this.binarySceneCache.get(sceneCacheKey);
    if (cached && this.atlasPngCache.has(cached.atlasKey)) {
      return cached;
    }

    let ir: CanonicalVoxelIR;
    let baseOffset: Vec3;
    let blockLight: Uint8Array | undefined;
    let skyLight: Uint8Array | undefined;
    let darkSpots: SpawnableDarkSpotSet | undefined;

    if (effectiveTarget === "base") {
      ir = cache.baseIr;
      baseOffset = { x: 0, y: 0, z: 0 };
      const baseLights = this.ensureBaseLightCache(cache);
      blockLight = baseLights.blockLight;
      skyLight = baseLights.skyLight;
      darkSpots = baseLights.darkSpots;
    } else if (isHistoricalPreview && requestedIter !== null) {
      const prev = await this.resolveReadOnlyIterationPreview(state, cache, requestedIter);
      ir = prev.mat.ir;
      baseOffset = prev.mat.baseOffset;
      blockLight = prev.blockLight;
      skyLight = prev.skyLight;
      darkSpots = prev.darkSpots;
    } else {
      ir = cache.activeMat!.ir;
      baseOffset = cache.activeMat!.baseOffset;
      blockLight = cache.activeBlockLight;
      skyLight = cache.activeSkyLight;
      darkSpots = cache.activeDarkSpots;
    }

    let changedMask: Uint8Array | undefined;
    let diffChangedBlocks = 0;
    let diffRemovedBlocks = 0;
    if (effectiveTarget === "current") {
      const diffRes = computeChangedVoxelMask(cache.baseIr, ir, baseOffset);
      changedMask = diffRes.changedMask;
      diffChangedBlocks = diffRes.changedCount;
      diffRemovedBlocks = diffRes.removedCount;
    }

    const scene = buildSceneMeshes(ir, stack, {
      mode: mode === "clay" ? "semantic_clay" : "textured",
      stripNatural: mode === "manmade",
      ...(hideFluids ? { hideFluids: true } : {}),
      ...(changedMask ? { changedMask } : {}),
      blockLight,
      skyLight,
      darkSpots,
      showEntityOverlays: true,
      detachOverlays: true,
    });

    // Locks overlay ALWAYS built in baseIr coordinates (uOffset = [0,0,0]) so negative expansion never misaligns!
    const locksOverlay = buildLocksOverlayMesh(cache.baseIr, cache.lockResult.permissionMask, scene.whiteUv);
    const diffRemovedOverlay =
      effectiveTarget === "current" && diffRemovedBlocks > 0
        ? buildRemovedDiffOverlayMesh(cache.baseIr, ir, baseOffset, scene.whiteUv)
        : undefined;

    const atlasKey = crypto.createHash("sha256").update(scene.atlasPng).digest("hex").slice(0, 16);
    if (!this.atlasPngCache.has(atlasKey)) {
      if (this.atlasPngCache.size >= 24) {
        const oldest = this.atlasPngCache.keys().next().value;
        if (oldest !== undefined) this.atlasPngCache.delete(oldest);
      }
      this.atlasPngCache.set(atlasKey, scene.atlasPng);
    }

    const bytes = encodeBinaryScene({
      target: effectiveTarget,
      iteration: requestedIter,
      isHistoricalPreview,
      mode,
      hideFluids,
      vanillaAssetsMissing,
      atlasKey,
      atlasWidth: scene.atlasWidth,
      atlasHeight: scene.atlasHeight,
      whiteUv: scene.whiteUv,
      size: ir.size,
      baseSize: cache.baseIr.size,
      baseOffset,
      boundsMin: scene.boundsMin,
      boundsMax: scene.boundsMax,
      opaqueUnchangedIdxCount: scene.opaqueUnchangedIdxCount,
      transparentUnchangedIdxCount: scene.transparentUnchangedIdxCount,
      darkSpotsCount: darkSpots?.count ?? 0,
      diffChangedBlocks,
      diffRemovedBlocks,
      opaque: scene.opaque,
      transparent: scene.transparent,
      locks: locksOverlay,
      entities: scene.entitiesOverlay,
      darkQuads: scene.darkSpotsOverlay?.quads,
      darkLines: scene.darkSpotsOverlay?.lines,
      diffRemoved: diffRemovedOverlay,
      occBits: scene.occupancyBits.bits,
      occOccupiedCount: scene.occupancyBits.occupiedCount,
      occNaturalBits: scene.occupancyBits.naturalBits,
    });

    const packed = { bytes, atlasKey };
    if (this.binarySceneCache.size >= 8) {
      const oldest = this.binarySceneCache.keys().next().value;
      if (oldest !== undefined) this.binarySceneCache.delete(oldest);
    }
    this.binarySceneCache.set(sceneCacheKey, packed);
    return packed;
  }

  getAtlasPngByKey(atlasKey: string): Uint8Array | undefined {
    return this.atlasPngCache.get(atlasKey);
  }

  /** Fast voxel detail lookup for WebUI 3D click inspect & Eyedropper Block Ban. */
  async pickVoxelInfo(
    projectId: ProjectId,
    opts: {
      readonly x: number;
      readonly y: number;
      readonly z: number;
      readonly target?: "base" | "current";
      readonly iter?: number;
    },
  ): Promise<Record<string, unknown>> {
    const state = this.readPersistedState(projectId);
    const cache = await this.ensureProjectCache(state);

    let ir = cache.baseIr;
    let baseOffset: Vec3 = { x: 0, y: 0, z: 0 };
    if (opts.iter !== undefined && opts.iter > 0 && opts.iter !== state.activeIteration) {
      const prev = await this.resolveReadOnlyIterationPreview(state, cache, opts.iter);
      ir = prev.mat.ir;
      baseOffset = prev.mat.baseOffset;
    } else if (opts.target !== "base" && cache.activeMat) {
      ir = cache.activeMat.ir;
      baseOffset = cache.activeMat.baseOffset;
    }

    const pt = inspectPoints(
      ir,
      cache.lockResult,
      [{ x: opts.x, y: opts.y, z: opts.z }],
      baseOffset,
      cache.baseIr.size,
    )[0]!;

    let sameBlockCount = 0;
    if (pt.blockId && pt.blockId !== "minecraft:air") {
      const vol = ir.size.x * ir.size.y * ir.size.z;
      for (let i = 0; i < vol; i++) {
        if (ir.presence[i] === VoxelPresence.BLOCK && ir.palette[ir.paletteIndices[i]!]!.blockId === pt.blockId) {
          sameBlockCount++;
        }
      }
    }

    const recycleStockList = cache.baseSnapshot.skeleton.styleDna?.recycleStock ?? [];
    const blockIdStr = pt.blockId ?? "";
    const isInRecycleStock =
      blockIdStr.length > 0 &&
      recycleStockList.some((entry) => entry === blockIdStr || entry.startsWith(`${blockIdStr} `) || entry.startsWith(`${blockIdStr}:`));
    const isBanned = blockIdStr.length > 0 && state.record.survivalFilter.bannedBlockIds.includes(blockIdStr);
    return {
      ...pt,
      pos: { x: opts.x, y: opts.y, z: opts.z },
      sameBlockCount,
      isBanned,
      isInRecycleStock,
    };
  }

  /** Validates and stores an uploaded `.zip` custom resource pack (<= 64 MiB, Zip-Slip safe) and mounts it on the project. */
  async addUploadedResourcePack(opts: {
    readonly projectId: ProjectId;
    readonly rawBytes: Uint8Array;
    readonly fileName: string;
    readonly expectedRevision?: number;
    readonly actor?: string;
  }): Promise<Record<string, unknown>> {
    const MAX_PACK_BYTES = 64 * 1024 * 1024;
    if (opts.rawBytes.byteLength === 0) {
      throw new Error("Uploaded resource pack is empty.");
    }
    if (opts.rawBytes.byteLength > MAX_PACK_BYTES) {
      throw new Error("Resource pack exceeds 64 MiB limit.");
    }
    const projectDir = getProjectDir(this.homeDir, opts.projectId);
    const packsDir = path.join(projectDir, "packs");
    fs.mkdirSync(packsDir, { recursive: true });
    const hash8 = crypto.createHash("sha256").update(opts.rawBytes).digest("hex").slice(0, 8);
    const safeSlug =
      path
        .basename(opts.fileName || "pack.zip", ".zip")
        .replace(/[^a-zA-Z0-9._-]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 40) || "pack";
    const dstPath = assertPathInside(packsDir, path.join(packsDir, `${safeSlug}_${hash8}.zip`));
    await atomicWriteBytes(dstPath, opts.rawBytes);
    try {
      // Validates zip structure, Zip-Slip paths, and 64 MiB decompressed fuse immediately!
      loadPackLayer(dstPath);
    } catch (err) {
      fs.rmSync(dstPath, { force: true });
      throw err;
    }

    const current = this.readPersistedState(opts.projectId);
    const nextPacks = current.record.customPackPaths.includes(dstPath)
      ? [...current.record.customPackPaths]
      : [...current.record.customPackPaths, dstPath];

    const updated = await this.configureProject({
      projectId: opts.projectId,
      expectedRevision: opts.expectedRevision ?? current.record.revision,
      actor: opts.actor ?? "webui",
      patch: { customPackPaths: nextPacks },
    });
    return { ...updated, uploadedPackPath: dstPath };
  }

  /** Exports structured Chinese review & rule annotations to a daemon-controlled `.md` file for AI handoff. */
  async exportAnnotationsMarkdown(opts: {
    readonly projectId?: ProjectId;
    readonly allProjects?: boolean;
  }): Promise<{
    readonly markdown: string;
    readonly filePath: string;
    readonly projectCount: number;
    readonly ruleCount: number;
  }> {
    const intensityLabel: Record<string, string> = {
      locked: "严格锁定（禁止改动）",
      reskin: "仅换皮（保结构）",
      light_remodel: "轻度改建",
      deep_rebuild: "深度翻新",
    };
    const edgeLabel: Record<string, string> = {
      preserve_seamless: "无缝衔接外部环境",
      standalone_framed: "独立成景/允许外围收边",
      ask_if_cut: "遇到切断接口先询问",
    };

    const projectIds: ProjectId[] = opts.allProjects
      ? this.listProjects().map((p) => p.projectId)
      : opts.projectId
        ? [opts.projectId]
        : [];
    const lines: string[] = [
      "# Renoblock 3D 工作台批注与规则交卷单",
      "",
      `- 生成时间：${new Date().toISOString()}`,
      "",
    ];

    let projectCount = 0;
    let ruleCount = 0;
    for (const pid of projectIds) {
      let state: PersistedProjectState;
      try {
        state = this.readPersistedState(pid);
      } catch {
        continue;
      }
      const r = state.record;
      const hasRules = r.zoneRules.length > 0;
      const hasBanned = r.survivalFilter.bannedBlockIds.length > 0;
      if (opts.allProjects && !hasRules && !hasBanned) continue;

      projectCount++;
      lines.push(`## 工程：${r.displayName}（\`${r.projectId}\` · Rev ${r.revision}）`);
      lines.push(`- 档案模式：\`${r.buildProfile}\` | 选区边界策略：${edgeLabel[r.edgePolicy ?? "ask_if_cut"] ?? r.edgePolicy ?? "默认"}`);
      if (r.survivalFilter.enabled) {
        lines.push(`- 生存选材预设：\`${r.survivalFilter.preset}\``);
      }
      if (hasBanned) {
        lines.push(`- 禁用方块黑名单（${r.survivalFilter.bannedBlockIds.length}）：${r.survivalFilter.bannedBlockIds.map((b) => `\`${b}\``).join("、")}`);
      }
      if (hasRules) {
        lines.push("");
        lines.push("### 3D 区域规则与批注");
        r.zoneRules.forEach((z, idx) => {
          ruleCount++;
          const b = z.bounds;
          const box = b
            ? `[${b.min.x}..${b.max.x}, Y=${b.min.y}..${b.max.y}, ${b.min.z}..${b.max.z}]`
            : z.clusterId
              ? `cluster:${z.clusterId}`
              : "全区";
          const lm = z.landmarkProtection && z.landmarkProtection !== "none" ? ` · 地标保护:${z.landmarkProtection}` : "";
          const note = z.note?.trim() ? `：${z.note.trim()}` : "";
          lines.push(`${idx + 1}. **[${intensityLabel[z.intensity] ?? z.intensity}${lm}]** \`${box}\`（${z.label}）${note}`);
        });
      }
      lines.push("");
    }

    if (projectCount === 0) {
      lines.push("_当前没有已登记的 3D 区域批注或禁用材质规则。_");
      lines.push("");
    }

    const markdown = lines.join("\n");
    const targetDir = opts.allProjects || !opts.projectId
      ? path.join(this.homeDir, "annotations")
      : path.join(getProjectDir(this.homeDir, opts.projectId), "annotations");
    fs.mkdirSync(targetDir, { recursive: true });
    const fileName = opts.allProjects ? "all_projects_review_latest.md" : "review_latest.md";
    const filePath = assertPathInside(targetDir, path.join(targetDir, fileName));
    await atomicWriteText(filePath, markdown);
    return { markdown, filePath, projectCount, ruleCount };
  }
}
