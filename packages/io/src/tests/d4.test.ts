import test from "node:test";
import assert from "node:assert/strict";
import { makeBlockState, type BlockStateSpec, type HorizontalDir, type Vec3 } from "@renoblock/contracts";
import {
  ALL_D4_TRANSFORMS,
  composeD4,
  invertD4,
  transformBlockStateD4,
  transformedSize,
  transformHangingAnchorD4,
  transformVoxelPos,
} from "../d4.js";

test("D4 group axioms: compose(t, invert(t)) === identity and voxel bijection holds", () => {
  const size = { x: 5, y: 4, z: 7 };
  for (const t of ALL_D4_TRANSFORMS) {
    const inv = invertD4(t);
    assert.deepEqual(composeD4(t, inv), { rotY: 0, mirrorX: false });
    assert.deepEqual(composeD4(inv, t), { rotY: 0, mirrorX: false });

    const tSize = transformedSize(size, t);
    const seen = new Set<string>();
    for (let y = 0; y < size.y; y++) {
      for (let z = 0; z < size.z; z++) {
        for (let x = 0; x < size.x; x++) {
          const p1 = transformVoxelPos({ x, y, z }, size, t);
          assert.ok(p1.x >= 0 && p1.x < tSize.x && p1.z >= 0 && p1.z < tSize.z);
          seen.add(`${p1.x},${p1.y},${p1.z}`);
          const pBack = transformVoxelPos(p1, tSize, inv);
          assert.deepEqual(pBack, { x, y, z });
        }
      }
    }
    assert.equal(seen.size, size.x * size.y * size.z);
  }
});

test("64+ chiral block-state combinations invert cleanly and mirror left/right chirality", () => {
  const chiralSamples: BlockStateSpec[] = [
    makeBlockState("minecraft:oak_stairs", { facing: "north", half: "bottom", shape: "inner_left", waterlogged: "false" }),
    makeBlockState("minecraft:oak_stairs", { facing: "east", half: "top", shape: "outer_right", waterlogged: "true" }),
    makeBlockState("minecraft:oak_door", { facing: "south", half: "lower", hinge: "left", open: "false", powered: "false" }),
    makeBlockState("minecraft:chest", { facing: "west", type: "right", waterlogged: "false" }),
    makeBlockState("minecraft:rail", { shape: "south_east", waterlogged: "false" }),
    makeBlockState("minecraft:powered_rail", { shape: "ascending_east", powered: "false", waterlogged: "false" }),
    makeBlockState("minecraft:chiseled_bookshelf", {
      facing: "north",
      slot_0_occupied: "true",
      slot_1_occupied: "false",
      slot_2_occupied: "false",
      slot_3_occupied: "false",
      slot_4_occupied: "false",
      slot_5_occupied: "true",
    }),
    makeBlockState("minecraft:oak_fence", { north: "true", east: "true", south: "false", west: "false", waterlogged: "false" }),
    makeBlockState("minecraft:oak_sign", { rotation: "3", waterlogged: "false" }),
    makeBlockState("minecraft:crafter", { orientation: "north_up", crafting: "false", triggered: "false" }),
  ];

  let casesChecked = 0;
  for (const spec of chiralSamples) {
    for (const t of ALL_D4_TRANSFORMS) {
      const inv = invertD4(t);
      const fwd = transformBlockStateD4(spec, t);
      const back = transformBlockStateD4(fwd, inv);
      assert.deepEqual(back, spec, `Inverse failed for ${spec.stateStr} under ${JSON.stringify(t)}`);
      casesChecked++;
    }
  }
  assert.ok(casesChecked >= 64, `Expected >=64 combinations, checked ${casesChecked}`);

  // Explicit chirality sanity checks under pure mirrorX
  const mirrorOnly = { rotY: 0 as const, mirrorX: true };
  assert.equal(transformBlockStateD4(chiralSamples[0]!, mirrorOnly).properties.shape, "inner_right");
  assert.equal(transformBlockStateD4(chiralSamples[2]!, mirrorOnly).properties.hinge, "right");
  assert.equal(transformBlockStateD4(chiralSamples[3]!, mirrorOnly).properties.type, "left");
  assert.equal(transformBlockStateD4(chiralSamples[3]!, mirrorOnly).properties.facing, "east");
  assert.equal(transformBlockStateD4(chiralSamples[4]!, mirrorOnly).properties.shape, "south_west");
  const mirroredShelf = transformBlockStateD4(chiralSamples[6]!, mirrorOnly);
  assert.equal(mirroredShelf.properties.slot_0_occupied, "false");
  assert.equal(mirroredShelf.properties.slot_2_occupied, "true");
  assert.equal(mirroredShelf.properties.slot_3_occupied, "true");
  assert.equal(mirroredShelf.properties.slot_5_occupied, "false");
});

test("even-width & odd-width hanging paintings map exact block footprints 1:1 across all 8 D4 transforms", () => {
  // Minecraft painting occupied horizontal blocks along facing.rotateYCCW():
  // offset start = -floor((W-1)/2), count = W along ccw vector
  const ccwVec: Record<HorizontalDir, Vec3> = {
    north: { x: -1, y: 0, z: 0 },
    east: { x: 0, y: 0, z: -1 },
    south: { x: 1, y: 0, z: 0 },
    west: { x: 0, y: 0, z: 1 },
  };
  const footprint = (anchor: Vec3, facing: HorizontalDir, width: number): string[] => {
    const start = -Math.floor((width - 1) / 2);
    const v = ccwVec[facing];
    const cells: string[] = [];
    for (let i = 0; i < width; i++) {
      const k = start + i;
      cells.push(`${anchor.x + v.x * k},${anchor.y},${anchor.z + v.z * k}`);
    }
    return cells.sort();
  };

  const size = { x: 12, y: 8, z: 12 };
  const dirs: HorizontalDir[] = ["north", "east", "south", "west"];
  for (const width of [1, 2, 3, 4]) {
    for (const facing of dirs) {
      const anchor = { x: 5, y: 3, z: 6 };
      const origCells = footprint(anchor, facing, width);
      for (const t of ALL_D4_TRANSFORMS) {
        const expectedCells = origCells
          .map((s) => {
            const [x, y, z] = s.split(",").map(Number) as [number, number, number];
            const p = transformVoxelPos({ x, y, z }, size, t);
            return `${p.x},${p.y},${p.z}`;
          })
          .sort();
        const res = transformHangingAnchorD4(anchor, facing, width, size, t);
        const actualCells = footprint(res.blockPos, res.facing, width);
        assert.deepEqual(
          actualCells,
          expectedCells,
          `Painting W=${width} facing=${facing} under ${JSON.stringify(t)} footprint mismatch`,
        );
      }
    }
  }
});
