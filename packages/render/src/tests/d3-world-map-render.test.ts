import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { encode as encodePng } from "fast-png";
import { chromium } from "playwright-core";
import * as browserEntry from "../browser.js";
import {
  buildWorldMapPalette,
  createResourceStack,
  decodeWorldMapTopAtlasBinary,
  detectLocalBrowserPathOrNull,
  encodeWorldMapTopAtlasBinary,
  resolveWorldMapBlockEmission,
  resolveWorldMapBlockKind,
  resolveWorldMapTopTexturePath,
  SHARED_DAY_NIGHT_LIGHTING_GLSL,
  VOXEL_FRAGMENT_SHADER,
  VOXEL_VERTEX_SHADER,
  WORLD_MAP_HEADER_FRAGMENT_SHADER,
  WORLD_MAP_HEADER_VERTEX_SHADER,
  WORLD_MAP_TILE_FRAGMENT_SHADER,
  WORLD_MAP_TILE_UNIFORMS,
  WORLD_MAP_TILE_VERTEX_SHADER,
  WORLD_MAP_TOP_ATLAS_HEADER_BYTES,
  WORLD_MAP_TOP_ATLAS_VERSION,
  type PackAssetLayer,
  type ResolvedResourceStack,
} from "../index.js";

function makeSolidPng(r: number, g: number, b: number, a = 255, w = 16, h = 16): Uint8Array {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = a;
  }
  return encodePng({ width: w, height: h, data, channels: 4, depth: 8 });
}

function makeAnimatedStripPng(frames: ReadonlyArray<readonly [number, number, number, number]>, size = 16): Uint8Array {
  const w = size;
  const h = size * frames.length;
  const data = new Uint8Array(w * h * 4);
  for (let f = 0; f < frames.length; f++) {
    const [r, g, b, a] = frames[f]!;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const off = ((f * size + y) * w + x) * 4;
        data[off] = r;
        data[off + 1] = g;
        data[off + 2] = b;
        data[off + 3] = a;
      }
    }
  }
  return encodePng({ width: w, height: h, data, channels: 4, depth: 8 });
}

function createSyntheticStack(
  vanillaExtra: Record<string, Uint8Array> = {},
  customExtra: Record<string, Uint8Array> = {},
): ResolvedResourceStack {
  const enc = (obj: unknown) => new TextEncoder().encode(JSON.stringify(obj));

  const vanillaFiles = new Map<string, Uint8Array>([
    [
      "assets/minecraft/models/block/cube_all.json",
      enc({
        elements: [
          {
            from: [0, 0, 0],
            to: [16, 16, 16],
            faces: { up: { texture: "#all" }, north: { texture: "#all" } },
          },
        ],
      }),
    ],
    [
      "assets/minecraft/models/block/cube_bottom_top.json",
      enc({
        elements: [
          {
            from: [0, 0, 0],
            to: [16, 16, 16],
            faces: { up: { texture: "#top" }, north: { texture: "#side" } },
          },
        ],
      }),
    ],
    [
      "assets/minecraft/models/block/cube_column.json",
      enc({
        elements: [
          {
            from: [0, 0, 0],
            to: [16, 16, 16],
            faces: { up: { texture: "#end" }, north: { texture: "#side" } },
          },
        ],
      }),
    ],

    // Stone
    ["assets/minecraft/blockstates/stone.json", enc({ variants: { "": { model: "minecraft:block/stone" } } })],
    ["assets/minecraft/models/block/stone.json", enc({ parent: "minecraft:block/cube_all", textures: { all: "minecraft:block/stone" } })],
    ["assets/minecraft/textures/block/stone.png", makeSolidPng(125, 125, 125)],

    // Grass block (separate top vs side; untinted grayscale top!)
    ["assets/minecraft/blockstates/grass_block.json", enc({ variants: { "snowy=false": { model: "minecraft:block/grass_block" } } })],
    [
      "assets/minecraft/models/block/grass_block.json",
      enc({
        parent: "minecraft:block/cube_bottom_top",
        textures: { top: "minecraft:block/grass_block_top", side: "minecraft:block/grass_block_side", bottom: "minecraft:block/dirt" },
      }),
    ],
    ["assets/minecraft/textures/block/grass_block_top.png", makeSolidPng(180, 180, 180)],
    ["assets/minecraft/textures/block/grass_block_side.png", makeSolidPng(130, 96, 65)],
    ["assets/minecraft/textures/block/dirt.png", makeSolidPng(134, 96, 67)],

    // Oak log (cube_column -> end top vs bark side)
    ["assets/minecraft/blockstates/oak_log.json", enc({ variants: { "axis=y": { model: "minecraft:block/oak_log" } } })],
    [
      "assets/minecraft/models/block/oak_log.json",
      enc({ parent: "minecraft:block/cube_column", textures: { end: "minecraft:block/oak_log_top", side: "minecraft:block/oak_log" } }),
    ],
    ["assets/minecraft/textures/block/oak_log_top.png", makeSolidPng(172, 140, 88)],
    ["assets/minecraft/textures/block/oak_log.png", makeSolidPng(105, 82, 48)],

    // Leaves: dynamic oak_leaves vs static birch/spruce/cherry
    ["assets/minecraft/blockstates/oak_leaves.json", enc({ variants: { "": { model: "minecraft:block/oak_leaves" } } })],
    ["assets/minecraft/models/block/oak_leaves.json", enc({ parent: "minecraft:block/cube_all", textures: { all: "minecraft:block/oak_leaves" } })],
    ["assets/minecraft/textures/block/oak_leaves.png", makeSolidPng(190, 190, 190)],

    ["assets/minecraft/blockstates/birch_leaves.json", enc({ variants: { "": { model: "minecraft:block/birch_leaves" } } })],
    ["assets/minecraft/models/block/birch_leaves.json", enc({ parent: "minecraft:block/cube_all", textures: { all: "minecraft:block/birch_leaves" } })],
    ["assets/minecraft/textures/block/birch_leaves.png", makeSolidPng(200, 200, 200)],

    ["assets/minecraft/blockstates/spruce_leaves.json", enc({ variants: { "": { model: "minecraft:block/spruce_leaves" } } })],
    ["assets/minecraft/models/block/spruce_leaves.json", enc({ parent: "minecraft:block/cube_all", textures: { all: "minecraft:block/spruce_leaves" } })],
    ["assets/minecraft/textures/block/spruce_leaves.png", makeSolidPng(200, 200, 200)],

    ["assets/minecraft/blockstates/cherry_leaves.json", enc({ variants: { "": { model: "minecraft:block/cherry_leaves" } } })],
    ["assets/minecraft/models/block/cherry_leaves.json", enc({ parent: "minecraft:block/cube_all", textures: { all: "minecraft:block/cherry_leaves" } })],
    ["assets/minecraft/textures/block/cherry_leaves.png", makeSolidPng(235, 175, 200)],

    // Water (untinted animated strip 16x64)
    ["assets/minecraft/textures/block/water_still.png", makeAnimatedStripPng([[200, 200, 200, 255], [10, 10, 10, 255], [10, 10, 10, 255], [10, 10, 10, 255]])],

    // Animated prismarine strip (4 frames: frame 0 = bright teal, frames 1..3 = crimson)
    ["assets/minecraft/blockstates/prismarine.json", enc({ variants: { "": { model: "minecraft:block/prismarine" } } })],
    ["assets/minecraft/models/block/prismarine.json", enc({ parent: "minecraft:block/cube_all", textures: { all: "minecraft:block/prismarine" } })],
    [
      "assets/minecraft/textures/block/prismarine.png",
      makeAnimatedStripPng([
        [64, 180, 172, 255],
        [240, 20, 20, 255],
        [240, 20, 20, 255],
        [240, 20, 20, 255],
      ]),
    ],

    // Animated sea_lantern with .png.mcmeta pointing frames[0] -> index 1 (cyan) instead of index 0 (magenta)
    ["assets/minecraft/blockstates/sea_lantern.json", enc({ variants: { "": { model: "minecraft:block/sea_lantern" } } })],
    ["assets/minecraft/models/block/sea_lantern.json", enc({ parent: "minecraft:block/cube_all", textures: { all: "minecraft:block/sea_lantern" } })],
    [
      "assets/minecraft/textures/block/sea_lantern.png",
      makeAnimatedStripPng([
        [250, 10, 250, 255],
        [185, 232, 224, 255],
      ]),
    ],
    [
      "assets/minecraft/textures/block/sea_lantern.png.mcmeta",
      enc({ animation: { width: 16, height: 16, frames: [{ index: 1, time: 2 }, 0] } }),
    ],

    // Leaf litter (dry_foliage tintable)
    ["assets/minecraft/textures/block/leaf_litter.png", makeSolidPng(200, 200, 200)],

    // Blue stained glass
    ["assets/minecraft/blockstates/blue_stained_glass.json", enc({ variants: { "": { model: "minecraft:block/blue_stained_glass" } } })],
    ["assets/minecraft/models/block/blue_stained_glass.json", enc({ parent: "minecraft:block/cube_all", textures: { all: "minecraft:block/blue_stained_glass" } })],
    ["assets/minecraft/textures/block/blue_stained_glass.png", makeSolidPng(60, 95, 220, 140)],

    ...Object.entries(vanillaExtra),
  ]);

  const mergedFiles = new Map<string, Uint8Array>(vanillaFiles);
  const overriddenPaths = new Set<string>();
  const customPacks: PackAssetLayer[] = [];

  if (Object.keys(customExtra).length > 0) {
    const customFiles = new Map<string, Uint8Array>(Object.entries(customExtra));
    for (const [k, v] of customFiles.entries()) {
      mergedFiles.set(k, v);
      overriddenPaths.add(k);
    }
    customPacks.push({ label: "custom_test_pack", files: customFiles });
  }

  return {
    vanilla: { label: "vanilla_synth", files: vanillaFiles },
    customPacks,
    mergedFiles,
    overriddenPaths,
  };
}

