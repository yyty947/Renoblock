import {
  coordsFromIndex,
  posKey,
  voxelIndex,
  VoxelPresence,
  type BlockStateSpec,
  type CanonicalVoxelIR,
  type CompactPatchOp,
  type DimensionId,
  type GroupDecisionRecord,
  type GroupedPatchArtifact,
  type GroupToggleState,
  type RawNbtSidecar,
  type SiteIdentityDigest,
  type Vec3,
  type VoxelPresenceValue,
} from "@renoblock/contracts";
import { computeSidecarHash, computeSiteIdentityDigest } from "./locks.js";

export type VoxelLedgerStatus =
  | "built_as_planned"
  | "unbuilt_pending"
  | "player_hand_edited"
  | "permanently_rejected_respected"
  | "temporarily_hidden"
  | "ambiguous_conflict";

export interface VoxelLedgerEntry {
  readonly pos: Vec3;
  readonly status: VoxelLedgerStatus;
  readonly ownerGroupId: string | null;
  readonly decisionState: GroupToggleState | null;
  readonly basePresence: VoxelPresenceValue;
  readonly baseStateStr: string | null;
  readonly plannedPresence: VoxelPresenceValue | null;
  readonly plannedStateStr: string | null;
  readonly livePresence: VoxelPresenceValue;
  readonly liveStateStr: string | null;
  readonly sidecarChanged: boolean;
  readonly reason?: string;
}

export interface GroupLedgerProgress {
  readonly groupId: string;
  readonly order: number;
  readonly decisionState: GroupToggleState;
  readonly ownedVoxelCount: number;
  readonly builtAsPlannedCount: number;
  readonly unbuiltPendingCount: number;
  readonly playerHandEditedCount: number;
  readonly permanentlyRejectedRespectedCount: number;
  readonly temporarilyHiddenCount: number;
  readonly ambiguousConflictCount: number;
  readonly completionRatio: number;
}

export interface ConstructionLedgerSummary {
  readonly totalTrackedVoxels: number;
  readonly builtAsPlannedCount: number;
  readonly unbuiltPendingCount: number;
  readonly playerHandEditedCount: number;
  readonly permanentlyRejectedRespectedCount: number;
  readonly temporarilyHiddenCount: number;
  readonly ambiguousConflictCount: number;
  readonly sidecarModifiedCount: number;
  readonly protectedHandEditCount: number;
  readonly hasBlockingConflicts: boolean;
  readonly canAutoContinue: boolean;
  readonly continuationGuards: {
    readonly mustLockPositions: readonly Vec3[];
    readonly mustNotResurrectGroupIds: readonly string[];
    readonly deferredOrHiddenGroupIds: readonly string[];
    readonly requiresUserResolution: boolean;
    readonly blockingReasons: readonly string[];
  };
}

export interface ConstructionLedgerReport {
  readonly frameAligned: boolean;
  readonly baseSiteDigest: string;
  readonly liveSiteDigest: string;
  readonly baseSiteIdentity: SiteIdentityDigest;
  readonly liveSiteIdentity: SiteIdentityDigest;
  readonly entries: readonly VoxelLedgerEntry[];
  readonly groupProgress: Readonly<Record<string, GroupLedgerProgress>>;
  readonly protectedHandEditPositions: readonly Vec3[];
  readonly permanentlyRejectedGroupIds: readonly string[];
  readonly temporarilyHiddenGroupIds: readonly string[];
  readonly ambiguousConflicts: readonly VoxelLedgerEntry[];
  readonly summary: ConstructionLedgerSummary;
}

export interface ReconcileConstructionLedgerParams {
  readonly lastConfirmedBaseIr: CanonicalVoxelIR;
  readonly previousPatch: GroupedPatchArtifact;
  readonly groupDecisions?: readonly GroupDecisionRecord[];
  readonly permanentlyRejectedGroupIds?: readonly string[];
  readonly temporarilyHiddenGroupIds?: readonly string[];
  readonly currentLiveSiteIr: CanonicalVoxelIR;
  readonly baseSourceFileSha256?: string;
  readonly liveSourceFileSha256?: string;
  readonly dimensionId?: DimensionId;
}

