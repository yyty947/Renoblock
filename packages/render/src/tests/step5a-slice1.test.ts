import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encode as encodePng } from "fast-png";
import { zipSync } from "fflate";
import { makeBlockState, voxelIndex, VoxelPresence, type BlockStateSpec, type CanonicalVoxelIR } from "@renoblock/contracts";
import { computeBlockLight3D, computeSkyColumnLight, computeSpawnableDarkSpots, computeTopologicalPermissionMask } from "@renoblock/core";
import {
  applyDefaultBiomeTint,
  buildDarkSpotsOverlayMesh,
  buildOccupancyBitmap,
  buildSceneMeshes,
  createResourceStack,
  decodeTextureRgbaFrame0,
  detectLocalBrowserPathOrNull,
  isExcludedFromAutoPackCompare,
  isPackFormatInRange,
  loadPackLayer,
  parsePackMetadata,
  pickVoxelDDA,
  renameFileWithRetry,
  renderCustomViewBatch,
  renderCustomViews,
  renderFastDiagnosticCard,
  resolvePrimaryBlockTexturePath,
  VOXEL_FRAGMENT_SHADER,
  VOXEL_VERTEX_SHADER,
} from "../index.js";

function makeSolidPng(r: number, g: number, b: number, w = 16, h = 16): Uint8Array {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = r; data[i * 4 + 1] = g; data[i * 4 + 2] = b; data[i * 4 + 3] = 255;
  }
  return encodePng({ width: w, height: h, data, channels: 4, depth: 8 });
}

function createMiniIR(size: { x: number; y: number; z: number }, blocks: Array<{ x: number; y: number; z: number; spec: BlockStateSpec }>): CanonicalVoxelIR {
  const vol = size.x * size.y * size.z;
  const presence = new Uint8Array(vol).fill(VoxelPresence.AIR);
  const palette: BlockStateSpec[] = [makeBlockState("minecraft:air")];
  const pMap = new Map<string, number>([["minecraft:air", 0]]);
  const paletteIndices = new Uint16Array(vol);
  for (const b of blocks) {
    let pi = pMap.get(b.spec.stateStr);
    if (pi === undefined) { pi = palette.length; palette.push(b.spec); pMap.set(b.spec.stateStr, pi); }
    const i = voxelIndex(b.x, b.y, b.z, size);
    presence[i] = VoxelPresence.BLOCK;
    paletteIndices[i] = pi;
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
      regionName: "mini",
      originalPosition: { x: 0, y: 0, z: 0 },
      originalSignedSize: size,
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    sidecar: { blockEntities: [], entities: [], pendingBlockTicks: [], pendingFluidTicks: [] },
  };
}