test("D3-A1 palette: distinct biome tints (desert vs forest vs swamp vs warm_ocean), top-face selection, static vs dynamic leaves, and custom pack overrides", () => {
  const stack = createSyntheticStack();
  const palette = buildWorldMapPalette(stack, { tileRes: 16, maxLayers: 1024 });

  // Top-face resolution prefers top/end over side
  assert.equal(
    resolveWorldMapTopTexturePath(stack.mergedFiles, "minecraft:grass_block"),
    "assets/minecraft/textures/block/grass_block_top.png",
  );
  assert.equal(
    resolveWorldMapTopTexturePath(stack.mergedFiles, "minecraft:oak_log"),
    "assets/minecraft/textures/block/oak_log_top.png",
  );

  // Grass block biome tints must be clearly distinct across desert, forest, swamp, jungle, pale_garden, cherry_grove
  const desertGrass = palette.resolveVisual("minecraft:grass_block", "minecraft:desert");
  const forestGrass = palette.resolveVisual("minecraft:grass_block", "minecraft:forest");
  const swampGrass = palette.resolveVisual("minecraft:grass_block", "minecraft:swamp");
  const jungleGrass = palette.resolveVisual("minecraft:grass_block", "minecraft:jungle");
  const cherryGrass = palette.resolveVisual("minecraft:grass_block", "minecraft:cherry_grove");
  const paleGrass = palette.resolveVisual("minecraft:grass_block", "minecraft:pale_garden");

  assert.equal(desertGrass.kind, "solid");
  assert.ok(desertGrass.r > forestGrass.r + 30, `Desert grass should be warmer/yellower than forest (${desertGrass.r} vs ${forestGrass.r})`);
  assert.ok(forestGrass.g > swampGrass.g + 40, `Forest grass should be greener than murky swamp (${forestGrass.g} vs ${swampGrass.g})`);
  assert.ok(jungleGrass.g > desertGrass.g, `Jungle grass should be greener than desert (${jungleGrass.g} vs ${desertGrass.g})`);
  assert.notDeepEqual([cherryGrass.r, cherryGrass.g, cherryGrass.b], [paleGrass.r, paleGrass.g, paleGrass.b]);

  // Water biome tints: warm_ocean (turquoise) vs swamp (murky green) vs ocean (classic blue) vs frozen_ocean
  const warmWater = palette.resolveVisual("minecraft:water", "minecraft:warm_ocean");
  const swampWater = palette.resolveVisual("minecraft:water", "minecraft:swamp");
  const oceanWater = palette.resolveVisual("minecraft:water", "minecraft:ocean");
  assert.equal(warmWater.kind, "water");
  assert.ok(warmWater.g > oceanWater.g + 50, `warm_ocean should be much more turquoise than ocean (${warmWater.g} vs ${oceanWater.g})`);
  assert.ok(oceanWater.b > swampWater.b + 70, `ocean should be much bluer than swamp water (${oceanWater.b} vs ${swampWater.b})`);
  assert.equal(warmWater.topTexIndex, 0, "Water uses GPU Beer-Lambert shading, not static opaque atlas tile");

  // Dynamic oak_leaves varies by biome, while static birch/spruce/cherry leaves stay constant across biomes
  const oakDesert = palette.resolveVisual("minecraft:oak_leaves", "minecraft:desert");
  const oakForest = palette.resolveVisual("minecraft:oak_leaves", "minecraft:forest");
  assert.equal(oakDesert.kind, "foliage");
  assert.ok(oakDesert.r > oakForest.r + 40, "oak_leaves must vary by biome");

  const birchDesert = palette.resolveVisual("minecraft:birch_leaves", "minecraft:desert");
  const birchSwamp = palette.resolveVisual("minecraft:birch_leaves", "minecraft:swamp");
  assert.deepEqual([birchDesert.r, birchDesert.g, birchDesert.b], [birchSwamp.r, birchSwamp.g, birchSwamp.b]);

  const spruceDesert = palette.resolveVisual("minecraft:spruce_leaves", "minecraft:desert");
  const spruceJungle = palette.resolveVisual("minecraft:spruce_leaves", "minecraft:jungle");
  assert.deepEqual([spruceDesert.r, spruceDesert.g, spruceDesert.b], [spruceJungle.r, spruceJungle.g, spruceJungle.b]);

  const cherryDesert = palette.resolveVisual("minecraft:cherry_leaves", "minecraft:desert");
  const cherrySwamp = palette.resolveVisual("minecraft:cherry_leaves", "minecraft:swamp");
  assert.deepEqual([cherryDesert.r, cherryDesert.g, cherryDesert.b], [cherrySwamp.r, cherrySwamp.g, cherrySwamp.b]);
  assert.ok(cherryDesert.r > 220 && cherryDesert.b > 180, "cherry_leaves preserves pink pre-colored texture");

  // Leaf litter uses dryFoliage tint and varies across pale_garden vs swamp
  const litterPale = palette.resolveVisual("minecraft:leaf_litter", "minecraft:pale_garden");
  const litterSwamp = palette.resolveVisual("minecraft:leaf_litter", "minecraft:swamp");
  assert.notDeepEqual([litterPale.r, litterPale.g, litterPale.b], [litterSwamp.r, litterSwamp.g, litterSwamp.b]);

  // Custom resource pack overrides BOTH block texture color & colormap/grass.png
  const customStack = createSyntheticStack(
    {},
    {
      "assets/minecraft/textures/block/stone.png": makeSolidPng(240, 60, 190),
      "assets/minecraft/textures/colormap/grass.png": makeSolidPng(40, 220, 250, 255, 16, 16),
    },
  );
  const customPalette = buildWorldMapPalette(customStack);
  const customStone = customPalette.resolveVisual("minecraft:stone", "minecraft:plains");
  assert.deepEqual([customStone.r, customStone.g, customStone.b], [240, 60, 190]);

  const customPlainsGrass = customPalette.resolveVisual("minecraft:grass_block", "minecraft:plains");
  assert.ok(customPlainsGrass.b > 150 && customPlainsGrass.r < 60, "Custom colormap/grass.png must override climate-sampled grass tint");
});

