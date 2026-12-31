import type { Vec3 } from "@renoblock/contracts";
import type { McVersionSnapshot } from "@renoblock/io";

// --- 1. Material Family Classifier & Variant Mapper (D-16) ---

const WOOD_FAMILIES = [
  "oak", "spruce", "birch", "jungle", "acacia", "dark_oak",
  "mangrove", "cherry", "pale_oak", "bamboo", "crimson", "warped",
] as const;

const STONE_FAMILIES: ReadonlyArray<{ readonly name: string; readonly prefixes: readonly string[]; readonly baseBlock: string; readonly variantStem: string }> = [
  { name: "stone_bricks", prefixes: ["stone_brick", "mossy_stone_brick", "cracked_stone_brick", "chiseled_stone_brick"], baseBlock: "stone_bricks", variantStem: "stone_brick" },
  { name: "deepslate_tiles", prefixes: ["deepslate_tile", "cracked_deepslate_tile"], baseBlock: "deepslate_tiles", variantStem: "deepslate_tile" },
  { name: "deepslate_bricks", prefixes: ["deepslate_brick", "cracked_deepslate_brick"], baseBlock: "deepslate_bricks", variantStem: "deepslate_brick" },
  { name: "polished_deepslate", prefixes: ["polished_deepslate"], baseBlock: "polished_deepslate", variantStem: "polished_deepslate" },
  { name: "cobbled_deepslate", prefixes: ["cobbled_deepslate"], baseBlock: "cobbled_deepslate", variantStem: "cobbled_deepslate" },
  { name: "deepslate", prefixes: ["deepslate", "cobbled_deepslate", "polished_deepslate", "chiseled_deepslate"], baseBlock: "deepslate_bricks", variantStem: "deepslate_brick" },
  { name: "tuff_bricks", prefixes: ["tuff_brick", "chiseled_tuff_brick"], baseBlock: "tuff_bricks", variantStem: "tuff_brick" },
  { name: "polished_tuff", prefixes: ["polished_tuff"], baseBlock: "polished_tuff", variantStem: "polished_tuff" },
  { name: "tuff", prefixes: ["tuff", "polished_tuff", "chiseled_tuff"], baseBlock: "tuff_bricks", variantStem: "tuff_brick" },
  { name: "blackstone", prefixes: ["blackstone", "polished_blackstone", "gilded_blackstone"], baseBlock: "polished_blackstone_bricks", variantStem: "polished_blackstone_brick" },
  { name: "cobblestone", prefixes: ["cobblestone", "mossy_cobblestone"], baseBlock: "cobblestone", variantStem: "cobblestone" },
  { name: "stone", prefixes: ["stone", "smooth_stone"], baseBlock: "stone", variantStem: "stone" },
  { name: "bricks", prefixes: ["brick"], baseBlock: "bricks", variantStem: "brick" },
  { name: "mud_bricks", prefixes: ["mud_brick", "packed_mud"], baseBlock: "mud_bricks", variantStem: "mud_brick" },
  { name: "sandstone", prefixes: ["sandstone", "smooth_sandstone", "cut_sandstone", "chiseled_sandstone"], baseBlock: "sandstone", variantStem: "sandstone" },
  { name: "red_sandstone", prefixes: ["red_sandstone", "smooth_red_sandstone", "cut_red_sandstone", "chiseled_red_sandstone"], baseBlock: "red_sandstone", variantStem: "red_sandstone" },
  { name: "quartz", prefixes: ["quartz", "smooth_quartz", "chiseled_quartz"], baseBlock: "smooth_quartz", variantStem: "smooth_quartz" },
  { name: "prismarine", prefixes: ["prismarine", "dark_prismarine"], baseBlock: "prismarine_bricks", variantStem: "prismarine_brick" },
  { name: "nether_bricks", prefixes: ["nether_brick", "cracked_nether_brick", "chiseled_nether_brick", "red_nether_brick"], baseBlock: "nether_bricks", variantStem: "nether_brick" },
  { name: "end_stone", prefixes: ["end_stone"], baseBlock: "end_stone_bricks", variantStem: "end_stone_brick" },
  { name: "granite", prefixes: ["granite", "polished_granite"], baseBlock: "polished_granite", variantStem: "polished_granite" },
  { name: "diorite", prefixes: ["diorite", "polished_diorite"], baseBlock: "polished_diorite", variantStem: "polished_diorite" },
  { name: "andesite", prefixes: ["andesite", "polished_andesite"], baseBlock: "polished_andesite", variantStem: "polished_andesite" },
  { name: "oxidized_copper", prefixes: ["waxed_oxidized_", "oxidized_"], baseBlock: "waxed_oxidized_cut_copper", variantStem: "waxed_oxidized_cut_copper" },
  { name: "weathered_copper", prefixes: ["waxed_weathered_", "weathered_"], baseBlock: "waxed_weathered_cut_copper", variantStem: "waxed_weathered_cut_copper" },
  { name: "exposed_copper", prefixes: ["waxed_exposed_", "exposed_"], baseBlock: "waxed_exposed_cut_copper", variantStem: "waxed_exposed_cut_copper" },
  { name: "copper", prefixes: ["waxed_copper", "waxed_cut_copper", "copper_", "cut_copper"], baseBlock: "waxed_cut_copper", variantStem: "waxed_cut_copper" },
];

