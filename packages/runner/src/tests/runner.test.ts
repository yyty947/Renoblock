import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gunzipSync } from "fflate";
import { read as readNbt } from "nbtify";
import { makeBlockState, voxelIndex, VoxelPresence, type CanonicalVoxelIR } from "@renoblock/contracts";
import { loadMc12111Snapshot, writeLitematic } from "@renoblock/io";
import { createBaseAnalysisSnapshot } from "@renoblock/core";
import {
  buildGameTestStructureAndFunction,
  computeCallCost,
  executeRenovationScriptSubprocess,
  gradeComprehensionReceipt,
  parseJunitXml,
  renderShortCodeSwatchPng,
  resolveApiKeySafely,
  resolveModelProfile,
  runRuleBasedRetextureBaseline,
} from "../index.js";

function makeSampleIr(): CanonicalVoxelIR {
  const size = { x: 6, y: 5, z: 6 };
  const vol = size.x * size.y * size.z;
  const palette = [
    makeBlockState("minecraft:air"),
    makeBlockState("minecraft:cobblestone"),
    makeBlockState("minecraft:oak_planks"),
    makeBlockState("minecraft:glass"),
    makeBlockState("minecraft:chest", { facing: "south", type: "single", waterlogged: "false" }),
    makeBlockState("minecraft:redstone_wire"),
  ];
  const presence = new Uint8Array(vol).fill(VoxelPresence.AIR);
  const paletteIndices = new Uint16Array(vol);
  const put = (x: number, y: number, z: number, pi: number) => {
    const i = voxelIndex(x, y, z, size);
    presence[i] = VoxelPresence.BLOCK;
    paletteIndices[i] = pi;
  };
  for (let z = 0; z < 6; z++) for (let x = 0; x < 6; x++) put(x, 0, z, 1);
  for (let y = 1; y <= 3; y++) {
    for (let x = 1; x <= 4; x++) { put(x, y, 1, 2); put(x, y, 4, 2); }
    for (let z = 1; z <= 4; z++) { put(1, y, z, 2); put(4, y, z, 2); }
  }
  put(2, 2, 1, 3);
  put(2, 1, 2, 4);
  put(3, 1, 2, 5);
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
      litematicVersion: 7,
      litematicSubVersion: 1,
      regionName: "RunnerTest",
      originalPosition: { x: 0, y: 0, z: 0 },
      originalSignedSize: size,
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    sidecar: {
      blockEntities: [
        {
          pos: { x: 2, y: 1, z: 2 },
          meta: { id: "minecraft:chest", pos: { x: 2, y: 1, z: 2 }, isNonEmpty: true, hasSignText: false },
          rawNbt: { id: "minecraft:chest", x: 2, y: 1, z: 2, Items: [{ Slot: 0, id: "minecraft:diamond", count: 4 }] },
        },
      ],
      entities: [],
      pendingBlockTicks: [],
      pendingFluidTicks: [],
    },
  };
}

