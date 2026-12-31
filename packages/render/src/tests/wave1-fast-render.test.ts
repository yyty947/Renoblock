import assert from "node:assert/strict";
import test from "node:test";
import { performance } from "node:perf_hooks";
import { encode as encodePng } from "fast-png";
import {
  makeBlockState,
  voxelIndex,
  VoxelPresence,
  type BlockStateSpec,
  type Bounds3,
  type CanonicalVoxelIR,
} from "@renoblock/contracts";
import { extractHardFactSkeleton } from "@renoblock/core";
import {
  buildCustomViewPanelSpec,
  buildPackOklabLookup,
  buildSceneMeshes,
  detectLocalBrowserPathOrNull,
  oklabDeltaE,
  PersistentWebGLRenderer,
  renderCustomViewBatch,
  renderCustomViews,
  resolveClipBoundsIntersection,
  rgbToOklab,
  type PackAssetLayer,
  type PackedMeshBuffers,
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

function createSyntheticStack(
  vanillaExtra: Record<string, Uint8Array> = {},
  customExtra: Record<string, Uint8Array> = {},
): ResolvedResourceStack {
  const cubeAll = new TextEncoder().encode(
    JSON.stringify({
      elements: [
        {
          from: [0, 0, 0],
          to: [16, 16, 16],
          faces: {
            down: { texture: "#all", cullface: "down" },
            up: { texture: "#all", cullface: "up" },
            north: { texture: "#all", cullface: "north" },
            south: { texture: "#all", cullface: "south" },
            west: { texture: "#all", cullface: "west" },
            east: { texture: "#all", cullface: "east" },
          },
        },
      ],
    }),
  );
  const slabBottomModel = new TextEncoder().encode(
    JSON.stringify({
      elements: [
        {
          from: [0, 0, 0],
          to: [16, 8, 16],
          faces: {
            down: { texture: "#all", cullface: "down" },
            up: { texture: "#all" },
            north: { texture: "#all", cullface: "north" },
            south: { texture: "#all", cullface: "south" },
            west: { texture: "#all", cullface: "west" },
            east: { texture: "#all", cullface: "east" },
          },
        },
      ],
    }),
  );
  const slabTopModel = new TextEncoder().encode(
    JSON.stringify({
      elements: [
        {
          from: [0, 8, 0],
          to: [16, 16, 16],
          faces: {
            down: { texture: "#all" },
            up: { texture: "#all", cullface: "up" },
            north: { texture: "#all", cullface: "north" },
            south: { texture: "#all", cullface: "south" },
            west: { texture: "#all", cullface: "west" },
            east: { texture: "#all", cullface: "east" },
          },
        },
      ],
    }),
  );
  const stairModel = new TextEncoder().encode(
    JSON.stringify({
      elements: [
        {
          from: [0, 0, 0],
          to: [16, 8, 16],
          faces: {
            down: { texture: "#all", cullface: "down" },
            up: { texture: "#all" },
            north: { texture: "#all", cullface: "north" },
            south: { texture: "#all", cullface: "south" },
            west: { texture: "#all", cullface: "west" },
            east: { texture: "#all", cullface: "east" },
          },
        },
        {
          from: [0, 8, 0],
          to: [16, 16, 8],
          faces: {
            up: { texture: "#all", cullface: "up" },
            north: { texture: "#all", cullface: "north" },
            south: { texture: "#all" },
            west: { texture: "#all", cullface: "west" },
            east: { texture: "#all", cullface: "east" },
          },
        },
      ],
    }),
  );
  const fencePostModel = new TextEncoder().encode(
    JSON.stringify({
      elements: [
        {
          from: [6, 0, 6],
          to: [10, 16, 10],
          faces: {
            down: { texture: "#all", cullface: "down" },
            up: { texture: "#all", cullface: "up" },
            north: { texture: "#all" },
            south: { texture: "#all" },
            west: { texture: "#all" },
            east: { texture: "#all" },
          },
        },
      ],
    }),
  );

  const mkCubeBs = (name: string) =>
    new TextEncoder().encode(JSON.stringify({ variants: { "": { model: `minecraft:block/${name}` } } }));
  const mkCubeModel = (name: string, tex = name) =>
    new TextEncoder().encode(
      JSON.stringify({ parent: "minecraft:block/cube_all", textures: { all: `minecraft:block/${tex}` } }),
    );

  const vanillaFiles = new Map<string, Uint8Array>([
    ["assets/minecraft/models/block/cube_all.json", cubeAll],
    ["assets/minecraft/models/block/slab_bottom.json", slabBottomModel],
    ["assets/minecraft/models/block/slab_top.json", slabTopModel],
    ["assets/minecraft/models/block/stair_simple.json", stairModel],
    ["assets/minecraft/models/block/fence_post.json", fencePostModel],

    ["assets/minecraft/blockstates/stone.json", mkCubeBs("stone")],
    ["assets/minecraft/models/block/stone.json", mkCubeModel("stone")],
    ["assets/minecraft/textures/block/stone.png", makeSolidPng(115, 115, 115)],

    ["assets/minecraft/blockstates/oak_planks.json", mkCubeBs("oak_planks")],
    ["assets/minecraft/models/block/oak_planks.json", mkCubeModel("oak_planks")],
    ["assets/minecraft/textures/block/oak_planks.png", makeSolidPng(168, 132, 82)],

    ["assets/minecraft/blockstates/sea_lantern.json", mkCubeBs("sea_lantern")],
    ["assets/minecraft/models/block/sea_lantern.json", mkCubeModel("sea_lantern")],
    ["assets/minecraft/textures/block/sea_lantern.png", makeSolidPng(210, 238, 235)],

    ["assets/minecraft/blockstates/blue_stained_glass.json", mkCubeBs("blue_stained_glass")],
    ["assets/minecraft/models/block/blue_stained_glass.json", mkCubeModel("blue_stained_glass")],
    ["assets/minecraft/textures/block/blue_stained_glass.png", makeSolidPng(60, 95, 220, 140)],

    ["assets/minecraft/blockstates/oak_slab.json", new TextEncoder().encode(JSON.stringify({ variants: { "type=bottom": { model: "minecraft:block/oak_slab" }, "type=top": { model: "minecraft:block/oak_slab_top" }, "type=double": { model: "minecraft:block/oak_planks" } } }))],
    ["assets/minecraft/models/block/oak_slab.json", new TextEncoder().encode(JSON.stringify({ parent: "minecraft:block/slab_bottom", textures: { all: "minecraft:block/oak_planks" } }))],
    ["assets/minecraft/models/block/oak_slab_top.json", new TextEncoder().encode(JSON.stringify({ parent: "minecraft:block/slab_top", textures: { all: "minecraft:block/oak_planks" } }))],

    ["assets/minecraft/blockstates/oak_stairs.json", new TextEncoder().encode(JSON.stringify({ variants: { "": { model: "minecraft:block/oak_stairs" } } }))],
    ["assets/minecraft/models/block/oak_stairs.json", new TextEncoder().encode(JSON.stringify({ parent: "minecraft:block/stair_simple", textures: { all: "minecraft:block/oak_planks" } }))],

    ["assets/minecraft/blockstates/oak_fence.json", new TextEncoder().encode(JSON.stringify({ variants: { "": { model: "minecraft:block/oak_fence" } } }))],
    ["assets/minecraft/models/block/oak_fence.json", new TextEncoder().encode(JSON.stringify({ parent: "minecraft:block/fence_post", textures: { all: "minecraft:block/oak_planks" } }))],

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
    vanilla: { label: "vanilla_test", files: vanillaFiles },
    customPacks,
    mergedFiles,
    overriddenPaths,
  };
}

function makeIR(
  size: { x: number; y: number; z: number },
  blocks: Array<{ x: number; y: number; z: number; spec: BlockStateSpec }>,
): CanonicalVoxelIR {
  const vol = size.x * size.y * size.z;
  const presence = new Uint8Array(vol).fill(VoxelPresence.AIR);
  const palette: BlockStateSpec[] = [makeBlockState("minecraft:air")];
  const palMap = new Map<string, number>([["minecraft:air", 0]]);
  const paletteIndices = new Uint16Array(vol);

  for (const b of blocks) {
    let pi = palMap.get(b.spec.stateStr);
    if (pi === undefined) {
      pi = palette.length;
      palette.push(b.spec);
      palMap.set(b.spec.stateStr, pi);
    }
    const idx = voxelIndex(b.x, b.y, b.z, size);
    presence[idx] = VoxelPresence.BLOCK;
    paletteIndices[idx] = pi;
  }

  return {
    edition: "java",
    versionId: "1.21.11",
    dataVersion: 4671,
    size,
    palette,
    presence,
    paletteIndices,
    originalFrame: {
      format: "litematic",
      sourceDataVersion: 4671,
      regionName: "wave1_fast_render_test",
      originalPosition: { x: 0, y: 0, z: 0 },
      originalSignedSize: size,
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    sidecar: { blockEntities: [], entities: [], pendingBlockTicks: [], pendingFluidTicks: [] },
  };
}

interface QuadSignature {
  readonly key: string;
  readonly lights: string;
  readonly colors: string;
}

/** Collects quad signatures belonging to voxels inside `bounds` (inclusive voxel coords) using inward-nudged centroids. */
function collectQuadSignaturesInBounds(mesh: PackedMeshBuffers, bounds: Bounds3): QuadSignature[] {
  const out: QuadSignature[] = [];
  for (let q = 0; q < mesh.quadCount; q++) {
    const v0 = q * 4;
    let cx = 0, cy = 0, cz = 0;
    for (let k = 0; k < 4; k++) {
      const pOff = (v0 + k) * 3;
      cx += mesh.positions[pOff]!;
      cy += mesh.positions[pOff + 1]!;
      cz += mesh.positions[pOff + 2]!;
    }
    const nx = mesh.normals[v0 * 3]!;
    const ny = mesh.normals[v0 * 3 + 1]!;
    const nz = mesh.normals[v0 * 3 + 2]!;
    // Pull 0.01 inward along normal to assign boundary-coplanar faces to their owning voxel
    const vx = Math.floor(cx * 0.25 - nx * 0.01);
    const vy = Math.floor(cy * 0.25 - ny * 0.01);
    const vz = Math.floor(cz * 0.25 - nz * 0.01);
    if (
      vx < bounds.min.x || vx > bounds.max.x ||
      vy < bounds.min.y || vy > bounds.max.y ||
      vz < bounds.min.z || vz > bounds.max.z
    ) {
      continue;
    }

    const posParts: string[] = [];
    const lightParts: string[] = [];
    const colParts: string[] = [];
    for (let k = 0; k < 4; k++) {
      const pOff = (v0 + k) * 3;
      posParts.push(
        `${mesh.positions[pOff]!.toFixed(3)},${mesh.positions[pOff + 1]!.toFixed(3)},${mesh.positions[pOff + 2]!.toFixed(3)}`,
      );
      if (mesh.lights) {
        const lOff = (v0 + k) * 2;
        lightParts.push(`${mesh.lights[lOff]!}:${mesh.lights[lOff + 1]!}`);
      }
      const cOff = (v0 + k) * 4;
      colParts.push(
        `${mesh.colors[cOff]!.toFixed(3)},${mesh.colors[cOff + 1]!.toFixed(3)},${mesh.colors[cOff + 2]!.toFixed(3)},${mesh.colors[cOff + 3]!.toFixed(3)}`,
      );
    }
    out.push({
      key: `${posParts.join("|")}|n=${nx.toFixed(2)},${ny.toFixed(2)},${nz.toFixed(2)}`,
      lights: lightParts.join("|"),
      colors: colParts.join("|"),
    });
  }
  out.sort((a, b) => a.key.localeCompare(b.key));
  return out;
}

test("Wave 1 bounded local meshing: 1:1 vertex bounds, world coords, face count, AO, smooth-light parity & full-cube-only culling", () => {
  const stack = createSyntheticStack();
  const stone = makeBlockState("minecraft:stone");
  const planks = makeBlockState("minecraft:oak_planks");
  const lantern = makeBlockState("minecraft:sea_lantern");
  const glass = makeBlockState("minecraft:blue_stained_glass");
  const water0 = makeBlockState("minecraft:water", { level: "0" });
  const water1 = makeBlockState("minecraft:water", { level: "1" });
  const slab = makeBlockState("minecraft:oak_slab", { type: "bottom", waterlogged: "false" });
  const stair = makeBlockState("minecraft:oak_stairs", { facing: "north", half: "bottom", shape: "straight", waterlogged: "false" });
  const fence = makeBlockState("minecraft:oak_fence", { north: "false", south: "false", east: "false", west: "false", waterlogged: "false" });

  const blocks: Array<{ x: number; y: number; z: number; spec: BlockStateSpec }> = [];
  // Floor at y=1 spanning across boundary [2..13]x[2..13]
  for (let z = 2; z <= 13; z++) {
    for (let x = 2; x <= 13; x++) {
      blocks.push({ x, y: 1, z, spec: stone });
    }
  }
  // West wall crossing meshBounds.min.x (x=3 outside, x=4 inside)
  for (let y = 2; y <= 5; y++) {
    for (let z = 3; z <= 12; z++) {
      blocks.push({ x: 3, y, z, spec: stone });
      blocks.push({ x: 4, y, z, spec: planks });
    }
  }
  // Solid roof at y=8 (strictly ABOVE meshBounds.max.y=6!) casting skylight shadow over x<=8
  for (let z = 2; z <= 13; z++) {
    for (let x = 2; x <= 8; x++) {
      blocks.push({ x, y: 8, z, spec: stone });
    }
  }
  // External sea_lantern at (13, 3, 7) (2 blocks OUTSIDE meshBounds.max.x=11) shining warm blockLight in!
  blocks.push({ x: 13, y: 3, z: 7, spec: lantern });
  // Translucent stained glass crossing meshBounds.max.x (x=11 inside, x=12 outside)
  blocks.push({ x: 11, y: 3, z: 5, spec: glass });
  blocks.push({ x: 12, y: 3, z: 5, spec: glass });
  // Flowing water crossing meshBounds.max.z (z=11 inside, z=12 outside)
  blocks.push({ x: 9, y: 2, z: 11, spec: water0 });
  blocks.push({ x: 9, y: 2, z: 12, spec: water1 });

  // Full-cube-only culling cluster inside meshBounds:
  // Full cube at (7, 3, 7) surrounded by bottom slab, stair, fence (and air above/below)
  blocks.push({ x: 7, y: 3, z: 7, spec: stone });
  blocks.push({ x: 6, y: 3, z: 7, spec: slab });
  blocks.push({ x: 8, y: 3, z: 7, spec: stair });
  blocks.push({ x: 7, y: 3, z: 6, spec: fence });

  const ir = makeIR({ x: 16, y: 10, z: 16 }, blocks);
  const localBox: Bounds3 = { min: { x: 4, y: 1, z: 4 }, max: { x: 11, y: 6, z: 11 } };

  const fullScene = buildSceneMeshes(ir, stack, { mode: "textured" });
  const boundedScene = buildSceneMeshes(ir, stack, { mode: "textured", meshBounds: localBox });

  // 1. Original world coordinates MUST be preserved (NOT shifted to 0!)
  assert.ok(boundedScene.boundsMin.x >= localBox.min.x, `Expected boundsMin.x >= ${localBox.min.x}, got ${boundedScene.boundsMin.x}`);
  assert.ok(boundedScene.boundsMin.y >= localBox.min.y, `Expected boundsMin.y >= ${localBox.min.y}, got ${boundedScene.boundsMin.y}`);
  assert.ok(boundedScene.boundsMin.z >= localBox.min.z, `Expected boundsMin.z >= ${localBox.min.z}, got ${boundedScene.boundsMin.z}`);
  assert.ok(boundedScene.boundsMax.x <= localBox.max.x + 1, `Expected boundsMax.x <= ${localBox.max.x + 1}, got ${boundedScene.boundsMax.x}`);
  assert.ok(boundedScene.boundsMax.y <= localBox.max.y + 1, `Expected boundsMax.y <= ${localBox.max.y + 1}, got ${boundedScene.boundsMax.y}`);
  assert.ok(boundedScene.boundsMax.z <= localBox.max.z + 1, `Expected boundsMax.z <= ${localBox.max.z + 1}, got ${boundedScene.boundsMax.z}`);

  // 2. Exact face count, vertex position, normal, AO color & smooth light parity inside localBox!
  const fullOpaqueInBox = collectQuadSignaturesInBounds(fullScene.opaque, localBox);
  const boundedOpaqueInBox = collectQuadSignaturesInBounds(boundedScene.opaque, localBox);
  assert.equal(
    boundedScene.opaque.quadCount,
    fullOpaqueInBox.length,
    `Bounded opaque quad count (${boundedScene.opaque.quadCount}) must match full-scene quads inside localBox (${fullOpaqueInBox.length})`,
  );
  assert.deepEqual(boundedOpaqueInBox, fullOpaqueInBox, "Opaque positions, AO colors, and smooth lights must be 1:1 identical");

  const fullTransInBox = collectQuadSignaturesInBounds(fullScene.transparent, localBox);
  const boundedTransInBox = collectQuadSignaturesInBounds(boundedScene.transparent, localBox);
  assert.equal(
    boundedScene.transparent.quadCount,
    fullTransInBox.length,
    `Bounded transparent quad count (${boundedScene.transparent.quadCount}) must match full-scene quads inside localBox (${fullTransInBox.length})`,
  );
  assert.deepEqual(boundedTransInBox, fullTransInBox, "Transparent glass/water positions and lights must be 1:1 identical");

  // 3. Verify external sea_lantern (at x=13 outside localBox) actually lit vertices near x=11 inside boundedScene!
  let maxBlNearLantern = 0;
  let hasShadowedRoofVert = false;
  for (let vi = 0; vi < boundedScene.opaque.positions.length / 3; vi++) {
    const px = boundedScene.opaque.positions[vi * 3]!;
    const bl = boundedScene.opaque.lights![vi * 2]!;
    const sl = boundedScene.opaque.lights![vi * 2 + 1]!;
    if (px >= 10 && bl > maxBlNearLantern) maxBlNearLantern = bl;
    if (px <= 8 && sl === 0) hasShadowedRoofVert = true;
  }
  assert.ok(maxBlNearLantern >= 150, `External sea_lantern must spill warm blockLight into localBox (got ${maxBlNearLantern})`);
  assert.equal(hasShadowedRoofVert, true, "Roof above localBox.max.y must still cast skyLight=0 shadow inside localBox");

  // 4. Full-cube-only culling invariant: isolate ONLY the center full cube (7,3,7) while bottom slab/stair/fence sit at ±1 OUTSIDE meshBounds!
  const soloCubeBounded = buildSceneMeshes(ir, stack, {
    mode: "textured",
    meshBounds: { min: { x: 7, y: 3, z: 7 }, max: { x: 7, y: 3, z: 7 } },
  });
  assert.equal(
    soloCubeBounded.opaque.quadCount,
    6,
    "Full cube adjacent to bottom slab, stair & fence across meshBounds boundary MUST retain all 6 faces!",
  );

  // 5. Out-of-bounds empty meshBounds handled cleanly with 0 quads
  const emptyBounded = buildSceneMeshes(ir, stack, {
    mode: "textured",
    meshBounds: { min: { x: 100, y: 100, z: 100 }, max: { x: 120, y: 120, z: 120 } },
  });
  assert.equal(emptyBounded.opaque.quadCount, 0);
  assert.equal(emptyBounded.transparent.quadCount, 0);
});

test("Wave 1 performance: 140x40x200 (1.12M voxels) bounded 32x16x32 buildSceneMeshes finishes in < 150 ms", () => {
  const stack = createSyntheticStack();
  const sx = 140, sy = 40, sz = 200;
  const vol = sx * sy * sz; // 1,120,000 voxels
  const presence = new Uint8Array(vol).fill(VoxelPresence.AIR);
  const paletteIndices = new Uint16Array(vol);
  const palette: BlockStateSpec[] = [
    makeBlockState("minecraft:air"),
    makeBlockState("minecraft:stone"),
    makeBlockState("minecraft:oak_planks"),
    makeBlockState("minecraft:sea_lantern"),
    makeBlockState("minecraft:blue_stained_glass"),
    makeBlockState("minecraft:oak_slab", { type: "bottom", waterlogged: "false" }),
  ];

  const layer = sx * sz;
  const put = (x: number, y: number, z: number, pi: number) => {
    const idx = y * layer + z * sx + x;
    presence[idx] = VoxelPresence.BLOCK;
    paletteIndices[idx] = pi;
  };

  // Deterministic multi-deck synthetic structure spanning the full 140x40x200 volume
  for (let z = 10; z < 190; z++) {
    for (let x = 10; x < 130; x++) {
      put(x, 1, z, 1); // ground deck
      if ((x + z) % 2 === 0) put(x, 12, z, 2); // mid deck
      if (x % 16 === 0 || z % 16 === 0) {
        for (let y = 2; y <= 24; y++) {
          put(x, y, z, y === 15 ? 4 : y === 20 && (x + z) % 32 === 0 ? 3 : 1);
        }
      }
    }
  }
  // Extra detail inside target 32x16x32 box [50..81, 10..25, 80..111]
  for (let z = 80; z <= 111; z += 4) {
    for (let x = 50; x <= 81; x += 4) {
      put(x, 13, z, 5);
      put(x, 18, z, 3);
    }
  }

  const ir: CanonicalVoxelIR = {
    edition: "java",
    versionId: "1.21.11",
    dataVersion: 4671,
    size: { x: sx, y: sy, z: sz },
    palette,
    presence,
    paletteIndices,
    originalFrame: {
      format: "litematic",
      sourceDataVersion: 4671,
      regionName: "perf_1_12m",
      originalPosition: { x: 0, y: 0, z: 0 },
      originalSignedSize: { x: sx, y: sy, z: sz },
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    sidecar: { blockEntities: [], entities: [], pendingBlockTicks: [], pendingFluidTicks: [] },
  };

  const localBox: Bounds3 = {
    min: { x: 50, y: 10, z: 80 },
    max: { x: 81, y: 25, z: 111 }, // 32x16x32
  };

  // Warmup (builds resource provider & atlas once)
  const warm = buildSceneMeshes(ir, stack, { mode: "textured", meshBounds: localBox });
  assert.ok(warm.opaque.quadCount > 500, `Expected non-trivial geometry in 32x16x32 box, got ${warm.opaque.quadCount} quads`);
  assert.ok(warm.boundsMin.x >= 50 && warm.boundsMax.x <= 82, "Vertices must remain in original world X coords");
  assert.ok(warm.boundsMin.y >= 10 && warm.boundsMax.y <= 26, "Vertices must remain in original world Y coords");
  assert.ok(warm.boundsMin.z >= 80 && warm.boundsMax.z <= 112, "Vertices must remain in original world Z coords");

  // 5 cold-light bounded runs (no precomputed blockLight/skyLight passed in)
  const times: number[] = [];
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    const res = buildSceneMeshes(ir, stack, { mode: "textured", meshBounds: localBox });
    const dt = performance.now() - t0;
    assert.equal(res.opaque.quadCount, warm.opaque.quadCount);
    times.push(dt);
  }
  times.sort((a, b) => a - b);
  const medianMs = times[Math.floor(times.length / 2)]!;
  assert.ok(
    medianMs < 150,
    `Expected bounded 32x16x32 buildSceneMeshes on 1.12M-voxel IR to finish in < 150 ms, got median=${medianMs.toFixed(1)} ms (samples=${times.map((x) => x.toFixed(1)).join(", ")})`,
  );
});

test("Wave 1 buildPackOklabLookup: resolves accurate OKLab colors, biome tint, overriddenRatio & integrates with extractHardFactSkeleton", () => {
  const mkCubeBs = (name: string) =>
    new TextEncoder().encode(JSON.stringify({ variants: { "": { model: `minecraft:block/${name}` } } }));
  const mkCubeModel = (name: string) =>
    new TextEncoder().encode(
      JSON.stringify({ parent: "minecraft:block/cube_all", textures: { all: `minecraft:block/${name}` } }),
    );

  // Vanilla stack: 4 block textures (stone, oak_planks, sea_lantern, blue_stained_glass) + 2 extra (red_wool, spruce_leaves) = 6 block PNGs
  const extraVanilla: Record<string, Uint8Array> = {
    "assets/minecraft/blockstates/red_wool.json": mkCubeBs("red_wool"),
    "assets/minecraft/models/block/red_wool.json": mkCubeModel("red_wool"),
    "assets/minecraft/textures/block/red_wool.png": makeSolidPng(210, 40, 40),
    "assets/minecraft/blockstates/spruce_leaves.json": mkCubeBs("spruce_leaves"),
    "assets/minecraft/models/block/spruce_leaves.json": mkCubeModel("spruce_leaves"),
    "assets/minecraft/textures/block/spruce_leaves.png": makeSolidPng(255, 255, 255),
    // Non-block texture must NOT be counted in block overriddenRatio
    "assets/minecraft/textures/painting/match.png": makeSolidPng(200, 180, 60),
  };

  // 1. Pure vanilla stack -> overriddenRatio === 0
  const vanillaStack = createSyntheticStack(extraVanilla);
  const vanillaRes = buildPackOklabLookup(vanillaStack);
  assert.equal(vanillaRes.overriddenRatio, 0);

  const vStoneLab = vanillaRes.lookup("minecraft:stone");
  assert.ok(vStoneLab, "Vanilla stone OKLab must resolve");
  assert.ok(oklabDeltaE(vStoneLab!, rgbToOklab(115, 115, 115)) < 1e-4);
  // Namespace-less lookup must match identically
  assert.deepEqual(vanillaRes.lookup("stone"), vStoneLab);

  // Biome tint on spruce_leaves (white grayscale * #619961 -> [97, 153, 97])
  const spruceLab = vanillaRes.lookup("minecraft:spruce_leaves");
  assert.ok(spruceLab);
  assert.ok(oklabDeltaE(spruceLab!, rgbToOklab(97, 153, 97)) < 1e-4);
  assert.equal(vanillaRes.lookup("minecraft:nonexistent_custom_block"), undefined);

  // 2. Custom pack overriding 3 of 6 block textures (+ 1 non-block painting) -> exact overriddenRatio = 3/6 = 0.5
  const customStack = createSyntheticStack(extraVanilla, {
    "assets/minecraft/textures/block/stone.png": makeSolidPng(245, 248, 255), // dark/mid stone -> bright white sci-fi!
    "assets/minecraft/textures/block/red_wool.png": makeSolidPng(25, 45, 220), // red -> deep blue!
    "assets/minecraft/textures/block/oak_planks.png": makeSolidPng(235, 240, 245), // wood -> sleek silver!
    "assets/minecraft/textures/painting/match.png": makeSolidPng(10, 10, 10), // non-block, excluded from ratio
  });
  const customRes = buildPackOklabLookup(customStack);
  assert.ok(Math.abs(customRes.overriddenRatio - 0.5) < 1e-9, `Expected overriddenRatio=0.5 (3/6), got ${customRes.overriddenRatio}`);

  const cStoneLab = customRes.lookup("minecraft:stone");
  assert.ok(cStoneLab);
  assert.ok(oklabDeltaE(cStoneLab!, rgbToOklab(245, 248, 255)) < 1e-4);
  assert.ok(cStoneLab![0] > 0.95, `Overridden white stone L should be > 0.95, got ${cStoneLab![0]}`);

  const cWoolLab = customRes.lookup("minecraft:red_wool");
  assert.ok(cWoolLab);
  assert.ok(oklabDeltaE(cWoolLab!, rgbToOklab(25, 45, 220)) < 1e-4);
  assert.ok(cWoolLab![2] < -0.15, `Overridden blue wool b* should be strongly negative, got ${cWoolLab![2]}`);

  // 3. Empty stack handles 0 block textures without NaN
  const emptyLayer: PackAssetLayer = { label: "empty", files: new Map() };
  const emptyStack: ResolvedResourceStack = {
    vanilla: emptyLayer,
    customPacks: [],
    mergedFiles: new Map(),
    overriddenPaths: new Set(),
  };
  const emptyRes = buildPackOklabLookup(emptyStack);
  assert.equal(emptyRes.overriddenRatio, 0);
  assert.equal(emptyRes.lookup("minecraft:stone"), undefined);

  // 4. End-to-end integration into extractHardFactSkeleton (switches source from vanilla_approx -> resource_pack!)
  const archBlocks: Array<{ x: number; y: number; z: number; spec: BlockStateSpec }> = [];
  const planks = makeBlockState("minecraft:oak_planks");
  for (let y = 1; y <= 4; y++) {
    for (let z = 1; z <= 4; z++) {
      for (let x = 1; x <= 4; x++) {
        if (x === 1 || x === 4 || z === 1 || z === 4) archBlocks.push({ x, y, z, spec: planks });
      }
    }
  }
  const ir = makeIR({ x: 6, y: 6, z: 6 }, archBlocks);
  const skel = extractHardFactSkeleton(ir, undefined, {
    packOklabLookup: (bid) => customRes.lookup(bid) ?? null,
    packOverriddenRatio: customRes.overriddenRatio,
  });
  assert.equal(skel.styleDna?.albedoOklab.source, "resource_pack");
  assert.equal(skel.styleDna?.albedoOklab.polarity, "light");
  assert.equal(skel.styleDna?.shellMix, undefined, "overriddenRatio=0.5 > 0.25 should suppress vanilla name-based shellMix");
});

test("Wave 1 renderCustomViews & renderCustomViewBatch: bounded local target renders cleanly", async () => {
  const stack = createSyntheticStack();
  const stone = makeBlockState("minecraft:stone");
  const planks = makeBlockState("minecraft:oak_planks");
  const blocks: Array<{ x: number; y: number; z: number; spec: BlockStateSpec }> = [];
  for (let y = 2; y <= 5; y++) {
    for (let z = 3; z <= 7; z++) {
      for (let x = 3; x <= 7; x++) {
        if (y === 2 || x === 3 || x === 7 || z === 3 || z === 7) {
          blocks.push({ x, y, z, spec: (x + y + z) % 2 === 0 ? stone : planks });
        }
      }
    }
  }
  const ir = makeIR({ x: 12, y: 10, z: 12 }, blocks);
  const target: Bounds3 = { min: { x: 2, y: 1, z: 2 }, max: { x: 8, y: 6, z: 8 } };

  // CPU fallback path always works headless
  const fbBytes = await renderCustomViews(
    ir,
    stack,
    [{ target, angle: "SE", pitch: 25, mode: "textured" }],
    { buildName: "wave1_local_fb", forceCpuFallback: true },
  );
  assert.equal(fbBytes[0], 0x89);
  assert.equal(fbBytes[1], 0x50);

  if (detectLocalBrowserPathOrNull()) {
    const jpgGrid = await renderCustomViews(
      ir,
      stack,
      [{ target, angle: "SE", pitch: 25, mode: "textured" }],
      { buildName: "wave1_local_gpu", format: "jpeg", panelWidth: 640, panelHeight: 480 },
    );
    assert.equal(jpgGrid[0], 0xff);
    assert.equal(jpgGrid[1], 0xd8);

    const sepBatch = await renderCustomViewBatch(
      ir,
      stack,
      [
        { target, angle: "SE", pitch: 25, mode: "textured" },
        { target, angle: "NW", pitch: 25, cutY: { min: 2, max: 4 }, mode: "textured" },
      ],
      { buildName: "wave1_local_batch", layout: "separate", format: "jpeg", panelWidth: 640, panelHeight: 480 },
    );
    assert.equal(sepBatch.images.length, 2);
    assert.equal(sepBatch.images[0]!.bytes[0], 0xff);
    assert.equal(sepBatch.images[1]!.bytes[0], 0xff);
  }
});

test("P1-10 water & lava cutaway capping: 3x3x3 liquid clipped to center (1,1,1) emits 6 solid cut-section faces while preserving real surface height", () => {
  const stack = createSyntheticStack();
  const water = makeBlockState("minecraft:water", { level: "0" });
  const lava = makeBlockState("minecraft:lava", { level: "0" });
  const centerBox: Bounds3 = { min: { x: 1, y: 1, z: 1 }, max: { x: 1, y: 1, z: 1 } };

  // 1. Submerged 3x3x3 water cube clipped to (1,1,1): capCutFaces=false -> 0 faces; capCutFaces=true -> 6 full-height cut faces
  const fullWaterBlocks: Array<{ x: number; y: number; z: number; spec: BlockStateSpec }> = [];
  for (let y = 0; y < 3; y++) {
    for (let z = 0; z < 3; z++) {
      for (let x = 0; x < 3; x++) {
        fullWaterBlocks.push({ x, y, z, spec: water });
      }
    }
  }
  const waterIr = makeIR({ x: 3, y: 3, z: 3 }, fullWaterBlocks);
  const waterUncapped = buildSceneMeshes(waterIr, stack, { mode: "textured", meshBounds: centerBox, capCutFaces: false });
  const waterCapped = buildSceneMeshes(waterIr, stack, { mode: "textured", meshBounds: centerBox, capCutFaces: true });
  assert.equal(waterUncapped.transparent.quadCount, 0, "Uncapped interior water voxel surrounded by water should emit 0 quads");
  assert.equal(waterCapped.transparent.quadCount, 6, "Capped 1x1x1 water cutaway MUST emit all 6 translucent cut-section faces");

  // Submerged water at y=1 has water at y=2 above it, so real surface height sampling must stay 1.0 (top y === 2.0)
  let maxYSubmerged = 0;
  for (let vi = 0; vi < waterCapped.transparent.positions.length / 3; vi++) {
    const py = waterCapped.transparent.positions[vi * 3 + 1]!;
    if (py > maxYSubmerged) maxYSubmerged = py;
  }
  assert.ok(Math.abs(maxYSubmerged - 2.0) < 1e-4, `Expected submerged cut water top y=2.0, got ${maxYSubmerged}`);

  // 2. Open-surface water pool (y=0..1 water, y=2 air) clipped to (1,1,1) preserves real 8/9 surface height (~1.889) while capping all 6 faces
  const poolBlocks = fullWaterBlocks.filter((b) => b.y <= 1);
  const poolIr = makeIR({ x: 3, y: 3, z: 3 }, poolBlocks);
  const poolCapped = buildSceneMeshes(poolIr, stack, { mode: "textured", meshBounds: centerBox, capCutFaces: true });
  assert.equal(poolCapped.transparent.quadCount, 6, "Open-surface 1x1x1 water cutaway should emit 6 faces");
  let maxYOpen = 0;
  for (let vi = 0; vi < poolCapped.transparent.positions.length / 3; vi++) {
    const py = poolCapped.transparent.positions[vi * 3 + 1]!;
    if (py > maxYOpen) maxYOpen = py;
  }
  assert.ok(Math.abs(maxYOpen - (1 + 8 / 9)) < 1e-3, `Expected open-surface water top y=1+8/9, got ${maxYOpen}`);

  // 3. Submerged 3x3x3 lava clipped to (1,1,1) with capCutFaces=true emits 6 opaque cut faces
  const lavaBlocks = fullWaterBlocks.map((b) => ({ ...b, spec: lava }));
  const lavaIr = makeIR({ x: 3, y: 3, z: 3 }, lavaBlocks);
  const lavaUncapped = buildSceneMeshes(lavaIr, stack, { mode: "textured", meshBounds: centerBox, capCutFaces: false });
  const lavaCapped = buildSceneMeshes(lavaIr, stack, { mode: "textured", meshBounds: centerBox, capCutFaces: true });
  assert.equal(lavaUncapped.opaque.quadCount, 0);
  assert.equal(lavaCapped.opaque.quadCount, 6, "Capped 1x1x1 lava cutaway MUST emit 6 opaque cut-section faces");
});

test("P1-10 entity footprint & dark-spot overlay clipping: wide paintings overlap by full footprint and dark spots clip to bounds", () => {
  const stack = createSyntheticStack({
    "assets/minecraft/textures/painting/pointer.png": makeSolidPng(220, 60, 60),
    "assets/minecraft/textures/painting/kebab.png": makeSolidPng(60, 220, 60),
  });
  const baseIr = makeIR({ x: 10, y: 8, z: 10 }, [{ x: 4, y: 1, z: 2, spec: makeBlockState("minecraft:stone") }]);
  const irWithEnts: CanonicalVoxelIR = {
    ...baseIr,
    sidecar: {
      ...baseIr.sidecar,
      entities: [
        // Wide 4x4 painting centered at x=1.5 (halfW=2 -> spans x=[-0.5..3.5]): anchor is 1.5 blocks outside minX=3, yet overlaps [3..6]!
        {
          meta: {
            id: "minecraft:painting",
            pos: { x: 1.5, y: 3, z: 2.5 },
            anchor: { kind: "block_pos", pos: { x: 1, y: 3, z: 2 } },
            facing: "south",
          },
          rawNbt: { variant: "minecraft:pointer" },
        },
        // Small 1x1 painting centered at x=1.5 (halfW=0.5 -> spans x=[1.0..2.0]): completely outside [3..6]!
        {
          meta: {
            id: "minecraft:painting",
            pos: { x: 1.5, y: 3, z: 3.5 },
            anchor: { kind: "block_pos", pos: { x: 1, y: 3, z: 3 } },
            facing: "south",
          },
          rawNbt: { variant: "minecraft:kebab" },
        },
      ],
    },
  };
  const clipBox: Bounds3 = { min: { x: 3, y: 1, z: 1 }, max: { x: 6, y: 5, z: 5 } };
  const darkSpots = {
    threshold: 1,
    count: 2,
    enclosedCount: 2,
    nightOnlyCount: 0,
    coords: new Int32Array([4, 1, 2, 8, 1, 8]),
    skyExposed: new Uint8Array([0, 0]),
  };

  const clipped = buildSceneMeshes(irWithEnts, stack, {
    mode: "textured",
    meshBounds: clipBox,
    darkSpots,
    showEntityOverlays: true,
    detachOverlays: true,
  });
  // Stone block (6 quads) + 1 overlapping 4x4 painting (6 quads) = 12 opaque quads (1x1 outside painting excluded!)
  assert.equal(clipped.opaque.quadCount, 12, "Wide 4x4 painting overlapping clipBox must be included while outside 1x1 painting is excluded");
  assert.equal(clipped.entitiesOverlay.quadCount, 6, "Entities overlay must include only the overlapping wide painting");
  assert.equal(clipped.darkSpotsOverlay?.spotCount, 1, "Dark-spot overlay must clip to clipBounds and exclude (8,1,8)");
  assert.equal(clipped.darkSpotsOverlay?.quads.quadCount, 1);
  assert.equal(clipped.darkSpotsOverlay?.lines.vertexCount, 4);
});

test("Wave 1 & P1-10 cutaway modes: capCutFaces, cutY ∩ target intersection, and real spectatorCut rendering", async () => {
  const stack = createSyntheticStack();
  const stone = makeBlockState("minecraft:stone");
  const blocks: Array<{ x: number; y: number; z: number; spec: BlockStateSpec }> = [];
  // 8x6x8 solid stone cube with a hollow 2x2x2 room at (4..5, 2..3, 4..5)
  for (let y = 0; y < 6; y++) {
    for (let z = 0; z < 8; z++) {
      for (let x = 0; x < 8; x++) {
        const isRoom = x >= 4 && x <= 5 && y >= 2 && y <= 3 && z >= 4 && z <= 5;
        if (!isRoom) blocks.push({ x, y, z, spec: stone });
      }
    }
  }
  const ir = makeIR({ x: 8, y: 6, z: 8 }, blocks);

  // 1. Unified cutY ∩ target intersection (never lets wider cutY expand target height; throws cleanly when disjoint)
  const tallSize = { x: 20, y: 40, z: 20 };
  const narrowed = resolveClipBoundsIntersection(tallSize, {
    target: { min: { x: 2, y: 10, z: 2 }, max: { x: 8, y: 12, z: 8 } },
    cutY: { min: 0, max: 30 },
  });
  assert.deepEqual(narrowed, { min: { x: 2, y: 10, z: 2 }, max: { x: 8, y: 12, z: 8 } });

  const trimmed = resolveClipBoundsIntersection(tallSize, {
    target: { min: { x: 2, y: 4, z: 2 }, max: { x: 8, y: 12, z: 8 } },
    cutY: { min: 6, max: 10 },
  });
  assert.deepEqual(trimmed, { min: { x: 2, y: 6, z: 2 }, max: { x: 8, y: 10, z: 8 } });

  assert.throws(
    () =>
      resolveClipBoundsIntersection(tallSize, {
        target: { min: { x: 2, y: 10, z: 2 }, max: { x: 8, y: 12, z: 8 } },
        cutY: { min: 20, max: 25 },
      }),
    /Empty clip bounds intersection/,
  );

  // Both renderCustomViews and renderCustomViewBatch reject empty cutY ∩ target cleanly
  await assert.rejects(
    () =>
      renderCustomViews(
        ir,
        stack,
        [{ target: { min: { x: 1, y: 1, z: 1 }, max: { x: 5, y: 2, z: 5 } }, cutY: { min: 4, max: 5 }, angle: "SE" }],
        { buildName: "empty_intersection", forceCpuFallback: true },
      ),
    /Empty clip bounds intersection/,
  );
  await assert.rejects(
    () =>
      renderCustomViewBatch(
        ir,
        stack,
        [{ target: { min: { x: 1, y: 1, z: 1 }, max: { x: 5, y: 2, z: 5 } }, cutY: { min: 4, max: 5 }, angle: "SE" }],
        { buildName: "empty_intersection_batch", layout: "separate", forceCpuFallback: true },
      ),
    /Empty clip bounds intersection/,
  );

  // 2. Cut plane slices right through the solid stone at x=2, z=2 and cuts open the room at x=4..5
  const cutBox: Bounds3 = { min: { x: 2, y: 1, z: 2 }, max: { x: 5, y: 4, z: 5 } };
  const uncapped = buildSceneMeshes(ir, stack, { mode: "textured", meshBounds: cutBox, capCutFaces: false });
  const capped = buildSceneMeshes(ir, stack, { mode: "textured", meshBounds: cutBox, capCutFaces: true });

  assert.ok(
    capped.opaque.quadCount > uncapped.opaque.quadCount,
    `capCutFaces=true (${capped.opaque.quadCount}) must emit solid cross-section faces compared to uncapped (${uncapped.opaque.quadCount})`,
  );
  // Verify cut-plane faces on min.x=2 (pointing -X) receive bright exposed skyLight=255 (not pitch-black 0!)
  let cutFaceCount = 0;
  let brightCutFaceVerts = 0;
  for (let qi = 0; qi < capped.opaque.quadCount; qi++) {
    const v0 = qi * 4;
    const nx = capped.opaque.normals[v0 * 3]!;
    const px = capped.opaque.positions[v0 * 3]!;
    if (Math.abs(nx + 1) < 0.01 && Math.abs(px - 2) < 0.01) {
      cutFaceCount++;
      for (let k = 0; k < 4; k++) {
        if ((capped.opaque.lights![(v0 + k) * 2 + 1] ?? 0) === 255) brightCutFaceVerts++;
      }
    }
  }
  assert.ok(cutFaceCount >= 16, `Expected >=16 solid cut faces on x=2 plane, got ${cutFaceCount}`);
  assert.equal(brightCutFaceVerts, cutFaceCount * 4, "All cut cross-section face vertices should have exposed skyLight=255");

  // 3. Real spectatorCut=true (capCutFaces=false + backface cull) vs solid cutaway=false & mixed-view batch path
  if (detectLocalBrowserPathOrNull()) {
    const solidShot = await renderCustomViews(
      ir,
      stack,
      [{ target: cutBox, cutY: { min: 0, max: 5 }, angle: "NW", pitch: 25, mode: "textured", spectatorCut: false }],
      { buildName: "cut_solid", format: "jpeg", panelWidth: 320, panelHeight: 240 },
    );
    const specShot = await renderCustomViews(
      ir,
      stack,
      [{ target: cutBox, cutY: { min: 0, max: 5 }, angle: "NW", pitch: 25, mode: "textured", spectatorCut: true }],
      { buildName: "cut_spectator", format: "jpeg", panelWidth: 320, panelHeight: 240, spectatorCut: true },
    );
    assert.equal(solidShot[0], 0xff);
    assert.equal(solidShot[1], 0xd8);
    assert.equal(specShot[0], 0xff);
    assert.equal(specShot[1], 0xd8);
    assert.notDeepEqual(solidShot, specShot, "spectatorCut=true must render differently from solid capCutFaces=true cutaway");

    // Mixed-mode views (clay + spectatorCut vs textured + solid cap) share unified clipBounds intersection
    const mixedGrid = await renderCustomViews(
      ir,
      stack,
      [
        { target: cutBox, cutY: { min: 1, max: 4 }, angle: "NW", pitch: 25, mode: "textured", spectatorCut: true },
        { target: cutBox, cutY: { min: 1, max: 4 }, angle: "SE", pitch: 25, mode: "clay", spectatorCut: false },
      ],
      { buildName: "cut_mixed", panelWidth: 320, panelHeight: 240 },
    );
    assert.equal(mixedGrid[0], 0x89);
    assert.equal(mixedGrid[1], 0x50);
  }
});

test("Wave 4B native focusBounds vs clipBounds & preset floorplan_cutaway: unclipped framing, explicit clipping, and top-down pitch >= 85", async () => {
  const stack = createSyntheticStack();
  const stone = makeBlockState("minecraft:stone");
  const planks = makeBlockState("minecraft:oak_planks");
  const glass = makeBlockState("minecraft:blue_stained_glass");
  const blocks: Array<{ x: number; y: number; z: number; spec: BlockStateSpec }> = [];

  // 20x8x12 build: central oak room at x=8..11, y=1..4, z=4..7 with glass partition & stone ceiling at y=5,
  // flanked by wide stone wings at x=1..7 and x=12..18 so unclipped focusBounds clearly differs from clipped clipBounds!
  for (let z = 2; z <= 9; z++) {
    for (let x = 1; x <= 18; x++) {
      blocks.push({ x, y: 1, z, spec: x >= 8 && x <= 11 && z >= 4 && z <= 7 ? planks : stone });
      blocks.push({ x, y: 5, z, spec: stone }); // solid ceiling roof
    }
  }
  for (let y = 2; y <= 4; y++) {
    for (let z = 4; z <= 7; z++) {
      blocks.push({ x: 8, y, z, spec: planks });
      blocks.push({ x: 11, y, z, spec: z === 5 ? glass : planks });
    }
    for (let x = 9; x <= 10; x++) {
      blocks.push({ x, y, z: 4, spec: planks });
      blocks.push({ x, y, z: 7, spec: glass });
    }
    // Flanking wing walls
    blocks.push({ x: 2, y, z: 3, spec: stone });
    blocks.push({ x: 17, y, z: 8, spec: stone });
  }

  const ir = makeIR({ x: 20, y: 8, z: 12 }, blocks);
  const fullBounds: Bounds3 = { min: { x: 1, y: 1, z: 2 }, max: { x: 19, y: 6, z: 10 } };
  const focusSub: Bounds3 = { min: { x: 8, y: 1, z: 4 }, max: { x: 11, y: 4, z: 7 } };
  const wingClip: Bounds3 = { min: { x: 5, y: 1, z: 2 }, max: { x: 14, y: 5, z: 9 } };

  // 1. focusBounds ONLY -> clipBounds MUST remain undefined (surrounding build unclipped), camera frames focusSub tightly!
  assert.equal(resolveClipBoundsIntersection(ir.size, { focusBounds: focusSub }), undefined);
  const focusPanel = buildCustomViewPanelSpec(
    ir,
    { focusBounds: focusSub, angle: "SE", pitch: 25 },
    0,
    () => fullBounds,
  );
  assert.equal(focusPanel.clipBounds, undefined, "focusBounds alone must NOT set clipBounds (surrounding build stays unclipped)");
  assert.deepEqual(focusPanel.bounds, {
    min: { x: 8, y: 1, z: 4 },
    max: { x: 12, y: 5, z: 8 },
  });
  assert.equal(focusPanel.skipContourProbes, true, "focusBounds panel must skip contour-probe pullback");

  // 2. clipBounds explicit clipping (and precedence over legacy target)
  assert.deepEqual(resolveClipBoundsIntersection(ir.size, { clipBounds: focusSub }), focusSub);
  assert.deepEqual(
    resolveClipBoundsIntersection(ir.size, { clipBounds: focusSub, target: wingClip }),
    focusSub,
    "clipBounds must take precedence over legacy target",
  );
  assert.deepEqual(
    resolveClipBoundsIntersection(ir.size, { clipBounds: focusSub, target: "full" }),
    focusSub,
    "clipBounds must take precedence over target='full'",
  );
  const clipPanel = buildCustomViewPanelSpec(
    ir,
    { clipBounds: focusSub, angle: "SE", pitch: 25 },
    0,
    () => fullBounds,
  );
  assert.deepEqual(clipPanel.clipBounds, focusSub);
  assert.deepEqual(clipPanel.bounds, {
    min: { x: 8, y: 1, z: 4 },
    max: { x: 12, y: 5, z: 8 },
  });
  assert.equal(clipPanel.skipContourProbes, undefined);

  // 3. Decoupled focusBounds + clipBounds & focusBounds + cutY (focusBounds never shrinks clipBounds!)
  const decoupledPanel = buildCustomViewPanelSpec(
    ir,
    { focusBounds: focusSub, clipBounds: wingClip, angle: "NW", pitch: 25 },
    0,
    () => fullBounds,
  );
  assert.deepEqual(decoupledPanel.clipBounds, wingClip, "focusBounds must NOT shrink explicit clipBounds");
  assert.deepEqual(decoupledPanel.bounds, {
    min: { x: 8, y: 1, z: 4 },
    max: { x: 12, y: 5, z: 8 },
  });

  const focusWithCutY = buildCustomViewPanelSpec(
    ir,
    { focusBounds: { min: { x: 8, y: 0, z: 4 }, max: { x: 11, y: 6, z: 7 } }, cutY: { min: 1, max: 3 }, angle: "SE" },
    0,
    () => fullBounds,
  );
  assert.deepEqual(
    focusWithCutY.clipBounds,
    { min: { x: 0, y: 1, z: 0 }, max: { x: 19, y: 3, z: 11 } },
    "focusBounds + cutY must clip only Y while leaving X/Z unclipped",
  );
  assert.deepEqual(focusWithCutY.bounds, {
    min: { x: 8, y: 1, z: 4 },
    max: { x: 12, y: 4, z: 8 },
  });

  // 4. preset: "floorplan_cutaway" produces top-down framing (pitch >= 85) + ceiling cutaway
  const fpDefault = buildCustomViewPanelSpec(
    ir,
    { preset: "floorplan_cutaway" },
    0,
    () => fullBounds,
  );
  assert.ok(
    fpDefault.camera.elevationDeg >= 85,
    `Expected floorplan_cutaway pitch >= 85, got ${fpDefault.camera.elevationDeg}`,
  );
  assert.equal(fpDefault.camera.elevationDeg, 89);
  assert.equal(fpDefault.camera.azimuthDeg, 90);
  assert.deepEqual(
    fpDefault.clipBounds,
    { min: { x: 0, y: 1, z: 0 }, max: { x: 19, y: 2, z: 11 } },
    "floorplan_cutaway must cleanly clip away ceiling above floorY+1 while leaving X/Z unclipped",
  );

  const fpFocused = buildCustomViewPanelSpec(
    ir,
    { preset: "floorplan_cutaway", focusBounds: focusSub },
    0,
    () => fullBounds,
  );
  assert.ok(fpFocused.camera.elevationDeg >= 85);
  assert.deepEqual(
    fpFocused.clipBounds,
    { min: { x: 0, y: 1, z: 0 }, max: { x: 19, y: 2, z: 11 } },
    "floorplan_cutaway + focusBounds must keep X/Z unclipped and clip ceiling above floorY+1",
  );
  assert.deepEqual(fpFocused.bounds, {
    min: { x: 8, y: 1, z: 4 },
    max: { x: 12, y: 3, z: 8 },
  });

  const fpClipped = buildCustomViewPanelSpec(
    ir,
    { preset: "floorplan_cutaway", clipBounds: focusSub },
    0,
    () => fullBounds,
  );
  assert.ok(fpClipped.camera.elevationDeg >= 85);
  assert.deepEqual(fpClipped.clipBounds, {
    min: { x: 8, y: 1, z: 4 },
    max: { x: 11, y: 2, z: 7 },
  });

  // 5. Real WebGL2 render tests across single-view, batch-view, and mixed-view paths
  if (detectLocalBrowserPathOrNull()) {
    const focusImg = await renderCustomViews(
      ir,
      stack,
      [{ focusBounds: focusSub, angle: "SE", pitch: 25, mode: "textured" }],
      { buildName: "w4b_focus_unclipped", format: "jpeg", panelWidth: 320, panelHeight: 240 },
    );
    const clipImg = await renderCustomViews(
      ir,
      stack,
      [{ clipBounds: focusSub, angle: "SE", pitch: 25, mode: "textured" }],
      { buildName: "w4b_clip_explicit", format: "jpeg", panelWidth: 320, panelHeight: 240 },
    );
    assert.equal(focusImg[0], 0xff);
    assert.equal(focusImg[1], 0xd8);
    assert.equal(clipImg[0], 0xff);
    assert.equal(clipImg[1], 0xd8);
    assert.notDeepEqual(
      focusImg,
      clipImg,
      "Unclipped focusBounds render must differ from explicitly clipped clipBounds render (surrounding wings remain visible)",
    );

    const floorplanImg = await renderCustomViews(
      ir,
      stack,
      [{ preset: "floorplan_cutaway", focusBounds: focusSub }],
      { buildName: "w4b_floorplan_single", format: "jpeg", panelWidth: 320, panelHeight: 240 },
    );
    assert.equal(floorplanImg[0], 0xff);
    assert.equal(floorplanImg[1], 0xd8);

    // Mixed-view batch combining unclipped focusBounds + explicit clipBounds + floorplan_cutaway
    const mixedBatch = await renderCustomViewBatch(
      ir,
      stack,
      [
        { focusBounds: focusSub, angle: "SE", pitch: 25 },
        { clipBounds: focusSub, angle: "NW", pitch: 25 },
        { preset: "floorplan_cutaway", focusBounds: focusSub },
      ],
      { buildName: "w4b_mixed_batch", layout: "separate", format: "jpeg", panelWidth: 320, panelHeight: 240 },
    );
    assert.equal(mixedBatch.images.length, 3);
    for (const im of mixedBatch.images) {
      assert.equal(im.bytes[0], 0xff);
      assert.equal(im.bytes[1], 0xd8);
    }

    // Mixed-view grid path (exercises renderCustomViews multi-scene renderCamera path)
    const mixedGrid = await renderCustomViews(
      ir,
      stack,
      [
        { focusBounds: focusSub, angle: "SE", pitch: 25, mode: "textured" },
        { clipBounds: focusSub, angle: "NW", pitch: 25, mode: "clay" },
        { preset: "floorplan_cutaway", focusBounds: focusSub, mode: "textured" },
      ],
      { buildName: "w4b_mixed_grid", panelWidth: 320, panelHeight: 240 },
    );
    assert.equal(mixedGrid[0], 0x89);
    assert.equal(mixedGrid[1], 0x50);
  }
});

test("Wave 4B WebGL2 Pass 2 POLYGON_OFFSET_FILL: coplanar stained-glass + top-slab + stair renders cleanly with zero WebGL errors", async () => {
  const stack = createSyntheticStack();
  const glass = makeBlockState("minecraft:blue_stained_glass");
  const topSlab = makeBlockState("minecraft:oak_slab", { type: "top", waterlogged: "false" });
  const stair = makeBlockState("minecraft:oak_stairs", {
    facing: "north",
    half: "bottom",
    shape: "straight",
    waterlogged: "false",
  });

  // Coplanar fixture:
  // - blue_stained_glass at (2,1,2) & (3,1,2) (Pass 2 translucent)
  // - oak_slab[type=top] at (2,1,3) (Pass 1 opaque, coplanar with glass on plane z=3, y in [1.5..2.0])
  // - oak_stairs at (3,1,3) & (4,1,2) (Pass 1 opaque, coplanar with glass on planes z=3 and x=4)
  const ir = makeIR({ x: 6, y: 4, z: 6 }, [
    { x: 2, y: 1, z: 2, spec: glass },
    { x: 3, y: 1, z: 2, spec: glass },
    { x: 2, y: 1, z: 3, spec: topSlab },
    { x: 3, y: 1, z: 3, spec: stair },
    { x: 4, y: 1, z: 2, spec: stair },
  ]);

  const scene = buildSceneMeshes(ir, stack, { mode: "textured", detachOverlays: true });
  assert.ok(scene.opaque.quadCount > 0, "Top-slab and stair must emit Pass 1 opaque geometry");
  assert.ok(scene.transparent.quadCount > 0, "Stained glass must emit Pass 2 translucent geometry");

  if (!detectLocalBrowserPathOrNull()) return;

  const renderer = new PersistentWebGLRenderer();
  try {
    await renderer.loadScene(scene);

    // 1. Direct north-facing camera looking through stained glass straight onto the coplanar top-slab & stair plane z=3
    const view = await renderer.renderCamera(
      { min: { x: 2, y: 1, z: 2 }, max: { x: 5, y: 2, z: 4 } },
      { label: "Coplanar Glass + Top-Slab + Stair", azimuthDeg: 195, elevationDeg: 12 },
      320,
      240,
      [0.10, 0.13, 0.18],
    );
    assert.equal(view.width, 320);
    assert.equal(view.height, 240);
    assert.equal(view.pngBytes[0], 0x89);
    assert.equal(view.pngBytes[1], 0x50);

    // Inspect live WebGL2 state right after Pass 2 draw: zero errors, offset (1,1) configured, and disabled after Pass 2!
    const glState = await renderer.inspectGlState();
    assert.equal(glState.error, 0, `Expected gl.NO_ERROR (0) after Pass 2 POLYGON_OFFSET_FILL, got ${glState.error}`);
    assert.equal(glState.polygonOffsetFactor, 1, "Pass 2 must configure gl.polygonOffset(1.0, 1.0) factor=1");
    assert.equal(glState.polygonOffsetUnits, 1, "Pass 2 must configure gl.polygonOffset(1.0, 1.0) units=1");
    assert.equal(
      glState.polygonOffsetFillEnabled,
      false,
      "Pass 2 must disable gl.POLYGON_OFFSET_FILL immediately after drawing transparent geometry",
    );

    // Verify rendered image contains BOTH warm opaque oak pixels (slab/stair) and blue translucent glass pixels
    let oakPixels = 0;
    let blueGlassPixels = 0;
    for (let i = 0; i < view.rgba.length; i += 4) {
      const r = view.rgba[i]!, g = view.rgba[i + 1]!, b = view.rgba[i + 2]!;
      if (r > b + 20 && r > 90) oakPixels++;
      if (b > r + 25 && b > 80) blueGlassPixels++;
    }
    assert.ok(oakPixels > 200, `Expected visible opaque oak top-slab/stair pixels, got ${oakPixels}`);
    assert.ok(blueGlassPixels > 200, `Expected visible translucent blue stained-glass pixels, got ${blueGlassPixels}`);

    // 2. Also verify fast JPEG card path runs cleanly with zero WebGL errors
    const card = await renderer.renderFastCardJpeg(
      [
        {
          label: "Coplanar Z-Fix Check",
          bounds: { min: { x: 2, y: 1, z: 2 }, max: { x: 5, y: 2, z: 4 } },
          camera: { label: "SE", azimuthDeg: 35, elevationDeg: 24 },
        },
      ],
      "Coplanar Glass + Slab + Stair",
      "Pass 2 POLYGON_OFFSET_FILL Verification",
      { panelWidth: 320, panelHeight: 240, format: "jpeg" },
    );
    assert.equal(card.bytes[0], 0xff);
    assert.equal(card.bytes[1], 0xd8);
    const glStateAfterCard = await renderer.inspectGlState();
    assert.equal(glStateAfterCard.error, 0);
    assert.equal(glStateAfterCard.polygonOffsetFillEnabled, false);
  } finally {
    await renderer.close();
  }
});