function stripNs(id: string): string {
  return id.startsWith("minecraft:") ? id.slice("minecraft:".length) : id;
}

export function isBlockInFamily(blockId: string, family: string): boolean {
  const s = stripNs(blockId);
  const fam = family.toLowerCase().trim();
  if (fam === "wood") {
    return WOOD_FAMILIES.some((w) => s === `${w}_planks` || s.startsWith(`${w}_`) || s.startsWith(`stripped_${w}_`));
  }
  if ((WOOD_FAMILIES as readonly string[]).includes(fam)) {
    return s === `${fam}_planks` || s.startsWith(`${fam}_`) || s.startsWith(`stripped_${fam}_`);
  }
  if (fam === "glass") return s === "glass" || s.endsWith("_stained_glass") || s === "glass_pane" || s.endsWith("_stained_glass_pane");
  if (fam === "concrete") return s.endsWith("_concrete");
  if (fam === "terracotta") return s === "terracotta" || s.endsWith("_terracotta");
  if (fam === "wool") return s.endsWith("_wool") || s.endsWith("_carpet");
  if (fam === "copper") return s.includes("copper") && !s.endsWith("_ore") && s !== "raw_copper_block";

  const stone = STONE_FAMILIES.find((st) => st.name === fam);
  if (stone) {
    return stone.prefixes.some((p) => s === p || s === `${p}s` || s.startsWith(`${p}_`));
  }
  return s === fam || s.startsWith(`${fam}_`) || s.endsWith(`_${fam}`);
}

export type PackOklabLookup = (blockId: string) => readonly [number, number, number] | null;

export interface MapBlockToFamilyOptions {
  /**
   * Explicit opt-in to allow downgrading non-cube architectural shapes (stairs, slabs, walls, fences, etc.)
   * into full cubes when `targetFamily` lacks that shape variant. Defaults to `false` (preserves shape!).
   */
  readonly allowShapeDowngrade?: boolean;
  /**
   * When `true` and `targetFamily` has no matching shape (with `allowShapeDowngrade !== true`),
   * return `null` instead of keeping `existingBlockId`.
   */
  readonly returnNullOnMissingShape?: boolean;
}

export interface MapBlockToFamilyDetailedResult {
  readonly matched: boolean;
  readonly blockId: string | null;
  readonly fallbackBlockId: string | null;
  readonly shapePreserved: boolean;
  readonly sourceShape: string;
  readonly downgraded: boolean;
  readonly reason?: string;
}

/**
 * Detailed variant-aware material family mapper with explicit shape-preservation metadata (Codex C8).
 * Never silently turns stairs/slabs/walls/fences/doors/trapdoors/panes into full cubes unless
 * `options.allowShapeDowngrade === true`.
 */
