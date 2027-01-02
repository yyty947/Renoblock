import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import zlib from "node:zlib";
import * as NBT from "nbtify";
import {
  encodeWorldMapTileBinary,
  makeBlockState,
  normalizeDimensionId,
  parseStateStr,
  WORLD_MAP_ELIG_EMPTY,
  WORLD_MAP_ELIG_GREEN,
  WORLD_MAP_ELIG_RED,
  WORLD_MAP_ELIG_YELLOW,
  WORLD_MAP_EMPTY_HEIGHT,
  WORLD_MAP_TILE_SIZE,
  type BlockStateSpec,
  type DimensionId,
  type WorldMapRenderMode,
  type WorldMapTileData,
  type WorldMapZoomLevel,
} from "@renoblock/contracts";
import { DecompressionLimitError } from "./gzip.js";
import {
  classifyDecodedChunkEligibility,
  resolveDimensionSubdirs,
} from "./mca-reader.js";
import {
  getBlockPhysics,
  isCanonicalAirBlockId,
  loadVersionSnapshotOrFallbackReadOnly,
  type McVersionSnapshot,
} from "./snapshot.js";
import {
  getWorldDimensionYRange,
  readWorldMapLevelMetadata,
} from "./world-map-scanner.js";

const MCA_LOCATION_HEADER_BYTES = 4096;
const MCA_FULL_HEADER_BYTES = 8192;
const MCA_SECTOR_BYTES = 4096;
const DEFAULT_MAX_CHUNK_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
const LIGHT_ARRAY_BYTES = 2048;
const MAX_WATER_DEPTH_SCAN = 48;
const MAX_GLASS_HOPS = 2;
const MAX_GLASS_VERTICAL_SCAN = 48;
const LIGHT_HALO_RADIUS = 15;
const SYNTH_SUBBLOCK_CHUNKS = 4;

const DIRS6: readonly (readonly [number, number, number])[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

// ---------------------------------------------------------------------------
// Public Structural Visual Interface (ZERO dependency on @renoblock/render!)
// ---------------------------------------------------------------------------

export interface WorldMapBlockVisual {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
  /** 0 = flat color fallback, 1..N = atlas layer */
  readonly topTexIndex: number;
  /** 0..15 light emission */
  readonly emission: number;
  readonly kind: "solid" | "air" | "water" | "glass" | "seagrass" | "foliage";
}

export type WorldMapVisualResolver = (
  blockId: string,
  biomeId: string,
  properties?: Readonly<Record<string, string>>,
) => WorldMapBlockVisual;

export interface RenderWorldMapTileOptions {
  readonly worldDir: string;
  readonly dimensionId?: DimensionId | string;
  readonly dataVersion?: number;
  readonly tileX: number;
  readonly tileZ: number;
  readonly zoomLevel: WorldMapZoomLevel;
  readonly tileSize?: number;
  readonly mode?: WorldMapRenderMode;
  readonly cutY?: number;
  readonly visualResolver?: WorldMapVisualResolver;
  /**
   * Sparse uncommitted world deltas keyed by `"x,y,z"` -> canonical state string or `null` (air).
   * Applied on top of decoded disk chunks BEFORE surface/cave/slice scanning & synthesized light!
   */
  readonly uncommittedDeltas?: ReadonlyMap<string, string | null>;
  /** Include `topTexMeta` (`Uint16Array`) when `zoomLevel === 1`. Default `true`. */
  readonly includeTopTex?: boolean;
  /** If true, seagrass/kelp stops seabed depth scan instead of softly tinting. Default `false`. */
  readonly opaqueSeagrass?: boolean;
  readonly maxChunkDecompressedBytes?: number;
  /** Cooperative cancellation hook checked every 8 chunks and before light synthesis. */
  readonly shouldCancel?: () => boolean;
}

export class WorldMapTileCancelledError extends Error {
  readonly code = "TILE_CANCELLED_PREEMPTED" as const;
  constructor(message = "World map tile render cancelled (preempted)") {
    super(message);
    this.name = "WorldMapTileCancelledError";
  }
}

export interface RenderWorldMapTileResult {
  readonly tile: WorldMapTileData;
  readonly binary: Uint8Array;
  readonly dimensionId: DimensionId;
  readonly mode: WorldMapRenderMode;
  readonly sampledChunkCount: number;
  readonly populatedPixelCount: number;
  readonly synthesizedChunkCount: number;
  readonly elapsedMs: number;
}

// ---------------------------------------------------------------------------
// Default Vanilla Fallback Visual Resolver (Unit Tests & Missing Textures)
// ---------------------------------------------------------------------------

interface BiomeTintTriple {
  readonly grass: readonly [number, number, number];
  readonly foliage: readonly [number, number, number];
  readonly water: readonly [number, number, number];
}

const DEFAULT_BIOME_TINT: BiomeTintTriple = {
  grass: [145, 189, 89],
  foliage: [119, 171, 47],
  water: [63, 118, 228],
};

const BIOME_TINTS: Readonly<Record<string, BiomeTintTriple>> = {
  "minecraft:plains": DEFAULT_BIOME_TINT,
  "minecraft:sunflower_plains": DEFAULT_BIOME_TINT,
  "minecraft:forest": { grass: [121, 192, 90], foliage: [89, 174, 48], water: [63, 118, 228] },
  "minecraft:flower_forest": { grass: [121, 192, 90], foliage: [89, 174, 48], water: [63, 118, 228] },
  "minecraft:birch_forest": { grass: [136, 187, 103], foliage: [107, 169, 65], water: [63, 118, 228] },
  "minecraft:old_growth_birch_forest": { grass: [136, 187, 103], foliage: [107, 169, 65], water: [63, 118, 228] },
  "minecraft:dark_forest": { grass: [80, 122, 50], foliage: [89, 174, 48], water: [63, 118, 228] },
  "minecraft:taiga": { grass: [134, 183, 131], foliage: [104, 164, 100], water: [63, 118, 228] },
  "minecraft:old_growth_pine_taiga": { grass: [134, 184, 127], foliage: [104, 165, 95], water: [63, 118, 228] },
  "minecraft:old_growth_spruce_taiga": { grass: [134, 183, 131], foliage: [104, 164, 100], water: [63, 118, 228] },
  "minecraft:snowy_taiga": { grass: [128, 180, 151], foliage: [96, 161, 123], water: [61, 87, 214] },
  "minecraft:snowy_plains": { grass: [128, 180, 151], foliage: [96, 161, 123], water: [63, 118, 228] },
  "minecraft:ice_spikes": { grass: [128, 180, 151], foliage: [96, 161, 123], water: [63, 118, 228] },
  "minecraft:swamp": { grass: [106, 112, 57], foliage: [106, 112, 57], water: [97, 123, 100] },
  "minecraft:mangrove_swamp": { grass: [106, 112, 57], foliage: [141, 177, 39], water: [58, 122, 106] },
  "minecraft:jungle": { grass: [89, 201, 60], foliage: [48, 187, 11], water: [63, 118, 228] },
  "minecraft:sparse_jungle": { grass: [100, 199, 63], foliage: [62, 184, 15], water: [63, 118, 228] },
  "minecraft:bamboo_jungle": { grass: [89, 201, 60], foliage: [48, 187, 11], water: [63, 118, 228] },
  "minecraft:savanna": { grass: [191, 183, 85], foliage: [174, 164, 42], water: [63, 118, 228] },
  "minecraft:savanna_plateau": { grass: [191, 183, 85], foliage: [174, 164, 42], water: [63, 118, 228] },
  "minecraft:desert": { grass: [191, 183, 85], foliage: [174, 164, 42], water: [63, 118, 228] },
  "minecraft:badlands": { grass: [144, 129, 77], foliage: [158, 129, 77], water: [63, 118, 228] },
  "minecraft:wooded_badlands": { grass: [144, 129, 77], foliage: [158, 129, 77], water: [63, 118, 228] },
  "minecraft:eroded_badlands": { grass: [144, 129, 77], foliage: [158, 129, 77], water: [63, 118, 228] },
  "minecraft:warm_ocean": { grass: [142, 185, 113], foliage: [113, 167, 77], water: [67, 213, 238] },
  "minecraft:lukewarm_ocean": { grass: [142, 185, 113], foliage: [113, 167, 77], water: [69, 173, 242] },
  "minecraft:deep_lukewarm_ocean": { grass: [142, 185, 113], foliage: [113, 167, 77], water: [69, 173, 242] },
  "minecraft:ocean": { grass: [142, 185, 113], foliage: [113, 167, 77], water: [63, 118, 228] },
  "minecraft:deep_ocean": { grass: [142, 185, 113], foliage: [113, 167, 77], water: [63, 118, 228] },
  "minecraft:cold_ocean": { grass: [142, 185, 113], foliage: [113, 167, 77], water: [61, 87, 214] },
  "minecraft:deep_cold_ocean": { grass: [142, 185, 113], foliage: [113, 167, 77], water: [61, 87, 214] },
  "minecraft:frozen_ocean": { grass: [128, 180, 151], foliage: [96, 161, 123], water: [57, 56, 201] },
  "minecraft:deep_frozen_ocean": { grass: [128, 180, 151], foliage: [96, 161, 123], water: [57, 56, 201] },
  "minecraft:river": DEFAULT_BIOME_TINT,
  "minecraft:frozen_river": { grass: [128, 180, 151], foliage: [96, 161, 123], water: [57, 56, 201] },
  "minecraft:beach": DEFAULT_BIOME_TINT,
  "minecraft:cherry_grove": { grass: [182, 219, 97], foliage: [182, 219, 97], water: [93, 183, 239] },
  "minecraft:pale_garden": { grass: [119, 130, 114], foliage: [135, 141, 118], water: [118, 136, 157] },
  "minecraft:meadow": { grass: [131, 187, 109], foliage: [99, 169, 72], water: [14, 78, 207] },
  "minecraft:mushroom_fields": { grass: [85, 201, 63], foliage: [43, 187, 15], water: [63, 118, 228] },
  "minecraft:nether_wastes": { grass: [191, 183, 85], foliage: [174, 164, 42], water: [63, 118, 228] },
  "minecraft:crimson_forest": { grass: [191, 183, 85], foliage: [174, 164, 42], water: [63, 118, 228] },
  "minecraft:warped_forest": { grass: [191, 183, 85], foliage: [174, 164, 42], water: [63, 118, 228] },
  "minecraft:soul_sand_valley": { grass: [191, 183, 85], foliage: [174, 164, 42], water: [63, 118, 228] },
  "minecraft:basalt_deltas": { grass: [191, 183, 85], foliage: [174, 164, 42], water: [63, 118, 228] },
  "minecraft:the_end": { grass: [142, 185, 113], foliage: [113, 167, 77], water: [63, 118, 228] },
};

const DYE_COLORS: Readonly<Record<string, readonly [number, number, number]>> = {
  white: [234, 236, 237],
  orange: [240, 118, 19],
  magenta: [189, 68, 179],
  light_blue: [58, 175, 217],
  yellow: [248, 198, 39],
  lime: [112, 185, 25],
  pink: [237, 141, 172],
  gray: [62, 68, 71],
  light_gray: [142, 142, 134],
  cyan: [21, 137, 145],
  purple: [121, 42, 172],
  blue: [53, 57, 157],
  brown: [114, 71, 40],
  green: [84, 109, 27],
  red: [161, 39, 34],
  black: [20, 21, 25],
};

const STATIC_BLOCK_COLORS: Readonly<Record<string, readonly [number, number, number]>> = {
  "minecraft:stone": [125, 125, 125],
  "minecraft:cobblestone": [122, 122, 122],
  "minecraft:mossy_cobblestone": [108, 126, 98],
  "minecraft:stone_bricks": [122, 122, 122],
  "minecraft:smooth_stone": [158, 158, 158],
  "minecraft:andesite": [136, 136, 136],
  "minecraft:polished_andesite": [132, 135, 134],
  "minecraft:diorite": [188, 188, 188],
  "minecraft:polished_diorite": [194, 194, 194],
  "minecraft:granite": [149, 103, 85],
  "minecraft:polished_granite": [154, 106, 89],
  "minecraft:deepslate": [80, 80, 82],
  "minecraft:cobbled_deepslate": [77, 77, 80],
  "minecraft:deepslate_bricks": [70, 70, 72],
  "minecraft:tuff": [108, 109, 102],
  "minecraft:calcite": [223, 224, 220],
  "minecraft:dripstone_block": [134, 107, 92],
  "minecraft:bedrock": [86, 86, 86],
  "minecraft:dirt": [134, 96, 67],
  "minecraft:coarse_dirt": [119, 85, 59],
  "minecraft:rooted_dirt": [144, 103, 76],
  "minecraft:podzol": [122, 87, 57],
  "minecraft:mycelium": [111, 98, 101],
  "minecraft:dirt_path": [148, 121, 65],
  "minecraft:farmland": [112, 74, 44],
  "minecraft:mud": [60, 57, 60],
  "minecraft:packed_mud": [142, 106, 79],
  "minecraft:mud_bricks": [137, 103, 79],
  "minecraft:clay": [160, 166, 179],
  "minecraft:gravel": [131, 127, 126],
  "minecraft:sand": [219, 207, 163],
  "minecraft:sandstone": [216, 203, 155],
  "minecraft:red_sand": [190, 102, 33],
  "minecraft:red_sandstone": [186, 99, 29],
  "minecraft:terracotta": [152, 94, 67],
  "minecraft:bricks": [150, 97, 83],
  "minecraft:snow": [249, 254, 254],
  "minecraft:snow_block": [249, 254, 254],
  "minecraft:powder_snow": [248, 253, 253],
  "minecraft:packed_ice": [141, 180, 250],
  "minecraft:blue_ice": [116, 167, 253],
  "minecraft:oak_planks": [162, 130, 78],
  "minecraft:spruce_planks": [114, 84, 48],
  "minecraft:birch_planks": [192, 175, 121],
  "minecraft:jungle_planks": [160, 115, 80],
  "minecraft:acacia_planks": [168, 90, 50],
  "minecraft:dark_oak_planks": [66, 43, 20],
  "minecraft:mangrove_planks": [117, 54, 48],
  "minecraft:cherry_planks": [226, 178, 172],
  "minecraft:pale_oak_planks": [227, 217, 216],
  "minecraft:bamboo_planks": [193, 173, 80],
  "minecraft:crimson_planks": [101, 48, 70],
  "minecraft:warped_planks": [43, 104, 99],
  "minecraft:oak_log": [109, 85, 50],
  "minecraft:spruce_log": [58, 37, 16],
  "minecraft:birch_log": [216, 215, 210],
  "minecraft:dark_oak_log": [60, 46, 26],
  "minecraft:cherry_log": [54, 33, 44],
  "minecraft:spruce_leaves": [77, 112, 77],
  "minecraft:birch_leaves": [116, 152, 76],
  "minecraft:cherry_leaves": [243, 186, 212],
  "minecraft:azalea_leaves": [98, 129, 49],
  "minecraft:flowering_azalea_leaves": [126, 121, 95],
  "minecraft:pale_oak_leaves": [116, 124, 117],
  "minecraft:lava": [232, 106, 24],
  "minecraft:netherrack": [97, 38, 38],
  "minecraft:nether_bricks": [44, 21, 26],
  "minecraft:red_nether_bricks": [69, 7, 9],
  "minecraft:crimson_nylium": [130, 31, 31],
  "minecraft:warped_nylium": [43, 114, 101],
  "minecraft:nether_wart_block": [114, 2, 2],
  "minecraft:warped_wart_block": [22, 119, 121],
  "minecraft:soul_sand": [81, 62, 50],
  "minecraft:soul_soil": [75, 57, 46],
  "minecraft:basalt": [73, 72, 77],
  "minecraft:polished_basalt": [88, 88, 91],
  "minecraft:smooth_basalt": [72, 72, 78],
  "minecraft:blackstone": [42, 35, 40],
  "minecraft:polished_blackstone": [53, 48, 56],
  "minecraft:polished_blackstone_bricks": [48, 42, 49],
  "minecraft:obsidian": [15, 10, 24],
  "minecraft:crying_obsidian": [32, 10, 60],
  "minecraft:glowstone": [228, 198, 115],
  "minecraft:shroomlight": [240, 146, 70],
  "minecraft:sea_lantern": [172, 200, 190],
  "minecraft:lantern": [229, 169, 79],
  "minecraft:soul_lantern": [92, 214, 224],
  "minecraft:torch": [255, 216, 115],
  "minecraft:wall_torch": [255, 216, 115],
  "minecraft:soul_torch": [98, 224, 232],
  "minecraft:soul_wall_torch": [98, 224, 232],
  "minecraft:redstone_lamp": [95, 54, 30],
  "minecraft:magma_block": [142, 63, 31],
  "minecraft:end_stone": [219, 222, 158],
  "minecraft:end_stone_bricks": [218, 224, 162],
  "minecraft:purpur_block": [169, 125, 169],
  "minecraft:quartz_block": [235, 229, 222],
  "minecraft:smooth_quartz": [235, 229, 222],
  "minecraft:iron_block": [220, 220, 220],
  "minecraft:gold_block": [246, 208, 61],
  "minecraft:diamond_block": [98, 237, 228],
  "minecraft:emerald_block": [42, 203, 87],
  "minecraft:copper_block": [192, 107, 79],
  "minecraft:exposed_copper": [161, 125, 103],
  "minecraft:weathered_copper": [108, 153, 110],
  "minecraft:oxidized_copper": [82, 162, 132],
  "minecraft:prismarine": [99, 156, 151],
  "minecraft:dark_prismarine": [51, 91, 75],
  "minecraft:moss_block": [89, 109, 45],
  "minecraft:moss_carpet": [89, 109, 45],
  "minecraft:hay_block": [166, 139, 12],
  "minecraft:bookshelf": [117, 94, 59],
  "minecraft:seagrass": [52, 128, 42],
  "minecraft:tall_seagrass": [52, 128, 42],
  "minecraft:kelp": [58, 119, 41],
  "minecraft:kelp_plant": [58, 119, 41],
};

function classifyDefaultBlockKind(
  blockId: string,
): WorldMapBlockVisual["kind"] {
  if (
    isCanonicalAirBlockId(blockId) ||
    blockId === "minecraft:barrier" ||
    blockId === "minecraft:light" ||
    blockId === "minecraft:structure_void"
  ) {
    return "air";
  }
  if (blockId === "minecraft:water" || blockId === "minecraft:bubble_column") {
    return "water";
  }
  if (
    blockId === "minecraft:seagrass" ||
    blockId === "minecraft:tall_seagrass" ||
    blockId === "minecraft:kelp" ||
    blockId === "minecraft:kelp_plant"
  ) {
    return "seagrass";
  }
  if (
    blockId === "minecraft:glass" ||
    blockId === "minecraft:tinted_glass" ||
    blockId === "minecraft:glass_pane" ||
    blockId === "minecraft:ice" ||
    blockId === "minecraft:frosted_ice" ||
    blockId.endsWith("_stained_glass") ||
    blockId.endsWith("_stained_glass_pane")
  ) {
    return "glass";
  }
  if (
    blockId.endsWith("_leaves") ||
    blockId === "minecraft:vine" ||
    blockId === "minecraft:lily_pad" ||
    blockId === "minecraft:fern" ||
    blockId === "minecraft:large_fern" ||
    blockId === "minecraft:short_grass" ||
    blockId === "minecraft:tall_grass" ||
    blockId === "minecraft:sugar_cane" ||
    blockId === "minecraft:bush" ||
    blockId === "minecraft:firefly_bush" ||
    blockId === "minecraft:leaf_litter"
  ) {
    return "foliage";
  }
  return "solid";
}

function getDefaultBlockEmission(
  blockId: string,
  properties?: Readonly<Record<string, string>>,
): number {
  switch (blockId) {
    case "minecraft:lantern":
    case "minecraft:sea_lantern":
    case "minecraft:glowstone":
    case "minecraft:shroomlight":
    case "minecraft:lava":
    case "minecraft:lava_cauldron":
    case "minecraft:fire":
    case "minecraft:jack_o_lantern":
    case "minecraft:beacon":
    case "minecraft:conduit":
    case "minecraft:ochre_froglight":
    case "minecraft:verdant_froglight":
    case "minecraft:pearlescent_froglight":
    case "minecraft:end_portal":
    case "minecraft:end_gateway":
      return 15;
    case "minecraft:torch":
    case "minecraft:wall_torch":
    case "minecraft:copper_torch":
    case "minecraft:copper_wall_torch":
    case "minecraft:end_rod":
      return 14;
    case "minecraft:nether_portal":
      return 11;
    case "minecraft:soul_torch":
    case "minecraft:soul_wall_torch":
    case "minecraft:soul_lantern":
    case "minecraft:soul_fire":
    case "minecraft:crying_obsidian":
      return 10;
    case "minecraft:enchanting_table":
    case "minecraft:ender_chest":
    case "minecraft:glow_lichen":
      return 7;
    case "minecraft:amethyst_cluster":
      return 5;
    case "minecraft:magma_block":
      return 3;
    case "minecraft:redstone_torch":
    case "minecraft:redstone_wall_torch":
      return properties?.lit === "false" ? 0 : 7;
    case "minecraft:redstone_lamp":
      return properties?.lit === "true" ? 15 : 0;
    case "minecraft:campfire":
      return properties?.lit === "false" ? 0 : 15;
    case "minecraft:soul_campfire":
      return properties?.lit === "false" ? 0 : 10;
    case "minecraft:furnace":
    case "minecraft:blast_furnace":
    case "minecraft:smoker":
      return properties?.lit === "true" ? 13 : 0;
    case "minecraft:redstone_ore":
    case "minecraft:deepslate_redstone_ore":
      return properties?.lit === "true" ? 9 : 0;
    case "minecraft:respawn_anchor": {
      const charges = Number(properties?.charges ?? 0);
      return charges > 0 ? Math.min(15, 3 + 4 * charges) : 0;
    }
    case "minecraft:sea_pickle": {
      if (properties?.waterlogged !== "true") return 0;
      const pickles = Math.max(1, Number(properties?.pickles ?? 1));
      return Math.min(15, 3 + 3 * pickles);
    }
    case "minecraft:light": {
      const lvl = Number(properties?.level ?? 15);
      return Number.isFinite(lvl) ? Math.max(0, Math.min(15, Math.trunc(lvl))) : 15;
    }
    default:
      break;
  }

  if (blockId.endsWith("copper_lantern")) {
    return 15;
  }
  if (blockId.endsWith("copper_bulb")) {
    if (properties?.lit !== "true") return 0;
    if (blockId.includes("oxidized_")) return 4;
    if (blockId.includes("weathered_")) return 8;
    if (blockId.includes("exposed_")) return 12;
    return 15;
  }
  if (blockId === "minecraft:candle" || blockId.endsWith("_candle")) {
    if (properties?.lit !== "true") return 0;
    const count = Math.max(1, Number(properties?.candles ?? 1));
    return Math.min(12, 3 * count);
  }
  return 0;
}

function resolveDyeColorPrefix(pathPart: string): readonly [number, number, number] | null {
  for (const [dye, rgb] of Object.entries(DYE_COLORS)) {
    if (pathPart.startsWith(`${dye}_`)) return rgb;
  }
  return null;
}

/**
 * Clean vanilla fallback visual resolver for unit tests and textureless fallback rendering.
 * Accurately classifies air/water/glass/seagrass/foliage/solid, biome tints, and block light emission.
 */
export function createDefaultWorldMapVisualResolver(): WorldMapVisualResolver {
  return (
    rawBlockId: string,
    rawBiomeId: string,
    properties?: Readonly<Record<string, string>>,
  ): WorldMapBlockVisual => {
    const blockId = rawBlockId.includes(":") ? rawBlockId : `minecraft:${rawBlockId}`;
    const biomeId = rawBiomeId.includes(":") ? rawBiomeId : `minecraft:${rawBiomeId}`;
    const tint = BIOME_TINTS[biomeId] ?? DEFAULT_BIOME_TINT;
    const kind = classifyDefaultBlockKind(blockId);
    const emission = getDefaultBlockEmission(blockId, properties);

    if (kind === "air") {
      return { r: 0, g: 0, b: 0, a: 0, topTexIndex: 0, emission, kind };
    }
    if (kind === "water") {
      return {
        r: tint.water[0],
        g: tint.water[1],
        b: tint.water[2],
        a: 185,
        topTexIndex: 0,
        emission,
        kind,
      };
    }
    if (kind === "glass") {
      const pathPart = blockId.slice(blockId.indexOf(":") + 1);
      if (blockId === "minecraft:ice" || blockId === "minecraft:frosted_ice") {
        return { r: 145, g: 184, b: 255, a: 155, topTexIndex: 0, emission, kind };
      }
      if (blockId === "minecraft:tinted_glass") {
        return { r: 46, g: 38, b: 50, a: 175, topTexIndex: 0, emission, kind };
      }
      const dyeRgb = resolveDyeColorPrefix(pathPart);
      if (dyeRgb) {
        return { r: dyeRgb[0], g: dyeRgb[1], b: dyeRgb[2], a: 135, topTexIndex: 0, emission, kind };
      }
      return { r: 210, g: 232, b: 240, a: 72, topTexIndex: 0, emission, kind };
    }

    if (blockId === "minecraft:grass_block") {
      if (properties?.snowy === "true") {
        return { r: 246, g: 251, b: 252, a: 255, topTexIndex: 0, emission, kind: "solid" };
      }
      return {
        r: tint.grass[0],
        g: tint.grass[1],
        b: tint.grass[2],
        a: 255,
        topTexIndex: 0,
        emission,
        kind: "solid",
      };
    }

    if (blockId === "minecraft:redstone_lamp" && properties?.lit === "true") {
      return { r: 238, g: 194, b: 112, a: 255, topTexIndex: 0, emission, kind: "solid" };
    }

    const staticRgb = STATIC_BLOCK_COLORS[blockId];
    if (staticRgb) {
      return {
        r: staticRgb[0],
        g: staticRgb[1],
        b: staticRgb[2],
        a: 255,
        topTexIndex: 0,
        emission,
        kind,
      };
    }

    if (kind === "foliage") {
      return {
        r: tint.foliage[0],
        g: tint.foliage[1],
        b: tint.foliage[2],
        a: 255,
        topTexIndex: 0,
        emission,
        kind,
      };
    }

    const pathPart = blockId.slice(blockId.indexOf(":") + 1);
    const dyeRgb = resolveDyeColorPrefix(pathPart);
    if (
      dyeRgb &&
      (pathPart.endsWith("_wool") ||
        pathPart.endsWith("_concrete") ||
        pathPart.endsWith("_concrete_powder") ||
        pathPart.endsWith("_terracotta") ||
        pathPart.endsWith("_carpet") ||
        pathPart.endsWith("_bed") ||
        pathPart.endsWith("_shulker_box") ||
        pathPart.endsWith("_banner"))
    ) {
      return { r: dyeRgb[0], g: dyeRgb[1], b: dyeRgb[2], a: 255, topTexIndex: 0, emission, kind };
    }

    if (pathPart.includes("deepslate")) {
      return { r: 78, g: 78, b: 82, a: 255, topTexIndex: 0, emission, kind };
    }
    if (pathPart.includes("sandstone")) {
      return { r: 214, g: 200, b: 152, a: 255, topTexIndex: 0, emission, kind };
    }
    if (pathPart.includes("brick") || pathPart.includes("terracotta")) {
      return { r: 148, g: 94, b: 78, a: 255, topTexIndex: 0, emission, kind };
    }
    if (pathPart.includes("oak") || pathPart.includes("wood") || pathPart.includes("plank")) {
      return { r: 152, g: 120, b: 74, a: 255, topTexIndex: 0, emission, kind };
    }
    if (pathPart.includes("copper")) {
      return { r: 184, g: 112, b: 82, a: 255, topTexIndex: 0, emission, kind };
    }
    if (pathPart.includes("prismarine")) {
      return { r: 99, g: 156, b: 151, a: 255, topTexIndex: 0, emission, kind };
    }
    if (pathPart.includes("quartz")) {
      return { r: 232, g: 226, b: 219, a: 255, topTexIndex: 0, emission, kind };
    }
    if (pathPart.includes("blackstone")) {
      return { r: 46, g: 40, b: 46, a: 255, topTexIndex: 0, emission, kind };
    }
    if (pathPart.includes("nether")) {
      return { r: 96, g: 38, b: 38, a: 255, topTexIndex: 0, emission, kind };
    }

    return { r: 130, g: 130, b: 130, a: 255, topTexIndex: 0, emission, kind };
  };
}

// ---------------------------------------------------------------------------
// Low-Level MCA Chunk, Section, Biome & Light Decoders (Strict P0-4 / P0-8)
// ---------------------------------------------------------------------------

function floorDiv(n: number, d: number): number {
  return Math.floor(n / d);
}

function floorMod(n: number, d: number): number {
  return ((n % d) + d) % d;
}

function toNum(v: unknown, fallback = 0): number {
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  if (v && typeof v === "object" && "valueOf" in v) {
    const prim = (v as { valueOf(): unknown }).valueOf();
    if (typeof prim === "number") return prim;
    if (typeof prim === "bigint") return Number(prim);
  }
  return fallback;
}

function isStrictNbtInt(v: unknown): boolean {
  if (typeof v === "number") return Number.isSafeInteger(v);
  if (typeof v === "bigint") return true;
  if (v instanceof NBT.Int8 || v instanceof NBT.Int16 || v instanceof NBT.Int32) {
    return Number.isSafeInteger(v.valueOf());
  }
  return false;
}

const IS_LITTLE_ENDIAN =
  new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;
const LO_U32_OFFSET = IS_LITTLE_ENDIAN ? 0 : 1;
const HI_U32_OFFSET = IS_LITTLE_ENDIAN ? 1 : 0;
const WHOLE_REGION_READ_MIN_CHUNKS = 32;
const WHOLE_REGION_READ_MAX_BYTES = 32 * 1024 * 1024;
const VALID_SURFACE_HEIGHT_THRESHOLD = -32000;

function isZlibOutputLimitError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (code === "ERR_BUFFER_TOO_LARGE") return true;
  return err instanceof RangeError;
}

