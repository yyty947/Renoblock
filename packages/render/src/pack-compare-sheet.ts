import { encode as encodePng } from "fast-png";
import {
  VoxelPresence,
  type CanonicalVoxelIR,
  type PackBlockVisualDrift,
} from "@renoblock/contracts";
import { blitNearestNeighbor, drawBitmapText, drawRect, measureBitmapText } from "./bitmap-font.js";
import {
  formatAsciiPackLabel,
  inspectBlockVisualDrift,
  type BlockTextureComparison,
  type ResolvedResourceStack,
} from "./resource-pack.js";

export interface PackComparisonSheetOptions {
  readonly title?: string;
  readonly tilePx?: number; // Default 64 (exact 4x nearest-neighbor of 16x16 or 2x of 32x32)
  readonly columns?: number; // Default 4
  readonly maxBlocks?: number; // Default 24
}

export interface PackComparisonSheetResult {
  readonly pngBytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly blocks: readonly PackBlockVisualDrift[];
  readonly highDriftBlocks: readonly string[];
}

function drawCheckerboard(
  rgba: Uint8Array,
  imgW: number,
  imgH: number,
  x: number,
  y: number,
  size: number,
): void {
  const cell = 8;
  for (let py = 0; py < size; py += cell) {
    for (let px = 0; px < size; px += cell) {
      const dark = ((px / cell + py / cell) & 1) === 0;
      const c: readonly [number, number, number, number] = dark ? [68, 74, 86, 255] : [88, 95, 110, 255];
      drawRect(rgba, imgW, imgH, x + px, y + py, Math.min(cell, size - px), Math.min(cell, size - py), c);
    }
  }
}

