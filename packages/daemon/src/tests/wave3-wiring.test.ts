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
import { gzipSync, zlibSync } from "fflate";
import * as NBT from "nbtify";
import {
  makeBlockState,
  PermissionCode,
  voxelIndex,
  VoxelPresence,
  type Bounds3,
  type CanonicalVoxelIR,
  type GroupedPatchArtifact,
  type Size3,
  type Vec3,
} from "@renoblock/contracts";
import { computeTopologicalPermissionMask, settleIndirectConnections } from "@renoblock/core";
import { loadMc12111Snapshot, readLitematic, writeLitematic } from "@renoblock/io";
import { RenoblockDaemonServer } from "../http-server.js";
import { checkWorldWindowBudget, ProjectStore } from "../project-store.js";

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_DIST_PATH = path.resolve(THIS_DIR, "..", "cli.js");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeIrBuilder(size: Size3, origin: Vec3 = { x: 0, y: 0, z: 0 }) {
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
      regionName: "Wave3WiringTest",
      originalPosition: { ...origin },
      originalSignedSize: { ...size },
      negativeShift: { x: 0, y: 0, z: 0 },
      metadata: { Name: "Wave3WiringTest" },
    },
    sidecar: {
      blockEntities: [],
      entities: [],
      pendingBlockTicks: [],
      pendingFluidTicks: [],
    },
  };

  return { ir, set };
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
  return {
    Y: new NBT.Int8(sy),
    block_states: blockStates,
  };
}