function unzlibSafe(input: Uint8Array, maxBytes: number): Uint8Array {
  try {
    return zlib.inflateSync(input, { maxOutputLength: maxBytes });
  } catch (err) {
    if (isZlibOutputLimitError(err)) {
      throw new DecompressionLimitError(maxBytes);
    }
    throw err;
  }
}

function gunzipSafe(input: Uint8Array, maxBytes: number): Uint8Array {
  try {
    return zlib.gunzipSync(input, { maxOutputLength: maxBytes });
  } catch (err) {
    if (isZlibOutputLimitError(err)) {
      throw new DecompressionLimitError(maxBytes);
    }
    throw err;
  }
}

function unpackNonSpanningLongs(
  data: BigInt64Array,
  count: number,
  bitsPerEntry: number,
  paletteLength: number,
): Uint16Array {
  const entriesPerLong = Math.floor(64 / bitsPerEntry);
  const requiredLongs = Math.ceil(count / entriesPerLong);
  if (data.length !== requiredLongs) {
    throw new RangeError(
      `Invalid packed data length: got ${data.length}, expected ${requiredLongs} (bits=${bitsPerEntry}, count=${count})`,
    );
  }
  const out = new Uint16Array(count);
  const u32 = new Uint32Array(data.buffer, data.byteOffset, requiredLongs * 2);

  // Fast path for the dominant 4-bit block_states case (256 longs * 16 = 4096)
  if (bitsPerEntry === 4 && count === 4096) {
    if (paletteLength === 16) {
      for (let li = 0, idx = 0; li < 256; li++) {
        const base = li << 1;
        const lo = u32[base + LO_U32_OFFSET]!;
        const hi = u32[base + HI_U32_OFFSET]!;
        out[idx] = lo & 0xf;
        out[idx + 1] = (lo >>> 4) & 0xf;
        out[idx + 2] = (lo >>> 8) & 0xf;
        out[idx + 3] = (lo >>> 12) & 0xf;
        out[idx + 4] = (lo >>> 16) & 0xf;
        out[idx + 5] = (lo >>> 20) & 0xf;
        out[idx + 6] = (lo >>> 24) & 0xf;
        out[idx + 7] = (lo >>> 28) & 0xf;
        out[idx + 8] = hi & 0xf;
        out[idx + 9] = (hi >>> 4) & 0xf;
        out[idx + 10] = (hi >>> 8) & 0xf;
        out[idx + 11] = (hi >>> 12) & 0xf;
        out[idx + 12] = (hi >>> 16) & 0xf;
        out[idx + 13] = (hi >>> 20) & 0xf;
        out[idx + 14] = (hi >>> 24) & 0xf;
        out[idx + 15] = (hi >>> 28) & 0xf;
        idx += 16;
      }
      return out;
    }
    for (let li = 0, idx = 0; li < 256; li++) {
      const base = li << 1;
      let w = u32[base + LO_U32_OFFSET]!;
      for (let j = 0; j < 8; j++, idx++) {
        const pIdx = w & 0xf;
        if (pIdx >= paletteLength) {
          throw new RangeError(`Palette index ${pIdx} >= paletteLength ${paletteLength}`);
        }
        out[idx] = pIdx;
        w >>>= 4;
      }
      w = u32[base + HI_U32_OFFSET]!;
      for (let j = 0; j < 8; j++, idx++) {
        const pIdx = w & 0xf;
        if (pIdx >= paletteLength) {
          throw new RangeError(`Palette index ${pIdx} >= paletteLength ${paletteLength}`);
        }
        out[idx] = pIdx;
        w >>>= 4;
      }
    }
    return out;
  }

  // General fast 32-bit Uint32 unpacker for all non-spanning bit widths (1..30)
  const mask = (1 << bitsPerEntry) - 1;
  const loCount = Math.floor(32 / bitsPerEntry);
  const straddleBit = loCount * bitsPerEntry;
  const hasStraddle = straddleBit < 32 && loCount < entriesPerLong;
  const loRem = 32 - straddleBit;
  const hiConsume = bitsPerEntry - loRem;
  const hiCount = entriesPerLong - loCount - (hasStraddle ? 1 : 0);

  let idx = 0;
  for (let li = 0; li < requiredLongs && idx < count; li++) {
    const base = li << 1;
    let lo = u32[base + LO_U32_OFFSET]!;
    let hi = u32[base + HI_U32_OFFSET]!;

    for (let j = 0; j < loCount && idx < count; j++, idx++) {
      const pIdx = lo & mask;
      if (pIdx >= paletteLength) {
        throw new RangeError(`Palette index ${pIdx} >= paletteLength ${paletteLength}`);
      }
      out[idx] = pIdx;
      lo >>>= bitsPerEntry;
    }

    if (hasStraddle && idx < count) {
      const pIdx = (lo | (hi << loRem)) & mask;
      if (pIdx >= paletteLength) {
        throw new RangeError(`Palette index ${pIdx} >= paletteLength ${paletteLength}`);
      }
      out[idx] = pIdx;
      idx++;
      hi >>>= hiConsume;
    }

    for (let j = 0; j < hiCount && idx < count; j++, idx++) {
      const pIdx = hi & mask;
      if (pIdx >= paletteLength) {
        throw new RangeError(`Palette index ${pIdx} >= paletteLength ${paletteLength}`);
      }
      out[idx] = pIdx;
      hi >>>= bitsPerEntry;
    }
  }
  return out;
}

