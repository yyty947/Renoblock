import test from "node:test";
import assert from "node:assert/strict";
import {
  coordsFromIndex,
  formatStateStr,
  isValidProjectId,
  makeBlockState,
  parseStateStr,
  posKey,
  resolveZoneIntentRule,
  voxelIndex,
  type PlanProposal,
  type ProjectRecord,
  type SurvivalPaletteFilter,
  type ZoneIntentRule,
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

test("Step 5a contracts: ProjectId validation, ZoneIntentRule landmark downgrade & tiered ProjectRecord/PlanProposal", () => {
  assert.equal(isValidProjectId("proj_01af9c3e"), true);
  assert.equal(isValidProjectId("proj_01AF9C3E"), false);
  assert.equal(isValidProjectId("proj_中文1234"), false);
  assert.equal(isValidProjectId("../proj_01af9c3e"), false);

  const lockedRule: ZoneIntentRule = {
    id: "z1",
    label: "Storage Vault",
    bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 5, y: 4, z: 5 } },
    intensity: "locked",
    note: "Do not touch chests",
  };
  assert.equal(resolveZoneIntentRule(lockedRule).effectiveLandmarkProtection, "none");

  const conflictRule: ZoneIntentRule = {
    id: "z2",
    label: "Clock Tower",
    intensity: "deep_rebuild",
    exteriorOrnament: "ornate",
    landmarkProtection: "strict",
    allowMove: true,
  };
  const resolved = resolveZoneIntentRule(conflictRule);
  assert.equal(resolved.effectiveLandmarkProtection, "tweakable");
  assert.equal(resolved.rule.landmarkProtection, "tweakable");
  assert.ok(resolved.downgradedWarning?.includes("tweakable"));

  const filter: SurvivalPaletteFilter = {
    enabled: true,
    preset: "mid_nether",
    bannedBlockIds: ["minecraft:netherite_block"],
    recycleFirst: true,
  };
  const proj: ProjectRecord = {
    projectId: "proj_a1b2c3d4",
    displayName: "老木屋翻新（生存主基地）",
    createdAtIso: "2026-12-20T00:00:00Z",
    updatedAtIso: "2026-12-20T00:00:00Z",
    buildProfile: "survival_base",
    edition: "java",
    versionId: "1.21.11",
    dataVersion: 4671,
    source: {
      mode: "embedded_schematic",
      originalFileName: "老木屋.litematic",
      relativeBasePath: "source/base.litematic",
      sizeBytes: 12048,
      sha256: "abc123",
    },
    customPackPaths: [],
    revision: 1,
    zoneRules: [lockedRule, resolved.rule],
    survivalFilter: filter,
  };
  assert.equal(proj.source.mode, "embedded_schematic");

  const worldRefProj: ProjectRecord = {
    ...proj,
    projectId: "proj_deadbeef",
    source: {
      mode: "readonly_world_ref",
      worldDir: "C:/saves/MegaCity",
      dimension: "overworld",
      selectionBounds: { min: { x: 0, y: 60, z: 0 }, max: { x: 120, y: 140, z: 120 } },
      regionFilesWhitelist: ["level.dat", "region/r.0.0.mca"],
    },
  };
  assert.equal(worldRefProj.source.mode, "readonly_world_ref");

  const plan: PlanProposal = {
    planId: "plan_01",
    projectId: proj.projectId,
    baseRevision: 1,
    createdAtIso: "2026-12-20T00:01:00Z",
    proposedByClient: "claude-code",
    summary: "Preserve spruce timber frame, upgrade roof depth",
    preserveLineage: true,
    recycledAnchors: ["minecraft:spruce_planks"],
    contrastTrimBlocks: ["minecraft:stone_bricks"],
    plannedGroups: [{ groupId: "c1/roof", description: "Extend gable eaves" }],
    approvalMode: "chat_or_ui",
    status: "proposed",
  };
  assert.equal(plan.approvalMode, "chat_or_ui");
});
