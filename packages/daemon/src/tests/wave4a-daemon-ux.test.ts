import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { gzipSync, zipSync, zlibSync } from "fflate";
import * as NBT from "nbtify";
import {
  makeBlockState,
  PermissionCode,
  voxelIndex,
  VoxelPresence,
  type CanonicalVoxelIR,
  type ProjectId,
  type Size3,
  type Vec3,
} from "@renoblock/contracts";
import { readLitematic, writeLitematic } from "@renoblock/io";
import { RenoblockDaemonServer } from "../http-server.js";
import { describeLockReasonZh } from "../project-store.js";

const execFileAsync = promisify(execFile);
const CLI_DIST_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "cli.js");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeIrBuilder(size: Size3, origin: Vec3 = { x: 0, y: 0, z: 0 }) {
  const vol = size.x * size.y * size.z;
  const palette = [makeBlockState("minecraft:air")];
  const pMap = new Map<string, number>([["minecraft:air", 0]]);
  const presence = new Uint8Array(vol).fill(VoxelPresence.AIR);
  const paletteIndices = new Uint16Array(vol);
  const blockEntities: Array<{
    readonly pos: Vec3;
    readonly meta: {
      readonly id: string;
      readonly pos: Vec3;
      readonly isNonEmpty: boolean;
      readonly filledSlots?: number;
      readonly hasSignText: boolean;
    };
    readonly rawNbt: unknown;
  }> = [];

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
      regionName: "Wave4aTest",
      originalPosition: { ...origin },
      originalSignedSize: { ...size },
      negativeShift: { x: 0, y: 0, z: 0 },
      metadata: { Name: "Wave4aTest" },
    },
    sidecar: {
      blockEntities,
      entities: [],
      pendingBlockTicks: [],
      pendingFluidTicks: [],
    },
  };

  return { ir, set, blockEntities };
}

async function callMcpTool(
  endpointUrl: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{
  readonly isError: boolean;
  readonly json: Record<string, unknown>;
  readonly rawText: string;
}> {
  const transport = new StreamableHTTPClientTransport(new URL(endpointUrl));
  const client = new Client({ name: "wave4a-test-client", version: "0.1.0" });
  await client.connect(transport);
  try {
    const res = await client.callTool({ name, arguments: args });
    const items = Array.isArray(res.content) ? res.content : [];
    const textItem = items.find((c) => c.type === "text") as { type: "text"; text: string } | undefined;
    const rawText = textItem?.text ?? "";
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      json = { text: rawText };
    }
    return { isError: Boolean(res.isError), json, rawText };
  } finally {
    await client.close();
  }
}

function packMcaNonSpanningBlockStates(indices: readonly number[], paletteLength: number): BigInt64Array {
  assert.equal(indices.length, 4096);
  const bitsPerEntry = Math.max(4, Math.ceil(Math.log2(Math.max(2, paletteLength))));
  const entriesPerLong = Math.floor(64 / bitsPerEntry);
  const longCount = Math.ceil(4096 / entriesPerLong);
  const out = new BigInt64Array(longCount);
  let idx = 0;
  for (let li = 0; li < longCount; li++) {
    let word = 0n;
    for (let j = 0; j < entriesPerLong && idx < 4096; j++, idx++) {
      word |= BigInt(indices[idx]!) << BigInt(j * bitsPerEntry);
    }
    out[li] = BigInt.asIntN(64, word);
  }
  return out;
}

function makeMcaSection(
  sy: number,
  blocks: ReadonlyArray<{
    readonly lx: number;
    readonly ly: number;
    readonly lz: number;
    readonly Name: string;
    readonly Properties?: Record<string, string>;
  }>,
  fillBlock: { readonly Name: string; readonly Properties?: Record<string, string> } = {
    Name: "minecraft:air",
  },
): Record<string, unknown> {
  const palette: Array<{ Name: string; Properties?: Record<string, string> }> = [fillBlock];
  const paletteMap = new Map<string, number>();
  const keyOf = (b: { Name: string; Properties?: Record<string, string> }): string =>
    b.Properties
      ? `${b.Name}[${Object.keys(b.Properties)
          .sort()
          .map((k) => `${k}=${b.Properties![k]}`)
          .join(",")}]`
      : b.Name;
  paletteMap.set(keyOf(fillBlock), 0);

  const indices = new Array<number>(4096).fill(0);
  for (const b of blocks) {
    const entry = b.Properties ? { Name: b.Name, Properties: b.Properties } : { Name: b.Name };
    const k = keyOf(entry);
    let pIdx = paletteMap.get(k);
    if (pIdx === undefined) {
      pIdx = palette.length;
      palette.push(entry);
      paletteMap.set(k, pIdx);
    }
    indices[b.ly * 256 + b.lz * 16 + b.lx] = pIdx;
  }

  const blockStates: Record<string, unknown> = { palette };
  if (palette.length > 1) {
    blockStates.data = packMcaNonSpanningBlockStates(indices, palette.length);
  }
  return { Y: new NBT.Int8(sy), block_states: blockStates };
}

async function buildSyntheticMcaBuffer(
  slots: ReadonlyArray<{ readonly lx: number; readonly lz: number; readonly nbt: Record<string, unknown> }>,
): Promise<Buffer> {
  const header = Buffer.alloc(8192);
  const sectorChunks: Buffer[] = [];
  let nextSector = 2;

  for (const slot of slots) {
    const slotIdx = slot.lx + slot.lz * 32;
    const rawNbt = await NBT.write(slot.nbt as unknown as NBT.RootTagLike, {
      endian: "big",
      compression: null,
      bedrockLevel: false,
      rootName: "",
    });
    const compressed = zlibSync(rawNbt);
    const bodyBuf = Buffer.alloc(5 + compressed.byteLength);
    bodyBuf.writeUInt32BE(compressed.byteLength + 1, 0);
    bodyBuf[4] = 2;
    Buffer.from(compressed).copy(bodyBuf, 5);

    const sectors = Math.max(1, Math.ceil(bodyBuf.length / 4096));
    const padded = Buffer.alloc(sectors * 4096);
    bodyBuf.copy(padded, 0);

    const loc = ((nextSector & 0xffffff) << 8) | (sectors & 0xff);
    header.writeUInt32BE(loc >>> 0, slotIdx * 4);
    header.writeUInt32BE(1700000000 >>> 0, 4096 + slotIdx * 4);
    sectorChunks.push(padded);
    nextSector += sectors;
  }

  return Buffer.concat([header, ...sectorChunks]);
}

