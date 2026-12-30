import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { isValidProjectId } from "@renoblock/contracts";
import { readLitematic } from "@renoblock/io";
import {
  applyHostSetup,
  getHostSetupPlan,
  RenoblockDaemonServer,
  resolveSkillsRootDir,
  SUPPORTED_HOSTS,
} from "../index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..", "..");
const SYNTHETIC_FIXTURE = path.join(REPO_ROOT, "fixtures", "synthetic", "02_negative_size_overhang_house.litematic");

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function callMcpTool(
  endpointUrl: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{
  readonly isError: boolean;
  readonly json: Record<string, unknown>;
  readonly imageCount: number;
  readonly rawText: string;
}> {
  const transport = new StreamableHTTPClientTransport(new URL(endpointUrl));
  const client = new Client({ name: "test-client", version: "0.0.1" });
  await client.connect(transport);
  try {
    const res = await client.callTool({ name, arguments: args });
    const items = Array.isArray(res.content) ? res.content : [];
    const textItem = items.find((c) => c.type === "text") as { type: "text"; text: string } | undefined;
    const imageCount = items.filter((c) => c.type === "image").length;
    const rawText = textItem?.text ?? "";
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      json = { text: rawText };
    }
    return { isError: Boolean(res.isError), json, imageCount, rawText };
  } finally {
    await client.close();
  }
}

function rawHttpRequest(opts: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<{ readonly statusCode: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        path: opts.path,
        method: opts.method,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") });
        });
      },
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

