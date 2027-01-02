import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  BlockDefinition,
  Identifier,
  type Cull,
  type TextureAtlasProvider,
  type UV,
} from "deepslate";
import {
  makeBlockState,
  normalizeDimensionId,
  parseStateStr,
  type BlockStateSpec,
  type CardinalDir,
  type DimensionId,
  type Vec3,
} from "@renoblock/contracts";
import {
  decompressMcaChunkZeroAlloc,
  getBlockPhysics,
  getWorldDimensionYRange,
  isCanonicalAirBlockId,
  loadVersionSnapshotOrFallbackReadOnly,
  parseFastChunkNbt,
  resolveDimensionSubdirs,
  sampleSinglePackedU32,
  unpackNonSpanningU32,
  type FastParsedChunkNbt,
  type FastParsedChunkSection,
  type FastParsedPaletteEntry,
  type McVersionSnapshot,
} from "@renoblock/io";
import { encodeBinaryChunkMesh } from "./chunk-mesh-binary.js";
import {
  alphaBleed,
  AO_LEVEL_TABLE,
  bakeDeepslateMeshTemplates,
  classifyClayColorKey,
  CLAY_SWATCHES,
  createResourceProviders,
  DynamicCpuAtlas,
  emitTexturedChest,
  emptyPackedMesh,
  hasPartialAlpha,
  isSemiTransparentBlock,
  makeMissingTile,
  makeSolidTile,
  mergePackedMeshes,
  MeshAccumulator,
  resolveChestTextureBase,
  resolveFacingOffsets,
  type BakedQuadTemplate,
  type ResourceProviderBundle,
} from "./mesher.js";
import {
  decodeTextureRgbaFrame0,
  type ResolvedResourceStack,
  type RgbaImage,
} from "./resource-pack.js";

// ---------------------------------------------------------------------------
// 1. Persistent Shared Static 3D Block Atlas
// ---------------------------------------------------------------------------

export interface SerializedStatic3DAtlasMeta {
  readonly atlasKey: string;
  readonly mode: "textured" | "semantic_clay";
  readonly width: number;
  readonly height: number;
  readonly whiteUv: readonly [number, number, number, number];
  readonly fallbackUv: readonly [number, number, number, number];
  readonly uvByKey: Readonly<Record<string, readonly [number, number, number, number]>>;
  readonly translucentKeys: readonly string[];
}

export interface BuiltStatic3DBlockAtlas {
  readonly meta: SerializedStatic3DAtlasMeta;
  readonly pngBytes: Uint8Array;
}

export interface Static3DAtlasProvider extends TextureAtlasProvider {
  readonly atlasKey: string;
  readonly mode: "textured" | "semantic_clay";
  readonly width: number;
  readonly height: number;
  readonly whiteUv: UV;
  readonly fallbackUv: UV;
  getUvByKey(key: string): UV;
  hasKey(key: string): boolean;
  isTranslucentTexture(key: string): boolean;
}

const staticAtlasCacheByStack = new WeakMap<ResolvedResourceStack, Map<string, BuiltStatic3DBlockAtlas>>();

/**
 * Packs ALL block & chest textures from `stack.mergedFiles` ONCE into a single persistent
 * shared 3D block atlas (4px border extrusion, <= 4096x4096, typically ~1024x1024 for vanilla).
 * In `semantic_clay` mode, packs only `__missing__`, `__white__`, and `__clay_*__` into a
 * tiny 64x64 atlas (<1ms).
 */
export function buildStatic3DBlockAtlas(
  stack: ResolvedResourceStack,
  mode: "textured" | "semantic_clay" = "textured",
): BuiltStatic3DBlockAtlas {
  let byMode = staticAtlasCacheByStack.get(stack);
  if (byMode) {
    const hit = byMode.get(mode);
    if (hit) return hit;
  } else {
    byMode = new Map<string, BuiltStatic3DBlockAtlas>();
    staticAtlasCacheByStack.set(stack, byMode);
  }

  const tiles = new Map<string, RgbaImage>();
  const translucentSet = new Set<string>();

  tiles.set("__missing__", makeMissingTile(mode === "semantic_clay" ? 8 : 16));
  tiles.set("__white__", makeSolidTile([255, 255, 255, 255], 8));
  const clayKeys = Object.keys(CLAY_SWATCHES).sort();
  for (let i = 0; i < clayKeys.length; i++) {
    const k = clayKeys[i]!;
    tiles.set(`__clay_${k}__`, makeSolidTile(CLAY_SWATCHES[k]!, 8));
  }

  if (mode === "textured") {
    const assetPaths: string[] = [];
    for (const filePath of stack.mergedFiles.keys()) {
      if (
        filePath.endsWith(".png") &&
        (filePath.startsWith("assets/minecraft/textures/block/") ||
          filePath.startsWith("assets/minecraft/textures/entity/chest/"))
      ) {
        assetPaths.push(filePath);
      }
    }
    assetPaths.sort();

    for (let i = 0; i < assetPaths.length; i++) {
      const filePath = assetPaths[i]!;
      const raw = stack.mergedFiles.get(filePath);
      if (!raw) continue;
      const rel = filePath.slice("assets/minecraft/textures/".length, -".png".length);
      const texKey = `minecraft:${rel}`;
      try {
        const decoded = decodeTextureRgbaFrame0(raw, stack.mergedFiles.get(`${filePath}.mcmeta`) ?? false);
        if (hasPartialAlpha(decoded)) {
          translucentSet.add(texKey);
        }
        tiles.set(texKey, alphaBleed(decoded));
      } catch {
        // Gracefully skip corrupt custom pack PNG entries
      }
    }
  }

  const atlas = new DynamicCpuAtlas(tiles, translucentSet);
  const pngBytes = atlas.pngBytes;
  const atlasKey = crypto.createHash("sha256").update(pngBytes).digest("hex").slice(0, 16);
  const uvByKey = atlas.exportUvRecord();
  const whiteUv = atlas.getUvByKey("__white__");
  const fallbackUv = atlas.getFallbackUv();
  const translucentKeys = [...translucentSet].sort();

  const built: BuiltStatic3DBlockAtlas = {
    meta: {
      atlasKey,
      mode,
      width: atlas.width,
      height: atlas.height,
      whiteUv,
      fallbackUv,
      uvByKey,
      translucentKeys,
    },
    pngBytes,
  };

  byMode.set(mode, built);
  return built;
}

/**
 * Reconstructs a lightweight `TextureAtlasProvider` inside ANY worker in <0.5ms
 * from `SerializedStatic3DAtlasMeta` with ZERO PNG decode and ZERO `potpack`.
 */
export function createStatic3DAtlasProvider(meta: SerializedStatic3DAtlasMeta): Static3DAtlasProvider {
  const uvMap = new Map<string, UV>();
  for (const [k, v] of Object.entries(meta.uvByKey)) {
    uvMap.set(k, [v[0], v[1], v[2], v[3]]);
  }
  const translucentSet = new Set<string>(meta.translucentKeys);
  const fallbackUv: UV = [meta.fallbackUv[0], meta.fallbackUv[1], meta.fallbackUv[2], meta.fallbackUv[3]];
  const whiteUv: UV = [meta.whiteUv[0], meta.whiteUv[1], meta.whiteUv[2], meta.whiteUv[3]];
  const pixelSize = 1 / Math.max(1, meta.width, meta.height);

  return {
    atlasKey: meta.atlasKey,
    mode: meta.mode,
    width: meta.width,
    height: meta.height,
    whiteUv,
    fallbackUv,
    getTextureAtlas(): ReturnType<TextureAtlasProvider["getTextureAtlas"]> {
      throw new Error("Static3DAtlasProvider uses shared static atlas PNG directly");
    },
    getTextureUV(texture: Identifier): UV {
      const key = `${texture.namespace}:${texture.path}`;
      return uvMap.get(key) ?? uvMap.get(`minecraft:${texture.path}`) ?? fallbackUv;
    },
    getUvByKey(key: string): UV {
      return uvMap.get(key) ?? fallbackUv;
    },
    hasKey(key: string): boolean {
      return uvMap.has(key);
    },
    isTranslucentTexture(key: string): boolean {
      return translucentSet.has(key);
    },
    getPixelSize(): number {
      return pixelSize;
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Biome Tint Resolver (Chunk Biomes + Resource Pack Colormaps)
// ---------------------------------------------------------------------------

type Rgb255 = readonly [number, number, number];

interface BiomeRgbTints {
  readonly grass: Rgb255;
  readonly foliage: Rgb255;
  readonly water: Rgb255;
  readonly grassHex: number;
  readonly foliageHex: number;
}

interface BiomeClimateDef {
  readonly temp: number;
  readonly downfall: number;
  readonly grass: Rgb255;
  readonly foliage: Rgb255;
  readonly water: Rgb255;
  readonly fixedGrass?: boolean;
  readonly fixedFoliage?: boolean;
  readonly darkForestModifier?: boolean;
}

const DEFAULT_WATER_RGB: Rgb255 = [63, 118, 228];

// Default deepslate BlockColors constants (must match node_modules/deepslate/lib/render/BlockColors.js!)
const DEEPSLATE_GRASS_R = 124 / 255;
const DEEPSLATE_GRASS_G = 189 / 255;
const DEEPSLATE_GRASS_B = 107 / 255;
const DEEPSLATE_FOLIAGE_R = 72 / 255;
const DEEPSLATE_FOLIAGE_G = 181 / 255;
const DEEPSLATE_FOLIAGE_B = 24 / 255;

const BIOME_CLIMATE_TABLE: Readonly<Record<string, BiomeClimateDef>> = {
  plains: { temp: 0.8, downfall: 0.4, grass: [145, 189, 89], foliage: [119, 171, 47], water: DEFAULT_WATER_RGB },
  sunflower_plains: { temp: 0.8, downfall: 0.4, grass: [145, 189, 89], foliage: [119, 171, 47], water: DEFAULT_WATER_RGB },
  meadow: { temp: 0.5, downfall: 0.8, grass: [131, 187, 109], foliage: [99, 169, 72], water: [14, 78, 207] },
  cherry_grove: { temp: 0.5, downfall: 0.8, grass: [182, 219, 97], foliage: [182, 219, 97], water: [93, 183, 239], fixedGrass: true, fixedFoliage: true },
  forest: { temp: 0.7, downfall: 0.8, grass: [121, 192, 90], foliage: [89, 174, 48], water: DEFAULT_WATER_RGB },
  flower_forest: { temp: 0.7, downfall: 0.8, grass: [121, 192, 90], foliage: [89, 174, 48], water: DEFAULT_WATER_RGB },
  birch_forest: { temp: 0.6, downfall: 0.6, grass: [136, 187, 103], foliage: [106, 170, 65], water: DEFAULT_WATER_RGB },
  old_growth_birch_forest: { temp: 0.6, downfall: 0.6, grass: [136, 187, 103], foliage: [106, 170, 65], water: DEFAULT_WATER_RGB },
  dark_forest: { temp: 0.7, downfall: 0.8, grass: [80, 122, 50], foliage: [89, 174, 48], water: DEFAULT_WATER_RGB, darkForestModifier: true },
  pale_garden: { temp: 0.7, downfall: 0.8, grass: [119, 130, 114], foliage: [135, 141, 118], water: [118, 136, 157], fixedGrass: true, fixedFoliage: true },
  taiga: { temp: 0.25, downfall: 0.8, grass: [134, 183, 131], foliage: [104, 164, 100], water: DEFAULT_WATER_RGB },
  old_growth_spruce_taiga: { temp: 0.25, downfall: 0.8, grass: [134, 183, 131], foliage: [104, 164, 100], water: DEFAULT_WATER_RGB },
  old_growth_pine_taiga: { temp: 0.3, downfall: 0.8, grass: [134, 184, 127], foliage: [104, 165, 95], water: DEFAULT_WATER_RGB },
  snowy_taiga: { temp: -0.5, downfall: 0.4, grass: [128, 180, 151], foliage: [96, 161, 123], water: [61, 87, 214] },
  snowy_plains: { temp: 0.0, downfall: 0.5, grass: [128, 180, 151], foliage: [96, 161, 123], water: DEFAULT_WATER_RGB },
  ice_spikes: { temp: 0.0, downfall: 0.5, grass: [128, 180, 151], foliage: [96, 161, 123], water: DEFAULT_WATER_RGB },
  grove: { temp: -0.2, downfall: 0.8, grass: [128, 180, 151], foliage: [96, 161, 123], water: DEFAULT_WATER_RGB },
  snowy_slopes: { temp: -0.3, downfall: 0.9, grass: [128, 180, 151], foliage: [96, 161, 123], water: DEFAULT_WATER_RGB },
  frozen_peaks: { temp: -0.7, downfall: 0.9, grass: [128, 180, 151], foliage: [96, 161, 123], water: DEFAULT_WATER_RGB },
  jagged_peaks: { temp: -0.7, downfall: 0.9, grass: [128, 180, 151], foliage: [96, 161, 123], water: DEFAULT_WATER_RGB },
  stony_peaks: { temp: 1.0, downfall: 0.3, grass: [154, 190, 86], foliage: [130, 172, 43], water: DEFAULT_WATER_RGB },
  windswept_hills: { temp: 0.2, downfall: 0.3, grass: [138, 182, 137], foliage: [109, 163, 107], water: DEFAULT_WATER_RGB },
  windswept_forest: { temp: 0.2, downfall: 0.3, grass: [138, 182, 137], foliage: [109, 163, 107], water: DEFAULT_WATER_RGB },
  windswept_gravelly_hills: { temp: 0.2, downfall: 0.3, grass: [138, 182, 137], foliage: [109, 163, 107], water: DEFAULT_WATER_RGB },
  swamp: { temp: 0.8, downfall: 0.9, grass: [106, 112, 57], foliage: [106, 112, 57], water: [97, 123, 100], fixedGrass: true, fixedFoliage: true },
  mangrove_swamp: { temp: 0.8, downfall: 0.9, grass: [106, 112, 57], foliage: [141, 177, 39], water: [58, 122, 106], fixedGrass: true, fixedFoliage: true },
  jungle: { temp: 0.95, downfall: 0.9, grass: [89, 201, 60], foliage: [48, 187, 11], water: DEFAULT_WATER_RGB },
  bamboo_jungle: { temp: 0.95, downfall: 0.9, grass: [89, 201, 60], foliage: [48, 187, 11], water: DEFAULT_WATER_RGB },
  sparse_jungle: { temp: 0.95, downfall: 0.8, grass: [100, 199, 63], foliage: [62, 184, 15], water: DEFAULT_WATER_RGB },
  savanna: { temp: 2.0, downfall: 0.0, grass: [191, 183, 85], foliage: [174, 164, 42], water: DEFAULT_WATER_RGB },
  savanna_plateau: { temp: 2.0, downfall: 0.0, grass: [191, 183, 85], foliage: [174, 164, 42], water: DEFAULT_WATER_RGB },
  windswept_savanna: { temp: 2.0, downfall: 0.0, grass: [191, 183, 85], foliage: [174, 164, 42], water: DEFAULT_WATER_RGB },
  desert: { temp: 2.0, downfall: 0.0, grass: [191, 183, 85], foliage: [174, 164, 42], water: DEFAULT_WATER_RGB },
  badlands: { temp: 2.0, downfall: 0.0, grass: [144, 129, 77], foliage: [158, 129, 77], water: DEFAULT_WATER_RGB, fixedGrass: true, fixedFoliage: true },
  wooded_badlands: { temp: 2.0, downfall: 0.0, grass: [144, 129, 77], foliage: [158, 129, 77], water: DEFAULT_WATER_RGB, fixedGrass: true, fixedFoliage: true },
  eroded_badlands: { temp: 2.0, downfall: 0.0, grass: [144, 129, 77], foliage: [158, 129, 77], water: DEFAULT_WATER_RGB, fixedGrass: true, fixedFoliage: true },
  warm_ocean: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: [67, 213, 238] },
  lukewarm_ocean: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: [69, 173, 242] },
  deep_lukewarm_ocean: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: [69, 173, 242] },
  ocean: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: DEFAULT_WATER_RGB },
  deep_ocean: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: DEFAULT_WATER_RGB },
  cold_ocean: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: [61, 87, 214] },
  deep_cold_ocean: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: [61, 87, 214] },
  frozen_ocean: { temp: 0.0, downfall: 0.5, grass: [128, 180, 151], foliage: [96, 161, 123], water: [57, 56, 201] },
  deep_frozen_ocean: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: [57, 56, 201] },
  river: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: DEFAULT_WATER_RGB },
  frozen_river: { temp: 0.0, downfall: 0.5, grass: [128, 180, 151], foliage: [96, 161, 123], water: [57, 56, 201] },
  beach: { temp: 0.8, downfall: 0.4, grass: [145, 189, 89], foliage: [119, 171, 47], water: DEFAULT_WATER_RGB },
  snowy_beach: { temp: 0.05, downfall: 0.3, grass: [131, 181, 147], foliage: [100, 162, 120], water: [61, 87, 214] },
  stony_shore: { temp: 0.2, downfall: 0.3, grass: [138, 182, 137], foliage: [109, 163, 107], water: DEFAULT_WATER_RGB },
  mushroom_fields: { temp: 0.9, downfall: 1.0, grass: [85, 201, 63], foliage: [43, 187, 15], water: DEFAULT_WATER_RGB },
  lush_caves: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: DEFAULT_WATER_RGB },
  dripstone_caves: { temp: 0.8, downfall: 0.4, grass: [145, 189, 89], foliage: [119, 171, 47], water: DEFAULT_WATER_RGB },
  deep_dark: { temp: 0.8, downfall: 0.4, grass: [145, 189, 89], foliage: [119, 171, 47], water: DEFAULT_WATER_RGB },
  nether_wastes: { temp: 2.0, downfall: 0.0, grass: [191, 183, 85], foliage: [174, 164, 42], water: DEFAULT_WATER_RGB },
  crimson_forest: { temp: 2.0, downfall: 0.0, grass: [191, 183, 85], foliage: [174, 164, 42], water: DEFAULT_WATER_RGB },
  warped_forest: { temp: 2.0, downfall: 0.0, grass: [191, 183, 85], foliage: [174, 164, 42], water: DEFAULT_WATER_RGB },
  basalt_deltas: { temp: 2.0, downfall: 0.0, grass: [191, 183, 85], foliage: [174, 164, 42], water: DEFAULT_WATER_RGB },
  soul_sand_valley: { temp: 2.0, downfall: 0.0, grass: [191, 183, 85], foliage: [174, 164, 42], water: DEFAULT_WATER_RGB },
  the_end: { temp: 0.5, downfall: 0.5, grass: [142, 185, 113], foliage: [113, 167, 77], water: DEFAULT_WATER_RGB },
};