export function mapBlockToFamilyDetailed(
  existingBlockId: string,
  targetFamily: string,
  mcSnap: McVersionSnapshot,
  options: { readonly allowShapeDowngrade?: boolean } = {},
): MapBlockToFamilyDetailedResult {
  const s = stripNs(existingBlockId);
  const fam = targetFamily.toLowerCase().trim();
  const allowDowngrade = options.allowShapeDowngrade === true;
  const has = (shortId: string) => mcSnap.blocks[`minecraft:${shortId}`] !== undefined;
  const firstValid = (candidates: readonly string[]): string | null => {
    for (const c of candidates) {
      if (has(c)) return `minecraft:${c}`;
    }
    return null;
  };

  const isWood = (WOOD_FAMILIES as readonly string[]).includes(fam);
  const isNetherWood = fam === "crimson" || fam === "warped";
  const isBamboo = fam === "bamboo";
  const stone = STONE_FAMILIES.find((st) => st.name === fam);

  const fullCubeCandidates = (): string[] => {
    if (isWood) return [`${fam}_planks`];
    if (stone) return [stone.baseBlock];
    return [`${fam}_concrete`, `${fam}_terracotta`, `${fam}_bricks`, fam];
  };

  const resolveShaped = (
    sourceShape: string,
    sameShapeCandidates: readonly string[],
    downgradeCandidates: readonly string[] = fullCubeCandidates(),
  ): MapBlockToFamilyDetailedResult => {
    const exact = firstValid(sameShapeCandidates);
    if (exact) {
      return {
        matched: true,
        blockId: exact,
        fallbackBlockId: exact,
        shapePreserved: true,
        sourceShape,
        downgraded: false,
      };
    }
    if (allowDowngrade) {
      const downgraded = firstValid(downgradeCandidates);
      if (downgraded) {
        return {
          matched: true,
          blockId: downgraded,
          fallbackBlockId: downgraded,
          shapePreserved: false,
          sourceShape,
          downgraded: true,
          reason: `shape_downgraded_${sourceShape}_to_full_cube_in_${fam}`,
        };
      }
    }
    return {
      matched: false,
      blockId: null,
      fallbackBlockId: null,
      shapePreserved: true,
      sourceShape,
      downgraded: false,
      reason: `target_family_${fam}_lacks_matching_${sourceShape}_variant`,
    };
  };

  // Detect source shape suffix
  if (s.endsWith("_stairs")) {
    const sameShape = isWood
      ? [`${fam}_stairs`]
      : stone
        ? [`${stone.variantStem}_stairs`, `${stone.baseBlock}_stairs`]
        : [`${fam}_stairs`];
    return resolveShaped("stairs", sameShape);
  }
  if (s.endsWith("_slab")) {
    const sameShape = isWood
      ? [`${fam}_slab`]
      : stone
        ? [`${stone.variantStem}_slab`, `${stone.baseBlock}_slab`]
        : [`${fam}_slab`];
    return resolveShaped("slab", sameShape);
  }
  if (s.endsWith("_wall")) {
    const sameShape = stone
      ? [`${stone.variantStem}_wall`, `${stone.baseBlock}_wall`]
      : isWood
        ? [`${fam}_fence`]
        : [`${fam}_wall`];
    return resolveShaped("wall", sameShape);
  }
  if (s.endsWith("_fence_gate")) {
    const sameShape = isWood ? [`${fam}_fence_gate`] : [`${fam}_fence_gate`];
    return resolveShaped("fence_gate", sameShape, []);
  }
  if (s.endsWith("_fence")) {
    const sameShape = isWood
      ? [`${fam}_fence`]
      : stone
        ? [`${stone.variantStem}_wall`, `${stone.baseBlock}_wall`]
        : [`${fam}_fence`];
    return resolveShaped("fence", sameShape);
  }
  if (s.endsWith("_trapdoor")) {
    const sameShape = isWood
      ? [`${fam}_trapdoor`]
      : fam.includes("copper")
        ? [fam.replace("copper", "copper_trapdoor"), "waxed_copper_trapdoor"]
        : [`${fam}_trapdoor`];
    return resolveShaped("trapdoor", sameShape, []);
  }
  if (s.endsWith("_door")) {
    const sameShape = isWood
      ? [`${fam}_door`]
      : fam.includes("copper")
        ? [fam.replace("copper", "copper_door"), "waxed_copper_door"]
        : [`${fam}_door`];
    return resolveShaped("door", sameShape, []);
  }
  if (s.endsWith("_button")) {
    const sameShape = isWood ? [`${fam}_button`] : [`${fam}_button`];
    return resolveShaped("button", sameShape, []);
  }
  if (s.endsWith("_pressure_plate")) {
    const sameShape = isWood ? [`${fam}_pressure_plate`] : [`${fam}_pressure_plate`];
    return resolveShaped("pressure_plate", sameShape, []);
  }
  if (s.endsWith("_stained_glass_pane") || s === "glass_pane") {
    const sameShape =
      fam === "glass" || fam === "clear"
        ? ["glass_pane"]
        : [`${fam}_stained_glass_pane`, `${fam}_glass_pane`];
    return resolveShaped("glass_pane", sameShape, []);
  }
  if (s.endsWith("_stained_glass") || s === "glass") {
    const sameShape =
      fam === "glass" || fam === "clear"
        ? ["glass"]
        : [`${fam}_stained_glass`, `${fam}_glass`];
    return resolveShaped("glass", sameShape);
  }

  // Full-cube blocks (logs/stems/wood/planks/masonry/concrete/terracotta)
  let fullCands: string[];
  if (s.startsWith("stripped_") && (s.endsWith("_log") || s.endsWith("_stem") || s.endsWith("_block"))) {
    fullCands = isWood
      ? [isBamboo ? "stripped_bamboo_block" : isNetherWood ? `stripped_${fam}_stem` : `stripped_${fam}_log`, `${fam}_planks`]
      : fullCubeCandidates();
  } else if (s.startsWith("stripped_") && (s.endsWith("_wood") || s.endsWith("_hyphae"))) {
    fullCands = isWood
      ? [isBamboo ? "stripped_bamboo_block" : isNetherWood ? `stripped_${fam}_hyphae` : `stripped_${fam}_wood`, `${fam}_planks`]
      : fullCubeCandidates();
  } else if (s.endsWith("_log") || s.endsWith("_stem")) {
    fullCands = isWood
      ? [isBamboo ? "bamboo_block" : isNetherWood ? `${fam}_stem` : `${fam}_log`, `${fam}_planks`]
      : fullCubeCandidates();
  } else if (s.endsWith("_wood") || s.endsWith("_hyphae")) {
    fullCands = isWood
      ? [isBamboo ? "bamboo_block" : isNetherWood ? `${fam}_hyphae` : `${fam}_wood`, `${fam}_planks`]
      : fullCubeCandidates();
  } else {
    fullCands = fullCubeCandidates();
  }
  const hit = firstValid(fullCands);
  if (hit) {
    return {
      matched: true,
      blockId: hit,
      fallbackBlockId: hit,
      shapePreserved: true,
      sourceShape: "full_cube",
      downgraded: false,
    };
  }
  return {
    matched: false,
    blockId: null,
    fallbackBlockId: null,
    shapePreserved: true,
    sourceShape: "full_cube",
    downgraded: false,
    reason: `target_family_${fam}_has_no_valid_full_cube_variant`,
  };
}

