import {
  coordsFromIndex,
  normalizeDimensionId,
  PermissionCode,
  voxelIndex,
  VoxelPresence,
  type BlockStateSpec,
  type Bounds3,
  type CanonicalVoxelIR,
  type DesensitizedBlockEntityMeta,
  type DesensitizedEntityMeta,
  type DimensionId,
  type HorizontalDir,
  type Size3,
  type Vec3,
} from "@renoblock/contracts";
import type { SpawnableDarkSpotSet } from "./audit.js";
import type { LockComputationResult } from "./locks.js";
import { computeNaturalMasks, dimensionHasSkyLight, isNaturalTerrainBlock } from "./skeleton.js";

export interface ProbeRegionResult {
  readonly bounds: Bounds3;
  readonly totalVoxels: number;
  readonly solidCount: number;
  readonly topBlocks: readonly { readonly blockId: string; readonly count: number }[];
  /** Full untruncated block histogram inside `bounds` (sorted descending by count). */
  readonly allBlocks: readonly { readonly blockId: string; readonly count: number }[];
  readonly yLayerNonAir: Readonly<Record<string, number>>;
  readonly doorCoords: readonly Vec3[];
  readonly stairYRange: readonly [number, number] | null;
  readonly redstoneCount: number;
  readonly containers: readonly DesensitizedBlockEntityMeta[];
  readonly containersByType: Readonly<Record<string, { readonly count: number; readonly nonEmpty: number; readonly hasSignText: number }>>;
  readonly entities: readonly DesensitizedEntityMeta[];
  readonly entitiesByType: Readonly<Record<string, number>>;
}

export type NetworkKind = "auto" | "rail" | "redstone" | "waterway" | "stair_shaft";
export type ResolvedNetworkKind = Exclude<NetworkKind, "auto"> | "unknown";

export interface TraceNetworkResult {
  readonly kind: ResolvedNetworkKind;
  readonly nodeCount: number;
  readonly capped: boolean;
  readonly bounds: Bounds3;
  readonly endpoints: readonly Vec3[];
  readonly waypoints: readonly Vec3[];
  readonly startBlockId?: string | null;
  readonly diagnosticNote?: string;
}

/**
 * Unified redstone & functional mechanism classifier (Codex C1).
 * Always excludes `*_ore` before matching `redstone` and covers 1.21+ mechanisms
 * (`crafter`, `daylight_detector`, `calibrated_sculk_sensor`, `copper_bulb`, `trial_spawner`, `dispenser`, `dropper`).
 */
export function isMechanismOrRedstoneBlock(blockId: string): boolean {
  if (blockId.endsWith("_ore")) return false;
  return (
    blockId.includes("redstone") ||
    blockId === "minecraft:repeater" ||
    blockId === "minecraft:comparator" ||
    blockId === "minecraft:observer" ||
    blockId.includes("piston") ||
    blockId === "minecraft:hopper" ||
    blockId === "minecraft:lever" ||
    blockId.endsWith("_button") ||
    blockId.endsWith("_pressure_plate") ||
    blockId === "minecraft:target" ||
    blockId.includes("copper_bulb") ||
    blockId.includes("sculk_sensor") ||
    blockId === "minecraft:note_block" ||
    blockId === "minecraft:dropper" ||
    blockId === "minecraft:dispenser" ||
    blockId === "minecraft:crafter" ||
    blockId === "minecraft:daylight_detector" ||
    blockId === "minecraft:trial_spawner" ||
    blockId === "minecraft:tripwire_hook" ||
    blockId === "minecraft:tripwire" ||
    blockId === "minecraft:tnt"
  );
}

function isRedstoneBlock(blockId: string): boolean {
  return isMechanismOrRedstoneBlock(blockId);
}

const FACING_DELTA: Readonly<Record<string, readonly [number, number, number]>> = {
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
  up: [0, 1, 0],
  down: [0, -1, 0],
};

function isTraceConductiveSolid(blockId: string): boolean {
  if (isRedstoneBlock(blockId)) return false;
  const s = blockId.replace(/^minecraft:/, "");
  if (
    s === "air" || s === "cave_air" || s === "void_air" || s === "water" || s === "lava" ||
    s === "sea_lantern" || s === "glowstone" || s === "glass" || s === "tinted_glass" ||
    s === "beacon" || s === "cobweb" || s === "iron_bars" || s === "chain" || s === "iron_chain" ||
    s === "lantern" || s === "soul_lantern" || s === "scaffolding" || s === "chest" ||
    s === "trapped_chest" || s === "ender_chest" || s === "enchanting_table" || s === "lectern" ||
    s === "cauldron" || s === "composter" || s === "flower_pot"
  ) {
    return false;
  }
  if (
    s.includes("glass") || s.endsWith("_ice") || s === "ice" || s.endsWith("_leaves") ||
    s.endsWith("_slab") || s.endsWith("_stairs") || s.endsWith("_fence") || s.endsWith("_fence_gate") ||
    s.endsWith("_wall") || s.endsWith("_pane") || s.endsWith("_carpet") || s.endsWith("_torch") ||
    s.endsWith("_door") || s.endsWith("_trapdoor") || s.endsWith("_sign") || s.endsWith("_banner") ||
    s.endsWith("_bed") || s.endsWith("_candle") || s.endsWith("_skull") || s.endsWith("_head") ||
    s.endsWith("rail") || s.endsWith("_anvil") || s === "anvil"
  ) {
    return false;
  }
  return true;
}

/** Returns offsets to solid blocks directly strongly-coupled to a mounted/directional redstone component. */
function getRedstoneCoupledSolidOffsets(spec: { readonly blockId: string; readonly properties: Readonly<Record<string, string>> }): readonly (readonly [number, number, number])[] {
  const id = spec.blockId;
  if (id === "minecraft:lever" || id.endsWith("_button")) {
    const face = spec.properties.face;
    if (face === "floor") return [[0, -1, 0]];
    if (face === "ceiling") return [[0, 1, 0]];
    const d = FACING_DELTA[spec.properties.facing ?? ""];
    return d ? [[-d[0], -d[1], -d[2]]] : [];
  }
  if (id.endsWith("_pressure_plate")) return [[0, -1, 0]];
  if (id === "minecraft:redstone_torch") return [[0, -1, 0], [0, 1, 0]];
  if (id === "minecraft:redstone_wall_torch") {
    const d = FACING_DELTA[spec.properties.facing ?? ""];
    return d ? [[-d[0], -d[1], -d[2]], [0, 1, 0]] : [[0, 1, 0]];
  }
  if (id === "minecraft:repeater" || id === "minecraft:comparator") {
    const d = FACING_DELTA[spec.properties.facing ?? ""];
    return d ? [[d[0], d[1], d[2]], [-d[0], -d[1], -d[2]]] : [];
  }
  return [];
}

/**
 * Bounded compressed probe for any sub-region: NEVER dumps raw voxel arrays.
 */