async function buildSyntheticMcaBuffer(
  slots: ReadonlyArray<{
    readonly lx: number;
    readonly lz: number;
    readonly nbt: Record<string, unknown>;
  }>,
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
    bodyBuf[4] = 2; // zlib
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

function resolveLocalRealWorld(worldName: string): string | null {
  const direct = path.resolve(process.cwd(), "temp/存档或建筑", worldName);
  if (fs.existsSync(direct)) return direct;
  const dotGit = path.resolve(process.cwd(), ".git");
  if (fs.existsSync(dotGit) && fs.statSync(dotGit).isFile()) {
    const text = fs.readFileSync(dotGit, "utf8").trim();
    const match = /^gitdir:\s*(.+)$/m.exec(text);
    if (match) {
      const gitDir = path.resolve(process.cwd(), match[1]!.trim());
      const mainRepo = path.resolve(gitDir, "../../..");
      const viaMain = path.resolve(mainRepo, "temp/存档或建筑", worldName);
      if (fs.existsSync(viaMain)) return viaMain;
    }
  }
  return null;
}

async function connectMcp(baseUrl: string, clientName = "test"): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp?client=${clientName}&images=path`));
  const client = new Client({ name: "wave3-wiring-test", version: "0.1.0" });
  await client.connect(transport);
  return client;
}

function parseMcpJson(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const items = result.content as Array<{ type: string; text?: string }>;
  const firstText = items.find((i) => i.type === "text")?.text ?? "{}";
  return JSON.parse(firstText) as Record<string, unknown>;
}

// ============================================================================
// Test 1: EXACT 9 MCP Tools Guardrail (< 10)
// ============================================================================

test("MCP server exposes EXACTLY 9 tools (< 10 hard guardrail)", async () => {
  const homeDir = makeTempDir("rb-w3-mcp9-");
  const daemon = new RenoblockDaemonServer({
    homeDir,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });
  await daemon.start();
  const mcp = await connectMcp(daemon.baseUrl, "w3-mcp9");
  try {
    const listed = await mcp.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    assert.equal(listed.tools.length, 9, `Expected exact 9 MCP tools, got ${listed.tools.length}: ${names.join(", ")}`);
    assert.deepEqual(names, [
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
  } finally {
    await mcp.close();
    await daemon.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// Test 2: P1-01 + P1-02 + P1-03 + P0-01 — World Scan, Budget Guard, UNSET Reject,
//         Clean Window Create + Automatic Out-of-Box RED Lock Injection + CLI
// ============================================================================

test("P1-01/02/03 & P0-01: scan_world, budget guard, UNSET rejection, and out-of-box vertical wall+observer RED lock injection", async () => {
  const homeDir = makeTempDir("rb-w3-world-home-");
  const worldDir = makeTempDir("rb-w3-world-save-");
  const daemon = new RenoblockDaemonServer({
    homeDir,
    port: 0,
    writeDaemonInfo: true,
    disableBrowserRender: true,
  });
  await daemon.start();
  const mcp = await connectMcp(daemon.baseUrl, "w3-world");

  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeSyntheticLevelDat(worldDir, "SyntheticSignalWorld");

    // Chunk (0,0) = full chunk containing:
    //   - Solid stone floor at Y=64 across x=0..15, z=0..15
    //   - A vertical cobblestone_wall signal column at world (x=5, z=5) spanning Y=55..67:
    //       * Inside our cropped window Y=64..67 -> ONLY 4 wall blocks (too short for in-box 6-block rule!)
    //       * Below the window Y=55..63 -> 9 wall blocks extending down to an observer at (4, 56, 5) facing west (watching (5, 56, 5))!
    // Chunk (1,0) = intentionally MISSING from r.0.0.mca so crossing x>=16 yields VoxelPresence.UNSET!
    const sec3Blocks: Array<{ lx: number; ly: number; lz: number; Name: string; Properties?: Record<string, string> }> = [];
    // Section Y=3 covers world Y=48..63: wall at (5, Y=55..63, 5) + observer at (4, Y=56, 5) facing west -> watching +X (5,56,5)
    for (let wy = 55; wy <= 63; wy++) {
      sec3Blocks.push({
        lx: 5,
        ly: wy - 48,
        lz: 5,
        Name: "minecraft:cobblestone_wall",
        Properties: { east: "none", north: "none", south: "none", up: "true", waterlogged: "false", west: "none" },
      });
    }
    sec3Blocks.push({
      lx: 4,
      ly: 56 - 48,
      lz: 5,
      Name: "minecraft:observer",
      Properties: { facing: "west", powered: "false" },
    });

    const sec4Blocks: Array<{ lx: number; ly: number; lz: number; Name: string; Properties?: Record<string, string> }> = [];
    // Section Y=4 covers world Y=64..79: floor at Y=64, 4-block wall stub at (5, Y=64..67, 5), oak planks at (8,65,8)
    for (let z = 0; z < 16; z++) {
      for (let x = 0; x < 16; x++) {
        if (x === 5 && z === 5) continue;
        sec4Blocks.push({ lx: x, ly: 0, lz: z, Name: "minecraft:stone" });
      }
    }
    for (let wy = 64; wy <= 67; wy++) {
      sec4Blocks.push({
        lx: 5,
        ly: wy - 64,
        lz: 5,
        Name: "minecraft:cobblestone_wall",
        Properties: { east: "none", north: "none", south: "none", up: "true", waterlogged: "false", west: "none" },
      });
    }
    sec4Blocks.push({ lx: 8, ly: 1, lz: 8, Name: "minecraft:oak_planks" });
    sec4Blocks.push({ lx: 9, ly: 1, lz: 8, Name: "minecraft:oak_planks" });

    const chunk00 = {
      DataVersion: new NBT.Int32(4671),
      Status: "minecraft:full",
      xPos: new NBT.Int32(0),
      zPos: new NBT.Int32(0),
      yPos: new NBT.Int32(-4),
      sections: [makeMcaSection(3, sec3Blocks), makeMcaSection(4, sec4Blocks)],
      block_entities: [],
    };
    const mcaBuf = await buildSyntheticMcaBuffer([{ lx: 0, lz: 0, nbt: chunk00 }]);
    const mcaPath = path.join(worldDir, "region", "r.0.0.mca");
    fs.writeFileSync(mcaPath, mcaBuf);
    const beforeMtimeMs = fs.statSync(mcaPath).mtimeMs;

    // 1. P1-01: MCP projects(action="scan_world") on synthetic .mca
    const scanRes = await mcp.callTool({
      name: "projects",
      arguments: { action: "scan_world", worldDir, sampleRegions: 1 },
    });
    assert.equal(scanRes.isError, undefined);
    const scanPayload = parseMcpJson(scanRes);
    assert.equal(scanPayload.readOnly, true);
    assert.equal(scanPayload.candidateHintsOnly, true);
    assert.equal(scanPayload.regionCount, 1);
    assert.equal(scanPayload.populatedChunkSlots, 1);
    assert.equal(typeof scanPayload.elapsedMs, "number");
    const hints = scanPayload.paletteHints as { candidateHintsOnly: boolean; aggregatedCandidateBlockCounts: Record<string, number> };
    assert.equal(hints.candidateHintsOnly, true);
    assert.ok((hints.aggregatedCandidateBlockCounts["minecraft:oak_planks"] ?? 0) >= 1);

    // 2. P1-03: Thin extreme corridor exceeds surfaceArea / region-file budget BEFORE allocating!
    assert.throws(
      () =>
        checkWorldWindowBudget(worldDir, {
          min: { x: 0, y: 64, z: 0 },
          max: { x: 20_000, y: 65, z: 1 },
        }),
      /WORLD_WINDOW_BUDGET_EXCEEDED/,
    );

    // 3. P0-01: Window crossing missing chunk (1,0) MUST be rejected with WORLD_WINDOW_CONTAINS_UNSET_CHUNKS!
    const unsetBounds: Bounds3 = {
      min: { x: 0, y: 64, z: 0 },
      max: { x: 23, y: 70, z: 15 },
    };
    const unsetRes = await mcp.callTool({
      name: "projects",
      arguments: {
        action: "create_from_world",
        worldDir,
        bounds: unsetBounds,
        skipRender: true,
      },
    });
    assert.equal(unsetRes.isError, true);
    const unsetErr = parseMcpJson(unsetRes);
    assert.match(String(unsetErr.message), /WORLD_WINDOW_CONTAINS_UNSET_CHUNKS/);
    assert.match(String(unsetErr.message), /Suggested shrinkable bounds/);
    assert.match(String(unsetErr.message), /"max":\{"x":15,"y":70,"z":15\}/);

    // 3b. allowUnsetPreview=true returns read-only coverage preview without creating a writable project
    const previewRes = await mcp.callTool({
      name: "projects",
      arguments: {
        action: "create_from_world",
        worldDir,
        bounds: unsetBounds,
        skipRender: true,
        allowUnsetPreview: true,
      },
    });
    assert.equal(previewRes.isError, undefined);
    const previewPayload = parseMcpJson(previewRes);
    assert.equal(previewPayload.previewOnly, true);
    assert.equal(previewPayload.projectId, null);
    assert.ok(Number(previewPayload.unsetVoxelCount) > 0);
    assert.deepEqual(previewPayload.suggestedShrinkableBounds, {
      min: { x: 0, y: 64, z: 0 },
      max: { x: 15, y: 70, z: 15 },
    });

    // 4. P1-02: Clean full window with 4-block cropped wall stub above out-of-box observer -> creates project & injects RED lock!
    const cleanBounds: Bounds3 = {
      min: { x: 2, y: 64, z: 2 },
      max: { x: 12, y: 70, z: 12 },
    };
    const createRes = await mcp.callTool({
      name: "projects",
      arguments: {
        action: "create_from_world",
        worldDir,
        bounds: cleanBounds,
        displayName: "SignalStubWindow",
        skipRender: true,
      },
    });
    assert.equal(createRes.isError, undefined, `create_from_world failed: ${JSON.stringify(createRes)}`);
    const created = parseMcpJson(createRes);
    const projectId = String(created.projectId);
    assert.match(projectId, /^proj_[0-9a-f]{8}$/);
    assert.ok(Number(created.injectedBoundaryLockCount) >= 1, "Expected >=1 injected out-of-box boundary lock rule");
    assert.deepEqual(created.origin, cleanBounds.min);
    assert.ok(typeof created.recommendedScriptPath === "string" && created.recommendedScriptPath.length > 0);

    // Verify <projectDir>/source.litematic exists and preserves exact world origin = bounds.min (0-offset in-place export!)
    const sourceLitPath = String(created.sourceLitematicPath);
    assert.ok(fs.existsSync(sourceLitPath), "Expected <projectDir>/source.litematic to exist");
    const readBackSource = await readLitematic(new Uint8Array(fs.readFileSync(sourceLitPath)), {
      requireSupportedDataVersion: true,
    });
    assert.deepEqual(readBackSource.originalFrame.originalPosition, cleanBounds.min);
    assert.deepEqual(readBackSource.size, { x: 11, y: 7, z: 11 });

    // Local coordinates of the 4-block wall stub: world (5,64..67,5) - origin (2,64,2) = (3,0..3,3)
    const ptRes = await mcp.callTool({
      name: "inspect_space",
      arguments: {
        projectId,
        mode: "point",
        target: "base",
        points: [
          { x: 3, y: 0, z: 3 },
          { x: 3, y: 2, z: 3 },
          { x: 3, y: 3, z: 3 },
          { x: 6, y: 1, z: 6 }, // oak planks far away -> stays GREEN
        ],
      },
    });
    assert.equal(ptRes.isError, undefined);
    const ptPayload = parseMcpJson(ptRes) as {
      points: Array<{ lock: { code: number; level: string; reason: string | null } }>;
    };
    assert.equal(ptPayload.points[0]!.lock.code, PermissionCode.RED);
    assert.equal(ptPayload.points[1]!.lock.code, PermissionCode.RED);
    assert.equal(ptPayload.points[2]!.lock.code, PermissionCode.RED);
    assert.match(String(ptPayload.points[1]!.lock.reason), /^out_of_box_boundary_dep:vertical_wall_signal_column:/);
    assert.equal(ptPayload.points[3]!.lock.code, PermissionCode.GREEN);

    // Attempting to break the 4-block cropped wall stub via script_apply MUST be blocked by the injected RED lock!
    const breakRes = await mcp.callTool({
      name: "script_apply",
      arguments: {
        projectId,
        expectedRevision: 1,
        skipRender: true,
        scriptSource: `export function renovate(ctx) { ctx.inGroup("break_stub", () => { ctx.clear(3, 2, 3); }); }`,
      },
    });
    const breakPayload = parseMcpJson(breakRes);
    assert.equal(breakPayload.ok, false, "Script breaking cropped out-of-box wall stub MUST fail!");

    // Strictly read-only verification on worldDir: r.0.0.mca mtime untouched!
    assert.equal(fs.statSync(mcaPath).mtimeMs, beforeMtimeMs);

    // REST POST /api/world/scan check (requires player auth / CSRF)
    const unauthScan = await fetch(`${daemon.baseUrl}/api/world/scan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ worldDir }),
    });
    assert.equal(unauthScan.status, 403);
    const authScan = await fetch(`${daemon.baseUrl}/api/world/scan`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Renoblock-Player-Secret": daemon.cliPlayerSecret,
      },
      body: JSON.stringify({ worldDir, sampleRegions: 1 }),
    });
    assert.equal(authScan.status, 200);
    const authScanJson = (await authScan.json()) as { candidateHintsOnly: boolean; regionCount: number };
    assert.equal(authScanJson.candidateHintsOnly, true);
    assert.equal(authScanJson.regionCount, 1);

    // CLI renoblock world scan & trace & extract smoke
    const cliScan = await execFileAsync(process.execPath, [
      CLI_DIST_PATH,
      "world",
      "scan",
      "--world",
      worldDir,
      "--sample-regions",
      "1",
    ]);
    const cliScanJson = JSON.parse(cliScan.stdout) as { candidateHintsOnly: boolean; regionCount: number };
    assert.equal(cliScanJson.candidateHintsOnly, true);
    assert.equal(cliScanJson.regionCount, 1);

    const cliTrace = await execFileAsync(process.execPath, [
      CLI_DIST_PATH,
      "world",
      "trace",
      "--world",
      worldDir,
      "--bounds",
      "2,64,2,12,70,12",
    ]);
    const cliTraceJson = JSON.parse(cliTrace.stdout) as {
      dependencies: Array<{ kind: string; hasObserverOrRedstoneReceiver: boolean }>;
    };
    assert.ok(
      cliTraceJson.dependencies.some(
        (d) => d.kind === "vertical_wall_signal_column" && d.hasObserverOrRedstoneReceiver === true,
      ),
    );

    // Optional real City 3 compressed scan + W4 UNSET reject + cropped W4 wall-stub RED lock injection (guarded by fs.existsSync, strictly read-only!)
    const city3 = resolveLocalRealWorld("City 3 compressed");
    if (city3 && fs.existsSync(city3)) {
      const realScan = await mcp.callTool({
        name: "projects",
        arguments: { action: "scan_world", worldDir: city3, sampleRegions: 1 },
      });
      assert.equal(realScan.isError, undefined);
      const realPayload = parseMcpJson(realScan);
      assert.equal(realPayload.candidateHintsOnly, true);
      assert.ok(Number(realPayload.regionCount) >= 100);
      assert.ok(Number(realPayload.elapsedMs) < 5000);

      // Full W4 window (160,60,-468)..(319,127,-348) has UNSET chunks -> MUST be refused with WORLD_WINDOW_CONTAINS_UNSET_CHUNKS!
      const w4UnsetRes = await mcp.callTool({
        name: "projects",
        arguments: {
          action: "create_from_world",
          worldDir: city3,
          bounds: { min: { x: 160, y: 60, z: -468 }, max: { x: 319, y: 127, z: -348 } },
          skipRender: true,
        },
      });
      assert.equal(w4UnsetRes.isError, true);
      assert.match(String(parseMcpJson(w4UnsetRes).message), /WORLD_WINDOW_CONTAINS_UNSET_CHUNKS/);

      // Cropped clean W4 stub window (303,60,-373)..(309,63,-369) (from audit P1-02):
      // Two 4-block wall stubs at (305,60..63,-371) and (307,60..63,-371) above deep underground observers -> MUST auto-inject RED locks!
      const w4CropRes = await mcp.callTool({
        name: "projects",
        arguments: {
          action: "create_from_world",
          worldDir: city3,
          bounds: { min: { x: 303, y: 60, z: -373 }, max: { x: 309, y: 63, z: -369 } },
          displayName: "City3W4CropStubs",
          skipRender: true,
        },
      });
      assert.equal(w4CropRes.isError, undefined, `W4 cropped create_from_world failed: ${JSON.stringify(w4CropRes)}`);
      const w4Crop = parseMcpJson(w4CropRes);
      assert.ok(Number(w4Crop.injectedBoundaryLockCount) >= 2, "Expected >=2 injected RED locks for W4 wall stubs");
      const w4Pt = parseMcpJson(
        await mcp.callTool({
          name: "inspect_space",
          arguments: {
            projectId: String(w4Crop.projectId),
            mode: "point",
            target: "base",
            points: [
              { x: 2, y: 0, z: 2 }, // (305,60,-371)
              { x: 4, y: 0, z: 2 }, // (307,60,-371)
            ],
          },
        }),
      ) as { points: Array<{ lock: { code: number; reason: string | null } }> };
      assert.equal(w4Pt.points[0]!.lock.code, PermissionCode.RED);
      assert.equal(w4Pt.points[1]!.lock.code, PermissionCode.RED);
      assert.match(String(w4Pt.points[0]!.lock.reason), /^out_of_box_boundary_dep:vertical_wall_signal_column:/);
      assert.match(String(w4Pt.points[1]!.lock.reason), /^out_of_box_boundary_dep:vertical_wall_signal_column:/);
    }
  } finally {
    await mcp.close();
    await daemon.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

// ============================================================================
// Test 3: P1-13 — inspect_space(mode="exemplar_preview") (Two-Phase Read-Only)
// ============================================================================

test("P1-13: inspect_space(mode='exemplar_preview') binds real projectId/revision, withholds door overwrites, writes candidate patch without mutating revision", async () => {
  const homeDir = makeTempDir("rb-w3-exemplar-");
  const daemon = new RenoblockDaemonServer({
    homeDir,
    port: 0,
    writeDaemonInfo: true,
    disableBrowserRender: true,
  });
  await daemon.start();
  const mcp = await connectMcp(daemon.baseUrl, "w3-exemplar");

  try {
    // 14x6x6 base with solid stone floor (y=0), wall at z=2 (y=1..4):
    //   - Source exemplar bay at x=2..3, y=1..2, z=2: light_gray_wool -> glass
    //   - Target bay A (clean wool wall) at x=6..7, y=1..2, z=2
    //   - Target bay B (contains an oak_door at x=10, y=1..2, z=2!) -> door overwrite MUST be withheld!
    const baseB = makeIrBuilder({ x: 14, y: 6, z: 6 });
    const afterB = makeIrBuilder({ x: 14, y: 6, z: 6 });
    for (const b of [baseB, afterB]) {
      for (let z = 0; z < 6; z++) {
        for (let x = 0; x < 14; x++) {
          b.set(x, 0, z, "minecraft:stone");
        }
      }
      for (let y = 1; y <= 4; y++) {
        for (let x = 0; x < 14; x++) {
          b.set(x, y, 2, "minecraft:light_gray_wool");
        }
      }
      // Door at x=10, y=1..2, z=2
      b.set(10, 1, 2, "minecraft:oak_door", { facing: "south", half: "lower", hinge: "left", open: "false", powered: "false" });
      b.set(10, 2, 2, "minecraft:oak_door", { facing: "south", half: "upper", hinge: "left", open: "false", powered: "false" });
    }
    // Exemplar edit in afterB: replace wool at (2..3, 1..2, 2) with glass
    for (let y = 1; y <= 2; y++) {
      for (let x = 2; x <= 3; x++) {
        afterB.set(x, y, 2, "minecraft:glass");
      }
    }

    const baseLitPath = path.join(homeDir, "exemplar_base.litematic");
    const afterLitPath = path.join(homeDir, "exemplar_after.litematic");
    fs.writeFileSync(baseLitPath, await writeLitematic(baseB.ir));
    fs.writeFileSync(afterLitPath, await writeLitematic(afterB.ir));

    const createdRes = await mcp.callTool({
      name: "projects",
      arguments: {
        action: "create",
        schematicPath: baseLitPath,
        displayName: "ExemplarDoorGuard",
        skipRender: true,
      },
    });
    assert.equal(createdRes.isError, undefined);
    const created = parseMcpJson(createdRes);
    const projectId = String(created.projectId);
    const initialRev = (created.syncHeader as { currentRevision: number }).currentRevision;
    assert.equal(initialRev, 1);

    // Run inspect_space(mode="exemplar_preview") targeting the door bay at x=10, y=1, z=2
    const previewRes = await mcp.callTool({
      name: "inspect_space",
      arguments: {
        projectId,
        mode: "exemplar_preview",
        afterSchematicPath: afterLitPath,
        exemplarBounds: { min: { x: 2, y: 1, z: 2 }, max: { x: 3, y: 2, z: 2 } },
        targetAnchor: { x: 10, y: 1, z: 2 },
        keepNotes: ["Preserve all doorways"],
        changeNotes: ["Glaze wool bays"],
        groupId: "glaze_bay_b",
      },
    });
    assert.equal(previewRes.isError, undefined, `exemplar_preview error: ${JSON.stringify(previewRes)}`);
    const preview = parseMcpJson(previewRes);
    assert.equal(preview.readOnly, true);
    assert.equal(preview.projectId, projectId);
    assert.equal(preview.expectedRevision, initialRev);
    assert.ok(Number(preview.skippedByExceptionCount) >= 2, "Expected door upper+lower cells to be withheld");
    assert.equal(preview.hasCriticalExceptions, true);
    assert.equal(preview.requiresPlayerReview, true);

    // Candidate patch file exists on disk with REAL projectId & expectedRevision (NOT 0 / temp string!)
    const patchPath = String(preview.patchPath);
    assert.ok(fs.existsSync(patchPath), `Expected candidate patch JSON at ${patchPath}`);
    const patchDoc = JSON.parse(fs.readFileSync(patchPath, "utf8")) as GroupedPatchArtifact;
    assert.equal(patchDoc.projectId, projectId);
    assert.equal(patchDoc.expectedRevision, initialRev);
    assert.equal(patchDoc.groups[0]!.groupId, "glaze_bay_b");
    // Ensure door positions (10,1,2) and (10,2,2) were withheld from transferablePatch!
    const doorOps = patchDoc.groups[0]!.ops.filter((op) => op.pos.x === 10 && op.pos.z === 2);
    assert.equal(doorOps.length, 0, "Door overwrite ops MUST be withheld from transferablePatch");

    // Project revision MUST remain completely unchanged (strictly two-phase read-only!)
    const afterOverview = parseMcpJson(
      await mcp.callTool({
        name: "projects",
        arguments: { action: "overview", projectId, skipRender: true },
      }),
    );
    assert.equal((afterOverview.syncHeader as { currentRevision: number }).currentRevision, initialRev);

    // CLI `renoblock exemplar preview` & `renoblock compare` check
    const cliEx = await execFileAsync(process.execPath, [
      CLI_DIST_PATH,
      "exemplar",
      "preview",
      "--project",
      projectId,
      "--after",
      afterLitPath,
      "--exemplar-bounds",
      "2,1,2,3,2,2",
      "--target-anchor",
      "6,1,2",
      "--home",
      homeDir,
    ]);
    const cliExJson = JSON.parse(cliEx.stdout) as { appliedOpCount: number; patchPath: string };
    assert.equal(cliExJson.appliedOpCount, 4);
    assert.ok(fs.existsSync(cliExJson.patchPath));

    const cliCmp = await execFileAsync(process.execPath, [
      CLI_DIST_PATH,
      "compare",
      baseLitPath,
      afterLitPath,
    ]);
    const cliCmpJson = JSON.parse(cliCmp.stdout) as { readOnly: boolean; passed: boolean };
    assert.equal(cliCmpJson.readOnly, true);
    assert.equal(cliCmpJson.passed, true);
  } finally {
    await mcp.close();
    await daemon.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// Test 4: P1-13 — inspect_space(mode="reconcile_live") + Auto-Connected Fence +
//         Player-Only POST /api/projects/:id/ledger/lock-hand-edits + GameTest EULA Guard
// ============================================================================

test("P1-13: reconcile_live detects hand-edit, recognizes auto-connected fence, and lock-hand-edits locks via player authority", async () => {
  const homeDir = makeTempDir("rb-w3-ledger-");
  const daemon = new RenoblockDaemonServer({
    homeDir,
    port: 0,
    writeDaemonInfo: true,
    disableBrowserRender: true,
  });
  await daemon.start();
  const mcp = await connectMcp(daemon.baseUrl, "w3-ledger");

  try {
    // 10x5x10 base with stone floor (y=0) and an unconnected oak_fence at (3,1,3).
    // Script places stone at (4,1,3) -> auto-connects the oak_fence at (3,1,3) to east=true!
    // In live schematic:
    //   - (4,1,3) is stone (built_as_planned)
    //   - (3,1,3) is oak_fence[east=true] (auto-connected neighbor -> NOT player hand-edit!)
    //   - (7,1,7) is player-placed gold_block (player_hand_edited -> protectedHandEditPositions!)
    const baseB = makeIrBuilder({ x: 10, y: 5, z: 10 });
    for (let z = 0; z < 10; z++) {
      for (let x = 0; x < 10; x++) {
        baseB.set(x, 0, z, "minecraft:stone");
      }
    }
    baseB.set(3, 1, 3, "minecraft:oak_fence", {
      east: "false",
      north: "false",
      south: "false",
      waterlogged: "false",
      west: "false",
    });

    const baseLitPath = path.join(homeDir, "ledger_base.litematic");
    fs.writeFileSync(baseLitPath, await writeLitematic(baseB.ir));

    const created = parseMcpJson(
      await mcp.callTool({
        name: "projects",
        arguments: { action: "create", schematicPath: baseLitPath, displayName: "LedgerTest", skipRender: true },
      }),
    );
    const projectId = String(created.projectId);

    const applied = parseMcpJson(
      await mcp.callTool({
        name: "script_apply",
        arguments: {
          projectId,
          expectedRevision: 1,
          skipRender: true,
          scriptSource: `export function renovate(ctx) { ctx.inGroup("pillar", () => { ctx.set(4, 1, 3, "minecraft:stone"); }); }`,
        },
      }),
    );
    assert.equal(applied.ok, true, `script_apply failed: ${JSON.stringify(applied)}`);
    const revAfterApply = (applied.syncHeader as { currentRevision: number }).currentRevision;

    // Build live schematic matching built_as_planned (4,1,3), auto-connected fence (3,1,3), plus hand-edit gold_block at (7,1,7)
    const liveB = makeIrBuilder({ x: 10, y: 5, z: 10 });
    for (let z = 0; z < 10; z++) {
      for (let x = 0; x < 10; x++) {
        liveB.set(x, 0, z, "minecraft:stone");
      }
    }
    liveB.set(3, 1, 3, "minecraft:oak_fence", {
      east: "true",
      north: "false",
      south: "false",
      waterlogged: "false",
      west: "false",
    });
    liveB.set(4, 1, 3, "minecraft:stone");
    liveB.set(7, 1, 7, "minecraft:gold_block");

    const liveLitPath = path.join(homeDir, "ledger_live.litematic");
    fs.writeFileSync(liveLitPath, await writeLitematic(liveB.ir));

    // Read-only inspect_space(mode="reconcile_live")
    const recRes = await mcp.callTool({
      name: "inspect_space",
      arguments: {
        projectId,
        mode: "reconcile_live",
        liveSchematicPath: liveLitPath,
      },
    });
    assert.equal(recRes.isError, undefined, `reconcile_live failed: ${JSON.stringify(recRes)}`);
    const rec = parseMcpJson(recRes) as {
      readOnly: boolean;
      frameAligned: boolean;
      canAutoContinue: boolean;
      protectedHandEditPositions: Vec3[];
      syncHeader: { currentRevision: number };
    };
    assert.equal(rec.readOnly, true);
    assert.equal(rec.frameAligned, true);
    assert.equal(rec.canAutoContinue, true);
    assert.equal(rec.syncHeader.currentRevision, revAfterApply, "reconcile_live MUST NOT mutate revision");

    // Must detect hand-edit (7,1,7) and MUST NOT misclassify auto-connected fence (3,1,3)!
    assert.ok(
      rec.protectedHandEditPositions.some((p) => p.x === 7 && p.y === 1 && p.z === 7),
      `Expected (7,1,7) in protectedHandEditPositions, got ${JSON.stringify(rec.protectedHandEditPositions)}`,
    );
    assert.ok(
      !rec.protectedHandEditPositions.some((p) => p.x === 3 && p.y === 1 && p.z === 3),
      `Auto-connected fence (3,1,3) must NOT be misclassified as hand-edit!`,
    );

    // CLI `renoblock ledger reconcile` smoke BEFORE rebase detects (7,1,7)
    const cliRecBefore = await execFileAsync(process.execPath, [
      CLI_DIST_PATH,
      "ledger",
      "reconcile",
      "--project",
      projectId,
      "--live",
      liveLitPath,
      "--home",
      homeDir,
    ]);
    const cliRecBeforeJson = JSON.parse(cliRecBefore.stdout) as {
      frameAligned: boolean;
      protectedHandEditPositions: Vec3[];
      liveSiteDigest: string;
    };
    assert.equal(cliRecBeforeJson.frameAligned, true);
    assert.ok(cliRecBeforeJson.protectedHandEditPositions.some((p) => p.x === 7 && p.y === 1 && p.z === 7));

    // Unauthenticated POST /api/projects/:id/ledger/lock-hand-edits MUST fail 403!
    const unauthLock = await fetch(`${daemon.baseUrl}/api/projects/${projectId}/ledger/lock-hand-edits`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ liveSchematicPath: liveLitPath, positions: rec.protectedHandEditPositions }),
    });
    assert.equal(unauthLock.status, 403);

    // Calling lock-hand-edits WITHOUT liveSchematicPath MUST fail 400 (never silently lock base air!)
    const missingLiveLock = await fetch(`${daemon.baseUrl}/api/projects/${projectId}/ledger/lock-hand-edits`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Renoblock-Player-Secret": daemon.cliPlayerSecret,
      },
      body: JSON.stringify({ positions: rec.protectedHandEditPositions, protectMode: "lock" }),
    });
    assert.equal(missingLiveLock.status, 400);
    assert.match(await missingLiveLock.text(), /HAND_EDIT_REBASE_REQUIRES_LIVE_SCHEMATIC/);

    // Authenticated player rebase + explicit RED lock via X-Renoblock-Player-Secret succeeds!
    const authLock = await fetch(`${daemon.baseUrl}/api/projects/${projectId}/ledger/lock-hand-edits`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Renoblock-Player-Secret": daemon.cliPlayerSecret,
      },
      body: JSON.stringify({
        liveSchematicPath: liveLitPath,
        expectedRevision: revAfterApply,
        expectedLiveSiteDigest: cliRecBeforeJson.liveSiteDigest,
        positions: rec.protectedHandEditPositions,
        protectMode: "lock",
      }),
    });
    assert.equal(authLock.status, 200);
    const lockJson = (await authLock.json()) as {
      rebased: boolean;
      protectMode: string;
      addedRuleCount: number;
      lockedPositions: Vec3[];
      absorbedPositions: Vec3[];
      syncHeader: { currentRevision: number };
    };
    assert.equal(lockJson.rebased, true);
    assert.equal(lockJson.protectMode, "lock");
    assert.equal(lockJson.addedRuleCount, 1);
    assert.equal(lockJson.absorbedPositions.length, 1);
    assert.equal(lockJson.syncHeader.currentRevision, revAfterApply + 1);

    // Confirm (7,1,7) is now BOTH rebased to minecraft:gold_block in base AND RED-locked!
    const ptCheck = parseMcpJson(
      await mcp.callTool({
        name: "inspect_space",
        arguments: { projectId, mode: "point", target: "base", points: [{ x: 7, y: 1, z: 7 }] },
      }),
    ) as { points: Array<{ blockId: string; lock: { code: number; reason: string | null } }> };
    assert.equal(ptCheck.points[0]!.blockId, "minecraft:gold_block");
    assert.equal(ptCheck.points[0]!.lock.code, PermissionCode.RED);
    assert.match(String(ptCheck.points[0]!.lock.reason), /confirmed_player_hand_edit/);

    // Player-only POST /api/projects/:id/gametest: requires auth (403 without) and requires explicit acceptMojangEula=true (400 without)
    const unauthGt = await fetch(`${daemon.baseUrl}/api/projects/${projectId}/gametest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ acceptMojangEula: true }),
    });
    assert.equal(unauthGt.status, 403);

    const noEulaGt = await fetch(`${daemon.baseUrl}/api/projects/${projectId}/gametest`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Renoblock-Player-Secret": daemon.cliPlayerSecret,
      },
      body: JSON.stringify({ acceptMojangEula: false }),
    });
    assert.equal(noEulaGt.status, 400);
    const noEulaPayload = (await noEulaGt.json()) as { message: string };
    assert.match(noEulaPayload.message, /GAMETEST_EULA_REQUIRED/);

    // Re-running CLI `renoblock ledger reconcile` AFTER rebase sees 0 remaining unabsorbed hand-edits!
    const cliRecAfter = await execFileAsync(process.execPath, [
      CLI_DIST_PATH,
      "ledger",
      "reconcile",
      "--project",
      projectId,
      "--live",
      liveLitPath,
      "--home",
      homeDir,
    ]);
    const cliRecAfterJson = JSON.parse(cliRecAfter.stdout) as {
      frameAligned: boolean;
      protectedHandEditPositions: Vec3[];
    };
    assert.equal(cliRecAfterJson.frameAligned, true);
    assert.equal(cliRecAfterJson.protectedHandEditPositions.length, 0);
  } finally {
    await mcp.close();
    await daemon.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// Test 5: P1-06 — Inherited Base Glass-Fence Mismatch vs Genuine Candidate Change
// ============================================================================

test("P1-06: inherited base glass-fence mismatch on qc_upper_buffer neighbor reports inherited_base_connection_mismatch while genuine candidate change stays signal_chain_suspect", () => {
  const snapshot = loadMc12111Snapshot();

  // Reproduce B3 Starship (建筑16) topology:
  //   - Piston facing UP at (3, 1, 2) -> creates qc_upper_buffer lock on (2, 2, 2)
  //   - Glass at (1, 2, 2) (west of fence)
  //   - Oak fence at (2, 2, 2) with PRE-EXISTING mismatched west=true, south=true (glass does NOT connect to fence!)
  //   - Stone at (2, 2, 3) (south of fence)
  const baseB = makeIrBuilder({ x: 6, y: 5, z: 6 });
  baseB.set(3, 1, 2, "minecraft:piston", { extended: "false", facing: "up" });
  baseB.set(1, 2, 2, "minecraft:glass");
  baseB.set(2, 2, 2, "minecraft:oak_fence", {
    east: "false",
    north: "false",
    south: "true",
    waterlogged: "false",
    west: "true", // inherited mismatch against glass at (1,2,2)!
  });
  baseB.set(2, 2, 3, "minecraft:stone");

  const lockResult = computeTopologicalPermissionMask(baseB.ir, snapshot);
  const fenceIdx = voxelIndex(2, 2, 2, baseB.ir.size);
  assert.equal(lockResult.permissionMask[fenceIdx], PermissionCode.YELLOW);
  assert.match(String(lockResult.lockReasons.get(fenceIdx)), /^qc_/);

  // Case A (Inherited mismatch): replace south stone (2,2,3) -> smooth_stone (south connection STILL true!).
  // expectedOnBase (west=false,south=true) === expectedOnDirect (west=false,south=true) !== current (west=true,south=true)
  const directInherited = makeIrBuilder({ x: 6, y: 5, z: 6 });
  directInherited.set(3, 1, 2, "minecraft:piston", { extended: "false", facing: "up" });
  directInherited.set(1, 2, 2, "minecraft:glass");
  directInherited.set(2, 2, 2, "minecraft:oak_fence", {
    east: "false",
    north: "false",
    south: "true",
    waterlogged: "false",
    west: "true",
  });
  directInherited.set(2, 2, 3, "minecraft:smooth_stone");

  const triggerIdx = voxelIndex(2, 2, 3, baseB.ir.size);
  const resInherited = settleIndirectConnections({
    baseIr: baseB.ir,
    directIr: directInherited.ir,
    explicitChangedIndices: new Set([triggerIdx]),
    permissionMask: lockResult.permissionMask,
    lockReasons: lockResult.lockReasons,
    observerWatchedIndices: lockResult.observerWatchedIndices,
    snapshot,
  });

  // Still paused (locked neighbor MUST NOT be mutated!)
  assert.equal(resInherited.derivedIndirectCount, 0);
  assert.equal(
    resInherited.ir.palette[resInherited.ir.paletteIndices[fenceIdx]!]!.properties.west,
    "true",
    "Locked fence must stay unmutated",
  );
  assert.equal(resInherited.pausedRiskBranches.length, 1);
  assert.equal(resInherited.pausedRiskBranches[0]!.kind, "locked_neighbor");
  assert.ok(
    resInherited.pausedRiskBranches[0]!.reason.startsWith("inherited_base_connection_mismatch:"),
    `Expected inherited_base_connection_mismatch: prefix, got: ${resInherited.pausedRiskBranches[0]!.reason}`,
  );

  // Case B (Genuine candidate-induced change): remove south stone (2,2,3) -> air!
  // expectedOnBase (west=false,south=true) !== expectedOnDirect (west=false,south=false)!
  const directGenuine = makeIrBuilder({ x: 6, y: 5, z: 6 });
  directGenuine.set(3, 1, 2, "minecraft:piston", { extended: "false", facing: "up" });
  directGenuine.set(1, 2, 2, "minecraft:glass");
  directGenuine.set(2, 2, 2, "minecraft:oak_fence", {
    east: "false",
    north: "false",
    south: "true",
    waterlogged: "false",
    west: "true",
  });
  // (2,2,3) left as AIR

  const resGenuine = settleIndirectConnections({
    baseIr: baseB.ir,
    directIr: directGenuine.ir,
    explicitChangedIndices: new Set([triggerIdx]),
    permissionMask: lockResult.permissionMask,
    lockReasons: lockResult.lockReasons,
    observerWatchedIndices: lockResult.observerWatchedIndices,
    snapshot,
  });

  assert.equal(resGenuine.derivedIndirectCount, 0);
  assert.equal(resGenuine.pausedRiskBranches.length, 1);
  assert.equal(resGenuine.pausedRiskBranches[0]!.kind, "signal_chain_suspect");
  assert.ok(
    !resGenuine.pausedRiskBranches[0]!.reason.startsWith("inherited_base_connection_mismatch:"),
    `Genuine candidate-induced change must NOT be labeled inherited_base_connection_mismatch: ${resGenuine.pausedRiskBranches[0]!.reason}`,
  );
});

// ============================================================================
// Test 6: P1-08 — Base-Anchored Coordinates in inspect_space(mode="trace") &
//         Consistent 24-Block Cap in pack_blocks
// ============================================================================

test("P1-08: inspect_space(mode='trace') on negatively-expanded build returns base-anchored coordinates (not shifted array indices)", async () => {
  const homeDir = makeTempDir("rb-w3-trace-");
  const daemon = new RenoblockDaemonServer({
    homeDir,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });
  await daemon.start();
  const mcp = await connectMcp(daemon.baseUrl, "w3-trace");

  try {
    // 8x4x8 base with stone floor (y=0) and a 4-block rail line along x=2..5, y=1, z=3
    const baseB = makeIrBuilder({ x: 8, y: 4, z: 8 });
    for (let z = 0; z < 8; z++) {
      for (let x = 0; x < 8; x++) {
        baseB.set(x, 0, z, "minecraft:stone");
      }
    }
    for (let x = 2; x <= 5; x++) {
      baseB.set(x, 1, 3, "minecraft:rail", { shape: "east_west", waterlogged: "false" });
    }
    const baseLitPath = path.join(homeDir, "trace_base.litematic");
    fs.writeFileSync(baseLitPath, await writeLitematic(baseB.ir));

    const created = parseMcpJson(
      await mcp.callTool({
        name: "projects",
        arguments: { action: "create", schematicPath: baseLitPath, displayName: "NegExpandTrace", skipRender: true },
      }),
    );
    const projectId = String(created.projectId);

    // Negatively expand by -X=3 and -Z=2 (place ground stone at (-3,0,-2) so baseOffset=(3,0,2)!)
    const expanded = parseMcpJson(
      await mcp.callTool({
        name: "script_apply",
        arguments: {
          projectId,
          expectedRevision: 1,
          skipRender: true,
          scriptSource: `
export function renovate(ctx) {
  ctx.expandBounds({ negX: 3, negZ: 2 });
  ctx.inGroup("neg_porch", () => {
    for (let x = -3; x <= -1; x++) {
      ctx.set(x, 0, -2, "minecraft:stone");
    }
  });
}`,
        },
      }),
    );
    assert.equal(expanded.ok, true, `Negative expand script failed: ${JSON.stringify(expanded)}`);

    // Trace the rail line on target="current" starting at base-anchored (2,1,3)
    const traceRes = await mcp.callTool({
      name: "inspect_space",
      arguments: {
        projectId,
        mode: "trace",
        target: "current",
        start: { x: 2, y: 1, z: 3 },
        networkKind: "rail",
      },
    });
    assert.equal(traceRes.isError, undefined, `trace failed: ${JSON.stringify(traceRes)}`);
    const trace = parseMcpJson(traceRes) as {
      kind: string;
      nodeCount: number;
      coordinateFrame: string;
      bounds: Bounds3;
      endpoints: Vec3[];
      waypoints: Vec3[];
    };
    assert.equal(trace.kind, "rail");
    assert.equal(trace.nodeCount, 4);
    assert.equal(trace.coordinateFrame, "base_anchored");
    // MUST be base-anchored (2..5, 1, 3), NOT shifted array coords (5..8, 1, 5)!
    assert.deepEqual(trace.bounds, {
      min: { x: 2, y: 1, z: 3 },
      max: { x: 5, y: 1, z: 3 },
    });
    for (const ep of trace.endpoints) {
      assert.ok(ep.x >= 2 && ep.x <= 5 && ep.y === 1 && ep.z === 3, `Shifted endpoint leaked: ${JSON.stringify(ep)}`);
    }
    for (const wp of trace.waypoints) {
      assert.ok(wp.x >= 2 && wp.x <= 5 && wp.y === 1 && wp.z === 3, `Shifted waypoint leaked: ${JSON.stringify(wp)}`);
    }

    // P1-08: pack_blocks respects full 24-block cap (instead of silently slicing at 16)
    const twentyBlocks = [
      "minecraft:stone",
      "minecraft:cobblestone",
      "minecraft:oak_planks",
      "minecraft:spruce_planks",
      "minecraft:birch_planks",
      "minecraft:jungle_planks",
      "minecraft:acacia_planks",
      "minecraft:dark_oak_planks",
      "minecraft:bricks",
      "minecraft:stone_bricks",
      "minecraft:deepslate_bricks",
      "minecraft:quartz_block",
      "minecraft:sandstone",
      "minecraft:red_sandstone",
      "minecraft:glass",
      "minecraft:white_wool",
      "minecraft:light_gray_wool",
      "minecraft:gray_wool",
      "minecraft:black_wool",
      "minecraft:copper_block",
    ];
    const packRes = await mcp.callTool({
      name: "inspect_space",
      arguments: {
        projectId,
        mode: "pack_blocks",
        blockIds: twentyBlocks,
      },
    });
    assert.equal(packRes.isError, undefined);
    const packPayload = parseMcpJson(packRes) as { blocks: unknown[] };
    assert.equal(packPayload.blocks.length, 20, "pack_blocks should NOT silently slice at 16 (cap is 24)");
  } finally {
    await mcp.close();
    await daemon.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// Test 7: Wave 3.5 P0-01 (#58) — Confirmed Hand-Edits Rebased Into Base IR
//         (ADD/REMOVE/SWAP, advisory default vs explicit lock, cold restart, zero BOM double-billing!)
// ============================================================================

test("Wave 3.5 P0-01: confirmed hand-edits (add/remove/swap) rebase into working base, survive next edit + cold restart, never double-bill BOM, and respect advisory vs lock modes", async () => {
  const homeDir = makeTempDir("rb-w35-p001-");
  const daemon = new RenoblockDaemonServer({
    homeDir,
    port: 0,
    writeDaemonInfo: true,
    disableBrowserRender: true,
  });
  await daemon.start();
  const mcp = await connectMcp(daemon.baseUrl, "w35-p001");

  try {
    // 10x5x10 stone base with:
    //   - oak_planks at (8,1,8) -> player will REMOVE
    //   - cobblestone at (6,1,6) -> player will SWAP to emerald_block
    //   - (7,1,7) AIR -> player will ADD gold_block
    const buildBase = () => {
      const b = makeIrBuilder({ x: 10, y: 5, z: 10 });
      for (let z = 0; z < 10; z++) {
        for (let x = 0; x < 10; x++) b.set(x, 0, z, "minecraft:stone");
      }
      b.set(8, 1, 8, "minecraft:oak_planks");
      b.set(6, 1, 6, "minecraft:cobblestone");
      return b;
    };

    const buildLive = () => {
      const b = makeIrBuilder({ x: 10, y: 5, z: 10 });
      for (let z = 0; z < 10; z++) {
        for (let x = 0; x < 10; x++) b.set(x, 0, z, "minecraft:stone");
      }
      // Round 1 built as planned
      b.set(1, 1, 1, "minecraft:stone_bricks");
      // 3 player hand-edits: ADD (7,1,7)=gold_block, REMOVE (8,1,8)->air, SWAP (6,1,6)->emerald_block
      // Plus ADD chest with BlockEntity NBT at (5,1,5) to verify sidecar NBT absorption!
      b.set(7, 1, 7, "minecraft:gold_block");
      b.set(6, 1, 6, "minecraft:emerald_block");
      b.set(5, 1, 5, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
      (b.ir.sidecar.blockEntities as Array<unknown>).push({
        pos: { x: 5, y: 1, z: 5 },
        meta: { id: "minecraft:chest", pos: { x: 5, y: 1, z: 5 }, isNonEmpty: true, filledSlots: 1, hasSignText: false },
        rawNbt: { id: "minecraft:chest", x: 5, y: 1, z: 5, Items: [{ Slot: 0, id: "minecraft:diamond", count: 3 }] },
      });
      return b;
    };

    const origBasePath = path.join(homeDir, "user_orig_base.litematic");
    const origBaseBytes = await writeLitematic(buildBase().ir);
    fs.writeFileSync(origBasePath, origBaseBytes);

    const livePath = path.join(homeDir, "live_site_3edits.litematic");
    fs.writeFileSync(livePath, await writeLitematic(buildLive().ir));

    // ---- Case A: Default protectMode="advisory" (preserves hand-edits, reminds AI, keeps adjacent demo bay editable!) ----
    const createdA = parseMcpJson(
      await mcp.callTool({
        name: "projects",
        arguments: { action: "create", schematicPath: origBasePath, displayName: "P001Advisory", skipRender: true },
      }),
    );
    const pidA = String(createdA.projectId);
    let revA = (createdA.syncHeader as { currentRevision: number }).currentRevision;

    // Round 1 places stone_bricks at (1,1,1)
    const r1A = parseMcpJson(
      await mcp.callTool({
        name: "script_apply",
        arguments: {
          projectId: pidA,
          expectedRevision: revA,
          skipRender: true,
          scriptSource: `export function renovate(ctx) { ctx.inGroup("round1", () => { ctx.set(1, 1, 1, "minecraft:stone_bricks"); }); }`,
        },
      }),
    );
    assert.equal(r1A.ok, true);
    revA = (r1A.syncHeader as { currentRevision: number }).currentRevision;

    // Reconcile live site read-only
    const recA = parseMcpJson(
      await mcp.callTool({
        name: "inspect_space",
        arguments: { projectId: pidA, mode: "reconcile_live", liveSchematicPath: livePath },
      }),
    ) as {
      frameAligned: boolean;
      canAutoContinue: boolean;
      liveSiteDigest: string;
      protectedHandEditPositions: Vec3[];
    };
    assert.equal(recA.frameAligned, true);
    assert.equal(recA.canAutoContinue, true);
    assert.equal(recA.protectedHandEditPositions.length, 4);

    // Blocking check 1: wrong digest MUST fail
    const badDigestRes = await fetch(`${daemon.baseUrl}/api/projects/${pidA}/ledger/accept-live`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Renoblock-Player-Secret": daemon.cliPlayerSecret,
      },
      body: JSON.stringify({
        liveSchematicPath: livePath,
        expectedRevision: revA,
        expectedLiveSiteDigest: "0000000000000000",
      }),
    });
    assert.equal(badDigestRes.status, 400);
    assert.match(await badDigestRes.text(), /HAND_EDIT_REBASE_DIGEST_MISMATCH/);

    // Blocking check 2: mismatched frame size MUST fail
    const wrongFramePath = path.join(homeDir, "wrong_frame.litematic");
    fs.writeFileSync(wrongFramePath, await writeLitematic(makeIrBuilder({ x: 6, y: 5, z: 6 }).ir));
    const badFrameRes = await fetch(`${daemon.baseUrl}/api/projects/${pidA}/ledger/accept-live`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Renoblock-Player-Secret": daemon.cliPlayerSecret,
      },
      body: JSON.stringify({ liveSchematicPath: wrongFramePath, expectedRevision: revA }),
    });
    assert.equal(badFrameRes.status, 400);
    assert.match(await badFrameRes.text(), /HAND_EDIT_REBASE_BLOCKED_FRAME_MISMATCH/);

    // Blocking check 3: out-of-frame position MUST fail
    const oobPosRes = await fetch(`${daemon.baseUrl}/api/projects/${pidA}/ledger/accept-live`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Renoblock-Player-Secret": daemon.cliPlayerSecret,
      },
      body: JSON.stringify({
        liveSchematicPath: livePath,
        expectedRevision: revA,
        positions: [{ x: 99, y: 1, z: 99 }],
      }),
    });
    assert.equal(oobPosRes.status, 400);
    assert.match(await oobPosRes.text(), /HAND_EDIT_REBASE_OUT_OF_FRAME/);

    // Accept live hand-edits via default protectMode="advisory"
    const acceptAdvisoryRes = await fetch(`${daemon.baseUrl}/api/projects/${pidA}/ledger/accept-live`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Renoblock-Player-Secret": daemon.cliPlayerSecret,
      },
      body: JSON.stringify({
        liveSchematicPath: livePath,
        expectedRevision: revA,
        expectedLiveSiteDigest: recA.liveSiteDigest,
        reason: "adjacent sample bay",
      }),
    });
    assert.equal(acceptAdvisoryRes.status, 200, await acceptAdvisoryRes.clone().text());
    const acceptAdv = (await acceptAdvisoryRes.json()) as {
      protectMode: string;
      rebased: boolean;
      absorbedPositions: Vec3[];
      lockedPositions: Vec3[];
      addedRuleCount: number;
      syncHeader: { currentRevision: number; handEditAdvisoryReminder?: string; confirmedHandEditNotes?: unknown[] };
    };
    assert.equal(acceptAdv.protectMode, "advisory");
    assert.equal(acceptAdv.rebased, true);
    assert.equal(acceptAdv.absorbedPositions.length, 4);
    assert.equal(acceptAdv.lockedPositions.length, 0);
    assert.equal(acceptAdv.addedRuleCount, 0);
    assert.ok(acceptAdv.syncHeader.handEditAdvisoryReminder?.includes("advisory"));
    assert.equal(acceptAdv.syncHeader.confirmedHandEditNotes?.length, 1);
    revA = acceptAdv.syncHeader.currentRevision;

    // Original user schematic outside <projectDir> MUST remain byte-for-byte untouched!
    assert.deepEqual(new Uint8Array(fs.readFileSync(origBasePath)), origBaseBytes);

    // Overview surfaces confirmedHandEditNotes & advisory reminder!
    const ovA = parseMcpJson(
      await mcp.callTool({
        name: "projects",
        arguments: { action: "overview", projectId: pidA, skipRender: true },
      }),
    ) as {
      handEditAdvisoryReminder?: string;
      confirmedHandEditNotes?: unknown[];
      rebasedLiveSiteDigest?: string;
    };
    assert.equal(ovA.rebasedLiveSiteDigest, recA.liveSiteDigest);
    assert.equal(ovA.confirmedHandEditNotes?.length, 1);
    assert.ok(ovA.handEditAdvisoryReminder?.includes("hand-edit"));

    // Round 2 keeps group 1 and builds (4,1,1)
    const r2A = parseMcpJson(
      await mcp.callTool({
        name: "script_apply",
        arguments: {
          projectId: pidA,
          expectedRevision: revA,
          skipRender: true,
          scriptSource: `export function renovate(ctx) {
  ctx.inGroup("round1", () => { ctx.set(1, 1, 1, "minecraft:stone_bricks"); });
  ctx.inGroup("round2", () => { ctx.set(4, 1, 1, "minecraft:stone_bricks"); });
}`,
        },
      }),
    );
    assert.equal(r2A.ok, true, `Round 2 failed: ${JSON.stringify(r2A)}`);
    revA = (r2A.syncHeader as { currentRevision: number }).currentRevision;

    // Export & read-back: ALL 3 hand-edits + both stone_bricks preserved, ZERO BOM double-billing!
    const expA = parseMcpJson(
      await mcp.callTool({
        name: "export_delivery",
        arguments: { projectId: pidA, expectedRevision: revA },
      }),
    ) as {
      deliveryKind: string;
      litematicPath: string;
      bom: { netPlace: Array<{ blockId: string; count: number }> };
    };
    assert.equal(expA.deliveryKind, "verified_delivery");
    const assertThreeHandEditsAndBricks = async (litFile: string, bomNetPlace: Array<{ blockId: string; count: number }>) => {
      const rt = await readLitematic(new Uint8Array(fs.readFileSync(litFile)), { requireSupportedDataVersion: true });
      const blockAt = (x: number, y: number, z: number): string => {
        const idx = voxelIndex(x, y, z, rt.size);
        return rt.presence[idx] === VoxelPresence.BLOCK ? rt.palette[rt.paletteIndices[idx]!]!.blockId : "AIR";
      };
      assert.equal(blockAt(1, 1, 1), "minecraft:stone_bricks");
      assert.equal(blockAt(4, 1, 1), "minecraft:stone_bricks");
      assert.equal(blockAt(7, 1, 7), "minecraft:gold_block", "ADD hand-edit must be preserved");
      assert.equal(blockAt(8, 1, 8), "AIR", "REMOVE hand-edit must be preserved");
      assert.equal(blockAt(6, 1, 6), "minecraft:emerald_block", "SWAP hand-edit must be preserved");
      assert.equal(blockAt(5, 1, 5), "minecraft:chest", "ADD chest hand-edit must be preserved");
      assert.ok(
        rt.sidecar.blockEntities.some((be) => be.pos.x === 5 && be.pos.y === 1 && be.pos.z === 5 && be.meta.isNonEmpty),
        "Hand-placed chest BlockEntity NBT MUST be absorbed and preserved in exported .litematic!",
      );
      assert.equal(
        bomNetPlace.some((e) => e.blockId === "minecraft:gold_block"),
        false,
        `BOM must NOT bill player again for hand-placed gold_block: ${JSON.stringify(bomNetPlace)}`,
      );
      assert.equal(
        bomNetPlace.some((e) => e.blockId === "minecraft:emerald_block"),
        false,
        `BOM must NOT bill player again for hand-swapped emerald_block: ${JSON.stringify(bomNetPlace)}`,
      );
      assert.equal(
        bomNetPlace.some((e) => e.blockId === "minecraft:chest"),
        false,
        `BOM must NOT bill player again for hand-placed chest: ${JSON.stringify(bomNetPlace)}`,
      );
      const bricksEntry = bomNetPlace.find((e) => e.blockId === "minecraft:stone_bricks");
      assert.equal(bricksEntry?.count, 2);
    };
    await assertThreeHandEditsAndBricks(expA.litematicPath, expA.bom.netPlace);

    // Cold ProjectStore restart MUST reload rebased source/base.litematic and preserve ALL 3 hand-edits + BOM!
    const coldStoreA = new ProjectStore({ homeDir, disableBrowserRender: true });
    try {
      const coldExpA = await coldStoreA.exportDelivery({ projectId: pidA, expectedRevision: revA });
      assert.equal(coldExpA.deliveryKind, "verified_delivery");
      await assertThreeHandEditsAndBricks(
        coldExpA.litematicPath,
        [...coldExpA.bom.netPlace],
      );
    } finally {
      await coldStoreA.close();
    }

    // Advisory mode (#58): (7,1,7) stays GREEN so an explicit player-requested cleanup/refinement IS allowed!
    const ptAdv = parseMcpJson(
      await mcp.callTool({
        name: "inspect_space",
        arguments: { projectId: pidA, mode: "point", target: "base", points: [{ x: 7, y: 1, z: 7 }] },
      }),
    ) as { points: Array<{ blockId: string; lock: { code: number } }> };
    assert.equal(ptAdv.points[0]!.blockId, "minecraft:gold_block");
    assert.equal(ptAdv.points[0]!.lock.code, PermissionCode.GREEN);

    const refineDemo = parseMcpJson(
      await mcp.callTool({
        name: "script_apply",
        arguments: {
          projectId: pidA,
          expectedRevision: revA,
          skipRender: true,
          scriptSource: `export function renovate(ctx) {
  ctx.inGroup("round1", () => { ctx.set(1, 1, 1, "minecraft:stone_bricks"); });
  ctx.inGroup("round2", () => { ctx.set(4, 1, 1, "minecraft:stone_bricks"); });
  ctx.inGroup("refine_demo", () => { ctx.set(7, 1, 7, "minecraft:quartz_block"); });
}`,
        },
      }),
    );
    assert.equal(refineDemo.ok, true, "Advisory mode MUST allow explicit player-requested refinement of adjacent demo bay");

    // ---- Case B: Explicit protectMode="lock" via CLI `renoblock ledger accept-live --lock` ----
    const createdB = parseMcpJson(
      await mcp.callTool({
        name: "projects",
        arguments: { action: "create", schematicPath: origBasePath, displayName: "P001Locked", skipRender: true },
      }),
    );
    const pidB = String(createdB.projectId);
    let revB = (createdB.syncHeader as { currentRevision: number }).currentRevision;

    const r1B = parseMcpJson(
      await mcp.callTool({
        name: "script_apply",
        arguments: {
          projectId: pidB,
          expectedRevision: revB,
          skipRender: true,
          scriptSource: `export function renovate(ctx) { ctx.inGroup("round1", () => { ctx.set(1, 1, 1, "minecraft:stone_bricks"); }); }`,
        },
      }),
    );
    assert.equal(r1B.ok, true);
    revB = (r1B.syncHeader as { currentRevision: number }).currentRevision;

    const cliAcceptLock = await execFileAsync(process.execPath, [
      CLI_DIST_PATH,
      "ledger",
      "accept-live",
      "--project",
      pidB,
      "--live",
      livePath,
      "--lock",
      "--expected-revision",
      String(revB),
      "--home",
      homeDir,
    ]);
    const cliLockJson = JSON.parse(cliAcceptLock.stdout) as {
      protectMode: string;
      rebased: boolean;
      addedRuleCount: number;
      absorbedPositions: Vec3[];
      syncHeader: { currentRevision: number };
    };
    assert.equal(cliLockJson.protectMode, "lock");
    assert.equal(cliLockJson.rebased, true);
    assert.equal(cliLockJson.absorbedPositions.length, 4);
    assert.equal(cliLockJson.addedRuleCount, 4);
    revB = cliLockJson.syncHeader.currentRevision;

    // Attempting to overwrite RED-locked hand-edit (7,1,7) MUST be blocked!
    const overwriteLocked = parseMcpJson(
      await mcp.callTool({
        name: "script_apply",
        arguments: {
          projectId: pidB,
          expectedRevision: revB,
          skipRender: true,
          scriptSource: `export function renovate(ctx) { ctx.inGroup("clobber", () => { ctx.set(7, 1, 7, "minecraft:dirt"); }); }`,
        },
      }),
    );
    assert.equal(overwriteLocked.ok, false, "Explicit protectMode='lock' MUST block AI overwrites on confirmed hand-edits");

    // Round 2 touching only clean coords preserves ALL 3 hand-edits and never double-bills BOM!
    const r2B = parseMcpJson(
      await mcp.callTool({
        name: "script_apply",
        arguments: {
          projectId: pidB,
          expectedRevision: (overwriteLocked.syncHeader as { currentRevision: number }).currentRevision,
          skipRender: true,
          scriptSource: `export function renovate(ctx) {
  ctx.inGroup("round1", () => { ctx.set(1, 1, 1, "minecraft:stone_bricks"); });
  ctx.inGroup("round2", () => { ctx.set(4, 1, 1, "minecraft:stone_bricks"); });
}`,
        },
      }),
    );
    assert.equal(r2B.ok, true, `Round 2 locked failed: ${JSON.stringify(r2B)}`);
    const expB = parseMcpJson(
      await mcp.callTool({
        name: "export_delivery",
        arguments: { projectId: pidB, expectedRevision: (r2B.syncHeader as { currentRevision: number }).currentRevision },
      }),
    ) as { litematicPath: string; bom: { netPlace: Array<{ blockId: string; count: number }> } };
    await assertThreeHandEditsAndBricks(expB.litematicPath, expB.bom.netPlace);
  } finally {
    await mcp.close();
    await daemon.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// Test 8: Wave 3.5 P0-02 — Merge-Preserving exemplar_preview + Critical Exception
//         Player Confirmation Gate (`EXEMPLAR_PLAYER_REVIEW_REQUIRED`)
// ============================================================================

test("Wave 3.5 P0-02: exemplar_preview merges Bay 2 with Bay 1 (independent revert keeps Bay 1) and blocks critical exceptions until player confirms", async () => {
  const homeDir = makeTempDir("rb-w35-p002-");
  const daemon = new RenoblockDaemonServer({
    homeDir,
    port: 0,
    writeDaemonInfo: true,
    disableBrowserRender: true,
  });
  await daemon.start();
  const mcp = await connectMcp(daemon.baseUrl, "w35-p002");

  try {
    // ---- Part (a): Clean merge-preserving transfer Bay 1 -> Bay 2 + independent revert ----
    const baseA = makeIrBuilder({ x: 10, y: 5, z: 10 });
    for (let z = 0; z < 10; z++) {
      for (let x = 0; x < 10; x++) baseA.set(x, 0, z, "minecraft:stone");
    }
    const baseAPath = path.join(homeDir, "p002_bay_base.litematic");
    fs.writeFileSync(baseAPath, await writeLitematic(baseA.ir));

    const createdA = parseMcpJson(
      await mcp.callTool({
        name: "projects",
        arguments: { action: "create", schematicPath: baseAPath, displayName: "P002MergeBay", skipRender: true },
      }),
    );
    const pidA = String(createdA.projectId);
    let revA = (createdA.syncHeader as { currentRevision: number }).currentRevision;

    // Commit pilot_bay placing stone_bricks at (1,1,1)
    const pilotRes = parseMcpJson(
      await mcp.callTool({
        name: "script_apply",
        arguments: {
          projectId: pidA,
          expectedRevision: revA,
          skipRender: true,
          scriptSource: `export function renovate(ctx) { ctx.inGroup("pilot_bay", () => { ctx.set(1, 1, 1, "minecraft:stone_bricks"); }); }`,
        },
      }),
    );
    assert.equal(pilotRes.ok, true);
    revA = (pilotRes.syncHeader as { currentRevision: number }).currentRevision;

    // Preview exemplar transfer from (1,1,1) -> (4,1,1) using current active build (no afterSchematicPath!)
    const prevBay2 = parseMcpJson(
      await mcp.callTool({
        name: "inspect_space",
        arguments: {
          projectId: pidA,
          mode: "exemplar_preview",
          exemplarBounds: { min: { x: 1, y: 1, z: 1 }, max: { x: 1, y: 1, z: 1 } },
          targetAnchor: { x: 4, y: 1, z: 1 },
          groupId: "bay2",
        },
      }),
    ) as {
      mergePreserving: boolean;
      groupId: string;
      preservedGroupIds: string[];
      patchPath: string;
      hasCriticalExceptions: boolean;
      requiresPlayerReview: boolean;
      appliedOpCount: number;
    };
    assert.equal(prevBay2.mergePreserving, true);
    assert.equal(prevBay2.groupId, "bay2");
    assert.deepEqual(prevBay2.preservedGroupIds, ["pilot_bay"]);
    assert.equal(prevBay2.appliedOpCount, 1);
    assert.equal(prevBay2.hasCriticalExceptions, false);
    assert.equal(prevBay2.requiresPlayerReview, false);

    // Colliding groupId ("pilot_bay") auto-disambiguates to "pilot_bay_2" without mutating project revision!
    const prevCollide = parseMcpJson(
      await mcp.callTool({
        name: "inspect_space",
        arguments: {
          projectId: pidA,
          mode: "exemplar_preview",
          exemplarBounds: { min: { x: 1, y: 1, z: 1 }, max: { x: 1, y: 1, z: 1 } },
          targetAnchor: { x: 4, y: 1, z: 1 },
          groupId: "pilot_bay",
        },
      }),
    ) as { groupId: string; preservedGroupIds: string[] };
    assert.equal(prevCollide.groupId, "pilot_bay_2");
    assert.deepEqual(prevCollide.preservedGroupIds, ["pilot_bay"]);

    // Targeting Bay 1's own (1,1,1) evaluates against CURRENT active IR (sees stone_bricks, NOT stale base air -> incompatible_host_geometry or no-op)
    const prevOnBay1 = parseMcpJson(
      await mcp.callTool({
        name: "inspect_space",
        arguments: {
          projectId: pidA,
          mode: "exemplar_preview",
          exemplarBounds: { min: { x: 1, y: 1, z: 1 }, max: { x: 1, y: 1, z: 1 } },
          targetAnchor: { x: 1, y: 1, z: 1 },
          groupId: "bay_overlap",
        },
      }),
    ) as { appliedOpCount: number; skippedByExceptionCount: number; hasCriticalExceptions: boolean };
    assert.equal(prevOnBay1.appliedOpCount, 0, "Evaluating against active build must see Bay 1's existing stone_bricks at (1,1,1)");
    assert.equal(prevOnBay1.skippedByExceptionCount, 1);

    // Apply merge-preserving patch directly -> BOTH pilot_bay (1,1,1) AND bay2 (4,1,1) exist!
    const applyBay2 = parseMcpJson(
      await mcp.callTool({
        name: "script_apply",
        arguments: {
          projectId: pidA,
          expectedRevision: revA,
          patchPath: prevBay2.patchPath,
          skipRender: true,
        },
      }),
    );
    assert.equal(applyBay2.ok, true, `Merge-preserving exemplar script_apply failed: ${JSON.stringify(applyBay2)}`);
    revA = (applyBay2.syncHeader as { currentRevision: number }).currentRevision;

    const expBoth = parseMcpJson(
      await mcp.callTool({
        name: "export_delivery",
        arguments: { projectId: pidA, expectedRevision: revA },
      }),
    ) as {
      deliveryKind: string;
      litematicPath: string;
      activeGroupIds: string[];
      bom: { netPlace: Array<{ blockId: string; count: number }> };
    };
    assert.equal(expBoth.deliveryKind, "verified_delivery");
    assert.deepEqual(expBoth.activeGroupIds, ["pilot_bay", "bay2"]);
    assert.equal(expBoth.bom.netPlace.find((e) => e.blockId === "minecraft:stone_bricks")?.count, 2);
    const rtBoth = await readLitematic(new Uint8Array(fs.readFileSync(expBoth.litematicPath)), {
      requireSupportedDataVersion: true,
    });
    assert.equal(
      rtBoth.palette[rtBoth.paletteIndices[voxelIndex(1, 1, 1, rtBoth.size)]!]?.blockId,
      "minecraft:stone_bricks",
      "Bay 1 (1,1,1) MUST survive applying Bay 2!",
    );
    assert.equal(
      rtBoth.palette[rtBoth.paletteIndices[voxelIndex(4, 1, 1, rtBoth.size)]!]?.blockId,
      "minecraft:stone_bricks",
      "Bay 2 (4,1,1) MUST be built!",
    );

    // trial_revert & toggle off bay2 -> Bay 1 (1,1,1) stays 100% intact!
    const trBay2 = parseMcpJson(
      await mcp.callTool({
        name: "manage_groups",
        arguments: { projectId: pidA, action: "trial_revert", groupId: "bay2" },
      }),
    ) as { newRegressions: unknown[]; remainingPromisesMet: boolean };
    assert.equal(trBay2.newRegressions.length, 0);
    assert.equal(trBay2.remainingPromisesMet, true);

    const hideBay2 = parseMcpJson(
      await mcp.callTool({
        name: "manage_groups",
        arguments: {
          projectId: pidA,
          action: "toggle",
          groupId: "bay2",
          enabled: false,
          expectedRevision: revA,
        },
      }),
    );
    revA = (hideBay2.syncHeader as { currentRevision: number }).currentRevision;

    const expBay1Only = parseMcpJson(
      await mcp.callTool({
        name: "export_delivery",
        arguments: { projectId: pidA, expectedRevision: revA },
      }),
    ) as { litematicPath: string; activeGroupIds: string[] };
    assert.deepEqual(expBay1Only.activeGroupIds, ["pilot_bay"]);
    const rtBay1Only = await readLitematic(new Uint8Array(fs.readFileSync(expBay1Only.litematicPath)), {
      requireSupportedDataVersion: true,
    });
    assert.equal(
      rtBay1Only.palette[rtBay1Only.paletteIndices[voxelIndex(1, 1, 1, rtBay1Only.size)]!]?.blockId,
      "minecraft:stone_bricks",
      "Reverting bay2 MUST leave pilot_bay (1,1,1) intact!",
    );
    assert.equal(rtBay1Only.presence[voxelIndex(4, 1, 1, rtBay1Only.size)], VoxelPresence.AIR);

    // ---- Part (b): Critical exception (2-col glass onto door wall -> 2/4 withheld) BLOCKS script_apply until player confirms! ----
    const doorBase = makeIrBuilder({ x: 14, y: 6, z: 6 });
    const doorAfter = makeIrBuilder({ x: 14, y: 6, z: 6 });
    for (const b of [doorBase, doorAfter]) {
      for (let z = 0; z < 6; z++) {
        for (let x = 0; x < 14; x++) b.set(x, 0, z, "minecraft:stone");
      }
      for (let y = 1; y <= 4; y++) {
        for (let x = 0; x < 14; x++) b.set(x, y, 2, "minecraft:light_gray_wool");
      }
      b.set(10, 1, 2, "minecraft:oak_door", { facing: "south", half: "lower", hinge: "left", open: "false", powered: "false" });
      b.set(10, 2, 2, "minecraft:oak_door", { facing: "south", half: "upper", hinge: "left", open: "false", powered: "false" });
    }
    for (let y = 1; y <= 2; y++) {
      for (let x = 2; x <= 3; x++) doorAfter.set(x, y, 2, "minecraft:glass");
    }
    const doorBasePath = path.join(homeDir, "p002_door_base.litematic");
    const doorAfterPath = path.join(homeDir, "p002_door_after.litematic");
    fs.writeFileSync(doorBasePath, await writeLitematic(doorBase.ir));
    fs.writeFileSync(doorAfterPath, await writeLitematic(doorAfter.ir));

    const createdB = parseMcpJson(
      await mcp.callTool({
        name: "projects",
        arguments: { action: "create", schematicPath: doorBasePath, displayName: "P002DoorGate", skipRender: true },
      }),
    );
    const pidB = String(createdB.projectId);
    const revB = (createdB.syncHeader as { currentRevision: number }).currentRevision;

    const critPrev = parseMcpJson(
      await mcp.callTool({
        name: "inspect_space",
        arguments: {
          projectId: pidB,
          mode: "exemplar_preview",
          afterSchematicPath: doorAfterPath,
          exemplarBounds: { min: { x: 2, y: 1, z: 2 }, max: { x: 3, y: 2, z: 2 } },
          targetAnchor: { x: 10, y: 1, z: 2 },
          groupId: "glaze_door_wall",
        },
      }),
    ) as {
      patchPath: string;
      patchSha256: string;
      exceptionDigest: string;
      hasCriticalExceptions: boolean;
      requiresPlayerReview: boolean;
      skippedByExceptionCount: number;
      appliedOpCount: number;
    };
    assert.equal(critPrev.hasCriticalExceptions, true);
    assert.equal(critPrev.requiresPlayerReview, true);
    assert.equal(critPrev.skippedByExceptionCount, 2);
    assert.equal(critPrev.appliedOpCount, 2);

    // Unconfirmed script_apply MUST be BLOCKED with EXEMPLAR_PLAYER_REVIEW_REQUIRED!
    const blockedApply = parseMcpJson(
      await mcp.callTool({
        name: "script_apply",
        arguments: {
          projectId: pidB,
          expectedRevision: revB,
          patchPath: critPrev.patchPath,
          skipRender: true,
        },
      }),
    );
    assert.equal(blockedApply.ok, false);
    assert.match(String(blockedApply.workerError), /EXEMPLAR_PLAYER_REVIEW_REQUIRED/);

    // Copying the JSON to another file path MUST NOT bypass EXEMPLAR_PLAYER_REVIEW_REQUIRED!
    const copiedPatchPath = path.join(homeDir, "copied_bypass_patch.json");
    fs.writeFileSync(copiedPatchPath, fs.readFileSync(critPrev.patchPath));
    const blockedCopyApply = parseMcpJson(
      await mcp.callTool({
        name: "script_apply",
        arguments: {
          projectId: pidB,
          expectedRevision: revB,
          patchPath: copiedPatchPath,
          skipRender: true,
        },
      }),
    );
    assert.equal(blockedCopyApply.ok, false);
    assert.match(String(blockedCopyApply.workerError), /EXEMPLAR_PLAYER_REVIEW_REQUIRED/);

    // Unauthenticated POST /api/projects/:id/exemplar/confirm MUST fail 403!
    const unauthConfirm = await fetch(`${daemon.baseUrl}/api/projects/${pidB}/exemplar/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ patchPath: critPrev.patchPath }),
    });
    assert.equal(unauthConfirm.status, 403);

    // Player confirms via `renoblock player exemplar-confirm` CLI!
    const cliConfirm = await execFileAsync(process.execPath, [
      CLI_DIST_PATH,
      "player",
      "exemplar-confirm",
      "--project",
      pidB,
      "--patch",
      critPrev.patchPath,
      "--expected-revision",
      String(revB),
      "--exception-digest",
      critPrev.exceptionDigest,
      "--note",
      "Door withheld ok, glaze remaining column",
      "--home",
      homeDir,
    ]);
    const cliConfirmJson = JSON.parse(cliConfirm.stdout) as { review: { confirmedByPlayer: boolean } };
    assert.equal(cliConfirmJson.review.confirmedByPlayer, true);

    // Now script_apply SUCCEEDS and keeps door at x=10 intact while glazing x=11!
    const allowedApply = parseMcpJson(
      await mcp.callTool({
        name: "script_apply",
        arguments: {
          projectId: pidB,
          expectedRevision: revB,
          patchPath: critPrev.patchPath,
          skipRender: true,
        },
      }),
    );
    assert.equal(allowedApply.ok, true, `Confirmed exemplar apply failed: ${JSON.stringify(allowedApply)}`);
    const expDoor = parseMcpJson(
      await mcp.callTool({
        name: "export_delivery",
        arguments: {
          projectId: pidB,
          expectedRevision: (allowedApply.syncHeader as { currentRevision: number }).currentRevision,
        },
      }),
    ) as { litematicPath: string };
    const rtDoor = await readLitematic(new Uint8Array(fs.readFileSync(expDoor.litematicPath)), {
      requireSupportedDataVersion: true,
    });
    assert.equal(rtDoor.palette[rtDoor.paletteIndices[voxelIndex(10, 1, 2, rtDoor.size)]!]?.blockId, "minecraft:oak_door");
    assert.equal(rtDoor.palette[rtDoor.paletteIndices[voxelIndex(11, 1, 2, rtDoor.size)]!]?.blockId, "minecraft:glass");
  } finally {
    await mcp.close();
    await daemon.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

// ============================================================================
// Test 9: Wave 3.5 P0-03 — Conservative RED Protection When Out-of-Box Trace
//         Exhausts Budget (maxTraceDepth=4 & >64 synthetic twin + City 3 W4!)
// ============================================================================

test("Wave 3.5 P0-03: lowering maxTraceDepth=4 (or >64 column) still injects RED locks on unverified wall columns and blocks clearing (2,3,2)", async () => {
  const homeDir = makeTempDir("rb-w35-p003-home-");
  const worldDir = makeTempDir("rb-w35-p003-world-");
  const daemon = new RenoblockDaemonServer({
    homeDir,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });
  await daemon.start();
  const mcp = await connectMcp(daemon.baseUrl, "w35-p003");

  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeSyntheticLevelDat(worldDir, "BudgetExhaustedSignalWorld");

    // Synthetic twin mirroring City 3 W4 cropped box (2,60,2)..(8,63,6):
    //   - Column A at (4, z=4): wall from Y=63 down to Y=22 (38 blocks below window) + observer at (3, 22, 4) -> local (2,0..3,2)
    //   - Column B at (6, z=4): wall from Y=63 down to Y=-10 (70 blocks below window, exceeds default 64!) -> local (4,0..3,2)
    //   - Harmless stub C at (8, z=6): wall from Y=63 down to Y=58 (only 2 blocks below window, terminates on stone at Y=57) -> local (6,0..3,4) (outside Column B's +-1 neighbor box!)
    const sectionBlocksBySy = new Map<
      number,
      Array<{ lx: number; ly: number; lz: number; Name: string; Properties?: Record<string, string> }>
    >();
    const addBlock = (wx: number, wy: number, wz: number, Name: string, Properties?: Record<string, string>) => {
      const sy = Math.floor(wy / 16);
      const ly = wy - sy * 16;
      let list = sectionBlocksBySy.get(sy);
      if (!list) {
        list = [];
        sectionBlocksBySy.set(sy, list);
      }
      list.push({ lx: wx, ly, lz: wz, Name, ...(Properties ? { Properties } : {}) });
    };

    const wallProps = { east: "none", north: "none", south: "none", up: "true", waterlogged: "false", west: "none" };
    // Floor stone at Y=60 inside window except columns
    for (let wz = 0; wz < 16; wz++) {
      for (let wx = 0; wx < 16; wx++) {
        if ((wx === 4 && wz === 4) || (wx === 6 && wz === 4) || (wx === 8 && wz === 6)) continue;
        addBlock(wx, 60, wz, "minecraft:stone");
      }
    }
    // Column A: Y=22..63 + observer at (3,22,4)
    for (let wy = 22; wy <= 63; wy++) addBlock(4, wy, 4, "minecraft:cobblestone_wall", wallProps);
    addBlock(3, 22, 4, "minecraft:observer", { facing: "west", powered: "false" });
    // Column B: Y=-10..63 (70 blocks below Y=60!)
    for (let wy = -10; wy <= 63; wy++) addBlock(6, wy, 4, "minecraft:cobblestone_wall", wallProps);
    // Harmless stub C: Y=58..63 ending on stone at Y=57 (outsideLength=2 < 4)
    for (let wy = 58; wy <= 63; wy++) addBlock(8, wy, 6, "minecraft:cobblestone_wall", wallProps);
    addBlock(8, 57, 6, "minecraft:stone");

    const sections = [...sectionBlocksBySy.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([sy, blocks]) => makeMcaSection(sy, blocks));

    const chunk00 = {
      DataVersion: new NBT.Int32(4671),
      Status: "minecraft:full",
      xPos: new NBT.Int32(0),
      zPos: new NBT.Int32(0),
      yPos: new NBT.Int32(-4),
      sections,
      block_entities: [],
    };
    fs.writeFileSync(path.join(worldDir, "region", "r.0.0.mca"), await buildSyntheticMcaBuffer([{ lx: 0, lz: 0, nbt: chunk00 }]));

    const cropBounds: Bounds3 = { min: { x: 2, y: 60, z: 2 }, max: { x: 8, y: 63, z: 6 } };

    // 1. Short budget maxTraceDepth=4 MUST still RED-lock BOTH deep columns (2,0..3,2) & (4,0..3,2) and block clearing (2,3,2)!
    const shortRes = parseMcpJson(
      await mcp.callTool({
        name: "projects",
        arguments: {
          action: "create_from_world",
          worldDir,
          bounds: cropBounds,
          maxTraceDepth: 4,
          displayName: "SynthW4Depth4",
          skipRender: true,
        },
      }),
    );
    assert.ok(Number(shortRes.injectedBoundaryLockCount) >= 2, `Expected >=2 RED locks at depth 4, got ${JSON.stringify(shortRes)}`);
    assert.ok(Number(shortRes.unverifiedBoundaryDepsCount) >= 2, `Expected >=2 unverifiedBoundaryDepsCount at depth 4`);

    const shortPts = parseMcpJson(
      await mcp.callTool({
        name: "inspect_space",
        arguments: {
          projectId: String(shortRes.projectId),
          mode: "point",
          target: "base",
          points: [
            { x: 2, y: 0, z: 2 }, // Column A bottom
            { x: 2, y: 3, z: 2 }, // Column A top (matches W4 (305,63,-371)!)
            { x: 4, y: 0, z: 2 }, // Column B bottom
            { x: 6, y: 0, z: 4 }, // Harmless 2-block stub ending naturally on stone -> stays GREEN!
          ],
        },
      }),
    ) as { points: Array<{ lock: { code: number; reason: string | null } }> };
    assert.equal(shortPts.points[0]!.lock.code, PermissionCode.RED);
    assert.equal(shortPts.points[1]!.lock.code, PermissionCode.RED);
    assert.equal(shortPts.points[2]!.lock.code, PermissionCode.RED);
    assert.equal(shortPts.points[3]!.lock.code, PermissionCode.GREEN, "Short natural-end wall stub must NOT be falsely locked");

    const breakShort = parseMcpJson(
      await mcp.callTool({
        name: "script_apply",
        arguments: {
          projectId: String(shortRes.projectId),
          expectedRevision: 1,
          skipRender: true,
          scriptSource: `export function renovate(ctx) { ctx.inGroup("cut_col", () => { ctx.clear(2, 3, 2); }); }`,
        },
      }),
    );
    assert.equal(breakShort.ok, false, "Clearing (2,3,2) under maxTraceDepth=4 MUST be blocked by conservative RED lock!");

    // 2. Default maxTraceDepth=64 ALSO conservatively RED-locks >64-block Column B!
    const defaultRes = parseMcpJson(
      await mcp.callTool({
        name: "projects",
        arguments: {
          action: "create_from_world",
          worldDir,
          bounds: cropBounds,
          displayName: "SynthW4Depth64",
          skipRender: true,
        },
      }),
    );
    assert.ok(Number(defaultRes.injectedBoundaryLockCount) >= 2);
    assert.ok(Number(defaultRes.unverifiedBoundaryDepsCount) >= 1, "70-block column exceeding default 64 MUST count as unverified");

    const defPts = parseMcpJson(
      await mcp.callTool({
        name: "inspect_space",
        arguments: {
          projectId: String(defaultRes.projectId),
          mode: "point",
          target: "base",
          points: [
            { x: 2, y: 0, z: 2 },
            { x: 4, y: 0, z: 2 },
          ],
        },
      }),
    ) as { points: Array<{ lock: { code: number } }> };
    assert.equal(defPts.points[0]!.lock.code, PermissionCode.RED);
    assert.equal(defPts.points[1]!.lock.code, PermissionCode.RED);

    // 3. Real City 3 W4 cropped box (303,60,-373)..(309,63,-369) with maxTraceDepth=4 (guarded by fs.existsSync, strictly read-only!)
    const city3 = resolveLocalRealWorld("City 3 compressed");
    if (city3 && fs.existsSync(city3)) {
      const w4ShortRes = parseMcpJson(
        await mcp.callTool({
          name: "projects",
          arguments: {
            action: "create_from_world",
            worldDir: city3,
            bounds: { min: { x: 303, y: 60, z: -373 }, max: { x: 309, y: 63, z: -369 } },
            maxTraceDepth: 4,
            displayName: "City3W4Depth4",
            skipRender: true,
          },
        }),
      );
      assert.ok(Number(w4ShortRes.injectedBoundaryLockCount) >= 2, "City 3 W4 at maxTraceDepth=4 MUST still inject >=2 RED locks");
      assert.ok(Number(w4ShortRes.unverifiedBoundaryDepsCount) >= 2, "City 3 W4 at maxTraceDepth=4 MUST record >=2 unverifiedBoundaryDepsCount");

      const w4ShortPts = parseMcpJson(
        await mcp.callTool({
          name: "inspect_space",
          arguments: {
            projectId: String(w4ShortRes.projectId),
            mode: "point",
            target: "base",
            points: [
              { x: 2, y: 0, z: 2 },
              { x: 2, y: 3, z: 2 },
              { x: 4, y: 0, z: 2 },
            ],
          },
        }),
      ) as { points: Array<{ lock: { code: number } }> };
      assert.equal(w4ShortPts.points[0]!.lock.code, PermissionCode.RED);
      assert.equal(w4ShortPts.points[1]!.lock.code, PermissionCode.RED);
      assert.equal(w4ShortPts.points[2]!.lock.code, PermissionCode.RED);

      const breakW4 = parseMcpJson(
        await mcp.callTool({
          name: "script_apply",
          arguments: {
            projectId: String(w4ShortRes.projectId),
            expectedRevision: 1,
            skipRender: true,
            scriptSource: `export function renovate(ctx) { ctx.inGroup("cut_w4", () => { ctx.clear(2, 3, 2); }); }`,
          },
        }),
      );
      assert.equal(breakW4.ok, false, "City 3 W4 clearing (2,3,2) under maxTraceDepth=4 MUST be blocked!");
    }
  } finally {
    await mcp.close();
    await daemon.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});
