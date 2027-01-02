import { analyzeTextureOklab } from "./oklab.js";
import {
  decodeTextureRgbaFrame0,
  getRenderBlockAlias,
  type ResolvedResourceStack,
  type RgbaImage,
} from "./resource-pack.js";
import {
  decodeWorldMapTopAtlasBinary,
  encodeWorldMapTopAtlasBinary,
  WORLD_MAP_TOP_ATLAS_HEADER_BYTES,
  WORLD_MAP_TOP_ATLAS_MAGIC,
  WORLD_MAP_TOP_ATLAS_MAGIC_U32,
  WORLD_MAP_TOP_ATLAS_TINT_ALPHA,
  WORLD_MAP_TOP_ATLAS_VERSION,
  type WorldMapBlockKind,
  type WorldMapBlockVisual,
  type WorldMapTopAtlasData,
} from "./world-map-shaders.js";

export {
  decodeWorldMapTopAtlasBinary,
  encodeWorldMapTopAtlasBinary,
  WORLD_MAP_TOP_ATLAS_HEADER_BYTES,
  WORLD_MAP_TOP_ATLAS_MAGIC,
  WORLD_MAP_TOP_ATLAS_MAGIC_U32,
  WORLD_MAP_TOP_ATLAS_VERSION,
  type WorldMapBlockKind,
  type WorldMapBlockVisual,
  type WorldMapTopAtlasData,
};

export type RgbTuple = readonly [number, number, number];

export interface WorldMapBiomeTints {
  readonly grass: RgbTuple;
  readonly foliage: RgbTuple;
  readonly water: RgbTuple;
  readonly dryFoliage: RgbTuple;
}

export interface BuildWorldMapPaletteOptions {
  /** Top-face texture array resolution in pixels (default `16`). */
  readonly tileRes?: number;
  /** Maximum `TEXTURE_2D_ARRAY` layers including reserved layer 0 (default `1024`, ~1 MiB at 16x16). */
  readonly maxLayers?: number;
}

export interface WorldMapPalette {
  readonly tileRes: number;
  readonly maxLayers: number;
  readonly topAtlas: WorldMapTopAtlasData;
  readonly topAtlasBinary: Uint8Array;
  resolveBiomeTints(biomeId: string): WorldMapBiomeTints;
  resolveVisual(
    blockId: string,
    biomeId: string,
    properties?: Readonly<Record<string, string>>,
  ): WorldMapBlockVisual;
}

type TintChannel = "none" | "grass" | "foliage" | "water" | "dryFoliage";

interface BiomeSpec {
  readonly temp: number;
  readonly downfall: number;
  readonly grass: RgbTuple;
  readonly foliage: RgbTuple;
  readonly water: RgbTuple;
  readonly dryFoliage: RgbTuple;
  /** Hardcoded BiomeSpecialEffects grass/foliage override (ignores colormap PNG, matching vanilla Java). */
  readonly fixedGrass?: boolean;
  readonly fixedFoliage?: boolean;
  readonly fixedDryFoliage?: boolean;
  /** Dark Forest vanilla grass modifier: `((grass & 0xfefefe) + 0x28340a) >> 1`. */
  readonly darkForestModifier?: boolean;
}

const DEFAULT_WATER: RgbTuple = [63, 118, 228]; // #3F76E4
const DEFAULT_DRY_FOLIAGE: RgbTuple = [163, 128, 70]; // #A38046

/**
 * Comprehensive Vanilla Java 1.21.11 / 26.2 biome climate + tint lookup table.
 * Climate `(temp, downfall)` samples custom resource-pack `colormap/grass.png`, `foliage.png`,
 * and `dry_foliage.png` when present, falling back cleanly to exact vanilla RGB constants.
 */