export function probeRegion(ir: CanonicalVoxelIR, bounds: Bounds3): ProbeRegionResult {
  const minX = Math.max(0, bounds.min.x);
  const minY = Math.max(0, bounds.min.y);
  const minZ = Math.max(0, bounds.min.z);
  const maxX = Math.min(ir.size.x - 1, bounds.max.x);
  const maxY = Math.min(ir.size.y - 1, bounds.max.y);
  const maxZ = Math.min(ir.size.z - 1, bounds.max.z);

  const counts = new Map<string, number>();
  const yLayerNonAir: Record<string, number> = {};
  const doorCoords: Vec3[] = [];
  let solidCount = 0;
  let redstoneCount = 0;
  let stairMinY = 1e9;
  let stairMaxY = -1e9;

  for (let y = minY; y <= maxY; y++) {
    let layerCount = 0;
    for (let z = minZ; z <= maxZ; z++) {
      for (let x = minX; x <= maxX; x++) {
        const idx = voxelIndex(x, y, z, ir.size);
        if (ir.presence[idx] !== VoxelPresence.BLOCK) continue;
        solidCount++;
        layerCount++;
        const spec = ir.palette[ir.paletteIndices[idx]!]!;
        counts.set(spec.blockId, (counts.get(spec.blockId) ?? 0) + 1);
        if (spec.blockId.endsWith("_door") && spec.properties.half !== "upper") doorCoords.push({ x, y, z });
        if (spec.blockId.endsWith("_stairs") || spec.blockId === "minecraft:ladder") {
          if (y < stairMinY) stairMinY = y;
          if (y > stairMaxY) stairMaxY = y;
        }
        if (isRedstoneBlock(spec.blockId)) redstoneCount++;
      }
    }
    if (layerCount > 0) yLayerNonAir[String(y)] = layerCount;
  }

  const inBox = (p: Vec3) =>
    p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY && p.z >= minZ && p.z <= maxZ;

  const containers = ir.sidecar.blockEntities.map((b) => b.meta).filter((m) => inBox(m.pos));
  const entities = ir.sidecar.entities.map((e) => e.meta).filter((m) => inBox(m.anchor.pos));
  const containersByType: Record<string, { count: number; nonEmpty: number; hasSignText: number }> = {};
  for (const c of containers) {
    const entry = containersByType[c.id] ?? { count: 0, nonEmpty: 0, hasSignText: 0 };
    entry.count++;
    if (c.isNonEmpty) entry.nonEmpty++;
    if (c.hasSignText) entry.hasSignText++;
    containersByType[c.id] = entry;
  }
  const entitiesByType: Record<string, number> = {};
  for (const e of entities) {
    entitiesByType[e.id] = (entitiesByType[e.id] ?? 0) + 1;
  }
  const allBlocks = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([blockId, count]) => ({ blockId, count }));
  const topBlocks = allBlocks.slice(0, 10);

  return {
    bounds: { min: { x: minX, y: minY, z: minZ }, max: { x: maxX, y: maxY, z: maxZ } },
    totalVoxels: Math.max(0, (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1)),
    solidCount,
    topBlocks,
    allBlocks,
    yLayerNonAir,
    doorCoords,
    stairYRange: stairMinY <= stairMaxY ? [stairMinY, stairMaxY] : null,
    redstoneCount,
    containers,
    containersByType,
    entities,
    entitiesByType,
  };
}

function matchesKind(blockId: string, kind: Exclude<NetworkKind, "auto">): boolean {
  switch (kind) {
    case "rail": return blockId.endsWith("rail");
    case "redstone": return isRedstoneBlock(blockId);
    case "waterway": return blockId === "minecraft:water" || blockId.endsWith("ice") || blockId === "minecraft:bubble_column";
    case "stair_shaft": return blockId.endsWith("_stairs") || blockId === "minecraft:ladder";
  }
}

interface RailPortSpec {
  readonly dirs: ReadonlySet<HorizontalDir>;
  readonly ascendingDir: HorizontalDir | null;
}

const RAIL_SHAPE_PORTS: Readonly<Record<string, RailPortSpec>> = {
  north_south: { dirs: new Set<HorizontalDir>(["north", "south"]), ascendingDir: null },
  east_west: { dirs: new Set<HorizontalDir>(["east", "west"]), ascendingDir: null },
  ascending_north: { dirs: new Set<HorizontalDir>(["north", "south"]), ascendingDir: "north" },
  ascending_south: { dirs: new Set<HorizontalDir>(["north", "south"]), ascendingDir: "south" },
  ascending_east: { dirs: new Set<HorizontalDir>(["east", "west"]), ascendingDir: "east" },
  ascending_west: { dirs: new Set<HorizontalDir>(["east", "west"]), ascendingDir: "west" },
  north_east: { dirs: new Set<HorizontalDir>(["north", "east"]), ascendingDir: null },
  north_west: { dirs: new Set<HorizontalDir>(["north", "west"]), ascendingDir: null },
  south_east: { dirs: new Set<HorizontalDir>(["south", "east"]), ascendingDir: null },
  south_west: { dirs: new Set<HorizontalDir>(["south", "west"]), ascendingDir: null },
};

const OPPOSITE_HORIZ: Readonly<Record<HorizontalDir, HorizontalDir>> = {
  north: "south",
  south: "north",
  east: "west",
  west: "east",
};

function deltaToHorizDir(dx: number, dz: number): HorizontalDir | null {
  if (dx === 1 && dz === 0) return "east";
  if (dx === -1 && dz === 0) return "west";
  if (dx === 0 && dz === 1) return "south";
  if (dx === 0 && dz === -1) return "north";
  return null;
}

/**
 * Exact shape/slope port connectivity between two adjacent rail blocks (Codex C7).
 * Prevents parallel tracks (e.g. two side-by-side `north_south` lines) from merging by raw proximity.
 */
function areAdjacentRailsPortConnected(
  specA: BlockStateSpec,
  dx: number,
  dy: number,
  dz: number,
  specB: BlockStateSpec,
): boolean {
  if (Math.abs(dy) > 1) return false;
  const dirAB = deltaToHorizDir(dx, dz);
  if (!dirAB) return false; // Rails NEVER connect diagonally in XZ or purely vertically
  const dirBA = OPPOSITE_HORIZ[dirAB];

  const portsA = specA.properties.shape ? RAIL_SHAPE_PORTS[specA.properties.shape] : undefined;
  const portsB = specB.properties.shape ? RAIL_SHAPE_PORTS[specB.properties.shape] : undefined;

  // Validate A's outgoing port toward B
  if (portsA) {
    if (!portsA.dirs.has(dirAB)) return false;
    if (dy === 1 && portsA.ascendingDir !== dirAB) return false;
    if (dy === 0 && portsA.ascendingDir === dirAB) return false;
    if (dy === -1 && portsA.ascendingDir === dirAB) return false;
  }
  // Validate B's incoming port from A
  if (portsB) {
    if (!portsB.dirs.has(dirBA)) return false;
    if (dy === -1 && portsB.ascendingDir !== dirBA) return false;
    if (dy === 0 && portsB.ascendingDir === dirBA) return false;
    if (dy === 1 && portsB.ascendingDir === dirBA) return false;
  }
  return true;
}