function sampleSinglePackedU32(
  u32: Uint32Array,
  longCount: number,
  bitsPerEntry: number,
  entriesPerLong: number,
  mask: number,
  paletteLen: number,
  localIdx: number,
): number {
  const longIdx = Math.floor(localIdx / entriesPerLong);
  if (longIdx < 0 || longIdx >= longCount) {
    throw new RangeError(
      `Packed long index ${longIdx} out of range [0, ${longCount}) for localIdx=${localIdx}`,
    );
  }
  const bitPos = (localIdx - longIdx * entriesPerLong) * bitsPerEntry;
  const base = longIdx << 1;
  let pIdx: number;
  if (bitPos + bitsPerEntry <= 32) {
    pIdx = (u32[base + LO_U32_OFFSET]! >>> bitPos) & mask;
  } else if (bitPos >= 32) {
    pIdx = (u32[base + HI_U32_OFFSET]! >>> (bitPos - 32)) & mask;
  } else {
    const lo = u32[base + LO_U32_OFFSET]!;
    const hi = u32[base + HI_U32_OFFSET]!;
    pIdx = ((lo >>> bitPos) | (hi << (32 - bitPos))) & mask;
  }
  if (pIdx >= paletteLen) {
    throw new RangeError(`Palette index ${pIdx} >= paletteLength ${paletteLen}`);
  }
  return pIdx;
}

/**
 * O(1) single-voxel palette index read from MC Java 1.16+ non-spanning packed 64-bit `block_states.data`
 * using 32-bit `Uint32Array` shifts (zero BigInt, zero 4096-element unpack!).
 */
export function sampleSingleBlockIndexFromPackedLongs(
  data: BigInt64Array,
  paletteLen: number,
  localIdx: number,
  prebuiltU32?: Uint32Array,
): number {
  if (!Number.isSafeInteger(paletteLen) || paletteLen < 1) {
    throw new RangeError(`Invalid palette length ${paletteLen}`);
  }
  if (paletteLen === 1) return 0;
  const bitsPerEntry = Math.max(4, Math.ceil(Math.log2(paletteLen)));
  const entriesPerLong = Math.floor(64 / bitsPerEntry);
  const mask = (1 << bitsPerEntry) - 1;
  const u32 =
    prebuiltU32 ?? new Uint32Array(data.buffer, data.byteOffset, data.length * 2);
  return sampleSinglePackedU32(
    u32,
    data.length,
    bitsPerEntry,
    entriesPerLong,
    mask,
    paletteLen,
    localIdx,
  );
}

interface DecodedMapSection {
  readonly sy: number;
  readonly raw: Record<string, unknown>;
  /** True when the section has no `block_states` or a single-entry air palette (O(1) skippable!). */
  readonly isAllAir: boolean;
  /** True when the section has a single non-air palette entry (no 4096 unpack needed!). */
  readonly singleBlockSpec: BlockStateSpec | null;
  /** Valid 2048-byte BlockLight array, or null when validly omitted. */
  readonly blockLight: Int8Array | Uint8Array | null;
  /** Valid 2048-byte SkyLight array, or null when validly omitted. */
  readonly skyLight: Int8Array | Uint8Array | null;
  /** True if BlockLight or SkyLight existed with invalid byte length (!== 2048). */
  readonly hasCorruptLightArray: boolean;
  // Lazily prepared block_states metadata & either full unpack (zoom=1) or O(1) single-voxel sampling (zoom>=2)
  blocksPrepared: boolean;
  blocksDecoded: boolean;
  rawPalette: readonly unknown[] | null;
  /** `undefined` = not parsed yet, `null` = skippable air/barrier/light/structure_void. */
  parsedPaletteCache: (BlockStateSpec | null | undefined)[] | null;
  blockIndices: Uint16Array | null;
  packedBlockData: BigInt64Array | null;
  packedBlockU32: Uint32Array | null;
  blockBitsPerEntry: number;
  // Lazily prepared biomes metadata & either full unpack (zoom=1) or O(1) single-cell sampling (zoom>=2)
  biomesPrepared: boolean;
  biomesDecoded: boolean;
  biomePalette: readonly string[];
  biomeIndices: Uint8Array | null;
  packedBiomeData: BigInt64Array | null;
  packedBiomeU32: Uint32Array | null;
  biomeBitsPerEntry: number;
  biomeEntriesPerLong: number;
  biomeBitMask: number;
}

interface DecodedMapChunk {
  readonly cx: number;
  readonly cz: number;
  readonly eligibility: number; // WORLD_MAP_ELIG_*
  readonly isLightOn: boolean;
  readonly hasCorruptLight: boolean;
  readonly minSectionY: number;
  readonly maxSectionY: number;
  readonly sections: ReadonlyMap<number, DecodedMapSection>;
  /** Sorted descending section Y values that contain non-air blocks. */
  readonly nonAirSectionYsDesc: readonly number[];
}

function parsePaletteEntry(entry: unknown): BlockStateSpec {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new RangeError("Corrupt section palette entry");
  }
  const obj = entry as Record<string, unknown>;
  if (typeof obj.Name !== "string" || obj.Name.length === 0) {
    throw new RangeError("Corrupt section palette entry Name");
  }
  const rawProps = obj.Properties;
  if (rawProps !== undefined) {
    if (!rawProps || typeof rawProps !== "object" || Array.isArray(rawProps)) {
      throw new RangeError("Corrupt section palette entry Properties");
    }
    const strProps: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawProps as Record<string, unknown>)) {
      strProps[k] = String(v);
    }
    return makeBlockState(obj.Name, strProps);
  }
  return makeBlockState(obj.Name);
}

function isSkippableAirId(blockId: string): boolean {
  return (
    isCanonicalAirBlockId(blockId) ||
    blockId === "minecraft:barrier" ||
    blockId === "minecraft:light" ||
    blockId === "minecraft:structure_void"
  );
}

function extractRawLightArray(rawVal: unknown): {
  readonly arr: Int8Array | Uint8Array | null;
  readonly corrupt: boolean;
} {
  if (rawVal === undefined || rawVal === null) {
    return { arr: null, corrupt: false };
  }
  if (rawVal instanceof Int8Array || rawVal instanceof Uint8Array) {
    if (rawVal.length === LIGHT_ARRAY_BYTES) {
      return { arr: rawVal, corrupt: false };
    }
    return { arr: null, corrupt: true };
  }
  return { arr: null, corrupt: true };
}

function buildDecodedSection(sy: number, sec: Record<string, unknown>): DecodedMapSection {
  const blRes = extractRawLightArray(sec.BlockLight);
  const slRes = extractRawLightArray(sec.SkyLight);
  const hasCorruptLightArray = blRes.corrupt || slRes.corrupt;

  let isAllAir = true;
  let singleBlockSpec: BlockStateSpec | null = null;
  let blocksDecoded = false;

  const bsRaw = sec.block_states;
  if (bsRaw !== undefined) {
    if (!bsRaw || typeof bsRaw !== "object" || Array.isArray(bsRaw)) {
      throw new RangeError("Corrupt block_states");
    }
    const bs = bsRaw as Record<string, unknown>;
    if (!Array.isArray(bs.palette) || bs.palette.length === 0) {
      throw new RangeError("Corrupt block_states palette");
    }
    if (bs.palette.length === 1) {
      if (bs.data !== undefined) {
        throw new RangeError("Single-entry palette must omit data");
      }
      const spec = parsePaletteEntry(bs.palette[0]);
      blocksDecoded = true;
      if (isSkippableAirId(spec.blockId)) {
        isAllAir = true;
      } else {
        isAllAir = false;
        singleBlockSpec = spec;
      }
    } else {
      // Multi-entry palette: defer 4096-entry unpack until column scan actually enters this section!
      isAllAir = false;
      blocksDecoded = false;
    }
  } else if (Array.isArray(sec.Palette) && sec.Palette.length > 0) {
    // Legacy pre-1.18 (yellow read-only) support
    if (sec.Palette.length === 1) {
      const spec = parsePaletteEntry(sec.Palette[0]);
      blocksDecoded = true;
      if (isSkippableAirId(spec.blockId)) {
        isAllAir = true;
      } else {
        isAllAir = false;
        singleBlockSpec = spec;
      }
    } else {
      isAllAir = false;
      blocksDecoded = false;
    }
  } else {
    blocksDecoded = true;
    isAllAir = true;
  }

  return {
    sy,
    raw: sec,
    isAllAir,
    singleBlockSpec,
    blockLight: blRes.arr,
    skyLight: slRes.arr,
    hasCorruptLightArray,
    blocksPrepared: blocksDecoded,
    blocksDecoded,
    rawPalette: null,
    parsedPaletteCache: singleBlockSpec ? [singleBlockSpec] : null,
    blockIndices: null,
    packedBlockData: null,
    packedBlockU32: null,
    blockBitsPerEntry: 0,
    biomesPrepared: false,
    biomesDecoded: false,
    biomePalette: ["minecraft:plains"],
    biomeIndices: null,
    packedBiomeData: null,
    packedBiomeU32: null,
    biomeBitsPerEntry: 0,
    biomeEntriesPerLong: 0,
    biomeBitMask: 0,
  };
}

function ensureSectionBlocksPrepared(sec: DecodedMapSection): boolean {
  if (sec.blocksPrepared) {
    return !sec.isAllAir && (sec.rawPalette !== null || sec.parsedPaletteCache !== null);
  }
  sec.blocksPrepared = true;

  const bsRaw = sec.raw.block_states;
  if (bsRaw && typeof bsRaw === "object" && !Array.isArray(bsRaw)) {
    const bs = bsRaw as Record<string, unknown>;
    const rawPal = bs.palette as unknown[];
    if (rawPal.length === 1) {
      const spec = parsePaletteEntry(rawPal[0]);
      sec.rawPalette = rawPal;
      sec.parsedPaletteCache = [spec];
      sec.blocksDecoded = true;
      return !isSkippableAirId(spec.blockId);
    }
    if (!(bs.data instanceof BigInt64Array)) {
      throw new RangeError("Missing block_states.data");
    }
    const bitsPerEntry = Math.max(4, Math.ceil(Math.log2(rawPal.length)));
    const entriesPerLong = Math.floor(64 / bitsPerEntry);
    const requiredLongs = Math.ceil(4096 / entriesPerLong);
    if (bs.data.length !== requiredLongs) {
      throw new RangeError(
        `Invalid packed data length: got ${bs.data.length}, expected ${requiredLongs} (bits=${bitsPerEntry}, count=4096)`,
      );
    }
    sec.rawPalette = rawPal;
    sec.parsedPaletteCache = new Array<BlockStateSpec | null | undefined>(rawPal.length);
    sec.packedBlockData = bs.data;
    sec.packedBlockU32 = new Uint32Array(bs.data.buffer, bs.data.byteOffset, bs.data.length * 2);
    sec.blockBitsPerEntry = bitsPerEntry;
    return true;
  }

  // Legacy pre-1.18 read-only fallback (1.16/1.17 non-spanning)
  if (Array.isArray(sec.raw.Palette) && sec.raw.BlockStates instanceof BigInt64Array) {
    const rawPal = sec.raw.Palette as unknown[];
    if (rawPal.length === 1) {
      const spec = parsePaletteEntry(rawPal[0]);
      sec.rawPalette = rawPal;
      sec.parsedPaletteCache = [isSkippableAirId(spec.blockId) ? null : spec];
      sec.blocksDecoded = true;
      return !isSkippableAirId(spec.blockId);
    }
    const bitsPerEntry = Math.max(4, Math.ceil(Math.log2(rawPal.length)));
    const entriesPerLong = Math.floor(64 / bitsPerEntry);
    const nonSpanningLongs = Math.ceil(4096 / entriesPerLong);
    if (sec.raw.BlockStates.length === nonSpanningLongs) {
      sec.rawPalette = rawPal;
      sec.parsedPaletteCache = new Array<BlockStateSpec | null | undefined>(rawPal.length);
      sec.packedBlockData = sec.raw.BlockStates;
      sec.packedBlockU32 = new Uint32Array(
        sec.raw.BlockStates.buffer,
        sec.raw.BlockStates.byteOffset,
        sec.raw.BlockStates.length * 2,
      );
      sec.blockBitsPerEntry = bitsPerEntry;
      return true;
    }
  }

  return false;
}

function ensureSectionBlocksDecoded(sec: DecodedMapSection): boolean {
  if (sec.blocksDecoded) return !sec.isAllAir;
  if (!ensureSectionBlocksPrepared(sec)) {
    sec.blocksDecoded = true;
    return false;
  }
  sec.blocksDecoded = true;
  if (sec.packedBlockData && sec.rawPalette && !sec.blockIndices) {
    sec.blockIndices = unpackNonSpanningLongs(
      sec.packedBlockData,
      4096,
      sec.blockBitsPerEntry,
      sec.rawPalette.length,
    );
  }
  return true;
}

function resolveSectionPaletteEntry(
  sec: DecodedMapSection,
  pIdx: number,
): BlockStateSpec | null {
  const cache = sec.parsedPaletteCache;
  if (!cache) return null;
  const cached = cache[pIdx];
  if (cached !== undefined) return cached;
  if (!sec.rawPalette || pIdx >= sec.rawPalette.length) return null;
  const rawEntry = sec.rawPalette[pIdx];
  if (
    rawEntry &&
    typeof rawEntry === "object" &&
    !Array.isArray(rawEntry) &&
    typeof (rawEntry as Record<string, unknown>).Name === "string" &&
    isSkippableAirId((rawEntry as Record<string, unknown>).Name as string)
  ) {
    cache[pIdx] = null;
    return null;
  }
  const spec = parsePaletteEntry(rawEntry);
  const resolved = isSkippableAirId(spec.blockId) ? null : spec;
  cache[pIdx] = resolved;
  return resolved;
}

function ensureSectionBiomesPrepared(sec: DecodedMapSection): void {
  if (sec.biomesPrepared) return;
  sec.biomesPrepared = true;

  const biomesRaw = sec.raw.biomes;
  if (!biomesRaw || typeof biomesRaw !== "object" || Array.isArray(biomesRaw)) {
    sec.biomesDecoded = true;
    return;
  }
  const biomes = biomesRaw as Record<string, unknown>;
  if (!Array.isArray(biomes.palette) || biomes.palette.length === 0) {
    sec.biomesDecoded = true;
    return;
  }
  const pal: string[] = [];
  for (let i = 0; i < biomes.palette.length; i++) {
    const b = biomes.palette[i];
    pal.push(typeof b === "string" && b.length > 0 ? b : "minecraft:plains");
  }
  sec.biomePalette = pal;

  if (pal.length === 1 || !(biomes.data instanceof BigInt64Array)) {
    sec.biomeIndices = null;
    sec.biomesDecoded = true;
    return;
  }

  const bitsPerEntry = Math.max(1, Math.ceil(Math.log2(pal.length)));
  const entriesPerLong = Math.floor(64 / bitsPerEntry);
  const requiredLongs = Math.ceil(64 / entriesPerLong);
  if (biomes.data.length !== requiredLongs) {
    sec.biomeIndices = null;
    sec.biomesDecoded = true;
    return;
  }
  sec.packedBiomeData = biomes.data;
  sec.packedBiomeU32 = new Uint32Array(
    biomes.data.buffer,
    biomes.data.byteOffset,
    biomes.data.length * 2,
  );
  sec.biomeBitsPerEntry = bitsPerEntry;
  sec.biomeEntriesPerLong = entriesPerLong;
  sec.biomeBitMask = (1 << bitsPerEntry) - 1;
}

function ensureSectionBiomesDecoded(sec: DecodedMapSection): void {
  if (sec.biomesDecoded) return;
  ensureSectionBiomesPrepared(sec);
  if (sec.biomesDecoded) return;
  sec.biomesDecoded = true;
  if (!sec.packedBiomeData) return;

  try {
    const unpacked = unpackNonSpanningLongs(
      sec.packedBiomeData,
      64,
      sec.biomeBitsPerEntry,
      sec.biomePalette.length,
    );
    const idx8 = new Uint8Array(64);
    for (let i = 0; i < 64; i++) idx8[i] = unpacked[i]!;
    sec.biomeIndices = idx8;
  } catch {
    // Gracefully fall back to biomePalette[0] if biome packed longs are malformed
    sec.biomeIndices = null;
  }
}

function getSectionBlockAt(
  sec: DecodedMapSection,
  lx: number,
  ly: number,
  lz: number,
  useSingleVoxelSample = false,
): BlockStateSpec | null {
  if (sec.isAllAir) return null;
  if (sec.singleBlockSpec) return sec.singleBlockSpec;
  const idx = (ly << 8) | (lz << 4) | lx;
  if (useSingleVoxelSample && !sec.blockIndices) {
    if (!ensureSectionBlocksPrepared(sec)) return null;
    if (!sec.packedBlockData || !sec.rawPalette) {
      return resolveSectionPaletteEntry(sec, 0);
    }
    const pIdx = sampleSingleBlockIndexFromPackedLongs(
      sec.packedBlockData,
      sec.rawPalette.length,
      idx,
      sec.packedBlockU32 ?? undefined,
    );
    return resolveSectionPaletteEntry(sec, pIdx);
  }
  if (!ensureSectionBlocksDecoded(sec)) return null;
  if (!sec.blockIndices) return resolveSectionPaletteEntry(sec, 0);
  return resolveSectionPaletteEntry(sec, sec.blockIndices[idx]!);
}

