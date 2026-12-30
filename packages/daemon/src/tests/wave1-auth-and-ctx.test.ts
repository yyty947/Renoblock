import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  makeBlockState,
  PermissionCode,
  voxelIndex,
  VoxelPresence,
  type CanonicalVoxelIR,
  type IntentPatchGroup,
  type ZoneIntentRule,
} from "@renoblock/contracts";
import {
  collectBaseDefectFingerprints,
  createBaseAnalysisSnapshot,
  materialize,
  RenoblockScriptContext,
  trialRevertGroup,
} from "@renoblock/core";
import { loadMc12111Snapshot, writeLitematic } from "@renoblock/io";
import { RenoblockDaemonServer } from "../index.js";

function makeIr(
  sx: number,
  sy: number,
  sz: number,
  blocks: Array<{ x: number; y: number; z: number; spec: ReturnType<typeof makeBlockState> }>,
): CanonicalVoxelIR {
  const vol = sx * sy * sz;
  const presence = new Uint8Array(vol);
  presence.fill(VoxelPresence.AIR);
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
      regionName: "wave1_test",
      originalPosition: { x: 0, y: 0, z: 0 },
      originalSignedSize: { x: sx, y: sy, z: sz },
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    palette,
    presence,
    paletteIndices,
    sidecar: { blockEntities: [], entities: [], pendingBlockTicks: [], pendingFluidTicks: [] },
  };
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function callMcpToolRaw(
  mcpUrl: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ readonly isError: boolean; readonly rawText: string; readonly json: Record<string, unknown> }> {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  assert.equal(res.status, 200, `MCP HTTP status for ${name} should be 200`);
  const rpc = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ type: string; text?: string }> };
    error?: { message: string };
  };
  assert.ok(rpc.result, `Expected MCP tool result for ${name}, got: ${JSON.stringify(rpc)}`);
  const textItem = rpc.result.content?.find((c) => c.type === "text");
  const rawText = textItem?.text ?? "{}";
  return {
    isError: Boolean(rpc.result.isError),
    rawText,
    json: JSON.parse(rawText) as Record<string, unknown>,
  };
}