export function traceNetwork(
  ir: CanonicalVoxelIR,
  startPos: Vec3,
  kind: NetworkKind = "auto",
  maxNodes = 512,
): TraceNetworkResult {
  const startIdx = voxelIndex(startPos.x, startPos.y, startPos.z, ir.size);
  const startSpec = ir.presence[startIdx] === VoxelPresence.BLOCK ? ir.palette[ir.paletteIndices[startIdx]!]! : null;
  const startBlockId = startSpec?.blockId ?? null;

  let resolved: ResolvedNetworkKind;
  let diagnosticNote: string | undefined;
  if (kind !== "auto") {
    resolved = kind;
  } else if (startSpec && matchesKind(startSpec.blockId, "rail")) {
    resolved = "rail";
  } else if (startSpec && matchesKind(startSpec.blockId, "redstone")) {
    resolved = "redstone";
  } else if (startSpec && matchesKind(startSpec.blockId, "waterway")) {
    resolved = "waterway";
  } else if (startSpec && matchesKind(startSpec.blockId, "stair_shaft")) {
    resolved = "stair_shaft";
  } else {
    resolved = "unknown";
    diagnosticNote = startSpec
      ? `Unrecognized start block "${startSpec.blockId}" at (${startPos.x},${startPos.y},${startPos.z}); not a rail, redstone/mechanism, waterway, or stair/ladder network.`
      : `Start position (${startPos.x},${startPos.y},${startPos.z}) is air/unset; cannot auto-detect network kind.`;
    return {
      kind: resolved,
      nodeCount: 0,
      capped: false,
      bounds: { min: { ...startPos }, max: { ...startPos } },
      endpoints: [],
      waypoints: [],
      startBlockId,
      diagnosticNote,
    };
  }

  const visited = new Set<number>();
  const queue: number[] = [];
  const adjList = new Map<number, number[]>();
  const nodes: number[] = [];
  let capped = false;

  if (startSpec && matchesKind(startSpec.blockId, resolved)) {
    visited.add(startIdx);
    queue.push(startIdx);
  } else {
    diagnosticNote = startSpec
      ? `Start block "${startSpec.blockId}" at (${startPos.x},${startPos.y},${startPos.z}) does not match requested networkKind="${resolved}".`
      : `Start position (${startPos.x},${startPos.y},${startPos.z}) is air/unset for requested networkKind="${resolved}".`;
  }

  const use26 = resolved === "stair_shaft" || resolved === "redstone";
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (nodes.length >= maxNodes) { capped = true; break; }
    nodes.push(cur);
    const { x, y, z } = coordsFromIndex(cur, ir.size);
    const neighbors: number[] = [];
    const seenNeighbor = new Set<number>();

    const curSpec = ir.palette[ir.paletteIndices[cur]!]!;
    const pushNeighbor = (ni: number) => {
      if (!seenNeighbor.has(ni)) {
        seenNeighbor.add(ni);
        neighbors.push(ni);
      }
      if (!visited.has(ni)) {
        visited.add(ni);
        queue.push(ni);
      }
    };

    if (resolved === "rail") {
      // Strictly follow rail shape/slope ports (never merge parallel tracks by raw proximity!)
      const railHoriz: readonly (readonly [number, number])[] = [
        [1, 0], [-1, 0], [0, 1], [0, -1],
      ];
      for (const [dx, dz] of railHoriz) {
        for (const dy of [0, 1, -1] as const) {
          const nx = x + dx, ny = y + dy, nz = z + dz;
          if (nx < 0 || ny < 0 || nz < 0 || nx >= ir.size.x || ny >= ir.size.y || nz >= ir.size.z) continue;
          const ni = voxelIndex(nx, ny, nz, ir.size);
          if (ir.presence[ni] !== VoxelPresence.BLOCK) continue;
          const ns = ir.palette[ir.paletteIndices[ni]!]!;
          if (!matchesKind(ns.blockId, "rail")) continue;
          if (areAdjacentRailsPortConnected(curSpec, dx, dy, dz, ns)) {
            pushNeighbor(ni);
          }
        }
      }
    } else {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0 && dz === 0) continue;
            if (!use26 && Math.abs(dx) + Math.abs(dy) + Math.abs(dz) !== 1) continue;
            const nx = x + dx, ny = y + dy, nz = z + dz;
            if (nx < 0 || ny < 0 || nz < 0 || nx >= ir.size.x || ny >= ir.size.y || nz >= ir.size.z) continue;
            const ni = voxelIndex(nx, ny, nz, ir.size);
            if (ir.presence[ni] !== VoxelPresence.BLOCK) continue;
            const ns = ir.palette[ir.paletteIndices[ni]!]!;
            if (!matchesKind(ns.blockId, resolved)) continue;
            pushNeighbor(ni);
          }
        }
      }
    }

    // For redstone networks, cross 1 conductive solid block when at least one side is a strongly-coupled mount/diode
    if (resolved === "redstone") {
      const orth: readonly (readonly [number, number, number])[] = [
        [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
      ];
      // Case A: cur is a lever/button/pressure_plate/torch/repeater/comparator -> bridge through its coupled conductive block(s)
      for (const [ox, oy, oz] of getRedstoneCoupledSolidOffsets(curSpec)) {
        const sx = x + ox, sy = y + oy, sz = z + oz;
        if (sx < 0 || sy < 0 || sz < 0 || sx >= ir.size.x || sy >= ir.size.y || sz >= ir.size.z) continue;
        const si = voxelIndex(sx, sy, sz, ir.size);
        if (ir.presence[si] !== VoxelPresence.BLOCK) continue;
        const sSpec = ir.palette[ir.paletteIndices[si]!]!;
        if (!isTraceConductiveSolid(sSpec.blockId)) continue;
        for (const [ax, ay, az] of orth) {
          const rx = sx + ax, ry = sy + ay, rz = sz + az;
          if (rx < 0 || ry < 0 || rz < 0 || rx >= ir.size.x || ry >= ir.size.y || rz >= ir.size.z) continue;
          const ri = voxelIndex(rx, ry, rz, ir.size);
          if (ri === cur || ir.presence[ri] !== VoxelPresence.BLOCK) continue;
          const rSpec = ir.palette[ir.paletteIndices[ri]!]!;
          if (matchesKind(rSpec.blockId, "redstone")) pushNeighbor(ri);
        }
      }
      // Case B: cur is any redstone block adjacent to a conductive solid block S that hosts a coupled lever/torch/repeater/comparator
      for (const [ox, oy, oz] of orth) {
        const sx = x + ox, sy = y + oy, sz = z + oz;
        if (sx < 0 || sy < 0 || sz < 0 || sx >= ir.size.x || sy >= ir.size.y || sz >= ir.size.z) continue;
        const si = voxelIndex(sx, sy, sz, ir.size);
        if (ir.presence[si] !== VoxelPresence.BLOCK) continue;
        const sSpec = ir.palette[ir.paletteIndices[si]!]!;
        if (!isTraceConductiveSolid(sSpec.blockId)) continue;
        for (const [ax, ay, az] of orth) {
          const rx = sx + ax, ry = sy + ay, rz = sz + az;
          if (rx < 0 || ry < 0 || rz < 0 || rx >= ir.size.x || ry >= ir.size.y || rz >= ir.size.z) continue;
          const ri = voxelIndex(rx, ry, rz, ir.size);
          if (ri === cur || ir.presence[ri] !== VoxelPresence.BLOCK) continue;
          const rSpec = ir.palette[ir.paletteIndices[ri]!]!;
          if (!matchesKind(rSpec.blockId, "redstone")) continue;
          const backOffsets = getRedstoneCoupledSolidOffsets(rSpec);
          if (backOffsets.some(([bx, by, bz]) => rx + bx === sx && ry + by === sy && rz + bz === sz)) {
            pushNeighbor(ri);
          }
        }
      }
    }
    adjList.set(cur, neighbors);
  }

  let minX = startPos.x, minY = startPos.y, minZ = startPos.z;
  let maxX = startPos.x, maxY = startPos.y, maxZ = startPos.z;
  const endpointIndices: number[] = [];
  const endpoints: Vec3[] = [];
  const waypoints: Vec3[] = [];

  for (let i = 0; i < nodes.length; i++) {
    const ni = nodes[i]!;
    const p = coordsFromIndex(ni, ir.size);
    if (p.x < minX) minX = p.x; if (p.y < minY) minY = p.y; if (p.z < minZ) minZ = p.z;
    if (p.x > maxX) maxX = p.x; if (p.y > maxY) maxY = p.y; if (p.z > maxZ) maxZ = p.z;
    if ((adjList.get(ni)?.length ?? 0) <= 1 && endpoints.length < 8) {
      endpointIndices.push(ni);
      endpoints.push(p);
    }
  }

  // For rail tracks with endpoints, order waypoints cleanly along the path from an endpoint (instead of BFS ripple order!)
  let orderedForWaypoints = nodes;
  if (resolved === "rail" && endpointIndices.length >= 1 && nodes.length > 2) {
    const pathOrdered: number[] = [];
    const seenPath = new Set<number>();
    const walkQueue: number[] = [endpointIndices[0]!];
    seenPath.add(endpointIndices[0]!);
    while (walkQueue.length > 0) {
      const cur = walkQueue.shift()!;
      pathOrdered.push(cur);
      for (const nb of adjList.get(cur) ?? []) {
        if (adjList.has(nb) && !seenPath.has(nb)) {
          seenPath.add(nb);
          walkQueue.push(nb);
        }
      }
    }
    if (pathOrdered.length > 0) orderedForWaypoints = pathOrdered;
  }

  for (let i = 0; i < orderedForWaypoints.length; i++) {
    if (i % Math.max(1, Math.floor(orderedForWaypoints.length / 8)) === 0 && waypoints.length < 8) {
      waypoints.push(coordsFromIndex(orderedForWaypoints[i]!, ir.size));
    }
  }

  return {
    kind: resolved,
    nodeCount: nodes.length,
    capped,
    bounds: { min: { x: minX, y: minY, z: minZ }, max: { x: maxX, y: maxY, z: maxZ } },
    endpoints,
    waypoints,
    startBlockId,
    ...(diagnosticNote ? { diagnosticNote } : {}),
  };
}

