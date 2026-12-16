import {
  coordsFromIndex,
  posKey,
  voxelIndex,
  VoxelPresence,
  type Bounds3,
  type CanonicalVoxelIR,
  type CardinalDir,
  type FacadePatch,
  type FacadeProminence,
  type HorizontalDir,
  type NeutralCluster,
  type TopologyEdge,
  type TopologySkeletonJSON,
  type UndergroundVoid,
  type Vec3,
} from "@renoblock/contracts";
import { getBlockPhysics, loadMc12111Snapshot, type McVersionSnapshot } from "@renoblock/io";

const NATURAL_TERRAIN = new Set([
  "minecraft:grass_block", "minecraft:dirt", "minecraft:coarse_dirt", "minecraft:rooted_dirt",
  "minecraft:podzol", "minecraft:mycelium", "minecraft:mud", "minecraft:stone", "minecraft:deepslate",
  "minecraft:granite", "minecraft:diorite", "minecraft:andesite", "minecraft:tuff", "minecraft:calcite",
  "minecraft:gravel", "minecraft:sand", "minecraft:red_sand", "minecraft:sandstone", "minecraft:clay",
  "minecraft:snow", "minecraft:snow_block", "minecraft:ice", "minecraft:water", "minecraft:lava",
  "minecraft:bedrock", "minecraft:moss_block", "minecraft:moss_carpet", "minecraft:dripstone_block",
  "minecraft:pointed_dripstone", "minecraft:netherrack", "minecraft:soul_sand", "minecraft:soul_soil",
]);

const GROUND_DEBRIDGE = new Set([
  "minecraft:dirt_path", "minecraft:farmland", "minecraft:torch", "minecraft:soul_torch",
  "minecraft:short_grass", "minecraft:tall_grass", "minecraft:fern", "minecraft:large_fern",
  "minecraft:vine", "minecraft:sugar_cane", "minecraft:dead_bush", "minecraft:seagrass",
  "minecraft:tall_seagrass", "minecraft:kelp", "minecraft:kelp_plant", "minecraft:sweet_berry_bush",
  "minecraft:dandelion", "minecraft:poppy", "minecraft:blue_orchid", "minecraft:allium",
  "minecraft:azure_bluet", "minecraft:red_tulip", "minecraft:orange_tulip", "minecraft:white_tulip",
  "minecraft:pink_tulip", "minecraft:oxeye_daisy", "minecraft:cornflower", "minecraft:lily_of_the_valley",
  "minecraft:sunflower", "minecraft:lilac", "minecraft:rose_bush", "minecraft:peony",
  "minecraft:brown_mushroom", "minecraft:red_mushroom", "minecraft:lily_pad", "minecraft:pink_petals",
  "minecraft:leaf_litter", "minecraft:wildflowers", "minecraft:bush", "minecraft:firefly_bush",
]);

function isNaturalTerrainOrOre(blockId: string): boolean {
  if (NATURAL_TERRAIN.has(blockId)) return true;
  if (blockId.endsWith("_ore") || blockId.startsWith("minecraft:raw_")) return true;
  return false;
}

function isNaturalLeaf(blockId: string, props: Readonly<Record<string, string>>): boolean {
  return blockId.endsWith("_leaves") && props.persistent !== "true";
}

function isFloraOrPath(blockId: string): boolean {
  return GROUND_DEBRIDGE.has(blockId) || blockId.endsWith("_sapling") || blockId.endsWith("_flower");
}

function isDoor(blockId: string): boolean { return blockId.endsWith("_door"); }
function isStairs(blockId: string): boolean { return blockId.endsWith("_stairs"); }
function isRail(blockId: string): boolean { return blockId.endsWith("rail"); }
function isFunctionalBlock(blockId: string): boolean {
  return (
    blockId.endsWith("chest") || blockId.endsWith("shulker_box") || blockId.endsWith("_bed") ||
    blockId.endsWith("furnace") || blockId === "minecraft:smoker" || blockId === "minecraft:barrel" ||
    blockId === "minecraft:enchanting_table" || blockId === "minecraft:crafting_table" ||
    blockId === "minecraft:anvil" || blockId === "minecraft:chipped_anvil" || blockId === "minecraft:damaged_anvil" ||
    blockId === "minecraft:brewing_stand" || blockId === "minecraft:lectern" || blockId === "minecraft:hopper" ||
    blockId === "minecraft:dispenser" || blockId === "minecraft:dropper" || blockId === "minecraft:crafter" ||
    blockId === "minecraft:observer" || blockId === "minecraft:repeater" || blockId === "minecraft:comparator" ||
    blockId === "minecraft:redstone_wire" || blockId.endsWith("_sign") || blockId.endsWith("_wall_sign")
  );
}