function getSectionBiomeAt(
  sec: DecodedMapSection,
  lx: number,
  ly: number,
  lz: number,
  useSingleVoxelSample = false,
): string {
  const bx = lx >> 2;
  const by = ly >> 2;
  const bz = lz >> 2;
  const cellIdx = (by << 4) | (bz << 2) | bx;
  if (useSingleVoxelSample && !sec.biomeIndices) {
    ensureSectionBiomesPrepared(sec);
    if (!sec.packedBiomeU32 || !sec.packedBiomeData) {
      return sec.biomePalette[0] ?? "minecraft:plains";
    }
    try {
      const pIdx = sampleSinglePackedU32(
        sec.packedBiomeU32,
        sec.packedBiomeData.length,
        sec.biomeBitsPerEntry,
        sec.biomeEntriesPerLong,
        sec.biomeBitMask,
        sec.biomePalette.length,
        cellIdx,
      );
      return sec.biomePalette[pIdx] ?? "minecraft:plains";
    } catch {
      return sec.biomePalette[0] ?? "minecraft:plains";
    }
  }
  ensureSectionBiomesDecoded(sec);
  if (!sec.biomeIndices) return sec.biomePalette[0] ?? "minecraft:plains";
  return sec.biomePalette[sec.biomeIndices[cellIdx]!] ?? "minecraft:plains";
}

function readNibble(arr: Int8Array | Uint8Array, lx: number, ly: number, lz: number): number {
  const idx = (ly << 8) | (lz << 4) | lx;
  const byteVal = arr[idx >>> 1]! & 0xff;
  return (idx & 1) === 0 ? byteVal & 0x0f : (byteVal >>> 4) & 0x0f;
}

function sampleChunkBlockLightRaw(
  chunk: DecodedMapChunk,
  lx: number,
  worldY: number,
  lz: number,
): number {
  const sy = floorDiv(worldY, 16);
  const ly = floorMod(worldY, 16);
  const sec = chunk.sections.get(sy);
  if (!sec || !sec.blockLight) {
    // Valid omitted BlockLight in isLightOn=1 chunks means uniform 0!
    return 0;
  }
  return readNibble(sec.blockLight, lx, ly, lz);
}

function sampleChunkSkyLightRaw(
  chunk: DecodedMapChunk,
  lx: number,
  worldY: number,
  lz: number,
  dimensionHasSkyLight: boolean,
  getBlockAtten: (spec: BlockStateSpec) => number,
  useSingleVoxelSample = false,
): number {
  if (!dimensionHasSkyLight) return 0;
  const sy = floorDiv(worldY, 16);
  const ly = floorMod(worldY, 16);
  const sec = chunk.sections.get(sy);
  if (sec && sec.skyLight) {
    return readNibble(sec.skyLight, lx, ly, lz);
  }

  // P0-8: Valid omitted SkyLight when isLightOn === true.
  // Check upward for the nearest section with a SkyLight array (or open sky above all non-air sections).
  let upperSkyValue = 15;
  let upperBoundaryY = (chunk.maxSectionY + 1) * 16;
  for (let probeSy = sy + 1; probeSy <= chunk.maxSectionY; probeSy++) {
    const upper = chunk.sections.get(probeSy);
    if (upper && upper.skyLight) {
      upperSkyValue = readNibble(upper.skyLight, lx, 0, lz);
      upperBoundaryY = probeSy * 16;
      break;
    }
  }
  if (upperSkyValue === 0) return 0;

  // Verify whether any light-blocking block lies between worldY and upperBoundaryY
  let sky = upperSkyValue;
  const topCheckSy = floorDiv(upperBoundaryY - 1, 16);
  for (let checkSy = topCheckSy; checkSy >= sy && sky > 0; checkSy--) {
    const checkSec = chunk.sections.get(checkSy);
    if (!checkSec || checkSec.isAllAir) continue;
    const hiLy = checkSy === topCheckSy ? floorMod(upperBoundaryY - 1, 16) : 15;
    const loLy = checkSy === sy ? ly : 0;
    for (let cy = hiLy; cy >= loLy && sky > 0; cy--) {
      const spec = getSectionBlockAt(checkSec, lx, cy, lz, useSingleVoxelSample);
      if (!spec || isSkippableAirId(spec.blockId)) continue;
      const atten = getBlockAtten(spec);
      if (atten >= 15) return 0;
      if (atten > 0) sky = Math.max(0, sky - atten);
    }
  }
  return sky;
}

// ---------------------------------------------------------------------------
// Positional Read-Only Region Reader & Chunk Cache
// ---------------------------------------------------------------------------

interface OpenRegionHandle {
  readonly filePath: string;
  readonly fileSize: number;
  readonly locationTable: Buffer;
}

class TileChunkLoader {
  private readonly regionDir: string;
  private readonly expectedDataVersion: number | undefined;
  private readonly maxChunkBytes: number;
  private readonly shouldCancel: (() => boolean) | undefined;
  private readonly regionHandles = new Map<string, OpenRegionHandle | null>();
  private readonly chunkCache = new Map<string, DecodedMapChunk | null>();

  constructor(
    regionDir: string,
    expectedDataVersion: number | undefined,
    maxChunkBytes: number,
    shouldCancel?: () => boolean,
  ) {
    this.regionDir = regionDir;
    this.expectedDataVersion =
      expectedDataVersion !== undefined && expectedDataVersion > 0
        ? expectedDataVersion
        : undefined;
    this.maxChunkBytes = maxChunkBytes;
    this.shouldCancel = shouldCancel;
  }

  private getRegionHandle(rx: number, rz: number): OpenRegionHandle | null {
    const key = `${rx},${rz}`;
    if (this.regionHandles.has(key)) {
      return this.regionHandles.get(key) ?? null;
    }
    const filePath = path.join(this.regionDir, `r.${rx}.${rz}.mca`);
    let st: fs.Stats;
    try {
      st = fs.statSync(filePath);
    } catch {
      this.regionHandles.set(key, null);
      return null;
    }
    if (st.size < MCA_FULL_HEADER_BYTES) {
      this.regionHandles.set(key, null);
      return null;
    }
    const locationTable = Buffer.allocUnsafe(MCA_LOCATION_HEADER_BYTES);
    let fd = -1;
    try {
      fd = fs.openSync(filePath, "r");
      const n = fs.readSync(fd, locationTable, 0, MCA_LOCATION_HEADER_BYTES, 0);
      if (n < MCA_LOCATION_HEADER_BYTES) {
        this.regionHandles.set(key, null);
        return null;
      }
    } catch {
      this.regionHandles.set(key, null);
      return null;
    } finally {
      if (fd >= 0) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close errors
        }
      }
    }
    const handle: OpenRegionHandle = {
      filePath,
      fileSize: st.size,
      locationTable,
    };
    this.regionHandles.set(key, handle);
    return handle;
  }

  /**
   * O(1) RAM presence probe against the cached 4KB `.mca` location header (zero chunk decompression!).
   */
  hasChunkOnDisk(cx: number, cz: number): boolean {
    const rx = floorDiv(cx, 32);
    const rz = floorDiv(cz, 32);
    const handle = this.getRegionHandle(rx, rz);
    if (!handle) return false;
    const lx = floorMod(cx, 32);
    const lz = floorMod(cz, 32);
    return handle.locationTable.readUInt32BE((lx + lz * 32) * 4) !== 0;
  }

  /**
   * Batch-loads all needed chunks grouped by region (single whole-region read for dense batches or
   * single positional read-only fd for sparse reads), checking cooperative cancellation every 8 chunks!
   */
  async loadChunksForTile(coords: ReadonlyArray<readonly [number, number]>): Promise<void> {
    if (this.shouldCancel?.()) {
      throw new WorldMapTileCancelledError();
    }
    const byRegion = new Map<string, { rx: number; rz: number; list: Array<readonly [number, number]> }>();
    for (const [cx, cz] of coords) {
      const ck = `${cx},${cz}`;
      if (this.chunkCache.has(ck)) continue;
      const rx = floorDiv(cx, 32);
      const rz = floorDiv(cz, 32);
      const rk = `${rx},${rz}`;
      let group = byRegion.get(rk);
      if (!group) {
        group = { rx, rz, list: [] };
        byRegion.set(rk, group);
      }
      group.list.push([cx, cz]);
    }

    let chunksProcessed = 0;

    for (const group of byRegion.values()) {
      if (this.shouldCancel?.()) {
        throw new WorldMapTileCancelledError();
      }
      const handle = this.getRegionHandle(group.rx, group.rz);
      if (!handle) {
        for (const [cx, cz] of group.list) {
          this.chunkCache.set(`${cx},${cz}`, null);
        }
        continue;
      }

      // Fast path: when loading >=32 chunks from a normal-sized region file, 1 sequential read beats 2*N syscalls!
      if (
        group.list.length >= WHOLE_REGION_READ_MIN_CHUNKS &&
        handle.fileSize <= WHOLE_REGION_READ_MAX_BYTES
      ) {
        try {
          const regionBuf = fs.readFileSync(handle.filePath);
          for (const [cx, cz] of group.list) {
            if ((chunksProcessed & 7) === 0 && this.shouldCancel?.()) {
              throw new WorldMapTileCancelledError();
            }
            chunksProcessed++;
            const ck = `${cx},${cz}`;
            if (this.chunkCache.has(ck)) continue;
            const lx = floorMod(cx, 32);
            const lz = floorMod(cz, 32);
            const slotIdx = lx + lz * 32;
            const loc = handle.locationTable.readUInt32BE(slotIdx * 4);
            if (loc === 0) {
              this.chunkCache.set(ck, null);
              continue;
            }
            const chunk = await this.decodeSingleChunkFromBuffer(regionBuf, loc, cx, cz);
            this.chunkCache.set(ck, chunk);
          }
        } catch (err) {
          if (err instanceof WorldMapTileCancelledError) throw err;
          for (const [cx, cz] of group.list) {
            const ck = `${cx},${cz}`;
            if (!this.chunkCache.has(ck)) {
              this.chunkCache.set(ck, makeCorruptChunkPlaceholder(cx, cz));
            }
          }
        }
        continue;
      }

      let fd = -1;
      try {
        fd = fs.openSync(handle.filePath, "r");
        for (const [cx, cz] of group.list) {
          if ((chunksProcessed & 7) === 0 && this.shouldCancel?.()) {
            throw new WorldMapTileCancelledError();
          }
          chunksProcessed++;
          const ck = `${cx},${cz}`;
          if (this.chunkCache.has(ck)) continue;
          const lx = floorMod(cx, 32);
          const lz = floorMod(cz, 32);
          const slotIdx = lx + lz * 32;
          const loc = handle.locationTable.readUInt32BE(slotIdx * 4);
          if (loc === 0) {
            this.chunkCache.set(ck, null);
            continue;
          }
          const chunk = await this.decodeSingleChunkFromFd(fd, handle.fileSize, loc, cx, cz);
          this.chunkCache.set(ck, chunk);
        }
      } catch (err) {
        if (err instanceof WorldMapTileCancelledError) throw err;
        for (const [cx, cz] of group.list) {
          const ck = `${cx},${cz}`;
          if (!this.chunkCache.has(ck)) {
            this.chunkCache.set(ck, makeCorruptChunkPlaceholder(cx, cz));
          }
        }
      } finally {
        if (fd >= 0) {
          try {
            fs.closeSync(fd);
          } catch {
            // Ignore close errors
          }
        }
      }
    }
  }

  async getChunk(cx: number, cz: number): Promise<DecodedMapChunk | null> {
    const ck = `${cx},${cz}`;
    if (this.chunkCache.has(ck)) {
      return this.chunkCache.get(ck) ?? null;
    }
    await this.loadChunksForTile([[cx, cz]]);
    return this.chunkCache.get(ck) ?? null;
  }

  getLoadedChunk(cx: number, cz: number): DecodedMapChunk | null {
    return this.chunkCache.get(`${cx},${cz}`) ?? null;
  }

  private async decodeSingleChunkFromBuffer(
    regionBuf: Buffer,
    loc: number,
    cx: number,
    cz: number,
  ): Promise<DecodedMapChunk> {
    const sectorOffset = loc >>> 8;
    const sectorCount = loc & 0xff;
    const byteOffset = sectorOffset * MCA_SECTOR_BYTES;
    if (sectorOffset < 2 || sectorCount === 0 || byteOffset + 5 > regionBuf.length) {
      return makeCorruptChunkPlaceholder(cx, cz);
    }
    const length = regionBuf.readUInt32BE(byteOffset);
    const compressionType = regionBuf[byteOffset + 4]!;
    if (
      (compressionType & 0x80) !== 0 ||
      (compressionType !== 1 && compressionType !== 2 && compressionType !== 3) ||
      length <= 1 ||
      byteOffset + 4 + length > regionBuf.length
    ) {
      return makeCorruptChunkPlaceholder(cx, cz);
    }
    const payload = regionBuf.subarray(byteOffset + 5, byteOffset + 4 + length);
    return this.decodeChunkPayload(payload, compressionType, cx, cz);
  }

  private async decodeSingleChunkFromFd(
    fd: number,
    fileSize: number,
    loc: number,
    cx: number,
    cz: number,
  ): Promise<DecodedMapChunk> {
    const sectorOffset = loc >>> 8;
    const sectorCount = loc & 0xff;
    const byteOffset = sectorOffset * MCA_SECTOR_BYTES;
    if (sectorOffset < 2 || sectorCount === 0 || byteOffset + 5 > fileSize) {
      return makeCorruptChunkPlaceholder(cx, cz);
    }

    // Read 5-byte chunk length + compression header first
    const hdr = Buffer.allocUnsafe(5);
    const hdrRead = fs.readSync(fd, hdr, 0, 5, byteOffset);
    if (hdrRead < 5) {
      return makeCorruptChunkPlaceholder(cx, cz);
    }
    const length = hdr.readUInt32BE(0);
    const compressionType = hdr[4]!;
    if (
      (compressionType & 0x80) !== 0 ||
      (compressionType !== 1 && compressionType !== 2 && compressionType !== 3) ||
      length <= 1 ||
      byteOffset + 4 + length > fileSize
    ) {
      return makeCorruptChunkPlaceholder(cx, cz);
    }

    const payloadLen = length - 1;
    const payload = Buffer.allocUnsafe(payloadLen);
    let readSoFar = 0;
    while (readSoFar < payloadLen) {
      const n = fs.readSync(fd, payload, readSoFar, payloadLen - readSoFar, byteOffset + 5 + readSoFar);
      if (n <= 0) return makeCorruptChunkPlaceholder(cx, cz);
      readSoFar += n;
    }

    return this.decodeChunkPayload(payload, compressionType, cx, cz);
  }

  private async decodeChunkPayload(
    payload: Uint8Array,
    compressionType: number,
    cx: number,
    cz: number,
  ): Promise<DecodedMapChunk> {
    let rawNbtBytes: Uint8Array;
    try {
      if (compressionType === 2) {
        rawNbtBytes = unzlibSafe(payload, this.maxChunkBytes);
      } else if (compressionType === 1) {
        rawNbtBytes = gunzipSafe(payload, this.maxChunkBytes);
      } else {
        if (payload.byteLength > this.maxChunkBytes) {
          throw new DecompressionLimitError(this.maxChunkBytes);
        }
        rawNbtBytes = payload;
      }
    } catch {
      return makeCorruptChunkPlaceholder(cx, cz);
    }

    let nbt: Record<string, unknown>;
    try {
      const parsed = await NBT.read(rawNbtBytes, {
        endian: "big",
        compression: null,
        bedrockLevel: false,
      });
      if (!parsed.data || typeof parsed.data !== "object") {
        return makeCorruptChunkPlaceholder(cx, cz);
      }
      nbt = parsed.data as Record<string, unknown>;
    } catch {
      return makeCorruptChunkPlaceholder(cx, cz);
    }

    const report = classifyDecodedChunkEligibility(nbt, cx, cz, this.expectedDataVersion);
    const eligibility =
      report.trafficLight === "green"
        ? WORLD_MAP_ELIG_GREEN
        : report.trafficLight === "yellow"
          ? WORLD_MAP_ELIG_YELLOW
          : WORLD_MAP_ELIG_RED;

    // P0-8: strict scalar conversion of nbtify Int8 wrapper (default 0/false if omitted!)
    const levelObj =
      nbt.Level && typeof nbt.Level === "object" && !Array.isArray(nbt.Level)
        ? (nbt.Level as Record<string, unknown>)
        : undefined;
    const rawIsLightOn = nbt.isLightOn !== undefined ? nbt.isLightOn : levelObj?.isLightOn;
    const isLightOn = toNum(rawIsLightOn, 0) !== 0;

    // Extract raw sections array without trusting HEIGHTMAPS
    let rawSections: unknown;
    if (nbt.sections !== undefined) rawSections = nbt.sections;
    else if (nbt.Sections !== undefined) rawSections = nbt.Sections;
    else if (levelObj && levelObj.Sections !== undefined) rawSections = levelObj.Sections;
    else rawSections = [];

    const sections = new Map<number, DecodedMapSection>();
    const nonAirYs: number[] = [];
    let minSectionY = Number.POSITIVE_INFINITY;
    let maxSectionY = Number.NEGATIVE_INFINITY;
    let hasCorruptLight = false;

    if (Array.isArray(rawSections)) {
      for (let i = 0; i < rawSections.length; i++) {
        const rawSec = rawSections[i];
        if (!rawSec || typeof rawSec !== "object" || Array.isArray(rawSec)) {
          return makeCorruptChunkPlaceholder(cx, cz);
        }
        const secObj = rawSec as Record<string, unknown>;
        if (!isStrictNbtInt(secObj.Y)) {
          return makeCorruptChunkPlaceholder(cx, cz);
        }
        const sy = toNum(secObj.Y, NaN);
        try {
          const decoded = buildDecodedSection(sy, secObj);
          sections.set(sy, decoded);
          if (sy < minSectionY) minSectionY = sy;
          if (sy > maxSectionY) maxSectionY = sy;
          if (!decoded.isAllAir) nonAirYs.push(sy);
          if (decoded.hasCorruptLightArray) hasCorruptLight = true;
        } catch {
          return makeCorruptChunkPlaceholder(cx, cz);
        }
      }
    }

    nonAirYs.sort((a, b) => b - a);
    return {
      cx,
      cz,
      eligibility,
      isLightOn,
      hasCorruptLight,
      minSectionY: Number.isFinite(minSectionY) ? minSectionY : 0,
      maxSectionY: Number.isFinite(maxSectionY) ? maxSectionY : -1,
      sections,
      nonAirSectionYsDesc: nonAirYs,
    };
  }
}

