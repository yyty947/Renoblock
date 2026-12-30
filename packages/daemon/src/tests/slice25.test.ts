import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { makeBlockState, PermissionCode, voxelIndex, VoxelPresence, type CanonicalVoxelIR } from "@renoblock/contracts";
import { loadMc12111Snapshot } from "@renoblock/io";
import {
  auditSurvival,
  collectBaseDefectFingerprints,
  computeBlockLight3D,
  computeNaturalHeightmap,
  computeSkyColumnLight,
  computeSpawnableDarkSpots,
  computeTopologicalPermissionMask,
  createBaseAnalysisSnapshot,
  inspectPoints,
  lintRenovationScript,
  materialize,
  queryBlocks,
  queryDarkSpots,
  RenoblockScriptContext,
} from "@renoblock/core";
import { buildSceneMeshes } from "@renoblock/render";
import { RenoblockDaemonServer } from "../index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..", "..");
const SYNTHETIC_FIXTURE = path.join(REPO_ROOT, "fixtures", "synthetic", "02_negative_size_overhang_house.litematic");

function makeBlankIr(sx: number, sy: number, sz: number): {
  ir: CanonicalVoxelIR;
  set: (x: number, y: number, z: number, id: string, props?: Record<string, string>) => void;
} {
  const vol = sx * sy * sz;
  const presence = new Uint8Array(vol).fill(VoxelPresence.AIR);
  const paletteIndices = new Uint16Array(vol);
  const palette = [makeBlockState("minecraft:air")];
  const palMap = new Map<string, number>([["minecraft:air", 0]]);
  const ir: CanonicalVoxelIR = {
    edition: "java",
    versionId: "1.21.11",
    dataVersion: 4671,
    size: { x: sx, y: sy, z: sz },
    originalFrame: {
      format: "litematic",
      sourceDataVersion: 4671,
      regionName: "test",
      originalPosition: { x: 0, y: 0, z: 0 },
      originalSignedSize: { x: sx, y: sy, z: sz },
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    palette,
    presence,
    paletteIndices,
    sidecar: { blockEntities: [], entities: [], pendingBlockTicks: [], pendingFluidTicks: [] },
  };
  const set = (x: number, y: number, z: number, id: string, props?: Record<string, string>) => {
    const spec = makeBlockState(id, props);
    let pi = palMap.get(spec.stateStr);
    if (pi === undefined) {
      pi = palette.length;
      palette.push(spec);
      palMap.set(spec.stateStr, pi);
    }
    const i = voxelIndex(x, y, z, ir.size);
    presence[i] = VoxelPresence.BLOCK;
    paletteIndices[i] = pi;
  };
  return { ir, set };
}

test("Slice 2.5 core: open-ocean water GREEN vs dry-side retaining wall ORANGE + waterfall YELLOW", () => {
  const { ir, set } = makeBlankIr(12, 8, 12);
  // Seabed stone at y=0, open ocean water y=1..4 across entire 12x12 perimeter
  for (let z = 0; z < 12; z++) {
    for (let x = 0; x < 12; x++) {
      set(x, 0, z, "minecraft:stone");
      for (let y = 1; y <= 4; y++) set(x, y, z, "minecraft:water", { level: "0" });
    }
  }
  // Natural aquatic flora on seabed must NOT promote natural seabed stone to ORANGE_RESKIN!
  set(1, 1, 1, "minecraft:seagrass");
  // Hollow dry underwater room at x=4..7, y=1..3, z=4..7 (stone shell, air inside at 5..6, y=2, 5..6)
  // Plus an outer 2nd manmade hull layer on west face x=3 (2-thick hull: ocean | stone_bricks | oak_planks | dry air)
  for (let y = 1; y <= 3; y++) {
    for (let z = 4; z <= 7; z++) {
      set(3, y, z, "minecraft:stone_bricks");
      for (let x = 4; x <= 7; x++) {
        const isShell = x === 4 || x === 7 || z === 4 || z === 7 || y === 1 || y === 3;
        const idx = voxelIndex(x, y, z, ir.size);
        if (isShell) {
          set(x, y, z, x === 4 ? "minecraft:oak_planks" : "minecraft:stone_bricks");
        } else {
          ir.presence[idx] = VoxelPresence.AIR;
        }
      }
    }
  }
  // Above-sea waterfall feature at (6, 6, 6)
  set(6, 5, 6, "minecraft:stone_bricks");
  set(6, 6, 6, "minecraft:water", { level: "0" });

  const lockRes = computeTopologicalPermissionMask(ir, loadMc12111Snapshot());
  // Open ambient ocean water at (1, 2, 1) -> GREEN (buildable for struts/arches!)
  assert.equal(lockRes.permissionMask[voxelIndex(1, 2, 1, ir.size)], PermissionCode.GREEN);
  // Natural seabed under seagrass at (1, 0, 1) -> GREEN (NOT falsely locked!)
  assert.equal(lockRes.permissionMask[voxelIndex(1, 0, 1, ir.size)], PermissionCode.GREEN);
  // 2-thick underwater manmade hull: outer stone_bricks (3,2,5), roof (4,3,5), and 1-thick east wall (7,2,5) -> ORANGE_RESKIN;
  // dry interior lining (4,2,5) behind the ORANGE_RESKIN outer shell stays GREEN (safe to remodel without flooding!)
  assert.equal(lockRes.permissionMask[voxelIndex(3, 2, 5, ir.size)], PermissionCode.ORANGE_RESKIN);
  assert.equal(lockRes.permissionMask[voxelIndex(4, 3, 5, ir.size)], PermissionCode.ORANGE_RESKIN);
  assert.equal(lockRes.permissionMask[voxelIndex(7, 2, 5, ir.size)], PermissionCode.ORANGE_RESKIN);
  assert.equal(lockRes.permissionMask[voxelIndex(4, 2, 5, ir.size)], PermissionCode.GREEN);
  // Above-sea decorative waterfall at (6, 6, 6) -> YELLOW (protected functional water!)
  assert.equal(lockRes.permissionMask[voxelIndex(6, 6, 6, ir.size)], PermissionCode.YELLOW);

  // Also verify water face-culling & hideFluids in mesher!
  const emptyStack = {
    vanilla: { label: "empty", files: new Map() },
    customPacks: [],
    mergedFiles: new Map(),
    overriddenPaths: new Set<string>(),
  };
  const withFluids = buildSceneMeshes(ir, emptyStack, { mode: "textured", includeLights: false });
  const withoutFluids = buildSceneMeshes(ir, emptyStack, { mode: "textured", includeLights: false, hideFluids: true });
  // Culled ocean should have FAR fewer quads than 6 faces per ~500 water blocks (~3000 quads)
  assert.ok(withFluids.transparent.quadCount > 0 && withFluids.transparent.quadCount < 500, `Expected culled water quads < 500, got ${withFluids.transparent.quadCount}`);
  assert.equal(withoutFluids.transparent.quadCount, 0, "hideFluids must omit all water quads");
});

test("Slice 2.5 core: FLOATING_26ADJ rejects man-made block anchored only to natural tree leaves & linter allows helper .props", () => {
  const { ir, set } = makeBlankIr(8, 8, 8);
  for (let z = 0; z < 8; z++) for (let x = 0; x < 8; x++) set(x, 0, z, "minecraft:grass_block");
  // Natural tree trunk at (3,1..3,3) + natural leaves canopy at y=4
  set(3, 1, 3, "minecraft:oak_log");
  set(3, 2, 3, "minecraft:oak_log");
  set(3, 3, 3, "minecraft:oak_log");
  set(4, 4, 3, "minecraft:oak_leaves", { persistent: "false", distance: "2" });
  set(5, 4, 3, "minecraft:oak_leaves", { persistent: "false", distance: "3" });

  const mc = loadMc12111Snapshot();
  const baseFps = collectBaseDefectFingerprints(ir, mc);
  const { snapshot, lockResult } = createBaseAnalysisSnapshot(ir, { buildProfile: "survival_base", baseDefectFingerprints: baseFps, snapshot: mc });

  // Place a stair sitting ONLY on natural leaves at (5,5,3) — must fail FLOATING_26ADJ!
  const ctx = new RenoblockScriptContext(ir, snapshot, 42, mc, lockResult);
  assert.equal(ctx.naturalSurfaceY(4, 3), 0, "naturalSurfaceY must penetrate oak_leaves to grass_block at y=0");
  ctx.protectBlocks(["crafting_table"]);
  ctx.inGroup("test/bad_tree_stair", () => {
    ctx.set(5, 5, 3, "minecraft:stone_brick_stairs", { facing: "north", half: "bottom" });
    // placeAttached must refuse floating hanging lantern at (1,5,1) and succeed under oak_log/ceiling
    assert.equal(ctx.placeAttached(1, 5, 1, "minecraft:lantern", { hanging: "true" }), false);
    assert.equal(ctx.placeAttached(1, 1, 1, "minecraft:lantern", { hanging: "false" }), true);
  });
  const mat = materialize(snapshot, ir, ctx.getGroups(), undefined, lockResult, mc);
  const report = auditSurvival(ir, mat.ir, snapshot, mat.editedIndices, mc, { baseOffset: mat.baseOffset });
  assert.equal(report.offline_checks.passed, false);
  assert.ok(
    report.offline_checks.new_regressions.some((r) => r.ruleId === "FLOATING_26ADJ" && r.pos.x === 5 && r.pos.y === 5),
    "Stair built only on natural leaves must be flagged FLOATING_26ADJ",
  );

  // Linter: allows custom helper object `.props`, still blocks `ctx.baseAt(...).props` & `b.props.facing`!
  const okHelper = lintRenovationScript(`
    function myWall() { return { id: "minecraft:stone_bricks", props: { axis: "y" } }; }
    export function renovate(ctx) {
      const p = myWall();
      ctx.safeSet(1, 1, 1, p.id, p.props);
      const picked = ctx.pick([{ id: "minecraft:oak_log", props: { axis: "y" } }], 1, 1, 1);
      if (picked.props?.axis) ctx.safeSet(2, 1, 1, picked.id, picked.props);
    }
  `);
  assert.equal(okHelper.ok, true, JSON.stringify(okHelper.errors));
  const badBaseAt = lintRenovationScript(`
    export function renovate(ctx) { const b = ctx.baseAt(1,1,1); if (b && b.props.facing) ctx.set(1,1,1,"minecraft:stone"); }
  `);
  assert.equal(badBaseAt.ok, false);
  const badNestedBaseAt = lintRenovationScript(`
    export function renovate(ctx) { if (ctx.baseAt(Math.floor(1.5), 1, 1)?.props?.facing) ctx.set(1,1,1,"minecraft:stone"); }
  `);
  assert.equal(badNestedBaseAt.ok, false);

  // Probes: queryBlocks, inspectPoints, computeNaturalHeightmap, queryDarkSpots
  const q = queryBlocks(ir, { blockIds: ["minecraft:oak_log"] });
  assert.equal(q.matchesByBlock["minecraft:oak_log"]?.totalCount, 3);
  const pts = inspectPoints(ir, lockResult, [{ x: 4, y: 4, z: 3 }]);
  assert.equal(pts[0]?.properties.persistent, "false");
  const hm = computeNaturalHeightmap(ir, { skipFoliage: true, skipManmade: true });
  assert.equal(hm.minGroundY, 0);
  const bl = computeBlockLight3D(ir, mc);
  const sl = computeSkyColumnLight(ir, mc);
  const ds = computeSpawnableDarkSpots(ir, bl, sl, mc);
  const dsq = queryDarkSpots(ds, { minY: 0, maxY: 3 });
  assert.ok(dsq.totalInBuild >= 0);
});

test("Slice 2.5 Neon review regressions: protectBlocks in set/clear/fill/swap, isNearLava parity, expanded inspectPoints & placeAttached", () => {
  const { ir, set } = makeBlankIr(8, 8, 8);
  for (let z = 0; z < 8; z++) for (let x = 0; x < 8; x++) set(x, 0, z, "minecraft:stone");
  set(1, 1, 1, "minecraft:crafting_table");
  set(2, 1, 2, "minecraft:redstone_wire");
  set(4, 1, 4, "minecraft:lava", { level: "0" });
  set(6, 1, 2, "minecraft:stone_bricks");
  set(6, 2, 2, "minecraft:stone_bricks");

  const mc = loadMc12111Snapshot();
  const baseFps = collectBaseDefectFingerprints(ir, mc);
  const { snapshot, lockResult } = createBaseAnalysisSnapshot(ir, { buildProfile: "survival_base", baseDefectFingerprints: baseFps, snapshot: mc });
  const ctx = new RenoblockScriptContext(ir, snapshot, 7, mc, lockResult);

  // P0 #5: isNearLava parity with audit CHECK 8 (dy=+3 above lava, dy=+1 r<=2, fire, cleared fire)
  assert.equal(ctx.isNearLava(4, 4, 4), true, "dy=+3 above lava must be near lava");
  assert.equal(ctx.isNearLava(6, 2, 4), true, "dy=+1 radius 2 from lava must be near lava");
  assert.equal(ctx.isNearLava(1, 5, 1), false, "far point must not be near lava");

  // P0 #6: protectBlocks blocks set(), clear(), fill(), swap()
  ctx.protectBlocks(["crafting_table"]);
  ctx.expandBounds({ negX: 2, negY: 2, negZ: 2 });
  ctx.inGroup("test/safety", () => {
    assert.equal(ctx.set(1, 1, 1, "minecraft:stone"), false, "set must respect protectBlocks");
    assert.equal(ctx.clear(1, 1, 1), false, "clear must respect protectBlocks");
    assert.equal(ctx.fill({ min: { x: 1, y: 1, z: 1 }, max: { x: 1, y: 1, z: 1 } }, "minecraft:stone"), 0);
    assert.equal(ctx.swap(1, 1, 1, "minecraft:oak_planks"), false, "swap must respect protectBlocks");
    // Fire check reflects live edits (set + clear)
    ctx.set(1, 1, 6, "minecraft:fire");
    assert.equal(ctx.isNearLava(1, 2, 6), true, "live fire must trigger isNearLava");
    ctx.clear(1, 1, 6);
    assert.equal(ctx.isNearLava(1, 2, 6), false, "cleared fire must stop triggering isNearLava");
    // P1 #4: placeAttached handles horizontal iron_chain, button on floor, and rejects floating wall_hanging_sign
    assert.equal(ctx.placeAttached(5, 2, 2, "minecraft:iron_chain", { axis: "x" }), true, "horizontal iron_chain attached to (6,2,2) must succeed");
    assert.equal(ctx.placeAttached(2, 1, 6, "minecraft:oak_button", { face: "floor", facing: "north" }), true, "floor button on stone must succeed");
    assert.equal(ctx.placeAttached(1, 5, 6, "minecraft:oak_wall_hanging_sign", { facing: "north" }), false, "floating wall_hanging_sign must fail");
    // Expanded negative coord placement for P0 #2 inspectPoints test
    ctx.set(-1, -1, -1, "minecraft:stone_bricks");
  });

  const mat = materialize(snapshot, ir, ctx.getGroups(), undefined, lockResult, mc);
  // Crafting table survived all 4 protected write paths
  const ctIdx = voxelIndex(1 + mat.baseOffset.x, 1 + mat.baseOffset.y, 1 + mat.baseOffset.z, mat.ir.size);
  assert.equal(mat.ir.palette[mat.ir.paletteIndices[ctIdx]!]?.blockId, "minecraft:crafting_table");

  // P0 #2: inspectPoints after negative expansion maps base locks strictly on baseIr.size
  const pts = inspectPoints(mat.ir, lockResult, [{ x: 2, y: 1, z: 2 }, { x: -1, y: -1, z: -1 }], mat.baseOffset, ir.size);
  assert.equal(pts[0]?.lock?.level, "RED", "base redstone_wire at (2,1,2) must still resolve RED after negative expansion");
  assert.equal(pts[1]?.lock?.level, "GREEN", "expanded negative coord (-1,-1,-1) must resolve GREEN");
  assert.equal(pts[1]?.blockId, "minecraft:stone_bricks");
});

test("Slice 2.5 daemon MCP: query/point/heightmap/dark_spots, trial_revert_all, skipRender, activeGroups lines & free cam", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-s25-home-"));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-s25-work-"));
  const daemon = new RenoblockDaemonServer({ homeDir, port: 0, disableBrowserRender: true });
  try {
    await daemon.start();
    const url = `${daemon.baseUrl}/mcp?client=agy`;
    const call = async (name: string, args: Record<string, unknown>) => {
      const transport = new StreamableHTTPClientTransport(new URL(url));
      const client = new Client({ name: "s25-test", version: "0.0.1" });
      await client.connect(transport);
      try {
        const res = await client.callTool({ name, arguments: args });
        const text = (Array.isArray(res.content) ? res.content : []).find((c) => c.type === "text") as { text: string } | undefined;
        return { isError: Boolean(res.isError), json: JSON.parse(text?.text ?? "{}") as Record<string, unknown> };
      } finally {
        await client.close();
      }
    };

    const created = await call("projects", { action: "create", schematicPath: SYNTHETIC_FIXTURE, skipRender: true });
    assert.equal(created.isError, false);
    const projectId = String(created.json.projectId);

    // New inspect_space modes: query, point, heightmap, dark_spots
    const q = await call("inspect_space", { projectId, mode: "query", blockIds: ["minecraft:cobblestone"] });
    assert.equal(q.isError, false);
    assert.ok(Array.isArray(q.json.blockHistogram) && (q.json.blockHistogram as unknown[]).length > 0);

    const pt = await call("inspect_space", { projectId, mode: "point", points: [[1, 1, 1], { x: 2, y: 1, z: 2 }] });
    assert.equal(pt.isError, false);
    assert.equal((pt.json.points as unknown[]).length, 2);

    const hm = await call("inspect_space", { projectId, mode: "heightmap" });
    assert.equal(hm.isError, false);
    assert.equal(typeof hm.json.gridText, "string");

    const ds = await call("inspect_space", { projectId, mode: "dark_spots", minY: 0 });
    assert.equal(ds.isError, false);
    assert.equal(typeof ds.json.totalMatched, "number");

    // script_apply with skipRender=true + comment/string edge cases + negative expansion + lightDiag + activeGroups line ranges
    const scriptPath = path.join(workDir, `renoblock_${projectId}.mjs`);
    fs.writeFileSync(
      scriptPath,
      `export function renovate(ctx) {
  // ctx.inGroup("fake/commented", () => {
  const sampleCoords = "[ 1, 2, 3 ]";
  const fakeBrace = "}";
  ctx.protectBlocks(["crafting_table"]);
  ctx.expandBounds({ negX: 1, negY: 1, negZ: 1 });
  ctx.inGroup("walls/reclad", () => {
    void sampleCoords;
    void fakeBrace;
    ctx.set(-1, -1, -1, "minecraft:stone_bricks");
    for (let y = 0; y < ctx.base.size.y; y++) {
      for (let z = 0; z < ctx.base.size.z; z++) {
        for (let x = 0; x < ctx.base.size.x; x++) {
          const b = ctx.baseAt(x, y, z);
          if (b && b.blockId === "minecraft:cobblestone") ctx.safeSet(x, y, z, "minecraft:stone_bricks");
        }
      }
    }
  });
  ctx.inGroup("lighting/auto", () => {
    ctx.autoSpawnProofLight({ min: { x: 0, y: 0, z: 0 }, max: { x: ctx.base.size.x - 1, y: ctx.base.size.y - 1, z: ctx.base.size.z - 1 } });
  });
}
`,
      "utf8",
    );
    const applied = await call("script_apply", {
      projectId,
      expectedRevision: 1,
      scriptPath,
      skipRender: true,
    });
    assert.equal(applied.isError, false);
    assert.equal(applied.json.ok, true);
    assert.ok(applied.json.lightDiag !== undefined, "script_apply should expose lightDiag");
    const audit = applied.json.auditSummary as { builtAreaDarkSpots?: { total: number } };
    assert.ok(audit.builtAreaDarkSpots !== undefined);

    // P1 #1: script_history(action="get") must NOT corrupt "[ 1, 2, 3 ]" inside script source string
    const hist = await call("script_history", { projectId, action: "get", iteration: 1 });
    assert.equal(hist.isError, false);
    assert.ok(String(hist.json.scriptSource ?? "").includes('"[ 1, 2, 3 ]"'), "compactJson must not mutate inline array inside JS source string");

    // P1 #2: inspect_space(mode="probe", target="current") returns base-anchored bounds after negative expansion
    const probeCur = await call("inspect_space", { projectId, mode: "probe", target: "current" });
    assert.equal(probeCur.isError, false);
    const pbBounds = probeCur.json.bounds as { min: { x: number; y: number; z: number } };
    assert.equal(pbBounds.min.x, -1, "probe current bounds.min.x must be base-anchored (-1 after negX=1 expansion)");

    // P0 #2 via MCP: inspect_space(mode="point", target="current") on negative coord
    const ptCur = await call("inspect_space", { projectId, mode: "point", target: "current", points: [[-1, -1, -1]] });
    assert.equal(ptCur.isError, false);
    const ptArr = ptCur.json.points as Array<{ blockId: string; lock: { level: string } }>;
    assert.equal(ptArr[0]?.blockId, "minecraft:stone_bricks");
    assert.equal(ptArr[0]?.lock.level, "GREEN");

    // trial_revert_all in one call
    const trAll = await call("manage_groups", { projectId, action: "trial_revert_all" });
    assert.equal(trAll.isError, false);
    assert.equal(trAll.json.allPassed, true);
    assert.equal((trAll.json.results as unknown[]).length, 2);

    // P1 #5: projects(overview) ignores commented ctx.inGroup & string braces in activeGroups startLine..endLine
    const ov = await call("projects", { action: "overview", projectId, skipRender: true });
    assert.equal(ov.isError, false);
    const ag = ov.json.activeGroups as Array<{ groupId: string; startLine?: number; endLine?: number }>;
    assert.equal(ag.length, 2);
    assert.equal(ag[0]?.groupId, "walls/reclad");
    assert.ok((ag[0]!.startLine ?? 0) >= 7 && (ag[0]!.endLine ?? 0) >= 18, `Expected walls/reclad span past string brace, got ${JSON.stringify(ag[0])}`);

    // render_view with hideFluids + free 1st-person eye/lookAt camera
    const rv = await call("render_view", {
      projectId,
      hideFluids: true,
      views: [{ eye: { x: 1, y: 2, z: 1 }, lookAt: { x: 5, y: 2, z: 5 }, fovDeg: 65 }],
    });
    assert.equal(rv.isError, false);

    // P1 #7: render_view with unknown storyId must fail loudly instead of silently rendering full scene
    const badStory = await call("render_view", {
      projectId,
      views: [{ storyId: "s999" }],
    });
    assert.equal(badStory.isError, true, "unknown storyId must return an error");
    assert.ok(JSON.stringify(badStory.json).includes("Unknown storyId"));
  } finally {
    await daemon.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
