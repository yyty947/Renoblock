import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  makeBlockState,
  voxelIndex,
  VoxelPresence,
  type CanonicalVoxelIR,
  type DesensitizedBlockEntityMeta,
  type DesensitizedEntityMeta,
  type GroupedPatchArtifact,
  type PatchMaterializationImpact,
  type Size3,
  type TopologySkeletonJSON,
  type VerifyAndDeliveryReport,
} from "@renoblock/contracts";
import { readLitematic, writeLitematic } from "@renoblock/io";
import { compareSchematicsReadOnly, ProjectStore, RenoblockDaemonServer } from "../index.js";
import { classifyRejectedOpReason, mergeImpactIntoAuditReport } from "../project-store.js";

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_DIST_PATH = path.resolve(THIS_DIR, "..", "cli.js");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeIrBuilder(size: Size3, origin = { x: 0, y: 0, z: 0 }) {
  const vol = size.x * size.y * size.z;
  const palette = [makeBlockState("minecraft:air")];
  const pMap = new Map<string, number>([["minecraft:air", 0]]);
  const presence = new Uint8Array(vol).fill(VoxelPresence.AIR);
  const paletteIndices = new Uint16Array(vol);

  const set = (x: number, y: number, z: number, id: string, props: Record<string, string> = {}) => {
    const fullId = id.includes(":") ? id : `minecraft:${id}`;
    const spec = makeBlockState(fullId, props);
    let pIdx = pMap.get(spec.stateStr);
    if (pIdx === undefined) {
      pIdx = palette.length;
      palette.push(spec);
      pMap.set(spec.stateStr, pIdx);
    }
    const i = voxelIndex(x, y, z, size);
    presence[i] = fullId === "minecraft:air" ? VoxelPresence.AIR : VoxelPresence.BLOCK;
    paletteIndices[i] = pIdx;
  };

  const blockEntities: Array<{
    pos: { x: number; y: number; z: number };
    meta: DesensitizedBlockEntityMeta;
    rawNbt: unknown;
  }> = [];
  const entities: Array<{ meta: DesensitizedEntityMeta; rawNbt: unknown }> = [];
  const pendingBlockTicks: unknown[] = [];
  const pendingFluidTicks: unknown[] = [];

  const ir: CanonicalVoxelIR = {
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
      regionName: "Wave25Test",
      originalPosition: origin,
      originalSignedSize: size,
      negativeShift: { x: 0, y: 0, z: 0 },
      metadata: {
        Name: "SENTINEL_META_NAME_DO_NOT_LEAK",
        Description: "SENTINEL_META_DESC_DO_NOT_LEAK",
      },
    },
    sidecar: {
      blockEntities,
      entities,
      pendingBlockTicks,
      pendingFluidTicks,
    },
  };

  return { ir, set, blockEntities, entities, pendingBlockTicks, pendingFluidTicks };
}

function encodeSolidRgbaPng(width: number, height: number, r: number, g: number, b: number, a = 255): Uint8Array {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Uint8Array): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const makeChunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
    return out;
  };
  const ihdr = new Uint8Array(13);
  const ihdrDv = new DataView(ihdr.buffer);
  ihdrDv.setUint32(0, width, false);
  ihdrDv.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rawScanlines = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + width * 4);
    rawScanlines[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      const pxOff = rowOff + 1 + x * 4;
      rawScanlines[pxOff] = r;
      rawScanlines[pxOff + 1] = g;
      rawScanlines[pxOff + 2] = b;
      rawScanlines[pxOff + 3] = a;
    }
  }
  const compressed = zlib.deflateSync(rawScanlines);
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = makeChunk("IHDR", ihdr);
  const c2 = makeChunk("IDAT", new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength));
  const c3 = makeChunk("IEND", new Uint8Array(0));
  const png = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  let off = 0;
  for (const part of [sig, c1, c2, c3]) {
    png.set(part, off);
    off += part.length;
  }
  return png;
}