test("D3-A1 palette: animated strip frame0 cropping into 16x16, RBTA binary round-trip, and maxLayers cap", () => {
  const stack = createSyntheticStack();
  const palette = buildWorldMapPalette(stack, { tileRes: 16, maxLayers: 1024 });
  const { topAtlas, topAtlasBinary } = palette;

  assert.equal(topAtlas.tileRes, 16);
  assert.ok(topAtlas.layerCount >= 5);
  assert.equal(topAtlas.rgbaBytes.byteLength, topAtlas.layerCount * 16 * 16 * 4);

  // Layer 0 reserved as dummy/flat zeros
  for (let i = 0; i < 16 * 16 * 4; i++) {
    assert.equal(topAtlas.rgbaBytes[i], 0, "Layer 0 must stay reserved/blank");
  }

  // Animated 16x64 prismarine strip must crop frame 0 (teal 64,180,172) without stretching frames 1..3 (crimson)
  const prismLayer = topAtlas.blockToLayer["minecraft:prismarine"];
  assert.ok(prismLayer && prismLayer > 0, "Expected prismarine layer in topAtlas");
  const prismOff = prismLayer * 16 * 16 * 4;
  for (let px = 0; px < 16 * 16; px++) {
    const o = prismOff + px * 4;
    assert.equal(topAtlas.rgbaBytes[o], 64);
    assert.equal(topAtlas.rgbaBytes[o + 1], 180);
    assert.equal(topAtlas.rgbaBytes[o + 2], 172);
    assert.equal(topAtlas.rgbaBytes[o + 3], 255);
  }

  // Animated sea_lantern with .png.mcmeta frames[0]={index:1} must extract cyan frame 1, NOT magenta frame 0!
  const seaLayer = topAtlas.blockToLayer["minecraft:sea_lantern"];
  assert.ok(seaLayer && seaLayer > 0);
  const seaOff = seaLayer * 16 * 16 * 4;
  assert.equal(topAtlas.rgbaBytes[seaOff], 185);
  assert.equal(topAtlas.rgbaBytes[seaOff + 1], 232);
  assert.equal(topAtlas.rgbaBytes[seaOff + 2], 224);

  // Verify exact 16-byte RBTA header + raw RGBA payload + round-trip via browser-safe codec
  assert.equal(topAtlasBinary.byteLength, WORLD_MAP_TOP_ATLAS_HEADER_BYTES + topAtlas.rgbaBytes.byteLength);
  assert.equal(new TextDecoder().decode(topAtlasBinary.subarray(0, 4)), "RBTA");
  const dv = new DataView(topAtlasBinary.buffer, topAtlasBinary.byteOffset, topAtlasBinary.byteLength);
  assert.equal(dv.getUint32(4, true), WORLD_MAP_TOP_ATLAS_VERSION);
  assert.equal(dv.getUint16(8, true), 16);
  assert.equal(dv.getUint16(10, true), topAtlas.layerCount);
  assert.equal(dv.getUint32(12, true), 0);

  const decoded = decodeWorldMapTopAtlasBinary(topAtlasBinary);
  assert.equal(decoded.tileRes, topAtlas.tileRes);
  assert.equal(decoded.layerCount, topAtlas.layerCount);
  assert.deepEqual(decoded.rgbaBytes, topAtlas.rgbaBytes);

  // Also test ArrayBuffer input and explicit encode/decode validation errors
  const reEncoded = encodeWorldMapTopAtlasBinary(decoded);
  assert.deepEqual(reEncoded, topAtlasBinary);
  const fromAb = decodeWorldMapTopAtlasBinary(
    reEncoded.buffer.slice(reEncoded.byteOffset, reEncoded.byteOffset + reEncoded.byteLength) as ArrayBuffer,
  );
  assert.equal(fromAb.layerCount, topAtlas.layerCount);

  assert.throws(() => decodeWorldMapTopAtlasBinary(new Uint8Array(8)), /Truncated/i);
  assert.throws(() => decodeWorldMapTopAtlasBinary(new Uint8Array(20)), /magic/i);
  const badVer = new Uint8Array(topAtlasBinary);
  new DataView(badVer.buffer).setUint32(4, 99, true);
  assert.throws(() => decodeWorldMapTopAtlasBinary(badVer), /version/i);
  assert.throws(() => decodeWorldMapTopAtlasBinary(topAtlasBinary.subarray(0, topAtlasBinary.byteLength - 4)), /Truncated/i);

  // Tight maxLayers cap gracefully leaves overflow blocks at topTexIndex=0 without losing flat RGB
  const tinyPalette = buildWorldMapPalette(stack, { tileRes: 16, maxLayers: 3 });
  assert.ok(tinyPalette.topAtlas.layerCount <= 3);
  const stoneTiny = tinyPalette.resolveVisual("minecraft:stone", "minecraft:plains");
  assert.equal(stoneTiny.r, 125);
});