export interface SliceRegionOptions {
  readonly axis: "y" | "x" | "z";
  readonly coord: number;
  readonly bbox?: Bounds3;
  readonly mode?: "blocks" | "locks" | "both";
  readonly maxSpan?: number; // hard-capped <= 48 to protect agent context
  /** Optional shared blockId->symbol map reused across batched slices so A/B/C never change meaning per layer! */
  readonly sharedSymbols?: Map<string, string>;
  /** Optional baseOffset (from expanded iter_N) so displayed coords/rulers stay anchored to original 0..baseSize-1! */
  readonly coordOffset?: Vec3;
}

export interface SliceRegionResult {
  readonly axis: "y" | "x" | "z";
  readonly coord: number;
  readonly uAxis: "x" | "z";
  readonly vAxis: "y" | "z";
  readonly uRange: readonly [number, number];
  readonly vRange: readonly [number, number];
  readonly clamped: boolean;
  readonly legend: Readonly<Record<string, string>>;
  readonly blocksAscii?: string;
  readonly locksAscii?: string;
}

const SLICE_SYMBOLS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789@#$%&*+=-?";

function lockChar(code: number): string {
  if (code === PermissionCode.RED) return "R";
  if (code === PermissionCode.YELLOW) return "Y";
  if (code === PermissionCode.ORANGE_RESKIN) return "O";
  if (code === PermissionCode.READONLY) return "X";
  if (code === PermissionCode.CUSTOM_STATE) return "C";
  return ".";
}

function buildRuledHeader(uMin: number, uMax: number, uOffset = 0): string[] {
  const width = uMax - uMin + 1;
  let tens = "       ";
  let ticks = "       ";
  for (let i = 0; i < width; i++) {
    const dispU = uMin + i - uOffset;
    if (Math.abs(dispU) % 5 === 0) {
      const s = String(dispU);
      tens += s[0]!;
      ticks += s.length > 1 ? s[s.length - 1]! : "|";
    } else {
      tens += " ";
      ticks += ".";
    }
  }
  return [tens, ticks];
}

/**
 * Bounded ruled ASCII slice (<=48x48) with 5-block coordinate rulers & R/O/Y/G lock overlay.
 * Eliminates ad-hoc console.log X-ray scanners in agent renovation scripts.
 */
export function sliceRegion(
  ir: CanonicalVoxelIR,
  lockResult: LockComputationResult | undefined,
  opts: SliceRegionOptions,
): SliceRegionResult {
  const { size, presence, palette, paletteIndices } = ir;
  const mode = opts.mode ?? "both";
  const maxSpan = Math.min(48, Math.max(8, opts.maxSpan ?? 48));
  const axis = opts.axis;
  const off = opts.coordOffset ?? { x: 0, y: 0, z: 0 };
  const axisOff = axis === "y" ? off.y : axis === "x" ? off.x : off.z;
  const maxCoord = axis === "y" ? size.y - 1 : axis === "x" ? size.x - 1 : size.z - 1;
  const coord = Math.max(0, Math.min(maxCoord, Math.trunc(opts.coord) + axisOff));

  const uAxis: "x" | "z" = axis === "x" ? "z" : "x";
  const vAxis: "y" | "z" = axis === "y" ? "z" : "y";
  const uOff = uAxis === "x" ? off.x : off.z;
  const vOff = vAxis === "y" ? off.y : off.z;
  const uMaxDim = uAxis === "x" ? size.x - 1 : size.z - 1;
  const vMaxDim = vAxis === "y" ? size.y - 1 : size.z - 1;

  let uMin = opts.bbox ? Math.max(0, (uAxis === "x" ? opts.bbox.min.x : opts.bbox.min.z) + uOff) : 0;
  let uMax = opts.bbox ? Math.min(uMaxDim, (uAxis === "x" ? opts.bbox.max.x : opts.bbox.max.z) + uOff) : uMaxDim;
  let vMin = opts.bbox ? Math.max(0, (vAxis === "y" ? opts.bbox.min.y : opts.bbox.min.z) + vOff) : 0;
  let vMax = opts.bbox ? Math.min(vMaxDim, (vAxis === "y" ? opts.bbox.max.y : opts.bbox.max.z) + vOff) : vMaxDim;

  let clamped = false;
  if (uMax - uMin + 1 > maxSpan) { uMax = uMin + maxSpan - 1; clamped = true; }
  if (vMax - vMin + 1 > maxSpan) { vMax = vMin + maxSpan - 1; clamped = true; }

  // Rank blocks inside slice by frequency so top blocks get clean A..Z letters (preserving sharedSymbols across batches!)
  const freq = new Map<string, number>();
  const getCoords = (u: number, v: number): [number, number, number] =>
    axis === "y" ? [u, coord, v] : axis === "x" ? [coord, v, u] : [u, v, coord];

  for (let v = vMin; v <= vMax; v++) {
    for (let u = uMin; u <= uMax; u++) {
      const [x, y, z] = getCoords(u, v);
      const idx = voxelIndex(x, y, z, size);
      if (presence[idx] !== VoxelPresence.BLOCK) continue;
      const bid = palette[paletteIndices[idx]!]!.blockId.replace(/^minecraft:/, "");
      if (bid === "air" || bid === "cave_air" || bid === "void_air") continue;
      freq.set(bid, (freq.get(bid) ?? 0) + 1);
    }
  }
  const sortedBlocks = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const symOf = opts.sharedSymbols ?? new Map<string, string>();
  const usedSyms = new Set(symOf.values());
  let nextSymIdx = 0;
  const allocSym = (): string => {
    while (nextSymIdx < SLICE_SYMBOLS.length && usedSyms.has(SLICE_SYMBOLS[nextSymIdx]!)) nextSymIdx++;
    const ch = SLICE_SYMBOLS[nextSymIdx % SLICE_SYMBOLS.length]!;
    nextSymIdx++;
    usedSyms.add(ch);
    return ch;
  };
  const legend: Record<string, string> = {};
  sortedBlocks.forEach(([bid, cnt]) => {
    let ch = symOf.get(bid);
    if (!ch) {
      ch = allocSym();
      symOf.set(bid, ch);
    }
    legend[ch] = `${bid}(${cnt})`;
  });

  const vIter: number[] = [];
  if (vAxis === "y") {
    for (let v = vMax; v >= vMin; v--) vIter.push(v); // Top-down Y for intuitive elevations!
  } else {
    for (let v = vMin; v <= vMax; v++) vIter.push(v);
  }

  const header = buildRuledHeader(uMin, uMax, uOff);
  let blocksAscii: string | undefined;
  let locksAscii: string | undefined;

  if (mode === "blocks" || mode === "both") {
    const lines = [...header];
    for (const v of vIter) {
      let row = "";
      for (let u = uMin; u <= uMax; u++) {
        const [x, y, z] = getCoords(u, v);
        const idx = voxelIndex(x, y, z, size);
        if (presence[idx] !== VoxelPresence.BLOCK) { row += "."; continue; }
        const bid = palette[paletteIndices[idx]!]!.blockId.replace(/^minecraft:/, "");
        row += symOf.get(bid) ?? ".";
      }
      lines.push(`${vAxis}=${String(v - vOff).padStart(3, " ")} |${row}`);
    }
    blocksAscii = lines.join("\n");
  }

  if ((mode === "locks" || mode === "both") && lockResult) {
    const lines = [...header];
    for (const v of vIter) {
      let row = "";
      for (let u = uMin; u <= uMax; u++) {
        const [x, y, z] = getCoords(u, v);
        const idx = voxelIndex(x, y, z, size);
        row += lockChar(lockResult.permissionMask[idx]!);
      }
      lines.push(`${vAxis}=${String(v - vOff).padStart(3, " ")} |${row}`);
    }
    locksAscii = lines.join("\n");
  }

  return {
    axis,
    coord: coord - axisOff,
    uAxis,
    vAxis,
    uRange: [uMin - uOff, uMax - uOff],
    vRange: [vMin - vOff, vMax - vOff],
    clamped,
    legend,
    ...(blocksAscii ? { blocksAscii } : {}),
    ...(locksAscii ? { locksAscii } : {}),
  };
}