const BIOME_SPECS: Readonly<Record<string, BiomeSpec>> = {
  // Temperate & Lush
  plains: { temp: 0.8, downfall: 0.4, grass: [145, 189, 89], foliage: [119, 171, 47], water: DEFAULT_WATER, dryFoliage: [163, 128, 70] },
  sunflower_plains: { temp: 0.8, downfall: 0.4, grass: [145, 189, 89], foliage: [119, 171, 47], water: DEFAULT_WATER, dryFoliage: [163, 128, 70] },
  meadow: { temp: 0.5, downfall: 0.8, grass: [131, 187, 109], foliage: [99, 169, 72], water: [14, 78, 207], dryFoliage: [142, 124, 78] },
  cherry_grove: { temp: 0.5, downfall: 0.8, grass: [182, 219, 97], foliage: [182, 219, 97], water: [93, 183, 239], dryFoliage: [163, 128, 70], fixedGrass: true, fixedFoliage: true },
  forest: { temp: 0.7, downfall: 0.8, grass: [121, 192, 90], foliage: [89, 174, 48], water: DEFAULT_WATER, dryFoliage: [146, 120, 68] },
  flower_forest: { temp: 0.7, downfall: 0.8, grass: [121, 192, 90], foliage: [89, 174, 48], water: DEFAULT_WATER, dryFoliage: [146, 120, 68] },
  birch_forest: { temp: 0.6, downfall: 0.6, grass: [136, 187, 103], foliage: [106, 170, 65], water: DEFAULT_WATER, dryFoliage: [152, 126, 74] },
  old_growth_birch_forest: { temp: 0.6, downfall: 0.6, grass: [136, 187, 103], foliage: [106, 170, 65], water: DEFAULT_WATER, dryFoliage: [152, 126, 74] },
  dark_forest: { temp: 0.7, downfall: 0.8, grass: [80, 122, 50], foliage: [89, 174, 48], water: DEFAULT_WATER, dryFoliage: [123, 83, 52], darkForestModifier: true },
  pale_garden: { temp: 0.7, downfall: 0.8, grass: [119, 130, 114], foliage: [135, 141, 118], water: [118, 136, 157], dryFoliage: [160, 166, 156], fixedGrass: true, fixedFoliage: true, fixedDryFoliage: true },

  // Taiga & Snowy
  taiga: { temp: 0.25, downfall: 0.8, grass: [134, 183, 131], foliage: [104, 164, 100], water: DEFAULT_WATER, dryFoliage: [132, 118, 86] },
  old_growth_spruce_taiga: { temp: 0.25, downfall: 0.8, grass: [134, 183, 131], foliage: [104, 164, 100], water: DEFAULT_WATER, dryFoliage: [132, 118, 86] },
  old_growth_pine_taiga: { temp: 0.3, downfall: 0.8, grass: [134, 184, 127], foliage: [104, 165, 95], water: DEFAULT_WATER, dryFoliage: [134, 118, 84] },
  snowy_taiga: { temp: -0.5, downfall: 0.4, grass: [128, 180, 151], foliage: [96, 161, 123], water: [61, 87, 214], dryFoliage: [126, 116, 94] },
  snowy_plains: { temp: 0.0, downfall: 0.5, grass: [128, 180, 151], foliage: [96, 161, 123], water: DEFAULT_WATER, dryFoliage: [126, 116, 94] },
  ice_spikes: { temp: 0.0, downfall: 0.5, grass: [128, 180, 151], foliage: [96, 161, 123], water: DEFAULT_WATER, dryFoliage: [126, 116, 94] },
  grove: { temp: -0.2, downfall: 0.8, grass: [128, 180, 151], foliage: [96, 161, 123], water: DEFAULT_WATER, dryFoliage: [126, 116, 94] },
  snowy_slopes: { temp: -0.3, downfall: 0.9, grass: [128, 180, 151], foliage: [96, 161, 123], water: DEFAULT_WATER, dryFoliage: [126, 116, 94] },
  frozen_peaks: { temp: -0.7, downfall: 0.9, grass: [128, 180, 151], foliage: [96, 161, 123], water: DEFAULT_WATER, dryFoliage: [126, 116, 94] },
  jagged_peaks: { temp: -0.7, downfall: 0.9, grass: [128, 180, 151], foliage: [96, 161, 123], water: DEFAULT_WATER, dryFoliage: [126, 116, 94] },
  stony_peaks: { temp: 1.0, downfall: 0.3, grass: [154, 190, 86], foliage: [130, 172, 43], water: DEFAULT_WATER, dryFoliage: [168, 129, 68] },
  windswept_hills: { temp: 0.2, downfall: 0.3, grass: [138, 182, 137], foliage: [109, 163, 107], water: DEFAULT_WATER, dryFoliage: [136, 120, 88] },
  windswept_forest: { temp: 0.2, downfall: 0.3, grass: [138, 182, 137], foliage: [109, 163, 107], water: DEFAULT_WATER, dryFoliage: [136, 120, 88] },
  windswept_gravelly_hills: { temp: 0.2, downfall: 0.3, grass: [138, 182, 137], foliage: [109, 163, 107], water: DEFAULT_WATER, dryFoliage: [136, 120, 88] },

  // Swamps
  swamp: { temp: 0.8, downfall: 0.9, grass: [106, 112, 57], foliage: [106, 112, 57], water: [97, 123, 100], dryFoliage: [123, 83, 52], fixedGrass: true, fixedFoliage: true, fixedDryFoliage: true },
  mangrove_swamp: { temp: 0.8, downfall: 0.9, grass: [106, 112, 57], foliage: [141, 177, 39], water: [58, 122, 106], dryFoliage: [123, 83, 52], fixedGrass: true, fixedFoliage: true, fixedDryFoliage: true },

  // Jungles
  jungle: { temp: 0.95, downfall: 0.9, grass: [89, 201, 60], foliage: [48, 187, 11], water: DEFAULT_WATER, dryFoliage: [138, 112, 58] },
  bamboo_jungle: { temp: 0.95, downfall: 0.9, grass: [89, 201, 60], foliage: [48, 187, 11], water: DEFAULT_WATER, dryFoliage: [138, 112, 58] },
  sparse_jungle: { temp: 0.95, downfall: 0.8, grass: [100, 199, 63], foliage: [62, 184, 15], water: DEFAULT_WATER, dryFoliage: [144, 116, 62] },

  // Dry & Arid
  savanna: { temp: 2.0, downfall: 0.0, grass: [191, 183, 85], foliage: [174, 164, 42], water: DEFAULT_WATER, dryFoliage: [163, 109, 60] },
  savanna_plateau: { temp: 2.0, downfall: 0.0, grass: [191, 183, 85], foliage: [174, 164, 42], water: DEFAULT_WATER, dryFoliage: [163, 109, 60] },
  windswept_savanna: { temp: 2.0, downfall: 0.0, grass: [191, 183, 85], foliage: [174, 164, 42], water: DEFAULT_WATER, dryFoliage: [163, 109, 60] },
  desert: { temp: 2.0, downfall: 0.0, grass: [191, 183, 85], foliage: [174, 164, 42], water: DEFAULT_WATER, dryFoliage: [163, 109, 60] },
  badlands: { temp: 2.0, downfall: 0.0, grass: [144, 129, 77], foliage: [158, 129, 77], water: DEFAULT_WATER, dryFoliage: [158, 129, 77], fixedGrass: true, fixedFoliage: true, fixedDryFoliage: true },
  wooded_badlands: { temp: 2.0, downfall: 0.0, grass: [144, 129, 77], foliage: [158, 129, 77], water: DEFAULT_WATER, dryFoliage: [158, 129, 77], fixedGrass: true, fixedFoliage: true, fixedDryFoliage: true },
  eroded_badlands: { temp: 2.0, downfall: 0.0, grass: [144, 129, 77], foliage: [158, 129, 77], water: DEFAULT_WATER, dryFoliage: [158, 129, 77], fixedGrass: true, fixedFoliage: true, fixedDryFoliage: true },

  // Oceans, Rivers & Coasts
  warm_ocean: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: [67, 213, 238], dryFoliage: DEFAULT_DRY_FOLIAGE },
  lukewarm_ocean: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: [69, 173, 242], dryFoliage: DEFAULT_DRY_FOLIAGE },
  deep_lukewarm_ocean: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: [69, 173, 242], dryFoliage: DEFAULT_DRY_FOLIAGE },
  ocean: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: DEFAULT_WATER, dryFoliage: DEFAULT_DRY_FOLIAGE },
  deep_ocean: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: DEFAULT_WATER, dryFoliage: DEFAULT_DRY_FOLIAGE },
  cold_ocean: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: [61, 87, 214], dryFoliage: DEFAULT_DRY_FOLIAGE },
  deep_cold_ocean: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: [61, 87, 214], dryFoliage: DEFAULT_DRY_FOLIAGE },
  frozen_ocean: { temp: 0.0, downfall: 0.5, grass: [128, 180, 151], foliage: [96, 161, 123], water: [57, 56, 201], dryFoliage: [126, 116, 94] },
  deep_frozen_ocean: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: [57, 56, 201], dryFoliage: DEFAULT_DRY_FOLIAGE },
  river: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: DEFAULT_WATER, dryFoliage: DEFAULT_DRY_FOLIAGE },
  frozen_river: { temp: 0.0, downfall: 0.5, grass: [128, 180, 151], foliage: [96, 161, 123], water: [57, 56, 201], dryFoliage: [126, 116, 94] },
  beach: { temp: 0.8, downfall: 0.4, grass: [145, 189, 89], foliage: [119, 171, 47], water: DEFAULT_WATER, dryFoliage: DEFAULT_DRY_FOLIAGE },
  snowy_beach: { temp: 0.05, downfall: 0.3, grass: [131, 181, 147], foliage: [100, 162, 120], water: [61, 87, 214], dryFoliage: [126, 116, 94] },
  stony_shore: { temp: 0.2, downfall: 0.3, grass: [138, 182, 137], foliage: [109, 163, 107], water: DEFAULT_WATER, dryFoliage: [136, 120, 88] },

  // Special Overworld & Caves
  mushroom_fields: { temp: 0.9, downfall: 1.0, grass: [85, 201, 63], foliage: [43, 187, 15], water: DEFAULT_WATER, dryFoliage: [132, 110, 56] },
  lush_caves: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: DEFAULT_WATER, dryFoliage: DEFAULT_DRY_FOLIAGE },
  dripstone_caves: { temp: 0.8, downfall: 0.4, grass: [145, 189, 89], foliage: [119, 171, 47], water: DEFAULT_WATER, dryFoliage: DEFAULT_DRY_FOLIAGE },
  deep_dark: { temp: 0.8, downfall: 0.4, grass: [145, 189, 89], foliage: [119, 171, 47], water: DEFAULT_WATER, dryFoliage: DEFAULT_DRY_FOLIAGE },

  // Nether
  nether_wastes: { temp: 2.0, downfall: 0.0, grass: [191, 183, 85], foliage: [174, 164, 42], water: DEFAULT_WATER, dryFoliage: [163, 109, 60] },
  crimson_forest: { temp: 2.0, downfall: 0.0, grass: [191, 183, 85], foliage: [174, 164, 42], water: DEFAULT_WATER, dryFoliage: [163, 109, 60] },
  warped_forest: { temp: 2.0, downfall: 0.0, grass: [191, 183, 85], foliage: [174, 164, 42], water: DEFAULT_WATER, dryFoliage: [163, 109, 60] },
  basalt_deltas: { temp: 2.0, downfall: 0.0, grass: [191, 183, 85], foliage: [174, 164, 42], water: DEFAULT_WATER, dryFoliage: [163, 109, 60] },
  soul_sand_valley: { temp: 2.0, downfall: 0.0, grass: [191, 183, 85], foliage: [174, 164, 42], water: DEFAULT_WATER, dryFoliage: [163, 109, 60] },

  // End
  the_end: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: DEFAULT_WATER, dryFoliage: DEFAULT_DRY_FOLIAGE },
  end_highlands: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: DEFAULT_WATER, dryFoliage: DEFAULT_DRY_FOLIAGE },
  end_midlands: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: DEFAULT_WATER, dryFoliage: DEFAULT_DRY_FOLIAGE },
  small_end_islands: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: DEFAULT_WATER, dryFoliage: DEFAULT_DRY_FOLIAGE },
  end_barrens: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: DEFAULT_WATER, dryFoliage: DEFAULT_DRY_FOLIAGE },
  the_void: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: DEFAULT_WATER, dryFoliage: DEFAULT_DRY_FOLIAGE },
};

