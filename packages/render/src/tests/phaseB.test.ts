import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  makeBlockState,
  voxelIndex,
  VoxelPresence,
  type CanonicalVoxelIR,
} from "@renoblock/contracts";
import { buildSceneMeshes, createResourceStack, ensureVanillaAssets, renderFullDepthXRay } from "../index.js";

test("Phase B mesher regression: full cube adjacent to bottom slab / stair / fence NEVER culls its side faces", async () => {
  const cacheDir = path.join(process.env.LOCALAPPDATA ?? ".", "Renoblock", "vanilla-assets");
  if (!fs.existsSync(cacheDir) || fs.readdirSync(cacheDir).filter((f) => f.endsWith(".zip")).length === 0) {
    // Skip gracefully only in offline CI without cached vanilla zip
    return;
  }
  const vanilla = await ensureVanillaAssets({ versionId: "1.21.11", acceptMojangEula: true, mirror: "auto" });
  const stack = createResourceStack(vanilla.cacheZipPath, []);

  // Build 3x3x3 test: polished_deepslate at (1,1,1) surrounded on all 4 horizontal sides by bottom slabs/stairs/fences!
  const size = { x: 3, y: 3, z: 3 };
  const palette = [
    makeBlockState("minecraft:air"),
    makeBlockState("minecraft:polished_deepslate"),
    makeBlockState("minecraft:smooth_quartz_slab", { type: "bottom", waterlogged: "false" }),
    makeBlockState("minecraft:oak_stairs", { facing: "north", half: "bottom", shape: "straight", waterlogged: "false" }),
    makeBlockState("minecraft:oak_fence", { north: "false", south: "false", east: "false", west: "false", waterlogged: "false" }),
  ];
  const presence = new Uint8Array(27).fill(VoxelPresence.AIR);
  const paletteIndices = new Uint16Array(27);
  const put = (x: number, y: number, z: number, pi: number) => {
    const i = voxelIndex(x, y, z, size);
    presence[i] = VoxelPresence.BLOCK;
    paletteIndices[i] = pi;
  };
  put(1, 1, 1, 1); // full cube
  put(0, 1, 1, 2); // west bottom slab
  put(2, 1, 1, 2); // east bottom slab
  put(1, 1, 0, 3); // north stair
  put(1, 1, 2, 4); // south fence

  const ir: CanonicalVoxelIR = {
    edition: "java", versionId: "1.21.11", dataVersion: 4671, size, palette, presence, paletteIndices,
    originalFrame: {
      format: "litematic", sourceDataVersion: 4671, litematicVersion: 7, litematicSubVersion: 1,
      regionName: "SlabCullTest", originalPosition: { x: 0, y: 0, z: 0 },
      originalSignedSize: size, negativeShift: { x: 0, y: 0, z: 0 },
    },
    sidecar: { blockEntities: [], entities: [], pendingBlockTicks: [], pendingFluidTicks: [] },
  };

  // Isolate ONLY the center cube via clipBounds={1,1,1} vs full 3x3x3:
  // If slabs/stairs/fences wrongly culled its 4 side faces, full mesh would emit only 2 quads for (1,1,1) instead of 6!
  const soloCube = buildSceneMeshes(ir, stack, { mode: "textured", clipBounds: { min: { x: 1, y: 1, z: 1 }, max: { x: 1, y: 1, z: 1 } } });
  const fullScene = buildSceneMeshes(ir, stack, { mode: "textured" });
  const slabOnly = buildSceneMeshes(ir, stack, { mode: "textured", clipBounds: { min: { x: 0, y: 1, z: 1 }, max: { x: 0, y: 1, z: 1 } } });
  const stairOnly = buildSceneMeshes(ir, stack, { mode: "textured", clipBounds: { min: { x: 1, y: 1, z: 0 }, max: { x: 1, y: 1, z: 0 } } });
  const fenceOnly = buildSceneMeshes(ir, stack, { mode: "textured", clipBounds: { min: { x: 1, y: 1, z: 2 }, max: { x: 1, y: 1, z: 2 } } });

  assert.equal(soloCube.opaque.quadCount, 6);
  // Center cube retains ALL 6 faces; only each neighbor's face touching the full center cube may be culled!
  const expectedMinQuads = soloCube.opaque.quadCount + (slabOnly.opaque.quadCount - 1) * 2 + (stairOnly.opaque.quadCount - 1) + (fenceOnly.opaque.quadCount - 1);
  assert.ok(
    fullScene.opaque.quadCount >= expectedMinQuads,
    `Expected >= ${expectedMinQuads} quads (center full cube must keep all 6 faces next to slabs/stairs/fences), got ${fullScene.opaque.quadCount}`,
  );

  // Full-depth X-ray renders cleanly to PNG
  const xray = renderFullDepthXRay(ir, "TEST XRAY");
  assert.ok(xray.pngBytes.length > 500);
  assert.equal(xray.pngBytes[0], 0x89);
  assert.equal(xray.pngBytes[1], 0x50);

  // Banner BE proxy emits visible cloth + bar geometry (fixes B10 doorway wall banners!)
  const bannerIr: CanonicalVoxelIR = {
    ...ir,
    size: { x: 3, y: 3, z: 3 },
    palette: [
      makeBlockState("minecraft:air"),
      makeBlockState("minecraft:black_wall_banner", { facing: "west" }),
    ],
    presence: (() => { const p = new Uint8Array(27); p[voxelIndex(1, 1, 1, { x: 3, y: 3, z: 3 })] = VoxelPresence.BLOCK; return p; })(),
    paletteIndices: (() => { const pi = new Uint16Array(27); pi[voxelIndex(1, 1, 1, { x: 3, y: 3, z: 3 })] = 1; return pi; })(),
  };
  const bannerScene = buildSceneMeshes(bannerIr, stack, { mode: "textured" });
  assert.ok(bannerScene.opaque.quadCount >= 12, `Expected >=12 quads for wall banner proxy, got ${bannerScene.opaque.quadCount}`);
});