export interface FindLocksResult {
  readonly bounds: Bounds3;
  readonly counts: Readonly<{ RED: number; YELLOW: number; ORANGE_RESKIN: number; READONLY: number; CUSTOM_STATE: number; GREEN: number }>;
  readonly byReason: Readonly<Record<string, { readonly level: string; readonly count: number; readonly bbox: Bounds3; readonly sampleCoords: readonly Vec3[] }>>;
}

/**
 * Exact coordinate-level lock inspector grouped by reason (bounds + sample coordinates).
 */
export function findLocks(
  ir: CanonicalVoxelIR,
  lockResult: LockComputationResult,
  bbox?: Bounds3,
  maxSamplesPerReason = 12,
): FindLocksResult {
  const { size } = ir;
  const minX = bbox ? Math.max(0, bbox.min.x) : 0;
  const minY = bbox ? Math.max(0, bbox.min.y) : 0;
  const minZ = bbox ? Math.max(0, bbox.min.z) : 0;
  const maxX = bbox ? Math.min(size.x - 1, bbox.max.x) : size.x - 1;
  const maxY = bbox ? Math.min(size.y - 1, bbox.max.y) : size.y - 1;
  const maxZ = bbox ? Math.min(size.z - 1, bbox.max.z) : size.z - 1;

  const counts = { RED: 0, YELLOW: 0, ORANGE_RESKIN: 0, READONLY: 0, CUSTOM_STATE: 0, GREEN: 0 };
  const groups = new Map<string, { level: string; reason: string; count: number; minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number; samples: Vec3[] }>();

  for (let y = minY; y <= maxY; y++) {
    for (let z = minZ; z <= maxZ; z++) {
      for (let x = minX; x <= maxX; x++) {
        const idx = voxelIndex(x, y, z, size);
        const code = lockResult.permissionMask[idx]!;
        if (code === PermissionCode.RED) counts.RED++;
        else if (code === PermissionCode.YELLOW) counts.YELLOW++;
        else if (code === PermissionCode.ORANGE_RESKIN) counts.ORANGE_RESKIN++;
        else if (code === PermissionCode.READONLY) counts.READONLY++;
        else if (code === PermissionCode.CUSTOM_STATE) counts.CUSTOM_STATE++;
        else { counts.GREEN++; continue; }

        const level =
          code === PermissionCode.RED ? "RED"
            : code === PermissionCode.YELLOW ? "YELLOW"
              : code === PermissionCode.ORANGE_RESKIN ? "ORANGE_RESKIN"
                : code === PermissionCode.READONLY ? "READONLY" : "CUSTOM_STATE";
        const reason = lockResult.lockReasons.get(idx) ?? level;
        const groupKey = `${level}::${reason}`;
        const g = groups.get(groupKey) ?? {
          level,
          reason,
          count: 0,
          minX: x,
          minY: y,
          minZ: z,
          maxX: x,
          maxY: y,
          maxZ: z,
          samples: [],
        };
        g.count++;
        if (x < g.minX) g.minX = x; if (x > g.maxX) g.maxX = x;
        if (y < g.minY) g.minY = y; if (y > g.maxY) g.maxY = y;
        if (z < g.minZ) g.minZ = z; if (z > g.maxZ) g.maxZ = z;
        if (g.samples.length < maxSamplesPerReason) g.samples.push({ x, y, z });
        groups.set(groupKey, g);
      }
    }
  }

  const LEVEL_PRIORITY: Readonly<Record<string, number>> = {
    RED: 0,
    READONLY: 1,
    YELLOW: 2,
    ORANGE_RESKIN: 3,
    CUSTOM_STATE: 4,
  };
  const reasonOccurrences = new Map<string, number>();
  for (const g of groups.values()) {
    reasonOccurrences.set(g.reason, (reasonOccurrences.get(g.reason) ?? 0) + 1);
  }
  const byReason: Record<string, { level: string; count: number; bbox: Bounds3; sampleCoords: Vec3[] }> = {};
  for (const [, g] of [...groups.entries()].sort(
    (a, b) => (LEVEL_PRIORITY[a[1].level] ?? 9) - (LEVEL_PRIORITY[b[1].level] ?? 9) || b[1].count - a[1].count,
  )) {
    const outKey = (reasonOccurrences.get(g.reason) ?? 1) > 1 ? `${g.reason} [${g.level}]` : g.reason;
    byReason[outKey] = {
      level: g.level,
      count: g.count,
      bbox: { min: { x: g.minX, y: g.minY, z: g.minZ }, max: { x: g.maxX, y: g.maxY, z: g.maxZ } },
      sampleCoords: g.samples,
    };
  }

  return {
    bounds: { min: { x: minX, y: minY, z: minZ }, max: { x: maxX, y: maxY, z: maxZ } },
    counts,
    byReason,
  };
}

export interface FacadeElevationOptions {
  /** Outward facade direction being viewed (looking from outside inward). */
  readonly facing: HorizontalDir;
  readonly bbox?: Bounds3;
  readonly maxSpan?: number; // default <= 48 for compact MCP responses (pass allowFullSpan=true for full-bounds disk dumps)
  readonly allowFullSpan?: boolean;
  readonly maxDepth?: number; // inward raycast depth limit (default: full bbox depth)
  readonly includeDepthMap?: boolean; // default true
  readonly includeLocks?: boolean; // default false unless lockResult passed and true
  readonly skipNatural?: boolean; // optionally skip natural terrain/leaves/flora obstructing facade
  readonly sharedSymbols?: Map<string, string>;
  readonly coordOffset?: Vec3;
}

export interface FacadeElevationResult {
  readonly facing: HorizontalDir;
  readonly uAxis: "x" | "z";
  readonly vAxis: "y";
  readonly depthAxis: "x" | "z";
  readonly uRange: readonly [number, number];
  readonly vRange: readonly [number, number];
  readonly clamped: boolean;
  /** Base-anchored coordinate along depthAxis of the outermost visible block (depth = 0). */
  readonly outermostPlaneCoord: number | null;
  /** +1 if increasing depth moves toward +depthAxis (N/W), -1 if toward -depthAxis (S/E). */
  readonly depthStepSign: 1 | -1;
  readonly legend: Readonly<Record<string, string>>;
  readonly blocksAscii: string;
  readonly depthAscii?: string;
  readonly locksAscii?: string;
}

function depthChar(delta: number): string {
  if (delta < 0) return ".";
  if (delta <= 9) return String(delta);
  if (delta <= 35) return String.fromCharCode(97 + (delta - 10)); // a=10 .. z=35
  return "+";
}

/**
 * Pure-CPU Orthogonal 2D Facade Elevation Sheet (D-19 / D-20):
 * Orthographically projects the outermost visible block on N/S/E/W with ruled coordinates,
 * persistent block symbol legend (`sharedSymbols`), and inward recess depth map (`0` = outermost trim/cornice).
 */