function isCorridorGuideBlock(blockId: string): boolean {
  return (
    isStairs(blockId) || isDoor(blockId) || isRail(blockId) || isFunctionalBlock(blockId) ||
    blockId === "minecraft:ladder" || blockId.includes("torch") || blockId.includes("lantern") ||
    blockId.endsWith("_planks") || blockId.endsWith("_fence") || blockId.endsWith("_slab") ||
    blockId === "minecraft:cobblestone" || blockId.includes("brick")
  );
}

function updateBounds(b: { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number }, x: number, y: number, z: number): void {
  if (x < b.minX) b.minX = x;
  if (y < b.minY) b.minY = y;
  if (z < b.minZ) b.minZ = z;
  if (x > b.maxX) b.maxX = x;
  if (y > b.maxY) b.maxY = y;
  if (z > b.maxZ) b.maxZ = z;
}

function toBounds(b: { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number }): Bounds3 {
  return { min: { x: b.minX, y: b.minY, z: b.minZ }, max: { x: b.maxX, y: b.maxY, z: b.maxZ } };
}

const DIRS6: readonly [number, number, number][] = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
];

const HORIZ_DIRS: readonly { dir: HorizontalDir; dx: number; dz: number }[] = [
  { dir: "north", dx: 0, dz: -1 },
  { dir: "south", dx: 0, dz: 1 },
  { dir: "east", dx: 1, dz: 0 },
  { dir: "west", dx: -1, dz: 0 },
];

/**
 * Extracts a 100% deterministic, zero-hallucination hard-fact folded skeleton JSON:
 * - Strips natural terrain, `leaves[persistent=false]`, attached tree trunks, and ground path bridges
 * - 6-adjacency neutral architectural clustering (`clusters[]` + unfrozen `smallClusters[]`)
 * - 4-block artificial-corridor-bounded underground air BFS (`undergroundVoids[]`)
 * - Orthogonal `FacadePatch[]` with `innerClearanceMin`, `prominence`, and `blockedOutwardFaces`
 * - Automatic vertical tiers, stairwell/mine vertical links, and desensitized BE/entity summaries
 */
