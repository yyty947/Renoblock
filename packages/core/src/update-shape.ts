import {
  coordsFromIndex,
  makeBlockState,
  PermissionCode,
  voxelIndex,
  VoxelPresence,
  type BlockStateSpec,
  type CanonicalVoxelIR,
  type HorizontalDir,
} from "@renoblock/contracts";
import {
  createBoundedPaletteInterner,
  getBlockPhysics,
  loadMc12111Snapshot,
  type McVersionSnapshot,
} from "@renoblock/io";

export const HORIZ_CW: Readonly<Record<HorizontalDir, HorizontalDir>> = {
  north: "east",
  east: "south",
  south: "west",
  west: "north",
};
export const HORIZ_CCW: Readonly<Record<HorizontalDir, HorizontalDir>> = {
  north: "west",
  west: "south",
  south: "east",
  east: "north",
};
export const HORIZ_OPP: Readonly<Record<HorizontalDir, HorizontalDir>> = {
  north: "south",
  south: "north",
  east: "west",
  west: "east",
};

export const HORIZ_DIR_OFFSETS: Readonly<Record<HorizontalDir, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

export type BlockLookupFn = (x: number, y: number, z: number) => BlockStateSpec | null;

export function isFenceBlock(id: string): boolean {
  return id.endsWith("_fence");
}
export function isWallBlock(id: string): boolean {
  return id.endsWith("_wall");
}
export function isPaneOrBarsBlock(id: string): boolean {
  return id.endsWith("_pane") || id === "minecraft:iron_bars";
}
export function isStairsBlock(id: string): boolean {
  return id.endsWith("_stairs");
}
export function isNonWallConnectionBlock(id: string): boolean {
  return isFenceBlock(id) || isPaneOrBarsBlock(id) || isStairsBlock(id);
}
export function isConnectionFamilyBlock(id: string): boolean {
  return isWallBlock(id) || isNonWallConnectionBlock(id);
}

function isFenceGatePerpendicular(nb: BlockStateSpec, dirFromSelf: HorizontalDir): boolean {
  if (!nb.blockId.endsWith("_fence_gate")) return false;
  const gateFacing = nb.properties.facing as HorizontalDir | undefined;
  if (!gateFacing) return false;
  // Gate facing N/S spans E-W; connects only on East/West sides (perpendicular to walk-through facing!)
  return gateFacing === "north" || gateFacing === "south"
    ? dirFromSelf === "east" || dirFromSelf === "west"
    : dirFromSelf === "north" || dirFromSelf === "south";
}

export function canFenceConnect(
  selfId: string,
  nb: BlockStateSpec | null,
  dirFromSelf: HorizontalDir,
  snapshot: McVersionSnapshot,
): boolean {
  if (!nb) return false;
  if (isFenceBlock(nb.blockId)) {
    const selfNether = selfId.includes("nether_brick");
    const nbNether = nb.blockId.includes("nether_brick");
    return selfNether === nbNether;
  }
  if (isFenceGatePerpendicular(nb, dirFromSelf)) return true;
  const phys = getBlockPhysics(snapshot, nb);
  return phys.isFaceSturdySide && phys.occludes && !nb.blockId.includes("leaves") && !nb.blockId.includes("pumpkin");
}

export function canPaneConnect(nb: BlockStateSpec | null, snapshot: McVersionSnapshot): boolean {
  if (!nb) return false;
  if (isPaneOrBarsBlock(nb.blockId) || isWallBlock(nb.blockId) || nb.blockId.includes("glass")) return true;
  const phys = getBlockPhysics(snapshot, nb);
  return phys.isFaceSturdySide && phys.occludes;
}

export function canWallConnect(
  nb: BlockStateSpec | null,
  dirFromSelf: HorizontalDir,
  snapshot: McVersionSnapshot,
): boolean {
  if (!nb) return false;
  if (isWallBlock(nb.blockId) || isPaneOrBarsBlock(nb.blockId) || isFenceGatePerpendicular(nb, dirFromSelf)) return true;
  const phys = getBlockPhysics(snapshot, nb);
  return phys.isFaceSturdySide && phys.occludes;
}