interface NormalizedVoxelValue {
  readonly presence: VoxelPresenceValue;
  readonly stateStr: string | null;
}

interface VoxelOwnership {
  readonly pos: Vec3;
  readonly groupId: string;
  readonly decisionState: GroupToggleState;
  readonly planned: NormalizedVoxelValue;
  readonly invalidPlannedState: boolean;
}

function vec3Eq(a: Vec3, b: Vec3): boolean {
  return a.x === b.x && a.y === b.y && a.z === b.z;
}

function computeMinCorner(origin: Vec3, signedSize: Vec3): Vec3 {
  return {
    x: signedSize.x < 0 ? origin.x + signedSize.x + 1 : origin.x,
    y: signedSize.y < 0 ? origin.y + signedSize.y + 1 : origin.y,
    z: signedSize.z < 0 ? origin.z + signedSize.z + 1 : origin.z,
  };
}

function effectiveWorldOrigin(origin: Vec3, signedSize: Vec3, negativeShift: Vec3): Vec3 {
  const minCorner = computeMinCorner(origin, signedSize);
  return {
    x: minCorner.x + negativeShift.x,
    y: minCorner.y + negativeShift.y,
    z: minCorner.z + negativeShift.z,
  };
}

function inBounds(pos: Vec3, size: Vec3): boolean {
  return pos.x >= 0 && pos.y >= 0 && pos.z >= 0 && pos.x < size.x && pos.y < size.y && pos.z < size.z;
}

function readNormalizedVoxel(ir: CanonicalVoxelIR, idx: number): NormalizedVoxelValue {
  const pres = ir.presence[idx]! as VoxelPresenceValue;
  if (pres === VoxelPresence.BLOCK) {
    const spec = ir.palette[ir.paletteIndices[idx]!];
    if (spec && spec.blockId !== "minecraft:air") {
      return { presence: VoxelPresence.BLOCK, stateStr: spec.stateStr };
    }
    return { presence: VoxelPresence.AIR, stateStr: null };
  }
  return { presence: pres, stateStr: null };
}

function readOpTarget(
  op: CompactPatchOp,
  palette: readonly BlockStateSpec[],
): { readonly value: NormalizedVoxelValue; readonly invalid: boolean } {
  if (op.newPresence === VoxelPresence.BLOCK) {
    if (op.newStateIdx === undefined) {
      return { value: { presence: VoxelPresence.BLOCK, stateStr: null }, invalid: true };
    }
    const spec = palette[op.newStateIdx];
    if (!spec) {
      return { value: { presence: VoxelPresence.BLOCK, stateStr: null }, invalid: true };
    }
    if (spec.blockId === "minecraft:air") {
      return { value: { presence: VoxelPresence.AIR, stateStr: null }, invalid: false };
    }
    return { value: { presence: VoxelPresence.BLOCK, stateStr: spec.stateStr }, invalid: false };
  }
  return { value: { presence: op.newPresence, stateStr: null }, invalid: false };
}

function voxelValuesEqual(a: NormalizedVoxelValue, b: NormalizedVoxelValue): boolean {
  return a.presence === b.presence && a.stateStr === b.stateStr;
}

