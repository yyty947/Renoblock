import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { encode as encodePng } from "fast-png";
import { makeBlockState, VoxelPresence, type CanonicalVoxelIR } from "@renoblock/contracts";
import { loadVersionSnapshot } from "@renoblock/io";
import { buildSceneMeshes, createResourceStack } from "../index.js";

test("D2 render: buildSceneMeshes resolves Java 26.2 snapshot by ir.dataVersion so 26.2 non-full-cube blocks never wrongly cull adjacent stone faces", () => {
  const snap4671 = loadVersionSnapshot(4671);
  const snap4903 = loadVersionSnapshot(4903);

  // Discover real 26.2-only non-full-cube blocks dynamically from bundled authentic 26.2 physics snapshot
  const nonFullCube262: string[] = [];
  for (const [blockId, physEntry] of Object.entries(snap4903.physicsByBlock)) {
    if (snap4671.blocks[blockId]) continue;
    const basePred = snap4903.predicates[physEntry.base]!;
    if (
      !basePred.isAir &&
      !basePred.isFluid &&
      !(
        basePred.occludes &&
        basePred.lightBlock === 15 &&
        basePred.isFaceSturdyUp &&
        basePred.isFaceSturdyDown &&
        basePred.isFaceSturdySide
      )
    ) {
      nonFullCube262.push(blockId);
      if (nonFullCube262.length >= 4) break;
    }
  }
  assert.ok(nonFullCube262.length >= 4, `Expected >=4 non-full-cube 26.2-only blocks, found ${nonFullCube262.length}`);

  // 3x3x3 dv=4903 IR: center stone at (1,1,1) surrounded on 4 horizontal sides by 26.2-only non-full-cube blocks
  const size = { x: 3, y: 3, z: 3 };
  const vol = 27;
  const presence = new Uint8Array(vol).fill(VoxelPresence.AIR);
  const paletteIndices = new Uint16Array(vol);
  const palette = [
    makeBlockState("minecraft:air"),
    makeBlockState("minecraft:stone"),
    ...nonFullCube262.map((id) => makeBlockState(id, snap4903.blocks[id]!.defaultProperties)),
  ];
  const set = (x: number, y: number, z: number, pIdx: number) => {
    const idx = (y * size.z + z) * size.x + x;
    presence[idx] = VoxelPresence.BLOCK;
    paletteIndices[idx] = pIdx;
  };
  set(1, 1, 1, 1); // center stone
  set(2, 1, 1, 2);
  set(0, 1, 1, 3);
  set(1, 1, 2, 4);
  set(1, 1, 0, 5);

  const ir: CanonicalVoxelIR = {
    edition: "java",
    versionId: "26.2",
    dataVersion: 4903,
    size,
    palette,
    presence,
    paletteIndices,
    originalFrame: {
      format: "litematic",
      sourceDataVersion: 4903,
      regionName: "test_26_2_cull",
      originalPosition: { x: 0, y: 0, z: 0 },
      originalSignedSize: size,
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    sidecar: { blockEntities: [], entities: [], pendingBlockTicks: [], pendingFluidTicks: [] },
  };

  // Self-contained minimal test pack with cube_all stone model + 1x1 opaque PNG (zero external cache needed!)
  const tmpPack = fs.mkdtempSync(path.join(os.tmpdir(), "rb_d2_render_pack_"));
  try {
    fs.mkdirSync(path.join(tmpPack, "assets", "minecraft", "blockstates"), { recursive: true });
    fs.mkdirSync(path.join(tmpPack, "assets", "minecraft", "models", "block"), { recursive: true });
    fs.mkdirSync(path.join(tmpPack, "assets", "minecraft", "textures", "block"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpPack, "pack.mcmeta"),
      JSON.stringify({ pack: { pack_format: 75, description: "d2 cull test pack" } }),
    );
    fs.writeFileSync(
      path.join(tmpPack, "assets", "minecraft", "blockstates", "stone.json"),
      JSON.stringify({ variants: { "": { model: "minecraft:block/stone" } } }),
    );
    fs.writeFileSync(
      path.join(tmpPack, "assets", "minecraft", "models", "block", "stone.json"),
      JSON.stringify({
        textures: { all: "minecraft:block/stone" },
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
    const pngBytes = encodePng({ width: 1, height: 1, data: new Uint8Array([128, 128, 128, 255]), depth: 8, channels: 4 });
    fs.writeFileSync(path.join(tmpPack, "assets", "minecraft", "textures", "block", "stone.png"), pngBytes);

    const stack = createResourceStack(tmpPack, []);
    const clipCenter = { min: { x: 1, y: 1, z: 1 }, max: { x: 1, y: 1, z: 1 } };
    const defaultMesh = buildSceneMeshes(ir, stack, { mode: "textured", clipBounds: clipCenter });
    const explicit4903Mesh = buildSceneMeshes(ir, stack, { mode: "textured", clipBounds: clipCenter, snapshot: snap4903 });
    const wrong4671Mesh = buildSceneMeshes(ir, stack, { mode: "textured", clipBounds: clipCenter, snapshot: snap4671 });

    assert.equal(defaultMesh.opaque.quadCount, 6, "Center stone cube MUST keep all 6 faces next to 26.2 non-full-cube blocks!");
    assert.equal(defaultMesh.opaque.quadCount, explicit4903Mesh.opaque.quadCount);
    assert.equal(wrong4671Mesh.opaque.quadCount, 2, "Control check: stale 4671 snapshot WOULD wrongly cull 4 side faces!");
  } finally {
    fs.rmSync(tmpPack, { recursive: true, force: true });
  }
});
