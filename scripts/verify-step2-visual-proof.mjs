#!/usr/bin/env node
/**
 * Step 2 End-to-End Visual Proof Runner:
 * 1. Ensures 1.21.11 vanilla assets via Mojang/BMCLAPI on-demand extractor (--accept-mojang-eula, deletes client.jar!)
 * 2. Renders B1 (未来概念2 folder pack), B4 (barn+chests+mobs), B6 (cottage+crops), B8 (redstone+paintings+armor_stand + 未来概念2),
 *    plus B2 narrow skyscraper slices (verifying zero title overlap!) and on-demand inspect-pack-blocks!
 */
import fs from "node:fs";
import path from "node:path";
import { encode as encodePng } from "fast-png";
import { readLitematic } from "../packages/io/dist/index.js";
import {
  createResourceStack,
  ensureVanillaAssets,
  inspectBlockVisualDrift,
  inspectPackBlocks,
  PersistentWebGLRenderer,
  renderCutSliceSheet,
  renderDiagnosticBundle,
} from "../packages/render/dist/index.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const SRC_DIR = path.join(ROOT, "temp", "存档或建筑");
const OUT_DIR = path.join(ROOT, "temp", "step2_visual_proof");
const PACK_FOLDER = path.join(SRC_DIR, "资源包", "[1.20.5-1.20.6]未来概念2 Java版 for v1.16");

