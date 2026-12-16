import {
  makeBlockState,
  type BlockStateSpec,
  type CardinalDir,
  type HorizontalDir,
  type Size3,
  type TransformD4,
  type Vec3,
} from "@renoblock/contracts";

const CW_H: Readonly<Record<HorizontalDir, HorizontalDir>> = {
  north: "east",
  east: "south",
  south: "west",
  west: "north",
};

const MIRROR_X_H: Readonly<Record<HorizontalDir, HorizontalDir>> = {
  north: "north",
  south: "south",
  east: "west",
  west: "east",
};

export const ALL_D4_TRANSFORMS: readonly TransformD4[] = [
  { rotY: 0, mirrorX: false },
  { rotY: 90, mirrorX: false },
  { rotY: 180, mirrorX: false },
  { rotY: 270, mirrorX: false },
  { rotY: 0, mirrorX: true },
  { rotY: 90, mirrorX: true },
  { rotY: 180, mirrorX: true },
  { rotY: 270, mirrorX: true },
];

export function composeD4(first: TransformD4, second: TransformD4): TransformD4 {
  // Convention: apply mirrorX FIRST, then rotY clockwise (viewed from +Y looking down).
  // M_x followed by R_a, then M_x followed by R_b:
  // If second.mirrorX is false: R_b * R_a * M_first = R_{(a+b)%360} * M_first
  // If second.mirrorX is true:  R_b * M_x * R_a * M_first = R_b * R_{-a} * M_x * M_first = R_{(b-a+360)%360} * M_{first^true}
  const rotY = (second.mirrorX
    ? (second.rotY - first.rotY + 360) % 360
    : (first.rotY + second.rotY) % 360) as 0 | 90 | 180 | 270;
  return { rotY, mirrorX: first.mirrorX !== second.mirrorX };
}

export function invertD4(t: TransformD4): TransformD4 {
  if (t.mirrorX) {
    // (R_a * M_x)^-1 = M_x * R_{-a} = R_a * M_x (reflections are involutions!)
    return { rotY: t.rotY, mirrorX: true };
  }
  return { rotY: ((360 - t.rotY) % 360) as 0 | 90 | 180 | 270, mirrorX: false };
}

export function transformedSize(size: Size3, d4: TransformD4): Size3 {
  return d4.rotY === 90 || d4.rotY === 270
    ? { x: size.z, y: size.y, z: size.x }
    : { x: size.x, y: size.y, z: size.z };
}

/**
 * Transforms an integer voxel coordinate within [0..size-1] under D4:
 * mirrorX flips x -> (size.x - 1 - x), then rotY rotates clockwise around +Y:
 *   0°: (x, z) -> (x, z)
 *  90°: (x, z) -> (size.z - 1 - z, x)
 * 180°: (x, z) -> (size.x - 1 - x, size.z - 1 - z)
 * 270°: (x, z) -> (z, size.x - 1 - x)
 */
export function transformVoxelPos(pos: Vec3, size: Size3, d4: TransformD4): Vec3 {
  const mx = d4.mirrorX ? size.x - 1 - pos.x : pos.x;
  const mz = pos.z;
  switch (d4.rotY) {
    case 0: return { x: mx, y: pos.y, z: mz };
    case 90: return { x: size.z - 1 - mz, y: pos.y, z: mx };
    case 180: return { x: size.x - 1 - mx, y: pos.y, z: size.z - 1 - mz };
    case 270: return { x: mz, y: pos.y, z: size.x - 1 - mx };
  }
}

export function transformPointDouble(pos: Vec3, size: Size3, d4: TransformD4): Vec3 {
  const mx = d4.mirrorX ? size.x - pos.x : pos.x;
  const mz = pos.z;
  switch (d4.rotY) {
    case 0: return { x: mx, y: pos.y, z: mz };
    case 90: return { x: size.z - mz, y: pos.y, z: mx };
    case 180: return { x: size.x - mx, y: pos.y, z: size.z - mz };
    case 270: return { x: mz, y: pos.y, z: size.x - mx };
  }
}

export function transformHorizontalDir(dir: HorizontalDir, d4: TransformD4): HorizontalDir {
  let d: HorizontalDir = d4.mirrorX ? MIRROR_X_H[dir] : dir;
  const steps = d4.rotY / 90;
  for (let i = 0; i < steps; i++) d = CW_H[d];
  return d;
}

export function transformCardinalDir(dir: CardinalDir, d4: TransformD4): CardinalDir {
  if (dir === "up" || dir === "down") return dir;
  return transformHorizontalDir(dir, d4);
}

const RAIL_CW: Readonly<Record<string, string>> = {
  north_south: "east_west",
  east_west: "north_south",
  ascending_east: "ascending_south",
  ascending_south: "ascending_west",
  ascending_west: "ascending_north",
  ascending_north: "ascending_east",
  south_east: "south_west",
  south_west: "north_west",
  north_west: "north_east",
  north_east: "south_east",
};

const RAIL_MIRROR_X: Readonly<Record<string, string>> = {
  north_south: "north_south",
  east_west: "east_west",
  ascending_east: "ascending_west",
  ascending_west: "ascending_east",
  ascending_north: "ascending_north",
  ascending_south: "ascending_south",
  south_east: "south_west",
  south_west: "south_east",
  north_east: "north_west",
  north_west: "north_east",
};

function transformRailShape(shape: string, d4: TransformD4): string {
  let s = d4.mirrorX ? (RAIL_MIRROR_X[shape] ?? shape) : shape;
  const steps = d4.rotY / 90;
  for (let i = 0; i < steps; i++) s = RAIL_CW[s] ?? s;
  return s;
}