/**
 * Maps an existing architectural block (planks/log/stairs/slab/fence/gate/door/trapdoor/wall/full)
 * into the matching variant of `targetFamily`, validated strictly against the MC whitelist.
 *
 * Refuses silent shape downgrade (e.g. `oak_stairs` -> `white_concrete` full cube) unless
 * `options.allowShapeDowngrade === true`: keeps original blockId by default (or returns `null`
 * when `options.returnNullOnMissingShape === true`).
 */
export function mapBlockToFamily(
  existingBlockId: string,
  targetFamily: string,
  mcSnap: McVersionSnapshot,
): string;
export function mapBlockToFamily(
  existingBlockId: string,
  targetFamily: string,
  mcSnap: McVersionSnapshot,
  options: { readonly allowShapeDowngrade?: boolean; readonly returnNullOnMissingShape: true },
): string | null;
export function mapBlockToFamily(
  existingBlockId: string,
  targetFamily: string,
  mcSnap: McVersionSnapshot,
  options: { readonly allowShapeDowngrade?: boolean; readonly returnNullOnMissingShape?: false },
): string;
export function mapBlockToFamily(
  existingBlockId: string,
  targetFamily: string,
  mcSnap: McVersionSnapshot,
  options?: MapBlockToFamilyOptions,
): string | null;
export function mapBlockToFamily(
  existingBlockId: string,
  targetFamily: string,
  mcSnap: McVersionSnapshot,
  options: MapBlockToFamilyOptions = {},
): string | null {
  const detail = mapBlockToFamilyDetailed(existingBlockId, targetFamily, mcSnap, {
    allowShapeDowngrade: options.allowShapeDowngrade,
  });
  if (detail.matched && detail.blockId !== null) {
    return detail.blockId;
  }
  if (options.returnNullOnMissingShape) {
    return null;
  }
  return existingBlockId.includes(":") ? existingBlockId : `minecraft:${existingBlockId}`;
}

