import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { readLitematic } from "@renoblock/io";
import { extractHardFactSkeleton, probeRegion, traceNetwork } from "../index.js";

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
  assert.equal(skel.containerSummaries.length, 4);
  assert.equal(skel.entitySummaries.length, 3);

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