function buildPositionSidecarHashes(sidecar: RawNbtSidecar): Map<string, { readonly pos: Vec3; readonly hash: string }> {
  const beByPos = new Map<string, { readonly pos: Vec3; readonly items: RawNbtSidecar["blockEntities"][number][] }>();
  for (const be of sidecar.blockEntities) {
    const key = posKey(be.pos.x, be.pos.y, be.pos.z);
    let bucket = beByPos.get(key);
    if (!bucket) {
      bucket = { pos: { x: be.pos.x, y: be.pos.y, z: be.pos.z }, items: [] };
      beByPos.set(key, bucket);
    }
    bucket.items.push(be);
  }

  const entByPos = new Map<string, { readonly pos: Vec3; readonly items: RawNbtSidecar["entities"][number][] }>();
  for (const ent of sidecar.entities) {
    const ap = ent.meta.anchor.pos;
    const key = posKey(ap.x, ap.y, ap.z);
    let bucket = entByPos.get(key);
    if (!bucket) {
      bucket = { pos: { x: ap.x, y: ap.y, z: ap.z }, items: [] };
      entByPos.set(key, bucket);
    }
    bucket.items.push(ent);
  }

  const allKeys = new Set<string>([...beByPos.keys(), ...entByPos.keys()]);
  const hashes = new Map<string, { readonly pos: Vec3; readonly hash: string }>();
  for (const key of allKeys) {
    const beBucket = beByPos.get(key);
    const entBucket = entByPos.get(key);
    const pos = beBucket?.pos ?? entBucket!.pos;
    const hash = computeSidecarHash({
      blockEntities: beBucket?.items ?? [],
      entities: entBucket?.items ?? [],
      pendingBlockTicks: [],
      pendingFluidTicks: [],
    });
    hashes.set(key, { pos, hash });
  }
  return hashes;
}

function compareVec3Yzx(a: Vec3, b: Vec3): number {
  return a.y - b.y || a.z - b.z || a.x - b.x;
}

/**
 * Tri-Way Construction Ledger (Pillar C Stage 1-2):
 * Reconciles `lastConfirmedBaseIr` + `previousPatch` (with explicit player group decisions)
 * against `currentLiveSiteIr` using exact per-voxel op ownership and position-keyed sidecar hashes.
 * Never guesses coordinates on frame mismatch, never clobbers player hand-edits, never resurrects
 * `permanently_rejected` groups, and flags sidecar/BE-only mutations as `ambiguous_conflict`.
 */
