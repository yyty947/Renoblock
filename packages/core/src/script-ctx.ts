import crypto from "node:crypto";
import {
  coordsFromIndex,
  makeBlockState,
  PermissionCode,
  posKey,
  voxelIndex,
  VoxelPresence,
  type BaseAnalysisSnapshot,
  type BlockProperties,
  type BlockStateSpec,
  type Bounds3,
  type BoundsPad,
  type CanonicalVoxelIR,
  type CompactPatchOp,
  type DimensionId,
  type GroupedPatchArtifact,
  type GroupedPatchEntry,
  type HorizontalDir,
  type IndirectRiskBranch,
  type IntentPatchGroup,
  type ModifiedCandidateSample,
  type PalettePolicy,
  type PatchMaterializationImpact,
  type PatchProducerKind,
  type PermissionCodeValue,
  type ProjectId,
  type RejectedOpDetail,
  type SiteIdentityDigest,
  type SurvivalPaletteFilter,
  type TransformD4,
  type TrialRevertResult,
  type Vec3,
  type VoxelEditOp,
  type VoxelPresenceValue,
  type WritePolicy,
} from "@renoblock/contracts";
import {
  assertValidVolumeBudget,
  createBoundedPaletteInterner,
  DEFAULT_MAX_VOXELS,
  expandVolumeBounds,
  getBlockPhysics,
  isCanonicalAirBlockId,
  isValidBlockState,
  loadVersionSnapshot,
  normalizeTransientStates,
  transformBlockStateD4,
  transformVoxelPos,
  trimAirBounds,
  type McVersionSnapshot,
} from "@renoblock/io";
import { auditSurvival, computeBlockLight3D } from "./audit.js";
import {
  collectWallSignalColumnIndices,
  isOmittedConnectionAutoSettlement,
  settleIndirectConnections,
} from "./indirect-impact.js";
import {
  canReskinLockedVoxel,
  computeSiteIdentityDigest,
  computeTopologicalPermissionMask,
  getAttachmentSupportRequirement,
  getHumanLabelForRule,
  type LockComputationResult,
} from "./locks.js";
import {
  findColorJitterCandidates,
  geoSamplers,
  getBlockApproxOklab,
  isBlockInFamily,
  mapBlockToFamily,
  oklabDistance,
} from "./palette-families.js";
import {
  isFenceBlock,
  isPaneOrBarsBlock,
  isStairsBlock,
  isWallBlock,
  postEditSnap2Hop,
} from "./update-shape.js";

/** Deterministic Mulberry32 PRNG (ZERO Math.random() anywhere in Renoblock!). */
export function createSeededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashInt3(x: number, y: number, z: number, seed: number): number {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 2147483647) ^ Math.imul(seed, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Deterministic smooth 3D value noise in [0, 1] for clustered 60/30/10 material weathering (no block vomit!). */
export function deterministicNoise3D(x: number, y: number, z: number, scale = 0.25, seed = 1337): number {
  const sx = x * scale, sy = y * scale, sz = z * scale;
  const x0 = Math.floor(sx), y0 = Math.floor(sy), z0 = Math.floor(sz);
  const fx = sx - x0, fy = sy - y0, fz = sz - z0;
  const u = fx * fx * (3 - 2 * fx);
  const v = fy * fy * (3 - 2 * fy);
  const w = fz * fz * (3 - 2 * fz);
  const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
  const c000 = hashInt3(x0, y0, z0, seed), c100 = hashInt3(x0 + 1, y0, z0, seed);
  const c010 = hashInt3(x0, y0 + 1, z0, seed), c110 = hashInt3(x0 + 1, y0 + 1, z0, seed);
  const c001 = hashInt3(x0, y0, z0 + 1, seed), c101 = hashInt3(x0 + 1, y0, z0 + 1, seed);
  const c011 = hashInt3(x0, y0 + 1, z0 + 1, seed), c111 = hashInt3(x0 + 1, y0 + 1, z0 + 1, seed);
  return lerp(
    lerp(lerp(c000, c100, u), lerp(c010, c110, u), v),
    lerp(lerp(c001, c101, u), lerp(c011, c111, u), v),
    w,
  );
}

function normId(id: string): string {
  return id.includes(":") ? id : `minecraft:${id}`;
}

const AUTO_SETTLED_FENCE_PANE_PROPS = new Set<string>(["north", "south", "east", "west"]);
const AUTO_SETTLED_WALL_PROPS = new Set<string>(["north", "south", "east", "west", "up"]);

function isInheritedConnectionPropToOmit(blockId: string, propKey: string): boolean {
  if (isStairsBlock(blockId)) return propKey === "shape";
  if (isFenceBlock(blockId) || isPaneOrBarsBlock(blockId)) return AUTO_SETTLED_FENCE_PANE_PROPS.has(propKey);
  if (isWallBlock(blockId)) return AUTO_SETTLED_WALL_PROPS.has(propKey);
  return false;
}

function normPropsForBlock(
  blockId: string,
  props: BlockProperties | undefined,
  existing: BlockStateSpec | null,
  preserveExisting: boolean,
  mcSnap: McVersionSnapshot,
  strictExplicitProps = false,
  omitInheritedConnProps = false,
): BlockProperties {
  const fullId = normId(blockId);
  const allowedProps = mcSnap.blocks[fullId]?.properties;
  const out: Record<string, string> = {};
  if (preserveExisting && existing) {
    for (const [k, v] of Object.entries(existing.properties)) {
      if (omitInheritedConnProps && isInheritedConnectionPropToOmit(fullId, k)) continue;
      if (!allowedProps || allowedProps[k]?.includes(v)) out[k] = v;
    }
  }
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      const sv = String(v);
      // Wave 4A B7: Never silently drop invalid explicit property values (or invalid keys under strict mode)!
      // Keeping invalid values in `out` ensures `isValidBlockState` rejects cleanly instead of returning `true`.
      if (strictExplicitProps || !allowedProps || k in allowedProps) {
        out[k] = sv;
      }
    }
  }
  // Safe sugar (D-16): newly placed leaves default to persistent="true" so survival leaves never decay!
  if (fullId.endsWith("_leaves") && out.persistent === undefined) {
    out.persistent = "true";
  }
  return out;
}

export type VoxelMask = (x: number, y: number, z: number) => boolean;
export type BlockPattern = (x: number, y: number, z: number, existing: BlockStateSpec | null) => BlockStateSpec;

export interface WeightedBlockEntry {
  readonly blockId: string;
  readonly weight: number;
  readonly props?: BlockProperties;
}

export interface GroupMaterializeStats {
  readonly groupId: string;
  readonly totalOps: number;
  readonly appliedOps: number;
  readonly blockedOps: number;
  readonly blockedByLock: number;
  readonly blockedByPolicy: number;
  readonly invalidBlockStates: number;
}

export interface MaterializeResult {
  readonly ir: CanonicalVoxelIR;
  readonly editedIndices: ReadonlySet<number>;
  readonly blockedOpsCount: number;
  readonly invalidBlockStateCount: number;
  readonly blockedByLockCount: number;
  readonly blockedByPolicyCount: number;
  readonly groupStats: Readonly<Record<string, GroupMaterializeStats>>;
  /** Exact offset of original baseIr (0,0,0) inside returned ir (after expansion & tight-trim!). */
  readonly baseOffset: Vec3;
}

const MAX_REJECTED_OP_SAMPLES = 64;
const MAX_MODIFIED_CANDIDATE_SAMPLES = 64;

export interface SequencedVoxelEditOp extends VoxelEditOp {
  readonly sequence?: number;
}

export interface TrialRevertDetailedResult extends TrialRevertResult {
  readonly remainingPromisesMet: boolean;
  readonly unmetRemainingOpsCount: number;
  readonly unmetRemainingGroupIds: readonly string[];
  readonly affectedDependentGroupIds: readonly string[];
  readonly missingDependencies?: readonly { readonly groupId: string; readonly missingDepIds: readonly string[] }[];
  readonly unverifiedReasons?: readonly string[];
  /** Wave 4A A8: true iff reverting ONLY this group leaves remaining build promises & audit clean. */
  readonly canRevertIndependently: boolean;
  /** Wave 4A A8: minimal group set to revert together (this group + transitive dependents). */
  readonly minimalCascadeGroupIds: readonly string[];
  /** Wave 4A A8: true iff the build remaining after reverting `minimalCascadeGroupIds` (or this group if independent) is cleanly deliverable. */
  readonly remainingBuildDeliverable: boolean;
  /** Wave 4A C9: number of voxels owned exclusively by the removed group that changed back. */
  readonly removedGroupChangedVoxels: number;
}

export class SiteIdentityMismatchError extends Error {
  readonly code = "SITE_IDENTITY_MISMATCH";
  readonly expectedDigest: string;
  readonly actualDigest: string;

  constructor(expectedDigest: string, actualDigest: string) {
    super(
      `SITE_IDENTITY_MISMATCH: Patch baseSiteIdentity (${actualDigest.slice(0, 12)}) does not match current base (${expectedDigest.slice(0, 12)}).`,
    );
    this.name = "SiteIdentityMismatchError";
    this.expectedDigest = expectedDigest;
    this.actualDigest = actualDigest;
  }
}

export interface ConvertScriptResultToGroupedPatchParams {
  readonly projectId: ProjectId;
  readonly expectedRevision: number;
  readonly baseIr: CanonicalVoxelIR;
  readonly baseSiteIdentity: SiteIdentityDigest;
  readonly groups: readonly IntentPatchGroup[];
  readonly producer?: PatchProducerKind;
  readonly artifactId?: string;
  readonly opId?: string;
  readonly descriptionsByGroupId?: ReadonlyMap<string, string>;
  readonly dependsOnByGroupId?: ReadonlyMap<string, readonly string[]>;
}

/**
 * Deterministically converts `IntentPatchGroup[]` (from `script_apply` or script context) into a
 * self-contained, palette-indexed `GroupedPatchArtifact` (schemaVersion 1, ZERO Math.random()).
 */
export function convertScriptResultToGroupedPatch(
  params: ConvertScriptResultToGroupedPatchParams,
): GroupedPatchArtifact {
  const palette: BlockStateSpec[] = [];
  const paletteMap = new Map<string, number>();

  const intern = (spec: BlockStateSpec): number => {
    const canon = makeBlockState(normId(spec.blockId), spec.properties ?? {});
    const existing = paletteMap.get(canon.stateStr);
    if (existing !== undefined) return existing;
    const idx = palette.length;
    palette.push(canon);
    paletteMap.set(canon.stateStr, idx);
    return idx;
  };

  const sortedGroups = [...params.groups].sort(
    (a, b) => a.order - b.order || a.groupId.localeCompare(b.groupId),
  );

  const entries: GroupedPatchEntry[] = sortedGroups.map((g, idx) => {
    const ops: CompactPatchOp[] = g.ops.map((op) => {
      const seqRaw = (op as SequencedVoxelEditOp).sequence;
      const seq = typeof seqRaw === "number" && Number.isFinite(seqRaw) ? seqRaw : undefined;
      // P0-04: Canonicalize minecraft:air / cave_air / void_air BLOCK ops to VoxelPresence.AIR clear semantics
      const isAirBlock =
        op.presence === VoxelPresence.BLOCK &&
        op.state !== undefined &&
        isCanonicalAirBlockId(op.state.blockId) &&
        Object.keys(op.state.properties ?? {}).length === 0;
      const normalizedPresence: VoxelPresenceValue = isAirBlock ? VoxelPresence.AIR : op.presence;
      const out: {
        pos: Vec3;
        expectedOldPresence?: VoxelPresenceValue;
        expectedOldStateIdx?: number;
        newPresence: VoxelPresenceValue;
        newStateIdx?: number;
        writePolicy?: WritePolicy;
        sequence?: number;
      } = {
        pos: { x: op.pos.x, y: op.pos.y, z: op.pos.z },
        newPresence: normalizedPresence,
        ...(op.writePolicy ? { writePolicy: op.writePolicy } : {}),
        ...(seq !== undefined ? { sequence: seq } : {}),
      };
      if (normalizedPresence === VoxelPresence.BLOCK && op.state) {
        out.newStateIdx = intern(op.state);
      }
      if (op.expectedBlockId) {
        out.expectedOldPresence = VoxelPresence.BLOCK;
        out.expectedOldStateIdx = intern(makeBlockState(normId(op.expectedBlockId)));
      } else if (op.writePolicy === "replace_matching") {
        out.expectedOldPresence = VoxelPresence.BLOCK;
      }
      return out;
    });

    const deps = params.dependsOnByGroupId?.get(g.groupId);
    return {
      groupId: g.groupId,
      order: Number.isFinite(g.order) ? g.order : idx,
      description: params.descriptionsByGroupId?.get(g.groupId) ?? g.groupId,
      ...(deps && deps.length > 0 ? { dependsOnGroupIds: [...deps] } : {}),
      ops,
    };
  });

  const producer: PatchProducerKind = params.producer ?? "script_apply";
  const coordinateFrame = {
    origin: {
      x: params.baseIr.originalFrame.originalPosition.x,
      y: params.baseIr.originalFrame.originalPosition.y,
      z: params.baseIr.originalFrame.originalPosition.z,
    },
    signedSize: {
      x: params.baseIr.originalFrame.originalSignedSize.x,
      y: params.baseIr.originalFrame.originalSignedSize.y,
      z: params.baseIr.originalFrame.originalSignedSize.z,
    },
    negativeShift: {
      x: params.baseIr.originalFrame.negativeShift.x,
      y: params.baseIr.originalFrame.negativeShift.y,
      z: params.baseIr.originalFrame.negativeShift.z,
    },
  };

  let artifactId = params.artifactId;
  if (!artifactId) {
    const h = crypto.createHash("sha256");
    h.update(
      JSON.stringify({
        projectId: params.projectId,
        expectedRevision: params.expectedRevision,
        producer,
        baseDigest: params.baseSiteIdentity.compositeDigest,
        palette: palette.map((p) => p.stateStr),
        groups: entries,
      }),
    );
    artifactId = `patch_${h.digest("hex").slice(0, 12)}`;
  }

  return {
    schemaVersion: 1,
    artifactId,
    projectId: params.projectId,
    expectedRevision: params.expectedRevision,
    ...(params.opId ? { opId: params.opId } : {}),
    producer,
    baseSiteIdentity: params.baseSiteIdentity,
    coordinateFrame,
    palette,
    groups: entries,
  };
}

/** Converts a `GroupedPatchArtifact` back to `IntentPatchGroup[]` for diff/group/UI interop. */
export function groupedPatchToIntentGroups(patch: GroupedPatchArtifact): readonly IntentPatchGroup[] {
  return [...patch.groups]
    .sort((a, b) => a.order - b.order || a.groupId.localeCompare(b.groupId))
    .map((g) => ({
      groupId: g.groupId,
      order: g.order,
      ops: g.ops.map((op): VoxelEditOp => {
        const state =
          op.newPresence === VoxelPresence.BLOCK && op.newStateIdx !== undefined
            ? patch.palette[op.newStateIdx]
            : undefined;
        const expectedBlockId =
          op.expectedOldStateIdx !== undefined
            ? patch.palette[op.expectedOldStateIdx]?.blockId
            : undefined;
        return {
          pos: { x: op.pos.x, y: op.pos.y, z: op.pos.z },
          presence: op.newPresence,
          ...(state ? { state } : {}),
          ...(op.writePolicy ? { writePolicy: op.writePolicy } : {}),
          ...(expectedBlockId ? { expectedBlockId } : {}),
          ...(op.sequence !== undefined ? { sequence: op.sequence } : {}),
        } as SequencedVoxelEditOp;
      }),
    }));
}

export interface MaterializeGroupedPatchOptions {
  readonly baseSiteIdentity?: SiteIdentityDigest;
  readonly sourceFileSha256?: string;
  readonly dimensionId?: DimensionId;
  readonly disabledGroupIds?: ReadonlySet<string>;
  readonly enabledGroupIds?: ReadonlySet<string>;
  readonly survivalFilter?: SurvivalPaletteFilter;
  readonly palettePolicy?: PalettePolicy;
  readonly snapshot?: McVersionSnapshot;
  readonly boundaryTruncated?: boolean;
  readonly maxWallColumnHeight?: number;
  readonly maxExpandBlocks?: number;
  readonly maxVoxels?: number;
  readonly preSkippedCount?: number;
  readonly preRejectedOpsSample?: readonly RejectedOpDetail[];
  /** Explicit opt-in allowing implicit connection/transient state normalization on candidate ops without failing allRequestedPromisesMet (default false). */
  readonly allowImplicitStateNormalization?: boolean;
}

export interface MaterializeGroupedPatchResult extends MaterializeResult {
  readonly impact: PatchMaterializationImpact;
  readonly derivedIndices: ReadonlySet<number>;
  readonly explicitIndices: ReadonlySet<number>;
  readonly activeGroupIds: readonly string[];
  readonly missingDependencies: readonly { readonly groupId: string; readonly missingDepIds: readonly string[] }[];
}

/**
 * Unified `GroupedPatchArtifact` materializer (D-29 Wave 2):
 * - Verifies `baseSiteIdentity.compositeDigest` strictly against base (throws `SiteIdentityMismatchError` on mismatch).
 * - Validates every palette block state via `isValidBlockState`, enforces 4-tier `permissionMask`, `writePolicy`,
 *   `expectedOldPresence`/`expectedOldStateIdx`, `survivalFilter`/`palettePolicy`, and `disabledGroupIds`.
 * - Runs previewable `settleIndirectConnections` (4 connection families + full vertical wall cascade + risk-branch pausing).
 * - Guarantees ZERO silent alteration PASS: any blocked/invalid op, paused risk branch, or missing dependency sets
 *   `impact.allRequestedPromisesMet = false` with explicit `unverifiedReasons`.
 */