export function extractHardFactSkeleton(
  ir: CanonicalVoxelIR,
  snapshot: McVersionSnapshot = loadMc12111Snapshot(),
): TopologySkeletonJSON {
  const { size, presence, palette, paletteIndices } = ir;
  const vol = size.x * size.y * size.z;

  // Step A: Compute per-column terrain surface DTM(x,z) (highest natural terrain block)
  const dtm = new Int16Array(size.x * size.z).fill(-1);
  const isNatLeafMask = new Uint8Array(vol);
  const isTerrainMask = new Uint8Array(vol);

  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    const spec = palette[paletteIndices[i]!]!;
    if (isNaturalLeaf(spec.blockId, spec.properties)) {
      isNatLeafMask[i] = 1;
    } else if (isNaturalTerrainOrOre(spec.blockId)) {
      isTerrainMask[i] = 1;
      const { x, y, z } = coordsFromIndex(i, size);
      const col = z * size.x + x;
      if (y > dtm[col]!) dtm[col] = y;
    }
  }

  // Step B: Identify natural tree trunks (vertical *_log columns touching natural leaves & standing on terrain/log)
  const isNaturalTreeTrunk = new Uint8Array(vol);
  for (let z = 0; z < size.z; z++) {
    for (let x = 0; x < size.x; x++) {
      let y = 0;
      while (y < size.y) {
        const idx = voxelIndex(x, y, z, size);
        const spec = presence[idx] === VoxelPresence.BLOCK ? palette[paletteIndices[idx]!]! : null;
        if (!spec || !spec.blockId.endsWith("_log") || (spec.properties.axis && spec.properties.axis !== "y")) {
          y++;
          continue;
        }
        const yStart = y;
        while (y < size.y) {
          const i2 = voxelIndex(x, y, z, size);
          const s2 = presence[i2] === VoxelPresence.BLOCK ? palette[paletteIndices[i2]!]! : null;
          if (!s2 || !s2.blockId.endsWith("_log")) break;
          y++;
        }
        const yEnd = y - 1;
        // Check if base rests on dirt/grass/podzol/mud and top touches persistent=false leaves
        const belowTerrain = yStart > 0 && isTerrainMask[voxelIndex(x, yStart - 1, z, size)] === 1;
        let touchesNaturalLeaves = false;
        let touchesBuiltBlock = false;
        for (let ty = yStart; ty <= Math.min(size.y - 1, yEnd + 2); ty++) {
          for (let dz = -1; dz <= 1; dz++) {
            for (let dx = -1; dx <= 1; dx++) {
              const nx = x + dx, nz = z + dz;
              if (nx < 0 || nz < 0 || nx >= size.x || nz >= size.z) continue;
              const ni = voxelIndex(nx, ty, nz, size);
              if (isNatLeafMask[ni] === 1) touchesNaturalLeaves = true;
              else if (presence[ni] === VoxelPresence.BLOCK && isTerrainMask[ni] === 0) {
                const ns = palette[paletteIndices[ni]!]!;
                if (!ns.blockId.endsWith("_log") && !isFloraOrPath(ns.blockId)) touchesBuiltBlock = true;
              }
            }
          }
        }
        if (belowTerrain && touchesNaturalLeaves && !touchesBuiltBlock) {
          for (let ty = yStart; ty <= yEnd; ty++) isNaturalTreeTrunk[voxelIndex(x, ty, z, size)] = 1;
        }
      }
    }
  }

  // Step C: Build architectural mask (excluding natural terrain, natural leaves, natural tree trunks, flora/paths)
  const isArchMask = new Uint8Array(vol);
  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    if (isTerrainMask[i] || isNatLeafMask[i] || isNaturalTreeTrunk[i]) continue;
    const spec = palette[paletteIndices[i]!]!;
    if (isFloraOrPath(spec.blockId)) continue;
    isArchMask[i] = 1;
  }

  // Step D: 6-adjacency neutral flood-fill clustering
  const clusterOfVoxel = new Int32Array(vol).fill(-1);
  interface RawCluster {
    voxels: number[];
    bounds: { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number };
    blockCounts: Map<string, number>;
    doorCount: number;
    containerCount: number;
    entityCount: number;
    hasSignificantFunctional: boolean;
  }
  const rawClusters: RawCluster[] = [];
  const queue = new Int32Array(vol);

  const beByPos = new Map<string, number>();
  for (const be of ir.sidecar.blockEntities) {
    const k = posKey(be.pos.x, be.pos.y, be.pos.z);
    beByPos.set(k, (beByPos.get(k) ?? 0) + 1);
  }
  const entByBlockPos = new Map<string, number>();
  for (const e of ir.sidecar.entities) {
    const ap = e.meta.anchor.pos;
    const k = posKey(ap.x, ap.y, ap.z);
    entByBlockPos.set(k, (entByBlockPos.get(k) ?? 0) + 1);
  }

  for (let i = 0; i < vol; i++) {
    if (isArchMask[i] !== 1 || clusterOfVoxel[i] !== -1) continue;
    const cid = rawClusters.length;
    const b = { minX: 1e9, minY: 1e9, minZ: 1e9, maxX: -1e9, maxY: -1e9, maxZ: -1e9 };
    const blockCounts = new Map<string, number>();
    const voxels: number[] = [];
    let doorCount = 0;
    let containerCount = 0;
    let entityCount = 0;
    let hasSignificantFunctional = false;

    let qh = 0, qt = 0;
    queue[qt++] = i;
    clusterOfVoxel[i] = cid;

    while (qh < qt) {
      const cur = queue[qh++]!;
      voxels.push(cur);
      const { x, y, z } = coordsFromIndex(cur, size);
      updateBounds(b, x, y, z);
      const spec = palette[paletteIndices[cur]!]!;
      blockCounts.set(spec.blockId, (blockCounts.get(spec.blockId) ?? 0) + 1);
      if (isDoor(spec.blockId) && spec.properties.half !== "upper") {
        doorCount++;
        hasSignificantFunctional = true;
      }
      if (isRail(spec.blockId) || spec.blockId.endsWith("_bed") || spec.blockId.endsWith("chest")) {
        hasSignificantFunctional = true;
      }
      const pk = posKey(x, y, z);
      const beC = beByPos.get(pk) ?? 0;
      if (beC > 0) containerCount += beC;
      const entC = entByBlockPos.get(pk) ?? 0;
      if (entC > 0) entityCount += entC;

      for (const [dx, dy, dz] of DIRS6) {
        const nx = x + dx, ny = y + dy, nz = z + dz;
        if (nx < 0 || ny < 0 || nz < 0 || nx >= size.x || ny >= size.y || nz >= size.z) continue;
        const ni = voxelIndex(nx, ny, nz, size);
        if (isArchMask[ni] === 1 && clusterOfVoxel[ni] === -1) {
          clusterOfVoxel[ni] = cid;
          queue[qt++] = ni;
        }
      }
      // Stair-to-stair diagonal step connectivity (links unbacked mine stairs & stair roofs without gluing trees/yards)
      if (isStairs(spec.blockId)) {
        for (const dy of [-1, 1]) {
          for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
            const nx = x + dx, ny = y + dy, nz = z + dz;
            if (nx < 0 || ny < 0 || nz < 0 || nx >= size.x || ny >= size.y || nz >= size.z) continue;
            const ni = voxelIndex(nx, ny, nz, size);
            if (isArchMask[ni] === 1 && clusterOfVoxel[ni] === -1) {
              const ns = palette[paletteIndices[ni]!]!;
              if (isStairs(ns.blockId)) {
                clusterOfVoxel[ni] = cid;
                queue[qt++] = ni;
              }
            }
          }
        }
      }
    }

    rawClusters.push({ voxels, bounds: b, blockCounts, doorCount, containerCount, entityCount, hasSignificantFunctional });
  }

  // Sort deterministically by size desc then min coordinates; split into major clusters vs unfrozen smallClusters
  const sortedRaw = [...rawClusters].sort((a, b) =>
    b.voxels.length - a.voxels.length ||
    a.bounds.minX - b.bounds.minX ||
    a.bounds.minY - b.bounds.minY ||
    a.bounds.minZ - b.bounds.minZ,
  );

  const clusters: NeutralCluster[] = [];
  const smallClusters: NeutralCluster[] = [];
  const rawIdxToClusterId = new Map<RawCluster, string>();

  for (const rc of sortedRaw) {
    // Ignore 1-2 voxel isolated stray specks (e.g. lone underground wall_torch) unless they hold BEs/entities/doors
    if (rc.voxels.length <= 2 && !rc.hasSignificantFunctional && rc.containerCount === 0 && rc.entityCount === 0) {
      continue;
    }
    const isSmall = rc.voxels.length < 35 && !rc.hasSignificantFunctional && rc.containerCount === 0 && rc.entityCount === 0;
    const clusterId = isSmall ? `s${smallClusters.length + 1}` : `c${clusters.length + 1}`;
    rawIdxToClusterId.set(rc, clusterId);
    const topBlocks = [...rc.blockCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 5)
      .map(([blockId, count]) => ({ blockId, count }));

    const item: NeutralCluster = {
      clusterId,
      bounds: toBounds(rc.bounds),
      voxelCount: rc.voxels.length,
      topBlocks,
      doorCount: rc.doorCount,
      containerCount: rc.containerCount,
      entityCount: rc.entityCount,
      isSmallAmbiguous: isSmall,
    };
    if (isSmall) {
      if (smallClusters.length < 20) smallClusters.push(item);
    } else {
      clusters.push(item);
    }
  }

  // Remap clusterOfVoxel from raw index -> major cluster index (0..clusters.length-1) or -1
  const rawToFinalId = new Map<number, string>();
  rawClusters.forEach((rc, oldIdx) => {
    const fid = rawIdxToClusterId.get(rc);
    if (fid) rawToFinalId.set(oldIdx, fid);
  });

  // Step E: 4-block artificial-corridor-bounded underground air BFS (`undergroundVoids[]`)
  const nearCorridorGuide = new Uint8Array(vol);
  const undergroundSeeds: number[] = [];
  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    const spec = palette[paletteIndices[i]!]!;
    if (!isCorridorGuideBlock(spec.blockId)) continue;
    const { x, y, z } = coordsFromIndex(i, size);
    const colDtm = dtm[z * size.x + x]!;
    if (colDtm >= 0 && y <= colDtm - 2) {
      // Mark radius-3 corridor envelope around underground artificial guide blocks
      for (let dy = -2; dy <= 3; dy++) {
        for (let dz = -3; dz <= 3; dz++) {
          for (let dx = -3; dx <= 3; dx++) {
            const nx = x + dx, ny = y + dy, nz = z + dz;
            if (nx < 0 || ny < 0 || nz < 0 || nx >= size.x || ny >= size.y || nz >= size.z) continue;
            if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) <= 4) {
              nearCorridorGuide[voxelIndex(nx, ny, nz, size)] = 1;
            }
          }
        }
      }
      // Seed adjacent underground air
      for (const [dx, dy, dz] of DIRS6) {
        const nx = x + dx, ny = y + dy, nz = z + dz;
        if (nx < 0 || ny < 0 || nz < 0 || nx >= size.x || ny >= size.y || nz >= size.z) continue;
        const ni = voxelIndex(nx, ny, nz, size);
        if (presence[ni] === VoxelPresence.AIR) undergroundSeeds.push(ni);
      }
    }
  }

  const visitedAir = new Uint8Array(vol);
  const undergroundVoids: UndergroundVoid[] = [];
  for (const seed of undergroundSeeds) {
    if (visitedAir[seed] === 1) continue;
    let qh = 0, qt = 0;
    queue[qt++] = seed;
    visitedAir[seed] = 1;
    const b = { minX: 1e9, minY: 1e9, minZ: 1e9, maxX: -1e9, maxY: -1e9, maxZ: -1e9 };
    const entries: Vec3[] = [];
    const linked = new Set<string>();
    let volumeAir = 0;
    let cappedAtNaturalCave = false;

    while (qh < qt) {
      const cur = queue[qh++]!;
      volumeAir++;
      const { x, y, z } = coordsFromIndex(cur, size);
      updateBounds(b, x, y, z);
      const colDtm = dtm[z * size.x + x]!;
      if (colDtm >= 0 && y >= colDtm - 1 && entries.length < 4) {
        entries.push({ x, y, z });
      }
      for (const [dx, dy, dz] of DIRS6) {
        const nx = x + dx, ny = y + dy, nz = z + dz;
        if (nx < 0 || ny < 0 || nz < 0 || nx >= size.x || ny >= size.y || nz >= size.z) continue;
        const ni = voxelIndex(nx, ny, nz, size);
        if (presence[ni] === VoxelPresence.BLOCK) {
          const cid = clusterOfVoxel[ni]!;
          if (cid !== -1) {
            const fid = rawToFinalId.get(cid);
            if (fid) linked.add(fid);
          }
          continue;
        }
        if (presence[ni] === VoxelPresence.AIR && visitedAir[ni] === 0) {
          if (nearCorridorGuide[ni] === 1) {
            visitedAir[ni] = 1;
            queue[qt++] = ni;
          } else {
            // Reached unguided natural cave air beyond 4-block artificial corridor envelope -> seal off!
            cappedAtNaturalCave = true;
          }
        }
      }
    }

    if (volumeAir >= 12 && linked.size > 0) {
      if (entries.length === 0) entries.push({ x: b.minX, y: b.maxY, z: b.minZ });
      undergroundVoids.push({
        voidId: `uv${undergroundVoids.length + 1}`,
        bounds: toBounds(b),
        entryAnchors: entries,
        volumeAir,
        cappedAtNaturalCave,
        linkedClusterIds: [...linked].sort(),
      });
    }
  }
  undergroundVoids.sort((a, b) => b.volumeAir - a.volumeAir || b.bounds.max.y - a.bounds.max.y);
  const topUndergroundVoids: UndergroundVoid[] = undergroundVoids.slice(0, 8).map((uv, i) => ({
    ...uv,
    voidId: `uv${i + 1}`,
  }));

  // Step F: Active built bounds & vertical tiers (macro setback bands)
  const activeB = { minX: 1e9, minY: 1e9, minZ: 1e9, maxX: -1e9, maxY: -1e9, maxZ: -1e9 };
  for (const c of clusters) {
    updateBounds(activeB, c.bounds.min.x, c.bounds.min.y, c.bounds.min.z);
    updateBounds(activeB, c.bounds.max.x, c.bounds.max.y, c.bounds.max.z);
  }
  for (const uv of topUndergroundVoids) {
    updateBounds(activeB, uv.bounds.min.x, uv.bounds.min.y, uv.bounds.min.z);
    updateBounds(activeB, uv.bounds.max.x, uv.bounds.max.y, uv.bounds.max.z);
  }
  if (activeB.minX > activeB.maxX) {
    updateBounds(activeB, 0, 0, 0);
    updateBounds(activeB, size.x - 1, size.y - 1, size.z - 1);
  }

  const areaByY = new Int32Array(size.y);
  const footBoundsByY: Array<{ minX: number; maxX: number; minZ: number; maxZ: number } | null> = new Array(size.y).fill(null);
  for (let i = 0; i < vol; i++) {
    if (isArchMask[i] === 1) {
      const { x, y, z } = coordsFromIndex(i, size);
      areaByY[y] = (areaByY[y] ?? 0) + 1;
      const fb = footBoundsByY[y];
      if (!fb) footBoundsByY[y] = { minX: x, maxX: x, minZ: z, maxZ: z };
      else {
        if (x < fb.minX) fb.minX = x; if (x > fb.maxX) fb.maxX = x;
        if (z < fb.minZ) fb.minZ = z; if (z > fb.maxZ) fb.maxZ = z;
      }
    }
  }
  // Group consecutive Y slices by bounding footprint area (robust to periodic floor-slab spikes like B2's 23 floors!)
  const verticalTiers: Array<{ yMin: number; yMax: number; footprintArea: number }> = [];
  for (let y = activeB.minY; y <= activeB.maxY; y++) {
    const fb = footBoundsByY[y];
    if (!fb) continue;
    const bboxArea = (fb.maxX - fb.minX + 1) * (fb.maxZ - fb.minZ + 1);
    const prev = verticalTiers[verticalTiers.length - 1];
    if (prev && y === prev.yMax + 1 && Math.abs(bboxArea - prev.footprintArea) <= Math.max(25, prev.footprintArea * 0.2)) {
      prev.yMax = y;
      prev.footprintArea = Math.round((prev.footprintArea + bboxArea) / 2);
    } else {
      verticalTiers.push({ yMin: y, yMax: y, footprintArea: bboxArea });
    }
  }

  // Step G: Orthogonal FacadePatch[] for top major clusters (with innerClearanceMin, prominence, blockedOutwardFaces)
  const facades: FacadePatch[] = [];
  const topologyEdges: TopologyEdge[] = [];

  for (const c of clusters.slice(0, 12)) {
    const cMin = c.bounds.min;
    const cMax = c.bounds.max;
    const clusterRawIdx = rawClusters.findIndex((rc) => rawIdxToClusterId.get(rc) === c.clusterId);
    const doorDirs = new Set<HorizontalDir>();
    const faceCandidates: Array<{
      facing: HorizontalDir;
      bounds: Bounds3;
      innerClearanceMin: number;
      blockedOutward: boolean;
      attachedFunctionalCount: number;
      doorCoords: Vec3[];
      wallVoxels: number;
    }> = [];

    for (const { dir, dx, dz } of HORIZ_DIRS) {
      const fb = { minX: 1e9, minY: 1e9, minZ: 1e9, maxX: -1e9, maxY: -1e9, maxZ: -1e9 };
      let wallVoxels = 0;
      let innerClearanceMin = 2;
      let attachedFunctionalCount = 0;
      let blockedSamples = 0;
      const doorCoords: Vec3[] = [];
      const seenFunc = new Set<string>();

      for (let y = cMin.y; y <= cMax.y; y++) {
        for (let z = cMin.z; z <= cMax.z; z++) {
          for (let x = cMin.x; x <= cMax.x; x++) {
            const idx = voxelIndex(x, y, z, size);
            if (clusterOfVoxel[idx] !== clusterRawIdx) continue;
            // Exterior face condition: 1 block outward is NOT this cluster
            const ox = x + dx, oz = z + dz;
            const outInBounds = ox >= 0 && ox < size.x && oz >= 0 && oz < size.z;
            if (outInBounds && clusterOfVoxel[voxelIndex(ox, y, oz, size)] === clusterRawIdx) continue;

            const spec = palette[paletteIndices[idx]!]!;
            const phys = getBlockPhysics(snapshot, spec);
            if (!phys.occludes && !spec.blockId.includes("glass") && !isDoor(spec.blockId)) continue;

            wallVoxels++;
            updateBounds(fb, x, y, z);
            if (isDoor(spec.blockId) && spec.properties.half !== "upper") {
              doorCoords.push({ x, y, z });
              doorDirs.add(dir);
            }

            // Outward 1..2 block obstacle check (hillside / adjacent building)
            for (const step of [1, 2]) {
              const bx = x + dx * step, bz = z + dz * step;
              if (bx >= 0 && bx < size.x && bz >= 0 && bz < size.z) {
                const bi = voxelIndex(bx, y, bz, size);
                if (presence[bi] === VoxelPresence.BLOCK && clusterOfVoxel[bi] !== clusterRawIdx && isNatLeafMask[bi] === 0) {
                  blockedSamples++;
                  break;
                }
              }
            }

            // Inward 1..2 block clearance & functional attachment check
            for (const depth of [1, 2]) {
              const ix = x - dx * depth, iz = z - dz * depth;
              if (ix < 0 || ix >= size.x || iz < 0 || iz >= size.z) continue;
              const ii = voxelIndex(ix, y, iz, size);
              if (presence[ii] !== VoxelPresence.BLOCK) continue;
              const ispec = palette[paletteIndices[ii]!]!;
              if (isFunctionalBlock(ispec.blockId) || isStairs(ispec.blockId)) {
                const k = posKey(ix, y, iz);
                if (!seenFunc.has(k)) {
                  seenFunc.add(k);
                  attachedFunctionalCount++;
                }
                innerClearanceMin = Math.min(innerClearanceMin, depth - 1);
              }
            }
          }
        }
      }

      if (wallVoxels >= 6) {
        const blockedOutward = blockedSamples >= Math.max(3, wallVoxels * 0.25);
        faceCandidates.push({
          facing: dir,
          bounds: toBounds(fb),
          innerClearanceMin,
          blockedOutward,
          attachedFunctionalCount,
          doorCoords,
          wallVoxels,
        });
      }
    }

    const widestUnblocked = faceCandidates
      .filter((f) => !f.blockedOutward)
      .sort((a, b) => b.wallVoxels - a.wallVoxels)[0]?.facing;

    for (const fc of faceCandidates) {
      const prominence: FacadeProminence =
        fc.doorCoords.length > 0 || (doorDirs.size === 0 && fc.facing === widestUnblocked)
          ? "primary"
          : fc.blockedOutward
            ? "back"
            : "secondary";
      const blockedOutwardFaces: Partial<Record<CardinalDir, boolean>> = {};
      if (fc.blockedOutward) blockedOutwardFaces[fc.facing] = true;
      const fid = `${c.clusterId}_facade_${fc.facing}`;
      facades.push({
        id: fid,
        clusterId: c.clusterId,
        facing: fc.facing,
        bounds: fc.bounds,
        innerClearanceMin: fc.innerClearanceMin,
        prominence,
        blockedOutwardFaces,
        attachedFunctionalCount: fc.attachedFunctionalCount,
        doorCoords: fc.doorCoords,
      });
      if (fc.attachedFunctionalCount > 0 && fc.innerClearanceMin === 0) {
        topologyEdges.push({
          kind: "HOSTED_ON",
          fromId: fid,
          toId: c.clusterId,
          detail: `${fc.attachedFunctionalCount} functional/stair blocks directly behind ${fc.facing} facade (innerClearance=0)`,
        });
      }
    }

    // Check vertical stair/ladder shaft inside cluster
    let stairMinY = 1e9, stairMaxY = -1e9, stairCount = 0;
    const rc = rawClusters[clusterRawIdx]!;
    for (const vi of rc.voxels) {
      const s = palette[paletteIndices[vi]!]!;
      if (isStairs(s.blockId) || s.blockId === "minecraft:ladder") {
        const { y } = coordsFromIndex(vi, size);
        if (y < stairMinY) stairMinY = y;
        if (y > stairMaxY) stairMaxY = y;
        stairCount++;
      }
    }
    if (stairCount >= 6 && stairMaxY - stairMinY >= 4) {
      topologyEdges.push({
        kind: "VERTICAL_LINK",
        fromId: c.clusterId,
        toId: c.clusterId,
        detail: `${stairCount} stair/ladder voxels spanning Y=${stairMinY}..${stairMaxY}`,
      });
    }
  }

  for (const uv of topUndergroundVoids) {
    topologyEdges.push({
      kind: "VERTICAL_LINK",
      fromId: uv.voidId,
      toId: uv.linkedClusterIds[0] ?? "terrain",
      detail: `underground air volume=${uv.volumeAir} Y=${uv.bounds.min.y}..${uv.bounds.max.y} cappedCave=${uv.cappedAtNaturalCave}`,
    });
  }

  return {
    schemaVer: 1,
    dataVersion: ir.dataVersion,
    schematicBounds: { min: { x: 0, y: 0, z: 0 }, max: { x: size.x - 1, y: size.y - 1, z: size.z - 1 } },
    activeBuiltBounds: toBounds(activeB),
    size,
    verticalTiers,
    clusters,
    smallClusters,
    undergroundVoids: topUndergroundVoids,
    facades,
    containerSummaries: ir.sidecar.blockEntities.map((be) => be.meta),
    entitySummaries: ir.sidecar.entities.map((e) => e.meta),
    topologyEdges,
  };
}

