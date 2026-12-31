import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { zipSync } from "fflate";
import {
  makeBlockState,
  PermissionCode,
  voxelIndex,
  VoxelPresence,
  type CanonicalVoxelIR,
} from "@renoblock/contracts";
import { auditSurvival, computeTopologicalPermissionMask, createBaseAnalysisSnapshot } from "@renoblock/core";
import { loadMc12111Snapshot, writeLitematic } from "@renoblock/io";
import { RenoblockDaemonServer } from "../index.js";

function makeIr(
  sx: number,
  sy: number,
  sz: number,
  blocks: Array<{ x: number; y: number; z: number; spec: ReturnType<typeof makeBlockState> }>,
  entities: CanonicalVoxelIR["sidecar"]["entities"] = [],
): CanonicalVoxelIR {
  const vol = sx * sy * sz;
  const presence = new Uint8Array(vol).fill(VoxelPresence.AIR);
  const paletteIndices = new Uint16Array(vol);
  const palette = [makeBlockState("minecraft:air")];
  const palMap = new Map<string, number>([["minecraft:air", 0]]);
  for (const b of blocks) {
    let pi = palMap.get(b.spec.stateStr);
    if (pi === undefined) {
      pi = palette.length;
      palette.push(b.spec);
      palMap.set(b.spec.stateStr, pi);
    }
    const idx = voxelIndex(b.x, b.y, b.z, { x: sx, y: sy, z: sz });
    presence[idx] = VoxelPresence.BLOCK;
    paletteIndices[idx] = pi;
  }
  return {
    edition: "java",
    versionId: "1.21.11",
    dataVersion: 4671,
    size: { x: sx, y: sy, z: sz },
    originalFrame: {
      format: "litematic",
      sourceDataVersion: 4671,
      regionName: "slice37_test",
      originalPosition: { x: 0, y: 0, z: 0 },
      originalSignedSize: { x: sx, y: sy, z: sz },
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    palette,
    presence,
    paletteIndices,
    sidecar: { blockEntities: [], entities, pendingBlockTicks: [], pendingFluidTicks: [] },
  };
}

test("Decision 1A: Rail 12-neighbor BFS keeps active railway + slope backing RED while unlocking standalone ordinary rails", () => {
  const snap = loadMc12111Snapshot();
  const stone = makeBlockState("minecraft:stone");
  const railFlat = makeBlockState("minecraft:rail", { shape: "east_west", waterlogged: "false" });
  const railAsc = makeBlockState("minecraft:rail", { shape: "ascending_east", waterlogged: "false" });
  const poweredRail = makeBlockState("minecraft:powered_rail", { shape: "east_west", powered: "false", waterlogged: "false" });

  // Build 10x4x6:
  // Row z=1: Active railway [powered_rail (1,1,1)] -> [rail (2,1,1)] -> [rail (3,1,1)] -> [rail ascending_east (4,1,1)] -> [rail (5,2,1)]
  //          with slope backing block at (5,1,1)
  // Row z=4: Standalone decorative rails at (2,1,4) and (3,1,4) with no redstone/minecart
  const blocks: Array<{ x: number; y: number; z: number; spec: ReturnType<typeof makeBlockState> }> = [];
  for (let x = 0; x < 10; x++) {
    for (let z = 0; z < 6; z++) {
      blocks.push({ x, y: 0, z, spec: stone });
    }
  }
  blocks.push({ x: 1, y: 1, z: 1, spec: poweredRail });
  blocks.push({ x: 2, y: 1, z: 1, spec: railFlat });
  blocks.push({ x: 3, y: 1, z: 1, spec: railFlat });
  blocks.push({ x: 4, y: 1, z: 1, spec: railAsc });
  blocks.push({ x: 5, y: 1, z: 1, spec: stone }); // backing block under (5,2,1) and behind (4,1,1)
  blocks.push({ x: 5, y: 2, z: 1, spec: railFlat });

  // Standalone decorative rails far from redstone
  blocks.push({ x: 2, y: 1, z: 4, spec: railFlat });
  blocks.push({ x: 3, y: 1, z: 4, spec: railFlat });

  const ir = makeIr(10, 4, 6, blocks);
  const res = computeTopologicalPermissionMask(ir, snap);
  const at = (x: number, y: number, z: number) => res.permissionMask[voxelIndex(x, y, z, ir.size)];

  // Active railway + bridged middle ordinary rails + sloped rail + upper connected rail must ALL be RED
  assert.equal(at(1, 1, 1), PermissionCode.RED, "powered_rail RED");
  assert.equal(at(2, 1, 1), PermissionCode.RED, "connected ordinary rail #1 RED");
  assert.equal(at(3, 1, 1), PermissionCode.RED, "mid-span ordinary rail RED");
  assert.equal(at(4, 1, 1), PermissionCode.RED, "sloped active rail RED");
  assert.equal(at(5, 2, 1), PermissionCode.RED, "upper sloped-connected rail RED");
  // Backing stone at (5,1,1) is inert solid -> ORANGE_RESKIN or RED (must NOT be GREEN!)
  assert.ok(at(5, 1, 1)! >= PermissionCode.ORANGE_RESKIN, "slope backing protected");

  // Standalone decorative rails & their floor stay GREEN!
  assert.equal(at(2, 1, 4), PermissionCode.GREEN, "standalone decorative rail GREEN");
  assert.equal(at(3, 1, 4), PermissionCode.GREEN, "standalone decorative rail #2 GREEN");
  assert.equal(at(2, 0, 4), PermissionCode.GREEN, "standalone decorative rail floor GREEN");
});

test("Decision 1A audit: floating or unbacked ascending rail fails UNSUPPORTED_ATTACHMENT", () => {
  const snap = loadMc12111Snapshot();
  const stone = makeBlockState("minecraft:stone");
  const railAsc = makeBlockState("minecraft:rail", { shape: "ascending_east", waterlogged: "false" });

  const baseBlocks = [];
  for (let x = 0; x < 6; x++) {
    for (let z = 0; z < 4; z++) baseBlocks.push({ x, y: 0, z, spec: stone });
  }
  const baseIr = makeIr(6, 4, 4, baseBlocks);
  const { snapshot } = createBaseAnalysisSnapshot(baseIr, { snapshot: snap });

  // Place an ascending_east rail at (2,1,2) with NO backing block at (3,1,2)!
  const editedIr = makeIr(6, 4, 4, [...baseBlocks, { x: 2, y: 1, z: 2, spec: railAsc }]);
  const report = auditSurvival(baseIr, editedIr, snapshot, new Set([voxelIndex(2, 1, 2, editedIr.size)]), snap);
  assert.equal(report.offline_checks.passed, false);
  assert.ok(
    report.offline_checks.new_regressions.some(
      (f) => f.ruleId === "UNSUPPORTED_ATTACHMENT" && f.causeSignature.includes("slope_backing"),
    ),
    "Expected slope_backing UNSUPPORTED_ATTACHMENT regression",
  );

  // Neon P0-6 regression: rail on hopper & ascending rail backed by top slab must PASS with 0 errors!
  const hopper = makeBlockState("minecraft:hopper", { enabled: "true", facing: "down" });
  const topSlab = makeBlockState("minecraft:stone_brick_slab", { type: "top", waterlogged: "false" });
  const flatRail = makeBlockState("minecraft:rail", { shape: "east_west", waterlogged: "false" });
  const validIr = makeIr(6, 4, 4, [
    ...baseBlocks,
    { x: 1, y: 1, z: 2, spec: hopper },
    { x: 1, y: 2, z: 2, spec: flatRail },
    { x: 3, y: 1, z: 2, spec: topSlab },
    { x: 2, y: 1, z: 2, spec: railAsc },
  ]);
  const validReport = auditSurvival(
    baseIr,
    validIr,
    snapshot,
    new Set([voxelIndex(1, 2, 2, validIr.size), voxelIndex(2, 1, 2, validIr.size)]),
    snap,
  );
  assert.equal(validReport.offline_checks.passed, true, "Rail on hopper + top-slab slope backing must pass audit");
});

test("Batch 1 daemon: global packs add/toggle/remove, creative bannedBlockIds enforcement, activeWebUiProject & absolute recommendedScriptPath", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "renoblock-s37b1-"));
  const homeDir = path.join(tmpRoot, "home");
  const daemon = new RenoblockDaemonServer({
    homeDir,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });

  try {
    const info = await daemon.start();
    const baseUrl = `http://127.0.0.1:${info.port}`;

    // Bootstrap & get CSRF
    const bootRes = await fetch(`${baseUrl}/api/bootstrap`);
    const boot = (await bootRes.json()) as { csrfToken: string; globalPacks: unknown[] };
    assert.ok(boot.csrfToken);
    assert.deepEqual(boot.globalPacks, []);

    const headers = {
      "Content-Type": "application/json",
      "X-Renoblock-Csrf": boot.csrfToken,
    };

    // Create a minimal .litematic and upload via WebUI endpoint (so sourceDir is undefined!)
    const stone = makeBlockState("minecraft:stone");
    const smallIr = makeIr(5, 4, 5, [
      { x: 2, y: 0, z: 2, spec: stone },
      { x: 2, y: 1, z: 2, spec: stone },
    ]);
    const litBytes = await writeLitematic(smallIr);
    const upRes = await fetch(`${baseUrl}/api/projects/upload`, {
      method: "POST",
      headers: {
        "X-Renoblock-Csrf": boot.csrfToken,
        "Content-Type": "application/octet-stream",
        "X-Renoblock-Filename": encodeURIComponent("creative_box.litematic"),
        "X-Renoblock-Profile": "creative_landmark",
      },
      body: Buffer.from(litBytes),
    });
    assert.equal(upRes.status, 201);
    const created = (await upRes.json()) as { project: { record: { projectId: string; revision: number } } };
    const pid = created.project.record.projectId;

    // Track active WebUI project
    const actRes = await fetch(`${baseUrl}/api/ui/active-project`, {
      method: "POST",
      headers,
      body: JSON.stringify({ projectId: pid }),
    });
    assert.equal(actRes.status, 200);
    const listProjects = daemon.store.listProjects();
    assert.equal(listProjects[0]?.isActiveInWebUi, true);
    const recPath = daemon.store.getRecommendedScriptPath(daemon.store.getPersistedProject(pid));
    assert.ok(path.isAbsolute(recPath), `recommendedScriptPath must be absolute, got: ${recPath}`);

    // Ban `minecraft:gold_block` in CREATIVE mode (where survivalFilter.enabled === false!)
    const patchRes = await fetch(`${baseUrl}/api/projects/${pid}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        expectedRevision: created.project.record.revision,
        survivalFilter: { enabled: false, bannedBlockIds: ["minecraft:gold_block"] },
      }),
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()) as { state: { record: { revision: number } } };

    // Apply a script placing banned `minecraft:gold_block` -> MUST fail audit even in creative_landmark!
    fs.writeFileSync(
      recPath,
      `export function renovate(ctx) { ctx.inGroup("test_ban", () => { ctx.set(2, 2, 2, "minecraft:gold_block"); }); }\n`,
      "utf8",
    );
    const applyRes = await daemon.store.applyScript({
      projectId: pid,
      expectedRevision: patched.state.record.revision,
      scriptPath: recPath,
      summary: "Place banned gold block in creative mode",
      skipRender: true,
      actor: "test",
    });
    assert.equal(applyRes.ok, false, "P0-02: failing audit must set applyScript ok=false");
    assert.equal(applyRes.auditSummary?.passed, false, "Banned block must fail audit even when survivalFilter.enabled=false");
    assert.ok(
      applyRes.auditSummary?.newRegressions.some((r) => r.ruleId === "USER_BANNED_BLOCK"),
      "Expected USER_BANNED_BLOCK finding",
    );
    // Wave 4A failed-apply isolation: failing banned script MUST NOT switch activeIteration away from null!
    assert.equal(daemon.store.getPersistedProject(pid).activeIteration, null);

    // Apply a passing non-banned script to check activeGroups bounds & activeBomFull in getProjectDetail
    fs.writeFileSync(
      recPath,
      `export function renovate(ctx) { ctx.inGroup("test_ok", () => { ctx.set(2, 1, 2, "minecraft:stone_bricks"); }); }\n`,
      "utf8",
    );
    const okRes = await daemon.store.applyScript({
      projectId: pid,
      expectedRevision: applyRes.syncHeader.currentRevision,
      scriptPath: recPath,
      summary: "Place allowed stone bricks in creative mode",
      skipRender: true,
      actor: "test",
    });
    assert.equal(okRes.ok, true);

    // Check activeGroups bounds & activeBomFull in getProjectDetail
    const detail = (await daemon.store.getProjectDetail(pid)) as {
      detail: {
        activeGroups: Array<{ groupId: string; bounds: { min: { x: number; y: number; z: number } } | null }>;
        activeBomFull: unknown;
        darkSpotsSummary: { builtArea: unknown; samples: unknown[] };
      };
    };
    assert.equal(detail.detail.activeGroups[0]?.groupId, "test_ok");
    assert.deepEqual(detail.detail.activeGroups[0]?.bounds?.min, { x: 2, y: 1, z: 2 });
    assert.ok(detail.detail.activeBomFull !== null);
    assert.ok(detail.detail.darkSpotsSummary.builtArea !== undefined);

    // Test Global Resource Packs upload -> toggle off -> toggle on -> remove
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const packZip = zipSync({
      "pack.mcmeta": new TextEncoder().encode(JSON.stringify({ pack: { pack_format: 46, description: "test" } })),
      "assets/minecraft/textures/block/stone.png": new Uint8Array(tinyPng),
    });
    const packUp = await fetch(`${baseUrl}/api/packs/upload`, {
      method: "POST",
      headers: {
        "X-Renoblock-Csrf": boot.csrfToken,
        "Content-Type": "application/octet-stream",
        "X-Renoblock-Filename": encodeURIComponent("demo_global.zip"),
      },
      body: Buffer.from(packZip),
    });
    assert.equal(packUp.status, 201);
    const addedPack = (await packUp.json()) as { pack: { id: string; enabled: boolean }; packs: unknown[] };
    assert.equal(addedPack.pack.enabled, true);
    assert.equal(daemon.store.resolveEffectivePackPaths(daemon.store.getPersistedProject(pid)).length, 1);

    // Toggle disabled -> effective packs drops to 0 without deleting
    const togRes = await fetch(`${baseUrl}/api/packs/${addedPack.pack.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(togRes.status, 200);
    assert.equal(daemon.store.resolveEffectivePackPaths(daemon.store.getPersistedProject(pid)).length, 0);

    // Delete global pack
    const delRes = await fetch(`${baseUrl}/api/packs/${addedPack.pack.id}`, {
      method: "DELETE",
      headers: { "X-Renoblock-Csrf": boot.csrfToken },
    });
    assert.equal(delRes.status, 200);
    assert.equal(daemon.store.listGlobalPacks().length, 0);

    // Slice 3.7.1: PlanProposal.plannedGroups[].bounds + syncHeader.disabledGroupIds/globalPacksStamp + ai.busy + aiSyncStatus
    const curRev = daemon.store.getPersistedProject(pid).record.revision;
    const planRes = await daemon.store.proposePlan({
      projectId: pid,
      expectedRevision: curRev,
      actor: "mcp:agy",
      summary: "测试计划分组坐标与同步头",
      preserveLineage: true,
      recycledAnchors: ["minecraft:stone"],
      contrastTrimBlocks: ["minecraft:deepslate_bricks"],
      plannedGroups: [
        {
          groupId: "roof/penthouse",
          description: "顶层阁楼收边",
          bounds: { min: { x: 1, y: 2, z: 1 }, max: { x: 3, y: 3, z: 3 } },
        },
      ],
    });
    assert.deepEqual(planRes.plan.plannedGroups[0]?.bounds, {
      min: { x: 1, y: 2, z: 1 },
      max: { x: 3, y: 3, z: 3 },
    });
    assert.equal(planRes.syncHeader.globalPacksStamp, "vanilla");
    assert.deepEqual(planRes.syncHeader.activeConstraints.disabledGroupIds, []);

    // Record AI sync at current revision, then mutate via WebUI -> pendingWebUiChangesCount must rise and drop back to 0 on next AI sync!
    daemon.store.recordAiSync(pid, "agy", planRes.syncHeader.currentRevision);
    const detailClean = (await daemon.store.getProjectDetail(pid)) as {
      aiSyncStatus: { pendingWebUiChangesCount: number; globalPacksChangedSinceAi: boolean };
    };
    assert.equal(detailClean.aiSyncStatus.pendingWebUiChangesCount, 0);

    // Toggle off the group from WebUI -> appears in syncHeader.activeConstraints.disabledGroupIds AND bumps pendingWebUiChangesCount!
    const togGrpRes = await fetch(`${baseUrl}/api/projects/${pid}/groups/toggle`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        groupId: "test_ok",
        enabled: false,
        expectedRevision: planRes.syncHeader.currentRevision,
      }),
    });
    assert.equal(togGrpRes.status, 200);
    const detailDirty = (await daemon.store.getProjectDetail(pid)) as {
      syncHeader: { activeConstraints: { disabledGroupIds: string[] } };
      aiSyncStatus: { pendingWebUiChangesCount: number };
    };
    assert.deepEqual(detailDirty.syncHeader.activeConstraints.disabledGroupIds, ["test_ok"]);
    assert.equal(detailDirty.aiSyncStatus.pendingWebUiChangesCount, 1);

    // AI syncs again -> pending count resets to 0
    daemon.store.recordAiSync(pid, "agy");
    const detailResynced = (await daemon.store.getProjectDetail(pid)) as {
      aiSyncStatus: { pendingWebUiChangesCount: number };
    };
    assert.equal(detailResynced.aiSyncStatus.pendingWebUiChangesCount, 0);

    // AI busy lock + REST force-clear override
    const busyStart = daemon.store.beginAiBusy(pid, "agy", "script_apply", 60_000);
    assert.equal(busyStart.active, true);
    assert.equal(daemon.store.getAiBusyState(pid).active, true);
    const clearRes = await fetch(`${baseUrl}/api/projects/${pid}/ai-busy/clear`, {
      method: "POST",
      headers: { "X-Renoblock-Csrf": boot.csrfToken },
    });
    assert.equal(clearRes.status, 200);
    const cleared = (await clearRes.json()) as { ok: boolean; aiBusy: { active: boolean; reason: string } };
    assert.equal(cleared.ok, true);
    assert.equal(cleared.aiBusy.active, false);
    assert.equal(cleared.aiBusy.reason, "manual_override");
    assert.equal(daemon.store.getAiBusyState(pid).active, false);
  } finally {
    await daemon.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