const DEFAULT_BIOME_DEF = BIOME_CLIMATE_TABLE.plains!;

function rgbToHex24(rgb: Rgb255): number {
  return ((rgb[0] & 0xff) << 16) | ((rgb[1] & 0xff) << 8) | (rgb[2] & 0xff);
}

function sampleColormapImage(img: RgbaImage | null, temp: number, downfall: number, fallback: Rgb255): Rgb255 {
  if (!img || img.width <= 0 || img.height <= 0) return fallback;
  const clampedTemp = Math.max(0, Math.min(1, temp));
  const clampedRain = Math.max(0, Math.min(1, downfall)) * clampedTemp;
  const px = Math.min(img.width - 1, Math.max(0, Math.floor((1 - clampedTemp) * (img.width - 1))));
  const py = Math.min(img.height - 1, Math.max(0, Math.floor((1 - clampedRain) * (img.height - 1))));
  const off = (py * img.width + px) * 4;
  if ((img.data[off + 3] ?? 0) === 0) return fallback;
  return [img.data[off]!, img.data[off + 1]!, img.data[off + 2]!];
}

function applyDarkForestModifier(rgb: Rgb255): Rgb255 {
  const packed = rgbToHex24(rgb);
  const mod = ((packed & 0xfefefe) + 0x28340a) >> 1;
  return [(mod >> 16) & 0xff, (mod >> 8) & 0xff, mod & 0xff];
}

function classifyDynamicBiomeTint(blockId: string): "none" | "grass" | "foliage" {
  switch (blockId) {
    case "minecraft:grass_block":
    case "minecraft:short_grass":
    case "minecraft:grass":
    case "minecraft:tall_grass":
    case "minecraft:fern":
    case "minecraft:large_fern":
    case "minecraft:sugar_cane":
    case "minecraft:bush":
    case "minecraft:potted_fern":
    case "minecraft:pink_petals":
    case "minecraft:wildflowers":
      return "grass";
    case "minecraft:oak_leaves":
    case "minecraft:jungle_leaves":
    case "minecraft:acacia_leaves":
    case "minecraft:dark_oak_leaves":
    case "minecraft:mangrove_leaves":
    case "minecraft:vine":
      return "foliage";
    default:
      return "none";
  }
}

