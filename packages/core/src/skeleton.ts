import {
  coordsFromIndex,
  normalizeDimensionId,
  posKey,
  voxelIndex,
  VoxelPresence,
  type BoundaryContextSummary,
  type Bounds3,
  type CanonicalVoxelIR,
  type CardinalDir,
  type DimensionId,
  type FacadePatch,
  type FacadeProminence,
  type HabitableStory,
  type HorizontalDir,
  type NeutralCluster,
  type StyleDnaSummary,
  type TopologyEdge,
  type TopologySkeletonJSON,
  type UndergroundVoid,
  type Vec3,
} from "@renoblock/contracts";
import {
  getBlockPhysics,
  loadVersionSnapshotOrFallbackReadOnly,
  type McVersionSnapshot,
} from "@renoblock/io";
import { getBlockOklabWithPack, type PackOklabLookup } from "./palette-families.js";
import { isPost114BlockId } from "./audit.js";

const OVERWORLD_NATURAL_TERRAIN = new Set([
  "minecraft:grass_block", "minecraft:dirt", "minecraft:coarse_dirt", "minecraft:rooted_dirt",
  "minecraft:podzol", "minecraft:mycelium", "minecraft:mud", "minecraft:stone", "minecraft:deepslate",
  "minecraft:granite", "minecraft:diorite", "minecraft:andesite", "minecraft:tuff", "minecraft:calcite",
  "minecraft:gravel", "minecraft:sand", "minecraft:red_sand", "minecraft:sandstone", "minecraft:red_sandstone",
  "minecraft:clay", "minecraft:snow", "minecraft:snow_block", "minecraft:ice", "minecraft:packed_ice",
  "minecraft:blue_ice", "minecraft:water", "minecraft:lava", "minecraft:bedrock",
  "minecraft:moss_block", "minecraft:moss_carpet", "minecraft:dripstone_block", "minecraft:pointed_dripstone",
]);

const NETHER_NATURAL_TERRAIN = new Set([
  "minecraft:netherrack", "minecraft:basalt", "minecraft:smooth_basalt", "minecraft:blackstone",
  "minecraft:soul_sand", "minecraft:soul_soil", "minecraft:crimson_nylium", "minecraft:warped_nylium",
  "minecraft:magma_block", "minecraft:gravel", "minecraft:lava", "minecraft:bedrock",
]);

const END_NATURAL_TERRAIN = new Set([
  "minecraft:end_stone", "minecraft:bedrock",
]);

const DEFAULT_NATURAL_TERRAIN = new Set([
  ...OVERWORLD_NATURAL_TERRAIN,
  "minecraft:netherrack", "minecraft:basalt", "minecraft:smooth_basalt",
  "minecraft:soul_sand", "minecraft:soul_soil", "minecraft:end_stone",
]);

/** Masonry-capable blocks that can be either natural terrain OR artificial walls/roofs/pillars (Codex C2). */
const ARCHITECTURAL_RESCUE_CANDIDATE_TERRAIN = new Set([
  "minecraft:stone", "minecraft:deepslate", "minecraft:granite", "minecraft:diorite", "minecraft:andesite",
  "minecraft:tuff", "minecraft:calcite", "minecraft:sandstone", "minecraft:red_sandstone",
  "minecraft:basalt", "minecraft:smooth_basalt", "minecraft:blackstone", "minecraft:end_stone",
  "minecraft:netherrack", "minecraft:clay", "minecraft:mud", "minecraft:dirt", "minecraft:snow_block",
]);

const UNSAFE_FLOOR_RESCUE_TERRAIN = new Set([
  "minecraft:grass_block", "minecraft:podzol", "minecraft:mycelium",
  "minecraft:water", "minecraft:lava", "minecraft:bedrock",
]);

function safeNormalizeDim(dimensionId?: DimensionId | string): DimensionId | undefined {
  if (!dimensionId) return undefined;
  try {
    return normalizeDimensionId(dimensionId);
  } catch {
    return undefined;
  }
}

/**
 * Shared dimension-aware natural terrain block registry (Codex C5).
 * Unifies `skeleton.ts` and `probes.ts` (`computeNaturalHeightmap`) so `calcite`,
 * Nether (`netherrack`/`basalt`/`soul_sand`), and End (`end_stone`) never disagree.
 */
export function getNaturalTerrainBlockIds(dimensionId?: DimensionId | string): ReadonlySet<string> {
  const norm = safeNormalizeDim(dimensionId);
  if (norm === "minecraft:the_nether") return NETHER_NATURAL_TERRAIN;
  if (norm === "minecraft:the_end") return END_NATURAL_TERRAIN;
  if (norm === "minecraft:overworld") return OVERWORLD_NATURAL_TERRAIN;
  return DEFAULT_NATURAL_TERRAIN;
}

export function isNaturalTerrainBlock(blockId: string, dimensionId?: DimensionId | string): boolean {
  if (getNaturalTerrainBlockIds(dimensionId).has(blockId)) return true;
  if (blockId.endsWith("_ore") || blockId.startsWith("minecraft:raw_")) return true;
  return false;
}

/**
 * Resolves whether a dimension has genuine skylight (`false` for Nether & End unless explicitly overridden).
 */
export function dimensionHasSkyLight(
  dimensionId?: DimensionId | string,
  explicitHasSkyLight?: boolean,
): boolean {
  if (explicitHasSkyLight !== undefined) return explicitHasSkyLight;
  const norm = safeNormalizeDim(dimensionId);
  if (norm === "minecraft:the_nether" || norm === "minecraft:the_end") return false;
  return true;
}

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

function isNaturalTerrainOrOre(blockId: string, dimensionId?: DimensionId | string): boolean {
  return isNaturalTerrainBlock(blockId, dimensionId);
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

function isPassableCavityBlock(blockId: string): boolean {
  return (
    blockId === "minecraft:air" || blockId === "minecraft:cave_air" || blockId === "minecraft:void_air" ||
    blockId === "minecraft:torch" || blockId === "minecraft:wall_torch" ||
    blockId === "minecraft:soul_torch" || blockId === "minecraft:soul_wall_torch" ||
    blockId === "minecraft:redstone_torch" || blockId === "minecraft:redstone_wall_torch" ||
    blockId === "minecraft:ladder" || blockId.endsWith("_rail") || blockId === "minecraft:rail" ||
    blockId.endsWith("_sign") || blockId.endsWith("_carpet") || blockId.endsWith("_pressure_plate") ||
    blockId === "minecraft:vine" || blockId === "minecraft:redstone_wire" || blockId.endsWith("_button")
  );
}

function isOverheadShelterBlock(blockId: string, props: Readonly<Record<string, string>>, phys: { occludes: boolean; isAir: boolean; isFluid: boolean }): boolean {
  if (phys.isAir || phys.isFluid) return false;
  if (isNaturalLeaf(blockId, props) || isFloraOrPath(blockId) || isPassableCavityBlock(blockId)) return false;
  if (blockId.endsWith("_pane") || blockId === "minecraft:iron_bars" || blockId.includes("chain") || blockId.includes("lantern") || blockId === "minecraft:end_rod" || blockId === "minecraft:lightning_rod") {
    return false;
  }
  if (blockId.endsWith("_trapdoor")) return props.open !== "true";
  return phys.occludes || blockId.includes("glass") || blockId.endsWith("_slab") || blockId.endsWith("_stairs") || blockId.endsWith("_grate");
}

function isWalkthroughThreshold(blockId: string): boolean {
  return (
    isPassableCavityBlock(blockId) || isFloraOrPath(blockId) ||
    blockId.endsWith("_stairs") || blockId.endsWith("_slab") ||
    blockId === "minecraft:snow" || blockId.endsWith("_trapdoor")
  );
}

export interface NaturalVoxelMasks {
  readonly isTerrainMask: Uint8Array;
  readonly isNatLeafMask: Uint8Array;
  readonly isNaturalTreeTrunk: Uint8Array;
  readonly isFloraMask: Uint8Array;
  readonly isSurfaceGroundTorch: Uint8Array;
  readonly naturalBlockCount: number;
  readonly totalNonAirCount: number;
}

/**
 * Shared deterministic classifier for natural terrain, persistent=false leaves, tree trunks,
 * wild flora/grass/vines, and sky-exposed outdoor ground torches seated on natural terrain.
 */
export function computeNaturalMasks(
  ir: CanonicalVoxelIR,
  opts: { readonly dimensionId?: DimensionId | string } = {},
): NaturalVoxelMasks {
  const { size, presence, palette, paletteIndices } = ir;
  const vol = size.x * size.y * size.z;
  const isNatLeafMask = new Uint8Array(vol);
  const isTerrainMask = new Uint8Array(vol);
  const isFloraMask = new Uint8Array(vol);
  let totalNonAirCount = 0;

  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    const spec = palette[paletteIndices[i]!]!;
    if (spec.blockId === "minecraft:air" || spec.blockId === "minecraft:cave_air" || spec.blockId === "minecraft:void_air") continue;
    totalNonAirCount++;
    if (isNaturalLeaf(spec.blockId, spec.properties)) {
      isNatLeafMask[i] = 1;
    } else if (isNaturalTerrainOrOre(spec.blockId, opts.dimensionId)) {
      isTerrainMask[i] = 1;
    } else if (isFloraOrPath(spec.blockId) && spec.blockId !== "minecraft:farmland" && spec.blockId !== "minecraft:torch" && spec.blockId !== "minecraft:soul_torch") {
      isFloraMask[i] = 1;
    }
  }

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

  // Sky-exposed outdoor torches seated on natural terrain (stripped in stripNatural & X-Ray surface clutter, NEVER underground!)
  const isSurfaceGroundTorch = new Uint8Array(vol);
  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    const spec = palette[paletteIndices[i]!]!;
    if (spec.blockId !== "minecraft:torch" && spec.blockId !== "minecraft:wall_torch") continue;
    const { x, y, z } = coordsFromIndex(i, size);
    let supportedByNatural = false;
    if (spec.blockId === "minecraft:torch" && y > 0) {
      supportedByNatural = isTerrainMask[voxelIndex(x, y - 1, z, size)] === 1;
    } else if (spec.blockId === "minecraft:wall_torch") {
      const f = spec.properties.facing;
      const sx = f === "east" ? x - 1 : f === "west" ? x + 1 : x;
      const sz = f === "south" ? z - 1 : f === "north" ? z + 1 : z;
      if (sx >= 0 && sx < size.x && sz >= 0 && sz < size.z) {
        supportedByNatural = isTerrainMask[voxelIndex(sx, y, sz, size)] === 1;
      }
    }
    if (!supportedByNatural) continue;
    // Require clear sky above (ignore natural leaves) so underground mine/shaft torches are NEVER marked!
    let hasOverheadCover = false;
    for (let ny = y + 1; ny < size.y; ny++) {
      const ni = voxelIndex(x, ny, z, size);
      if (presence[ni] === VoxelPresence.BLOCK && isNatLeafMask[ni] === 0 && isNaturalTreeTrunk[ni] === 0) {
        hasOverheadCover = true;
        break;
      }
    }
    if (!hasOverheadCover) isSurfaceGroundTorch[i] = 1;
  }

  let naturalBlockCount = 0;
  for (let i = 0; i < vol; i++) {
    if (isTerrainMask[i] || isNatLeafMask[i] || isNaturalTreeTrunk[i]) naturalBlockCount++;
  }
  return { isTerrainMask, isNatLeafMask, isNaturalTreeTrunk, isFloraMask, isSurfaceGroundTorch, naturalBlockCount, totalNonAirCount };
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
export interface ExtractSkeletonOptions {
  readonly subBounds?: Bounds3; // v0.2 forward hook for lease-scoped extraction
  /** Emits recycleStock in styleDna ONLY for survival builds (recycleFirst=true); omitted for creative builds! */
  readonly includeRecycleStock?: boolean;
  /** Optional custom-resource-pack OKLab lookup so pack textures override vanilla color assumptions. */
  readonly packOklabLookup?: PackOklabLookup;
  /** Share (0..1) of build textures overridden by custom resource packs (>0.25 suppresses vanilla name-based shellMix). */
  readonly packOverriddenRatio?: number;
  /** Optional dimension context (e.g. minecraft:the_nether / minecraft:the_end) for terrain & skylight semantics (Codex C5). */
  readonly dimensionId?: DimensionId | string;
  /** Explicit skylight override (`false` suppresses sky assumptions in cave/Nether/End builds). */
  readonly hasSkyLight?: boolean;
}