function makeCorruptChunkPlaceholder(cx: number, cz: number): DecodedMapChunk {
  return {
    cx,
    cz,
    eligibility: WORLD_MAP_ELIG_RED,
    isLightOn: false,
    hasCorruptLight: true,
    minSectionY: 0,
    maxSectionY: -1,
    sections: new Map(),
    nonAirSectionYsDesc: [],
  };
}

// ---------------------------------------------------------------------------
// Sparse Uncommitted Delta Indexing
// ---------------------------------------------------------------------------

const AIR_BLOCK_STATE: BlockStateSpec = makeBlockState("minecraft:air");

interface ColumnDeltaIndex {
  minY: number;
  maxY: number;
  readonly byY: Map<number, BlockStateSpec>;
}

interface ParsedDeltaSet {
  readonly byColumn: Map<string, ColumnDeltaIndex>;
  readonly tileAffected: boolean;
  readonly dirtyChunkKeys: Set<string>;
}

function parseUncommittedDeltasForTile(
  deltas: ReadonlyMap<string, string | null> | undefined,
  worldX0: number,
  worldZ0: number,
  tileSpan: number,
  dimMinY: number,
  dimMaxY: number,
): ParsedDeltaSet {
  const byColumn = new Map<string, ColumnDeltaIndex>();
  const dirtyChunkKeys = new Set<string>();
  if (!deltas || deltas.size === 0) {
    return { byColumn, tileAffected: false, dirtyChunkKeys };
  }

  const worldX1 = worldX0 + tileSpan - 1;
  const worldZ1 = worldZ0 + tileSpan - 1;

  // Deltas within +/-15 blocks of the tile directly affect tile visuals or lighting!
  const influenceMinX = worldX0 - LIGHT_HALO_RADIUS;
  const influenceMaxX = worldX1 + LIGHT_HALO_RADIUS;
  const influenceMinZ = worldZ0 - LIGHT_HALO_RADIUS;
  const influenceMaxZ = worldZ1 + LIGHT_HALO_RADIUS;

  // Keep deltas up to +/-31 blocks outside the tile so synthesized BFS halos around dirty edge chunks see them!
  const simKeepMinX = worldX0 - (LIGHT_HALO_RADIUS * 2 + 1);
  const simKeepMaxX = worldX1 + (LIGHT_HALO_RADIUS * 2 + 1);
  const simKeepMinZ = worldZ0 - (LIGHT_HALO_RADIUS * 2 + 1);
  const simKeepMaxZ = worldZ1 + (LIGHT_HALO_RADIUS * 2 + 1);

  const minTileCx = floorDiv(worldX0, 16);
  const maxTileCx = floorDiv(worldX1, 16);
  const minTileCz = floorDiv(worldZ0, 16);
  const maxTileCz = floorDiv(worldZ1, 16);

  let tileAffected = false;

  for (const [key, rawState] of deltas.entries()) {
    const parts = key.split(",");
    if (parts.length !== 3) continue;
    const x = Number(parts[0]);
    const y = Number(parts[1]);
    const z = Number(parts[2]);
    if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || !Number.isSafeInteger(z)) {
      continue;
    }
    if (y < dimMinY || y > dimMaxY) continue;
    if (x < simKeepMinX || x > simKeepMaxX || z < simKeepMinZ || z > simKeepMaxZ) {
      continue;
    }

    const spec = rawState === null ? AIR_BLOCK_STATE : parseStateStr(rawState);
    const colKey = `${x},${z}`;
    let col = byColumn.get(colKey);
    if (!col) {
      col = { minY: y, maxY: y, byY: new Map() };
      byColumn.set(colKey, col);
    } else {
      if (y < col.minY) col.minY = y;
      if (y > col.maxY) col.maxY = y;
    }
    col.byY.set(y, spec);

    if (
      x >= influenceMinX &&
      x <= influenceMaxX &&
      z >= influenceMinZ &&
      z <= influenceMaxZ
    ) {
      tileAffected = true;
      // Mark every tile chunk intersecting the 15-block halo of (x, z) as light-dirty!
      const cMinX = Math.max(minTileCx, floorDiv(x - LIGHT_HALO_RADIUS, 16));
      const cMaxX = Math.min(maxTileCx, floorDiv(x + LIGHT_HALO_RADIUS, 16));
      const cMinZ = Math.max(minTileCz, floorDiv(z - LIGHT_HALO_RADIUS, 16));
      const cMaxZ = Math.min(maxTileCz, floorDiv(z + LIGHT_HALO_RADIUS, 16));
      for (let cz = cMinZ; cz <= cMaxZ; cz++) {
        for (let cx = cMinX; cx <= cMaxX; cx++) {
          dirtyChunkKeys.add(`${cx},${cz}`);
        }
      }
    }
  }

  return { byColumn, tileAffected, dirtyChunkKeys };
}

// ---------------------------------------------------------------------------
// Deferred Synthesized 3D Light Solver (Only for isLightOn=0 / Corrupt / Delta Halo!)
// ---------------------------------------------------------------------------

interface DeferredPixelLightQuery {
  readonly pixelIdx: number;
  readonly wx: number;
  readonly wz: number;
  readonly aboveY: number;
  readonly surfaceEmission: number;
  /** Optional interior floor light query for glass translucency (`max(blAbove, blInside * 0.75)`). */
  readonly glassFloorY?: number;
  readonly glassFloorEmission?: number;
  /** Optional seabed light query for shallow glowing seabed under water. */
  readonly waterSeabedY?: number;
  readonly waterSeabedEmission?: number;
  readonly waterDepth?: number;
}

async function solveSynthesizedLightSubBlock(
  queries: readonly DeferredPixelLightQuery[],
  loader: TileChunkLoader,
  deltaSet: ParsedDeltaSet,
  dimMinY: number,
  dimMaxY: number,
  dimensionHasSkyLight: boolean,
  getBlockLightProps: (spec: BlockStateSpec) => { readonly emission: number; readonly lightBlock: number },
  lightRg: Uint8Array,
  shouldCancel?: () => boolean,
): Promise<void> {
  if (queries.length === 0) return;
  if (shouldCancel?.()) throw new WorldMapTileCancelledError();

  let outMinX = Number.POSITIVE_INFINITY;
  let outMaxX = Number.NEGATIVE_INFINITY;
  let outMinZ = Number.POSITIVE_INFINITY;
  let outMaxZ = Number.NEGATIVE_INFINITY;
  let outMinY = Number.POSITIVE_INFINITY;
  let outMaxY = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < queries.length; i++) {
    const q = queries[i]!;
    if (q.wx < outMinX) outMinX = q.wx;
    if (q.wx > outMaxX) outMaxX = q.wx;
    if (q.wz < outMinZ) outMinZ = q.wz;
    if (q.wz > outMaxZ) outMaxZ = q.wz;
    if (q.aboveY < outMinY) outMinY = q.aboveY;
    if (q.aboveY > outMaxY) outMaxY = q.aboveY;
    if (q.glassFloorY !== undefined) {
      if (q.glassFloorY < outMinY) outMinY = q.glassFloorY;
      if (q.glassFloorY > outMaxY) outMaxY = q.glassFloorY;
    }
    if (q.waterSeabedY !== undefined) {
      if (q.waterSeabedY < outMinY) outMinY = q.waterSeabedY;
      if (q.waterSeabedY > outMaxY) outMaxY = q.waterSeabedY;
    }
  }

  // Expand simulation box by +/-15 in all 3 axes so we NEVER rely on stale disk BlockLight!
  const simMinX = outMinX - LIGHT_HALO_RADIUS;
  const simMaxX = outMaxX + LIGHT_HALO_RADIUS;
  const simMinZ = outMinZ - LIGHT_HALO_RADIUS;
  const simMaxZ = outMaxZ + LIGHT_HALO_RADIUS;
  const simMinY = Math.max(dimMinY, outMinY - LIGHT_HALO_RADIUS);
  const simMaxY = Math.min(dimMaxY + 1, outMaxY + LIGHT_HALO_RADIUS);

  // Ensure all chunks intersecting the simulation box (including across region seams!) are loaded
  const minSimCx = floorDiv(simMinX, 16);
  const maxSimCx = floorDiv(simMaxX, 16);
  const minSimCz = floorDiv(simMinZ, 16);
  const maxSimCz = floorDiv(simMaxZ, 16);
  const neededChunks: Array<readonly [number, number]> = [];
  for (let cz = minSimCz; cz <= maxSimCz; cz++) {
    for (let cx = minSimCx; cx <= maxSimCx; cx++) {
      neededChunks.push([cx, cz]);
    }
  }
  await loader.loadChunksForTile(neededChunks);
  if (shouldCancel?.()) throw new WorldMapTileCancelledError();

  const sx = simMaxX - simMinX + 1;
  const sy = simMaxY - simMinY + 1;
  const sz = simMaxZ - simMinZ + 1;
  const layer = sx * sz;
  const vol = sx * sy * sz;

  const lightBlock = new Uint8Array(vol);
  const blockLight = new Uint8Array(vol);
  const skyLight = dimensionHasSkyLight ? new Uint8Array(vol) : null;

  const blBuckets: number[][] = Array.from({ length: 16 }, () => []);
  const slBuckets: number[][] | null = dimensionHasSkyLight
    ? Array.from({ length: 16 }, () => [])
    : null;
  let hasAnyBlockEmitter = false;

  // Populate lightBlock, block-light emitters, and top-down direct skyLight from real dimMaxY
  for (let wz = simMinZ; wz <= simMaxZ; wz++) {
    const cz = floorDiv(wz, 16);
    const lz = floorMod(wz, 16);
    const zOff = (wz - simMinZ) * sx;
    for (let wx = simMinX; wx <= simMaxX; wx++) {
      const cx = floorDiv(wx, 16);
      const lx = floorMod(wx, 16);
      const chunk = loader.getLoadedChunk(cx, cz);
      const colDelta = deltaSet.byColumn.get(`${wx},${wz}`);
      const xLocal = wx - simMinX;

      // P0-01 / P0-8: Ungenerated / absent neighbor chunks are unknown coverage (conservatively opaque),
      // so missing chunks NEVER leak fake sideways sunlight into underground caves/rooms!
      if (!chunk && !colDelta) {
        for (let y = simMinY; y <= simMaxY; y++) {
          lightBlock[(y - simMinY) * layer + zOff + xLocal] = 15;
        }
        continue;
      }

      // Compute direct skylight down from real dimMaxY to simMaxY (O(1) skipping empty/air sections!)
      let directSky = dimensionHasSkyLight ? 15 : 0;
      if (dimensionHasSkyLight && simMaxY < dimMaxY) {
        const startTopY = Math.min(
          dimMaxY,
          Math.max(
            chunk && chunk.nonAirSectionYsDesc.length > 0
              ? chunk.nonAirSectionYsDesc[0]! * 16 + 15
              : dimMinY - 1,
            colDelta ? colDelta.maxY : dimMinY - 1,
          ),
        );
        const stopTopY = simMaxY + 1;
        if (startTopY >= stopTopY) {
          let curY = startTopY;
          while (curY >= stopTopY && directSky > 0) {
            const curSy = floorDiv(curY, 16);
            const secLoY = Math.max(stopTopY, curSy * 16);
            const secHasDelta =
              colDelta !== undefined &&
              colDelta.maxY >= secLoY &&
              colDelta.minY <= curY;
            const sec = chunk ? chunk.sections.get(curSy) : undefined;
            if (!secHasDelta && (!sec || sec.isAllAir)) {
              curY = secLoY - 1;
              continue;
            }
            for (let y = curY; y >= secLoY && directSky > 0; y--) {
              const spec =
                colDelta?.byY.get(y) ??
                (sec ? getSectionBlockAt(sec, lx, y - curSy * 16, lz) : null);
              if (!spec || isSkippableAirId(spec.blockId)) continue;
              const props = getBlockLightProps(spec);
              if (props.lightBlock >= 15) {
                directSky = 0;
              } else if (props.lightBlock > 0) {
                directSky = Math.max(0, directSky - props.lightBlock);
              }
            }
            curY = secLoY - 1;
          }
        }
      }

      // Walk through the simulation box [simMaxY .. simMinY] top-down
      let curY = simMaxY;
      while (curY >= simMinY) {
        const curSy = floorDiv(curY, 16);
        const secLoY = Math.max(simMinY, curSy * 16);
        const secHasDelta =
          colDelta !== undefined &&
          colDelta.maxY >= secLoY &&
          colDelta.minY <= curY;
        const sec = chunk ? chunk.sections.get(curSy) : undefined;

        if (!secHasDelta && (!sec || sec.isAllAir)) {
          if (skyLight && directSky > 0) {
            for (let y = curY; y >= secLoY; y--) {
              const idx = (y - simMinY) * layer + zOff + xLocal;
              skyLight[idx] = directSky;
              if (directSky >= 2) slBuckets![directSky]!.push(idx);
            }
          }
          curY = secLoY - 1;
          continue;
        }

        for (let y = curY; y >= secLoY; y--) {
          const idx = (y - simMinY) * layer + zOff + xLocal;
          const spec =
            y <= dimMaxY
              ? colDelta?.byY.get(y) ??
                (sec ? getSectionBlockAt(sec, lx, y - curSy * 16, lz) : null)
              : null;

          if (spec && !isSkippableAirId(spec.blockId)) {
            const props = getBlockLightProps(spec);
            lightBlock[idx] = props.lightBlock;
            if (props.emission > 0) {
              const em = props.emission > 15 ? 15 : props.emission;
              blockLight[idx] = em;
              blBuckets[em]!.push(idx);
              hasAnyBlockEmitter = true;
            }
            if (skyLight) {
              if (props.lightBlock >= 15) {
                directSky = 0;
              } else if (props.lightBlock > 0) {
                directSky = Math.max(0, directSky - props.lightBlock);
              }
              if (directSky > 0) {
                skyLight[idx] = directSky;
                if (directSky >= 2) slBuckets![directSky]!.push(idx);
              }
            }
          } else {
            if (skyLight && directSky > 0) {
              skyLight[idx] = directSky;
              if (directSky >= 2) slBuckets![directSky]!.push(idx);
            }
          }
        }
        curY = secLoY - 1;
      }
    }
  }

  // 16-bucket descending BFS for BlockLight (exact emission - max(1, lightBlock) attenuation)
  if (hasAnyBlockEmitter) {
    for (let level = 15; level >= 2; level--) {
      const bucket = blBuckets[level]!;
      for (let bi = 0; bi < bucket.length; bi++) {
        const cur = bucket[bi]!;
        if (blockLight[cur] !== level) continue;
        const y = Math.floor(cur / layer);
        const rem = cur - y * layer;
        const z = Math.floor(rem / sx);
        const x = rem - z * sx;
        for (let d = 0; d < 6; d++) {
          const dir = DIRS6[d]!;
          const nx = x + dir[0];
          const ny = y + dir[1];
          const nz = z + dir[2];
          if (nx < 0 || ny < 0 || nz < 0 || nx >= sx || ny >= sy || nz >= sz) continue;
          const ni = ny * layer + nz * sx + nx;
          const lb = lightBlock[ni]!;
          if (lb >= 15) continue;
          const atten = lb > 1 ? lb : 1;
          const nextL = level - atten;
          if (nextL > blockLight[ni]!) {
            blockLight[ni] = nextL;
            if (nextL >= 2) blBuckets[nextL]!.push(ni);
          }
        }
      }
      bucket.length = 0;
    }
  }

  // 16-bucket descending BFS for SkyLight lateral + cave-mouth propagation
  if (skyLight && slBuckets) {
    for (let level = 15; level >= 2; level--) {
      const bucket = slBuckets[level]!;
      for (let bi = 0; bi < bucket.length; bi++) {
        const cur = bucket[bi]!;
        if (skyLight[cur] !== level) continue;
        const y = Math.floor(cur / layer);
        const rem = cur - y * layer;
        const z = Math.floor(rem / sx);
        const x = rem - z * sx;
        for (let d = 0; d < 6; d++) {
          const dir = DIRS6[d]!;
          const nx = x + dir[0];
          const ny = y + dir[1];
          const nz = z + dir[2];
          if (nx < 0 || ny < 0 || nz < 0 || nx >= sx || ny >= sy || nz >= sz) continue;
          const ni = ny * layer + nz * sx + nx;
          const lb = lightBlock[ni]!;
          if (lb >= 15) continue;
          const atten = lb > 1 ? lb : 1;
          const nextL = level - atten;
          if (nextL > skyLight[ni]!) {
            skyLight[ni] = nextL;
            if (nextL >= 2) slBuckets[nextL]!.push(ni);
          }
        }
      }
      bucket.length = 0;
    }
  }

  const readSimBlockLight = (wx: number, wy: number, wz: number): number => {
    const clampedY = Math.max(simMinY, Math.min(simMaxY, wy));
    const idx = (clampedY - simMinY) * layer + (wz - simMinZ) * sx + (wx - simMinX);
    return blockLight[idx]!;
  };

  const readSimSkyLight = (wx: number, wy: number, wz: number): number => {
    if (!skyLight) return 0;
    const clampedY = Math.max(simMinY, Math.min(simMaxY, wy));
    const idx = (clampedY - simMinY) * layer + (wz - simMinZ) * sx + (wx - simMinX);
    return skyLight[idx]!;
  };

  for (let i = 0; i < queries.length; i++) {
    const q = queries[i]!;
    let bl = Math.max(readSimBlockLight(q.wx, q.aboveY, q.wz), q.surfaceEmission);
    if (q.glassFloorY !== undefined) {
      const blInside = Math.max(
        readSimBlockLight(q.wx, q.glassFloorY, q.wz),
        q.glassFloorEmission ?? 0,
      );
      bl = Math.min(15, Math.round(Math.max(bl, blInside * 0.75)));
    } else if (q.waterSeabedY !== undefined && q.waterDepth !== undefined) {
      const blBed = Math.max(
        readSimBlockLight(q.wx, q.waterSeabedY, q.wz),
        q.waterSeabedEmission ?? 0,
      );
      bl = Math.max(bl, Math.max(0, blBed - q.waterDepth));
    }
    const sl = readSimSkyLight(q.wx, q.aboveY, q.wz);
    lightRg[q.pixelIdx * 2] = Math.max(0, Math.min(15, bl)) * 17;
    lightRg[q.pixelIdx * 2 + 1] = Math.max(0, Math.min(15, sl)) * 17;
  }
}

