import {
  coordsFromIndex,
  PermissionCode,
  voxelIndex,
  VoxelPresence,
  type Bounds3,
  type CanonicalVoxelIR,
  type DesensitizedBlockEntityMeta,
  type DesensitizedEntityMeta,
  type HorizontalDir,
  type Vec3,
} from "@renoblock/contracts";
import type { LockComputationResult } from "./locks.js";
import { computeNaturalMasks } from "./skeleton.js";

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
  if (blockId.endsWith("_ore")) return false;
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
  readonly maxSpan?: number; // hard-capped <= 48 to protect agent context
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
  const maxSpan = Math.min(48, Math.max(8, opts.maxSpan ?? 48));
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