// --- 2. Built-in Representative OKLab Palette Table for colorNear & paletteMatch({ jitter }) ---

const APPROX_OKLAB: Readonly<Record<string, readonly [number, number, number]>> = {
  // Whites & Creams
  white_concrete: [0.85, 0.00, 0.00], snow_block: [0.96, 0.00, -0.01], quartz_block: [0.92, 0.00, 0.02],
  smooth_quartz: [0.92, 0.00, 0.02], quartz_pillar: [0.91, 0.00, 0.02], calcite: [0.88, 0.00, 0.01],
  diorite: [0.78, 0.00, 0.00], polished_diorite: [0.80, 0.00, 0.00], pale_oak_planks: [0.87, 0.00, 0.02],
  birch_planks: [0.80, 0.02, 0.09], stripped_birch_log: [0.79, 0.02, 0.08], sandstone: [0.84, 0.01, 0.08],
  smooth_sandstone: [0.84, 0.01, 0.08], end_stone_bricks: [0.85, -0.01, 0.09],
  // Light / Mid Grays & Tuff
  light_gray_concrete: [0.60, 0.00, 0.00], stone: [0.58, 0.00, 0.00], smooth_stone: [0.67, 0.00, 0.00],
  andesite: [0.62, 0.00, 0.00], polished_andesite: [0.62, 0.00, 0.00], cobblestone: [0.57, 0.00, 0.00],
  stone_bricks: [0.57, 0.00, 0.00], cracked_stone_bricks: [0.55, 0.00, 0.00], mossy_stone_bricks: [0.56, -0.04, 0.04],
  mossy_cobblestone: [0.54, -0.05, 0.05], tuff: [0.52, -0.01, 0.01], polished_tuff: [0.50, -0.01, 0.01],
  tuff_bricks: [0.50, -0.01, 0.01], chiseled_tuff_bricks: [0.50, -0.01, 0.01], gravel: [0.58, 0.00, 0.01],
  // Dark Grays, Deepslate, Basalt, Blackstone
  gray_concrete: [0.35, 0.00, -0.01], deepslate: [0.42, 0.00, -0.01], cobbled_deepslate: [0.40, 0.00, -0.01],
  polished_deepslate: [0.39, 0.00, -0.01], deepslate_bricks: [0.38, 0.00, -0.01], cracked_deepslate_bricks: [0.36, 0.00, -0.01],
  deepslate_tiles: [0.33, 0.00, -0.01], basalt: [0.42, 0.00, -0.01], polished_basalt: [0.46, 0.00, -0.01],
  smooth_basalt: [0.40, 0.00, -0.01], blackstone: [0.27, 0.01, -0.01], polished_blackstone: [0.30, 0.01, -0.01],
  polished_blackstone_bricks: [0.29, 0.01, -0.01], black_concrete: [0.15, 0.00, -0.01],
  // Warm Woods, Earth, Mud & Terracotta
  oak_planks: [0.69, 0.04, 0.09], oak_log: [0.49, 0.03, 0.06], stripped_oak_log: [0.68, 0.04, 0.09],
  spruce_planks: [0.52, 0.04, 0.08], spruce_log: [0.34, 0.03, 0.05], stripped_spruce_log: [0.51, 0.04, 0.08],
  dark_oak_planks: [0.36, 0.03, 0.06], dark_oak_log: [0.31, 0.02, 0.04], stripped_dark_oak_log: [0.41, 0.03, 0.06],
  jungle_planks: [0.64, 0.06, 0.08], acacia_planks: [0.64, 0.09, 0.09], mangrove_planks: [0.47, 0.11, 0.05],
  cherry_planks: [0.81, 0.07, 0.02], packed_mud: [0.60, 0.04, 0.06], mud_bricks: [0.58, 0.04, 0.06],
  dirt: [0.54, 0.05, 0.06], coarse_dirt: [0.49, 0.05, 0.06], rooted_dirt: [0.54, 0.05, 0.06],
  terracotta: [0.57, 0.08, 0.06], white_terracotta: [0.78, 0.04, 0.03], light_gray_terracotta: [0.56, 0.03, 0.02],
  gray_terracotta: [0.33, 0.02, 0.01], cyan_terracotta: [0.46, 0.00, -0.01], brown_terracotta: [0.39, 0.05, 0.05],
  // Reds, Bricks & Copper
  bricks: [0.54, 0.10, 0.06], granite: [0.59, 0.07, 0.05], polished_granite: [0.60, 0.07, 0.05],
  red_sandstone: [0.64, 0.10, 0.10], nether_bricks: [0.27, 0.04, 0.01], red_nether_bricks: [0.33, 0.10, 0.03],
  waxed_copper_block: [0.64, 0.10, 0.07], waxed_cut_copper: [0.64, 0.10, 0.07],
  waxed_exposed_copper: [0.61, 0.05, 0.03], waxed_exposed_cut_copper: [0.61, 0.05, 0.03],
  waxed_weathered_copper: [0.64, -0.07, 0.02], waxed_weathered_cut_copper: [0.64, -0.07, 0.02],
  waxed_oxidized_copper: [0.66, -0.09, -0.01], waxed_oxidized_cut_copper: [0.66, -0.09, -0.01],
  prismarine: [0.58, -0.06, -0.01], prismarine_bricks: [0.61, -0.07, -0.01], dark_prismarine: [0.41, -0.05, -0.01],
  // Blues & Teals
  blue_concrete: [0.36, 0.02, -0.15], light_blue_concrete: [0.63, -0.05, -0.11], cyan_concrete: [0.55, -0.07, -0.06],
  // Greens
  moss_block: [0.52, -0.07, 0.09], green_concrete: [0.46, -0.07, 0.07], lime_concrete: [0.69, -0.12, 0.13],
};