test("Runner profiles, key-file safety, cost calc & visual preflight PNG swatch generation", () => {
  const ds = resolveModelProfile("deepseek-flash");
  assert.equal(ds.model.api, "openai-responses");
  assert.ok(ds.minMaxOutputTokens >= 32000);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-key-"));
  const keyFile = path.join(tmpDir, "dummy.key.txt");
  fs.writeFileSync(keyFile, "sk-test-secret-123\n");
  try {
    assert.equal(resolveApiKeySafely(ds, { DEEPSEEK_API_KEY_FILE: keyFile }), "sk-test-secret-123");
    assert.equal(resolveApiKeySafely(ds, { DEEPSEEK_API_KEY: "sk-direct", DEEPSEEK_API_KEY_FILE: keyFile }), "sk-direct");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const cost = computeCallCost(ds, { input: 100_000, cacheRead: 1_000_000, cacheWrite: 0, output: 10_000 });
  assert.equal(cost.currency, "USD");
  assert.ok(cost.total > 0.04 && cost.total < 0.06);

  const swatchPng = renderShortCodeSwatchPng("K7M4", [20, 145, 220]);
  assert.equal(swatchPng[0], 0x89);
  assert.equal(swatchPng[1], 0x50);
  assert.ok(swatchPng.byteLength > 300);
});

test("Runner set-based 03 comprehension grader & M3 DesignBrief validation", () => {
  const pass = gradeComprehensionReceipt(
    {
      floorsEstimate: 2,
      mainEntranceFacings: ["west"],
      protectedWallAnchors: [{ x: 2, y: 1, z: 2 }],
      packVisualSummary: "Bookshelves appear as glowing server racks in this sci-fi pack.",
      designBrief: {
        renovationMode: "preserve_lineage",
        recycledAnchors: ["minecraft:white_concrete", "minecraft:sea_lantern"],
        geometricUpgrade: "Add 1-block horizontal cantilevered fins and recessed curtain-wall mullions.",
        lightingPlan: "Keep recessed sea_lantern coves and linear end_rod accents.",
      },
    },
    {
      baseVolumeHash: "abc123",
      storiesCount: 2,
      doorFacings: ["east", "west"], // multi-door set (like B12!)
      primaryFacings: ["east", "west"],
      highDriftCount: 6,
      requireDesignBrief: true,
      expectedRenovationMode: "preserve_lineage",
    },
  );
  assert.equal(pass.autoGrade.passed, true);

  const failPack = gradeComprehensionReceipt(
    { floorsEstimate: 2, mainEntranceFacings: ["east"], protectedWallAnchors: [], designBrief: { renovationMode: "preserve_lineage", recycledAnchors: [], geometricUpgrade: "Deepen bays", lightingPlan: "Concealed lighting" } },
    { baseVolumeHash: "abc123", storiesCount: 2, doorFacings: ["east"], primaryFacings: ["east"], highDriftCount: 3, requireDesignBrief: true, expectedRenovationMode: "preserve_lineage" },
  );
  assert.equal(failPack.autoGrade.passed, false);
  assert.equal(failPack.autoGrade.packSummaryOk, false);
});

test("Runner subprocess sandbox executes script, blocks Math.random() & generates $0 baseline", async () => {
  const ir = makeSampleIr();
  const mcSnap = loadMc12111Snapshot();
  const { snapshot, lockResult } = createBaseAnalysisSnapshot(ir, { snapshot: mcSnap });
  const baseline = await runRuleBasedRetextureBaseline(ir, snapshot, lockResult, mcSnap);
  assert.ok(baseline.editedVoxels > 10);
  assert.equal(baseline.audit.offline_checks.passed, true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-sandbox-"));
  try {
    const basePath = path.join(tmpDir, "base.litematic");
    fs.writeFileSync(basePath, await writeLitematic(ir));

    // Reject Math.random()
    const badScript = path.join(tmpDir, "bad.mjs");
    fs.writeFileSync(badScript, "export default function(ctx){ Math.random(); }");
    const badRes = await executeRenovationScriptSubprocess({
      baseLitematicPath: basePath,
      scriptPath: badScript,
      outputLitematicPath: path.join(tmpDir, "bad_out.litematic"),
      resultJsonPath: path.join(tmpDir, "bad_res.json"),
      profile: "survival_base",
      seed: 42,
    });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.hasMathRandom, true);

    // Valid isolated subprocess run
    const goodScript = path.join(tmpDir, "good.mjs");
    fs.writeFileSync(
      goodScript,
      `export default function renovate(ctx) {
        ctx.inGroup("c1/walls", () => {
          ctx.preserveReplace(ctx.getBounds(), ["minecraft:oak_planks"], ctx.pat.solid("minecraft:spruce_planks"), { includeReskinnable: true });
        });
      }`,
    );
    const goodRes = await executeRenovationScriptSubprocess({
      baseLitematicPath: basePath,
      scriptPath: goodScript,
      outputLitematicPath: path.join(tmpDir, "good_out.litematic"),
      resultJsonPath: path.join(tmpDir, "good_res.json"),
      profile: "survival_base",
      seed: 42,
    });
    assert.equal(goodRes.ok, true);
    assert.equal(goodRes.audit?.offline_checks.passed, true);
    assert.ok((goodRes.editedVoxels ?? 0) > 10);
    assert.equal(goodRes.trialRevertChecks?.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("GameTest structure exporter & JUnit XML parser produce valid MC 1.21.11 datapack artifacts", async () => {
  const ir = makeSampleIr();
  const built = await buildGameTestStructureAndFunction({ testId: "Sample-House!", ir });
  assert.equal(built.testId, "sample_house");
  assert.ok(built.totalChecks >= 4);
  assert.ok(built.verifyMcfunction.includes("Items[0]"));
  assert.ok(built.verifyMcfunction.includes("minecraft:redstone_wire"));
  assert.ok(built.verifyMcfunction.includes("setblock ~1 ~ ~ minecraft:redstone_block"));

  const decoded = await readNbt(gunzipSync(built.structureNbtGzip), { endian: "big", compression: null, bedrockLevel: false });
  const root = decoded.data as Record<string, unknown>;
  assert.equal(Number(root.DataVersion), 4671);
  assert.ok(Array.isArray(root.palette) && root.palette.length >= 6);
  assert.ok(Array.isArray(root.blocks) && root.blocks.length >= 40);

  const xml = `<?xml version="1.0" encoding="UTF-8"?><testsuites><testsuite name="gametest"><testcase name="renoblock:b8_ok" time="10.42"/><testcase name="renoblock:b8_bad" time="10.50"><failure message="FAIL:b8_bad">failed</failure></testcase></testsuite></testsuites>`;
  const parsed = parseJunitXml(xml);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]!.passed, true);
  assert.equal(parsed[1]!.passed, false);
  assert.equal(parsed[1]!.failureMessage, "FAIL:b8_bad");
});
