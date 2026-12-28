import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { readLitematic } from "@renoblock/io";
import { extractHardFactSkeleton, formatCompactAgentSkeleton, probeRegion, traceNetwork } from "../index.js";
import { makeBlockState, voxelIndex, VoxelPresence, type CanonicalVoxelIR } from "@renoblock/contracts";

function loadFixture(name: string): Uint8Array {
  const candidates = [
    path.resolve(process.cwd(), "fixtures/synthetic", name),
    path.resolve(process.cwd(), "../../fixtures/synthetic", name),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return new Uint8Array(fs.readFileSync(p));
  }
  throw new Error(`Synthetic fixture not found: ${name}`);
}

test("synthetic fixture 01: desensitized containers/entities, innerClearance=0 & redstone network trace", async () => {
  const ir = await readLitematic(loadFixture("01_chiral_redstone_and_containers.litematic"));
  const skel = extractHardFactSkeleton(ir);

  assert.equal(skel.clusters.length, 1);
  assert.equal(skel.clusters[0]!.doorCount, 2);
  assert.equal(skel.clusters[0]!.entityCount, 3);
  assert.equal(skel.containerSummaries.length, 4);
  assert.equal(skel.entitySummaries.length, 3);
  const compactObj = JSON.parse(formatCompactAgentSkeleton(skel)) as { probeHint: string; clusters: Array<{ ent: number }> };
  assert.equal(compactObj.clusters[0]!.ent, 3);
  assert.ok(compactObj.probeHint.includes("inspect_space"), `stale probeHint: ${compactObj.probeHint}`);

  // Desensitization invariant: no raw sign text anywhere in skeleton JSON
  assert.equal(JSON.stringify(skel).includes("UNTRUSTED_SIGN_TEXT"), false);

  // North facade must report innerClearanceMin === 0 because double chests sit directly behind z=2 at z=3
  const northFacade = skel.facades.find((f) => f.facing === "north");
  assert.ok(northFacade);
  assert.equal(northFacade.innerClearanceMin, 0);
  assert.ok(northFacade.attachedFunctionalCount >= 2);

  // Bounded probes
  const probe = probeRegion(ir, { min: { x: 4, y: 1, z: 7 }, max: { x: 9, y: 2, z: 9 } });
  assert.ok(probe.redstoneCount >= 4);
  const traced = traceNetwork(ir, { x: 4, y: 1, z: 8 }, "auto");
  assert.equal(traced.kind, "redstone");
  assert.ok(traced.nodeCount >= 4);
});

test("synthetic fixture 03: natural overhanging tree stripped, small green cluster unfrozen, underground cave capped", async () => {
  const ir = await readLitematic(loadFixture("03_mixed_terrain_and_corridor.litematic"));
  const skel = extractHardFactSkeleton(ir);

  // Cabin should be a clean major cluster NOT glued to the natural oak tree or isolated glass pad
  assert.equal(skel.clusters.length, 1, `Expected 1 cabin cluster, got ${JSON.stringify(skel.clusters.map((c) => c.bounds))}`);
  assert.equal(skel.clusters[0]!.bounds.max.x <= 8, true, "Natural oak tree trunk at x=9 must not glue into cabin");

  // Isolated 4-block glass pad should land in unfrozen smallClusters[]
  assert.equal(skel.smallClusters.length, 1);
  assert.equal(skel.smallClusters[0]!.isSmallAmbiguous, true);
  assert.equal(skel.smallClusters[0]!.voxelCount, 4);

  // Underground mine corridor detected and safely capped at the unlit natural cave boundary
  assert.ok(skel.undergroundVoids.length >= 1, "Expected underground mine shaft void");
  assert.equal(skel.undergroundVoids.some((uv) => uv.cappedAtNaturalCave), true);
});

test("traceNetwork bridges floor lever across conductive support block but not non-conductive sea_lantern", () => {
  const size = { x: 7, y: 5, z: 5 };
  const vol = size.x * size.y * size.z;
  const presence = new Uint8Array(vol);
  const paletteIndices = new Uint16Array(vol);
  const palette = [makeBlockState("minecraft:air")];
  const pMap = new Map<string, number>([[palette[0]!.stateStr, 0]]);
  const put = (x: number, y: number, z: number, id: string, props: Record<string, string> = {}) => {
    const st = makeBlockState(id, props);
    let idx = pMap.get(st.stateStr);
    if (idx === undefined) {
      idx = palette.length;
      palette.push(st);
      pMap.set(st.stateStr, idx);
    }
    const vi = voxelIndex(x, y, z, size);
    presence[vi] = VoxelPresence.BLOCK;
    paletteIndices[vi] = idx;
  };
  // Conductive bridge: floor lever (1,3,2) -> snow_block (1,2,2) -> wire (1,1,2) -> piston (2,1,2)
  put(1, 3, 2, "minecraft:lever", { face: "floor", facing: "east", powered: "false" });
  put(1, 2, 2, "minecraft:snow_block");
  put(1, 1, 2, "minecraft:redstone_wire", { north: "none", south: "none", east: "side", west: "none", power: "0" });
  put(2, 1, 2, "minecraft:sticky_piston", { facing: "up", extended: "false" });
  // Non-conductive block: wall lever (5,2,1) -> sea_lantern (5,2,2) -> wire (5,2,3)
  put(5, 2, 1, "minecraft:lever", { face: "wall", facing: "north", powered: "false" });
  put(5, 2, 2, "minecraft:sea_lantern");
  put(5, 2, 3, "minecraft:redstone_wire", { north: "none", south: "side", east: "none", west: "none", power: "0" });

  const ir: CanonicalVoxelIR = {
    edition: "java",
    versionId: "1.21.11",
    dataVersion: 4671,
    size,
    presence,
    paletteIndices,
    palette,
    sidecar: { blockEntities: [], entities: [], pendingBlockTicks: [], pendingFluidTicks: [] },
    originalFrame: {
      format: "litematic",
      sourceDataVersion: 4671,
      litematicVersion: 7,
      litematicSubVersion: 1,
      regionName: "test",
      sourceRegionCount: 1,
      sourceRegionNames: ["test"],
      originalPosition: { x: 0, y: 0, z: 0 },
      originalSignedSize: size,
      negativeShift: { x: 0, y: 0, z: 0 },
      metadata: { Name: "test", Author: "test", Description: "", RegionCount: 1, TotalVolume: vol, TotalBlocks: 7 },
    },
  };

  const conductive = traceNetwork(ir, { x: 1, y: 3, z: 2 }, "redstone");
  assert.equal(conductive.nodeCount, 3, `Expected lever+wire+piston=3, got ${conductive.nodeCount}`);

  const blocked = traceNetwork(ir, { x: 5, y: 2, z: 1 }, "redstone");
  assert.equal(blocked.nodeCount, 1, `Non-conductive sea_lantern must not bridge lever to wire, got ${blocked.nodeCount}`);
});
