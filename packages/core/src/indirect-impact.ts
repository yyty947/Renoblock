import {
  coordsFromIndex,
  PermissionCode,
  voxelIndex,
  VoxelPresence,
  type BlockStateSpec,
  type CanonicalVoxelIR,
  type IndirectRiskBranch,
  type Vec3,
} from "@renoblock/contracts";
import {
  createBoundedPaletteInterner,
  loadVersionSnapshotOrFallbackReadOnly,
  type McVersionSnapshot,
} from "@renoblock/io";
import { getHumanLabelForRule, isRedstoneComponent, type LockComputationResult } from "./locks.js";
import {
  computeFenceOrPaneConnectionState,
  computeStairConnectionState,
  computeWallConnectionState,
  isFenceBlock,
  isNonWallConnectionBlock,
  isPaneOrBarsBlock,
  isStairsBlock,
  isWallBlock,
  type BlockLookupFn,
} from "./update-shape.js";

const FENCE_PANE_CONN_PROPS = new Set<string>(["north", "south", "east", "west"]);
const WALL_CONN_PROPS = new Set<string>(["north", "south", "east", "west", "up"]);

/**
 * Returns true iff the state difference between `requestedSpec` and `finalSpec` consists SOLELY of
 * auto-settled connection properties (`shape` on stairs; `north/south/east/west` on fences/panes/iron_bars;
 * `north/south/east/west/up` on walls) that were OMITTED in `requestedSpec.properties` (Wave 4A Task 1).
 * Any explicitly passed connection property that was overridden returns `false` so Codex P0-03 stays 100% strict!
 */
export function isOmittedConnectionAutoSettlement(
  requestedSpec: BlockStateSpec,
  finalSpec: BlockStateSpec,
): boolean {
  if (requestedSpec.blockId !== finalSpec.blockId) return false;
  const id = requestedSpec.blockId;
  const isStair = isStairsBlock(id);
  const isFenceOrPane = isFenceBlock(id) || isPaneOrBarsBlock(id);
  const isWall = isWallBlock(id);
  if (!isStair && !isFenceOrPane && !isWall) return false;

  const reqProps = requestedSpec.properties;
  const finProps = finalSpec.properties;
  const keys = new Set<string>([...Object.keys(reqProps), ...Object.keys(finProps)]);
  let hasAnyDiff = false;
  for (const k of keys) {
    const rv = reqProps[k];
    const fv = finProps[k];
    if (rv === fv) continue;
    hasAnyDiff = true;
    // If the script EXPLICITLY specified this property and settlement overrode it -> NOT omitted!
    if (rv !== undefined) return false;
    // Only omitted auto-settled connection properties are exempt!
    if (isStair) {
      const okStairDefault =
        k === "shape" ||
        (k === "half" && fv === "bottom") ||
        (k === "facing" && fv === "north");
      if (!okStairDefault) return false;
    } else if (isFenceOrPane) {
      if (!FENCE_PANE_CONN_PROPS.has(k)) return false;
    } else if (isWall) {
      if (!WALL_CONN_PROPS.has(k)) return false;
    }
  }
  return hasAnyDiff;
}