const STATIC_LEAVES_SET = new Set([
  "birch_leaves",
  "spruce_leaves",
  "cherry_leaves",
  "azalea_leaves",
  "flowering_azalea_leaves",
  "pale_oak_leaves",
]);

const STATIC_LEAF_TINT: Readonly<Record<string, RgbTuple>> = {
  spruce_leaves: [97, 153, 97], // #619961
  birch_leaves: [128, 167, 85], // #80A755
};

const GRASS_TINT_BLOCKS = new Set([
  "grass_block",
  "short_grass",
  "grass",
  "tall_grass",
  "fern",
  "large_fern",
  "sugar_cane",
  "bush",
  "potted_fern",
]);

const FOLIAGE_TINT_BLOCKS = new Set([
  "vine",
  "lily_pad",
]);

const AIR_BLOCKS = new Set([
  "air",
  "cave_air",
  "void_air",
  "barrier",
  "light",
  "structure_void",
  "moving_piston",
]);

const WATER_BLOCKS = new Set([
  "water",
  "flowing_water",
  "bubble_column",
]);

const SEAGRASS_BLOCKS = new Set([
  "seagrass",
  "tall_seagrass",
  "kelp",
  "kelp_plant",
  "sea_pickle",
]);

const FOLIAGE_KIND_BLOCKS = new Set([
  "vine",
  "glow_lichen",
  "short_grass",
  "grass",
  "tall_grass",
  "fern",
  "large_fern",
  "bush",
  "firefly_bush",
  "dead_bush",
  "sugar_cane",
  "lily_pad",
  "leaf_litter",
  "pink_petals",
  "wildflowers",
  "hanging_roots",
  "moss_carpet",
  "pale_moss_carpet",
  "sweet_berry_bush",
  "azalea",
  "flowering_azalea",
]);

/** Fixed (non-property-dependent) vanilla Java 1.21.11 / 26.2 light emission table. */
const FIXED_EMISSION: Readonly<Record<string, number>> = {
  beacon: 15,
  conduit: 15,
  end_gateway: 15,
  end_portal: 15,
  fire: 15,
  glowstone: 15,
  jack_o_lantern: 15,
  lantern: 15,
  copper_lantern: 15,
  exposed_copper_lantern: 15,
  weathered_copper_lantern: 15,
  oxidized_copper_lantern: 15,
  waxed_copper_lantern: 15,
  waxed_exposed_copper_lantern: 15,
  waxed_weathered_copper_lantern: 15,
  waxed_oxidized_copper_lantern: 15,
  lava: 15,
  flowing_lava: 15,
  lava_cauldron: 15,
  ochre_froglight: 15,
  pearlescent_froglight: 15,
  verdant_froglight: 15,
  sea_lantern: 15,
  shroomlight: 15,
  end_rod: 14,
  torch: 14,
  wall_torch: 14,
  copper_torch: 14,
  copper_wall_torch: 14,
  nether_portal: 11,
  crying_obsidian: 10,
  soul_fire: 10,
  soul_lantern: 10,
  soul_torch: 10,
  soul_wall_torch: 10,
  enchanting_table: 7,
  ender_chest: 7,
  sculk_catalyst: 6,
  amethyst_cluster: 5,
  large_amethyst_bud: 4,
  magma_block: 3,
  open_eyeblossom: 3,
  firefly_bush: 2,
  medium_amethyst_bud: 2,
  brewing_stand: 1,
  brown_mushroom: 1,
  calibrated_sculk_sensor: 1,
  dragon_egg: 1,
  end_portal_frame: 1,
  sculk_sensor: 1,
  small_amethyst_bud: 1,
};

