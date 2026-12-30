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
import { getBlockPhysics, loadMc12111Snapshot, type McVersionSnapshot } from "@renoblock/io";

const CW: Readonly<Record<HorizontalDir, HorizontalDir>> = { north: "east", east: "south", south: "west", west: "north" };
const CCW: Readonly<Record<HorizontalDir, HorizontalDir>> = { north: "west", west: "south", south: "east", east: "north" };
const OPP: Readonly<Record<HorizontalDir, HorizontalDir>> = { north: "south", south: "north", east: "west", west: "east" };

const H_OFF: Readonly<Record<HorizontalDir, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

function isFence(id: string): boolean { return id.endsWith("_fence"); }
function isWall(id: string): boolean { return id.endsWith("_wall"); }
function isPaneOrBars(id: string): boolean { return id.endsWith("_pane") || id === "minecraft:iron_bars"; }
function isStairs(id: string): boolean { return id.endsWith("_stairs"); }

function isFenceGatePerpendicular(nb: BlockStateSpec, dirFromSelf: HorizontalDir): boolean {
  if (!nb.blockId.endsWith("_fence_gate")) return false;
  const gateFacing = nb.properties.facing as HorizontalDir | undefined;
  if (!gateFacing) return false;
  // Gate facing N/S spans E-W; connects only on East/West sides (perpendicular to walk-through facing!)
  return gateFacing === "north" || gateFacing === "south"
    ? dirFromSelf === "east" || dirFromSelf === "west"
    : dirFromSelf === "north" || dirFromSelf === "south";
}

function canFenceConnect(selfId: string, nb: BlockStateSpec | null, dirFromSelf: HorizontalDir, snapshot: McVersionSnapshot): boolean {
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

function canWallConnect(nb: BlockStateSpec | null, dirFromSelf: HorizontalDir, snapshot: McVersionSnapshot): boolean {
  if (!nb) return false;
  if (isWall(nb.blockId) || isPaneOrBars(nb.blockId) || isFenceGatePerpendicular(nb, dirFromSelf)) return true;
  const phys = getBlockPhysics(snapshot, nb);
  return phys.isFaceSturdySide && phys.occludes;
}

/**
 * Hard-clamped 2-hop deterministic updateShape (`postEditSnap2Hop`, D-05 / D-11):
 * - Updates stairs (`shape`), fences/panes/iron_bars (`north/south/east/west`), and walls (`none/low/tall`, `up`, top-down cascade).
 * - HARD CLAMP: NEVER mutates RED, YELLOW, ORANGE_RESKIN, CUSTOM_STATE, READONLY, or observer-watched voxels!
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
  const paletteMap = new Map<string, number>();
  palette.forEach((p, idx) => paletteMap.set(p.stateStr, idx));
  const paletteIndices = new Uint16Array(ir.paletteIndices);

  const intern = (spec: BlockStateSpec): number => {
    const existing = paletteMap.get(spec.stateStr);
    if (existing !== undefined) return existing;
    const idx = palette.length;
    palette.push(spec);
    paletteMap.set(spec.stateStr, idx);
    return idx;
  };

  const inBounds = (x: number, y: number, z: number) =>
    x >= 0 && y >= 0 && z >= 0 && x < size.x && y < size.y && z < size.z;

  const blockAt = (x: number, y: number, z: number): BlockStateSpec | null => {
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
    const { x, y, z } = coordsFromIndex(idx, size);

    if (isStairs(spec.blockId)) {
      const facing = (spec.properties.facing as HorizontalDir | undefined) ?? "north";
      const half = spec.properties.half ?? "bottom";
      const [fdx, fdz] = H_OFF[facing];
      const front = blockAt(x + fdx, y, z + fdz);
      const back = blockAt(x - fdx, y, z - fdz);

      // Vanilla StairBlock.canTakeShape: do not curve into a side neighbor that shares our facing & half (prevents T-junction false corners!)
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
      if (spec.properties.shape !== shape) {
        const nextProps = { ...spec.properties, facing, half, shape };
        paletteIndices[idx] = intern(makeBlockState(spec.blockId, nextProps));
      }
    } else if (isFence(spec.blockId) || isPaneOrBars(spec.blockId)) {
      const nextProps: Record<string, string> = { ...spec.properties };
      let changed = false;
      for (const dir of ["north", "south", "east", "west"] as const) {
        const [dx, dz] = H_OFF[dir];
        const nb = blockAt(x + dx, y, z + dz);
        const conn = isFence(spec.blockId) ? canFenceConnect(spec.blockId, nb, dir, snapshot) : canPaneConnect(nb, snapshot);
        const val = conn ? "true" : "false";
        if (nextProps[dir] !== val) { nextProps[dir] = val; changed = true; }
      }
      if (changed) paletteIndices[idx] = intern(makeBlockState(spec.blockId, nextProps));
    } else if (isWall(spec.blockId)) {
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
      // Wall center post `up`: false ONLY when straight 2-way N-S or E-W line without solid cover above
      const isStraightLine =
        connDirs.length === 2 && OPP[connDirs[0]!] === connDirs[1]!;
      nextProps.up = !isStraightLine || aboveFull || Boolean(above && isWall(above.blockId) && above.properties.up === "true")
        ? "true"
        : "false";
      const nextSpec = makeBlockState(spec.blockId, nextProps);
      if (nextSpec.stateStr !== spec.stateStr) {
        paletteIndices[idx] = intern(nextSpec);
      }
    }
  }

  return { ...ir, palette, paletteIndices };
}
