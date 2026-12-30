import {
  coordsFromIndex,
  makeBlockState,
  PermissionCode,
  voxelIndex,
  VoxelPresence,
  type BlockStateSpec,
  type CanonicalVoxelIR,
  type HorizontalDir,
  type IndirectRiskBranch,
  type Vec3,
} from "@renoblock/contracts";
import { getBlockPhysics, loadMc12111Snapshot, type McVersionSnapshot } from "@renoblock/io";
import { isRedstoneComponent, type LockComputationResult } from "./locks.js";

const CW: Readonly<Record<HorizontalDir, HorizontalDir>> = {
  north: "east",
  east: "south",
  south: "west",
  west: "north",
};
const CCW: Readonly<Record<HorizontalDir, HorizontalDir>> = {
  north: "west",
  west: "south",
  south: "east",
  east: "north",
};
const OPP: Readonly<Record<HorizontalDir, HorizontalDir>> = {
  north: "south",
  south: "north",
  east: "west",
  west: "east",
};

const H_OFF: Readonly<Record<HorizontalDir, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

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

function isFence(id: string): boolean {
  return id.endsWith("_fence");
}
function isWall(id: string): boolean {
  return id.endsWith("_wall");
}
function isPaneOrBars(id: string): boolean {
  return id.endsWith("_pane") || id === "minecraft:iron_bars";
}
function isStairs(id: string): boolean {
  return id.endsWith("_stairs");
}
function isNonWallConnectionBlock(id: string): boolean {
  return isFence(id) || isPaneOrBars(id) || isStairs(id);
}

function isFenceGatePerpendicular(nb: BlockStateSpec, dirFromSelf: HorizontalDir): boolean {
  if (!nb.blockId.endsWith("_fence_gate")) return false;
  const gateFacing = nb.properties.facing as HorizontalDir | undefined;
  if (!gateFacing) return false;
  return gateFacing === "north" || gateFacing === "south"
    ? dirFromSelf === "east" || dirFromSelf === "west"
    : dirFromSelf === "north" || dirFromSelf === "south";
}

function canFenceConnect(
  selfId: string,
  nb: BlockStateSpec | null,
  dirFromSelf: HorizontalDir,
  snapshot: McVersionSnapshot,
): boolean {
  if (!nb) return false;
  if (isFence(nb.blockId)) {
    const selfNether = selfId.includes("nether_brick");
    const nbNether = nb.blockId.includes("nether_brick");
    return selfNether === nbNether;
  }
  if (isFenceGatePerpendicular(nb, dirFromSelf)) return true;
  const phys = getBlockPhysics(snapshot, nb);
  return phys.isFaceSturdySide && phys.occludes && !nb.blockId.includes("leaves") && !nb.blockId.includes("pumpkin");
}

function canPaneConnect(nb: BlockStateSpec | null, snapshot: McVersionSnapshot): boolean {
  if (!nb) return false;
  if (isPaneOrBars(nb.blockId) || isWall(nb.blockId) || nb.blockId.includes("glass")) return true;
  const phys = getBlockPhysics(snapshot, nb);
  return phys.isFaceSturdySide && phys.occludes;
}