function truncateLabel(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 2)}..`;
}

/**
 * Pure CPU 2D Nearest-Neighbor side-by-side "Vanilla vs Current Pack" comparison sheet.
 * Zero 3D complexity, pixel-sharp nearest-neighbor scaling, guaranteed zero text overlap!
 * Supports both automatic top-block selection from a build AND explicit block ID inspection (`inspectPackBlocks`).
 */
export function renderPackComparisonSheetForBlocks(
  stack: ResolvedResourceStack,
  entries: ReadonlyArray<{ readonly blockId: string; readonly count?: number }>,
  options: PackComparisonSheetOptions = {},
): PackComparisonSheetResult {
  const tilePx = options.tilePx ?? 64;
  const cols = Math.max(1, Math.min(options.columns ?? 4, Math.max(1, entries.length)));
  const comparisons: Array<{ comp: BlockTextureComparison; count?: number }> = entries.map((e) => ({
    comp: inspectBlockVisualDrift(stack, e.blockId),
    count: e.count,
  }));

  const rows = Math.max(1, Math.ceil(comparisons.length / cols));
  const packLabel = formatAsciiPackLabel(stack);
  const title = options.title ?? `VANILLA vs PACK (NEAREST-NEIGHBOR) | ${comparisons.length} BLOCKS`;

  const pad = 16;
  const headerH = 52;
  const innerGap = 8;
  const labelScale = 2;
  const cellW = Math.max(tilePx * 2 + innerGap + 24, 244); // Guarantees room for 18-char block IDs with zero overlap!
  const cellH = tilePx + 66;
  const gapX = 14;
  const gapY = 14;

  const imgW = pad * 2 + cols * cellW + (cols - 1) * gapX;
  const imgH = pad * 2 + headerH + rows * cellH + (rows - 1) * gapY;
  const rgba = new Uint8Array(imgW * imgH * 4);

  // Dark neutral slate background
  drawRect(rgba, imgW, imgH, 0, 0, imgW, imgH, [20, 24, 31, 255]);
  // Header banner
  drawRect(rgba, imgW, imgH, 0, 0, imgW, headerH + pad - 6, [30, 36, 46, 255]);
  drawBitmapText(rgba, imgW, imgH, truncateLabel(title, Math.floor((imgW - pad * 2) / 12)), pad, 14, 2, [240, 244, 250, 255]);
  const sub = `LEFT=VANILLA  RIGHT=CURRENT PACK  |  HIGH=MAJOR VISUAL CHANGE  |  PACK=${truncateLabel(packLabel, 36)}`;
  drawBitmapText(rgba, imgW, imgH, truncateLabel(sub, Math.floor((imgW - pad * 2) / 6)), pad, 38, 1, [160, 174, 192, 255]);

  for (let i = 0; i < comparisons.length; i++) {
    const { comp, count } = comparisons[i]!;
    const col = i % cols;
    const row = Math.floor(i / cols);
    const cx = pad + col * (cellW + gapX);
    const cy = pad + headerH + row * (cellH + gapY);

    // Card surface + drift-coded top accent bar
    drawRect(rgba, imgW, imgH, cx, cy, cellW, cellH, [32, 37, 47, 255]);
    const drift = comp.drift.visualDrift;
    const accent: readonly [number, number, number, number] =
      drift === "HIGH" ? [245, 158, 11, 255] : drift === "LOW" ? [56, 189, 248, 255] : [82, 92, 108, 255];
    drawRect(rgba, imgW, imgH, cx, cy, cellW, 4, accent);

    const tilesX = cx + Math.floor((cellW - (tilePx * 2 + innerGap)) / 2);
    const tilesY = cy + 20;

    // Tiny column captions above tiles
    drawBitmapText(rgba, imgW, imgH, "VANILLA", tilesX, cy + 8, 1, [148, 163, 184, 255]);
    drawBitmapText(rgba, imgW, imgH, "PACK", tilesX + tilePx + innerGap, cy + 8, 1, [226, 232, 240, 255]);

    // Left: Vanilla nearest-neighbor tile
    drawCheckerboard(rgba, imgW, imgH, tilesX, tilesY, tilePx);
    if (comp.vanillaImg) {
      blitNearestNeighbor(
        comp.vanillaImg.data, comp.vanillaImg.width, comp.vanillaImg.height,
        rgba, imgW, imgH, tilesX, tilesY, tilePx, tilePx,
      );
    }

    // Right: Current Pack nearest-neighbor tile
    const rightX = tilesX + tilePx + innerGap;
    drawCheckerboard(rgba, imgW, imgH, rightX, tilesY, tilePx);
    if (comp.packImg) {
      blitNearestNeighbor(
        comp.packImg.data, comp.packImg.width, comp.packImg.height,
        rgba, imgW, imgH, rightX, tilesY, tilePx, tilePx,
      );
    }

    // Block ID label (strictly sized to fit inside cellW with padding)
    const shortId = comp.blockId.replace(/^minecraft:/, "");
    const maxChars2 = Math.floor((cellW - 16) / (6 * labelScale));
    const useScale = shortId.length <= maxChars2 ? labelScale : 1;
    const labelStr = truncateLabel(shortId, Math.floor((cellW - 16) / (6 * useScale)));
    const lblSize = measureBitmapText(labelStr, useScale);
    const lblX = cx + Math.floor((cellW - lblSize.width) / 2);
    const lblY = tilesY + tilePx + 10;
    drawBitmapText(rgba, imgW, imgH, labelStr, lblX, lblY, useScale, [248, 250, 252, 255]);

    // Bottom status row: count + drift tag
    const metaStr = `${count !== undefined ? `N=${count} ` : ""}${drift === "HIGH" ? "DRIFT:HIGH" : drift === "LOW" ? "DRIFT:LOW" : "SAME"} DE=${comp.drift.deltaE.toFixed(2)}`;
    const metaSize = measureBitmapText(metaStr, 1);
    drawBitmapText(rgba, imgW, imgH, metaStr, cx + Math.floor((cellW - metaSize.width) / 2), tilesY + tilePx + 32, 1, accent);
  }

  const pngBytes = encodePng({ width: imgW, height: imgH, data: rgba, channels: 4, depth: 8 });
  const drifts = comparisons.map((c) => c.comp.drift);
  return {
    pngBytes,
    width: imgW,
    height: imgH,
    blocks: drifts,
    highDriftBlocks: drifts.filter((d) => d.visualDrift === "HIGH").map((d) => d.blockId),
  };
}

const EXCLUDED_FLUID_OR_SPARSE_FLORA = new Set([
  // Fluids (excluded per user decision)
  "minecraft:water", "minecraft:lava", "minecraft:bubble_column",
  // Sparse transparent foliage / flowers / crops (large empty pixel area, low pack-meaning shift)
  "minecraft:grass", "minecraft:short_grass", "minecraft:tall_grass", "minecraft:fern", "minecraft:large_fern",
  "minecraft:dead_bush", "minecraft:bush", "minecraft:firefly_bush", "minecraft:vine",
  "minecraft:glow_lichen", "minecraft:seagrass", "minecraft:tall_seagrass", "minecraft:kelp",
  "minecraft:kelp_plant", "minecraft:sugar_cane", "minecraft:lily_pad", "minecraft:sweet_berry_bush",
  "minecraft:dandelion", "minecraft:poppy", "minecraft:blue_orchid", "minecraft:allium",
  "minecraft:azure_bluet", "minecraft:oxeye_daisy", "minecraft:cornflower", "minecraft:lily_of_the_valley",
  "minecraft:wither_rose", "minecraft:torchflower", "minecraft:pitcher_plant", "minecraft:sunflower",
  "minecraft:lilac", "minecraft:rose_bush", "minecraft:peony", "minecraft:pink_petals",
  "minecraft:leaf_litter", "minecraft:wildflowers", "minecraft:wheat", "minecraft:carrots",
  "minecraft:potatoes", "minecraft:beetroots", "minecraft:melon_stem", "minecraft:pumpkin_stem",
  "minecraft:nether_wart", "minecraft:cocoa", "minecraft:cobweb", "minecraft:moving_piston",
]);

export function isExcludedFromAutoPackCompare(blockId: string): boolean {
  if (blockId.endsWith("air")) return true;
  if (EXCLUDED_FLUID_OR_SPARSE_FLORA.has(blockId)) return true;
  if (
    blockId.includes("glass") ||
    blockId === "minecraft:redstone_wire" ||
    blockId.endsWith("rail") ||
    blockId.includes("torch") ||
    blockId === "minecraft:ladder" ||
    blockId === "minecraft:lever" ||
    blockId === "minecraft:iron_bars" ||
    blockId === "minecraft:iron_chain" ||
    blockId === "minecraft:chain" ||
    blockId.endsWith("_tulip") ||
    blockId.endsWith("_sapling") ||
    blockId.endsWith("_mushroom") ||
    blockId.startsWith("minecraft:cave_vines") ||
    blockId.startsWith("minecraft:potted_") ||
    blockId.startsWith("minecraft:bamboo")
  ) {
    return true;
  }
  return false;
}

const NATURAL_TERRAIN_DOWNWEIGHT = new Set([
  "minecraft:grass_block", "minecraft:dirt", "minecraft:coarse_dirt", "minecraft:rooted_dirt",
  "minecraft:podzol", "minecraft:mycelium", "minecraft:farmland", "minecraft:dirt_path", "minecraft:grass_path",
  "minecraft:sand", "minecraft:red_sand", "minecraft:gravel", "minecraft:stone",
  "minecraft:deepslate", "minecraft:granite", "minecraft:diorite", "minecraft:andesite",
  "minecraft:tuff", "minecraft:calcite", "minecraft:clay", "minecraft:mud",
  "minecraft:snow", "minecraft:snow_block", "minecraft:ice", "minecraft:packed_ice",
  "minecraft:blue_ice", "minecraft:bedrock", "minecraft:netherrack", "minecraft:basalt",
  "minecraft:blackstone", "minecraft:end_stone", "minecraft:moss_block", "minecraft:moss_carpet",
]);

/**
 * Priority weight for automatic pack comparison sheet selection:
 * - Tier 1 (5.0): Mechanical / Redstone / Functional blocks (most likely to change semantic identity across packs, e.g. bookshelf -> server rack)
 * - Tier 2 (2.0): Architectural & structural building blocks
 * - Tier 3 (0.35): Natural terrain blocks (grass/dirt/stone usually stay natural across packs)
 */
export function packCompareRoleWeight(blockId: string): number {
  if (
    /(furnace|smoker|enchanting_table|crafting_table|bookshelf|_shelf$|chest|barrel|shulker_box|anvil|observer|dispenser|dropper|crafter|piston|redstone_lamp|copper_bulb|hopper|lectern|brewing_stand|loom|cartography_table|smithing_table|stonecutter|grindstone|jukebox|note_block|beehive|beacon|sea_lantern|glowstone|shroomlight|lantern|redstone_block|target|sculk_sensor|repeater|comparator|lever|bell|respawn_anchor|lodestone|cauldron)/.test(blockId)
  ) {
    return 5.0;
  }
  if (NATURAL_TERRAIN_DOWNWEIGHT.has(blockId) || blockId.endsWith("_leaves") || blockId.endsWith("_ore")) {
    return 0.35;
  }
  return 2.0;
}

export const DEFAULT_MIN_OPAQUE_RATIO_FOR_AUTO_COMPARE = 0.65; // Exclude sprites with >35% transparent pixels (glass/wire/grass/bars)

/**
 * Selects and scores blocks for the automatic Vanilla-vs-Pack comparison sheet:
 * - Excludes fluids (water/lava), glass/redstone wire/sparse foliage, AND any texture with opaqueRatio < 0.65 (>35% transparent)
 * - Prioritizes mechanical/functional blocks (5x), then building blocks (2x), downweights natural terrain (0.35x),
 *   and boosts blocks with HIGH visualDrift in the active resource pack.
 */
export function selectBlocksForPackComparison(
  ir: CanonicalVoxelIR,
  stack: ResolvedResourceStack,
  maxBlocks = 20,
  minOpaqueRatio = DEFAULT_MIN_OPAQUE_RATIO_FOR_AUTO_COMPARE,
): Array<{ readonly blockId: string; readonly count: number; readonly comp: BlockTextureComparison }> {
  const counts = new Map<string, number>();
  for (let i = 0; i < ir.presence.length; i++) {
    if (ir.presence[i] !== VoxelPresence.BLOCK) continue;
    const id = ir.palette[ir.paletteIndices[i]!]!.blockId;
    if (isExcludedFromAutoPackCompare(id)) continue;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }

  const scored: Array<{ blockId: string; count: number; comp: BlockTextureComparison; score: number }> = [];
  for (const [blockId, count] of counts.entries()) {
    const comp = inspectBlockVisualDrift(stack, blockId);
    // Exclude any block whose vanilla OR custom-pack texture is mostly transparent (>35% empty alpha)
    const vOpaque = comp.vanillaStats?.opaqueRatio ?? 0;
    const pOpaque = comp.packStats?.opaqueRatio ?? 0;
    if (vOpaque < minOpaqueRatio || pOpaque < minOpaqueRatio) continue;
    const roleW = packCompareRoleWeight(blockId);
    const driftBoost = comp.drift.visualDrift === "HIGH" ? 1.8 : comp.drift.visualDrift === "LOW" ? 1.15 : 1.0;
    const score = Math.log2(count + 1) * roleW * driftBoost;
    scored.push({ blockId, count, comp, score });
  }

  scored.sort((a, b) => b.score - a.score || b.count - a.count || a.blockId.localeCompare(b.blockId));
  return scored.slice(0, maxBlocks).map(({ blockId, count, comp }) => ({ blockId, count, comp }));
}

export function renderBuildPackComparisonSheet(
  ir: CanonicalVoxelIR,
  stack: ResolvedResourceStack,
  options: PackComparisonSheetOptions = {},
): PackComparisonSheetResult {
  const selected = selectBlocksForPackComparison(ir, stack, options.maxBlocks ?? 20);
  return renderPackComparisonSheetForBlocks(
    stack,
    selected.map(({ blockId, count }) => ({ blockId, count })),
    options,
  );
}

/**
 * On-demand block ID lookup (`inspect_pack_blocks(blockIds[])`): renders a crisp 2D nearest-neighbor
 * Vanilla-vs-Pack comparison sheet for the exact requested block IDs.
 */
export function inspectPackBlocks(
  stack: ResolvedResourceStack,
  blockIds: readonly string[],
  options: PackComparisonSheetOptions = {},
): PackComparisonSheetResult {
  const unique = [...new Set(blockIds.map((id) => (id.includes(":") ? id : `minecraft:${id}`)))];
  return renderPackComparisonSheetForBlocks(
    stack,
    unique.map((blockId) => ({ blockId })),
    { ...options, title: options.title ?? `INSPECT PACK BLOCKS (${unique.length}) | NEAREST-NEIGHBOR` },
  );
}
