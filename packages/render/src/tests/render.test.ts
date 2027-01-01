import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decode as decodePng, encode as encodePng } from "fast-png";
import { unzipSync, zipSync } from "fflate";
import { readLitematic } from "@renoblock/io";
import {
  analyzeTextureOklab,
  blitNearestNeighbor,
  buildSceneMeshes,
  classifyVisualDrift,
  createResourceStack,
  decodeTextureRgbaFrame0,
  ensureVanillaAssets,
  extractVanillaAssetsZipFromJar,
  inspectPackBlocks,
  isExcludedFromAutoPackCompare,
  isWhitelistedVanillaAssetPath,
  packCompareRoleWeight,
  renderCutSliceSheet,
} from "../index.js";

function makeSolidPng(r: number, g: number, b: number, w = 16, h = 16): Uint8Array {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = r; data[i * 4 + 1] = g; data[i * 4 + 2] = b; data[i * 4 + 3] = 255;
  }
  return encodePng({ width: w, height: h, data, channels: 4, depth: 8 });
}

test("vanilla-assets enforces EULA opt-in, Zip-Slip rejection, and whitelist-only extraction", async () => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "renoblock-eula-"));
  try {
    await assert.rejects(
      () => ensureVanillaAssets({ versionId: "1.21.11", acceptMojangEula: false, cacheDir: emptyDir }),
      /accept-mojang-eula/i,
    );
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }

  assert.equal(isWhitelistedVanillaAssetPath("../evil.png"), false);
  assert.equal(isWhitelistedVanillaAssetPath("assets/minecraft/textures/block/../evil.png"), false);
  assert.equal(isWhitelistedVanillaAssetPath("net/minecraft/Main.class"), false);
  assert.equal(isWhitelistedVanillaAssetPath("assets/minecraft/textures/block/stone.png"), true);

  const fakeJar = zipSync({
    "pack.mcmeta": new TextEncoder().encode('{"pack":{"pack_format":75}}'),
    "net/minecraft/Main.class": new Uint8Array([0xca, 0xfe, 0xba, 0xbe]),
    "../zipslip.txt": new TextEncoder().encode("bad"),
    "assets/minecraft/textures/block/stone.png": makeSolidPng(128, 128, 128),
    "assets/minecraft/models/block/stone.json": new TextEncoder().encode('{"parent":"minecraft:block/cube_all","textures":{"all":"minecraft:block/stone"}}'),
    "assets/minecraft/blockstates/stone.json": new TextEncoder().encode('{"variants":{"":{"model":"minecraft:block/stone"}}}'),
  });
  const { zipBytes, entryCount } = extractVanillaAssetsZipFromJar(fakeJar);
  assert.equal(entryCount, 4);
  const extracted = unzipSync(zipBytes);
  assert.equal(Boolean(extracted["net/minecraft/Main.class"]), false);
  assert.equal(Boolean(extracted["../zipslip.txt"]), false);
  assert.equal(Boolean(extracted["assets/minecraft/textures/block/stone.png"]), true);

  // Verify cache-hit triggers onProgress("done") cleanly without network access
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "renoblock-cache-hit-"));
  try {
    fs.writeFileSync(path.join(cacheDir, "1.21.11_deadbeef.zip"), zipBytes);
    const events: string[] = [];
    const hit = await ensureVanillaAssets({
      versionId: "1.21.11",
      acceptMojangEula: false,
      cacheDir,
      onProgress: (ev) => events.push(`${ev.phase}:${ev.source}:${ev.percent}`),
    });
    assert.equal(hit.fromCache, true);
    assert.deepEqual(events, ["done:cache:100"]);
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("OKLab circular roughness penalizes noisy textures & visualDrift flags major pack swaps", () => {
  const smooth = new Uint8Array(16 * 16 * 4);
  const noisy = new Uint8Array(16 * 16 * 4);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const i = (y * 16 + x) * 4;
      smooth[i] = 110; smooth[i + 1] = 110; smooth[i + 2] = 110; smooth[i + 3] = 255;
      const v = ((x + y) & 1) === 0 ? 245 : 20;
      noisy[i] = v; noisy[i + 1] = v; noisy[i + 2] = v; noisy[i + 3] = 255;
    }
  }
  const sSmooth = analyzeTextureOklab(smooth, 16, 16);
  const sNoisy = analyzeTextureOklab(noisy, 16, 16);
  assert.ok(sNoisy.roughness > sSmooth.roughness + 0.3, `Expected noisy roughness > smooth (${sNoisy.roughness} vs ${sSmooth.roughness})`);

  const brightWhite = analyzeTextureOklab(decodePng(makeSolidPng(245, 248, 255)).data as Uint8Array, 16, 16);
  const drift = classifyVisualDrift(true, sSmooth, brightWhite);
  assert.equal(drift.visualDrift, "HIGH");
  assert.ok(drift.deltaE > 0.3);

  // Mean-canceling contrast swap (mid-gray stone vs silver-white border + black center screen, like 未来概念2 furnace!)
  const scifiCabinet = new Uint8Array(16 * 16 * 4);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const i = (y * 16 + x) * 4;
      const border = x < 3 || x >= 13 || y < 3 || y >= 13;
      const v = border ? 235 : 15;
      scifiCabinet[i] = v; scifiCabinet[i + 1] = v; scifiCabinet[i + 2] = v; scifiCabinet[i + 3] = 255;
    }
  }
  const sCab = analyzeTextureOklab(scifiCabinet, 16, 16);
  const pxDrift = { rms: 0.38, p90: 0.48 };
  const cabDrift = classifyVisualDrift(true, sSmooth, sCab, pxDrift);
  assert.equal(cabDrift.visualDrift, "HIGH");
});

