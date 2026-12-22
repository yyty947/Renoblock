import assert from "node:assert/strict";
import test from "node:test";
import { encode as encodePng } from "fast-png";
import { makeBlockState, voxelIndex, VoxelPresence, type CanonicalVoxelIR } from "@renoblock/contracts";
import { buildEntitiesOverlayMesh, buildSceneMeshes } from "../mesher.js";
import { SKY_FRAGMENT_SHADER, SKY_VERTEX_SHADER, VOXEL_FRAGMENT_SHADER } from "../shaders.js";
import type { PackAssetLayer, ResolvedResourceStack } from "../resource-pack.js";

function makeTestIr(
  sx: number,
  sy: number,
  sz: number,
  blocks: Array<{ x: number; y: number; z: number; spec: ReturnType<typeof makeBlockState> }>,
): CanonicalVoxelIR {
  const vol = sx * sy * sz;
  const presence = new Uint8Array(vol);
  const paletteIndices = new Uint16Array(vol);
  const palette = [makeBlockState("minecraft:air")];
  const palMap = new Map<string, number>([["minecraft:air", 0]]);
  for (const b of blocks) {
    let pi = palMap.get(b.spec.stateStr);
    if (pi === undefined) {
      pi = palette.length;
      palette.push(b.spec);
      palMap.set(b.spec.stateStr, pi);
    }
    const idx = voxelIndex(b.x, b.y, b.z, { x: sx, y: sy, z: sz });
    presence[idx] = VoxelPresence.BLOCK;
    paletteIndices[idx] = pi;
  }
  return {
    edition: "java",
    versionId: "1.21.11",
    dataVersion: 4671,
    size: { x: sx, y: sy, z: sz },
    originalFrame: {
      format: "litematic",
      sourceDataVersion: 4671,
      regionName: "s37_b2_test",
      originalPosition: { x: 0, y: 0, z: 0 },
      originalSignedSize: { x: sx, y: sy, z: sz },
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    palette,
    presence,
    paletteIndices,
    sidecar: { blockEntities: [], entities: [], pendingBlockTicks: [], pendingFluidTicks: [] },
  };
}

function makeSolidPng(w: number, h: number, rgba: readonly [number, number, number, number]): Uint8Array {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = rgba[0];
    data[i * 4 + 1] = rgba[1];
    data[i * 4 + 2] = rgba[2];
    data[i * 4 + 3] = rgba[3];
  }
  return encodePng({ width: w, height: h, data, channels: 4, depth: 8 });
}

function makeFakeStack(extraFiles: Record<string, Uint8Array>): ResolvedResourceStack {
  const files = new Map<string, Uint8Array>();
  for (const [k, v] of Object.entries(extraFiles)) files.set(k, v);
  const vanilla: PackAssetLayer = { label: "test-vanilla", files };
  return { vanilla, customPacks: [], mergedFiles: files, overriddenPaths: new Set() };
}

test("Batch 2 shaders: expose uNightTemp, uDayLightMix, uFocusMode & procedural sky shaders", () => {
  assert.ok(VOXEL_FRAGMENT_SHADER.includes("uniform float uNightTemp;"));
  assert.ok(VOXEL_FRAGMENT_SHADER.includes("uniform float uDayLightMix;"));
  assert.ok(VOXEL_FRAGMENT_SHADER.includes("uniform int uFocusMode;"));
  assert.ok(SKY_VERTEX_SHADER.includes("gl_VertexID"));
  assert.ok(SKY_FRAGMENT_SHADER.includes("uZenithCol"));
});