export function materializeGroupedPatch(
  baseIr: CanonicalVoxelIR,
  patchArtifact: GroupedPatchArtifact,
  lockResult?: LockComputationResult,
  options: MaterializeGroupedPatchOptions = {},
): MaterializeGroupedPatchResult {
  if (!patchArtifact || patchArtifact.schemaVersion !== 1) {
    throw new Error(`Unsupported GroupedPatchArtifact schemaVersion: ${String((patchArtifact as { schemaVersion?: unknown })?.schemaVersion)}`);
  }

  const mcSnapshot = options.snapshot ?? loadVersionSnapshot(baseIr.dataVersion);
  const baseLock = lockResult ?? computeTopologicalPermissionMask(baseIr, mcSnapshot);

  // 1. Strict baseSiteIdentity compositeDigest verification
  const expectedBaseSite =
    options.baseSiteIdentity ??
    computeSiteIdentityDigest(
      baseIr,
      options.sourceFileSha256 ?? patchArtifact.baseSiteIdentity?.sourceFileSha256 ?? "",
      options.dimensionId ?? patchArtifact.baseSiteIdentity?.dimensionId,
    );
  const actualDigest = patchArtifact.baseSiteIdentity?.compositeDigest ?? "";
  if (!actualDigest || actualDigest !== expectedBaseSite.compositeDigest) {
    throw new SiteIdentityMismatchError(expectedBaseSite.compositeDigest, actualDigest);
  }

  // 2. Resolve enabled groups & validate declared dependsOnGroupIds
  const activeGroups = [...patchArtifact.groups]
    .filter((g) => {
      if (options.disabledGroupIds?.has(g.groupId)) return false;
      if (options.enabledGroupIds && !options.enabledGroupIds.has(g.groupId)) return false;
      return true;
    })
    .sort((a, b) => a.order - b.order || a.groupId.localeCompare(b.groupId));

  const activeGroupIds = activeGroups.map((g) => g.groupId);
  const activeGroupSet = new Set(activeGroupIds);
  const missingDependencies: Array<{ groupId: string; missingDepIds: string[] }> = [];
  for (const g of activeGroups) {
    if (!g.dependsOnGroupIds || g.dependsOnGroupIds.length === 0) continue;
    const missing = g.dependsOnGroupIds.filter((depId) => !activeGroupSet.has(depId));
    if (missing.length > 0) {
      missingDependencies.push({ groupId: g.groupId, missingDepIds: [...new Set(missing)].sort() });
    }
  }

  // 3. Compute outward padding (honoring maxExpandBlocks cap + unified volume budget BEFORE allocation, P0-11!)
  const capExpand = (val: number): number =>
    options.maxExpandBlocks !== undefined ? Math.min(val, Math.max(0, Math.trunc(options.maxExpandBlocks))) : val;
  let padNegX = 0, padPosX = 0, padNegY = 0, padPosY = 0, padNegZ = 0, padPosZ = 0;
  for (const g of activeGroups) {
    for (const op of g.ops) {
      if (op.newPresence === VoxelPresence.SKIP || op.newPresence === VoxelPresence.UNSET) continue;
      if (!Number.isSafeInteger(op.pos.x) || !Number.isSafeInteger(op.pos.y) || !Number.isSafeInteger(op.pos.z)) {
        continue;
      }
      if (op.pos.x < 0) padNegX = Math.max(padNegX, -op.pos.x);
      if (op.pos.x >= baseIr.size.x) padPosX = Math.max(padPosX, op.pos.x - baseIr.size.x + 1);
      if (op.pos.y < 0) padNegY = Math.max(padNegY, -op.pos.y);
      if (op.pos.y >= baseIr.size.y) padPosY = Math.max(padPosY, op.pos.y - baseIr.size.y + 1);
      if (op.pos.z < 0) padNegZ = Math.max(padNegZ, -op.pos.z);
      if (op.pos.z >= baseIr.size.z) padPosZ = Math.max(padPosZ, op.pos.z - baseIr.size.z + 1);
    }
  }
  padNegX = capExpand(padNegX);
  padPosX = capExpand(padPosX);
  padNegY = capExpand(padNegY);
  padPosY = capExpand(padPosY);
  padNegZ = capExpand(padNegZ);
  padPosZ = capExpand(padPosZ);

  const maxVoxels = options.maxVoxels ?? DEFAULT_MAX_VOXELS;
  const targetExpandedSize = {
    x: baseIr.size.x + padNegX + padPosX,
    y: baseIr.size.y + padNegY + padPosY,
    z: baseIr.size.z + padNegZ + padPosZ,
  };
  assertValidVolumeBudget(targetExpandedSize, maxVoxels, "materializeGroupedPatch");

  const expandedBase =
    padNegX > 0 || padPosX > 0 || padNegY > 0 || padPosY > 0 || padNegZ > 0 || padPosZ > 0
      ? expandVolumeBounds(
          baseIr,
          {
            negX: padNegX,
            posX: padPosX,
            negY: padNegY,
            posY: padPosY,
            negZ: padNegZ,
            posZ: padPosZ,
          },
          maxVoxels,
        )
      : baseIr;
  const { size } = expandedBase;
  const vol = size.x * size.y * size.z;

  // Map locks, lockReasons, observerWatchedIndices, and wallSignalColumnIndices into expanded space
  const baseWallSignalIndices = collectWallSignalColumnIndices(baseLock, baseIr);
  const expMask = new Uint8Array(vol);
  const expReasons = new Map<number, string>();
  const expObsWatched = new Set<number>();
  const expWallSignal = new Set<number>();

  if (expandedBase === baseIr) {
    expMask.set(baseLock.permissionMask);
    for (const [k, v] of baseLock.lockReasons.entries()) expReasons.set(k, v);
    for (const oi of baseLock.observerWatchedIndices) expObsWatched.add(oi);
    for (const wi of baseWallSignalIndices) expWallSignal.add(wi);
  } else {
    for (let y = 0; y < baseIr.size.y; y++) {
      for (let z = 0; z < baseIr.size.z; z++) {
        for (let x = 0; x < baseIr.size.x; x++) {
          const bi = voxelIndex(x, y, z, baseIr.size);
          const ei = voxelIndex(x + padNegX, y + padNegY, z + padNegZ, size);
          expMask[ei] = baseLock.permissionMask[bi]!;
          const r = baseLock.lockReasons.get(bi);
          if (r !== undefined) expReasons.set(ei, r);
          if (baseLock.observerWatchedIndices.has(bi)) expObsWatched.add(ei);
          if (baseWallSignalIndices.has(bi)) expWallSignal.add(ei);
        }
      }
    }
  }

  // 4. Survival & banned block enforcement
  const bannedSet = new Set<string>();
  if (options.survivalFilter?.bannedBlockIds) {
    for (const b of options.survivalFilter.bannedBlockIds) bannedSet.add(normId(b.trim().toLowerCase()));
  }
  if (options.palettePolicy?.excludedBlockIds) {
    for (const b of options.palettePolicy.excludedBlockIds) bannedSet.add(normId(b.trim().toLowerCase()));
  }
  const excludeCreativeOnly = Boolean(
    options.survivalFilter?.enabled || options.palettePolicy?.excludeSurvivalUnobtainable,
  );

  const presence = new Uint8Array(expandedBase.presence);
  const palette = [...expandedBase.palette];
  const paletteIndices = new Uint16Array(expandedBase.paletteIndices);
  const interner = createBoundedPaletteInterner(palette, paletteIndices, presence);

  let requestedOpCount = 0;
  let appliedDirectCount = 0;
  let preSkippedCount = options.preSkippedCount ?? 0;
  let blockedByLockCount = 0;
  let blockedByPolicyCount = 0;
  let invalidBlockStateCount = 0;
  let noOpSameValueCount = 0;

  const rejectedOpsSample: RejectedOpDetail[] = [];
  const pushRejectedOp = (detail: RejectedOpDetail): void => {
    if (rejectedOpsSample.length < MAX_REJECTED_OP_SAMPLES) {
      rejectedOpsSample.push(detail);
    }
  };
  if (options.preRejectedOpsSample) {
    for (const r of options.preRejectedOpsSample) pushRejectedOp(r);
  }

  const explicitIndices = new Set<number>();
  const groupIdsByIndex = new Map<number, string[]>();
  const requestedDirectStateByIndex = new Map<
    number,
    {
      readonly stateStr: string;
      readonly spec: BlockStateSpec | null;
      readonly groupId: string;
      readonly basePos: Vec3;
    }
  >();
  const groupStatsMutable = new Map<
    string,
    {
      groupId: string;
      totalOps: number;
      appliedOps: number;
      blockedOps: number;
      blockedByLock: number;
      blockedByPolicy: number;
      invalidBlockStates: number;
    }
  >();

  // P0-04: Flatten active ops and sort by monotonic CompactPatchOp.sequence when present so cross-group
  // re-entry (A -> B -> A on same voxel) replays in exact call order matching ctx.currentAt 1:1!
  interface FlattenedCompactOp {
    readonly groupId: string;
    readonly op: CompactPatchOp;
    readonly groupIdx: number;
    readonly opIdx: number;
    readonly seq: number | undefined;
  }
  const flattenedOps: FlattenedCompactOp[] = [];
  let hasAnySequence = false;

  for (let gi = 0; gi < activeGroups.length; gi++) {
    const g = activeGroups[gi]!;
    if (!groupStatsMutable.has(g.groupId)) {
      groupStatsMutable.set(g.groupId, {
        groupId: g.groupId,
        totalOps: 0,
        appliedOps: 0,
        blockedOps: 0,
        blockedByLock: 0,
        blockedByPolicy: 0,
        invalidBlockStates: 0,
      });
    }
    for (let oi = 0; oi < g.ops.length; oi++) {
      const op = g.ops[oi]!;
      const seq = typeof op.sequence === "number" && Number.isFinite(op.sequence) ? op.sequence : undefined;
      if (seq !== undefined) hasAnySequence = true;
      flattenedOps.push({ groupId: g.groupId, op, groupIdx: gi, opIdx: oi, seq });
    }
  }
  if (hasAnySequence) {
    flattenedOps.sort(
      (a, b) =>
        (a.seq ?? Number.POSITIVE_INFINITY) - (b.seq ?? Number.POSITIVE_INFINITY) ||
        a.groupIdx - b.groupIdx ||
        a.opIdx - b.opIdx,
    );
  }

  for (const item of flattenedOps) {
    const { groupId, op } = item;
    const gs = groupStatsMutable.get(groupId)!;
    requestedOpCount++;
    gs.totalOps++;

    if (op.newPresence === VoxelPresence.SKIP || op.newPresence === VoxelPresence.UNSET) {
      preSkippedCount++;
      pushRejectedOp({
        pos: { x: op.pos.x, y: op.pos.y, z: op.pos.z },
        groupId,
        reason: "op_skipped_unset",
      });
      continue;
    }

    if (!Number.isSafeInteger(op.pos.x) || !Number.isSafeInteger(op.pos.y) || !Number.isSafeInteger(op.pos.z)) {
      invalidBlockStateCount++;
      gs.invalidBlockStates++;
      gs.blockedOps++;
      pushRejectedOp({
        pos: { x: Number(op.pos.x) || 0, y: Number(op.pos.y) || 0, z: Number(op.pos.z) || 0 },
        groupId,
        reason: "invalid_coordinate",
      });
      continue;
    }

    const ex = op.pos.x + padNegX;
    const ey = op.pos.y + padNegY;
    const ez = op.pos.z + padNegZ;
    if (ex < 0 || ey < 0 || ez < 0 || ex >= size.x || ey >= size.y || ez >= size.z) {
      blockedByPolicyCount++;
      gs.blockedByPolicy++;
      gs.blockedOps++;
      pushRejectedOp({
        pos: { x: op.pos.x, y: op.pos.y, z: op.pos.z },
        groupId,
        reason: "out_of_bounds",
        oldStateStr: "OUT_OF_BOUNDS",
      });
      continue;
    }

    const idx = voxelIndex(ex, ey, ez, size);
    const curPresence = presence[idx]!;
    const curIsUnset = curPresence === VoxelPresence.UNSET || curPresence === VoxelPresence.SKIP;
    const curSpec = curPresence === VoxelPresence.BLOCK ? palette[paletteIndices[idx]!]! : null;
    const oldStateStr = curIsUnset
      ? (curPresence === VoxelPresence.SKIP ? "SKIP" : "UNSET")
      : (curSpec?.stateStr ?? "AIR");

    // P0-04: Canonicalize minecraft:air / cave_air / void_air BLOCK ops to VoxelPresence.AIR clear semantics
    let effectivePresence: VoxelPresenceValue = op.newPresence;
    let nextSpec: BlockStateSpec | null = null;
    if (op.newPresence === VoxelPresence.BLOCK) {
      const rawSpec =
        op.newStateIdx !== undefined && Number.isInteger(op.newStateIdx)
          ? patchArtifact.palette[op.newStateIdx]
          : undefined;
      if (!rawSpec || typeof rawSpec.blockId !== "string" || rawSpec.blockId.trim().length === 0) {
        invalidBlockStateCount++;
        gs.invalidBlockStates++;
        gs.blockedOps++;
        pushRejectedOp({
          pos: { x: op.pos.x, y: op.pos.y, z: op.pos.z },
          groupId,
          reason: "invalid_block_state",
          oldStateStr,
          attemptedStateStr: "MISSING_PALETTE_STATE",
        });
        continue;
      }
      const candSpec = makeBlockState(normId(rawSpec.blockId), rawSpec.properties ?? {});
      if (!isValidBlockState(mcSnapshot, candSpec)) {
        invalidBlockStateCount++;
        gs.invalidBlockStates++;
        gs.blockedOps++;
        pushRejectedOp({
          pos: { x: op.pos.x, y: op.pos.y, z: op.pos.z },
          groupId,
          reason: "invalid_block_state",
          oldStateStr,
          attemptedStateStr: candSpec.stateStr,
        });
        continue;
      }
      if (isCanonicalAirBlockId(candSpec.blockId)) {
        effectivePresence = VoxelPresence.AIR;
        nextSpec = null;
      } else {
        if (bannedSet.has(candSpec.blockId)) {
          blockedByPolicyCount++;
          gs.blockedByPolicy++;
          gs.blockedOps++;
          pushRejectedOp({
            pos: { x: op.pos.x, y: op.pos.y, z: op.pos.z },
            groupId,
            reason: "banned_block",
            oldStateStr,
            attemptedStateStr: candSpec.stateStr,
          });
          continue;
        }
        if (excludeCreativeOnly && getBlockPhysics(mcSnapshot, candSpec).survivalClass === "C_CREATIVE_ONLY") {
          blockedByPolicyCount++;
          gs.blockedByPolicy++;
          gs.blockedOps++;
          pushRejectedOp({
            pos: { x: op.pos.x, y: op.pos.y, z: op.pos.z },
            groupId,
            reason: "creative_only_block",
            oldStateStr,
            attemptedStateStr: candSpec.stateStr,
          });
          continue;
        }
        nextSpec = candSpec;
      }
    } else if (op.newPresence !== VoxelPresence.AIR) {
      invalidBlockStateCount++;
      gs.invalidBlockStates++;
      gs.blockedOps++;
      pushRejectedOp({
        pos: { x: op.pos.x, y: op.pos.y, z: op.pos.z },
        groupId,
        reason: "invalid_presence",
        oldStateStr,
      });
      continue;
    }

    const attemptedStateStr = nextSpec ? nextSpec.stateStr : "AIR";

    // P0-01: UNSET/SKIP cells are strictly immutable READONLY regardless of external permissionMask
    if (curIsUnset) {
      blockedByLockCount++;
      gs.blockedByLock++;
      gs.blockedOps++;
      pushRejectedOp({
        pos: { x: op.pos.x, y: op.pos.y, z: op.pos.z },
        groupId,
        reason: "unknown_coverage_unset",
        oldStateStr,
        attemptedStateStr,
      });
      continue;
    }

    const perm = expMask[idx]! as PermissionCodeValue;
    // 4-tier lock firewall check BEFORE writes
    if (!canReskinLockedVoxel(perm, expReasons.get(idx), curSpec, nextSpec, mcSnapshot)) {
      blockedByLockCount++;
      gs.blockedByLock++;
      gs.blockedOps++;
      pushRejectedOp({
        pos: { x: op.pos.x, y: op.pos.y, z: op.pos.z },
        groupId,
        reason: expReasons.get(idx) ?? `locked:${perm}`,
        oldStateStr,
        attemptedStateStr,
      });
      continue;
    }

    // Policy & optimistic expectedOld checks
    const policy: WritePolicy = op.writePolicy ?? "green_replace";
    if (policy === "air_only" && curSpec !== null) {
      blockedByPolicyCount++;
      gs.blockedByPolicy++;
      gs.blockedOps++;
      pushRejectedOp({
        pos: { x: op.pos.x, y: op.pos.y, z: op.pos.z },
        groupId,
        reason: "policy_air_only",
        oldStateStr,
        attemptedStateStr,
      });
      continue;
    }
    if (op.expectedOldPresence !== undefined && curPresence !== op.expectedOldPresence) {
      blockedByPolicyCount++;
      gs.blockedByPolicy++;
      gs.blockedOps++;
      pushRejectedOp({
        pos: { x: op.pos.x, y: op.pos.y, z: op.pos.z },
        groupId,
        reason: "expected_old_presence_mismatch",
        oldStateStr,
        attemptedStateStr,
      });
      continue;
    }
    if (op.expectedOldStateIdx !== undefined) {
      const expOldRaw = patchArtifact.palette[op.expectedOldStateIdx];
      if (!expOldRaw || !curSpec) {
        blockedByPolicyCount++;
        gs.blockedByPolicy++;
        gs.blockedOps++;
        pushRejectedOp({
          pos: { x: op.pos.x, y: op.pos.y, z: op.pos.z },
          groupId,
          reason: "expected_old_state_mismatch",
          oldStateStr,
          attemptedStateStr,
        });
        continue;
      }
      const expOldNorm = makeBlockState(normId(expOldRaw.blockId), expOldRaw.properties ?? {});
      const hasExplicitProps = Object.keys(expOldNorm.properties).length > 0;
      const matched = hasExplicitProps
        ? curSpec.stateStr === expOldNorm.stateStr
        : curSpec.blockId === expOldNorm.blockId;
      if (!matched) {
        blockedByPolicyCount++;
        gs.blockedByPolicy++;
        gs.blockedOps++;
        pushRejectedOp({
          pos: { x: op.pos.x, y: op.pos.y, z: op.pos.z },
          groupId,
          reason: "expected_old_state_mismatch",
          oldStateStr,
          attemptedStateStr,
        });
        continue;
      }
    } else if (policy === "replace_matching" && curSpec === null) {
      blockedByPolicyCount++;
      gs.blockedByPolicy++;
      gs.blockedOps++;
      pushRejectedOp({
        pos: { x: op.pos.x, y: op.pos.y, z: op.pos.z },
        groupId,
        reason: "policy_replace_matching",
        oldStateStr,
        attemptedStateStr,
      });
      continue;
    }

    // Same-value no-op check (includes canonical air-on-air = 0-change no-op!)
    if (
      (effectivePresence === VoxelPresence.AIR && curSpec === null) ||
      (effectivePresence === VoxelPresence.BLOCK && curSpec !== null && nextSpec !== null && curSpec.stateStr === nextSpec.stateStr)
    ) {
      noOpSameValueCount++;
      gs.appliedOps++;
      continue;
    }

    // Apply direct voxel edit
    if (effectivePresence === VoxelPresence.AIR) {
      presence[idx] = VoxelPresence.AIR;
      paletteIndices[idx] = interner.getAirIndex();
      requestedDirectStateByIndex.set(idx, {
        stateStr: "AIR",
        spec: null,
        groupId,
        basePos: { x: op.pos.x, y: op.pos.y, z: op.pos.z },
      });
    } else if (nextSpec) {
      presence[idx] = VoxelPresence.BLOCK;
      paletteIndices[idx] = interner.intern(nextSpec);
      requestedDirectStateByIndex.set(idx, {
        stateStr: nextSpec.stateStr,
        spec: nextSpec,
        groupId,
        basePos: { x: op.pos.x, y: op.pos.y, z: op.pos.z },
      });
    }

    explicitIndices.add(idx);
    let gidList = groupIdsByIndex.get(idx);
    if (!gidList) {
      gidList = [];
      groupIdsByIndex.set(idx, gidList);
    }
    if (!gidList.includes(groupId)) gidList.push(groupId);
    appliedDirectCount++;
    gs.appliedOps++;
  }

  const groupStats: Record<string, GroupMaterializeStats> = {};
  for (const [gid, gs] of groupStatsMutable.entries()) {
    groupStats[gid] = { ...gs };
  }

  // 5. Run previewable indirect connection-family settlement
  const directIr: CanonicalVoxelIR = { ...expandedBase, palette, presence, paletteIndices };
  const settled = settleIndirectConnections({
    baseIr: expandedBase,
    directIr,
    explicitChangedIndices: explicitIndices,
    permissionMask: expMask,
    lockReasons: expReasons,
    observerWatchedIndices: expObsWatched,
    wallSignalColumnIndices: expWallSignal,
    boundaryTruncated: options.boundaryTruncated ?? false,
    maxWallColumnHeight: options.maxWallColumnHeight ?? 128,
    groupIdsByIndex,
    snapshot: mcSnapshot,
  });

  const combinedEdited = new Set<number>(explicitIndices);
  for (const di of settled.derivedIndices) combinedEdited.add(di);

  let outIr = normalizeTransientStates(settled.ir, combinedEdited);

  let modifiedCandidateStateCount = 0;
  const modifiedCandidateSamples: ModifiedCandidateSample[] = [];
  for (const [idx, req] of requestedDirectStateByIndex.entries()) {
    const finalSpec =
      outIr.presence[idx] === VoxelPresence.BLOCK
        ? outIr.palette[outIr.paletteIndices[idx]!]!
        : null;
    const finalStr = finalSpec ? finalSpec.stateStr : "AIR";
    if (finalStr !== req.stateStr) {
      // Wave 4A Task 1: When a script op (`producer === "script_apply"`) OMITTED auto-settled connection properties
      // (stairs `shape`, fences/panes/iron_bars `north/south/east/west`, walls `north/south/east/west/up`),
      // settling them via `settleIndirectConnections` is expected behavior — NEVER count as a modified-candidate failure!
      // External patches/full litematics and scripts that EXPLICITLY passed a wrong connection prop STILL fail P0-03!
      if (
        patchArtifact.producer === "script_apply" &&
        req.spec !== null &&
        finalSpec !== null &&
        isOmittedConnectionAutoSettlement(req.spec, finalSpec)
      ) {
        continue;
      }
      modifiedCandidateStateCount++;
      if (modifiedCandidateSamples.length < MAX_MODIFIED_CANDIDATE_SAMPLES) {
        modifiedCandidateSamples.push({
          pos: req.basePos,
          groupId: req.groupId,
          requestedStateStr: req.stateStr,
          materializedStateStr: finalStr,
        });
      }
    }
  }

  // Shift pausedRiskBranches back into base-anchored coordinates
  const baseAnchoredRiskBranches: IndirectRiskBranch[] = settled.pausedRiskBranches.map((b) => ({
    ...b,
    triggerPos: {
      x: b.triggerPos.x - padNegX,
      y: b.triggerPos.y - padNegY,
      z: b.triggerPos.z - padNegZ,
    },
    affectedPos: {
      x: b.affectedPos.x - padNegX,
      y: b.affectedPos.y - padNegY,
      z: b.affectedPos.z - padNegZ,
    },
  }));

  let finalOffset: Vec3 = { x: padNegX, y: padNegY, z: padNegZ };
  let finalEdited = combinedEdited;
  let finalExplicit = explicitIndices;
  let finalDerived = settled.derivedIndices;

  // 6. Auto tight-trim unused all-air outer slices when expanded
  if (expandedBase !== baseIr) {
    const preserveBounds = {
      min: { x: padNegX, y: padNegY, z: padNegZ },
      max: { x: padNegX + baseIr.size.x - 1, y: padNegY + baseIr.size.y - 1, z: padNegZ + baseIr.size.z - 1 },
    };
    const { ir: trimmedIr, trimmedNeg } = trimAirBounds(outIr, preserveBounds);
    if (trimmedIr !== outIr) {
      const remapSet = (src: ReadonlySet<number>): Set<number> => {
        const dst = new Set<number>();
        for (const ei of src) {
          const p = coordsFromIndex(ei, outIr.size);
          const nx = p.x - trimmedNeg.x;
          const ny = p.y - trimmedNeg.y;
          const nz = p.z - trimmedNeg.z;
          if (
            nx >= 0 &&
            ny >= 0 &&
            nz >= 0 &&
            nx < trimmedIr.size.x &&
            ny < trimmedIr.size.y &&
            nz < trimmedIr.size.z
          ) {
            dst.add(voxelIndex(nx, ny, nz, trimmedIr.size));
          }
        }
        return dst;
      };
      finalEdited = remapSet(combinedEdited);
      finalExplicit = remapSet(explicitIndices);
      finalDerived = remapSet(settled.derivedIndices);
      outIr = trimmedIr;
      finalOffset = {
        x: padNegX - trimmedNeg.x,
        y: padNegY - trimmedNeg.y,
        z: padNegZ - trimmedNeg.z,
      };
    }
  }

  // 7. Zero Silent Alteration PASS accounting (P0-02 & P0-03)
  const allowImplicitNorm = Boolean(options.allowImplicitStateNormalization);
  const blockedOpsCount = blockedByLockCount + blockedByPolicyCount + invalidBlockStateCount;
  const unverifiedReasons: string[] = [];
  if (preSkippedCount > 0) unverifiedReasons.push(`PRE_SKIPPED_OPS:${preSkippedCount}`);
  if (blockedByLockCount > 0) unverifiedReasons.push(`BLOCKED_BY_LOCK:${blockedByLockCount}`);
  if (blockedByPolicyCount > 0) unverifiedReasons.push(`BLOCKED_BY_POLICY:${blockedByPolicyCount}`);
  if (invalidBlockStateCount > 0) unverifiedReasons.push(`INVALID_BLOCK_STATE:${invalidBlockStateCount}`);
  if (modifiedCandidateStateCount > 0 && !allowImplicitNorm) {
    unverifiedReasons.push(`MODIFIED_CANDIDATE_STATES:${modifiedCandidateStateCount}`);
  }
  if (baseAnchoredRiskBranches.length > 0) {
    const kinds = [...new Set(baseAnchoredRiskBranches.map((b) => b.kind))].sort().join(",");
    unverifiedReasons.push(`PAUSED_RISK_BRANCHES:${baseAnchoredRiskBranches.length}(${kinds})`);
  }
  for (const md of missingDependencies) {
    unverifiedReasons.push(`MISSING_GROUP_DEPENDENCY:${md.groupId}->${md.missingDepIds.join(",")}`);
  }

  const allRequestedPromisesMet =
    blockedOpsCount === 0 &&
    preSkippedCount === 0 &&
    (allowImplicitNorm || modifiedCandidateStateCount === 0) &&
    baseAnchoredRiskBranches.length === 0 &&
    missingDependencies.length === 0;

  const resultSiteDigest = computeSiteIdentityDigest(
    outIr,
    expectedBaseSite.sourceFileSha256,
    expectedBaseSite.dimensionId,
  ).compositeDigest;

  const impact: PatchMaterializationImpact = {
    requestedOpCount,
    appliedDirectCount,
    preSkippedCount,
    blockedByLockCount,
    blockedByPolicyCount,
    invalidBlockStateCount,
    noOpSameValueCount,
    modifiedCandidateStateCount,
    derivedIndirectCount: settled.derivedIndirectCount,
    explicitNetChangedCount: settled.explicitNetChangedCount,
    indirectNetChangedCount: settled.indirectNetChangedCount,
    pausedRiskBranches: baseAnchoredRiskBranches,
    allRequestedPromisesMet,
    resultSiteDigest,
    unverifiedReasons,
    rejectedOpsSample,
    modifiedCandidateSamples,
  };

  return {
    ir: outIr,
    editedIndices: finalEdited,
    explicitIndices: finalExplicit,
    derivedIndices: finalDerived,
    blockedOpsCount,
    invalidBlockStateCount,
    blockedByLockCount,
    blockedByPolicyCount,
    groupStats,
    baseOffset: finalOffset,
    activeGroupIds,
    missingDependencies,
    impact,
  };
}