function rescaleTemplatesForBiomeTint(
  baseTemplates: readonly BakedQuadTemplate[],
  baseR: number,
  baseG: number,
  baseB: number,
  targetRgb: Rgb255,
): BakedQuadTemplate[] {
  const sr = targetRgb[0] / 255 / baseR;
  const sg = targetRgb[1] / 255 / baseG;
  const sb = targetRgb[2] / 255 / baseB;
  const out = new Array<BakedQuadTemplate>(baseTemplates.length);
  for (let i = 0; i < baseTemplates.length; i++) {
    const t = baseTemplates[i]!;
    // Untinted faces have equal directional-shaded RGB (r === g === b); tinted faces have distinct R/G/B!
    const isTinted = Math.abs(t.r0 - t.g0) > 1e-4 || Math.abs(t.g0 - t.b0) > 1e-4;
    if (!isTinted) {
      out[i] = t;
    } else {
      out[i] = {
        ...t,
        r0: t.r0 * sr, g0: t.g0 * sg, b0: t.b0 * sb,
        r1: t.r1 * sr, g1: t.g1 * sg, b1: t.b1 * sb,
        r2: t.r2 * sr, g2: t.g2 * sg, b2: t.b2 * sb,
        r3: t.r3 * sr, g3: t.g3 * sg, b3: t.b3 * sb,
      };
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 3. Persistent Per-Worker Resource & Baked-Template Cache (`Chunk3DResourceCache`)
// ---------------------------------------------------------------------------

interface CachedBlockStateRenderInfo {
  readonly spec: BlockStateSpec;
  readonly blockId: string;
  readonly stateStr: string;
  readonly isAir: boolean;
  readonly isFluid: boolean;
  readonly isWaterFamily: boolean;
  readonly isLava: boolean;
  readonly isWaterlogged: boolean;
  readonly fluidLevel: number;
  readonly isSemi: boolean;
  readonly isFullCubeOpaque: boolean;
  readonly isStandardOpaqueFast: boolean;
  readonly lightBlock: number;
  readonly lightEmission: number;
  readonly isModBlock: boolean;
  readonly chestBase: string | null;
  readonly isBed: boolean;
  readonly isSign: boolean;
  readonly isBanner: boolean;
  readonly isShulkerBox: boolean;
  readonly biomeTintKind: "none" | "grass" | "foliage";
  readonly def: BlockDefinition | undefined;
  readonly identifier: Identifier | null;
  readonly mergedProps: Record<string, string>;
  readonly clayColor: readonly [number, number, number, number];
  /** Cached baked templates per cullMask (0..62) for default lush biome / untinted blocks. */
  readonly bakedByCull: Array<BakedQuadTemplate[] | null | undefined>;
  /** Optional cached baked templates per `(biomeRgb24 << 6) | cullMask` for biome-tinted blocks. */
  bakedByBiomeAndCull: Map<number, BakedQuadTemplate[] | null> | null;
}

function stripMcNs(s: string): string {
  return s.startsWith("minecraft:") ? s.slice("minecraft:".length) : s;
}

function isFluidBlockId(blockId: string): boolean {
  return blockId === "minecraft:water" || blockId === "minecraft:lava" || blockId === "minecraft:bubble_column";
}

function formatFastPaletteKey(name: string, props?: Readonly<Record<string, string>>): string {
  if (!props) return name;
  const keys = Object.keys(props);
  if (keys.length === 0) return name;
  if (keys.length === 1) {
    const k0 = keys[0]!;
    return `${name}[${k0}=${props[k0]}]`;
  }
  keys.sort();
  let out = `${name}[`;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (i > 0) out += ",";
    out += `${k}=${props[k]}`;
  }
  return `${out}]`;
}

/**
 * Reusable per-worker cache holding parsed `blockstates/*.json`, flattened `models/block/*.json`,
 * lightweight `Static3DAtlasProvider`, biome colormaps, and per-`(blockStateCanonical, cullMask)`
 * baked deepslate `BakedQuadTemplate[]` so chunks #2..#300 never re-parse JSON or re-bake models.
 */
export class Chunk3DResourceCache {
  readonly atlasKey: string;
  readonly mode: "textured" | "semantic_clay";
  readonly dataVersion: number;
  readonly providers: ResourceProviderBundle;
  readonly atlasProvider: Static3DAtlasProvider;
  readonly snapshot: McVersionSnapshot;
  readonly whiteUv: UV;
  readonly whiteMidU: number;
  readonly whiteMidV: number;

  private readonly grassColormap: RgbaImage | null;
  private readonly foliageColormap: RgbaImage | null;
  private readonly biomeCache = new Map<string, BiomeRgbTints>();
  readonly defaultBiomeTints: BiomeRgbTints;
  private readonly stateCache = new Map<string, CachedBlockStateRenderInfo>();
  readonly airInfo: CachedBlockStateRenderInfo;

  constructor(
    stack: ResolvedResourceStack,
    atlasMeta: SerializedStatic3DAtlasMeta,
    mode: "textured" | "semantic_clay",
    dataVersion: number,
  ) {
    this.atlasKey = atlasMeta.atlasKey;
    this.mode = mode;
    this.dataVersion = dataVersion;
    this.providers = createResourceProviders(stack);
    this.atlasProvider = createStatic3DAtlasProvider(atlasMeta);
    this.snapshot = loadVersionSnapshotOrFallbackReadOnly(dataVersion);
    this.whiteUv = this.atlasProvider.whiteUv;
    this.whiteMidU = (this.whiteUv[0] + this.whiteUv[2]) * 0.5;
    this.whiteMidV = (this.whiteUv[1] + this.whiteUv[3]) * 0.5;

    const loadColormap = (name: "grass" | "foliage"): RgbaImage | null => {
      if (mode !== "textured") return null;
      const bytes = stack.mergedFiles.get(`assets/minecraft/textures/colormap/${name}.png`);
      if (!bytes) return null;
      try {
        return decodeTextureRgbaFrame0(bytes, false);
      } catch {
        return null;
      }
    };
    this.grassColormap = loadColormap("grass");
    this.foliageColormap = loadColormap("foliage");
    this.defaultBiomeTints = this.resolveBiomeTints("minecraft:plains");

    this.airInfo = this.getBlockStateInfo("minecraft:air", undefined);
  }

  resolveBiomeTints(rawBiomeId: string): BiomeRgbTints {
    const cached = this.biomeCache.get(rawBiomeId);
    if (cached) return cached;
    const short = stripMcNs(rawBiomeId);
    const def = BIOME_CLIMATE_TABLE[short] ?? DEFAULT_BIOME_DEF;
    let grass = def.fixedGrass
      ? def.grass
      : sampleColormapImage(this.grassColormap, def.temp, def.downfall, def.grass);
    if (def.darkForestModifier) {
      grass = applyDarkForestModifier(grass);
    }
    const foliage = def.fixedFoliage
      ? def.foliage
      : sampleColormapImage(this.foliageColormap, def.temp, def.downfall, def.foliage);
    const tints: BiomeRgbTints = {
      grass,
      foliage,
      water: def.water,
      grassHex: rgbToHex24(grass),
      foliageHex: rgbToHex24(foliage),
    };
    this.biomeCache.set(rawBiomeId, tints);
    return tints;
  }

  getBlockStateInfoByCanonicalStr(stateStr: string): CachedBlockStateRenderInfo {
    const existing = this.stateCache.get(stateStr);
    if (existing) return existing;
    const spec = parseStateStr(stateStr);
    return this.getBlockStateInfo(spec.blockId, spec.properties, spec.stateStr, spec);
  }

  getBlockStateInfo(
    rawName: string,
    props?: Readonly<Record<string, string>>,
    precomputedKey?: string,
    precomputedSpec?: BlockStateSpec,
  ): CachedBlockStateRenderInfo {
    const blockId = rawName.includes(":") ? rawName : `minecraft:${rawName}`;
    const key = precomputedKey ?? formatFastPaletteKey(blockId, props);
    const existing = this.stateCache.get(key);
    if (existing) return existing;

    const spec = precomputedSpec ?? makeBlockState(blockId, props);
    const isAir = isCanonicalAirBlockId(blockId);
    const isFluid = isFluidBlockId(blockId);
    const isWaterFamily = blockId === "minecraft:water" || blockId === "minecraft:bubble_column";
    const isLava = blockId === "minecraft:lava";
    const isWaterlogged = spec.properties.waterlogged === "true";
    const rawLvl = spec.properties.level !== undefined ? Number(spec.properties.level) : 0;
    const fluidLevel = Number.isFinite(rawLvl) ? Math.max(0, Math.min(15, Math.trunc(rawLvl))) : 0;

    const phys = getBlockPhysics(this.snapshot, spec);
    let isSemi = isSemiTransparentBlock(blockId);
    const def = isAir ? undefined : this.providers.definitions.get(blockId);
    const wlDefaults = this.snapshot.blocks[blockId]?.defaultProperties ?? {};
    const mergedProps = { ...wlDefaults, ...spec.properties };

    let identifier: Identifier | null = null;
    if (def) {
      try {
        identifier = Identifier.parse(blockId);
      } catch {
        identifier = null;
      }
      // Auto-promote blocks using custom resource pack partial-alpha textures to transparent pass
      if (this.mode === "textured" && !isSemi) {
        const texIds = new Set<string>();
        for (const variant of def.getModelVariants(mergedProps)) {
          if (variant?.model) this.providers.collectTextureIds(variant.model, texIds);
        }
        for (const tid of texIds) {
          if (this.atlasProvider.isTranslucentTexture(tid)) {
            isSemi = true;
            break;
          }
        }
      }
    }

    // Strict full-cube-only culling invariant (AGENTS.md §6)
    const isFullCubeOpaque =
      !isAir &&
      !isFluid &&
      phys.occludes &&
      phys.lightBlock === 15 &&
      phys.isFaceSturdyUp &&
      phys.isFaceSturdyDown &&
      phys.isFaceSturdySide &&
      !isSemi;

    const isModBlock = !isAir && !blockId.startsWith("minecraft:");
    const chestBase = isAir ? null : resolveChestTextureBase(blockId);
    const isBed = !isAir && blockId.endsWith("_bed");
    const isSign = !isAir && blockId.endsWith("_sign");
    const isBanner = !isAir && blockId.endsWith("_banner");
    const isShulkerBox = !isAir && blockId.endsWith("shulker_box");
    const isStandardOpaqueFast =
      isFullCubeOpaque && !isModBlock && chestBase === null && !isBed && !isSign && !isBanner && !isShulkerBox;

    const claySw = CLAY_SWATCHES[classifyClayColorKey(blockId)]!;
    const clayColor: readonly [number, number, number, number] = [
      claySw[0] / 255,
      claySw[1] / 255,
      claySw[2] / 255,
      claySw[3] / 255,
    ];

    const info: CachedBlockStateRenderInfo = {
      spec,
      blockId,
      stateStr: spec.stateStr,
      isAir,
      isFluid,
      isWaterFamily,
      isLava,
      isWaterlogged,
      fluidLevel,
      isSemi,
      isFullCubeOpaque,
      isStandardOpaqueFast,
      lightBlock: phys.lightBlock,
      lightEmission: phys.lightEmission,
      isModBlock,
      chestBase,
      isBed,
      isSign,
      isBanner,
      isShulkerBox,
      biomeTintKind: classifyDynamicBiomeTint(blockId),
      def,
      identifier,
      mergedProps,
      clayColor,
      bakedByCull: new Array<BakedQuadTemplate[] | null | undefined>(63),
      bakedByBiomeAndCull: null,
    };

    this.stateCache.set(key, info);
    if (spec.stateStr !== key) {
      this.stateCache.set(spec.stateStr, info);
    }
    return info;
  }

  getBakedTemplates(
    info: CachedBlockStateRenderInfo,
    cullMask: number,
    biomeTints: BiomeRgbTints,
  ): BakedQuadTemplate[] | null {
    let base = info.bakedByCull[cullMask];
    if (base === undefined) {
      if (!info.def || !info.identifier) {
        base = null;
      } else {
        try {
          const cull: Cull = {
            up: (cullMask & 1) !== 0,
            down: (cullMask & 2) !== 0,
            north: (cullMask & 4) !== 0,
            south: (cullMask & 8) !== 0,
            west: (cullMask & 16) !== 0,
            east: (cullMask & 32) !== 0,
          };
          const blockMesh = info.def.getMesh(
            info.identifier,
            info.mergedProps,
            this.atlasProvider,
            this.providers.modelProvider,
            cull,
          );
          if (!blockMesh.isEmpty()) {
            base = bakeDeepslateMeshTemplates(
              blockMesh,
              this.whiteMidU,
              this.whiteMidV,
              this.mode === "semantic_clay" ? info.clayColor : undefined,
            );
          } else {
            base = null;
          }
        } catch {
          base = null;
        }
      }
      info.bakedByCull[cullMask] = base;
    }

    if (base === null || this.mode !== "textured" || info.biomeTintKind === "none") {
      return base;
    }

    const isGrass = info.biomeTintKind === "grass";
    const targetHex = isGrass ? biomeTints.grassHex : biomeTints.foliageHex;
    const biomeCacheKey = targetHex * 64 + cullMask;
    let map = info.bakedByBiomeAndCull;
    if (!map) {
      map = new Map<number, BakedQuadTemplate[] | null>();
      info.bakedByBiomeAndCull = map;
    }
    const hit = map.get(biomeCacheKey);
    if (hit !== undefined) return hit;

    const rescaled = rescaleTemplatesForBiomeTint(
      base,
      isGrass ? DEEPSLATE_GRASS_R : DEEPSLATE_FOLIAGE_R,
      isGrass ? DEEPSLATE_GRASS_G : DEEPSLATE_FOLIAGE_G,
      isGrass ? DEEPSLATE_GRASS_B : DEEPSLATE_FOLIAGE_B,
      isGrass ? biomeTints.grass : biomeTints.foliage,
    );
    map.set(biomeCacheKey, rescaled);
    return rescaled;
  }
}

const chunkResourceCacheByStack = new WeakMap<ResolvedResourceStack, Map<string, Chunk3DResourceCache>>();

export function getOrCreateChunk3DResourceCache(
  stack: ResolvedResourceStack,
  atlasMeta: SerializedStatic3DAtlasMeta,
  mode: "textured" | "semantic_clay",
  dataVersion: number,
): Chunk3DResourceCache {
  let byKey = chunkResourceCacheByStack.get(stack);
  if (!byKey) {
    byKey = new Map<string, Chunk3DResourceCache>();
    chunkResourceCacheByStack.set(stack, byKey);
  }
  const cacheKey = `${atlasMeta.atlasKey}|${mode}|${dataVersion}`;
  let cached = byKey.get(cacheKey);
  if (cached) {
    // LRU touch
    byKey.delete(cacheKey);
    byKey.set(cacheKey, cached);
    return cached;
  }
  cached = new Chunk3DResourceCache(stack, atlasMeta, mode, dataVersion);
  if (byKey.size >= 8) {
    const oldest = byKey.keys().next().value;
    if (oldest !== undefined) byKey.delete(oldest);
  }
  byKey.set(cacheKey, cached);
  return cached;
}

// ---------------------------------------------------------------------------
// 4. Positional Read-Only MCA Single-Chunk Reader (Zero Whole-Region Reads!)
// ---------------------------------------------------------------------------

const MCA_LOCATION_HEADER_BYTES = 4096;
const MCA_FULL_HEADER_BYTES = 8192;
const MCA_SECTOR_BYTES = 4096;

let reusableSectorBuf = Buffer.allocUnsafe(64 * 1024);
const reusableHeader4k = Buffer.allocUnsafe(MCA_LOCATION_HEADER_BYTES);
const reusableLoc4 = Buffer.allocUnsafe(4);

function floorDiv(n: number, d: number): number {
  return Math.floor(n / d);
}

function floorMod(n: number, d: number): number {
  return ((n % d) + d) % d;
}

function ensureSectorBuf(bytesNeeded: number): Buffer {
  if (reusableSectorBuf.length < bytesNeeded) {
    let cap = reusableSectorBuf.length;
    while (cap < bytesNeeded) cap *= 2;
    reusableSectorBuf = Buffer.allocUnsafe(cap);
  }
  return reusableSectorBuf;
}

function readChunkFromOpenRegionFd(
  fd: number,
  fileSize: number,
  loc: number,
  expectedCx: number,
  expectedCz: number,
): FastParsedChunkNbt | null {
  if (loc === 0) return null;
  const sectorOffset = loc >>> 8;
  const sectorCount = loc & 0xff;
  const byteOffset = sectorOffset * MCA_SECTOR_BYTES;
  if (sectorOffset < 2 || sectorCount === 0 || byteOffset + 5 > fileSize) {
    return null;
  }

  const initialReadLen = Math.min(sectorCount * MCA_SECTOR_BYTES, fileSize - byteOffset);
  const sectorBuf = ensureSectorBuf(initialReadLen);
  let readSoFar = 0;
  while (readSoFar < initialReadLen) {
    const n = fs.readSync(fd, sectorBuf, readSoFar, initialReadLen - readSoFar, byteOffset + readSoFar);
    if (n <= 0) return null;
    readSoFar += n;
  }

  const length = sectorBuf.readUInt32BE(0);
  const compressionType = sectorBuf[4]!;
  if (
    (compressionType & 0x80) !== 0 ||
    (compressionType !== 1 && compressionType !== 2 && compressionType !== 3) ||
    length <= 1 ||
    byteOffset + 4 + length > fileSize
  ) {
    return null;
  }

  let payload: Uint8Array;
  if (4 + length <= initialReadLen) {
    payload = sectorBuf.subarray(5, 4 + length);
  } else {
    const fullNeeded = 4 + length;
    const extraBuf = ensureSectorBuf(fullNeeded);
    // If ensureSectorBuf reallocated, re-read header+payload cleanly; otherwise append remainder
    let pos = extraBuf === sectorBuf ? initialReadLen : 0;
    while (pos < fullNeeded) {
      const n = fs.readSync(fd, extraBuf, pos, fullNeeded - pos, byteOffset + pos);
      if (n <= 0) return null;
      pos += n;
    }
    payload = extraBuf.subarray(5, fullNeeded);
  }

  let rawNbt: Uint8Array;
  try {
    rawNbt = decompressMcaChunkZeroAlloc(payload, compressionType);
  } catch {
    return null;
  }

  let parsed: FastParsedChunkNbt;
  try {
    parsed = parseFastChunkNbt(rawNbt);
  } catch {
    return null;
  }

  if (parsed.hasCorruptSections) return null;
  if (
    (parsed.hasXPos && (!parsed.xPosIsStrictInt || parsed.xPos !== expectedCx)) ||
    (parsed.hasZPos && (!parsed.zPosIsStrictInt || parsed.zPos !== expectedCz))
  ) {
    return null;
  }
  return parsed;
}

/**
 * Loads target chunk `(cx, cz)` and its 4 cardinal neighbors (`-X, +X, -Z, +Z`) strictly read-only
 * via positional `fs.openSync` + `fs.readSync` (NEVER loading entire `.mca` files!).
 * Order of returned tuple: `[center, west, east, north, south]`.
 */
function loadTargetAndCardinalChunks(
  regionDir: string,
  cx: number,
  cz: number,
  shouldCancel?: () => boolean,
): readonly [
  FastParsedChunkNbt | null,
  FastParsedChunkNbt | null,
  FastParsedChunkNbt | null,
  FastParsedChunkNbt | null,
  FastParsedChunkNbt | null,
] {
  const result: Array<FastParsedChunkNbt | null> = [null, null, null, null, null];
  const coords: ReadonlyArray<readonly [number, number, number]> = [
    [0, cx, cz],
    [1, cx - 1, cz],
    [2, cx + 1, cz],
    [3, cx, cz - 1],
    [4, cx, cz + 1],
  ];

  // Group by (rx, rz) so chunks in the same region share a single read-only fd!
  const byRegion = new Map<string, { rx: number; rz: number; items: Array<readonly [number, number, number]> }>();
  for (let i = 0; i < coords.length; i++) {
    const item = coords[i]!;
    const rx = floorDiv(item[1], 32);
    const rz = floorDiv(item[2], 32);
    const key = `${rx},${rz}`;
    let grp = byRegion.get(key);
    if (!grp) {
      grp = { rx, rz, items: [] };
      byRegion.set(key, grp);
    }
    grp.items.push(item);
  }

  for (const grp of byRegion.values()) {
    if (shouldCancel?.()) {
      throw new ChunkMesh3DCancelledError();
    }
    const filePath = path.join(regionDir, `r.${grp.rx}.${grp.rz}.mca`);
    let fd = -1;
    try {
      fd = fs.openSync(filePath, "r");
      const fileSize = fs.fstatSync(fd).size;
      if (fileSize < MCA_FULL_HEADER_BYTES) continue;

      if (grp.items.length > 1) {
        const hdrRead = fs.readSync(fd, reusableHeader4k, 0, MCA_LOCATION_HEADER_BYTES, 0);
        if (hdrRead < MCA_LOCATION_HEADER_BYTES) continue;
        for (let i = 0; i < grp.items.length; i++) {
          if (shouldCancel?.()) throw new ChunkMesh3DCancelledError();
          const [slot, qcx, qcz] = grp.items[i]!;
          const lx = floorMod(qcx, 32);
          const lz = floorMod(qcz, 32);
          const loc = reusableHeader4k.readUInt32BE((lx + lz * 32) * 4);
          result[slot] = readChunkFromOpenRegionFd(fd, fileSize, loc, qcx, qcz);
        }
      } else {
        const [slot, qcx, qcz] = grp.items[0]!;
        const lx = floorMod(qcx, 32);
        const lz = floorMod(qcz, 32);
        const locOff = (lx + lz * 32) * 4;
        if (fs.readSync(fd, reusableLoc4, 0, 4, locOff) < 4) continue;
        const loc = reusableLoc4.readUInt32BE(0);
        result[slot] = readChunkFromOpenRegionFd(fd, fileSize, loc, qcx, qcz);
      }
    } catch (err) {
      if (err instanceof ChunkMesh3DCancelledError) throw err;
      // Missing or unreadable region file leaves slots null
    } finally {
      if (fd >= 0) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close errors
        }
      }
    }
  }

  return [result[0]!, result[1]!, result[2]!, result[3]!, result[4]!];
}

