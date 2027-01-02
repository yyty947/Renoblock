import test from "node:test";
import assert from "node:assert/strict";
import {
  chunkKey,
  computeConnectedChunkIslands,
  coordsFromIndex,
  decodeWorldMapTileBinary,
  encodeWorldMapTileBinary,
  formatStateStr,
  isApprovalBindingValid,
  isValidDimensionId,
  isValidProjectId,
  makeBlockState,
  MC_1_21_11_VERSION_CONTEXT,
  normalizeDimensionId,
  parseChunkKey,
  parseStateStr,
  posKey,
  resolveZoneIntentRule,
  voxelIndex,
  VoxelPresence,
  WORLD_MAP_ELIG_GREEN,
  WORLD_MAP_ELIG_YELLOW,
  WORLD_MAP_EMPTY_HEIGHT,
  type CoverageRegionSpec,
  type GroupedPatchArtifact,
  type PlanProposal,
  type PlayerApprovalBinding,
  type ProjectRecord,
  type SurvivalPaletteFilter,
  type ZoneAnnotation,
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

test("D-29 Wave 0 contracts: DimensionId normalization, VersionContext, CoverageState, ApprovalBinding & GroupedPatchArtifact", () => {
  assert.equal(normalizeDimensionId("overworld"), "minecraft:overworld");
  assert.equal(normalizeDimensionId("the_nether"), "minecraft:the_nether");
  assert.equal(normalizeDimensionId("the_end"), "minecraft:the_end");
  assert.equal(normalizeDimensionId("minecraft:the_sift"), "minecraft:the_sift");
  assert.equal(isValidDimensionId("modid:custom/realm_1"), true);
  assert.equal(isValidDimensionId("BAD:Upper"), false);
  assert.throws(() => normalizeDimensionId("not_a_dim"), RangeError);

  assert.equal(MC_1_21_11_VERSION_CONTEXT.dataVersion, 4671);
  assert.equal(MC_1_21_11_VERSION_CONTEXT.capabilities.worldWriteBack, true);

  const cov: CoverageRegionSpec = {
    bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 15, y: 63, z: 15 } },
    dataState: "missing_slot",
    boundarySource: "unknown",
  };
  assert.equal(cov.dataState, "missing_slot");

  const approval: PlayerApprovalBinding = {
    approvalId: "apr_001",
    projectId: "proj_a1b2c3d4",
    revision: 3,
    approvedBy: "webui_player",
    baseSiteDigest: "base_hash_1",
    enabledGroupIds: ["g2", "g1"],
    rulesDigest: "rules_hash_1",
    resultSiteDigest: "res_hash_1",
    requiredEvidenceDigests: ["audit_hash_1"],
    approvedAtIso: "2026-12-30T10:00:00Z",
  };
  assert.equal(
    isApprovalBindingValid(approval, {
      projectId: "proj_a1b2c3d4",
      revision: 3,
      baseSiteDigest: "base_hash_1",
      enabledGroupIds: ["g1", "g2"],
      rulesDigest: "rules_hash_1",
      resultSiteDigest: "res_hash_1",
      requiredEvidenceDigests: ["audit_hash_1"],
    }).valid,
    true,
  );
  assert.equal(
    isApprovalBindingValid(approval, {
      projectId: "proj_a1b2c3d4",
      revision: 4,
      baseSiteDigest: "base_hash_1",
      enabledGroupIds: ["g1", "g2"],
      rulesDigest: "rules_hash_1",
      resultSiteDigest: "res_hash_1",
      requiredEvidenceDigests: ["audit_hash_1"],
    }).reason,
    "REVISION_MISMATCH",
  );
  assert.equal(
    isApprovalBindingValid(approval, {
      projectId: "proj_a1b2c3d4",
      revision: 3,
      baseSiteDigest: "base_hash_1",
      enabledGroupIds: ["g1", "g2"],
      rulesDigest: "rules_hash_1",
      resultSiteDigest: "res_hash_1",
      requiredEvidenceDigests: ["audit_hash_NEW"],
    }).reason,
    "REQUIRED_EVIDENCE_CHANGED",
  );
  assert.equal(
    isApprovalBindingValid(approval, {
      projectId: "proj_a1b2c3d4",
      baseSiteDigest: "base_hash_1",
      enabledGroupIds: ["g1", "g2"],
      rulesDigest: "rules_hash_1",
      resultSiteDigest: "res_hash_ALTERED",
    }).reason,
    "RESULT_SITE_CHANGED",
  );
  assert.equal(
    isApprovalBindingValid(approval, {
      projectId: "proj_a1b2c3d4",
      baseSiteDigest: "base_hash_BE_CHANGED",
      enabledGroupIds: ["g1", "g2"],
      rulesDigest: "rules_hash_1",
      resultSiteDigest: "res_hash_1",
    }).reason,
    "BASE_SITE_CHANGED",
  );

  const patch: GroupedPatchArtifact = {
    schemaVersion: 1,
    artifactId: "patch_001",
    projectId: "proj_a1b2c3d4",
    expectedRevision: 3,
    producer: "external_patch",
    baseSiteIdentity: {
      geometryHash: "geo_1",
      sidecarHash: "side_1",
      sourceFileSha256: "src_1",
      dataVersion: 4671,
      dimensionId: "minecraft:overworld",
      frameOrigin: { x: 0, y: 0, z: 0 },
      frameSignedSize: { x: 16, y: 16, z: 16 },
      compositeDigest: "comp_1",
    },
    coordinateFrame: {
      origin: { x: 0, y: 0, z: 0 },
      signedSize: { x: 16, y: 16, z: 16 },
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    palette: [makeBlockState("minecraft:stone_bricks")],
    groups: [
      {
        groupId: "bay_01",
        order: 0,
        description: "Upgrade bay wall",
        intentKind: "structural_remaster",
        ops: [{ pos: { x: 1, y: 2, z: 3 }, newPresence: VoxelPresence.BLOCK, newStateIdx: 0 }],
      },
    ],
  };
  assert.equal(patch.groups[0]!.ops[0]!.newStateIdx, 0);

  // Wave 4 additive contracts: unlockDecorativeRedstone, ZoneAnnotation, ProjectSettingsOrigin & humanLabel
  const decorRule: ZoneIntentRule = {
    id: "z_decor_01",
    label: "West Computer Desk Pistons",
    bounds: { min: { x: 50, y: 19, z: 158 }, max: { x: 58, y: 24, z: 196 } },
    intensity: "light_remodel",
    unlockDecorativeRedstone: true,
  };
  assert.equal(decorRule.unlockDecorativeRedstone, true);
  const note: ZoneAnnotation = {
    id: "ann_01",
    label: "观景窗立面",
    bounds: { min: { x: 80, y: 19, z: 158 }, max: { x: 86, y: 24, z: 170 } },
    quickTags: ["收顺轮廓", "增加立体层次"],
    comment: "保持飞船流线，别做成违章加盖",
    createdAtIso: "2026-12-31T00:00:00Z",
    updatedAtIso: "2026-12-31T00:00:00Z",
  };
  assert.equal(note.quickTags?.length, 2);
});