export interface SkeletonHabitableStory extends HabitableStory {
  readonly ceilingStatus?: "confirmed" | "above_scan_cap";
  readonly skylightBounds?: Bounds3;
  readonly clusterId?: string;
}

export interface SkeletonFacadePatch extends FacadePatch {
  readonly facadeGuessBasis?: "door_verified" | "largest_unblocked_wall";
  readonly prominenceAmbiguous?: boolean;
}

export interface SkeletonStyleDnaSummary extends StyleDnaSummary {
  readonly albedoOklab: StyleDnaSummary["albedoOklab"] & {
    readonly packCoverageRatio: number;
  };
  readonly roofPitchedMetricBasis?: "top_block_stair_share";
}

export interface SkeletonRailCutPort {
  readonly edge: HorizontalDir;
  readonly pos: Vec3;
  readonly blockId: string;
  readonly shape?: string;
  readonly direction: HorizontalDir;
  readonly slope: "flat" | "ascending" | "descending";
  readonly requiredClearanceY: number;
}

export interface SkeletonFluidCutInterface {
  readonly edge: HorizontalDir;
  readonly medium: "water" | "lava";
  readonly yRange: readonly [number, number];
  readonly count: number;
  readonly span: Bounds3;
}

export interface SkeletonBoundaryContextSummary extends BoundaryContextSummary {
  readonly railCutPorts?: readonly SkeletonRailCutPort[];
  readonly fluidCutInterfaces?: readonly SkeletonFluidCutInterface[];
}

export interface SkeletonTopologyJSON extends TopologySkeletonJSON {
  readonly stories?: readonly SkeletonHabitableStory[];
  readonly facades: readonly SkeletonFacadePatch[];
  readonly boundaryContext?: SkeletonBoundaryContextSummary;
  readonly styleDna?: SkeletonStyleDnaSummary;
  readonly truncatedClusterCount?: number;
  readonly facadesOmittedClusterIds?: readonly string[];
  readonly fallbackNote?: string;
  readonly dimensionId?: DimensionId;
  readonly hasSkyLight?: boolean;
}

function classifyShellCategory(blockId: string): "smoothSynthetic" | "glazing" | "cutMasonry" | "roughStone" | "timber" | "foliage" | null {
  const n = blockId.replace(/^minecraft:/, "");
  if (n.includes("glass")) return "glazing";
  if (n.endsWith("_concrete") || n.includes("quartz") || n.includes("terracotta") || n.endsWith("_wool") || n.endsWith("_carpet") || n.includes("iron_block") || n.includes("copper") || n === "snow_block" || n === "calcite" || n === "smooth_stone" || n === "smooth_stone_slab") {
    return "smoothSynthetic";
  }
  if (n.includes("planks") || n.endsWith("_log") || n.endsWith("_wood") || n.endsWith("_stem") || n.endsWith("_hyphae") || n.endsWith("_fence") || n.endsWith("_fence_gate") || n.endsWith("_door") || n.endsWith("_trapdoor") || n.includes("bamboo")) {
    return "timber";
  }
  if (n.includes("leaves") || n.includes("moss") || n.includes("azalea") || n.includes("vine")) return "foliage";
  if (n.includes("brick") || n.includes("tile") || n.includes("polished_") || n.includes("cut_") || n.includes("chiseled_") || n.includes("prismarine") || n.includes("sandstone")) {
    return "cutMasonry";
  }
  if (n.includes("cobblestone") || n === "stone" || n === "deepslate" || n === "cobbled_deepslate" || n === "tuff" || n === "andesite" || n === "diorite" || n === "granite" || n === "basalt" || n === "blackstone" || n.includes("mud")) {
    return "roughStone";
  }
  return null;
}

function computeStyleDna(
  ir: CanonicalVoxelIR,
  natMasks: NaturalVoxelMasks,
  opts: ExtractSkeletonOptions,
  effectiveArchMask?: Uint8Array,
): SkeletonStyleDnaSummary {
  const { size, presence, palette, paletteIndices } = ir;
  const vol = size.x * size.y * size.z;
  const catCounts = { smoothSynthetic: 0, glazing: 0, cutMasonry: 0, roughStone: 0, timber: 0, foliage: 0 };
  let catTotal = 0;
  let archTotal = 0;
  let post114Count = 0;
  const lSamples: number[] = [];
  const cSamples: number[] = [];
  let packOklabHits = 0;
  let totalOklabSamples = 0;
  const cleanLights: Record<string, number> = {};
  const rusticLights: Record<string, number> = {};
  const archBlockCounts = new Map<string, number>();

  let roofTotal = 0;
  let roofPitched = 0;
  const maxYCol = new Int16Array(size.x * size.z).fill(-1);

  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    const isEffectiveArch = effectiveArchMask ? effectiveArchMask[i] === 1 : false;
    if (
      !isEffectiveArch &&
      (natMasks.isTerrainMask[i] === 1 ||
        natMasks.isNatLeafMask[i] === 1 ||
        natMasks.isNaturalTreeTrunk[i] === 1 ||
        natMasks.isFloraMask[i] === 1 ||
        natMasks.isSurfaceGroundTorch[i] === 1)
    ) {
      continue;
    }
    const bid = palette[paletteIndices[i]!]!.blockId;
    const n = bid.replace(/^minecraft:/, "");
    if (n === "water" || n === "lava" || n === "bubble_column" || n === "redstone_wire" || n === "repeater" || n === "comparator" || n.includes("piston") || n.endsWith("rail")) {
      continue;
    }

    archTotal++;
    if (isPost114BlockId(bid)) post114Count++;
    archBlockCounts.set(bid, (archBlockCounts.get(bid) ?? 0) + 1);

    const { x, y, z } = coordsFromIndex(i, size);
    const colIdx = z * size.x + x;
    if (y > maxYCol[colIdx]!) maxYCol[colIdx] = y;

    if (n === "sea_lantern" || n === "end_rod" || n === "redstone_lamp" || n === "glowstone" || n.includes("froglight") || n === "shroomlight") {
      cleanLights[n] = (cleanLights[n] ?? 0) + 1;
    } else if (n === "lantern" || n === "soul_lantern" || n === "torch" || n === "wall_torch" || n === "soul_torch" || n === "soul_wall_torch" || n === "campfire" || n === "soul_campfire" || n.endsWith("_candle")) {
      rusticLights[n] = (rusticLights[n] ?? 0) + 1;
    }

    const cat = classifyShellCategory(bid);
    if (cat) {
      catCounts[cat]++;
      catTotal++;
    }
    if (cat !== "glazing") {
      const resolvedLab = getBlockOklabWithPack(bid, opts.packOklabLookup);
      if (resolvedLab.oklab) {
        totalOklabSamples++;
        if (resolvedLab.source === "resource_pack") packOklabHits++;
        lSamples.push(resolvedLab.oklab[0]);
        cSamples.push(Math.hypot(resolvedLab.oklab[1], resolvedLab.oklab[2]));
      }
    }
  }

  for (let z = 0; z < size.z; z++) {
    for (let x = 0; x < size.x; x++) {
      const topY = maxYCol[z * size.x + x]!;
      if (topY < 0) continue;
      const topId = palette[paletteIndices[voxelIndex(x, topY, z, size)]!]!.blockId;
      roofTotal++;
      if (topId.endsWith("_stairs")) roofPitched++;
    }
  }

  lSamples.sort((a, b) => a - b);
  cSamples.sort((a, b) => a - b);
  const medianL = lSamples.length > 0 ? Number(lSamples[Math.floor(lSamples.length / 2)]!.toFixed(2)) : 0.55;
  const medianChroma = cSamples.length > 0 ? Number(cSamples[Math.floor(cSamples.length / 2)]!.toFixed(3)) : 0.02;
  const polarity: "light" | "mid" | "dark" = medianL >= 0.70 ? "light" : medianL <= 0.42 ? "dark" : "mid";
  const packCoverageRatio =
    totalOklabSamples > 0 ? Number((packOklabHits / totalOklabSamples).toFixed(3)) : 0;
  const suppressVanillaNames = (opts.packOverriddenRatio ?? 0) > 0.25;

  const recycleStock = opts.includeRecycleStock
    ? [...archBlockCounts.entries()]
        .filter(([id]) => !isFunctionalBlock(id) && !id.endsWith("_door") && !id.endsWith("_bed") && !id.endsWith("_sign"))
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([id, c]) => `${id.replace(/^minecraft:/, "")}:${c}`)
    : undefined;

  return {
    ...(!suppressVanillaNames && catTotal > 0
      ? {
          shellMix: {
            smoothSynthetic: Number((catCounts.smoothSynthetic / catTotal).toFixed(2)),
            glazing: Number((catCounts.glazing / catTotal).toFixed(2)),
            cutMasonry: Number((catCounts.cutMasonry / catTotal).toFixed(2)),
            roughStone: Number((catCounts.roughStone / catTotal).toFixed(2)),
            timber: Number((catCounts.timber / catTotal).toFixed(2)),
            foliage: Number((catCounts.foliage / catTotal).toFixed(2)),
          },
        }
      : {}),
    albedoOklab: {
      medianL,
      medianChroma,
      polarity,
      source: packOklabHits > 0 ? "resource_pack" : "vanilla_approx",
      packCoverageRatio,
    },
    roofPitchedRatio: Number((roofPitched / Math.max(1, roofTotal)).toFixed(2)),
    roofPitchedMetricBasis: "top_block_stair_share",
    lightingSignature: {
      architecturalClean: cleanLights,
      flameRustic: rusticLights,
    },
    post114Share: Number((post114Count / Math.max(1, archTotal)).toFixed(3)),
    ...(recycleStock && recycleStock.length > 0 ? { recycleStock } : {}),
  };
}

