import {
  coordsFromIndex,
  voxelIndex,
  VoxelPresence,
  type Bounds3,
  type CanonicalVoxelIR,
  type DesensitizedBlockEntityMeta,
  type DesensitizedEntityMeta,
  type Vec3,
} from "@renoblock/contracts";

export interface ProbeRegionResult {
  readonly bounds: Bounds3;
  readonly totalVoxels: number;
  readonly solidCount: number;
  readonly topBlocks: readonly { readonly blockId: string; readonly count: number }[];
  readonly yLayerNonAir: Readonly<Record<string, number>>;
  readonly doorCoords: readonly Vec3[];
  readonly stairYRange: readonly [number, number] | null;
  readonly redstoneCount: number;
  readonly containers: readonly DesensitizedBlockEntityMeta[];
  readonly entities: readonly DesensitizedEntityMeta[];
}

export type NetworkKind = "auto" | "rail" | "redstone" | "waterway" | "stair_shaft";

export interface TraceNetworkResult {
  readonly kind: Exclude<NetworkKind, "auto">;
  readonly nodeCount: number;
  readonly capped: boolean;
  readonly bounds: Bounds3;
  readonly endpoints: readonly Vec3[];
  readonly waypoints: readonly Vec3[];
}

function isRedstoneBlock(blockId: string): boolean {
  return (
    blockId.includes("redstone") || blockId === "minecraft:repeater" || blockId === "minecraft:comparator" ||
    blockId === "minecraft:observer" || blockId.includes("piston") || blockId === "minecraft:hopper" ||
    blockId === "minecraft:lever" || blockId.endsWith("_button") || blockId.endsWith("_pressure_plate") ||
    blockId === "minecraft:target" || blockId.includes("copper_bulb") || blockId.includes("sculk_sensor")
  );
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
  const topBlocks = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([blockId, count]) => ({ blockId, count }));

  return {
    bounds: { min: { x: minX, y: minY, z: minZ }, max: { x: maxX, y: maxY, z: maxZ } },
    totalVoxels: Math.max(0, (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1)),
    solidCount,
    topBlocks,
    yLayerNonAir,
    doorCoords,
    stairYRange: stairMinY <= stairMaxY ? [stairMinY, stairMaxY] : null,
    redstoneCount,
    containers,
    entities,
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

export function traceNetwork(
  ir: CanonicalVoxelIR,
  startPos: Vec3,
  kind: NetworkKind = "auto",
  maxNodes = 512,
): TraceNetworkResult {
  const startIdx = voxelIndex(startPos.x, startPos.y, startPos.z, ir.size);
  const startSpec = ir.presence[startIdx] === VoxelPresence.BLOCK ? ir.palette[ir.paletteIndices[startIdx]!]! : null;

  let resolved: Exclude<NetworkKind, "auto">;
  if (kind !== "auto") {
    resolved = kind;
  } else if (startSpec && matchesKind(startSpec.blockId, "rail")) {
    resolved = "rail";
  } else if (startSpec && matchesKind(startSpec.blockId, "redstone")) {
    resolved = "redstone";
  } else if (startSpec && matchesKind(startSpec.blockId, "waterway")) {
    resolved = "waterway";
  } else {
    resolved = "stair_shaft";
  }

  const visited = new Set<number>();
  const queue: number[] = [];
  const adjCount = new Map<number, number>();
  const nodes: number[] = [];
  let capped = false;

  if (startSpec && matchesKind(startSpec.blockId, resolved)) {
    visited.add(startIdx);
    queue.push(startIdx);
  }

  const use26 = resolved === "rail" || resolved === "stair_shaft" || resolved === "redstone";
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (nodes.length >= maxNodes) { capped = true; break; }
    nodes.push(cur);
    const { x, y, z } = coordsFromIndex(cur, ir.size);
    let deg = 0;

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
          deg++;
          if (!visited.has(ni)) {
            visited.add(ni);
            queue.push(ni);
          }
        }
      }
    }
    adjCount.set(cur, deg);
  }

  let minX = startPos.x, minY = startPos.y, minZ = startPos.z;
  let maxX = startPos.x, maxY = startPos.y, maxZ = startPos.z;
  const endpoints: Vec3[] = [];
  const waypoints: Vec3[] = [];

  for (let i = 0; i < nodes.length; i++) {
    const p = coordsFromIndex(nodes[i]!, ir.size);
    if (p.x < minX) minX = p.x; if (p.y < minY) minY = p.y; if (p.z < minZ) minZ = p.z;
    if (p.x > maxX) maxX = p.x; if (p.y > maxY) maxY = p.y; if (p.z > maxZ) maxZ = p.z;
    if ((adjCount.get(nodes[i]!) ?? 0) <= 1 && endpoints.length < 8) endpoints.push(p);
    if (i % Math.max(1, Math.floor(nodes.length / 8)) === 0 && waypoints.length < 8) waypoints.push(p);
  }

  return {
    kind: resolved,
    nodeCount: nodes.length,
    capped,
    bounds: { min: { x: minX, y: minY, z: minZ }, max: { x: maxX, y: maxY, z: maxZ } },
    endpoints,
    waypoints,
  };
}