/** Fallback untinted top-face colors when a block's texture is absent from a minimal pack. */
const FALLBACK_BASE_RGB: Readonly<Record<string, RgbTuple>> = {
  grass_block: [148, 148, 148], // untinted grayscale so biome grass tint multiplies accurately
  short_grass: [152, 152, 152],
  grass: [152, 152, 152],
  tall_grass: [152, 152, 152],
  fern: [148, 148, 148],
  large_fern: [148, 148, 148],
  sugar_cane: [164, 164, 164],
  vine: [140, 140, 140],
  lily_pad: [150, 150, 150],
  leaf_litter: [156, 156, 156],
  water: [192, 192, 192], // untinted grayscale so biome water tint multiplies accurately
  flowing_water: [192, 192, 192],
  bubble_column: [192, 192, 192],
  oak_leaves: [146, 146, 146],
  jungle_leaves: [146, 146, 146],
  acacia_leaves: [146, 146, 146],
  dark_oak_leaves: [146, 146, 146],
  mangrove_leaves: [146, 146, 146],
  birch_leaves: [88, 114, 58],
  spruce_leaves: [62, 98, 62],
  cherry_leaves: [232, 174, 197],
  pale_oak_leaves: [154, 158, 152],
  azalea_leaves: [102, 134, 58],
  flowering_azalea_leaves: [118, 128, 76],
  stone: [125, 125, 125],
  cobblestone: [118, 118, 118],
  stone_bricks: [122, 122, 122],
  deepslate: [80, 80, 84],
  bedrock: [72, 72, 72],
  dirt: [134, 96, 67],
  coarse_dirt: [119, 85, 59],
  podzol: [107, 74, 42],
  mycelium: [111, 98, 106],
  mud: [60, 57, 61],
  clay: [158, 164, 176],
  sand: [219, 207, 163],
  red_sand: [190, 102, 33],
  sandstone: [216, 203, 155],
  gravel: [131, 127, 126],
  oak_planks: [162, 130, 78],
  spruce_planks: [114, 84, 48],
  birch_planks: [192, 175, 121],
  dark_oak_planks: [66, 43, 20],
  oak_log: [148, 116, 70],
  spruce_log: [102, 77, 45],
  birch_log: [188, 176, 136],
  lava: [212, 90, 18],
  netherrack: [97, 38, 38],
  crimson_nylium: [130, 31, 31],
  warped_nylium: [43, 114, 101],
  soul_sand: [81, 62, 50],
  soul_soil: [75, 57, 46],
  basalt: [78, 78, 84],
  blackstone: [42, 36, 42],
  obsidian: [20, 18, 29],
  end_stone: [219, 222, 158],
  snow: [244, 249, 249],
  snow_block: [244, 249, 249],
  ice: [145, 183, 253],
  packed_ice: [141, 180, 250],
  blue_ice: [116, 167, 253],
  glass: [210, 232, 238],
  glowstone: [171, 131, 84],
  sea_lantern: [172, 199, 190],
  shroomlight: [240, 146, 70],
  terracotta: [152, 94, 67],
  bricks: [150, 97, 83],
  seagrass: [52, 126, 42],
  tall_seagrass: [52, 126, 42],
  kelp: [86, 138, 44],
  kelp_plant: [86, 138, 44],
};

/** High-priority terrain & architectural blocks placed first when `maxLayers` is tight. */
const PRIORITY_ATLAS_BLOCKS: readonly string[] = [
  "grass_block",
  "stone",
  "dirt",
  "sand",
  "gravel",
  "oak_planks",
  "spruce_planks",
  "birch_planks",
  "dark_oak_planks",
  "cobblestone",
  "stone_bricks",
  "deepslate",
  "deepslate_bricks",
  "oak_leaves",
  "spruce_leaves",
  "birch_leaves",
  "jungle_leaves",
  "acacia_leaves",
  "dark_oak_leaves",
  "cherry_leaves",
  "oak_log",
  "spruce_log",
  "birch_log",
  "snow_block",
  "snow",
  "ice",
  "packed_ice",
  "sandstone",
  "red_sand",
  "terracotta",
  "bricks",
  "clay",
  "mud",
  "podzol",
  "mycelium",
  "dirt_path",
  "farmland",
  "netherrack",
  "crimson_nylium",
  "warped_nylium",
  "basalt",
  "blackstone",
  "soul_sand",
  "soul_soil",
  "end_stone",
  "obsidian",
  "lava",
  "glowstone",
  "sea_lantern",
  "shroomlight",
  "lantern",
  "torch",
  "redstone_lamp",
  "copper_bulb",
  "white_concrete",
  "gray_concrete",
  "light_gray_concrete",
  "black_concrete",
  "quartz_block",
  "smooth_stone",
];

function stripMcNs(ref: string): string {
  return ref.startsWith("minecraft:") ? ref.slice("minecraft:".length) : ref;
}

function clampByte(n: number): number {
  return n <= 0 ? 0 : n >= 255 ? 255 : Math.round(n);
}

