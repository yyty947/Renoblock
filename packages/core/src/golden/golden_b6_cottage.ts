import type { RenoblockScriptContext } from "../script-ctx.js";

/** Golden Script #2 (31 LOC): Rustic Farm Cottage (`建筑6`, 15x8x15 — 100% preserves carrot/wheat farm!) */
export function runGoldenB6Cottage(ctx: RenoblockScriptContext): void {
  const house = { min: { x: 8, y: 0, z: 1 }, max: { x: 14, y: 7, z: 13 } };
  ctx.inGroup("c1/walls_and_base", () => {
    ctx.preserveReplace({ min: { x: 9, y: 0, z: 1 }, max: { x: 13, y: 1, z: 13 } }, ["spruce_planks", "cobblestone"],
      ctx.pat.cluster([{ blockId: "stone_bricks", weight: 55 }, { blockId: "mossy_stone_bricks", weight: 25 }, { blockId: "cobblestone", weight: 20 }], 0.38));
    ctx.preserveReplace({ min: { x: 9, y: 2, z: 1 }, max: { x: 13, y: 5, z: 13 } }, ["spruce_planks", "oak_planks"],
      ctx.pat.cluster([{ blockId: "oak_planks", weight: 55 }, { blockId: "stripped_birch_log", weight: 25 }, { blockId: "spruce_planks", weight: 20 }], 0.35));
    ctx.preserveReplace(house, ["spruce_log"], ctx.pat.preserve("stripped_spruce_log"));
  });
  ctx.inGroup("c1/roof", () => {
    ctx.recladAndExtendRoof({ min: { x: 8, y: 3, z: 0 }, max: { x: 14, y: 7, z: 14 } }, {
      fromRoofBlocks: ["oak_stairs", "spruce_stairs", "spruce_slab"],
      bodyPattern: ctx.pat.cluster([{ blockId: "spruce_stairs", weight: 78 }, { blockId: "dark_oak_stairs", weight: 22 }], 0.65),
      slabPattern: ctx.pat.preserve("deepslate_tile_slab"),
      trimStairBlock: "deepslate_tile_stairs", backingBlock: "spruce_planks",
    });
  });
  ctx.inGroup("c1/garden_and_light", () => {
    ctx.preserveReplace({ min: { x: 0, y: 0, z: 5 }, max: { x: 8, y: 0, z: 9 } }, ["cobblestone", "coarse_dirt"],
      ctx.pat.cluster([{ blockId: "dirt_path", weight: 50 }, { blockId: "stone_bricks", weight: 30 }, { blockId: "andesite", weight: 20 }], 0.45));
    for (const [lx, lz] of [[1, 1], [1, 13], [7, 1], [7, 13]] as const) {
      ctx.set(lx, 2, lz, "minecraft:lantern", { hanging: "false", waterlogged: "false" }, "air_only");
    }
    ctx.autoSpawnProofLight({ min: { x: 0, y: 0, z: 0 }, max: { x: 14, y: 7, z: 14 } }, { maxLanterns: 4 });
  });
}
