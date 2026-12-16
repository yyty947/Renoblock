#!/usr/bin/env node
/**
 * Step 1 real-build verification on local 1.21.11 builds (temp/存档或建筑/):
 * 1. Exports exact round-trip & +1 outward overhang (negativeShift = -1,0,-1) .litematic files to temp/step1_verify_exports/
 * 2. Extracts 100% real automatic TopologySkeletonJSON for B1, B2, B3 and saves them to temp/step1_verify_exports/
 */
import fs from "node:fs";
import path from "node:path";
import { makeBlockState, voxelIndex, VoxelPresence } from "../packages/contracts/dist/index.js";
import { expandVolumeBounds, peekLitematicHeader, readLitematic, writeLitematic } from "../packages/io/dist/index.js";
import { extractHardFactSkeleton, formatCompactAgentSkeleton } from "../packages/core/dist/index.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const SRC_DIR = path.join(ROOT, "temp", "存档或建筑");
const OUT_DIR = path.join(ROOT, "temp", "step1_verify_exports");

const BUILDS = [
  { tag: "B1", file: "建筑1-带内饰和装饰性植被的小型商业街区.litematic" },
  { tag: "B2", file: "建筑2-科幻风写字楼-带内饰和楼梯.litematic" },
  { tag: "B3", file: "建筑3-生存基地-地形混杂和大量无关方块.litematic" },
];

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  for (const { tag, file } of BUILDS) {
    const raw = new Uint8Array(fs.readFileSync(path.join(SRC_DIR, file)));
    const origHeader = await peekLitematicHeader(raw);
    const ir = await readLitematic(raw);

    // 1. Exact round-trip export
    const exactBytes = await writeLitematic(ir);
    const exactPath = path.join(OUT_DIR, `${tag}_exact_roundtrip.litematic`);
    fs.writeFileSync(exactPath, exactBytes);
    const rereadExact = await readLitematic(exactBytes);
    let diffExact = 0;
    for (let i = 0; i < ir.presence.length; i++) {
      const a = ir.presence[i] === VoxelPresence.BLOCK ? ir.palette[ir.paletteIndices[i]].stateStr : "AIR";
      const b = rereadExact.presence[i] === VoxelPresence.BLOCK ? rereadExact.palette[rereadExact.paletteIndices[i]].stateStr : "AIR";
      if (a !== b) diffExact++;
    }

    // 2. Outward +1 overhang export (pad 1 block on -X,+X,-Z,+Z & place 4 corner stone_brick_slab markers at mid-height)
    const expanded = expandVolumeBounds(ir, { negX: 1, posX: 1, negZ: 1, posZ: 1 });
    const markerPalette = [...expanded.palette, makeBlockState("minecraft:stone_brick_slab", { type: "top", waterlogged: "false" })];
    const markerIdx = markerPalette.length - 1;
    const expPresence = new Uint8Array(expanded.presence);
    const expIndices = new Uint16Array(expanded.paletteIndices);
    const markerY = Math.min(expanded.size.y - 1, Math.max(1, Math.floor(expanded.size.y * 0.5)));
    for (const [mx, mz] of [[0, 0], [expanded.size.x - 1, 0], [0, expanded.size.z - 1], [expanded.size.x - 1, expanded.size.z - 1]]) {
      const idx = voxelIndex(mx, markerY, mz, expanded.size);
      expPresence[idx] = VoxelPresence.BLOCK;
      expIndices[idx] = markerIdx;
    }
    const expandedWithMarkers = { ...expanded, palette: markerPalette, presence: expPresence, paletteIndices: expIndices };
    const overhangBytes = await writeLitematic(expandedWithMarkers);
    const overhangPath = path.join(OUT_DIR, `${tag}_overhang_plus1_aligned.litematic`);
    fs.writeFileSync(overhangPath, overhangBytes);
    const overhangHeader = await peekLitematicHeader(overhangBytes);

    // 3. Extract 100% real auto hard-fact skeleton JSON + compact folded LLM JSON
    const t0 = performance.now();
    const skel = extractHardFactSkeleton(ir);
    const elapsedMs = (performance.now() - t0).toFixed(1);
    const skelJson = JSON.stringify(skel, null, 2);
    const compactJson = formatCompactAgentSkeleton(skel);
    fs.writeFileSync(path.join(OUT_DIR, `${tag}_auto_skeleton.json`), skelJson, "utf8");
    fs.writeFileSync(path.join(OUT_DIR, `${tag}_compact_agent_skeleton.json`), compactJson, "utf8");

    console.log(`\n=== ${tag} (${file}) ===`);
    console.log(`  Orig Pos=${JSON.stringify(origHeader.regions[0].position)} SignedSize=${JSON.stringify(origHeader.regions[0].signedSize)} MinCorner=${JSON.stringify(origHeader.regions[0].minCorner)}`);
    console.log(`  Exact round-trip diffs=${diffExact}, BEs=${rereadExact.sidecar.blockEntities.length}, Entities=${rereadExact.sidecar.entities.length}`);
    console.log(`  Overhang +1 Export Pos=${JSON.stringify(overhangHeader.regions[0].position)} Size=${JSON.stringify(overhangHeader.regions[0].signedSize)} (expected Pos = MinCorner + (-1,0,-1))`);
    console.log(`  Auto Skeleton: ${elapsedMs}ms, full=${(skelJson.length / 1024).toFixed(1)} KB, compactAgent=${(compactJson.length / 1024).toFixed(1)} KB`);
    console.log(`  ActiveBuiltBounds: ${JSON.stringify(skel.activeBuiltBounds)}`);
    console.log(`  VerticalTiers (${skel.verticalTiers.length}): ${skel.verticalTiers.slice(0, 6).map(t => `Y${t.yMin}-${t.yMax}(${t.footprintArea})`).join(", ")}${skel.verticalTiers.length > 6 ? " ..." : ""}`);
    console.log(`  Clusters (${skel.clusters.length}), SmallClusters (${skel.smallClusters.length}), UndergroundVoids (${skel.undergroundVoids.length}), Facades (${skel.facades.length})`);
    for (const c of skel.clusters.slice(0, 8)) {
      console.log(`    ${c.clusterId}: ${c.voxelCount} vox, bbox=[${c.bounds.min.x}..${c.bounds.max.x}, Y=${c.bounds.min.y}..${c.bounds.max.y}, ${c.bounds.min.z}..${c.bounds.max.z}], doors=${c.doorCount}, BE=${c.containerCount}, top=${c.topBlocks.slice(0, 3).map(b => `${b.blockId.replace("minecraft:", "")}:${b.count}`).join(",")}`);
    }
    if (skel.smallClusters.length > 0) {
      console.log(`    SmallClusters sample: ${skel.smallClusters.slice(0, 6).map(s => `${s.clusterId}(${s.voxelCount}v@${s.bounds.min.x},${s.bounds.min.y},${s.bounds.min.z}:${s.topBlocks[0]?.blockId.replace("minecraft:", "")})`).join("; ")}`);
    }
    for (const uv of skel.undergroundVoids.slice(0, 5)) {
      console.log(`    UndergroundVoid ${uv.voidId}: air=${uv.volumeAir}, Y=${uv.bounds.min.y}..${uv.bounds.max.y}, bbox=[${uv.bounds.min.x}..${uv.bounds.max.x}, ${uv.bounds.min.z}..${uv.bounds.max.z}], cappedCave=${uv.cappedAtNaturalCave}, linked=${uv.linkedClusterIds.join(",")}`);
    }
    console.log(`  TopologyEdges (${skel.topologyEdges.length}):`);
    for (const e of skel.topologyEdges.slice(0, 8)) {
      console.log(`    [${e.kind}] ${e.fromId} -> ${e.toId}: ${e.detail}`);
    }
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