const HORIZ4: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const DIRS6: readonly (readonly [number, number, number])[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

function isWallSignalTriggerBlock(blockId: string): boolean {
  return (
    isRedstoneComponent(blockId) ||
    blockId.endsWith("_trapdoor") ||
    blockId === "minecraft:piston" ||
    blockId === "minecraft:sticky_piston" ||
    blockId === "minecraft:piston_head" ||
    blockId === "minecraft:observer" ||
    blockId === "minecraft:detector_rail"
  );
}

function isSignalLockReason(reason: string | undefined): boolean {
  if (!reason) return false;
  return (
    reason.startsWith("wall_signal") ||
    reason.startsWith("observer_") ||
    reason.startsWith("redstone_") ||
    reason.startsWith("qc_") ||
    reason.startsWith("piston_") ||
    reason.startsWith("active_rail") ||
    reason.startsWith("comparator_") ||
    reason.startsWith("noteblock_") ||
    reason.startsWith("sculk_") ||
    reason.startsWith("climbing_wire") ||
    reason.startsWith("sticky_block") ||
    reason.startsWith("out_of_box_boundary_dep")
  );
}

function permLevelLabel(code: number): string {
  if (code === PermissionCode.RED) return "RED";
  if (code === PermissionCode.YELLOW) return "YELLOW";
  if (code === PermissionCode.ORANGE_RESKIN) return "ORANGE_RESKIN";
  if (code === PermissionCode.READONLY) return "READONLY";
  if (code === PermissionCode.CUSTOM_STATE) return "CUSTOM_STATE";
  return "GREEN";
}

function presenceStateToken(ir: CanonicalVoxelIR, idx: number): string {
  const pres = ir.presence[idx]!;
  if (pres === VoxelPresence.BLOCK) return ir.palette[ir.paletteIndices[idx]!]!.stateStr;
  if (pres === VoxelPresence.AIR) return "AIR";
  return pres === VoxelPresence.SKIP ? "SKIP" : "UNSET";
}

/**
 * Extracts all voxel indices belonging to detected wall-signal columns from a `LockComputationResult`.
 * When `ir` is provided, also includes contiguous `*_wall` cells in those columns whose earlier RED reason
 * (e.g. `observer_watched_face`) took precedence over `wall_signal_column`.
 */
export function collectWallSignalColumnIndices(
  lockResult: LockComputationResult,
  ir?: CanonicalVoxelIR,
): ReadonlySet<number> {
  const out = new Set<number>();
  for (const [idx, reason] of lockResult.lockReasons.entries()) {
    if (reason === "wall_signal_column") {
      out.add(idx);
    }
  }
  if (ir && out.size > 0) {
    const { size, presence, palette, paletteIndices } = ir;
    const isWallAt = (x: number, y: number, z: number): boolean => {
      if (x < 0 || y < 0 || z < 0 || x >= size.x || y >= size.y || z >= size.z) return false;
      const i = voxelIndex(x, y, z, size);
      return presence[i] === VoxelPresence.BLOCK && isWallBlock(palette[paletteIndices[i]!]!.blockId);
    };
    for (const seed of [...out]) {
      const { x, y, z } = coordsFromIndex(seed, size);
      for (let cy = y - 1; cy >= 0 && isWallAt(x, cy, z); cy--) {
        out.add(voxelIndex(x, cy, z, size));
      }
      for (let cy = y + 1; cy < size.y && isWallAt(x, cy, z); cy++) {
        out.add(voxelIndex(x, cy, z, size));
      }
    }
  }
  return out;
}

export interface SettleIndirectConnectionsParams {
  readonly baseIr: CanonicalVoxelIR;
  readonly directIr: CanonicalVoxelIR;
  readonly explicitChangedIndices: ReadonlySet<number>;
  readonly permissionMask: Uint8Array;
  readonly lockReasons?: ReadonlyMap<number, string>;
  readonly observerWatchedIndices?: ReadonlySet<number>;
  readonly wallSignalColumnIndices?: ReadonlySet<number>;
  readonly boundaryTruncated?: boolean;
  readonly maxWallColumnHeight?: number;
  readonly groupIdsByIndex?: ReadonlyMap<number, readonly string[]>;
  readonly snapshot?: McVersionSnapshot;
  /** Offset of `baseIr` origin (0,0,0) inside `directIr` when `directIr` was expanded outward. Defaults to {0,0,0}. */
  readonly baseOffset?: Vec3;
}

export interface SettleIndirectConnectionsResult {
  readonly ir: CanonicalVoxelIR;
  readonly explicitNetChangedCount: number;
  readonly indirectNetChangedCount: number;
  readonly derivedIndirectCount: number;
  readonly derivedIndices: ReadonlySet<number>;
  readonly pausedRiskBranches: readonly IndirectRiskBranch[];
}

interface TriggerInfo {
  readonly triggerPos: Vec3;
  readonly groupIds: Set<string>;
}

/**
 * Previewable Indirect Connection-Family Settlement (D-29 Wave 2 / Wave 2.5 P0-01 & P1-07):
 * - Shares single-voxel connection solvers directly with `update-shape.ts` (zero rule drift).
 * - Scoped strictly to the 4 visual connection families: `*_wall` (full vertical top-down cascade up to
 *   `maxWallColumnHeight = 128`), `*_fence`, `*_pane` / `minecraft:iron_bars`, and `*_stairs`.
 * - Pauses mutation and emits `IndirectRiskBranch` whenever an explicit or indirect connection edit:
 *   1) borders an `UNSET`/`SKIP` unknown-coverage neighbor (`unknown_neighbor`),
 *   2) borders or cascades into a non-GREEN / observer-watched / wall-signal-column voxel (`signal_chain_suspect` or `locked_neighbor`),
 *   3) touches a vertical wall column reaching `y === 0` or `y === size.y - 1` when `boundaryTruncated === true` (`boundary_truncated`) —
 *      checked BEFORE direct-wall rewrites and including base walls removed at truncated boundaries, or
 *   4) exceeds `maxWallColumnHeight` (`non_convergent`).
 */
export function settleIndirectConnections(
  params: SettleIndirectConnectionsParams,
): SettleIndirectConnectionsResult {
  const {
    baseIr,
    directIr,
    explicitChangedIndices,
    permissionMask,
    lockReasons,
    observerWatchedIndices = new Set<number>(),
    wallSignalColumnIndices = new Set<number>(),
    boundaryTruncated = false,
    maxWallColumnHeight = 128,
    groupIdsByIndex,
    snapshot = loadVersionSnapshotOrFallbackReadOnly(directIr.dataVersion),
    baseOffset = { x: 0, y: 0, z: 0 },
  } = params;

  const { size, presence } = directIr;
  const vol = size.x * size.y * size.z;

  const baseStateAtDirectPos = (x: number, y: number, z: number): string => {
    const bx = x - baseOffset.x;
    const by = y - baseOffset.y;
    const bz = z - baseOffset.z;
    if (
      bx < 0 ||
      by < 0 ||
      bz < 0 ||
      bx >= baseIr.size.x ||
      by >= baseIr.size.y ||
      bz >= baseIr.size.z
    ) {
      return "AIR";
    }
    const bi = voxelIndex(bx, by, bz, baseIr.size);
    return presenceStateToken(baseIr, bi);
  };

  const baseBlockAtDirectPos = (x: number, y: number, z: number): BlockStateSpec | null => {
    const bx = x - baseOffset.x;
    const by = y - baseOffset.y;
    const bz = z - baseOffset.z;
    if (
      bx < 0 ||
      by < 0 ||
      bz < 0 ||
      bx >= baseIr.size.x ||
      by >= baseIr.size.y ||
      bz >= baseIr.size.z
    ) {
      return null;
    }
    const bi = voxelIndex(bx, by, bz, baseIr.size);
    return baseIr.presence[bi] === VoxelPresence.BLOCK
      ? baseIr.palette[baseIr.paletteIndices[bi]!]!
      : null;
  };

  let explicitNetChangedCount = 0;
  for (let i = 0; i < vol; i++) {
    const { x, y, z } = coordsFromIndex(i, size);
    const directState = presenceStateToken(directIr, i);
    if (directState !== baseStateAtDirectPos(x, y, z)) {
      explicitNetChangedCount++;
    }
  }

  if (explicitChangedIndices.size === 0) {
    return {
      ir: directIr,
      explicitNetChangedCount,
      indirectNetChangedCount: 0,
      derivedIndirectCount: 0,
      derivedIndices: new Set<number>(),
      pausedRiskBranches: [],
    };
  }

  const palette = [...directIr.palette];
  const paletteIndices = new Uint16Array(directIr.paletteIndices);
  const interner = createBoundedPaletteInterner(palette, paletteIndices, presence);

  const inBounds = (x: number, y: number, z: number): boolean =>
    x >= 0 && y >= 0 && z >= 0 && x < size.x && y < size.y && z < size.z;

  const isUnknownAt = (x: number, y: number, z: number): boolean => {
    if (!inBounds(x, y, z)) return false;
    const p = presence[voxelIndex(x, y, z, size)]!;
    return p === VoxelPresence.UNSET || p === VoxelPresence.SKIP;
  };

  const findUnknownNeighbor = (x: number, y: number, z: number, includeVertical: boolean): Vec3 | null => {
    for (const [dx, dz] of HORIZ4) {
      if (isUnknownAt(x + dx, y, z + dz)) return { x: x + dx, y, z: z + dz };
    }
    if (includeVertical) {
      if (isUnknownAt(x, y + 1, z)) return { x, y: y + 1, z };
      if (isUnknownAt(x, y - 1, z)) return { x, y: y - 1, z };
    }
    return null;
  };

  const hasBaseUnknownNeighbor = (x: number, y: number, z: number, includeVertical: boolean): boolean => {
    const isBaseUnknown = (tx: number, ty: number, tz: number): boolean => {
      const bx = tx - baseOffset.x;
      const by = ty - baseOffset.y;
      const bz = tz - baseOffset.z;
      if (
        bx < 0 ||
        by < 0 ||
        bz < 0 ||
        bx >= baseIr.size.x ||
        by >= baseIr.size.y ||
        bz >= baseIr.size.z
      ) {
        return false;
      }
      const p = baseIr.presence[voxelIndex(bx, by, bz, baseIr.size)]!;
      return p === VoxelPresence.UNSET || p === VoxelPresence.SKIP;
    };
    for (const [dx, dz] of HORIZ4) {
      if (isBaseUnknown(x + dx, y, z + dz)) return true;
    }
    if (includeVertical) {
      if (isBaseUnknown(x, y + 1, z) || isBaseUnknown(x, y - 1, z)) return true;
    }
    return false;
  };

  const blockAt: BlockLookupFn = (x, y, z) => {
    if (!inBounds(x, y, z)) return null;
    const i = voxelIndex(x, y, z, size);
    if (presence[i] !== VoxelPresence.BLOCK) return null;
    return palette[paletteIndices[i]!]!;
  };

  // Detect wall-signal columns on any touched wall segment (mirrors locks.ts 6c rule even when lockReasons is omitted)
  const isSegmentSignalColumn = (x: number, z: number, yBot: number, yTop: number): boolean => {
    for (let cy = yBot; cy <= yTop; cy++) {
      const ci = voxelIndex(x, cy, z, size);
      if (wallSignalColumnIndices.has(ci) || observerWatchedIndices.has(ci)) return true;
      if (isSignalLockReason(lockReasons?.get(ci))) return true;
    }
    if (yTop - yBot + 1 < 6) return false;
    const topB = blockAt(x, yTop + 1, z);
    if (topB && isWallSignalTriggerBlock(topB.blockId)) return true;
    const botB = blockAt(x, yBot - 1, z);
    if (botB && isWallSignalTriggerBlock(botB.blockId)) return true;
    for (let cy = yBot; cy <= yTop; cy++) {
      for (const [dx, dz] of HORIZ4) {
        const side = blockAt(x + dx, cy, z + dz);
        if (side && isWallSignalTriggerBlock(side.blockId)) return true;
      }
    }
    return false;
  };

  const isRedstoneOrObserverAdjacent = (x: number, y: number, z: number): boolean => {
    for (const [dx, dy, dz] of DIRS6) {
      const nb = blockAt(x + dx, y + dy, z + dz);
      if (!nb) continue;
      if (nb.blockId === "minecraft:observer" || isRedstoneComponent(nb.blockId)) return true;
    }
    return false;
  };

  const classifyBlockedRisk = (
    idx: number,
    x: number,
    y: number,
    z: number,
    inSignalWallSegment: boolean,
    inheritedMismatch?: { readonly curStateStr: string; readonly expectedStateStr: string } | null,
  ): { readonly kind: IndirectRiskBranch["kind"]; readonly reason: string } => {
    const perm = permissionMask[idx] ?? PermissionCode.GREEN;
    const lockReason = lockReasons?.get(idx);
    // P1-06: Distinguish pre-existing inherited base connection mismatch (expectedOnBase === expectedOnDirect !== currentOnDirect)
    // from genuine candidate-introduced signal-chain changes. Keep mutation paused, but report honestly!
    if (inheritedMismatch) {
      return {
        kind: "locked_neighbor",
        reason: `inherited_base_connection_mismatch: Paused update on locked voxel (${x},${y},${z}) [${lockReason ?? permLevelLabel(perm)}]; expected connection state (${inheritedMismatch.expectedStateStr}) already differed from base state (${inheritedMismatch.curStateStr}) before candidate edit`,
      };
    }
    if (observerWatchedIndices.has(idx)) {
      return {
        kind: "signal_chain_suspect",
        reason: `Paused indirect connection update on observer-watched voxel (${x},${y},${z})`,
      };
    }
    if (wallSignalColumnIndices.has(idx) || inSignalWallSegment || isSignalLockReason(lockReason)) {
      return {
        kind: "signal_chain_suspect",
        reason: `Paused indirect connection update on signal-chain voxel (${x},${y},${z}) [${lockReason ?? permLevelLabel(perm)}]`,
      };
    }
    if (isRedstoneOrObserverAdjacent(x, y, z)) {
      return {
        kind: "signal_chain_suspect",
        reason: `Paused indirect connection update on redstone/observer-adjacent locked voxel (${x},${y},${z}) [${permLevelLabel(perm)}]`,
      };
    }
    return {
      kind: "locked_neighbor",
      reason: `Paused indirect connection update on locked voxel (${x},${y},${z}) [${permLevelLabel(perm)}${lockReason ? `:${lockReason}` : ""}]`,
    };
  };

  const mergeTrigger = (
    map: Map<number, TriggerInfo>,
    targetIdx: number,
    triggerPos: Vec3,
    gids: readonly string[] | undefined,
  ): void => {
    let entry = map.get(targetIdx);
    if (!entry) {
      entry = { triggerPos, groupIds: new Set<string>() };
      map.set(targetIdx, entry);
    }
    if (gids) {
      for (const g of gids) entry.groupIds.add(g);
    }
  };

  // Phase 1: Collect explicit self-snaps and 1-hop indirect candidates (across BOTH directIr & baseIr for walls!)
  const explicitSelfNonWall: number[] = [];
  const directNonWallCandidates = new Map<number, TriggerInfo>();
  const touchedWallCols = new Map<
    string,
    { x: number; z: number; triggersByY: Map<number, TriggerInfo>; explicitYs: Set<number> }
  >();

  const getWallCol = (x: number, z: number) => {
    const key = `${x},${z}`;
    let col = touchedWallCols.get(key);
    if (!col) {
      col = { x, z, triggersByY: new Map(), explicitYs: new Set() };
      touchedWallCols.set(key, col);
    }
    return col;
  };

  const sortedExplicit = [...explicitChangedIndices].sort((a, b) => a - b);
  for (const idx of sortedExplicit) {
    if (idx < 0 || idx >= vol) continue;
    const { x, y, z } = coordsFromIndex(idx, size);
    const tPos: Vec3 = { x, y, z };
    const tGroups = groupIdsByIndex?.get(idx);

    const selfSpec = blockAt(x, y, z);
    const baseSelfSpec = baseBlockAtDirectPos(x, y, z);
    if (selfSpec) {
      if (isNonWallConnectionBlock(selfSpec.blockId)) {
        explicitSelfNonWall.push(idx);
      } else if (isWallBlock(selfSpec.blockId)) {
        getWallCol(x, z).explicitYs.add(y);
      }
    }
    if (baseSelfSpec && isWallBlock(baseSelfSpec.blockId)) {
      getWallCol(x, z).explicitYs.add(y);
    }

    // 4 horizontal neighbors (can affect walls, fences, panes/bars, stairs)
    for (const [dx, dz] of HORIZ4) {
      const nx = x + dx;
      const nz = z + dz;
      if (!inBounds(nx, y, nz)) continue;
      const ni = voxelIndex(nx, y, nz, size);
      if (explicitChangedIndices.has(ni)) continue;
      const nbSpec = blockAt(nx, y, nz);
      if (!nbSpec) continue;
      if (isWallBlock(nbSpec.blockId)) {
        const col = getWallCol(nx, nz);
        mergeTrigger(col.triggersByY, y, tPos, tGroups);
      } else if (isNonWallConnectionBlock(nbSpec.blockId)) {
        mergeTrigger(directNonWallCandidates, ni, tPos, tGroups);
      }
    }

    // Direct below neighbor (y - 1): placing/removing/altering above can affect a wall directly underneath
    if (y - 1 >= 0) {
      const bi = voxelIndex(x, y - 1, z, size);
      if (!explicitChangedIndices.has(bi)) {
        const belowSpec = blockAt(x, y - 1, z);
        if (belowSpec && isWallBlock(belowSpec.blockId)) {
          const col = getWallCol(x, z);
          mergeTrigger(col.triggersByY, y - 1, tPos, tGroups);
        }
      }
    }
  }

  const derivedIndices = new Set<number>();
  const pausedRiskBranches: IndirectRiskBranch[] = [];
  const recordedBranchKeys = new Set<string>();
  const pushRiskBranch = (branch: IndirectRiskBranch) => {
    const key = `${branch.kind}|${branch.affectedPos.x},${branch.affectedPos.y},${branch.affectedPos.z}|${branch.triggerPos.x},${branch.triggerPos.y},${branch.triggerPos.z}`;
    if (recordedBranchKeys.has(key)) return;
    recordedBranchKeys.add(key);
    const labelKey = branch.reason.startsWith("inherited_base_connection_mismatch")
      ? "inherited_base_connection_mismatch"
      : branch.kind;
    const h = getHumanLabelForRule(labelKey);
    pausedRiskBranches.push({
      ...branch,
      humanLabel: branch.humanLabel ?? h.humanLabel,
      ...(branch.humanHint ?? h.humanHint ? { humanHint: branch.humanHint ?? h.humanHint } : {}),
    });
  };

  // Phase 2A: Settle explicitly edited non-wall connection blocks (stairs/fences/panes) themselves
  for (const idx of explicitSelfNonWall) {
    const perm = permissionMask[idx] ?? PermissionCode.GREEN;
    if (perm !== PermissionCode.GREEN || observerWatchedIndices.has(idx) || wallSignalColumnIndices.has(idx)) {
      continue;
    }
    const { x, y, z } = coordsFromIndex(idx, size);
    const curSpec = blockAt(x, y, z);
    if (!curSpec) continue;

    // P0-01: Never assume UNSET/SKIP neighbor is air when settling a connection-family block!
    const unk = findUnknownNeighbor(x, y, z, false);
    if (unk) {
      pushRiskBranch({
        kind: "unknown_neighbor",
        triggerPos: { x, y, z },
        affectedPos: { x, y, z },
        groupIds: [...(groupIdsByIndex?.get(idx) ?? [])].sort(),
        reason: `Paused connection settlement for ${curSpec.blockId} at (${x},${y},${z}): borders UNSET/SKIP neighbor at (${unk.x},${unk.y},${unk.z})`,
      });
      continue;
    }

    const nextSpec = isStairsBlock(curSpec.blockId)
      ? computeStairConnectionState(x, y, z, curSpec, blockAt)
      : computeFenceOrPaneConnectionState(x, y, z, curSpec, blockAt, snapshot);
    if (nextSpec.stateStr !== curSpec.stateStr) {
      paletteIndices[idx] = interner.intern(nextSpec);
    }
  }

  // Phase 2B: Settle non-explicit indirect non-wall connection blocks (stairs/fences/panes/iron_bars)
  const sortedNonWallIndirect = [...directNonWallCandidates.keys()].sort((a, b) => a - b);
  for (const ni of sortedNonWallIndirect) {
    const { x, y, z } = coordsFromIndex(ni, size);
    const curSpec = blockAt(x, y, z);
    if (!curSpec) continue;
    const trig = directNonWallCandidates.get(ni)!;

    // P0-01: If indirect connection block borders UNSET/SKIP, pause and emit unknown_neighbor!
    const unk = findUnknownNeighbor(x, y, z, false);
    if (unk) {
      pushRiskBranch({
        kind: "unknown_neighbor",
        triggerPos: trig.triggerPos,
        affectedPos: { x, y, z },
        groupIds: [...trig.groupIds].sort(),
        reason: `Paused indirect connection settlement for ${curSpec.blockId} at (${x},${y},${z}): borders UNSET/SKIP neighbor at (${unk.x},${unk.y},${unk.z})`,
      });
      continue;
    }

    const nextSpec = isStairsBlock(curSpec.blockId)
      ? computeStairConnectionState(x, y, z, curSpec, blockAt)
      : computeFenceOrPaneConnectionState(x, y, z, curSpec, blockAt, snapshot);
    if (nextSpec.stateStr === curSpec.stateStr) continue;

    const perm = permissionMask[ni] ?? PermissionCode.GREEN;
    const isProtected =
      perm !== PermissionCode.GREEN || observerWatchedIndices.has(ni) || wallSignalColumnIndices.has(ni);
    if (isProtected) {
      // P1-06: Compute expected connection state on BOTH baseIr and directIr to detect inherited base mismatch
      const baseCurSpec = baseBlockAtDirectPos(x, y, z);
      const expectedOnBase =
        baseCurSpec &&
        baseCurSpec.stateStr === curSpec.stateStr &&
        !hasBaseUnknownNeighbor(x, y, z, false)
          ? isStairsBlock(baseCurSpec.blockId)
            ? computeStairConnectionState(x, y, z, baseCurSpec, baseBlockAtDirectPos)
            : computeFenceOrPaneConnectionState(x, y, z, baseCurSpec, baseBlockAtDirectPos, snapshot)
          : null;
      const inheritedMismatch =
        expectedOnBase !== null &&
        expectedOnBase.stateStr === nextSpec.stateStr &&
        nextSpec.stateStr !== curSpec.stateStr
          ? { curStateStr: curSpec.stateStr, expectedStateStr: nextSpec.stateStr }
          : null;
      const risk = classifyBlockedRisk(ni, x, y, z, false, inheritedMismatch);
      pushRiskBranch({
        kind: risk.kind,
        triggerPos: trig.triggerPos,
        affectedPos: { x, y, z },
        groupIds: [...trig.groupIds].sort(),
        reason: risk.reason,
      });
      continue;
    }

    paletteIndices[ni] = interner.intern(nextSpec);
    derivedIndices.add(ni);
  }

  // Phase 3: Top-down vertical wall column settlement (up to maxWallColumnHeight)
  const scanWallSegments = (lookup: BlockLookupFn, x: number, z: number): Array<{ yBot: number; yTop: number }> => {
    const segments: Array<{ yBot: number; yTop: number }> = [];
    let yScan = 0;
    while (yScan < size.y) {
      const b = lookup(x, yScan, z);
      if (!b || !isWallBlock(b.blockId)) {
        yScan++;
        continue;
      }
      const yBot = yScan;
      while (yScan + 1 < size.y) {
        const nb = lookup(x, yScan + 1, z);
        if (!nb || !isWallBlock(nb.blockId)) break;
        yScan++;
      }
      segments.push({ yBot, yTop: yScan });
      yScan++;
    }
    return segments;
  };

  const sortedCols = [...touchedWallCols.values()].sort((a, b) => a.z - b.z || a.x - b.x);
  for (const col of sortedCols) {
    const { x, z, triggersByY, explicitYs } = col;

    // P1-07: Check baseIr wall segments too so removing/replacing a boundary-touching wall at y=0 or y=size.y-1
    // when boundaryTruncated=true is NEVER silently skipped even if no wall remains in directIr!
    if (boundaryTruncated && explicitYs.size > 0) {
      const baseSegments = scanWallSegments(baseBlockAtDirectPos, x, z);
      for (const bSeg of baseSegments) {
        if (bSeg.yBot !== 0 && bSeg.yTop !== size.y - 1) continue;
        for (const ey of explicitYs) {
          if (ey < bSeg.yBot || ey > bSeg.yTop) continue;
          const curAfter = blockAt(x, ey, z);
          if (!curAfter || !isWallBlock(curAfter.blockId)) {
            const idx = voxelIndex(x, ey, z, size);
            const touchedEdge =
              bSeg.yBot === 0 && bSeg.yTop === size.y - 1
                ? "y=0 and y=size.y-1"
                : bSeg.yBot === 0
                  ? "y=0"
                  : `y=${size.y - 1}`;
            pushRiskBranch({
              kind: "boundary_truncated",
              triggerPos: { x, y: ey, z },
              affectedPos: { x, y: ey, z },
              groupIds: [...(groupIdsByIndex?.get(idx) ?? [])].sort(),
              reason: `Paused removal/replacement of vertical wall at (${x},${ey},${z}): original column touches truncated schematic boundary (${touchedEdge}) with potential out-of-box observer`,
            });
          }
        }
      }
    }

    const segments = scanWallSegments(blockAt, x, z);

    for (const seg of segments) {
      let segmentTouched = false;
      for (let cy = seg.yBot; cy <= seg.yTop; cy++) {
        if (explicitYs.has(cy) || triggersByY.has(cy)) {
          segmentTouched = true;
          break;
        }
      }
      if (!segmentTouched) continue;

      const segIsSignal = isSegmentSignalColumn(x, z, seg.yBot, seg.yTop);
      const segTouchesBoundary = boundaryTruncated && (seg.yBot === 0 || seg.yTop === size.y - 1);

      let cascadingFromAbove = false;
      let cascadeTrigger: TriggerInfo | null = null;
      let cascadeSteps = 0;
      let boundaryBranchRecorded = false;

      // Top-down walk ensures `tall`/`low`/`up` propagate down the full column in one convergent pass!
      for (let y = seg.yTop; y >= seg.yBot; y--) {
        const idx = voxelIndex(x, y, z, size);
        const isExplicit = explicitChangedIndices.has(idx);
        const directTrig = triggersByY.get(y);

        if (!isExplicit && !directTrig && !cascadingFromAbove) {
          continue;
        }

        const curSpec = blockAt(x, y, z);
        if (!curSpec || !isWallBlock(curSpec.blockId)) {
          cascadingFromAbove = false;
          cascadeTrigger = null;
          continue;
        }

        const activeTrig: TriggerInfo = directTrig ??
          cascadeTrigger ?? {
            triggerPos: { x, y, z },
            groupIds: new Set<string>(groupIdsByIndex?.get(idx) ?? []),
          };

        // P0-01: Never assume UNSET/SKIP neighbor is air on wall settlement!
        const unk = findUnknownNeighbor(x, y, z, true);
        if (unk) {
          pushRiskBranch({
            kind: "unknown_neighbor",
            triggerPos: activeTrig.triggerPos,
            affectedPos: { x, y, z },
            groupIds: [...activeTrig.groupIds].sort(),
            reason: `Paused vertical wall settlement at (${x},${y},${z}): borders UNSET/SKIP neighbor at (${unk.x},${unk.y},${unk.z})`,
          });
          cascadingFromAbove = false;
          cascadeTrigger = null;
          continue;
        }

        const nextSpec = computeWallConnectionState(x, y, z, curSpec, blockAt, snapshot);

        // P1-07: Check boundaryTruncated BEFORE applying direct-wall rewrites!
        // Directly editing a wall on a truncated boundary column (y=0 or y=size.y-1) must pause instead of silently rewriting/passing.
        if (segTouchesBoundary && (isExplicit || nextSpec.stateStr !== curSpec.stateStr)) {
          if (!boundaryBranchRecorded) {
            const touchedEdge =
              seg.yBot === 0 && seg.yTop === size.y - 1
                ? "y=0 and y=size.y-1"
                : seg.yBot === 0
                  ? "y=0"
                  : `y=${size.y - 1}`;
            pushRiskBranch({
              kind: "boundary_truncated",
              triggerPos: activeTrig.triggerPos,
              affectedPos: { x, y, z },
              groupIds: [...activeTrig.groupIds].sort(),
              reason: `Paused vertical wall column ${isExplicit ? "direct edit" : "cascade"} at (${x},${y},${z}): column touches truncated schematic boundary (${touchedEdge}) with potential out-of-box observer`,
            });
            boundaryBranchRecorded = true;
          }
          cascadingFromAbove = false;
          cascadeTrigger = null;
          continue;
        }

        if (nextSpec.stateStr === curSpec.stateStr) {
          cascadingFromAbove = false;
          cascadeTrigger = null;
          continue;
        }

        if (isExplicit) {
          const perm = permissionMask[idx] ?? PermissionCode.GREEN;
          if (
            perm === PermissionCode.GREEN &&
            !observerWatchedIndices.has(idx) &&
            !wallSignalColumnIndices.has(idx)
          ) {
            paletteIndices[idx] = interner.intern(nextSpec);
            cascadingFromAbove = true;
            cascadeTrigger = {
              triggerPos: { x, y, z },
              groupIds: new Set<string>(groupIdsByIndex?.get(idx) ?? []),
            };
            cascadeSteps = 0;
          } else {
            cascadingFromAbove = false;
            cascadeTrigger = null;
          }
          continue;
        }

        // Indirect non-explicit wall voxel WOULD change state: check protection & risk branches FIRST!
        const perm = permissionMask[idx] ?? PermissionCode.GREEN;
        const isProtected =
          perm !== PermissionCode.GREEN ||
          observerWatchedIndices.has(idx) ||
          wallSignalColumnIndices.has(idx) ||
          segIsSignal;

        if (isProtected) {
          // P1-06: Distinguish pre-existing base wall mismatch vs genuine candidate-introduced wall change
          const baseCurSpec = baseBlockAtDirectPos(x, y, z);
          const expectedOnBase =
            baseCurSpec &&
            baseCurSpec.stateStr === curSpec.stateStr &&
            !hasBaseUnknownNeighbor(x, y, z, true)
              ? computeWallConnectionState(x, y, z, baseCurSpec, baseBlockAtDirectPos, snapshot)
              : null;
          const inheritedMismatch =
            expectedOnBase !== null &&
            expectedOnBase.stateStr === nextSpec.stateStr &&
            nextSpec.stateStr !== curSpec.stateStr
              ? { curStateStr: curSpec.stateStr, expectedStateStr: nextSpec.stateStr }
              : null;
          const risk = classifyBlockedRisk(idx, x, y, z, segIsSignal, inheritedMismatch);
          pushRiskBranch({
            kind: risk.kind,
            triggerPos: activeTrig.triggerPos,
            affectedPos: { x, y, z },
            groupIds: [...activeTrig.groupIds].sort(),
            reason: risk.reason,
          });
          // Halt downward cascade so locked column stays completely untouched!
          cascadingFromAbove = false;
          cascadeTrigger = null;
          continue;
        }

        if (cascadeSteps >= maxWallColumnHeight) {
          pushRiskBranch({
            kind: "non_convergent",
            triggerPos: activeTrig.triggerPos,
            affectedPos: { x, y, z },
            groupIds: [...activeTrig.groupIds].sort(),
            reason: `Vertical wall column cascade exceeded maxWallColumnHeight=${maxWallColumnHeight} at (${x},${y},${z})`,
          });
          cascadingFromAbove = false;
          cascadeTrigger = null;
          continue;
        }

        // Clean GREEN decorative wall: settle state & continue cascading downward
        paletteIndices[idx] = interner.intern(nextSpec);
        derivedIndices.add(idx);
        cascadingFromAbove = true;
        cascadeTrigger = activeTrig;
        cascadeSteps++;
      }
    }
  }

  const outIr: CanonicalVoxelIR = { ...directIr, palette, paletteIndices };

  let indirectNetChangedCount = 0;
  for (const idx of derivedIndices) {
    const { x, y, z } = coordsFromIndex(idx, size);
    const outState = presenceStateToken(outIr, idx);
    if (outState !== baseStateAtDirectPos(x, y, z)) {
      indirectNetChangedCount++;
    }
  }

  return {
    ir: outIr,
    explicitNetChangedCount,
    indirectNetChangedCount,
    derivedIndirectCount: derivedIndices.size,
    derivedIndices,
    pausedRiskBranches,
  };
}