/** Shared single-voxel stair connection-shape solver (P1-07 unified source of truth). */
export function computeStairConnectionState(
  x: number,
  y: number,
  z: number,
  spec: BlockStateSpec,
  blockAt: BlockLookupFn,
): BlockStateSpec {
  const facing = (spec.properties.facing as HorizontalDir | undefined) ?? "north";
  const half = spec.properties.half ?? "bottom";
  const [fdx, fdz] = HORIZ_DIR_OFFSETS[facing];
  const front = blockAt(x + fdx, y, z + fdz);
  const back = blockAt(x - fdx, y, z - fdz);

  // Vanilla StairBlock.canTakeShape: do not curve into a side neighbor that shares our facing & half (prevents T-junction false corners!)
  const canTakeShape = (dirToAvoid: HorizontalDir): boolean => {
    const [adx, adz] = HORIZ_DIR_OFFSETS[dirToAvoid];
    const nb = blockAt(x + adx, y, z + adz);
    return !(nb && isStairsBlock(nb.blockId) && nb.properties.facing === facing && nb.properties.half === half);
  };

  let shape = "straight";
  if (front && isStairsBlock(front.blockId) && front.properties.half === half) {
    const ff = front.properties.facing as HorizontalDir | undefined;
    if (ff && ff !== facing && ff !== HORIZ_OPP[facing] && canTakeShape(HORIZ_OPP[ff])) {
      if (ff === HORIZ_CCW[facing]) shape = "outer_left";
      else if (ff === HORIZ_CW[facing]) shape = "outer_right";
    }
  }
  if (shape === "straight" && back && isStairsBlock(back.blockId) && back.properties.half === half) {
    const bf = back.properties.facing as HorizontalDir | undefined;
    if (bf && bf !== facing && bf !== HORIZ_OPP[facing] && canTakeShape(bf)) {
      if (bf === HORIZ_CCW[facing]) shape = "inner_left";
      else if (bf === HORIZ_CW[facing]) shape = "inner_right";
    }
  }
  if (spec.properties.shape === shape) return spec;
  return makeBlockState(spec.blockId, { ...spec.properties, facing, half, shape });
}

/** Shared single-voxel fence / glass_pane / iron_bars connection solver (P1-07 unified source of truth). */
export function computeFenceOrPaneConnectionState(
  x: number,
  y: number,
  z: number,
  spec: BlockStateSpec,
  blockAt: BlockLookupFn,
  snapshot: McVersionSnapshot,
): BlockStateSpec {
  const nextProps: Record<string, string> = { ...spec.properties };
  let changed = false;
  const fence = isFenceBlock(spec.blockId);
  for (const dir of ["north", "south", "east", "west"] as const) {
    const [dx, dz] = HORIZ_DIR_OFFSETS[dir];
    const nb = blockAt(x + dx, y, z + dz);
    const conn = fence ? canFenceConnect(spec.blockId, nb, dir, snapshot) : canPaneConnect(nb, snapshot);
    const val = conn ? "true" : "false";
    if (nextProps[dir] !== val) {
      nextProps[dir] = val;
      changed = true;
    }
  }
  return changed ? makeBlockState(spec.blockId, nextProps) : spec;
}

/** Shared single-voxel wall connection & pillar (`none`/`low`/`tall` + `up`) solver (P1-07 unified source of truth). */
export function computeWallConnectionState(
  x: number,
  y: number,
  z: number,
  spec: BlockStateSpec,
  blockAt: BlockLookupFn,
  snapshot: McVersionSnapshot,
): BlockStateSpec {
  const above = blockAt(x, y + 1, z);
  const aboveFull = above ? getBlockPhysics(snapshot, above).isFaceSturdyDown : false;
  const nextProps: Record<string, string> = { ...spec.properties };
  const connDirs: HorizontalDir[] = [];
  for (const dir of ["north", "south", "east", "west"] as const) {
    const [dx, dz] = HORIZ_DIR_OFFSETS[dir];
    const nb = blockAt(x + dx, y, z + dz);
    const connected = canWallConnect(nb, dir, snapshot);
    if (!connected) {
      nextProps[dir] = "none";
    } else {
      connDirs.push(dir);
      const aboveWallTall = Boolean(above && isWallBlock(above.blockId) && above.properties[dir] !== "none");
      nextProps[dir] = aboveFull || aboveWallTall ? "tall" : "low";
    }
  }
  // Wall center post `up`: false ONLY when straight 2-way N-S or E-W line without solid cover above
  const isStraightLine = connDirs.length === 2 && HORIZ_OPP[connDirs[0]!] === connDirs[1]!;
  nextProps.up =
    !isStraightLine || aboveFull || Boolean(above && isWallBlock(above.blockId) && above.properties.up === "true")
      ? "true"
      : "false";
  const nextSpec = makeBlockState(spec.blockId, nextProps);
  return nextSpec.stateStr === spec.stateStr ? spec : nextSpec;
}

/** Shared 4-family single-voxel connection dispatcher (`*_stairs`, `*_fence`, `*_pane`/`iron_bars`, `*_wall`). */
export function computeConnectionBlockState(
  x: number,
  y: number,
  z: number,
  spec: BlockStateSpec,
  blockAt: BlockLookupFn,
  snapshot: McVersionSnapshot,
): BlockStateSpec {
  if (isStairsBlock(spec.blockId)) return computeStairConnectionState(x, y, z, spec, blockAt);
  if (isFenceBlock(spec.blockId) || isPaneOrBarsBlock(spec.blockId)) {
    return computeFenceOrPaneConnectionState(x, y, z, spec, blockAt, snapshot);
  }
  if (isWallBlock(spec.blockId)) return computeWallConnectionState(x, y, z, spec, blockAt, snapshot);
  return spec;
}