test("D3-A1 palette: accurate emission table and block kind classification", () => {
  const stack = createSyntheticStack();
  const palette = buildWorldMapPalette(stack);

  // Core emissive blocks
  assert.equal(palette.resolveVisual("minecraft:torch", "minecraft:plains").emission, 14);
  assert.equal(palette.resolveVisual("minecraft:wall_torch", "minecraft:plains").emission, 14);
  assert.equal(palette.resolveVisual("minecraft:soul_torch", "minecraft:plains").emission, 10);
  assert.equal(palette.resolveVisual("minecraft:lantern", "minecraft:plains").emission, 15);
  assert.equal(palette.resolveVisual("minecraft:soul_lantern", "minecraft:plains").emission, 10);
  assert.equal(palette.resolveVisual("minecraft:sea_lantern", "minecraft:plains").emission, 15);
  assert.equal(palette.resolveVisual("minecraft:glowstone", "minecraft:plains").emission, 15);
  assert.equal(palette.resolveVisual("minecraft:shroomlight", "minecraft:plains").emission, 15);
  assert.equal(palette.resolveVisual("minecraft:lava", "minecraft:nether_wastes").emission, 15);
  assert.equal(palette.resolveVisual("minecraft:jack_o_lantern", "minecraft:plains").emission, 15);
  assert.equal(palette.resolveVisual("minecraft:beacon", "minecraft:plains").emission, 15);
  assert.equal(palette.resolveVisual("minecraft:end_rod", "minecraft:the_end").emission, 14);
  assert.equal(palette.resolveVisual("minecraft:fire", "minecraft:plains").emission, 15);
  assert.equal(palette.resolveVisual("minecraft:campfire", "minecraft:plains").emission, 15);
  assert.equal(palette.resolveVisual("minecraft:campfire", "minecraft:plains", { lit: "false" }).emission, 0);
  assert.equal(palette.resolveVisual("minecraft:magma_block", "minecraft:nether_wastes").emission, 3);
  assert.equal(palette.resolveVisual("minecraft:crying_obsidian", "minecraft:nether_wastes").emission, 10);
  assert.equal(palette.resolveVisual("minecraft:ochre_froglight", "minecraft:swamp").emission, 15);
  assert.equal(palette.resolveVisual("minecraft:verdant_froglight", "minecraft:swamp").emission, 15);
  assert.equal(palette.resolveVisual("minecraft:pearlescent_froglight", "minecraft:swamp").emission, 15);

  // Property-dependent redstone_lamp & copper_bulb tiers (15/12/8/4)
  assert.equal(palette.resolveVisual("minecraft:redstone_lamp", "minecraft:plains").emission, 0);
  assert.equal(palette.resolveVisual("minecraft:redstone_lamp", "minecraft:plains", { lit: "true" }).emission, 15);
  assert.equal(palette.resolveVisual("minecraft:copper_bulb", "minecraft:plains", { lit: "false" }).emission, 0);
  assert.equal(palette.resolveVisual("minecraft:copper_bulb", "minecraft:plains", { lit: "true" }).emission, 15);
  assert.equal(palette.resolveVisual("minecraft:exposed_copper_bulb", "minecraft:plains", { lit: "true" }).emission, 12);
  assert.equal(palette.resolveVisual("minecraft:weathered_copper_bulb", "minecraft:plains", { lit: "true" }).emission, 8);
  assert.equal(palette.resolveVisual("minecraft:oxidized_copper_bulb", "minecraft:plains", { lit: "true" }).emission, 4);
  assert.equal(resolveWorldMapBlockEmission("minecraft:waxed_weathered_copper_bulb", { lit: "true" }), 8);
  assert.equal(resolveWorldMapBlockEmission("minecraft:white_candle", { lit: "true", candles: "4" }), 12);
  assert.equal(resolveWorldMapBlockEmission("minecraft:stone"), 0);

  // Kind classification
  assert.equal(resolveWorldMapBlockKind("minecraft:air"), "air");
  assert.equal(resolveWorldMapBlockKind("minecraft:cave_air"), "air");
  assert.equal(resolveWorldMapBlockKind("minecraft:barrier"), "air");
  assert.equal(resolveWorldMapBlockKind("minecraft:water"), "water");
  assert.equal(resolveWorldMapBlockKind("minecraft:bubble_column"), "water");
  assert.equal(resolveWorldMapBlockKind("minecraft:blue_stained_glass"), "glass");
  assert.equal(resolveWorldMapBlockKind("minecraft:ice"), "glass");
  assert.equal(resolveWorldMapBlockKind("minecraft:seagrass"), "seagrass");
  assert.equal(resolveWorldMapBlockKind("minecraft:kelp_plant"), "seagrass");
  assert.equal(resolveWorldMapBlockKind("minecraft:oak_leaves"), "foliage");
  assert.equal(resolveWorldMapBlockKind("minecraft:stone"), "solid");
});