export function facadeElevationSheet(
  ir: CanonicalVoxelIR,
  lockResult: LockComputationResult | undefined,
  opts: FacadeElevationOptions,
): FacadeElevationResult {
  const { size, presence, palette, paletteIndices } = ir;
  const facing = opts.facing;
  const spanCap = opts.allowFullSpan ? 256 : 48;
  const maxSpan = Math.min(spanCap, Math.max(8, opts.maxSpan ?? (opts.allowFullSpan ? 256 : 48)));
  const off = opts.coordOffset ?? { x: 0, y: 0, z: 0 };
  const nat = opts.skipNatural ? computeNaturalMasks(ir) : null;

  const isNS = facing === "north" || facing === "south";
  const uAxis: "x" | "z" = isNS ? "x" : "z";
  const depthAxis: "x" | "z" = isNS ? "z" : "x";
  const uOff = uAxis === "x" ? off.x : off.z;
  const vOff = off.y;
  const dOff = depthAxis === "x" ? off.x : off.z;

  const uMaxDim = uAxis === "x" ? size.x - 1 : size.z - 1;
  const vMaxDim = size.y - 1;
  const dMaxDim = depthAxis === "x" ? size.x - 1 : size.z - 1;

  let uMin = opts.bbox ? Math.max(0, (uAxis === "x" ? opts.bbox.min.x : opts.bbox.min.z) + uOff) : 0;
  let uMax = opts.bbox ? Math.min(uMaxDim, (uAxis === "x" ? opts.bbox.max.x : opts.bbox.max.z) + uOff) : uMaxDim;
  let vMin = opts.bbox ? Math.max(0, opts.bbox.min.y + vOff) : 0;
  let vMax = opts.bbox ? Math.min(vMaxDim, opts.bbox.max.y + vOff) : vMaxDim;
  const dMin = opts.bbox ? Math.max(0, (depthAxis === "x" ? opts.bbox.min.x : opts.bbox.min.z) + dOff) : 0;
  const dMax = opts.bbox ? Math.min(dMaxDim, (depthAxis === "x" ? opts.bbox.max.x : opts.bbox.max.z) + dOff) : dMaxDim;

  let clamped = false;
  if (uMax - uMin + 1 > maxSpan) { uMax = uMin + maxSpan - 1; clamped = true; }
  if (vMax - vMin + 1 > maxSpan) { vMax = vMin + maxSpan - 1; clamped = true; }

  const depthStepSign: 1 | -1 = facing === "north" || facing === "west" ? 1 : -1;
  const dStart = depthStepSign === 1 ? dMin : dMax;
  const dLimit = Math.min(dMax - dMin + 1, Math.max(1, opts.maxDepth ?? (dMax - dMin + 1)));

  const width = Math.max(0, uMax - uMin + 1);
  const height = Math.max(0, vMax - vMin + 1);
  const hitBid: Array<string | null> = new Array(width * height).fill(null);
  const hitDepthCoord = new Int32Array(width * height).fill(-1);
  const hitVoxelIdx = new Int32Array(width * height).fill(-1);

  const freq = new Map<string, number>();
  let outermostDist = Number.POSITIVE_INFINITY;

  for (let row = 0; row < height; row++) {
    const y = vMax - row; // Top-down Y
    for (let col = 0; col < width; col++) {
      const u = uMin + col;
      const cell = row * width + col;
      for (let step = 0; step < dLimit; step++) {
        const d = dStart + step * depthStepSign;
        if (d < dMin || d > dMax) break;
        const x = isNS ? u : d;
        const z = isNS ? d : u;
        const idx = voxelIndex(x, y, z, size);
        if (presence[idx] !== VoxelPresence.BLOCK) continue;
        if (nat && (nat.isTerrainMask[idx] === 1 || nat.isNatLeafMask[idx] === 1 || nat.isNaturalTreeTrunk[idx] === 1 || nat.isFloraMask[idx] === 1)) {
          continue;
        }
        const bid = palette[paletteIndices[idx]!]!.blockId.replace(/^minecraft:/, "");
        if (bid === "air" || bid === "cave_air" || bid === "void_air") continue;
        hitBid[cell] = bid;
        hitDepthCoord[cell] = d;
        hitVoxelIdx[cell] = idx;
        freq.set(bid, (freq.get(bid) ?? 0) + 1);
        if (step < outermostDist) outermostDist = step;
        break;
      }
    }
  }

  const sortedBlocks = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const symOf = opts.sharedSymbols ?? new Map<string, string>();
  const usedSyms = new Set(symOf.values());
  let nextSymIdx = 0;
  const allocSym = (): string => {
    while (nextSymIdx < SLICE_SYMBOLS.length && usedSyms.has(SLICE_SYMBOLS[nextSymIdx]!)) nextSymIdx++;
    const ch = SLICE_SYMBOLS[nextSymIdx % SLICE_SYMBOLS.length]!;
    nextSymIdx++;
    usedSyms.add(ch);
    return ch;
  };
  const legend: Record<string, string> = {};
  for (const [bid, cnt] of sortedBlocks) {
    let ch = symOf.get(bid);
    if (!ch) {
      ch = allocSym();
      symOf.set(bid, ch);
    }
    legend[ch] = `${bid}(${cnt})`;
  }

  const outermostPlaneLocal = Number.isFinite(outermostDist) ? dStart + outermostDist * depthStepSign : null;
  const outermostPlaneCoord = outermostPlaneLocal !== null ? outermostPlaneLocal - dOff : null;

  const header = buildRuledHeader(uMin, uMax, uOff);
  const blockLines = [...header];
  const includeDepth = opts.includeDepthMap ?? true;
  const depthLines = includeDepth ? [...header] : null;
  const includeLocks = Boolean(opts.includeLocks && lockResult);
  const lockLines = includeLocks ? [...header] : null;

  for (let row = 0; row < height; row++) {
    const y = vMax - row;
    let bRow = "";
    let dRow = "";
    let lRow = "";
    for (let col = 0; col < width; col++) {
      const cell = row * width + col;
      const bid = hitBid[cell];
      if (!bid) {
        bRow += ".";
        if (depthLines) dRow += ".";
        if (lockLines) lRow += ".";
      } else {
        bRow += symOf.get(bid) ?? ".";
        if (depthLines) {
          const delta = outermostPlaneLocal !== null ? Math.abs(hitDepthCoord[cell]! - outermostPlaneLocal) : 0;
          dRow += depthChar(delta);
        }
        if (lockLines && lockResult) {
          lRow += lockChar(lockResult.permissionMask[hitVoxelIdx[cell]!]!);
        }
      }
    }
    const prefix = `y=${String(y - vOff).padStart(3, " ")} |`;
    blockLines.push(`${prefix}${bRow}`);
    if (depthLines) depthLines.push(`${prefix}${dRow}`);
    if (lockLines) lockLines.push(`${prefix}${lRow}`);
  }

  return {
    facing,
    uAxis,
    vAxis: "y",
    depthAxis,
    uRange: [uMin - uOff, uMax - uOff],
    vRange: [vMin - vOff, vMax - vOff],
    clamped,
    outermostPlaneCoord,
    depthStepSign,
    legend,
    blocksAscii: blockLines.join("\n"),
    ...(depthLines ? { depthAscii: depthLines.join("\n") } : {}),
    ...(lockLines ? { locksAscii: lockLines.join("\n") } : {}),
  };
}

/**
 * Generates all 4 orthogonal facade elevation sheets (N/S/E/W) sharing a single persistent symbol legend.
 */
export function renderAllFacadeElevations(
  ir: CanonicalVoxelIR,
  lockResult?: LockComputationResult,
  opts: Omit<FacadeElevationOptions, "facing"> = {},
): { readonly sharedSymbols: Map<string, string>; readonly facades: Readonly<Record<HorizontalDir, FacadeElevationResult>> } {
  const sharedSymbols = opts.sharedSymbols ?? new Map<string, string>();
  const facades: Record<HorizontalDir, FacadeElevationResult> = {
    north: facadeElevationSheet(ir, lockResult, { ...opts, facing: "north", sharedSymbols }),
    south: facadeElevationSheet(ir, lockResult, { ...opts, facing: "south", sharedSymbols }),
    east: facadeElevationSheet(ir, lockResult, { ...opts, facing: "east", sharedSymbols }),
    west: facadeElevationSheet(ir, lockResult, { ...opts, facing: "west", sharedSymbols }),
  };
  return { sharedSymbols, facades };
}

// --- Slice 2.5 Targeted High-Signal Spatial Query Engines (eliminates external Python/Node detours!) ---

export interface QueryBlocksResult {
  readonly bounds: Bounds3;
  readonly totalNonAir: number;
  readonly uniqueBlockTypes: number;
  readonly blockHistogram: readonly { readonly blockId: string; readonly count: number }[];
  readonly matchesByBlock: Readonly<
    Record<
      string,
      {
        readonly totalCount: number;
        readonly truncated: boolean;
        readonly coords: readonly (readonly [number, number, number])[];
      }
    >
  >;
}

/**
 * Full untruncated block histogram + exact base-anchored `[x,y,z]` coordinate lookup for specific `blockIds[]`.
 */