test("Step 5a Slice 2: 9 stateless HTTP MCP tools, scriptPath workflow, zero-redundancy recovery & export", async () => {
  const homeDir = makeTmpDir("rb-daemon-home-");
  const workDir = makeTmpDir("rb-daemon-work-");
  const daemon = new RenoblockDaemonServer({
    homeDir,
    port: 0,
    disableBrowserRender: true, // fast deterministic pure-CPU 2D fallback in unit tests
  });

  try {
    const info = await daemon.start();
    assert.ok(info.port > 0);

    // 1. Verify exact 9 MCP tools via stateless HTTP client
    const agyUrl = `${daemon.baseUrl}/mcp?client=agy`;
    const transport = new StreamableHTTPClientTransport(new URL(agyUrl));
    const client = new Client({ name: "agy-smoke", version: "0.0.1" });
    await client.connect(transport);
    const listed = await client.listTools();
    await client.close();

    const toolNames = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      "export_delivery",
      "get_guide",
      "inspect_space",
      "manage_groups",
      "projects",
      "propose_plan",
      "render_view",
      "script_apply",
      "script_history",
    ]);

    // Guard against Draft-7 tuple schemas (`items: [...]` or `prefixItems`) silently dropped by Antigravity & Codex hosts
    const assertHostCompatibleSchema = (node: unknown, pathStr: string): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        node.forEach((v, idx) => assertHostCompatibleSchema(v, `${pathStr}[${idx}]`));
        return;
      }
      const rec = node as Record<string, unknown>;
      assert.equal(Array.isArray(rec.items), false, `Tuple array-valued items forbidden at ${pathStr}.items`);
      assert.equal("prefixItems" in rec, false, `prefixItems forbidden at ${pathStr}.prefixItems`);
      for (const [k, v] of Object.entries(rec)) {
        assertHostCompatibleSchema(v, `${pathStr}.${k}`);
      }
    };
    for (const tool of listed.tools) {
      assertHostCompatibleSchema(tool.inputSchema, tool.name);
    }

    // 2. Verify SKILL.md conciseness & get_guide topics
    const skillPath = path.join(resolveSkillsRootDir(), "SKILL.md");
    const skillText = fs.readFileSync(skillPath, "utf8");
    assert.ok(skillText.length < 4500, `SKILL.md should stay concise (~800-1000 tok), got ${skillText.length} chars`);
    for (const topic of ["aesthetics", "roof_and_openings", "palette_and_light", "survival_rules", "api_cheatsheet"]) {
      const g = await callMcpTool(agyUrl, "get_guide", { topic });
      assert.equal(g.isError, false);
      assert.ok(g.rawText.length > 200, `Guide ${topic} should have substantive content`);
    }

    // 3. Create project with UTF-8 CJK displayName -> pure ASCII proj_<8hex> dir + dual-channel analysis files
    const created = await callMcpTool(agyUrl, "projects", {
      action: "create",
      schematicPath: SYNTHETIC_FIXTURE,
      displayName: "测试老木屋",
      buildProfile: "survival_base",
    });
    assert.equal(created.isError, false, created.rawText);
    const projectId = String(created.json.projectId);
    assert.ok(isValidProjectId(projectId), `Expected proj_<8hex>, got ${projectId}`);
    assert.equal(created.json.displayName, "测试老木屋");
    assert.ok(created.imageCount >= 1, "agy client should receive inline images");
    const analysisPaths = created.json.analysisPaths as {
      skeletonJsonPath: string;
      locksFullJsonPath: string;
      elevationsTxtPath: string;
    };
    assert.ok(fs.existsSync(analysisPaths.skeletonJsonPath));
    assert.ok(fs.existsSync(analysisPaths.locksFullJsonPath));
    assert.ok(fs.existsSync(analysisPaths.elevationsTxtPath));

    // Verify OpenCode defaults to images=path (no inline base64 images, disk paths preserved!)
    const opencodeUrl = `${daemon.baseUrl}/mcp?client=opencode`;
    const ocOverview = await callMcpTool(opencodeUrl, "projects", { action: "overview", projectId });
    assert.equal(ocOverview.isError, false);
    assert.equal(ocOverview.imageCount, 0, "opencode must default to images=path (0 inline images)");
    assert.ok(Array.isArray(ocOverview.json.imagePaths) && ocOverview.json.imagePaths.length >= 1);

    // Verify dsh defaults to layout=grid
    const dshUrl = `${daemon.baseUrl}/mcp?client=dsh`;
    const dshRender = await callMcpTool(dshUrl, "render_view", { projectId, nightOverview: true });
    assert.equal(dshRender.isError, false);
    assert.equal(dshRender.json.layout, "grid");
    assert.equal(dshRender.imageCount, 1);

    // Verify custom render_view accepts bbox, integer cutY, range cutY, mode="manmade", nightMix & showDarkSpots
    const customViewRes = await callMcpTool(agyUrl, "render_view", {
      projectId,
      views: [
        {
          angle: "south",
          pitch: "iso",
          mode: "manmade",
          bbox: { min: { x: 0, y: 0, z: 0 }, max: { x: 8, y: 6, z: 8 } },
          cutY: 4,
          nightMix: 0.9,
          showDarkSpots: true,
        },
      ],
    });
    assert.equal(customViewRes.isError, false, customViewRes.rawText);
    assert.ok(customViewRes.imageCount >= 1);

    // 4. Inspect space (slice + elevation + locks + probe)
    const sliceRes = await callMcpTool(agyUrl, "inspect_space", {
      projectId,
      mode: "slice",
      axis: "y",
      coords: [1, 2],
    });
    assert.equal(sliceRes.isError, false);
    assert.equal((sliceRes.json.slices as unknown[]).length, 2);

    const elevRes = await callMcpTool(agyUrl, "inspect_space", {
      projectId,
      mode: "elevation",
      facing: "south",
      includeDepthMap: true,
    });
    assert.equal(elevRes.isError, false);
    assert.ok(typeof (elevRes.json.elevation as { blocksAscii?: string }).blocksAscii === "string");

    // Floating-point free-camera coordinates in render_view (narrow hallways)
    const floatCamRes = await callMcpTool(agyUrl, "render_view", {
      projectId,
      layout: "grid",
      views: [{ eye: { x: 2.5, y: 2.62, z: 2.5 }, lookAt: { x: 5.5, y: 2.25, z: 5.5 }, fovDeg: 65 }],
    });
    assert.equal(floatCamRes.isError, false, `render_view should accept float eye/lookAt: ${floatCamRes.rawText}`);

    // 5. Propose plan (non-blocking chat_or_ui default)
    let rev = (created.json.syncHeader as { currentRevision: number }).currentRevision;
    const planRes = await callMcpTool(agyUrl, "propose_plan", {
      projectId,
      expectedRevision: rev,
      opId: "op_plan_1",
      summary: "Upgrade walls to stone bricks and add spruce trim",
      preserveLineage: true,
      recycledAnchors: ["minecraft:oak_planks"],
      contrastTrimBlocks: ["minecraft:stone_bricks", "minecraft:spruce_planks"],
      plannedGroups: [
        { groupId: "walls/reclad", description: "Upgrade lower wall courses" },
        { groupId: "trim/accent", description: "Add top corner accents" },
      ],
    });
    assert.equal(planRes.isError, false, planRes.rawText);
    rev = (planRes.json.syncHeader as { currentRevision: number }).currentRevision;
    assert.equal(rev, 2);

    // Verify opId idempotency ring replays exact result without bumping revision or throwing OCC!
    const planReplay = await callMcpTool(agyUrl, "propose_plan", {
      projectId,
      expectedRevision: 1, // stale rev, but matching opId!
      opId: "op_plan_1",
      summary: "Upgrade walls to stone bricks and add spruce trim",
      preserveLineage: true,
      recycledAnchors: ["minecraft:oak_planks"],
      contrastTrimBlocks: ["minecraft:stone_bricks"],
      plannedGroups: [{ groupId: "walls/reclad", description: "Upgrade lower wall courses" }],
    });
    assert.equal(planReplay.isError, false);
    assert.equal(planReplay.json.replayedFromOpId, true);

    // 6. Static Linter rejects broken script before spawning worker
    const badScriptPath = path.join(workDir, `renoblock_${projectId}.mjs`);
    fs.writeFileSync(
      badScriptPath,
      `export function renovate(ctx) { if (ctx.rng() < 0.5) ctx.set(0, 0, 0, "minecraft:stone"); }\n`,
      "utf8",
    );
    const lintFail = await callMcpTool(agyUrl, "script_apply", {
      projectId,
      expectedRevision: rev,
      scriptPath: badScriptPath,
    });
    assert.equal(lintFail.isError, false);
    assert.equal(lintFail.json.ok, false);
    assert.equal((lintFail.json.lint as { ok: boolean }).ok, false);

    // 7. Apply clean multi-group script via workspace scriptPath
    const goodScript = `export function renovate(ctx) {
  const { x: sx, y: sy, z: sz } = ctx.base.size;
  ctx.inGroup("walls/reclad", () => {
    for (let y = 0; y < sy; y++) {
      for (let z = 0; z < sz; z++) {
        for (let x = 0; x < sx; x++) {
          const b = ctx.baseAt(x, y, z);
          if (b && b.blockId === "minecraft:cobblestone") {
            ctx.swap(x, y, z, "minecraft:stone_bricks");
          }
        }
      }
    }
  });
  ctx.inGroup("trim/accent", () => {
    for (let y = 0; y < sy; y++) {
      for (let z = 0; z < sz; z++) {
        for (let x = 0; x < sx; x++) {
          const b = ctx.baseAt(x, y, z);
          if (b && b.blockId === "minecraft:oak_planks") {
            ctx.swap(x, y, z, "minecraft:spruce_planks");
          }
        }
      }
    }
  });
}
`;
    fs.writeFileSync(badScriptPath, goodScript, "utf8");
    const applied = await callMcpTool(agyUrl, "script_apply", {
      projectId,
      expectedRevision: rev,
      opId: "op_apply_1",
      scriptPath: badScriptPath,
      summary: "Reclad cobble & oak planks",
    });
    assert.equal(applied.isError, false, applied.rawText);
    assert.equal(applied.json.ok, true, applied.rawText);
    rev = (applied.json.syncHeader as { currentRevision: number }).currentRevision;
    assert.equal(rev, 3);

    // Confirm ZERO redundant result.litematic stored per iteration (D-20)
    const iterDir = path.join(homeDir, "projects", projectId, "iterations", "iter_0001");
    assert.ok(fs.existsSync(path.join(iterDir, "script.mjs")));
    assert.ok(fs.existsSync(path.join(iterDir, "audit_full.json")));
    assert.equal(fs.existsSync(path.join(iterDir, "result.litematic")), false);

    // 8. Trial-revert & group toggle
    const trialRes = await callMcpTool(agyUrl, "manage_groups", {
      projectId,
      action: "trial_revert",
      groupId: "trim/accent",
    });
    assert.equal(trialRes.isError, false, trialRes.rawText);
    assert.equal(trialRes.json.removedGroupId, "trim/accent");

    const toggleRes = await callMcpTool(agyUrl, "manage_groups", {
      projectId,
      action: "toggle",
      groupId: "trim/accent",
      enabled: false,
      expectedRevision: rev,
    });
    assert.equal(toggleRes.isError, false, toggleRes.rawText);
    assert.deepEqual(toggleRes.json.disabledGroupIds, ["trim/accent"]);
    rev = (toggleRes.json.syncHeader as { currentRevision: number }).currentRevision;

    // 9. Export delivery (.litematic + bom.json + bom.md)
    const expRes = await callMcpTool(agyUrl, "export_delivery", { projectId, expectedRevision: rev });
    assert.equal(expRes.isError, false, expRes.rawText);
    const litematicPath = String(expRes.json.litematicPath);
    assert.ok(fs.existsSync(litematicPath));
    assert.ok(fs.existsSync(String(expRes.json.bomJsonPath)));
    assert.ok(fs.existsSync(String(expRes.json.bomMarkdownPath)));
    const reParsed = await readLitematic(new Uint8Array(fs.readFileSync(litematicPath)));
    assert.ok(reParsed.size.x > 0 && reParsed.size.y > 0 && reParsed.size.z > 0);

    // 10. Restart daemon on same homeDir and verify zero-redundancy rehydration!
    await daemon.stop();
    const daemon2 = new RenoblockDaemonServer({
      homeDir,
      port: 0,
      disableBrowserRender: true,
    });
    try {
      await daemon2.start();
      const agyUrl2 = `${daemon2.baseUrl}/mcp?client=agy`;
      const groupsAfterRestart = await callMcpTool(agyUrl2, "manage_groups", {
        projectId,
        action: "list",
      });
      assert.equal(groupsAfterRestart.isError, false, groupsAfterRestart.rawText);
      assert.equal(groupsAfterRestart.json.activeIteration, 1);
      assert.deepEqual(groupsAfterRestart.json.disabledGroupIds, ["trim/accent"]);
      const histRes = await callMcpTool(agyUrl2, "script_history", {
        projectId,
        action: "rollback",
        iteration: 0,
        expectedRevision: rev,
      });
      assert.equal(histRes.isError, false);
      assert.equal(histRes.json.rolledBackToIteration, null);
    } finally {
      await daemon2.stop();
    }
  } finally {
    await daemon.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("Step 5a Slice 2: Zero-Hook 3-layer sync, CONFLICT_REVISION_STALE, locked zones, banned blocks & security guards", async () => {
  const homeDir = makeTmpDir("rb-daemon-sec-");
  const daemon = new RenoblockDaemonServer({
    homeDir,
    port: 0,
    disableBrowserRender: true,
  });

  try {
    const info = await daemon.start();
    const port = info.port;

    // 1. Security: DNS rebinding Host & cross-site Origin rejected with 403
    const badHost = await rawHttpRequest({
      port,
      method: "GET",
      path: "/health",
      headers: { Host: "evil.example.com" },
    });
    assert.equal(badHost.statusCode, 403);

    const badOrigin = await rawHttpRequest({
      port,
      method: "GET",
      path: "/health",
      headers: { Host: `127.0.0.1:${port}`, Origin: "https://evil.example.com" },
    });
    assert.equal(badOrigin.statusCode, 403);

    // 2. Security: State-mutating /api/* requires invisible in-memory CSRF token
    const noCsrf = await rawHttpRequest({
      port,
      method: "POST",
      path: "/api/projects",
      headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json" },
      body: JSON.stringify({ schematicPath: SYNTHETIC_FIXTURE }),
    });
    assert.equal(noCsrf.statusCode, 403);

    // Fetch CSRF token from same-origin /api/bootstrap
    const bootRes = await fetch(`${daemon.baseUrl}/api/bootstrap`);
    assert.equal(bootRes.status, 200);
    const boot = (await bootRes.json()) as { csrfToken: string };
    assert.ok(boot.csrfToken.length >= 32);

    // Create project from WebUI REST
    const createRes = await fetch(`${daemon.baseUrl}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Renoblock-Csrf": boot.csrfToken },
      body: JSON.stringify({ schematicPath: SYNTHETIC_FIXTURE, displayName: "安全锁测试房" }),
    });
    assert.equal(createRes.status, 201);
    const createdJson = (await createRes.json()) as { project: { record: { projectId: string; revision: number } } };
    const projectId = createdJson.project.record.projectId;
    const revBeforeWebUiEdit = createdJson.project.record.revision;

    // WebUI user paints a locked zone + bans minecraft:diorite + enables strict WebUI approval
    const patchRes = await fetch(`${daemon.baseUrl}/api/projects/${projectId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Renoblock-Csrf": boot.csrfToken },
      body: JSON.stringify({
        expectedRevision: revBeforeWebUiEdit,
        zoneRules: [
          {
            id: "z_keep_corner",
            label: "Protected Corner",
            bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 2, y: 3, z: 2 } },
            intensity: "locked",
          },
        ],
        survivalFilter: {
          enabled: true,
          preset: "early",
          bannedBlockIds: ["minecraft:diorite"],
        },
        requireWebUiApproval: true,
      }),
    });
    assert.equal(patchRes.status, 200);

    // 3. Stale AI host calls script_apply with old expectedRevision -> CONFLICT_REVISION_STALE + changesSinceRevision!
    const agyUrl = `${daemon.baseUrl}/mcp?client=agy`;
    const staleCall = await callMcpTool(agyUrl, "script_apply", {
      projectId,
      expectedRevision: revBeforeWebUiEdit,
      scriptSource: `export function renovate(ctx) {}`,
    });
    assert.equal(staleCall.isError, true);
    assert.equal(staleCall.json.error, "CONFLICT_REVISION_STALE");
    assert.equal(staleCall.json.expectedRevision, 1);
    assert.equal(staleCall.json.currentRevision, 2);
    const changes = staleCall.json.changesSinceRevision as Array<{ actor: string; summary: string }>;
    assert.equal(changes.length, 1);
    assert.equal(changes[0]!.actor, "webui");
    assert.ok(changes[0]!.summary.includes("zones=1 (1 locked)"));

    // 4. Stateless syncHeader is identical across two independent hosts (no server cursor mutation!)
    const h1 = await callMcpTool(`${daemon.baseUrl}/mcp?client=agy`, "projects", {
      action: "overview",
      projectId,
      skipRender: true,
    });
    const h2 = await callMcpTool(`${daemon.baseUrl}/mcp?client=claude-code`, "projects", {
      action: "overview",
      projectId,
      skipRender: true,
    });
    assert.deepEqual(
      (h1.json.syncHeader as { recentUserChanges: unknown }).recentUserChanges,
      (h2.json.syncHeader as { recentUserChanges: unknown }).recentUserChanges,
    );
    assert.equal(
      ((h1.json.syncHeader as { recentUserChanges: unknown[] }).recentUserChanges).length,
      2,
      "Both WebUI create (rev 1) and WebUI patch (rev 2) should appear in stateless recentUserChanges",
    );

    // 5. Strict WebUI approval blocks script_apply until WebUI approves plan
    const blockedByApproval = await callMcpTool(agyUrl, "script_apply", {
      projectId,
      expectedRevision: 2,
      scriptSource: `export function renovate(ctx) {}`,
    });
    assert.equal(blockedByApproval.json.ok, false);
    assert.ok(String(blockedByApproval.json.workerError).includes("requireWebUiApproval"));

    const planRes = await callMcpTool(agyUrl, "propose_plan", {
      projectId,
      expectedRevision: 2,
      summary: "Test strict plan",
      preserveLineage: true,
      recycledAnchors: [],
      contrastTrimBlocks: [],
      plannedGroups: [{ groupId: "test/g", description: "test" }],
    });
    const planId = (planRes.json.plan as { planId: string }).planId;
    assert.equal((planRes.json.plan as { approvalMode: string }).approvalMode, "strict_webui");

    // WebUI approves plan
    const decideRes = await fetch(`${daemon.baseUrl}/api/projects/${projectId}/plans/${planId}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Renoblock-Csrf": boot.csrfToken },
      body: JSON.stringify({ decision: "approved", feedback: "Looks good!" }),
    });
    assert.equal(decideRes.status, 200);
    const decidedJson = (await decideRes.json()) as { syncHeader: { currentRevision: number } };
    const revAfterApprove = decidedJson.syncHeader.currentRevision;

    // 6. Verify locked zone blocks edits inside (0..2, 0..3, 0..2) AND banned block fails audit!
    const bannedScript = `export function renovate(ctx) {
  ctx.inGroup("test/g", () => {
    // Attempt to write inside locked zone (must be blocked by permissionMask!)
    ctx.set(1, 1, 1, "minecraft:stone_bricks");
    // Find first editable green voxel outside locked zone and place user-banned minecraft:diorite
    const { x: sx, y: sy, z: sz } = ctx.base.size;
    let placed = false;
    for (let y = 0; y < sy && !placed; y++) {
      for (let z = 0; z < sz && !placed; z++) {
        for (let x = 3; x < sx && !placed; x++) {
          if (ctx.isGreen(x, y, z) && ctx.baseAt(x, y, z)) {
            placed = ctx.set(x, y, z, "minecraft:diorite");
          }
        }
      }
    }
  });
}
`;
    const appliedBanned = await callMcpTool(agyUrl, "script_apply", {
      projectId,
      expectedRevision: revAfterApprove,
      scriptSource: bannedScript,
    });
    assert.equal(appliedBanned.json.ok, false, "P0-02: blocked lock op + failing audit must set script_apply ok=false");
    const audit = appliedBanned.json.auditSummary as {
      passed: boolean;
      newRegressions: Array<{ ruleId: string }>;
    };
    assert.equal(audit.passed, false);
    assert.ok(audit.newRegressions.some((r) => r.ruleId === "USER_BANNED_BLOCK"));
    const iter = appliedBanned.json.iteration as { blockedOpsCount: number };
    assert.ok(iter.blockedOpsCount >= 1, "Locked zone edit at (1,1,1) should be blocked");

    // 7. Hard timeout kills infinite loop cleanly
    const timeoutRes = await daemon.store.applyScript({
      projectId: projectId as `proj_${string}`,
      expectedRevision: (appliedBanned.json.syncHeader as { currentRevision: number }).currentRevision,
      actor: "test",
      scriptSource: `export function renovate(ctx) { let k = 0; for (let i = 0; i < 1e12; i++) { k += i; } }`,
      timeoutMs: 1200,
    });
    assert.equal(timeoutRes.ok, false);
    assert.ok(String(timeoutRes.workerError).includes("hard timeout"));

    // 7b. Verify live SSE /api/events stream delivers connected + client.seen events
    const sseEvents: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const sseReq = http.get(`http://127.0.0.1:${port}/api/events`, (sseRes) => {
        sseRes.setEncoding("utf8");
        sseRes.on("data", (chunk: string) => {
          sseEvents.push(chunk);
          const joined = sseEvents.join("");
          if (joined.includes("event: connected") && joined.includes("event: client.seen")) {
            sseReq.destroy();
            resolve();
          }
        });
        // Trigger a client.seen event right after SSE subscribes
        void callMcpTool(`${daemon.baseUrl}/mcp?client=codex`, "projects", { action: "list" }).catch(reject);
      });
      sseReq.on("error", (e) => {
        if (sseEvents.join("").includes("event: client.seen")) resolve();
        else reject(e);
      });
      setTimeout(() => {
        sseReq.destroy();
        reject(new Error(`SSE timed out; received: ${sseEvents.join("")}`));
      }, 4000).unref();
    });
    assert.ok(sseEvents.join("").includes("codex"));

    // 8. WebUI DELETE removes project cleanly
    const delRes = await fetch(`${daemon.baseUrl}/api/projects/${projectId}`, {
      method: "DELETE",
      headers: { "X-Renoblock-Csrf": boot.csrfToken },
    });
    assert.equal(delRes.status, 200);
    assert.equal(daemon.store.listProjects().length, 0);
  } finally {
    await daemon.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("Step 5a Slice 2: 6-host setup UTF-8 no-BOM merge, .bak backup & skill copy in isolated temp root", async () => {
  const fakeHome = makeTmpDir("rb-setup-root-");
  try {
    // Seed pre-existing UTF-8 BOM JSON for AGY and pre-existing TOML for Codex
    const agyPlan = getHostSetupPlan("agy", { configRoot: fakeHome });
    fs.mkdirSync(path.dirname(agyPlan.configPath), { recursive: true });
    fs.writeFileSync(
      agyPlan.configPath,
      `\uFEFF${JSON.stringify({ mcpServers: { existing: { url: "http://127.0.0.1:9999/mcp" } } }, null, 2)}`,
      "utf8",
    );

    const codexPlan = getHostSetupPlan("codex", { configRoot: fakeHome });
    fs.mkdirSync(path.dirname(codexPlan.configPath), { recursive: true });
    fs.writeFileSync(codexPlan.configPath, `model = "gpt-5"\n`, "utf8");

    for (const host of SUPPORTED_HOSTS) {
      const res = await applyHostSetup(host, { configRoot: fakeHome });
      assert.ok(fs.existsSync(res.configPath));
      const rawBytes = fs.readFileSync(res.configPath);
      // Must NEVER have UTF-8 BOM (EF BB BF)
      assert.notEqual(rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf, true);
      const text = rawBytes.toString("utf8");
      if (host === "opencode") assert.ok(text.includes("client=opencode&images=path"));
      if (host === "dsh") assert.ok(text.includes("client=dsh&layout=grid"));
      assert.ok(res.copiedSkillFiles.length >= 5, `${host} should copy SKILL.md + 4 craft guides`);
    }

    // Verify AGY preserved existing server AND created .bak backup
    assert.ok(fs.existsSync(`${agyPlan.configPath}.bak`));
    const agyMerged = JSON.parse(fs.readFileSync(agyPlan.configPath, "utf8")) as {
      mcpServers: Record<string, { url: string }>;
    };
    assert.equal(agyMerged.mcpServers.existing?.url, "http://127.0.0.1:9999/mcp");
    assert.equal(agyMerged.mcpServers.renoblock?.url, "http://127.0.0.1:19417/mcp?client=agy");

    // Verify Codex preserved existing model key AND created .bak backup
    assert.ok(fs.existsSync(`${codexPlan.configPath}.bak`));
    const codexText = fs.readFileSync(codexPlan.configPath, "utf8");
    assert.ok(codexText.includes('model = "gpt-5"'));
    assert.ok(codexText.includes("[mcp_servers.renoblock]"));
    assert.ok(codexText.includes("http://127.0.0.1:19417/mcp?client=codex"));
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
