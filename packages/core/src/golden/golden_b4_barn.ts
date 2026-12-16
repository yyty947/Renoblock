import type { RenoblockScriptContext } from "../script-ctx.js";

/** Golden Script #1 (32 LOC): Medieval Timber-Stone Barn (`建筑4`, 15x23x15) */
export function runGoldenB4Barn(ctx: RenoblockScriptContext): void {
  const full = { min: { x: 0, y: 0, z: 0 }, max: { x: 14, y: 22, z: 14 } };
  ctx.inGroup("c1/stone_masonry", () => {
    const masonry = ctx.pat.autoshade(0, 12, ["mossy_cobblestone", "cobbled_deepslate", "stone_bricks", "cracked_stone_bricks", "andesite"]);
    ctx.preserveReplace({ min: { x: 1, y: 0, z: 1 }, max: { x: 14, y: 12, z: 14 } }, ["stone", "stone_bricks"], masonry);
    ctx.preserveReplace({ min: { x: 4, y: 13, z: 4 }, max: { x: 14, y: 21, z: 14 } }, ["stone_bricks"],
      ctx.pat.cluster([{ blockId: "stone_bricks", weight: 60 }, { blockId: "cracked_stone_bricks", weight: 25 }, { blockId: "andesite", weight: 15 }]));
    ctx.preserveReplace({ min: { x: 5, y: 5, z: 5 }, max: { x: 13, y: 7, z: 13 } }, ["terracotta", "bricks"],
      ctx.pat.cluster([{ blockId: "mud_bricks", weight: 55 }, { blockId: "bricks", weight: 30 }, { blockId: "packed_mud", weight: 15 }]));
  });
  ctx.inGroup("c1/timber_facade", () => {
    ctx.preserveReplace({ min: { x: 1, y: 1, z: 5 }, max: { x: 13, y: 15, z: 13 } }, ["spruce_planks", "oak_planks"],
      ctx.pat.cluster([{ blockId: "spruce_planks", weight: 58 }, { blockId: "stripped_spruce_log", weight: 27 }, { blockId: "dark_oak_planks", weight: 15 }], 0.35));
    ctx.planarFrameAndBand({ min: { x: 5, y: 1, z: 5 }, max: { x: 13, y: 12, z: 13 } },
      { pillarBlock: "stripped_dark_oak_log", bandYLevels: [4, 8], bandBlock: "dark_oak_planks" });
  });
  ctx.inGroup("c1/roof", () => {
    ctx.recladAndExtendRoof({ min: { x: 0, y: 6, z: 4 }, max: { x: 14, y: 18, z: 14 } }, {
      fromRoofBlocks: ["spruce_stairs", "stone_brick_stairs", "spruce_slab", "oak_slab"],
      bodyPattern: ctx.pat.cluster([{ blockId: "spruce_stairs", weight: 75 }, { blockId: "dark_oak_stairs", weight: 25 }], 0.65),
      slabPattern: ctx.pat.preserve("dark_oak_slab"),
      trimStairBlock: "deepslate_tile_stairs", backingBlock: "dark_oak_planks",
    });
  });
  ctx.inGroup("c1/yard_and_light", () => {
    ctx.preserveReplace({ min: { x: 0, y: 0, z: 0 }, max: { x: 14, y: 0, z: 14 } }, ["coarse_dirt"],
      ctx.pat.cluster([{ blockId: "dirt_path", weight: 55 }, { blockId: "coarse_dirt", weight: 25 }, { blockId: "cobblestone", weight: 20 }], 0.4));
    ctx.autoSpawnProofLight(full, { maxLanterns: 6 });
  });
}