function readJsonFile(files: ReadonlyMap<string, Uint8Array>, p: string): Record<string, unknown> | null {
  const bytes = files.get(p);
  if (!bytes) return null;
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function resolveWorldMapBlockKind(blockId: string): WorldMapBlockKind {
  const short = stripMcNs(blockId);
  if (AIR_BLOCKS.has(short)) return "air";
  if (WATER_BLOCKS.has(short)) return "water";
  if (SEAGRASS_BLOCKS.has(short)) return "seagrass";
  if (
    short === "glass" ||
    short === "tinted_glass" ||
    short === "glass_pane" ||
    short.endsWith("_stained_glass") ||
    short.endsWith("_stained_glass_pane") ||
    short === "ice" ||
    short === "frosted_ice" ||
    short === "slime_block" ||
    short === "honey_block"
  ) {
    return "glass";
  }
  if (short.endsWith("_leaves") || FOLIAGE_KIND_BLOCKS.has(short)) {
    return "foliage";
  }
  return "solid";
}

function getBlockTintChannel(shortId: string): TintChannel {
  if (WATER_BLOCKS.has(shortId) || shortId === "water_cauldron") return "water";
  if (shortId === "leaf_litter") return "dryFoliage";
  if (GRASS_TINT_BLOCKS.has(shortId)) return "grass";
  if (FOLIAGE_TINT_BLOCKS.has(shortId)) return "foliage";
  if (shortId.endsWith("_leaves") && !STATIC_LEAVES_SET.has(shortId)) return "foliage";
  return "none";
}

function isPropertyDependentEmission(shortId: string): boolean {
  return (
    shortId === "campfire" ||
    shortId === "soul_campfire" ||
    shortId === "redstone_lamp" ||
    shortId === "redstone_torch" ||
    shortId === "redstone_wall_torch" ||
    shortId === "furnace" ||
    shortId === "blast_furnace" ||
    shortId === "smoker" ||
    shortId === "redstone_ore" ||
    shortId === "deepslate_redstone_ore" ||
    shortId === "copper_bulb" ||
    shortId === "waxed_copper_bulb" ||
    shortId === "exposed_copper_bulb" ||
    shortId === "waxed_exposed_copper_bulb" ||
    shortId === "weathered_copper_bulb" ||
    shortId === "waxed_weathered_copper_bulb" ||
    shortId === "oxidized_copper_bulb" ||
    shortId === "waxed_oxidized_copper_bulb" ||
    shortId === "respawn_anchor" ||
    shortId === "cave_vines" ||
    shortId === "cave_vines_plant" ||
    shortId === "sea_pickle" ||
    shortId === "glow_lichen" ||
    shortId === "light" ||
    shortId === "trial_spawner" ||
    shortId === "vault" ||
    shortId === "candle" ||
    shortId.endsWith("_candle") ||
    shortId === "candle_cake" ||
    shortId.endsWith("_candle_cake")
  );
}

/**
 * Accurate Minecraft Java 1.21.11 / 26.2 light emission resolver (`0..15`) honoring
 * `lit`, `candles`, `pickles`, `charges`, `berries`, `level`, `waterlogged`, and `vault_state`.
 */
export function resolveWorldMapBlockEmission(
  blockId: string,
  properties?: Readonly<Record<string, string>>,
): number {
  const short = stripMcNs(blockId);
  const fixed = FIXED_EMISSION[short];
  if (fixed !== undefined) return fixed;

  if (short === "campfire") return properties?.lit === "false" ? 0 : 15;
  if (short === "soul_campfire") return properties?.lit === "false" ? 0 : 10;
  if (short === "redstone_torch" || short === "redstone_wall_torch") {
    return properties?.lit === "false" ? 0 : 7;
  }
  if (short === "redstone_lamp") return properties?.lit === "true" ? 15 : 0;
  if (short === "furnace" || short === "blast_furnace" || short === "smoker") {
    return properties?.lit === "true" ? 13 : 0;
  }
  if (short === "redstone_ore" || short === "deepslate_redstone_ore") {
    return properties?.lit === "true" ? 9 : 0;
  }
  if (short === "copper_bulb" || short === "waxed_copper_bulb") {
    return properties?.lit === "true" ? 15 : 0;
  }
  if (short === "exposed_copper_bulb" || short === "waxed_exposed_copper_bulb") {
    return properties?.lit === "true" ? 12 : 0;
  }
  if (short === "weathered_copper_bulb" || short === "waxed_weathered_copper_bulb") {
    return properties?.lit === "true" ? 8 : 0;
  }
  if (short === "oxidized_copper_bulb" || short === "waxed_oxidized_copper_bulb") {
    return properties?.lit === "true" ? 4 : 0;
  }
  if (short === "respawn_anchor") {
    const charges = Number(properties?.charges ?? 0);
    if (charges >= 4) return 15;
    if (charges === 3) return 11;
    if (charges === 2) return 7;
    if (charges === 1) return 3;
    return 0;
  }
  if (short === "cave_vines" || short === "cave_vines_plant") {
    return properties?.berries === "true" ? 14 : 0;
  }
  if (short === "sea_pickle") {
    if (properties?.waterlogged === "false") return 0;
    const pickles = Math.min(4, Math.max(1, Math.trunc(Number(properties?.pickles ?? 1) || 1)));
    return 3 + pickles * 3;
  }
  if (short === "glow_lichen") return 7;
  if (short === "light") {
    const lvl = Number(properties?.level ?? 15);
    return Number.isFinite(lvl) ? Math.min(15, Math.max(0, Math.trunc(lvl))) : 15;
  }
  if (short === "candle" || short.endsWith("_candle")) {
    if (properties?.lit !== "true") return 0;
    const candles = Math.min(4, Math.max(1, Math.trunc(Number(properties?.candles ?? 1) || 1)));
    return candles * 3;
  }
  if (short === "candle_cake" || short.endsWith("_candle_cake")) {
    return properties?.lit === "true" ? 3 : 0;
  }
  if (short === "trial_spawner") {
    const st = properties?.trial_spawner_state;
    if (st === "active" || st === "waiting_for_reward_ejection" || st === "ejecting_reward") return 8;
    if (st === "waiting_for_players") return 4;
    return 0;
  }
  if (short === "vault") {
    const st = properties?.vault_state;
    return st === "active" || st === "unlocking" || st === "ejecting" ? 12 : 6;
  }
  return 0;
}

/**
 * Resolves the TOP-FACE texture path (`top` / `up` / `end` / `all` / `particle`) for a block ID
 * inside a `ResolvedResourceStack` by following blockstates -> model -> parent chain.
 */
export function resolveWorldMapTopTexturePath(
  files: ReadonlyMap<string, Uint8Array>,
  blockId: string,
): string | null {
  const short = stripMcNs(blockId);
  const alias = getRenderBlockAlias(short);

  const specialTopMap: Readonly<Record<string, string>> = {
    water: "assets/minecraft/textures/block/water_still.png",
    flowing_water: "assets/minecraft/textures/block/water_still.png",
    bubble_column: "assets/minecraft/textures/block/water_still.png",
    lava: "assets/minecraft/textures/block/lava_still.png",
    flowing_lava: "assets/minecraft/textures/block/lava_still.png",
    chest: "assets/minecraft/textures/block/oak_planks.png",
    trapped_chest: "assets/minecraft/textures/block/oak_planks.png",
    ender_chest: "assets/minecraft/textures/block/obsidian.png",
    copper_chest: "assets/minecraft/textures/block/copper_block.png",
    exposed_copper_chest: "assets/minecraft/textures/block/exposed_copper.png",
    weathered_copper_chest: "assets/minecraft/textures/block/weathered_copper.png",
    oxidized_copper_chest: "assets/minecraft/textures/block/oxidized_copper.png",
  };

  // Walk blockstate -> preferred default/top model reference
  const bs =
    readJsonFile(files, `assets/minecraft/blockstates/${short}.json`) ??
    (alias ? readJsonFile(files, `assets/minecraft/blockstates/${alias}.json`) : null);
  let modelRef: string | null = null;
  if (bs) {
    if (bs.variants && typeof bs.variants === "object") {
      const variants = bs.variants as Record<string, unknown>;
      const chosen =
        variants[""] ??
        variants["axis=y"] ??
        variants["snowy=false"] ??
        variants["lit=false"] ??
        variants["type=bottom"] ??
        Object.values(variants)[0];
      const item = Array.isArray(chosen) ? chosen[0] : chosen;
      if (item && typeof item === "object" && typeof (item as Record<string, unknown>).model === "string") {
        modelRef = (item as Record<string, unknown>).model as string;
      }
    } else if (Array.isArray(bs.multipart) && bs.multipart.length > 0) {
      const firstApply = (bs.multipart[0] as Record<string, unknown>).apply;
      const item = Array.isArray(firstApply) ? firstApply[0] : firstApply;
      if (item && typeof item === "object" && typeof (item as Record<string, unknown>).model === "string") {
        modelRef = (item as Record<string, unknown>).model as string;
      }
    }
  }
  if (!modelRef) modelRef = `minecraft:block/${short}`;

  // Collect textures and explicit `elements[].faces.up.texture` up the parent chain
  const mergedTextures: Record<string, string> = {};
  let explicitUpRef: string | null = null;
  let curModel: string | null = modelRef;
  for (let depth = 0; depth < 8 && curModel; depth++) {
    const mPath = `assets/minecraft/models/${stripMcNs(curModel)}.json`;
    const mJson = readJsonFile(files, mPath);
    if (!mJson) break;
    if (mJson.textures && typeof mJson.textures === "object") {
      for (const [k, v] of Object.entries(mJson.textures as Record<string, unknown>)) {
        if (mergedTextures[k] !== undefined) continue;
        const resolvedStr =
          typeof v === "string"
            ? v
            : v && typeof v === "object" && typeof (v as { sprite?: unknown }).sprite === "string"
              ? (v as { sprite: string }).sprite
              : null;
        if (resolvedStr !== null) {
          mergedTextures[k] = resolvedStr;
        }
      }
    }
    if (!explicitUpRef && Array.isArray(mJson.elements)) {
      for (const el of mJson.elements) {
        if (!el || typeof el !== "object") continue;
        const faces = (el as Record<string, unknown>).faces;
        if (!faces || typeof faces !== "object") continue;
        const upFace = (faces as Record<string, unknown>).up;
        if (upFace && typeof upFace === "object" && typeof (upFace as Record<string, unknown>).texture === "string") {
          explicitUpRef = (upFace as Record<string, unknown>).texture as string;
          break;
        }
      }
    }
    curModel = typeof mJson.parent === "string" ? mJson.parent : null;
  }

  const derefRaw = (raw: string | undefined): string | null => {
    let val = raw;
    for (let i = 0; i < 6 && val && val.startsWith("#"); i++) {
      val = mergedTextures[val.slice(1)];
    }
    if (!val || val.startsWith("#")) return null;
    const texPath = `assets/minecraft/textures/${stripMcNs(val)}.png`;
    return files.has(texPath) ? texPath : null;
  };

  // For glass panes, prefer full glass pane texture over 2px edge rim so 2D map color & tile stay clear
  if (short.endsWith("_glass_pane") || short === "glass_pane") {
    const paneTex = derefRaw(mergedTextures.pane);
    if (paneTex) return paneTex;
  }

  if (explicitUpRef) {
    const resolvedUp = derefRaw(explicitUpRef);
    if (resolvedUp) return resolvedUp;
  }

  // Top-down priority order: prefer top/up/end/all before side/front/particle
  const topPriorityKeys = [
    "top",
    "up",
    "end",
    "cap",
    "all",
    "texture",
    "wool",
    "planks",
    "pane",
    "rail",
    "cross",
    "plant",
    "side",
    "wall",
    "torch",
    "lantern",
    "front",
    "particle",
  ];
  for (const key of topPriorityKeys) {
    const resolved = derefRaw(mergedTextures[key]);
    if (resolved) return resolved;
  }
  for (const key of Object.keys(mergedTextures)) {
    const resolved = derefRaw(mergedTextures[key]);
    if (resolved) return resolved;
  }

  // Direct block texture fallback checks
  const directCandidates = [
    `assets/minecraft/textures/block/${short}_top.png`,
    `assets/minecraft/textures/block/${short}.png`,
    `assets/minecraft/textures/block/${short}_still.png`,
    ...(alias
      ? [
          `assets/minecraft/textures/block/${alias}_top.png`,
          `assets/minecraft/textures/block/${alias}.png`,
        ]
      : []),
  ];
  for (const cand of directCandidates) {
    if (files.has(cand)) return cand;
  }

  const special = specialTopMap[short];
  if (special && files.has(special)) return special;
  return null;
}

function sampleColormapAtClimate(
  img: RgbaImage | null,
  temp: number,
  downfall: number,
  fallback: RgbTuple,
): RgbTuple {
  if (!img || img.width <= 0 || img.height <= 0) return fallback;
  const t = Math.min(1, Math.max(0, temp));
  const d = Math.min(1, Math.max(0, downfall)) * t;
  const u = 1 - t;
  const v = 1 - d;
  const px = Math.min(img.width - 1, Math.max(0, Math.round(u * (img.width - 1))));
  const py = Math.min(img.height - 1, Math.max(0, Math.round(v * (img.height - 1))));
  const off = (py * img.width + px) * 4;
  if ((img.data[off + 3] ?? 0) === 0) return fallback;
  return [img.data[off]!, img.data[off + 1]!, img.data[off + 2]!];
}

function decodeOptionalColormap(
  files: ReadonlyMap<string, Uint8Array>,
  name: "grass" | "foliage" | "dry_foliage",
): RgbaImage | null {
  const bytes = files.get(`assets/minecraft/textures/colormap/${name}.png`);
  if (!bytes) return null;
  try {
    return decodeTextureRgbaFrame0(bytes, false);
  } catch {
    return null;
  }
}

/**
 * Nearest-neighbor resamples a decoded frame-0 image into `tileRes x tileRes` RGBA8 bytes.
 * If `img.height >= img.width * 2` (unmarked tall strip), crops the top square `width x width` first
 * so animated strips never stretch vertically.
 */
function resampleFrame0Nearest(img: RgbaImage, tileRes: number): Uint8Array {
  const srcW = img.width;
  const srcH = img.height >= img.width * 2 ? img.width : img.height;
  const out = new Uint8Array(tileRes * tileRes * 4);
  if (srcW <= 0 || srcH <= 0) return out;
  for (let y = 0; y < tileRes; y++) {
    const sy = Math.min(srcH - 1, Math.floor((y * srcH) / tileRes));
    for (let x = 0; x < tileRes; x++) {
      const sx = Math.min(srcW - 1, Math.floor((x * srcW) / tileRes));
      const sOff = (sy * img.width + sx) * 4;
      const dOff = (y * tileRes + x) * 4;
      out[dOff] = img.data[sOff]!;
      out[dOff + 1] = img.data[sOff + 1]!;
      out[dOff + 2] = img.data[sOff + 2]!;
      out[dOff + 3] = img.data[sOff + 3]!;
    }
  }
  return out;
}

/**
 * Converts a resampled `tileRes x tileRes` tile into a GPU atlas layer:
 * - Static non-tinted blocks: preserves exact pixels (baking static spruce/birch leaf tint if needed,
 *   and nudging alpha `254 -> 255` so non-tinted blocks never collide with the biome-tint sentinel).
 * - Dynamic biome-tinted blocks (`grass`, `foliage`, `dryFoliage`): normalizes opaque pixels around
 *   mean `128` (`0.5`) with `alpha = 254` (`WORLD_MAP_TOP_ATLAS_TINT_ALPHA`), so the fragment shader's
 *   `albedo * (topSample.rgb * 2.0)` preserves crisp pixel detail AND exact per-biome tinting!
 */
function prepareAtlasLayerPixels(
  tileRgba: Uint8Array,
  tileRes: number,
  tintChannel: TintChannel,
  staticTint: RgbTuple | undefined,
): Uint8Array {
  const pxCount = tileRes * tileRes;
  const out = new Uint8Array(pxCount * 4);

  if (staticTint) {
    for (let i = 0; i < pxCount; i++) {
      const o = i * 4;
      const a = tileRgba[o + 3]!;
      out[o] = clampByte((tileRgba[o]! * staticTint[0]) / 255);
      out[o + 1] = clampByte((tileRgba[o + 1]! * staticTint[1]) / 255);
      out[o + 2] = clampByte((tileRgba[o + 2]! * staticTint[2]) / 255);
      out[o + 3] = a === WORLD_MAP_TOP_ATLAS_TINT_ALPHA ? 255 : a;
    }
    return out;
  }

  if (tintChannel === "grass" || tintChannel === "foliage" || tintChannel === "dryFoliage") {
    let sumR = 0, sumG = 0, sumB = 0, sumW = 0;
    for (let i = 0; i < pxCount; i++) {
      const o = i * 4;
      const a = tileRgba[o + 3]!;
      if (a > 12) {
        const w = a / 255;
        sumR += tileRgba[o]! * w;
        sumG += tileRgba[o + 1]! * w;
        sumB += tileRgba[o + 2]! * w;
        sumW += w;
      }
    }
    const meanR = sumW > 0 ? Math.max(16, sumR / sumW) : 128;
    const meanG = sumW > 0 ? Math.max(16, sumG / sumW) : 128;
    const meanB = sumW > 0 ? Math.max(16, sumB / sumW) : 128;

    for (let i = 0; i < pxCount; i++) {
      const o = i * 4;
      const a = tileRgba[o + 3]!;
      if (a < 128) {
        out[o] = 0;
        out[o + 1] = 0;
        out[o + 2] = 0;
        out[o + 3] = 0;
      } else {
        out[o] = clampByte((tileRgba[o]! / meanR) * 128);
        out[o + 1] = clampByte((tileRgba[o + 1]! / meanG) * 128);
        out[o + 2] = clampByte((tileRgba[o + 2]! / meanB) * 128);
        out[o + 3] = WORLD_MAP_TOP_ATLAS_TINT_ALPHA;
      }
    }
    return out;
  }

  for (let i = 0; i < pxCount; i++) {
    const o = i * 4;
    const a = tileRgba[o + 3]!;
    out[o] = tileRgba[o]!;
    out[o + 1] = tileRgba[o + 1]!;
    out[o + 2] = tileRgba[o + 2]!;
    out[o + 3] = a === WORLD_MAP_TOP_ATLAS_TINT_ALPHA ? 255 : a;
  }
  return out;
}

function deterministicFallbackRgb(shortId: string): RgbTuple {
  const known = FALLBACK_BASE_RGB[shortId];
  if (known) return known;
  // Soft deterministic stone-range hash for unknown/modded blocks without textures
  let h = 2166136261;
  for (let i = 0; i < shortId.length; i++) {
    h ^= shortId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const r = 92 + ((h >>> 0) % 72);
  const g = 92 + ((h >>> 8) % 72);
  const b = 92 + ((h >>> 16) % 72);
  return [r, g, b];
}

interface BaseBlockEntry {
  /** Untinted RGB for tintable blocks; final RGB for non-tintable / static-leaf blocks. */
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
  readonly topTexIndex: number;
  readonly tintChannel: TintChannel;
  readonly kind: WorldMapBlockKind;
  readonly defaultEmission: number;
  readonly propertyEmissive: boolean;
}

/**
 * Builds a complete, resource-pack-aware 2D World-Map block palette + `TEXTURE_2D_ARRAY` top atlas
 * from a `ResolvedResourceStack` (vanilla + custom resource pack overlays).
 */
export function buildWorldMapPalette(
  stack: ResolvedResourceStack,
  opts?: BuildWorldMapPaletteOptions,
): WorldMapPalette {
  const tileRes = Math.max(1, Math.min(256, Math.trunc(opts?.tileRes ?? 16)));
  const maxLayers = Math.max(1, Math.min(4096, Math.trunc(opts?.maxLayers ?? 1024)));
  const files = stack.mergedFiles;

  // 1. Decode optional custom/vanilla colormaps once
  const grassCmap = decodeOptionalColormap(files, "grass");
  const foliageCmap = decodeOptionalColormap(files, "foliage");
  const dryFoliageCmap = decodeOptionalColormap(files, "dry_foliage");

  const resolvedBiomes = new Map<string, WorldMapBiomeTints>();
  const resolveBiomeTints = (biomeId: string): WorldMapBiomeTints => {
    const short = stripMcNs(biomeId);
    const cached = resolvedBiomes.get(short);
    if (cached) return cached;

    const spec = BIOME_SPECS[short] ?? BIOME_SPECS.plains!;
    let grass = spec.fixedGrass
      ? spec.grass
      : sampleColormapAtClimate(grassCmap, spec.temp, spec.downfall, spec.grass);
    if (spec.darkForestModifier && grassCmap) {
      // Exact vanilla Dark Forest grass darkening: ((rgb & 0xfefefe) + 0x28340a) >> 1
      grass = [
        ((grass[0] & 0xfe) + 0x28) >> 1,
        ((grass[1] & 0xfe) + 0x34) >> 1,
        ((grass[2] & 0xfe) + 0x0a) >> 1,
      ];
    }
    const foliage = spec.fixedFoliage
      ? spec.foliage
      : sampleColormapAtClimate(foliageCmap, spec.temp, spec.downfall, spec.foliage);
    const dryFoliage = spec.fixedDryFoliage
      ? spec.dryFoliage
      : sampleColormapAtClimate(dryFoliageCmap, spec.temp, spec.downfall, spec.dryFoliage);

    const tints: WorldMapBiomeTints = {
      grass,
      foliage,
      water: spec.water,
      dryFoliage,
    };
    resolvedBiomes.set(short, tints);
    return tints;
  };

  // 2. Discover candidate block IDs present in stack (blockstates + models + textures)
  const discoveredShorts = new Set<string>();
  for (const key of files.keys()) {
    if (key.startsWith("assets/minecraft/blockstates/") && key.endsWith(".json")) {
      discoveredShorts.add(key.slice("assets/minecraft/blockstates/".length, -".json".length));
    } else if (key.startsWith("assets/minecraft/models/block/") && key.endsWith(".json")) {
      const name = key.slice("assets/minecraft/models/block/".length, -".json".length);
      if (!name.startsWith("cube") && !name.startsWith("template_") && !name.includes("/")) {
        discoveredShorts.add(name);
      }
    } else if (key.startsWith("assets/minecraft/textures/block/") && key.endsWith(".png")) {
      const name = key.slice("assets/minecraft/textures/block/".length, -".png".length);
      if (!name.includes("/")) {
        discoveredShorts.add(name);
      }
    }
  }
  for (const k of Object.keys(FALLBACK_BASE_RGB)) {
    discoveredShorts.add(k);
  }

  // Order priority blocks first so tight `maxLayers` caps always keep core terrain/building blocks
  const orderedShorts: string[] = [];
  const seenOrder = new Set<string>();
  for (const p of PRIORITY_ATLAS_BLOCKS) {
    if (discoveredShorts.has(p) && !seenOrder.has(p)) {
      seenOrder.add(p);
      orderedShorts.push(p);
    }
  }
  const restShorts = [...discoveredShorts].filter((s) => !seenOrder.has(s)).sort();
  orderedShorts.push(...restShorts);

  // 3. Decode top-face textures once per path & deduplicate GPU atlas layers
  interface DecodedTexInfo {
    readonly img: RgbaImage;
    readonly meanRgba: readonly [number, number, number, number];
    readonly resampled: Uint8Array;
  }
  const decodedTexCache = new Map<string, DecodedTexInfo | null>();
  const loadDecodedTex = (texPath: string): DecodedTexInfo | null => {
    const hit = decodedTexCache.get(texPath);
    if (hit !== undefined) return hit;
    const raw = files.get(texPath);
    if (!raw) {
      decodedTexCache.set(texPath, null);
      return null;
    }
    try {
      const img = decodeTextureRgbaFrame0(raw, files.get(`${texPath}.mcmeta`) ?? false);
      const stats = analyzeTextureOklab(img.data, img.width, img.height);
      const resampled = resampleFrame0Nearest(img, tileRes);
      const info: DecodedTexInfo = { img, meanRgba: stats.meanRgba, resampled };
      decodedTexCache.set(texPath, info);
      return info;
    } catch {
      decodedTexCache.set(texPath, null);
      return null;
    }
  };

  const layerByteLen = tileRes * tileRes * 4;
  // Layer 0 is always reserved as dummy/flat fallback
  const layerBuffers: Uint8Array[] = [new Uint8Array(layerByteLen)];
  const layerKeyToIndex = new Map<string, number>();
  const blockToLayer: Record<string, number> = {};
  const baseByShort = new Map<string, BaseBlockEntry>();

  const buildBaseEntry = (shortId: string, allowAllocateLayer: boolean): BaseBlockEntry => {
    const existing = baseByShort.get(shortId);
    if (existing) return existing;

    const kind = resolveWorldMapBlockKind(shortId);
    const defaultEmission = resolveWorldMapBlockEmission(shortId);
    const propertyEmissive = isPropertyDependentEmission(shortId);

    if (kind === "air") {
      const entry: BaseBlockEntry = {
        r: 0,
        g: 0,
        b: 0,
        a: 0,
        topTexIndex: 0,
        tintChannel: "none",
        kind: "air",
        defaultEmission,
        propertyEmissive,
      };
      baseByShort.set(shortId, entry);
      return entry;
    }

    const tintChannel = getBlockTintChannel(shortId);
    const staticTint = STATIC_LEAF_TINT[shortId];
    const texPath = resolveWorldMapTopTexturePath(files, shortId);
    const decoded = texPath ? loadDecodedTex(texPath) : null;

    let r: number;
    let g: number;
    let b: number;
    let a: number;

    if (decoded) {
      r = decoded.meanRgba[0];
      g = decoded.meanRgba[1];
      b = decoded.meanRgba[2];
      const rawA = decoded.meanRgba[3];
      if (staticTint) {
        r = clampByte((r * staticTint[0]) / 255);
        g = clampByte((g * staticTint[1]) / 255);
        b = clampByte((b * staticTint[2]) / 255);
      }
      if (kind === "water") {
        a = 180;
      } else if (kind === "glass") {
        a = Math.min(210, Math.max(72, rawA > 0 ? rawA : 120));
      } else if (kind === "seagrass") {
        a = 185;
      } else {
        a = 255;
      }
    } else {
      const fb = deterministicFallbackRgb(shortId);
      r = fb[0];
      g = fb[1];
      b = fb[2];
      a = kind === "water" ? 180 : kind === "glass" ? 128 : kind === "seagrass" ? 185 : 255;
    }

    // Allocate or reuse deduplicated GPU top-atlas layer (water uses Beer-Lambert shader instead of flat tile)
    let topTexIndex = 0;
    if (decoded && texPath && kind !== "water") {
      const layerKey = `${texPath}|${tintChannel}|${staticTint ? staticTint.join(",") : ""}`;
      const existingIdx = layerKeyToIndex.get(layerKey);
      if (existingIdx !== undefined) {
        topTexIndex = existingIdx;
      } else if (allowAllocateLayer && layerBuffers.length < maxLayers) {
        const layerPx = prepareAtlasLayerPixels(decoded.resampled, tileRes, tintChannel, staticTint);
        topTexIndex = layerBuffers.length;
        layerBuffers.push(layerPx);
        layerKeyToIndex.set(layerKey, topTexIndex);
      }
    }

    if (topTexIndex > 0) {
      blockToLayer[`minecraft:${shortId}`] = topTexIndex;
    }

    const entry: BaseBlockEntry = {
      r,
      g,
      b,
      a,
      topTexIndex,
      tintChannel,
      kind,
      defaultEmission,
      propertyEmissive,
    };
    baseByShort.set(shortId, entry);
    return entry;
  };

  for (const shortId of orderedShorts) {
    buildBaseEntry(shortId, true);
  }

  // 4. Pack contiguous RGBA8 atlas buffer & RBTA binary payload
  const layerCount = layerBuffers.length;
  const rgbaBytes = new Uint8Array(layerCount * layerByteLen);
  for (let i = 0; i < layerCount; i++) {
    rgbaBytes.set(layerBuffers[i]!, i * layerByteLen);
  }

  const topAtlas: WorldMapTopAtlasData = {
    tileRes,
    layerCount,
    rgbaBytes,
    blockToLayer,
  };
  const topAtlasBinary = encodeWorldMapTopAtlasBinary(topAtlas);

  // 5. Fast cached per `(blockId|biomeId)` visual resolver
  const visualCache = new Map<string, WorldMapBlockVisual>();

  const resolveVisual = (
    blockId: string,
    biomeId: string,
    properties?: Readonly<Record<string, string>>,
  ): WorldMapBlockVisual => {
    const shortBlock = stripMcNs(blockId);
    const shortBiome = stripMcNs(biomeId || "plains");
    const cacheKey = `${shortBlock}|${shortBiome}`;

    let baseVis = visualCache.get(cacheKey);
    if (!baseVis) {
      const base = buildBaseEntry(shortBlock, false);
      let r = base.r;
      let g = base.g;
      let b = base.b;

      if (base.tintChannel !== "none") {
        const tints = resolveBiomeTints(shortBiome);
        const tint =
          base.tintChannel === "grass"
            ? tints.grass
            : base.tintChannel === "foliage"
              ? tints.foliage
              : base.tintChannel === "water"
                ? tints.water
                : tints.dryFoliage;
        r = clampByte((r * tint[0]) / 255);
        g = clampByte((g * tint[1]) / 255);
        b = clampByte((b * tint[2]) / 255);
      }

      baseVis = {
        r,
        g,
        b,
        a: base.a,
        topTexIndex: base.topTexIndex,
        emission: base.defaultEmission,
        kind: base.kind,
      };
      visualCache.set(cacheKey, baseVis);
    }

    if (properties && isPropertyDependentEmission(shortBlock)) {
      const emission = resolveWorldMapBlockEmission(shortBlock, properties);
      if (emission !== baseVis.emission) {
        return { ...baseVis, emission };
      }
    }
    return baseVis;
  };

  return {
    tileRes,
    maxLayers,
    topAtlas,
    topAtlasBinary,
    resolveBiomeTints,
    resolveVisual,
  };
}