function resolveColorBaseKey(blockId: string): string {
  const s = stripNs(blockId);
  if (APPROX_OKLAB[s]) return s;
  const trimmed = s
    .replace(/_(stairs|slab|wall|fence_gate|fence|trapdoor|door|button|pressure_plate)$/, "");
  if (APPROX_OKLAB[trimmed]) return trimmed;
  if (APPROX_OKLAB[`${trimmed}s`]) return `${trimmed}s`;
  if (APPROX_OKLAB[`${trimmed}_planks`]) return `${trimmed}_planks`;
  if (APPROX_OKLAB[`${trimmed}_block`]) return `${trimmed}_block`;
  return s;
}

export function getBlockApproxOklab(blockId: string): readonly [number, number, number] | null {
  return APPROX_OKLAB[resolveColorBaseKey(blockId)] ?? null;
}

export interface ResolvedBlockOklab {
  readonly oklab: readonly [number, number, number] | null;
  readonly source: "resource_pack" | "vanilla_approx" | "none";
}

/**
 * Shared OKLab color resolver combining active resource-pack textures with vanilla approx fallback
 * so `styleDna.albedoOklab`, script `colorNear`, and `findColorJitterCandidates` always agree (Codex C8).
 */
export function getBlockOklabWithPack(
  blockId: string,
  packOklabLookup?: PackOklabLookup,
): ResolvedBlockOklab {
  const fullId = blockId.includes(":") ? blockId : `minecraft:${blockId}`;
  if (packOklabLookup) {
    const packLab = packOklabLookup(fullId) ?? packOklabLookup(stripNs(fullId));
    if (packLab) {
      return { oklab: packLab, source: "resource_pack" };
    }
  }
  const approx = getBlockApproxOklab(fullId);
  if (approx) {
    return { oklab: approx, source: "vanilla_approx" };
  }
  return { oklab: null, source: "none" };
}

