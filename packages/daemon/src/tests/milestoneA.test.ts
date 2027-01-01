import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "fflate";
import * as NBT from "nbtify";
import {
  makeBlockState,
  voxelIndex,
  VoxelPresence,
  type CanonicalVoxelIR,
  type Size3,
} from "@renoblock/contracts";
import {
  loadMc12111Snapshot,
  packLitematicaBlockStates,
  peekLitematicHeader,
  readLitematic,
  writeLitematic,
} from "@renoblock/io";
import {
  auditSurvival,
  collectBaseDefectFingerprints,
  computeDeliveryBom,
  createBaseAnalysisSnapshot,
} from "@renoblock/core";
import {
  buildGameTestStructureAndFunction,
  evaluateJunitCasesAgainstPlan,
  parseJunitXml,
  ProjectStore,
  RenoblockDaemonServer,
} from "../index.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeIr(size: Size3, dataVersion = 4671): {
  ir: CanonicalVoxelIR;
  set: (x: number, y: number, z: number, blockId: string, props?: Record<string, string>) => void;
} {
  const vol = size.x * size.y * size.z;
  const air = makeBlockState("minecraft:air");
  const palette = [air];
  const pMap = new Map<string, number>([[air.stateStr, 0]]);
  const presence = new Uint8Array(vol).fill(VoxelPresence.AIR);
  const paletteIndices = new Uint16Array(vol);
  const intern = (blockId: string, props?: Record<string, string>) => {
    const spec = makeBlockState(blockId, props);
    const ex = pMap.get(spec.stateStr);
    if (ex !== undefined) return ex;
    const idx = palette.length;
    palette.push(spec);
    pMap.set(spec.stateStr, idx);
    return idx;
  };
  const ir: CanonicalVoxelIR = {
    edition: "java",
    versionId: dataVersion === 4671 ? "1.21.11" : `dv-${dataVersion}`,
    dataVersion,
    size,
    palette,
    presence,
    paletteIndices,
    originalFrame: {
      format: "litematic",
      sourceDataVersion: dataVersion,
      litematicVersion: 7,
      litematicSubVersion: 1,
      regionName: "Main",
      sourceRegionCount: 1,
      sourceRegionNames: ["Main"],
      originalPosition: { x: 0, y: 0, z: 0 },
      originalSignedSize: { ...size },
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    sidecar: { blockEntities: [], entities: [], pendingBlockTicks: [], pendingFluidTicks: [] },
  };
  const set = (x: number, y: number, z: number, blockId: string, props?: Record<string, string>) => {
    const idx = voxelIndex(x, y, z, size);
    if (blockId === "minecraft:air") {
      presence[idx] = VoxelPresence.AIR;
      paletteIndices[idx] = 0;
    } else {
      presence[idx] = VoxelPresence.BLOCK;
      paletteIndices[idx] = intern(blockId, props);
    }
  };
  return { ir, set };
}

async function makeTwoRegionLitematicBytes(): Promise<Uint8Array> {
  const makeRegionNbt = (pos: [number, number, number], size: [number, number, number]) => {
    const vol = Math.abs(size[0] * size[1] * size[2]);
    const indices = new Uint16Array(vol);
    indices.fill(1);
    return {
      BlockStatePalette: [{ Name: "minecraft:air" }, { Name: "minecraft:stone" }],
      BlockStates: packLitematicaBlockStates(indices, 2),
      Entities: [],
      PendingBlockTicks: [],
      PendingFluidTicks: [],
      Position: { x: new NBT.Int32(pos[0]), y: new NBT.Int32(pos[1]), z: new NBT.Int32(pos[2]) },
      Size: { x: new NBT.Int32(size[0]), y: new NBT.Int32(size[1]), z: new NBT.Int32(size[2]) },
      TileEntities: [],
    };
  };
  const root = {
    Metadata: {
      Author: "test",
      Description: "",
      EnclosingSize: { x: new NBT.Int32(20), y: new NBT.Int32(4), z: new NBT.Int32(4) },
      Name: "TwoRegions",
      RegionCount: new NBT.Int32(2),
      TimeCreated: 0n,
      TimeModified: 0n,
      TotalBlocks: new NBT.Int32(128),
      TotalVolume: new NBT.Int32(128),
    },
    MinecraftDataVersion: new NBT.Int32(4671),
    Regions: {
      RegionA: makeRegionNbt([0, 0, 0], [4, 4, 4]),
      RegionB: makeRegionNbt([16, 0, 0], [4, 4, 4]),
    },
    SubVersion: new NBT.Int32(1),
    Version: new NBT.Int32(7),
  };
  const raw = await NBT.write(root as unknown as NBT.RootTagLike, {
    endian: "big",
    compression: null,
    bedrockLevel: false,
    rootName: "",
  });
  return gzipSync(raw);
}

test("Milestone A · P0 Multi-region litematic refuses silent truncation unless regionName is explicit", async () => {
  const bytes = await makeTwoRegionLitematicBytes();
  const header = await peekLitematicHeader(bytes);
  assert.equal(header.regions.length, 2);
  assert.equal(header.overlapCount, 0);

  await assert.rejects(
    async () => await readLitematic(bytes),
    /MULTI_REGION_UNSUPPORTED[\s\S]*RegionA[\s\S]*RegionB/,
  );

  const subset = await readLitematic(bytes, { regionName: "RegionB", requireSupportedDataVersion: true });
  assert.equal(subset.originalFrame.regionName, "RegionB");
  assert.equal(subset.originalFrame.sourceRegionCount, 2);
  assert.deepEqual(subset.originalFrame.sourceRegionNames, ["RegionA", "RegionB"]);

  const tmpHome = makeTempDir("rb-ma-multireg-");
  try {
    const store = new ProjectStore({ homeDir: tmpHome });
    await assert.rejects(
      async () =>
        await store.createProjectFromBytes({
          rawBytes: bytes,
          originalFileName: "two_regions.litematic",
          renderOverview: false,
        }),
      /MULTI_REGION_UNSUPPORTED/,
    );
    const created = await store.createProjectFromBytes({
      rawBytes: bytes,
      originalFileName: "two_regions.litematic",
      regionName: "RegionB",
      renderOverview: false,
    });
    assert.equal(created.state.selectedRegionName, "RegionB");
    const exported = await store.exportDelivery({
      projectId: created.state.record.projectId,
      expectedRevision: created.state.record.revision,
    });
    assert.equal(exported.regionName, "RegionB");
    assert.equal(exported.sourceRegionCount, 2);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Milestone A · P1 Entity dual block_pos + TileX/Y/Z stays symmetric under negative-size roundtrip", async () => {
  const size = [5, 4, 5] as const;
  const vol = size[0] * size[1] * size[2];
  const indices = new Uint16Array(vol);
  indices.fill(1);
  // Negative signed size (-5, 4, -5) at Position (10, 0, 10) -> minCorner = (6, 0, 6), firstCornerOffset = (+4, 0, +4)
  const root = {
    Metadata: {
      Author: "test",
      Description: "",
      EnclosingSize: { x: new NBT.Int32(5), y: new NBT.Int32(4), z: new NBT.Int32(5) },
      Name: "NegEnt",
      RegionCount: new NBT.Int32(1),
      TimeCreated: 0n,
      TimeModified: 0n,
      TotalBlocks: new NBT.Int32(vol),
      TotalVolume: new NBT.Int32(vol),
    },
    MinecraftDataVersion: new NBT.Int32(4671),
    Regions: {
      Main: {
        BlockStatePalette: [{ Name: "minecraft:air" }, { Name: "minecraft:stone" }],
        BlockStates: packLitematicaBlockStates(indices, 2),
        Entities: [
          {
            id: "minecraft:painting",
            Pos: [-2.0, 2.0, -1.0],
            block_pos: new Int32Array([-2, 2, -1]),
            TileX: new NBT.Int32(-2),
            TileY: new NBT.Int32(2),
            TileZ: new NBT.Int32(-1),
            facing: new NBT.Int8(0),
            variant: "minecraft:kebab",
          },
          {
            id: "minecraft:item_frame",
            Pos: [-1.0, 2.0, -2.0],
            block_pos: new Int32Array([-1, 2, -2]),
            TileX: new NBT.Int32(99), // Pre-existing conflict in source
            TileY: new NBT.Int32(88),
            TileZ: new NBT.Int32(77),
            Facing: new NBT.Int8(2),
          },
        ],
        PendingBlockTicks: [],
        PendingFluidTicks: [],
        Position: { x: new NBT.Int32(10), y: new NBT.Int32(0), z: new NBT.Int32(10) },
        Size: { x: new NBT.Int32(-5), y: new NBT.Int32(4), z: new NBT.Int32(-5) },
        TileEntities: [],
      },
    },
    SubVersion: new NBT.Int32(1),
    Version: new NBT.Int32(7),
  };
  const rawBytes = gzipSync(
    await NBT.write(root as unknown as NBT.RootTagLike, {
      endian: "big",
      compression: null,
      bedrockLevel: false,
      rootName: "",
    }),
  );

  const ir = await readLitematic(rawBytes);
  const ent0 = ir.sidecar.entities[0]!.rawNbt as Record<string, unknown>;
  const ent1 = ir.sidecar.entities[1]!.rawNbt as Record<string, unknown>;
  // Synced entity shifted cleanly to minCorner space: (-2+4, 2, -1+4) = (2, 2, 3) for BOTH block_pos and TileX/Y/Z
  assert.deepEqual(Array.from(ent0.block_pos as Int32Array), [2, 2, 3]);
  assert.deepEqual([Number(ent0.TileX), Number(ent0.TileY), Number(ent0.TileZ)], [2, 2, 3]);
  // Pre-existing conflict preserved untouched on TileX/Y/Z while block_pos shifted cleanly to (3, 2, 2)
  assert.deepEqual(Array.from(ent1.block_pos as Int32Array), [3, 2, 2]);
  assert.deepEqual([Number(ent1.TileX), Number(ent1.TileY), Number(ent1.TileZ)], [99, 88, 77]);

  // Round-trip BOTH default (unsigned min-corner) and preserveOriginalSignedFrame=true
  for (const preserveOriginalSignedFrame of [false, true]) {
    const outBytes = await writeLitematic(ir, { preserveOriginalSignedFrame });
    const reParsed = await readLitematic(outBytes);
    const r0 = reParsed.sidecar.entities[0]!.rawNbt as Record<string, unknown>;
    const r1 = reParsed.sidecar.entities[1]!.rawNbt as Record<string, unknown>;
    assert.deepEqual(Array.from(r0.block_pos as Int32Array), [2, 2, 3]);
    assert.deepEqual([Number(r0.TileX), Number(r0.TileY), Number(r0.TileZ)], [2, 2, 3]);
    assert.deepEqual(Array.from(r1.block_pos as Int32Array), [3, 2, 2]);
    assert.deepEqual([Number(r1.TileX), Number(r1.TileY), Number(r1.TileZ)], [99, 88, 77]);
  }
});

test("Milestone A · P0 Unsupported DataVersion (3465 / 4780) rejected on renovation import and GameTest; 4903 rejected on GameTest", async () => {
  const tmpHome = makeTempDir("rb-ma-ver-");
  try {
    const store = new ProjectStore({ homeDir: tmpHome });
    for (const badDv of [3465, 4780]) {
      const { ir, set } = makeIr({ x: 4, y: 4, z: 4 }, badDv);
      set(1, 0, 1, "minecraft:stone");
      const bytes = await writeLitematic(ir);

      // Read-only header peek still works cleanly
      const hdr = await peekLitematicHeader(bytes);
      assert.equal(hdr.dataVersion, badDv);

      await assert.rejects(
        async () =>
          await store.createProjectFromBytes({
            rawBytes: bytes,
            originalFileName: `bad_${badDv}.litematic`,
            renderOverview: false,
          }),
        new RegExp(`CAPABILITY_UNSUPPORTED:sameVersionEdit.*DataVersion ${badDv}`),
      );
      await assert.rejects(
        async () => await buildGameTestStructureAndFunction({ testId: `bad_${badDv}`, ir }),
        new RegExp(`CAPABILITY_UNSUPPORTED:liveActionVerify.*DataVersion ${badDv}`),
      );
    }

    // D2: 4903 (Java 26.2) supports blueprint import via authentic mc-26.2 snapshot, but MUST STILL reject GameTest!
    const { ir: ir4903, set: set4903 } = makeIr({ x: 4, y: 4, z: 4 }, 4903);
    set4903(1, 0, 1, "minecraft:stone");
    await assert.rejects(
      async () => await buildGameTestStructureAndFunction({ testId: "bad_4903", ir: ir4903 }),
      /CAPABILITY_UNSUPPORTED:liveActionVerify.*DataVersion 4903/,
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Milestone A · P0 Sealed 9x4x5 stone box with open interior door MUST trigger BLOCKED_CORE_ROUTE", () => {
  const snap = loadMc12111Snapshot();
  const buildBox = (sealEntrance: boolean) => {
    const { ir, set } = makeIr({ x: 9, y: 4, z: 5 });
    // Solid floor y=0, solid roof y=3, solid outer walls y=1..2
    for (let x = 0; x < 9; x++) {
      for (let z = 0; z < 5; z++) {
        set(x, 0, z, "minecraft:stone");
        set(x, 3, z, "minecraft:stone");
        if (x === 0 || x === 8 || z === 0 || z === 4) {
          set(x, 1, z, "minecraft:stone");
          set(x, 2, z, "minecraft:stone");
        }
      }
    }
    // Single 2-tall exterior entrance at x=0, z=2, y=1..2
    if (!sealEntrance) {
      set(0, 1, 2, "minecraft:air");
      set(0, 2, 2, "minecraft:air");
    }
    // Interior partition at x=4 with an OPEN interior door at (4,1..2,2)
    for (let z = 1; z <= 3; z++) {
      set(4, 1, z, "minecraft:stone");
      set(4, 2, z, "minecraft:stone");
    }
    set(4, 1, 2, "minecraft:oak_door", { facing: "east", half: "lower", hinge: "left", open: "true", powered: "false" });
    set(4, 2, 2, "minecraft:oak_door", { facing: "east", half: "upper", hinge: "left", open: "true", powered: "false" });
    // Core functional chest inside inner room at (7,1,2) + torch for lighting
    set(7, 1, 2, "minecraft:chest", { facing: "west", type: "single", waterlogged: "false" });
    set(6, 1, 2, "minecraft:torch");
    return ir;
  };

  const baseIr = buildBox(false);
  const sealedIr = buildBox(true);
  const baseFps = collectBaseDefectFingerprints(baseIr, snap);
  const { snapshot } = createBaseAnalysisSnapshot(baseIr, {
    buildProfile: "survival_base",
    baseDefectFingerprints: baseFps,
    snapshot: snap,
  });

  const editedIndices = new Set<number>([
    voxelIndex(0, 1, 2, sealedIr.size),
    voxelIndex(0, 2, 2, sealedIr.size),
  ]);
  const report = auditSurvival(baseIr, sealedIr, snapshot, editedIndices, snap);
  assert.equal(report.offline_checks.passed, false);
  assert.equal(
    report.offline_checks.new_regressions.some((r) => r.ruleId === "BLOCKED_CORE_ROUTE"),
    true,
    "Expected BLOCKED_CORE_ROUTE even when an open interior door exists inside sealed stone box",
  );
});

test("Milestone A · P1 Recycle-First BOM prevents reverse crafting, partial stair yield, and Silk-Touch over-credit", () => {
  // 1) 1 oak_planks -> 1 stripped_oak_log (NO reverse crafting!)
  const a1 = makeIr({ x: 3, y: 2, z: 3 });
  a1.set(1, 0, 1, "minecraft:oak_planks");
  const b1 = makeIr({ x: 3, y: 2, z: 3 });
  b1.set(1, 0, 1, "minecraft:stripped_oak_log", { axis: "y" });
  const bom1 = computeDeliveryBom(a1.ir, b1.ir, true);
  assert.equal(bom1.recycleSavingsCount, 0);
  assert.equal(bom1.netPlace.some((x) => x.blockId === "minecraft:stripped_oak_log" && x.count === 1), true);

  // 2) 1 oak_planks -> 1 oak_stairs (6 planks -> 4 stairs batch yield: 1 plank yields 0 stairs!)
  const a2 = makeIr({ x: 3, y: 2, z: 3 });
  a2.set(1, 0, 1, "minecraft:oak_planks");
  const b2 = makeIr({ x: 3, y: 2, z: 3 });
  b2.set(1, 0, 1, "minecraft:oak_stairs", { facing: "north", half: "bottom", shape: "straight", waterlogged: "false" });
  const bom2 = computeDeliveryBom(a2.ir, b2.ir, true);
  assert.equal(bom2.recycleSavingsCount, 0);
  assert.equal(bom2.netPlace.some((x) => x.blockId === "minecraft:oak_stairs" && x.count === 1), true);

  // 3) 12 oak_planks -> 8 oak_stairs (exact 2 batches: 12 planks -> 8 stairs!)
  const a3 = makeIr({ x: 6, y: 4, z: 4 });
  const b3 = makeIr({ x: 6, y: 4, z: 4 });
  for (let i = 0; i < 12; i++) a3.set(i % 6, Math.floor(i / 6), 0, "minecraft:oak_planks");
  for (let i = 0; i < 8; i++) b3.set(i % 6, Math.floor(i / 6), 2, "minecraft:oak_stairs", { facing: "north", half: "bottom", shape: "straight", waterlogged: "false" });
  const bom3 = computeDeliveryBom(a3.ir, b3.ir, true);
  assert.equal(bom3.recycleSavingsCount, 8);
  assert.equal(bom3.netPlace.length, 0);

  // 4) Glass requires Silk Touch -> NOT unconditionally recycled; emits conditionalSavingsNote
  const a4 = makeIr({ x: 4, y: 2, z: 2 });
  const b4 = makeIr({ x: 4, y: 2, z: 2 });
  for (let x = 0; x < 4; x++) {
    a4.set(x, 0, 0, "minecraft:glass");
    b4.set(x, 0, 1, "minecraft:glass");
  }
  const bom4 = computeDeliveryBom(a4.ir, b4.ir, true);
  assert.equal(bom4.recycleSavingsCount, 0);
  assert.equal(bom4.netPlace.some((x) => x.blockId === "minecraft:glass" && x.count === 4), true);
  assert.ok(bom4.conditionalSavingsNote?.includes("Silk Touch"));
});

test("Milestone A · P0 Consecutive group revert catches cascading floating block & preserves disabled groups across iterations", async () => {
  const tmpHome = makeTempDir("rb-ma-groups-");
  try {
    const { ir, set } = makeIr({ x: 7, y: 6, z: 7 });
    for (let x = 0; x < 7; x++) {
      for (let z = 0; z < 7; z++) set(x, 0, z, "minecraft:stone");
    }
    const bytes = await writeLitematic(ir);
    const store = new ProjectStore({ homeDir: tmpHome });
    const created = await store.createProjectFromBytes({
      rawBytes: bytes,
      originalFileName: "cascade.litematic",
      renderOverview: false,
    });
    const projectId = created.state.record.projectId;

    // Group A supports C from (3,1,3); Group B ALSO supports C from (3,2,3) -> wait: put A at (2,1,3) & B at (4,1,3), C at (3,2,3) (26-adj to BOTH A and B!)
    const scriptSource = `
export function renovate(ctx) {
  ctx.inGroup("grp/a", () => { ctx.set(2, 1, 3, "minecraft:oak_planks"); });
  ctx.inGroup("grp/b", () => { ctx.set(4, 1, 3, "minecraft:oak_planks"); });
  ctx.inGroup("grp/c", () => { ctx.set(3, 2, 3, "minecraft:stone_bricks"); });
}
`;
    const applied1 = await store.applyScript({
      projectId,
      scriptSource,
      expectedRevision: created.state.record.revision,
      actor: "test",
      skipRender: true,
    });
    assert.equal(applied1.iteration?.auditPassed, true);

    // From full set [A, B, C]: removing A alone passes, removing B alone passes
    const revAFull = await store.manageGroups({ projectId, action: "trial_revert", groupId: "grp/a" });
    const revBFull = await store.manageGroups({ projectId, action: "trial_revert", groupId: "grp/b" });
    assert.equal((revAFull.newRegressions as unknown[]).length, 0);
    assert.equal((revBFull.newRegressions as unknown[]).length, 0);

    // Now disable A!
    const toggledA = await store.manageGroups({
      projectId,
      action: "toggle",
      groupId: "grp/a",
      enabled: false,
      expectedRevision: applied1.syncHeader.currentRevision,
      actor: "test",
    });
    assert.deepEqual(toggledA.disabledGroupIds, ["grp/a"]);

    // Now trial-reverting B from CURRENT enabled set [B, C] MUST catch C floating!
    const revBAfterA = await store.manageGroups({ projectId, action: "trial_revert", groupId: "grp/b" });
    assert.ok(
      (revBAfterA.newRegressions as Array<{ ruleId: string }>).some((r) => r.ruleId === "FLOATING_26ADJ"),
      "Expected trial_revert(grp/b) after disabling grp/a to catch floating grp/c",
    );

    // Re-applying a new iteration that still defines grp/a must preserve grp/a as disabled (never silently revive!)
    const applied2 = await store.applyScript({
      projectId,
      scriptSource,
      expectedRevision: (toggledA.syncHeader as { currentRevision: number }).currentRevision,
      actor: "test",
      skipRender: true,
    });
    const afterState = store.getPersistedProject(projectId);
    assert.deepEqual(afterState.disabledGroupIds, ["grp/a"]);
    assert.equal(applied2.iteration?.iteration, 2);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Milestone A · P0 HTTP Export enforces revision/audit gates, matches WebUI fields, and blocks broken replay", async () => {
  const tmpHome = makeTempDir("rb-ma-export-");
  const server = new RenoblockDaemonServer({ homeDir: tmpHome, port: 0 });
  const info = await server.start();
  try {
    const baseUrl = `http://127.0.0.1:${info.port}`;
    const bootRes = await fetch(`${baseUrl}/api/bootstrap`);
    assert.equal(bootRes.status, 200);
    const boot = (await bootRes.json()) as { csrfToken: string };
    const csrf = boot.csrfToken;

    const { ir, set } = makeIr({ x: 7, y: 6, z: 7 });
    for (let x = 0; x < 7; x++) {
      for (let z = 0; z < 7; z++) set(x, 0, z, "minecraft:stone");
    }
    const bytes = await writeLitematic(ir);

    const upRes = await fetch(`${baseUrl}/api/projects/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Renoblock-Csrf": csrf,
        "X-Renoblock-Filename": encodeURIComponent("export_gate.litematic"),
      },
      body: bytes,
    });
    assert.equal(upRes.status, 201);
    const upBody = (await upRes.json()) as { project: { record: { projectId: string; revision: number } } };
    const projectId = upBody.project.record.projectId;

    // Apply a script with a floating block -> audit fails & Wave 4A isolation keeps activeIteration pinned at base (null)!
    const badIter = await server.store.applyScript({
      projectId,
      scriptSource: `export function renovate(ctx) { ctx.inGroup("bad/float", () => { ctx.set(3, 4, 3, "minecraft:stone"); }); }`,
      expectedRevision: upBody.project.record.revision,
      actor: "test",
      skipRender: true,
    });
    assert.equal(badIter.ok, false);
    assert.equal(badIter.iteration?.auditPassed, false);
    assert.equal(server.store.getPersistedProject(projectId).activeIteration, null);
    let rev = badIter.syncHeader.currentRevision;

    // Explicitly check out the diagnostic failed iteration to verify HTTP export gates & diagnostic draft contract
    const checkoutBad = await server.store.getScriptHistory({
      projectId,
      action: "rollback",
      iteration: badIter.iteration!.iteration,
      expectedRevision: rev,
      actor: "webui",
    });
    rev = (checkoutBad.syncHeader as { currentRevision: number }).currentRevision;

    // 1) Stale expectedRevision -> HTTP 409
    const staleRes = await fetch(`${baseUrl}/api/projects/${projectId}/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Renoblock-Csrf": csrf },
      body: JSON.stringify({ expectedRevision: rev - 1 }),
    });
    assert.equal(staleRes.status, 409);

    // 2) Failing audit without allowDiagnosticDraft -> rejected!
    const blockedRes = await fetch(`${baseUrl}/api/projects/${projectId}/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Renoblock-Csrf": csrf },
      body: JSON.stringify({ expectedRevision: rev }),
    });
    assert.notEqual(blockedRes.status, 200);
    const blockedJson = (await blockedRes.json()) as { message?: string };
    assert.match(blockedJson.message ?? "", /EXPORT_BLOCKED_AUDIT_FAILED/);

    // 3) Explicit diagnostic draft succeeds with exact WebUI contract fields (outputPath, byteLength, enabledGroupIds)
    const draftRes = await fetch(`${baseUrl}/api/projects/${projectId}/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Renoblock-Csrf": csrf },
      body: JSON.stringify({ expectedRevision: rev, allowDiagnosticDraft: true }),
    });
    assert.equal(draftRes.status, 200);
    const receipt = (await draftRes.json()) as {
      outputPath: string;
      litematicPath: string;
      byteLength: number;
      enabledGroupIds: string[];
      activeGroupIds: string[];
      deliveryKind: string;
      auditPassed: boolean;
      auditStatus: string;
    };
    assert.equal(receipt.outputPath, receipt.litematicPath);
    assert.ok(receipt.outputPath.length > 0 && fs.existsSync(receipt.outputPath));
    assert.equal(receipt.byteLength, fs.statSync(receipt.outputPath).size);
    assert.deepEqual(receipt.enabledGroupIds, ["bad/float"]);
    assert.deepEqual(receipt.activeGroupIds, ["bad/float"]);
    assert.equal(receipt.deliveryKind, "diagnostic_draft");
    assert.equal(receipt.auditPassed, false);
    assert.equal(receipt.auditStatus, "failed");

    // Re-read exported file from disk to verify valid .litematic
    const reRead = await readLitematic(new Uint8Array(fs.readFileSync(receipt.outputPath)));
    assert.equal(reRead.dataVersion, 4671);

    // 4) Corrupt saved script on disk + reload fresh ProjectStore -> export MUST fail with EXPORT_REPLAY_FAILED (never silently export base!)
    const scriptFullPath = path.join(tmpHome, "projects", projectId, badIter.iteration!.scriptRelPath);
    fs.writeFileSync(scriptFullPath, "export function renovate() { throw new Error('corrupted_replay'); }\n");
    const freshStore = new ProjectStore({ homeDir: tmpHome });
    await assert.rejects(
      async () => await freshStore.exportDelivery({ projectId, expectedRevision: rev, allowDiagnosticDraft: true }),
      /EXPORT_REPLAY_FAILED/,
    );
  } finally {
    await server.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Milestone A · P0 GameTest JUnit judge rejects error/skipped/missing/duplicate/unexpected & asserts >180 redstone", async () => {
  // 1) Synthetic XML error/skipped must NEVER pass (even for expectPass=false!)
  const xmlErr = `<testsuite><testcase name="renoblock:t1" time="1.0"><error message="boom"/></testcase><testcase name="renoblock:t2" time="0.0"><skipped message="ignored"/></testcase></testsuite>`;
  const parsedErr = parseJunitXml(xmlErr);
  assert.equal(parsedErr[0]!.status, "error");
  assert.equal(parsedErr[0]!.passed, false);
  assert.equal(parsedErr[1]!.status, "skipped");
  assert.equal(parsedErr[1]!.passed, false);

  const evalErrForNeg = evaluateJunitCasesAgainstPlan(parsedErr, [
    { testId: "t1", expectPass: false },
    { testId: "t2", expectPass: false },
  ]);
  assert.equal(evalErrForNeg.passed, false);
  assert.equal(evalErrForNeg.cases.every((c) => c.matchesExpectation === false), true);

  // 2) Missing, duplicate, and unexpected test cases all fail strict 1:1 check
  const xmlBadSet = `<testsuite><testcase name="renoblock:ok" time="1.0"/><testcase name="renoblock:ok" time="1.0"/><testcase name="renoblock:rogue" time="1.0"/></testsuite>`;
  const evalBadSet = evaluateJunitCasesAgainstPlan(parseJunitXml(xmlBadSet), [
    { testId: "ok", expectPass: true },
    { testId: "planned_missing", expectPass: true },
  ]);
  assert.equal(evalBadSet.passed, false);
  assert.ok(evalBadSet.cases.some((c) => c.status === "duplicate"));
  assert.ok(evalBadSet.cases.some((c) => c.status === "unexpected"));
  assert.ok(evalBadSet.cases.some((c) => c.status === "missing"));

  // 3) Valid positive + valid negative control both match 1:1
  const xmlGood = `<testsuite><testcase name="renoblock:ok" time="10.0"/><testcase name="renoblock:neg" time="10.0"><failure message="FAIL:neg"/></testcase></testsuite>`;
  const evalGood = evaluateJunitCasesAgainstPlan(parseJunitXml(xmlGood), [
    { testId: "ok", expectPass: true },
    { testId: "neg", expectPass: false, expectedFailureMatch: "FAIL:neg" },
  ]);
  assert.equal(evalGood.passed, true);

  // 4) >180 redstone components (200 wires) -> ALL 200 asserted (no silent 180 truncation!)
  const { ir, set } = makeIr({ x: 20, y: 3, z: 12 });
  for (let x = 0; x < 20; x++) {
    for (let z = 0; z < 10; z++) {
      set(x, 0, z, "minecraft:stone");
      set(x, 1, z, "minecraft:redstone_wire", { north: "none", south: "none", east: "none", west: "none", power: "0" });
    }
  }
  const built = await buildGameTestStructureAndFunction({ testId: "rs_200", ir });
  const rsMatches = built.verifyMcfunction.match(/redstone_lost_/g) ?? [];
  assert.equal(rsMatches.length, 200, `Expected all 200 redstone wires asserted, got ${rsMatches.length}`);
});

test("Milestone A · Carbon High Review P0/P1 regressions (lectern/hopper GameTest, expandBounds open archway, protected outputPath, cloneProject multi-region, BOM remainder/ore, banned coords)", async () => {
  const snap = loadMc12111Snapshot();

  // 1) GameTest BE schema: lectern (Book), jukebox (RecordItem), decorated_pot (item), and hopper-drained chest
  const gtBe = makeIr({ x: 6, y: 4, z: 6 });
  for (let x = 0; x < 6; x++) for (let z = 0; z < 6; z++) gtBe.set(x, 0, z, "minecraft:stone");
  gtBe.set(1, 1, 1, "minecraft:lectern", { facing: "north", has_book: "true", powered: "false" });
  gtBe.set(2, 1, 1, "minecraft:jukebox", { has_record: "true" });
  gtBe.set(3, 1, 1, "minecraft:decorated_pot", { cracked: "false", facing: "north", waterlogged: "false" });
  gtBe.set(4, 1, 1, "minecraft:hopper", { enabled: "true", facing: "down" });
  gtBe.set(4, 2, 1, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
  const gtBeIr: CanonicalVoxelIR = {
    ...gtBe.ir,
    sidecar: {
      ...gtBe.ir.sidecar,
      blockEntities: [
        { pos: { x: 1, y: 1, z: 1 }, meta: { pos: { x: 1, y: 1, z: 1 }, id: "minecraft:lectern", isNonEmpty: true, hasSignText: false }, rawNbt: { id: "minecraft:lectern", x: 1, y: 1, z: 1, Book: { id: "minecraft:written_book", count: 1 } } },
        { pos: { x: 2, y: 1, z: 1 }, meta: { pos: { x: 2, y: 1, z: 1 }, id: "minecraft:jukebox", isNonEmpty: true, hasSignText: false }, rawNbt: { id: "minecraft:jukebox", x: 2, y: 1, z: 1, RecordItem: { id: "minecraft:music_disc_cat", count: 1 } } },
        { pos: { x: 3, y: 1, z: 1 }, meta: { pos: { x: 3, y: 1, z: 1 }, id: "minecraft:decorated_pot", isNonEmpty: true, hasSignText: false }, rawNbt: { id: "minecraft:decorated_pot", x: 3, y: 1, z: 1, item: { id: "minecraft:emerald", count: 1 } } },
        { pos: { x: 4, y: 2, z: 1 }, meta: { pos: { x: 4, y: 2, z: 1 }, id: "minecraft:chest", isNonEmpty: true, hasSignText: false }, rawNbt: { id: "minecraft:chest", x: 4, y: 2, z: 1, Items: [{ Slot: 0, id: "minecraft:stone", count: 1 }, { Slot: 1, id: "minecraft:dirt", count: 1 }] } },
      ],
    },
  };
  const builtBe = await buildGameTestStructureAndFunction({ testId: "be_schemas", ir: gtBeIr });
  assert.ok(builtBe.verifyMcfunction.includes("Book run say"));
  assert.ok(builtBe.verifyMcfunction.includes("RecordItem run say"));
  assert.ok(builtBe.verifyMcfunction.includes("item run say"));
  assert.equal(builtBe.verifyMcfunction.includes("empty_container_1_1_1"), false);
  assert.equal(builtBe.verifyMcfunction.includes("empty_container_4_2_1"), false, "Hopper-drained chest must not assert static Items[0]");

  // 2) Open archway building expanded outward (expandBounds eaves) must NOT false-fire BLOCKED_CORE_ROUTE
  const baseArch = makeIr({ x: 7, y: 5, z: 7 });
  for (let x = 0; x < 7; x++) for (let z = 0; z < 7; z++) { baseArch.set(x, 0, z, "minecraft:stone"); baseArch.set(x, 4, z, "minecraft:stone"); }
  for (let x = 0; x < 7; x++) for (let z = 0; z < 7; z++) {
    if (x === 0 || x === 6 || z === 0 || z === 6) { baseArch.set(x, 1, z, "minecraft:stone"); baseArch.set(x, 2, z, "minecraft:stone"); baseArch.set(x, 3, z, "minecraft:stone"); }
  }
  baseArch.set(0, 1, 3, "minecraft:air");
  baseArch.set(0, 2, 3, "minecraft:air"); // Open archway on x=0, no *_door block!
  baseArch.set(5, 1, 3, "minecraft:chest", { facing: "west", type: "single", waterlogged: "false" });
  baseArch.set(4, 1, 3, "minecraft:torch");
  // Simulate 1-block outward expand on -X/+X/-Z/+Z with overhanging eave at y=4 (air at new perimeter y=0!)
  const expArch = makeIr({ x: 9, y: 5, z: 9 });
  for (let y = 0; y < 5; y++) for (let z = 0; z < 7; z++) for (let x = 0; x < 7; x++) {
    const bi = voxelIndex(x, y, z, baseArch.ir.size);
    if (baseArch.ir.presence[bi] === VoxelPresence.BLOCK) {
      const sp = baseArch.ir.palette[baseArch.ir.paletteIndices[bi]!]!;
      expArch.set(x + 1, y, z + 1, sp.blockId, sp.properties as Record<string, string>);
    }
  }
  expArch.set(0, 4, 4, "minecraft:oak_slab", { type: "top", waterlogged: "false" }); // Roof eave at x=0
  const baseArchSnap = createBaseAnalysisSnapshot(baseArch.ir, {
    buildProfile: "survival_base",
    baseDefectFingerprints: collectBaseDefectFingerprints(baseArch.ir, snap),
    snapshot: snap,
  }).snapshot;
  const archAudit = auditSurvival(baseArch.ir, expArch.ir, baseArchSnap, new Set([voxelIndex(0, 4, 4, expArch.ir.size)]), snap, {
    baseOffset: { x: 1, y: 0, z: 1 },
    bannedBlockIds: ["minecraft:oak_slab"],
  });
  assert.equal(archAudit.offline_checks.new_regressions.some((r) => r.ruleId === "BLOCKED_CORE_ROUTE"), false);
  // Also verify USER_BANNED_BLOCK coordinate is normalized ONCE (0 - 1 = -1, NOT -2!)
  const bannedFinding = archAudit.offline_checks.new_regressions.find((r) => r.ruleId === "USER_BANNED_BLOCK");
  assert.ok(bannedFinding);
  assert.deepEqual(bannedFinding.pos, { x: -1, y: 4, z: 3 });

  // 3) BOM: 2 oak_logs (8 planks) -> 4 oak_stairs (6 planks) + 2 oak_planks (2 planks) preserves remainder; deepslate_diamond_ore never crafted from cobbled_deepslate; tall_grass counts as 1
  const bomA = makeIr({ x: 6, y: 4, z: 4 });
  const bomB = makeIr({ x: 6, y: 4, z: 4 });
  bomA.set(0, 0, 0, "minecraft:oak_log", { axis: "y" });
  bomA.set(1, 0, 0, "minecraft:oak_log", { axis: "y" });
  bomA.set(2, 0, 0, "minecraft:cobbled_deepslate");
  for (let i = 0; i < 4; i++) bomB.set(i, 0, 2, "minecraft:oak_stairs", { facing: "north", half: "bottom", shape: "straight", waterlogged: "false" });
  bomB.set(4, 0, 2, "minecraft:oak_planks");
  bomB.set(5, 0, 2, "minecraft:oak_planks");
  bomB.set(0, 0, 3, "minecraft:deepslate_diamond_ore");
  bomB.set(1, 0, 3, "minecraft:tall_grass", { half: "lower" });
  bomB.set(1, 1, 3, "minecraft:tall_grass", { half: "upper" });
  const bomRes = computeDeliveryBom(bomA.ir, bomB.ir, true);
  assert.equal(bomRes.recycleSavingsCount, 6, "2 logs (8 planks) should cover 4 stairs (6) + 2 planks (2) with zero lost remainder");
  assert.equal(bomRes.netPlace.some((x) => x.blockId === "minecraft:deepslate_diamond_ore" && x.count === 1), true);
  assert.equal(bomRes.netPlace.some((x) => x.blockId === "minecraft:tall_grass" && x.count === 1), true);

  // 4) Entity legacyTileSynced collision: pre-existing conflict that equals post-shift block_pos must NOT shift on write!
  const vol = 125;
  const indices = new Uint16Array(vol).fill(1);
  const colRoot = {
    Metadata: { Author: "t", Description: "", EnclosingSize: { x: new NBT.Int32(5), y: new NBT.Int32(5), z: new NBT.Int32(5) }, Name: "Col", RegionCount: new NBT.Int32(1), TimeCreated: 0n, TimeModified: 0n, TotalBlocks: new NBT.Int32(vol), TotalVolume: new NBT.Int32(vol) },
    MinecraftDataVersion: new NBT.Int32(4671),
    Regions: {
      Main: {
        BlockStatePalette: [{ Name: "minecraft:air" }, { Name: "minecraft:stone" }],
        BlockStates: packLitematicaBlockStates(indices, 2),
        Entities: [{ id: "minecraft:item_frame", Pos: [-2.0, 2.0, -1.0], block_pos: new Int32Array([-2, 2, -1]), TileX: new NBT.Int32(2), TileY: new NBT.Int32(2), TileZ: new NBT.Int32(3), Facing: new NBT.Int8(2) }],
        PendingBlockTicks: [], PendingFluidTicks: [],
        Position: { x: new NBT.Int32(10), y: new NBT.Int32(0), z: new NBT.Int32(10) },
        Size: { x: new NBT.Int32(-5), y: new NBT.Int32(5), z: new NBT.Int32(-5) },
        TileEntities: [],
      },
    },
    SubVersion: new NBT.Int32(1), Version: new NBT.Int32(7),
  };
  const colIr = await readLitematic(gzipSync(await NBT.write(colRoot as unknown as NBT.RootTagLike, { endian: "big", compression: null, bedrockLevel: false, rootName: "" })));
  assert.equal(colIr.sidecar.entities[0]!.meta.anchor.legacyTileSynced, false);
  const colSignedRt = await readLitematic(await writeLitematic(colIr, { preserveOriginalSignedFrame: true }));
  const colEnt = colSignedRt.sidecar.entities[0]!.rawNbt as Record<string, unknown>;
  assert.deepEqual([Number(colEnt.TileX), Number(colEnt.TileY), Number(colEnt.TileZ)], [2, 2, 3], "Conflicting TileX/Y/Z must stay untouched!");

  // 5) Protected outputPath guard + cloneProject preserves selectedRegionName & edgePolicy
  const tmpHome = makeTempDir("rb-ma-p0guard-");
  const srcDir = makeTempDir("rb-ma-src-");
  try {
    const twoRegBytes = await makeTwoRegionLitematicBytes();
    const origPath = path.join(srcDir, "orig_multi.litematic");
    fs.writeFileSync(origPath, twoRegBytes);
    const store = new ProjectStore({ homeDir: tmpHome });
    const created = await store.createProject({
      schematicPath: origPath,
      regionName: "RegionB",
      renderOverview: false,
    });
    const pid = created.state.record.projectId;
    const cfg = await store.configureProject({
      projectId: pid,
      expectedRevision: created.state.record.revision,
      actor: "test",
      patch: { edgePolicy: "standalone_framed" },
    });
    // Refuses overwriting read-only original user schematic or .minecraft/saves
    await assert.rejects(
      async () => await store.exportDelivery({ projectId: pid, outputPath: origPath, expectedRevision: cfg.state.record.revision }),
      /EXPORT_PROTECTED_PATH/,
    );
    await assert.rejects(
      async () =>
        await store.exportDelivery({
          projectId: pid,
          outputPath: path.join(srcDir, ".minecraft", "saves", "myworld", "out.litematic"),
          expectedRevision: cfg.state.record.revision,
        }),
      /EXPORT_PROTECTED_PATH/,
    );
    // Clones multi-region subset cleanly and preserves selectedRegionName + edgePolicy!
    const cloned = await store.cloneProject(pid, "Cloned Multi");
    assert.equal(cloned.selectedRegionName, "RegionB");
    assert.equal(cloned.record.edgePolicy, "standalone_framed");

    // S1: Cloned project MUST refuse overwriting parent's original schematic OR parent's base.litematic!
    await assert.rejects(
      async () =>
        await store.exportDelivery({
          projectId: cloned.record.projectId,
          outputPath: origPath,
          expectedRevision: cloned.record.revision,
        }),
      /EXPORT_FILE_EXISTS|EXPORT_PROTECTED_PATH/,
    );
    const parentBasePath = path.join(tmpHome, "projects", pid, "source", "base.litematic");
    await assert.rejects(
      async () =>
        await store.exportDelivery({
          projectId: cloned.record.projectId,
          outputPath: parentBasePath,
          expectedRevision: cloned.record.revision,
        }),
      /EXPORT_PROTECTED_PATH/,
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(srcDir, { recursive: true, force: true });
  }
});

test("Milestone A-Patch · External Review counterexamples (P1/S2/S3/P2/P3/P4/P5/P6/S5/GameTest XML+timeout)", async () => {
  const snap = loadMc12111Snapshot();

  // --- P4: 9x4x5 sealed stone box with 1-block high window (2,2,0) OR 2-tall glass_pane door plug MUST STILL trigger BLOCKED_CORE_ROUTE ---
  const buildStoneBox = (mode: "open" | "high_window" | "glass_pane_plug") => {
    const { ir, set } = makeIr({ x: 9, y: 4, z: 5 });
    for (let x = 0; x < 9; x++) {
      for (let z = 0; z < 5; z++) {
        set(x, 0, z, "minecraft:stone");
        set(x, 3, z, "minecraft:stone");
        if (x === 0 || x === 8 || z === 0 || z === 4) {
          set(x, 1, z, "minecraft:stone");
          set(x, 2, z, "minecraft:stone");
        }
      }
    }
    if (mode === "open") {
      set(0, 1, 2, "minecraft:air");
      set(0, 2, 2, "minecraft:air");
      set(2, 2, 0, "minecraft:air"); // 1-block high window already present in base
    } else if (mode === "high_window") {
      set(2, 2, 0, "minecraft:air"); // Only 1-block high window remains open!
    } else if (mode === "glass_pane_plug") {
      set(0, 1, 2, "minecraft:glass_pane", { north: "true", south: "true", east: "false", west: "false", waterlogged: "false" });
      set(0, 2, 2, "minecraft:glass_pane", { north: "true", south: "true", east: "false", west: "false", waterlogged: "false" });
    }
    set(7, 1, 2, "minecraft:chest", { facing: "west", type: "single", waterlogged: "false" });
    set(6, 1, 2, "minecraft:torch");
    return ir;
  };
  const baseBox = buildStoneBox("open");
  const baseBoxSnap = createBaseAnalysisSnapshot(baseBox, {
    buildProfile: "survival_base",
    baseDefectFingerprints: collectBaseDefectFingerprints(baseBox, snap),
    snapshot: snap,
  }).snapshot;
  for (const mode of ["high_window", "glass_pane_plug"] as const) {
    const sealed = buildStoneBox(mode);
    const rep = auditSurvival(
      baseBox,
      sealed,
      baseBoxSnap,
      new Set([voxelIndex(0, 1, 2, sealed.size), voxelIndex(0, 2, 2, sealed.size)]),
      snap,
    );
    assert.equal(
      rep.offline_checks.new_regressions.some((r) => r.ruleId === "BLOCKED_CORE_ROUTE"),
      true,
      `Mode "${mode}" MUST trigger BLOCKED_CORE_ROUTE`,
    );
  }

  // --- P5: Single->Double slab upgrade when slab is banned MUST trigger USER_BANNED_BLOCK ---
  const slabA = makeIr({ x: 5, y: 4, z: 5 });
  const slabB = makeIr({ x: 5, y: 4, z: 5 });
  for (let x = 0; x < 5; x++) for (let z = 0; z < 5; z++) { slabA.set(x, 0, z, "minecraft:stone"); slabB.set(x, 0, z, "minecraft:stone"); }
  slabA.set(2, 1, 2, "minecraft:oak_slab", { type: "bottom", waterlogged: "false" });
  slabB.set(2, 1, 2, "minecraft:oak_slab", { type: "double", waterlogged: "false" });
  const slabSnap = createBaseAnalysisSnapshot(slabA.ir, {
    buildProfile: "survival_base",
    baseDefectFingerprints: collectBaseDefectFingerprints(slabA.ir, snap),
    snapshot: snap,
  }).snapshot;
  const slabAudit = auditSurvival(slabA.ir, slabB.ir, slabSnap, new Set([voxelIndex(2, 1, 2, slabB.ir.size)]), snap, {
    bannedBlockIds: ["minecraft:oak_slab"],
  });
  assert.equal(
    slabAudit.offline_checks.new_regressions.some((r) => r.ruleId === "USER_BANNED_BLOCK"),
    true,
    "Upgrading existing single slab to double slab must trigger USER_BANNED_BLOCK",
  );

  // --- P6: Log vs 6-sided Wood must NOT 1:1 cross-cancel, and Candle 1->4 / air->4 counts exact candles ---
  const woodA = makeIr({ x: 5, y: 2, z: 3 });
  const woodB = makeIr({ x: 5, y: 2, z: 3 });
  woodA.set(0, 0, 0, "minecraft:oak_log", { axis: "y" });
  woodB.set(0, 0, 0, "minecraft:stripped_oak_wood", { axis: "y" }); // log -> stripped_wood is NOT 1:1!
  woodA.set(1, 0, 0, "minecraft:candle", { candles: "1", lit: "false", waterlogged: "false" });
  woodB.set(1, 0, 0, "minecraft:candle", { candles: "4", lit: "false", waterlogged: "false" }); // +3 candles!
  woodB.set(2, 0, 0, "minecraft:candle", { candles: "4", lit: "false", waterlogged: "false" }); // +4 candles!
  const woodBom = computeDeliveryBom(woodA.ir, woodB.ir, true);
  assert.equal(woodBom.recycleSavingsCount, 0);
  assert.equal(woodBom.netPlace.some((x) => x.blockId === "minecraft:stripped_oak_wood" && x.count === 1), true);
  assert.equal(woodBom.netPlace.some((x) => x.blockId === "minecraft:candle" && x.count === 7), true);

  // --- GameTest XML strictness: timeout, empty <failure/>, classname hijack, and trailing truncated <testcase ---
  const xmlTimeout = `<testsuite><testcase name="renoblock:t_to" time="0.6"><failure message="Didn't succeed or fail within 12 ticks"/></testcase></testsuite>`;
  const parsedTo = parseJunitXml(xmlTimeout);
  assert.equal(parsedTo[0]!.status, "timeout");
  assert.equal(evaluateJunitCasesAgainstPlan(parsedTo, [{ testId: "t_to", expectPass: false }]).passed, false);

  const xmlEmptyFail = `<testsuite><testcase name="renoblock:t_ef" time="0.5"><failure/></testcase></testsuite>`;
  assert.equal(evaluateJunitCasesAgainstPlan(parseJunitXml(xmlEmptyFail), [{ testId: "t_ef", expectPass: false }]).passed, false);

  const xmlClassHijack = `<testsuite><testcase classname="renoblock:planned_ok" name="renoblock:wrong_name" time="0.5"/></testsuite>`;
  assert.equal(evaluateJunitCasesAgainstPlan(parseJunitXml(xmlClassHijack), [{ testId: "planned_ok", expectPass: true }]).passed, false);

  const xmlTrunc = `<testsuite><testcase name="renoblock:ok" time="0.5"/><testcase name="renoblock:cut" time="0.1"`;
  assert.equal(evaluateJunitCasesAgainstPlan(parseJunitXml(xmlTrunc), [{ testId: "ok", expectPass: true }]).passed, false);

  // --- P2 + S2 + S3 + P1 + P3: Full Daemon HTTP/ProjectStore counterexamples ---
  const tmpHome = makeTempDir("rb-ma-ext-");
  const uploadOriginDir = makeTempDir("rb-ma-up-");
  const server = new RenoblockDaemonServer({ homeDir: tmpHome, port: 0 });
  const info = await server.start();
  try {
    const baseUrl = `http://127.0.0.1:${info.port}`;
    const csrf = ((await (await fetch(`${baseUrl}/api/bootstrap`)).json()) as { csrfToken: string }).csrfToken;

    const { ir, set } = makeIr({ x: 7, y: 6, z: 7 });
    for (let x = 0; x < 7; x++) for (let z = 0; z < 7; z++) set(x, 0, z, "minecraft:stone");
    const baseBytes = await writeLitematic(ir);
    const uploadedOriginalFile = path.join(uploadOriginDir, "user_orig.litematic");
    fs.writeFileSync(uploadedOriginalFile, baseBytes);

    const upRes = await fetch(`${baseUrl}/api/projects/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Renoblock-Csrf": csrf,
        "X-Renoblock-Filename": encodeURIComponent("user_orig.litematic"),
      },
      body: baseBytes,
    });
    assert.equal(upRes.status, 201);
    const upBody = (await upRes.json()) as { project: { record: { projectId: string; revision: number } } };
    const pid = upBody.project.record.projectId;
    let rev = upBody.project.record.revision;

    // P2: Commit A+B -> disable A -> commit B only -> commit A+B -> A MUST remain disabled! And rollback to iter 1 MUST NOT resurrect A!
    const scriptAB = `export function renovate(ctx) {
  ctx.inGroup("grp/a", () => { ctx.set(2, 1, 3, "minecraft:oak_planks"); });
  ctx.inGroup("grp/b", () => { ctx.set(4, 1, 3, "minecraft:stone_bricks"); });
}`;
    const scriptBOnly = `export function renovate(ctx) {
  ctx.inGroup("grp/b", () => { ctx.set(4, 1, 3, "minecraft:stone_bricks"); });
}`;
    const it1 = await server.store.applyScript({ projectId: pid, scriptSource: scriptAB, expectedRevision: rev, actor: "t", skipRender: true });
    rev = it1.syncHeader.currentRevision;
    const tog = await server.store.manageGroups({ projectId: pid, action: "toggle", groupId: "grp/a", enabled: false, expectedRevision: rev, actor: "t" });
    rev = (tog.syncHeader as { currentRevision: number }).currentRevision;
    const it2 = await server.store.applyScript({ projectId: pid, scriptSource: scriptBOnly, expectedRevision: rev, actor: "t", skipRender: true });
    rev = it2.syncHeader.currentRevision;
    const it3 = await server.store.applyScript({ projectId: pid, scriptSource: scriptAB, expectedRevision: rev, actor: "t", skipRender: true });
    rev = it3.syncHeader.currentRevision;
    assert.deepEqual(server.store.getPersistedProject(pid).disabledGroupIds, ["grp/a"], "grp/a MUST NOT resurrect after temporarily absent iteration!");

    // Rollback to iter 1 MUST still keep grp/a disabled!
    const rb = await server.store.getScriptHistory({ projectId: pid, action: "rollback", iteration: 1, expectedRevision: rev, actor: "t" });
    rev = (rb.syncHeader as { currentRevision: number }).currentRevision;
    assert.deepEqual(server.store.getPersistedProject(pid).disabledGroupIds, ["grp/a"], "Rollback MUST NOT resurrect grp/a!");

    // Verify exported file actually has air (NOT oak_planks) at (2,1,3) AND P3 two rapid exports in same millisecond get unique files!
    const [exp1, exp2] = await Promise.all([
      server.store.exportDelivery({ projectId: pid, expectedRevision: rev, recycleFirst: true }),
      server.store.exportDelivery({ projectId: pid, expectedRevision: rev, recycleFirst: false }),
    ]);
    assert.notEqual(exp1.deliveryId, exp2.deliveryId);
    assert.notEqual(exp1.litematicPath, exp2.litematicPath);
    const rt1 = await readLitematic(new Uint8Array(fs.readFileSync(exp1.litematicPath)));
    assert.equal(rt1.presence[voxelIndex(2, 1, 3, rt1.size)], VoxelPresence.AIR, "Disabled grp/a must stay air in exported litematic");

    // P1: Browser-uploaded project MUST refuse overwriting existing user_orig.litematic!
    await assert.rejects(
      async () => await server.store.exportDelivery({ projectId: pid, outputPath: uploadedOriginalFile, expectedRevision: rev }),
      /EXPORT_FILE_EXISTS/,
    );
    assert.deepEqual(new Uint8Array(fs.readFileSync(uploadedOriginalFile)), baseBytes, "Original file bytes MUST remain untouched!");

    // S2 + P3: HTTP export rejects missing expectedRevision AND string `"false"` allowDiagnosticDraft with HTTP 400!
    const missingRevRes = await fetch(`${baseUrl}/api/projects/${pid}/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Renoblock-Csrf": csrf },
      body: JSON.stringify({ recycleFirst: true }),
    });
    assert.equal(missingRevRes.status, 400);

    const strBoolRes = await fetch(`${baseUrl}/api/projects/${pid}/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Renoblock-Csrf": csrf },
      body: JSON.stringify({ expectedRevision: rev, allowDiagnosticDraft: "false" }),
    });
    assert.equal(strBoolRes.status, 400);

    // S2: Failed script_apply stays isolated (activeIteration stays pinned to 1); check out diagnostic iter to verify isolated draft path & tamper rejection!
    const badFloat = await server.store.applyScript({
      projectId: pid,
      scriptSource: `export function renovate(ctx) { ctx.inGroup("bad/f", () => { ctx.set(3, 4, 3, "minecraft:stone"); }); }`,
      expectedRevision: rev,
      actor: "t",
      skipRender: true,
    });
    assert.equal(badFloat.ok, false);
    assert.equal(server.store.getPersistedProject(pid).activeIteration, 1);
    rev = badFloat.syncHeader.currentRevision;
    const checkoutBadFloat = await server.store.getScriptHistory({
      projectId: pid,
      action: "rollback",
      iteration: badFloat.iteration!.iteration,
      expectedRevision: rev,
      actor: "webui",
    });
    rev = (checkoutBadFloat.syncHeader as { currentRevision: number }).currentRevision;
    await assert.rejects(
      async () =>
        await server.store.exportDelivery({
          projectId: pid,
          expectedRevision: rev,
          allowDiagnosticDraft: true,
          outputPath: path.join(uploadOriginDir, "outside_draft.litematic"),
        }),
      /EXPORT_DIAGNOSTIC_PATH_ISOLATED/,
    );

    // S3: Tampering with saved script on disk (even into another valid script!) MUST fail SHA-256 integrity on cold reload!
    const savedScriptPath = path.join(tmpHome, "projects", pid, badFloat.iteration!.scriptRelPath);
    fs.writeFileSync(savedScriptPath, scriptBOnly);
    const coldStore = new ProjectStore({ homeDir: tmpHome });
    await assert.rejects(
      async () => await coldStore.exportDelivery({ projectId: pid, expectedRevision: rev }),
      /SCRIPT_INTEGRITY_MISMATCH|EXPORT_REPLAY_FAILED/,
    );
  } finally {
    await server.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(uploadOriginDir, { recursive: true, force: true });
  }
});