function collectTransitiveDependentGroups(
  groupIdToRemove: string,
  remainingGroupIds: ReadonlySet<string>,
  dependsOnByGroupId?: ReadonlyMap<string, readonly string[]>,
): string[] {
  if (!dependsOnByGroupId || dependsOnByGroupId.size === 0) return [];
  const removed = new Set<string>([groupIdToRemove]);
  const affected = new Set<string>();
  let progress = true;
  while (progress) {
    progress = false;
    for (const gid of remainingGroupIds) {
      if (affected.has(gid)) continue;
      const deps = dependsOnByGroupId.get(gid);
      if (deps && deps.some((d) => removed.has(d))) {
        affected.add(gid);
        removed.add(gid);
        progress = true;
      }
    }
  }
  return [...affected].sort();
}

function computeAbsoluteMissingDependencies(
  keepIds: ReadonlySet<string>,
  dependsOnByGroupId?: ReadonlyMap<string, readonly string[]>,
): {
  readonly missingDependencies: Array<{ readonly groupId: string; readonly missingDepIds: readonly string[] }>;
  readonly unmetByDepGroupIds: Set<string>;
} {
  const missingDependencies: Array<{ readonly groupId: string; readonly missingDepIds: readonly string[] }> = [];
  const unmetByDepGroupIds = new Set<string>();
  if (!dependsOnByGroupId || dependsOnByGroupId.size === 0) {
    return { missingDependencies, unmetByDepGroupIds };
  }

  for (const gid of [...keepIds].sort()) {
    const missing = new Set<string>();
    const visited = new Set<string>([gid]);
    const queue: string[] = [...(dependsOnByGroupId.get(gid) ?? [])];
    let qh = 0;
    while (qh < queue.length) {
      const depId = queue[qh++]!;
      if (!keepIds.has(depId)) {
        missing.add(depId);
        continue;
      }
      if (visited.has(depId)) continue;
      visited.add(depId);
      const transitive = dependsOnByGroupId.get(depId);
      if (transitive) {
        for (const t of transitive) queue.push(t);
      }
    }
    if (missing.size > 0) {
      missingDependencies.push({ groupId: gid, missingDepIds: [...missing].sort() });
      unmetByDepGroupIds.add(gid);
    }
  }
  return { missingDependencies, unmetByDepGroupIds };
}

export interface ScriptExecutionSummary {
  readonly blockedOpsCount: number;
  readonly preSkippedCount: number;
  readonly invalidBlockStateCount: number;
  readonly blockedByLockCount: number;
  readonly blockedByPolicyCount: number;
  readonly rejectedOpsSample?: readonly RejectedOpDetail[];
}

/**
 * Stateless pure materialization (D-15 / D-16 / Wave 2.5):
 * - Automatically expands `baseIr` + locks cleanly when ops extend outside `0..baseIr.size-1` (anchor-preserving negative coords!)
 * - Enforces unified volume budget + bounded Uint16 palette interning (zero wraparound)
 * - Preserves exact cross-group re-entry call order via `sequence`, canonicalizes air IDs, blocks UNSET/SKIP writes
 * - Enforces 4-tier lock firewall (`RED`/`YELLOW`/`ORANGE_RESKIN` via `canReskinLockedVoxel`) + 3-state WritePolicy
 * - Runs hard-clamped 2-hop `updateShape` & normalizes transient states ONLY on edited voxels
 * - Auto tight-trims unused all-air expanded outer planes (updating `negativeShift` & `baseOffset`!) so Litematica shows zero air-demolition red boxes.
 */
export function materialize(
  baseSnapshot: BaseAnalysisSnapshot,
  baseIr: CanonicalVoxelIR,
  groups: readonly IntentPatchGroup[],
  enabledGroupIds?: ReadonlySet<string>,
  lockResult?: LockComputationResult,
  mcSnapshot: McVersionSnapshot = loadVersionSnapshot(baseIr.dataVersion),
): MaterializeResult {
  const activeGroups = [...groups]
    .filter((g) => !enabledGroupIds || enabledGroupIds.has(g.groupId))
    .sort((a, b) => a.order - b.order || a.groupId.localeCompare(b.groupId));

  // Compute needed outward padding from active ops (all ops remain anchored in original baseIr coordinates!)
  let padNegX = 0, padPosX = 0, padNegY = 0, padPosY = 0, padNegZ = 0, padPosZ = 0;
  for (const g of activeGroups) {
    for (const op of g.ops) {
      if (!Number.isSafeInteger(op.pos.x) || !Number.isSafeInteger(op.pos.y) || !Number.isSafeInteger(op.pos.z)) {
        continue;
      }
      if (op.pos.x < 0) padNegX = Math.max(padNegX, -op.pos.x);
      if (op.pos.x >= baseIr.size.x) padPosX = Math.max(padPosX, op.pos.x - baseIr.size.x + 1);
      if (op.pos.y < 0) padNegY = Math.max(padNegY, -op.pos.y);
      if (op.pos.y >= baseIr.size.y) padPosY = Math.max(padPosY, op.pos.y - baseIr.size.y + 1);
      if (op.pos.z < 0) padNegZ = Math.max(padNegZ, -op.pos.z);
      if (op.pos.z >= baseIr.size.z) padPosZ = Math.max(padPosZ, op.pos.z - baseIr.size.z + 1);
    }
  }

  const targetExpandedSize = {
    x: baseIr.size.x + padNegX + padPosX,
    y: baseIr.size.y + padNegY + padPosY,
    z: baseIr.size.z + padNegZ + padPosZ,
  };
  assertValidVolumeBudget(targetExpandedSize, DEFAULT_MAX_VOXELS, "materialize");

  const expandedBase =
    padNegX > 0 || padPosX > 0 || padNegY > 0 || padPosY > 0 || padNegZ > 0 || padPosZ > 0
      ? expandVolumeBounds(
          baseIr,
          { negX: padNegX, posX: padPosX, negY: padNegY, posY: padPosY, negZ: padNegZ, posZ: padPosZ },
          DEFAULT_MAX_VOXELS,
        )
      : baseIr;
  const { size } = expandedBase;
  const vol = size.x * size.y * size.z;

  // Map base permission mask, lock reasons, and observer-watched indices into expanded space
  const baseLock = lockResult ?? computeTopologicalPermissionMask(baseIr, mcSnapshot);
  const expMask = new Uint8Array(vol); // expanded outside space defaults to GREEN (0)
  const expReasons = new Map<number, string>();
  const expObsWatched = new Set<number>();

  if (expandedBase === baseIr) {
    expMask.set(baseSnapshot.permissionMask);
    for (const [k, v] of baseLock.lockReasons.entries()) expReasons.set(k, v);
    for (const oi of baseLock.observerWatchedIndices) expObsWatched.add(oi);
  } else {
    for (let y = 0; y < baseIr.size.y; y++) {
      for (let z = 0; z < baseIr.size.z; z++) {
        for (let x = 0; x < baseIr.size.x; x++) {
          const bi = voxelIndex(x, y, z, baseIr.size);
          const ei = voxelIndex(x + padNegX, y + padNegY, z + padNegZ, size);
          expMask[ei] = baseSnapshot.permissionMask[bi]!;
          const r = baseLock.lockReasons.get(bi);
          if (r !== undefined) expReasons.set(ei, r);
          if (baseLock.observerWatchedIndices.has(bi)) expObsWatched.add(ei);
        }
      }
    }
  }

  const presence = new Uint8Array(expandedBase.presence);
  const palette = [...expandedBase.palette];
  const paletteIndices = new Uint16Array(expandedBase.paletteIndices);
  const interner = createBoundedPaletteInterner(palette, paletteIndices, presence);

  const editedIndices = new Set<number>();
  let blockedOpsCount = 0;
  let invalidBlockStateCount = 0;
  let blockedByLockCount = 0;
  let blockedByPolicyCount = 0;
  const groupStatsMutable = new Map<
    string,
    {
      groupId: string;
      totalOps: number;
      appliedOps: number;
      blockedOps: number;
      blockedByLock: number;
      blockedByPolicy: number;
      invalidBlockStates: number;
    }
  >();

  interface FlattenedIntentOp {
    readonly groupId: string;
    readonly op: VoxelEditOp;
    readonly groupIdx: number;
    readonly opIdx: number;
    readonly seq: number | undefined;
  }
  const flattenedOps: FlattenedIntentOp[] = [];
  let hasAnySequence = false;

  for (let gi = 0; gi < activeGroups.length; gi++) {
    const g = activeGroups[gi]!;
    if (!groupStatsMutable.has(g.groupId)) {
      groupStatsMutable.set(g.groupId, {
        groupId: g.groupId,
        totalOps: 0,
        appliedOps: 0,
        blockedOps: 0,
        blockedByLock: 0,
        blockedByPolicy: 0,
        invalidBlockStates: 0,
      });
    }
    for (let oi = 0; oi < g.ops.length; oi++) {
      const op = g.ops[oi]!;
      const rawSeq = (op as SequencedVoxelEditOp).sequence;
      const seq = typeof rawSeq === "number" && Number.isFinite(rawSeq) ? rawSeq : undefined;
      if (seq !== undefined) hasAnySequence = true;
      flattenedOps.push({ groupId: g.groupId, op, groupIdx: gi, opIdx: oi, seq });
    }
  }
  if (hasAnySequence) {
    flattenedOps.sort(
      (a, b) =>
        (a.seq ?? Number.POSITIVE_INFINITY) - (b.seq ?? Number.POSITIVE_INFINITY) ||
        a.groupIdx - b.groupIdx ||
        a.opIdx - b.opIdx,
    );
  }

  for (const item of flattenedOps) {
    const { groupId, op } = item;
    const gs = groupStatsMutable.get(groupId)!;
    gs.totalOps++;
    if (!Number.isSafeInteger(op.pos.x) || !Number.isSafeInteger(op.pos.y) || !Number.isSafeInteger(op.pos.z)) {
      invalidBlockStateCount++;
      blockedOpsCount++;
      gs.invalidBlockStates++;
      gs.blockedOps++;
      continue;
    }
    const ex = op.pos.x + padNegX;
    const ey = op.pos.y + padNegY;
    const ez = op.pos.z + padNegZ;
    if (ex < 0 || ey < 0 || ez < 0 || ex >= size.x || ey >= size.y || ez >= size.z) {
      blockedOpsCount++;
      gs.blockedOps++;
      continue;
    }

    let effectivePresence: VoxelPresenceValue = op.presence;
    let nextSpec: BlockStateSpec | null = null;
    if (op.presence === VoxelPresence.BLOCK) {
      if (!op.state || !isValidBlockState(mcSnapshot, op.state)) {
        invalidBlockStateCount++;
        blockedOpsCount++;
        gs.invalidBlockStates++;
        gs.blockedOps++;
        continue;
      }
      if (isCanonicalAirBlockId(op.state.blockId)) {
        effectivePresence = VoxelPresence.AIR;
        nextSpec = null;
      } else {
        nextSpec = op.state;
      }
    }

    const idx = voxelIndex(ex, ey, ez, size);
    const curPresence = presence[idx]!;
    if (curPresence === VoxelPresence.UNSET || curPresence === VoxelPresence.SKIP) {
      blockedByLockCount++;
      blockedOpsCount++;
      gs.blockedByLock++;
      gs.blockedOps++;
      continue;
    }

    const perm = expMask[idx]! as PermissionCodeValue;
    const curSpec = curPresence === VoxelPresence.BLOCK ? palette[paletteIndices[idx]!]! : null;

    // 4-tier lock firewall (RED immutable; ORANGE_RESKIN & YELLOW mob enclosure checked via strict whitelist!)
    if (!canReskinLockedVoxel(perm, expReasons.get(idx), curSpec, nextSpec, mcSnapshot)) {
      blockedByLockCount++;
      blockedOpsCount++;
      gs.blockedByLock++;
      gs.blockedOps++;
      continue;
    }

    const policy: WritePolicy = op.writePolicy ?? "green_replace";
    if (policy === "air_only" && curSpec !== null) {
      blockedByPolicyCount++;
      blockedOpsCount++;
      gs.blockedByPolicy++;
      gs.blockedOps++;
      continue;
    }
    if (policy === "replace_matching") {
      if (op.expectedBlockId) {
        if (curSpec?.blockId !== op.expectedBlockId) {
          blockedByPolicyCount++;
          blockedOpsCount++;
          gs.blockedByPolicy++;
          gs.blockedOps++;
          continue;
        }
      } else if (curSpec === null) {
        blockedByPolicyCount++;
        blockedOpsCount++;
        gs.blockedByPolicy++;
        gs.blockedOps++;
        continue;
      }
    }

    if (effectivePresence === VoxelPresence.AIR) {
      if (curSpec === null) {
        gs.appliedOps++;
        continue;
      }
      presence[idx] = VoxelPresence.AIR;
      paletteIndices[idx] = interner.getAirIndex();
      editedIndices.add(idx);
      gs.appliedOps++;
    } else if (effectivePresence === VoxelPresence.BLOCK && nextSpec) {
      presence[idx] = VoxelPresence.BLOCK;
      paletteIndices[idx] = interner.intern(nextSpec);
      editedIndices.add(idx);
      gs.appliedOps++;
    }
  }

  const groupStats: Record<string, GroupMaterializeStats> = {};
  for (const [gid, gs] of groupStatsMutable.entries()) {
    groupStats[gid] = { ...gs };
  }

  let outIr: CanonicalVoxelIR = { ...expandedBase, palette, presence, paletteIndices };
  outIr = postEditSnap2Hop(outIr, editedIndices, expMask, expObsWatched, mcSnapshot);
  outIr = normalizeTransientStates(outIr, editedIndices);

  let finalOffset: Vec3 = { x: padNegX, y: padNegY, z: padNegZ };
  let finalEdited = editedIndices;

  // Auto tight-trim unused all-air outer slices when expanded (never shrinks below original baseIr!)
  if (expandedBase !== baseIr) {
    const preserveBounds = {
      min: { x: padNegX, y: padNegY, z: padNegZ },
      max: { x: padNegX + baseIr.size.x - 1, y: padNegY + baseIr.size.y - 1, z: padNegZ + baseIr.size.z - 1 },
    };
    const { ir: trimmedIr, trimmedNeg } = trimAirBounds(outIr, preserveBounds);
    if (trimmedIr !== outIr) {
      const remapped = new Set<number>();
      for (const ei of editedIndices) {
        const p = coordsFromIndex(ei, outIr.size);
        const nx = p.x - trimmedNeg.x, ny = p.y - trimmedNeg.y, nz = p.z - trimmedNeg.z;
        if (nx >= 0 && ny >= 0 && nz >= 0 && nx < trimmedIr.size.x && ny < trimmedIr.size.y && nz < trimmedIr.size.z) {
          remapped.add(voxelIndex(nx, ny, nz, trimmedIr.size));
        }
      }
      outIr = trimmedIr;
      finalEdited = remapped;
      finalOffset = {
        x: padNegX - trimmedNeg.x,
        y: padNegY - trimmedNeg.y,
        z: padNegZ - trimmedNeg.z,
      };
    }
  }

  return {
    ir: outIr,
    editedIndices: finalEdited,
    blockedOpsCount,
    invalidBlockStateCount,
    blockedByLockCount,
    blockedByPolicyCount,
    groupStats,
    baseOffset: finalOffset,
  };
}

/**
 * Trial-revert verification (D-15 / D-16 / D-20): removes `groupIdToRemove`, re-runs `materialize()` on remaining groups,
 * reuses optional `precomputedFullMat` to eliminate redundant full-build materialization, and diffs only
 * edited + 2-hop candidate coordinates instead of scanning the full 3D bounding box.
 */
export function trialRevertGroup(
  baseSnapshot: BaseAnalysisSnapshot,
  baseIr: CanonicalVoxelIR,
  groups: readonly IntentPatchGroup[],
  groupIdToRemove: string,
  lockResult?: LockComputationResult,
  mcSnapshot: McVersionSnapshot = loadVersionSnapshot(baseIr.dataVersion),
  precomputedBeforeMat?: MaterializeResult,
  options?: {
    readonly currentlyEnabledGroupIds?: ReadonlySet<string>;
    readonly bannedBlockIds?: readonly string[];
    readonly dependsOnByGroupId?: ReadonlyMap<string, readonly string[]>;
  },
): TrialRevertDetailedResult {
  const beforeIds = options?.currentlyEnabledGroupIds
    ? new Set(groups.map((g) => g.groupId).filter((id) => options.currentlyEnabledGroupIds!.has(id)))
    : new Set(groups.map((g) => g.groupId));
  const beforeMat =
    precomputedBeforeMat ?? materialize(baseSnapshot, baseIr, groups, beforeIds, lockResult, mcSnapshot);
  const keepIds = new Set([...beforeIds].filter((id) => id !== groupIdToRemove));
  const revertedMat = materialize(baseSnapshot, baseIr, groups, keepIds, lockResult, mcSnapshot);

  // Compare in original base-anchored coordinates strictly across edited + 2-hop updateShape candidates
  const fOff = beforeMat.baseOffset;
  const rOff = revertedMat.baseOffset;

  const stateAt = (ir: CanonicalVoxelIR, off: Vec3, x: number, y: number, z: number): string => {
    const ix = x + off.x, iy = y + off.y, iz = z + off.z;
    if (ix < 0 || iy < 0 || iz < 0 || ix >= ir.size.x || iy >= ir.size.y || iz >= ir.size.z) return "AIR";
    const i = voxelIndex(ix, iy, iz, ir.size);
    return ir.presence[i] === VoxelPresence.BLOCK ? ir.palette[ir.paletteIndices[i]!]!.stateStr : "AIR";
  };

  const candidates = new Map<string, Vec3>();
  const addCoord = (x: number, y: number, z: number) => {
    const k = posKey(x, y, z);
    if (!candidates.has(k)) candidates.set(k, { x, y, z });
  };
  const addWith2Hop = (x: number, y: number, z: number) => {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dz = -2; dz <= 2; dz++) {
        for (let dx = -2; dx <= 2; dx++) {
          if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) <= 2) {
            addCoord(x + dx, y + dy, z + dz);
          }
        }
      }
    }
  };

  const removedOwnKeys = new Set<string>();
  const remainingOwnKeys = new Set<string>();
  const removedGroup = groups.find((g) => g.groupId === groupIdToRemove);
  if (removedGroup && beforeIds.has(groupIdToRemove)) {
    for (const op of removedGroup.ops) {
      removedOwnKeys.add(posKey(op.pos.x, op.pos.y, op.pos.z));
      addWith2Hop(op.pos.x, op.pos.y, op.pos.z);
    }
  }
  for (const g of groups) {
    if (!keepIds.has(g.groupId)) continue;
    for (const op of g.ops) remainingOwnKeys.add(posKey(op.pos.x, op.pos.y, op.pos.z));
  }
  for (const fi of beforeMat.editedIndices) {
    const p = coordsFromIndex(fi, beforeMat.ir.size);
    addCoord(p.x - fOff.x, p.y - fOff.y, p.z - fOff.z);
  }
  for (const ri of revertedMat.editedIndices) {
    const p = coordsFromIndex(ri, revertedMat.ir.size);
    addCoord(p.x - rOff.x, p.y - rOff.y, p.z - rOff.z);
  }

  let impacted = 0;
  let removedGroupChangedVoxels = 0;
  for (const [k, p] of candidates.entries()) {
    if (stateAt(beforeMat.ir, fOff, p.x, p.y, p.z) !== stateAt(revertedMat.ir, rOff, p.x, p.y, p.z)) {
      if (removedOwnKeys.has(k) && !remainingOwnKeys.has(k)) {
        removedGroupChangedVoxels++;
      } else {
        impacted++;
      }
    }
  }

  // P0-06: Compute ABSOLUTE remaining promises against ALL remaining enabled groups' ops, full dependsOnGroupIds closure, and offline audit!
  let unmetRemainingOpsCount = 0;
  const unmetGroupSet = new Set<string>();
  for (const gid of keepIds) {
    const afterStat = revertedMat.groupStats?.[gid];
    if (!afterStat) continue;
    if (afterStat.blockedOps > 0) {
      unmetRemainingOpsCount += afterStat.blockedOps;
      unmetGroupSet.add(gid);
    }
  }
  const affectedDependentGroupIds = collectTransitiveDependentGroups(
    groupIdToRemove,
    keepIds,
    options?.dependsOnByGroupId,
  );
  const { missingDependencies, unmetByDepGroupIds } = computeAbsoluteMissingDependencies(
    keepIds,
    options?.dependsOnByGroupId,
  );
  for (const depGid of affectedDependentGroupIds) unmetGroupSet.add(depGid);
  for (const depGid of unmetByDepGroupIds) unmetGroupSet.add(depGid);
  const finalUnmetGroupIds = [...unmetGroupSet].sort();

  const audit = auditSurvival(baseIr, revertedMat.ir, baseSnapshot, revertedMat.editedIndices, mcSnapshot, {
    baseOffset: revertedMat.baseOffset,
    ...(options?.bannedBlockIds ? { bannedBlockIds: options.bannedBlockIds } : {}),
  });

  const unverifiedReasons: string[] = [];
  if (revertedMat.blockedOpsCount > 0) unverifiedReasons.push(`BLOCKED_OPS:${revertedMat.blockedOpsCount}`);
  for (const md of missingDependencies) {
    unverifiedReasons.push(`MISSING_GROUP_DEPENDENCY:${md.groupId}->${md.missingDepIds.join(",")}`);
  }
  if (!audit.offline_checks.passed) {
    unverifiedReasons.push(`OFFLINE_AUDIT_FAILED:${audit.offline_checks.new_regressions.length}`);
  }

  const remainingPromisesMet =
    revertedMat.blockedOpsCount === 0 &&
    unmetRemainingOpsCount === 0 &&
    finalUnmetGroupIds.length === 0 &&
    missingDependencies.length === 0 &&
    audit.offline_checks.passed;

  const canRevertIndependently = remainingPromisesMet;
  const minimalCascadeGroupIds = [...new Set([groupIdToRemove, ...affectedDependentGroupIds])].sort();
  let remainingBuildDeliverable = canRevertIndependently;
  if (!canRevertIndependently && affectedDependentGroupIds.length > 0) {
    const cascadeSet = new Set(minimalCascadeGroupIds);
    const cascadeKeepIds = new Set([...beforeIds].filter((id) => !cascadeSet.has(id)));
    const { missingDependencies: cascadeMissing } = computeAbsoluteMissingDependencies(
      cascadeKeepIds,
      options?.dependsOnByGroupId,
    );
    if (cascadeMissing.length === 0) {
      const cascadeMat = materialize(baseSnapshot, baseIr, groups, cascadeKeepIds, lockResult, mcSnapshot);
      if (cascadeMat.blockedOpsCount === 0) {
        const cascadeAudit = auditSurvival(baseIr, cascadeMat.ir, baseSnapshot, cascadeMat.editedIndices, mcSnapshot, {
          baseOffset: cascadeMat.baseOffset,
          ...(options?.bannedBlockIds ? { bannedBlockIds: options.bannedBlockIds } : {}),
        });
        remainingBuildDeliverable = cascadeAudit.offline_checks.passed;
      }
    }
  }

  return {
    removedGroupId: groupIdToRemove,
    impactedRemainingVoxels: impacted,
    removedGroupChangedVoxels,
    newRegressions: audit.offline_checks.new_regressions,
    activeGroupIdsBefore: [...beforeIds],
    activeGroupIdsAfter: [...keepIds],
    remainingPromisesMet,
    canRevertIndependently,
    minimalCascadeGroupIds,
    remainingBuildDeliverable,
    unmetRemainingOpsCount,
    unmetRemainingGroupIds: finalUnmetGroupIds,
    affectedDependentGroupIds,
    missingDependencies,
    unverifiedReasons,
  };
}