export function reconcileConstructionLedger(
  params: ReconcileConstructionLedgerParams,
): ConstructionLedgerReport {
  const { lastConfirmedBaseIr, previousPatch, currentLiveSiteIr } = params;

  const dimensionId = params.dimensionId ?? previousPatch.baseSiteIdentity.dimensionId;
  const baseSourceSha = params.baseSourceFileSha256 ?? previousPatch.baseSiteIdentity.sourceFileSha256;
  const liveSourceSha = params.liveSourceFileSha256 ?? baseSourceSha;

  const baseSiteIdentity = computeSiteIdentityDigest(lastConfirmedBaseIr, baseSourceSha, dimensionId);
  const liveSiteIdentity = computeSiteIdentityDigest(currentLiveSiteIr, liveSourceSha, dimensionId);
  const baseSiteDigest = baseSiteIdentity.compositeDigest;
  const liveSiteDigest = liveSiteIdentity.compositeDigest;

  // Resolve deterministic per-group decision state:
  // `permanently_rejected` is strictly distinct from `temporarily_hidden` / `deferred` and never silently resurrected.
  const decisionMap = new Map<string, GroupToggleState>();
  if (params.groupDecisions && params.groupDecisions.length > 0) {
    const orderedDecisions = [...params.groupDecisions].sort((a, b) => {
      if (a.decidedAtIso && b.decidedAtIso && a.decidedAtIso !== b.decidedAtIso) {
        return a.decidedAtIso.localeCompare(b.decidedAtIso);
      }
      return 0;
    });
    for (const rec of orderedDecisions) {
      decisionMap.set(rec.groupId, rec.state);
    }
  }
  if (params.temporarilyHiddenGroupIds) {
    for (const gid of params.temporarilyHiddenGroupIds) {
      if (decisionMap.get(gid) !== "permanently_rejected") {
        decisionMap.set(gid, "temporarily_hidden");
      }
    }
  }
  if (params.permanentlyRejectedGroupIds) {
    for (const gid of params.permanentlyRejectedGroupIds) {
      decisionMap.set(gid, "permanently_rejected");
    }
  }

  const sortedGroups = [...previousPatch.groups].sort(
    (a, b) => a.order - b.order || a.groupId.localeCompare(b.groupId),
  );
  for (const g of sortedGroups) {
    if (!decisionMap.has(g.groupId)) {
      decisionMap.set(g.groupId, "enabled");
    }
  }

  const permanentlyRejectedGroupIds = [...decisionMap.entries()]
    .filter(([, state]) => state === "permanently_rejected")
    .map(([gid]) => gid)
    .sort();
  const temporarilyHiddenGroupIds = [...decisionMap.entries()]
    .filter(([, state]) => state === "temporarily_hidden")
    .map(([gid]) => gid)
    .sort();
  const deferredOrHiddenGroupIds = [...decisionMap.entries()]
    .filter(([, state]) => state === "temporarily_hidden" || state === "deferred")
    .map(([gid]) => gid)
    .sort();

  // Check strict frame alignment (size + effective world origin) BEFORE touching any coordinates.
  const baseOrigin = effectiveWorldOrigin(
    lastConfirmedBaseIr.originalFrame.originalPosition,
    lastConfirmedBaseIr.originalFrame.originalSignedSize,
    lastConfirmedBaseIr.originalFrame.negativeShift,
  );
  const liveOrigin = effectiveWorldOrigin(
    currentLiveSiteIr.originalFrame.originalPosition,
    currentLiveSiteIr.originalFrame.originalSignedSize,
    currentLiveSiteIr.originalFrame.negativeShift,
  );
  const patchOrigin = effectiveWorldOrigin(
    previousPatch.coordinateFrame.origin,
    previousPatch.coordinateFrame.signedSize,
    previousPatch.coordinateFrame.negativeShift,
  );

  const frameMismatchReasons: string[] = [];
  if (lastConfirmedBaseIr.dataVersion !== currentLiveSiteIr.dataVersion) {
    frameMismatchReasons.push(
      `data_version_mismatch(base=${lastConfirmedBaseIr.dataVersion},live=${currentLiveSiteIr.dataVersion})`,
    );
  }
  if (!vec3Eq(lastConfirmedBaseIr.size, currentLiveSiteIr.size)) {
    frameMismatchReasons.push(
      `size_mismatch(base=${lastConfirmedBaseIr.size.x}x${lastConfirmedBaseIr.size.y}x${lastConfirmedBaseIr.size.z},live=${currentLiveSiteIr.size.x}x${currentLiveSiteIr.size.y}x${currentLiveSiteIr.size.z})`,
    );
  }
  if (!vec3Eq(baseOrigin, liveOrigin)) {
    frameMismatchReasons.push(
      `origin_mismatch(base=${posKey(baseOrigin.x, baseOrigin.y, baseOrigin.z)},live=${posKey(liveOrigin.x, liveOrigin.y, liveOrigin.z)})`,
    );
  }
  if (!vec3Eq(baseOrigin, patchOrigin)) {
    frameMismatchReasons.push(
      `patch_origin_mismatch(base=${posKey(baseOrigin.x, baseOrigin.y, baseOrigin.z)},patch=${posKey(patchOrigin.x, patchOrigin.y, patchOrigin.z)})`,
    );
  }

  if (frameMismatchReasons.length > 0) {
    const reason = `frame_mismatch:${frameMismatchReasons.join(";")}`;
    const conflictEntry: VoxelLedgerEntry = {
      pos: { x: 0, y: 0, z: 0 },
      status: "ambiguous_conflict",
      ownerGroupId: null,
      decisionState: null,
      basePresence: VoxelPresence.UNSET,
      baseStateStr: null,
      plannedPresence: null,
      plannedStateStr: null,
      livePresence: VoxelPresence.UNSET,
      liveStateStr: null,
      sidecarChanged: false,
      reason,
    };

    const emptyProgress: Record<string, GroupLedgerProgress> = {};
    for (const g of sortedGroups) {
      emptyProgress[g.groupId] = {
        groupId: g.groupId,
        order: g.order,
        decisionState: decisionMap.get(g.groupId) ?? "enabled",
        ownedVoxelCount: 0,
        builtAsPlannedCount: 0,
        unbuiltPendingCount: 0,
        playerHandEditedCount: 0,
        permanentlyRejectedRespectedCount: 0,
        temporarilyHiddenCount: 0,
        ambiguousConflictCount: 0,
        completionRatio: 0,
      };
    }

    return {
      frameAligned: false,
      baseSiteDigest,
      liveSiteDigest,
      baseSiteIdentity,
      liveSiteIdentity,
      entries: [conflictEntry],
      groupProgress: emptyProgress,
      protectedHandEditPositions: [],
      permanentlyRejectedGroupIds,
      temporarilyHiddenGroupIds,
      ambiguousConflicts: [conflictEntry],
      summary: {
        totalTrackedVoxels: 1,
        builtAsPlannedCount: 0,
        unbuiltPendingCount: 0,
        playerHandEditedCount: 0,
        permanentlyRejectedRespectedCount: 0,
        temporarilyHiddenCount: 0,
        ambiguousConflictCount: 1,
        sidecarModifiedCount: 0,
        protectedHandEditCount: 0,
        hasBlockingConflicts: true,
        canAutoContinue: false,
        continuationGuards: {
          mustLockPositions: [],
          mustNotResurrectGroupIds: permanentlyRejectedGroupIds,
          deferredOrHiddenGroupIds,
          requiresUserResolution: true,
          blockingReasons: [reason],
        },
      },
    };
  }

  // 1. Build exact per-voxel ownership map by replaying `previousPatch.groups` in order.
  const ownershipByKey = new Map<string, VoxelOwnership>();
  for (const g of sortedGroups) {
    const decisionState = decisionMap.get(g.groupId) ?? "enabled";
    for (const op of g.ops) {
      if (op.newPresence === VoxelPresence.SKIP || op.newPresence === VoxelPresence.UNSET) {
        continue;
      }
      const { value: planned, invalid } = readOpTarget(op, previousPatch.palette);
      const key = posKey(op.pos.x, op.pos.y, op.pos.z);
      ownershipByKey.set(key, {
        pos: { x: op.pos.x, y: op.pos.y, z: op.pos.z },
        groupId: g.groupId,
        decisionState,
        planned,
        invalidPlannedState: invalid,
      });
    }
  }

  // 2. Build position-keyed sidecar (blockEntities + entities) hashes for base and live sites.
  const baseSidecarByKey = buildPositionSidecarHashes(lastConfirmedBaseIr.sidecar);
  const liveSidecarByKey = buildPositionSidecarHashes(currentLiveSiteIr.sidecar);

  // 3. Collect all relevant voxel coordinates:
  //    (a) every voxel touched by `previousPatch`,
  //    (b) every voxel where base and live block state/presence differ,
  //    (c) every voxel where position-keyed sidecar NBT changed.
  const relevantPositions = new Map<string, Vec3>();
  for (const [key, own] of ownershipByKey.entries()) {
    relevantPositions.set(key, own.pos);
  }

  const size = lastConfirmedBaseIr.size;
  const vol = size.x * size.y * size.z;
  for (let i = 0; i < vol; i++) {
    const baseVal = readNormalizedVoxel(lastConfirmedBaseIr, i);
    const liveVal = readNormalizedVoxel(currentLiveSiteIr, i);
    if (!voxelValuesEqual(baseVal, liveVal)) {
      const pos = coordsFromIndex(i, size);
      relevantPositions.set(posKey(pos.x, pos.y, pos.z), pos);
    }
  }

  const sidecarChangedKeys = new Set<string>();
  const allSidecarKeys = new Set<string>([...baseSidecarByKey.keys(), ...liveSidecarByKey.keys()]);
  for (const key of allSidecarKeys) {
    const bEntry = baseSidecarByKey.get(key);
    const lEntry = liveSidecarByKey.get(key);
    if (bEntry?.hash !== lEntry?.hash) {
      sidecarChangedKeys.add(key);
      if (!relevantPositions.has(key)) {
        const pos = lEntry?.pos ?? bEntry!.pos;
        relevantPositions.set(key, pos);
      }
    }
  }

  // 4. Deterministic YZX-ordered classification across all relevant voxels.
  const orderedPositions = [...relevantPositions.entries()].sort(([, a], [, b]) => compareVec3Yzx(a, b));

  interface MutableGroupCounters {
    readonly groupId: string;
    readonly order: number;
    readonly decisionState: GroupToggleState;
    ownedVoxelCount: number;
    builtAsPlannedCount: number;
    unbuiltPendingCount: number;
    playerHandEditedCount: number;
    permanentlyRejectedRespectedCount: number;
    temporarilyHiddenCount: number;
    ambiguousConflictCount: number;
  }

  const groupCounters = new Map<string, MutableGroupCounters>();
  for (const g of sortedGroups) {
    groupCounters.set(g.groupId, {
      groupId: g.groupId,
      order: g.order,
      decisionState: decisionMap.get(g.groupId) ?? "enabled",
      ownedVoxelCount: 0,
      builtAsPlannedCount: 0,
      unbuiltPendingCount: 0,
      playerHandEditedCount: 0,
      permanentlyRejectedRespectedCount: 0,
      temporarilyHiddenCount: 0,
      ambiguousConflictCount: 0,
    });
  }

  const entries: VoxelLedgerEntry[] = [];
  const protectedHandEditPositions: Vec3[] = [];
  const ambiguousConflicts: VoxelLedgerEntry[] = [];
  const blockingReasonSet = new Set<string>();

  let builtAsPlannedCount = 0;
  let unbuiltPendingCount = 0;
  let playerHandEditedCount = 0;
  let permanentlyRejectedRespectedCount = 0;
  let temporarilyHiddenCount = 0;
  let ambiguousConflictCount = 0;
  let sidecarModifiedCount = 0;

  for (const [key, pos] of orderedPositions) {
    const owner = ownershipByKey.get(key);
    const sidecarChanged = sidecarChangedKeys.has(key);
    const posInBounds = inBounds(pos, size);

    const baseVal: NormalizedVoxelValue = posInBounds
      ? readNormalizedVoxel(lastConfirmedBaseIr, voxelIndex(pos.x, pos.y, pos.z, size))
      : { presence: VoxelPresence.UNSET, stateStr: null };
    const liveVal: NormalizedVoxelValue = posInBounds
      ? readNormalizedVoxel(currentLiveSiteIr, voxelIndex(pos.x, pos.y, pos.z, size))
      : { presence: VoxelPresence.UNSET, stateStr: null };

    const blockUnchanged = voxelValuesEqual(baseVal, liveVal);

    let status: VoxelLedgerStatus;
    let reason: string | undefined;

    if (!posInBounds) {
      status = "ambiguous_conflict";
      reason = owner ? "planned_op_out_of_bounds" : "sidecar_out_of_bounds";
    } else if (owner?.invalidPlannedState) {
      status = "ambiguous_conflict";
      reason = "invalid_planned_state_index";
    } else if (sidecarChanged && (blockUnchanged || owner !== undefined)) {
      status = "ambiguous_conflict";
      reason = "sidecar_modified";
    } else if (owner) {
      const planned = owner.planned;
      if (owner.decisionState === "permanently_rejected") {
        if (blockUnchanged) {
          status = "permanently_rejected_respected";
        } else if (voxelValuesEqual(liveVal, planned)) {
          status = "ambiguous_conflict";
          reason = "permanently_rejected_manually_built";
        } else {
          status = "player_hand_edited";
        }
      } else if (owner.decisionState === "temporarily_hidden" || owner.decisionState === "deferred") {
        if (blockUnchanged) {
          status = "temporarily_hidden";
        } else {
          status = "player_hand_edited";
        }
      } else {
        // Group is enabled
        if (voxelValuesEqual(liveVal, planned)) {
          status = "built_as_planned";
        } else if (blockUnchanged) {
          status = "unbuilt_pending";
        } else {
          status = "player_hand_edited";
        }
      }
    } else {
      // Untouched by previousPatch, and either block state changed or sidecar changed
      status = "player_hand_edited";
    }

    const entry: VoxelLedgerEntry = {
      pos,
      status,
      ownerGroupId: owner ? owner.groupId : null,
      decisionState: owner ? owner.decisionState : null,
      basePresence: baseVal.presence,
      baseStateStr: baseVal.stateStr,
      plannedPresence: owner ? owner.planned.presence : null,
      plannedStateStr: owner ? owner.planned.stateStr : null,
      livePresence: liveVal.presence,
      liveStateStr: liveVal.stateStr,
      sidecarChanged,
      ...(reason !== undefined ? { reason } : {}),
    };
    entries.push(entry);

    if (sidecarChanged) sidecarModifiedCount++;

    switch (status) {
      case "built_as_planned":
        builtAsPlannedCount++;
        break;
      case "unbuilt_pending":
        unbuiltPendingCount++;
        break;
      case "player_hand_edited":
        playerHandEditedCount++;
        protectedHandEditPositions.push(pos);
        break;
      case "permanently_rejected_respected":
        permanentlyRejectedRespectedCount++;
        break;
      case "temporarily_hidden":
        temporarilyHiddenCount++;
        break;
      case "ambiguous_conflict":
        ambiguousConflictCount++;
        ambiguousConflicts.push(entry);
        protectedHandEditPositions.push(pos);
        if (reason) blockingReasonSet.add(reason);
        break;
    }

    if (owner) {
      const gc = groupCounters.get(owner.groupId);
      if (gc) {
        gc.ownedVoxelCount++;
        switch (status) {
          case "built_as_planned":
            gc.builtAsPlannedCount++;
            break;
          case "unbuilt_pending":
            gc.unbuiltPendingCount++;
            break;
          case "player_hand_edited":
            gc.playerHandEditedCount++;
            break;
          case "permanently_rejected_respected":
            gc.permanentlyRejectedRespectedCount++;
            break;
          case "temporarily_hidden":
            gc.temporarilyHiddenCount++;
            break;
          case "ambiguous_conflict":
            gc.ambiguousConflictCount++;
            break;
        }
      }
    }
  }

  const groupProgress: Record<string, GroupLedgerProgress> = {};
  for (const gc of groupCounters.values()) {
    const completionRatio =
      gc.decisionState !== "enabled"
        ? 0
        : gc.ownedVoxelCount === 0
          ? 1
          : gc.builtAsPlannedCount / gc.ownedVoxelCount;
    groupProgress[gc.groupId] = {
      groupId: gc.groupId,
      order: gc.order,
      decisionState: gc.decisionState,
      ownedVoxelCount: gc.ownedVoxelCount,
      builtAsPlannedCount: gc.builtAsPlannedCount,
      unbuiltPendingCount: gc.unbuiltPendingCount,
      playerHandEditedCount: gc.playerHandEditedCount,
      permanentlyRejectedRespectedCount: gc.permanentlyRejectedRespectedCount,
      temporarilyHiddenCount: gc.temporarilyHiddenCount,
      ambiguousConflictCount: gc.ambiguousConflictCount,
      completionRatio,
    };
  }

  const hasBlockingConflicts = ambiguousConflicts.length > 0;
  const blockingReasons = [...blockingReasonSet].sort();

  return {
    frameAligned: true,
    baseSiteDigest,
    liveSiteDigest,
    baseSiteIdentity,
    liveSiteIdentity,
    entries,
    groupProgress,
    protectedHandEditPositions,
    permanentlyRejectedGroupIds,
    temporarilyHiddenGroupIds,
    ambiguousConflicts,
    summary: {
      totalTrackedVoxels: entries.length,
      builtAsPlannedCount,
      unbuiltPendingCount,
      playerHandEditedCount,
      permanentlyRejectedRespectedCount,
      temporarilyHiddenCount,
      ambiguousConflictCount,
      sidecarModifiedCount,
      protectedHandEditCount: protectedHandEditPositions.length,
      hasBlockingConflicts,
      canAutoContinue: !hasBlockingConflicts,
      continuationGuards: {
        mustLockPositions: protectedHandEditPositions,
        mustNotResurrectGroupIds: permanentlyRejectedGroupIds,
        deferredOrHiddenGroupIds,
        requiresUserResolution: hasBlockingConflicts,
        blockingReasons,
      },
    },
  };
}