export function oklabDistance(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  const dL = a[0] - b[0], da = a[1] - b[1], db = a[2] - b[2];
  return Math.sqrt(dL * dL + da * da + db * db);
}

/**
 * Pack-aware color proximity predicate matching `styleDna.albedoOklab` when a custom resource pack is loaded.
 */
export function isColorNearWithPack(
  refBlockId: string,
  candidateBlockId: string,
  maxDeltaE = 0.14,
  packOklabLookup?: PackOklabLookup,
): boolean {
  const fullRef = refBlockId.includes(":") ? refBlockId : `minecraft:${refBlockId}`;
  const fullCand = candidateBlockId.includes(":") ? candidateBlockId : `minecraft:${candidateBlockId}`;
  if (fullCand === fullRef) return true;
  const refLab = getBlockOklabWithPack(fullRef, packOklabLookup).oklab;
  if (!refLab) return false;
  const candLab = getBlockOklabWithPack(fullCand, packOklabLookup).oklab;
  return candLab !== null && oklabDistance(refLab, candLab) <= maxDeltaE;
}

/**
 * Returns valid vanilla architectural blocks within `maxDeltaE` OKLab distance of `targetBlockId`,
 * matching shape category (full / stairs / slab / wall) when possible for organic jitter.
 * Uses `packOklabLookup` when provided so custom resource-pack colors override vanilla approximations!
 */
export function findColorJitterCandidates(
  targetBlockId: string,
  maxDeltaE: number,
  mcSnap: McVersionSnapshot,
  maxCount = 5,
  packOklabLookup?: PackOklabLookup,
): string[] {
  const fullTarget = targetBlockId.includes(":") ? targetBlockId : `minecraft:${targetBlockId}`;
  const ref = getBlockOklabWithPack(fullTarget, packOklabLookup).oklab;
  if (!ref || maxDeltaE <= 0) return [fullTarget];
  const s = stripNs(fullTarget);
  const suffix = s.endsWith("_stairs") ? "_stairs" : s.endsWith("_slab") ? "_slab" : s.endsWith("_wall") ? "_wall" : "";

  const cands: Array<{ id: string; dist: number }> = [{ id: fullTarget, dist: 0 }];
  const seen = new Set<string>([fullTarget]);
  const tryAddCandidate = (candFull: string) => {
    if (seen.has(candFull) || !mcSnap.blocks[candFull]) return;
    const lab = getBlockOklabWithPack(candFull, packOklabLookup).oklab;
    if (!lab) return;
    const dist = oklabDistance(ref, lab);
    if (dist > maxDeltaE) return;
    seen.add(candFull);
    cands.push({ id: candFull, dist });
  };

  for (const baseKey of Object.keys(APPROX_OKLAB)) {
    let candShort = baseKey;
    if (suffix) {
      const stem = baseKey.replace(/s$/, "").replace(/_planks$/, "").replace(/_block$/, "");
      if (mcSnap.blocks[`minecraft:${stem}${suffix}`]) candShort = `${stem}${suffix}`;
      else if (mcSnap.blocks[`minecraft:${baseKey}${suffix}`]) candShort = `${baseKey}${suffix}`;
      else continue;
    }
    tryAddCandidate(`minecraft:${candShort}`);
  }

  // When a custom resource pack lookup is supplied, also scan matching-shape blocks in mcSnap that the pack overrides
  if (packOklabLookup) {
    for (const blockId of Object.keys(mcSnap.blocks)) {
      if (seen.has(blockId)) continue;
      const shortId = stripNs(blockId);
      if (suffix) {
        if (!shortId.endsWith(suffix)) continue;
      } else if (
        shortId.endsWith("_stairs") ||
        shortId.endsWith("_slab") ||
        shortId.endsWith("_wall") ||
        shortId.endsWith("_fence") ||
        shortId.endsWith("_fence_gate") ||
        shortId.endsWith("_door") ||
        shortId.endsWith("_trapdoor") ||
        shortId.endsWith("_pane") ||
        shortId.endsWith("_button") ||
        shortId.endsWith("_pressure_plate") ||
        shortId.endsWith("_carpet") ||
        shortId.endsWith("_sign") ||
        shortId.endsWith("_bed") ||
        shortId.endsWith("_rail") ||
        shortId === "rail" ||
        shortId === "air" ||
        shortId === "cave_air" ||
        shortId === "void_air"
      ) {
        continue;
      }
      if (packOklabLookup(blockId) ?? packOklabLookup(shortId)) {
        tryAddCandidate(blockId);
      }
    }
  }

  cands.sort((a, b) => a.dist - b.dist || a.id.localeCompare(b.id));
  return cands.slice(0, maxCount).map((c) => c.id);
}