// ---------------------------------------------------------------------------
// Main 2D Tile Renderer (`renderWorldMapTile`)
// ---------------------------------------------------------------------------

/**
 * Renders a 2D map tile (`WorldMapTileData` + `RBT2` binary) directly from read-only `.mca` chunks
 * without trusting `HEIGHTMAPS`, honoring Codex P0-4 & P0-8 chunk eligibility and lighting semantics.
 */
export async function renderWorldMapTile(
  opts: RenderWorldMapTileOptions,
): Promise<RenderWorldMapTileResult> {
  const t0 = performance.now();
  const shouldCancel = opts.shouldCancel;
  const checkCancel = (): void => {
    if (shouldCancel?.()) {
      throw new WorldMapTileCancelledError();
    }
  };
  checkCancel();

  const resolvedWorldDir = path.resolve(opts.worldDir);
  const tileSize = opts.tileSize ?? WORLD_MAP_TILE_SIZE;
  const zoomLevel = opts.zoomLevel;
  if (!Number.isSafeInteger(tileSize) || tileSize <= 0) {
    throw new RangeError(`Invalid tileSize: ${tileSize}`);
  }
  if (
    zoomLevel !== 1 &&
    zoomLevel !== 2 &&
    zoomLevel !== 4 &&
    zoomLevel !== 8 &&
    zoomLevel !== 16
  ) {
    throw new RangeError(`Invalid zoomLevel: ${String(zoomLevel)}`);
  }

  let dataVersion = opts.dataVersion;
  if (dataVersion === undefined) {
    const meta = await readWorldMapLevelMetadata(resolvedWorldDir);
    dataVersion = meta.dataVersion;
  }
  checkCancel();

  const dimensionId = normalizeDimensionId(opts.dimensionId ?? "minecraft:overworld");
  const mode: WorldMapRenderMode =
    opts.mode ?? (dimensionId === "minecraft:the_nether" ? "cave" : "surface");
  const [dimMinY, dimMaxY] = getWorldDimensionYRange(dimensionId);
  const dimensionHasSkyLight =
    dimensionId !== "minecraft:the_nether" && dimensionId !== "minecraft:the_end";

  const { regionDir } = resolveDimensionSubdirs(
    resolvedWorldDir,
    dimensionId,
    dataVersion,
  );

  const visualResolver = opts.visualResolver ?? createDefaultWorldMapVisualResolver();
  const snapshot: McVersionSnapshot = loadVersionSnapshotOrFallbackReadOnly(
    dataVersion ?? 4671,
  );
  const maxChunkBytes =
    opts.maxChunkDecompressedBytes ?? DEFAULT_MAX_CHUNK_DECOMPRESSED_BYTES;
  const opaqueSeagrass = opts.opaqueSeagrass === true;
  const includeTopTex = zoomLevel === 1 && opts.includeTopTex !== false;
  const useSingleVoxelSample = zoomLevel >= 2;
  const skipSynthesizedLightBfs = zoomLevel >= 4;
  const useLowZoom2x2BlockSampling = zoomLevel >= 8;

  const tileSpan = tileSize * zoomLevel;
  const worldX0 = opts.tileX * tileSpan;
  const worldZ0 = opts.tileZ * tileSpan;
  const worldX1 = worldX0 + tileSpan - 1;
  const worldZ1 = worldZ0 + tileSpan - 1;

  const minCx = floorDiv(worldX0, 16);
  const maxCx = floorDiv(worldX1, 16);
  const minCz = floorDiv(worldZ0, 16);
  const maxCz = floorDiv(worldZ1, 16);

  const chunksPerAxisX = maxCx - minCx + 1;
  const chunksPerAxisZ = maxCz - minCz + 1;
  const eligibilityGridSize = Math.min(16, Math.max(1, Math.min(chunksPerAxisX, chunksPerAxisZ)));

  const totalPixels = tileSize * tileSize;
  const eligibilityGrid = new Uint8Array(eligibilityGridSize * eligibilityGridSize);
  const colorRgba = new Uint8Array(totalPixels * 4);
  const surfaceHeight = new Int16Array(totalPixels);
  const seabedHeight = new Int16Array(totalPixels);
  const lightRg = new Uint8Array(totalPixels * 2);
  const topTexMeta = includeTopTex ? new Uint16Array(totalPixels) : undefined;

  surfaceHeight.fill(WORLD_MAP_EMPTY_HEIGHT);
  seabedHeight.fill(WORLD_MAP_EMPTY_HEIGHT);

  const deltaSet = parseUncommittedDeltasForTile(
    opts.uncommittedDeltas,
    worldX0,
    worldZ0,
    tileSpan,
    dimMinY,
    dimMaxY,
  );

  // Per-tile memoization caches for visual & light physics lookups (zero string-concat allocations!)
  const visualCache = new Map<string, Map<string, WorldMapBlockVisual>>();
  let lastVisStateStr = "";
  let lastVisBiome = "";
  let lastVisResult: WorldMapBlockVisual | null = null;
  const resolveVisualCached = (
    spec: BlockStateSpec,
    biomeId: string,
  ): WorldMapBlockVisual => {
    if (
      lastVisResult !== null &&
      spec.stateStr === lastVisStateStr &&
      biomeId === lastVisBiome
    ) {
      return lastVisResult;
    }
    let byBiome = visualCache.get(spec.stateStr);
    if (!byBiome) {
      byBiome = new Map();
      visualCache.set(spec.stateStr, byBiome);
    }
    let vis = byBiome.get(biomeId);
    if (!vis) {
      vis = visualResolver(spec.blockId, biomeId, spec.properties);
      byBiome.set(biomeId, vis);
    }
    lastVisStateStr = spec.stateStr;
    lastVisBiome = biomeId;
    lastVisResult = vis;
    return vis;
  };

  const lightPropsCache = new Map<
    string,
    { readonly emission: number; readonly lightBlock: number }
  >();
  const getBlockLightProps = (
    spec: BlockStateSpec,
  ): { readonly emission: number; readonly lightBlock: number } => {
    let cached = lightPropsCache.get(spec.stateStr);
    if (cached) return cached;
    const vis = resolveVisualCached(spec, "minecraft:plains");
    const phys = getBlockPhysics(snapshot, spec);
    let lb: number;
    if (vis.kind === "air") {
      lb = 0;
    } else if (vis.kind === "glass") {
      lb = spec.blockId === "minecraft:tinted_glass" ? 15 : 0;
    } else if (
      vis.kind === "water" ||
      vis.kind === "seagrass" ||
      vis.kind === "foliage"
    ) {
      lb = Math.min(1, Math.max(0, phys.lightBlock > 0 ? phys.lightBlock : 1));
    } else {
      lb = phys.lightBlock;
    }
    const emission = Math.max(vis.emission, phys.lightEmission);
    cached = { emission, lightBlock: lb };
    lightPropsCache.set(spec.stateStr, cached);
    return cached;
  };

  const getBlockAtten = (spec: BlockStateSpec): number =>
    getBlockLightProps(spec).lightBlock;

  // Phase 1: Batch-load chunks covered by the tile
  // For zoomLevel >= 8, sample at most 1 representative chunk per 2x2 chunk block using O(1) header presence!
  const loader = new TileChunkLoader(regionDir, dataVersion, maxChunkBytes, shouldCancel);
  const tileChunkCoords: Array<readonly [number, number]> = [];
  const populatedChunkKeys = useLowZoom2x2BlockSampling ? new Set<string>() : null;
  const blockRepChunk = useLowZoom2x2BlockSampling
    ? new Map<string, readonly [number, number]>()
    : null;

  if (useLowZoom2x2BlockSampling) {
    const deltaDirectChunkKeys = new Set<string>();
    if (deltaSet.tileAffected) {
      for (const colKey of deltaSet.byColumn.keys()) {
        const comma = colKey.indexOf(",");
        if (comma <= 0) continue;
        const wx = Number(colKey.slice(0, comma));
        const wz = Number(colKey.slice(comma + 1));
        const cx = floorDiv(wx, 16);
        const cz = floorDiv(wz, 16);
        if (cx >= minCx && cx <= maxCx && cz >= minCz && cz <= maxCz) {
          deltaDirectChunkKeys.add(`${cx},${cz}`);
        }
      }
    }

    const startBx = minCx & ~1;
    const endBx = maxCx & ~1;
    const startBz = minCz & ~1;
    const endBz = maxCz & ~1;
    const queuedCoords = new Set<string>();
    let blocksScanned = 0;

    for (let bz = startBz; bz <= endBz; bz += 2) {
      for (let bx = startBx; bx <= endBx; bx += 2) {
        if ((blocksScanned & 7) === 0) checkCancel();
        blocksScanned++;

        let repCx = 0;
        let repCz = 0;
        let hasRep = false;
        let repIsDelta = false;

        for (let dz = 0; dz < 2; dz++) {
          const cz = bz + dz;
          if (cz < minCz || cz > maxCz) continue;
          for (let dx = 0; dx < 2; dx++) {
            const cx = bx + dx;
            if (cx < minCx || cx > maxCx) continue;
            if (!loader.hasChunkOnDisk(cx, cz)) continue;
            const ck = `${cx},${cz}`;
            populatedChunkKeys!.add(ck);
            const isDelta = deltaDirectChunkKeys.has(ck);
            if (!hasRep || (isDelta && !repIsDelta)) {
              repCx = cx;
              repCz = cz;
              hasRep = true;
              repIsDelta = isDelta;
            }
          }
        }

        if (hasRep) {
          blockRepChunk!.set(`${bx},${bz}`, [repCx, repCz]);
          const repKey = `${repCx},${repCz}`;
          if (!queuedCoords.has(repKey)) {
            queuedCoords.add(repKey);
            tileChunkCoords.push([repCx, repCz]);
          }
        }
      }
    }

    // Also load any non-representative chunks directly touched by uncommitted deltas
    for (const ck of deltaDirectChunkKeys) {
      if (queuedCoords.has(ck)) continue;
      const comma = ck.indexOf(",");
      const cx = Number(ck.slice(0, comma));
      const cz = Number(ck.slice(comma + 1));
      if (loader.hasChunkOnDisk(cx, cz)) {
        queuedCoords.add(ck);
        tileChunkCoords.push([cx, cz]);
      }
    }
  } else {
    for (let cz = minCz; cz <= maxCz; cz++) {
      for (let cx = minCx; cx <= maxCx; cx++) {
        tileChunkCoords.push([cx, cz]);
      }
    }
  }
  await loader.loadChunksForTile(tileChunkCoords);
  checkCancel();

  // Fill 16x16 eligibilityGrid (worst-severity priority RED > YELLOW > GREEN > EMPTY)
  // and detect which chunks genuinely require synthesized light!
  let sampledChunkCount = 0;
  const synthesizedChunkKeys = new Set<string>(deltaSet.dirtyChunkKeys);

  if (useLowZoom2x2BlockSampling) {
    for (const [cx, cz] of tileChunkCoords) {
      const chunk = loader.getLoadedChunk(cx, cz);
      if (!chunk) continue;
      sampledChunkCount++;
      const cellX = Math.min(
        eligibilityGridSize - 1,
        Math.floor(((cx - minCx) * eligibilityGridSize) / chunksPerAxisX),
      );
      const cellZ = Math.min(
        eligibilityGridSize - 1,
        Math.floor(((cz - minCz) * eligibilityGridSize) / chunksPerAxisZ),
      );
      const cellIdx = cellZ * eligibilityGridSize + cellX;
      if (chunk.eligibility > eligibilityGrid[cellIdx]!) {
        eligibilityGrid[cellIdx] = chunk.eligibility;
      }
      if (!chunk.isLightOn || chunk.hasCorruptLight) {
        synthesizedChunkKeys.add(`${cx},${cz}`);
      }
    }
  } else {
    for (let cz = minCz; cz <= maxCz; cz++) {
      const cellZ = Math.min(
        eligibilityGridSize - 1,
        Math.floor(((cz - minCz) * eligibilityGridSize) / chunksPerAxisZ),
      );
      for (let cx = minCx; cx <= maxCx; cx++) {
        const chunk = loader.getLoadedChunk(cx, cz);
        if (!chunk) continue;
        sampledChunkCount++;
        const cellX = Math.min(
          eligibilityGridSize - 1,
          Math.floor(((cx - minCx) * eligibilityGridSize) / chunksPerAxisX),
        );
        const cellIdx = cellZ * eligibilityGridSize + cellX;
        if (chunk.eligibility > eligibilityGrid[cellIdx]!) {
          eligibilityGrid[cellIdx] = chunk.eligibility;
        }
        // P0-8: ONLY trigger synthesized light when isLightOn === false or corrupt light array
        // (NEVER for valid omitted BlockLight/SkyLight on isLightOn=1 chunks!)
        if (!chunk.isLightOn || chunk.hasCorruptLight) {
          synthesizedChunkKeys.add(`${cx},${cz}`);
        }
      }
    }
  }

  const hasAnyDelta = deltaSet.byColumn.size > 0;
  const hasAnySynth = synthesizedChunkKeys.size > 0;

  // Group deferred light queries by (SYNTH_SUBBLOCK_CHUNKS x SYNTH_SUBBLOCK_CHUNKS) sub-blocks
  const deferredBySubBlock = new Map<string, DeferredPixelLightQuery[]>();
  const enqueueDeferredLight = (
    cx: number,
    cz: number,
    query: DeferredPixelLightQuery,
  ): void => {
    const sbKey = `${floorDiv(cx, SYNTH_SUBBLOCK_CHUNKS)},${floorDiv(cz, SYNTH_SUBBLOCK_CHUNKS)}`;
    let list = deferredBySubBlock.get(sbKey);
    if (!list) {
      list = [];
      deferredBySubBlock.set(sbKey, list);
    }
    list.push(query);
  };

  // Helper to read a block & biome at (wx, y, wz) with uncommitted delta overlay
  const getBlockAt = (
    chunk: DecodedMapChunk | null,
    colDelta: ColumnDeltaIndex | undefined,
    lx: number,
    y: number,
    lz: number,
  ): BlockStateSpec | null => {
    if (colDelta) {
      const over = colDelta.byY.get(y);
      if (over !== undefined) return isSkippableAirId(over.blockId) ? null : over;
    }
    if (!chunk) return null;
    const sec = chunk.sections.get(floorDiv(y, 16));
    if (!sec || sec.isAllAir) return null;
    return getSectionBlockAt(sec, lx, floorMod(y, 16), lz, useSingleVoxelSample);
  };

  const getBiomeAt = (
    chunk: DecodedMapChunk | null,
    lx: number,
    y: number,
    lz: number,
  ): string => {
    if (!chunk) return "minecraft:plains";
    const sec = chunk.sections.get(floorDiv(y, 16));
    if (!sec) return "minecraft:plains";
    return getSectionBiomeAt(sec, lx, floorMod(y, 16), lz, useSingleVoxelSample);
  };

  interface ScannedColumnSample {
    readonly r: number;
    readonly g: number;
    readonly b: number;
    readonly surfaceY: number;
    readonly seabedY: number;
    readonly topTex: number;
    readonly blByte: number;
    readonly slByte: number;
    readonly deferredLight?: Omit<DeferredPixelLightQuery, "pixelIdx" | "wx" | "wz">;
  }

  const scanColumnSample = (
    chunk: DecodedMapChunk | null,
    colDelta: ColumnDeltaIndex | undefined,
    sampleCx: number,
    sampleCz: number,
    lx: number,
    lz: number,
  ): ScannedColumnSample | null => {
    const chunkTopY =
      chunk && chunk.nonAirSectionYsDesc.length > 0
        ? chunk.nonAirSectionYsDesc[0]! * 16 + 15
        : dimMinY - 1;
    const highestDataY = Math.min(
      dimMaxY,
      Math.max(chunkTopY, colDelta ? colDelta.maxY : dimMinY - 1),
    );
    if (highestDataY < dimMinY) return null;

    let startY: number;
    if (mode === "slice_y") {
      const requestedCut = opts.cutY ?? 64;
      startY = Math.max(dimMinY, Math.min(dimMaxY, Math.trunc(requestedCut)));
      if (startY > highestDataY) startY = highestDataY;
    } else if (mode === "cave") {
      if (opts.cutY !== undefined) {
        startY = Math.max(dimMinY, Math.min(dimMaxY, Math.trunc(opts.cutY)));
      } else if (dimensionId === "minecraft:the_nether") {
        startY = Math.min(dimMaxY, 127);
      } else {
        startY = highestDataY;
      }
    } else {
      startY = highestDataY;
    }

    // Scan downward to find the primary visible hit (surface / cave floor / slice hit)
    let hitY = WORLD_MAP_EMPTY_HEIGHT;
    let hitSpec: BlockStateSpec | null = null;
    let hitVis: WorldMapBlockVisual | null = null;

    if (mode === "cave") {
      const isNether = dimensionId === "minecraft:the_nether";
      // State 0 = SEEK_CEILING, 1 = IN_CEILING, 2 = IN_CAVITY
      let caveState = 0;
      let airRun = 0;
      let curY = startY;

      while (curY >= dimMinY) {
        const curSy = floorDiv(curY, 16);
        const secLoY = Math.max(dimMinY, curSy * 16);
        const secHasDelta =
          colDelta !== undefined &&
          colDelta.maxY >= secLoY &&
          colDelta.minY <= curY;
        const sec = chunk ? chunk.sections.get(curSy) : undefined;

        // Fast O(1) skip of all-air sections!
        if (!secHasDelta && (!sec || sec.isAllAir)) {
          const skipped = curY - secLoY + 1;
          if (caveState === 1) {
            airRun += skipped;
            if (airRun >= 2) caveState = 2;
          } else if (caveState === 0 && isNether && secLoY < 120) {
            caveState = 2;
          }
          curY = secLoY - 1;
          continue;
        }

        const secBaseY = curSy << 4;
        for (let y = curY; y >= secLoY; y--) {
          if (caveState === 0 && isNether && y < 120) {
            caveState = 2;
          }
          const ly = y - secBaseY;
          let spec: BlockStateSpec | null;
          if (secHasDelta) {
            const over = colDelta!.byY.get(y);
            spec =
              over !== undefined
                ? isSkippableAirId(over.blockId)
                  ? null
                  : over
                : sec && !sec.isAllAir
                  ? getSectionBlockAt(sec, lx, ly, lz, useSingleVoxelSample)
                  : null;
          } else {
            spec = sec && !sec.isAllAir ? getSectionBlockAt(sec, lx, ly, lz, useSingleVoxelSample) : null;
          }
          if (!spec) {
            if (caveState === 1) {
              airRun++;
              if (airRun >= 2) caveState = 2;
            }
            continue;
          }
          const biome = sec ? getSectionBiomeAt(sec, lx, ly, lz, useSingleVoxelSample) : "minecraft:plains";
          const vis = resolveVisualCached(spec, biome);
          if (vis.kind === "air") {
            if (caveState === 1) {
              airRun++;
              if (airRun >= 2) caveState = 2;
            }
            continue;
          }

          if (caveState === 0) {
            caveState = 1;
            airRun = 0;
          } else if (caveState === 1) {
            // Still inside ceiling (resets any 1-block noise pocket!)
            airRun = 0;
          } else {
            // Found interior floor beneath open cavity!
            hitY = y;
            hitSpec = spec;
            hitVis = vis;
            break;
          }
        }
        if (hitSpec) break;
        curY = secLoY - 1;
      }
    } else {
      // "surface" or "slice_y" top-down scan with O(1) air-section skipping & tight unpacked column loop
      let curY = startY;
      const colXz = (lz << 4) | lx;
      while (curY >= dimMinY) {
        const curSy = floorDiv(curY, 16);
        const secBaseY = curSy << 4;
        const secLoY = Math.max(dimMinY, secBaseY);
        const secHasDelta =
          colDelta !== undefined &&
          colDelta.maxY >= secLoY &&
          colDelta.minY <= curY;
        const sec = chunk ? chunk.sections.get(curSy) : undefined;

        if (!secHasDelta && (!sec || sec.isAllAir)) {
          curY = secLoY - 1;
          continue;
        }

        if (!secHasDelta && sec && !sec.singleBlockSpec && !useSingleVoxelSample) {
          // Ultra-fast unpacked column scan: zero floorDiv/floorMod/Map.get per Y level!
          if (ensureSectionBlocksDecoded(sec)) {
            const indices = sec.blockIndices;
            const cache = sec.parsedPaletteCache;
            if (indices && cache) {
              let ly = curY - secBaseY;
              const loLy = secLoY - secBaseY;
              for (let bIdx = (ly << 8) | colXz; ly >= loLy; ly--, bIdx -= 256) {
                const pIdx = indices[bIdx]!;
                let spec = cache[pIdx];
                if (spec === undefined) {
                  spec = resolveSectionPaletteEntry(sec, pIdx);
                }
                if (spec === null) continue;
                const biome = getSectionBiomeAt(sec, lx, ly, lz, false);
                const vis = resolveVisualCached(spec, biome);
                if (vis.kind === "air") continue;
                hitY = secBaseY + ly;
                hitSpec = spec;
                hitVis = vis;
                break;
              }
            } else {
              const spec = resolveSectionPaletteEntry(sec, 0);
              if (spec) {
                const ly = curY - secBaseY;
                const biome = getSectionBiomeAt(sec, lx, ly, lz, false);
                const vis = resolveVisualCached(spec, biome);
                if (vis.kind !== "air") {
                  hitY = curY;
                  hitSpec = spec;
                  hitVis = vis;
                }
              }
            }
          }
          if (hitSpec) break;
          curY = secLoY - 1;
          continue;
        }

        for (let y = curY; y >= secLoY; y--) {
          const ly = y - secBaseY;
          let spec: BlockStateSpec | null;
          if (secHasDelta) {
            const over = colDelta!.byY.get(y);
            spec =
              over !== undefined
                ? isSkippableAirId(over.blockId)
                  ? null
                  : over
                : sec && !sec.isAllAir
                  ? getSectionBlockAt(sec, lx, ly, lz, useSingleVoxelSample)
                  : null;
          } else {
            spec = sec && !sec.isAllAir ? getSectionBlockAt(sec, lx, ly, lz, useSingleVoxelSample) : null;
          }
          if (!spec) continue;
          const biome = sec ? getSectionBiomeAt(sec, lx, ly, lz, useSingleVoxelSample) : "minecraft:plains";
          const vis = resolveVisualCached(spec, biome);
          if (vis.kind === "air") continue;
          hitY = y;
          hitSpec = spec;
          hitVis = vis;
          break;
        }
        if (hitSpec) break;
        curY = secLoY - 1;
      }
    }

    if (!hitSpec || !hitVis || hitY === WORLD_MAP_EMPTY_HEIGHT) return null;

    let outR = hitVis.r;
    let outG = hitVis.g;
    let outB = hitVis.b;
    let outSurfaceY = hitY;
    let outSeabedY = hitY;
    let outTopTex = hitVis.topTexIndex;
    const surfaceEmission = hitVis.emission;

    let glassFloorY: number | undefined;
    let glassFloorEmission: number | undefined;
    let waterSeabedY: number | undefined;
    let waterSeabedEmission: number | undefined;
    let waterDepth: number | undefined;

    if (hitVis.kind === "water") {
      // Scan downward up to 48 blocks to find seabed Y & seabed color (softly tinting seagrass/kelp)
      const waterR = hitVis.r;
      const waterG = hitVis.g;
      const waterB = hitVis.b;
      const minScanY = Math.max(dimMinY, hitY - MAX_WATER_DEPTH_SCAN);

      let bedY = Math.max(dimMinY, hitY - 1);
      let bedR = waterR;
      let bedG = waterG;
      let bedB = waterB;
      let bedFound = false;
      let bedEmit = 0;
      let seagrassTintCount = 0;
      let sgR = 52;
      let sgG = 128;
      let sgB = 42;

      for (let y = hitY - 1; y >= minScanY; y--) {
        const belowSpec = getBlockAt(chunk, colDelta, lx, y, lz);
        if (!belowSpec) {
          // Floating water over air
          bedY = y;
          break;
        }
        const belowBiome = getBiomeAt(chunk, lx, y, lz);
        const belowVis = resolveVisualCached(belowSpec, belowBiome);
        if (belowVis.kind === "water") {
          bedY = y - 1;
          continue;
        }
        if (belowVis.kind === "seagrass") {
          if (opaqueSeagrass) {
            bedY = y;
            bedR = belowVis.r;
            bedG = belowVis.g;
            bedB = belowVis.b;
            bedEmit = belowVis.emission;
            bedFound = true;
            break;
          }
          seagrassTintCount++;
          sgR = belowVis.r;
          sgG = belowVis.g;
          sgB = belowVis.b;
          bedY = y - 1;
          continue;
        }
        if (belowVis.kind === "air") {
          bedY = y;
          break;
        }
        // Hit solid / glass / foliage seabed!
        bedY = y;
        bedR = belowVis.r;
        bedG = belowVis.g;
        bedB = belowVis.b;
        bedEmit = belowVis.emission;
        bedFound = true;
        break;
      }

      if (!bedFound) {
        bedY = Math.max(dimMinY, Math.min(hitY - 1, bedY));
      }

      if (seagrassTintCount > 0) {
        const sgWeight = Math.min(0.45, 0.28 + seagrassTintCount * 0.06);
        bedR = Math.round(bedR * (1 - sgWeight) + sgR * sgWeight);
        bedG = Math.round(bedG * (1 - sgWeight) + sgG * sgWeight);
        bedB = Math.round(bedB * (1 - sgWeight) + sgB * sgWeight);
      }

      // Preserve seabed RGB softly tinted with biome water color so GPU Beer-Lambert depth shading
      // has crisp seabed structure in shallow water and natural biome tinting!
      const waterBaseTint = bedFound ? 0.25 : 0.85;
      outR = Math.round(bedR * (1 - waterBaseTint) + waterR * waterBaseTint);
      outG = Math.round(bedG * (1 - waterBaseTint) + waterG * waterBaseTint);
      outB = Math.round(bedB * (1 - waterBaseTint) + waterB * waterBaseTint);

      outSurfaceY = hitY;
      outSeabedY = Math.min(hitY - 1, Math.max(dimMinY, bedY));
      waterDepth = Math.max(1, outSurfaceY - outSeabedY);
      if (bedFound) {
        waterSeabedY = outSeabedY + 1;
        waterSeabedEmission = bedEmit;
      }
    } else if (hitVis.kind === "glass") {
      // Up to 2 translucent glass hops softly composited over interior floor
      const glassLayers: Array<{ readonly vis: WorldMapBlockVisual }> = [{ vis: hitVis }];
      const minScanY = Math.max(dimMinY, hitY - MAX_GLASS_VERTICAL_SCAN);

      let floorR = hitVis.r;
      let floorG = hitVis.g;
      let floorB = hitVis.b;
      let foundFloor = false;

      for (let y = hitY - 1; y >= minScanY; y--) {
        const belowSpec = getBlockAt(chunk, colDelta, lx, y, lz);
        if (!belowSpec) continue;
        const belowBiome = getBiomeAt(chunk, lx, y, lz);
        const belowVis = resolveVisualCached(belowSpec, belowBiome);
        if (belowVis.kind === "air") continue;

        if (belowVis.kind === "glass") {
          if (glassLayers.length < MAX_GLASS_HOPS) {
            glassLayers.push({ vis: belowVis });
            continue;
          }
          // Reached maxGlassHops: treat 3rd glass layer as backing floor
          floorR = belowVis.r;
          floorG = belowVis.g;
          floorB = belowVis.b;
          glassFloorY = y + 1;
          glassFloorEmission = belowVis.emission;
          foundFloor = true;
          break;
        }

        // Hit solid / water / foliage interior floor beneath glass!
        floorR = belowVis.r;
        floorG = belowVis.g;
        floorB = belowVis.b;
        glassFloorY = y + 1;
        glassFloorEmission = belowVis.emission;
        foundFloor = true;
        break;
      }

      if (foundFloor) {
        let compR = floorR;
        let compG = floorG;
        let compB = floorB;
        for (let li = glassLayers.length - 1; li >= 0; li--) {
          const gVis = glassLayers[li]!.vis;
          const alpha = Math.max(0.18, Math.min(0.75, gVis.a / 255));
          compR = Math.round(gVis.r * alpha + compR * (1 - alpha));
          compG = Math.round(gVis.g * alpha + compG * (1 - alpha));
          compB = Math.round(gVis.b * alpha + compB * (1 - alpha));
        }
        outR = compR;
        outG = compG;
        outB = compB;
        // Use pre-composited flat color so opaque glass top texture doesn't hide interior floor
        outTopTex = 0;
      }
      // Keep seabedHeight === surfaceHeight so GPU never mistakes glass-to-floor air gap for water!
      outSurfaceY = hitY;
      outSeabedY = hitY;
    }

    const needsSynthLight =
      !chunk || (hasAnySynth && synthesizedChunkKeys.has(`${sampleCx},${sampleCz}`));

    if (needsSynthLight) {
      if (skipSynthesizedLightBfs) {
        // Low-zoom (zoomLevel >= 4): NEVER run 3D +/-15-block BFS; use fast direct surface emission & sky!
        let bl = surfaceEmission;
        if (glassFloorEmission !== undefined) {
          bl = Math.min(15, Math.round(Math.max(bl, glassFloorEmission * 0.75)));
        } else if (waterSeabedEmission !== undefined && waterDepth !== undefined) {
          bl = Math.max(bl, Math.max(0, waterSeabedEmission - waterDepth));
        }
        const sl = dimensionHasSkyLight && mode === "surface" ? 15 : 0;
        return {
          r: outR,
          g: outG,
          b: outB,
          surfaceY: outSurfaceY,
          seabedY: outSeabedY,
          topTex: outTopTex,
          blByte: Math.max(0, Math.min(15, bl)) * 17,
          slByte: sl * 17,
        };
      }
      return {
        r: outR,
        g: outG,
        b: outB,
        surfaceY: outSurfaceY,
        seabedY: outSeabedY,
        topTex: outTopTex,
        blByte: 0,
        slByte: 0,
        deferredLight: {
          aboveY: outSurfaceY + 1,
          surfaceEmission,
          ...(glassFloorY !== undefined
            ? { glassFloorY, glassFloorEmission: glassFloorEmission ?? 0 }
            : {}),
          ...(waterSeabedY !== undefined
            ? {
                waterSeabedY,
                waterSeabedEmission: waterSeabedEmission ?? 0,
                waterDepth: waterDepth ?? 1,
              }
            : {}),
        },
      };
    }

    // Fast clean path: sample exact NBT BlockLight / SkyLight nibble arrays (and valid omitted rules!)
    let bl = Math.max(
      sampleChunkBlockLightRaw(chunk, lx, outSurfaceY + 1, lz),
      surfaceEmission,
    );
    if (glassFloorY !== undefined) {
      const blInside = Math.max(
        sampleChunkBlockLightRaw(chunk, lx, glassFloorY, lz),
        glassFloorEmission ?? 0,
      );
      bl = Math.min(15, Math.round(Math.max(bl, blInside * 0.75)));
    } else if (waterSeabedY !== undefined && waterDepth !== undefined) {
      const blBed = Math.max(
        sampleChunkBlockLightRaw(chunk, lx, waterSeabedY, lz),
        waterSeabedEmission ?? 0,
      );
      bl = Math.max(bl, Math.max(0, blBed - waterDepth));
    }

    let sl: number;
    if (skipSynthesizedLightBfs && mode === "surface" && dimensionHasSkyLight) {
      const aboveSy = floorDiv(outSurfaceY + 1, 16);
      const aboveSec = chunk.sections.get(aboveSy);
      sl =
        aboveSec && aboveSec.skyLight
          ? readNibble(aboveSec.skyLight, lx, floorMod(outSurfaceY + 1, 16), lz)
          : 15;
    } else {
      sl = sampleChunkSkyLightRaw(
        chunk,
        lx,
        outSurfaceY + 1,
        lz,
        dimensionHasSkyLight,
        getBlockAtten,
        useSingleVoxelSample,
      );
    }

    return {
      r: outR,
      g: outG,
      b: outB,
      surfaceY: outSurfaceY,
      seabedY: outSeabedY,
      topTex: outTopTex,
      blByte: Math.max(0, Math.min(15, bl)) * 17,
      slByte: Math.max(0, Math.min(15, sl)) * 17,
    };
  };

  // Pixel sample offset inside each zoomLevel x zoomLevel footprint (0 for z=1, z/2 for z>1)
  const sampleOffset = zoomLevel > 1 ? zoomLevel >>> 1 : 0;
  let populatedPixelCount = 0;
  const repSampleCache = useLowZoom2x2BlockSampling
    ? new Map<string, ScannedColumnSample | null>()
    : null;

  // Phase 2: Top-down section-skipping scan for every pixel
  let cachedChunkCx = Number.NaN;
  let cachedChunkCz = Number.NaN;
  let cachedChunkObj: DecodedMapChunk | null = null;

  for (let pz = 0; pz < tileSize; pz++) {
    if ((pz & 7) === 0) checkCancel();
    const wz = worldZ0 + pz * zoomLevel + sampleOffset;
    const cz = floorDiv(wz, 16);
    const lz = floorMod(wz, 16);

    for (let px = 0; px < tileSize; px++) {
      const wx = worldX0 + px * zoomLevel + sampleOffset;
      const cx = floorDiv(wx, 16);
      const lx = floorMod(wx, 16);

      const colDelta = hasAnyDelta ? deltaSet.byColumn.get(`${wx},${wz}`) : undefined;
      let sample: ScannedColumnSample | null;

      if (useLowZoom2x2BlockSampling && !colDelta) {
        if (!populatedChunkKeys!.has(`${cx},${cz}`)) continue;
        const rep = blockRepChunk!.get(`${cx & ~1},${cz & ~1}`);
        if (!rep) continue;
        const repCx = rep[0];
        const repCz = rep[1];
        const sampleLx =
          zoomLevel >= 16
            ? 8
            : cx === repCx && cz === repCz
              ? lx
              : cx > repCx
                ? 12
                : 4;
        const sampleLz =
          zoomLevel >= 16
            ? 8
            : cx === repCx && cz === repCz
              ? lz
              : cz > repCz
                ? 12
                : 4;
        const cacheKey = `${repCx},${repCz},${sampleLx},${sampleLz}`;
        const cached = repSampleCache!.get(cacheKey);
        if (cached !== undefined) {
          sample = cached;
        } else {
          const repChunk = loader.getLoadedChunk(repCx, repCz);
          sample = repChunk
            ? scanColumnSample(repChunk, undefined, repCx, repCz, sampleLx, sampleLz)
            : null;
          repSampleCache!.set(cacheKey, sample);
        }
      } else {
        let chunk: DecodedMapChunk | null;
        if (cx === cachedChunkCx && cz === cachedChunkCz) {
          chunk = cachedChunkObj;
        } else {
          chunk = loader.getLoadedChunk(cx, cz);
          cachedChunkCx = cx;
          cachedChunkCz = cz;
          cachedChunkObj = chunk;
        }
        if (!chunk && !colDelta) continue;
        sample = scanColumnSample(chunk, colDelta, cx, cz, lx, lz);
      }

      if (!sample) continue;

      const pixelIdx = pz * tileSize + px;
      const rgbaOff = pixelIdx * 4;
      populatedPixelCount++;

      colorRgba[rgbaOff] = sample.r;
      colorRgba[rgbaOff + 1] = sample.g;
      colorRgba[rgbaOff + 2] = sample.b;
      colorRgba[rgbaOff + 3] = 255;
      surfaceHeight[pixelIdx] = sample.surfaceY;
      seabedHeight[pixelIdx] = sample.seabedY;
      if (topTexMeta) {
        topTexMeta[pixelIdx] = sample.topTex;
      }

      if (sample.deferredLight) {
        enqueueDeferredLight(cx, cz, {
          pixelIdx,
          wx,
          wz,
          ...sample.deferredLight,
        });
      } else {
        lightRg[pixelIdx * 2] = sample.blByte;
        lightRg[pixelIdx * 2 + 1] = sample.slByte;
      }
    }
  }

  // Phase 3: Run synthesized local 3D light BFS ONLY for dirty/isLightOn=0/delta-halo sub-blocks (zoom < 4)!
  checkCancel();
  let synthesizedChunkCount = 0;
  if (!skipSynthesizedLightBfs && deferredBySubBlock.size > 0) {
    synthesizedChunkCount = synthesizedChunkKeys.size;
    for (const queries of deferredBySubBlock.values()) {
      checkCancel();
      await solveSynthesizedLightSubBlock(
        queries,
        loader,
        deltaSet,
        dimMinY,
        dimMaxY,
        dimensionHasSkyLight,
        getBlockLightProps,
        lightRg,
        shouldCancel,
      );
    }
  }

  const hasSynthesizedLight = synthesizedChunkCount > 0;
  const tile: WorldMapTileData = {
    tileSize,
    zoomLevel,
    tileX: opts.tileX,
    tileZ: opts.tileZ,
    minY: dimMinY,
    maxY: dimMaxY,
    hasOverlayDelta: deltaSet.tileAffected,
    hasSynthesizedLight,
    eligibilityGridSize,
    eligibilityGrid,
    colorRgba,
    surfaceHeight,
    seabedHeight,
    lightRg,
    ...(topTexMeta ? { topTexMeta } : {}),
  };

  const binary = encodeWorldMapTileBinary(tile);
  const elapsedMs = Math.round((performance.now() - t0) * 100) / 100;

  return {
    tile,
    binary,
    dimensionId,
    mode,
    sampledChunkCount,
    populatedPixelCount,
    synthesizedChunkCount,
    elapsedMs,
  };
}