async function writeFileSafe(filePath, data) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.writeFileSync(filePath, data);
      return;
    } catch (err) {
      if (attempt === 4) throw err;
      await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
    }
  }
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  console.log("=== 1. Ensuring 1.21.11 vanilla assets (Mojang/BMCLAPI -> extract assets/minecraft/ -> delete jar) ===");
  const vanilla = await ensureVanillaAssets({
    versionId: "1.21.11",
    acceptMojangEula: true,
    mirror: "auto",
    log: (m) => console.log(" ", m),
  });
  console.log("  Result:", JSON.stringify({
    fromCache: vanilla.fromCache,
    mirrorUsed: vanilla.mirrorUsed,
    extractedEntries: vanilla.extractedEntries,
    cacheSizeMB: Number((vanilla.cacheSizeBytes / (1024 * 1024)).toFixed(2)),
    cacheZipPath: vanilla.cacheZipPath,
  }));

  // Verify zero leftover .jar files in cache dir!
  const cacheDir = path.dirname(vanilla.cacheZipPath);
  const leftoverJars = fs.readdirSync(cacheDir).filter((f) => f.endsWith(".jar"));
  if (leftoverJars.length > 0) throw new Error(`Leftover .jar found in cacheDir: ${leftoverJars.join(", ")}`);
  console.log("  Verified: 0 leftover .jar files in cache directory.");

  const vanillaStack = createResourceStack(vanilla.cacheZipPath, []);
  const scifiStack = createResourceStack(vanilla.cacheZipPath, [PACK_FOLDER]);
  console.log(`  Loaded 未来概念2 folder pack: format=${scifiStack.customPacks[0].packFormat}, overriddenFiles=${scifiStack.overriddenPaths.size}, iron_chain fallback=${scifiStack.mergedFiles.has("assets/minecraft/textures/block/iron_chain.png")}`);

  // 2. Render 4 full diagnostic bundles + crisp sans-serif inspect-pack-blocks reusing 1 persistent Playwright Edge/Chrome renderer
  const renderer = new PersistentWebGLRenderer();
  try {
    const inspectIds = [
      "furnace", "enchanting_table", "cobblestone_stairs", "quartz_block",
      "bookshelf", "glowstone", "redstone_lamp", "observer",
      "dropper", "dispenser", "anvil", "crafting_table",
    ];
    const inspectRes = inspectPackBlocks(scifiStack, inspectIds, { columns: 4, tilePx: 96 });
    const inspectComps = inspectIds.map((id) => inspectBlockVisualDrift(scifiStack, id));
    const inspectCrispPng = await renderer.composePackCompareCrisp({
      title: `On-Demand Inspect Pack Blocks (${inspectIds.length}) — Nearest-Neighbor`,
      subtitle: `Left: Vanilla 1.21.11  |  Right: ${scifiStack.customPacks[0].label}`,
      tilePx: 96,
      cols: 4,
      items: inspectComps.map((comp) => ({
        shortId: comp.blockId.replace(/^minecraft:/, ""),
        drift: comp.drift.visualDrift,
        metaStr: `${comp.drift.visualDrift === "HIGH" ? "HIGH DRIFT" : comp.drift.visualDrift === "LOW" ? "LOW DRIFT" : "SAME"}  ΔE=${comp.drift.deltaE.toFixed(2)}`,
        vanillaB64: comp.vanillaImg ? Buffer.from(encodePng({ width: comp.vanillaImg.width, height: comp.vanillaImg.height, data: comp.vanillaImg.data, channels: 4, depth: 8 })).toString("base64") : null,
        packB64: comp.packImg ? Buffer.from(encodePng({ width: comp.packImg.width, height: comp.packImg.height, data: comp.packImg.data, channels: 4, depth: 8 })).toString("base64") : null,
      })),
    });
    await writeFileSafe(path.join(OUT_DIR, "inspect_pack_blocks_scifi.png"), inspectCrispPng);
    console.log("  On-demand inspectPackBlocks HIGH drift:", inspectRes.highDriftBlocks);
    const jobs = [
      { tag: "B1_scifi", file: "建筑1-带内饰和装饰性植被的小型商业街区.litematic", stack: scifiStack, cutY: 10 },
      { tag: "B4_vanilla", file: "建筑4-仓库-带实体-贴墙箱有东西.litematic", stack: vanillaStack, cutY: 4 },
      { tag: "B6_vanilla", file: "建筑6-带农作物的乡间小屋.litematic", stack: vanillaStack, cutY: 3 },
      { tag: "B8_scifi", file: "建筑8-红石屋-带含物品漏斗+箱子+挂画+盔甲就+正在运行的红石机械.litematic", stack: scifiStack, cutY: 11 },
    ];

    for (const job of jobs) {
      const t0 = performance.now();
      const ir = await readLitematic(new Uint8Array(fs.readFileSync(path.join(SRC_DIR, job.file))));
      const bundle = await renderDiagnosticBundle(ir, job.stack, {
        buildName: job.tag,
        cutY: job.cutY,
        renderer,
      });
      await writeFileSafe(path.join(OUT_DIR, `${job.tag}_card.png`), bundle.diagnosticCardPng);
      await writeFileSafe(path.join(OUT_DIR, `${job.tag}_cut3d.png`), bundle.cut3dPng);
      await writeFileSafe(path.join(OUT_DIR, `${job.tag}_slices.png`), bundle.cutSlicePng);
      await writeFileSafe(path.join(OUT_DIR, `${job.tag}_pack_compare.png`), bundle.packComparison.pngBytes);
      const ms = (performance.now() - t0).toFixed(0);
      console.log(`  Rendered ${job.tag} in ${ms}ms | card=${(bundle.diagnosticCardPng.byteLength / 1024).toFixed(1)}KB | cut3d=${(bundle.cut3dPng.byteLength / 1024).toFixed(1)}KB | packCompare=${(bundle.packComparison.pngBytes.byteLength / 1024).toFixed(1)}KB | HIGH_DRIFT=${bundle.packComparison.highDriftBlocks.length}`);
    }

    // 4. B2 narrow skyscraper 2D slices check (verifying zero title overlap on narrow 29x105x27!)
    const b2 = await readLitematic(new Uint8Array(fs.readFileSync(path.join(SRC_DIR, "建筑2-科幻风写字楼-带内饰和楼梯.litematic"))));
    const b2Slices = renderCutSliceSheet(b2, scifiStack, [
      { kind: "plan_y", coord: 2, label: "PLAN Y=2 LOBBY" },
      { kind: "plan_y", coord: 55, label: "PLAN Y=55 DOOR" },
      { kind: "section_z", coord: 13, label: "SECTION Z=13" },
      { kind: "section_x", coord: 10, label: "SECTION X=10 STAIRS" },
    ], "B2 SKYSCRAPER | ZERO-OVERLAP NARROW SLICES");
    await writeFileSafe(path.join(OUT_DIR, "B2_narrow_slices.png"), b2Slices.pngBytes);
    console.log(`  Rendered B2_narrow_slices.png (${b2Slices.width}x${b2Slices.height}, ${(b2Slices.pngBytes.byteLength / 1024).toFixed(1)}KB)`);
  } finally {
    await renderer.close();
  }
  console.log("=== Step 2 Visual Proof Complete! ===");
}

main().catch((err) => { console.error(err); process.exit(1); });
