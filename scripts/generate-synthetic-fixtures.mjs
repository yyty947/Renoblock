#!/usr/bin/env node
/**
 * Generates 3 deterministic 16x16x16 synthetic golden .litematic v7 (1.21.11 / DataVersion 4671) fixtures
 * under fixtures/synthetic/ for zero-external-asset CI and regression testing.
 */
import fs from "node:fs";
import path from "node:path";
import * as NBT from "nbtify";
import { makeBlockState, voxelIndex, VoxelPresence } from "../packages/contracts/dist/index.js";
import { writeLitematic } from "../packages/io/dist/index.js";

const OUT_DIR = path.resolve(import.meta.dirname, "..", "fixtures", "synthetic");
const SIZE = { x: 16, y: 16, z: 16 };
const VOL = 16 * 16 * 16;

function createBuilder(regionName, originalPosition, originalSignedSize) {
  const palette = [makeBlockState("minecraft:air")];
  const pMap = new Map([["minecraft:air", 0]]);
  const presence = new Uint8Array(VOL).fill(VoxelPresence.AIR);
  const paletteIndices = new Uint16Array(VOL).fill(0);
  const blockEntities = [];
  const entities = [];

  const intern = (blockId, props = {}) => {
    const spec = makeBlockState(blockId, props);
    let idx = pMap.get(spec.stateStr);
    if (idx === undefined) {
      idx = palette.length;
      palette.push(spec);
      pMap.set(spec.stateStr, idx);
    }
    return idx;
  };

  const set = (x, y, z, blockId, props = {}) => {
    const i = voxelIndex(x, y, z, SIZE);
    const pIdx = intern(blockId, props);
    presence[i] = pIdx === 0 ? VoxelPresence.AIR : VoxelPresence.BLOCK;
    paletteIndices[i] = pIdx;
  };

  const fill = (x0, y0, z0, x1, y1, z1, blockId, props = {}) => {
    for (let y = y0; y <= y1; y++)
      for (let z = z0; z <= z1; z++)
        for (let x = x0; x <= x1; x++)
          set(x, y, z, blockId, props);
  };

  const build = () => ({
    edition: "java",
    versionId: "1.21.11",
    dataVersion: 4671,
    size: SIZE,
    palette,
    presence,
    paletteIndices,
    originalFrame: {
      format: "litematic",
      sourceDataVersion: 4671,
      litematicVersion: 7,
      litematicSubVersion: 1,
      regionName,
      originalPosition,
      originalSignedSize,
      negativeShift: { x: 0, y: 0, z: 0 },
      metadata: { Author: "Renoblock", Name: regionName, Description: "Synthetic 16^3 golden test fixture (GPL-3.0)" },
    },
    sidecar: { blockEntities, entities, pendingBlockTicks: [], pendingFluidTicks: [] },
  });

  return { set, fill, blockEntities, entities, build };
}