/**
 * Dependency-aware trial-revert operating directly on a verified `GroupedPatchArtifact`
 * (zero script re-execution; tracks declared `dependsOnGroupIds` + indirect settlement + op-level promises).
 */
export function trialRevertGroupedPatch(
  baseSnapshot: BaseAnalysisSnapshot,
  baseIr: CanonicalVoxelIR,
  patchArtifact: GroupedPatchArtifact,
  groupIdToRemove: string,
  lockResult?: LockComputationResult,
  mcSnapshot: McVersionSnapshot = loadVersionSnapshot(baseIr.dataVersion),
  precomputedBeforeMat?: MaterializeResult,
  options?: {
    readonly baseSiteIdentity?: SiteIdentityDigest;
    readonly sourceFileSha256?: string;
    readonly currentlyEnabledGroupIds?: ReadonlySet<string>;
    readonly bannedBlockIds?: readonly string[];
    readonly boundaryTruncated?: boolean;
  },
): TrialRevertDetailedResult {
  const beforeIds = options?.currentlyEnabledGroupIds
    ? new Set(
        patchArtifact.groups
          .map((g) => g.groupId)
          .filter((id) => options.currentlyEnabledGroupIds!.has(id)),
      )
    : new Set(patchArtifact.groups.map((g) => g.groupId));
  const keepIds = new Set([...beforeIds].filter((id) => id !== groupIdToRemove));

  const commonPatchOpts: MaterializeGroupedPatchOptions = {
    ...(options?.baseSiteIdentity ? { baseSiteIdentity: options.baseSiteIdentity } : {}),
    ...(options?.sourceFileSha256 ? { sourceFileSha256: options.sourceFileSha256 } : {}),
    ...(options?.boundaryTruncated !== undefined ? { boundaryTruncated: options.boundaryTruncated } : {}),
    snapshot: mcSnapshot,
  };
  const beforeMat =
    precomputedBeforeMat ??
    materializeGroupedPatch(baseIr, patchArtifact, lockResult, {
      ...commonPatchOpts,
      enabledGroupIds: beforeIds,
    });
  const revertedMat = materializeGroupedPatch(baseIr, patchArtifact, lockResult, {
    ...commonPatchOpts,
    enabledGroupIds: keepIds,
  });

  const fOff = beforeMat.baseOffset;
  const rOff = revertedMat.baseOffset;
  const stateAt = (ir: CanonicalVoxelIR, off: Vec3, x: number, y: number, z: number): string => {
    const ix = x + off.x;
    const iy = y + off.y;
    const iz = z + off.z;
    if (ix < 0 || iy < 0 || iz < 0 || ix >= ir.size.x || iy >= ir.size.y || iz >= ir.size.z) return "AIR";
    const i = voxelIndex(ix, iy, iz, ir.size);
    return ir.presence[i] === VoxelPresence.BLOCK ? ir.palette[ir.paletteIndices[i]!]!.stateStr : "AIR";
  };

  const candidates = new Map<string, Vec3>();
  const addCoord = (x: number, y: number, z: number) => {
    const k = posKey(x, y, z);
    if (!candidates.has(k)) candidates.set(k, { x, y, z });
  };
  const addWith2Hop = (x: number, y: number, z: number) => {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dz = -2; dz <= 2; dz++) {
        for (let dx = -2; dx <= 2; dx++) {
          if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) <= 2) {
            addCoord(x + dx, y + dy, z + dz);
          }
        }
      }
    }
  };

  const removedOwnKeys = new Set<string>();
  const remainingOwnKeys = new Set<string>();
  const removedGroup = patchArtifact.groups.find((g) => g.groupId === groupIdToRemove);
  if (removedGroup && beforeIds.has(groupIdToRemove)) {
    for (const op of removedGroup.ops) {
      removedOwnKeys.add(posKey(op.pos.x, op.pos.y, op.pos.z));
      addWith2Hop(op.pos.x, op.pos.y, op.pos.z);
    }
  }
  for (const g of patchArtifact.groups) {
    if (!keepIds.has(g.groupId)) continue;
    for (const op of g.ops) remainingOwnKeys.add(posKey(op.pos.x, op.pos.y, op.pos.z));
  }
  for (const fi of beforeMat.editedIndices) {
    const p = coordsFromIndex(fi, beforeMat.ir.size);
    addCoord(p.x - fOff.x, p.y - fOff.y, p.z - fOff.z);
  }
  for (const ri of revertedMat.editedIndices) {
    const p = coordsFromIndex(ri, revertedMat.ir.size);
    addCoord(p.x - rOff.x, p.y - rOff.y, p.z - rOff.z);
  }

  let impacted = 0;
  let removedGroupChangedVoxels = 0;
  for (const [k, p] of candidates.entries()) {
    if (stateAt(beforeMat.ir, fOff, p.x, p.y, p.z) !== stateAt(revertedMat.ir, rOff, p.x, p.y, p.z)) {
      if (removedOwnKeys.has(k) && !remainingOwnKeys.has(k)) {
        removedGroupChangedVoxels++;
      } else {
        impacted++;
      }
    }
  }

  // P0-06: Compute ABSOLUTE remaining promises against ALL remaining enabled groups' ops, full dependsOnGroupIds closure,
  // revertedMat.impact.allRequestedPromisesMet, and offline audit!
  let unmetRemainingOpsCount = 0;
  const unmetGroupSet = new Set<string>();
  for (const gid of keepIds) {
    const afterStat = revertedMat.groupStats?.[gid];
    if (!afterStat) continue;
    if (afterStat.blockedOps > 0) {
      unmetRemainingOpsCount += afterStat.blockedOps;
      unmetGroupSet.add(gid);
    }
  }

  const dependsOnByGroupId = new Map<string, readonly string[]>();
  for (const g of patchArtifact.groups) {
    if (g.dependsOnGroupIds && g.dependsOnGroupIds.length > 0) {
      dependsOnByGroupId.set(g.groupId, g.dependsOnGroupIds);
    }
  }
  const affectedDependentGroupIds = collectTransitiveDependentGroups(
    groupIdToRemove,
    keepIds,
    dependsOnByGroupId,
  );
  const { missingDependencies, unmetByDepGroupIds } = computeAbsoluteMissingDependencies(
    keepIds,
    dependsOnByGroupId,
  );
  for (const depGid of affectedDependentGroupIds) unmetGroupSet.add(depGid);
  for (const depGid of unmetByDepGroupIds) unmetGroupSet.add(depGid);
  const unmetRemainingGroupIds = [...unmetGroupSet].sort();

  const audit = auditSurvival(baseIr, revertedMat.ir, baseSnapshot, revertedMat.editedIndices, mcSnapshot, {
    baseOffset: revertedMat.baseOffset,
    ...(options?.bannedBlockIds ? { bannedBlockIds: options.bannedBlockIds } : {}),
  });

  const unverifiedReasonSet = new Set<string>(revertedMat.impact.unverifiedReasons);
  for (const md of missingDependencies) {
    unverifiedReasonSet.add(`MISSING_GROUP_DEPENDENCY:${md.groupId}->${md.missingDepIds.join(",")}`);
  }
  if (!audit.offline_checks.passed) {
    unverifiedReasonSet.add(`OFFLINE_AUDIT_FAILED:${audit.offline_checks.new_regressions.length}`);
  }
  const unverifiedReasons = [...unverifiedReasonSet];

  const remainingPromisesMet =
    revertedMat.impact.allRequestedPromisesMet &&
    unmetRemainingOpsCount === 0 &&
    unmetRemainingGroupIds.length === 0 &&
    missingDependencies.length === 0 &&
    revertedMat.impact.pausedRiskBranches.length === 0 &&
    audit.offline_checks.passed;

  const canRevertIndependently = remainingPromisesMet;
  const minimalCascadeGroupIds = [...new Set([groupIdToRemove, ...affectedDependentGroupIds])].sort();
  let remainingBuildDeliverable = canRevertIndependently;
  if (!canRevertIndependently && affectedDependentGroupIds.length > 0) {
    const cascadeSet = new Set(minimalCascadeGroupIds);
    const cascadeKeepIds = new Set([...beforeIds].filter((id) => !cascadeSet.has(id)));
    const { missingDependencies: cascadeMissing } = computeAbsoluteMissingDependencies(
      cascadeKeepIds,
      dependsOnByGroupId,
    );
    if (cascadeMissing.length === 0) {
      const cascadeMat = materializeGroupedPatch(baseIr, patchArtifact, lockResult, {
        ...commonPatchOpts,
        enabledGroupIds: cascadeKeepIds,
      });
      if (cascadeMat.impact.allRequestedPromisesMet && cascadeMat.impact.pausedRiskBranches.length === 0) {
        const cascadeAudit = auditSurvival(baseIr, cascadeMat.ir, baseSnapshot, cascadeMat.editedIndices, mcSnapshot, {
          baseOffset: cascadeMat.baseOffset,
          ...(options?.bannedBlockIds ? { bannedBlockIds: options.bannedBlockIds } : {}),
        });
        remainingBuildDeliverable = cascadeAudit.offline_checks.passed;
      }
    }
  }

  return {
    removedGroupId: groupIdToRemove,
    impactedRemainingVoxels: impacted,
    removedGroupChangedVoxels,
    newRegressions: audit.offline_checks.new_regressions,
    activeGroupIdsBefore: [...beforeIds],
    activeGroupIdsAfter: [...keepIds],
    remainingPromisesMet,
    canRevertIndependently,
    minimalCascadeGroupIds,
    remainingBuildDeliverable,
    unmetRemainingOpsCount,
    unmetRemainingGroupIds,
    affectedDependentGroupIds,
    missingDependencies,
    unverifiedReasons,
  };
}

export interface AutoLightDiagnostics {
  readonly placed: number;
  readonly darkSpotsFound: number;
  readonly darkSpotsBefore?: number;
  readonly darkSpotsAfter?: number;
  readonly skippedReasons: Readonly<Record<string, number>>;
}

export interface ProbeSetResult {
  readonly ok: boolean;
  readonly allowed: boolean;
  readonly reason?: string;
  readonly kind?: "bounds" | "lock" | "policy" | "invalid";
  readonly lockCode: PermissionCodeValue;
  readonly lockReason?: string;
  readonly currentStateStr: string;
  readonly resolvedStateStr?: string;
  readonly humanLabel?: string;
  readonly humanHint?: string;
}

export interface FacadeLocalApi {
  readonly width: number;
  readonly height: number;
  toWorld(u: number, v: number, d?: number): Vec3;
  at(u: number, v: number, d?: number): BlockStateSpec | null;
  baseAt(u: number, v: number, d?: number): BlockStateSpec | null;
  /** Resolves relative facing `"out"|"in"|"left"|"right"` into world cardinal dir! */
  dir(rel: "out" | "in" | "left" | "right"): HorizontalDir;
  set(u: number, v: number, d: number, blockId: string, props?: BlockProperties, policy?: WritePolicy): boolean;
  swap(u: number, v: number, d: number, targetOrWeighted: string | readonly WeightedBlockEntry[], extraProps?: BlockProperties, policy?: WritePolicy): boolean;
  clear(u: number, v: number, d?: number): boolean;
}

/**
 * 5-Layer Programmable Pure-TS Renovation Script Context (`RenoblockScriptContext`, D-11 / D-15 / D-16).
 * - Sparse overlay anchored to original `baseIr` coordinates (`expandBounds` unlocks negative & outer coords natively!)
 * - 4-tier lock-aware (`ORANGE_RESKIN` + `YELLOW` collision-equivalent swaps)
 * - Selection/Palette Wing (`swap`, `pick`, `family`, `colorNear`, `paletteMatch`, `connectedFrom`, `belowRoof`)
 * - Spatial Remodeling Wing (`expandBounds`, `withSymmetry`, `cloneRegion`, `stackRegion`, `moveRegion`, `onFacade`, `geo`, `setDoor`, `setBed`)
 */
export class RenoblockScriptContext {
  readonly base: CanonicalVoxelIR;
  readonly snapshot: BaseAnalysisSnapshot;
  readonly mcSnapshot: McVersionSnapshot;
  private readonly lockReasons: ReadonlyMap<number, string>;
  private readonly overlay = new Map<string, BlockStateSpec | null>();
  private readonly editedByGroup = new Map<string, string>();
  private readonly groups: Array<{ groupId: string; order: number; ops: SequencedVoxelEditOp[] }> = [];
  private activeGroup: { groupId: string; order: number; ops: SequencedVoxelEditOp[] } | null = null;
  private readonly userProtectedBlocks = new Set<string>();
  private readonly rejectedOps: RejectedOpDetail[] = [];
  private opSeq = 0;
  private readonly seed: number;
  private boundsMin: Vec3;
  private boundsMax: Vec3;
  blockedOpsCount = 0;
  preSkippedCount = 0;
  invalidBlockStateCount = 0;
  blockedByLockCount = 0;
  blockedByPolicyCount = 0;
  readonly expandWarnings: string[] = [];
  lastLightDiag: AutoLightDiagnostics = { placed: 0, darkSpotsFound: 0, skippedReasons: {} };

  /** Thin ~15-line pure coordinate samplers (`line3D`, `arch3D`, `bezier3D`, `catenary` -> `Vec3[]`). */
  readonly geo = geoSamplers;

  constructor(
    baseIr: CanonicalVoxelIR,
    snapshot: BaseAnalysisSnapshot,
    seed = 42,
    mcSnapshot: McVersionSnapshot = loadVersionSnapshot(baseIr.dataVersion),
    lockResult?: LockComputationResult,
  ) {
    this.base = baseIr;
    this.snapshot = snapshot;
    this.mcSnapshot = mcSnapshot;
    this.seed = seed;
    this.lockReasons = (
      lockResult ?? computeTopologicalPermissionMask(baseIr, mcSnapshot, { buildProfile: snapshot.buildProfile })
    ).lockReasons;
    this.boundsMin = { x: 0, y: 0, z: 0 };
    this.boundsMax = { x: baseIr.size.x - 1, y: baseIr.size.y - 1, z: baseIr.size.z - 1 };
  }

  // --- Layer 0: Deterministic Seed, Noise, Bounds & Read-Only Queries ---
  rng(salt: number | string): () => number {
    let s = typeof salt === "number" ? salt : 2166136261;
    if (typeof salt === "string") {
      for (let i = 0; i < salt.length; i++) s = Math.imul(s ^ salt.charCodeAt(i), 16777619);
    }
    return createSeededRng((this.seed ^ Math.imul(s >>> 0, 2654435761)) >>> 0);
  }

  noise3D(x: number, y: number, z: number, scale = 0.25): number {
    return deterministicNoise3D(x, y, z, scale, this.seed);
  }

  /**
   * Expands writable bounds outward while keeping script coordinates 100% anchored to original `baseIr` (`0..size-1`).
   * Default horizontal/negY soft cap is <= 8 blocks per side; pass `{ allowLargeExpand: true }` to unlock up to 48 blocks.
   * Upward `+posY` allows up to 96 blocks. Never silently clamps without recording a warning in `expandWarnings`,
   * and enforces a 2,000,000-voxel total volume fuse to prevent runaway OOM typos.
   */
  expandBounds(pad: BoundsPad, opts?: { readonly allowLargeExpand?: boolean }): Bounds3 {
    const hCap = opts?.allowLargeExpand ? 48 : 8;
    const upCap = 96;
    const clampAxis = (name: string, raw: number | undefined, cap: number): number => {
      if (raw !== undefined && !Number.isFinite(raw)) {
        throw new RangeError(`Invalid expandBounds(${name}=${String(raw)}): expected finite number`);
      }
      const req = Math.max(0, Math.trunc(raw ?? 0));
      if (req > cap) {
        this.expandWarnings.push(
          `expandBounds(${name}=${req}) exceeded ${opts?.allowLargeExpand ? "max" : "default"} cap ${cap} -> granted ${cap}` +
            (!opts?.allowLargeExpand && name !== "posY" ? " (pass { allowLargeExpand: true } to unlock up to 48)" : ""),
        );
        return cap;
      }
      return req;
    };
    const negX = clampAxis("negX", pad.negX, hCap);
    const posX = clampAxis("posX", pad.posX, hCap);
    const negZ = clampAxis("negZ", pad.negZ, hCap);
    const posZ = clampAxis("posZ", pad.posZ, hCap);
    const negY = clampAxis("negY", pad.negY, hCap);
    const posY = clampAxis("posY", pad.posY, upCap);
    const nextMin = {
      x: Math.min(this.boundsMin.x, -negX),
      y: Math.min(this.boundsMin.y, -negY),
      z: Math.min(this.boundsMin.z, -negZ),
    };
    const nextMax = {
      x: Math.max(this.boundsMax.x, this.base.size.x - 1 + posX),
      y: Math.max(this.boundsMax.y, this.base.size.y - 1 + posY),
      z: Math.max(this.boundsMax.z, this.base.size.z - 1 + posZ),
    };
    const nextVol = (nextMax.x - nextMin.x + 1) * (nextMax.y - nextMin.y + 1) * (nextMax.z - nextMin.z + 1);
    if (nextVol > 2_000_000) {
      throw new RangeError(
        `VOXEL_LIMIT_EXCEEDED: expandBounds volume fuse exceeded: requested expanded box volume ${nextVol.toLocaleString()} exceeds 2,000,000-voxel safety limit`,
      );
    }
    this.boundsMin = nextMin;
    this.boundsMax = nextMax;
    return this.getBounds();
  }

  getBounds(): Bounds3 {
    return { min: { ...this.boundsMin }, max: { ...this.boundsMax } };
  }

  inBaseBounds(x: number, y: number, z: number): boolean {
    return x >= 0 && y >= 0 && z >= 0 && x < this.base.size.x && y < this.base.size.y && z < this.base.size.z;
  }

  inBounds(x: number, y: number, z: number): boolean {
    return (
      x >= this.boundsMin.x && y >= this.boundsMin.y && z >= this.boundsMin.z &&
      x <= this.boundsMax.x && y <= this.boundsMax.y && z <= this.boundsMax.z
    );
  }

  baseAt(x: number, y: number, z: number): BlockStateSpec | null {
    if (!this.inBaseBounds(x, y, z)) return null;
    const i = voxelIndex(x, y, z, this.base.size);
    return this.base.presence[i] === VoxelPresence.BLOCK ? this.base.palette[this.base.paletteIndices[i]!]! : null;
  }

  currentAt(x: number, y: number, z: number): BlockStateSpec | null {
    if (!this.inBounds(x, y, z)) return null;
    const k = posKey(x, y, z);
    if (this.overlay.has(k)) return this.overlay.get(k) ?? null;
    return this.baseAt(x, y, z);
  }