test("4-bit palette-indexed vanilla PNGs decode cleanly without magenta fallback", () => {
  // Verify against real cached 1.21.11 dirt.png & oak_leaves.png when present locally
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return;
  const cacheDir = path.join(localAppData, "Renoblock", "vanilla-assets");
  if (!fs.existsSync(cacheDir)) return;
  const zipFile = fs.readdirSync(cacheDir).find((f) => f.startsWith("1.21.11_") && f.endsWith(".zip"));
  if (!zipFile) return;
  const entries = unzipSync(new Uint8Array(fs.readFileSync(path.join(cacheDir, zipFile))));
  for (const tex of ["dirt.png", "oak_leaves.png", "oak_log.png", "glowstone.png", "cobblestone.png"]) {
    const img = decodeTextureRgbaFrame0(entries[`assets/minecraft/textures/block/${tex}`]!, false);
    assert.equal(img.width, 16);
    assert.equal(img.height, 16);
    let magentaCount = 0;
    for (let i = 0; i < img.data.length; i += 4) {
      if (img.data[i] === 255 && img.data[i + 1] === 0 && img.data[i + 2] === 255) magentaCount++;
    }
    assert.equal(magentaCount, 0, `${tex} had ${magentaCount} corrupted #FF00FF pixels!`);
  }
});

test("decodeTextureRgbaFrame0 crops vertical animated strips and nearest-neighbor blit never blurs", () => {
  // 16x64 animated strip (4 frames): frame 0 = red, frames 1..3 = blue
  const strip = new Uint8Array(16 * 64 * 4);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 16; x++) {
      const i = (y * 16 + x) * 4;
      strip[i] = y < 16 ? 255 : 0;
      strip[i + 1] = 0;
      strip[i + 2] = y < 16 ? 0 : 255;
      strip[i + 3] = 255;
    }
  }
  const png = encodePng({ width: 16, height: 64, data: strip, channels: 4, depth: 8 });
  const frame0 = decodeTextureRgbaFrame0(png, true);
  assert.equal(frame0.width, 16);
  assert.equal(frame0.height, 16);
  assert.equal(frame0.data[0], 255);
  assert.equal(frame0.data[2], 0);

  // Strict nearest-neighbor check: 2x2 sharp black/white scaled 4x to 8x8 must contain ONLY 0 or 255 (zero blur!)
  const src = new Uint8Array([
    0, 0, 0, 255, 255, 255, 255, 255,
    255, 255, 255, 255, 0, 0, 0, 255,
  ]);
  const dst = new Uint8Array(8 * 8 * 4);
  blitNearestNeighbor(src, 2, 2, dst, 8, 8, 0, 0, 8, 8);
  for (let i = 0; i < 8 * 8; i++) {
    const r = dst[i * 4]!;
    assert.ok(r === 0 || r === 255, `Bilinear blur leaked value ${r} at pixel ${i}`);
  }
});