test("D3-A1 Wave 0 contracts: ChunkWorkScope islands & RBT2 binary tile codec round-trip", () => {
  assert.equal(chunkKey(-3, 5), "-3,5");
  assert.deepEqual(parseChunkKey("-3,5"), { cx: -3, cz: 5 });
  assert.equal(parseChunkKey("bad"), null);

  // Two disjoint islands + one AI-bridged chunk merging into an island
  const islands = computeConnectedChunkIslands(
    "minecraft:overworld",
    ["0,0", "1,0", "10,10"],
    ["2,0"],
    [{ id: "lbl_1", anchor: { cx: 0, cz: 0 }, label: "主基地" }],
  );
  assert.equal(islands.length, 2);
  assert.equal(islands[0]!.label, "主基地");
  assert.equal(islands[0]!.chunkCount, 3);
  assert.equal(islands[0]!.aiChunkCount, 1);
  assert.deepEqual(islands[0]!.boundsBlockXZ, { minX: 0, maxX: 47, minZ: 0, maxZ: 15 });
  assert.equal(islands[1]!.chunkCount, 1);

  // RBT2 binary tile encode/decode round-trip (4x4 miniature tile)
  const tileSize = 4;
  const n = tileSize * tileSize;
  const eligibilityGrid = new Uint8Array(4);
  eligibilityGrid[0] = WORLD_MAP_ELIG_GREEN;
  eligibilityGrid[1] = WORLD_MAP_ELIG_YELLOW;
  const colorRgba = new Uint8Array(n * 4);
  colorRgba[0] = 90; colorRgba[1] = 160; colorRgba[2] = 60; colorRgba[3] = 255;
  const surfaceHeight = new Int16Array(n).fill(WORLD_MAP_EMPTY_HEIGHT);
  const seabedHeight = new Int16Array(n).fill(WORLD_MAP_EMPTY_HEIGHT);
  surfaceHeight[0] = 64; seabedHeight[0] = 56;
  const lightRg = new Uint8Array(n * 2);
  lightRg[0] = 15 * 17; lightRg[1] = 12 * 17;
  const topTexMeta = new Uint16Array(n);
  topTexMeta[0] = 42;

  const encoded = encodeWorldMapTileBinary({
    tileSize,
    zoomLevel: 1,
    tileX: -2,
    tileZ: 3,
    minY: -64,
    maxY: 319,
    hasOverlayDelta: true,
    hasSynthesizedLight: true,
    eligibilityGridSize: 2,
    eligibilityGrid,
    colorRgba,
    surfaceHeight,
    seabedHeight,
    lightRg,
    topTexMeta,
  });
  const decoded = decodeWorldMapTileBinary(encoded);
  assert.equal(decoded.tileSize, 4);
  assert.equal(decoded.tileX, -2);
  assert.equal(decoded.tileZ, 3);
  assert.equal(decoded.minY, -64);
  assert.equal(decoded.maxY, 319);
  assert.equal(decoded.hasOverlayDelta, true);
  assert.equal(decoded.hasSynthesizedLight, true);
  assert.equal(decoded.eligibilityGrid[0], WORLD_MAP_ELIG_GREEN);
  assert.equal(decoded.eligibilityGrid[1], WORLD_MAP_ELIG_YELLOW);
  assert.equal(decoded.surfaceHeight?.[0], 64);
  assert.equal(decoded.seabedHeight?.[0], 56);
  assert.equal(decoded.lightRg?.[0], 255);
  assert.equal(decoded.topTexMeta?.[0], 42);
});