export function queryBlocks(
  ir: CanonicalVoxelIR,
  opts: {
    readonly bbox?: Bounds3;
    readonly blockIds?: readonly string[];
    readonly maxCoordsPerBlock?: number;
    readonly coordOffset?: Vec3;
  } = {},
): QueryBlocksResult {
  const { size, presence, palette, paletteIndices } = ir;
  const off = opts.coordOffset ?? { x: 0, y: 0, z: 0 };
  const minX = opts.bbox ? Math.max(0, opts.bbox.min.x + off.x) : 0;
  const minY = opts.bbox ? Math.max(0, opts.bbox.min.y + off.y) : 0;
  const minZ = opts.bbox ? Math.max(0, opts.bbox.min.z + off.z) : 0;
  const maxX = opts.bbox ? Math.min(size.x - 1, opts.bbox.max.x + off.x) : size.x - 1;
  const maxY = opts.bbox ? Math.min(size.y - 1, opts.bbox.max.y + off.y) : size.y - 1;
  const maxZ = opts.bbox ? Math.min(size.z - 1, opts.bbox.max.z + off.z) : size.z - 1;

  const targetIds = new Set(
    (opts.blockIds ?? []).map((id) => (id.includes(":") ? id.trim().toLowerCase() : `minecraft:${id.trim().toLowerCase()}`)),
  );
  const cap = Math.max(1, Math.min(512, opts.maxCoordsPerBlock ?? 256));
  const counts = new Map<string, number>();
  const coordsMap = new Map<string, Array<[number, number, number]>>();
  for (const tid of targetIds) coordsMap.set(tid, []);

  let totalNonAir = 0;
  for (let y = minY; y <= maxY; y++) {
    for (let z = minZ; z <= maxZ; z++) {
      for (let x = minX; x <= maxX; x++) {
        const idx = voxelIndex(x, y, z, size);
        if (presence[idx] !== VoxelPresence.BLOCK) continue;
        const bid = palette[paletteIndices[idx]!]!.blockId;
        if (bid === "minecraft:air" || bid === "minecraft:cave_air" || bid === "minecraft:void_air") continue;
        totalNonAir++;
        counts.set(bid, (counts.get(bid) ?? 0) + 1);
        if (targetIds.has(bid)) {
          const arr = coordsMap.get(bid)!;
          if (arr.length < cap) arr.push([x - off.x, y - off.y, z - off.z]);
        }
      }
    }
  }

  const blockHistogram = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([blockId, count]) => ({ blockId, count }));

  const matchesByBlock: Record<string, { totalCount: number; truncated: boolean; coords: Array<[number, number, number]> }> = {};
  for (const [tid, coords] of coordsMap.entries()) {
    const totalCount = counts.get(tid) ?? 0;
    matchesByBlock[tid] = {
      totalCount,
      truncated: totalCount > coords.length,
      coords,
    };
  }

  return {
    bounds: {
      min: { x: minX - off.x, y: minY - off.y, z: minZ - off.z },
      max: { x: maxX - off.x, y: maxY - off.y, z: maxZ - off.z },
    },
    totalNonAir,
    uniqueBlockTypes: blockHistogram.length,
    blockHistogram,
    matchesByBlock,
  };
}

export interface PointInspectionItem {
  readonly pos: readonly [number, number, number];
  readonly inBounds: boolean;
  readonly blockId: string | null;
  readonly properties: Readonly<Record<string, string>>;
  readonly lock?: { readonly code: number; readonly level: string; readonly reason?: string };
  readonly aboveBlockId: string | null;
  readonly belowBlockId: string | null;
}

/**
 * Batch exact single-voxel inspection (1..32 base-anchored coords) returning exact `properties`,
 * lock level/reason, and vertical neighbors (eliminates guessing stair facing/half on locked walls!).
 */
export function inspectPoints(
  ir: CanonicalVoxelIR,
  lockResult: LockComputationResult | undefined,
  coords: readonly Vec3[],
  coordOffset: Vec3 = { x: 0, y: 0, z: 0 },
  baseSize?: Size3,
): readonly PointInspectionItem[] {
  const { size, presence, palette, paletteIndices } = ir;
  const lockSize = baseSize ?? size;
  const levelName = (code: number): string =>
    code === PermissionCode.RED ? "RED"
      : code === PermissionCode.YELLOW ? "YELLOW"
        : code === PermissionCode.ORANGE_RESKIN ? "ORANGE_RESKIN"
          : code === PermissionCode.READONLY ? "READONLY"
            : code === PermissionCode.CUSTOM_STATE ? "CUSTOM_STATE" : "GREEN";

  const idAt = (ix: number, iy: number, iz: number): string | null => {
    if (ix < 0 || iy < 0 || iz < 0 || ix >= size.x || iy >= size.y || iz >= size.z) return null;
    const idx = voxelIndex(ix, iy, iz, size);
    if (presence[idx] !== VoxelPresence.BLOCK) return null;
    const bid = palette[paletteIndices[idx]!]!.blockId;
    return bid === "minecraft:air" || bid === "minecraft:cave_air" || bid === "minecraft:void_air" ? null : bid;
  };

  return coords.slice(0, 32).map((p) => {
    const bx = Math.trunc(p.x);
    const by = Math.trunc(p.y);
    const bz = Math.trunc(p.z);
    const ix = bx + coordOffset.x;
    const iy = by + coordOffset.y;
    const iz = bz + coordOffset.z;
    if (ix < 0 || iy < 0 || iz < 0 || ix >= size.x || iy >= size.y || iz >= size.z) {
      return {
        pos: [bx, by, bz],
        inBounds: false,
        blockId: null,
        properties: {},
        aboveBlockId: idAt(ix, iy + 1, iz),
        belowBlockId: idAt(ix, iy - 1, iz),
      };
    }
    const idx = voxelIndex(ix, iy, iz, size);
    const spec = presence[idx] === VoxelPresence.BLOCK ? palette[paletteIndices[idx]!]! : null;
    const isAir = !spec || spec.blockId === "minecraft:air" || spec.blockId === "minecraft:cave_air" || spec.blockId === "minecraft:void_air";
    let lock: { code: number; level: string; reason?: string } | undefined;
    if (lockResult) {
      if (bx >= 0 && by >= 0 && bz >= 0 && bx < lockSize.x && by < lockSize.y && bz < lockSize.z) {
        const bIdx = voxelIndex(bx, by, bz, lockSize);
        if (bIdx < lockResult.permissionMask.length) {
          const code = lockResult.permissionMask[bIdx]!;
          const reason = lockResult.lockReasons.get(bIdx);
          lock = { code, level: levelName(code), ...(reason ? { reason } : {}) };
        }
      } else {
        lock = { code: PermissionCode.GREEN, level: "GREEN" };
      }
    }
    return {
      pos: [bx, by, bz],
      inBounds: true,
      blockId: isAir ? null : spec.blockId,
      properties: isAir ? {} : spec.properties,
      ...(lock ? { lock } : {}),
      aboveBlockId: idAt(ix, iy + 1, iz),
      belowBlockId: idAt(ix, iy - 1, iz),
    };
  });
}

function isHeightmapNaturalGround(blockId: string, dimensionId?: DimensionId | string): boolean {
  if (blockId === "minecraft:water" || blockId === "minecraft:lava") return false;
  if (blockId === "minecraft:dirt_path" || blockId === "minecraft:grass_path") return true;
  return isNaturalTerrainBlock(blockId, dimensionId);
}

export interface NaturalHeightmapResult {
  readonly xRange: readonly [number, number];
  readonly zRange: readonly [number, number];
  readonly stride: number;
  readonly minGroundY: number | null;
  readonly maxGroundY: number | null;
  readonly dimensionId?: DimensionId;
  readonly legendNote: string;
  readonly gridText: string;
}

/**
 * Compact 2D dimension-aware natural terrain heightmap skipping foliage/canopies and optionally manmade structures.
 * Auto-strides when span > 36 so even 150x150 hilly terrains stay compact and legible (Codex C5).
 */