function flipLeftRight(val: string): string {
  if (val === "left") return "right";
  if (val === "right") return "left";
  if (val === "inner_left") return "inner_right";
  if (val === "inner_right") return "inner_left";
  if (val === "outer_left") return "outer_right";
  if (val === "outer_right") return "outer_left";
  return val;
}

function isRailBlock(blockId: string): boolean {
  return blockId.endsWith("rail");
}

function isShelfOrChiseledBookshelf(blockId: string): boolean {
  return blockId === "minecraft:chiseled_bookshelf" || blockId.endsWith("_shelf");
}

function transformOrientation(val: string, d4: TransformD4): string {
  const parts = val.split("_");
  if (parts.length !== 2) return val;
  const [front, top] = parts as [CardinalDir, CardinalDir];
  return `${transformCardinalDir(front, d4)}_${transformCardinalDir(top, d4)}`;
}

/**
 * Full chiral D4 transform for any Minecraft 1.21.11 BlockStateSpec.
 * Handles facing, axis, 16-step rotation, orientation, 4-side connections (fences/walls/redstone),
 * stair shapes (unconditional left/right flip on mirrorX), door hinge, chest type, rail shapes,
 * and 1.21.9+ ShelfBlock / ChiseledBookShelf slot mirroring.
 */
export function transformBlockStateD4(spec: BlockStateSpec, d4: TransformD4): BlockStateSpec {
  if (d4.rotY === 0 && !d4.mirrorX) return spec;
  const props: Record<string, string> = { ...spec.properties };

  if (props.facing) {
    props.facing = transformCardinalDir(props.facing as CardinalDir, d4);
  }
  if (props.axis && (d4.rotY === 90 || d4.rotY === 270)) {
    if (props.axis === "x") props.axis = "z";
    else if (props.axis === "z") props.axis = "x";
  }
  if (props.rotation !== undefined) {
    let r = Number(props.rotation);
    if (!Number.isNaN(r)) {
      if (d4.mirrorX) r = (16 - r) % 16;
      r = (r + (d4.rotY / 90) * 4) % 16;
      props.rotation = String(r);
    }
  }
  if (props.orientation) {
    props.orientation = transformOrientation(props.orientation, d4);
  }

  // Remap 4-way horizontal connection properties (north/east/south/west)
  if ("north" in spec.properties || "south" in spec.properties || "east" in spec.properties || "west" in spec.properties) {
    const dirs: HorizontalDir[] = ["north", "east", "south", "west"];
    const nextSides: Partial<Record<HorizontalDir, string>> = {};
    for (const dir of dirs) {
      if (spec.properties[dir] !== undefined) {
        const targetDir = transformHorizontalDir(dir, d4);
        nextSides[targetDir] = spec.properties[dir];
      }
    }
    for (const dir of dirs) {
      if (nextSides[dir] !== undefined) props[dir] = nextSides[dir]!;
    }
  }

  // Rails vs Stairs shape
  if (props.shape) {
    if (isRailBlock(spec.blockId)) {
      props.shape = transformRailShape(props.shape, d4);
    } else if (d4.mirrorX) {
      props.shape = flipLeftRight(props.shape);
    }
  }

  // Doors (hinge) & Chests (type)
  if (d4.mirrorX) {
    if (props.hinge) props.hinge = flipLeftRight(props.hinge);
    if (props.type && (props.type === "left" || props.type === "right")) {
      props.type = flipLeftRight(props.type);
    }
    // Chiseled bookshelf (2x3 slots: 0-1-2 top, 3-4-5 bottom) / 1.21.9+ ShelfBlock (3 slots: 0-1-2)
    if (isShelfOrChiseledBookshelf(spec.blockId)) {
      if ("slot_0_occupied" in spec.properties && "slot_2_occupied" in spec.properties) {
        props.slot_0_occupied = spec.properties.slot_2_occupied!;
        props.slot_2_occupied = spec.properties.slot_0_occupied!;
      }
      if ("slot_3_occupied" in spec.properties && "slot_5_occupied" in spec.properties) {
        props.slot_3_occupied = spec.properties.slot_5_occupied!;
        props.slot_5_occupied = spec.properties.slot_3_occupied!;
      }
    }
  }

  return makeBlockState(spec.blockId, props);
}

/**
 * Computes exact D4 transform for hanging entities (paintings / item_frames),
 * including Minecraft's even-width painting anchor shift along facing.rotateYCCW() under reflection.
 */
export function transformHangingAnchorD4(
  anchorBlockPos: Vec3,
  facing: HorizontalDir,
  widthBlocks: number,
  size: Size3,
  d4: TransformD4,
): { readonly blockPos: Vec3; readonly facing: HorizontalDir } {
  const newFacing = transformHorizontalDir(facing, d4);
  let pos = transformVoxelPos(anchorBlockPos, size, d4);
  // In Minecraft, a painting of width W extends (W - 1) blocks from anchor along facing.rotateYCCW(),
  // centered by floor((W-1)/2). For even width W, the occupied span is asymmetric by 1 block toward CCW.
  // Under reflection (mirrorX), the mirrored anchor shifts by +1 along the NEW facing's CW direction
  // (equivalently -1 along newFacing.rotateYCCW()) so the occupied block footprint maps 1:1.
  if (d4.mirrorX && widthBlocks > 1 && widthBlocks % 2 === 0) {
    const cwVec: Readonly<Record<HorizontalDir, Vec3>> = {
      north: { x: 1, y: 0, z: 0 },
      east: { x: 0, y: 0, z: 1 },
      south: { x: -1, y: 0, z: 0 },
      west: { x: 0, y: 0, z: -1 },
    };
    const delta = cwVec[newFacing];
    pos = { x: pos.x + delta.x, y: pos.y + delta.y, z: pos.z + delta.z };
  }
  return { blockPos: pos, facing: newFacing };
}