test("D3-A1 shaders & browser entry: GLSL 300 es invariants, shared Day/Night snippet, zero Node imports in browser.ts", () => {
  // All shaders begin cleanly with #version 300 es
  for (const src of [
    VOXEL_VERTEX_SHADER,
    VOXEL_FRAGMENT_SHADER,
    WORLD_MAP_HEADER_VERTEX_SHADER,
    WORLD_MAP_HEADER_FRAGMENT_SHADER,
    WORLD_MAP_TILE_VERTEX_SHADER,
    WORLD_MAP_TILE_FRAGMENT_SHADER,
  ]) {
    assert.ok(src.startsWith("#version 300 es\n"), "Shader must start with #version 300 es");
  }

  // Shared Day/Night snippet carries exact lighting identifiers and is embedded in BOTH 3D and 2D fragment shaders
  for (const token of ["uNightMix", "uNightTemp", "uDayLightMix", "nightAmbient", "glowTint", "warmGlow", "pow(bl, 1.32) * 1.18"]) {
    assert.ok(SHARED_DAY_NIGHT_LIGHTING_GLSL.includes(token), `SHARED_DAY_NIGHT_LIGHTING_GLSL missing ${token}`);
  }
  assert.ok(VOXEL_FRAGMENT_SHADER.includes(SHARED_DAY_NIGHT_LIGHTING_GLSL));
  assert.ok(WORLD_MAP_TILE_FRAGMENT_SHADER.includes(SHARED_DAY_NIGHT_LIGHTING_GLSL));

  // Verify every required 2D tile shader uniform & feature formula
  for (const token of [
    "uniform sampler2D uColorTex;",
    "uniform isampler2D uHeightTex;",
    "uniform sampler2D uLightTex;",
    "uniform usampler2D uTopTexMeta;",
    "uniform sampler2DArray uTopTexArray;",
    "uniform usampler2D uEligTex;",
    "uniform float uTileSize;",
    "uniform float uZoomLevel;",
    "uniform float uPxPerBlock;",
    "uniform float uHasTopAtlas;",
    "uniform float uNightMix;",
    "uniform float uNightTemp;",
    "uniform float uDayLightMix;",
    "uniform float uDimensionHasSkyLight;",
    "uniform float uShowEligibility;",
    "uniform int uOverlayMode;",
    "exp(-vec3(0.14, 0.075, 0.045) * depth)",
    "smoothstep(4.0, 12.0, uPxPerBlock)",
    "contactAo",
    "elig == 2u",
    "elig == 3u",
    "dFdx(texelPos)",
    "dFdy(texelPos)",
    "texture(uColorTex, vTexCoord)",
    "texelFetch(uColorTex, p, 0)",
    "texelsPerFrag > 1.02",
    "mipSample.rgb / mipSample.a",
  ]) {
    assert.ok(WORLD_MAP_TILE_FRAGMENT_SHADER.includes(token), `WORLD_MAP_TILE_FRAGMENT_SHADER missing ${token}`);
  }

  // Verify uniform control flow invariant: derivatives & hardware Mipmap texture() occur strictly BEFORE discard
  const discardIdx = WORLD_MAP_TILE_FRAGMENT_SHADER.indexOf("discard;");
  const dFdxIdx = WORLD_MAP_TILE_FRAGMENT_SHADER.indexOf("dFdx(texelPos)");
  const dFdyIdx = WORLD_MAP_TILE_FRAGMENT_SHADER.indexOf("dFdy(texelPos)");
  const mipTexIdx = WORLD_MAP_TILE_FRAGMENT_SHADER.indexOf("texture(uColorTex, vTexCoord)");
  const exactFetchIdx = WORLD_MAP_TILE_FRAGMENT_SHADER.indexOf("texelFetch(uColorTex, p, 0)");
  const unpremulIdx = WORLD_MAP_TILE_FRAGMENT_SHADER.indexOf("mipSample.rgb / mipSample.a");
  assert.ok(discardIdx > 0, "Expected discard in WORLD_MAP_TILE_FRAGMENT_SHADER");
  assert.ok(dFdxIdx >= 0 && dFdxIdx < discardIdx, "dFdx must run in uniform control flow before discard");
  assert.ok(dFdyIdx >= 0 && dFdyIdx < discardIdx, "dFdy must run in uniform control flow before discard");
  assert.ok(mipTexIdx >= 0 && mipTexIdx < discardIdx, "texture(uColorTex, vTexCoord) must run in uniform control flow before discard");
  assert.ok(exactFetchIdx >= 0 && exactFetchIdx < discardIdx, "texelFetch(uColorTex, p, 0) must run before discard");
  assert.ok(unpremulIdx > discardIdx, "Void-edge un-premultiplication should run after discard on surviving fragments");

  // Verify WORLD_MAP_TILE_UNIFORMS remains 100% intact (zero breaking uniform changes)
  assert.deepEqual(WORLD_MAP_TILE_UNIFORMS, {
    rectNdc: "uRectNdc",
    colorTex: "uColorTex",
    heightTex: "uHeightTex",
    lightTex: "uLightTex",
    topTexMeta: "uTopTexMeta",
    topTexArray: "uTopTexArray",
    eligTex: "uEligTex",
    tileSize: "uTileSize",
    zoomLevel: "uZoomLevel",
    pxPerBlock: "uPxPerBlock",
    hasTopAtlas: "uHasTopAtlas",
    nightMix: "uNightMix",
    nightTemp: "uNightTemp",
    dayLightMix: "uDayLightMix",
    dimensionHasSkyLight: "uDimensionHasSkyLight",
    showEligibility: "uShowEligibility",
    overlayMode: "uOverlayMode",
  });

  // Browser entry re-exports 2D shaders & RBTA binary codec with ZERO Node.js imports
  assert.equal(browserEntry.SHARED_DAY_NIGHT_LIGHTING_GLSL, SHARED_DAY_NIGHT_LIGHTING_GLSL);
  assert.equal(browserEntry.WORLD_MAP_HEADER_FRAGMENT_SHADER, WORLD_MAP_HEADER_FRAGMENT_SHADER);
  assert.equal(browserEntry.WORLD_MAP_TILE_FRAGMENT_SHADER, WORLD_MAP_TILE_FRAGMENT_SHADER);
  assert.equal(typeof browserEntry.encodeWorldMapTopAtlasBinary, "function");
  assert.equal(typeof browserEntry.decodeWorldMapTopAtlasBinary, "function");

  const distDir = path.resolve(import.meta.dirname, "..");
  for (const rel of ["browser.js", "shaders.js", "world-map-shaders.js", "dda-raycast.js", "scene-binary.js"]) {
    const jsText = fs.readFileSync(path.join(distDir, rel), "utf8");
    assert.equal(/["']node:/.test(jsText), false, `${rel} must NOT contain any node:* import!`);
    assert.equal(/playwright/.test(jsText), false, `${rel} must NOT import playwright!`);
  }
});

test("D3-A1 WebGL2 real compilation & draw smoke: VOXEL, WORLD_MAP_HEADER, and WORLD_MAP_TILE programs compile and render cleanly", async (t) => {
  const execPath = detectLocalBrowserPathOrNull();
  if (!execPath) {
    t.skip("No local Chromium/Edge executable available for live WebGL2 shader compile test");
    return;
  }

  const browser = await chromium.launch({
    executablePath: execPath,
    headless: true,
    args: [
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      "--ignore-gpu-blocklist",
      "--no-sandbox",
    ],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 64, height: 64 } });
    const result = await page.evaluate(
      (shaders) => {
        const doc = (globalThis as unknown as { document: { createElement(tag: string): any } }).document;
        const canvas = doc.createElement("canvas");
        canvas.width = 32;
        canvas.height = 32;
        const gl = canvas.getContext("webgl2", { preserveDrawingBuffer: true });
        if (!gl) return { ok: false as const, error: "WebGL2 context unavailable" };

        const compileAndLink = (name: string, vsSrc: string, fsSrc: string) => {
          const vs = gl.createShader(gl.VERTEX_SHADER)!;
          gl.shaderSource(vs, vsSrc);
          gl.compileShader(vs);
          if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
            return { ok: false as const, error: `${name} VS: ${gl.getShaderInfoLog(vs)}` };
          }
          const fs = gl.createShader(gl.FRAGMENT_SHADER)!;
          gl.shaderSource(fs, fsSrc);
          gl.compileShader(fs);
          if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
            return { ok: false as const, error: `${name} FS: ${gl.getShaderInfoLog(fs)}` };
          }
          const prog = gl.createProgram()!;
          gl.attachShader(prog, vs);
          gl.attachShader(prog, fs);
          gl.linkProgram(prog);
          if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
            return { ok: false as const, error: `${name} LINK: ${gl.getProgramInfoLog(prog)}` };
          }
          return { ok: true as const, prog };
        };

        const rVoxel = compileAndLink("VOXEL", shaders.voxelVs, shaders.voxelFs);
        if (!rVoxel.ok) return rVoxel;
        const rHeader = compileAndLink("HEADER", shaders.headerVs, shaders.headerFs);
        if (!rHeader.ok) return rHeader;
        const rTile = compileAndLink("TILE", shaders.tileVs, shaders.tileFs);
        if (!rTile.ok) return rTile;

        // Smoke-render a tiny 4x4 tile comparing Day vs Night + Water vs Land + Biome-tinted layer + Eligibility hatching
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        const prog = rTile.prog!;
        gl.useProgram(prog);

        const vao = gl.createVertexArray();
        gl.bindVertexArray(vao);
        const vbo = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

        const S = 4;
        const colorData = new Uint8Array(S * S * 4);
        const heightData = new Int16Array(S * S * 2);
        const lightData = new Uint8Array(S * S * 2);
        const topMeta = new Uint16Array(S * S);
        for (let i = 0; i < S * S; i++) {
          const isWater = i >= 8;
          const isGrassCell = i === 1;
          colorData[i * 4] = isWater ? 190 : isGrassCell ? 70 : 120;
          colorData[i * 4 + 1] = isWater ? 180 : isGrassCell ? 195 : 175;
          colorData[i * 4 + 2] = isWater ? 140 : isGrassCell ? 60 : 95;
          colorData[i * 4 + 3] = 255;
          heightData[i * 2] = 64;
          heightData[i * 2 + 1] = isWater ? 48 : 64; // 16-block deep water on bottom half
          lightData[i * 2] = i === 0 ? 255 : 0; // bright torch at (0,0)
          lightData[i * 2 + 1] = 255; // full sky light
          topMeta[i] = isWater ? 0 : isGrassCell ? 2 : 1;
        }

        const bindTex = (unit: number, target: number) => {
          const t = gl.createTexture();
          gl.activeTexture(gl.TEXTURE0 + unit);
          gl.bindTexture(target, t);
          gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
          gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
          return t;
        };

        bindTex(0, gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, S, S, 0, gl.RGBA, gl.UNSIGNED_BYTE, colorData);

        bindTex(1, gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG16I, S, S, 0, gl.RG_INTEGER, gl.SHORT, heightData);

        bindTex(2, gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, S, S, 0, gl.RG, gl.UNSIGNED_BYTE, lightData);

        bindTex(3, gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16UI, S, S, 0, gl.RED_INTEGER, gl.UNSIGNED_SHORT, topMeta);

        bindTex(4, gl.TEXTURE_2D_ARRAY);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        // 3 layers (2x2): layer 0 empty, layer 1 direct RGB (200,160,90,a=255), layer 2 biome-tinted sentinel (128,128,128,a=254)
        const atlasPx = new Uint8Array(2 * 2 * 3 * 4);
        for (let i = 4; i < 8; i++) {
          atlasPx[i * 4] = 200; atlasPx[i * 4 + 1] = 160; atlasPx[i * 4 + 2] = 90; atlasPx[i * 4 + 3] = 255;
        }
        for (let i = 8; i < 12; i++) {
          atlasPx[i * 4] = 128; atlasPx[i * 4 + 1] = 128; atlasPx[i * 4 + 2] = 128; atlasPx[i * 4 + 3] = 254;
        }
        gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, 2, 2, 3, 0, gl.RGBA, gl.UNSIGNED_BYTE, atlasPx);

        bindTex(5, gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8UI, 2, 2, 0, gl.RED_INTEGER, gl.UNSIGNED_BYTE, new Uint8Array([1, 2, 3, 1]));

        gl.uniform4f(gl.getUniformLocation(prog, "uRectNdc"), -1, 1, 2, -2);
        gl.uniform1i(gl.getUniformLocation(prog, "uColorTex"), 0);
        gl.uniform1i(gl.getUniformLocation(prog, "uHeightTex"), 1);
        gl.uniform1i(gl.getUniformLocation(prog, "uLightTex"), 2);
        gl.uniform1i(gl.getUniformLocation(prog, "uTopTexMeta"), 3);
        gl.uniform1i(gl.getUniformLocation(prog, "uTopTexArray"), 4);
        gl.uniform1i(gl.getUniformLocation(prog, "uEligTex"), 5);
        gl.uniform1f(gl.getUniformLocation(prog, "uTileSize"), S);
        gl.uniform1f(gl.getUniformLocation(prog, "uZoomLevel"), 1.0);
        gl.uniform1f(gl.getUniformLocation(prog, "uPxPerBlock"), 16.0);
        gl.uniform1f(gl.getUniformLocation(prog, "uHasTopAtlas"), 1.0);
        gl.uniform1f(gl.getUniformLocation(prog, "uNightTemp"), 0.0);
        gl.uniform1f(gl.getUniformLocation(prog, "uDayLightMix"), 0.0);
        gl.uniform1f(gl.getUniformLocation(prog, "uDimensionHasSkyLight"), 1.0);
        gl.uniform1f(gl.getUniformLocation(prog, "uShowEligibility"), 1.0);
        gl.uniform1i(gl.getUniformLocation(prog, "uOverlayMode"), 0);

        // Draw Day
        gl.viewport(0, 0, 32, 32);
        gl.uniform1f(gl.getUniformLocation(prog, "uNightMix"), 0.0);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        const dayPx = new Uint8Array(32 * 32 * 4);
        gl.readPixels(0, 0, 32, 32, gl.RGBA, gl.UNSIGNED_BYTE, dayPx);

        // Draw Night
        gl.uniform1f(gl.getUniformLocation(prog, "uNightMix"), 1.0);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        const nightPx = new Uint8Array(32 * 32 * 4);
        gl.readPixels(0, 0, 32, 32, gl.RGBA, gl.UNSIGNED_BYTE, nightPx);

        // Also smoke-draw WORLD_MAP_HEADER program with a 32x32 presence bitmap
        const headerProg = rHeader.prog!;
        gl.useProgram(headerProg);
        bindTex(6, gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        const pres = new Uint8Array(32 * 32);
        pres.fill(1, 0, 512); // north half populated, south half empty
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8UI, 32, 32, 0, gl.RED_INTEGER, gl.UNSIGNED_BYTE, pres);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.uniform4f(gl.getUniformLocation(headerProg, "uRectNdc"), -1, 1, 2, -2);
        gl.uniform1i(gl.getUniformLocation(headerProg, "uPresenceTex"), 6);
        gl.uniform1f(gl.getUniformLocation(headerProg, "uNightMix"), 0.0);
        gl.uniform1f(gl.getUniformLocation(headerProg, "uShowGrid"), 1.0);
        gl.uniform1f(gl.getUniformLocation(headerProg, "uPxPerChunk"), 8.0);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        const hdrPx = new Uint8Array(32 * 32 * 4);
        gl.readPixels(0, 0, 32, 32, gl.RGBA, gl.UNSIGNED_BYTE, hdrPx);

        // Live WebGL2 Mipmap verification on a 16x16 tile with gl.generateMipmap + LINEAR_MIPMAP_LINEAR:
        //  - x=0..7: 1x1 checkerboard (240 vs 20) -> minification averages smoothly (~130), magnification stays sharp (240 / 20)
        //  - x=8..9 & x=12..15: void (0,0,0,0, surfaceY=-32768)
        //  - x=10..11: solid bright gold (220,200,80,255) -> half-void 4x4 mip block un-premultiplies cleanly with zero black fringe!
        gl.useProgram(prog);
        const M = 16;
        const mipColor = new Uint8Array(M * M * 4);
        const mipHeight = new Int16Array(M * M * 2);
        const mipLight = new Uint8Array(M * M * 2);
        const mipTopMeta = new Uint16Array(M * M);
        for (let y = 0; y < M; y++) {
          for (let x = 0; x < M; x++) {
            const idx = y * M + x;
            mipLight[idx * 2] = 0;
            mipLight[idx * 2 + 1] = 255;
            mipTopMeta[idx] = 0;
            if (x < 8) {
              const v = ((x + y) & 1) === 0 ? 240 : 20;
              mipColor[idx * 4] = v;
              mipColor[idx * 4 + 1] = v;
              mipColor[idx * 4 + 2] = v;
              mipColor[idx * 4 + 3] = 255;
              mipHeight[idx * 2] = 64;
              mipHeight[idx * 2 + 1] = 64;
            } else if (x === 10 || x === 11) {
              mipColor[idx * 4] = 220;
              mipColor[idx * 4 + 1] = 200;
              mipColor[idx * 4 + 2] = 80;
              mipColor[idx * 4 + 3] = 255;
              mipHeight[idx * 2] = 64;
              mipHeight[idx * 2 + 1] = 64;
            } else {
              mipColor[idx * 4] = 0;
              mipColor[idx * 4 + 1] = 0;
              mipColor[idx * 4 + 2] = 0;
              mipColor[idx * 4 + 3] = 0;
              mipHeight[idx * 2] = -32768;
              mipHeight[idx * 2 + 1] = -32768;
            }
          }
        }

        bindTex(0, gl.TEXTURE_2D);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, M, M, 0, gl.RGBA, gl.UNSIGNED_BYTE, mipColor);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR); // deliberate LINEAR to prove magnification still uses texelFetch!

        bindTex(1, gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG16I, M, M, 0, gl.RG_INTEGER, gl.SHORT, mipHeight);

        bindTex(2, gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, M, M, 0, gl.RG, gl.UNSIGNED_BYTE, mipLight);

        bindTex(3, gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16UI, M, M, 0, gl.RED_INTEGER, gl.UNSIGNED_SHORT, mipTopMeta);

        gl.uniform4f(gl.getUniformLocation(prog, "uRectNdc"), -1, 1, 2, -2);
        gl.uniform1f(gl.getUniformLocation(prog, "uTileSize"), M);
        gl.uniform1f(gl.getUniformLocation(prog, "uPxPerBlock"), 1.0);
        gl.uniform1f(gl.getUniformLocation(prog, "uHasTopAtlas"), 0.0);
        gl.uniform1f(gl.getUniformLocation(prog, "uNightMix"), 0.0);
        gl.uniform1f(gl.getUniformLocation(prog, "uDayLightMix"), 0.0);
        gl.uniform1f(gl.getUniformLocation(prog, "uShowEligibility"), 0.0);
        gl.uniform1i(gl.getUniformLocation(prog, "uOverlayMode"), 1); // shade-off: pure baseColor passthrough

        // 1) Minification draw: 16x16 tile into 4x4 viewport (texelsPerFrag = 4.0 > 1.02)
        gl.viewport(0, 0, 4, 4);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        const minPx = new Uint8Array(4 * 4 * 4);
        gl.readPixels(0, 0, 4, 4, gl.RGBA, gl.UNSIGNED_BYTE, minPx);

        // 2) Magnification draw: 16x16 tile into 32x32 viewport (texelsPerFrag = 0.5 <= 1.02)
        gl.viewport(0, 0, 32, 32);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        const magPx = new Uint8Array(32 * 32 * 4);
        gl.readPixels(0, 0, 32, 32, gl.RGBA, gl.UNSIGNED_BYTE, magPx);

        const glErr: number = gl.getError();
        // Sample land pixel near (0,0) -> x=4,y=28; biome-tinted grass at (1,0) -> x=12,y=28; deep water at (3,3) -> x=28,y=4
        const landOff = (28 * 32 + 4) * 4;
        const grassOff = (28 * 32 + 12) * 4;
        const waterOff = (4 * 32 + 28) * 4;
        const hdrPopOff = (28 * 32 + 16) * 4;
        const hdrEmptyOff = (4 * 32 + 16) * 4;
        // Minification samples in 4x4 viewport: col 0 = checkerboard, col 2 = half-void gold edge, col 3 = pure void
        const minCheckerOff = (2 * 4 + 0) * 4;
        const minVoidEdgeOff = (2 * 4 + 2) * 4;
        const minVoidOff = (2 * 4 + 3) * 4;
        // Magnification samples in 32x32 viewport at top row (y=31 -> texel y=0): x=1 -> texel(0,0)=240, x=2 -> texel(1,0)=20
        const magBrightOff = (31 * 32 + 1) * 4;
        const magDarkOff = (31 * 32 + 2) * 4;
        return {
          ok: glErr === gl.NO_ERROR,
          glErr,
          dayLand: [dayPx[landOff] ?? 0, dayPx[landOff + 1] ?? 0, dayPx[landOff + 2] ?? 0] as [number, number, number],
          dayGrass: [dayPx[grassOff] ?? 0, dayPx[grassOff + 1] ?? 0, dayPx[grassOff + 2] ?? 0] as [number, number, number],
          nightLand: [nightPx[landOff] ?? 0, nightPx[landOff + 1] ?? 0, nightPx[landOff + 2] ?? 0] as [number, number, number],
          dayWater: [dayPx[waterOff] ?? 0, dayPx[waterOff + 1] ?? 0, dayPx[waterOff + 2] ?? 0] as [number, number, number],
          hdrPopAlpha: hdrPx[hdrPopOff + 3] ?? 0,
          hdrEmptyAlpha: hdrPx[hdrEmptyOff + 3] ?? 0,
          minChecker: [minPx[minCheckerOff] ?? 0, minPx[minCheckerOff + 1] ?? 0, minPx[minCheckerOff + 2] ?? 0] as [number, number, number],
          minVoidEdge: [minPx[minVoidEdgeOff] ?? 0, minPx[minVoidEdgeOff + 1] ?? 0, minPx[minVoidEdgeOff + 2] ?? 0] as [number, number, number],
          minVoidAlpha: minPx[minVoidOff + 3] ?? 0,
          magBright: [magPx[magBrightOff] ?? 0, magPx[magBrightOff + 1] ?? 0, magPx[magBrightOff + 2] ?? 0] as [number, number, number],
          magDark: [magPx[magDarkOff] ?? 0, magPx[magDarkOff + 1] ?? 0, magPx[magDarkOff + 2] ?? 0] as [number, number, number],
        };
      },
      {
        voxelVs: VOXEL_VERTEX_SHADER,
        voxelFs: VOXEL_FRAGMENT_SHADER,
        headerVs: WORLD_MAP_HEADER_VERTEX_SHADER,
        headerFs: WORLD_MAP_HEADER_FRAGMENT_SHADER,
        tileVs: WORLD_MAP_TILE_VERTEX_SHADER,
        tileFs: WORLD_MAP_TILE_FRAGMENT_SHADER,
      },
    );

    assert.equal(result.ok, true, `WebGL2 compile/draw failed: ${JSON.stringify(result)}`);
    assert.ok("dayLand" in result && "dayGrass" in result && "nightLand" in result && "dayWater" in result);
    const r = result;
    // Deep water (depth=16) shifts strongly blue via Beer-Lambert absorption (B > R)
    assert.ok(r.dayWater[2] > r.dayWater[0] + 35, `Expected Beer-Lambert deep water B > R, got ${JSON.stringify(r.dayWater)}`);
    // Feature A textured land (atlas RGB 200,160,90) should render warm at pxPerBlock=16 in Day
    assert.ok(r.dayLand[0] > 150 && r.dayLand[0] > r.dayLand[2], `Expected Feature A top atlas color on Day land, got ${JSON.stringify(r.dayLand)}`);
    // Biome-tinted layer (alpha=254) preserves vibrant green baseColor (70,195,60) rather than washing to gray!
    assert.ok(r.dayGrass[1] > r.dayGrass[0] + 80 && r.dayGrass[1] > r.dayGrass[2] + 80, `Expected biome-tinted grass layer to stay green, got ${JSON.stringify(r.dayGrass)}`);
    // Torch-lit land in Night stays warmly lit (not crushed to pure black)
    assert.ok(r.nightLand[0] > 80, `Expected torch-lit land in Night to stay warmly illuminated, got ${JSON.stringify(r.nightLand)}`);
    // Header shader draws populated north half and discards empty south half cleanly
    assert.ok(r.hdrPopAlpha > 200, `Expected populated header chunk alpha > 200, got ${r.hdrPopAlpha}`);
    assert.equal(r.hdrEmptyAlpha, 0, `Expected ungenerated header chunk discarded (alpha=0), got ${r.hdrEmptyAlpha}`);
    // Minification: 1x1 checkerboard (240/20) averages smoothly via hardware Mipmap (~130) instead of raw 20 or 240 moire
    assert.ok(
      r.minChecker[0] >= 105 && r.minChecker[0] <= 155,
      `Expected mipmapped checkerboard average ~130 during minification, got ${JSON.stringify(r.minChecker)}`,
    );
    // Minification at void boundary: un-premultiplying mipSample.rgb / mipSample.a restores full gold (220,200,80) with zero black fringe
    assert.ok(
      r.minVoidEdge[0] >= 200 && r.minVoidEdge[1] >= 180 && r.minVoidEdge[2] >= 65 && r.minVoidEdge[2] <= 95,
      `Expected un-premultiplied void-edge gold ~(220,200,80) with no dark fringe, got ${JSON.stringify(r.minVoidEdge)}`,
    );
    // Void cells remain pixel-exact discarded
    assert.equal(r.minVoidAlpha, 0, `Expected pure void cell discarded during minification, got alpha=${r.minVoidAlpha}`);
    // Magnification (texelsPerFrag <= 1.02): texelFetch keeps razor-sharp block edges (240 vs 20) even with MAG_FILTER=LINEAR
    assert.deepEqual(r.magBright, [240, 240, 240], `Expected razor-sharp magnified bright texel, got ${JSON.stringify(r.magBright)}`);
    assert.deepEqual(r.magDark, [20, 20, 20], `Expected razor-sharp magnified dark texel, got ${JSON.stringify(r.magDark)}`);
  } finally {
    await browser.close();
  }
});