// ---------------------------------------------------------------------------
// Fast <3ms 2x2 Pyramid Downsampler (`downsampleFourRbt2TilesToParent`)
// ---------------------------------------------------------------------------

function medianOfValidHeights(
  count: number,
  h0: number,
  h1: number,
  h2: number,
  h3: number,
): number {
  if (count === 1) return h0;
  if (count === 2) return h0 >= h1 ? h0 : h1;
  if (count === 3) {
    let a = h0;
    let b = h1;
    let c = h2;
    if (a > b) {
      const t = a;
      a = b;
      b = t;
    }
    if (b > c) {
      const t = b;
      b = c;
      c = t;
    }
    if (a > b) {
      const t = a;
      a = b;
      b = t;
    }
    return b;
  }
  // Exact 4-element middle-two average in 4 compare-swaps (zero heap allocation)
  let a = h0;
  let b = h1;
  let c = h2;
  let d = h3;
  if (a > b) {
    const t = a;
    a = b;
    b = t;
  }
  if (c > d) {
    const t = c;
    c = d;
    d = t;
  }
  if (a > c) {
    const t = a;
    a = c;
    c = t;
  }
  if (b > d) {
    const t = b;
    b = d;
    d = t;
  }
  return (b + c) >> 1;
}

/**
 * Downsamples up to four `256x256` child `RBT2` tiles (`NW, NE, SW, SE`) into a single parent
 * `RBT2` tile in `<3ms` by cleanly 2x2 box-averaging valid (`surfaceHeight > -32000`) pixels.
 * `topTexMeta` is always omitted since parent tiles represent `parentZoom >= 2`.
 */