test("resource stack overlay (zip + folder), inspectPackBlocks, mesher & cutY slice run cleanly on synthetic fixture", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "renoblock-pack-"));
  try {
    const vanillaZipPath = path.join(tmpDir, "vanilla.zip");
    fs.writeFileSync(
      vanillaZipPath,
      zipSync({
        "pack.mcmeta": new TextEncoder().encode('{"pack":{"pack_format":75}}'),
        "assets/minecraft/textures/block/stone.png": makeSolidPng(115, 115, 115),
        "assets/minecraft/textures/block/stone_bricks.png": makeSolidPng(122, 122, 122),
        "assets/minecraft/textures/block/oak_planks.png": makeSolidPng(168, 132, 82),
        "assets/minecraft/textures/block/furnace_front.png": makeSolidPng(85, 85, 85),
        "assets/minecraft/textures/block/birch_planks.png": makeSolidPng(205, 190, 145),
        "assets/minecraft/textures/block/gold_block.png": makeSolidPng(240, 200, 50),
        "assets/minecraft/textures/block/red_wool.png": makeSolidPng(180, 40, 40),
        "assets/minecraft/textures/block/white_wool.png": makeSolidPng(240, 240, 240),
        "assets/minecraft/textures/block/obsidian.png": makeSolidPng(30, 20, 45),
        "assets/minecraft/textures/painting/match.png": makeSolidPng(220, 120, 40, 32, 32),
        "assets/minecraft/blockstates/stone_bricks.json": new TextEncoder().encode('{"variants":{"":{"model":"minecraft:block/stone_bricks"}}}'),
        "assets/minecraft/blockstates/oak_planks.json": new TextEncoder().encode('{"variants":{"":{"model":"minecraft:block/oak_planks"}}}'),
        "assets/minecraft/blockstates/furnace.json": new TextEncoder().encode('{"variants":{"":{"model":"minecraft:block/furnace"}}}'),
        "assets/minecraft/models/block/cube_all.json": new TextEncoder().encode('{"elements":[{"from":[0,0,0],"to":[16,16,16],"faces":{"down":{"texture":"#all","cullface":"down"},"up":{"texture":"#all","cullface":"up"},"north":{"texture":"#all","cullface":"north"},"south":{"texture":"#all","cullface":"south"},"west":{"texture":"#all","cullface":"west"},"east":{"texture":"#all","cullface":"east"}}}]}'),
        "assets/minecraft/models/block/stone_bricks.json": new TextEncoder().encode('{"parent":"minecraft:block/cube_all","textures":{"all":"minecraft:block/stone_bricks"}}'),
        "assets/minecraft/models/block/oak_planks.json": new TextEncoder().encode('{"parent":"minecraft:block/cube_all","textures":{"all":"minecraft:block/oak_planks"}}'),
        "assets/minecraft/models/block/furnace.json": new TextEncoder().encode('{"parent":"minecraft:block/cube_all","textures":{"all":"minecraft:block/furnace_front"}}'),
      }),
    );

    // Folder custom pack overriding furnace_front to bright cyan sci-fi cabinet + adding *_e.png that must be filtered
    const folderPack = path.join(tmpDir, "scifi_folder_pack");
    fs.mkdirSync(path.join(folderPack, "assets/minecraft/textures/block"), { recursive: true });
    fs.writeFileSync(path.join(folderPack, "pack.mcmeta"), '{"pack":{"pack_format":32}}');
    fs.writeFileSync(path.join(folderPack, "assets/minecraft/textures/block/furnace_front.png"), makeSolidPng(240, 250, 255));
    fs.writeFileSync(path.join(folderPack, "assets/minecraft/textures/block/furnace_front_e.png"), makeSolidPng(0, 255, 255));

    const stack = createResourceStack(vanillaZipPath, [folderPack]);
    assert.equal(stack.mergedFiles.has("assets/minecraft/textures/block/furnace_front_e.png"), false);

    const cmp = inspectPackBlocks(stack, ["minecraft:furnace", "minecraft:stone_bricks"]);
    assert.ok(cmp.highDriftBlocks.includes("minecraft:furnace"));
    assert.equal(cmp.highDriftBlocks.includes("minecraft:stone_bricks"), false);
    assert.ok(cmp.pngBytes.byteLength > 200);

    const fixturePath = path.resolve(process.cwd(), "fixtures/synthetic/01_chiral_redstone_and_containers.litematic");
    const ir = await readLitematic(new Uint8Array(fs.readFileSync(fixturePath)));
    const scene = buildSceneMeshes(ir, stack, { mode: "textured", showEntityOverlays: true });
    assert.ok(scene.opaque.quadCount > 50);
    assert.ok(scene.overlay.quadCount > 0, "Expected armor_stand / painting overlay boxes");
    assert.ok(scene.atlasPng.byteLength > 100);

    const slice = renderCutSliceSheet(ir, stack, [{ kind: "plan_y", coord: 1 }, { kind: "section_x", coord: 5 }]);
    assert.ok(slice.pngBytes.byteLength > 200);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("auto pack comparison excludes fluids & sparse foliage and prioritizes functional > building > natural", () => {
  assert.equal(isExcludedFromAutoPackCompare("minecraft:water"), true);
  assert.equal(isExcludedFromAutoPackCompare("minecraft:lava"), true);
  assert.equal(isExcludedFromAutoPackCompare("minecraft:short_grass"), true);
  assert.equal(isExcludedFromAutoPackCompare("minecraft:wheat"), true);
  assert.equal(isExcludedFromAutoPackCompare("minecraft:redstone_wire"), true);
  assert.equal(isExcludedFromAutoPackCompare("minecraft:black_stained_glass"), true);
  assert.equal(isExcludedFromAutoPackCompare("minecraft:oak_stairs"), false);
  assert.equal(isExcludedFromAutoPackCompare("minecraft:furnace"), false);

  assert.ok(packCompareRoleWeight("minecraft:bookshelf") > packCompareRoleWeight("minecraft:quartz_block"));
  assert.ok(packCompareRoleWeight("minecraft:furnace") > packCompareRoleWeight("minecraft:oak_planks"));
  assert.ok(packCompareRoleWeight("minecraft:quartz_block") > packCompareRoleWeight("minecraft:grass_block"));
  assert.ok(packCompareRoleWeight("minecraft:oak_stairs") > packCompareRoleWeight("minecraft:dirt"));
});