test("D3-A1 palette: real cached vanilla 1.21.11 stack packs within <=1024 layers with realistic biome tints", (t) => {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) {
    t.skip("LOCALAPPDATA unavailable");
    return;
  }
  const cacheDir = path.join(localAppData, "Renoblock", "vanilla-assets");
  if (!fs.existsSync(cacheDir)) {
    t.skip("No local cached vanilla assets");
    return;
  }
  const zipFile = fs.readdirSync(cacheDir).find((f) => f.startsWith("1.21.11_") && f.endsWith(".zip"));
  if (!zipFile) {
    t.skip("No cached 1.21.11 vanilla zip");
    return;
  }

  const stack = createResourceStack(path.join(cacheDir, zipFile));
  const palette = buildWorldMapPalette(stack, { tileRes: 16, maxLayers: 1024 });

  assert.ok(palette.topAtlas.layerCount > 100 && palette.topAtlas.layerCount <= 1024, `Unexpected layerCount=${palette.topAtlas.layerCount}`);
  assert.ok(palette.topAtlasBinary.byteLength <= 1024 * 16 * 16 * 4 + 16, "Top atlas VRAM payload should stay <= ~1 MiB");

  const grassPlains = palette.resolveVisual("minecraft:grass_block", "minecraft:plains");
  const grassDesert = palette.resolveVisual("minecraft:grass_block", "minecraft:desert");
  const grassSwamp = palette.resolveVisual("minecraft:grass_block", "minecraft:swamp");
  assert.ok(grassPlains.topTexIndex > 0);
  assert.ok(grassDesert.r > grassPlains.r && grassPlains.g > grassSwamp.g);

  const waterWarm = palette.resolveVisual("minecraft:water", "minecraft:warm_ocean");
  const waterSwamp = palette.resolveVisual("minecraft:water", "minecraft:swamp");
  assert.ok(waterWarm.b > waterSwamp.b + 40 && waterWarm.g > waterSwamp.g + 30);
});
