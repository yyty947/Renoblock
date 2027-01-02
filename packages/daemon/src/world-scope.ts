import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Unzlib } from "fflate";
import * as NBT from "nbtify";
import {
  chunkKey,
  computeConnectedChunkIslands,
  normalizeDimensionId,
  parseChunkKey,
  type Bounds3,
  type ChunkCoord,
  type ChunkScopeAnchoredLabel,
  type ChunkScopeExpansionProposal,
  type ChunkScopeIsland,
  type ChunkScopeMode,
  type DimensionChunkWorkScope,
  type DimensionId,
  type Vec3,
  type WorldChunkWorkScopeState,
  type ZoneIntentRule,
} from "@renoblock/contracts";
import {
  classifyDecodedChunkEligibility,
  DecompressionLimitError,
  gunzipConcatSafe,
  resolveDimensionSubdirs,
  type ChunkEligibilityReport,
  type ChunkTrafficLight,
} from "@renoblock/io";
import { assertPathInside, atomicWriteJson } from "./paths.js";

const DEFAULT_MAX_AUTO_CHUNKS = 2;
const DEFAULT_PROTECTED_BUFFER_BLOCKS = 16;
const MAX_STORED_PROPOSALS_PER_DIM = 64;
const MCA_FULL_HEADER_BYTES = 8192;
const MCA_SECTOR_BYTES = 4096;
const MAX_SINGLE_CHUNK_DECOMPRESSED_BYTES = 64 * 1024 * 1024;

export type ChunkEligibilityStatus = ChunkTrafficLight | "empty";

export interface SingleChunkEligibilityInspection {
  readonly status: ChunkEligibilityStatus;
  readonly reason: string;
  readonly report?: ChunkEligibilityReport;
}

export interface AiScopeExpansionRequestOptions {
  readonly chunkEligibilityChecker: (
    dim: DimensionId,
    chunk: ChunkCoord,
  ) => ChunkEligibilityStatus | Promise<ChunkEligibilityStatus>;
  /** World-coordinate RED locked bounding boxes in this dimension. */
  readonly protectedBounds?: readonly Bounds3[];
  /** Buffer distance (in blocks) around RED locked rules that forces player confirmation. Default: 16 (1 chunk). */
  readonly protectedBufferBlocks?: number;
}

export type AiScopeExpansionOutcome =
  | {
      readonly outcome: "rejected";
      readonly reasonCode: "EMPTY_REQUEST" | "CHUNK_NOT_ELIGIBLE" | "CHUNK_PLAYER_EXCLUDED";
      readonly rejectedChunks: readonly ChunkCoord[];
      readonly message: string;
      readonly state: WorldChunkWorkScopeState;
    }
  | {
      readonly outcome: "already_covered";
      readonly addedChunks: readonly ChunkCoord[];
      readonly state: WorldChunkWorkScopeState;
    }
  | {
      readonly outcome: "auto_applied";
      readonly addedChunks: readonly ChunkCoord[];
      readonly state: WorldChunkWorkScopeState;
    }
  | {
      readonly outcome: "proposal_created";
      readonly proposal: ChunkScopeExpansionProposal;
      readonly proposalReasons: readonly string[];
      readonly state: WorldChunkWorkScopeState;
    };