/**
 * Formats a folded ~2-6 KB LLM-facing JSON view from a full TopologySkeletonJSON (SayPlan/IfcLLM style):
 * aggregates repeated block entities by (type, cluster) instead of dumping hundreds of individual rows,
 * while retaining exact bounds, clearances, door coordinates, and on-demand probe hints.
 */
export function formatCompactAgentSkeleton(skel: TopologySkeletonJSON): string {
  const shortB = (b: Bounds3) => `[${b.min.x}..${b.max.x},Y=${b.min.y}..${b.max.y},${b.min.z}..${b.max.z}]`;
  const beGroups = new Map<string, { id: string; count: number; nonEmpty: number; hasSignText: number; buckets: Record<string, number>; b: { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number } }>();
  for (const c of skel.containerSummaries) {
    const g = beGroups.get(c.id) ?? {
      id: c.id.replace(/^minecraft:/, ""),
      count: 0,
      nonEmpty: 0,
      hasSignText: 0,
      buckets: {},
      b: { minX: 1e9, minY: 1e9, minZ: 1e9, maxX: -1e9, maxY: -1e9, maxZ: -1e9 },
    };
    g.count++;
    if (c.isNonEmpty) g.nonEmpty++;
    if (c.hasSignText) g.hasSignText++;
    updateBounds(g.b, c.pos.x, c.pos.y, c.pos.z);
    if (c.itemCategoryBuckets) {
      for (const [k, v] of Object.entries(c.itemCategoryBuckets)) {
        if (v) g.buckets[k] = (g.buckets[k] ?? 0) + v;
      }
    }
    beGroups.set(c.id, g);
  }

  const compact = {
    schemaVer: skel.schemaVer,
    dataVersion: skel.dataVersion,
    size: `${skel.size.x}x${skel.size.y}x${skel.size.z}`,
    schematicBounds: shortB(skel.schematicBounds),
    activeBuiltBounds: shortB(skel.activeBuiltBounds),
    verticalTiers: skel.verticalTiers.slice(0, 12).map((t) => `Y${t.yMin}-${t.yMax}(area~${t.footprintArea})`),
    clusters: skel.clusters.map((c) => ({
      id: c.clusterId,
      vox: c.voxelCount,
      bbox: shortB(c.bounds),
      doors: c.doorCount,
      be: c.containerCount,
      ent: c.entityCount,
      top: c.topBlocks.slice(0, 4).map((x) => `${x.blockId.replace(/^minecraft:/, "")}:${x.count}`),
    })),
    smallClustersUnfrozen: skel.smallClusters.slice(0, 10).map((s) => ({
      id: s.clusterId,
      vox: s.voxelCount,
      bbox: shortB(s.bounds),
      top: s.topBlocks.slice(0, 2).map((x) => `${x.blockId.replace(/^minecraft:/, "")}:${x.count}`),
    })),
    undergroundVoids: skel.undergroundVoids.map((u) => ({
      id: u.voidId,
      air: u.volumeAir,
      bbox: shortB(u.bounds),
      cappedCave: u.cappedAtNaturalCave,
      linked: u.linkedClusterIds,
    })),
    facades: skel.facades.map((f) => ({
      id: f.id,
      prominence: f.prominence,
      bbox: shortB(f.bounds),
      innerClearanceMin: f.innerClearanceMin,
      attachedFunc: f.attachedFunctionalCount,
      ...(Object.keys(f.blockedOutwardFaces).length > 0 ? { blockedOutward: Object.keys(f.blockedOutwardFaces) } : {}),
      ...(f.doorCoords.length > 0 ? { doors: f.doorCoords.map((d) => `${d.x},${d.y},${d.z}`) } : {}),
    })),
    containerSummaryByType: [...beGroups.values()].map((g) => ({
      type: g.id,
      count: g.count,
      nonEmpty: g.nonEmpty,
      ...(g.hasSignText > 0 ? { hasSignText: g.hasSignText } : {}),
      ...(Object.keys(g.buckets).length > 0 ? { itemBuckets: g.buckets } : {}),
      bbox: shortB(toBounds(g.b)),
    })),
    entityCount: skel.entitySummaries.length,
    topologyEdges: skel.topologyEdges.slice(0, 20).map((e) => `[${e.kind}] ${e.fromId}->${e.toId}: ${e.detail}`),
    probeHint: "Use probeRegion(bbox) or traceNetwork(pos) to drill into any cluster or underground shaft on demand.",
  };
  return JSON.stringify(compact, null, 2);
}
