import test from "node:test";
import assert from "node:assert/strict";
import {
  coordsFromIndex,
  formatStateStr,
  makeBlockState,
  parseStateStr,
  posKey,
  voxelIndex,
} from "../index.js";

test("voxelIndex and coordsFromIndex round-trip across YZX bounds", () => {
  const size = { x: 7, y: 5, z: 11 };
  const seen = new Set<number>();
  for (let y = 0; y < size.y; y++) {
    for (let z = 0; z < size.z; z++) {
      for (let x = 0; x < size.x; x++) {
        const idx = voxelIndex(x, y, z, size);
        assert.equal(seen.has(idx), false);
        seen.add(idx);
        assert.deepEqual(coordsFromIndex(idx, size), { x, y, z });
      }
    }
  }
  assert.equal(seen.size, size.x * size.y * size.z);
  assert.throws(() => voxelIndex(-1, 0, 0, size), RangeError);
  assert.throws(() => voxelIndex(size.x, 0, 0, size), RangeError);
});

test("makeBlockState & parseStateStr enforce canonical sorted string properties", () => {
  const st = makeBlockState("minecraft:oak_stairs", { waterlogged: "false", facing: "north", half: "bottom" });
  assert.equal(st.stateStr, "minecraft:oak_stairs[facing=north,half=bottom,waterlogged=false]");
  assert.deepEqual(parseStateStr(st.stateStr), st);
  assert.equal(formatStateStr("minecraft:stone"), "minecraft:stone");
  assert.equal(posKey(1, -2, 3), "1,-2,3");
});