  private isUnsetBaseVoxel(x: number, y: number, z: number): boolean {
    if (!this.inBaseBounds(x, y, z)) return false;
    const k = posKey(x, y, z);
    if (this.overlay.has(k)) return false;
    const pres = this.base.presence[voxelIndex(x, y, z, this.base.size)]!;
    return pres === VoxelPresence.UNSET || pres === VoxelPresence.SKIP;
  }

  private describeOldState(x: number, y: number, z: number): string {
    if (!this.inBounds(x, y, z)) return "OUT_OF_BOUNDS";
    if (this.isUnsetBaseVoxel(x, y, z)) {
      const pres = this.base.presence[voxelIndex(x, y, z, this.base.size)]!;
      return pres === VoxelPresence.SKIP ? "SKIP" : "UNSET";
    }
    return this.currentAt(x, y, z)?.stateStr ?? "AIR";
  }

  private recordRejectedOp(
    pos: Vec3,
    reason: string,
    oldStateStr?: string,
    attemptedStateStr?: string,
  ): void {
    if (this.rejectedOps.length >= MAX_REJECTED_OP_SAMPLES) return;
    const groupId = this.activeGroup?.groupId ?? "default/edits";
    this.rejectedOps.push({
      pos: { x: pos.x, y: pos.y, z: pos.z },
      groupId,
      reason,
      ...(oldStateStr !== undefined ? { oldStateStr } : {}),
      ...(attemptedStateStr !== undefined ? { attemptedStateStr } : {}),
    });
  }

  lockAt(x: number, y: number, z: number): { readonly code: PermissionCodeValue; readonly reason?: string } {
    if (!this.inBaseBounds(x, y, z)) return { code: PermissionCode.GREEN };
    const idx = voxelIndex(x, y, z, this.base.size);
    const pres = this.base.presence[idx]!;
    if (pres === VoxelPresence.UNSET || pres === VoxelPresence.SKIP) {
      return { code: PermissionCode.READONLY, reason: "unknown_coverage_unset" };
    }
    const code = this.snapshot.permissionMask[idx]! as PermissionCodeValue;
    const reason = this.lockReasons.get(idx);
    return reason !== undefined ? { code, reason } : { code };
  }

  isGreen(x: number, y: number, z: number): boolean {
    if (!this.inBounds(x, y, z)) return false;
    const { code } = this.lockAt(x, y, z);
    return code === PermissionCode.GREEN || code === PermissionCode.CUSTOM_STATE;
  }

  /** True if cell currently has a non-air, non-UNSET block AND allows freely editing or physics-/collision-equivalent in-place reskin (Wave 4A A2/A6)! */
  isReskinnable(x: number, y: number, z: number): boolean {
    if (!this.inBounds(x, y, z)) return false;
    if (this.isUnsetBaseVoxel(x, y, z)) return false;
    const cur = this.currentAt(x, y, z);
    if (cur === null) return false; // Wave 4A A6: AIR has no block to reskin!
    const { code, reason } = this.lockAt(x, y, z);
    if (code === PermissionCode.GREEN || code === PermissionCode.CUSTOM_STATE) return true;
    if (code === PermissionCode.ORANGE_RESKIN) return true;
    if (code === PermissionCode.YELLOW && reason !== undefined) {
      if (
        reason.startsWith("mob_buffer:") ||
        reason.startsWith("mob_floor:") ||
        reason === "armor_stand_floor" ||
        reason === "piston_push_chain_stair" ||
        reason === "qc_stair_reskin" ||
        reason === "fluid_wooden_door" ||
        reason === "fluid_retaining_wall" ||
        reason === "fluid_floor" ||
        reason.startsWith("villager_stall_y1:") ||
        reason.startsWith("villager_stall_ceiling:")
      ) {
        return true;
      }
      if (reason.startsWith("fluid:")) {
        return (
          cur.blockId !== "minecraft:water" &&
          cur.blockId !== "minecraft:lava" &&
          cur.blockId !== "minecraft:bubble_column"
        );
      }
    }
    return false;
  }

  /**
   * Side-effect-free write pre-check (Wave 4A A6): reuses exact write-validation logic WITHOUT
   * modifying overlay, groups, `preSkippedCount`, `blockedOpsCount`, or `rejectedOps`!
   */
  probeSet(
    x: number,
    y: number,
    z: number,
    specOrId: BlockStateSpec | string,
    props?: BlockProperties,
    opts?: {
      readonly writePolicy?: WritePolicy;
      readonly expectedBlockId?: string;
      readonly inheritExisting?: boolean;
    },
  ): ProbeSetResult {
    const writePolicy = opts?.writePolicy ?? "green_replace";
    const { code: lockCode, reason: lockReason } = this.lockAt(x, y, z);
    const currentStateStr = this.describeOldState(x, y, z);

    let spec: BlockStateSpec;
    if (opts?.inheritExisting && typeof specOrId === "string") {
      const existing = this.currentAt(x, y, z);
      const omitConn = this.isGreen(x, y, z);
      const cleanProps = normPropsForBlock(
        specOrId,
        props,
        existing,
        existing !== null,
        this.mcSnapshot,
        true,
        omitConn,
      );
      spec = makeBlockState(normId(specOrId), cleanProps);
    } else {
      spec = this.resolveSetSpec(specOrId, props);
    }

    const check = this.checkSetPreconditions(x, y, z, spec, writePolicy, opts?.expectedBlockId);
    if (check.ok) {
      return {
        ok: true,
        allowed: true,
        lockCode,
        ...(lockReason ? { lockReason } : {}),
        currentStateStr,
        resolvedStateStr: check.isCanonicalAir ? "AIR" : spec.stateStr,
      };
    }
    const h = getHumanLabelForRule(check.reason);
    return {
      ok: false,
      allowed: false,
      reason: check.reason,
      kind: check.kind,
      lockCode,
      ...(lockReason ? { lockReason } : {}),
      currentStateStr: check.oldStateStr,
      resolvedStateStr: check.attemptedStateStr,
      humanLabel: h.humanLabel,
      ...(h.humanHint ? { humanHint: h.humanHint } : {}),
    };
  }

  /** Side-effect-free boolean write pre-check (Wave 4A A6); NEVER increments `preSkippedCount`! */
  canSet(
    x: number,
    y: number,
    z: number,
    specOrId: BlockStateSpec | string,
    props?: BlockProperties,
    opts?: {
      readonly writePolicy?: WritePolicy;
      readonly expectedBlockId?: string;
      readonly inheritExisting?: boolean;
    },
  ): boolean {
    return this.probeSet(x, y, z, specOrId, props, opts).ok;
  }

  /** P0-01: Returns true ONLY for confirmed AIR — strictly false for UNSET/SKIP unknown coverage! */
  isAir(x: number, y: number, z: number): boolean {
    if (this.isUnsetBaseVoxel(x, y, z)) return false;
    return this.currentAt(x, y, z) === null;
  }