async function buildFixture1() {
  const b = createBuilder("ChiralRedstoneContainers", { x: 0, y: 0, z: 0 }, { x: 16, y: 16, z: 16 });
  // Stone brick platform & L-shaped wall
  b.fill(2, 0, 2, 13, 0, 13, "minecraft:stone_bricks");
  b.fill(2, 1, 2, 13, 5, 2, "minecraft:oak_planks");
  b.fill(2, 1, 2, 2, 5, 13, "minecraft:oak_planks");
  // Asymmetric chiral stairs & double doors
  b.set(4, 1, 2, "minecraft:oak_door", { facing: "south", half: "lower", hinge: "left", open: "false", powered: "false" });
  b.set(4, 2, 2, "minecraft:oak_door", { facing: "south", half: "upper", hinge: "left", open: "false", powered: "false" });
  b.set(5, 1, 2, "minecraft:oak_door", { facing: "south", half: "lower", hinge: "right", open: "false", powered: "false" });
  b.set(5, 2, 2, "minecraft:oak_door", { facing: "south", half: "upper", hinge: "right", open: "false", powered: "false" });
  b.set(3, 5, 3, "minecraft:oak_stairs", { facing: "north", half: "bottom", shape: "inner_left", waterlogged: "false" });
  b.set(12, 5, 3, "minecraft:oak_stairs", { facing: "east", half: "top", shape: "outer_right", waterlogged: "false" });
  // Double chest directly behind north wall (innerClearance = 0!)
  b.set(7, 1, 3, "minecraft:chest", { facing: "south", type: "right", waterlogged: "false" });
  b.set(8, 1, 3, "minecraft:chest", { facing: "south", type: "left", waterlogged: "false" });
  b.blockEntities.push({
    pos: { x: 7, y: 1, z: 3 },
    meta: { id: "minecraft:chest", pos: { x: 7, y: 1, z: 3 }, isNonEmpty: true, filledSlots: 2, hasSignText: false },
    rawNbt: {
      id: "minecraft:chest", x: new NBT.Int32(7), y: new NBT.Int32(1), z: new NBT.Int32(3),
      Items: [
        { Slot: new NBT.Int8(0), id: "minecraft:diamond", count: new NBT.Int32(8) },
        { Slot: new NBT.Int8(1), id: "minecraft:redstone", count: new NBT.Int32(32) },
      ],
    },
  });
  b.blockEntities.push({
    pos: { x: 8, y: 1, z: 3 },
    meta: { id: "minecraft:chest", pos: { x: 8, y: 1, z: 3 }, isNonEmpty: true, filledSlots: 1, hasSignText: false },
    rawNbt: {
      id: "minecraft:chest", x: new NBT.Int32(8), y: new NBT.Int32(1), z: new NBT.Int32(3),
      Items: [{ Slot: new NBT.Int8(0), id: "minecraft:cobblestone", count: new NBT.Int32(64) }],
    },
  });
  // Furnace & sign with dummy text
  b.set(10, 1, 3, "minecraft:furnace", { facing: "south", lit: "false" });
  b.blockEntities.push({
    pos: { x: 10, y: 1, z: 3 },
    meta: { id: "minecraft:furnace", pos: { x: 10, y: 1, z: 3 }, isNonEmpty: false, hasSignText: false },
    rawNbt: { id: "minecraft:furnace", x: new NBT.Int32(10), y: new NBT.Int32(1), z: new NBT.Int32(3), Items: [] },
  });
  b.set(11, 2, 3, "minecraft:oak_wall_sign", { facing: "south", waterlogged: "false" });
  b.blockEntities.push({
    pos: { x: 11, y: 2, z: 3 },
    meta: { id: "minecraft:sign", pos: { x: 11, y: 2, z: 3 }, isNonEmpty: false, hasSignText: true },
    rawNbt: {
      id: "minecraft:sign", x: new NBT.Int32(11), y: new NBT.Int32(2), z: new NBT.Int32(3),
      front_text: { messages: ['"UNTRUSTED_SIGN_TEXT"', '""', '""', '""'] },
    },
  });
  // Redstone circuit (observer -> repeater -> piston -> slime_block)
  b.set(4, 1, 8, "minecraft:observer", { facing: "west", powered: "false" });
  b.set(5, 1, 8, "minecraft:repeater", { delay: "2", facing: "west", locked: "false", powered: "false" });
  b.set(6, 1, 8, "minecraft:redstone_wire", { east: "side", north: "none", power: "0", south: "none", west: "side" });
  b.set(7, 1, 8, "minecraft:sticky_piston", { extended: "false", facing: "east" });
  b.set(8, 1, 8, "minecraft:slime_block");
  // Entities using 1.21.5+ block_pos (even-width 2x2 painting, item_frame, armor_stand)
  b.entities.push({
    meta: { id: "minecraft:painting", pos: { x: 8.0, y: 3.0, z: 3.03125 }, anchor: { kind: "block_pos", pos: { x: 7, y: 3, z: 3 } }, facing: "south" },
    rawNbt: { id: "minecraft:painting", Pos: [8.0, 3.0, 3.03125], block_pos: new Int32Array([7, 3, 3]), facing: new NBT.Int8(0), variant: "minecraft:match" },
  });
  b.entities.push({
    meta: { id: "minecraft:item_frame", pos: { x: 3.03125, y: 2.5, z: 6.5 }, anchor: { kind: "block_pos", pos: { x: 3, y: 2, z: 6 } }, facing: "east" },
    rawNbt: { id: "minecraft:item_frame", Pos: [3.03125, 2.5, 6.5], block_pos: new Int32Array([3, 2, 6]), Facing: new NBT.Int8(5) },
  });
  b.entities.push({
    meta: { id: "minecraft:armor_stand", pos: { x: 11.5, y: 1.0, z: 10.5 }, anchor: { kind: "double_pos", pos: { x: 11, y: 1, z: 10 } } },
    rawNbt: { id: "minecraft:armor_stand", Pos: [11.5, 1.0, 10.5], Rotation: [new NBT.Float32(90), new NBT.Float32(0)] },
  });
  return writeLitematic(b.build());
}