test("Batch 2 mesher: partial-alpha custom glass texture auto-promotes minecraft:glass to translucent pass", () => {
  const glassBs = new TextEncoder().encode(JSON.stringify({ variants: { "": { model: "minecraft:block/glass" } } }));
  const glassModel = new TextEncoder().encode(
    JSON.stringify({ parent: "minecraft:block/cube_all", textures: { all: "minecraft:block/glass" } }),
  );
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
  // Translucent pale blue glass PNG (alpha = 96 -> strictly between 8 and 248!)
  const translucentGlassPng = makeSolidPng(16, 16, [150, 210, 255, 96]);
  const stack = makeFakeStack({
    "assets/minecraft/blockstates/glass.json": glassBs,
    "assets/minecraft/models/block/cube_all.json": cubeAll,
    "assets/minecraft/models/block/glass.json": glassModel,
    "assets/minecraft/textures/block/glass.png": translucentGlassPng,
  });

  const ir = makeTestIr(3, 3, 3, [{ x: 1, y: 1, z: 1, spec: makeBlockState("minecraft:glass") }]);
  const scene = buildSceneMeshes(ir, stack, { mode: "textured" });
  assert.equal(scene.opaque.quadCount, 0, "Translucent glass should NOT emit into opaque alpha-test pass");
  assert.equal(scene.transparent.quadCount, 6, "Translucent glass must emit all 6 faces into blended transparent pass");
});

test("Batch 2 mesher: double chest connects seamlessly at x-seam with real entity textures & shulker facing=up stays directly above", () => {
  const chestPng = makeSolidPng(64, 64, [180, 120, 50, 255]);
  const stack = makeFakeStack({
    "assets/minecraft/textures/entity/chest/normal.png": chestPng,
    "assets/minecraft/textures/entity/chest/normal_left.png": chestPng,
    "assets/minecraft/textures/entity/chest/normal_right.png": chestPng,
  });

  // South-facing double chest: right at x=1 connects +X to left at x=2!
  const ir = makeTestIr(4, 3, 4, [
    { x: 1, y: 0, z: 1, spec: makeBlockState("minecraft:chest", { facing: "south", type: "right", waterlogged: "false" }) },
    { x: 2, y: 0, z: 1, spec: makeBlockState("minecraft:chest", { facing: "south", type: "left", waterlogged: "false" }) },
    { x: 1, y: 0, z: 3, spec: makeBlockState("minecraft:shulker_box", { facing: "up" }) },
  ]);
  const scene = buildSceneMeshes(ir, stack, { mode: "textured" });
  // Check double chest vertex X coordinates touch exact seam x=2.0 from both halves!
  let minX = 1e9, maxX = -1e9, seamVerts = 0;
  for (let i = 0; i < scene.opaque.positions.length; i += 3) {
    const px = scene.opaque.positions[i]!;
    const pz = scene.opaque.positions[i + 2]!;
    if (pz < 2.2) {
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (Math.abs(px - 2.0) < 1e-4) seamVerts++;
    }
  }
  assert.ok(Math.abs(minX - (1 + 1 / 16)) < 1e-4, `Double chest outer minX expected ~1.0625, got ${minX}`);
  assert.ok(Math.abs(maxX - (2 + 15 / 16)) < 1e-4, `Double chest outer maxX expected ~2.9375, got ${maxX}`);
  assert.ok(seamVerts >= 16, `Both chest halves must meet flush at seam x=2.0 (got ${seamVerts} seam verts)`);

  // Shulker facing=up clearance proxy must sit directly above (x=1, z=3), NOT shifted to z=4!
  const entOverlay = buildEntitiesOverlayMesh(ir);
  let maxZ = -1e9;
  for (let i = 0; i < entOverlay.positions.length; i += 3) {
    const pz = entOverlay.positions[i + 2]!;
    if (pz > maxZ) maxZ = pz;
  }
  assert.ok(maxZ <= 3.95, `Upward shulker clearance must stay within z=[3.1..3.9], got maxZ=${maxZ}`);
});