export function extractHardFactSkeleton(
  ir: CanonicalVoxelIR,
  snapshot: McVersionSnapshot = loadVersionSnapshotOrFallbackReadOnly(ir.dataVersion),
  options: ExtractSkeletonOptions = {},
): SkeletonTopologyJSON {
  const { size, presence, palette, paletteIndices } = ir;
  const vol = size.x * size.y * size.z;
  const sub = options.subBounds;
  const inSub = (x: number, y: number, z: number) =>
    !sub || (x >= sub.min.x && x <= sub.max.x && y >= sub.min.y && y <= sub.max.y && z >= sub.min.z && z <= sub.max.z);
  const normalizedDim = safeNormalizeDim(options.dimensionId);
  const effectiveHasSkyLight = dimensionHasSkyLight(normalizedDim, options.hasSkyLight);

  // Step A & B: Shared dimension-aware natural terrain/foliage/tree/ground-torch classifier
  const natMasks = computeNaturalMasks(ir, { dimensionId: normalizedDim });
  const { isNatLeafMask, isTerrainMask, isNaturalTreeTrunk } = natMasks;

  // Step C: Build architectural mask (excluding natural terrain, natural leaves, natural tree trunks, flora/paths)
  const isArchMask = new Uint8Array(vol);
  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    if (isTerrainMask[i] || isNatLeafMask[i] || isNaturalTreeTrunk[i]) continue;
    const spec = palette[paletteIndices[i]!]!;
    if (isFloraOrPath(spec.blockId)) continue;
    if (sub) {
      const { x, y, z } = coordsFromIndex(i, size);
      if (!inSub(x, y, z)) continue;
    }
    isArchMask[i] = 1;
  }

  // Step C2 (Codex C2): Secondary architectural evidence rescue for stone/sandstone/cobblestone/masonry houses
  // that would otherwise be classified as 100% natural terrain (0 clusters / 0 stories).
  // Rescues: (1) flat elevated roofs/slabs over air, (2) freestanding 1-thick walls & vertical pillars,
  // (3) floors directly beneath rescued roofs/pillars/walls (never rescuing grass_block/water/lava/bedrock).
  const rescuedArchMask = new Uint8Array(vol);
  let rescuedNaturalCount = 0;
  {
    const isPassableAirAt = (x: number, y: number, z: number): boolean => {
      if (x < 0 || y < 0 || z < 0 || x >= size.x || y >= size.y || z >= size.z) return true;
      const idx = voxelIndex(x, y, z, size);
      if (presence[idx] !== VoxelPresence.BLOCK) return true;
      const bid = palette[paletteIndices[idx]!]!.blockId;
      return isPassableCavityBlock(bid) || isDoor(bid);
    };
    const isMasonryTerrainAt = (idx: number): boolean => {
      if (isTerrainMask[idx] !== 1) return false;
      const bid = palette[paletteIndices[idx]!]!.blockId;
      return ARCHITECTURAL_RESCUE_CANDIDATE_TERRAIN.has(bid);
    };
    const notDeeplyBuried = (x: number, y: number, z: number): boolean => {
      // Require the voxel directly above (y+1) NOT to be natural terrain so underground cave ceilings
      // buried under dirt/grass_block/stone are NEVER rescued as exposed artificial roofs!
      if (y + 1 >= size.y) return true;
      return isTerrainMask[voxelIndex(x, y + 1, z, size)] !== 1;
    };

    const sliceArea2 = size.x * size.z;
    const roofCand = new Uint8Array(sliceArea2);
    const roofVis = new Uint8Array(sliceArea2);
    const roofQ = new Int32Array(sliceArea2);

    // Evidence 1: Flat planar elevated roofs/ceilings (area >= 4 at constant y >= 2 with air directly below)
    for (let y = 2; y < size.y; y++) {
      roofCand.fill(0);
      let candCount = 0;
      for (let z = 0; z < size.z; z++) {
        for (let x = 0; x < size.x; x++) {
          if (sub && !inSub(x, y, z)) continue;
          const idx = voxelIndex(x, y, z, size);
          if (!isMasonryTerrainAt(idx)) continue;
          if (!isPassableAirAt(x, y - 1, z)) continue;
          if (!notDeeplyBuried(x, y, z)) continue;
          roofCand[z * size.x + x] = 1;
          candCount++;
        }
      }
      if (candCount < 4) continue;
      roofVis.fill(0);
      for (let c = 0; c < sliceArea2; c++) {
        if (roofCand[c] !== 1 || roofVis[c] === 1) continue;
        let qh = 0, qt = 0;
        roofVis[c] = 1;
        roofQ[qt++] = c;
        const members: number[] = [];
        while (qh < qt) {
          const cur = roofQ[qh++]!;
          members.push(cur);
          const cx = cur % size.x;
          const cz = (cur - cx) / size.x;
          for (const { dx, dz } of HORIZ_DIRS) {
            const nx = cx + dx, nz = cz + dz;
            if (nx < 0 || nx >= size.x || nz < 0 || nz >= size.z) continue;
            const n2 = nz * size.x + nx;
            if (roofCand[n2] === 1 && roofVis[n2] === 0) {
              roofVis[n2] = 1;
              roofQ[qt++] = n2;
            }
          }
        }
        if (members.length >= 4) {
          for (const m of members) {
            const mx = m % size.x;
            const mz = (m - mx) / size.x;
            rescuedArchMask[voxelIndex(mx, y, mz, size)] = 1;
            // Also include 1-ring edge rim of the roof slab sitting on walls/pillars at the same Y
            for (let dz = -1; dz <= 1; dz++) {
              for (let dx = -1; dx <= 1; dx++) {
                const rx = mx + dx, rz = mz + dz;
                if (rx < 0 || rx >= size.x || rz < 0 || rz >= size.z) continue;
                if (sub && !inSub(rx, y, rz)) continue;
                const rIdx = voxelIndex(rx, y, rz, size);
                if (isMasonryTerrainAt(rIdx) && notDeeplyBuried(rx, y, rz)) {
                  rescuedArchMask[rIdx] = 1;
                }
              }
            }
          }
        }
      }
    }

    // Evidence 2: Freestanding 1-thick walls & vertical pillars (>=2 tall, exposed horizontally to air)
    const wallOrPillarSeed = new Uint8Array(vol);
    for (let y = 1; y < size.y; y++) {
      for (let z = 0; z < size.z; z++) {
        for (let x = 0; x < size.x; x++) {
          if (sub && !inSub(x, y, z)) continue;
          const idx = voxelIndex(x, y, z, size);
          if (!isMasonryTerrainAt(idx) || rescuedArchMask[idx] === 1) continue;
          const airE = isPassableAirAt(x + 1, y, z);
          const airW = isPassableAirAt(x - 1, y, z);
          const airN = isPassableAirAt(x, y, z - 1);
          const airS = isPassableAirAt(x, y, z + 1);
          const airSides = (airE ? 1 : 0) + (airW ? 1 : 0) + (airN ? 1 : 0) + (airS ? 1 : 0);
          const oppositeAir = (airE && airW) || (airN && airS);
          if (oppositeAir || airSides >= 3) {
            // Confirm it is not buried deep inside solid natural rock
            let touchesRescuedAbove = false;
            for (let uy = y + 1; uy < size.y; uy++) {
              const ui = voxelIndex(x, uy, z, size);
              if (rescuedArchMask[ui] === 1 || isArchMask[ui] === 1) {
                touchesRescuedAbove = true;
                break;
              }
              if (isTerrainMask[ui] !== 1) break;
            }
            if (touchesRescuedAbove || notDeeplyBuried(x, y, z)) {
              wallOrPillarSeed[idx] = 1;
            }
          }
        }
      }
    }
    // Keep wall/pillar seeds that belong to a >=2-tall vertical column or >=3-block contiguous wall segment
    for (let y = 1; y < size.y; y++) {
      for (let z = 0; z < size.z; z++) {
        for (let x = 0; x < size.x; x++) {
          const idx = voxelIndex(x, y, z, size);
          if (wallOrPillarSeed[idx] !== 1) continue;
          const hasVertPartner =
            (y > 1 && wallOrPillarSeed[voxelIndex(x, y - 1, z, size)] === 1) ||
            (y + 1 < size.y && (wallOrPillarSeed[voxelIndex(x, y + 1, z, size)] === 1 || rescuedArchMask[voxelIndex(x, y + 1, z, size)] === 1));
          let horizPartners = 0;
          for (const { dx, dz } of HORIZ_DIRS) {
            const nx = x + dx, nz = z + dz;
            if (nx >= 0 && nx < size.x && nz >= 0 && nz < size.z && wallOrPillarSeed[voxelIndex(nx, y, nz, size)] === 1) {
              horizPartners++;
            }
          }
          if (hasVertPartner || horizPartners >= 2) {
            rescuedArchMask[idx] = 1;
          }
        }
      }
    }
    // Rescue vertical corner posts joining two rescued walls/pillars at y >= 1
    for (let y = 1; y < size.y; y++) {
      for (let z = 0; z < size.z; z++) {
        for (let x = 0; x < size.x; x++) {
          if (sub && !inSub(x, y, z)) continue;
          const idx = voxelIndex(x, y, z, size);
          if (!isMasonryTerrainAt(idx) || rescuedArchMask[idx] === 1) continue;
          let adjRescuedWalls = 0;
          let adjAir = 0;
          for (const { dx, dz } of HORIZ_DIRS) {
            const nx = x + dx, nz = z + dz;
            if (nx < 0 || nx >= size.x || nz < 0 || nz >= size.z) { adjAir++; continue; }
            const ni = voxelIndex(nx, y, nz, size);
            if (rescuedArchMask[ni] === 1 || isArchMask[ni] === 1) adjRescuedWalls++;
            else if (isPassableAirAt(nx, y, nz)) adjAir++;
          }
          if (adjRescuedWalls >= 2 && adjAir >= 1) {
            rescuedArchMask[idx] = 1;
          }
        }
      }
    }

    // Evidence 3: Floors directly beneath rescued roofs, rescued walls/pillars, or enclosed functional interiors
    for (let z = 0; z < size.z; z++) {
      for (let x = 0; x < size.x; x++) {
        for (let y = 0; y < size.y - 1; y++) {
          if (sub && !inSub(x, y, z)) continue;
          const idx = voxelIndex(x, y, z, size);
          if (isTerrainMask[idx] !== 1 || rescuedArchMask[idx] === 1) continue;
          const bid = palette[paletteIndices[idx]!]!.blockId;
          if (!ARCHITECTURAL_RESCUE_CANDIDATE_TERRAIN.has(bid) || UNSAFE_FLOOR_RESCUE_TERRAIN.has(bid)) continue;
          const aboveIdx = voxelIndex(x, y + 1, z, size);
          if (rescuedArchMask[aboveIdx] === 1) {
            rescuedArchMask[idx] = 1;
            continue;
          }
          // Floor directly underneath air that is capped by a rescued roof or non-natural architectural ceiling
          if (isPassableAirAt(x, y + 1, z)) {
            const maxCheck = Math.min(size.y - 1, y + 32);
            for (let uy = y + 2; uy <= maxCheck; uy++) {
              const ui = voxelIndex(x, uy, z, size);
              if (rescuedArchMask[ui] === 1) {
                rescuedArchMask[idx] = 1;
                break;
              }
              if (presence[ui] === VoxelPresence.BLOCK && !isPassableAirAt(x, uy, z)) {
                break;
              }
            }
          }
        }
      }
    }

    for (let i = 0; i < vol; i++) {
      if (rescuedArchMask[i] === 1 && isArchMask[i] === 0) {
        isArchMask[i] = 1;
        rescuedNaturalCount++;
      }
    }
  }

  // Ground-connected DTM(x,z): scan upward from y=0 through terrain/caves, stopping before architectural roof planters!
  // Prevents rooftop gardens (e.g. B10 Y=21 or v0.2 sky-parks) from hijacking DTM & marking floors below as underground.
  const dtm = new Int16Array(size.x * size.z).fill(-1);
  for (let z = 0; z < size.z; z++) {
    for (let x = 0; x < size.x; x++) {
      let highestGround = -1;
      let hitArchCount = 0;
      for (let y = 0; y < size.y; y++) {
        const idx = voxelIndex(x, y, z, size);
        if (isArchMask[idx] === 1) {
          const bid = palette[paletteIndices[idx]!]!.blockId;
          if (!isPassableCavityBlock(bid)) hitArchCount++;
        } else if (isTerrainMask[idx] === 1) {
          // Only update ground DTM if we haven't already passed through a full above-ground structure roof/floor stack
          if (hitArchCount <= 1) highestGround = y;
        }
      }
      dtm[z * size.x + x] = highestGround;
    }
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

  // Attribute air-anchored entities (paintings, item frames, armor stands, etc.) to their hosting arch cluster
  const entityBackDelta: Record<string, readonly [number, number, number]> = {
    north: [0, 0, 1],
    south: [0, 0, -1],
    east: [-1, 0, 0],
    west: [1, 0, 0],
    up: [0, -1, 0],
    down: [0, 1, 0],
  };
  const clusterAt = (x: number, y: number, z: number): number => {
    if (x < 0 || y < 0 || z < 0 || x >= size.x || y >= size.y || z >= size.z) return -1;
    return clusterOfVoxel[voxelIndex(x, y, z, size)] ?? -1;
  };
  for (const e of ir.sidecar.entities) {
    const ap = e.meta.anchor.pos;
    let cid = clusterAt(ap.x, ap.y, ap.z);
    if (cid === -1 && e.meta.facing && entityBackDelta[e.meta.facing]) {
      const [bx, by, bz] = entityBackDelta[e.meta.facing]!;
      cid = clusterAt(ap.x + bx, ap.y + by, ap.z + bz);
    }
    if (cid === -1) {
      for (const [dx, dy, dz] of DIRS6) {
        cid = clusterAt(ap.x + dx, ap.y + dy, ap.z + dz);
        if (cid !== -1) break;
      }
    }
    if (cid === -1) {
      let bestVol = Number.POSITIVE_INFINITY;
      for (let i = 0; i < rawClusters.length; i++) {
        const cb = rawClusters[i]!.bounds;
        if (
          ap.x >= cb.minX && ap.x <= cb.maxX &&
          ap.y >= cb.minY && ap.y <= cb.maxY &&
          ap.z >= cb.minZ && ap.z <= cb.maxZ
        ) {
          const v = (cb.maxX - cb.minX + 1) * (cb.maxY - cb.minY + 1) * (cb.maxZ - cb.minZ + 1);
          if (v < bestVol) { bestVol = v; cid = i; }
        }
      }
    }
    if (cid !== -1) rawClusters[cid]!.entityCount++;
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

  // Codex C2 zero-cluster fallback: if primary clustering yields 0 clusters on a non-empty build,
  // fall back to the full non-air (non-fluid) bounding region with an explicit `fallbackNote` instead of empty clusters/stories!
  let fallbackNote: string | undefined;
  if (clusters.length === 0 && natMasks.totalNonAirCount > 0) {
    const fbBounds = { minX: 1e9, minY: 1e9, minZ: 1e9, maxX: -1e9, maxY: -1e9, maxZ: -1e9 };
    const fbCounts = new Map<string, number>();
    const fbVoxels: number[] = [];
    let fbDoors = 0;
    let fbContainers = 0;
    for (let i = 0; i < vol; i++) {
      if (presence[i] !== VoxelPresence.BLOCK) continue;
      const spec = palette[paletteIndices[i]!]!;
      if (
        spec.blockId === "minecraft:air" ||
        spec.blockId === "minecraft:cave_air" ||
        spec.blockId === "minecraft:void_air" ||
        spec.blockId === "minecraft:water" ||
        spec.blockId === "minecraft:lava"
      ) {
        continue;
      }
      const { x, y, z } = coordsFromIndex(i, size);
      if (sub && !inSub(x, y, z)) continue;
      fbVoxels.push(i);
      updateBounds(fbBounds, x, y, z);
      fbCounts.set(spec.blockId, (fbCounts.get(spec.blockId) ?? 0) + 1);
      if (isDoor(spec.blockId) && spec.properties.half !== "upper") fbDoors++;
      const beC = beByPos.get(posKey(x, y, z)) ?? 0;
      if (beC > 0) fbContainers += beC;
      isArchMask[i] = 1;
    }
    if (fbVoxels.length > 0) {
      const fbRawIdx = rawClusters.length;
      const fbRaw: RawCluster = {
        voxels: fbVoxels,
        bounds: fbBounds,
        blockCounts: fbCounts,
        doorCount: fbDoors,
        containerCount: fbContainers,
        entityCount: ir.sidecar.entities.length,
        hasSignificantFunctional: fbDoors > 0 || fbContainers > 0,
      };
      rawClusters.push(fbRaw);
      for (const vi of fbVoxels) clusterOfVoxel[vi] = fbRawIdx;
      rawIdxToClusterId.set(fbRaw, "c1");
      const fbTopBlocks = [...fbCounts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 5)
        .map(([blockId, count]) => ({ blockId, count }));
      clusters.push({
        clusterId: "c1",
        bounds: toBounds(fbBounds),
        voxelCount: fbVoxels.length,
        topBlocks: fbTopBlocks,
        doorCount: fbDoors,
        containerCount: fbContainers,
        entityCount: ir.sidecar.entities.length,
        isSmallAmbiguous: false,
      });
      fallbackNote = `Primary architectural clustering yielded 0 major clusters across ${natMasks.totalNonAirCount} non-air blocks; fell back to full non-air bounding region (${fbVoxels.length} voxels) so structure is not reported empty.`;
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
      // Seed adjacent underground air/passable cavity (tolerates wall_torches & ladders inside 1x1 shafts!)
      for (const [dx, dy, dz] of DIRS6) {
        const nx = x + dx, ny = y + dy, nz = z + dz;
        if (nx < 0 || ny < 0 || nz < 0 || nx >= size.x || ny >= size.y || nz >= size.z) continue;
        const ni = voxelIndex(nx, ny, nz, size);
        const ns = presence[ni] === VoxelPresence.BLOCK ? palette[paletteIndices[ni]!]! : null;
        if (!ns || isPassableCavityBlock(ns.blockId)) undergroundSeeds.push(ni);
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
        const nSpec = presence[ni] === VoxelPresence.BLOCK ? palette[paletteIndices[ni]!]! : null;
        const passable = !nSpec || isPassableCavityBlock(nSpec.blockId);
        if (nSpec) {
          const cid = clusterOfVoxel[ni]!;
          if (cid !== -1) {
            const fid = rawToFinalId.get(cid);
            if (fid) linked.add(fid);
          }
          if (!passable) continue;
        }
        if (passable && visitedAir[ni] === 0) {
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

    if (volumeAir >= 12 && (linked.size > 0 || b.maxY - b.minY >= 12)) {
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
  const blockCountsByY: Array<Map<string, number>> = Array.from({ length: size.y }, () => new Map<string, number>());
  for (let i = 0; i < vol; i++) {
    if (isArchMask[i] === 1) {
      const { x, y, z } = coordsFromIndex(i, size);
      areaByY[y] = (areaByY[y] ?? 0) + 1;
      const bid = palette[paletteIndices[i]!]!.blockId;
      const cm = blockCountsByY[y]!;
      cm.set(bid, (cm.get(bid) ?? 0) + 1);
      const fb = footBoundsByY[y];
      if (!fb) footBoundsByY[y] = { minX: x, maxX: x, minZ: z, maxZ: z };
      else {
        if (x < fb.minX) fb.minX = x; if (x > fb.maxX) fb.maxX = x;
        if (z < fb.minZ) fb.minZ = z; if (z > fb.maxZ) fb.maxZ = z;
      }
    }
  }
  // Architectural Y-Banding: merge consecutive Y slices only when footprint AND dominant block signature match!
  const verticalTiers: Array<{
    yMin: number; yMax: number; footprintArea: number;
    bounds: { minX: number; maxX: number; minZ: number; maxZ: number };
    dominantBlock: string;
  }> = [];
  for (let y = activeB.minY; y <= activeB.maxY; y++) {
    const fb = footBoundsByY[y];
    if (!fb) continue;
    const bboxArea = (fb.maxX - fb.minX + 1) * (fb.maxZ - fb.minZ + 1);
    let domBlock = "";
    let domCount = -1;
    for (const [bid, cnt] of blockCountsByY[y]!.entries()) {
      if (cnt > domCount || (cnt === domCount && bid < domBlock)) { domBlock = bid; domCount = cnt; }
    }
    const prev = verticalTiers[verticalTiers.length - 1];
    const sameFoot =
      prev !== undefined &&
      y === prev.yMax + 1 &&
      Math.abs(bboxArea - prev.footprintArea) <= Math.max(25, prev.footprintArea * 0.2) &&
      Math.abs(fb.minX - prev.bounds.minX) <= 2 && Math.abs(fb.maxX - prev.bounds.maxX) <= 2 &&
      Math.abs(fb.minZ - prev.bounds.minZ) <= 2 && Math.abs(fb.maxZ - prev.bounds.maxZ) <= 2;
    if (prev && sameFoot && prev.dominantBlock === domBlock) {
      prev.yMax = y;
      prev.footprintArea = Math.round((prev.footprintArea + bboxArea) / 2);
      prev.bounds.minX = Math.min(prev.bounds.minX, fb.minX);
      prev.bounds.maxX = Math.max(prev.bounds.maxX, fb.maxX);
      prev.bounds.minZ = Math.min(prev.bounds.minZ, fb.minZ);
      prev.bounds.maxZ = Math.max(prev.bounds.maxZ, fb.maxZ);
    } else {
      verticalTiers.push({
        yMin: y,
        yMax: y,
        footprintArea: bboxArea,
        bounds: { ...fb },
        dominantBlock: domBlock,
      });
    }
  }

  // Step F2: 3-Signal Habitable Story Detection + Per-Component Skylight Isolation + Tall-Hall Cap (Codex C3)
  // Signal 1: Walkable passable cells with overhead architectural/glass/slab shelter.
  // Primary scan checks dy <= 24; if still open above 24, continues scanning up to size.y - 1 and marks `above_scan_cap`!
  const PRIMARY_CEILING_SCAN_CAP = 24;
  const shelterHeadroom = new Uint16Array(vol); // 0 = unsheltered, >= 2 = headroom height
  const shelterAboveCap = new Uint8Array(vol); // 1 = ceiling found strictly above 24-block primary cap
  for (let y = 1; y < size.y - 1; y++) {
    for (let z = 0; z < size.z; z++) {
      for (let x = 0; x < size.x; x++) {
        const idx = voxelIndex(x, y, z, size);
        const curSpec = presence[idx] === VoxelPresence.BLOCK ? palette[paletteIndices[idx]!]! : null;
        if (curSpec && !isPassableCavityBlock(curSpec.blockId) && !isDoor(curSpec.blockId)) continue;
        // Head cell at y+1 must also be passable
        const headIdx = voxelIndex(x, y + 1, z, size);
        const headSpec = presence[headIdx] === VoxelPresence.BLOCK ? palette[paletteIndices[headIdx]!]! : null;
        if (headSpec && !isPassableCavityBlock(headSpec.blockId) && !isDoor(headSpec.blockId)) continue;
        // Walkable support at y-1
        const flIdx = voxelIndex(x, y - 1, z, size);
        if (presence[flIdx] !== VoxelPresence.BLOCK) continue;
        const flSpec = palette[paletteIndices[flIdx]!]!;
        const flPhys = getBlockPhysics(snapshot, flSpec);
        const walkable = flPhys.isFaceSturdyUp || flSpec.blockId.endsWith("_slab") || isStairs(flSpec.blockId);
        if (!walkable || flPhys.isFluid) continue;
        const floorIsArch = isArchMask[flIdx] === 1;

        // Scan upward for overhead shelter (includes glass/slabs/stairs, excludes natural leaves!)
        let ceilingDy = 0;
        let ceilIsArch = false;
        const maxScan = size.y - 1 - y;
        for (let dy = 2; dy <= maxScan; dy++) {
          const ci = voxelIndex(x, y + dy, z, size);
          if (presence[ci] !== VoxelPresence.BLOCK) continue;
          const cs = palette[paletteIndices[ci]!]!;
          const cp = getBlockPhysics(snapshot, cs);
          if (isOverheadShelterBlock(cs.blockId, cs.properties, cp)) {
            ceilingDy = dy;
            ceilIsArch = isArchMask[ci] === 1;
            break;
          }
        }
        if (ceilingDy >= 2 && (floorIsArch || ceilIsArch)) {
          shelterHeadroom[idx] = ceilingDy;
          if (ceilingDy > PRIMARY_CEILING_SCAN_CAP) {
            shelterAboveCap[idx] = 1;
          }
        }
      }
    }
  }

  // Signal 2: Per-Y radius-1 2D morphological wall closing + eave filter + per-component horizontal segmentation (Codex C3)
  const interiorClass = new Uint8Array(vol); // 0=none, 1=SEMI_OPEN_SHELTER, 2=ENCLOSED_INTERIOR
  const sliceArea = size.x * size.z;
  const wall2d = new Uint8Array(sliceArea);
  const dil2d = new Uint8Array(sliceArea);
  const closed2d = new Uint8Array(sliceArea);
  const vis2d = new Uint8Array(sliceArea);
  const compVis2d = new Uint8Array(sliceArea);
  const q2d = new Int32Array(sliceArea);

  interface StoryBin {
    yFloor: number;
    enclosedCount: number;
    semiOpenCount: number;
    minHeadroom: number;
    ceilYs: number[];
    aboveCapCount: number;
    functionalCount: number;
    glazingFloorCount: number;
    totalFloorCount: number;
    isSkylight: boolean;
    glazingB: { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number };
    clusterId?: string;
    b: { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number };
  }
  const storyBins: StoryBin[] = [];

  for (let y = 1; y < size.y - 2; y++) {
    let shelteredCount = 0;
    for (let z = 0; z < size.z; z++) {
      for (let x = 0; x < size.x; x++) {
        if (shelterHeadroom[voxelIndex(x, y, z, size)]! > 0) shelteredCount++;
      }
    }
    if (shelteredCount < 4) continue;

    // Build 2D wall mask at eye height y+1
    wall2d.fill(0);
    for (let z = 0; z < size.z; z++) {
      for (let x = 0; x < size.x; x++) {
        const ei = voxelIndex(x, y + 1, z, size);
        if (presence[ei] === VoxelPresence.BLOCK) {
          const es = palette[paletteIndices[ei]!]!;
          if (!isPassableCavityBlock(es.blockId) && isNatLeafMask[ei] === 0) {
            wall2d[z * size.x + x] = 1;
          }
        }
      }
    }
    // Radius-1 closing: dilate 1 then erode 1 (bridges 1-2 block open doorways!)
    dil2d.fill(0);
    for (let z = 0; z < size.z; z++) {
      for (let x = 0; x < size.x; x++) {
        if (wall2d[z * size.x + x] === 0) continue;
        for (let dz = -1; dz <= 1; dz++) {
          const nz = z + dz;
          if (nz < 0 || nz >= size.z) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= size.x) continue;
            dil2d[nz * size.x + nx] = 1;
          }
        }
      }
    }
    closed2d.fill(0);
    for (let z = 0; z < size.z; z++) {
      for (let x = 0; x < size.x; x++) {
        let allOne = true;
        for (let dz = -1; dz <= 1 && allOne; dz++) {
          const nz = z + dz;
          for (let dx = -1; dx <= 1 && allOne; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= size.x || nz < 0 || nz >= size.z || dil2d[nz * size.x + nx] === 0) {
              allOne = false;
            }
          }
        }
        closed2d[z * size.x + x] = allOne ? 1 : 0;
      }
    }

    // 2D exterior flood-fill from perimeter cells not blocked by closed wall
    vis2d.fill(0);
    let qh2 = 0, qt2 = 0;
    for (let z = 0; z < size.z; z++) {
      for (let x = 0; x < size.x; x++) {
        if (x !== 0 && x !== size.x - 1 && z !== 0 && z !== size.z - 1) continue;
        const c2 = z * size.x + x;
        if (closed2d[c2] === 0 && wall2d[c2] === 0) {
          vis2d[c2] = 1;
          q2d[qt2++] = c2;
        }
      }
    }
    while (qh2 < qt2) {
      const cur = q2d[qh2++]!;
      const cx = cur % size.x;
      const cz = (cur - cx) / size.x;
      for (const { dx, dz } of HORIZ_DIRS) {
        const nx = cx + dx, nz = cz + dz;
        if (nx < 0 || nx >= size.x || nz < 0 || nz >= size.z) continue;
        const n2 = nz * size.x + nx;
        if (vis2d[n2] === 0 && closed2d[n2] === 0 && wall2d[n2] === 0) {
          vis2d[n2] = 1;
          q2d[qt2++] = n2;
        }
      }
    }

    // First classify every sheltered cell at this Y into interiorClass (1=SEMI_OPEN, 2=ENCLOSED)
    for (let z = 0; z < size.z; z++) {
      for (let x = 0; x < size.x; x++) {
        const idx = voxelIndex(x, y, z, size);
        const h = shelterHeadroom[idx]!;
        if (h === 0) continue;
        const c2 = z * size.x + x;
        const curSpec = presence[idx] === VoxelPresence.BLOCK ? palette[paletteIndices[idx]!]! : null;
        const hasFuncHere =
          (curSpec !== null && (isFunctionalBlock(curSpec.blockId) || isRail(curSpec.blockId) || isDoor(curSpec.blockId))) ||
          beByPos.has(posKey(x, y, z));

        if (vis2d[c2] === 0) {
          interiorClass[idx] = 2; // ENCLOSED_INTERIOR
        } else {
          // Eave shadow filter: check if 1 block from unsheltered sky AND <= 1 cardinal wall hit within 16 blocks
          let adjacentUnsheltered = false;
          for (const { dx, dz } of HORIZ_DIRS) {
            const nx = x + dx, nz = z + dz;
            if (nx < 0 || nx >= size.x || nz < 0 || nz >= size.z || shelterHeadroom[voxelIndex(nx, y, nz, size)]! === 0) {
              adjacentUnsheltered = true;
              break;
            }
          }
          let wallHits = 0;
          for (const { dx, dz } of HORIZ_DIRS) {
            for (let s = 1; s <= 16; s++) {
              const rx = x + dx * s, rz = z + dz * s;
              if (rx < 0 || rx >= size.x || rz < 0 || rz >= size.z) break;
              if (wall2d[rz * size.x + rx] === 1) { wallHits++; break; }
            }
          }
          if (adjacentUnsheltered && wallHits <= 1 && !hasFuncHere) continue; // exterior roof-eave shadow
          interiorClass[idx] = 1; // SEMI_OPEN_SHELTER (open-air station B11, colonnade, covered deck)
        }
      }
    }

    // Segment horizontal 4-connected floor components at layer y BEFORE computing skylightRatio/story bins!
    // Keeps separate skylight glass decks isolated from wood decks (Codex C3), filters 1-block dead structural wall slits,
    // and aggregates sibling rooms sharing the same `(clusterId, isSkylight)` on the same Y deck into ONE clean story!
    compVis2d.fill(0);
    const layerDeckGroups = new Map<string, StoryBin>();
    for (let z0 = 0; z0 < size.z; z0++) {
      for (let x0 = 0; x0 < size.x; x0++) {
        const startC2 = z0 * size.x + x0;
        if (compVis2d[startC2] === 1) continue;
        if (interiorClass[voxelIndex(x0, y, z0, size)] === 0) continue;

        let cqh = 0, cqt = 0;
        compVis2d[startC2] = 1;
        q2d[cqt++] = startC2;

        const bin: StoryBin = {
          yFloor: y,
          enclosedCount: 0,
          semiOpenCount: 0,
          minHeadroom: 65535,
          ceilYs: [],
          aboveCapCount: 0,
          functionalCount: 0,
          glazingFloorCount: 0,
          totalFloorCount: 0,
          isSkylight: false,
          glazingB: { minX: 1e9, minY: y - 1, minZ: 1e9, maxX: -1e9, maxY: y - 1, maxZ: -1e9 },
          b: { minX: 1e9, minY: y, minZ: 1e9, maxX: -1e9, maxY: y + 2, maxZ: -1e9 },
        };
        const clusterVotes = new Map<string, number>();

        while (cqh < cqt) {
          const cur2 = q2d[cqh++]!;
          const cx = cur2 % size.x;
          const cz = (cur2 - cx) / size.x;
          const idx = voxelIndex(cx, y, cz, size);
          const ic = interiorClass[idx]!;
          const h = shelterHeadroom[idx]!;

          if (ic === 2) bin.enclosedCount++;
          else bin.semiOpenCount++;

          if (h < bin.minHeadroom) bin.minHeadroom = h;
          bin.ceilYs.push(Math.min(size.y - 1, y + h));
          if (shelterAboveCap[idx] === 1) bin.aboveCapCount++;

          const curSpec = presence[idx] === VoxelPresence.BLOCK ? palette[paletteIndices[idx]!]! : null;
          const hasFuncHere =
            (curSpec !== null && (isFunctionalBlock(curSpec.blockId) || isRail(curSpec.blockId) || isDoor(curSpec.blockId))) ||
            beByPos.has(posKey(cx, y, cz));
          if (hasFuncHere) bin.functionalCount++;

          const floorIdx = voxelIndex(cx, y - 1, cz, size);
          if (presence[floorIdx] === VoxelPresence.BLOCK) {
            bin.totalFloorCount++;
            const floorId = palette[paletteIndices[floorIdx]!]!.blockId;
            if (floorId.includes("glass")) {
              bin.glazingFloorCount++;
              updateBounds(bin.glazingB, cx, y - 1, cz);
            }
            const flRawCid = clusterOfVoxel[floorIdx]!;
            if (flRawCid !== -1) {
              const fid = rawToFinalId.get(flRawCid);
              if (fid) clusterVotes.set(fid, (clusterVotes.get(fid) ?? 0) + 1);
            }
          }
          updateBounds(bin.b, cx, y, cz);

          for (const { dx, dz } of HORIZ_DIRS) {
            const nx = cx + dx, nz = cz + dz;
            if (nx < 0 || nx >= size.x || nz < 0 || nz >= size.z) continue;
            const n2 = nz * size.x + nx;
            if (compVis2d[n2] === 1) continue;
            if (interiorClass[voxelIndex(nx, y, nz, size)]! > 0) {
              compVis2d[n2] = 1;
              q2d[cqt++] = n2;
            }
          }
        }

        const totalHere = bin.enclosedCount + bin.semiOpenCount;
        const compSpanX = bin.b.maxX - bin.b.minX + 1;
        const compSpanZ = bin.b.maxZ - bin.b.minZ + 1;
        // Filter out 1-block-wide dead structural hull/bulkhead slits that contain zero functional blocks or doors
        if (Math.min(compSpanX, compSpanZ) <= 1 && bin.functionalCount === 0) continue;

        if (totalHere >= 6 || (totalHere >= 4 && bin.functionalCount > 0)) {
          const skylightRatio = bin.totalFloorCount > 0 ? bin.glazingFloorCount / bin.totalFloorCount : 0;
          bin.isSkylight = bin.totalFloorCount >= 4 && bin.glazingFloorCount >= 4 && skylightRatio >= 0.40;
          if (clusterVotes.size > 0) {
            bin.clusterId = [...clusterVotes.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
          }
          const groupKey = `${bin.clusterId ?? "global"}|${bin.isSkylight ? "sky" : "solid"}`;
          const existing = layerDeckGroups.get(groupKey);
          if (!existing) {
            layerDeckGroups.set(groupKey, bin);
          } else {
            existing.enclosedCount += bin.enclosedCount;
            existing.semiOpenCount += bin.semiOpenCount;
            if (bin.minHeadroom < existing.minHeadroom) existing.minHeadroom = bin.minHeadroom;
            for (const cy of bin.ceilYs) existing.ceilYs.push(cy);
            existing.aboveCapCount += bin.aboveCapCount;
            existing.functionalCount += bin.functionalCount;
            existing.glazingFloorCount += bin.glazingFloorCount;
            existing.totalFloorCount += bin.totalFloorCount;
            if (bin.glazingB.minX <= bin.glazingB.maxX) {
              updateBounds(existing.glazingB, bin.glazingB.minX, bin.glazingB.minY, bin.glazingB.minZ);
              updateBounds(existing.glazingB, bin.glazingB.maxX, bin.glazingB.maxY, bin.glazingB.maxZ);
            }
            updateBounds(existing.b, bin.b.minX, bin.b.minY, bin.b.minZ);
            updateBounds(existing.b, bin.b.maxX, bin.b.maxY, bin.b.maxZ);
          }
        }
      }
    }

    for (const bin of layerDeckGroups.values()) {
      bin.ceilYs.sort((a, b) => a - b);
      const medCeil = bin.ceilYs[Math.floor(bin.ceilYs.length / 2)] ?? (y + 2);
      bin.b.maxY = Math.max(y + 2, medCeil);
      storyBins.push(bin);
    }
  }

  // Signal 3: Pick story local peaks per building deck family (`clusterId + isSkylight`),
  // absorbing 1-2 block hull ledges/step cavities into the main deck while preserving independent pavilions/wings!
  const xzOverlaps = (a: StoryBin["b"], b: StoryBin["b"]): boolean =>
    a.minX <= b.maxX && a.maxX >= b.minX && a.minZ <= b.maxZ && a.maxZ >= b.minZ;
  const xzOverlapsBounds = (a: StoryBin["b"], b: Bounds3): boolean =>
    a.minX <= b.max.x && a.maxX >= b.min.x && a.minZ <= b.max.z && a.maxZ >= b.min.z;
  const sameDeckFamily = (a: StoryBin, b: StoryBin): boolean =>
    a.isSkylight === b.isSkylight &&
    (a.clusterId && b.clusterId ? a.clusterId === b.clusterId : xzOverlaps(a.b, b.b));

  const stories: SkeletonHabitableStory[] = [];
  for (const sb of storyBins) {
    const area = sb.enclosedCount + sb.semiOpenCount;
    if (area < 6 && sb.functionalCount === 0) continue;

    // Suppress step-noise / hollow hull pockets adjacent to a larger main deck in the same building cluster
    let suppressedByAdjPeak = false;
    for (const other of storyBins) {
      if (other === sb) continue;
      if (!sameDeckFamily(sb, other)) continue;
      const otherArea = other.enclosedCount + other.semiOpenCount;
      const dy = Math.abs(other.yFloor - sb.yFloor);
      if (dy === 1 && (otherArea > area || (otherArea === area && other.yFloor < sb.yFloor))) {
        suppressedByAdjPeak = true;
        break;
      }
      if (dy === 2 && sb.functionalCount === 0 && otherArea >= area * 3) {
        suppressedByAdjPeak = true;
        break;
      }
    }
    if (suppressedByAdjPeak) continue;

    const medCeilY = sb.ceilYs.length > 0 ? sb.ceilYs[Math.floor(sb.ceilYs.length / 2)]! : sb.yFloor + 2;
    const skylightRatio = sb.totalFloorCount > 0 ? sb.glazingFloorCount / sb.totalFloorCount : 0;
    const isSkylightDeck = sb.isSkylight;
    const floorTagMeta = isSkylightDeck
      ? {
          floorTag: "skylight_deck" as const,
          skylightRatio: Number(skylightRatio.toFixed(2)),
          ...(sb.glazingB.minX <= sb.glazingB.maxX ? { skylightBounds: toBounds(sb.glazingB) } : {}),
        }
      : {};
    const ceilingStatus: "confirmed" | "above_scan_cap" =
      sb.aboveCapCount > 0 ? "above_scan_cap" : "confirmed";

    // Avoid duplicate adjacent stories ONLY against the same building deck family,
    // AND filter tiny empty (`functionalCount === 0, area <= 16`) side-pod pockets nested inside a massive overlapping main deck
    const overlapIdx = stories.findIndex(
      (prev) =>
        ((prev.floorTag === "skylight_deck") === isSkylightDeck &&
          (sb.clusterId && prev.clusterId ? sb.clusterId === prev.clusterId : xzOverlapsBounds(sb.b, prev.bounds)) &&
          (sb.yFloor - prev.yFloor <= 1 ||
            (sb.yFloor - prev.yFloor <= 2 && area < prev.area * 0.45 && sb.functionalCount === 0))) ||
        (!isSkylightDeck &&
          sb.functionalCount === 0 &&
          area <= 16 &&
          xzOverlapsBounds(sb.b, prev.bounds) &&
          sb.yFloor >= prev.yFloor &&
          sb.yFloor <= prev.ceilingY &&
          prev.area >= area * 10),
    );
    if (overlapIdx !== -1) {
      const prev = stories[overlapIdx]!;
      if (area > prev.area) {
        stories[overlapIdx] = {
          storyId: prev.storyId,
          yFloor: sb.yFloor,
          ceilingY: medCeilY,
          headroomMin: sb.minHeadroom === 65535 ? 2 : sb.minHeadroom,
          bounds: toBounds(sb.b),
          area,
          enclosure: sb.enclosedCount >= sb.semiOpenCount ? "enclosed" : "semi_open",
          functionalCount: sb.functionalCount,
          ceilingStatus,
          ...(sb.clusterId ? { clusterId: sb.clusterId } : {}),
          ...floorTagMeta,
        };
      }
      continue;
    }

    stories.push({
      storyId: `s${stories.length + 1}`,
      yFloor: sb.yFloor,
      ceilingY: medCeilY,
      headroomMin: sb.minHeadroom === 65535 ? 2 : sb.minHeadroom,
      bounds: toBounds(sb.b),
      area,
      enclosure: sb.enclosedCount >= sb.semiOpenCount ? "enclosed" : "semi_open",
      functionalCount: sb.functionalCount,
      ceilingStatus,
      ...(sb.clusterId ? { clusterId: sb.clusterId } : {}),
      ...floorTagMeta,
    });
  }

  // Build leak-proof `trueExteriorAir`: 3D BFS from all 6 schematic outer faces, blocked by
  // solid/glass/door walls AND enclosed interior columns (prevents interior air from polluting facades!)
  const enclosedAirBlock = new Uint8Array(vol);
  for (let i = 0; i < vol; i++) {
    if (interiorClass[i] !== 2) continue;
    const h = shelterHeadroom[i]!;
    const { x, y, z } = coordsFromIndex(i, size);
    for (let dy = 0; dy < h && y + dy < size.y; dy++) {
      enclosedAirBlock[voxelIndex(x, y + dy, z, size)] = 1;
    }
  }
  const trueExteriorAir = new Uint8Array(vol);
  {
    let qhExt = 0, qtExt = 0;
    const isExtPassable = (idx: number): boolean => {
      if (enclosedAirBlock[idx] === 1) return false;
      if (presence[idx] !== VoxelPresence.BLOCK) return true;
      const spec = palette[paletteIndices[idx]!]!;
      if (isDoor(spec.blockId) || spec.blockId.includes("glass")) return false;
      if (isWalkthroughThreshold(spec.blockId) || isNatLeafMask[idx] === 1) return true;
      const phys = getBlockPhysics(snapshot, spec);
      return !phys.occludes && !phys.isFaceSturdySide;
    };
    for (let y = 0; y < size.y; y++) {
      for (let z = 0; z < size.z; z++) {
        for (let x = 0; x < size.x; x++) {
          if (x !== 0 && x !== size.x - 1 && y !== 0 && y !== size.y - 1 && z !== 0 && z !== size.z - 1) continue;
          const idx = voxelIndex(x, y, z, size);
          if (trueExteriorAir[idx] === 0 && isExtPassable(idx)) {
            trueExteriorAir[idx] = 1;
            queue[qtExt++] = idx;
          }
        }
      }
    }
    while (qhExt < qtExt) {
      const cur = queue[qhExt++]!;
      const { x, y, z } = coordsFromIndex(cur, size);
      for (const [dx, dy, dz] of DIRS6) {
        const nx = x + dx, ny = y + dy, nz = z + dz;
        if (nx < 0 || ny < 0 || nz < 0 || nx >= size.x || ny >= size.y || nz >= size.z) continue;
        const ni = voxelIndex(nx, ny, nz, size);
        if (trueExteriorAir[ni] === 0 && isExtPassable(ni)) {
          trueExteriorAir[ni] = 1;
          queue[qtExt++] = ni;
        }
      }
    }
  }

  // Step G: Orthogonal FacadePatch[] for top major clusters (strictly against trueExteriorAir!)
  const facades: SkeletonFacadePatch[] = [];
  const topologyEdges: TopologyEdge[] = [];
  const doorElevMap = new Map<number, { count: number; facings: Set<HorizontalDir> }>();

  const recordDoorElev = (y: number, dir?: HorizontalDir) => {
    const cur = doorElevMap.get(y) ?? { count: 0, facings: new Set<HorizontalDir>() };
    cur.count++;
    if (dir) cur.facings.add(dir);
    doorElevMap.set(y, cur);
  };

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
      const seenDoorKeys = new Set<string>();

      for (let y = cMin.y; y <= cMax.y; y++) {
        for (let z = cMin.z; z <= cMax.z; z++) {
          for (let x = cMin.x; x <= cMax.x; x++) {
            const idx = voxelIndex(x, y, z, size);
            if (clusterOfVoxel[idx] !== clusterRawIdx) continue;
            const spec = palette[paletteIndices[idx]!]!;
            const phys = getBlockPhysics(snapshot, spec);
            const isDoorBlock = isDoor(spec.blockId);
            if (!phys.occludes && !spec.blockId.includes("glass") && !isDoorBlock) continue;

            // Leak-proof exterior check: outward cell (or y+1 above threshold stair for doors) must be OOB or trueExteriorAir!
            const ox = x + dx, oz = z + dz;
            const outInBounds = ox >= 0 && ox < size.x && oz >= 0 && oz < size.z;
            const outIsExterior = !outInBounds || trueExteriorAir[voxelIndex(ox, y, oz, size)] === 1;
            const outUpperIsExterior =
              isDoorBlock &&
              y + 1 < size.y &&
              (!outInBounds || trueExteriorAir[voxelIndex(ox, y + 1, oz, size)] === 1);
            if (!outIsExterior && !outUpperIsExterior) continue;

            // For doors, ensure the door belongs to the outward axis perpendicular to its leaf (avoids cross-axis pollution!)
            if (isDoorBlock && spec.properties.half !== "upper") {
              const df = spec.properties.facing as HorizontalDir | undefined;
              const opp: Record<HorizontalDir, HorizontalDir> = { north: "south", south: "north", east: "west", west: "east" };
              const matchesAxis = !df || df === dir || opp[df] === dir;
              if (matchesAxis) {
                const dk = posKey(x, y, z);
                if (!seenDoorKeys.has(dk)) {
                  seenDoorKeys.add(dk);
                  doorCoords.push({ x, y, z });
                  doorDirs.add(dir);
                  recordDoorElev(y, dir);
                }
              }
            }

            // Exclude stairs/slabs from inflating facade wall bounds if not full wall/glass/door
            if (phys.isFaceSturdySide || spec.blockId.includes("glass") || isDoorBlock) {
              wallVoxels++;
              updateBounds(fb, x, y, z);
            }

            // Outward 1..2 block obstacle check (hillside / adjacent building)
            for (const step of [1, 2]) {
              const bx = x + dx * step, bz = z + dz * step;
              if (bx >= 0 && bx < size.x && bz >= 0 && bz < size.z) {
                const bi = voxelIndex(bx, y, bz, size);
                if (presence[bi] === VoxelPresence.BLOCK && clusterOfVoxel[bi] !== clusterRawIdx && isNatLeafMask[bi] === 0 && !isWalkthroughThreshold(palette[paletteIndices[bi]!]!.blockId)) {
                  blockedSamples++;
                  break;
                }
              }
            }

            // Inward 1..2 block clearance & TRUE functional attachment check (excludes roof stairs!)
            for (const depth of [1, 2]) {
              const ix = x - dx * depth, iz = z - dz * depth;
              if (ix < 0 || ix >= size.x || iz < 0 || iz >= size.z) continue;
              const ii = voxelIndex(ix, y, iz, size);
              if (presence[ii] !== VoxelPresence.BLOCK) continue;
              const ispec = palette[paletteIndices[ii]!]!;
              if (isFunctionalBlock(ispec.blockId)) {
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

    const unblockedFaces = faceCandidates
      .filter((f) => !f.blockedOutward)
      .sort((a, b) => b.wallVoxels - a.wallVoxels);
    const maxWallVoxels = unblockedFaces[0]?.wallVoxels ?? 0;
    const tiedWidestCount =
      maxWallVoxels > 0 ? unblockedFaces.filter((f) => f.wallVoxels === maxWallVoxels).length : 0;
    // Honest heuristic (Codex C4): never crown an arbitrary side "primary" when doorless walls are tied!
    const widestUnblocked = tiedWidestCount === 1 ? unblockedFaces[0]?.facing : undefined;
    const facadeGuessBasis: "door_verified" | "largest_unblocked_wall" =
      doorDirs.size > 0 ? "door_verified" : "largest_unblocked_wall";

    for (const fc of faceCandidates) {
      const isTiedWidestNoDoors =
        doorDirs.size === 0 && !fc.blockedOutward && tiedWidestCount > 1 && fc.wallVoxels === maxWallVoxels;
      const prominence: FacadeProminence =
        fc.doorCoords.length > 0 || (doorDirs.size === 0 && widestUnblocked !== undefined && fc.facing === widestUnblocked)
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
        facadeGuessBasis,
        ...(isTiedWidestNoDoors ? { prominenceAmbiguous: true } : {}),
        blockedOutwardFaces,
        attachedFunctionalCount: fc.attachedFunctionalCount,
        doorCoords: fc.doorCoords,
      });
      if (fc.attachedFunctionalCount > 0 && fc.innerClearanceMin === 0) {
        topologyEdges.push({
          kind: "HOSTED_ON",
          fromId: fid,
          toId: c.clusterId,
          detail: `${fc.attachedFunctionalCount} functional blocks directly behind ${fc.facing} facade (innerClearance=0)`,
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

  // Step H: Pure Objective BoundaryContextSummary (ZERO groundY guessing! Codex C7 lava/path/rail-port precision)
  const croppedEdges: HorizontalDir[] = [];
  if (activeB.minZ === 0) croppedEdges.push("north");
  if (activeB.maxZ === size.z - 1) croppedEdges.push("south");
  if (activeB.maxX === size.x - 1) croppedEdges.push("east");
  if (activeB.minX === 0) croppedEdges.push("west");

  type RawBoundaryCutKind = "rail" | "path_or_road" | "water" | "lava" | "cavity" | "manmade";
  interface CutAccumulator {
    edge: HorizontalDir;
    kind: RawBoundaryCutKind;
    minY: number;
    maxY: number;
    count: number;
    span: { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number };
    pos?: Vec3;
    railPort?: SkeletonRailCutPort;
  }

  let natTerrMinY = 1e9, natTerrMaxY = -1e9, natTerrCount = 0;
  const natTerrEdges = new Set<HorizontalDir>();
  const cutMap = new Map<string, CutAccumulator>();
  const railCutPorts: SkeletonRailCutPort[] = [];
  const addCut = (
    edge: HorizontalDir,
    kind: RawBoundaryCutKind,
    x: number,
    y: number,
    z: number,
    uniqueKeySuffix?: string,
    railPort?: SkeletonRailCutPort,
  ) => {
    const k = uniqueKeySuffix ? `${edge}:${kind}:${uniqueKeySuffix}` : `${edge}:${kind}`;
    const cur = cutMap.get(k) ?? {
      edge,
      kind,
      minY: y,
      maxY: y,
      count: 0,
      span: { minX: x, minY: y, minZ: z, maxX: x, maxY: y, maxZ: z },
      ...(railPort ? { pos: railPort.pos, railPort } : {}),
    };
    if (y < cur.minY) cur.minY = y;
    if (y > cur.maxY) cur.maxY = y;
    updateBounds(cur.span, x, y, z);
    cur.count++;
    cutMap.set(k, cur);
  };

  const oppHorizDir: Readonly<Record<HorizontalDir, HorizontalDir>> = {
    north: "south",
    south: "north",
    east: "west",
    west: "east",
  };
  const classifyRailSlope = (edge: HorizontalDir, shape?: string): "flat" | "ascending" | "descending" => {
    if (!shape) return "flat";
    if (shape === `ascending_${edge}`) return "ascending";
    if (shape === `ascending_${oppHorizDir[edge]}`) return "descending";
    return "flat";
  };

  for (let y = 0; y < size.y; y++) {
    for (let z = 0; z < size.z; z++) {
      for (let x = 0; x < size.x; x++) {
        const onN = z === 0, onS = z === size.z - 1, onW = x === 0, onE = x === size.x - 1, onB = y === 0;
        if (!onN && !onS && !onW && !onE && !onB) continue;
        const idx = voxelIndex(x, y, z, size);
        if (isTerrainMask[idx] === 1 && isArchMask[idx] === 0) {
          natTerrCount++;
          if (y < natTerrMinY) natTerrMinY = y;
          if (y > natTerrMaxY) natTerrMaxY = y;
          if (onN) natTerrEdges.add("north");
          if (onS) natTerrEdges.add("south");
          if (onE) natTerrEdges.add("east");
          if (onW) natTerrEdges.add("west");
        }
        const edgesHere: HorizontalDir[] = [];
        if (onN) edgesHere.push("north");
        if (onS) edgesHere.push("south");
        if (onE) edgesHere.push("east");
        if (onW) edgesHere.push("west");
        if (edgesHere.length === 0) continue;

        if (presence[idx] === VoxelPresence.BLOCK) {
          const spec = palette[paletteIndices[idx]!]!;
          const bid = spec.blockId;
          const aboveAir = y + 1 >= size.y || presence[voxelIndex(x, y + 1, z, size)] !== VoxelPresence.BLOCK;
          if (isRail(bid)) {
            for (const e of edgesHere) {
              const shape = spec.properties.shape;
              const slope = classifyRailSlope(e, shape);
              const port: SkeletonRailCutPort = {
                edge: e,
                pos: { x, y, z },
                blockId: bid,
                ...(shape ? { shape } : {}),
                direction: e,
                slope,
                requiredClearanceY: slope === "flat" ? 2 : 3,
              };
              railCutPorts.push(port);
              // Keep distinct parallel rail ports separate instead of collapsing them into count=2!
              addCut(e, "rail", x, y, z, `${x},${y},${z}`, port);
            }
          } else if (
            (bid === "minecraft:dirt_path" ||
              bid === "minecraft:grass_path" ||
              bid === "minecraft:gravel" ||
              bid === "minecraft:coarse_dirt") &&
            aboveAir
          ) {
            for (const e of edgesHere) addCut(e, "path_or_road", x, y, z);
          } else if (bid === "minecraft:water") {
            for (const e of edgesHere) addCut(e, "water", x, y, z);
          } else if (bid === "minecraft:lava") {
            // Codex C7: NEVER label lava edges as "water"! Emit "lava" explicitly.
            for (const e of edgesHere) addCut(e, "lava", x, y, z);
          } else if (isArchMask[idx] === 1 && !isPassableCavityBlock(bid)) {
            for (const e of edgesHere) addCut(e, "manmade", x, y, z);
          }
        } else if (interiorClass[idx]! > 0 || visitedAir[idx] === 1) {
          for (const e of edgesHere) addCut(e, "cavity", x, y, z);
        }
      }
    }
  }

  const keptCuts = [...cutMap.values()].filter(
    (c) =>
      c.kind === "rail" ||
      (c.kind === "path_or_road" && c.count >= 2) ||
      (c.kind === "lava" && c.count >= 2) ||
      c.count >= 4,
  );
  const cutKindPriority = (kind: RawBoundaryCutKind): number =>
    kind === "rail" ? 0 : kind === "lava" ? 1 : kind === "path_or_road" ? 2 : kind === "water" ? 3 : 4;
  keptCuts.sort(
    (a, b) =>
      cutKindPriority(a.kind) - cutKindPriority(b.kind) ||
      b.count - a.count ||
      a.edge.localeCompare(b.edge) ||
      (a.pos?.x ?? a.span.minX) - (b.pos?.x ?? b.span.minX) ||
      (a.pos?.z ?? a.span.minZ) - (b.pos?.z ?? b.span.minZ),
  );
  const fluidCutInterfaces: SkeletonFluidCutInterface[] = keptCuts
    .filter((c): c is CutAccumulator & { kind: "water" | "lava" } => c.kind === "water" || c.kind === "lava")
    .map((c) => ({
      edge: c.edge,
      medium: c.kind,
      yRange: [c.minY, c.maxY] as const,
      count: c.count,
      span: toBounds(c.span),
    }));

  const boundaryContext: SkeletonBoundaryContextSummary = {
    croppedEdges,
    ...(natTerrCount > 0 ? { boundaryNaturalTerrain: { yRange: [natTerrMinY, natTerrMaxY] as const, count: natTerrCount, edges: [...natTerrEdges] } } : {}),
    doorElevations: [...doorElevMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([y, v]) => ({ y, count: v.count, facings: [...v.facings] })),
    boundaryCutInterfaces: keptCuts
      .slice(0, 24)
      .map(
        (c) =>
          ({
            edge: c.edge,
            kind: c.kind,
            yRange: [c.minY, c.maxY] as const,
            count: c.count,
            span: toBounds(c.span),
            ...(c.railPort ? { railPort: c.railPort } : {}),
          }) as unknown as BoundaryContextSummary["boundaryCutInterfaces"][number],
      ),
    ...(railCutPorts.length > 0 ? { railCutPorts } : {}),
    ...(fluidCutInterfaces.length > 0 ? { fluidCutInterfaces } : {}),
  };

  const truncatedClusters = Math.max(0, clusters.length - 12);
  const facadesOmittedClusterIds = clusters.slice(12).map((c) => c.clusterId);
  const effectiveNaturalBlockCount = Math.max(0, natMasks.naturalBlockCount - rescuedNaturalCount);
  const naturalRatio = Number((effectiveNaturalBlockCount / Math.max(1, natMasks.totalNonAirCount)).toFixed(3));
  const styleDna = computeStyleDna(ir, natMasks, options, isArchMask);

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
    stories,
    boundaryContext,
    styleDna,
    ...(truncatedClusters > 0 ? { truncatedClusters, facadesOmittedClusterIds } : {}),
    truncatedClusterCount: truncatedClusters,
    ...(fallbackNote ? { fallbackNote } : {}),
    ...(normalizedDim ? { dimensionId: normalizedDim } : {}),
    ...(options.dimensionId !== undefined || options.hasSkyLight !== undefined ? { hasSkyLight: effectiveHasSkyLight } : {}),
    naturalRatio,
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

  const extSkel = skel as SkeletonTopologyJSON;
  const compact = {
    schemaVer: skel.schemaVer,
    dataVersion: skel.dataVersion,
    size: `${skel.size.x}x${skel.size.y}x${skel.size.z}`,
    schematicBounds: shortB(skel.schematicBounds),
    activeBuiltBounds: shortB(skel.activeBuiltBounds),
    verticalTiers: skel.verticalTiers.slice(0, 16).map((t) =>
      t.bounds
        ? `Y${t.yMin}-${t.yMax}(X:${t.bounds.minX}..${t.bounds.maxX},Z:${t.bounds.minZ}..${t.bounds.maxZ},dom:${(t.dominantBlock ?? "").replace(/^minecraft:/, "")})`
        : `Y${t.yMin}-${t.yMax}(area~${t.footprintArea})`,
    ),
    ...(extSkel.stories && extSkel.stories.length > 0
      ? {
          stories: extSkel.stories.map((s) => ({
            id: s.storyId,
            yFloor: s.yFloor,
            ceilY: s.ceilingY,
            headroom: s.headroomMin,
            area: s.area,
            enclosure: s.enclosure,
            bbox: shortB(s.bounds),
            ...(s.ceilingStatus === "above_scan_cap" ? { ceilingStatus: s.ceilingStatus } : {}),
            ...(s.floorTag
              ? {
                  floorTag: s.floorTag,
                  skylightRatio: s.skylightRatio,
                  ...(s.skylightBounds ? { skylightBounds: shortB(s.skylightBounds) } : {}),
                }
              : {}),
            ...(s.functionalCount > 0 ? { func: s.functionalCount } : {}),
          })),
        }
      : {}),
    ...(skel.boundaryContext ? { boundaryContext: skel.boundaryContext } : {}),
    ...(skel.styleDna ? { styleDna: skel.styleDna } : {}),
    ...(skel.truncatedClusters ? { truncatedClusters: skel.truncatedClusters } : {}),
    ...(extSkel.truncatedClusterCount !== undefined && extSkel.truncatedClusterCount > 0
      ? { truncatedClusterCount: extSkel.truncatedClusterCount }
      : {}),
    ...(extSkel.facadesOmittedClusterIds && extSkel.facadesOmittedClusterIds.length > 0
      ? { facadesOmittedClusterIds: extSkel.facadesOmittedClusterIds }
      : {}),
    ...(extSkel.fallbackNote ? { fallbackNote: extSkel.fallbackNote } : {}),
    ...(extSkel.dimensionId ? { dimensionId: extSkel.dimensionId } : {}),
    ...(extSkel.hasSkyLight !== undefined ? { hasSkyLight: extSkel.hasSkyLight } : {}),
    ...(skel.naturalRatio !== undefined ? { naturalRatio: skel.naturalRatio } : {}),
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
    facades: extSkel.facades.map((f) => ({
      id: f.id,
      prominence: f.prominence,
      ...(f.facadeGuessBasis ? { facadeGuessBasis: f.facadeGuessBasis } : {}),
      ...(f.prominenceAmbiguous ? { prominenceAmbiguous: true } : {}),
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
    probeHint: "Use inspect_space (mode: 'probe'|'slice'|'locks'|'trace'|'query'|'point') to inspect exact coordinates, properties & locks.",
  };
  return JSON.stringify(compact, null, 2);
}