/**
 * Hard-clamped 2-hop deterministic updateShape (`postEditSnap2Hop`, D-05 / D-11):
 * - Updates stairs (`shape`), fences/panes/iron_bars (`north/south/east/west`), and walls (`none/low/tall`, `up`, top-down cascade).
 * - HARD CLAMP: NEVER mutates RED, YELLOW, ORANGE_RESKIN, CUSTOM_STATE, READONLY, observer-watched voxels, or blocks bordering UNSET/SKIP!
 */
export function postEditSnap2Hop(
  ir: CanonicalVoxelIR,
  editedIndices: ReadonlySet<number>,
  permissionMask: Uint8Array,
  observerWatchedIndices: ReadonlySet<number> = new Set(),
  snapshot: McVersionSnapshot = loadMc12111Snapshot(),
): CanonicalVoxelIR {
  if (editedIndices.size === 0) return ir;
  const { size, presence } = ir;
  const palette = [...ir.palette];
  const paletteIndices = new Uint16Array(ir.paletteIndices);
  const interner = createBoundedPaletteInterner(palette, paletteIndices, presence);

  const inBounds = (x: number, y: number, z: number) =>
    x >= 0 && y >= 0 && z >= 0 && x < size.x && y < size.y && z < size.z;

  const isUnknownAt = (x: number, y: number, z: number): boolean => {
    if (!inBounds(x, y, z)) return false;
    const p = presence[voxelIndex(x, y, z, size)]!;
    return p === VoxelPresence.UNSET || p === VoxelPresence.SKIP;
  };

  const hasUnknownConnNeighbor = (x: number, y: number, z: number, blockId: string): boolean => {
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      if (isUnknownAt(x + dx, y, z + dz)) return true;
    }
    if (isWallBlock(blockId) && (isUnknownAt(x, y + 1, z) || isUnknownAt(x, y - 1, z))) {
      return true;
    }
    return false;
  };

  const blockAt: BlockLookupFn = (x, y, z) => {
    if (!inBounds(x, y, z)) return null;
    const i = voxelIndex(x, y, z, size);
    if (presence[i] !== VoxelPresence.BLOCK) return null;
    return palette[paletteIndices[i]!]!;
  };

  // Collect 2-hop candidate dirty set around edited indices
  const dirty = new Set<number>();
  for (const idx of editedIndices) {
    const { x, y, z } = coordsFromIndex(idx, size);
    for (let dy = -2; dy <= 2; dy++) {
      for (let dz = -2; dz <= 2; dz++) {
        for (let dx = -2; dx <= 2; dx++) {
          if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) > 2) continue;
          const nx = x + dx, ny = y + dy, nz = z + dz;
          if (!inBounds(nx, ny, nz)) continue;
          const ni = voxelIndex(nx, ny, nz, size);
          if (presence[ni] !== VoxelPresence.BLOCK) continue;
          // HARD CLAMP: never touch RED, YELLOW, ORANGE_RESKIN, CUSTOM_STATE, READONLY, or observer-watched voxels!
          const perm = permissionMask[ni]!;
          if (
            perm === PermissionCode.RED ||
            perm === PermissionCode.YELLOW ||
            perm === PermissionCode.ORANGE_RESKIN ||
            perm === PermissionCode.CUSTOM_STATE ||
            perm === PermissionCode.READONLY
          ) continue;
          if (observerWatchedIndices.has(ni)) continue;
          dirty.add(ni);
        }
      }
    }
  }

  // Sort TOP-DOWN (descending Y) so stacked WallBlocks cascade `tall` accurately in a single pass!
  const sortedDirty = [...dirty].sort((a, b) => coordsFromIndex(b, size).y - coordsFromIndex(a, size).y || a - b);

  for (const idx of sortedDirty) {
    const spec = palette[paletteIndices[idx]!]!;
    if (!isConnectionFamilyBlock(spec.blockId)) continue;
    const { x, y, z } = coordsFromIndex(idx, size);
    if (hasUnknownConnNeighbor(x, y, z, spec.blockId)) continue;
    const nextSpec = computeConnectionBlockState(x, y, z, spec, blockAt, snapshot);
    if (nextSpec.stateStr !== spec.stateStr) {
      paletteIndices[idx] = interner.intern(nextSpec);
    }
  }

  return { ...ir, palette, paletteIndices };
}