  exposedFaces(x: number, y: number, z: number): number {
    let count = 0;
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const) {
      if (this.isAir(x + dx, y + dy, z + dz)) count++;
    }
    return count;
  }

  /** Highest non-air solid Y at column (x, z), or -1 if empty. */
  surfaceY(x: number, z: number): number {
    for (let y = this.boundsMax.y; y >= this.boundsMin.y; y--) {
      if (this.currentAt(x, y, z) !== null) return y;
    }
    return -1;
  }

  /** Penetrates tree leaves, foliage, bridges, and manmade roofs to find the true natural terrain ground Y (or -1). */
  naturalSurfaceY(x: number, z: number, maxY?: number, minY?: number): number {
    const NATURAL_GROUND = new Set([
      "minecraft:grass_block", "minecraft:dirt", "minecraft:coarse_dirt", "minecraft:podzol",
      "minecraft:rooted_dirt", "minecraft:mud", "minecraft:mycelium", "minecraft:sand",
      "minecraft:red_sand", "minecraft:gravel", "minecraft:clay", "minecraft:snow_block",
      "minecraft:stone", "minecraft:deepslate", "minecraft:tuff", "minecraft:granite",
      "minecraft:diorite", "minecraft:andesite", "minecraft:sandstone", "minecraft:red_sandstone",
      "minecraft:dirt_path", "minecraft:grass_path",
    ]);
    const yHi = Math.min(this.boundsMax.y, maxY ?? this.boundsMax.y);
    const yLo = Math.max(this.boundsMin.y, minY ?? this.boundsMin.y);
    for (let y = yHi; y >= yLo; y--) {
      const b = this.baseAt(x, y, z);
      if (!b) continue;
      if (NATURAL_GROUND.has(b.blockId) || b.blockId.endsWith("_ore")) return y;
    }
    return -1;
  }

  /** Declares script-level soft write protection for non-RED functional blocks (e.g. crafting_table, bookshelf). */
  protectBlocks(blockIds: readonly string[]): void {
    for (const id of blockIds) this.userProtectedBlocks.add(normId(id));
  }

  /** True if current voxel matches any block declared via `ctx.protectBlocks(...)`. */
  isProtectedBlock(x: number, y: number, z: number): boolean {
    if (this.userProtectedBlocks.size === 0) return false;
    const b = this.currentAt(x, y, z);
    return b !== null && this.userProtectedBlocks.has(b.blockId);
  }

  /** True if `(x, y - 1, z)` is currently a chest / trapped_chest / ender_chest / shulker_box that needs lid clearance. */
  isChestLid(x: number, y: number, z: number): boolean {
    const below = this.currentAt(x, y - 1, z);
    if (!below) return false;
    return (
      below.blockId === "minecraft:chest" ||
      below.blockId === "minecraft:trapped_chest" ||
      below.blockId === "minecraft:ender_chest" ||
      below.blockId.endsWith("shulker_box")
    );
  }

  /**
   * Exact parity with `auditSurvival` CHECK 8 (`LAVA_FIRE_HAZARD`):
   * Returns true if placing a flammable block at `(x, y, z)` touches any ignition air cell inside vanilla
   * `LavaFluid.randomTick` (dy=0 4-adj, dy=+1 3x3, dy=+2 5x5 when dy=+1 isn't sealed) OR active `minecraft:fire`.
   */
  isNearLava(x: number, y: number, z: number): boolean {
    const atId = (lx: number, ly: number, lz: number): string | null => this.currentAt(lx, ly, lz)?.blockId ?? null;
    const isAirIgnitable = (ax: number, ay: number, az: number): boolean => {
      if (!this.inBounds(ax, ay, az)) return false;
      return this.currentAt(ax, ay, az) === null;
    };
    const isLavaIgnitionAir = (ax: number, ay: number, az: number): boolean => {
      if (!isAirIgnitable(ax, ay, az)) return false;
      // 1. Lava at same Y (4-adj)
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        if (atId(ax + dx, ay, az + dz) === "minecraft:lava") return true;
      }
      // 2. Lava at ay - 1 (3x3)
      for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (atId(ax + dx, ay - 1, az + dz) === "minecraft:lava") return true;
        }
      }
      // 3. Lava at ay - 2 (5x5), only if column (ax, ay - 1, az) does NOT occlude (exact audit.ts CHECK 8 rule!)
      const midSpec = this.currentAt(ax, ay - 1, az);
      if (!midSpec || !getBlockPhysics(this.mcSnapshot, midSpec).occludes) {
        for (let dz = -2; dz <= 2; dz++) {
          for (let dx = -2; dx <= 2; dx++) {
            if (atId(ax + dx, ay - 2, az + dz) === "minecraft:lava") return true;
          }
        }
      }
      // 4. Active fire nearby (3x4x3 around fire -> fire at dx in [-1..1], dz in [-1..1], dy in [-2..+1])
      for (let dy = -2; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          for (let dx = -1; dx <= 1; dx++) {
            const fid = atId(ax + dx, ay + dy, az + dz);
            if (fid === "minecraft:fire" || fid === "minecraft:soul_fire") return true;
          }
        }
      }
      return false;
    };

    // Check if `(x, y, z)` itself or any of its 6 neighbors is an ignition air cell (mirrors audit.ts CHECK 8 100%)
    if (isLavaIgnitionAir(x, y, z)) return true;
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const) {
      if (isLavaIgnitionAir(x + dx, y + dy, z + dz)) return true;
    }
    return false;
  }

  /**
   * Lock-aware safe write wrapper: honors `ctx.protectBlocks(...)`, routes GREEN -> `swap` (when replacing solid) or `set` (on air),
   * ORANGE_RESKIN & reskinnable YELLOW -> `swap`, and tracks every lock/policy/invalid skip in `preSkippedCount` & `blockedOpsCount`.
   */
  safeSet(
    x: number, y: number, z: number,
    targetOrWeighted: string | readonly WeightedBlockEntry[],
    extraProps?: BlockProperties,
    opts?: { readonly writePolicy?: WritePolicy; readonly allowReskin?: boolean; readonly scale?: number },
  ): boolean {
    const attemptedLabel =
      typeof targetOrWeighted === "string"
        ? normId(targetOrWeighted)
        : targetOrWeighted.map((e) => normId(e.blockId)).join("|");
    if (!this.inBounds(x, y, z)) {
      this.preSkippedCount++;
      this.blockedOpsCount++;
      this.recordRejectedOp({ x, y, z }, "out_of_bounds", "OUT_OF_BOUNDS", attemptedLabel);
      return false;
    }
    if (this.isProtectedBlock(x, y, z)) {
      this.preSkippedCount++;
      this.blockedByLockCount++;
      this.blockedOpsCount++;
      this.recordRejectedOp({ x, y, z }, "protected_block", this.describeOldState(x, y, z), attemptedLabel);
      return false;
    }
    if (this.isUnsetBaseVoxel(x, y, z)) {
      this.preSkippedCount++;
      this.blockedByLockCount++;
      this.blockedOpsCount++;
      this.recordRejectedOp({ x, y, z }, "unknown_coverage_unset", this.describeOldState(x, y, z), attemptedLabel);
      return false;
    }
    const writePolicy = opts?.writePolicy ?? "green_replace";
    const scale = opts?.scale ?? 0.28;
    const { code, reason } = this.lockAt(x, y, z);
    const cur = this.currentAt(x, y, z);

    // Wave 4A B7 & A1: Route air cells to `set`, and non-air cells to `swap` so partial `extraProps`
    // (like `{ waterlogged: "false" }` on a west/top/open trapdoor) ALWAYS preserve compatible existing properties!
    const isTargetedYellowPlacement =
      code === PermissionCode.YELLOW && (reason === "chest_lid_clearance" || reason === "farmland_headroom");
    if (this.isGreen(x, y, z) || isTargetedYellowPlacement) {
      const beforePreSkipped = this.preSkippedCount;
      const beforeBlocked = this.blockedOpsCount;
      const ok =
        typeof targetOrWeighted === "string" && cur === null
          ? this.set(x, y, z, targetOrWeighted, extraProps, writePolicy)
          : this.swap(x, y, z, targetOrWeighted, extraProps, writePolicy, scale);
      if (!ok) {
        if (this.preSkippedCount === beforePreSkipped) this.preSkippedCount++;
        if (this.blockedOpsCount === beforeBlocked) this.blockedOpsCount++;
      }
      return ok;
    }
    if (opts?.allowReskin !== false && this.isReskinnable(x, y, z)) {
      const beforePreSkipped = this.preSkippedCount;
      const beforeBlocked = this.blockedOpsCount;
      const ok = this.swap(x, y, z, targetOrWeighted, extraProps, writePolicy, scale);
      if (!ok) {
        if (this.preSkippedCount === beforePreSkipped) this.preSkippedCount++;
        if (this.blockedOpsCount === beforeBlocked) this.blockedOpsCount++;
      }
      return ok;
    }
    this.preSkippedCount++;
    if (
      code === PermissionCode.RED ||
      code === PermissionCode.YELLOW ||
      code === PermissionCode.ORANGE_RESKIN ||
      code === PermissionCode.READONLY ||
      code === PermissionCode.CUSTOM_STATE
    ) {
      this.blockedByLockCount++;
    }
    this.blockedOpsCount++;
    this.recordRejectedOp(
      { x, y, z },
      reason ?? `locked:${code}`,
      this.describeOldState(x, y, z),
      attemptedLabel,
    );
    return false;
  }

  /**
   * Support-verified attachment helper: checks required vertical/side sturdy face BEFORE placing hanging lanterns,
   * chains, torches, carpets, wall signs/hanging signs, buttons/levers, etc. (prevents UNSUPPORTED_ATTACHMENT regressions!).
   * P0-02: Records every early-return skip in preSkippedCount, blockedOpsCount, and rejectedOpsSample.
   */
  placeAttached(
    x: number, y: number, z: number,
    blockId: string,
    props?: BlockProperties,
    writePolicy: WritePolicy = "air_only",
  ): boolean {
    const id = normId(blockId);
    const p = props ?? {};
    const attemptedStr = makeBlockState(id, p).stateStr;
    const rejectPolicy = (reason: string): false => {
      this.preSkippedCount++;
      this.blockedByPolicyCount++;
      this.blockedOpsCount++;
      this.recordRejectedOp({ x, y, z }, reason, this.describeOldState(x, y, z), attemptedStr);
      return false;
    };
    const rejectLock = (reason: string): false => {
      this.preSkippedCount++;
      this.blockedByLockCount++;
      this.blockedOpsCount++;
      this.recordRejectedOp({ x, y, z }, reason, this.describeOldState(x, y, z), attemptedStr);
      return false;
    };

    if (!this.inBounds(x, y, z)) {
      this.preSkippedCount++;
      this.blockedOpsCount++;
      this.recordRejectedOp({ x, y, z }, "place_attached:out_of_bounds", "OUT_OF_BOUNDS", attemptedStr);
      return false;
    }
    if (this.isUnsetBaseVoxel(x, y, z)) return rejectLock("unknown_coverage_unset");
    if (this.isProtectedBlock(x, y, z)) return rejectLock("place_attached:protected_block");
    if (!this.isGreen(x, y, z)) {
      const { code, reason } = this.lockAt(x, y, z);
      return rejectLock(`place_attached:${reason ?? `locked:${code}`}`);
    }

    const hasSideSupport = (dx: number, dz: number): boolean => {
      const nb = this.currentAt(x + dx, y, z + dz);
      return nb !== null && getBlockPhysics(this.mcSnapshot, nb).isFaceSturdySide;
    };

    const isWallHangingSign = id.includes("_wall_hanging_sign");
    const isWallOnly =
      !isWallHangingSign &&
      (id.includes("_wall_sign") || id.includes("_wall_torch") || id.includes("_wall_banner") || id === "minecraft:tripwire_hook");
    const isFaceAttachable = id.endsWith("_button") || id === "minecraft:lever";
    if ((isWallHangingSign || isWallOnly || (isFaceAttachable && (p.face === undefined || p.face === "wall"))) && !p.facing) {
      return rejectPolicy("place_attached:missing_facing");
    }

    const req = getAttachmentSupportRequirement(makeBlockState(id, p));
    if (req?.kind === "wall_side_any") {
      if (!req.dirs.some(([dx, dz]) => hasSideSupport(dx, dz))) {
        return rejectPolicy("place_attached:missing_side_support");
      }
    } else if (req?.kind === "wall_back") {
      if (!hasSideSupport(req.dx, req.dz)) return rejectPolicy("place_attached:missing_wall_support");
    } else if (req?.kind === "chain") {
      if (req.axis === "x" || req.axis === "z") {
        const valid =
          req.axis === "x"
            ? hasSideSupport(1, 0) || hasSideSupport(-1, 0) || this.currentAt(x + 1, y, z)?.blockId === id || this.currentAt(x - 1, y, z)?.blockId === id
            : hasSideSupport(0, 1) || hasSideSupport(0, -1) || this.currentAt(x, y, z + 1)?.blockId === id || this.currentAt(x, y, z - 1)?.blockId === id;
        if (!valid) return rejectPolicy("place_attached:missing_chain_support");
      } else {
        const up = this.currentAt(x, y + 1, z);
        const down = this.currentAt(x, y - 1, z);
        const upOk =
          up !== null &&
          (getBlockPhysics(this.mcSnapshot, up).isFaceSturdyDown ||
            up.blockId === "minecraft:iron_chain" ||
            up.blockId === "minecraft:chain" ||
            up.blockId.endsWith("_fence") ||
            up.blockId.endsWith("_wall"));
        const downOk =
          down !== null &&
          (getBlockPhysics(this.mcSnapshot, down).isFaceSturdyUp ||
            down.blockId === "minecraft:iron_chain" ||
            down.blockId === "minecraft:chain" ||
            down.blockId.endsWith("_fence") ||
            down.blockId.endsWith("_wall"));
        if (!upOk && !downOk) return rejectPolicy("place_attached:missing_ceiling_support");
      }
    } else if (req?.kind === "ceiling") {
      const up = this.currentAt(x, y + 1, z);
      if (!up) return rejectPolicy("place_attached:missing_ceiling_support");
      const upPhys = getBlockPhysics(this.mcSnapshot, up);
      const validCeiling = req.strictDownOnly
        ? upPhys.isFaceSturdyDown
        : upPhys.isFaceSturdyDown ||
          up.blockId === "minecraft:iron_chain" ||
          up.blockId === "minecraft:chain" ||
          up.blockId.endsWith("_fence") ||
          up.blockId.endsWith("_wall") ||
          up.blockId === "minecraft:iron_bars" ||
          up.blockId.endsWith("_pane");
      if (!validCeiling) return rejectPolicy("place_attached:unsuitable_ceiling_support");
    } else if (req?.kind === "floor_any_non_fluid") {
      const down = this.currentAt(x, y - 1, z);
      if (!down || getBlockPhysics(this.mcSnapshot, down).isFluid) {
        return rejectPolicy("place_attached:missing_floor_support");
      }
    } else if (req?.kind === "floor_solid") {
      const down = this.currentAt(x, y - 1, z);
      if (!down || !(getBlockPhysics(this.mcSnapshot, down).isFaceSturdyUp || getBlockPhysics(this.mcSnapshot, down).occludes)) {
        return rejectPolicy("place_attached:missing_floor_support");
      }
    } else if (req?.kind === "floor_center") {
      const down = this.currentAt(x, y - 1, z);
      const downOk =
        down !== null &&
        (getBlockPhysics(this.mcSnapshot, down).isFaceSturdyUp ||
          down.blockId.endsWith("_fence") ||
          down.blockId.endsWith("_wall") ||
          down.blockId === "minecraft:chain" ||
          down.blockId === "minecraft:iron_chain");
      if (!downOk) return rejectPolicy("place_attached:missing_floor_support");
    } else {
      const down = this.currentAt(x, y - 1, z);
      if (!down || !getBlockPhysics(this.mcSnapshot, down).isFaceSturdyUp) {
        return rejectPolicy("place_attached:missing_floor_support");
      }
    }
    return this.set(x, y, z, id, props, writePolicy);
  }

  /** Checks if any voxel within (rx, ry, rz) has a strict RED or non-reskinnable YELLOW lock. */
  hasLockedNeighbor(x: number, y: number, z: number, rx = 1, ry = 1, rz = 1): boolean {
    for (let dy = -ry; dy <= ry; dy++) {
      for (let dz = -rz; dz <= rz; dz++) {
        for (let dx = -rx; dx <= rx; dx++) {
          if (dx === 0 && dy === 0 && dz === 0) continue;
          const { code } = this.lockAt(x + dx, y + dy, z + dz);
          if (code === PermissionCode.RED || code === PermissionCode.YELLOW || code === PermissionCode.READONLY) {
            return true;
          }
        }
      }
    }
    return false;
  }

  /** Collects matching coordinates inside `bounds` (bounded by `limit`, default 4096). */
  findBlocks(bounds: Bounds3, maskFn: VoxelMask, limit = 4096): Vec3[] {
    const out: Vec3[] = [];
    for (let y = Math.max(this.boundsMin.y, bounds.min.y); y <= Math.min(this.boundsMax.y, bounds.max.y); y++) {
      for (let z = Math.max(this.boundsMin.z, bounds.min.z); z <= Math.min(this.boundsMax.z, bounds.max.z); z++) {
        for (let x = Math.max(this.boundsMin.x, bounds.min.x); x <= Math.min(this.boundsMax.x, bounds.max.x); x++) {
          if (maskFn(x, y, z)) {
            out.push({ x, y, z });
            if (out.length >= limit) return out;
          }
        }
      }
    }
    return out;
  }

  // --- Layer 1: Grouping, Atomic Erase/Set/Swap, 3-State WritePolicy, D4 Local Frame ---
  inGroup(groupId: string, fn: () => void): void {
    let g = this.groups.find((item) => item.groupId === groupId);
    if (!g) {
      g = { groupId, order: this.groups.length, ops: [] };
      this.groups.push(g);
    }
    const prev = this.activeGroup;
    this.activeGroup = g;
    try { fn(); } finally { this.activeGroup = prev; }
  }

  private ensureGroup(): { groupId: string; order: number; ops: SequencedVoxelEditOp[] } {
    if (this.activeGroup) return this.activeGroup;
    let g = this.groups.find((item) => item.groupId === "default/edits");
    if (!g) {
      g = { groupId: "default/edits", order: this.groups.length, ops: [] };
      this.groups.push(g);
    }
    return g;
  }

  private resolveSetSpec(specOrId: BlockStateSpec | string, props?: BlockProperties): BlockStateSpec {
    if (typeof specOrId === "string") {
      const fullId = normId(specOrId);
      const rawProps: Record<string, string> = {};
      if (props) {
        for (const [k, v] of Object.entries(props)) {
          rawProps[k] = String(v);
        }
      }
      if (
        fullId.endsWith("_leaves") &&
        rawProps.persistent === undefined &&
        this.mcSnapshot.blocks[fullId]?.properties.persistent?.includes("true")
      ) {
        rawProps.persistent = "true";
      }
      return makeBlockState(fullId, rawProps);
    }
    return specOrId.blockId.endsWith("_leaves") &&
      specOrId.properties.persistent === undefined &&
      this.mcSnapshot.blocks[specOrId.blockId]?.properties.persistent?.includes("true")
      ? makeBlockState(specOrId.blockId, { ...specOrId.properties, persistent: "true" })
      : specOrId;
  }

  private checkSetPreconditions(
    x: number,
    y: number,
    z: number,
    spec: BlockStateSpec,
    writePolicy: WritePolicy,
    expectedBlockId?: string,
  ):
    | { readonly ok: true; readonly isCanonicalAir: boolean; readonly normExp?: string }
    | {
        readonly ok: false;
        readonly kind: "bounds" | "lock" | "policy" | "invalid";
        readonly reason: string;
        readonly oldStateStr: string;
        readonly attemptedStateStr: string;
      } {
    const isAirTarget = isCanonicalAirBlockId(spec.blockId);
    const attemptedStateStr = isAirTarget && Object.keys(spec.properties).length === 0 ? "AIR" : spec.stateStr;
    if (!this.inBounds(x, y, z)) {
      return { ok: false, kind: "bounds", reason: "out_of_bounds", oldStateStr: "OUT_OF_BOUNDS", attemptedStateStr };
    }
    const oldStateStr = this.describeOldState(x, y, z);
    if (this.isProtectedBlock(x, y, z)) {
      return { ok: false, kind: "lock", reason: "protected_block", oldStateStr, attemptedStateStr };
    }
    if (this.isUnsetBaseVoxel(x, y, z)) {
      return { ok: false, kind: "lock", reason: "unknown_coverage_unset", oldStateStr, attemptedStateStr };
    }
    const prevSpec = this.currentAt(x, y, z);
    const prevBlockId = prevSpec?.blockId;
    if (writePolicy === "air_only" && prevBlockId !== undefined) {
      return { ok: false, kind: "policy", reason: "policy_air_only", oldStateStr, attemptedStateStr };
    }
    const normExp = expectedBlockId ? normId(expectedBlockId) : (writePolicy === "replace_matching" ? prevBlockId : undefined);
    if (writePolicy === "replace_matching" && (normExp ? prevBlockId !== normExp : prevBlockId === undefined)) {
      return { ok: false, kind: "policy", reason: "policy_replace_matching", oldStateStr, attemptedStateStr };
    }
    if (!isValidBlockState(this.mcSnapshot, spec)) {
      return { ok: false, kind: "invalid", reason: "invalid_block_state", oldStateStr, attemptedStateStr: spec.stateStr };
    }
    const { code, reason } = this.lockAt(x, y, z);
    const lockNextSpec = isAirTarget ? null : spec;
    if (!canReskinLockedVoxel(code, reason, prevSpec, lockNextSpec, this.mcSnapshot)) {
      return {
        ok: false,
        kind: "lock",
        reason: reason ?? `locked:${code}`,
        oldStateStr,
        attemptedStateStr,
      };
    }
    return { ok: true, isCanonicalAir: isAirTarget, ...(normExp ? { normExp } : {}) };
  }

  private applyFailedSetCheck(
    pos: Vec3,
    fail: {
      readonly kind: "bounds" | "lock" | "policy" | "invalid";
      readonly reason: string;
      readonly oldStateStr: string;
      readonly attemptedStateStr: string;
    },
    reasonPrefix = "",
  ): void {
    this.preSkippedCount++;
    this.blockedOpsCount++;
    if (fail.kind === "lock") this.blockedByLockCount++;
    else if (fail.kind === "policy") this.blockedByPolicyCount++;
    else if (fail.kind === "invalid") this.invalidBlockStateCount++;
    this.recordRejectedOp(pos, `${reasonPrefix}${fail.reason}`, fail.oldStateStr, fail.attemptedStateStr);
  }

  set(
    x: number, y: number, z: number,
    specOrId: BlockStateSpec | string,
    props?: BlockProperties,
    writePolicy: WritePolicy = "green_replace",
    expectedBlockId?: string,
  ): boolean {
    const spec = this.resolveSetSpec(specOrId, props);
    const check = this.checkSetPreconditions(x, y, z, spec, writePolicy, expectedBlockId);
    if (!check.ok) {
      this.applyFailedSetCheck({ x, y, z }, check);
      return false;
    }

    const seq = this.opSeq++;
    const grp = this.ensureGroup();
    const key = posKey(x, y, z);
    if (check.isCanonicalAir) {
      // P0-04: Canonicalize minecraft:air / cave_air / void_air to VoxelPresence.AIR clear semantics!
      this.overlay.set(key, null);
      this.editedByGroup.set(key, grp.groupId);
      grp.ops.push({
        pos: { x, y, z },
        presence: VoxelPresence.AIR,
        writePolicy,
        ...(check.normExp ? { expectedBlockId: check.normExp } : {}),
        sequence: seq,
      });
      return true;
    }

    this.overlay.set(key, spec);
    this.editedByGroup.set(key, grp.groupId);
    grp.ops.push({
      pos: { x, y, z },
      presence: VoxelPresence.BLOCK,
      state: spec,
      writePolicy,
      ...(check.normExp ? { expectedBlockId: check.normExp } : {}),
      sequence: seq,
    });
    return true;
  }

  /**
   * Single-cell schema-safe swap (D-16 + Wave 4A B7): preserves compatible existing states
   * (`facing`/`half`/`axis`/`type`/`open`/`hinge`/`waterlogged`), rejects invalid explicit `extraProps` cleanly
   * instead of silently stripping them, omits auto-settled connection props on GREEN swaps so `settleIndirectConnections`
   * settles them without false `MODIFIED_CANDIDATE_STATES`, and works seamlessly across GREEN, ORANGE_RESKIN, and YELLOW reskin locks!
   */
  swap(
    x: number, y: number, z: number,
    targetOrWeighted: string | readonly WeightedBlockEntry[],
    extraProps?: BlockProperties,
    writePolicy: WritePolicy = "green_replace",
    scale = 0.28,
  ): boolean {
    const existing = this.currentAt(x, y, z) ?? this.baseAt(x, y, z);
    const isSingleTarget = typeof targetOrWeighted === "string";
    const chosen = isSingleTarget
      ? { blockId: targetOrWeighted, props: extraProps }
      : this.pick(x, y, z, targetOrWeighted, scale);
    const mergedExtra = extraProps && chosen.props ? { ...chosen.props, ...extraProps } : (extraProps ?? chosen.props);
    const omitInheritedConn = this.isGreen(x, y, z);
    const cleanProps = normPropsForBlock(
      chosen.blockId,
      mergedExtra,
      existing,
      true,
      this.mcSnapshot,
      isSingleTarget,
      omitInheritedConn,
    );
    return this.set(x, y, z, makeBlockState(normId(chosen.blockId), cleanProps), undefined, writePolicy);
  }

  /** Clustered deterministic noise selector for hand-written loops (supports per-entry default props!). */
  pick(x: number, y: number, z: number, entries: readonly WeightedBlockEntry[], scale = 0.28): { readonly blockId: string; readonly props?: BlockProperties } {
    if (entries.length === 0) return { blockId: "minecraft:stone" };
    const total = entries.reduce((s, e) => s + e.weight, 0) || 1;
    const n = this.noise3D(x, y, z, scale);
    let acc = 0;
    for (const e of entries) {
      acc += e.weight / total;
      if (n <= acc) return { blockId: normId(e.blockId), ...(e.props ? { props: e.props } : {}) };
    }
    const last = entries[entries.length - 1]!;
    return { blockId: normId(last.blockId), ...(last.props ? { props: last.props } : {}) };
  }

  /**
   * Copies an existing block (ID + exact blockstate properties) from `(srcX, srcY, srcZ)` to `(dstX, dstY, dstZ)`.
   * Honors 4-tier lock checks, bounds, writePolicy, and optional `overrideProps` / `fromBase`.
   */
  copyState(
    srcX: number, srcY: number, srcZ: number,
    dstX: number, dstY: number, dstZ: number,
    opts?: {
      readonly fromBase?: boolean;
      readonly writePolicy?: WritePolicy;
      readonly overrideProps?: BlockProperties;
    },
  ): boolean {
    const src = opts?.fromBase ? this.baseAt(srcX, srcY, srcZ) : this.currentAt(srcX, srcY, srcZ);
    if (!src) return false;
    const spec = opts?.overrideProps
      ? makeBlockState(src.blockId, normPropsForBlock(src.blockId, opts.overrideProps, src, true, this.mcSnapshot, true))
      : src;
    return this.set(dstX, dstY, dstZ, spec, undefined, opts?.writePolicy ?? "green_replace");
  }

  clear(x: number, y: number, z: number): boolean {
    if (!this.inBounds(x, y, z)) {
      this.preSkippedCount++;
      this.blockedOpsCount++;
      this.recordRejectedOp({ x, y, z }, "out_of_bounds", "OUT_OF_BOUNDS", "AIR");
      return false;
    }
    if (this.isProtectedBlock(x, y, z)) {
      this.preSkippedCount++;
      this.blockedByLockCount++;
      this.blockedOpsCount++;
      this.recordRejectedOp({ x, y, z }, "protected_block", this.describeOldState(x, y, z), "AIR");
      return false;
    }
    if (this.isUnsetBaseVoxel(x, y, z)) {
      this.preSkippedCount++;
      this.blockedByLockCount++;
      this.blockedOpsCount++;
      this.recordRejectedOp({ x, y, z }, "unknown_coverage_unset", this.describeOldState(x, y, z), "AIR");
      return false;
    }
    const prevSpec = this.currentAt(x, y, z);
    const { code, reason } = this.lockAt(x, y, z);
    if (!canReskinLockedVoxel(code, reason, prevSpec, null, this.mcSnapshot)) {
      this.preSkippedCount++;
      this.blockedByLockCount++;
      this.blockedOpsCount++;
      this.recordRejectedOp({ x, y, z }, reason ?? `locked:${code}`, this.describeOldState(x, y, z), "AIR");
      return false;
    }
    if (prevSpec === null) return false;
    const key = posKey(x, y, z);
    const grp = this.ensureGroup();
    this.overlay.set(key, null);
    this.editedByGroup.set(key, grp.groupId);
    grp.ops.push({
      pos: { x, y, z },
      presence: VoxelPresence.AIR,
      writePolicy: "green_replace",
      sequence: this.opSeq++,
    });
    return true;
  }

  /** Atomic 2-block door placement helper (P1-12): pre-checks BOTH lower & upper cells BEFORE writing either cell! */
  setDoor(x: number, y: number, z: number, blockId: string, facing: HorizontalDir, hinge: "left" | "right" = "left", open = false): boolean {
    const id = normId(blockId);
    const baseProps = { facing, hinge, open: open ? "true" : "false", powered: "false" };
    const lowerSpec = this.resolveSetSpec(id, { ...baseProps, half: "lower" });
    const upperSpec = this.resolveSetSpec(id, { ...baseProps, half: "upper" });

    const loCheck = this.checkSetPreconditions(x, y, z, lowerSpec, "green_replace");
    const hiCheck = this.checkSetPreconditions(x, y + 1, z, upperSpec, "green_replace");
    if (!loCheck.ok || !hiCheck.ok) {
      if (!loCheck.ok) this.applyFailedSetCheck({ x, y, z }, loCheck, "set_door_atomic:");
      if (!hiCheck.ok) this.applyFailedSetCheck({ x, y: y + 1, z }, hiCheck, "set_door_atomic:");
      return false;
    }

    const lo = this.set(x, y, z, lowerSpec);
    const hi = this.set(x, y + 1, z, upperSpec);
    return lo && hi;
  }

  /** Atomic 2-block bed placement helper (P1-12): pre-checks BOTH foot & head cells BEFORE writing either cell! */
  setBed(x: number, y: number, z: number, blockId: string, facing: HorizontalDir): boolean {
    const id = normId(blockId);
    const dv: Record<HorizontalDir, readonly [number, number]> = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] };
    const [dx, dz] = dv[facing];
    const footSpec = this.resolveSetSpec(id, { facing, part: "foot", occupied: "false" });
    const headSpec = this.resolveSetSpec(id, { facing, part: "head", occupied: "false" });

    const footCheck = this.checkSetPreconditions(x, y, z, footSpec, "green_replace");
    const headCheck = this.checkSetPreconditions(x + dx, y, z + dz, headSpec, "green_replace");
    if (!footCheck.ok || !headCheck.ok) {
      if (!footCheck.ok) this.applyFailedSetCheck({ x, y, z }, footCheck, "set_bed_atomic:");
      if (!headCheck.ok) this.applyFailedSetCheck({ x: x + dx, y, z: z + dz }, headCheck, "set_bed_atomic:");
      return false;
    }

    const foot = this.set(x, y, z, footSpec);
    const head = this.set(x + dx, y, z + dz, headSpec);
    return foot && head;
  }

  fill(bounds: Bounds3, pattern: BlockPattern | string, maskFn?: VoxelMask, writePolicy: WritePolicy = "green_replace"): number {
    const pat: BlockPattern = typeof pattern === "string" ? this.pat.solid(pattern) : pattern;
    let changed = 0;
    for (let y = bounds.min.y; y <= bounds.max.y; y++) {
      for (let z = bounds.min.z; z <= bounds.max.z; z++) {
        for (let x = bounds.min.x; x <= bounds.max.x; x++) {
          if (maskFn && !maskFn(x, y, z)) continue;
          const existing = this.currentAt(x, y, z);
          if (this.set(x, y, z, pat(x, y, z, existing), undefined, writePolicy)) changed++;
        }
      }
    }
    return changed;
  }

  withFrame(origin: Vec3, boxSize: Vec3, d4: TransformD4, fn: (localSet: (lx: number, ly: number, lz: number, spec: BlockStateSpec, policy?: WritePolicy) => boolean) => void): void {
    fn((lx, ly, lz, spec, policy = "green_replace") => {
      const tp = transformVoxelPos({ x: lx, y: ly, z: lz }, boxSize, d4);
      const ts = transformBlockStateD4(spec, d4);
      return this.set(origin.x + tp.x, origin.y + tp.y, origin.z + tp.z, ts, undefined, policy);
    });
  }

  /**
   * Automatic Symmetry Mirroring Helper (`D-16` #1 remodeling multiplier):
   * Writes once and mirrors across `pivot.x` (`mirrorX`) and/or `pivot.z` (`mirrorZ`),
   * automatically flipping `facing`/`hinge`/`axis`/`shape` via tested D4 transforms!
   */
  withSymmetry(
    pivot: { readonly x?: number; readonly z?: number },
    opts: { readonly mirrorX?: boolean; readonly mirrorZ?: boolean },
    fn: (
      symSet: (x: number, y: number, z: number, specOrId: BlockStateSpec | string, props?: BlockProperties, policy?: WritePolicy) => number,
      symClear: (x: number, y: number, z: number) => number,
    ) => void,
  ): void {
    const mx = Boolean(opts.mirrorX && pivot.x !== undefined);
    const mz = Boolean(opts.mirrorZ && pivot.z !== undefined);
    const px = pivot.x ?? 0;
    const pz = pivot.z ?? 0;

    const getVariants = (x: number, y: number, z: number): Array<{ x: number; y: number; z: number; d4: TransformD4 }> => {
      const pts: Array<{ x: number; y: number; z: number; d4: TransformD4 }> = [
        { x, y, z, d4: { rotY: 0, mirrorX: false } },
      ];
      const rx = Math.round(2 * px - x);
      const rz = Math.round(2 * pz - z);
      if (mx) pts.push({ x: rx, y, z, d4: { rotY: 0, mirrorX: true } });
      if (mz) pts.push({ x, y, z: rz, d4: { rotY: 180, mirrorX: true } });
      if (mx && mz) pts.push({ x: rx, y, z: rz, d4: { rotY: 180, mirrorX: false } });
      const seen = new Set<string>();
      return pts.filter((p) => {
        const k = posKey(p.x, p.y, p.z);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    };

    const symSet = (
      x: number, y: number, z: number,
      specOrId: BlockStateSpec | string,
      props?: BlockProperties,
      policy: WritePolicy = "green_replace",
    ): number => {
      let baseSpec: BlockStateSpec;
      if (typeof specOrId === "string") {
        const fullId = normId(specOrId);
        const rawProps: Record<string, string> = {};
        if (props) {
          for (const [k, v] of Object.entries(props)) rawProps[k] = String(v);
        }
        if (
          fullId.endsWith("_leaves") &&
          rawProps.persistent === undefined &&
          this.mcSnapshot.blocks[fullId]?.properties.persistent?.includes("true")
        ) {
          rawProps.persistent = "true";
        }
        baseSpec = makeBlockState(fullId, rawProps);
      } else {
        baseSpec = specOrId;
      }
      let count = 0;
      for (const v of getVariants(x, y, z)) {
        const ts = v.d4.rotY === 0 && !v.d4.mirrorX ? baseSpec : transformBlockStateD4(baseSpec, v.d4);
        if (this.set(v.x, v.y, v.z, ts, undefined, policy)) count++;
      }
      return count;
    };

    const symClear = (x: number, y: number, z: number): number => {
      let count = 0;
      for (const v of getVariants(x, y, z)) {
        if (this.clear(v.x, v.y, v.z)) count++;
      }
      return count;
    };

    fn(symSet, symClear);
  }

  /**
   * Facade Local UV+Depth Coordinate Frame (`D-16`):
   * `u`: 0..width-1 left-to-right when facing the wall from outside;
   * `v`: 0..height-1 upward from `bounds.min.y`;
   * `d`: 0 = wall plane, `d > 0` = outward into exterior air, `d < 0` = inward recess!
   * Auto-maps relative directions (`"out"|"in"|"left"|"right"`) to world cardinal directions!
   */
  onFacade(bounds: Bounds3, facing: HorizontalDir, fn: (api: FacadeLocalApi) => void): void {
    const height = bounds.max.y - bounds.min.y + 1;
    const width = facing === "north" || facing === "south"
      ? bounds.max.x - bounds.min.x + 1
      : bounds.max.z - bounds.min.z + 1;

    const dirMap: Readonly<Record<HorizontalDir, { out: HorizontalDir; in: HorizontalDir; left: HorizontalDir; right: HorizontalDir }>> = {
      north: { out: "north", in: "south", left: "east", right: "west" },
      south: { out: "south", in: "north", left: "west", right: "east" },
      east: { out: "east", in: "west", left: "south", right: "north" },
      west: { out: "west", in: "east", left: "north", right: "south" },
    };

    const toWorld = (u: number, v: number, d = 0): Vec3 => {
      const y = bounds.min.y + v;
      if (facing === "north") return { x: bounds.max.x - u, y, z: bounds.min.z - d };
      if (facing === "south") return { x: bounds.min.x + u, y, z: bounds.max.z + d };
      if (facing === "east") return { x: bounds.max.x + d, y, z: bounds.max.z - u };
      return { x: bounds.min.x - d, y, z: bounds.min.z + u };
    };

    const resolveProps = (props?: BlockProperties): BlockProperties | undefined => {
      if (!props) return undefined;
      const out: Record<string, string> = { ...props };
      if (out.facing === "out" || out.facing === "in" || out.facing === "left" || out.facing === "right") {
        out.facing = dirMap[facing][out.facing];
      }
      return out;
    };

    const api: FacadeLocalApi = {
      width,
      height,
      toWorld,
      at: (u, v, d = 0) => { const p = toWorld(u, v, d); return this.currentAt(p.x, p.y, p.z); },
      baseAt: (u, v, d = 0) => { const p = toWorld(u, v, d); return this.baseAt(p.x, p.y, p.z); },
      dir: (rel) => dirMap[facing][rel],
      set: (u, v, d, blockId, props, policy = "green_replace") => {
        const p = toWorld(u, v, d);
        return this.set(p.x, p.y, p.z, blockId, resolveProps(props), policy);
      },
      swap: (u, v, d, targetOrWeighted, extraProps, policy = "green_replace") => {
        const p = toWorld(u, v, d);
        return this.swap(p.x, p.y, p.z, targetOrWeighted, resolveProps(extraProps), policy);
      },
      clear: (u, v, d = 0) => { const p = toWorld(u, v, d); return this.clear(p.x, p.y, p.z); },
    };
    fn(api);
  }

  /** Copies a 3D region to `dstMin` with optional D4 rotation/mirroring (reuses tested `d4.ts`!). */
  cloneRegion(
    srcBounds: Bounds3,
    dstMin: Vec3,
    d4: TransformD4 = { rotY: 0, mirrorX: false },
    opts?: { readonly skipAir?: boolean; readonly writePolicy?: WritePolicy; readonly maskFn?: VoxelMask },
  ): number {
    const boxSize: Vec3 = {
      x: srcBounds.max.x - srcBounds.min.x + 1,
      y: srcBounds.max.y - srcBounds.min.y + 1,
      z: srcBounds.max.z - srcBounds.min.z + 1,
    };
    const skipAir = opts?.skipAir ?? true;
    const policy = opts?.writePolicy ?? "green_replace";
    // Snapshot source voxels first so overlapping src/dst clones never corrupt themselves!
    const snap: Array<{ lx: number; ly: number; lz: number; spec: BlockStateSpec | null }> = [];
    for (let y = srcBounds.min.y; y <= srcBounds.max.y; y++) {
      for (let z = srcBounds.min.z; z <= srcBounds.max.z; z++) {
        for (let x = srcBounds.min.x; x <= srcBounds.max.x; x++) {
          if (opts?.maskFn && !opts.maskFn(x, y, z)) continue;
          const spec = this.currentAt(x, y, z);
          if (skipAir && spec === null) continue;
          snap.push({ lx: x - srcBounds.min.x, ly: y - srcBounds.min.y, lz: z - srcBounds.min.z, spec });
        }
      }
    }
    let changed = 0;
    for (const item of snap) {
      const tp = transformVoxelPos({ x: item.lx, y: item.ly, z: item.lz }, boxSize, d4);
      const tx = dstMin.x + tp.x, ty = dstMin.y + tp.y, tz = dstMin.z + tp.z;
      if (item.spec === null) {
        if (this.clear(tx, ty, tz)) changed++;
      } else {
        const ts = d4.rotY === 0 && !d4.mirrorX ? item.spec : transformBlockStateD4(item.spec, d4);
        if (this.set(tx, ty, tz, ts, undefined, policy)) changed++;
      }
    }
    return changed;
  }

  /** Stacks `count` copies of `srcBounds` stepped by `stepVec` (great for repeating tower floors & colonnade bays!). */
  stackRegion(
    srcBounds: Bounds3,
    stepVec: Vec3,
    count: number,
    opts?: { readonly skipAir?: boolean; readonly writePolicy?: WritePolicy; readonly maskFn?: VoxelMask },
  ): number {
    let total = 0;
    for (let k = 1; k <= count; k++) {
      total += this.cloneRegion(
        srcBounds,
        {
          x: srcBounds.min.x + stepVec.x * k,
          y: srcBounds.min.y + stepVec.y * k,
          z: srcBounds.min.z + stepVec.z * k,
        },
        { rotY: 0, mirrorX: false },
        opts,
      );
    }
    return total;
  }

  /** Moves GREEN voxels in `srcBounds` by `deltaVec` (clears GREEN source cells safely; never deletes locked blocks!). */
  moveRegion(
    srcBounds: Bounds3,
    deltaVec: Vec3,
    opts?: { readonly skipAir?: boolean; readonly writePolicy?: WritePolicy; readonly maskFn?: VoxelMask },
  ): number {
    const skipAir = opts?.skipAir ?? true;
    const policy = opts?.writePolicy ?? "green_replace";
    const snap: Array<{ x: number; y: number; z: number; spec: BlockStateSpec }> = [];
    for (let y = srcBounds.min.y; y <= srcBounds.max.y; y++) {
      for (let z = srcBounds.min.z; z <= srcBounds.max.z; z++) {
        for (let x = srcBounds.min.x; x <= srcBounds.max.x; x++) {
          if (!this.isGreen(x, y, z)) continue;
          if (opts?.maskFn && !opts.maskFn(x, y, z)) continue;
          const spec = this.currentAt(x, y, z);
          if (skipAir && !spec) continue;
          if (spec) snap.push({ x, y, z, spec });
        }
      }
    }
    for (const s of snap) this.clear(s.x, s.y, s.z);
    let moved = 0;
    for (const s of snap) {
      if (this.set(s.x + deltaVec.x, s.y + deltaVec.y, s.z + deltaVec.z, s.spec, undefined, policy)) moved++;
    }
    return moved;
  }

  // --- Layer 2: WorldEdit / Axiom Composable Masks & Patterns ---
  readonly mask = {
    onlyGreen: (): VoxelMask => (x, y, z) => this.isGreen(x, y, z),
    reskinnable: (): VoxelMask => (x, y, z) => this.isReskinnable(x, y, z),
    block: (...ids: string[]): VoxelMask => {
      const set = new Set(ids.map((id) => normId(id)));
      return (x, y, z) => {
        const cur = this.currentAt(x, y, z);
        return cur !== null && set.has(cur.blockId);
      };
    },
    baseBlock: (...ids: string[]): VoxelMask => {
      const set = new Set(ids.map((id) => normId(id)));
      return (x, y, z) => {
        const b = this.baseAt(x, y, z);
        return b !== null && set.has(b.blockId);
      };
    },
    /** Matches ALL variants of one or more material families (e.g. "oak", "spruce", "stone_bricks", "deepslate", "quartz"). */
    family: (...families: string[]): VoxelMask => (x, y, z) => {
      const cur = this.currentAt(x, y, z);
      return cur !== null && families.some((fam) => isBlockInFamily(cur.blockId, fam));
    },
    /** OKLab neighbor color matching (selects blocks whose representative color is within `maxDeltaE` of `refBlockId`). */
    colorNear: (refBlockId: string, maxDeltaE = 0.14): VoxelMask => {
      const refLab = getBlockApproxOklab(refBlockId);
      return (x, y, z) => {
        const cur = this.currentAt(x, y, z);
        if (!cur) return false;
        if (cur.blockId === normId(refBlockId)) return true;
        if (!refLab) return false;
        const cLab = getBlockApproxOklab(cur.blockId);
        return cLab !== null && oklabDistance(refLab, cLab) <= maxDeltaE;
      };
    },
    /** Magic-wand connected-component mask seeded from `seeds` (Wave 4A C9: exact `maxVoxels` cap & per-seed block matching!). */
    connectedFrom: (
      seeds: readonly Vec3[],
      opts?: { readonly match?: "same_block" | "same_family" | "non_air" | VoxelMask; readonly maxVoxels?: number; readonly bounds?: Bounds3; readonly diagonal?: boolean },
    ): VoxelMask & { readonly voxelCount?: number; readonly truncated?: boolean } => {
      const maxVox = Math.max(0, Math.trunc(opts?.maxVoxels ?? 4096));
      const b = opts?.bounds ?? this.getBounds();
      const visited = new Set<string>();
      const queue: Array<{ readonly x: number; readonly y: number; readonly z: number; readonly seedBlockId: string }> = [];
      let truncated = false;

      const matches = (x: number, y: number, z: number, seedBlockId: string): boolean => {
        if (x < b.min.x || y < b.min.y || z < b.min.z || x > b.max.x || y > b.max.y || z > b.max.z) return false;
        const cur = this.currentAt(x, y, z);
        if (!cur) return false;
        if (typeof opts?.match === "function") return opts.match(x, y, z);
        if (opts?.match === "non_air") return true;
        if (opts?.match === "same_family") {
          const baseWord = seedBlockId.replace(/^minecraft:/, "").replace(/^(stripped|mossy|cracked|polished|chiseled|cobbled)_/, "").split("_")[0]!;
          return isBlockInFamily(cur.blockId, baseWord);
        }
        return cur.blockId === seedBlockId;
      };

      for (const s of seeds) {
        const cur = this.currentAt(s.x, s.y, s.z);
        if (!cur) continue;
        if (!matches(s.x, s.y, s.z, cur.blockId)) continue;
        const k = posKey(s.x, s.y, s.z);
        if (visited.has(k)) continue;
        if (visited.size >= maxVox) {
          truncated = true;
          break;
        }
        visited.add(k);
        queue.push({ x: s.x, y: s.y, z: s.z, seedBlockId: cur.blockId });
      }
      let qh = 0;
      while (qh < queue.length) {
        const p = queue[qh++]!;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            for (let dx = -1; dx <= 1; dx++) {
              if (dx === 0 && dy === 0 && dz === 0) continue;
              if (!opts?.diagonal && Math.abs(dx) + Math.abs(dy) + Math.abs(dz) !== 1) continue;
              const nx = p.x + dx, ny = p.y + dy, nz = p.z + dz;
              const nk = posKey(nx, ny, nz);
              if (!visited.has(nk) && matches(nx, ny, nz, p.seedBlockId)) {
                if (visited.size >= maxVox) {
                  truncated = true;
                  break;
                }
                visited.add(nk);
                queue.push({ x: nx, y: ny, z: nz, seedBlockId: p.seedBlockId });
              }
            }
            if (truncated) break;
          }
          if (truncated) break;
        }
        if (truncated) break;
      }
      const fn: VoxelMask & { voxelCount?: number; truncated?: boolean } = (x, y, z) => visited.has(posKey(x, y, z));
      fn.voxelCount = visited.size;
      fn.truncated = truncated;
      return fn;
    },
    /** Anti-roof-piercing guard (D-16): true only when `(x,y,z)` is NOT a sloped roof stair/slab and stays under roof ridge! */
    belowRoof: (): VoxelMask => (x, y, z) => {
      const cur = this.baseAt(x, y, z);
      if (cur && (cur.blockId.endsWith("_stairs") || cur.blockId.endsWith("_slab"))) return false;
      for (let dy = 1; dy <= 2; dy++) {
        const up = this.baseAt(x, y + dy, z);
        if (up && (up.blockId.endsWith("_stairs") || up.blockId.endsWith("_slab"))) return true;
      }
      // Also allow lower wall positions if there's a roof stair higher up in the column
      for (let dy = 3; dy <= 16; dy++) {
        const up = this.baseAt(x, y + dy, z);
        if (up && up.blockId.endsWith("_stairs")) return true;
      }
      return false;
    },
    exposed: (): VoxelMask => (x, y, z) => this.currentAt(x, y, z) !== null && this.exposedFaces(x, y, z) > 0,
    and: (...masks: VoxelMask[]): VoxelMask => (x, y, z) => masks.every((m) => m(x, y, z)),
    or: (...masks: VoxelMask[]): VoxelMask => (x, y, z) => masks.some((m) => m(x, y, z)),
    not: (m: VoxelMask): VoxelMask => (x, y, z) => !m(x, y, z),
  };

  readonly pat = {
    solid: (blockId: string, props: BlockProperties = {}): BlockPattern => () => {
      const fullId = normId(blockId);
      const rawProps: Record<string, string> = {};
      for (const [k, v] of Object.entries(props)) rawProps[k] = String(v);
      if (
        fullId.endsWith("_leaves") &&
        rawProps.persistent === undefined &&
        this.mcSnapshot.blocks[fullId]?.properties.persistent?.includes("true")
      ) {
        rawProps.persistent = "true";
      }
      return makeBlockState(fullId, rawProps);
    },

    /** Preserves compatible state properties (facing/half/shape/axis/waterlogged/type) when swapping materials! */
    preserve: (targetBlockId: string, extraProps?: BlockProperties): BlockPattern => {
      const fullId = normId(targetBlockId);
      return (_x, _y, _z, existing) =>
        makeBlockState(fullId, normPropsForBlock(fullId, extraProps, existing, true, this.mcSnapshot));
    },

    /** Variant-aware material family swap (e.g. `oak_stairs -> deepslate_tile_stairs`, `oak_slab -> deepslate_tile_slab`!). */
    familySwap: (targetFamily: string): BlockPattern => (_x, _y, _z, existing) => {
      const targetId = existing ? mapBlockToFamily(existing.blockId, targetFamily, this.mcSnapshot) : normId(targetFamily);
      return makeBlockState(targetId, normPropsForBlock(targetId, undefined, existing, true, this.mcSnapshot));
    },

    /** 3D clustered noise mixing (60/30/10 organic patches, zero noisy block-vomit!) with per-entry props & property preservation. */
    cluster: (entries: readonly WeightedBlockEntry[], scale = 0.28): BlockPattern => {
      const total = entries.reduce((s, e) => s + e.weight, 0) || 1;
      const cumulative = entries.map((e, i) => ({
        pat: this.pat.preserve(e.blockId, e.props),
        threshold: entries.slice(0, i + 1).reduce((s, x) => s + x.weight, 0) / total,
      }));
      return (x, y, z, existing) => {
        const n = this.noise3D(x, y, z, scale);
        for (const c of cumulative) {
          if (n <= c.threshold) return c.pat(x, y, z, existing);
        }
        return cumulative[cumulative.length - 1]!.pat(x, y, z, existing);
      };
    },

    /** Explicit model-toggled OKLab palette match with optional organic color jitter (`jitter: 0` = pure solid, `0.04..0.10` = subtle weathering). */
    paletteMatch: (targetBlockId: string, opts?: { readonly jitter?: number; readonly scale?: number }): BlockPattern => {
      const jitter = opts?.jitter ?? 0;
      const scale = opts?.scale ?? 0.3;
      const cands = findColorJitterCandidates(targetBlockId, jitter, this.mcSnapshot, 4);
      if (cands.length <= 1) return this.pat.preserve(targetBlockId);
      const weights = cands.map((id, i) => ({ blockId: id, weight: i === 0 ? 55 : Math.max(10, 30 - i * 8) }));
      return this.pat.cluster(weights, scale);
    },

    /** Axiom-style AutoShade: maps local vertical height & overhanging shadow smoothly across a dark->light ramp! */
    autoshade: (yMin: number, yMax: number, darkToLightIds: readonly string[], noiseStrength = 0.14): BlockPattern => {
      const pats = darkToLightIds.map((id) => this.pat.preserve(id));
      const span = Math.max(1, yMax - yMin);
      return (x, y, z, existing) => {
        const heightNorm = Math.max(0, Math.min(1, (y - yMin) / span));
        const eaveShadow = (!this.isAir(x, y + 1, z) || !this.isAir(x, y + 2, z)) ? -0.18 : 0;
        const n = (this.noise3D(x, y, z, 0.3) - 0.5) * 2 * noiseStrength;
        const t = Math.max(0, Math.min(0.999, heightNorm + eaveShadow + n));
        return pats[Math.floor(t * pats.length)]!(x, y, z, existing);
      };
    },
  };

  // --- Layer 3: Calibrated High-Leverage Renovation Primitives (Optional — free loops remain 100% open!) ---

  /** 1. Property-preserving material replacement within bounds (Wave 4A: `matchAgainst: "base"` skips voxels already modified by earlier groups unless `overwriteEarlierGroups: true`!). */
  preserveReplace(
    bounds: Bounds3,
    fromBlockIds: readonly string[],
    pattern: BlockPattern,
    opts?: {
      readonly exposedOnly?: boolean;
      readonly writePolicy?: WritePolicy;
      readonly exclude?: VoxelMask;
      readonly matchAgainst?: "current" | "base";
      readonly includeReskinnable?: boolean;
      readonly overwriteEarlierGroups?: boolean;
    },
  ): number {
    const permMask = (opts?.includeReskinnable ?? true) ? this.mask.reskinnable() : this.mask.onlyGreen();
    const matchMask = opts?.matchAgainst === "base" ? this.mask.baseBlock(...fromBlockIds) : this.mask.block(...fromBlockIds);
    const parts: VoxelMask[] = [permMask, matchMask];
    if (opts?.matchAgainst === "base" && !opts?.overwriteEarlierGroups) {
      const curGroupId = this.activeGroup?.groupId ?? "default/edits";
      const fromSet = new Set(fromBlockIds.map((id) => normId(id)));
      parts.push((x, y, z) => {
        const k = posKey(x, y, z);
        const prevGid = this.editedByGroup.get(k);
        if (prevGid !== undefined && prevGid !== curGroupId) return false;
        if (this.overlay.has(k)) {
          const cur = this.currentAt(x, y, z);
          if (!cur || !fromSet.has(cur.blockId)) return false;
        }
        return true;
      });
    }
    if (opts?.exposedOnly) parts.push(this.mask.exposed());
    if (opts?.exclude) parts.push(this.mask.not(opts.exclude));
    return this.fill(bounds, pattern, this.mask.and(...parts), opts?.writePolicy ?? "replace_matching");
  }

  /** 2. Corner pillars + horizontal base plinth / stringcourse / eave band framing (Wave 4A: clamps `bandY` inside `bounds` & deduplicates corner/edge writes!). */
  planarFrameAndBand(
    bounds: Bounds3,
    opts: {
      readonly pillarBlock?: string;
      readonly bandYLevels?: readonly number[];
      readonly bandBlock?: string;
      readonly writePolicy?: WritePolicy;
      readonly exclude?: VoxelMask;
    },
  ): number {
    const policy = opts.writePolicy ?? "green_replace";
    const writtenCoords = new Set<string>();
    const rawCorners: readonly [number, number][] = [
      [bounds.min.x, bounds.min.z], [bounds.max.x, bounds.min.z],
      [bounds.min.x, bounds.max.z], [bounds.max.x, bounds.max.z],
    ];
    const uniqueCorners: Array<readonly [number, number]> = [];
    const seenCorner = new Set<string>();
    for (const c of rawCorners) {
      const ck = `${c[0]},${c[1]}`;
      if (!seenCorner.has(ck)) {
        seenCorner.add(ck);
        uniqueCorners.push(c);
      }
    }

    if (opts.pillarBlock) {
      const pPat = this.pat.preserve(opts.pillarBlock);
      for (const [cx, cz] of uniqueCorners) {
        for (let y = bounds.min.y; y <= bounds.max.y; y++) {
          if (opts.exclude && opts.exclude(cx, y, cz)) continue;
          const ex = this.currentAt(cx, y, cz);
          if (this.set(cx, y, cz, pPat(cx, y, cz, ex), undefined, policy)) {
            writtenCoords.add(posKey(cx, y, cz));
          }
        }
      }
    }
    if (opts.bandBlock && opts.bandYLevels) {
      const bPat = this.pat.preserve(opts.bandBlock);
      const uniqueZ = bounds.min.z === bounds.max.z ? [bounds.min.z] : [bounds.min.z, bounds.max.z];
      const uniqueX = bounds.min.x === bounds.max.x ? [bounds.min.x] : [bounds.min.x, bounds.max.x];
      const seenBandY = new Set<number>();
      for (const by of opts.bandYLevels) {
        // Strictly reject bandY outside bounds.min.y..bounds.max.y (never touch foundation outside bounds!)
        if (by < bounds.min.y || by > bounds.max.y) continue;
        if (seenBandY.has(by)) continue;
        seenBandY.add(by);
        const bandSeen = new Set<string>();
        const writeBandCell = (x: number, z: number) => {
          const bk = posKey(x, by, z);
          if (bandSeen.has(bk)) return;
          bandSeen.add(bk);
          if (opts.exclude && opts.exclude(x, by, z)) return;
          const ex = this.currentAt(x, by, z);
          if (ex && this.set(x, by, z, bPat(x, by, z, ex), undefined, policy)) {
            writtenCoords.add(bk);
          }
        };
        for (let x = bounds.min.x; x <= bounds.max.x; x++) {
          for (const z of uniqueZ) writeBandCell(x, z);
        }
        for (let z = bounds.min.z + 1; z < bounds.max.z; z++) {
          for (const x of uniqueX) writeBandCell(x, z);
        }
      }
    }
    return writtenCoords.size;
  }

  /** 3. Recessed window/door opening with automatic innerClearance check, accurate mode reporting (`recessed` | `outward_frame` | `flush_replace` | `blocked_behind`), and validated open shutters (Wave 4A). */
  recessedOpening(
    openingBounds: Bounds3,
    facing: HorizontalDir,
    opts: { readonly glassBlock?: string; readonly sillStairBlock?: string; readonly lintelSlabBlock?: string; readonly shutterTrapdoor?: string },
  ): {
    readonly mode: "recessed" | "outward_frame" | "flush_replace" | "blocked_behind";
    readonly changed: number;
    readonly outwardFramePlaced?: number;
    readonly blockedBehindPositions?: readonly Vec3[];
  } {
    const outVec: Readonly<Record<HorizontalDir, readonly [number, number]>> = {
      north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0],
    };
    const [ox, oz] = outVec[facing];
    let canRecess = true;
    const blockedBehindPositions: Vec3[] = [];
    for (let y = openingBounds.min.y; y <= openingBounds.max.y; y++) {
      for (let z = openingBounds.min.z; z <= openingBounds.max.z; z++) {
        for (let x = openingBounds.min.x; x <= openingBounds.max.x; x++) {
          const ix = x - ox, iz = z - oz;
          if (!this.isAir(ix, y, iz) || !this.isGreen(ix, y, iz)) {
            canRecess = false;
            blockedBehindPositions.push({ x: ix, y, z: iz });
          }
        }
      }
    }

    let changed = 0;
    let flushPlaced = 0;
    let outwardFramePlaced = 0;
    const glass = opts.glassBlock ?? "minecraft:glass_pane";
    if (canRecess) {
      for (let y = openingBounds.min.y; y <= openingBounds.max.y; y++) {
        for (let z = openingBounds.min.z; z <= openingBounds.max.z; z++) {
          for (let x = openingBounds.min.x; x <= openingBounds.max.x; x++) {
            if (this.clear(x, y, z)) changed++;
            if (this.set(x - ox, y, z - oz, glass, {}, "air_only")) changed++;
          }
        }
      }
    } else {
      for (let y = openingBounds.min.y; y <= openingBounds.max.y; y++) {
        for (let z = openingBounds.min.z; z <= openingBounds.max.z; z++) {
          for (let x = openingBounds.min.x; x <= openingBounds.max.x; x++) {
            if (this.set(x, y, z, glass, {}, "green_replace")) {
              changed++;
              flushPlaced++;
            }
          }
        }
      }
    }

    if (opts.sillStairBlock) {
      const opp: Record<HorizontalDir, HorizontalDir> = { north: "south", south: "north", east: "west", west: "east" };
      for (let z = openingBounds.min.z; z <= openingBounds.max.z; z++) {
        for (let x = openingBounds.min.x; x <= openingBounds.max.x; x++) {
          if (this.set(x + ox, openingBounds.min.y - 1, z + oz, opts.sillStairBlock, { facing: opp[facing], half: "top", waterlogged: "false" }, "air_only")) {
            changed++;
            outwardFramePlaced++;
          }
        }
      }
    }
    if (opts.lintelSlabBlock) {
      for (let z = openingBounds.min.z; z <= openingBounds.max.z; z++) {
        for (let x = openingBounds.min.x; x <= openingBounds.max.x; x++) {
          if (this.set(x + ox, openingBounds.max.y + 1, z + oz, opts.lintelSlabBlock, { type: "bottom", waterlogged: "false" }, "air_only")) {
            changed++;
            outwardFramePlaced++;
          }
        }
      }
    }
    if (opts.shutterTrapdoor) {
      const shutterProps: BlockProperties = {
        facing,
        half: "bottom",
        open: "true",
        powered: "false",
        waterlogged: "false",
      };
      const flankCoords: Array<{ readonly sx: number; readonly sz: number }> =
        facing === "north" || facing === "south"
          ? [
              { sx: openingBounds.min.x - 1, sz: (facing === "north" ? openingBounds.min.z : openingBounds.max.z) + oz },
              { sx: openingBounds.max.x + 1, sz: (facing === "north" ? openingBounds.min.z : openingBounds.max.z) + oz },
            ]
          : [
              { sx: (facing === "west" ? openingBounds.min.x : openingBounds.max.x) + ox, sz: openingBounds.min.z - 1 },
              { sx: (facing === "west" ? openingBounds.min.x : openingBounds.max.x) + ox, sz: openingBounds.max.z + 1 },
            ];
      for (const { sx, sz } of flankCoords) {
        for (let y = openingBounds.min.y; y <= openingBounds.max.y; y++) {
          const back = this.currentAt(sx - ox, y, sz - oz);
          if (!back || !getBlockPhysics(this.mcSnapshot, back).isFaceSturdySide) continue;
          if (!this.canSet(sx, y, sz, opts.shutterTrapdoor, shutterProps, { writePolicy: "air_only" })) continue;
          if (this.set(sx, y, sz, opts.shutterTrapdoor, shutterProps, "air_only")) {
            changed++;
            outwardFramePlaced++;
          }
        }
      }
    }

    const mode: "recessed" | "outward_frame" | "flush_replace" | "blocked_behind" = canRecess
      ? "recessed"
      : outwardFramePlaced > 0
        ? "outward_frame"
        : flushPlaced > 0
          ? "flush_replace"
          : "blocked_behind";

    return {
      mode,
      changed,
      outwardFramePlaced,
      ...(blockedBehindPositions.length > 0 ? { blockedBehindPositions } : {}),
    };
  }

  /** 4. `recladAndExtendRoof` — preserves roof silhouette, supports `exclude` & `trimPattern`! */
  recladAndExtendRoof(
    roofBounds: Bounds3,
    opts: {
      readonly fromRoofBlocks: readonly string[];
      readonly bodyPattern: BlockPattern;
      readonly slabPattern?: BlockPattern;
      readonly trimStairBlock?: string;
      readonly trimPattern?: BlockPattern;
      readonly backingBlock?: string;
      readonly extendEaves?: boolean;
      readonly exclude?: VoxelMask;
    },
  ): number {
    const fromSet = new Set(opts.fromRoofBlocks.map((id) => normId(id)));
    const roofVoxels: Array<{ x: number; y: number; z: number; spec: BlockStateSpec }> = [];
    for (let y = roofBounds.min.y; y <= roofBounds.max.y; y++) {
      for (let z = roofBounds.min.z; z <= roofBounds.max.z; z++) {
        for (let x = roofBounds.min.x; x <= roofBounds.max.x; x++) {
          if (opts.exclude && opts.exclude(x, y, z)) continue;
          const cur = this.currentAt(x, y, z);
          if (cur && fromSet.has(cur.blockId)) roofVoxels.push({ x, y, z, spec: cur });
        }
      }
    }
    if (roofVoxels.length === 0) return 0;

    let minX = 1e9, maxX = -1e9, minZ = 1e9, maxZ = -1e9;
    for (const rv of roofVoxels) {
      if (rv.x < minX) minX = rv.x; if (rv.x > maxX) maxX = rv.x;
      if (rv.z < minZ) minZ = rv.z; if (rv.z > maxZ) maxZ = rv.z;
    }

    let changed = 0;
    const trimPat = opts.trimPattern ?? (opts.trimStairBlock ? this.pat.preserve(opts.trimStairBlock) : null);
    const outDirMap: Readonly<Record<HorizontalDir, readonly [number, number]>> = {
      north: [0, 1], south: [0, -1], east: [-1, 0], west: [1, 0],
    };

    for (const rv of roofVoxels) {
      const isStair = rv.spec.blockId.endsWith("_stairs");
      const isSlab = rv.spec.blockId.endsWith("_slab");
      if (isSlab) {
        if (opts.slabPattern) {
          const nextSpec = opts.slabPattern(rv.x, rv.y, rv.z, rv.spec);
          if (this.set(rv.x, rv.y, rv.z, nextSpec, undefined, "replace_matching", rv.spec.blockId)) changed++;
        }
        continue;
      }

      const onOuterEdge = rv.x === minX || rv.x === maxX || rv.z === minZ || rv.z === maxZ;
      const nextSpec = trimPat && onOuterEdge && isStair
        ? trimPat(rv.x, rv.y, rv.z, rv.spec)
        : opts.bodyPattern(rv.x, rv.y, rv.z, rv.spec);
      if (this.set(rv.x, rv.y, rv.z, nextSpec, undefined, "replace_matching", rv.spec.blockId)) changed++;

      if (opts.extendEaves && isStair && rv.spec.properties.half === "bottom" && rv.spec.properties.facing) {
        const f = rv.spec.properties.facing as HorizontalDir;
        const [ox, oz] = outDirMap[f];
        const ex = rv.x + ox, ey = rv.y - 1, ez = rv.z + oz;
        const outOfFootprint = ex < minX || ex > maxX || ez < minZ || ez > maxZ;
        if (
          outOfFootprint &&
          !(opts.exclude && opts.exclude(ex, ey, ez)) &&
          this.isAir(ex, rv.y, ez) &&
          this.isAir(ex, ey, ez)
        ) {
          const eaveSpec = (trimPat ?? opts.bodyPattern)(ex, ey, ez, rv.spec);
          if (this.set(ex, ey, ez, eaveSpec, undefined, "air_only")) changed++;
        }
      }

      if (opts.backingBlock && isStair && rv.spec.properties.half === "bottom") {
        const isCorner = rv.spec.properties.shape && rv.spec.properties.shape !== "straight";
        if (
          isCorner &&
          !(opts.exclude && opts.exclude(rv.x, rv.y - 1, rv.z)) &&
          this.isAir(rv.x, rv.y - 1, rv.z) &&
          this.isAir(rv.x, rv.y - 2, rv.z) &&
          this.isAir(rv.x, rv.y - 3, rv.z)
        ) {
          if (this.set(rv.x, rv.y - 1, rv.z, opts.backingBlock, {}, "air_only")) changed++;
        }
      }
    }
    return changed;
  }

  /** 5. Pure-TS discrete Chebyshev distance-field hipped/pitched roof with solid backing (Wave 4A: clean even-width flat ridge via `Math.floor((minSpan - 1) / 2)`!). */
  distanceFieldRoof(
    footprintBounds: Bounds3,
    baseY: number,
    opts: { readonly stairBlock: string; readonly backingBlock: string; readonly ridgeSlabBlock?: string; readonly maxHeight?: number },
  ): number {
    const w = footprintBounds.max.x - footprintBounds.min.x + 1;
    const d = footprintBounds.max.z - footprintBounds.min.z + 1;
    const maxH = opts.maxHeight ?? Math.floor((Math.min(w, d) - 1) / 2);
    let changed = 0;

    for (let z = footprintBounds.min.z; z <= footprintBounds.max.z; z++) {
      for (let x = footprintBounds.min.x; x <= footprintBounds.max.x; x++) {
        const dn = z - footprintBounds.min.z;
        const ds = footprintBounds.max.z - z;
        const dw = x - footprintBounds.min.x;
        const de = footprintBounds.max.x - x;
        const dist = Math.min(dn, ds, dw, de);
        const h = Math.min(dist, maxH);
        const y = baseY + h;

        if (h === maxH && opts.ridgeSlabBlock) {
          if (this.set(x, y, z, opts.ridgeSlabBlock, { type: "bottom", waterlogged: "false" }, "air_only")) changed++;
          if (this.set(x, y - 1, z, opts.backingBlock, {}, "air_only")) changed++;
          continue;
        }
        const facing: HorizontalDir =
          dist === dn ? "south" : dist === ds ? "north" : dist === dw ? "east" : "west";
        if (this.set(x, y, z, opts.stairBlock, { facing, half: "bottom", waterlogged: "false" }, "air_only")) changed++;
        if (h > 0 && this.set(x, y - 1, z, opts.backingBlock, {}, "air_only")) changed++;
      }
    }
    return changed;
  }

  /**
   * 6. Optional safe eave/ceiling spawn-proof lighting (Wave 4A):
   * - Picks valid block state per light block (never attaches `hanging="true"` to `sea_lantern`/`glowstone`/`*_froglight`).
   * - Preserves full 2-block walkable headroom (avoids hanging lanterns at head-height `y = floorY + 2` in 3-tall rooms!).
   * - Covers expanded bounds (including negative coordinates!).
   * - Reports accurate `darkSpotsBefore` and `darkSpotsAfter` counts in `ctx.lastLightDiag`.
   */
  autoSpawnProofLight(
    bounds: Bounds3,
    opts?: { readonly maxLanterns?: number; readonly lanternBlock?: string; readonly allowCeilingEmbed?: boolean },
  ): number {
    const maxLanterns = opts?.maxLanterns ?? 8;
    const lanternId = normId(opts?.lanternBlock ?? "minecraft:lantern");
    const allowedProps = this.mcSnapshot.blocks[lanternId]?.properties;
    const isHangingLight = Boolean(allowedProps?.hanging?.includes("true"));
    const lightProps: BlockProperties = isHangingLight
      ? {
          hanging: "true",
          ...(allowedProps?.waterlogged?.includes("false") ? { waterlogged: "false" } : {}),
        }
      : {};
    const allowCeilingEmbed = !isHangingLight && (opts?.allowCeilingEmbed ?? true);

    const bMinX = Math.min(0, this.boundsMin.x);
    const bMinY = Math.min(0, this.boundsMin.y);
    const bMinZ = Math.min(0, this.boundsMin.z);
    const bMaxX = Math.max(this.base.size.x - 1, this.boundsMax.x);
    const bMaxY = Math.max(this.base.size.y - 1, this.boundsMax.y);
    const bMaxZ = Math.max(this.base.size.z - 1, this.boundsMax.z);
    const lSize = { x: bMaxX - bMinX + 1, y: bMaxY - bMinY + 1, z: bMaxZ - bMinZ + 1 };
    const offX = -bMinX, offY = -bMinY, offZ = -bMinZ;
    const inLightBox = (x: number, y: number, z: number) =>
      x >= bMinX && y >= bMinY && z >= bMinZ && x <= bMaxX && y <= bMaxY && z <= bMaxZ;

    const buildCurrentLightField = (): { readonly curPresence: Uint8Array; readonly light: Uint8Array } => {
      const vol = lSize.x * lSize.y * lSize.z;
      const curPresence = new Uint8Array(vol).fill(VoxelPresence.AIR);
      const curPalette = [...this.base.palette];
      const curIndices = new Uint16Array(vol);
      const tmpInterner = createBoundedPaletteInterner(curPalette, curIndices, curPresence);

      for (let by = 0; by < this.base.size.y; by++) {
        for (let bz = 0; bz < this.base.size.z; bz++) {
          for (let bx = 0; bx < this.base.size.x; bx++) {
            const bi = voxelIndex(bx, by, bz, this.base.size);
            const li = voxelIndex(bx + offX, by + offY, bz + offZ, lSize);
            curPresence[li] = this.base.presence[bi]!;
            curIndices[li] = this.base.paletteIndices[bi]!;
          }
        }
      }
      for (const [k, spec] of this.overlay.entries()) {
        const [x, y, z] = k.split(",").map(Number) as [number, number, number];
        if (!inLightBox(x, y, z)) continue;
        const li = voxelIndex(x + offX, y + offY, z + offZ, lSize);
        if (spec === null) {
          curPresence[li] = VoxelPresence.AIR;
          curIndices[li] = tmpInterner.getAirIndex();
        } else {
          curPresence[li] = VoxelPresence.BLOCK;
          curIndices[li] = tmpInterner.intern(spec);
        }
      }
      const curIr: CanonicalVoxelIR = {
        ...this.base,
        size: lSize,
        palette: curPalette,
        presence: curPresence,
        paletteIndices: curIndices,
      };
      return { curPresence, light: computeBlockLight3D(curIr, this.mcSnapshot) };
    };

    const yLo = Math.max(bMinY, bounds.min.y);
    const yHi = Math.min(bounds.max.y, bMaxY - 2);
    const zLo = Math.max(bMinZ, bounds.min.z);
    const zHi = Math.min(bounds.max.z, bMaxZ);
    const xLo = Math.max(bMinX, bounds.min.x);
    const xHi = Math.min(bounds.max.x, bMaxX);

    const countDarkInBounds = (curPresence: Uint8Array, light: Uint8Array): number => {
      let dark = 0;
      for (let y = yLo; y <= yHi; y++) {
        for (let z = zLo; z <= zHi; z++) {
          for (let x = xLo; x <= xHi; x++) {
            const floorSpec = this.currentAt(x, y, z);
            if (!floorSpec || !getBlockPhysics(this.mcSnapshot, floorSpec).isValidSpawn) continue;
            const up1Idx = voxelIndex(x + offX, y + 1 + offY, z + offZ, lSize);
            const up2Idx = voxelIndex(x + offX, y + 2 + offY, z + offZ, lSize);
            if (curPresence[up1Idx] === VoxelPresence.AIR && curPresence[up2Idx] === VoxelPresence.AIR && light[up1Idx]! < 1) {
              dark++;
            }
          }
        }
      }
      return dark;
    };

    let placed = 0;
    let darkSpotsBefore = 0;
    let darkSpotsAfter = 0;
    const skippedReasons: Record<string, number> = {};
    const bump = (r: string) => { skippedReasons[r] = (skippedReasons[r] ?? 0) + 1; };

    for (let iter = 0; iter < maxLanterns; iter++) {
      const { curPresence, light } = buildCurrentLightField();

      let bestSpot: { readonly x: number; readonly y: number; readonly z: number; readonly policy: WritePolicy } | null = null;
      let bestScore = -1;
      let darkCount = 0;

      for (let y = yLo; y <= yHi; y++) {
        for (let z = zLo; z <= zHi; z++) {
          for (let x = xLo; x <= xHi; x++) {
            const floorSpec = this.currentAt(x, y, z);
            if (!floorSpec || !getBlockPhysics(this.mcSnapshot, floorSpec).isValidSpawn) continue;
            const up1Idx = voxelIndex(x + offX, y + 1 + offY, z + offZ, lSize);
            const up2Idx = voxelIndex(x + offX, y + 2 + offY, z + offZ, lSize);
            if (curPresence[up1Idx] !== VoxelPresence.AIR || curPresence[up2Idx] !== VoxelPresence.AIR || light[up1Idx]! >= 1) {
              continue;
            }
            darkCount++;

            let chosenSlot: { readonly y: number; readonly policy: WritePolicy } | null = null;
            let failReason = "no_sturdy_ceiling_at_y+4";
            if (isHangingLight) {
              // Strictly require y+3 air slot under sturdy ceiling y+4 (keeps 2-block headroom y+1..y+2 100% clear!)
              const candHangY = y + 3;
              if (candHangY + 1 > bMaxY) {
                failReason = "exceeds_top_bounds";
              } else {
                const ceil3 = this.currentAt(x, y + 3, z);
                if (ceil3 !== null) {
                  failReason = "low_headroom_3tall";
                } else {
                  const ceil4 = this.currentAt(x, candHangY + 1, z);
                  if (!ceil4 || !getBlockPhysics(this.mcSnapshot, ceil4).isFaceSturdyDown) {
                    failReason = "no_sturdy_ceiling_at_y+4";
                  } else if (!this.isAir(x, candHangY, z)) {
                    failReason = "low_headroom";
                  } else if (!this.canSet(x, candHangY, z, lanternId, lightProps, { writePolicy: "air_only" })) {
                    failReason = "locked_hang_slot";
                  } else {
                    chosenSlot = { y: candHangY, policy: "air_only" };
                  }
                }
              }
            } else {
              // Full-block light (sea_lantern / glowstone / froglight): prefer air at y+3 below ceiling y+4,
              // OR flush ceiling embed at y+3 in 3-tall rooms (preserving full 2-block headroom y+1..y+2!).
              const candY = y + 3;
              if (candY > bMaxY) {
                failReason = "exceeds_top_bounds";
              } else if (this.isAir(x, candY, z)) {
                const ceil4 = candY + 1 <= bMaxY ? this.currentAt(x, candY + 1, z) : null;
                if (ceil4 && getBlockPhysics(this.mcSnapshot, ceil4).isFaceSturdyDown) {
                  if (this.canSet(x, candY, z, lanternId, lightProps, { writePolicy: "air_only" })) {
                    chosenSlot = { y: candY, policy: "air_only" };
                  } else {
                    failReason = "locked_hang_slot";
                  }
                } else {
                  failReason = "no_sturdy_ceiling_at_y+4";
                }
              } else if (allowCeilingEmbed) {
                if (this.canSet(x, candY, z, lanternId, lightProps, { writePolicy: "green_replace" })) {
                  chosenSlot = { y: candY, policy: "green_replace" };
                } else {
                  failReason = "locked_ceiling_slot";
                }
              } else {
                failReason = "low_headroom_3tall";
              }
            }

            if (chosenSlot === null) {
              if (iter === 0) bump(failReason);
              continue;
            }
            let darkNeighbors = 0;
            for (let dz = -3; dz <= 3; dz++) {
              for (let dx = -3; dx <= 3; dx++) {
                const nx = x + dx, nz = z + dz;
                if (!inLightBox(nx, y + 1, nz)) continue;
                const ni = voxelIndex(nx + offX, y + 1 + offY, nz + offZ, lSize);
                if (curPresence[ni] === VoxelPresence.AIR && light[ni]! === 0) darkNeighbors++;
              }
            }
            if (darkNeighbors > bestScore) {
              bestScore = darkNeighbors;
              bestSpot = { x, y: chosenSlot.y, z, policy: chosenSlot.policy };
            }
          }
        }
      }
      if (iter === 0) darkSpotsBefore = darkCount;
      darkSpotsAfter = darkCount;
      if (!bestSpot) break;
      if (this.set(bestSpot.x, bestSpot.y, bestSpot.z, lanternId, lightProps, bestSpot.policy)) {
        placed++;
      } else {
        break;
      }
    }

    if (placed > 0) {
      const afterField = buildCurrentLightField();
      darkSpotsAfter = countDarkInBounds(afterField.curPresence, afterField.light);
    }
    this.lastLightDiag = {
      placed,
      darkSpotsBefore,
      darkSpotsAfter,
      darkSpotsFound: darkSpotsAfter,
      skippedReasons,
    };
    return placed;
  }

  getRejectedOps(): readonly RejectedOpDetail[] {
    return this.rejectedOps.map((r) => ({ ...r, pos: { ...r.pos } }));
  }

  getExecutionSummary(): ScriptExecutionSummary {
    return {
      blockedOpsCount: this.blockedOpsCount,
      preSkippedCount: this.preSkippedCount,
      invalidBlockStateCount: this.invalidBlockStateCount,
      blockedByLockCount: this.blockedByLockCount,
      blockedByPolicyCount: this.blockedByPolicyCount,
      rejectedOpsSample: this.getRejectedOps(),
    };
  }

  getGroups(): readonly IntentPatchGroup[] {
    return this.groups.map((g) => ({
      groupId: g.groupId,
      order: g.order,
      ops: g.ops.map((op) => ({ ...op, pos: { ...op.pos } })),
    }));
  }

  compile(lockResult?: LockComputationResult): MaterializeResult {
    return materialize(
      this.snapshot,
      this.base,
      this.getGroups(),
      undefined,
      lockResult ?? computeTopologicalPermissionMask(this.base, this.mcSnapshot, { buildProfile: this.snapshot.buildProfile }),
      this.mcSnapshot,
    );
  }
}