test("Wave 1 (1a): ctx.set and materialize reject fabricated/invalid block states and leave baseline untouched", () => {
  const mc = loadMc12111Snapshot();
  const stone = makeBlockState("minecraft:stone");
  const planks = makeBlockState("minecraft:oak_planks");
  const blocks = [];
  for (let x = 0; x < 6; x++) {
    for (let z = 0; z < 6; z++) {
      blocks.push({ x, y: 0, z, spec: stone });
    }
  }
  blocks.push({ x: 2, y: 1, z: 2, spec: planks });
  // Untouched custom/mod baseline block must remain preserved when not overwritten
  blocks.push({ x: 1, y: 1, z: 1, spec: makeBlockState("create:brass_casing") });

  const ir = makeIr(6, 5, 6, blocks);
  const baseDefects = collectBaseDefectFingerprints(ir, mc);
  const { snapshot, lockResult } = createBaseAnalysisSnapshot(ir, {
    buildProfile: "survival_base",
    baseDefectFingerprints: baseDefects,
    snapshot: mc,
  });

  const ctx = new RenoblockScriptContext(ir, snapshot, 42, mc, lockResult);
  ctx.inGroup("test/invalid", () => {
    // Fabricated block ID must be rejected & never written
    assert.equal(ctx.set(2, 1, 2, "minecraft:review_unknown_cube"), false);
    assert.equal(ctx.set(3, 1, 2, makeBlockState("minecraft:review_unknown_cube")), false);
    // Invalid property key on a valid block must be rejected
    assert.equal(ctx.set(2, 1, 2, "minecraft:stone", { fake_key: "true" }), false);
    // Invalid property value on a valid block must be rejected
    assert.equal(ctx.set(2, 1, 2, "minecraft:oak_stairs", { facing: "diagonal" }), false);
    // Valid write succeeds
    assert.equal(ctx.set(4, 1, 2, "minecraft:stone_bricks"), true);
  });

  const summary = ctx.getExecutionSummary();
  assert.equal(summary.invalidBlockStateCount, 4);
  assert.equal(summary.blockedOpsCount, 4);
  // Baseline block at (2,1,2) remained oak_planks; (3,1,2) remained air
  assert.equal(ctx.currentAt(2, 1, 2)?.blockId, "minecraft:oak_planks");
  assert.equal(ctx.currentAt(3, 1, 2), null);
  assert.equal(ctx.currentAt(4, 1, 2)?.blockId, "minecraft:stone_bricks");

  // Direct materialize() with forged IntentPatchGroup containing invalid block states also rejects them
  const forgedGroups: readonly IntentPatchGroup[] = [
    {
      groupId: "forged/bad",
      order: 0,
      ops: [
        {
          pos: { x: 2, y: 1, z: 2 },
          presence: VoxelPresence.BLOCK,
          state: makeBlockState("minecraft:review_unknown_cube"),
          writePolicy: "green_replace",
        },
        {
          pos: { x: 3, y: 1, z: 2 },
          presence: VoxelPresence.BLOCK,
          state: makeBlockState("minecraft:oak_stairs", { facing: "up" }),
          writePolicy: "green_replace",
        },
      ],
    },
  ];
  const mat = materialize(snapshot, ir, forgedGroups, undefined, lockResult, mc);
  assert.equal(mat.invalidBlockStateCount, 2);
  assert.equal(mat.blockedOpsCount, 2);
  const idx212 = voxelIndex(2, 1, 2, mat.ir.size);
  assert.equal(mat.ir.palette[mat.ir.paletteIndices[idx212]!]?.blockId, "minecraft:oak_planks");
  const idx312 = voxelIndex(3, 1, 2, mat.ir.size);
  assert.equal(mat.ir.presence[idx312], VoxelPresence.AIR);
  // Untouched baseline custom block at (1,1,1) stays completely untouched
  const idx111 = voxelIndex(1, 1, 1, mat.ir.size);
  assert.equal(mat.ir.palette[mat.ir.paletteIndices[idx111]!]?.blockId, "create:brass_casing");
});