// ---------------------------------------------------------------------------
// 5. Full-Height Single-Chunk 3D Mesher (`meshWorldChunk3D`)
// ---------------------------------------------------------------------------

export class ChunkMesh3DCancelledError extends Error {
  readonly code = "CHUNK_MESH_3D_CANCELLED" as const;
  constructor(message = "Chunk 3D meshing cancelled") {
    super(message);
    this.name = "ChunkMesh3DCancelledError";
  }
}

export interface MeshWorldChunk3DOptions {
  readonly worldDir: string;
  readonly dimensionId?: DimensionId | string;
  readonly dataVersion?: number;
  readonly chunkX: number;
  readonly chunkZ: number;
  readonly mode?: "textured" | "semantic_clay";
  readonly hideFluids?: boolean;
  readonly stack: ResolvedResourceStack;
  readonly atlasMeta: SerializedStatic3DAtlasMeta;
  /** Optional explicit per-worker cache (defaults to module-level cache keyed by stack+atlasKey+mode+dv). */
  readonly resourceCache?: Chunk3DResourceCache;
  readonly uncommittedDeltas?: ReadonlyMap<string, string | null>; // "wx,wy,wz" -> canonical state or null
  readonly shouldCancel?: () => boolean;
}

export interface MeshWorldChunk3DResult {
  readonly binary: Uint8Array;
  readonly chunkX: number;
  readonly chunkZ: number;
  readonly minY: number;
  readonly maxY: number;
  readonly sizeY: number;
  readonly empty: boolean;
  readonly opaqueQuads: number;
  readonly transparentQuads: number;
  readonly occOccupiedCount: number;
  readonly elapsedMs: number;
}

const PAD_X = 18;
const PAD_Z = 18;
const PAD_LAYER = PAD_X * PAD_Z; // 324

const BANNER_RGB: Readonly<Record<string, readonly [number, number, number, number]>> = {
  white: [0.95, 0.95, 0.95, 1],
  orange: [0.92, 0.50, 0.14, 1],
  magenta: [0.78, 0.30, 0.74, 1],
  light_blue: [0.28, 0.68, 0.88, 1],
  yellow: [0.96, 0.84, 0.20, 1],
  lime: [0.48, 0.80, 0.18, 1],
  pink: [0.94, 0.55, 0.68, 1],
  gray: [0.30, 0.32, 0.34, 1],
  light_gray: [0.64, 0.64, 0.62, 1],
  cyan: [0.14, 0.56, 0.62, 1],
  purple: [0.52, 0.20, 0.72, 1],
  blue: [0.22, 0.32, 0.68, 1],
  brown: [0.48, 0.32, 0.20, 1],
  green: [0.34, 0.48, 0.16, 1],
  red: [0.72, 0.18, 0.18, 1],
  black: [0.14, 0.15, 0.18, 1],
};

function readNibble(arr: Uint8Array, lx: number, ly: number, lz: number): number {
  const idx = (ly << 8) | (lz << 4) | lx;
  const byteVal = arr[idx >>> 1]!;
  return (idx & 1) === 0 ? byteVal & 0x0f : (byteVal >>> 4) & 0x0f;
}

interface UnpackedTargetSection {
  readonly sy: number;
  readonly singleLocalIdx: number; // >= 0 when single-entry palette, -1 when multi-entry
  readonly localMap: Uint16Array | null; // maps raw section palette idx -> chunk localPalette idx
  readonly blockIndices: Uint16Array | null; // 4096 entries when multi-entry
}

interface ParsedHaloDelta {
  readonly px: number; // 0..17
  readonly wy: number;
  readonly pz: number; // 0..17
  readonly localIdx: number; // 0 = air
}

function buildSectionBiomeTable(
  sec: FastParsedChunkSection | undefined,
  cache: Chunk3DResourceCache,
): { readonly single: BiomeRgbTints; readonly cells: BiomeRgbTints[] | null } {
  if (!sec || !sec.biomePalette || sec.biomePalette.length === 0) {
    return { single: cache.defaultBiomeTints, cells: null };
  }
  const resolvedPalette = sec.biomePalette.map((b) => cache.resolveBiomeTints(b));
  if (resolvedPalette.length === 1 || !sec.biomeDataU32) {
    return { single: resolvedPalette[0]!, cells: null };
  }
  try {
    const bitsPerEntry = Math.max(1, Math.ceil(Math.log2(resolvedPalette.length)));
    const unpacked = unpackNonSpanningU32(
      sec.biomeDataU32,
      sec.biomeDataLongCount,
      64,
      bitsPerEntry,
      resolvedPalette.length,
    );
    const cells = new Array<BiomeRgbTints>(64);
    for (let i = 0; i < 64; i++) {
      cells[i] = resolvedPalette[unpacked[i]!] ?? cache.defaultBiomeTints;
    }
    return { single: resolvedPalette[0]!, cells };
  } catch {
    return { single: resolvedPalette[0]!, cells: null };
  }
}

/**
 * Meshes a single full-height (`16 x sizeY x 16`, up to full 384-block Overworld `-64..319`
 * with ZERO 33-block truncation) world chunk directly from `.mca` + 4 cardinal neighbors +
 * sparse uncommitted deltas into a 4-byte-aligned `RBM3` binary buffer.
 */