export function downsampleFourRbt2TilesToParent(opts: {
  readonly children: readonly [
    WorldMapTileData | null, // (0,0) NW: (2*px, 2*pz)
    WorldMapTileData | null, // (1,0) NE: (2*px+1, 2*pz)
    WorldMapTileData | null, // (0,1) SW: (2*px, 2*pz+1)
    WorldMapTileData | null, // (1,1) SE: (2*px+1, 2*pz+1)
  ];
  readonly parentTileX: number;
  readonly parentTileZ: number;
  readonly parentZoom: WorldMapZoomLevel;
  readonly minY: number;
  readonly maxY: number;
}): { readonly tile: WorldMapTileData; readonly binary: Uint8Array } {
  const { children, parentTileX, parentTileZ, parentZoom, minY, maxY } = opts;

  let tileSize = WORLD_MAP_TILE_SIZE;
  let eligibilityGridSize = 16;
  let firstFound = false;
  let hasOverlayDelta = false;
  let hasSynthesizedLight = false;

  for (let q = 0; q < 4; q++) {
    const child = children[q];
    if (!child) continue;
    if (!firstFound) {
      tileSize = child.tileSize;
      eligibilityGridSize = child.eligibilityGridSize;
      firstFound = true;
    } else {
      if (child.tileSize !== tileSize) {
        throw new RangeError(
          `downsampleFourRbt2TilesToParent child[${q}] tileSize mismatch: ${child.tileSize} !== ${tileSize}`,
        );
      }
      if (child.eligibilityGridSize !== eligibilityGridSize) {
        throw new RangeError(
          `downsampleFourRbt2TilesToParent child[${q}] eligibilityGridSize mismatch: ${child.eligibilityGridSize} !== ${eligibilityGridSize}`,
        );
      }
    }
    if (child.hasOverlayDelta) hasOverlayDelta = true;
    if (child.hasSynthesizedLight) hasSynthesizedLight = true;
  }

  if ((tileSize & 1) !== 0 || tileSize <= 0) {
    throw new RangeError(`downsampleFourRbt2TilesToParent requires even tileSize, got ${tileSize}`);
  }

  const half = tileSize >>> 1;
  const totalPixels = tileSize * tileSize;
  const colorRgba = new Uint8Array(totalPixels * 4);
  const surfaceHeight = new Int16Array(totalPixels);
  const seabedHeight = new Int16Array(totalPixels);
  const lightRg = new Uint8Array(totalPixels * 2);
  const eligibilityGrid = new Uint8Array(eligibilityGridSize * eligibilityGridSize);

  surfaceHeight.fill(WORLD_MAP_EMPTY_HEIGHT);
  seabedHeight.fill(WORLD_MAP_EMPTY_HEIGHT);

  const eligHalf = eligibilityGridSize >>> 1;

  for (let q = 0; q < 4; q++) {
    const child = children[q];
    if (!child) continue;

    const qx = q & 1;
    const qz = q >>> 1;
    const dstOffX = qx * half;
    const dstOffZ = qz * half;

    // 1. Downsample eligibilityGrid (worst-severity priority RED=3 > YELLOW=2 > GREEN=1 > EMPTY=0)
    const cElig = child.eligibilityGrid;
    if (eligibilityGridSize >= 2 && (eligibilityGridSize & 1) === 0) {
      const dstEligOffX = qx * eligHalf;
      const dstEligOffZ = qz * eligHalf;
      for (let gz = 0; gz < eligHalf; gz++) {
        const srcRow0 = gz * 2 * eligibilityGridSize;
        const srcRow1 = srcRow0 + eligibilityGridSize;
        const dstRow = (dstEligOffZ + gz) * eligibilityGridSize + dstEligOffX;
        for (let gx = 0; gx < eligHalf; gx++) {
          const sx = gx * 2;
          let worst = cElig[srcRow0 + sx]!;
          const e1 = cElig[srcRow0 + sx + 1]!;
          if (e1 > worst) worst = e1;
          const e2 = cElig[srcRow1 + sx]!;
          if (e2 > worst) worst = e2;
          const e3 = cElig[srcRow1 + sx + 1]!;
          if (e3 > worst) worst = e3;
          eligibilityGrid[dstRow + gx] = worst;
        }
      }
    } else if (eligibilityGridSize === 1) {
      const e = cElig[0]!;
      if (e > eligibilityGrid[0]!) eligibilityGrid[0] = e;
    }

    // 2. Box-downsample 2x2 valid pixels (surfaceHeight > -32000) into 128x128 parent quadrant
    const cColor = child.colorRgba;
    const cSurf = child.surfaceHeight;
    const cBed = child.seabedHeight;
    const cLight = child.lightRg;

    for (let lz = 0; lz < half; lz++) {
      const srcRow0 = lz * 2 * tileSize;
      const srcRow1 = srcRow0 + tileSize;
      const dstRow = (dstOffZ + lz) * tileSize + dstOffX;

      for (let lx = 0; lx < half; lx++) {
        const sx = lx * 2;
        const i0 = srcRow0 + sx;
        const i1 = i0 + 1;
        const i2 = srcRow1 + sx;
        const i3 = i2 + 1;

        let validCount = 0;
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        let sumA = 0;
        let maxBl = 0;
        let sumSl = 0;

        let sh0 = 0;
        let sh1 = 0;
        let sh2 = 0;
        let sh3 = 0;
        let sb0 = 0;
        let sb1 = 0;
        let sb2 = 0;
        let sb3 = 0;

        // Unrolled 4-pixel validity & accumulation for zero inner-loop overhead
        const p0Valid = cSurf
          ? cSurf[i0]! > VALID_SURFACE_HEIGHT_THRESHOLD
          : cColor[i0 * 4 + 3]! > 0;
        if (p0Valid) {
          const cOff = i0 * 4;
          sumR += cColor[cOff]!;
          sumG += cColor[cOff + 1]!;
          sumB += cColor[cOff + 2]!;
          sumA += cColor[cOff + 3]!;
          const h = cSurf ? cSurf[i0]! : 0;
          const b = cBed ? cBed[i0]! : h;
          sh0 = h;
          sb0 = b;
          if (cLight) {
            const bl = cLight[i0 * 2]!;
            if (bl > maxBl) maxBl = bl;
            sumSl += cLight[i0 * 2 + 1]!;
          }
          validCount++;
        }

        const p1Valid = cSurf
          ? cSurf[i1]! > VALID_SURFACE_HEIGHT_THRESHOLD
          : cColor[i1 * 4 + 3]! > 0;
        if (p1Valid) {
          const cOff = i1 * 4;
          sumR += cColor[cOff]!;
          sumG += cColor[cOff + 1]!;
          sumB += cColor[cOff + 2]!;
          sumA += cColor[cOff + 3]!;
          const h = cSurf ? cSurf[i1]! : 0;
          const b = cBed ? cBed[i1]! : h;
          if (validCount === 0) {
            sh0 = h;
            sb0 = b;
          } else {
            sh1 = h;
            sb1 = b;
          }
          if (cLight) {
            const bl = cLight[i1 * 2]!;
            if (bl > maxBl) maxBl = bl;
            sumSl += cLight[i1 * 2 + 1]!;
          }
          validCount++;
        }

        const p2Valid = cSurf
          ? cSurf[i2]! > VALID_SURFACE_HEIGHT_THRESHOLD
          : cColor[i2 * 4 + 3]! > 0;
        if (p2Valid) {
          const cOff = i2 * 4;
          sumR += cColor[cOff]!;
          sumG += cColor[cOff + 1]!;
          sumB += cColor[cOff + 2]!;
          sumA += cColor[cOff + 3]!;
          const h = cSurf ? cSurf[i2]! : 0;
          const b = cBed ? cBed[i2]! : h;
          if (validCount === 0) {
            sh0 = h;
            sb0 = b;
          } else if (validCount === 1) {
            sh1 = h;
            sb1 = b;
          } else {
            sh2 = h;
            sb2 = b;
          }
          if (cLight) {
            const bl = cLight[i2 * 2]!;
            if (bl > maxBl) maxBl = bl;
            sumSl += cLight[i2 * 2 + 1]!;
          }
          validCount++;
        }

        const p3Valid = cSurf
          ? cSurf[i3]! > VALID_SURFACE_HEIGHT_THRESHOLD
          : cColor[i3 * 4 + 3]! > 0;
        if (p3Valid) {
          const cOff = i3 * 4;
          sumR += cColor[cOff]!;
          sumG += cColor[cOff + 1]!;
          sumB += cColor[cOff + 2]!;
          sumA += cColor[cOff + 3]!;
          const h = cSurf ? cSurf[i3]! : 0;
          const b = cBed ? cBed[i3]! : h;
          if (validCount === 0) {
            sh0 = h;
            sb0 = b;
          } else if (validCount === 1) {
            sh1 = h;
            sb1 = b;
          } else if (validCount === 2) {
            sh2 = h;
            sb2 = b;
          } else {
            sh3 = h;
            sb3 = b;
          }
          if (cLight) {
            const bl = cLight[i3 * 2]!;
            if (bl > maxBl) maxBl = bl;
            sumSl += cLight[i3 * 2 + 1]!;
          }
          validCount++;
        }

        if (validCount === 0) continue;

        const dstIdx = dstRow + lx;
        const dstRgba = dstIdx * 4;
        const halfV = validCount >>> 1;
        colorRgba[dstRgba] = ((sumR + halfV) / validCount) | 0;
        colorRgba[dstRgba + 1] = ((sumG + halfV) / validCount) | 0;
        colorRgba[dstRgba + 2] = ((sumB + halfV) / validCount) | 0;
        colorRgba[dstRgba + 3] = ((sumA + halfV) / validCount) | 0;

        const outSurf = medianOfValidHeights(validCount, sh0, sh1, sh2, sh3);
        let outBed = medianOfValidHeights(validCount, sb0, sb1, sb2, sb3);
        if (outBed > outSurf) outBed = outSurf;
        surfaceHeight[dstIdx] = outSurf;
        seabedHeight[dstIdx] = outBed;

        lightRg[dstIdx * 2] = maxBl;
        lightRg[dstIdx * 2 + 1] = ((sumSl + halfV) / validCount) | 0;
      }
    }
  }

  const tile: WorldMapTileData = {
    tileSize,
    zoomLevel: parentZoom,
    tileX: parentTileX,
    tileZ: parentTileZ,
    minY,
    maxY,
    hasOverlayDelta,
    hasSynthesizedLight,
    eligibilityGridSize,
    eligibilityGrid,
    colorRgba,
    surfaceHeight,
    seabedHeight,
    lightRg,
  };
  const binary = encodeWorldMapTileBinary(tile);
  return { tile, binary };
}