test("Step 5a render: 5 resource-pack fixes ({sprite}, overlays, Zip-Slip/64MiB, .mcmeta frames[0], spruce/birch/dry_foliage) + iron_chain alias + retry rename", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "renoblock-s5a-pack-"));
  try {
    // 1. supported_formats + overlays + { sprite } object texture + iron_chain/chain alias
    const mcmetaJson = JSON.stringify({
      pack: { pack_format: 34, supported_formats: [18, 75] },
      overlays: {
        entries: [
          { directory: "overlay_1_21_9", formats: { min_inclusive: 69, max_inclusive: 84 } },
          { directory: "overlay_old", formats: [15, 22] },
        ],
      },
    });
    const packZip = path.join(tmpDir, "multi_overlay.zip");
    fs.writeFileSync(
      packZip,
      zipSync({
        "pack.mcmeta": new TextEncoder().encode(mcmetaJson),
        "assets/minecraft/textures/block/stone.png": makeSolidPng(100, 100, 100),
        "assets/minecraft/textures/block/chain.png": makeSolidPng(70, 75, 85),
        "assets/minecraft/models/block/obj_tex_block.json": new TextEncoder().encode(
          JSON.stringify({ textures: { all: { sprite: "minecraft:block/stone", force_translucent: true } } }),
        ),
        "overlay_1_21_9/assets/minecraft/textures/block/stone.png": makeSolidPng(220, 40, 40),
        "overlay_old/assets/minecraft/textures/block/stone.png": makeSolidPng(10, 10, 220),
      }),
    );

    const parsedMeta = parsePackMetadata(new TextEncoder().encode(mcmetaJson));
    assert.equal(parsedMeta.overlays.length, 2);
    assert.equal(isPackFormatInRange(75, parsedMeta.overlays[0]!.range), true);
    assert.equal(isPackFormatInRange(75, parsedMeta.overlays[1]!.range), false);

    const layer75 = loadPackLayer(packZip, 75);
    const decodedOverlayStone = decodeTextureRgbaFrame0(layer75.files.get("assets/minecraft/textures/block/stone.png")!);
    assert.equal(decodedOverlayStone.data[0], 220, "Overlay for format 75 must override base stone.png");

    // Fix 1: { sprite } texture object syntax
    assert.equal(resolvePrimaryBlockTexturePath(layer75.files, "minecraft:obj_tex_block"), "assets/minecraft/textures/block/stone.png");

    // Alias: iron_chain -> chain fallback & compare exclusion
    assert.equal(resolvePrimaryBlockTexturePath(layer75.files, "minecraft:iron_chain"), "assets/minecraft/textures/block/chain.png");
    assert.equal(isExcludedFromAutoPackCompare("minecraft:iron_chain"), true);
    assert.equal(isExcludedFromAutoPackCompare("minecraft:chain"), true);
    assert.equal(isExcludedFromAutoPackCompare("minecraft:grass"), true);

    // Fix 3a: Zip-Slip rejection
    const evilZip = path.join(tmpDir, "zipslip.zip");
    fs.writeFileSync(evilZip, zipSync({ "../escape.png": makeSolidPng(255, 0, 0) }));
    assert.throws(() => loadPackLayer(evilZip), /Zip-Slip/i);

    // Fix 3b: Byte circuit breaker
    assert.throws(() => loadPackLayer(packZip, 75, 64), /safety limit/i);

    // Fix 4: .png.mcmeta custom frame height + frames[0] = { index: 1 }
    const stripData = new Uint8Array(16 * 32 * 4);
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 16; x++) {
        const i = (y * 16 + x) * 4;
        stripData[i] = y < 16 ? 250 : 20;
        stripData[i + 1] = y < 16 ? 10 : 240;
        stripData[i + 2] = 30;
        stripData[i + 3] = 255;
      }
    }
    const stripPng = encodePng({ width: 16, height: 32, data: stripData, channels: 4, depth: 8 });
    const animMeta = JSON.stringify({ animation: { width: 16, height: 16, frames: [{ index: 1, time: 4 }, 0] } });
    const frame1 = decodeTextureRgbaFrame0(stripPng, animMeta);
    assert.equal(frame1.width, 16);
    assert.equal(frame1.height, 16);
    assert.equal(frame1.data[0], 20, "Must extract animation.frames[0] (index 1, green) rather than frame 0 (red)");
    assert.equal(frame1.data[1], 240);

    // Fix 5: Spruce, birch, dry_foliage (leaf_litter), and pre-1.20.3 grass tinting
    const whiteTile = { width: 2, height: 2, data: new Uint8Array(16).fill(255) };
    const spruce = applyDefaultBiomeTint("minecraft:spruce_leaves", "assets/minecraft/textures/block/spruce_leaves.png", whiteTile);
    const birch = applyDefaultBiomeTint("minecraft:birch_leaves", "assets/minecraft/textures/block/birch_leaves.png", whiteTile);
    const dryLeaf = applyDefaultBiomeTint("minecraft:leaf_litter", "assets/minecraft/textures/block/leaf_litter.png", whiteTile);
    const oldGrass = applyDefaultBiomeTint("minecraft:grass", "assets/minecraft/textures/block/grass.png", whiteTile);
    assert.deepEqual([spruce.data[0], spruce.data[1], spruce.data[2]], [97, 153, 97]);
    assert.deepEqual([birch.data[0], birch.data[1], birch.data[2]], [128, 167, 85]);
    assert.deepEqual([dryLeaf.data[0], dryLeaf.data[1], dryLeaf.data[2]], [163, 128, 70]);
    assert.deepEqual([oldGrass.data[0], oldGrass.data[1], oldGrass.data[2]], [124, 189, 107]);

    // Windows retry rename helper
    const src = path.join(tmpDir, "a.tmp");
    const dst = path.join(tmpDir, "b.zip");
    fs.writeFileSync(src, "ok");
    await renameFileWithRetry(src, dst);
    assert.equal(fs.existsSync(src), false);
    assert.equal(fs.readFileSync(dst, "utf8"), "ok");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Step 5a render: shared shaders, 2-byte aLight, detached overlays, 1-bit occupancy DDA & CPU 2D fallback", async () => {
  assert.ok(VOXEL_VERTEX_SHADER.includes("layout(location=3) in vec2 aLight"));
  assert.ok(VOXEL_FRAGMENT_SHADER.includes("uNightMix") && VOXEL_FRAGMENT_SHADER.includes("uClipMin"));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "renoblock-s5a-mesh-"));
  try {
    const vanillaZip = path.join(tmpDir, "vanilla.zip");
    fs.writeFileSync(
      vanillaZip,
      zipSync({
        "pack.mcmeta": new TextEncoder().encode('{"pack":{"pack_format":75}}'),
        "assets/minecraft/textures/block/stone.png": makeSolidPng(128, 128, 128),
        "assets/minecraft/textures/block/oak_planks.png": makeSolidPng(170, 130, 80),
        "assets/minecraft/textures/block/torch.png": makeSolidPng(255, 220, 80),
        "assets/minecraft/textures/block/birch_planks.png": makeSolidPng(205, 190, 145),
        "assets/minecraft/textures/block/gold_block.png": makeSolidPng(240, 200, 50),
        "assets/minecraft/textures/block/red_wool.png": makeSolidPng(180, 40, 40),
        "assets/minecraft/textures/block/white_wool.png": makeSolidPng(240, 240, 240),
        "assets/minecraft/textures/block/obsidian.png": makeSolidPng(30, 20, 45),
        "assets/minecraft/textures/block/spruce_planks.png": makeSolidPng(115, 85, 50),
        "assets/minecraft/blockstates/stone.json": new TextEncoder().encode('{"variants":{"":{"model":"minecraft:block/stone"}}}'),
        "assets/minecraft/models/block/cube_all.json": new TextEncoder().encode('{"elements":[{"from":[0,0,0],"to":[16,16,16],"faces":{"down":{"texture":"#all","cullface":"down"},"up":{"texture":"#all","cullface":"up"},"north":{"texture":"#all","cullface":"north"},"south":{"texture":"#all","cullface":"south"},"west":{"texture":"#all","cullface":"west"},"east":{"texture":"#all","cullface":"east"}}}]}'),
        "assets/minecraft/models/block/stone.json": new TextEncoder().encode('{"parent":"minecraft:block/cube_all","textures":{"all":"minecraft:block/stone"}}'),
      }),
    );
    const stack = createResourceStack(vanillaZip);

    // 8x6x8 box with a roof + dividing stone wall at x=4 -> lit west room (torch at 1,1,1) + dark sealed east room (chest at 6,1,6)!
    const stone = makeBlockState("minecraft:stone");
    const torch = makeBlockState("minecraft:torch");
    const chest = makeBlockState("minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
    const blocks: Array<{ x: number; y: number; z: number; spec: BlockStateSpec }> = [];
    for (let z = 0; z < 8; z++) {
      for (let x = 0; x < 8; x++) {
        blocks.push({ x, y: 0, z, spec: stone });
        blocks.push({ x, y: 4, z, spec: stone }); // roof
        if (x === 4 || x === 0 || x === 7 || z === 0 || z === 7) {
          for (const y of [1, 2, 3]) blocks.push({ x, y, z, spec: stone });
        }
      }
    }
    blocks.push({ x: 1, y: 1, z: 1, spec: torch });
    blocks.push({ x: 6, y: 1, z: 6, spec: chest });

    const ir = createMiniIR({ x: 8, y: 6, z: 8 }, blocks);
    const locks = computeTopologicalPermissionMask(ir);
    const bl = computeBlockLight3D(ir);
    const sl = computeSkyColumnLight(ir);
    const darkSpots = computeSpawnableDarkSpots(ir, bl, sl);
    assert.ok(darkSpots.count > 0);

    const scene = buildSceneMeshes(ir, stack, {
      mode: "textured",
      permissionMask: locks.permissionMask,
      darkSpots,
      blockLight: bl,
      skyLight: sl,
      detachOverlays: true,
    });

    assert.ok(scene.opaque.lights && scene.opaque.lights.length === (scene.opaque.positions.length / 3) * 2);
    // Verify some vertices received warm blockLight > 0 (near torch) and some received skyLight = 0 (under roof)
    let hasWarm = false;
    let hasDarkInterior = false;
    for (let i = 0; i < scene.opaque.lights.length; i += 2) {
      if (scene.opaque.lights[i]! > 100) hasWarm = true;
      if (scene.opaque.lights[i + 1]! === 0) hasDarkInterior = true;
    }
    assert.equal(hasWarm, true, "Expected vertices near torch to carry non-zero blockLight byte");
    assert.equal(hasDarkInterior, true, "Expected under-roof vertices to carry skyLight=0 byte");

    assert.equal(scene.overlay.quadCount, 0, "detachOverlays: true should leave legacy overlay empty");
    assert.ok(scene.locksOverlay.quadCount > 0, "locksOverlay should contain chest RED/YELLOW lock boxes");
    assert.ok(scene.darkSpotsOverlay && scene.darkSpotsOverlay.quads.quadCount === darkSpots.count);
    assert.equal(scene.darkSpotsOverlay!.lines.vertexCount, darkSpots.count * 4);
    assert.equal(buildDarkSpotsOverlayMesh(darkSpots).spotCount, darkSpots.count);

    // 1-bit occupancy bitmap + Amanatides-Woo DDA pick test (with negative baseOffset & clip box!)
    const occ = buildOccupancyBitmap(ir);
    assert.equal(occ.bits.byteLength, Math.ceil((8 * 6 * 8) / 8));
    const hit = pickVoxelDDA(
      { x: 6.5, y: 10.0, z: 6.5 },
      { x: 0, y: -1, z: 0 },
      { size: ir.size, baseOffset: { x: 2, y: 0, z: 2 }, meshOffset: { x: 0, y: 0, z: 0 }, occBits: occ.bits },
      { min: { x: 0, y: 0, z: 0 }, max: { x: 8, y: 3, z: 8 } }, // clips roof at y=4 so ray hits chest at (6,1,6)!
    );
    assert.ok(hit, "DDA must hit voxel inside clip box");
    assert.deepEqual(hit!.localCoord, { x: 6, y: 1, z: 6 });
    assert.deepEqual(hit!.baseCoord, { x: 4, y: 1, z: 4 });
    assert.deepEqual(hit!.normal, { x: 0, y: 1, z: 0 });

    // Pure-CPU 2D fallback (zero browser!)
    const fb = await renderFastDiagnosticCard(ir, stack, {
      buildName: "mini_fallback",
      forceCpuFallback: true,
    });
    assert.equal(fb.is2dFallback, true);
    assert.equal(fb.mimeType, "image/png");
    assert.ok(fb.imageBytes.byteLength > 500);
    assert.ok(fb.fallbackNotice?.includes("RENOBLOCK_BROWSER_PATH"));

    // Fast 1080p (800x600 x 4 = 1624x1338) 2x GPU SSAA JPEG card + 1280x960 single-panel close-up (if local Edge/Chrome exists)
    if (detectLocalBrowserPathOrNull()) {
      const fast = await renderFastDiagnosticCard(ir, stack, {
        buildName: "mini_fast_jpeg",
        permissionMask: locks.permissionMask,
        darkSpots,
        blockLight: bl,
        skyLight: sl,
        nightPanel4: true,
        showDarkSpotsOnPanel4: true,
        focusBounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 7, y: 4, z: 7 } },
      });
      assert.equal(fast.is2dFallback, false);
      assert.equal(fast.mimeType, "image/jpeg");
      assert.equal(fast.width, 1624);
      assert.equal(fast.height, 1338);
      assert.ok((fast.supersampleUsed ?? 0) >= 1.5, `Expected GPU SSAA >= 1.5x, got ${fast.supersampleUsed}`);
      assert.equal(fast.imageBytes[0], 0xff, "Valid JPEG SOI byte 0");
      assert.equal(fast.imageBytes[1], 0xd8, "Valid JPEG SOI byte 1");
      assert.ok(fast.imageBytes.byteLength <= 350 * 1024, `JPEG exceeded 350 KiB: ${fast.imageBytes.byteLength}`);

      const closeup = await renderCustomViews(
        ir,
        stack,
        [{ angle: "SE", pitch: "iso", target: { min: { x: 0, y: 0, z: 0 }, max: { x: 7, y: 4, z: 7 } } }],
        { buildName: "mini_closeup", format: "jpeg" },
      );
      assert.equal(closeup[0], 0xff);
      assert.equal(closeup[1], 0xd8);
      assert.ok(closeup.byteLength <= 350 * 1024, `Single-panel close-up exceeded 350 KiB: ${closeup.byteLength}`);

      // Separate 4x standalone 1280x960 2x SSAA JPEG overview mode (total <= 600 KiB -> <= 800 KiB base64 < AGY 1 MiB cap!)
      const separate = await renderFastDiagnosticCard(ir, stack, {
        buildName: "mini_separate_4x",
        layout: "separate",
        permissionMask: locks.permissionMask,
        darkSpots,
        blockLight: bl,
        skyLight: sl,
        showLocksOnPanel2: true,
        nightPanel4: true,
        showDarkSpotsOnPanel4: true,
      });
      assert.equal(separate.layout, "separate");
      assert.equal(separate.images.length, 4);
      assert.equal(separate.images[0]!.width, 1280);
      assert.equal(separate.images[0]!.height, 1004); // 960 + 44 header
      assert.ok(separate.totalBytes <= 600 * 1024, `4 separate JPEGs exceeded 600 KiB total: ${separate.totalBytes}`);
      for (const img of separate.images) {
        assert.equal(img.bytes[0], 0xff);
        assert.equal(img.bytes[1], 0xd8);
      }

      const batch = await renderCustomViewBatch(
        ir,
        stack,
        [
          { angle: "SE", pitch: "iso" },
          { angle: "NW", pitch: "iso", mode: "locks" },
        ],
        { buildName: "mini_batch", layout: "separate", permissionMask: locks.permissionMask },
      );
      assert.equal(batch.images.length, 2);
      assert.ok(batch.totalBytes <= 600 * 1024);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