async function buildFixture2() {
  // Negative-size selection like 建筑1: Position=(15,0,15), Size=(-16,16,-16) -> minCorner=(0,0,0)
  const b = createBuilder("NegativeSizeOverhangHouse", { x: 15, y: 0, z: 15 }, { x: -16, y: 16, z: -16 });
  // Compact pitched-roof survival cottage [3..12] x [1..10] x [3..12]
  b.fill(3, 0, 3, 12, 0, 12, "minecraft:cobblestone");
  for (let y = 1; y <= 5; y++) {
    for (let x = 3; x <= 12; x++) {
      b.set(x, y, 3, x === 3 || x === 12 ? "minecraft:oak_log" : "minecraft:oak_planks", x === 3 || x === 12 ? { axis: "y" } : {});
      b.set(x, y, 12, x === 3 || x === 12 ? "minecraft:oak_log" : "minecraft:oak_planks", x === 3 || x === 12 ? { axis: "y" } : {});
    }
    for (let z = 4; z <= 11; z++) {
      b.set(3, y, z, "minecraft:oak_planks");
      b.set(12, y, z, "minecraft:oak_planks");
    }
  }
  // Front door on south face (z=12)
  b.set(7, 1, 12, "minecraft:oak_door", { facing: "north", half: "lower", hinge: "left", open: "false", powered: "false" });
  b.set(7, 2, 12, "minecraft:oak_door", { facing: "north", half: "upper", hinge: "left", open: "false", powered: "false" });
  // Pitched stair roof running east-west along X
  for (let step = 0; step <= 4; step++) {
    const y = 6 + step;
    const zN = 3 + step;
    const zS = 12 - step;
    for (let x = 3; x <= 12; x++) {
      b.set(x, y, zN, "minecraft:spruce_stairs", { facing: "south", half: "bottom", shape: "straight", waterlogged: "false" });
      b.set(x, y, zS, "minecraft:spruce_stairs", { facing: "north", half: "bottom", shape: "straight", waterlogged: "false" });
    }
  }
  // Chest inside + decorative persistent leaf
  b.set(4, 1, 4, "minecraft:chest", { facing: "south", type: "single", waterlogged: "false" });
  b.blockEntities.push({
    pos: { x: 4, y: 1, z: 4 },
    meta: { id: "minecraft:chest", pos: { x: 4, y: 1, z: 4 }, isNonEmpty: false, hasSignText: false },
    rawNbt: { id: "minecraft:chest", x: new NBT.Int32(4), y: new NBT.Int32(1), z: new NBT.Int32(4), Items: [] },
  });
  return writeLitematic(b.build(), { preserveOriginalSignedFrame: true });
}

async function buildFixture3() {
  // Mixed terrain (Y=0..7) + natural overhanging tree + cabin + underground mine shaft into unlit cave + small green cluster
  const b = createBuilder("MixedTerrainAndCorridor", { x: 0, y: 0, z: 0 }, { x: 16, y: 16, z: 16 });
  // Natural stone/dirt/grass ground
  b.fill(0, 0, 0, 15, 5, 15, "minecraft:stone");
  b.fill(0, 6, 0, 15, 6, 15, "minecraft:dirt");
  b.fill(0, 7, 0, 15, 7, 15, "minecraft:grass_block", { snowy: "false" });
  // Artificial cobblestone mine shaft stepping down along +X from cabin floor (x=4,y=7,z=5) into cave edge (x=8,y=3,z=5)
  b.fill(8, 1, 4, 14, 4, 12, "minecraft:air");
  for (let s = 0; s < 5; s++) {
    const x = 4 + s, y = 7 - s, z = 5;
    b.set(x, y, z, "minecraft:cobblestone_stairs", { facing: "west", half: "bottom", shape: "straight", waterlogged: "false" });
    b.set(x, y + 1, z, "minecraft:air");
    b.set(x, y + 2, z, "minecraft:air");
    if (s === 2) b.set(x, y + 1, z - 1, "minecraft:torch");
  }
  // Small wooden cabin [2..7] x [8..12] x [2..7]
  b.fill(2, 8, 2, 7, 8, 7, "minecraft:oak_planks");
  for (let y = 9; y <= 11; y++) {
    for (let x = 2; x <= 7; x++) { b.set(x, y, 2, "minecraft:oak_planks"); b.set(x, y, 7, "minecraft:oak_planks"); }
    for (let z = 3; z <= 6; z++) { b.set(2, y, z, "minecraft:oak_planks"); b.set(7, y, z, "minecraft:oak_planks"); }
  }
  b.fill(2, 12, 2, 7, 12, 7, "minecraft:spruce_planks");
  b.set(4, 9, 7, "minecraft:oak_door", { facing: "north", half: "lower", hinge: "left", open: "false", powered: "false" });
  b.set(4, 10, 7, "minecraft:oak_door", { facing: "north", half: "upper", hinge: "left", open: "false", powered: "false" });
  // Natural oak tree right next to cabin (trunk at x=9,z=4, persistent=false leaves touching cabin roof edge!)
  b.fill(9, 8, 4, 9, 12, 4, "minecraft:oak_log", { axis: "y" });
  b.fill(7, 12, 2, 11, 14, 6, "minecraft:oak_leaves", { distance: "2", persistent: "false", waterlogged: "false" });
  // Dirt path in yard (must not bridge cabin to small cluster)
  b.fill(4, 7, 8, 12, 7, 9, "minecraft:dirt_path");
  // Isolated small green unknown cluster (4 blocks of glass + stone_slab at x=12..13, y=8, z=12..13)
  b.fill(12, 8, 12, 13, 8, 13, "minecraft:glass");
  return writeLitematic(b.build());
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const specs = [
    ["01_chiral_redstone_and_containers.litematic", await buildFixture1()],
    ["02_negative_size_overhang_house.litematic", await buildFixture2()],
    ["03_mixed_terrain_and_corridor.litematic", await buildFixture3()],
  ];
  for (const [name, bytes] of specs) {
    const outPath = path.join(OUT_DIR, name);
    fs.writeFileSync(outPath, bytes);
    console.log(`Wrote ${name} (${bytes.length} bytes)`);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