async function writeSyntheticLevelDat(worldDir: string, levelName: string): Promise<void> {
  const nbt = {
    Data: {
      LevelName: levelName,
      DataVersion: new NBT.Int32(4671),
      Version: {
        Id: new NBT.Int32(4671),
        Name: "1.21.11",
        Series: "main",
        Snapshot: new NBT.Int8(0),
      },
    },
  };
  const raw = await NBT.write(nbt as unknown as NBT.RootTagLike, {
    endian: "big",
    compression: null,
    bedrockLevel: false,
    rootName: "",
  });
  fs.writeFileSync(path.join(worldDir, "level.dat"), gzipSync(raw));
}

function makeSolid1x1Png(r: number, g: number, b: number): Uint8Array {
  // Valid 1x1 RGB PNG generated with deterministic CRC/zlib (no external deps needed beyond fflate)
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Uint8Array): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array): Buffer => {
    const typeBuf = Buffer.from(type, "ascii");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([typeBuf, Buffer.from(data)]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([lenBuf, body, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const idat = zlibSync(new Uint8Array([0, r, g, b]));
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", ihdr),
      chunk("IDAT", idat),
      chunk("IEND", new Uint8Array(0)),
    ]),
  );
}

test("Wave 4A (1): Exact 9 MCP tools, strip <4KB, pack_blocks auto-select, query clusterSummary, point allowedOps+humanLabel & compact overview sections", async () => {
  const tmpHome = makeTempDir("rb-w4a-queries-");
  const daemon = new RenoblockDaemonServer({
    homeDir: tmpHome,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });

  try {
    const info = await daemon.start();
    const mcpUrl = `http://127.0.0.1:${info.port}/mcp?client=agy&images=path`;

    // 1. Exact 9 MCP tools guardrail (< 10)
    const transport = new StreamableHTTPClientTransport(new URL(mcpUrl));
    const client = new Client({ name: "w4a-tools-check", version: "0.1.0" });
    await client.connect(transport);
    const listed = await client.listTools();
    await client.close();
    assert.equal(listed.tools.length, 9, `MCP tool count MUST remain strictly 9, got ${listed.tools.length}`);

    // Build a 6x6x40 hull strip with glass window spans, stone wall, oak stairs, piston + QC neighbor, and chest
    const b = makeIrBuilder({ x: 6, y: 6, z: 40 });
    for (let z = 0; z < 40; z++) {
      for (let x = 0; x < 6; x++) {
        b.set(x, 0, z, "minecraft:stone");
      }
      b.set(1, 1, z, "minecraft:stone_bricks");
      b.set(1, 2, z, "minecraft:stone_bricks");
      b.set(1, 3, z, "minecraft:stone_bricks");
    }
    // Two separate glass window segments on Y=2 and one on Y=3
    for (let z = 4; z <= 8; z++) b.set(1, 2, z, "minecraft:glass");
    for (let z = 14; z <= 19; z++) b.set(1, 2, z, "minecraft:glass");
    for (let z = 4; z <= 8; z++) b.set(1, 3, z, "minecraft:glass");
    // Decorative/mechanical piston at (3,1,10) with adjacent stone (ORANGE_RESKIN) and stair (YELLOW qc_stair_reskin)
    b.set(3, 1, 10, "minecraft:piston", { facing: "up", extended: "false" });
    b.set(4, 1, 10, "minecraft:stone");
    b.set(2, 1, 10, "minecraft:oak_stairs", { facing: "east", half: "bottom", shape: "straight", waterlogged: "false" });

    const schemPath = path.join(tmpHome, "hull_strip.litematic");
    fs.writeFileSync(schemPath, await writeLitematic(b.ir));

    // Upload a custom resource pack overriding chiseled_stone_bricks & glass with bright neon cyan to test pack_blocks auto-select
    const packZip = zipSync({
      "pack.mcmeta": new TextEncoder().encode(JSON.stringify({ pack: { pack_format: 46, description: "neon" } })),
      "assets/minecraft/textures/block/glass.png": makeSolid1x1Png(0, 255, 255),
      "assets/minecraft/textures/block/stone_bricks.png": makeSolid1x1Png(255, 0, 255),
    });
    const packPath = path.join(tmpHome, "neon_pack.zip");
    fs.writeFileSync(packPath, packZip);

    const created = await callMcpTool(mcpUrl, "projects", {
      action: "create",
      schematicPath: schemPath,
      displayName: "波段测试舰壳",
      customPackPaths: [packPath],
      skipRender: true,
    });
    assert.equal(created.isError, false, created.rawText);
    const projectId = String(created.json.projectId) as ProjectId;

    // 2. inspect_space(mode="strip") on full 40x6x6 strip -> strictly < 4 KB with aligned B/L!
    const stripRes = await callMcpTool(mcpUrl, "inspect_space", {
      projectId,
      mode: "strip",
      bbox: { min: { x: 0, y: 0, z: 0 }, max: { x: 5, y: 5, z: 39 } },
      along: "z",
      sliceMode: "both",
    });
    assert.equal(stripRes.isError, false, stripRes.rawText);
    const table = String(stripRes.json.table ?? "");
    assert.ok(table.includes("Legend:"), "strip must include shared top legend");
    assert.ok(table.includes("Y0(") && table.includes("Y2("), "strip must align Y columns side-by-side");
    assert.ok(table.includes("/"), "strip sliceMode=both must show B/L side by side");
    assert.ok(
      Buffer.byteLength(table, "utf8") < 4096,
      `40x6x6 strip table MUST stay < 4 KB, got ${Buffer.byteLength(table, "utf8")} bytes`,
    );
    const stripDataOnly = { ...stripRes.json };
    delete stripDataOnly.syncHeader;
    assert.ok(
      Buffer.byteLength(JSON.stringify(stripDataOnly), "utf8") < 4096,
      `40x6x6 strip payload MUST stay < 4 KB, got ${Buffer.byteLength(JSON.stringify(stripDataOnly), "utf8")} bytes`,
    );

    // 3. inspect_space(mode="pack_blocks") with OMITTED blockIds[] & empty blockIds: [] succeeds!
    const packOmit = await callMcpTool(mcpUrl, "inspect_space", {
      projectId,
      mode: "pack_blocks",
    });
    assert.equal(packOmit.isError, false, packOmit.rawText);
    assert.equal(packOmit.json.autoSelected, true);
    const autoBlocks = packOmit.json.blocks as Array<{ blockId: string }>;
    assert.ok(autoBlocks.length >= 3 && autoBlocks.length <= 24, `Expected 3..24 auto blocks, got ${autoBlocks.length}`);
    assert.ok(autoBlocks.some((blk) => blk.blockId === "minecraft:stone_bricks"));

    const packEmpty = await callMcpTool(mcpUrl, "inspect_space", {
      projectId,
      mode: "pack_blocks",
      blockIds: [],
    });
    assert.equal(packEmpty.isError, false, packEmpty.rawText);
    assert.equal(packEmpty.json.autoSelected, true);

    // 4. inspect_space(mode="query", clusterSummary: true) groups matched coords by Y into contiguous spans!
    const qCluster = await callMcpTool(mcpUrl, "inspect_space", {
      projectId,
      mode: "query",
      blockIds: ["minecraft:glass"],
      clusterSummary: true,
    });
    assert.equal(qCluster.isError, false, qCluster.rawText);
    assert.equal(qCluster.json.clusterSummary, true);
    assert.equal(qCluster.json.matchesByBlock, undefined, "clusterSummary should not dump hundreds of flat tuples");
    const clusters = qCluster.json.clustersByBlock as Record<
      string,
      {
        totalCount: number;
        byY: Record<string, Array<{ axis: string; fixed: number; start: number; end: number; count: number; label: string }>>;
        summaryLines: string[];
      }
    >;
    const glassCluster = clusters["minecraft:glass"];
    assert.ok(glassCluster);
    assert.equal(glassCluster.totalCount, 16); // 5 + 6 on Y=2, 5 on Y=3
    assert.equal(glassCluster.byY["2"]?.length, 2);
    assert.equal(glassCluster.byY["2"]?.[0]?.start, 4);
    assert.equal(glassCluster.byY["2"]?.[0]?.end, 8);
    assert.equal(glassCluster.byY["2"]?.[0]?.count, 5);
    assert.equal(glassCluster.byY["2"]?.[1]?.start, 14);
    assert.equal(glassCluster.byY["2"]?.[1]?.end, 19);
    assert.equal(glassCluster.byY["2"]?.[1]?.count, 6);
    assert.equal(glassCluster.byY["3"]?.length, 1);

    // 5. inspect_space(mode="point") enriches lock with allowedOps + plain-Chinese humanLabel!
    const ptRes = await callMcpTool(mcpUrl, "inspect_space", {
      projectId,
      mode: "point",
      points: [
        [3, 1, 10], // RED piston -> ["none"]
        [4, 1, 10], // ORANGE_RESKIN stone next to piston -> ["reskin_solid_only"]
        [2, 1, 10], // YELLOW qc_stair_reskin -> ["reskin_same_shape"]
        [1, 1, 0],  // GREEN stone_bricks -> ["set","clear","reskin"]
      ],
    });
    assert.equal(ptRes.isError, false, ptRes.rawText);
    const pts = ptRes.json.points as Array<{
      lock: { level: string; allowedOps: string[]; humanLabel: string };
    }>;
    assert.deepEqual(pts[0]?.lock.allowedOps, ["none"]);
    assert.ok(pts[0]?.lock.humanLabel.length > 0);
    assert.deepEqual(pts[1]?.lock.allowedOps, ["reskin_solid_only"]);
    assert.deepEqual(pts[2]?.lock.allowedOps, ["reskin_same_shape"]);
    assert.deepEqual(pts[3]?.lock.allowedOps, ["set", "clear", "reskin"]);

    // 6. projects(action="overview", sections: ["sync","zones","annotations"]) stays compact & includes workspaceScriptInSync + settingsOrigin + handoffSummary
    const ovPartial = await callMcpTool(mcpUrl, "projects", {
      action: "overview",
      projectId,
      sections: ["sync", "zones", "annotations"],
    });
    assert.equal(ovPartial.isError, false, ovPartial.rawText);
    assert.equal(ovPartial.json.compactSkeleton, undefined, "partial overview MUST omit 30KB compactSkeleton");
    assert.equal(ovPartial.json.workspaceScriptInSync, true);
    assert.deepEqual(ovPartial.json.settingsOrigin, {
      buildProfile: "system_default",
      survivalFilter: "system_default",
      edgePolicy: "system_default",
    });
    assert.ok(ovPartial.json.handoffSummary && typeof ovPartial.json.handoffSummary === "object");
    assert.ok(
      Buffer.byteLength(ovPartial.rawText, "utf8") < 2048,
      `Partial overview should stay compact (<2KB), got ${Buffer.byteLength(ovPartial.rawText, "utf8")} bytes`,
    );

    // Player updates buildProfile & edgePolicy via WebUI REST -> settingsOrigin upgrades to player_confirmed!
    const bootRes = await fetch(`${daemon.baseUrl}/api/bootstrap`);
    const boot = (await bootRes.json()) as { csrfToken: string };
    const cfgRes = await fetch(`${daemon.baseUrl}/api/projects/${projectId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Renoblock-Csrf": boot.csrfToken },
      body: JSON.stringify({
        expectedRevision: 1,
        buildProfile: "creative_landmark",
        edgePolicy: "standalone_framed",
      }),
    });
    assert.equal(cfgRes.status, 200);
    const ovAfterCfg = await callMcpTool(mcpUrl, "projects", {
      action: "overview",
      projectId,
      sections: ["sync"],
    });
    assert.deepEqual(ovAfterCfg.json.settingsOrigin, {
      buildProfile: "player_confirmed",
      survivalFilter: "system_default",
      edgePolicy: "player_confirmed",
    });
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Wave 4A (2): Rollback restores workspace/*.mjs & activePlanId, failed script_apply keeps activeIteration pinned, soft propose_plan landmarks wait for player approval", async () => {
  const tmpHome = makeTempDir("rb-w4a-rollback-");
  const daemon = new RenoblockDaemonServer({
    homeDir: tmpHome,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });

  try {
    const info = await daemon.start();
    const mcpUrl = `http://127.0.0.1:${info.port}/mcp?client=agy&images=path`;
    const boot = (await (await fetch(`${daemon.baseUrl}/api/bootstrap`)).json()) as { csrfToken: string };

    const b = makeIrBuilder({ x: 9, y: 6, z: 9 });
    for (let x = 0; x < 9; x++) {
      for (let z = 0; z < 9; z++) b.set(x, 0, z, "minecraft:stone");
    }
    b.set(4, 1, 4, "minecraft:oak_planks");
    const bytes = await writeLitematic(b.ir);

    // Upload via WebUI so recommendedScriptPath lives inside `<projectDir>/workspace/renoblock_<id>.mjs`
    const upRes = await fetch(`${daemon.baseUrl}/api/projects/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Renoblock-Csrf": boot.csrfToken,
        "X-Renoblock-Filename": encodeURIComponent("rollback_test.litematic"),
      },
      body: bytes,
    });
    assert.equal(upRes.status, 201);
    const upBody = (await upRes.json()) as { project: { record: { projectId: ProjectId; revision: number } } };
    const projectId = upBody.project.record.projectId;
    let rev = upBody.project.record.revision;

    // 1. Soft propose_plan registeredLandmarks MUST NOT lock zoneRules while status === "proposed"!
    const plan1Res = await callMcpTool(mcpUrl, "propose_plan", {
      projectId,
      expectedRevision: rev,
      summary: "Plan 1 with soft candidate landmark",
      preserveLineage: true,
      recycledAnchors: ["minecraft:stone"],
      contrastTrimBlocks: ["minecraft:stone_bricks"],
      plannedGroups: [{ groupId: "grp/v1", description: "Version 1" }],
      registeredLandmarks: [
        {
          label: "Candidate Pillar",
          bounds: { min: { x: 4, y: 1, z: 4 }, max: { x: 4, y: 2, z: 4 } },
          protection: "strict",
        },
      ],
    });
    assert.equal(plan1Res.isError, false, plan1Res.rawText);
    const plan1Id = String((plan1Res.json.plan as { planId: string }).planId);
    rev = (plan1Res.json.syncHeader as { currentRevision: number }).currentRevision;
    assert.equal(
      daemon.store.getPersistedProject(projectId).record.zoneRules.length,
      0,
      "propose_plan guessed registeredLandmarks MUST NOT auto-write permanent locks into zoneRules!",
    );

    // Verify (4,1,4) is still GREEN before player approves plan1
    const ptBeforeApprove = await callMcpTool(mcpUrl, "inspect_space", {
      projectId,
      mode: "point",
      points: [[4, 1, 4]],
    });
    assert.equal(
      ((ptBeforeApprove.json.points as Array<{ lock: { level: string } }>)[0])?.lock.level,
      "GREEN",
    );

    // Write script v1 into workspace/renoblock_<id>.mjs and apply iter #1
    const wsScriptPath = daemon.store.getRecommendedScriptPath(daemon.store.getPersistedProject(projectId));
    const scriptV1 = `export function renovate(ctx) {\n  ctx.inGroup("grp/v1", () => { ctx.set(2, 1, 2, "minecraft:stone_bricks"); });\n}\n`;
    fs.writeFileSync(wsScriptPath, scriptV1, "utf8");
    const it1 = await callMcpTool(mcpUrl, "script_apply", {
      projectId,
      expectedRevision: rev,
      scriptPath: wsScriptPath,
      skipRender: true,
    });
    assert.equal(it1.json.ok, true, it1.rawText);
    rev = (it1.json.syncHeader as { currentRevision: number }).currentRevision;
    assert.equal(daemon.store.getPersistedProject(projectId).activeIteration, 1);

    // 2. Propose plan2, edit workspace script to v2, apply iter #2
    const plan2Res = await callMcpTool(mcpUrl, "propose_plan", {
      projectId,
      expectedRevision: rev,
      summary: "Plan 2 rejected expansion",
      preserveLineage: true,
      recycledAnchors: [],
      contrastTrimBlocks: [],
      plannedGroups: [{ groupId: "grp/v2", description: "Version 2" }],
    });
    const plan2Id = String((plan2Res.json.plan as { planId: string }).planId);
    rev = (plan2Res.json.syncHeader as { currentRevision: number }).currentRevision;
    assert.equal(daemon.store.getPersistedProject(projectId).activePlanId, plan2Id);

    const scriptV2 = `export function renovate(ctx) {\n  ctx.inGroup("grp/v2", () => { ctx.set(6, 1, 6, "minecraft:oak_planks"); });\n}\n`;
    fs.writeFileSync(wsScriptPath, scriptV2, "utf8");
    const it2 = await callMcpTool(mcpUrl, "script_apply", {
      projectId,
      expectedRevision: rev,
      scriptPath: wsScriptPath,
      skipRender: true,
    });
    assert.equal(it2.json.ok, true, it2.rawText);
    rev = (it2.json.syncHeader as { currentRevision: number }).currentRevision;
    assert.equal(daemon.store.getPersistedProject(projectId).activeIteration, 2);

    // 3. Failed script_apply MUST NOT move activeIteration onto the failed iteration (keeps activeIteration === 2) + returns compact errors & humanLabel!
    const failedScript = `export function renovate(ctx) {\n  ctx.inGroup("grp/bad", () => {\n    ctx.set(3, 4, 3, "minecraft:stone");\n    ctx.set(1, 1, 1, "minecraft:fake_neon_brick");\n  });\n}\n`;
    const itBad = await callMcpTool(mcpUrl, "script_apply", {
      projectId,
      expectedRevision: rev,
      scriptSource: failedScript,
      skipRender: true,
    });
    assert.equal(itBad.json.ok, false);
    assert.equal(itBad.json.activeIterationKept, 2);
    assert.equal(
      daemon.store.getPersistedProject(projectId).activeIteration,
      2,
      "Failed script_apply MUST keep activeIteration pinned to last working iteration #2!",
    );
    const errorsCompact = itBad.json.errorsCompact as Array<{ humanLabel: string; count: number; samples: string[] }>;
    assert.ok(Array.isArray(errorsCompact) && errorsCompact.length >= 1, "errorsCompact must be populated on failure");
    assert.ok(errorsCompact.every((e) => typeof e.humanLabel === "string" && e.humanLabel.length > 0));
    const regs = (itBad.json.auditSummary as { newRegressions: Array<{ humanLabel?: string }> }).newRegressions;
    assert.ok(regs.every((r) => typeof r.humanLabel === "string" && r.humanLabel.length > 0));
    rev = (itBad.json.syncHeader as { currentRevision: number }).currentRevision;

    // 4. Modify workspace script on disk -> workspaceScriptInSync becomes false!
    const dirtyScript = `${scriptV2}// unsaved local tweak\n`;
    fs.writeFileSync(wsScriptPath, dirtyScript, "utf8");
    const driftOv = await callMcpTool(mcpUrl, "projects", {
      action: "overview",
      projectId,
      sections: ["sync"],
    });
    assert.equal(driftOv.json.workspaceScriptInSync, false, "Edited workspace script must report workspaceScriptInSync=false");

    // 5. Rollback to iteration #1 -> backs up dirty script to workspace/backups/, restores scriptV1 & plan1Id!
    const rb1 = await callMcpTool(mcpUrl, "script_history", {
      projectId,
      action: "rollback",
      iteration: 1,
      expectedRevision: rev,
    });
    assert.equal(rb1.isError, false, rb1.rawText);
    assert.equal(rb1.json.rolledBackToIteration, 1);
    assert.equal(rb1.json.activePlanId, plan1Id, "Rollback to iter #1 MUST restore activePlanId to plan1!");
    assert.equal(rb1.json.workspaceScriptInSync, true);
    assert.equal(fs.readFileSync(wsScriptPath, "utf8"), scriptV1, "Rollback MUST restore iter #1 script into workspace/*.mjs!");
    const backupPath = String(rb1.json.backupScriptPath ?? "");
    assert.ok(backupPath.includes("backups") && fs.existsSync(backupPath), "Modified script MUST be backed up to workspace/backups/");
    assert.equal(fs.readFileSync(backupPath, "utf8"), dirtyScript);
    rev = (rb1.json.syncHeader as { currentRevision: number }).currentRevision;

    // 6. Player explicitly approves plan1 -> NOW soft landmark promotes to zoneRules and locks (4,1,4) RED!
    const approveRes = await fetch(`${daemon.baseUrl}/api/projects/${projectId}/plans/${plan1Id}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Renoblock-Csrf": boot.csrfToken },
      body: JSON.stringify({ decision: "approved", feedback: "Keep candidate pillar locked" }),
    });
    assert.equal(approveRes.status, 200);
    const approvedJson = (await approveRes.json()) as { promotedLandmarksCount: number; syncHeader: { currentRevision: number } };
    assert.equal(approvedJson.promotedLandmarksCount, 1);
    assert.equal(daemon.store.getPersistedProject(projectId).record.zoneRules.length, 1);
    const ptAfterApprove = await callMcpTool(mcpUrl, "inspect_space", {
      projectId,
      mode: "point",
      points: [[4, 1, 4]],
    });
    assert.equal(
      ((ptAfterApprove.json.points as Array<{ lock: { level: string } }>)[0])?.lock.level,
      "RED",
    );
    rev = approvedJson.syncHeader.currentRevision;

    // 7. Rollback to iteration 0 -> removes workspace script & clears activePlanId!
    const rb0 = await callMcpTool(mcpUrl, "script_history", {
      projectId,
      action: "rollback",
      iteration: 0,
      expectedRevision: rev,
    });
    assert.equal(rb0.isError, false, rb0.rawText);
    assert.equal(rb0.json.rolledBackToIteration, null);
    assert.equal(rb0.json.activePlanId, null);
    assert.equal(fs.existsSync(wsScriptPath), false, "Rollback to 0 MUST cleanly remove workspace/*.mjs");
    assert.equal(rb0.json.workspaceScriptInSync, true);
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Wave 4A (3): Player-only unlockDecorativeRedstone (MCP blocked!) + Independent ZoneAnnotation CRUD", async () => {
  const tmpHome = makeTempDir("rb-w4a-unlock-ann-");
  const daemon = new RenoblockDaemonServer({
    homeDir: tmpHome,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });

  try {
    const info = await daemon.start();
    const mcpUrl = `http://127.0.0.1:${info.port}/mcp?client=agy&images=path`;
    const boot = (await (await fetch(`${daemon.baseUrl}/api/bootstrap`)).json()) as { csrfToken: string };

    // Build containing a decorative piston at (2,1,2) AND a chest with items at (5,1,2) inside the same zone
    const b = makeIrBuilder({ x: 8, y: 5, z: 6 });
    for (let x = 0; x < 8; x++) {
      for (let z = 0; z < 6; z++) b.set(x, 0, z, "minecraft:stone");
    }
    b.set(2, 1, 2, "minecraft:piston", { facing: "up", extended: "false" });
    b.set(5, 1, 2, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
    b.blockEntities.push({
      pos: { x: 5, y: 1, z: 2 },
      meta: { id: "minecraft:chest", pos: { x: 5, y: 1, z: 2 }, isNonEmpty: true, filledSlots: 1, hasSignText: false },
      rawNbt: { id: "minecraft:chest", x: 5, y: 1, z: 2, Items: [{ Slot: 0, id: "minecraft:diamond", count: 1 }] },
    });
    const schemPath = path.join(tmpHome, "piston_and_chest.litematic");
    fs.writeFileSync(schemPath, await writeLitematic(b.ir));

    const created = await callMcpTool(mcpUrl, "projects", {
      action: "create",
      schematicPath: schemPath,
      skipRender: true,
    });
    const projectId = String(created.json.projectId) as ProjectId;
    let rev = (created.json.syncHeader as { currentRevision: number }).currentRevision;

    // 1. MCP AI host attempting unlockDecorativeRedstone: true MUST fail with FORBIDDEN_PLAYER_ONLY_SETTING!
    const mcpUnlockAttempt = await callMcpTool(mcpUrl, "projects", {
      action: "configure",
      projectId,
      expectedRevision: rev,
      zoneRules: [
        {
          id: "ai_cheat_unlock",
          label: "AI cheat",
          bounds: { min: { x: 1, y: 1, z: 1 }, max: { x: 6, y: 2, z: 4 } },
          intensity: "light_remodel",
          unlockDecorativeRedstone: true,
        },
      ],
    });
    assert.equal(mcpUnlockAttempt.isError, true);
    assert.match(mcpUnlockAttempt.rawText, /FORBIDDEN_PLAYER_ONLY_SETTING/);

    // 2. Player enables unlockDecorativeRedstone: true via WebUI REST -> piston unlocks to GREEN while chest stays RED!
    const playerUnlock = await fetch(`${daemon.baseUrl}/api/projects/${projectId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Renoblock-Csrf": boot.csrfToken },
      body: JSON.stringify({
        expectedRevision: rev,
        zoneRules: [
          {
            id: "desk_zone",
            label: "Decorative computer desks",
            bounds: { min: { x: 1, y: 1, z: 1 }, max: { x: 6, y: 2, z: 4 } },
            intensity: "light_remodel",
            unlockDecorativeRedstone: true,
          },
        ],
      }),
    });
    assert.equal(playerUnlock.status, 200);
    const unlockedJson = (await playerUnlock.json()) as { syncHeader: { currentRevision: number } };
    rev = unlockedJson.syncHeader.currentRevision;

    const ptCheck = await callMcpTool(mcpUrl, "inspect_space", {
      projectId,
      mode: "point",
      points: [
        [2, 1, 2], // decorative piston -> unlocked GREEN with player_unlocked_decorative_redstone!
        [5, 1, 2], // chest container -> MUST stay RED!
      ],
    });
    const pts = ptCheck.json.points as Array<{ lock: { code: number; level: string; reason?: string } }>;
    assert.equal(pts[0]?.lock.code, PermissionCode.GREEN);
    assert.equal(pts[0]?.lock.reason, "player_unlocked_decorative_redstone");
    assert.equal(pts[1]?.lock.code, PermissionCode.RED, "Container chest MUST remain RED even inside unlockDecorativeRedstone zone!");

    // Script editing the unlocked decorative piston succeeds cleanly!
    const editPiston = await callMcpTool(mcpUrl, "script_apply", {
      projectId,
      expectedRevision: rev,
      skipRender: true,
      scriptSource: `export function renovate(ctx) { ctx.inGroup("desk/upgrade", () => { ctx.set(2, 1, 2, "minecraft:polished_andesite"); }); }`,
    });
    assert.equal(editPiston.json.ok, true, editPiston.rawText);
    rev = (editPiston.json.syncHeader as { currentRevision: number }).currentRevision;

    // 3. Independent ZoneAnnotation CRUD via REST (strictly decoupled from zoneRules!)
    const zoneRulesBefore = daemon.store.getPersistedProject(projectId).record.zoneRules;

    // Missing CSRF -> 403
    const noCsrfAnn = await fetch(`${daemon.baseUrl}/api/projects/${projectId}/annotations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        bounds: { min: { x: 0, y: 1, z: 0 }, max: { x: 3, y: 3, z: 3 } },
        comment: "No CSRF",
      }),
    });
    assert.equal(noCsrfAnn.status, 403);

    // POST create
    const createAnnRes = await fetch(`${daemon.baseUrl}/api/projects/${projectId}/annotations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Renoblock-Csrf": boot.csrfToken },
      body: JSON.stringify({
        label: "左舷走廊",
        bounds: { min: { x: 0, y: 1, z: 0 }, max: { x: 3, y: 3, z: 3 } },
        quickTags: ["lighting", "keep_windows"],
        comment: "这段走廊偏暗，保留落地窗但补一点灯带",
      }),
    });
    assert.equal(createAnnRes.status, 201);
    const createdAnn = (await createAnnRes.json()) as { annotation: { id: string; comment: string }; syncHeader: { currentRevision: number } };
    const annId = createdAnn.annotation.id;
    assert.ok(annId.startsWith("ann_"));
    assert.deepEqual(
      daemon.store.getPersistedProject(projectId).record.zoneRules,
      zoneRulesBefore,
      "ZoneAnnotation CRUD MUST NOT mutate zoneRules!",
    );

    // GET list + overview visibility
    const getAnnRes = await fetch(`${daemon.baseUrl}/api/projects/${projectId}/annotations`);
    assert.equal(getAnnRes.status, 200);
    const getAnnJson = (await getAnnRes.json()) as { annotations: Array<{ id: string }> };
    assert.equal(getAnnJson.annotations.length, 1);

    const ovAnn = await callMcpTool(mcpUrl, "projects", {
      action: "overview",
      projectId,
      sections: ["sync", "annotations"],
    });
    assert.equal((ovAnn.json.annotations as Array<{ id: string }>).length, 1);
    assert.equal(
      ((ovAnn.json.syncHeader as { annotations?: Array<{ id: string }> }).annotations ?? []).length,
      1,
    );

    // PUT update
    const putAnnRes = await fetch(`${daemon.baseUrl}/api/projects/${projectId}/annotations/${annId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Renoblock-Csrf": boot.csrfToken },
      body: JSON.stringify({ comment: "已更新：优先暖色调隐形光源" }),
    });
    assert.equal(putAnnRes.status, 200);
    const putAnnJson = (await putAnnRes.json()) as { annotation: { comment: string } };
    assert.equal(putAnnJson.annotation.comment, "已更新：优先暖色调隐形光源");

    // DELETE
    const delAnnRes = await fetch(`${daemon.baseUrl}/api/projects/${projectId}/annotations/${annId}`, {
      method: "DELETE",
      headers: { "X-Renoblock-Csrf": boot.csrfToken },
    });
    assert.equal(delAnnRes.status, 200);
    const afterDel = await fetch(`${daemon.baseUrl}/api/projects/${projectId}/annotations`);
    assert.equal(((await afterDel.json()) as { annotations: unknown[] }).annotations.length, 0);
    assert.deepEqual(daemon.store.getPersistedProject(projectId).record.zoneRules, zoneRulesBefore);
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Wave 4A (4): One-click .mca world re-read (reconcile_live & accept-live WITHOUT liveSchematicPath) + render_view focusBounds/clipBounds/floorplan_cutaway & smart localized render", async () => {
  const tmpHome = makeTempDir("rb-w4a-world-render-");
  const worldDir = path.join(tmpHome, "world_live");
  fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
  const daemon = new RenoblockDaemonServer({
    homeDir: tmpHome,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });

  try {
    await writeSyntheticLevelDat(worldDir, "Wave4aLiveWorld");
    const writeWorldChunk = async (extraBlocks: Array<{ lx: number; ly: number; lz: number; Name: string }>) => {
      const blocks: Array<{ lx: number; ly: number; lz: number; Name: string }> = [];
      for (let x = 0; x < 8; x++) {
        for (let z = 0; z < 8; z++) {
          blocks.push({ lx: x, ly: 0, lz: z, Name: "minecraft:stone" });
        }
      }
      blocks.push(...extraBlocks);
      const chunkNbt = {
        DataVersion: new NBT.Int32(4671),
        xPos: new NBT.Int32(0),
        yPos: new NBT.Int32(0),
        zPos: new NBT.Int32(0),
        Status: "minecraft:full",
        sections: [makeMcaSection(0, blocks)],
        block_entities: [],
      };
      const mcaBuf = await buildSyntheticMcaBuffer([{ lx: 0, lz: 0, nbt: chunkNbt }]);
      fs.writeFileSync(path.join(worldDir, "region", "r.0.0.mca"), mcaBuf);
    };

    // 1. Initial world has stone floor at Y=0 inside [0..7, 0..5, 0..7]
    await writeWorldChunk([]);
    const info = await daemon.start();
    const mcpUrl = `http://127.0.0.1:${info.port}/mcp?client=agy&images=path`;
    const boot = (await (await fetch(`${daemon.baseUrl}/api/bootstrap`)).json()) as { csrfToken: string };

    const createdWorld = await callMcpTool(mcpUrl, "projects", {
      action: "create_from_world",
      worldDir,
      dimensionId: "minecraft:overworld",
      bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 7, y: 5, z: 7 } },
      skipRender: true,
    });
    assert.equal(createdWorld.isError, false, createdWorld.rawText);
    const worldProjId = String(createdWorld.json.projectId) as ProjectId;
    const mcaBytesBefore = Buffer.from(fs.readFileSync(path.join(worldDir, "region", "r.0.0.mca")));

    // 2. Simulate player hand-editing the live .mca world (placing oak_planks at world (3,1,3))!
    await writeWorldChunk([{ lx: 3, ly: 1, lz: 3, Name: "minecraft:oak_planks" }]);
    const mcaBytesAfterEdit = Buffer.from(fs.readFileSync(path.join(worldDir, "region", "r.0.0.mca")));
    assert.notDeepEqual(mcaBytesBefore, mcaBytesAfterEdit);

    // 3. Call inspect_space(mode="reconcile_live") with NO liveSchematicPath -> auto re-reads .mca world!
    const recRes = await callMcpTool(mcpUrl, "inspect_space", {
      projectId: worldProjId,
      mode: "reconcile_live",
    });
    assert.equal(recRes.isError, false, recRes.rawText);
    assert.equal(recRes.json.liveSourceKind, "world_mca");
    assert.equal(recRes.json.frameAligned, true);
    const handPos = recRes.json.protectedHandEditPositions as Vec3[];
    assert.ok(
      handPos.some((p) => p.x === 3 && p.y === 1 && p.z === 3),
      `Expected hand-edit (3,1,3) from live .mca re-read, got ${JSON.stringify(handPos)}`,
    );

    // Verify CLI `renoblock ledger reconcile --project <id>` works WITHOUT `--live` on a `.mca` world project!
    const cliRecOut = await execFileAsync(
      process.execPath,
      [CLI_DIST_PATH, "ledger", "reconcile", "--project", worldProjId, "--home", tmpHome],
      { timeout: 15_000 },
    );
    const cliRecJson = JSON.parse(cliRecOut.stdout) as { liveSourceKind?: string; frameAligned?: boolean };
    assert.equal(cliRecJson.liveSourceKind, "world_mca");
    assert.equal(cliRecJson.frameAligned, true);

    // 4. Call POST /api/projects/:id/ledger/accept-live with NO liveSchematicPath -> rebases hand-edit cleanly!
    const acceptRes = await fetch(`${daemon.baseUrl}/api/projects/${worldProjId}/ledger/accept-live`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Renoblock-Csrf": boot.csrfToken },
      body: JSON.stringify({ protectMode: "advisory", reason: "Player built workbench pillar" }),
    });
    assert.equal(acceptRes.status, 200, await acceptRes.clone().text());
    const acceptJson = (await acceptRes.json()) as { rebased: boolean; absorbedPositions: Vec3[] };
    assert.equal(acceptJson.rebased, true);
    assert.ok(acceptJson.absorbedPositions.some((p) => p.x === 3 && p.y === 1 && p.z === 3));

    // World .mca file itself was strictly read-only during re-read & rebase!
    assert.deepEqual(
      Buffer.from(fs.readFileSync(path.join(worldDir, "region", "r.0.0.mca"))),
      mcaBytesAfterEdit,
      "World .mca MUST stay strictly read-only!",
    );

    // Verify rebased working base now contains oak_planks at (3,1,3)
    const ptAfterRebase = await callMcpTool(mcpUrl, "inspect_space", {
      projectId: worldProjId,
      mode: "point",
      target: "base",
      points: [[3, 1, 3]],
    });
    assert.equal(
      ((ptAfterRebase.json.points as Array<{ blockId: string | null }>)[0])?.blockId,
      "minecraft:oak_planks",
    );

    // 5. render_view accepts focusBounds, clipBounds, and preset="floorplan_cutaway" + smart localized script_apply render on >40-block build!
    const bigB = makeIrBuilder({ x: 44, y: 8, z: 10 });
    for (let x = 0; x < 44; x++) {
      for (let z = 0; z < 10; z++) bigB.set(x, 0, z, "minecraft:stone");
    }
    const bigPath = path.join(tmpHome, "big_ship.litematic");
    fs.writeFileSync(bigPath, await writeLitematic(bigB.ir));
    const createdBig = await callMcpTool(mcpUrl, "projects", {
      action: "create",
      schematicPath: bigPath,
      skipRender: true,
    });
    const bigPid = String(createdBig.json.projectId) as ProjectId;
    const bigRev = (createdBig.json.syncHeader as { currentRevision: number }).currentRevision;

    const rvRes = await callMcpTool(mcpUrl, "render_view", {
      projectId: bigPid,
      layout: "grid",
      views: [
        {
          angle: "SE",
          focusBounds: { min: { x: 10, y: 0, z: 2 }, max: { x: 16, y: 4, z: 7 } },
          label: "Unclipped Focus",
        },
        {
          angle: "NW",
          clipBounds: { min: { x: 10, y: 0, z: 2 }, max: { x: 16, y: 4, z: 7 } },
          label: "Explicit Clip",
        },
        {
          preset: "floorplan_cutaway",
          focusBounds: { min: { x: 10, y: 1, z: 2 }, max: { x: 16, y: 3, z: 7 } },
        },
      ],
    });
    assert.equal(rvRes.isError, false, rvRes.rawText);
    assert.ok(Array.isArray(rvRes.json.imagePaths) && (rvRes.json.imagePaths as unknown[]).length >= 1);

    // Localized edit (<50% volume of >40-block build) triggers smartFocusedRender automatically!
    const smartApply = await callMcpTool(mcpUrl, "script_apply", {
      projectId: bigPid,
      expectedRevision: bigRev,
      skipRender: false,
      scriptSource: `export function renovate(ctx) { ctx.inGroup("bay/local", () => { ctx.set(20, 1, 5, "minecraft:stone_bricks"); ctx.set(21, 1, 5, "minecraft:stone_bricks"); }); }`,
    });
    assert.equal(smartApply.isError, false, smartApply.rawText);
    assert.equal(smartApply.json.ok, true);
    assert.equal(smartApply.json.smartFocusedRender, true);
    assert.ok(Array.isArray(smartApply.json.imagePaths) && (smartApply.json.imagePaths as unknown[]).length >= 1);

    // Confirm exported base after world rebase still parses cleanly
    const expWorld = await daemon.store.exportDelivery({
      projectId: worldProjId,
      expectedRevision: daemon.store.getPersistedProject(worldProjId).record.revision,
    });
    const reRead = await readLitematic(new Uint8Array(fs.readFileSync(expWorld.litematicPath)));
    assert.equal(
      reRead.palette[reRead.paletteIndices[voxelIndex(3, 1, 3, reRead.size)]!]?.blockId,
      "minecraft:oak_planks",
    );

    // 6. Verify exemplar_preview aggregates exceptions into exceptionsCompact with plain-Chinese humanLabel!
    const exB = makeIrBuilder({ x: 14, y: 5, z: 6 });
    for (let x = 0; x < 14; x++) {
      for (let z = 0; z < 6; z++) exB.set(x, 0, z, "minecraft:stone");
    }
    for (let x = 1; x <= 12; x++) {
      exB.set(x, 1, 2, "minecraft:stone");
      exB.set(x, 2, 2, "minecraft:stone");
    }
    // Target bay has an oak door at x=10 (y=1..2) -> exemplar trying to place glass there triggers door exception!
    exB.set(10, 1, 2, "minecraft:oak_door", { facing: "south", half: "lower", hinge: "left", open: "false", powered: "false" });
    exB.set(10, 2, 2, "minecraft:oak_door", { facing: "south", half: "upper", hinge: "left", open: "false", powered: "false" });
    const exPath = path.join(tmpHome, "exemplar_humanlabel.litematic");
    fs.writeFileSync(exPath, await writeLitematic(exB.ir));
    const exCreated = await callMcpTool(mcpUrl, "projects", { action: "create", schematicPath: exPath, skipRender: true });
    const exPid = String(exCreated.json.projectId) as ProjectId;
    const exRev = (exCreated.json.syncHeader as { currentRevision: number }).currentRevision;
    const exApply = await callMcpTool(mcpUrl, "script_apply", {
      projectId: exPid,
      expectedRevision: exRev,
      skipRender: true,
      scriptSource: `export function renovate(ctx) { ctx.inGroup("bay1", () => { ctx.set(2, 1, 2, "minecraft:glass"); ctx.set(2, 2, 2, "minecraft:glass"); }); }`,
    });
    assert.equal(exApply.json.ok, true);
    const exPrev = await callMcpTool(mcpUrl, "inspect_space", {
      projectId: exPid,
      mode: "exemplar_preview",
      exemplarBounds: { min: { x: 2, y: 1, z: 2 }, max: { x: 2, y: 2, z: 2 } },
      targetAnchor: { x: 10, y: 1, z: 2 },
    });
    assert.equal(exPrev.isError, false, exPrev.rawText);
    const exCompact = exPrev.json.exceptionsCompact as Array<{ humanLabel: string; count: number; samples: string[] }>;
    assert.ok(Array.isArray(exCompact) && exCompact.length >= 1, "exemplar_preview must populate exceptionsCompact");
    assert.ok(exCompact.every((e) => typeof e.humanLabel === "string" && e.humanLabel.length > 0 && e.samples.length >= 1));

    // Verify plain-Chinese labels for cross-worker Wave 4A lock reasons (decorative_piston_creative & enchanting_air_gap)
    assert.match(describeLockReasonZh("ORANGE_RESKIN", "decorative_piston_creative"), /活塞/);
    assert.match(describeLockReasonZh("YELLOW", "enchanting_air_gap"), /附魔台/);
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Wave 4B-fix: Backend smart-select supports same_block magic wand & enclosed room selection", async () => {
  const tmpHome = makeTempDir("rb-w4b-smart-select-");
  const daemon = new RenoblockDaemonServer({
    homeDir: tmpHome,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });

  try {
    const info = await daemon.start();
    const mcpUrl = `http://127.0.0.1:${info.port}/mcp?client=agy&images=path`;
    const boot = (await (await fetch(`${daemon.baseUrl}/api/bootstrap`)).json()) as { csrfToken: string };

    // Build two adjacent rooms separated by a wall + door, with a 3x2 glass window in Room A's front wall
    const b = makeIrBuilder({ x: 16, y: 7, z: 10 });
    for (let x = 1; x <= 14; x++) {
      for (let z = 1; z <= 8; z++) {
        b.set(x, 0, z, "minecraft:stone_bricks"); // floor
        b.set(x, 4, z, "minecraft:stone_bricks"); // roof
      }
    }
    for (let y = 1; y <= 3; y++) {
      for (let x = 1; x <= 14; x++) {
        b.set(x, y, 1, "minecraft:stone_bricks");
        b.set(x, y, 8, "minecraft:stone_bricks");
      }
      for (let z = 1; z <= 8; z++) {
        b.set(1, y, z, "minecraft:stone_bricks");
        b.set(8, y, z, "minecraft:stone_bricks"); // partition between Room A (x=2..7) and Room B (x=9..13)
        b.set(14, y, z, "minecraft:stone_bricks");
      }
    }
    // Door in partition at (8,1..2,4)
    b.set(8, 1, 4, "minecraft:oak_door", { facing: "east", half: "lower", hinge: "left", open: "false", powered: "false" });
    b.set(8, 2, 4, "minecraft:oak_door", { facing: "east", half: "upper", hinge: "left", open: "false", powered: "false" });
    // 3x2 glass window in Room A north wall at x=3..5, y=2..3, z=1
    for (let x = 3; x <= 5; x++) {
      b.set(x, 2, 1, "minecraft:light_blue_stained_glass");
      b.set(x, 3, 1, "minecraft:light_blue_stained_glass");
    }

    const schemPath = path.join(tmpHome, "rooms_and_window.litematic");
    fs.writeFileSync(schemPath, await writeLitematic(b.ir));
    const created = await callMcpTool(mcpUrl, "projects", {
      action: "create",
      schematicPath: schemPath,
      skipRender: true,
    });
    const projectId = String(created.json.projectId) as ProjectId;

    // 1. same_block magic wand on glass (4,2,1) selects ONLY the 3x2 glass window (6 voxels), stopping at stone frame!
    const wandRes = await fetch(`${daemon.baseUrl}/api/projects/${projectId}/smart-select`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Renoblock-Csrf": boot.csrfToken },
      body: JSON.stringify({ x: 4, y: 2, z: 1, normal: { x: 0, y: 0, z: -1 }, mode: "same_block", target: "base" }),
    });
    assert.equal(wandRes.status, 200);
    const wandJson = (await wandRes.json()) as {
      matched: boolean;
      blockId?: string;
      voxelCount?: number;
      bounds?: { min: Vec3; max: Vec3 };
      depthDirs?: string[];
    };
    assert.equal(wandJson.matched, true);
    assert.equal(wandJson.blockId, "minecraft:light_blue_stained_glass");
    assert.equal(wandJson.voxelCount, 6);
    assert.deepEqual(wandJson.bounds, { min: { x: 3, y: 2, z: 1 }, max: { x: 5, y: 3, z: 1 } });
    assert.deepEqual(wandJson.depthDirs, ["+z"]);

    // 2. room mode clicking Room A floor (4,0,4) selects ONLY Room A (x=1..8, y=0..4, z=1..8), stopping at the door & partition!
    const roomRes = await fetch(`${daemon.baseUrl}/api/projects/${projectId}/smart-select`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Renoblock-Csrf": boot.csrfToken },
      body: JSON.stringify({ x: 4, y: 0, z: 4, normal: { x: 0, y: 1, z: 0 }, mode: "room", target: "base" }),
    });
    assert.equal(roomRes.status, 200);
    const roomJson = (await roomRes.json()) as { matched: boolean; bounds?: { min: Vec3; max: Vec3 }; voxelCount?: number };
    assert.equal(roomJson.matched, true);
    assert.deepEqual(roomJson.bounds, { min: { x: 1, y: 0, z: 1 }, max: { x: 8, y: 4, z: 8 } });
    assert.equal(roomJson.voxelCount, 6 * 3 * 6); // 108 interior air voxels in Room A!

    // 3. room mode clicking outdoors on roof top (4,4,4) returns matched=false OUTDOOR_OR_UNENCLOSED
    const outRes = await fetch(`${daemon.baseUrl}/api/projects/${projectId}/smart-select`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Renoblock-Csrf": boot.csrfToken },
      body: JSON.stringify({ x: 4, y: 4, z: 4, normal: { x: 0, y: 1, z: 0 }, mode: "room", target: "base" }),
    });
    assert.equal(outRes.status, 200);
    const outJson = (await outRes.json()) as { matched: boolean; reason?: string };
    assert.equal(outJson.matched, false);
    assert.equal(outJson.reason, "OUTDOOR_OR_UNENCLOSED");
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