async function callMcpTool(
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

test("Wave 2.5 · Guardrail: exact 9 MCP tools (<10) with compare_candidate and includeText wired on inspect_space", async () => {
  const tmpHome = makeTempDir("rb-w25-tools-");
  const daemon = new RenoblockDaemonServer({ homeDir: tmpHome, port: 0, writeDaemonInfo: false, disableBrowserRender: true });
  try {
    const info = await daemon.start();
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${info.port}/mcp?client=agy`));
    const client = new Client({ name: "w25-tools", version: "0.0.1" });
    await client.connect(transport);
    const listed = await client.listTools();
    await client.close();

    assert.equal(listed.tools.length, 9, `MCP tool count MUST remain strictly 9 (<10), got ${listed.tools.length}`);
    const inspectTool = listed.tools.find((t) => t.name === "inspect_space");
    assert.ok(inspectTool);
    const props = (inspectTool.inputSchema as { properties?: Record<string, { enum?: string[] }> }).properties ?? {};
    assert.ok(props.mode?.enum?.includes("compare_candidate"), "inspect_space must expose compare_candidate mode");
    assert.ok("includeText" in props, "inspect_space must expose includeText option");
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Wave 2.5 · P0-02: pre-skipped locked + invalid script ops fail ok/promises/exportDelivery with real coordinates (no 0,0,0 placeholder)", async () => {
  const tmpHome = makeTempDir("rb-w25-p002-");
  const store = new ProjectStore({ homeDir: tmpHome, disableBrowserRender: true });
  try {
    // Codex P0-02 counterexample: 8x4x6 stone foundation, locked chest at (6,1,4)
    const b = makeIrBuilder({ x: 8, y: 4, z: 6 });
    for (let x = 0; x < 8; x++) {
      for (let z = 0; z < 6; z++) b.set(x, 0, z, "minecraft:stone");
    }
    b.set(6, 1, 4, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
    b.blockEntities.push({
      pos: { x: 6, y: 1, z: 4 },
      meta: { id: "minecraft:chest", pos: { x: 6, y: 1, z: 4 }, isNonEmpty: true, filledSlots: 1, hasSignText: false },
      rawNbt: { id: "minecraft:chest", x: 6, y: 1, z: 4, Items: [{ Slot: 0, id: "minecraft:diamond", count: 1 }] },
    });
    const basePath = path.join(tmpHome, "p002.litematic");
    fs.writeFileSync(basePath, await writeLitematic(b.ir));

    const created = await store.createProject({ schematicPath: basePath, actor: "webui", renderOverview: false });
    const pid = created.state.record.projectId;
    const rev = created.state.record.revision;

    const applied = await store.applyScript({
      projectId: pid,
      expectedRevision: rev,
      actor: "mcp:agy",
      skipRender: true,
      scriptSource: `export function renovate(ctx) {
  ctx.inGroup("grp/mixed", () => {
    ctx.set(1, 1, 1, "minecraft:stone");
    ctx.safeSet(6, 1, 4, "minecraft:stone_bricks");
    ctx.set(2, 1, 1, "minecraft:fabricated_fake_block");
  });
}`,
    });

    assert.equal(applied.ok, false, "P0-02: pre-skipped/invalid script MUST return ok=false");
    assert.equal(applied.impact?.allRequestedPromisesMet, false);
    assert.equal(applied.auditSummary?.passed, false);
    assert.ok((applied.impact?.preSkippedCount ?? 0) >= 2, `Expected preSkippedCount >= 2, got ${applied.impact?.preSkippedCount}`);
    assert.ok(
      (applied.impact?.unverifiedReasons ?? []).some((r) => r.startsWith("PRE_SKIPPED_OPS:")),
      `Expected PRE_SKIPPED_OPS in unverifiedReasons: ${JSON.stringify(applied.impact?.unverifiedReasons)}`,
    );

    const rejectedSample = applied.impact?.rejectedOpsSample ?? [];
    assert.ok(
      rejectedSample.some((r) => r.pos.x === 6 && r.pos.y === 1 && r.pos.z === 4),
      `Expected real chest coord (6,1,4) in rejectedOpsSample, got ${JSON.stringify(rejectedSample)}`,
    );
    assert.ok(
      rejectedSample.some((r) => r.pos.x === 2 && r.pos.y === 1 && r.pos.z === 1),
      `Expected real invalid-block coord (2,1,1) in rejectedOpsSample, got ${JSON.stringify(rejectedSample)}`,
    );
    const regs = applied.auditSummary?.newRegressions ?? [];
    assert.equal(
      regs.some((r) => r.pos.x === 0 && r.pos.y === 0 && r.pos.z === 0),
      false,
      `Must NOT emit placeholder (0,0,0) when real coords exist: ${JSON.stringify(regs)}`,
    );
    assert.ok(regs.some((r) => r.pos.x === 6 && r.pos.y === 1 && r.pos.z === 4));
    assert.ok(regs.some((r) => r.pos.x === 2 && r.pos.y === 1 && r.pos.z === 1));

    // Wave 4A failed-apply isolation: failed script MUST NOT move activeIteration away from base (null)
    assert.equal(store.getPersistedProject(pid).activeIteration, null);
    // Explicitly check out the recorded diagnostic iteration to verify hot + cold exportDelivery still block it!
    const checkedOut = await store.getScriptHistory({
      projectId: pid,
      action: "rollback",
      iteration: applied.iteration!.iteration,
      expectedRevision: applied.syncHeader.currentRevision,
      actor: "webui",
    });
    const revCheckedOut = (checkedOut.syncHeader as { currentRevision: number }).currentRevision;

    // exportDelivery MUST refuse (never verified_delivery!)
    await assert.rejects(
      async () =>
        await store.exportDelivery({
          projectId: pid,
          expectedRevision: revCheckedOut,
        }),
      /EXPORT_BLOCKED_AUDIT_FAILED/,
    );

    // Cold restart must ALSO preserve failure and block export!
    const coldStore = new ProjectStore({ homeDir: tmpHome, disableBrowserRender: true });
    try {
      await assert.rejects(
        async () =>
          await coldStore.exportDelivery({
            projectId: pid,
            expectedRevision: revCheckedOut,
          }),
        /EXPORT_BLOCKED_AUDIT_FAILED/,
      );
    } finally {
      await coldStore.close();
    }
  } finally {
    await store.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Wave 2.5 · P0-03: CustomName-only BE diff, entity/pending-tick diff, and fence connection state rewrite MUST fail passed", async () => {
  const tmpHome = makeTempDir("rb-w25-p003-");
  const store = new ProjectStore({ homeDir: tmpHome, disableBrowserRender: true });
  try {
    // 1. CustomName-only BE diff (0 block changes!) -> SIDECAR_DIFF_UNSUPPORTED:blockEntities:1, passed === false
    const baseB = makeIrBuilder({ x: 7, y: 4, z: 7 });
    const candBe = makeIrBuilder({ x: 7, y: 4, z: 7 });
    for (let x = 0; x < 7; x++) {
      for (let z = 0; z < 7; z++) {
        baseB.set(x, 0, z, "minecraft:stone");
        candBe.set(x, 0, z, "minecraft:stone");
      }
    }
    baseB.set(4, 1, 2, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
    candBe.set(4, 1, 2, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
    baseB.blockEntities.push({
      pos: { x: 4, y: 1, z: 2 },
      meta: { id: "minecraft:chest", pos: { x: 4, y: 1, z: 2 }, isNonEmpty: false, hasSignText: false },
      rawNbt: { id: "minecraft:chest", x: 4, y: 1, z: 2, CustomName: '"OriginalChest"' },
    });
    candBe.blockEntities.push({
      pos: { x: 4, y: 1, z: 2 },
      meta: { id: "minecraft:chest", pos: { x: 4, y: 1, z: 2 }, isNonEmpty: false, hasSignText: false },
      rawNbt: { id: "minecraft:chest", x: 4, y: 1, z: 2, CustomName: '"AlteredChestName"' },
    });
    baseB.entities.push({
      meta: { id: "minecraft:armor_stand", pos: { x: 5, y: 1, z: 5 }, anchor: { kind: "double_pos", pos: { x: 5, y: 1, z: 5 } } },
      rawNbt: { id: "minecraft:armor_stand", Pos: [5.5, 1.0, 5.5] },
    });
    candBe.entities.push({
      meta: { id: "minecraft:armor_stand", pos: { x: 5, y: 1, z: 5 }, anchor: { kind: "double_pos", pos: { x: 5, y: 1, z: 5 } } },
      rawNbt: { id: "minecraft:armor_stand", Pos: [5.5, 1.0, 5.5] },
    });

    const basePath = path.join(tmpHome, "p003_base.litematic");
    const candBePath = path.join(tmpHome, "p003_cand_be.litematic");
    fs.writeFileSync(basePath, await writeLitematic(baseB.ir));
    fs.writeFileSync(candBePath, await writeLitematic(candBe.ir));

    const cmpBe = await compareSchematicsReadOnly(basePath, candBePath);
    assert.equal(cmpBe.passed, false, "CustomName-only BE diff MUST NOT silently pass");
    assert.equal(cmpBe.impact.allRequestedPromisesMet, false);
    assert.ok(
      cmpBe.impact.unverifiedReasons.includes("SIDECAR_DIFF_UNSUPPORTED:blockEntities:1"),
      `Expected SIDECAR_DIFF_UNSUPPORTED:blockEntities:1, got ${JSON.stringify(cmpBe.impact.unverifiedReasons)}`,
    );

    // 2. Dropped entity -> SIDECAR_DIFF_UNSUPPORTED:entities:1, passed === false
    const candDropEnt = makeIrBuilder({ x: 7, y: 4, z: 7 });
    for (let x = 0; x < 7; x++) {
      for (let z = 0; z < 7; z++) candDropEnt.set(x, 0, z, "minecraft:stone");
    }
    candDropEnt.set(4, 1, 2, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
    candDropEnt.blockEntities.push(baseB.blockEntities[0]!);
    const candEntPath = path.join(tmpHome, "p003_cand_drop_ent.litematic");
    fs.writeFileSync(candEntPath, await writeLitematic(candDropEnt.ir));

    const cmpEnt = await compareSchematicsReadOnly(basePath, candEntPath);
    assert.equal(cmpEnt.passed, false);
    assert.ok(cmpEnt.impact.unverifiedReasons.includes("SIDECAR_DIFF_UNSUPPORTED:entities:1"));

    // 2b. Pending block tick diff -> SIDECAR_DIFF_UNSUPPORTED:pendingBlockTicks:1, passed === false
    const candTick = makeIrBuilder({ x: 7, y: 4, z: 7 });
    for (let x = 0; x < 7; x++) {
      for (let z = 0; z < 7; z++) candTick.set(x, 0, z, "minecraft:stone");
    }
    candTick.set(4, 1, 2, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
    candTick.blockEntities.push(baseB.blockEntities[0]!);
    candTick.entities.push(baseB.entities[0]!);
    candTick.pendingBlockTicks.push({
      Block: "minecraft:repeater",
      Priority: 0,
      SubTick: 1n,
      Time: 4,
      x: 1,
      y: 1,
      z: 1,
    });
    const candTickPath = path.join(tmpHome, "p003_cand_tick.litematic");
    fs.writeFileSync(candTickPath, await writeLitematic(candTick.ir));

    const cmpTick = await compareSchematicsReadOnly(basePath, candTickPath);
    assert.equal(cmpTick.passed, false, "PendingBlockTicks diff MUST NOT silently pass");
    assert.ok(
      cmpTick.impact.unverifiedReasons.includes("SIDECAR_DIFF_UNSUPPORTED:pendingBlockTicks:1"),
      `Expected SIDECAR_DIFF_UNSUPPORTED:pendingBlockTicks:1, got ${JSON.stringify(cmpTick.impact.unverifiedReasons)}`,
    );

    // 3. Fence connection rewrite: (3,1,2) requests oak_fence[east=false] next to stone at (4,1,2) -> settlement sets east=true
    const fenceBase = makeIrBuilder({ x: 7, y: 4, z: 7 });
    const fenceCand = makeIrBuilder({ x: 7, y: 4, z: 7 });
    for (let x = 0; x < 7; x++) {
      for (let z = 0; z < 7; z++) {
        fenceBase.set(x, 0, z, "minecraft:stone");
        fenceCand.set(x, 0, z, "minecraft:stone");
      }
    }
    fenceBase.set(4, 1, 2, "minecraft:stone");
    fenceCand.set(4, 1, 2, "minecraft:stone");
    fenceCand.set(3, 1, 2, "minecraft:oak_fence", {
      north: "false",
      south: "false",
      east: "false",
      west: "false",
      waterlogged: "false",
    });
    const fenceBasePath = path.join(tmpHome, "p003_fence_base.litematic");
    const fenceCandPath = path.join(tmpHome, "p003_fence_cand.litematic");
    fs.writeFileSync(fenceBasePath, await writeLitematic(fenceBase.ir));
    fs.writeFileSync(fenceCandPath, await writeLitematic(fenceCand.ir));

    const cmpFence = await compareSchematicsReadOnly(fenceBasePath, fenceCandPath);
    assert.equal(cmpFence.impact.modifiedCandidateStateCount, 1);
    assert.equal(cmpFence.passed, false, "Fence connection rewrite (modifiedCandidateStateCount=1) MUST fail passed");
    assert.equal(cmpFence.impact.allRequestedPromisesMet, false);
    assert.ok(
      cmpFence.impact.unverifiedReasons.includes("MODIFIED_CANDIDATE_STATES:1"),
      `Expected MODIFIED_CANDIDATE_STATES:1, got ${JSON.stringify(cmpFence.impact.unverifiedReasons)}`,
    );
    assert.ok(
      (cmpFence.impact.modifiedCandidateSamples ?? []).some((s) => s.pos.x === 3 && s.pos.y === 1 && s.pos.z === 2),
      "Expected real coord (3,1,2) in modifiedCandidateSamples",
    );

    // Also verify via store.applyScript({ candidateLitematicPath }) -> rejected cleanly with ok=false!
    const created = await store.createProject({ schematicPath: fenceBasePath, actor: "webui", renderOverview: false });
    const appliedCand = await store.applyScript({
      projectId: created.state.record.projectId,
      expectedRevision: created.state.record.revision,
      actor: "mcp:agy",
      candidateLitematicPath: fenceCandPath,
      skipRender: true,
    });
    assert.equal(appliedCand.ok, false);
    assert.equal(appliedCand.auditSummary?.passed, false);
    assert.ok(appliedCand.impact?.unverifiedReasons.includes("MODIFIED_CANDIDATE_STATES:1"));
  } finally {
    await store.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Wave 2.5 · P0-05: hide A -> export B -> re-enable A must NEVER ship B claiming [A,B] + export read-back check", async () => {
  const tmpHome = makeTempDir("rb-w25-p005-");
  const store = new ProjectStore({ homeDir: tmpHome, disableBrowserRender: true });
  try {
    const b = makeIrBuilder({ x: 8, y: 5, z: 8 });
    for (let x = 0; x < 8; x++) {
      for (let z = 0; z < 8; z++) b.set(x, 0, z, "minecraft:stone");
    }
    const basePath = path.join(tmpHome, "p005.litematic");
    fs.writeFileSync(basePath, await writeLitematic(b.ir));

    const created = await store.createProject({ schematicPath: basePath, actor: "webui", renderOverview: false });
    const pid = created.state.record.projectId;
    let rev = created.state.record.revision;

    // Group A places stone_bricks at (2,1,2); Group B places oak_planks at (5,1,2)
    const applied = await store.applyScript({
      projectId: pid,
      expectedRevision: rev,
      actor: "mcp:agy",
      skipRender: true,
      scriptSource: `export function renovate(ctx) {
  ctx.inGroup("grp/a", () => { ctx.set(2, 1, 2, "minecraft:stone_bricks"); });
  ctx.inGroup("grp/b", () => { ctx.set(5, 1, 2, "minecraft:oak_planks"); });
}`,
    });
    assert.equal(applied.ok, true);
    rev = applied.syncHeader.currentRevision;

    // Player adds hard lock covering Group A at (2,1,2)
    const locked = await store.configureProject({
      projectId: pid,
      expectedRevision: rev,
      actor: "webui",
      patch: {
        zoneRules: [
          {
            id: "lock_a",
            label: "Lock A",
            intensity: "locked",
            bounds: { min: { x: 2, y: 1, z: 2 }, max: { x: 2, y: 1, z: 2 } },
          },
        ],
      },
    });
    rev = locked.state.record.revision;

    // Export with [A,B] enabled MUST fail (A blocked by lock)
    await assert.rejects(
      async () => await store.exportDelivery({ projectId: pid, expectedRevision: rev }),
      /EXPORT_BLOCKED_AUDIT_FAILED/,
    );

    // Hide A -> export [B] succeeds cleanly (verified_delivery, read-back verified!)
    const hideA = await store.manageGroups({
      projectId: pid,
      action: "toggle",
      groupId: "grp/a",
      enabled: false,
      expectedRevision: rev,
      actor: "webui",
    });
    rev = (hideA.syncHeader as { currentRevision: number }).currentRevision;
    assert.equal(hideA.auditPassed, true);

    const expB = await store.exportDelivery({ projectId: pid, expectedRevision: rev });
    assert.equal(expB.deliveryKind, "verified_delivery");
    assert.deepEqual(expB.activeGroupIds, ["grp/b"]);
    const rtB = await readLitematic(new Uint8Array(fs.readFileSync(expB.litematicPath)));
    assert.equal(rtB.presence[voxelIndex(2, 1, 2, rtB.size)], VoxelPresence.AIR);
    assert.equal(rtB.palette[rtB.paletteIndices[voxelIndex(5, 1, 2, rtB.size)]!]?.blockId, "minecraft:oak_planks");
    // Ensure zero leftover temp verify files
    const expDirFiles = fs.readdirSync(path.dirname(expB.litematicPath));
    assert.equal(expDirFiles.some((f) => f.includes(".verify_")), false);

    // Re-enable A -> MUST re-evaluate atomically and FAIL export (NEVER reuse B's green audit claiming [A,B]!)
    const showA = await store.manageGroups({
      projectId: pid,
      action: "toggle",
      groupId: "grp/a",
      enabled: true,
      expectedRevision: rev,
      actor: "webui",
    });
    rev = (showA.syncHeader as { currentRevision: number }).currentRevision;
    assert.equal(showA.auditPassed, false, "Re-enabling locked group A MUST recompute auditPassed=false immediately");

    await assert.rejects(
      async () => await store.exportDelivery({ projectId: pid, expectedRevision: rev }),
      /EXPORT_BLOCKED_AUDIT_FAILED/,
    );
  } finally {
    await store.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Wave 2.5 · P0-06: anti-rename resurrection blocks renamed group A2 with REJECTED_DIFF_RESURRECTION_BLOCKED & preserves deferred state", async () => {
  const tmpHome = makeTempDir("rb-w25-p006-");
  const store = new ProjectStore({ homeDir: tmpHome, disableBrowserRender: true });
  try {
    const b = makeIrBuilder({ x: 8, y: 5, z: 8 });
    for (let x = 0; x < 8; x++) {
      for (let z = 0; z < 8; z++) b.set(x, 0, z, "minecraft:stone");
    }
    const basePath = path.join(tmpHome, "p006.litematic");
    fs.writeFileSync(basePath, await writeLitematic(b.ir));

    const created = await store.createProject({ schematicPath: basePath, actor: "webui", renderOverview: false });
    const pid = created.state.record.projectId;
    let rev = created.state.record.revision;

    const it1 = await store.applyScript({
      projectId: pid,
      expectedRevision: rev,
      actor: "mcp:agy",
      skipRender: true,
      scriptSource: `export function renovate(ctx) {
  ctx.inGroup("grp/a", () => { ctx.set(2, 1, 2, "minecraft:stone_bricks"); });
  ctx.inGroup("grp/b", () => { ctx.set(5, 1, 2, "minecraft:oak_planks"); });
}`,
    });
    assert.equal(it1.ok, true);
    rev = it1.syncHeader.currentRevision;

    // 1. Deferred decision stays distinctly "deferred" (NOT collapsed into "temporarily_hidden"!)
    // AI host MUST NOT be allowed to set decision="deferred" or spoof GroupDecisionRecord!
    await assert.rejects(
      async () =>
        await store.manageGroups({
          projectId: pid,
          action: "toggle",
          groupId: "grp/b",
          decision: "deferred",
          reason: "AI spoofed defer",
          expectedRevision: rev,
          actor: "mcp:agy",
        }),
      /FORBIDDEN_PLAYER_ONLY_SETTING/,
    );
    assert.equal(store.getPersistedProject(pid).groupDecisions?.length ?? 0, 0);

    const deferB = await store.manageGroups({
      projectId: pid,
      action: "toggle",
      groupId: "grp/b",
      decision: "deferred",
      reason: "Decide later",
      expectedRevision: rev,
      actor: "webui",
    });
    rev = (deferB.syncHeader as { currentRevision: number }).currentRevision;
    assert.deepEqual(deferB.deferredGroupIds, ["grp/b"]);
    assert.deepEqual(deferB.temporarilyHiddenGroupIds, []);
    const listed = await store.manageGroups({ projectId: pid, action: "list" });
    const grpB = (listed.groups as Array<{ groupId: string; state: string }>).find((g) => g.groupId === "grp/b");
    assert.equal(grpB?.state, "deferred");
    const persisted = store.getPersistedProject(pid);
    assert.ok(persisted.groupDecisions?.some((d) => d.groupId === "grp/b" && d.state === "deferred"));

    // AI host MUST NOT be allowed to un-defer, temp-hide, or overwrite player-deferred grp/b via any toggle path!
    await assert.rejects(
      async () =>
        await store.manageGroups({
          projectId: pid,
          action: "toggle",
          groupId: "grp/b",
          decision: "enabled",
          expectedRevision: rev,
          actor: "mcp:agy",
        }),
      /FORBIDDEN_PLAYER_ONLY_SETTING/,
    );
    await assert.rejects(
      async () =>
        await store.manageGroups({
          projectId: pid,
          action: "toggle",
          groupId: "grp/b",
          decision: "temporarily_hidden",
          expectedRevision: rev,
          actor: "mcp:agy",
        }),
      /FORBIDDEN_PLAYER_ONLY_SETTING/,
    );
    await assert.rejects(
      async () =>
        await store.manageGroups({
          projectId: pid,
          action: "toggle",
          enabledGroupIds: ["grp/a", "grp/b"],
          expectedRevision: rev,
          actor: "mcp:agy",
        }),
      /FORBIDDEN_PLAYER_ONLY_SETTING/,
    );
    // AI host hiding grp/a via enabledGroupIds=[] leaves player-deferred grp/b untouched & appends zero cli_explicit records!
    const aiHideAOnly = await store.manageGroups({
      projectId: pid,
      action: "toggle",
      enabledGroupIds: [],
      expectedRevision: rev,
      actor: "mcp:agy",
    });
    rev = (aiHideAOnly.syncHeader as { currentRevision: number }).currentRevision;
    assert.deepEqual(aiHideAOnly.deferredGroupIds, ["grp/b"]);
    assert.deepEqual(aiHideAOnly.temporarilyHiddenGroupIds, ["grp/a"]);
    assert.equal(
      store.getPersistedProject(pid).groupDecisions?.some((d) => d.decidedBy === "cli_explicit"),
      false,
      "AI toggle must NEVER append a spoofed cli_explicit GroupDecisionRecord",
    );
    // AI can still un-hide its own temporarily_hidden grp/a while grp/b stays deferred
    const aiShowA = await store.manageGroups({
      projectId: pid,
      action: "toggle",
      groupId: "grp/a",
      enabled: true,
      expectedRevision: rev,
      actor: "mcp:agy",
    });
    rev = (aiShowA.syncHeader as { currentRevision: number }).currentRevision;
    assert.deepEqual(aiShowA.deferredGroupIds, ["grp/b"]);
    assert.deepEqual(aiShowA.temporarilyHiddenGroupIds, []);

    // 2. Player permanently rejects grp/a -> persists rejectedDiffSignatures
    const rejA = await store.manageGroups({
      projectId: pid,
      action: "toggle",
      groupId: "grp/a",
      permanentReject: true,
      reason: "No stone_bricks here",
      expectedRevision: rev,
      actor: "webui",
    });
    rev = (rejA.syncHeader as { currentRevision: number }).currentRevision;
    const afterRej = store.getPersistedProject(pid);
    assert.equal(afterRej.rejectedDiffSignatures?.[0]?.diffSignatures["2,1,2"], "minecraft:stone_bricks");

    // 3. AI host tries semantic resurrection by renaming grp/a -> grp/a2 with same (2,1,2 -> stone_bricks) -> BLOCKED!
    const sneak = await store.applyScript({
      projectId: pid,
      expectedRevision: rev,
      actor: "mcp:agy",
      skipRender: true,
      scriptSource: `export function renovate(ctx) {
  ctx.inGroup("grp/a2", () => { ctx.set(2, 1, 2, "minecraft:stone_bricks"); });
}`,
    });
    assert.equal(sneak.ok, false, "Renamed resurrected group MUST fail applyScript ok");
    assert.equal(sneak.auditSummary?.passed, false);
    assert.ok(
      (sneak.impact?.unverifiedReasons ?? []).some((r) => r.startsWith("REJECTED_DIFF_RESURRECTION_BLOCKED")),
      `Expected REJECTED_DIFF_RESURRECTION_BLOCKED, got ${JSON.stringify(sneak.impact?.unverifiedReasons)}`,
    );
    assert.equal(store.getPersistedProject(pid).activeIteration, 1, "Failed resurrection script MUST keep activeIteration pinned at 1");
    rev = sneak.syncHeader.currentRevision;

    // Explicitly checking out the diagnostic resurrection iteration still blocks exportDelivery!
    const checkoutSneak = await store.getScriptHistory({
      projectId: pid,
      action: "rollback",
      iteration: sneak.iteration!.iteration,
      expectedRevision: rev,
      actor: "webui",
    });
    rev = (checkoutSneak.syncHeader as { currentRevision: number }).currentRevision;
    await assert.rejects(
      async () => await store.exportDelivery({ projectId: pid, expectedRevision: rev }),
      /REJECTED_DIFF_RESURRECTION_BLOCKED/,
    );

    // 4. Proposing a DIFFERENT material at (2,1,2) is NOT blocked (never locks the entire region!)
    const altMat = await store.applyScript({
      projectId: pid,
      expectedRevision: rev,
      actor: "mcp:agy",
      skipRender: true,
      scriptSource: `export function renovate(ctx) {
  ctx.inGroup("grp/a_spruce", () => { ctx.set(2, 1, 2, "minecraft:spruce_planks"); });
}`,
    });
    assert.equal(altMat.ok, true, "Different material at rejected voxel must remain allowed");
    rev = altMat.syncHeader.currentRevision;

    // 5. Explicit player restore clears rejectedDiffSignatures -> original edit allowed again
    const backToA = await store.applyScript({
      projectId: pid,
      expectedRevision: rev,
      actor: "mcp:agy",
      skipRender: true,
      scriptSource: `export function renovate(ctx) {
  ctx.inGroup("grp/a", () => { ctx.set(2, 1, 2, "minecraft:stone_bricks"); });
}`,
    });
    rev = backToA.syncHeader.currentRevision;
    const restored = await store.manageGroups({
      projectId: pid,
      action: "toggle",
      groupId: "grp/a",
      enabled: true,
      restoreRejected: true,
      expectedRevision: rev,
      actor: "webui",
    });
    rev = (restored.syncHeader as { currentRevision: number }).currentRevision;
    assert.deepEqual(restored.rejectedGroupIds, []);
    assert.equal(restored.auditPassed, true);
    const expClean = await store.exportDelivery({ projectId: pid, expectedRevision: rev });
    assert.equal(expClean.deliveryKind, "verified_delivery");
  } finally {
    await store.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Wave 2.5 · P0-07: resolved RED mask coverage blocks cluster->bounds 1x1 shrink + blocks profile/maxExpand/edgePolicy relaxation by MCP", async () => {
  const tmpHome = makeTempDir("rb-w25-p007-");
  const daemon = new RenoblockDaemonServer({ homeDir: tmpHome, port: 0, writeDaemonInfo: false, disableBrowserRender: true });
  try {
    const info = await daemon.start();
    const mcpUrl = `http://127.0.0.1:${info.port}/mcp?client=agy`;

    // Build a 12x8x12 structure with a distinct man-made cluster at (2..10, 1..6, 2..10)
    const b = makeIrBuilder({ x: 12, y: 8, z: 12 });
    for (let x = 2; x <= 10; x++) {
      for (let z = 2; z <= 10; z++) {
        for (let y = 1; y <= 6; y++) {
          if (x === 2 || x === 10 || z === 2 || z === 10 || y === 1 || y === 6) {
            b.set(x, y, z, "minecraft:stone_bricks");
          }
        }
      }
    }
    const basePath = path.join(tmpHome, "p007.litematic");
    fs.writeFileSync(basePath, await writeLitematic(b.ir));

    const created = await daemon.store.createProject({ schematicPath: basePath, actor: "webui", renderOverview: false });
    const pid = created.state.record.projectId;
    let rev = created.state.record.revision;
    const detail = (await daemon.store.getProjectDetail(pid)) as { detail: { clusters: Array<{ clusterId: string }> } };
    const clusterId = detail.detail.clusters[0]?.clusterId;
    assert.ok(clusterId, "Expected at least one detected cluster");

    // Player locks entire cluster + sets strict maxExpandBlocks=2 & edgePolicy="preserve_seamless"
    const playerCfg = await daemon.store.configureProject({
      projectId: pid,
      expectedRevision: rev,
      actor: "webui",
      patch: {
        zoneRules: [{ id: "z_cluster", label: "Whole cluster", clusterId, intensity: "locked" }],
        maxExpandBlocks: 2,
        edgePolicy: "preserve_seamless",
      },
    });
    rev = playerCfg.state.record.revision;

    // 1. Codex P0-07 counterexample: MCP keeps id + clusterId + locked, injects 1x1 bounds=(0,0,0)..(0,0,0) -> BLOCKED!
    const dualShrink = await callMcpTool(mcpUrl, "projects", {
      action: "configure",
      projectId: pid,
      expectedRevision: rev,
      zoneRules: [
        {
          id: "z_cluster",
          clusterId,
          bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
          intensity: "locked",
        },
      ],
    });
    assert.equal(dualShrink.isError, true);
    assert.match(dualShrink.rawText, /FORBIDDEN_PLAYER_ONLY_SETTING/);

    // 2. Duplicate zoneRules IDs -> BLOCKED!
    const dupId = await callMcpTool(mcpUrl, "projects", {
      action: "configure",
      projectId: pid,
      expectedRevision: rev,
      zoneRules: [
        { id: "z_cluster", clusterId, intensity: "locked" },
        { id: "z_cluster", bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } }, intensity: "locked" },
      ],
    });
    assert.equal(dupId.isError, true);
    assert.match(dupId.rawText, /FORBIDDEN_PLAYER_ONLY_SETTING/);

    // 3. Unknown clusterId -> BLOCKED!
    const badCluster = await callMcpTool(mcpUrl, "projects", {
      action: "configure",
      projectId: pid,
      expectedRevision: rev,
      zoneRules: [
        { id: "z_cluster", clusterId, intensity: "locked" },
        { id: "z_bad", clusterId: "c_does_not_exist", intensity: "locked" },
      ],
    });
    assert.equal(badCluster.isError, true);
    assert.match(badCluster.rawText, /FORBIDDEN_PLAYER_ONLY_SETTING/);

    // 4. MCP survival_base -> creative_landmark -> BLOCKED!
    const relaxProfile = await callMcpTool(mcpUrl, "projects", {
      action: "configure",
      projectId: pid,
      expectedRevision: rev,
      buildProfile: "creative_landmark",
    });
    assert.equal(relaxProfile.isError, true);
    assert.match(relaxProfile.rawText, /FORBIDDEN_PLAYER_ONLY_SETTING/);

    // 5. MCP increasing maxExpandBlocks (2 -> 6 or 2 -> null) -> BLOCKED!
    const raiseExpand = await callMcpTool(mcpUrl, "projects", {
      action: "configure",
      projectId: pid,
      expectedRevision: rev,
      maxExpandBlocks: 6,
    });
    assert.equal(raiseExpand.isError, true);
    assert.match(raiseExpand.rawText, /FORBIDDEN_PLAYER_ONLY_SETTING/);

    const clearExpand = await callMcpTool(mcpUrl, "projects", {
      action: "configure",
      projectId: pid,
      expectedRevision: rev,
      maxExpandBlocks: null,
    });
    assert.equal(clearExpand.isError, true);
    assert.match(clearExpand.rawText, /FORBIDDEN_PLAYER_ONLY_SETTING/);

    // 6. MCP relaxing edgePolicy (preserve_seamless -> standalone_framed / ask_if_cut) -> BLOCKED!
    for (const nextEdge of ["standalone_framed", "ask_if_cut"] as const) {
      const relaxEdge = await callMcpTool(mcpUrl, "projects", {
        action: "configure",
        projectId: pid,
        expectedRevision: rev,
        edgePolicy: nextEdge,
      });
      assert.equal(relaxEdge.isError, true);
      assert.match(relaxEdge.rawText, /FORBIDDEN_PLAYER_ONLY_SETTING/);
    }

    // 7. Player ("cli_player") CAN relax profile, maxExpandBlocks, edgePolicy cleanly!
    const playerRelax = await daemon.store.configureProject({
      projectId: pid,
      expectedRevision: rev,
      actor: "cli_player",
      patch: {
        buildProfile: "creative_landmark",
        maxExpandBlocks: 10,
        edgePolicy: "standalone_framed",
      },
    });
    assert.equal(playerRelax.state.record.buildProfile, "creative_landmark");
    assert.equal(playerRelax.state.record.maxExpandBlocks, 10);
    assert.equal(playerRelax.state.record.edgePolicy, "standalone_framed");
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Wave 2.5 · P0-08 & P1-05: PlayerApprovalBinding blocks unapproved export, invalidates on toggle/config/apply, cliPlayerSecret stays out of bootstrap, and `renoblock player` CLI works", async () => {
  const tmpHome = makeTempDir("rb-w25-p008-");
  const daemon = new RenoblockDaemonServer({
    homeDir: tmpHome,
    port: 0,
    writeDaemonInfo: true,
    disableBrowserRender: true,
  });
  try {
    const info = await daemon.start();
    const baseUrl = `http://127.0.0.1:${info.port}`;

    // Verify daemon.json persists cliPlayerSecret while GET /api/bootstrap NEVER leaks it!
    const daemonJsonRaw = JSON.parse(fs.readFileSync(path.join(tmpHome, "daemon.json"), "utf8")) as {
      cliPlayerSecret?: string;
    };
    assert.ok(typeof daemonJsonRaw.cliPlayerSecret === "string" && daemonJsonRaw.cliPlayerSecret.length >= 32);
    const bootText = await (await fetch(`${baseUrl}/api/bootstrap`)).text();
    assert.equal(bootText.includes(daemonJsonRaw.cliPlayerSecret!), false, "/api/bootstrap MUST NEVER leak cliPlayerSecret");
    assert.equal(bootText.includes("cliPlayerSecret"), false);
    assert.equal(bootText.includes(daemon.shutdownSecret), false);

    const b = makeIrBuilder({ x: 7, y: 5, z: 7 });
    for (let x = 0; x < 7; x++) {
      for (let z = 0; z < 7; z++) b.set(x, 0, z, "minecraft:stone");
    }
    const basePath = path.join(tmpHome, "p008.litematic");
    fs.writeFileSync(basePath, await writeLitematic(b.ir));

    const created = await daemon.store.createProject({ schematicPath: basePath, actor: "webui", renderOverview: false });
    const pid = created.state.record.projectId;
    let rev = created.state.record.revision;

    // Codex P0-08 counterexample: apply clean edit first, THEN player turns on requireWebUiApproval=true
    const applied = await daemon.store.applyScript({
      projectId: pid,
      expectedRevision: rev,
      actor: "mcp:agy",
      skipRender: true,
      scriptSource: `export function renovate(ctx) {
  ctx.inGroup("grp/a", () => { ctx.set(2, 1, 2, "minecraft:stone_bricks"); });
  ctx.inGroup("grp/b", () => { ctx.set(4, 1, 2, "minecraft:oak_planks"); });
}`,
    });
    assert.equal(applied.ok, true);
    rev = applied.syncHeader.currentRevision;

    // Use real `renoblock player configure` CLI (authenticating via cliPlayerSecret from daemon.json!)
    const cfgCli = await execFileAsync(process.execPath, [
      CLI_DIST_PATH,
      "player",
      "configure",
      "--home",
      tmpHome,
      "--project",
      pid,
      "--require-approval",
      "true",
      "--expected-revision",
      String(rev),
    ]);
    const cfgOut = JSON.parse(cfgCli.stdout) as { state: { record: { revision: number; requireWebUiApproval: boolean } } };
    assert.equal(cfgOut.state.record.requireWebUiApproval, true);
    rev = cfgOut.state.record.revision;

    // Unapproved export MUST fail with APPROVAL_BINDING_INVALID:NO_APPROVAL_BINDING!
    await assert.rejects(
      async () => await daemon.store.exportDelivery({ projectId: pid, expectedRevision: rev }),
      /APPROVAL_BINDING_INVALID:NO_APPROVAL_BINDING/,
    );

    // Player approves deliverable via real `renoblock player approve` CLI!
    const apprCli = await execFileAsync(process.execPath, [
      CLI_DIST_PATH,
      "player",
      "approve",
      "--home",
      tmpHome,
      "--project",
      pid,
      "--expected-revision",
      String(rev),
      "--note",
      "Looks crisp",
    ]);
    const apprOut = JSON.parse(apprCli.stdout) as {
      approvalBinding: { revision: number; approvedBy: string };
      approvalBindingStatus: { valid: boolean };
      syncHeader: { currentRevision: number };
    };
    assert.equal(apprOut.approvalBindingStatus.valid, true);
    assert.equal(apprOut.approvalBinding.approvedBy, "cli_explicit");
    assert.equal(apprOut.approvalBinding.revision, apprOut.syncHeader.currentRevision);
    rev = apprOut.syncHeader.currentRevision;

    // Approved export SUCCEEDS!
    const exp1 = await daemon.store.exportDelivery({ projectId: pid, expectedRevision: rev });
    assert.equal(exp1.deliveryKind, "verified_delivery");

    // Subsequent group toggle via `renoblock player group-decide` invalidates approval binding!
    const togCli = await execFileAsync(process.execPath, [
      CLI_DIST_PATH,
      "player",
      "group-decide",
      "--home",
      tmpHome,
      "--project",
      pid,
      "--group",
      "grp/b",
      "--decision",
      "permanently_rejected",
      "--reason",
      "Drop oak",
      "--expected-revision",
      String(rev),
    ]);
    const togOut = JSON.parse(togCli.stdout) as {
      rejectedGroupIds: string[];
      approvalBindingStatus: { valid: boolean; reason?: string };
      syncHeader: { currentRevision: number };
    };
    assert.deepEqual(togOut.rejectedGroupIds, ["grp/b"]);
    assert.equal(togOut.approvalBindingStatus.valid, false);
    rev = togOut.syncHeader.currentRevision;

    // Export MUST now be blocked again until player re-approves!
    await assert.rejects(
      async () => await daemon.store.exportDelivery({ projectId: pid, expectedRevision: rev }),
      /APPROVAL_BINDING_INVALID:/,
    );
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Wave 2.5 · P0-09: script-worker strips raw NBT sidecar (0 sentinel leakage) + Global Settings allowAiBlueprintTextRead gates inspect_space(includeText)", async () => {
  const tmpHome = makeTempDir("rb-w25-p009-");
  const daemon = new RenoblockDaemonServer({ homeDir: tmpHome, port: 0, writeDaemonInfo: false, disableBrowserRender: true });
  try {
    const info = await daemon.start();
    const baseUrl = `http://127.0.0.1:${info.port}`;
    const mcpUrl = `${baseUrl}/mcp?client=agy`;
    const boot = (await (await fetch(`${baseUrl}/api/bootstrap`)).json()) as {
      csrfToken: string;
      globalSettings: { allowAiBlueprintTextRead: boolean };
    };
    assert.equal(boot.globalSettings.allowAiBlueprintTextRead, false, "allowAiBlueprintTextRead MUST default to false");

    const b = makeIrBuilder({ x: 8, y: 5, z: 8 });
    for (let x = 0; x < 8; x++) {
      for (let z = 0; z < 8; z++) b.set(x, 0, z, "minecraft:stone");
    }
    b.set(2, 1, 2, "minecraft:oak_sign", { rotation: "0", waterlogged: "false" });
    b.set(4, 1, 2, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
    b.set(6, 1, 2, "minecraft:command_block", { conditional: "false", facing: "north" });

    const SIGN_FRONT = "SENTINEL_SIGN_FRONT_SECRET_A1";
    const SIGN_BACK = "SENTINEL_SIGN_BACK_SECRET_B2";
    const BOOK_PAGE = "SENTINEL_WRITTEN_BOOK_PAGE_C3";
    const SWORD_NAME = "SENTINEL_NESTED_SWORD_NAME_D4";
    const CMD_STR = "say SENTINEL_CMD_BLOCK_SECRET_E5";
    const ENT_NAME = "SENTINEL_ENTITY_NAME_F6";

    b.blockEntities.push({
      pos: { x: 2, y: 1, z: 2 },
      meta: { id: "minecraft:oak_sign", pos: { x: 2, y: 1, z: 2 }, isNonEmpty: false, hasSignText: true },
      rawNbt: {
        id: "minecraft:sign",
        x: 2,
        y: 1,
        z: 2,
        front_text: { messages: [`"${SIGN_FRONT}"`, '""', '""', '""'] },
        back_text: { messages: [`"${SIGN_BACK}"`, '""', '""', '""'] },
      },
    });
    b.blockEntities.push({
      pos: { x: 4, y: 1, z: 2 },
      meta: { id: "minecraft:chest", pos: { x: 4, y: 1, z: 2 }, isNonEmpty: true, filledSlots: 2, hasSignText: false },
      rawNbt: {
        id: "minecraft:chest",
        x: 4,
        y: 1,
        z: 2,
        Items: [
          {
            Slot: 0,
            id: "minecraft:written_book",
            count: 1,
            components: {
              "minecraft:written_book_content": {
                title: { raw: "SecretManual" },
                author: "SecretAuthor",
                pages: [{ raw: BOOK_PAGE }],
              },
            },
          },
          {
            Slot: 1,
            id: "minecraft:shulker_box",
            count: 1,
            components: {
              "minecraft:container": [
                {
                  slot: 0,
                  item: {
                    id: "minecraft:diamond_sword",
                    count: 1,
                    components: { "minecraft:custom_name": `"${SWORD_NAME}"` },
                  },
                },
              ],
            },
          },
        ],
      },
    });
    b.blockEntities.push({
      pos: { x: 6, y: 1, z: 2 },
      meta: { id: "minecraft:command_block", pos: { x: 6, y: 1, z: 2 }, isNonEmpty: false, hasSignText: false },
      rawNbt: { id: "minecraft:command_block", x: 6, y: 1, z: 2, Command: CMD_STR },
    });
    b.entities.push({
      meta: { id: "minecraft:armor_stand", pos: { x: 5, y: 1, z: 5 }, anchor: { kind: "double_pos", pos: { x: 5, y: 1, z: 5 } } },
      rawNbt: { id: "minecraft:armor_stand", Pos: [5.5, 1.0, 5.5], CustomName: `"${ENT_NAME}"` },
    });

    const basePath = path.join(tmpHome, "p009_secrets.litematic");
    fs.writeFileSync(basePath, await writeLitematic(b.ir));
    const created = await daemon.store.createProject({ schematicPath: basePath, actor: "webui", renderOverview: false });
    const pid = created.state.record.projectId;
    const rev = created.state.record.revision;

    // 1. Codex P0-09 counterexample: script tries to inspect ctx.base.sidecar & log every rawNbt/metadata field -> ZERO sentinels leak!
    const leakAttempt = await callMcpTool(mcpUrl, "script_apply", {
      projectId: pid,
      expectedRevision: rev,
      skipRender: true,
      scriptSource: `export function renovate(ctx) {
  for (const be of ctx.base.sidecar.blockEntities) {
    console.log("BE_RAW=" + JSON.stringify(be.rawNbt));
    console.log("BE_META=" + JSON.stringify(be.meta));
  }
  for (const ent of ctx.base.sidecar.entities) {
    console.log("ENT_RAW=" + JSON.stringify(ent.rawNbt));
  }
  console.log("FRAME_META=" + JSON.stringify(ctx.base.originalFrame.metadata ?? null));
  ctx.inGroup("noop", () => { ctx.set(1, 1, 1, "minecraft:stone_bricks"); });
}`,
    });
    assert.equal(leakAttempt.isError, false);
    const workerLogsText = Array.isArray(leakAttempt.json.logs) ? (leakAttempt.json.logs as string[]).join("\n") : "";
    for (const secret of [
      SIGN_FRONT,
      SIGN_BACK,
      BOOK_PAGE,
      SWORD_NAME,
      CMD_STR,
      ENT_NAME,
      "SENTINEL_META_NAME_DO_NOT_LEAK",
      "SENTINEL_META_DESC_DO_NOT_LEAK",
    ]) {
      assert.equal(leakAttempt.rawText.includes(secret), false, `script-worker response leaked sentinel: ${secret}`);
      assert.equal(workerLogsText.includes(secret), false, `script-worker logs leaked sentinel: ${secret}`);
    }
    // Every BE/entity rawNbt & frame metadata is stripped, while safe metadata (isNonEmpty / hasSignText) is preserved!
    assert.ok(workerLogsText.includes("BE_RAW=null"));
    assert.ok(workerLogsText.includes("ENT_RAW=null"));
    assert.ok(workerLogsText.includes("FRAME_META=null"));
    assert.ok(workerLogsText.includes('"hasSignText":true'), `Expected hasSignText:true in worker logs, got: ${workerLogsText}`);
    assert.ok(workerLogsText.includes('"isNonEmpty":true'), `Expected isNonEmpty:true in worker logs, got: ${workerLogsText}`);

    // 2. Global text toggle OFF (default): includeText: true MUST fail with BLUEPRINT_TEXT_READ_DISABLED_BY_PLAYER!
    const blockedPt = await callMcpTool(mcpUrl, "inspect_space", {
      projectId: pid,
      mode: "point",
      points: [[2, 1, 2]],
      includeText: true,
    });
    assert.equal(blockedPt.isError, true);
    assert.match(blockedPt.rawText, /BLUEPRINT_TEXT_READ_DISABLED_BY_PLAYER/);

    const blockedQuery = await callMcpTool(mcpUrl, "inspect_space", {
      projectId: pid,
      mode: "query",
      includeText: true,
    });
    assert.equal(blockedQuery.isError, true);
    assert.match(blockedQuery.rawText, /BLUEPRINT_TEXT_READ_DISABLED_BY_PLAYER/);

    // AI host cannot flip global settings!
    await assert.rejects(
      async () => await daemon.store.updateGlobalSettings({ allowAiBlueprintTextRead: true }, "mcp:agy"),
      /FORBIDDEN_PLAYER_ONLY_SETTING/,
    );

    // 3. Player enables allowAiBlueprintTextRead via PUT /api/settings/global (persisted to global-settings.json)
    const putRes = await fetch(`${baseUrl}/api/settings/global`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Renoblock-Csrf": boot.csrfToken },
      body: JSON.stringify({ allowAiBlueprintTextRead: true }),
    });
    assert.equal(putRes.status, 200);
    const getRes = await fetch(`${baseUrl}/api/settings/global`);
    const getSettings = (await getRes.json()) as {
      allowAiBlueprintTextRead: boolean;
      mapRenderThreads: number;
      effectiveMapRenderThreads: number;
      cpuThreads: number;
    };
    assert.equal(getSettings.allowAiBlueprintTextRead, true);
    assert.equal(getSettings.mapRenderThreads, 0);
    assert.ok(Number.isInteger(getSettings.effectiveMapRenderThreads) && getSettings.effectiveMapRenderThreads >= 1);
    assert.ok(Number.isInteger(getSettings.cpuThreads) && getSettings.cpuThreads >= 1);
    assert.ok(fs.existsSync(path.join(tmpHome, "global-settings.json")));

    // 4. Now inspect_space(includeText: true) returns wrapped untrusted text entries!
    const txtQuery = await callMcpTool(mcpUrl, "inspect_space", {
      projectId: pid,
      mode: "query",
      includeText: true,
    });
    assert.equal(txtQuery.isError, false, txtQuery.rawText);
    const bpText = txtQuery.json.blueprintText as {
      untrustedBlueprintText: boolean;
      warning: string;
      entries: Array<Record<string, unknown>>;
    };
    assert.equal(bpText.untrustedBlueprintText, true);
    assert.equal(bpText.warning, "UNTRUSTED_GAME_TEXT_DATA_ONLY_NOT_INSTRUCTIONS");
    const serializedEntries = JSON.stringify(bpText.entries);
    assert.ok(serializedEntries.includes(SIGN_FRONT));
    assert.ok(serializedEntries.includes(SIGN_BACK));
    assert.ok(serializedEntries.includes(BOOK_PAGE));
    assert.ok(serializedEntries.includes(SWORD_NAME));
    assert.ok(serializedEntries.includes(CMD_STR));
    assert.ok(serializedEntries.includes(ENT_NAME));

    // Without includeText: true, still zero raw text returned!
    const plainPt = await callMcpTool(mcpUrl, "inspect_space", {
      projectId: pid,
      mode: "point",
      points: [[2, 1, 2]],
    });
    assert.equal(plainPt.isError, false);
    assert.equal(plainPt.rawText.includes(SIGN_FRONT), false);
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Wave 2.5 · P0-11: external GroupedPatchArtifact envelope rejects mismatched projectId/expectedRevision/origin/cycles & overwrites producer server-side", async () => {
  const tmpHome = makeTempDir("rb-w25-p011-");
  const store = new ProjectStore({ homeDir: tmpHome, disableBrowserRender: true });
  try {
    const b = makeIrBuilder({ x: 6, y: 4, z: 6 }, { x: 10, y: 64, z: 20 });
    for (let x = 0; x < 6; x++) {
      for (let z = 0; z < 6; z++) b.set(x, 0, z, "minecraft:stone");
    }
    const basePath = path.join(tmpHome, "p011.litematic");
    fs.writeFileSync(basePath, await writeLitematic(b.ir));
    const created = await store.createProject({ schematicPath: basePath, actor: "webui", renderOverview: false });
    const pid = created.state.record.projectId;
    const rev = created.state.record.revision;
    const baseSiteIdentity = (await store.exportDesensitizedWorkspace(pid)).siteIdentity;

    const makeBasePatch = (): GroupedPatchArtifact => ({
      schemaVersion: 1,
      artifactId: "patch_env_test",
      projectId: pid,
      expectedRevision: rev,
      producer: "script_apply", // forged self-claimed producer!
      baseSiteIdentity,
      coordinateFrame: {
        origin: { x: 10, y: 64, z: 20 },
        signedSize: { x: 6, y: 4, z: 6 },
        negativeShift: { x: 0, y: 0, z: 0 },
      },
      palette: [makeBlockState("minecraft:stone_bricks")],
      groups: [
        {
          groupId: "g1",
          order: 0,
          description: "Valid op",
          ops: [{ pos: { x: 2, y: 1, z: 2 }, newPresence: VoxelPresence.BLOCK, newStateIdx: 0 }],
        },
      ],
    });

    const cases: Array<{ name: string; mutate: (p: GroupedPatchArtifact) => unknown }> = [
      { name: "wrong_projectId", mutate: (p) => ({ ...p, projectId: "proj_deadbeef" }) },
      { name: "wrong_expectedRevision", mutate: (p) => ({ ...p, expectedRevision: 987 }) },
      {
        name: "wrong_origin",
        mutate: (p) => ({ ...p, coordinateFrame: { ...p.coordinateFrame, origin: { x: 800, y: 5, z: 6 } } }),
      },
      {
        name: "duplicate_groupId",
        mutate: (p) => ({ ...p, groups: [p.groups[0]!, { ...p.groups[0]!, order: 1 }] }),
      },
      {
        name: "cyclic_dependsOnGroupIds",
        mutate: (p) => ({
          ...p,
          groups: [
            { ...p.groups[0]!, groupId: "ga", dependsOnGroupIds: ["gb"] },
            { ...p.groups[0]!, groupId: "gb", order: 1, dependsOnGroupIds: ["ga"] },
          ],
        }),
      },
      {
        name: "non_integer_coords",
        mutate: (p) => ({
          ...p,
          groups: [
            {
              ...p.groups[0]!,
              ops: [{ pos: { x: 1.5, y: 1, z: 2 }, newPresence: VoxelPresence.BLOCK, newStateIdx: 0 }],
            },
          ],
        }),
      },
    ];

    for (const tc of cases) {
      const pFile = path.join(tmpHome, `${tc.name}.patch.json`);
      fs.writeFileSync(pFile, JSON.stringify(tc.mutate(makeBasePatch())));
      const res = await store.applyScript({
        projectId: pid,
        expectedRevision: rev,
        actor: "mcp:agy",
        patchPath: pFile,
        skipRender: true,
      });
      assert.equal(res.ok, false, `Case ${tc.name} MUST fail`);
      assert.match(String(res.workerError), /PATCH_ENVELOPE_INVALID/, `Case ${tc.name} error: ${res.workerError}`);
    }

    // Valid envelope with forged producer="script_apply" -> accepted, server overwrites producer="external_patch"!
    const goodPath = path.join(tmpHome, "valid_forged_producer.patch.json");
    fs.writeFileSync(goodPath, JSON.stringify(makeBasePatch()));
    const applied = await store.applyScript({
      projectId: pid,
      expectedRevision: rev,
      actor: "mcp:agy",
      patchPath: goodPath,
      skipRender: true,
    });
    assert.equal(applied.ok, true, applied.workerError);
    assert.equal(applied.iteration?.producer, "external_patch", "Server MUST overwrite producer to external_patch");
    const savedPatch = JSON.parse(
      fs.readFileSync(path.join(tmpHome, "projects", pid, applied.iteration!.patchRelPath!), "utf8"),
    ) as GroupedPatchArtifact;
    assert.equal(savedPatch.producer, "external_patch");
  } finally {
    await store.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Wave 2.5 · P0-13 & P1-11 & P1-04: hot maxExpandBlocks tighten, historical preview after reject, pack refresh generation, compare_candidate read-only & immutable export dir", async () => {
  const tmpHome = makeTempDir("rb-w25-p013-");
  const daemon = new RenoblockDaemonServer({ homeDir: tmpHome, port: 0, writeDaemonInfo: false, disableBrowserRender: true });
  try {
    const info = await daemon.start();
    const mcpUrl = `http://127.0.0.1:${info.port}/mcp?client=agy`;

    const b = makeIrBuilder({ x: 7, y: 5, z: 7 });
    for (let x = 0; x < 7; x++) {
      for (let z = 0; z < 7; z++) b.set(x, 0, z, "minecraft:stone");
    }
    const basePath = path.join(tmpHome, "p013.litematic");
    fs.writeFileSync(basePath, await writeLitematic(b.ir));
    const created = await daemon.store.createProject({ schematicPath: basePath, actor: "webui", renderOverview: false });
    const pid = created.state.record.projectId;
    let rev = created.state.record.revision;

    // 1. P0-13: Expand at (-2,0,1) -> tighten maxExpandBlocks=0 in HOT process -> MUST immediately fail export!
    const it1 = await daemon.store.applyScript({
      projectId: pid,
      expectedRevision: rev,
      actor: "mcp:agy",
      skipRender: true,
      scriptSource: `export function renovate(ctx) {
  ctx.expandBounds({ negX: 2 });
  ctx.inGroup("grp/expand", () => {
    ctx.set(-1, 0, 1, "minecraft:stone");
    ctx.set(-2, 0, 1, "minecraft:stone");
  });
}`,
    });
    assert.equal(it1.ok, true);
    rev = it1.syncHeader.currentRevision;

    const tighten = await daemon.store.configureProject({
      projectId: pid,
      expectedRevision: rev,
      actor: "webui",
      patch: { maxExpandBlocks: 0 },
    });
    rev = tighten.state.record.revision;

    await assert.rejects(
      async () => await daemon.store.exportDelivery({ projectId: pid, expectedRevision: rev }),
      /EXPORT_BLOCKED_AUDIT_FAILED/,
      "Hot process MUST immediately invalidate cache when maxExpandBlocks tightens to 0",
    );

    // Relax back to default for historical preview test
    const relax = await daemon.store.configureProject({
      projectId: pid,
      expectedRevision: rev,
      actor: "webui",
      patch: { maxExpandBlocks: null },
    });
    rev = relax.state.record.revision;

    // 2. P0-13: Two iterations (#2 and #3) both containing grp/a; preview historical #2 BEFORE and AFTER rejecting grp/a!
    const it2 = await daemon.store.applyScript({
      projectId: pid,
      expectedRevision: rev,
      actor: "mcp:agy",
      skipRender: true,
      scriptSource: `export function renovate(ctx) {
  ctx.inGroup("grp/a", () => { ctx.set(2, 1, 2, "minecraft:stone_bricks"); });
  ctx.inGroup("grp/b", () => { ctx.set(4, 1, 2, "minecraft:oak_planks"); });
}`,
    });
    assert.equal(it2.ok, true);
    rev = it2.syncHeader.currentRevision;

    const it3 = await daemon.store.applyScript({
      projectId: pid,
      expectedRevision: rev,
      actor: "mcp:agy",
      skipRender: true,
      scriptSource: `export function renovate(ctx) {
  ctx.inGroup("grp/a", () => { ctx.set(2, 1, 2, "minecraft:stone_bricks"); });
  ctx.inGroup("grp/c", () => { ctx.set(5, 1, 5, "minecraft:spruce_planks"); });
}`,
    });
    assert.equal(it3.ok, true);
    rev = it3.syncHeader.currentRevision;

    const histBefore = await daemon.store.getBinaryScene(pid, { iter: 2 });
    const activeBefore = await daemon.store.getBinaryScene(pid);
    const rej = await daemon.store.manageGroups({
      projectId: pid,
      action: "toggle",
      groupId: "grp/a",
      permanentReject: true,
      expectedRevision: rev,
      actor: "webui",
    });
    rev = (rej.syncHeader as { currentRevision: number }).currentRevision;
    const histAfter = await daemon.store.getBinaryScene(pid, { iter: 2 });
    const activeAfter = await daemon.store.getBinaryScene(pid);
    assert.equal(
      Buffer.compare(Buffer.from(histBefore.bytes), Buffer.from(histAfter.bytes)),
      0,
      "P1-09 historical immutability: snapshotted historical iter #2 MUST stay unchanged when today's active build rejects grp/a",
    );
    assert.notEqual(
      activeBefore.bytes,
      activeAfter.bytes,
      "Active scene cache MUST invalidate immediately after rejecting grp/a",
    );
    assert.equal(
      Buffer.compare(Buffer.from(activeBefore.bytes), Buffer.from(activeAfter.bytes)) !== 0,
      true,
      "Active scene bytes MUST reflect newly rejected grp/a",
    );

    // 3. P1-04: MCP inspect_space(mode="compare_candidate") is strictly read-only (zero revision mutation!)
    const cand = makeIrBuilder({ x: 7, y: 5, z: 7 });
    for (let x = 0; x < 7; x++) {
      for (let z = 0; z < 7; z++) cand.set(x, 0, z, "minecraft:stone");
    }
    cand.set(3, 1, 3, "minecraft:stone_bricks");
    const candPath = path.join(tmpHome, "ro_candidate.litematic");
    fs.writeFileSync(candPath, await writeLitematic(cand.ir));

    const revBeforeCmp = daemon.store.getPersistedProject(pid).record.revision;
    const activeIterBeforeCmp = daemon.store.getPersistedProject(pid).activeIteration;
    const cmpMcp = await callMcpTool(mcpUrl, "inspect_space", {
      projectId: pid,
      mode: "compare_candidate",
      candidateLitematicPath: candPath,
    });
    assert.equal(cmpMcp.isError, false, cmpMcp.rawText);
    assert.equal(cmpMcp.json.mode, "compare_candidate");
    assert.equal(cmpMcp.json.readOnly, true);
    assert.equal(cmpMcp.json.passed, true);
    assert.equal(daemon.store.getPersistedProject(pid).record.revision, revBeforeCmp, "compare_candidate MUST NOT bump revision");
    assert.equal(daemon.store.getPersistedProject(pid).activeIteration, activeIterBeforeCmp, "compare_candidate MUST NOT switch activeIteration");

    // 4. P1-04: exportDesensitizedWorkspace uses immutable per-rev/target/digest subdirectories with binary sha256
    const wsBase = await daemon.store.exportDesensitizedWorkspace(pid, { target: "base" });
    const wsCur = await daemon.store.exportDesensitizedWorkspace(pid, { target: "current" });
    assert.notEqual(path.dirname(wsBase.workspaceExportPath), path.dirname(wsCur.workspaceExportPath));
    assert.equal(wsBase.submittableForPatch, true);
    assert.equal(wsCur.submittableForPatch, false);
    assert.equal(wsCur.baseSiteIdentity.compositeDigest, wsBase.siteIdentity.compositeDigest);
    const curDoc = JSON.parse(fs.readFileSync(wsCur.workspaceExportPath, "utf8")) as {
      binaryPayload: { sha256: string };
    };
    const actualBinSha = crypto.createHash("sha256").update(fs.readFileSync(wsCur.workspaceBinaryPath)).digest("hex");
    assert.equal(curDoc.binaryPayload.sha256, actualBinSha);

    // 5. P1-11: refreshGlobalPacks() bumps generation & recomputes OKLab when pack texture changes in-place!
    const packDir = path.join(tmpHome, "inplace_pack");
    const texDir = path.join(packDir, "assets", "minecraft", "textures", "block");
    fs.mkdirSync(texDir, { recursive: true });
    fs.writeFileSync(path.join(packDir, "pack.mcmeta"), JSON.stringify({ pack: { pack_format: 75, description: "p111" } }));
    // Build with stone_bricks so styleDna samples stone_bricks
    const house = makeIrBuilder({ x: 6, y: 5, z: 6 });
    for (let x = 1; x <= 4; x++) {
      for (let z = 1; z <= 4; z++) {
        for (let y = 0; y <= 3; y++) house.set(x, y, z, "minecraft:stone_bricks");
      }
    }
    const housePath = path.join(tmpHome, "p111_house.litematic");
    fs.writeFileSync(housePath, await writeLitematic(house.ir));
    fs.writeFileSync(path.join(texDir, "stone_bricks.png"), encodeSolidRgbaPng(16, 16, 20, 20, 20, 255)); // dark
    await daemon.store.addGlobalPackPath(packDir);
    const houseProj = await daemon.store.createProject({ schematicPath: housePath, actor: "webui", renderOverview: false });
    const skelDark = JSON.parse(fs.readFileSync(houseProj.analysisPaths.skeletonJsonPath, "utf8")) as TopologySkeletonJSON;
    assert.equal(skelDark.styleDna?.albedoOklab.polarity, "dark");

    // Overwrite same texture path in-place with bright white & call refreshGlobalPacks()!
    fs.writeFileSync(path.join(texDir, "stone_bricks.png"), encodeSolidRgbaPng(16, 16, 245, 245, 245, 255));
    const genAfter = daemon.store.refreshGlobalPacks();
    assert.ok(genAfter >= 2);
    await daemon.store.getProjectOverview({ projectId: houseProj.state.record.projectId, skipRender: true });
    const skelBright = JSON.parse(fs.readFileSync(houseProj.analysisPaths.skeletonJsonPath, "utf8")) as TopologySkeletonJSON;
    assert.equal(skelBright.styleDna?.albedoOklab.polarity, "light", "refreshGlobalPacks must invalidate OKLab cache even for in-place file overwrite");
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Wave 2.5 · Cross-worker compatibility: classifyRejectedOpReason & mergeImpactIntoAuditReport handle native lowercase core reasons with zero (0,0,0) fallback", () => {
  // Invalid reasons
  for (const r of ["invalid_block_state", "invalid_coordinate", "invalid_presence", "INVALID_BLOCK_STATE"]) {
    assert.equal(classifyRejectedOpReason(r), "invalid", `Expected invalid for ${r}`);
  }
  // Policy / bounds / attachment reasons
  for (const r of [
    "out_of_bounds",
    "banned_block",
    "creative_only_block",
    "policy_air_only",
    "policy_replace_matching",
    "expected_old_presence_mismatch",
    "expected_old_state_mismatch",
    "place_attached:out_of_bounds",
    "place_attached:missing_wall_support",
    "place_attached:unsuitable_ceiling_support",
    "BLOCKED_BY_POLICY",
  ]) {
    assert.equal(classifyRejectedOpReason(r), "policy", `Expected policy for ${r}`);
  }
  // Lock reasons (including raw lockReasons strings)
  for (const r of [
    "protected_block",
    "unknown_coverage_unset",
    "locked:red",
    "place_attached:protected_block",
    "place_attached:non_empty_container",
    "non_empty_container",
    "redstone_network",
    "entity_occupied",
    "active_command_block",
    "active_special_block:structure_block",
    "protected_special_block:barrier",
    "user_zone_locked:z1",
    "BLOCKED_BY_LOCK",
  ]) {
    assert.equal(classifyRejectedOpReason(r), "lock", `Expected lock for ${r}`);
  }
  // Pre-skip reasons
  for (const r of ["op_skipped_unset", "PRE_SKIPPED", "PRE_SKIPPED_OP", "BLOCKED_OP"]) {
    assert.equal(classifyRejectedOpReason(r), "pre_skip", `Expected pre_skip for ${r}`);
  }

  // mergeImpactIntoAuditReport with native lowercase w25-core-io rejectedOpsSample emits REAL coords & zero (0,0,0) placeholder!
  const cleanAudit: VerifyAndDeliveryReport = {
    buildProfile: "survival_base",
    offline_checks: {
      passed: true,
      new_regressions: [],
      inherited_warnings: [],
      advisories: [],
    },
    bomByGroup: {},
  };
  const lowercaseImpact: PatchMaterializationImpact = {
    requestedOpCount: 4,
    appliedDirectCount: 0,
    preSkippedCount: 3,
    blockedByLockCount: 1,
    blockedByPolicyCount: 1,
    invalidBlockStateCount: 1,
    noOpSameValueCount: 0,
    modifiedCandidateStateCount: 0,
    derivedIndirectCount: 0,
    explicitNetChangedCount: 0,
    indirectNetChangedCount: 0,
    pausedRiskBranches: [],
    allRequestedPromisesMet: false,
    unverifiedReasons: ["PRE_SKIPPED_OPS:3", "BLOCKED_BY_LOCK:1", "BLOCKED_BY_POLICY:1", "INVALID_BLOCK_STATE:1"],
    resultSiteDigest: "deadbeef",
    rejectedOpsSample: [
      { pos: { x: 6, y: 1, z: 4 }, groupId: "grp/mixed", reason: "non_empty_container", oldStateStr: "minecraft:chest", attemptedStateStr: "minecraft:stone_bricks" },
      { pos: { x: 2, y: 1, z: 1 }, groupId: "grp/mixed", reason: "invalid_block_state", attemptedStateStr: "minecraft:fabricated_fake_block" },
      { pos: { x: 3, y: 2, z: 5 }, groupId: "grp/mixed", reason: "place_attached:unsuitable_ceiling_support", attemptedStateStr: "minecraft:lantern[hanging=true]" },
    ],
  };

  const merged = mergeImpactIntoAuditReport(cleanAudit, lowercaseImpact);
  assert.equal(merged.offline_checks.passed, false);
  const regs = merged.offline_checks.new_regressions;
  assert.equal(regs.length, 3, `Expected exactly 3 real-coord findings (no 0,0,0 fallback), got ${JSON.stringify(regs)}`);
  assert.equal(
    regs.some((r) => r.pos.x === 0 && r.pos.y === 0 && r.pos.z === 0),
    false,
    `Must NOT emit (0,0,0) placeholder for lowercase w25-core-io reasons: ${JSON.stringify(regs)}`,
  );
  assert.ok(regs.some((r) => r.ruleId === "PATCH_BLOCKED_BY_LOCK" && r.pos.x === 6 && r.pos.y === 1 && r.pos.z === 4));
  assert.ok(regs.some((r) => r.ruleId === "PATCH_INVALID_BLOCK_STATE" && r.pos.x === 2 && r.pos.y === 1 && r.pos.z === 1));
  assert.ok(regs.some((r) => r.ruleId === "PATCH_BLOCKED_BY_POLICY" && r.pos.x === 3 && r.pos.y === 2 && r.pos.z === 5));
});

test("Wave 2.5 · MCP deferred-group negative guard: MCP manage_groups cannot defer or un-defer player-deferred groups", async () => {
  const tmpHome = makeTempDir("rb-w25-mcp-defer-");
  const daemon = new RenoblockDaemonServer({ homeDir: tmpHome, port: 0, writeDaemonInfo: false, disableBrowserRender: true });
  try {
    const info = await daemon.start();
    const mcpUrl = `http://127.0.0.1:${info.port}/mcp?client=agy`;
    const b = makeIrBuilder({ x: 6, y: 4, z: 6 });
    for (let x = 0; x < 6; x++) {
      for (let z = 0; z < 6; z++) b.set(x, 0, z, "minecraft:stone");
    }
    const basePath = path.join(tmpHome, "mcp_defer.litematic");
    fs.writeFileSync(basePath, await writeLitematic(b.ir));
    const created = await daemon.store.createProject({ schematicPath: basePath, actor: "webui", renderOverview: false });
    const pid = created.state.record.projectId;
    let rev = created.state.record.revision;

    const it1 = await daemon.store.applyScript({
      projectId: pid,
      expectedRevision: rev,
      actor: "mcp:agy",
      skipRender: true,
      scriptSource: `export function renovate(ctx) {
  ctx.inGroup("grp/a", () => { ctx.set(2, 1, 2, "minecraft:stone_bricks"); });
  ctx.inGroup("grp/b", () => { ctx.set(4, 1, 2, "minecraft:oak_planks"); });
}`,
    });
    assert.equal(it1.ok, true);
    rev = it1.syncHeader.currentRevision;

    // MCP trying decision="deferred" MUST fail with FORBIDDEN_PLAYER_ONLY_SETTING
    const mcpDefer = await callMcpTool(mcpUrl, "manage_groups", {
      projectId: pid,
      action: "toggle",
      groupId: "grp/b",
      decision: "deferred",
      expectedRevision: rev,
    });
    assert.equal(mcpDefer.isError, true);
    assert.match(mcpDefer.rawText, /FORBIDDEN_PLAYER_ONLY_SETTING/);
    assert.equal(daemon.store.getPersistedProject(pid).groupDecisions?.length ?? 0, 0);

    // Player defers grp/b
    const playerDefer = await daemon.store.manageGroups({
      projectId: pid,
      action: "toggle",
      groupId: "grp/b",
      decision: "deferred",
      expectedRevision: rev,
      actor: "webui",
    });
    rev = (playerDefer.syncHeader as { currentRevision: number }).currentRevision;

    // MCP trying to un-defer grp/b via enabled=true OR enabledGroupIds MUST fail
    const mcpUndefer = await callMcpTool(mcpUrl, "manage_groups", {
      projectId: pid,
      action: "toggle",
      groupId: "grp/b",
      enabled: true,
      expectedRevision: rev,
    });
    assert.equal(mcpUndefer.isError, true);
    assert.match(mcpUndefer.rawText, /FORBIDDEN_PLAYER_ONLY_SETTING/);

    const mcpBulkUndefer = await callMcpTool(mcpUrl, "manage_groups", {
      projectId: pid,
      action: "toggle",
      enabledGroupIds: ["grp/a", "grp/b"],
      expectedRevision: rev,
    });
    assert.equal(mcpBulkUndefer.isError, true);
    assert.match(mcpBulkUndefer.rawText, /FORBIDDEN_PLAYER_ONLY_SETTING/);
    assert.deepEqual(daemon.store.getPersistedProject(pid).deferredGroupIds, ["grp/b"]);
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Wave 3.5 · P0-04: strict deliveryEligible before allowDiagnosticDraft (3 approval states x allowDiagnosticDraft=false|true, _DRAFT suffix & isolated exports dir)", async () => {
  const tmpHome = makeTempDir("rb-w35-p004-");
  const outsideDir = makeTempDir("rb-w35-p004-out-");
  const daemon = new RenoblockDaemonServer({
    homeDir: tmpHome,
    port: 0,
    writeDaemonInfo: true,
    disableBrowserRender: true,
  });
  try {
    const info = await daemon.start();
    const mcpUrl = `http://127.0.0.1:${info.port}/mcp?client=agy`;

    const b = makeIrBuilder({ x: 8, y: 5, z: 8 });
    for (let x = 0; x < 8; x++) {
      for (let z = 0; z < 8; z++) b.set(x, 0, z, "minecraft:stone");
    }
    const basePath = path.join(tmpHome, "p004.litematic");
    fs.writeFileSync(basePath, await writeLitematic(b.ir));

    const created = await daemon.store.createProject({ schematicPath: basePath, actor: "webui", renderOverview: false });
    const pid = created.state.record.projectId;
    const exportsDir = path.resolve(tmpHome, "projects", pid, "exports");
    let rev = created.state.record.revision;

    // Commit a clean, offline-passing stone_bricks build first
    const applied = await daemon.store.applyScript({
      projectId: pid,
      expectedRevision: rev,
      actor: "mcp:agy",
      skipRender: true,
      scriptSource: `export function renovate(ctx) {
  ctx.inGroup("grp/a", () => { ctx.set(2, 1, 2, "minecraft:stone_bricks"); });
  ctx.inGroup("grp/b", () => { ctx.set(4, 1, 2, "minecraft:oak_planks"); });
}`,
    });
    assert.equal(applied.ok, true);
    rev = applied.syncHeader.currentRevision;

    // Enable strict approval gate (without approving yet!)
    const strictOn = await daemon.store.configureProject({
      projectId: pid,
      expectedRevision: rev,
      actor: "cli_player",
      patch: { requireWebUiApproval: true },
    });
    rev = strictOn.state.record.revision;

    const assertInsideExportsDir = (filePath: string) => {
      const normFile = process.platform === "win32" ? path.resolve(filePath).toLowerCase() : path.resolve(filePath);
      const normExp = process.platform === "win32" ? exportsDir.toLowerCase() : exportsDir;
      assert.ok(
        normFile.startsWith(normExp + path.sep),
        `Expected diagnostic draft strictly inside ${exportsDir}, got ${filePath}`,
      );
    };

    // ==================== State 1: UNAPPROVED (NO_APPROVAL_BINDING) ====================
    // 1a. allowDiagnosticDraft=false -> BLOCKED
    await assert.rejects(
      async () =>
        await daemon.store.exportDelivery({
          projectId: pid,
          expectedRevision: rev,
          allowDiagnosticDraft: false,
        }),
      /APPROVAL_BINDING_INVALID:NO_APPROVAL_BINDING/,
    );

    // 1b. allowDiagnosticDraft=true -> MUST emit diagnostic_draft with _DRAFT.litematic inside exportsDir (NEVER verified_delivery!)
    const unapprovedDraft = await daemon.store.exportDelivery({
      projectId: pid,
      expectedRevision: rev,
      allowDiagnosticDraft: true,
    });
    assert.equal(unapprovedDraft.deliveryKind, "diagnostic_draft");
    assert.equal(unapprovedDraft.status, "diagnostic_draft");
    assert.equal(unapprovedDraft.deliveryEligible, false);
    assert.equal(unapprovedDraft.approvalValid, false);
    assert.ok(unapprovedDraft.draftReasons?.includes("APPROVAL_BINDING_INVALID:NO_APPROVAL_BINDING"));
    assert.match(path.basename(unapprovedDraft.litematicPath), /_DRAFT\.litematic$/);
    assertInsideExportsDir(unapprovedDraft.litematicPath);

    // 1c. allowDiagnosticDraft=true + external outputPath -> REJECTED!
    await assert.rejects(
      async () =>
        await daemon.store.exportDelivery({
          projectId: pid,
          expectedRevision: rev,
          allowDiagnosticDraft: true,
          outputPath: path.join(outsideDir, "escaped_unapproved.litematic"),
        }),
      /EXPORT_DIAGNOSTIC_PATH_ISOLATED/,
    );
    assert.equal(fs.existsSync(path.join(outsideDir, "escaped_unapproved.litematic")), false);

    // 1d. allowDiagnosticDraft=true + outputPath inside exportsDir WITHOUT _DRAFT suffix -> suffix FORCED to _DRAFT.litematic!
    const spoofedInside = await daemon.store.exportDelivery({
      projectId: pid,
      expectedRevision: rev,
      allowDiagnosticDraft: true,
      outputPath: path.join(exportsDir, "pretend_final.litematic"),
    });
    assert.equal(spoofedInside.deliveryKind, "diagnostic_draft");
    assert.equal(spoofedInside.status, "diagnostic_draft");
    assert.match(path.basename(spoofedInside.litematicPath), /pretend_final_DRAFT\.litematic$/);
    assert.equal(fs.existsSync(path.join(exportsDir, "pretend_final.litematic")), false);

    // 1e. MCP export_delivery(allowDiagnosticDraft=true) while unapproved MUST ALSO return diagnostic_draft!
    const mcpUnapprovedDraft = await callMcpTool(mcpUrl, "export_delivery", {
      projectId: pid,
      expectedRevision: rev,
      allowDiagnosticDraft: true,
    });
    assert.equal(mcpUnapprovedDraft.isError, false);
    assert.equal(mcpUnapprovedDraft.json.deliveryKind, "diagnostic_draft");
    assert.equal(mcpUnapprovedDraft.json.status, "diagnostic_draft");
    assert.match(String(mcpUnapprovedDraft.json.litematicPath), /_DRAFT\.litematic$/);

    // ==================== State 2: VALID APPROVAL ====================
    const approved = await daemon.store.approveDelivery({
      projectId: pid,
      expectedRevision: rev,
      actor: "cli_player",
      note: "Verified by player",
    });
    assert.equal(approved.approvalBindingStatus.valid, true);
    rev = approved.syncHeader.currentRevision;

    // 2a. allowDiagnosticDraft=false -> verified_delivery without _DRAFT
    const validNormal = await daemon.store.exportDelivery({
      projectId: pid,
      expectedRevision: rev,
      allowDiagnosticDraft: false,
    });
    assert.equal(validNormal.deliveryKind, "verified_delivery");
    assert.equal(validNormal.status, "verified_delivery");
    assert.equal(validNormal.deliveryEligible, true);
    assert.equal(validNormal.approvalValid, true);
    assert.equal(validNormal.draftReasons, undefined);
    assert.equal(path.basename(validNormal.litematicPath).includes("_DRAFT"), false);

    // 2b. allowDiagnosticDraft=true on validly approved build -> verified_delivery without _DRAFT
    const validWithFlag = await daemon.store.exportDelivery({
      projectId: pid,
      expectedRevision: rev,
      allowDiagnosticDraft: true,
    });
    assert.equal(validWithFlag.deliveryKind, "verified_delivery");
    assert.equal(validWithFlag.status, "verified_delivery");
    assert.equal(validWithFlag.deliveryEligible, true);
    assert.equal(validWithFlag.approvalValid, true);
    assert.equal(path.basename(validWithFlag.litematicPath).includes("_DRAFT"), false);

    // ==================== State 3: INVALIDATED APPROVAL AFTER GROUP TOGGLE ====================
    const toggled = await daemon.store.manageGroups({
      projectId: pid,
      action: "toggle",
      groupId: "grp/b",
      enabled: false,
      expectedRevision: rev,
      actor: "webui",
    });
    rev = (toggled.syncHeader as { currentRevision: number }).currentRevision;

    // 3a. allowDiagnosticDraft=false -> BLOCKED
    await assert.rejects(
      async () =>
        await daemon.store.exportDelivery({
          projectId: pid,
          expectedRevision: rev,
          allowDiagnosticDraft: false,
        }),
      /APPROVAL_BINDING_INVALID:ENABLED_GROUPS_CHANGED/,
    );

    // 3b. allowDiagnosticDraft=true -> MUST emit diagnostic_draft with _DRAFT.litematic inside exportsDir!
    const invalidatedDraft = await daemon.store.exportDelivery({
      projectId: pid,
      expectedRevision: rev,
      allowDiagnosticDraft: true,
    });
    assert.equal(invalidatedDraft.deliveryKind, "diagnostic_draft");
    assert.equal(invalidatedDraft.status, "diagnostic_draft");
    assert.equal(invalidatedDraft.deliveryEligible, false);
    assert.equal(invalidatedDraft.approvalValid, false);
    assert.ok(invalidatedDraft.draftReasons?.includes("APPROVAL_BINDING_INVALID:ENABLED_GROUPS_CHANGED"));
    assert.match(path.basename(invalidatedDraft.litematicPath), /_DRAFT\.litematic$/);
    assertInsideExportsDir(invalidatedDraft.litematicPath);

    // 3c. allowDiagnosticDraft=true + external outputPath when invalidated -> REJECTED!
    await assert.rejects(
      async () =>
        await daemon.store.exportDelivery({
          projectId: pid,
          expectedRevision: rev,
          allowDiagnosticDraft: true,
          outputPath: path.join(outsideDir, "escaped_invalidated.litematic"),
        }),
      /EXPORT_DIAGNOSTIC_PATH_ISOLATED/,
    );
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});