test("Neon P0-3 regression: tight-bounded exterior wall keeps skyLight=255 (not pitch-black 0) on schematic perimeter", () => {
  const stoneBs = new TextEncoder().encode(JSON.stringify({ variants: { "": { model: "minecraft:block/stone" } } }));
  const stoneModel = new TextEncoder().encode(
    JSON.stringify({ parent: "minecraft:block/cube_all", textures: { all: "minecraft:block/stone" } }),
  );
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
  const stack = makeFakeStack({
    "assets/minecraft/blockstates/stone.json": stoneBs,
    "assets/minecraft/models/block/cube_all.json": cubeAll,
    "assets/minecraft/models/block/stone.json": stoneModel,
    "assets/minecraft/textures/block/stone.png": makeSolidPng(16, 16, [140, 140, 140, 255]),
  });
  // Tight 3x4x3 solid pillar flush with x=0..2, y=0..3, z=0..2 -> West face at x=0 MUST have skyLight=255!
  const blocks = [];
  for (let y = 0; y < 4; y++) {
    blocks.push({ x: 0, y, z: 1, spec: makeBlockState("minecraft:stone") });
  }
  const ir = makeTestIr(3, 4, 3, blocks);
  const scene = buildSceneMeshes(ir, stack, { mode: "textured" });
  let westVerts = 0;
  let westSkyLit = 0;
  for (let vi = 0; vi < scene.opaque.positions.length / 3; vi++) {
    const nx = scene.opaque.normals[vi * 3]!;
    if (nx < -0.5) {
      westVerts++;
      const slByte = scene.opaque.lights![vi * 2 + 1]!;
      if (slByte >= 240) westSkyLit++;
    }
  }
  assert.ok(westVerts >= 16, `Expected >=16 west perimeter vertices, got ${westVerts}`);
  assert.equal(westSkyLit, westVerts, "All exposed west perimeter exterior wall vertices must receive full skyLight");
});

test("Slice 3.7.1 mesher: virtual exterior air ring spills warm blockLight from perimeter windows/lanterns onto adjacent boundary pillars & corners", () => {
  const mkBs = (name: string) =>
    new TextEncoder().encode(JSON.stringify({ variants: { "": { model: `minecraft:block/${name}` } } }));
  const mkModel = (name: string) =>
    new TextEncoder().encode(
      JSON.stringify({ parent: "minecraft:block/cube_all", textures: { all: `minecraft:block/${name}` } }),
    );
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
  const stack = makeFakeStack({
    "assets/minecraft/blockstates/stone.json": mkBs("stone"),
    "assets/minecraft/blockstates/sea_lantern.json": mkBs("sea_lantern"),
    "assets/minecraft/models/block/cube_all.json": cubeAll,
    "assets/minecraft/models/block/stone.json": mkModel("stone"),
    "assets/minecraft/models/block/sea_lantern.json": mkModel("sea_lantern"),
    "assets/minecraft/textures/block/stone.png": makeSolidPng(16, 16, [200, 200, 200, 255]),
    "assets/minecraft/textures/block/sea_lantern.png": makeSolidPng(16, 16, [220, 250, 255, 255]),
  });

  // Tight 4x4x18 facade flush with x=0:
  // - (0,1,0) corner stone pillar, (0,1,1) adjacent stone pillar, (0,1,2) glowing sea_lantern (emit=15)
  // - (0,1,17) far unlit stone pillar (15 blocks away -> should stay dark blByte=0)
  const ir = makeTestIr(4, 4, 18, [
    { x: 0, y: 1, z: 0, spec: makeBlockState("minecraft:stone") },
    { x: 0, y: 1, z: 1, spec: makeBlockState("minecraft:stone") },
    { x: 0, y: 1, z: 2, spec: makeBlockState("minecraft:sea_lantern") },
    { x: 0, y: 1, z: 17, spec: makeBlockState("minecraft:stone") },
  ]);
  const scene = buildSceneMeshes(ir, stack, { mode: "textured" });

  let adjPillarMaxBl = 0;
  let cornerNorthMaxBl = 0;
  let farPillarMaxBl = 0;
  const vCount = scene.opaque.positions.length / 3;
  for (let vi = 0; vi < vCount; vi++) {
    const px = scene.opaque.positions[vi * 3]!;
    const py = scene.opaque.positions[vi * 3 + 1]!;
    const pz = scene.opaque.positions[vi * 3 + 2]!;
    const nx = scene.opaque.normals[vi * 3]!;
    const nz = scene.opaque.normals[vi * 3 + 2]!;
    const blByte = scene.opaque.lights![vi * 2]!;
    if (nx < -0.5 && px < 0.05 && py >= 1 && py <= 2 && pz >= 1 && pz <= 2) {
      if (blByte > adjPillarMaxBl) adjPillarMaxBl = blByte;
    }
    if (nz < -0.5 && pz < 0.05 && px >= 0 && px <= 1 && py >= 1 && py <= 2) {
      if (blByte > cornerNorthMaxBl) cornerNorthMaxBl = blByte;
    }
    if (nx < -0.5 && px < 0.05 && pz >= 17) {
      if (blByte > farPillarMaxBl) farPillarMaxBl = blByte;
    }
  }
  assert.ok(adjPillarMaxBl >= 180, `Adjacent boundary stone pillar west face must receive warm spill (got blByte=${adjPillarMaxBl})`);
  assert.ok(cornerNorthMaxBl >= 130, `Outer corner north face must wrap warm spill around 90° corner (got blByte=${cornerNorthMaxBl})`);
  assert.equal(farPillarMaxBl, 0, `Far unlit boundary pillar 15 blocks away must stay dark (got blByte=${farPillarMaxBl})`);
});