test("Wave 1 (1b): safeSet on RED/ORANGE/protected/policy-mismatched voxels increments preSkippedCount & blockedOpsCount (never 0)", async () => {
  const mc = loadMc12111Snapshot();
  const stone = makeBlockState("minecraft:stone");
  const redstone = makeBlockState("minecraft:redstone_wire", {
    east: "none",
    north: "none",
    power: "0",
    south: "none",
    west: "none",
  });
  const craftTable = makeBlockState("minecraft:crafting_table");

  const blocks = [];
  for (let x = 0; x < 7; x++) {
    for (let z = 0; z < 7; z++) {
      blocks.push({ x, y: 0, z, spec: stone });
    }
  }
  // (2,1,2) is RED (redstone_wire); (2,0,2) beneath it is ORANGE_RESKIN (redstone support solid)
  blocks.push({ x: 2, y: 1, z: 2, spec: redstone });
  // (4,1,2) is user-protected crafting_table
  blocks.push({ x: 4, y: 1, z: 2, spec: craftTable });
  // (5,1,2) is solid GREEN stone
  blocks.push({ x: 5, y: 1, z: 2, spec: stone });
  // (1,1,4) is YELLOW (waterlogged stair)
  blocks.push({
    x: 1,
    y: 1,
    z: 4,
    spec: makeBlockState("minecraft:oak_stairs", { facing: "north", half: "bottom", shape: "straight", waterlogged: "true" }),
  });
  // (3,1,4) will be marked READONLY on permissionMask
  blocks.push({ x: 3, y: 1, z: 4, spec: stone });

  const ir = makeIr(7, 5, 7, blocks);
  const baseDefects = collectBaseDefectFingerprints(ir, mc);
  const { snapshot, lockResult } = createBaseAnalysisSnapshot(ir, {
    buildProfile: "survival_base",
    baseDefectFingerprints: baseDefects,
    snapshot: mc,
  });
  const readonlyIdx = voxelIndex(3, 1, 4, ir.size);
  snapshot.permissionMask[readonlyIdx] = PermissionCode.READONLY;

  const ctx = new RenoblockScriptContext(ir, snapshot, 42, mc, lockResult);
  ctx.protectBlocks(["minecraft:crafting_table"]);

  ctx.inGroup("test/safeset", () => {
    // 1. RED voxel -> skipped, accounted!
    assert.equal(ctx.safeSet(2, 1, 2, "minecraft:stone_bricks"), false);
    // 2. Protected block -> skipped, accounted!
    assert.equal(ctx.safeSet(4, 1, 2, "minecraft:stone_bricks"), false);
    // 3. ORANGE_RESKIN with allowReskin=false -> skipped, accounted!
    assert.equal(ctx.safeSet(2, 0, 2, "minecraft:deepslate_bricks", undefined, { allowReskin: false }), false);
    // 4. ORANGE_RESKIN with incompatible slab -> skipped inside set(), NOT double-counted!
    assert.equal(ctx.safeSet(2, 0, 2, "minecraft:oak_slab", { type: "bottom" }), false);
    // 5. YELLOW non-reskinnable (waterlogged stair) -> skipped, accounted!
    assert.equal(ctx.safeSet(1, 1, 4, "minecraft:stone_bricks"), false);
    // 6. READONLY voxel -> skipped, accounted!
    assert.equal(ctx.safeSet(3, 1, 4, "minecraft:stone_bricks"), false);
    // 7. GREEN solid voxel with air_only writePolicy -> skipped by policy!
    assert.equal(ctx.safeSet(5, 1, 2, "minecraft:stone_bricks", undefined, { writePolicy: "air_only" }), false);
    // 8. Out-of-bounds coord -> skipped!
    assert.equal(ctx.safeSet(99, 1, 2, "minecraft:stone_bricks"), false);
  });

  const sum = ctx.getExecutionSummary();
  assert.equal(sum.preSkippedCount, 8);
  assert.equal(sum.blockedOpsCount, 8);
  assert.equal(sum.blockedByLockCount, 6);
  assert.equal(sum.blockedByPolicyCount, 1);

  // Verify end-to-end through applyScript worker: safeSet on RED block MUST NOT report blockedOpsCount === 0!
  const tmpHome = makeTempDir("rb-w1-safeset-");
  const daemon = new RenoblockDaemonServer({ homeDir: tmpHome, port: 0, writeDaemonInfo: false, disableBrowserRender: true });
  try {
    const litPath = path.join(tmpHome, "redstone.litematic");
    fs.writeFileSync(litPath, await writeLitematic(ir));
    const created = await daemon.store.createProject({
      schematicPath: litPath,
      actor: "webui",
      renderOverview: false,
    });
    const applied = await daemon.store.applyScript({
      projectId: created.state.record.projectId,
      expectedRevision: created.state.record.revision,
      actor: "mcp:agy",
      skipRender: true,
      scriptSource: `export function renovate(ctx) {
  ctx.inGroup("try/red", () => {
    ctx.safeSet(2, 1, 2, "minecraft:stone_bricks");
    ctx.set(5, 1, 2, "minecraft:review_unknown_cube");
  });
}`,
    });
    assert.equal(applied.ok, false, "P0-02: pre-skipped/blocked ops must fail applyScript ok");
    assert.equal(applied.impact?.allRequestedPromisesMet, false);
    assert.equal(applied.auditSummary?.passed, false);
    assert.ok((applied.iteration?.blockedOpsCount ?? 0) >= 2, `Expected blockedOpsCount >= 2, got ${applied.iteration?.blockedOpsCount}`);
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Wave 1 (2): trialRevertGroup & trial_revert_all report remainingPromisesMet=false when group B depends on group A via replace_matching", async () => {
  const mc = loadMc12111Snapshot();
  const stone = makeBlockState("minecraft:stone");
  const blocks = [];
  for (let x = 0; x < 7; x++) {
    for (let z = 0; z < 7; z++) {
      blocks.push({ x, y: 0, z, spec: stone });
    }
  }
  const ir = makeIr(7, 5, 7, blocks);
  const baseDefects = collectBaseDefectFingerprints(ir, mc);
  const { snapshot, lockResult } = createBaseAnalysisSnapshot(ir, {
    buildProfile: "survival_base",
    baseDefectFingerprints: baseDefects,
    snapshot: mc,
  });

  // Core unit verification
  const ctx = new RenoblockScriptContext(ir, snapshot, 42, mc, lockResult);
  ctx.inGroup("grp/a", () => {
    assert.equal(ctx.set(2, 1, 2, "minecraft:stone"), true);
  });
  ctx.inGroup("grp/b", () => {
    // Depends on grp/a having placed minecraft:stone at (2,1,2)
    assert.equal(ctx.set(2, 1, 2, "minecraft:stone_bricks", undefined, "replace_matching", "minecraft:stone"), true);
  });
  ctx.inGroup("grp/c", () => {
    // Completely independent edit
    assert.equal(ctx.set(5, 1, 5, "minecraft:oak_planks"), true);
  });

  const groups = ctx.getGroups();
  const revA = trialRevertGroup(snapshot, ir, groups, "grp/a", lockResult, mc);
  assert.equal(revA.newRegressions.length, 0, "No physics regression when (2,1,2) reverts to air");
  assert.equal(revA.remainingPromisesMet, false, "Removing grp/a breaks grp/b replace_matching promise");
  assert.equal(revA.unmetRemainingOpsCount, 1);
  assert.deepEqual(revA.unmetRemainingGroupIds, ["grp/b"]);

  const revC = trialRevertGroup(snapshot, ir, groups, "grp/c", lockResult, mc);
  assert.equal(revC.remainingPromisesMet, true);
  assert.equal(revC.unmetRemainingOpsCount, 0);
  assert.deepEqual(revC.unmetRemainingGroupIds, []);

  // End-to-end via MCP manage_groups(trial_revert & trial_revert_all)
  const tmpHome = makeTempDir("rb-w1-trial-");
  const daemon = new RenoblockDaemonServer({ homeDir: tmpHome, port: 0, writeDaemonInfo: false, disableBrowserRender: true });
  try {
    const info = await daemon.start();
    const mcpUrl = `http://127.0.0.1:${info.port}/mcp?client=agy`;
    const litPath = path.join(tmpHome, "dep.litematic");
    fs.writeFileSync(litPath, await writeLitematic(ir));
    const created = await daemon.store.createProject({
      schematicPath: litPath,
      actor: "webui",
      renderOverview: false,
    });
    const projectId = created.state.record.projectId;

    const applied = await daemon.store.applyScript({
      projectId,
      expectedRevision: created.state.record.revision,
      actor: "mcp:agy",
      skipRender: true,
      scriptSource: `export function renovate(ctx) {
  ctx.inGroup("grp/a", () => {
    ctx.set(2, 1, 2, "minecraft:stone");
  });
  ctx.inGroup("grp/b", () => {
    ctx.set(2, 1, 2, "minecraft:stone_bricks", undefined, "replace_matching", "minecraft:stone");
  });
}`,
    });
    assert.equal(applied.ok, true);

    const trSingle = await callMcpToolRaw(mcpUrl, "manage_groups", {
      projectId,
      action: "trial_revert",
      groupId: "grp/a",
    });
    assert.equal(trSingle.isError, false);
    assert.equal(trSingle.json.remainingPromisesMet, false);
    assert.equal(trSingle.json.unmetRemainingOpsCount, 1);

    const trAll = await callMcpToolRaw(mcpUrl, "manage_groups", {
      projectId,
      action: "trial_revert_all",
    });
    assert.equal(trAll.isError, false);
    assert.equal(trAll.json.allPassed, false, "trial_revert_all MUST fail when remainingPromisesMet is false");
    const rows = trAll.json.results as Array<{
      removedGroupId: string;
      remainingPromisesMet: boolean;
      unmetRemainingOpsCount: number;
    }>;
    const rowA = rows.find((r) => r.removedGroupId === "grp/a");
    assert.ok(rowA);
    assert.equal(rowA.remainingPromisesMet, false);
    assert.equal(rowA.unmetRemainingOpsCount, 1);
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Wave 1 (3, 4, 5): Player vs AI Host authority, temp-hide vs permanent-reject separation, and compact MCP JSON", async () => {
  const tmpHome = makeTempDir("rb-w1-auth-");
  const daemon = new RenoblockDaemonServer({ homeDir: tmpHome, port: 0, writeDaemonInfo: false, disableBrowserRender: true });
  try {
    const info = await daemon.start();
    const baseUrl = `http://127.0.0.1:${info.port}`;
    const mcpUrl = `${baseUrl}/mcp?client=agy`;

    const boot = (await (await fetch(`${baseUrl}/api/bootstrap`)).json()) as { csrfToken: string };
    const webHeaders = {
      "Content-Type": "application/json",
      "X-Renoblock-Csrf": boot.csrfToken,
    };

    const stone = makeBlockState("minecraft:stone");
    const blocks = [];
    for (let x = 0; x < 7; x++) {
      for (let z = 0; z < 7; z++) {
        blocks.push({ x, y: 0, z, spec: stone });
      }
    }
    const ir = makeIr(7, 5, 7, blocks);
    const litPath = path.join(tmpHome, "house.litematic");
    fs.writeFileSync(litPath, await writeLitematic(ir));

    const created = await daemon.store.createProject({
      schematicPath: litPath,
      actor: "webui",
      renderOverview: false,
    });
    const projectId = created.state.record.projectId;
    let rev = created.state.record.revision;

    // Step A: Player ("webui") sets strict constraints: requireWebUiApproval=true, locked + strict zones, banned blocks
    const lockedZone: ZoneIntentRule = {
      id: "z_vault",
      label: "Vault",
      bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 2, y: 2, z: 2 } },
      intensity: "locked",
    };
    const strictLandmark: ZoneIntentRule = {
      id: "z_statue",
      label: "Statue",
      bounds: { min: { x: 4, y: 0, z: 4 }, max: { x: 5, y: 3, z: 5 } },
      intensity: "reskin",
      landmarkProtection: "strict",
    };
    const webCfg = await daemon.store.configureProject({
      projectId,
      expectedRevision: rev,
      actor: "webui",
      patch: {
        requireWebUiApproval: true,
        zoneRules: [lockedZone, strictLandmark],
        survivalFilter: {
          enabled: true,
          preset: "early",
          bannedBlockIds: ["minecraft:gold_block", "minecraft:diamond_block"],
        },
      },
    });
    rev = webCfg.state.record.revision;
    assert.equal(webCfg.state.record.requireWebUiApproval, true);
    assert.equal(webCfg.state.record.zoneRules.length, 2);

    // Step B: MCP AI host attempts to relax/delete player-only settings -> ALL MUST FAIL with FORBIDDEN_PLAYER_ONLY_SETTING!
    const aiTryDisableApproval = await callMcpToolRaw(mcpUrl, "projects", {
      action: "configure",
      projectId,
      expectedRevision: rev,
      requireWebUiApproval: false,
    });
    assert.equal(aiTryDisableApproval.isError, true);
    assert.ok(aiTryDisableApproval.rawText.includes("FORBIDDEN_PLAYER_ONLY_SETTING"));

    const aiTryDropLockedZone = await callMcpToolRaw(mcpUrl, "projects", {
      action: "configure",
      projectId,
      expectedRevision: rev,
      zoneRules: [strictLandmark],
    });
    assert.equal(aiTryDropLockedZone.isError, true);
    assert.ok(aiTryDropLockedZone.rawText.includes("FORBIDDEN_PLAYER_ONLY_SETTING"));

    const aiTryWeakenLockedZone = await callMcpToolRaw(mcpUrl, "projects", {
      action: "configure",
      projectId,
      expectedRevision: rev,
      zoneRules: [{ ...lockedZone, intensity: "reskin" }, strictLandmark],
    });
    assert.equal(aiTryWeakenLockedZone.isError, true);
    assert.ok(aiTryWeakenLockedZone.rawText.includes("FORBIDDEN_PLAYER_ONLY_SETTING"));

    const aiTryWeakenLandmark = await callMcpToolRaw(mcpUrl, "projects", {
      action: "configure",
      projectId,
      expectedRevision: rev,
      zoneRules: [lockedZone, { ...strictLandmark, landmarkProtection: "tweakable" }],
    });
    assert.equal(aiTryWeakenLandmark.isError, true);
    assert.ok(aiTryWeakenLandmark.rawText.includes("FORBIDDEN_PLAYER_ONLY_SETTING"));

    const aiTryShrinkBounds = await callMcpToolRaw(mcpUrl, "projects", {
      action: "configure",
      projectId,
      expectedRevision: rev,
      zoneRules: [
        { ...lockedZone, bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } } },
        strictLandmark,
      ],
    });
    assert.equal(aiTryShrinkBounds.isError, true);
    assert.ok(aiTryShrinkBounds.rawText.includes("FORBIDDEN_PLAYER_ONLY_SETTING"));

    const aiTryDisableSurvival = await callMcpToolRaw(mcpUrl, "projects", {
      action: "configure",
      projectId,
      expectedRevision: rev,
      survivalFilter: { enabled: false },
    });
    assert.equal(aiTryDisableSurvival.isError, true);
    assert.ok(aiTryDisableSurvival.rawText.includes("FORBIDDEN_PLAYER_ONLY_SETTING"));

    const aiTryUnbanBlock = await callMcpToolRaw(mcpUrl, "projects", {
      action: "configure",
      projectId,
      expectedRevision: rev,
      survivalFilter: { bannedBlockIds: ["minecraft:diamond_block"] },
    });
    assert.equal(aiTryUnbanBlock.isError, true);
    assert.ok(aiTryUnbanBlock.rawText.includes("FORBIDDEN_PLAYER_ONLY_SETTING"));

    // Verify AI host CAN still add a non-weakening zoneRule & add to bannedBlockIds
    const aiAddRule = await callMcpToolRaw(mcpUrl, "projects", {
      action: "configure",
      projectId,
      expectedRevision: rev,
      zoneRules: [
        lockedZone,
        strictLandmark,
        { id: "z_ai_note", label: "Extra", intensity: "light_remodel" },
      ],
      survivalFilter: {
        bannedBlockIds: ["minecraft:gold_block", "minecraft:diamond_block", "minecraft:emerald_block"],
      },
    });
    assert.equal(aiAddRule.isError, false);
    rev = (aiAddRule.json.syncHeader as { currentRevision: number }).currentRevision;

    // Step C: Player ("webui" & "cli_player") keeps full control (can flip requireWebUiApproval=false, drop zone, unban)
    const webRelax = await daemon.store.configureProject({
      projectId,
      expectedRevision: rev,
      actor: "webui",
      patch: {
        requireWebUiApproval: false,
        zoneRules: [lockedZone],
        survivalFilter: { enabled: false, bannedBlockIds: [] },
      },
    });
    rev = webRelax.state.record.revision;
    assert.equal(webRelax.state.record.requireWebUiApproval, false);
    assert.equal(webRelax.state.record.zoneRules.length, 1);
    assert.equal(webRelax.state.record.survivalFilter.enabled, false);
    assert.deepEqual(webRelax.state.record.survivalFilter.bannedBlockIds, []);

    const cliPlayerCfg = await daemon.store.configureProject({
      projectId,
      expectedRevision: rev,
      actor: "cli_player",
      patch: { zoneRules: [] },
    });
    rev = cliPlayerCfg.state.record.revision;
    assert.equal(cliPlayerCfg.state.record.zoneRules.length, 0);

    // Step D: Separate Temporary Preview Hiding vs Permanent Group Rejection
    const applied = await daemon.store.applyScript({
      projectId,
      expectedRevision: rev,
      actor: "mcp:agy",
      skipRender: true,
      scriptSource: `export function renovate(ctx) {
  ctx.inGroup("grp/a", () => { ctx.set(1, 1, 1, "minecraft:oak_planks"); });
  ctx.inGroup("grp/b", () => { ctx.set(3, 1, 3, "minecraft:stone_bricks"); });
  ctx.inGroup("grp/c", () => { ctx.set(5, 1, 5, "minecraft:spruce_planks"); });
}`,
    });
    assert.equal(applied.ok, true);
    rev = applied.syncHeader.currentRevision;

    // 1. Regular WebUI preview toggle-off on grp/a -> ONLY temporarilyHiddenGroupIds, NEVER touches rejectedGroupIds!
    const hideARes = await fetch(`${baseUrl}/api/projects/${projectId}/groups/toggle`, {
      method: "POST",
      headers: webHeaders,
      body: JSON.stringify({ groupId: "grp/a", enabled: false, expectedRevision: rev }),
    });
    assert.equal(hideARes.status, 200);
    const hideAJson = (await hideARes.json()) as {
      syncHeader: { currentRevision: number };
      temporarilyHiddenGroupIds: string[];
      rejectedGroupIds: string[];
      disabledGroupIds: string[];
    };
    rev = hideAJson.syncHeader.currentRevision;
    assert.deepEqual(hideAJson.temporarilyHiddenGroupIds, ["grp/a"]);
    assert.deepEqual(hideAJson.rejectedGroupIds, [], "Temporary preview hide MUST NOT add to rejectedGroupIds");
    assert.deepEqual(hideAJson.disabledGroupIds, ["grp/a"]);

    // 2. Explicit player permanent rejection on grp/b -> goes into rejectedGroupIds, disabledGroupIds = union!
    const permRejB = await daemon.store.manageGroups({
      projectId,
      action: "toggle",
      groupId: "grp/b",
      permanentReject: true,
      reason: "Player disliked brick material",
      expectedRevision: rev,
      actor: "webui",
    });
    rev = (permRejB.syncHeader as { currentRevision: number }).currentRevision;
    assert.deepEqual(permRejB.temporarilyHiddenGroupIds, ["grp/a"]);
    assert.deepEqual(permRejB.rejectedGroupIds, ["grp/b"]);
    assert.deepEqual(permRejB.disabledGroupIds, ["grp/a", "grp/b"]);

    // 3. Regular WebUI "enable all" preview toggle -> clears temporarilyHiddenGroupIds ONLY; grp/b STAYS permanently rejected!
    const enableAllRes = await fetch(`${baseUrl}/api/projects/${projectId}/groups/toggle`, {
      method: "POST",
      headers: webHeaders,
      body: JSON.stringify({ enabledGroupIds: ["grp/a", "grp/b", "grp/c"], expectedRevision: rev }),
    });
    assert.equal(enableAllRes.status, 200);
    const enableAllJson = (await enableAllRes.json()) as {
      syncHeader: { currentRevision: number };
      temporarilyHiddenGroupIds: string[];
      rejectedGroupIds: string[];
      disabledGroupIds: string[];
      enabledGroupIds: string[];
    };
    rev = enableAllJson.syncHeader.currentRevision;
    assert.deepEqual(enableAllJson.temporarilyHiddenGroupIds, []);
    assert.deepEqual(enableAllJson.rejectedGroupIds, ["grp/b"], "Permanent rejection MUST persist across temporary enable-all!");
    assert.deepEqual(enableAllJson.disabledGroupIds, ["grp/b"]);
    assert.deepEqual(enableAllJson.enabledGroupIds, ["grp/a", "grp/c"]);

    // 4. MCP AI host attempting to restore permanently rejected grp/b (or permanently reject grp/c) -> FORBIDDEN_PLAYER_ONLY_SETTING!
    const aiTryRestoreSingle = await callMcpToolRaw(mcpUrl, "manage_groups", {
      projectId,
      action: "toggle",
      groupId: "grp/b",
      enabled: true,
      expectedRevision: rev,
    });
    assert.equal(aiTryRestoreSingle.isError, true);
    assert.ok(aiTryRestoreSingle.rawText.includes("FORBIDDEN_PLAYER_ONLY_SETTING"));

    const aiTryRestoreFlag = await callMcpToolRaw(mcpUrl, "manage_groups", {
      projectId,
      action: "toggle",
      groupId: "grp/b",
      enabled: true,
      restoreRejected: true,
      expectedRevision: rev,
    });
    assert.equal(aiTryRestoreFlag.isError, true);
    assert.ok(aiTryRestoreFlag.rawText.includes("FORBIDDEN_PLAYER_ONLY_SETTING"));

    const aiTryRestoreBulk = await callMcpToolRaw(mcpUrl, "manage_groups", {
      projectId,
      action: "toggle",
      enabledGroupIds: ["grp/a", "grp/b", "grp/c"],
      expectedRevision: rev,
    });
    assert.equal(aiTryRestoreBulk.isError, true);
    assert.ok(aiTryRestoreBulk.rawText.includes("FORBIDDEN_PLAYER_ONLY_SETTING"));

    const aiTryPermReject = await callMcpToolRaw(mcpUrl, "manage_groups", {
      projectId,
      action: "toggle",
      groupId: "grp/c",
      permanentReject: true,
      expectedRevision: rev,
    });
    assert.equal(aiTryPermReject.isError, true);
    assert.ok(aiTryPermReject.rawText.includes("FORBIDDEN_PLAYER_ONLY_SETTING"));

    // 5. Player explicitly restores permanently rejected grp/b -> succeeds!
    const playerRestoreB = await daemon.store.manageGroups({
      projectId,
      action: "toggle",
      groupId: "grp/b",
      enabled: true,
      restoreRejected: true,
      expectedRevision: rev,
      actor: "webui",
    });
    rev = (playerRestoreB.syncHeader as { currentRevision: number }).currentRevision;
    assert.deepEqual(playerRestoreB.rejectedGroupIds, []);
    assert.deepEqual(playerRestoreB.temporarilyHiddenGroupIds, []);
    assert.deepEqual(playerRestoreB.disabledGroupIds, []);

    // Step E: Compact JSON verification on MCP overview & inspect_space(slice/probe)
    const ovRes = await callMcpToolRaw(mcpUrl, "projects", {
      action: "overview",
      projectId,
      skipRender: true,
    });
    assert.equal(ovRes.isError, false);
    assert.equal(ovRes.rawText, JSON.stringify(ovRes.json), "overview MCP text must be compact JSON without pretty indentation");
    assert.ok(
      ovRes.rawText.length < JSON.stringify(ovRes.json, null, 2).length,
      "compact overview JSON must be strictly smaller than pretty-printed JSON",
    );
    assert.ok(typeof ovRes.json.compactSkeleton === "string");
    assert.ok(ovRes.json.syncHeader !== undefined);

    const sliceRes = await callMcpToolRaw(mcpUrl, "inspect_space", {
      projectId,
      mode: "slice",
      axis: "y",
      coord: 0,
    });
    assert.equal(sliceRes.isError, false);
    assert.equal(sliceRes.rawText, JSON.stringify(sliceRes.json), "inspect_space(slice) MCP text must be compact JSON");
    assert.ok(Array.isArray(sliceRes.json.slices));

    const probeRes = await callMcpToolRaw(mcpUrl, "inspect_space", {
      projectId,
      mode: "probe",
    });
    assert.equal(probeRes.isError, false);
    assert.equal(probeRes.rawText, JSON.stringify(probeRes.json), "inspect_space(probe) MCP text must be compact JSON");
    assert.ok(typeof probeRes.json.totalVoxels === "number");
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