function makeEpochId(): string {
  return `ep_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
}

function makeProposalId(): string {
  return `prop_${crypto.randomBytes(4).toString("hex")}`;
}

function makeLabelId(): string {
  return `lbl_${crypto.randomBytes(4).toString("hex")}`;
}

function compareChunkKeys(a: string, b: string): number {
  const pa = parseChunkKey(a);
  const pb = parseChunkKey(b);
  if (!pa || !pb) return a.localeCompare(b);
  return pa.cx - pb.cx || pa.cz - pb.cz;
}

export function normalizeChunkKeys(chunks: readonly (ChunkCoord | string)[]): string[] {
  const set = new Set<string>();
  for (const item of chunks) {
    if (typeof item === "string") {
      const parsed = parseChunkKey(item.trim());
      if (parsed) set.add(chunkKey(parsed.cx, parsed.cz));
    } else if (
      item &&
      typeof item.cx === "number" &&
      typeof item.cz === "number" &&
      Number.isFinite(item.cx) &&
      Number.isFinite(item.cz)
    ) {
      set.add(chunkKey(Math.trunc(item.cx), Math.trunc(item.cz)));
    }
  }
  return [...set].sort(compareChunkKeys);
}

function isDirectly4AdjacentToSet(key: string, targetSet: ReadonlySet<string>): boolean {
  const parsed = parseChunkKey(key);
  if (!parsed) return false;
  return (
    targetSet.has(chunkKey(parsed.cx + 1, parsed.cz)) ||
    targetSet.has(chunkKey(parsed.cx - 1, parsed.cz)) ||
    targetSet.has(chunkKey(parsed.cx, parsed.cz + 1)) ||
    targetSet.has(chunkKey(parsed.cx, parsed.cz - 1))
  );
}

function chunkIntersectsBufferedBoundsXZ(
  chunk: ChunkCoord,
  bounds: Bounds3,
  bufferBlocks: number,
): boolean {
  const minX = chunk.cx * 16;
  const maxX = minX + 15;
  const minZ = chunk.cz * 16;
  const maxZ = minZ + 15;
  const bMinX = Math.min(bounds.min.x, bounds.max.x) - bufferBlocks;
  const bMaxX = Math.max(bounds.min.x, bounds.max.x) + bufferBlocks;
  const bMinZ = Math.min(bounds.min.z, bounds.max.z) - bufferBlocks;
  const bMaxZ = Math.max(bounds.min.z, bounds.max.z) + bufferBlocks;
  return maxX >= bMinX && minX <= bMaxX && maxZ >= bMinZ && minZ <= bMaxZ;
}

export function createEmptyDimensionScope(
  dimensionId: DimensionId | string,
  maxAutoChunks = DEFAULT_MAX_AUTO_CHUNKS,
): DimensionChunkWorkScope {
  const normDim = normalizeDimensionId(String(dimensionId));
  return {
    dimensionId: normDim,
    playerChunks: [],
    excludedChunks: [],
    aiAddedChunks: [],
    anchoredLabels: [],
    aiLedger: {
      epochId: makeEpochId(),
      maxAutoChunks: Math.max(0, Math.trunc(maxAutoChunks)),
      baselineChunks: [],
      consumedAutoChunks: [],
      pendingProposals: [],
    },
  };
}

export function createInitialWorldScope(
  defaultDim: DimensionId | string = "minecraft:overworld",
): WorldChunkWorkScopeState {
  const normDim = normalizeDimensionId(String(defaultDim));
  return {
    scopeRevision: 1,
    mode: "allow_adjacent_2",
    byDimension: {
      [normDim]: createEmptyDimensionScope(normDim),
    },
    updatedAtIso: new Date().toISOString(),
  };
}

export function ensureDimensionScope(
  state: WorldChunkWorkScopeState,
  dim: DimensionId | string,
): DimensionChunkWorkScope {
  const normDim = normalizeDimensionId(String(dim));
  const existing = state.byDimension[normDim];
  if (existing) return existing;
  return createEmptyDimensionScope(normDim);
}

function withUpdatedDimension(
  state: WorldChunkWorkScopeState,
  dimScope: DimensionChunkWorkScope,
  opts?: { readonly mode?: ChunkScopeMode; readonly bumpRevision?: boolean },
): WorldChunkWorkScopeState {
  return {
    scopeRevision: opts?.bumpRevision === false ? state.scopeRevision : state.scopeRevision + 1,
    mode: opts?.mode ?? state.mode,
    byDimension: {
      ...state.byDimension,
      [dimScope.dimensionId]: dimScope,
    },
    updatedAtIso: new Date().toISOString(),
  };
}

/**
 * Adds player-authorized chunks (`S0`), removes them from `excludedChunks` & `aiAddedChunks`,
 * opens a NEW `epochId` with `baselineChunks = S0` (pruning/retaining active `aiAddedChunks` cleanly),
 * and increments `scopeRevision`.
 */
export function applyPlayerAddChunks(
  state: WorldChunkWorkScopeState,
  dim: DimensionId | string,
  chunks: readonly (ChunkCoord | string)[],
): WorldChunkWorkScopeState {
  const normDim = normalizeDimensionId(String(dim));
  const cur = ensureDimensionScope(state, normDim);
  const addKeys = normalizeChunkKeys(chunks);
  if (addKeys.length === 0) return state;

  const addSet = new Set(addKeys);
  const nextPlayerSet = new Set<string>(cur.playerChunks);
  for (const k of addKeys) nextPlayerSet.add(k);
  const nextPlayerChunks = [...nextPlayerSet].sort(compareChunkKeys);

  // Player explicitly re-adding an erased chunk clears it from excludedChunks
  const nextExcluded = cur.excludedChunks.filter((k) => !addSet.has(k));

  // Retain active AI chunks that are NOT yet promoted into playerChunks and remain 4-adjacent to new S0
  const retainedAiAdded = cur.aiAddedChunks
    .filter((k) => !nextPlayerSet.has(k) && isDirectly4AdjacentToSet(k, nextPlayerSet))
    .sort(compareChunkKeys);

  // Auto-resolve pending proposals fully covered by the new S0
  const nextProposals = cur.aiLedger.pendingProposals.map((p) => {
    if (p.status !== "pending") return p;
    const allCovered = p.chunks.every((c) => nextPlayerSet.has(chunkKey(c.cx, c.cz)));
    return allCovered ? { ...p, status: "approved" as const } : p;
  });

  const nextDim: DimensionChunkWorkScope = {
    ...cur,
    playerChunks: nextPlayerChunks,
    excludedChunks: nextExcluded,
    aiAddedChunks: retainedAiAdded,
    aiLedger: {
      epochId: makeEpochId(),
      maxAutoChunks: cur.aiLedger.maxAutoChunks,
      baselineChunks: nextPlayerChunks,
      // Keep strict contract invariant: aiAddedChunks is always a subset of consumedAutoChunks
      consumedAutoChunks: retainedAiAdded,
      pendingProposals: nextProposals.slice(-MAX_STORED_PROPOSALS_PER_DIM),
    },
  };

  return withUpdatedDimension(state, nextDim);
}

/**
 * Removes erased chunks from `playerChunks` & `aiAddedChunks`, permanently records them in
 * `excludedChunks` (so AI can NEVER re-add player-erased holes), opens a NEW `epochId`,
 * and increments `scopeRevision`.
 */
export function applyPlayerEraseChunks(
  state: WorldChunkWorkScopeState,
  dim: DimensionId | string,
  chunks: readonly (ChunkCoord | string)[],
): WorldChunkWorkScopeState {
  const normDim = normalizeDimensionId(String(dim));
  const cur = ensureDimensionScope(state, normDim);
  const eraseKeys = normalizeChunkKeys(chunks);
  if (eraseKeys.length === 0) return state;

  const eraseSet = new Set(eraseKeys);
  const nextPlayerChunks = cur.playerChunks.filter((k) => !eraseSet.has(k));
  const nextPlayerSet = new Set(nextPlayerChunks);

  const nextExcludedSet = new Set<string>(cur.excludedChunks);
  for (const k of eraseKeys) nextExcludedSet.add(k);
  const nextExcluded = [...nextExcludedSet].sort(compareChunkKeys);

  // Remove erased chunks from aiAddedChunks and prune any orphaned AI chunk no longer 4-adjacent to S0
  const retainedAiAdded = cur.aiAddedChunks
    .filter((k) => !eraseSet.has(k) && isDirectly4AdjacentToSet(k, nextPlayerSet))
    .sort(compareChunkKeys);

  // Any pending proposal containing an erased/excluded chunk is automatically rejected
  const nextProposals = cur.aiLedger.pendingProposals.map((p) => {
    if (p.status !== "pending") return p;
    const touchesExcluded = p.chunks.some((c) => nextExcludedSet.has(chunkKey(c.cx, c.cz)));
    return touchesExcluded ? { ...p, status: "rejected" as const } : p;
  });

  const nextDim: DimensionChunkWorkScope = {
    ...cur,
    playerChunks: nextPlayerChunks,
    excludedChunks: nextExcluded,
    aiAddedChunks: retainedAiAdded,
    aiLedger: {
      epochId: makeEpochId(),
      maxAutoChunks: cur.aiLedger.maxAutoChunks,
      baselineChunks: nextPlayerChunks,
      consumedAutoChunks: retainedAiAdded,
      pendingProposals: nextProposals.slice(-MAX_STORED_PROPOSALS_PER_DIM),
    },
  };

  return withUpdatedDimension(state, nextDim);
}

export function setScopeMode(
  state: WorldChunkWorkScopeState,
  mode: ChunkScopeMode,
): WorldChunkWorkScopeState {
  if (mode !== "strict" && mode !== "allow_adjacent_2") {
    throw new Error(`Invalid ChunkScopeMode "${String(mode)}": expected "strict" or "allow_adjacent_2"`);
  }
  if (state.mode === mode) return state;
  return {
    ...state,
    scopeRevision: state.scopeRevision + 1,
    mode,
    updatedAtIso: new Date().toISOString(),
  };
}

/**
 * Enforces strict P0-5 anti-bypass rules for AI chunk scope expansion:
 * 1) Never allow `yellow`, `red`, or `empty` chunks (always rejected, NEVER proposed as writable).
 * 2) Never allow chunks in `excludedChunks` (always rejected, NEVER proposed).
 * 3) Force a pending proposal (without mutating `aiAddedChunks` or `consumedAutoChunks`) whenever:
 *    - `state.mode === "strict"`, OR
 *    - any chunk intersects/buffers a player `RED` locked rule, OR
 *    - any chunk is NOT directly 4-adjacent to `S0` (`aiLedger.baselineChunks`), OR
 *    - any chunk was previously consumed & explicitly revoked in this `epochId`, OR
 *    - `|U ∪ (C - S0)| > aiLedger.maxAutoChunks` (where `U = aiLedger.consumedAutoChunks` is cumulative & never refunded).
 * 4) Otherwise auto-apply into BOTH `aiAddedChunks` and `aiLedger.consumedAutoChunks`.
 */
export async function applyAiScopeExpansionRequest(
  state: WorldChunkWorkScopeState,
  dim: DimensionId | string,
  requestedChunks: readonly (ChunkCoord | string)[],
  reason: string,
  client: string,
  opts: AiScopeExpansionRequestOptions,
): Promise<AiScopeExpansionOutcome> {
  const normDim = normalizeDimensionId(String(dim));
  const cur = ensureDimensionScope(state, normDim);
  const reqKeys = normalizeChunkKeys(requestedChunks);

  if (reqKeys.length === 0) {
    return {
      outcome: "rejected",
      reasonCode: "EMPTY_REQUEST",
      rejectedChunks: [],
      message: "At least one valid chunk coordinate is required for scope expansion.",
      state,
    };
  }

  // Rule 1: Hard-reject yellow/red/empty chunks (NEVER auto-apply, NEVER propose!)
  const ineligible: ChunkCoord[] = [];
  for (const key of reqKeys) {
    const coord = parseChunkKey(key)!;
    const status = await opts.chunkEligibilityChecker(normDim, coord);
    if (status !== "green") {
      ineligible.push(coord);
    }
  }
  if (ineligible.length > 0) {
    return {
      outcome: "rejected",
      reasonCode: "CHUNK_NOT_ELIGIBLE",
      rejectedChunks: ineligible,
      message: `Rejected ${ineligible.length} non-green chunk(s) (yellow/red/ungenerated/incomplete/corrupt chunks can never be added or proposed as writable).`,
      state,
    };
  }

  // Rule 2: Hard-reject player-excluded chunks (NEVER auto-apply, NEVER propose!)
  const excludedSet = new Set(cur.excludedChunks);
  const hitExcluded: ChunkCoord[] = [];
  for (const key of reqKeys) {
    if (excludedSet.has(key)) {
      hitExcluded.push(parseChunkKey(key)!);
    }
  }
  if (hitExcluded.length > 0) {
    return {
      outcome: "rejected",
      reasonCode: "CHUNK_PLAYER_EXCLUDED",
      rejectedChunks: hitExcluded,
      message: `Rejected ${hitExcluded.length} chunk(s) explicitly erased/excluded by the player.`,
      state,
    };
  }

  const baselineSet = new Set(cur.aiLedger.baselineChunks);
  const activeSet = new Set<string>([...cur.playerChunks, ...cur.aiAddedChunks]);
  const notYetActive = reqKeys.filter((k) => !activeSet.has(k));

  if (notYetActive.length === 0) {
    return {
      outcome: "already_covered",
      addedChunks: [],
      state,
    };
  }

  // Rule 3: Evaluate strict P0-5 auto-apply conditions against S0 and cumulative ledger U
  const proposalReasons: string[] = [];
  if (state.mode === "strict") {
    proposalReasons.push("MODE_STRICT");
  }

  const bufferBlocks = Math.max(0, Math.trunc(opts.protectedBufferBlocks ?? DEFAULT_PROTECTED_BUFFER_BLOCKS));
  const protectedBounds = opts.protectedBounds ?? [];
  if (protectedBounds.length > 0) {
    const nearProtected = notYetActive.some((key) => {
      const coord = parseChunkKey(key)!;
      return protectedBounds.some((b) => chunkIntersectsBufferedBoundsXZ(coord, b, bufferBlocks));
    });
    if (nearProtected) {
      proposalReasons.push("NEAR_PROTECTED_RED_RULE");
    }
  }

  const allDirectlyAdjacentToS0 = notYetActive.every((key) => isDirectly4AdjacentToSet(key, baselineSet));
  if (!allDirectlyAdjacentToS0) {
    proposalReasons.push("NOT_DIRECTLY_ADJACENT_TO_S0");
  }

  const consumedSet = new Set(cur.aiLedger.consumedAutoChunks);
  const wasRevokedInEpoch = notYetActive.some((key) => consumedSet.has(key));
  if (wasRevokedInEpoch) {
    proposalReasons.push("PREVIOUSLY_REVOKED_IN_EPOCH");
  }

  // Cumulative P0-5 ledger union: |U ∪ (C - S0)| <= maxAutoChunks
  const cMinusS0 = reqKeys.filter((k) => !baselineSet.has(k));
  const unionSet = new Set<string>(cur.aiLedger.consumedAutoChunks);
  for (const k of cMinusS0) unionSet.add(k);
  if (unionSet.size > cur.aiLedger.maxAutoChunks) {
    proposalReasons.push(`EXCEEDS_AUTO_QUOTA:${unionSet.size}/${cur.aiLedger.maxAutoChunks}`);
  }

  if (proposalReasons.length > 0) {
    const proposal: ChunkScopeExpansionProposal = {
      proposalId: makeProposalId(),
      dimensionId: normDim,
      chunks: notYetActive.map((k) => parseChunkKey(k)!),
      reason: reason.trim() || "AI requested additional chunk scope",
      proposedByClient: client.trim() || "unknown",
      createdAtIso: new Date().toISOString(),
      status: "pending",
    };
    const nextDim: DimensionChunkWorkScope = {
      ...cur,
      aiLedger: {
        ...cur.aiLedger,
        pendingProposals: [...cur.aiLedger.pendingProposals, proposal].slice(-MAX_STORED_PROPOSALS_PER_DIM),
      },
    };
    return {
      outcome: "proposal_created",
      proposal,
      proposalReasons,
      state: withUpdatedDimension(state, nextDim),
    };
  }

  // Rule 4: Safe auto-apply — update BOTH aiAddedChunks and cumulative consumedAutoChunks!
  const nextAiAddedSet = new Set<string>(cur.aiAddedChunks);
  const nextConsumedSet = new Set<string>(cur.aiLedger.consumedAutoChunks);
  for (const k of notYetActive) {
    nextAiAddedSet.add(k);
    nextConsumedSet.add(k);
  }
  const nextDim: DimensionChunkWorkScope = {
    ...cur,
    aiAddedChunks: [...nextAiAddedSet].sort(compareChunkKeys),
    aiLedger: {
      ...cur.aiLedger,
      consumedAutoChunks: [...nextConsumedSet].sort(compareChunkKeys),
    },
  };
  return {
    outcome: "auto_applied",
    addedChunks: notYetActive.map((k) => parseChunkKey(k)!),
    state: withUpdatedDimension(state, nextDim),
  };
}

/**
 * Revokes AI auto-added chunks from `aiAddedChunks` ONLY.
 * CRITICAL P0-5 invariant: NEVER removes from `aiLedger.consumedAutoChunks` and NEVER resets `epochId`!
 */
export function revokeAiAddedChunks(
  state: WorldChunkWorkScopeState,
  dim: DimensionId | string,
  chunks: readonly (ChunkCoord | string)[],
): WorldChunkWorkScopeState {
  const normDim = normalizeDimensionId(String(dim));
  const cur = ensureDimensionScope(state, normDim);
  const revokeSet = new Set(normalizeChunkKeys(chunks));
  if (revokeSet.size === 0) return state;

  const nextAiAdded = cur.aiAddedChunks.filter((k) => !revokeSet.has(k));
  if (nextAiAdded.length === cur.aiAddedChunks.length) return state;

  const nextDim: DimensionChunkWorkScope = {
    ...cur,
    aiAddedChunks: nextAiAdded,
    // aiLedger.consumedAutoChunks & epochId remain STRICTLY UNCHANGED!
  };
  return withUpdatedDimension(state, nextDim);
}

/**
 * Approves or rejects a pending AI expansion proposal.
 * Approval promotes proposed chunks into `playerChunks` (updating `S0` and opening a new `epochId`).
 */
export function decideScopeProposal(
  state: WorldChunkWorkScopeState,
  dim: DimensionId | string,
  proposalId: string,
  decision: "approved" | "rejected",
): WorldChunkWorkScopeState {
  const normDim = normalizeDimensionId(String(dim));
  const cur = ensureDimensionScope(state, normDim);
  const idx = cur.aiLedger.pendingProposals.findIndex((p) => p.proposalId === proposalId);
  if (idx < 0) {
    throw new Error(`Scope expansion proposal not found: ${proposalId}`);
  }
  const target = cur.aiLedger.pendingProposals[idx]!;
  if (target.status !== "pending") {
    throw new Error(`Scope expansion proposal ${proposalId} is already ${target.status}`);
  }

  const updatedProposals = cur.aiLedger.pendingProposals.map((p, i) =>
    i === idx ? { ...p, status: decision } : p,
  );

  if (decision === "rejected") {
    const nextDim: DimensionChunkWorkScope = {
      ...cur,
      aiLedger: {
        ...cur.aiLedger,
        pendingProposals: updatedProposals,
      },
    };
    return withUpdatedDimension(state, nextDim);
  }

  // Approved: mark decided then promote proposal chunks into playerChunks (S0 + new epochId)
  const intermediateDim: DimensionChunkWorkScope = {
    ...cur,
    aiLedger: {
      ...cur.aiLedger,
      pendingProposals: updatedProposals,
    },
  };
  const intermediateState = withUpdatedDimension(state, intermediateDim, { bumpRevision: false });
  return applyPlayerAddChunks(intermediateState, normDim, target.chunks);
}

/**
 * Persists a human label anchored to a chunk coordinate (survives island merges & splits!).
 * Passing an empty/whitespace-only label removes any label anchored at `anchor`.
 */
export function setScopeAnchoredLabel(
  state: WorldChunkWorkScopeState,
  dim: DimensionId | string,
  anchor: ChunkCoord,
  label: string,
): WorldChunkWorkScopeState {
  const normDim = normalizeDimensionId(String(dim));
  const cur = ensureDimensionScope(state, normDim);
  const normAnchor: ChunkCoord = { cx: Math.trunc(anchor.cx), cz: Math.trunc(anchor.cz) };
  const targetKey = chunkKey(normAnchor.cx, normAnchor.cz);
  const trimmed = label.trim().slice(0, 80);

  const filtered = cur.anchoredLabels.filter((al) => chunkKey(al.anchor.cx, al.anchor.cz) !== targetKey);
  const nextLabels: ChunkScopeAnchoredLabel[] = trimmed
    ? [
        ...filtered,
        {
          id:
            cur.anchoredLabels.find((al) => chunkKey(al.anchor.cx, al.anchor.cz) === targetKey)?.id ??
            makeLabelId(),
          anchor: normAnchor,
          label: trimmed,
        },
      ]
    : filtered;

  const nextDim: DimensionChunkWorkScope = {
    ...cur,
    anchoredLabels: nextLabels,
  };
  return withUpdatedDimension(state, nextDim);
}

export function getIslandsForDimension(
  state: WorldChunkWorkScopeState,
  dim: DimensionId | string,
): readonly ChunkScopeIsland[] {
  const normDim = normalizeDimensionId(String(dim));
  const cur = ensureDimensionScope(state, normDim);
  return computeConnectedChunkIslands(
    normDim,
    cur.playerChunks,
    cur.aiAddedChunks,
    cur.anchoredLabels,
  );
}

/**
 * Extracts world-coordinate RED locked bounding boxes (`intensity === "locked"`) for a dimension.
 * Local-coord rules are translated using `activeWindowOrigin` when bound to the same dimension.
 */
export function extractProtectedWorldBoundsFromRules(
  zoneRules: readonly ZoneIntentRule[],
  dimensionId: DimensionId | string,
  activeWindow?: { readonly dimensionId: DimensionId; readonly origin: Vec3 } | null,
): readonly Bounds3[] {
  const normDim = normalizeDimensionId(String(dimensionId));
  const out: Bounds3[] = [];
  for (const rule of zoneRules) {
    if (rule.intensity !== "locked" || !rule.bounds) continue;
    if (rule.dimensionId && normalizeDimensionId(rule.dimensionId) !== normDim) continue;
    if (rule.coordSpace === "world") {
      out.push(rule.bounds);
    } else if (activeWindow && normalizeDimensionId(activeWindow.dimensionId) === normDim) {
      out.push({
        min: {
          x: activeWindow.origin.x + rule.bounds.min.x,
          y: activeWindow.origin.y + rule.bounds.min.y,
          z: activeWindow.origin.z + rule.bounds.min.z,
        },
        max: {
          x: activeWindow.origin.x + rule.bounds.max.x,
          y: activeWindow.origin.y + rule.bounds.max.y,
          z: activeWindow.origin.z + rule.bounds.max.z,
        },
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Disk Persistence Helpers (<projectDir>/world_scope.json)
// ---------------------------------------------------------------------------

export function getWorldScopePath(projectDir: string): string {
  return assertPathInside(projectDir, path.join(projectDir, "world_scope.json"));
}

export function readWorldScope(
  projectDir: string,
  defaultDim: DimensionId | string = "minecraft:overworld",
): WorldChunkWorkScopeState {
  const filePath = getWorldScopePath(projectDir);
  if (!fs.existsSync(filePath)) {
    return createInitialWorldScope(defaultDim);
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<WorldChunkWorkScopeState>;
    if (
      parsed &&
      typeof parsed.scopeRevision === "number" &&
      (parsed.mode === "strict" || parsed.mode === "allow_adjacent_2") &&
      parsed.byDimension &&
      typeof parsed.byDimension === "object"
    ) {
      return parsed as WorldChunkWorkScopeState;
    }
  } catch {
    // Fall back to fresh initial scope if corrupted
  }
  return createInitialWorldScope(defaultDim);
}

export async function writeWorldScope(
  projectDir: string,
  state: WorldChunkWorkScopeState,
): Promise<void> {
  const filePath = getWorldScopePath(projectDir);
  await atomicWriteJson(filePath, state);
}

// ---------------------------------------------------------------------------
// Strictly Read-Only Single-Chunk Eligibility Inspector (P0-4 / P0-5)
// ---------------------------------------------------------------------------

function unzlibChunkSafe(input: Uint8Array, maxBytes: number): Uint8Array {
  const chunks: Uint8Array[] = [];
  let totalOut = 0;
  let limitErr: Error | null = null;
  let done = false;

  const inflater = new Unzlib();
  inflater.ondata = (chunk: Uint8Array, final: boolean) => {
    totalOut += chunk.length;
    if (totalOut > maxBytes) {
      limitErr = new DecompressionLimitError(maxBytes);
      return;
    }
    if (chunk.length > 0) chunks.push(chunk);
    if (final) done = true;
  };

  const step = 16 * 1024;
  for (let pos = 0; pos < input.length && !done && !limitErr; pos += step) {
    const end = Math.min(pos + step, input.length);
    try {
      inflater.push(input.subarray(pos, end), end === input.length);
    } catch (err) {
      if (limitErr) throw limitErr;
      throw err;
    }
  }
  if (limitErr) throw limitErr;
  if (!done) throw new Error("Truncated zlib stream in MCA chunk");
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalOut);
  let cursor = 0;
  for (const c of chunks) {
    out.set(c, cursor);
    cursor += c.length;
  }
  return out;
}

/**
 * Inspects ONE single chunk strictly read-only from its `.mca` file using `classifyDecodedChunkEligibility`
 * from `@renoblock/io` (reads only 4B location slot + exact chunk sectors, never loads entire region file).
 */
export async function inspectWorldChunkEligibility(
  worldDir: string,
  dimensionId: DimensionId | string,
  chunk: ChunkCoord,
  expectedDataVersion?: number,
): Promise<SingleChunkEligibilityInspection> {
  const cx = Math.trunc(chunk.cx);
  const cz = Math.trunc(chunk.cz);
  const rx = Math.floor(cx / 32);
  const rz = Math.floor(cz / 32);
  const lx = ((cx % 32) + 32) % 32;
  const lz = ((cz % 32) + 32) % 32;
  const slotIdx = lx + lz * 32;

  const { regionDir } = resolveDimensionSubdirs(
    path.resolve(worldDir),
    dimensionId,
    expectedDataVersion,
  );
  const mcaPath = path.join(regionDir, `r.${rx}.${rz}.mca`);
  if (!fs.existsSync(mcaPath)) {
    return { status: "empty", reason: `region_missing:r.${rx}.${rz}.mca` };
  }

  let fd = -1;
  try {
    const st = fs.statSync(mcaPath);
    if (st.size < MCA_FULL_HEADER_BYTES) {
      return { status: "yellow", reason: `truncated_region_header:${st.size}B` };
    }
    fd = fs.openSync(mcaPath, "r");
    const locBuf = Buffer.allocUnsafe(4);
    if (fs.readSync(fd, locBuf, 0, 4, slotIdx * 4) < 4) {
      return { status: "red", reason: "short_header_read" };
    }
    const loc = locBuf.readUInt32BE(0);
    const sectorOffset = loc >>> 8;
    const sectorCount = loc & 0xff;
    if (sectorOffset === 0 || sectorCount === 0) {
      return { status: "empty", reason: "empty_chunk_slot" };
    }
    const byteOffset = sectorOffset * MCA_SECTOR_BYTES;
    const sectorBytes = sectorCount * MCA_SECTOR_BYTES;
    if (sectorOffset < 2 || byteOffset + sectorBytes > st.size) {
      return { status: "red", reason: `invalid_sector_range:${sectorOffset}+${sectorCount}` };
    }
    const chunkBuf = Buffer.allocUnsafe(sectorBytes);
    if (fs.readSync(fd, chunkBuf, 0, sectorBytes, byteOffset) < 5) {
      return { status: "red", reason: "short_chunk_read" };
    }
    const payloadLength = chunkBuf.readUInt32BE(0);
    if (payloadLength < 1 || 4 + payloadLength > sectorBytes) {
      return { status: "red", reason: `invalid_payload_length:${payloadLength}` };
    }
    const compType = chunkBuf[4]!;
    if ((compType & 0x80) !== 0) {
      return { status: "red", reason: "external_mcc_chunk_unsupported" };
    }
    const rawCompressed = new Uint8Array(
      chunkBuf.buffer,
      chunkBuf.byteOffset + 5,
      payloadLength - 1,
    );
    let inflated: Uint8Array;
    if (compType === 2) {
      inflated = unzlibChunkSafe(rawCompressed, MAX_SINGLE_CHUNK_DECOMPRESSED_BYTES);
    } else if (compType === 1) {
      inflated = gunzipConcatSafe(rawCompressed, MAX_SINGLE_CHUNK_DECOMPRESSED_BYTES);
    } else if (compType === 3) {
      if (rawCompressed.byteLength > MAX_SINGLE_CHUNK_DECOMPRESSED_BYTES) {
        return { status: "red", reason: "uncompressed_chunk_too_large" };
      }
      inflated = rawCompressed;
    } else {
      return { status: "red", reason: `unsupported_compression:${compType}` };
    }

    const parsed = await NBT.read(inflated, {
      endian: "big",
      compression: null,
      bedrockLevel: false,
    });
    if (!parsed.data || typeof parsed.data !== "object") {
      return { status: "red", reason: "nbt_root_not_compound" };
    }
    const report = classifyDecodedChunkEligibility(
      parsed.data as Record<string, unknown>,
      cx,
      cz,
      expectedDataVersion,
    );
    return {
      status: report.trafficLight,
      reason: report.reason,
      report,
    };
  } catch (err) {
    return {
      status: "red",
      reason: `chunk_decode_error:${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}