test("Slice 3.7.2 mesher: flowing water produces smoothly sloped corner heights rather than flat 0.875 boxes", () => {
  const stack = makeFakeStack({});
  // 4-block flowing water stream along +X: level=0 -> 1 -> 2 -> 3 sitting on stone floor
  const ir = makeTestIr(6, 3, 3, [
    { x: 1, y: 0, z: 1, spec: makeBlockState("minecraft:stone") },
    { x: 2, y: 0, z: 1, spec: makeBlockState("minecraft:stone") },
    { x: 3, y: 0, z: 1, spec: makeBlockState("minecraft:stone") },
    { x: 4, y: 0, z: 1, spec: makeBlockState("minecraft:stone") },
    { x: 1, y: 1, z: 1, spec: makeBlockState("minecraft:water", { level: "0" }) },
    { x: 2, y: 1, z: 1, spec: makeBlockState("minecraft:water", { level: "1" }) },
    { x: 3, y: 1, z: 1, spec: makeBlockState("minecraft:water", { level: "2" }) },
    { x: 4, y: 1, z: 1, spec: makeBlockState("minecraft:water", { level: "3" }) },
  ]);
  const scene = buildSceneMeshes(ir, stack, { mode: "textured" });
  assert.ok(scene.transparent.quadCount > 0, "Flowing water must emit transparent quads");
  // Check top vertex heights at x=1 (source), x=3 (mid), x=5 (tail) slope monotonically downward!
  let maxYAtX1 = 0;
  let maxYAtX3 = 0;
  let maxYAtX5 = 0;
  const vCount = scene.transparent.positions.length / 3;
  for (let vi = 0; vi < vCount; vi++) {
    const px = scene.transparent.positions[vi * 3]!;
    const py = scene.transparent.positions[vi * 3 + 1]!;
    if (Math.abs(px - 1) < 0.05 && py > maxYAtX1) maxYAtX1 = py;
    if (Math.abs(px - 3) < 0.05 && py > maxYAtX3) maxYAtX3 = py;
    if (Math.abs(px - 5) < 0.05 && py > maxYAtX5) maxYAtX5 = py;
  }
  assert.ok(
    maxYAtX1 > maxYAtX3 + 0.15 && maxYAtX3 > maxYAtX5 + 0.1,
    `Water top must slope downward along flow (x=1:${maxYAtX1.toFixed(3)}, x=3:${maxYAtX3.toFixed(3)}, x=5:${maxYAtX5.toFixed(3)})`,
  );
});