// --- 3. Thin Pure Coordinate Samplers (~15 lines each, non-opinionated Vec3[] helpers, D-16) ---

function dedupeVec3(pts: Vec3[]): Vec3[] {
  const out: Vec3[] = [];
  const seen = new Set<string>();
  for (const p of pts) {
    const r = { x: Math.round(p.x), y: Math.round(p.y), z: Math.round(p.z) };
    const k = `${r.x},${r.y},${r.z}`;
    if (!seen.has(k)) { seen.add(k); out.push(r); }
  }
  return out;
}

export const geoSamplers = {
  /** 3D integer line between `a` and `b` (inclusive). */
  line3D(a: Vec3, b: Vec3): Vec3[] {
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y), Math.abs(b.z - a.z)) * 2));
    const pts: Vec3[] = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      pts.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t });
    }
    return dedupeVec3(pts);
  },

  /** Parabolic/circular vertical arch between `a` and `b` rising by `apexHeight` at midpoint. */
  arch3D(a: Vec3, b: Vec3, apexHeight: number, steps?: number): Vec3[] {
    const dist = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    const n = Math.max(4, steps ?? Math.ceil((dist + Math.abs(apexHeight) * 2) * 2));
    const pts: Vec3[] = [];
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const lift = 4 * t * (1 - t) * apexHeight;
      pts.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t + lift, z: a.z + (b.z - a.z) * t });
    }
    return dedupeVec3(pts);
  },

  /** Quadratic (3 pts) or cubic (4 pts) 3D Bezier curve sampled to deduplicated integer voxels. */
  bezier3D(p0: Vec3, p1: Vec3, p2: Vec3, p3?: Vec3, steps?: number): Vec3[] {
    const approxLen = Math.hypot(p1.x - p0.x, p1.y - p0.y, p1.z - p0.z) +
      Math.hypot(p2.x - p1.x, p2.y - p1.y, p2.z - p1.z) +
      (p3 ? Math.hypot(p3.x - p2.x, p3.y - p2.y, p3.z - p2.z) : 0);
    const n = Math.max(8, steps ?? Math.ceil(approxLen * 2.5));
    const pts: Vec3[] = [];
    for (let i = 0; i <= n; i++) {
      const t = i / n, u = 1 - t;
      if (p3) {
        pts.push({
          x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
          y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y,
          z: u * u * u * p0.z + 3 * u * u * t * p1.z + 3 * u * t * t * p2.z + t * t * t * p3.z,
        });
      } else {
        pts.push({
          x: u * u * p0.x + 2 * u * t * p1.x + t * t * p2.x,
          y: u * u * p0.y + 2 * u * t * p1.y + t * t * p2.y,
          z: u * u * p0.z + 2 * u * t * p1.z + t * t * p2.z,
        });
      }
    }
    return dedupeVec3(pts);
  },

  /** Hanging catenary curve between `a` and `b` dipping downward by `sag` blocks at center. */
  catenary(a: Vec3, b: Vec3, sag: number, steps?: number): Vec3[] {
    const dist = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    const n = Math.max(8, steps ?? Math.ceil((dist + Math.abs(sag) * 2) * 2));
    const pts: Vec3[] = [];
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const u = 2 * t - 1; // [-1, 1]
      const dip = sag * (1 - (Math.cosh(u) - 1) / (Math.cosh(1) - 1));
      pts.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t - dip, z: a.z + (b.z - a.z) * t });
    }
    return dedupeVec3(pts);
  },
};