export function meshWorldChunk3D(options: MeshWorldChunk3DOptions): MeshWorldChunk3DResult {
  const t0 = performance.now();
  const { chunkX, chunkZ, atlasMeta, stack, shouldCancel } = options;
  const mode = options.mode ?? atlasMeta.mode;
  const hideFluids = Boolean(options.hideFluids);

  if (shouldCancel?.()) {
    throw new ChunkMesh3DCancelledError();
  }

  const dimensionId = normalizeDimensionId(options.dimensionId ?? "minecraft:overworld");
  const [dimMinY, dimMaxY] = getWorldDimensionYRange(dimensionId);
  const dimensionHasSkyLight =
    dimensionId !== "minecraft:the_nether" && dimensionId !== "minecraft:the_end";

  let { regionDir } = resolveDimensionSubdirs(options.worldDir, dimensionId, options.dataVersion);
  if (!options.dataVersion && !fs.existsSync(regionDir)) {
    const migrated = resolveDimensionSubdirs(options.worldDir, dimensionId, 4780);
    if (fs.existsSync(migrated.regionDir)) {
      regionDir = migrated.regionDir;
    }
  }

  // (a) Load target chunk + 4 cardinal neighbors via positional sector reads only
  const [centerChunk, westChunk, eastChunk, northChunk, southChunk] = loadTargetAndCardinalChunks(
    regionDir,
    chunkX,
    chunkZ,
    shouldCancel,
  );

  const effectiveDv =
    options.dataVersion && options.dataVersion > 0
      ? options.dataVersion
      : centerChunk && centerChunk.dataVersion > 0
        ? centerChunk.dataVersion
        : 4671;

  const cache =
    options.resourceCache ??
    getOrCreateChunk3DResourceCache(stack, atlasMeta, mode, effectiveDv);

  const worldX0 = chunkX * 16;
  const worldZ0 = chunkZ * 16;

  // Local chunk palette table (0 = AIR)
  const localPalette: CachedBlockStateRenderInfo[] = [cache.airInfo];
  const localPaletteMap = new Map<string, number>([[cache.airInfo.stateStr, 0]]);
  const internInfo = (info: CachedBlockStateRenderInfo): number => {
    if (info.isAir || (hideFluids && info.isFluid)) return 0;
    const hit = localPaletteMap.get(info.stateStr);
    if (hit !== undefined) return hit;
    const idx = localPalette.length;
    if (idx >= 65535) return 0;
    localPalette.push(info);
    localPaletteMap.set(info.stateStr, idx);
    return idx;
  };
  const internFastEntry = (entry: FastParsedPaletteEntry): number => {
    const rawName = entry.name;
    const fullName = rawName.includes(":") ? rawName : `minecraft:${rawName}`;
    if (isCanonicalAirBlockId(fullName) || (hideFluids && isFluidBlockId(fullName))) return 0;
    const info = cache.getBlockStateInfo(fullName, entry.properties);
    return internInfo(info);
  };

  // (b) Filter & parse uncommitted deltas falling within padded [worldX0-1..worldX0+16] x [dimMinY..dimMaxY] x [worldZ0-1..worldZ0+16]
  const haloDeltas: ParsedHaloDelta[] = [];
  const targetDeltaByKey = new Map<number, number>(); // ((wy - dimMinY) << 8) | (lz << 4) | lx -> localIdx
  let hasTargetAirDelta = false;
  if (options.uncommittedDeltas && options.uncommittedDeltas.size > 0) {
    const minWX = worldX0 - 1;
    const maxWX = worldX0 + 16;
    const minWZ = worldZ0 - 1;
    const maxWZ = worldZ0 + 16;
    for (const [k, rawState] of options.uncommittedDeltas.entries()) {
      const c1 = k.indexOf(",");
      if (c1 <= 0) continue;
      const c2 = k.indexOf(",", c1 + 1);
      if (c2 <= c1 + 1) continue;
      const wx = Number(k.slice(0, c1));
      const wy = Number(k.slice(c1 + 1, c2));
      const wz = Number(k.slice(c2 + 1));
      if (
        !Number.isFinite(wx) ||
        !Number.isFinite(wy) ||
        !Number.isFinite(wz) ||
        wx < minWX ||
        wx > maxWX ||
        wy < dimMinY ||
        wy > dimMaxY ||
        wz < minWZ ||
        wz > maxWZ
      ) {
        continue;
      }
      const px = wx - worldX0 + 1;
      const pz = wz - worldZ0 + 1;
      let localIdx = 0;
      if (rawState !== null && rawState.length > 0) {
        const info = cache.getBlockStateInfoByCanonicalStr(rawState);
        localIdx = internInfo(info);
      }
      haloDeltas.push({ px, wy, pz, localIdx });
      if (px >= 1 && px <= 16 && pz >= 1 && pz <= 16) {
        const tKey = ((wy - dimMinY) << 8) | ((pz - 1) << 4) | (px - 1);
        targetDeltaByKey.set(tKey, localIdx);
        if (localIdx === 0) hasTargetAirDelta = true;
      }
    }
  }
  const hasOverlayDelta = haloDeltas.length > 0;

  const emitEmpty = (): MeshWorldChunk3DResult => {
    const emptyMesh = emptyPackedMesh();
    const binary = encodeBinaryChunkMesh({
      chunkX,
      chunkZ,
      minY: 0,
      maxY: -1,
      sizeY: 0,
      empty: true,
      atlasKey: atlasMeta.atlasKey,
      hasOverlayDelta,
      opaque: emptyMesh,
      transparent: emptyMesh,
      occBits: new Uint8Array(0),
      occOccupiedCount: 0,
    });
    return {
      binary,
      chunkX,
      chunkZ,
      minY: 0,
      maxY: -1,
      sizeY: 0,
      empty: true,
      opaqueQuads: 0,
      transparentQuads: 0,
      occOccupiedCount: 0,
      elapsedMs: Number((performance.now() - t0).toFixed(3)),
    };
  };

  if (!centerChunk && targetDeltaByKey.size === 0) {
    return emitEmpty();
  }

  // Index center sections by sy & unpack ONLY non-all-air sections within [dimMinY..dimMaxY]
  const centerSectionByY = new Map<number, FastParsedChunkSection>();
  const unpackedTargetSections: UnpackedTargetSection[] = [];

  if (centerChunk) {
    for (let i = 0; i < centerChunk.sections.length; i++) {
      const sec = centerChunk.sections[i]!;
      centerSectionByY.set(sec.sy, sec);
      const secMinY = sec.sy * 16;
      const secMaxY = secMinY + 15;
      if (secMaxY < dimMinY || secMinY > dimMaxY) continue;
      if (sec.hasCorruptBlockStates || !sec.blockPalette || sec.blockPalette.length === 0) continue;

      const pal = sec.blockPalette;
      if (pal.length === 1) {
        const mapped0 = internFastEntry(pal[0]!);
        if (mapped0 === 0) continue; // O(1) skip all-air section!
        unpackedTargetSections.push({
          sy: sec.sy,
          singleLocalIdx: mapped0,
          localMap: null,
          blockIndices: null,
        });
      } else if (sec.blockDataU32 !== null) {
        const localMap = new Uint16Array(pal.length);
        let anyNonAir = false;
        for (let p = 0; p < pal.length; p++) {
          const m = internFastEntry(pal[p]!);
          localMap[p] = m;
          if (m !== 0) anyNonAir = true;
        }
        if (!anyNonAir) continue; // O(1) skip all-air section!
        const bitsPerEntry = Math.max(4, Math.ceil(Math.log2(pal.length)));
        try {
          const blockIndices = unpackNonSpanningU32(
            sec.blockDataU32,
            sec.blockDataLongCount,
            4096,
            bitsPerEntry,
            pal.length,
          );
          unpackedTargetSections.push({
            sy: sec.sy,
            singleLocalIdx: -1,
            localMap,
            blockIndices,
          });
        } catch {
          // Skip malformed section data gracefully
        }
      }
    }
  }

  // (c) Determine exact tight non-air occupied [minOccY, maxOccY] across full dimension height
  let minOccY = Number.POSITIVE_INFINITY;
  let maxOccY = Number.NEGATIVE_INFINITY;

  const isTargetVoxelNonAir = (wy: number, lx: number, lz: number, baseIdx: number): boolean => {
    if (hasTargetAirDelta) {
      const tKey = ((wy - dimMinY) << 8) | (lz << 4) | lx;
      const ov = targetDeltaByKey.get(tKey);
      if (ov !== undefined) return ov !== 0;
    }
    return baseIdx !== 0;
  };

  for (let si = 0; si < unpackedTargetSections.length; si++) {
    const us = unpackedTargetSections[si]!;
    const secMinY = us.sy * 16;
    const loLy = Math.max(0, dimMinY - secMinY);
    const hiLy = Math.min(15, dimMaxY - secMinY);

    if (us.singleLocalIdx > 0) {
      if (!hasTargetAirDelta) {
        if (secMinY + loLy < minOccY) minOccY = secMinY + loLy;
        if (secMinY + hiLy > maxOccY) maxOccY = secMinY + hiLy;
      } else {
        for (let ly = loLy; ly <= hiLy; ly++) {
          const wy = secMinY + ly;
          if (wy >= minOccY && wy <= maxOccY) continue;
          let found = false;
          for (let lz = 0; lz < 16 && !found; lz++) {
            for (let lx = 0; lx < 16; lx++) {
              if (isTargetVoxelNonAir(wy, lx, lz, us.singleLocalIdx)) {
                found = true;
                break;
              }
            }
          }
          if (found) {
            if (wy < minOccY) minOccY = wy;
            if (wy > maxOccY) maxOccY = wy;
          }
        }
      }
      continue;
    }

    const indices = us.blockIndices!;
    const localMap = us.localMap!;
    // Find lowest non-air layer in section
    for (let ly = loLy; ly <= hiLy; ly++) {
      const wy = secMinY + ly;
      if (wy >= minOccY) break;
      const base = ly << 8;
      let found = false;
      if (!hasTargetAirDelta) {
        for (let k = 0; k < 256; k++) {
          if (localMap[indices[base + k]!] !== 0) {
            found = true;
            break;
          }
        }
      } else {
        for (let lz = 0; lz < 16 && !found; lz++) {
          const row = base + (lz << 4);
          for (let lx = 0; lx < 16; lx++) {
            if (isTargetVoxelNonAir(wy, lx, lz, localMap[indices[row + lx]!]!)) {
              found = true;
              break;
            }
          }
        }
      }
      if (found) {
        minOccY = wy;
        break;
      }
    }
    // Find highest non-air layer in section
    for (let ly = hiLy; ly >= loLy; ly--) {
      const wy = secMinY + ly;
      if (wy <= maxOccY) break;
      const base = ly << 8;
      let found = false;
      if (!hasTargetAirDelta) {
        for (let k = 0; k < 256; k++) {
          if (localMap[indices[base + k]!] !== 0) {
            found = true;
            break;
          }
        }
      } else {
        for (let lz = 0; lz < 16 && !found; lz++) {
          const row = base + (lz << 4);
          for (let lx = 0; lx < 16; lx++) {
            if (isTargetVoxelNonAir(wy, lx, lz, localMap[indices[row + lx]!]!)) {
              found = true;
              break;
            }
          }
        }
      }
      if (found) {
        maxOccY = wy;
        break;
      }
    }
  }

  // Fold in non-air target deltas (can expand minOccY/maxOccY across full dimension height!)
  for (const [tKey, localIdx] of targetDeltaByKey.entries()) {
    if (localIdx === 0) continue;
    const wy = (tKey >>> 8) + dimMinY;
    if (wy < minOccY) minOccY = wy;
    if (wy > maxOccY) maxOccY = wy;
  }

  if (!Number.isFinite(minOccY) || !Number.isFinite(maxOccY) || minOccY > maxOccY) {
    return emitEmpty();
  }

  if (shouldCancel?.()) {
    throw new ChunkMesh3DCancelledError();
  }

  // (d) Build compact padded 18 x (sizeY + 2) x 18 block + opaque + light grids
  const sizeY = maxOccY - minOccY + 1;
  const padY = sizeY + 2;
  const padMinY = minOccY - 1;
  const padMaxY = maxOccY + 1;
  const padVol = padY * PAD_LAYER;

  const blockGrid = new Uint16Array(padVol);
  const opaqueGrid = new Uint8Array(padVol);
  const blockLightGrid = new Uint8Array(padVol);
  const skyLightGrid = new Uint8Array(padVol);

  // Track highest opaque Y per column for fast skylight fallback (omitted SkyLight or isLightOn===false)
  const centerColMaxOpaqueY = new Int16Array(256).fill(-32768);

  // Populate target chunk blocks inside px=1..16, pz=1..16, py=1..sizeY (note padMinY/padMaxY have no blocks in center!)
  for (let si = 0; si < unpackedTargetSections.length; si++) {
    const us = unpackedTargetSections[si]!;
    const secMinY = us.sy * 16;
    const loY = Math.max(padMinY, secMinY);
    const hiY = Math.min(padMaxY, secMinY + 15);
    if (loY > hiY) continue;

    if (us.singleLocalIdx > 0) {
      const idx = us.singleLocalIdx;
      const isOp = localPalette[idx]!.isFullCubeOpaque ? 1 : 0;
      for (let wy = loY; wy <= hiY; wy++) {
        const pyOff = (wy - padMinY) * PAD_LAYER;
        for (let lz = 0; lz < 16; lz++) {
          const rowOff = pyOff + (lz + 1) * PAD_X + 1;
          const colRow = lz << 4;
          for (let lx = 0; lx < 16; lx++) {
            blockGrid[rowOff + lx] = idx;
            if (isOp) {
              opaqueGrid[rowOff + lx] = 1;
              if (wy > centerColMaxOpaqueY[colRow + lx]!) centerColMaxOpaqueY[colRow + lx] = wy;
            }
          }
        }
      }
      continue;
    }

    const indices = us.blockIndices!;
    const localMap = us.localMap!;
    for (let wy = loY; wy <= hiY; wy++) {
      const ly = wy - secMinY;
      const srcBase = ly << 8;
      const pyOff = (wy - padMinY) * PAD_LAYER;
      for (let lz = 0; lz < 16; lz++) {
        const srcRow = srcBase + (lz << 4);
        const dstRow = pyOff + (lz + 1) * PAD_X + 1;
        const colRow = lz << 4;
        for (let lx = 0; lx < 16; lx++) {
          const localIdx = localMap[indices[srcRow + lx]!]!;
          if (localIdx === 0) continue;
          blockGrid[dstRow + lx] = localIdx;
          if (localPalette[localIdx]!.isFullCubeOpaque) {
            opaqueGrid[dstRow + lx] = 1;
            if (wy > centerColMaxOpaqueY[colRow + lx]!) centerColMaxOpaqueY[colRow + lx] = wy;
          }
        }
      }
    }
  }

  // Helper to populate a 1-voxel-thick cardinal neighbor face strip (ONLY 256 samples/section via sampleSinglePackedU32!)
  const populateNeighborStrip = (
    chunk: FastParsedChunkNbt | null,
    axis: "west" | "east" | "north" | "south",
  ): void => {
    const fixedPx = axis === "west" ? 0 : axis === "east" ? 17 : -1;
    const fixedPz = axis === "north" ? 0 : axis === "south" ? 17 : -1;
    const fixedLx = axis === "west" ? 15 : axis === "east" ? 0 : -1;
    const fixedLz = axis === "north" ? 15 : axis === "south" ? 0 : -1;

    if (!chunk) {
      // Unloaded neighbor chunk: open sky light, zero block light
      const openSky = dimensionHasSkyLight ? 15 : 0;
      if (openSky > 0) {
        for (let py = 0; py < padY; py++) {
          const pyOff = py * PAD_LAYER;
          for (let s = 0; s < 16; s++) {
            const px = fixedPx >= 0 ? fixedPx : s + 1;
            const pz = fixedPz >= 0 ? fixedPz : s + 1;
            skyLightGrid[pyOff + pz * PAD_X + px] = openSky;
          }
        }
      }
      return;
    }

    const secByY = new Map<number, FastParsedChunkSection>();
    const stripMaxOpaqueY = new Int16Array(16).fill(-32768);
    let needsColumnFallback = !chunk.isLightOn;

    for (let i = 0; i < chunk.sections.length; i++) {
      const sec = chunk.sections[i]!;
      secByY.set(sec.sy, sec);
      if (dimensionHasSkyLight && !sec.skyLight) needsColumnFallback = true;
    }
    if (!needsColumnFallback && dimensionHasSkyLight) {
      const loSy = floorDiv(Math.max(dimMinY, padMinY), 16);
      const hiSy = floorDiv(Math.min(dimMaxY, padMaxY), 16);
      for (let sy = loSy; sy <= hiSy; sy++) {
        if (!secByY.get(sy)?.skyLight) {
          needsColumnFallback = true;
          break;
        }
      }
    }

    // Check if any section in [padMinY..dimMaxY] overlaps the strip
    for (let i = 0; i < chunk.sections.length; i++) {
      const sec = chunk.sections[i]!;
      const secMinY = sec.sy * 16;
      const secMaxY = secMinY + 15;
      if (secMaxY < padMinY || secMinY > dimMaxY) continue;
      if (!needsColumnFallback && secMinY > padMaxY) continue;
      if (sec.hasCorruptBlockStates || !sec.blockPalette || sec.blockPalette.length === 0) continue;

      const pal = sec.blockPalette;
      if (pal.length === 1) {
        const mapped0 = internFastEntry(pal[0]!);
        if (mapped0 === 0) continue;
        const isOp = localPalette[mapped0]!.isFullCubeOpaque ? 1 : 0;
        const hiY = Math.min(dimMaxY, secMaxY);
        if (isOp) {
          for (let s = 0; s < 16; s++) {
            if (hiY > stripMaxOpaqueY[s]!) stripMaxOpaqueY[s] = hiY;
          }
        }
        const loFillY = Math.max(padMinY, secMinY);
        const hiFillY = Math.min(padMaxY, secMaxY);
        for (let wy = loFillY; wy <= hiFillY; wy++) {
          const pyOff = (wy - padMinY) * PAD_LAYER;
          for (let s = 0; s < 16; s++) {
            const px = fixedPx >= 0 ? fixedPx : s + 1;
            const pz = fixedPz >= 0 ? fixedPz : s + 1;
            const dst = pyOff + pz * PAD_X + px;
            blockGrid[dst] = mapped0;
            if (isOp) opaqueGrid[dst] = 1;
          }
        }
        continue;
      }

      if (!sec.blockDataU32) continue;
      const localMap = new Uint16Array(pal.length);
      let anyNonAir = false;
      for (let p = 0; p < pal.length; p++) {
        const m = internFastEntry(pal[p]!);
        localMap[p] = m;
        if (m !== 0) anyNonAir = true;
      }
      if (!anyNonAir) continue;

      const bitsPerEntry = Math.max(4, Math.ceil(Math.log2(pal.length)));
      const entriesPerLong = Math.floor(64 / bitsPerEntry);
      const mask = (1 << bitsPerEntry) - 1;
      const loScanY = Math.max(padMinY, secMinY);
      const hiScanY = Math.min(needsColumnFallback ? dimMaxY : padMaxY, secMaxY);

      for (let wy = loScanY; wy <= hiScanY; wy++) {
        const ly = wy - secMinY;
        const inPad = wy >= padMinY && wy <= padMaxY;
        const pyOff = inPad ? (wy - padMinY) * PAD_LAYER : 0;
        for (let s = 0; s < 16; s++) {
          const lx = fixedLx >= 0 ? fixedLx : s;
          const lz = fixedLz >= 0 ? fixedLz : s;
          const secIdx = (ly << 8) | (lz << 4) | lx;
          let pIdx: number;
          try {
            pIdx = sampleSinglePackedU32(
              sec.blockDataU32,
              sec.blockDataLongCount,
              bitsPerEntry,
              entriesPerLong,
              mask,
              pal.length,
              secIdx,
            );
          } catch {
            continue;
          }
          const localIdx = localMap[pIdx]!;
          if (localIdx === 0) continue;
          const isOp = localPalette[localIdx]!.isFullCubeOpaque;
          if (isOp && wy > stripMaxOpaqueY[s]!) stripMaxOpaqueY[s] = wy;
          if (inPad) {
            const px = fixedPx >= 0 ? fixedPx : s + 1;
            const pz = fixedPz >= 0 ? fixedPz : s + 1;
            const dst = pyOff + pz * PAD_X + px;
            blockGrid[dst] = localIdx;
            if (isOp) opaqueGrid[dst] = 1;
          }
        }
      }
    }

    // Fill neighbor strip native BlockLight & SkyLight (or fast column fallback)
    for (let py = 0; py < padY; py++) {
      const wy = padMinY + py;
      const pyOff = py * PAD_LAYER;
      if (wy > dimMaxY) {
        const openSky = dimensionHasSkyLight ? 15 : 0;
        for (let s = 0; s < 16; s++) {
          const px = fixedPx >= 0 ? fixedPx : s + 1;
          const pz = fixedPz >= 0 ? fixedPz : s + 1;
          skyLightGrid[pyOff + pz * PAD_X + px] = openSky;
        }
        continue;
      }
      if (wy < dimMinY) continue;
      const sy = floorDiv(wy, 16);
      const ly = wy - sy * 16;
      const sec = secByY.get(sy);
      const blArr = chunk.isLightOn && sec ? sec.blockLight : null;
      const slArr = chunk.isLightOn && dimensionHasSkyLight && sec ? sec.skyLight : null;

      for (let s = 0; s < 16; s++) {
        const lx = fixedLx >= 0 ? fixedLx : s;
        const lz = fixedLz >= 0 ? fixedLz : s;
        const px = fixedPx >= 0 ? fixedPx : s + 1;
        const pz = fixedPz >= 0 ? fixedPz : s + 1;
        const dst = pyOff + pz * PAD_X + px;
        if (blArr) {
          blockLightGrid[dst] = readNibble(blArr, lx, ly, lz);
        } else if (!chunk.isLightOn) {
          blockLightGrid[dst] = localPalette[blockGrid[dst]!]!.lightEmission;
        }
        if (!dimensionHasSkyLight) {
          skyLightGrid[dst] = 0;
        } else if (slArr) {
          skyLightGrid[dst] = readNibble(slArr, lx, ly, lz);
        } else {
          skyLightGrid[dst] = wy > stripMaxOpaqueY[s]! ? 15 : 0;
        }
      }
    }
  };

  populateNeighborStrip(westChunk, "west");
  populateNeighborStrip(eastChunk, "east");
  populateNeighborStrip(northChunk, "north");
  populateNeighborStrip(southChunk, "south");

  // (e) Fill center chunk native BlockLight & SkyLight (or fast column skylight fallback)
  const centerIsLightOn = Boolean(centerChunk && centerChunk.isLightOn);
  for (let py = 0; py < padY; py++) {
    const wy = padMinY + py;
    const pyOff = py * PAD_LAYER;
    if (wy > dimMaxY) {
      const openSky = dimensionHasSkyLight ? 15 : 0;
      if (openSky > 0) {
        for (let lz = 0; lz < 16; lz++) {
          const row = pyOff + (lz + 1) * PAD_X + 1;
          for (let lx = 0; lx < 16; lx++) skyLightGrid[row + lx] = openSky;
        }
      }
      continue;
    }
    if (wy < dimMinY) continue;
    const sy = floorDiv(wy, 16);
    const ly = wy - sy * 16;
    const sec = centerSectionByY.get(sy);
    const blArr = centerIsLightOn && sec ? sec.blockLight : null;
    const slArr = centerIsLightOn && dimensionHasSkyLight && sec ? sec.skyLight : null;

    for (let lz = 0; lz < 16; lz++) {
      const row = pyOff + (lz + 1) * PAD_X + 1;
      const colRow = lz << 4;
      for (let lx = 0; lx < 16; lx++) {
        const dst = row + lx;
        if (blArr) {
          blockLightGrid[dst] = readNibble(blArr, lx, ly, lz);
        } else if (!centerIsLightOn) {
          blockLightGrid[dst] = localPalette[blockGrid[dst]!]!.lightEmission;
        }
        if (!dimensionHasSkyLight) {
          skyLightGrid[dst] = 0;
        } else if (slArr) {
          skyLightGrid[dst] = readNibble(slArr, lx, ly, lz);
        } else {
          skyLightGrid[dst] = wy > centerColMaxOpaqueY[colRow + lx]! ? 15 : 0;
        }
      }
    }
  }

  // Apply uncommitted deltas onto padded grids + light updates for delta-touched columns
  if (haloDeltas.length > 0) {
    const touchedColumns = new Set<number>();
    for (let i = 0; i < haloDeltas.length; i++) {
      const d = haloDeltas[i]!;
      if (d.wy < padMinY || d.wy > padMaxY) continue;
      const py = d.wy - padMinY;
      const pIdx = py * PAD_LAYER + d.pz * PAD_X + d.px;
      blockGrid[pIdx] = d.localIdx;
      const info = localPalette[d.localIdx]!;
      opaqueGrid[pIdx] = info.isFullCubeOpaque ? 1 : 0;
      touchedColumns.add(d.pz * PAD_X + d.px);
      if (info.lightEmission > 0) {
        if (info.lightEmission > blockLightGrid[pIdx]!) {
          blockLightGrid[pIdx] = info.lightEmission;
        }
        const spill = info.lightEmission - 1;
        if (spill > 0) {
          if (d.px > 0 && !opaqueGrid[pIdx - 1] && spill > blockLightGrid[pIdx - 1]!) blockLightGrid[pIdx - 1] = spill;
          if (d.px < 17 && !opaqueGrid[pIdx + 1] && spill > blockLightGrid[pIdx + 1]!) blockLightGrid[pIdx + 1] = spill;
          if (d.pz > 0 && !opaqueGrid[pIdx - PAD_X] && spill > blockLightGrid[pIdx - PAD_X]!) blockLightGrid[pIdx - PAD_X] = spill;
          if (d.pz < 17 && !opaqueGrid[pIdx + PAD_X] && spill > blockLightGrid[pIdx + PAD_X]!) blockLightGrid[pIdx + PAD_X] = spill;
          if (py > 0 && !opaqueGrid[pIdx - PAD_LAYER] && spill > blockLightGrid[pIdx - PAD_LAYER]!) blockLightGrid[pIdx - PAD_LAYER] = spill;
          if (py + 1 < padY && !opaqueGrid[pIdx + PAD_LAYER] && spill > blockLightGrid[pIdx + PAD_LAYER]!) blockLightGrid[pIdx + PAD_LAYER] = spill;
        }
      }
    }
    // Re-evaluate top-down skylight on delta-touched columns without clobbering window-propagated skylight
    if (dimensionHasSkyLight) {
      for (const colKey of touchedColumns) {
        let sky = skyLightGrid[(padY - 1) * PAD_LAYER + colKey]!;
        for (let py = padY - 1; py >= 0; py--) {
          const pIdx = py * PAD_LAYER + colKey;
          if (opaqueGrid[pIdx] === 1) {
            sky = 0;
            skyLightGrid[pIdx] = 0;
          } else {
            const lb = localPalette[blockGrid[pIdx]!]!.lightBlock;
            if (lb >= 15) sky = 0;
            else if (lb > 0 && sky > 0) sky = sky > lb ? sky - lb : 0;
            if (sky > skyLightGrid[pIdx]!) {
              skyLightGrid[pIdx] = sky;
            }
          }
        }
      }
    }
  }

  // Smoothly extrapolate the 4 outer corner columns (0,0), (17,0), (0,17), (17,17) from adjacent cardinal strips
  for (let py = 0; py < padY; py++) {
    const base = py * PAD_LAYER;
    // (0, 0) from (1, 0) and (0, 1)
    blockLightGrid[base + 0] = Math.max(blockLightGrid[base + 1]!, blockLightGrid[base + PAD_X]!);
    skyLightGrid[base + 0] = Math.max(skyLightGrid[base + 1]!, skyLightGrid[base + PAD_X]!);
    // (17, 0) from (16, 0) and (17, 1)
    blockLightGrid[base + 17] = Math.max(blockLightGrid[base + 16]!, blockLightGrid[base + PAD_X + 17]!);
    skyLightGrid[base + 17] = Math.max(skyLightGrid[base + 16]!, skyLightGrid[base + PAD_X + 17]!);
    // (0, 17) from (1, 17) and (0, 16)
    const row17 = base + 17 * PAD_X;
    const row16 = base + 16 * PAD_X;
    blockLightGrid[row17] = Math.max(blockLightGrid[row17 + 1]!, blockLightGrid[row16]!);
    skyLightGrid[row17] = Math.max(skyLightGrid[row17 + 1]!, skyLightGrid[row16]!);
    // (17, 17) from (16, 17) and (17, 16)
    blockLightGrid[row17 + 17] = Math.max(blockLightGrid[row17 + 16]!, blockLightGrid[row16 + 17]!);
    skyLightGrid[row17 + 17] = Math.max(skyLightGrid[row17 + 16]!, skyLightGrid[row16 + 17]!);
  }

  // Lazy per-section biome table cache for target chunk
  const sectionBiomeCache = new Map<number, { readonly single: BiomeRgbTints; readonly cells: BiomeRgbTints[] | null }>();
  const sampleTargetBiome = (lx: number, wy: number, lz: number): BiomeRgbTints => {
    const sy = floorDiv(wy, 16);
    let entry = sectionBiomeCache.get(sy);
    if (!entry) {
      entry = buildSectionBiomeTable(centerSectionByY.get(sy), cache);
      sectionBiomeCache.set(sy, entry);
    }
    if (!entry.cells) return entry.single;
    const ly = wy - sy * 16;
    const cellIdx = ((ly >> 2) << 4) | ((lz >> 2) << 2) | (lx >> 2);
    return entry.cells[cellIdx] ?? entry.single;
  };

  // (f) Emit opaque + transparent chunk-local [0..16, 0..sizeY, 0..16] meshes + 1-bit occBits
  const occBits = new Uint8Array((16 * sizeY * 16 + 7) >>> 3);
  let occOccupiedCount = 0;

  const opaqueAcc = new MeshAccumulator(Math.min(4096, Math.max(256, sizeY * 12)));
  const transWaterAcc = new MeshAccumulator(192);
  const transGlassAcc = new MeshAccumulator(192);

  const atlas = cache.atlasProvider;
  const whiteUv = cache.whiteUv;

  // Helper: zero-bounds-check fluid helpers over the padded 18 x padY x 18 grid
  const sameFluidAtIdx = (nIdx: number, isWaterFamily: boolean, blockId: string): boolean => {
    const p = blockGrid[nIdx]!;
    if (p === 0) return false;
    const nInfo = localPalette[p]!;
    if (isWaterFamily) {
      return nInfo.isWaterFamily || nInfo.isWaterlogged;
    }
    return nInfo.blockId === blockId;
  };

  const fluidOwnHeightAtIdx = (nIdx: number, isWaterFamily: boolean, blockId: string): number => {
    const p = blockGrid[nIdx]!;
    if (p === 0) return -1;
    const nInfo = localPalette[p]!;
    if (isWaterFamily) {
      if (nInfo.blockId === "minecraft:bubble_column" || nInfo.isWaterlogged) return 8 / 9;
      if (nInfo.blockId !== "minecraft:water") return -1;
    } else if (nInfo.blockId !== blockId) {
      return -1;
    }
    if (nInfo.fluidLevel >= 8) return 1.0;
    return (8 - nInfo.fluidLevel) / 9;
  };

  const fluidCornerHeight = (
    cpx: number,
    py: number,
    cpz: number,
    isWaterFamily: boolean,
    blockId: string,
    fallbackH: number,
  ): number => {
    let sum = 0;
    let weight = 0;
    const yBase = py * PAD_LAYER;
    const yAbove = yBase + PAD_LAYER;
    for (let dz = -1; dz <= 0; dz++) {
      const zRow = (cpz + dz) * PAD_X;
      for (let dx = -1; dx <= 0; dx++) {
        const qx = cpx + dx;
        if (sameFluidAtIdx(yAbove + zRow + qx, isWaterFamily, blockId)) return 1.0;
        const idx = yBase + zRow + qx;
        const fh = fluidOwnHeightAtIdx(idx, isWaterFamily, blockId);
        if (fh >= 0) {
          if (fh >= 0.8) {
            sum += fh * 10;
            weight += 10;
          } else {
            sum += fh;
            weight += 1;
          }
        } else if (opaqueGrid[idx] === 0) {
          weight += 1;
        }
      }
    }
    return weight > 0 ? Math.max(0.05, Math.min(1.0, sum / weight)) : fallbackH;
  };

  const sampleCellLight = (pIdx: number, selfEmit: number): readonly [number, number] => {
    const bl = Math.max(blockLightGrid[pIdx]!, selfEmit);
    let sl = skyLightGrid[pIdx]!;
    // Safeguard for solid proxy blocks (e.g., shulker box / mod block) whose interior .mca nibble is 0:
    if (bl === 0 && sl === 0 && opaqueGrid[pIdx + PAD_LAYER] === 0) {
      sl = skyLightGrid[pIdx + PAD_LAYER]!;
    }
    return [bl * 17, sl * 17];
  };

  // Zero-alloc, zero-bounds-check pre-baked quad template emitter over padded grids
  const emitBakedTemplatesChunk = (
    templates: readonly BakedQuadTemplate[],
    lx: number,
    ly: number,
    lz: number,
    pIdx: number,
    selfEmit: number,
    target: MeshAccumulator,
  ): void => {
    const cellBl = blockLightGrid[pIdx]!;
    const selfBl = selfEmit > cellBl ? selfEmit : cellBl;
    const selfSl = skyLightGrid[pIdx]!;

    for (let qi = 0; qi < templates.length; qi++) {
      const t = templates[qi]!;
      const fnIdx = pIdx + t.pny * PAD_LAYER + t.pnz * PAD_X + t.pnx;
      const fnBl = blockLightGrid[fnIdx]!;
      const fnSl = skyLightGrid[fnIdx]!;
      const baseBl = selfBl > fnBl ? selfBl : fnBl;
      const baseSl = selfSl > fnSl ? selfSl : fnSl;

      // Vertex 0
      let i1 = pIdx + t.s1y0 * PAD_LAYER + t.s1z0 * PAD_X + t.s1x0;
      let i2 = pIdx + t.s2y0 * PAD_LAYER + t.s2z0 * PAD_X + t.s2x0;
      let ic = pIdx + t.cy0 * PAD_LAYER + t.cz0 * PAD_X + t.cx0;
      let s1 = opaqueGrid[i1]!;
      let s2 = opaqueGrid[i2]!;
      let c = opaqueGrid[ic]!;
      const ao0 = AO_LEVEL_TABLE[(s1 & s2) ? 0 : 3 - (s1 + s2 + c)]!;
      let sumBl = baseBl, sumSl = baseSl, cnt = 1;
      if (!s1) { sumBl += blockLightGrid[i1]!; sumSl += skyLightGrid[i1]!; cnt++; }
      if (!s2) { sumBl += blockLightGrid[i2]!; sumSl += skyLightGrid[i2]!; cnt++; }
      if (!(s1 & s2) && !c) { sumBl += blockLightGrid[ic]!; sumSl += skyLightGrid[ic]!; cnt++; }
      let avgBl = sumBl / cnt;
      let fBl = selfBl > avgBl ? selfBl : avgBl;
      const bl0 = Math.max(0, Math.min(255, Math.round(fBl * 17)));
      const sl0 = Math.max(0, Math.min(255, Math.round((sumSl / cnt) * 17)));

      // Vertex 1
      i1 = pIdx + t.s1y1 * PAD_LAYER + t.s1z1 * PAD_X + t.s1x1;
      i2 = pIdx + t.s2y1 * PAD_LAYER + t.s2z1 * PAD_X + t.s2x1;
      ic = pIdx + t.cy1 * PAD_LAYER + t.cz1 * PAD_X + t.cx1;
      s1 = opaqueGrid[i1]!;
      s2 = opaqueGrid[i2]!;
      c = opaqueGrid[ic]!;
      const ao1 = AO_LEVEL_TABLE[(s1 & s2) ? 0 : 3 - (s1 + s2 + c)]!;
      sumBl = baseBl; sumSl = baseSl; cnt = 1;
      if (!s1) { sumBl += blockLightGrid[i1]!; sumSl += skyLightGrid[i1]!; cnt++; }
      if (!s2) { sumBl += blockLightGrid[i2]!; sumSl += skyLightGrid[i2]!; cnt++; }
      if (!(s1 & s2) && !c) { sumBl += blockLightGrid[ic]!; sumSl += skyLightGrid[ic]!; cnt++; }
      avgBl = sumBl / cnt;
      fBl = selfBl > avgBl ? selfBl : avgBl;
      const bl1 = Math.max(0, Math.min(255, Math.round(fBl * 17)));
      const sl1 = Math.max(0, Math.min(255, Math.round((sumSl / cnt) * 17)));

      // Vertex 2
      i1 = pIdx + t.s1y2 * PAD_LAYER + t.s1z2 * PAD_X + t.s1x2;
      i2 = pIdx + t.s2y2 * PAD_LAYER + t.s2z2 * PAD_X + t.s2x2;
      ic = pIdx + t.cy2 * PAD_LAYER + t.cz2 * PAD_X + t.cx2;
      s1 = opaqueGrid[i1]!;
      s2 = opaqueGrid[i2]!;
      c = opaqueGrid[ic]!;
      const ao2 = AO_LEVEL_TABLE[(s1 & s2) ? 0 : 3 - (s1 + s2 + c)]!;
      sumBl = baseBl; sumSl = baseSl; cnt = 1;
      if (!s1) { sumBl += blockLightGrid[i1]!; sumSl += skyLightGrid[i1]!; cnt++; }
      if (!s2) { sumBl += blockLightGrid[i2]!; sumSl += skyLightGrid[i2]!; cnt++; }
      if (!(s1 & s2) && !c) { sumBl += blockLightGrid[ic]!; sumSl += skyLightGrid[ic]!; cnt++; }
      avgBl = sumBl / cnt;
      fBl = selfBl > avgBl ? selfBl : avgBl;
      const bl2 = Math.max(0, Math.min(255, Math.round(fBl * 17)));
      const sl2 = Math.max(0, Math.min(255, Math.round((sumSl / cnt) * 17)));

      // Vertex 3
      i1 = pIdx + t.s1y3 * PAD_LAYER + t.s1z3 * PAD_X + t.s1x3;
      i2 = pIdx + t.s2y3 * PAD_LAYER + t.s2z3 * PAD_X + t.s2x3;
      ic = pIdx + t.cy3 * PAD_LAYER + t.cz3 * PAD_X + t.cx3;
      s1 = opaqueGrid[i1]!;
      s2 = opaqueGrid[i2]!;
      c = opaqueGrid[ic]!;
      const ao3 = AO_LEVEL_TABLE[(s1 & s2) ? 0 : 3 - (s1 + s2 + c)]!;
      sumBl = baseBl; sumSl = baseSl; cnt = 1;
      if (!s1) { sumBl += blockLightGrid[i1]!; sumSl += skyLightGrid[i1]!; cnt++; }
      if (!s2) { sumBl += blockLightGrid[i2]!; sumSl += skyLightGrid[i2]!; cnt++; }
      if (!(s1 & s2) && !c) { sumBl += blockLightGrid[ic]!; sumSl += skyLightGrid[ic]!; cnt++; }
      avgBl = sumBl / cnt;
      fBl = selfBl > avgBl ? selfBl : avgBl;
      const bl3 = Math.max(0, Math.min(255, Math.round(fBl * 17)));
      const sl3 = Math.max(0, Math.min(255, Math.round((sumSl / cnt) * 17)));

      const lScore0 = ao0 + bl0 * 0.0005 + sl0 * 0.0003;
      const lScore1 = ao1 + bl1 * 0.0005 + sl1 * 0.0003;
      const lScore2 = ao2 + bl2 * 0.0005 + sl2 * 0.0003;
      const lScore3 = ao3 + bl3 * 0.0005 + sl3 * 0.0003;
      const flip = lScore0 + lScore2 < lScore1 + lScore3;

      target.pushQuadFast(
        lx + t.x0, ly + t.y0, lz + t.z0,
        lx + t.x1, ly + t.y1, lz + t.z1,
        lx + t.x2, ly + t.y2, lz + t.z2,
        lx + t.x3, ly + t.y3, lz + t.z3,
        t.nx, t.ny, t.nz,
        t.u0, t.v0, t.u1, t.v1, t.u2, t.v2, t.u3, t.v3,
        t.r0 * ao0, t.g0 * ao0, t.b0 * ao0, t.a0,
        t.r1 * ao1, t.g1 * ao1, t.b1 * ao1, t.a1,
        t.r2 * ao2, t.g2 * ao2, t.b2 * ao2, t.a2,
        t.r3 * ao3, t.g3 * ao3, t.b3 * ao3, t.a3,
        bl0, sl0, bl1, sl1, bl2, sl2, bl3, sl3,
        flip,
      );
    }
  };

  // Emit fallback cube with per-face neighbor lighting (used when vanilla blockstate JSON is absent)
  const emitLitFallbackBox = (
    target: MeshAccumulator,
    lx: number,
    ly: number,
    lz: number,
    pIdx: number,
    selfEmit: number,
    color: readonly [number, number, number, number],
    cUp: boolean,
    cDown: boolean,
    cNorth: boolean,
    cSouth: boolean,
    cWest: boolean,
    cEast: boolean,
  ): void => {
    const faceLight = (nIdx: number): readonly [number, number] => {
      const bl = Math.max(selfEmit, blockLightGrid[nIdx]!);
      const sl = skyLightGrid[nIdx]!;
      return [bl * 17, sl * 17];
    };
    if (!cUp) target.pushBox(lx, ly, lz, lx + 1, ly + 1, lz + 1, whiteUv, color, faceLight(pIdx + PAD_LAYER), 1);
    if (!cDown) target.pushBox(lx, ly, lz, lx + 1, ly + 1, lz + 1, whiteUv, color, faceLight(pIdx - PAD_LAYER), 2);
    if (!cSouth) target.pushBox(lx, ly, lz, lx + 1, ly + 1, lz + 1, whiteUv, color, faceLight(pIdx + PAD_X), 4);
    if (!cNorth) target.pushBox(lx, ly, lz, lx + 1, ly + 1, lz + 1, whiteUv, color, faceLight(pIdx - PAD_X), 8);
    if (!cEast) target.pushBox(lx, ly, lz, lx + 1, ly + 1, lz + 1, whiteUv, color, faceLight(pIdx + 1), 16);
    if (!cWest) target.pushBox(lx, ly, lz, lx + 1, ly + 1, lz + 1, whiteUv, color, faceLight(pIdx - 1), 32);
  };

  const uvUnitQuad: readonly [
    readonly [number, number],
    readonly [number, number],
    readonly [number, number],
    readonly [number, number],
  ] = [
    [whiteUv[0], whiteUv[3]],
    [whiteUv[2], whiteUv[3]],
    [whiteUv[2], whiteUv[1]],
    [whiteUv[0], whiteUv[1]],
  ];

  // Main chunk meshing loop over local [0..15] x [0..sizeY-1] x [0..15]
  for (let ly = 0; ly < sizeY; ly++) {
    const py = ly + 1;
    const wy = minOccY + ly;
    const pyOff = py * PAD_LAYER;
    const occYOff = ly << 8;
    for (let lz = 0; lz < 16; lz++) {
      const pz = lz + 1;
      const pyzOff = pyOff + pz * PAD_X;
      const occYZOff = occYOff | (lz << 4);
      for (let lx = 0; lx < 16; lx++) {
        const px = lx + 1;
        const pIdx = pyzOff + px;
        const palIdx = blockGrid[pIdx]!;
        if (palIdx === 0) continue;

        // Mark 1-bit occupancy in YZX layout (index = ly * 256 + lz * 16 + lx)
        const occIdx = occYZOff | lx;
        occBits[occIdx >>> 3] = occBits[occIdx >>> 3]! | (1 << (occIdx & 7));
        occOccupiedCount++;

        const pEntry = localPalette[palIdx]!;

        // Ultra-fast skip for completely hidden underground opaque full-cube blocks (~90% of chunk!)
        if (pEntry.isStandardOpaqueFast) {
          if (
            (opaqueGrid[pIdx + PAD_LAYER]! &
              opaqueGrid[pIdx - PAD_LAYER]! &
              opaqueGrid[pIdx - PAD_X]! &
              opaqueGrid[pIdx + PAD_X]! &
              opaqueGrid[pIdx - 1]! &
              opaqueGrid[pIdx + 1]!) === 1
          ) {
            continue;
          }
        }

        const blockId = pEntry.blockId;
        const target = pEntry.isSemi ? transGlassAcc : opaqueAcc;

        // Mod block placeholder (D-13)
        if (pEntry.isModBlock) {
          opaqueAcc.pushBox(lx, ly, lz, lx + 1, ly + 1, lz + 1, whiteUv, [0.69, 0.33, 0.88, 1.0], sampleCellLight(pIdx, pEntry.lightEmission));
          continue;
        }

        // Proxy #1: Real entity-textured Single & Double Chests
        if (pEntry.chestBase !== null) {
          const lp = sampleCellLight(pIdx, pEntry.lightEmission);
          const rawType = pEntry.spec.properties.type;
          const chestType: "single" | "left" | "right" =
            pEntry.chestBase !== "ender" && (rawType === "left" || rawType === "right") ? rawType : "single";
          const suffix = chestType === "left" ? "_left" : chestType === "right" ? "_right" : "";
          const exactKey = `minecraft:entity/chest/${pEntry.chestBase}${suffix}`;
          const singleKey = `minecraft:entity/chest/${pEntry.chestBase}`;
          if (mode === "textured" && (atlas.hasKey(exactKey) || atlas.hasKey(singleKey))) {
            const useKey = atlas.hasKey(exactKey) ? exactKey : singleKey;
            const effectiveType = useKey === exactKey ? chestType : "single";
            emitTexturedChest(opaqueAcc, lx, ly, lz, pEntry.spec.properties.facing, effectiveType, atlas.getUvByKey(useKey), lp);
          } else {
            const uv =
              mode === "semantic_clay"
                ? atlas.getUvByKey("__clay_functional__")
                : atlas.getUvByKey(blockId === "minecraft:ender_chest" ? "minecraft:block/obsidian" : "minecraft:block/oak_planks");
            const tint: readonly [number, number, number, number] =
              mode === "semantic_clay"
                ? [1, 1, 1, 1]
                : blockId === "minecraft:ender_chest"
                  ? [0.45, 0.35, 0.6, 1]
                  : [0.85, 0.68, 0.42, 1];
            opaqueAcc.pushBox(lx + 0.0625, ly, lz + 0.0625, lx + 0.9375, ly + 0.875, lz + 0.9375, uv, tint, lp);
            const f = resolveFacingOffsets(pEntry.spec.properties.facing as CardinalDir | undefined);
            opaqueAcc.pushBox(
              lx + 0.4375 + f.dx * 0.44, ly + 0.4375, lz + 0.4375 + f.dz * 0.44,
              lx + 0.5625 + f.dx * 0.48, ly + 0.6875, lz + 0.5625 + f.dz * 0.48,
              atlas.getUvByKey("minecraft:block/gold_block"), [1, 0.9, 0.4, 1], lp,
            );
          }
          continue;
        }

        // Proxy #2: Beds
        if (pEntry.isBed) {
          const isHead = pEntry.spec.properties.part === "head";
          const uv =
            mode === "semantic_clay"
              ? atlas.getUvByKey("__clay_functional__")
              : atlas.getUvByKey(isHead ? "minecraft:block/white_wool" : "minecraft:block/red_wool");
          const lp = sampleCellLight(pIdx, pEntry.lightEmission);
          opaqueAcc.pushBox(lx, ly + 0.1875, lz, lx + 1, ly + 0.5625, lz + 1, uv, [1, 1, 1, 1], lp);
          opaqueAcc.pushBox(lx + 0.05, ly, lz + 0.05, lx + 0.25, ly + 0.1875, lz + 0.25, atlas.getUvByKey("minecraft:block/oak_planks"), [0.8, 0.7, 0.55, 1], lp);
          opaqueAcc.pushBox(lx + 0.75, ly, lz + 0.75, lx + 0.95, ly + 0.1875, lz + 0.95, atlas.getUvByKey("minecraft:block/oak_planks"), [0.8, 0.7, 0.55, 1], lp);
          continue;
        }

        // Proxy #3: Signs & Wall Signs
        if (pEntry.isSign) {
          const isWall = blockId.includes("_wall_");
          const uv = mode === "semantic_clay" ? atlas.getUvByKey("__clay_functional__") : atlas.getUvByKey("minecraft:block/oak_planks");
          const lp = sampleCellLight(pIdx, pEntry.lightEmission);
          if (isWall) {
            const f = pEntry.spec.properties.facing;
            if (f === "north") opaqueAcc.pushBox(lx + 0.05, ly + 0.25, lz + 0.88, lx + 0.95, ly + 0.78, lz + 1.0, uv, [0.95, 0.88, 0.72, 1], lp);
            else if (f === "south") opaqueAcc.pushBox(lx + 0.05, ly + 0.25, lz, lx + 0.95, ly + 0.78, lz + 0.12, uv, [0.95, 0.88, 0.72, 1], lp);
            else if (f === "west") opaqueAcc.pushBox(lx + 0.88, ly + 0.25, lz + 0.05, lx + 1.0, ly + 0.78, lz + 0.95, uv, [0.95, 0.88, 0.72, 1], lp);
            else opaqueAcc.pushBox(lx, ly + 0.25, lz + 0.05, lx + 0.12, ly + 0.78, lz + 0.95, uv, [0.95, 0.88, 0.72, 1], lp);
          } else {
            opaqueAcc.pushBox(lx + 0.44, ly, lz + 0.44, lx + 0.56, ly + 0.55, lz + 0.56, uv, [0.85, 0.75, 0.6, 1], lp);
            opaqueAcc.pushBox(lx + 0.06, ly + 0.52, lz + 0.44, lx + 0.94, ly + 1.02, lz + 0.56, uv, [0.95, 0.88, 0.72, 1], lp);
          }
          continue;
        }

        // Proxy #3b: Banners & Wall Banners
        if (pEntry.isBanner) {
          const shortB = stripMcNs(blockId);
          const isWall = shortB.endsWith("_wall_banner");
          const colorKey = shortB.replace(/_wall_banner$/, "").replace(/_banner$/, "");
          const clothTint =
            mode === "semantic_clay"
              ? ([1, 1, 1, 1] as const)
              : (BANNER_RGB[colorKey] ?? ([0.85, 0.85, 0.85, 1] as const));
          const clothUv = mode === "semantic_clay" ? atlas.getUvByKey("__clay_functional__") : atlas.getUvByKey("minecraft:block/white_wool");
          const barUv = atlas.getUvByKey("minecraft:block/oak_planks");
          const lp = sampleCellLight(pIdx, pEntry.lightEmission);
          if (isWall) {
            const f = pEntry.spec.properties.facing;
            if (f === "north") {
              opaqueAcc.pushBox(lx + 0.08, ly + 0.74, lz + 0.86, lx + 0.92, ly + 0.84, lz + 0.98, barUv, [0.85, 0.72, 0.52, 1], lp);
              opaqueAcc.pushBox(lx + 0.10, ly - 0.65, lz + 0.89, lx + 0.90, ly + 0.76, lz + 0.95, clothUv, clothTint, lp);
            } else if (f === "south") {
              opaqueAcc.pushBox(lx + 0.08, ly + 0.74, lz + 0.02, lx + 0.92, ly + 0.84, lz + 0.14, barUv, [0.85, 0.72, 0.52, 1], lp);
              opaqueAcc.pushBox(lx + 0.10, ly - 0.65, lz + 0.05, lx + 0.90, ly + 0.76, lz + 0.11, clothUv, clothTint, lp);
            } else if (f === "west") {
              opaqueAcc.pushBox(lx + 0.86, ly + 0.74, lz + 0.08, lx + 0.98, ly + 0.84, lz + 0.92, barUv, [0.85, 0.72, 0.52, 1], lp);
              opaqueAcc.pushBox(lx + 0.89, ly - 0.65, lz + 0.10, lx + 0.95, ly + 0.76, lz + 0.90, clothUv, clothTint, lp);
            } else {
              opaqueAcc.pushBox(lx + 0.02, ly + 0.74, lz + 0.08, lx + 0.14, ly + 0.84, lz + 0.92, barUv, [0.85, 0.72, 0.52, 1], lp);
              opaqueAcc.pushBox(lx + 0.05, ly - 0.65, lz + 0.10, lx + 0.11, ly + 0.76, lz + 0.90, clothUv, clothTint, lp);
            }
          } else {
            opaqueAcc.pushBox(lx + 0.45, ly, lz + 0.45, lx + 0.55, ly + 1.85, lz + 0.55, barUv, [0.82, 0.70, 0.50, 1], lp);
            opaqueAcc.pushBox(lx + 0.10, ly + 0.35, lz + 0.42, lx + 0.90, ly + 1.80, lz + 0.50, clothUv, clothTint, lp);
          }
          continue;
        }

        // Proxy #4: Shulker Box
        if (pEntry.isShulkerBox) {
          emitLitFallbackBox(
            opaqueAcc,
            lx,
            ly,
            lz,
            pIdx,
            pEntry.lightEmission,
            [0.62, 0.42, 0.78, 1],
            opaqueGrid[pIdx + PAD_LAYER] === 1,
            opaqueGrid[pIdx - PAD_LAYER] === 1,
            opaqueGrid[pIdx - PAD_X] === 1,
            opaqueGrid[pIdx + PAD_X] === 1,
            opaqueGrid[pIdx - 1] === 1,
            opaqueGrid[pIdx + 1] === 1,
          );
          continue;
        }

        // Sloped fluids (water / bubble_column / lava)
        if (pEntry.isFluid) {
          const isWaterFamily = pEntry.isWaterFamily;
          const hasAboveSame = sameFluidAtIdx(pIdx + PAD_LAYER, isWaterFamily, blockId);
          const ownH = fluidOwnHeightAtIdx(pIdx, isWaterFamily, blockId);
          const hNW = hasAboveSame ? 1.0 : fluidCornerHeight(px, py, pz, isWaterFamily, blockId, ownH);
          const hNE = hasAboveSame ? 1.0 : fluidCornerHeight(px + 1, py, pz, isWaterFamily, blockId, ownH);
          const hSE = hasAboveSame ? 1.0 : fluidCornerHeight(px + 1, py, pz + 1, isWaterFamily, blockId, ownH);
          const hSW = hasAboveSame ? 1.0 : fluidCornerHeight(px, py, pz + 1, isWaterFamily, blockId, ownH);
          const maxCornerH = Math.max(hNW, hNE, hSE, hSW);

          const drawTop = !hasAboveSame && (maxCornerH < 0.999 || opaqueGrid[pIdx + PAD_LAYER] === 0);
          const drawBot = !sameFluidAtIdx(pIdx - PAD_LAYER, isWaterFamily, blockId) && opaqueGrid[pIdx - PAD_LAYER] === 0;
          const drawS = !sameFluidAtIdx(pIdx + PAD_X, isWaterFamily, blockId) && opaqueGrid[pIdx + PAD_X] === 0;
          const drawN = !sameFluidAtIdx(pIdx - PAD_X, isWaterFamily, blockId) && opaqueGrid[pIdx - PAD_X] === 0;
          const drawE = !sameFluidAtIdx(pIdx + 1, isWaterFamily, blockId) && opaqueGrid[pIdx + 1] === 0;
          const drawW = !sameFluidAtIdx(pIdx - 1, isWaterFamily, blockId) && opaqueGrid[pIdx - 1] === 0;

          if (drawTop || drawBot || drawS || drawN || drawE || drawW) {
            const acc = pEntry.isLava ? opaqueAcc : transWaterAcc;
            let baseCol: readonly [number, number, number, number];
            if (pEntry.isLava) {
              baseCol = [0.96, 0.44, 0.12, 1.0];
            } else if (mode === "semantic_clay") {
              baseCol = pEntry.clayColor;
            } else {
              const bTints = sampleTargetBiome(lx, wy, lz);
              baseCol = [bTints.water[0] / 255, bTints.water[1] / 255, bTints.water[2] / 255, 0.52];
            }
            const lp: readonly [number, number] = pEntry.isLava
              ? [255, 255]
              : sampleCellLight(pIdx, pEntry.lightEmission);
            const shadeCol = (s: number): readonly [number, number, number, number] => [
              baseCol[0] * s,
              baseCol[1] * s,
              baseCol[2] * s,
              baseCol[3],
            ];

            if (drawTop) {
              const p0: Vec3 = { x: lx, y: ly + hSW, z: lz + 1 };
              const p1: Vec3 = { x: lx + 1, y: ly + hSE, z: lz + 1 };
              const p2: Vec3 = { x: lx + 1, y: ly + hNE, z: lz };
              const p3: Vec3 = { x: lx, y: ly + hNW, z: lz };
              const e1x = p1.x - p0.x, e1y = p1.y - p0.y, e1z = p1.z - p0.z;
              const e2x = p3.x - p0.x, e2y = p3.y - p0.y, e2z = p3.z - p0.z;
              let nx = e1y * e2z - e1z * e2y;
              let ny = e1z * e2x - e1x * e2z;
              let nz = e1x * e2y - e1y * e2x;
              if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; }
              const nLen = Math.hypot(nx, ny, nz) || 1;
              const topN: Vec3 = { x: nx / nLen, y: ny / nLen, z: nz / nLen };
              const topC = shadeCol(0.92 + 0.08 * topN.y);
              const flipDiag = Math.abs(hNW - hSE) < Math.abs(hNE - hSW);
              acc.pushQuad([p0, p1, p2, p3], topN, uvUnitQuad, [topC, topC, topC, topC], flipDiag, lp);
            }
            if (drawBot) {
              const botC = shadeCol(0.58);
              acc.pushQuad(
                [{ x: lx, y: ly, z: lz }, { x: lx + 1, y: ly, z: lz }, { x: lx + 1, y: ly, z: lz + 1 }, { x: lx, y: ly, z: lz + 1 }],
                { x: 0, y: -1, z: 0 }, uvUnitQuad, [botC, botC, botC, botC], false, lp,
              );
            }
            if (drawS) {
              const c = shadeCol(0.86);
              acc.pushQuad(
                [{ x: lx, y: ly, z: lz + 1 }, { x: lx + 1, y: ly, z: lz + 1 }, { x: lx + 1, y: ly + hSE, z: lz + 1 }, { x: lx, y: ly + hSW, z: lz + 1 }],
                { x: 0, y: 0, z: 1 }, uvUnitQuad, [c, c, c, c], false, lp,
              );
            }
            if (drawN) {
              const c = shadeCol(0.86);
              acc.pushQuad(
                [{ x: lx + 1, y: ly, z: lz }, { x: lx, y: ly, z: lz }, { x: lx, y: ly + hNW, z: lz }, { x: lx + 1, y: ly + hNE, z: lz }],
                { x: 0, y: 0, z: -1 }, uvUnitQuad, [c, c, c, c], false, lp,
              );
            }
            if (drawE) {
              const c = shadeCol(0.76);
              acc.pushQuad(
                [{ x: lx + 1, y: ly, z: lz + 1 }, { x: lx + 1, y: ly, z: lz }, { x: lx + 1, y: ly + hNE, z: lz }, { x: lx + 1, y: ly + hSE, z: lz + 1 }],
                { x: 1, y: 0, z: 0 }, uvUnitQuad, [c, c, c, c], false, lp,
              );
            }
            if (drawW) {
              const c = shadeCol(0.76);
              acc.pushQuad(
                [{ x: lx, y: ly, z: lz }, { x: lx, y: ly, z: lz + 1 }, { x: lx, y: ly + hSW, z: lz + 1 }, { x: lx, y: ly + hNW, z: lz }],
                { x: -1, y: 0, z: 0 }, uvUnitQuad, [c, c, c, c], false, lp,
              );
            }
          }
          continue;
        }

        // Standard deepslate BlockDefinition + cached BakedQuadTemplate[]
        const selfCull = pEntry.isSemi || blockId === "minecraft:glass";
        const cUp =
          opaqueGrid[pIdx + PAD_LAYER] === 1 ||
          (selfCull && localPalette[blockGrid[pIdx + PAD_LAYER]!]!.blockId === blockId);
        const cDown =
          opaqueGrid[pIdx - PAD_LAYER] === 1 ||
          (selfCull && localPalette[blockGrid[pIdx - PAD_LAYER]!]!.blockId === blockId);
        const cNorth =
          opaqueGrid[pIdx - PAD_X] === 1 ||
          (selfCull && localPalette[blockGrid[pIdx - PAD_X]!]!.blockId === blockId);
        const cSouth =
          opaqueGrid[pIdx + PAD_X] === 1 ||
          (selfCull && localPalette[blockGrid[pIdx + PAD_X]!]!.blockId === blockId);
        const cWest =
          opaqueGrid[pIdx - 1] === 1 ||
          (selfCull && localPalette[blockGrid[pIdx - 1]!]!.blockId === blockId);
        const cEast =
          opaqueGrid[pIdx + 1] === 1 ||
          (selfCull && localPalette[blockGrid[pIdx + 1]!]!.blockId === blockId);
        const cullMask =
          (cUp ? 1 : 0) |
          (cDown ? 2 : 0) |
          (cNorth ? 4 : 0) |
          (cSouth ? 8 : 0) |
          (cWest ? 16 : 0) |
          (cEast ? 32 : 0);

        if (cullMask === 63) continue;

        if (pEntry.def) {
          const bTints =
            mode === "textured" && pEntry.biomeTintKind !== "none"
              ? sampleTargetBiome(lx, wy, lz)
              : cache.defaultBiomeTints;
          const baked = cache.getBakedTemplates(pEntry, cullMask, bTints);
          if (baked !== null) {
            emitBakedTemplatesChunk(baked, lx, ly, lz, pIdx, pEntry.lightEmission, target);
            continue;
          }
        }

        // Procedural shaded cube fallback when vanilla blockstate JSON is absent
        emitLitFallbackBox(
          target,
          lx,
          ly,
          lz,
          pIdx,
          pEntry.lightEmission,
          pEntry.clayColor,
          cUp,
          cDown,
          cNorth,
          cSouth,
          cWest,
          cEast,
        );
      }
    }
  }

  // (g) Merge water BEFORE glass/ice & encode into 4-byte-aligned RBM3 binary frame
  const opaqueBuf = opaqueAcc.toBuffers();
  const transparentBuf = mergePackedMeshes(transWaterAcc.toBuffers(), transGlassAcc.toBuffers());

  const binary = encodeBinaryChunkMesh({
    chunkX,
    chunkZ,
    minY: minOccY,
    maxY: maxOccY,
    sizeY,
    empty: false,
    atlasKey: atlasMeta.atlasKey,
    hasOverlayDelta,
    opaque: opaqueBuf,
    transparent: transparentBuf,
    occBits,
    occOccupiedCount,
  });

  return {
    binary,
    chunkX,
    chunkZ,
    minY: minOccY,
    maxY: maxOccY,
    sizeY,
    empty: false,
    opaqueQuads: opaqueBuf.quadCount,
    transparentQuads: transparentBuf.quadCount,
    occOccupiedCount,
    elapsedMs: Number((performance.now() - t0).toFixed(3)),
  };
}