function canWallConnect(
  nb: BlockStateSpec | null,
  dirFromSelf: HorizontalDir,
  snapshot: McVersionSnapshot,
): boolean {
  if (!nb) return false;
  if (isWall(nb.blockId) || isPaneOrBars(nb.blockId) || isFenceGatePerpendicular(nb, dirFromSelf)) return true;
  const phys = getBlockPhysics(snapshot, nb);
  return phys.isFaceSturdySide && phys.occludes;
}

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
    reason.startsWith("sticky_block")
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
      return presence[i] === VoxelPresence.BLOCK && isWall(palette[paletteIndices[i]!]!.blockId);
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
 * Previewable Indirect Connection-Family Settlement (D-29 Wave 2):
 * - Scoped strictly to the 4 visual connection families: `*_wall` (full vertical top-down cascade up to
 *   `maxWallColumnHeight = 128`), `*_fence`, `*_pane` / `minecraft:iron_bars`, and `*_stairs`.
 * - Separates `explicitNetChangedCount` (`baseIr` -> `directIr`) from `indirectNetChangedCount`
 *   (derived connection-state changes on voxels NOT in `explicitChangedIndices`).
 * - Pauses mutation and emits `IndirectRiskBranch` whenever an explicit edit borders or cascades into:
 *   1) a non-GREEN / observer-watched / wall-signal-column voxel (`signal_chain_suspect` or `locked_neighbor`),
 *   2) a vertical wall column touching `y === 0` or `y === size.y - 1` when `boundaryTruncated === true` (`boundary_truncated`), or
 *   3) a vertical wall cascade exceeding `maxWallColumnHeight` (`non_convergent`).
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
    snapshot = loadMc12111Snapshot(),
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
    return baseIr.presence[bi] === VoxelPresence.BLOCK
      ? baseIr.palette[baseIr.paletteIndices[bi]!]!.stateStr
      : "AIR";
  };

  let explicitNetChangedCount = 0;
  for (let i = 0; i < vol; i++) {
    const { x, y, z } = coordsFromIndex(i, size);
    const directState =
      presence[i] === VoxelPresence.BLOCK
        ? directIr.palette[directIr.paletteIndices[i]!]!.stateStr
        : "AIR";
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
  const paletteMap = new Map<string, number>();
  palette.forEach((p, idx) => paletteMap.set(p.stateStr, idx));
  const paletteIndices = new Uint16Array(directIr.paletteIndices);

  const intern = (spec: BlockStateSpec): number => {
    const existing = paletteMap.get(spec.stateStr);
    if (existing !== undefined) return existing;
    const idx = palette.length;
    palette.push(spec);
    paletteMap.set(spec.stateStr, idx);
    return idx;
  };

  const inBounds = (x: number, y: number, z: number): boolean =>
    x >= 0 && y >= 0 && z >= 0 && x < size.x && y < size.y && z < size.z;

  const blockAt = (x: number, y: number, z: number): BlockStateSpec | null => {
    if (!inBounds(x, y, z)) return null;
    const i = voxelIndex(x, y, z, size);
    if (presence[i] !== VoxelPresence.BLOCK) return null;
    return palette[paletteIndices[i]!]!;
  };

  const computeStairState = (x: number, y: number, z: number, spec: BlockStateSpec): BlockStateSpec => {
    const facing = (spec.properties.facing as HorizontalDir | undefined) ?? "north";
    const half = spec.properties.half ?? "bottom";
    const [fdx, fdz] = H_OFF[facing];
    const front = blockAt(x + fdx, y, z + fdz);
    const back = blockAt(x - fdx, y, z - fdz);

    const canTakeShape = (dirToAvoid: HorizontalDir): boolean => {
      const [adx, adz] = H_OFF[dirToAvoid];
      const nb = blockAt(x + adx, y, z + adz);
      return !(nb && isStairs(nb.blockId) && nb.properties.facing === facing && nb.properties.half === half);
    };

    let shape = "straight";
    if (front && isStairs(front.blockId) && front.properties.half === half) {
      const ff = front.properties.facing as HorizontalDir | undefined;
      if (ff && ff !== facing && ff !== OPP[facing] && canTakeShape(OPP[ff])) {
        if (ff === CCW[facing]) shape = "outer_left";
        else if (ff === CW[facing]) shape = "outer_right";
      }
    }
    if (shape === "straight" && back && isStairs(back.blockId) && back.properties.half === half) {
      const bf = back.properties.facing as HorizontalDir | undefined;
      if (bf && bf !== facing && bf !== OPP[facing] && canTakeShape(bf)) {
        if (bf === CCW[facing]) shape = "inner_left";
        else if (bf === CW[facing]) shape = "inner_right";
      }
    }
    if (spec.properties.shape === shape) return spec;
    return makeBlockState(spec.blockId, { ...spec.properties, facing, half, shape });
  };

  const computeFenceOrPaneState = (x: number, y: number, z: number, spec: BlockStateSpec): BlockStateSpec => {
    const nextProps: Record<string, string> = { ...spec.properties };
    let changed = false;
    const fence = isFence(spec.blockId);
    for (const dir of ["north", "south", "east", "west"] as const) {
      const [dx, dz] = H_OFF[dir];
      const nb = blockAt(x + dx, y, z + dz);
      const conn = fence ? canFenceConnect(spec.blockId, nb, dir, snapshot) : canPaneConnect(nb, snapshot);
      const val = conn ? "true" : "false";
      if (nextProps[dir] !== val) {
        nextProps[dir] = val;
        changed = true;
      }
    }
    return changed ? makeBlockState(spec.blockId, nextProps) : spec;
  };

  const computeWallState = (x: number, y: number, z: number, spec: BlockStateSpec): BlockStateSpec => {
    const above = blockAt(x, y + 1, z);
    const aboveFull = above ? getBlockPhysics(snapshot, above).isFaceSturdyDown : false;
    const nextProps: Record<string, string> = { ...spec.properties };
    const connDirs: HorizontalDir[] = [];
    for (const dir of ["north", "south", "east", "west"] as const) {
      const [dx, dz] = H_OFF[dir];
      const nb = blockAt(x + dx, y, z + dz);
      const connected = canWallConnect(nb, dir, snapshot);
      if (!connected) {
        nextProps[dir] = "none";
      } else {
        connDirs.push(dir);
        const aboveWallTall = Boolean(above && isWall(above.blockId) && above.properties[dir] !== "none");
        nextProps[dir] = aboveFull || aboveWallTall ? "tall" : "low";
      }
    }
    const isStraightLine = connDirs.length === 2 && OPP[connDirs[0]!] === connDirs[1]!;
    nextProps.up =
      !isStraightLine || aboveFull || Boolean(above && isWall(above.blockId) && above.properties.up === "true")
        ? "true"
        : "false";
    return makeBlockState(spec.blockId, nextProps);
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
  ): { readonly kind: IndirectRiskBranch["kind"]; readonly reason: string } => {
    const perm = permissionMask[idx] ?? PermissionCode.GREEN;
    const lockReason = lockReasons?.get(idx);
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

  // Phase 1: Collect explicit self-snaps and 1-hop indirect candidates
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
    if (selfSpec) {
      if (isNonWallConnectionBlock(selfSpec.blockId)) {
        explicitSelfNonWall.push(idx);
      } else if (isWall(selfSpec.blockId)) {
        getWallCol(x, z).explicitYs.add(y);
      }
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
      if (isWall(nbSpec.blockId)) {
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
        if (belowSpec && isWall(belowSpec.blockId)) {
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
    pausedRiskBranches.push(branch);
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
    const nextSpec = isStairs(curSpec.blockId)
      ? computeStairState(x, y, z, curSpec)
      : computeFenceOrPaneState(x, y, z, curSpec);
    if (nextSpec.stateStr !== curSpec.stateStr) {
      paletteIndices[idx] = intern(nextSpec);
    }
  }

  // Phase 2B: Settle non-explicit indirect non-wall connection blocks (stairs/fences/panes/iron_bars)
  const sortedNonWallIndirect = [...directNonWallCandidates.keys()].sort((a, b) => a - b);
  for (const ni of sortedNonWallIndirect) {
    const { x, y, z } = coordsFromIndex(ni, size);
    const curSpec = blockAt(x, y, z);
    if (!curSpec) continue;
    const nextSpec = isStairs(curSpec.blockId)
      ? computeStairState(x, y, z, curSpec)
      : computeFenceOrPaneState(x, y, z, curSpec);
    if (nextSpec.stateStr === curSpec.stateStr) continue;

    const trig = directNonWallCandidates.get(ni)!;
    const perm = permissionMask[ni] ?? PermissionCode.GREEN;
    const isProtected =
      perm !== PermissionCode.GREEN || observerWatchedIndices.has(ni) || wallSignalColumnIndices.has(ni);
    if (isProtected) {
      const risk = classifyBlockedRisk(ni, x, y, z, false);
      pushRiskBranch({
        kind: risk.kind,
        triggerPos: trig.triggerPos,
        affectedPos: { x, y, z },
        groupIds: [...trig.groupIds].sort(),
        reason: risk.reason,
      });
      continue;
    }

    paletteIndices[ni] = intern(nextSpec);
    derivedIndices.add(ni);
  }

  // Phase 3: Top-down vertical wall column settlement (up to maxWallColumnHeight)
  const sortedCols = [...touchedWallCols.values()].sort((a, b) => a.z - b.z || a.x - b.x);
  for (const col of sortedCols) {
    const { x, z, triggersByY, explicitYs } = col;

    // Partition column into contiguous vertical wall segments [yBot..yTop]
    const segments: Array<{ yBot: number; yTop: number }> = [];
    let yScan = 0;
    while (yScan < size.y) {
      const b = blockAt(x, yScan, z);
      if (!b || !isWall(b.blockId)) {
        yScan++;
        continue;
      }
      const yBot = yScan;
      while (yScan + 1 < size.y) {
        const nb = blockAt(x, yScan + 1, z);
        if (!nb || !isWall(nb.blockId)) break;
        yScan++;
      }
      segments.push({ yBot, yTop: yScan });
      yScan++;
    }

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
        if (!curSpec || !isWall(curSpec.blockId)) {
          cascadingFromAbove = false;
          cascadeTrigger = null;
          continue;
        }

        const nextSpec = computeWallState(x, y, z, curSpec);
        if (nextSpec.stateStr === curSpec.stateStr) {
          cascadingFromAbove = false;
          cascadeTrigger = null;
          continue;
        }

        const activeTrig: TriggerInfo = directTrig ??
          cascadeTrigger ?? {
            triggerPos: { x, y, z },
            groupIds: new Set<string>(groupIdsByIndex?.get(idx) ?? []),
          };

        if (isExplicit) {
          const perm = permissionMask[idx] ?? PermissionCode.GREEN;
          if (
            perm === PermissionCode.GREEN &&
            !observerWatchedIndices.has(idx) &&
            !wallSignalColumnIndices.has(idx)
          ) {
            paletteIndices[idx] = intern(nextSpec);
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
          const risk = classifyBlockedRisk(idx, x, y, z, segIsSignal);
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

        if (segTouchesBoundary) {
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
              reason: `Paused vertical wall column cascade at (${x},${y},${z}): column touches truncated schematic boundary (${touchedEdge}) with potential out-of-box observer`,
            });
            boundaryBranchRecorded = true;
          }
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
        paletteIndices[idx] = intern(nextSpec);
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
    const outState =
      outIr.presence[idx] === VoxelPresence.BLOCK
        ? outIr.palette[outIr.paletteIndices[idx]!]!.stateStr
        : "AIR";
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