export function computeNaturalHeightmap(
  ir: CanonicalVoxelIR,
  opts: {
    readonly bbox?: Bounds3;
    readonly skipFoliage?: boolean;
    readonly skipManmade?: boolean;
    readonly coordOffset?: Vec3;
    readonly dimensionId?: DimensionId | string;
  } = {},
): NaturalHeightmapResult {
  const { size, presence, palette, paletteIndices } = ir;
  const off = opts.coordOffset ?? { x: 0, y: 0, z: 0 };
  const skipFoliage = opts.skipFoliage ?? true;
  const skipManmade = opts.skipManmade ?? true;
  let normalizedDim: DimensionId | undefined;
  if (opts.dimensionId) {
    try {
      normalizedDim = normalizeDimensionId(opts.dimensionId);
    } catch {
      normalizedDim = undefined;
    }
  }

  const minX = opts.bbox ? Math.max(0, opts.bbox.min.x + off.x) : 0;
  const maxX = opts.bbox ? Math.min(size.x - 1, opts.bbox.max.x + off.x) : size.x - 1;
  const minZ = opts.bbox ? Math.max(0, opts.bbox.min.z + off.z) : 0;
  const maxZ = opts.bbox ? Math.min(size.z - 1, opts.bbox.max.z + off.z) : size.z - 1;
  const minY = opts.bbox ? Math.max(0, opts.bbox.min.y + off.y) : 0;
  const maxY = opts.bbox ? Math.min(size.y - 1, opts.bbox.max.y + off.y) : size.y - 1;

  const spanX = Math.max(1, maxX - minX + 1);
  const spanZ = Math.max(1, maxZ - minZ + 1);
  const stride = Math.max(1, Math.ceil(Math.max(spanX, spanZ) / 36));

  let minGroundY = 1e9;
  let maxGroundY = -1e9;
  const rows: string[] = [];

  const xs: number[] = [];
  for (let x = minX; x <= maxX; x += stride) xs.push(x);
  rows.push(`x=     ${xs.map((x) => String(x - off.x).padStart(4, " ")).join(" ")}`);

  for (let z = minZ; z <= maxZ; z += stride) {
    const cells: string[] = [];
    for (const x of xs) {
      let groundY: number | null = null;
      let hasWater = false;
      let hasLava = false;
      let hasTrunk = false;
      for (let y = maxY; y >= minY; y--) {
        const idx = voxelIndex(x, y, z, size);
        if (presence[idx] !== VoxelPresence.BLOCK) continue;
        const bid = palette[paletteIndices[idx]!]!.blockId;
        if (bid === "minecraft:air" || bid === "minecraft:cave_air" || bid === "minecraft:void_air") continue;
        if (bid === "minecraft:water") { hasWater = true; continue; }
        if (bid === "minecraft:lava") { hasLava = true; continue; }
        if (
          skipFoliage &&
          (bid.endsWith("_leaves") ||
            bid === "minecraft:short_grass" ||
            bid === "minecraft:tall_grass" ||
            bid === "minecraft:grass" ||
            bid === "minecraft:seagrass" ||
            bid === "minecraft:tall_seagrass" ||
            bid.includes("fern") ||
            bid.endsWith("vine") ||
            bid.endsWith("flower") ||
            bid === "minecraft:dandelion" ||
            bid === "minecraft:poppy")
        ) {
          continue;
        }
        if (bid.endsWith("_log") && !isHeightmapNaturalGround(bid, normalizedDim)) {
          hasTrunk = true;
          if (skipManmade) continue;
        }
        if (skipManmade && !isHeightmapNaturalGround(bid, normalizedDim)) {
          continue;
        }
        groundY = y - off.y;
        break;
      }
      if (groundY !== null) {
        if (groundY < minGroundY) minGroundY = groundY;
        if (groundY > maxGroundY) maxGroundY = groundY;
        const suffix = hasLava ? "L" : hasWater ? "w" : hasTrunk ? "t" : " ";
        cells.push(`${String(groundY).padStart(3, " ")}${suffix}`);
      } else {
        cells.push(hasLava ? "  LL" : hasWater ? "  WW" : "   .");
      }
    }
    rows.push(`z=${String(z - off.z).padStart(3, " ")} |${cells.join(" ")}`);
  }

  return {
    xRange: [minX - off.x, maxX - off.x],
    zRange: [minZ - off.z, maxZ - off.z],
    stride,
    minGroundY: minGroundY <= maxGroundY ? minGroundY : null,
    maxGroundY: minGroundY <= maxGroundY ? maxGroundY : null,
    ...(normalizedDim ? { dimensionId: normalizedDim } : {}),
    legendNote: "Cell format: <groundY>[w=water above | L=lava above | t=tree trunk above | .=no natural ground]",
    gridText: rows.join("\n"),
  };
}

export interface QueryDarkSpotsResult {
  readonly totalInBuild: number;
  readonly totalMatched: number;
  readonly enclosedMatched: number;
  readonly nightOnlyMatched: number;
  readonly truncated: boolean;
  readonly coords: readonly (readonly [number, number, number])[];
  readonly dimensionId?: DimensionId;
  readonly hasSkyLight?: boolean;
  readonly skyLightNote?: string;
}

/**
 * Spatial dark-spot query filter (`bbox` / `minY` / `maxY` / `kind`), returning compact `[x,y,z]` floor coords
 * in base-anchored coordinates. Dimension/skylight-aware (Codex C5): when `hasSkyLight === false`
 * (e.g. `minecraft:the_nether` or `minecraft:the_end`), NEVER reports bogus `"night_only"` dark spots!
 */
export function queryDarkSpots(
  darkSpots: SpawnableDarkSpotSet,
  opts: {
    readonly bbox?: Bounds3;
    readonly minY?: number;
    readonly maxY?: number;
    readonly kind?: "enclosed" | "night_only" | "all";
    readonly baseOffset?: Vec3;
    readonly limit?: number;
    readonly dimensionId?: DimensionId | string;
    readonly hasSkyLight?: boolean;
  } = {},
): QueryDarkSpotsResult {
  const off = opts.baseOffset ?? { x: 0, y: 0, z: 0 };
  const kind = opts.kind ?? "all";
  const limit = Math.max(1, Math.min(256, opts.limit ?? 128));
  let normalizedDim: DimensionId | undefined;
  if (opts.dimensionId) {
    try {
      normalizedDim = normalizeDimensionId(opts.dimensionId);
    } catch {
      normalizedDim = undefined;
    }
  }
  const effectiveHasSkyLight = dimensionHasSkyLight(normalizedDim, opts.hasSkyLight);
  const coords: Array<[number, number, number]> = [];
  let totalMatched = 0;
  let enclosedMatched = 0;
  let nightOnlyMatched = 0;

  for (let i = 0; i < darkSpots.count; i++) {
    const bx = darkSpots.coords[i * 3]! - off.x;
    const by = darkSpots.coords[i * 3 + 1]! - off.y;
    const bz = darkSpots.coords[i * 3 + 2]! - off.z;
    // Nether/End (or hasSkyLight=false) has NO sky light: never classify dark spots as night_only!
    const isSky = effectiveHasSkyLight && darkSpots.skyExposed[i]! === 1;
    if (kind === "enclosed" && isSky) continue;
    if (kind === "night_only" && !isSky) continue;
    if (opts.minY !== undefined && by < opts.minY) continue;
    if (opts.maxY !== undefined && by > opts.maxY) continue;
    if (opts.bbox) {
      if (
        bx < opts.bbox.min.x || bx > opts.bbox.max.x ||
        by < opts.bbox.min.y || by > opts.bbox.max.y ||
        bz < opts.bbox.min.z || bz > opts.bbox.max.z
      ) {
        continue;
      }
    }
    totalMatched++;
    if (isSky) nightOnlyMatched++;
    else enclosedMatched++;
    if (coords.length < limit) coords.push([bx, by, bz]);
  }

  return {
    totalInBuild: darkSpots.count,
    totalMatched,
    enclosedMatched,
    nightOnlyMatched,
    truncated: totalMatched > coords.length,
    coords,
    ...(normalizedDim ? { dimensionId: normalizedDim } : {}),
    ...(opts.dimensionId !== undefined || opts.hasSkyLight !== undefined ? { hasSkyLight: effectiveHasSkyLight } : {}),
    ...(!effectiveHasSkyLight
      ? {
          skyLightNote:
            "Skylight disabled for this dimension/context (hasSkyLight=false): night_only dark spots are suppressed (0) and all dark spots are counted as block-light enclosed spots.",
        }
      : {}),
  };
}
