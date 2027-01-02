import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { deflateSync, gunzipSync, gzipSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import * as NBT from "nbtify";
import {
  decodeWorldMapTileBinary,
  WORLD_MAP_TILE_MAGIC,
  type Bounds3,
  type ChunkCoord,
  type ChunkScopeIsland,
  type ProjectId,
  type WorldChunkWorkScopeState,
  type WorldDeltaEntry,
  type WorldDeltaLayerSummary,
  type WorldMapOverviewSummary,
  type WorldMapTileData,
  type WorldWindowSessionRef,
} from "@renoblock/contracts";
import { decodeRegionPyramidFile, packSectionBlockStates } from "@renoblock/io";
import {
  BINARY_CHUNK_MESH_MAGIC,
  decodeBinaryChunkMesh,
  decodeWorldMapTopAtlasBinary,
  WORLD_MAP_TOP_ATLAS_MAGIC_U32,
  type DecodedBinaryChunkMesh,
} from "@renoblock/render";
import {
  buildUncommittedDeltaMapForDimension,
  computeChunkNeighborRegionMtimeStamp,
  computeEffectiveMapRenderThreads,
  computeTileRegionMtimeStamp,
  extractNetWorldDeltaChangesFromIr,
  getCpuThreadCount,
  invalidateTileRegionMtimeCache,
  RenoblockDaemonServer,
  TileRequestCancelledError,
} from "../index.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function locateTheHouseWorldDir(): string | null {
  return locateFixtureWorldDir("The House");
}

function locateCity3WorldDir(): string | null {
  return locateFixtureWorldDir("City 3 compressed");
}

function locateFixtureWorldDir(folderName: string): string | null {
  const candidates: string[] = [
    path.resolve(process.cwd(), "temp", "存档或建筑", folderName),
  ];
  try {
    const common = execSync("git rev-parse --git-common-dir", {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (common) {
      const mainRepo = path.dirname(path.resolve(common));
      candidates.push(path.join(mainRepo, "temp", "存档或建筑", folderName));
    }
  } catch {
    // ignore outside git repo
  }
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.existsSync(path.join(c, "level.dat"))) {
      return c;
    }
  }
  return null;
}

interface SyntheticChunkBlock {
  readonly lx: number;
  readonly wy: number;
  readonly lz: number;
  readonly name: string;
  readonly properties?: Record<string, string>;
}

async function writeSyntheticLevelDat(
  worldDir: string,
  opts: {
    readonly dataVersion?: number;
    readonly levelName?: string;
    readonly playerPos?: readonly [number, number, number];
    readonly playerDimension?: string;
  } = {},
): Promise<void> {
  const dv = opts.dataVersion ?? 4671;
  const dataObj: Record<string, unknown> = {
    DataVersion: new NBT.Int32(dv),
    LevelName: opts.levelName ?? "D3SyntheticWorld",
    Version: { Id: new NBT.Int32(dv), Name: dv === 4671 ? "1.21.11" : `dv-${dv}` },
    SpawnX: new NBT.Int32(8),
    SpawnY: new NBT.Int32(65),
    SpawnZ: new NBT.Int32(8),
  };
  if (opts.playerPos) {
    dataObj.Player = {
      Pos: [opts.playerPos[0], opts.playerPos[1], opts.playerPos[2]],
      Dimension: opts.playerDimension ?? "minecraft:overworld",
    };
  }
  const lvlRaw = await NBT.write(
    new NBT.NBTData({ Data: dataObj }, { endian: "big", compression: null, bedrockLevel: false }),
    { endian: "big", compression: null, bedrockLevel: false },
  );
  fs.writeFileSync(path.join(worldDir, "level.dat"), gzipSync(Buffer.from(lvlRaw)));
}

async function buildChunkNbtBytes(opts: {
  readonly cx: number;
  readonly cz: number;
  readonly xPosOverride?: number;
  readonly status?: string;
  readonly dataVersion?: number;
  readonly belowZeroRetrogen?: Record<string, unknown>;
  readonly blocks?: readonly SyntheticChunkBlock[];
  readonly floorBlock?: string;
  readonly floorY?: number;
}): Promise<Uint8Array> {
  const bySection = new Map<number, SyntheticChunkBlock[]>();
  const addBlock = (b: SyntheticChunkBlock) => {
    const sy = Math.floor(b.wy / 16);
    let arr = bySection.get(sy);
    if (!arr) {
      arr = [];
      bySection.set(sy, arr);
    }
    arr.push(b);
  };

  if (opts.floorBlock) {
    const fy = opts.floorY ?? 64;
    for (let z = 0; z < 16; z++) {
      for (let x = 0; x < 16; x++) {
        addBlock({ lx: x, wy: fy, lz: z, name: opts.floorBlock });
      }
    }
  }
  for (const b of opts.blocks ?? []) {
    addBlock(b);
  }
  if (bySection.size === 0) {
    for (let z = 0; z < 16; z++) {
      for (let x = 0; x < 16; x++) {
        addBlock({ lx: x, wy: 64, lz: z, name: "minecraft:grass_block" });
      }
    }
  }

  const sections: Record<string, unknown>[] = [];
  const sortedSys = [...bySection.keys()].sort((a, b) => a - b);
  for (const sy of sortedSys) {
    const items = bySection.get(sy)!;
    const palette: Record<string, unknown>[] = [{ Name: "minecraft:air" }];
    const palMap = new Map<string, number>([["minecraft:air", 0]]);
    const intern = (name: string, props?: Record<string, string>): number => {
      const key = props
        ? `${name}[${Object.keys(props)
            .sort()
            .map((k) => `${k}=${props[k]}`)
            .join(",")}]`
        : name;
      let idx = palMap.get(key);
      if (idx === undefined) {
        idx = palette.length;
        palette.push(props ? { Name: name, Properties: props } : { Name: name });
        palMap.set(key, idx);
      }
      return idx;
    };

    const indices = new Uint16Array(4096);
    for (const b of items) {
      const ly = ((b.wy % 16) + 16) % 16;
      indices[(ly << 8) | (b.lz << 4) | b.lx] = intern(b.name, b.properties);
    }

    const block_states =
      palette.length === 1
        ? { palette }
        : { palette, data: packSectionBlockStates(indices, palette.length) };
    sections.push({
      Y: new NBT.Int8(sy),
      biomes: { palette: ["minecraft:plains"] },
      block_states,
      BlockLight: new Int8Array(2048),
      SkyLight: new Int8Array(2048).fill(-1),
    });
  }

  const root: Record<string, unknown> = {
    DataVersion: new NBT.Int32(opts.dataVersion ?? 4671),
    Status: opts.status ?? "minecraft:full",
    xPos: new NBT.Int32(opts.xPosOverride ?? opts.cx),
    zPos: new NBT.Int32(opts.cz),
    yPos: new NBT.Int32(-4),
    LastUpdate: 100n,
    InhabitedTime: 50n,
    isLightOn: new NBT.Int8(1),
    Heightmaps: { WORLD_SURFACE: new BigInt64Array(37) },
    sections,
    block_entities: [],
    block_ticks: [],
    fluid_ticks: [],
    PostProcessing: [],
    structures: { starts: {}, References: {} },
    ...(opts.belowZeroRetrogen ? { below_zero_retrogen: opts.belowZeroRetrogen } : {}),
  };

  const raw = await NBT.write(
    new NBT.NBTData(root, { endian: "big", compression: null, bedrockLevel: false }),
    { endian: "big", compression: null, bedrockLevel: false },
  );
  return new Uint8Array(raw);
}

function packMcaRegion(
  chunks: readonly { readonly lx: number; readonly lz: number; readonly rawNbt: Uint8Array }[],
): Buffer {
  const records: Array<{ readonly slot: number; readonly buf: Buffer; readonly sectors: number }> = [];
  let totalSectors = 2;
  for (const ch of chunks) {
    const comp = deflateSync(Buffer.from(ch.rawNbt));
    const len = comp.byteLength + 1;
    const sectors = Math.ceil((4 + len) / 4096);
    const rec = Buffer.alloc(sectors * 4096);
    rec.writeUInt32BE(len, 0);
    rec[4] = 2; // Zlib
    comp.copy(rec, 5);
    records.push({ slot: ch.lx + ch.lz * 32, buf: rec, sectors });
    totalSectors += sectors;
  }

  const out = Buffer.alloc(totalSectors * 4096);
  let nextSector = 2;
  for (let i = 0; i < records.length; i++) {
    const r = records[i]!;
    r.buf.copy(out, nextSector * 4096);
    out.writeUInt32BE(((nextSector << 8) | r.sectors) >>> 0, r.slot * 4);
    out.writeUInt32BE(1700000100 + i, 4096 + r.slot * 4);
    nextSector += r.sectors;
  }
  return out;
}

async function callMcpTool(
  mcpUrl: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ readonly isError: boolean; readonly rawText: string; readonly json: Record<string, unknown> }> {
  const client = new Client({ name: "d3-test-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl));
  await client.connect(transport);
  try {
    const res = await client.callTool({ name, arguments: args });
    const first = (res.content as Array<{ type: string; text?: string }>).find((c) => c.type === "text");
    const rawText = first?.text ?? "";
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      // plain text error
    }
    return { isError: Boolean(res.isError), rawText, json };
  } finally {
    await client.close();
  }
}

async function listMcpTools(mcpUrl: string) {
  const client = new Client({ name: "d3-test-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl));
  await client.connect(transport);
  try {
    return await client.listTools();
  } finally {
    await client.close();
  }
}

// ---------------------------------------------------------------------------
// 1. 1 Physical World = 1 Project Dedup, Multi-Dim & Whole-World Detail/Overview
// ---------------------------------------------------------------------------

test("D3-A1 · 1 physical world = 1 project dedup across Overworld/Nether/End + getProjectDetail without activeWindow", async () => {
  const tmpHome = makeTempDir("rb-d3-dedup-home-");
  const worldDir = makeTempDir("rb-d3-dedup-world-");
  const daemon = new RenoblockDaemonServer({
    homeDir: tmpHome,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });

  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    fs.mkdirSync(path.join(worldDir, "DIM-1", "region"), { recursive: true });
    fs.mkdirSync(path.join(worldDir, "DIM1", "region"), { recursive: true });
    await writeSyntheticLevelDat(worldDir, {
      levelName: "MultiDimWorld",
      playerPos: [8, 65, 8],
      playerDimension: "minecraft:overworld",
    });

    const owChunk = await buildChunkNbtBytes({ cx: 0, cz: 0, floorBlock: "minecraft:grass_block" });
    const netherChunk = await buildChunkNbtBytes({ cx: 0, cz: 0, floorBlock: "minecraft:netherrack" });
    const endChunk = await buildChunkNbtBytes({ cx: 0, cz: 0, floorBlock: "minecraft:end_stone" });
    fs.writeFileSync(path.join(worldDir, "region", "r.0.0.mca"), packMcaRegion([{ lx: 0, lz: 0, rawNbt: owChunk }]));
    fs.writeFileSync(
      path.join(worldDir, "DIM-1", "region", "r.0.0.mca"),
      packMcaRegion([{ lx: 0, lz: 0, rawNbt: netherChunk }]),
    );
    fs.writeFileSync(
      path.join(worldDir, "DIM1", "region", "r.0.0.mca"),
      packMcaRegion([{ lx: 0, lz: 0, rawNbt: endChunk }]),
    );

    await daemon.start();
    const baseUrl = daemon.baseUrl;
    const headers = { "Content-Type": "application/json", "X-Renoblock-Csrf": daemon.csrfToken };

    // 1st open-world -> 201 Created
    const open1Res = await fetch(`${baseUrl}/api/projects/open-world`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worldDir }),
    });
    assert.equal(open1Res.status, 201);
    const open1 = (await open1Res.json()) as {
      created: boolean;
      reusedExisting: boolean;
      project: { record: { projectId: ProjectId; source: { mode: string; availableDimensions: string[] } } };
      overview: WorldMapOverviewSummary;
      scope: WorldChunkWorkScopeState;
    };
    assert.equal(open1.created, true);
    assert.equal(open1.reusedExisting, false);
    assert.equal(open1.project.record.source.mode, "whole_world_ref");
    assert.deepEqual(open1.overview.availableDimensions, [
      "minecraft:overworld",
      "minecraft:the_nether",
      "minecraft:the_end",
    ]);
    const projectId = open1.project.record.projectId;

    // 2nd open-world (using non-canonical path spelling via /.) -> 200 Reused, EXACT same projectId!
    const open2Res = await fetch(`${baseUrl}/api/projects/open-world`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worldDir: path.join(worldDir, ".") }),
    });
    assert.equal(open2Res.status, 200);
    const open2 = (await open2Res.json()) as {
      created: boolean;
      reusedExisting: boolean;
      project: { record: { projectId: ProjectId } };
    };
    assert.equal(open2.created, false);
    assert.equal(open2.reusedExisting, true);
    assert.equal(open2.project.record.projectId, projectId);

    // GET /api/projects/:id MUST work cleanly even when activeWindow === null!
    const detailRes = await fetch(`${baseUrl}/api/projects/${projectId}`);
    assert.equal(detailRes.status, 200);
    const detailJson = (await detailRes.json()) as {
      detail: {
        isWholeWorld: boolean;
        hasActiveWindow: boolean;
        activeWindow: WorldWindowSessionRef | null;
        worldScope: WorldChunkWorkScopeState;
        worldIslands: ChunkScopeIsland[];
        worldDeltaSummary: WorldDeltaLayerSummary | null;
      };
    };
    assert.equal(detailJson.detail.isWholeWorld, true);
    assert.equal(detailJson.detail.hasActiveWindow, false);
    assert.equal(detailJson.detail.activeWindow, null);
    assert.equal(detailJson.detail.worldScope.mode, "allow_adjacent_2");
    assert.deepEqual(detailJson.detail.worldIslands, []);
    assert.equal(detailJson.detail.worldDeltaSummary?.changedVoxelCount, 0);

    // Multi-dimension map overview endpoints across Overworld / Nether / End
    for (const dim of ["minecraft:overworld", "minecraft:the_nether", "minecraft:the_end"]) {
      const ovRes = await fetch(
        `${baseUrl}/api/projects/${projectId}/map/overview?dimensionId=${encodeURIComponent(dim)}`,
      );
      assert.equal(ovRes.status, 200);
      const ov = (await ovRes.json()) as {
        overview: WorldMapOverviewSummary;
        effectiveMapRenderThreads: number;
        cpuThreads: number;
      };
      assert.equal(ov.overview.dimensionId, dim);
      assert.equal(ov.overview.totalPopulatedChunks, 1);
      assert.ok(ov.effectiveMapRenderThreads >= 1);
      assert.ok(ov.cpuThreads >= 1);
    }

    // World availability light works on whole_world_ref without activeWindow
    const availRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/availability`);
    assert.equal(availRes.status, 200);
    const avail = (await availRes.json()) as { light: string; reasonCode: string };
    assert.equal(avail.light, "green");
    assert.equal(avail.reasonCode, "SAFE_TO_ENTER");

    // MCP projects(action="overview") works cleanly with no active window & exact 9 tools!
    const mcpUrl = `${baseUrl}/mcp?client=agy`;
    const listed = await listMcpTools(mcpUrl);
    assert.equal(listed.tools.length, 9, `MCP tool count MUST remain strictly 9, got ${listed.tools.length}`);
    const mgTool = listed.tools.find((t) => t.name === "manage_groups");
    assert.ok(mgTool, "manage_groups tool must exist");
    const mgProps = (mgTool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
    assert.equal("permanentReject" in mgProps, false, "permanentReject must NOT appear in visible MCP schema");
    assert.equal("restoreRejected" in mgProps, false, "restoreRejected must NOT appear in visible MCP schema");

    const mcpOv = await callMcpTool(mcpUrl, "projects", {
      action: "overview",
      projectId,
      skipRender: true,
    });
    assert.equal(mcpOv.isError, false, mcpOv.rawText);
    assert.equal(mcpOv.json.isWholeWorld, true);
    assert.equal(mcpOv.json.hasActiveWindow, false);
    assert.deepEqual(mcpOv.json.availableDimensions, [
      "minecraft:overworld",
      "minecraft:the_nether",
      "minecraft:the_end",
    ]);
    assert.ok(mcpOv.json.worldScope);
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. ChunkWorkScope, 409 SCOPE_ERASE_HAS_UNCOMMITTED & P0-5 Anti-Bypass Ledger
// ---------------------------------------------------------------------------

test("D3-A1 · ChunkWorkScope add/merge/erase + 409 SCOPE_ERASE_HAS_UNCOMMITTED + P0-5 anti-bypass AI 2-chunk ledger", async () => {
  const tmpHome = makeTempDir("rb-d3-scope-home-");
  const worldDir = makeTempDir("rb-d3-scope-world-");
  const daemon = new RenoblockDaemonServer({
    homeDir: tmpHome,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });

  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeSyntheticLevelDat(worldDir, { levelName: "ScopeLedgerWorld" });

    // Region (0,0) chunks:
    // Green: (0,0), (1,0), (2,0), (3,0), (4,0), (5,0), (0,1), (0,2)
    // Yellow incomplete: (0,3)
    // Yellow retrogen: (1,3)
    // Red slot mismatch: (1,1) claims xPos=99
    // Region (-1,0) chunk (-1,0) -> lx=31, lz=0 (Green!)
    const r00Chunks = await Promise.all([
      { lx: 0, lz: 0, p: buildChunkNbtBytes({ cx: 0, cz: 0 }) },
      { lx: 1, lz: 0, p: buildChunkNbtBytes({ cx: 1, cz: 0 }) },
      { lx: 2, lz: 0, p: buildChunkNbtBytes({ cx: 2, cz: 0 }) },
      { lx: 3, lz: 0, p: buildChunkNbtBytes({ cx: 3, cz: 0 }) },
      { lx: 4, lz: 0, p: buildChunkNbtBytes({ cx: 4, cz: 0 }) },
      { lx: 5, lz: 0, p: buildChunkNbtBytes({ cx: 5, cz: 0 }) },
      { lx: 0, lz: 1, p: buildChunkNbtBytes({ cx: 0, cz: 1 }) },
      { lx: 0, lz: 2, p: buildChunkNbtBytes({ cx: 0, cz: 2 }) },
      { lx: 0, lz: 3, p: buildChunkNbtBytes({ cx: 0, cz: 3, status: "minecraft:features" }) },
      {
        lx: 1,
        lz: 3,
        p: buildChunkNbtBytes({ cx: 1, cz: 3, belowZeroRetrogen: { target_status: "minecraft:full" } }),
      },
      { lx: 1, lz: 1, p: buildChunkNbtBytes({ cx: 1, cz: 1, xPosOverride: 99 }) },
    ].map(async (c) => ({ lx: c.lx, lz: c.lz, rawNbt: await c.p })));
    fs.writeFileSync(path.join(worldDir, "region", "r.0.0.mca"), packMcaRegion(r00Chunks));

    const rNeg10 = packMcaRegion([
      { lx: 31, lz: 0, rawNbt: await buildChunkNbtBytes({ cx: -1, cz: 0 }) },
    ]);
    fs.writeFileSync(path.join(worldDir, "region", "r.-1.0.mca"), rNeg10);

    await daemon.start();
    const baseUrl = daemon.baseUrl;
    const headers = { "Content-Type": "application/json", "X-Renoblock-Csrf": daemon.csrfToken };

    const openRes = await fetch(`${baseUrl}/api/projects/open-world`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worldDir }),
    });
    assert.equal(openRes.status, 201);
    const { project } = (await openRes.json()) as { project: { record: { projectId: ProjectId } } };
    const projectId = project.record.projectId;
    const dim = "minecraft:overworld";

    // Add 2 disconnected chunks -> 2 islands; label (0,0); merge them -> label survives!
    const add1 = await fetch(`${baseUrl}/api/projects/${projectId}/world/scope`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "add_chunks", dimensionId: dim, chunks: [{ cx: 0, cz: 0 }, { cx: 2, cz: 0 }] }),
    });
    assert.equal(add1.status, 200);
    const add1Json = (await add1.json()) as { islands: ChunkScopeIsland[] };
    assert.equal(add1Json.islands.length, 2);

    const lblRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/scope`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: "label_anchor",
        dimensionId: dim,
        anchor: { cx: 0, cz: 0 },
        label: "主城中心",
      }),
    });
    assert.equal(lblRes.status, 200);

    const mergeRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/scope`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: "add_chunks",
        dimensionId: dim,
        chunks: [{ cx: 1, cz: 0 }, { cx: 3, cz: 0 }],
      }),
    });
    assert.equal(mergeRes.status, 200);
    const mergeJson = (await mergeRes.json()) as { islands: ChunkScopeIsland[] };
    assert.equal(mergeJson.islands.length, 1);
    assert.equal(mergeJson.islands[0]!.chunkCount, 4);
    assert.equal(mergeJson.islands[0]!.label, "主城中心");

    // Inject uncommitted WorldDelta entries into chunks (2,0) & (3,0)
    const sampleChanges: WorldDeltaEntry[] = [
      { x: 34, y: 65, z: 4, prevStateStr: null, nextStateStr: "minecraft:stone_bricks", groupId: "grp/plaza" },
      { x: 50, y: 65, z: 4, prevStateStr: null, nextStateStr: "minecraft:oak_planks", groupId: "grp/gate" },
    ];
    await daemon.store.mergeWindowDeltaForProject(projectId, dim, { x: 0, y: 0, z: 0 }, sampleChanges);

    // Erase (2,0) WITHOUT uncommittedPolicy -> HTTP 409 SCOPE_ERASE_HAS_UNCOMMITTED!
    const erase409 = await fetch(`${baseUrl}/api/projects/${projectId}/world/scope`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "erase_chunks", dimensionId: dim, chunks: [{ cx: 2, cz: 0 }] }),
    });
    assert.equal(erase409.status, 409);
    const err409 = (await erase409.json()) as {
      error: string;
      affectedChunks: ChunkCoord[];
      affectedVoxelCount: number;
      affectedGroupIds: string[];
    };
    assert.equal(err409.error, "SCOPE_ERASE_HAS_UNCOMMITTED");
    assert.equal(err409.affectedVoxelCount, 1);
    assert.deepEqual(err409.affectedChunks, [{ cx: 2, cz: 0 }]);
    assert.deepEqual(err409.affectedGroupIds, ["grp/plaza"]);

    // Erase (2,0) WITH keep_draft -> 200, chunk excluded AND delta entry preserved!
    const eraseKeep = await fetch(`${baseUrl}/api/projects/${projectId}/world/scope`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: "erase_chunks",
        dimensionId: dim,
        chunks: [{ cx: 2, cz: 0 }],
        uncommittedPolicy: "keep_draft",
      }),
    });
    assert.equal(eraseKeep.status, 200);
    assert.equal(
      buildUncommittedDeltaMapForDimension(daemon.store.getWorldDeltaStore(projectId), dim).has("34,65,4"),
      true,
      "keep_draft must keep uncommitted delta entry",
    );

    // Erase (3,0) WITH revert_draft -> 200, chunk excluded AND delta entry reverted!
    const eraseRevert = await fetch(`${baseUrl}/api/projects/${projectId}/world/scope`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: "erase_chunks",
        dimensionId: dim,
        chunks: [{ cx: 3, cz: 0 }],
        uncommittedPolicy: "revert_draft",
      }),
    });
    assert.equal(eraseRevert.status, 200);
    assert.equal(
      buildUncommittedDeltaMapForDimension(daemon.store.getWorldDeltaStore(projectId), dim).has("50,65,4"),
      false,
      "revert_draft must remove uncommitted delta entries in erased chunk",
    );

    // Erase (1,0) so we have a clean single-chunk S0=[(0,0)] test setup (first re-add (1,0) is cleared below,
    // actually let's test fresh S0 = [(0,0)] on a clean dimension setup by re-adding (0,0) only and erasing (1,0)?
    // Wait: if we erase (1,0), (1,0) enters excludedChunks! So let's open a second synthetic world OR use (0,0) -> adjacent green (0,1), (-1,0), (1,0)!
    // Notice right now playerChunks is [(0,0), (1,0)] and excludedChunks is [(2,0), (3,0)].
    // Let's test P0-5 directly with S0 = [(0,0), (1,0)]!
    // Adjacent green to S0: (-1,0), (0,1), (2,0)[excluded!], (1,1)[red!].
    // Wait: let's add (0,2) is NOT adjacent to S0 (distance 2 from (0,0))!
    // Let's also verify (0,3) yellow incomplete, (1,3) yellow retrogen, (1,1) red, (2,0) excluded!
    const mcpUrl = `${baseUrl}/mcp?client=agy`;

    // Yellow incomplete (0,3) -> REJECTED (never proposed!)
    const reqYellow = await callMcpTool(mcpUrl, "projects", {
      action: "request_scope",
      projectId,
      dimensionId: dim,
      chunks: [{ cx: 0, cz: 3 }],
      reason: "Try yellow incomplete",
    });
    assert.equal(reqYellow.isError, false, reqYellow.rawText);
    assert.equal(reqYellow.json.outcome, "rejected");
    assert.equal(reqYellow.json.reasonCode, "CHUNK_NOT_ELIGIBLE");

    // Yellow retrogen (1,3) -> REJECTED
    const reqRetrogen = await callMcpTool(mcpUrl, "projects", {
      action: "request_scope",
      projectId,
      dimensionId: dim,
      chunks: [{ cx: 1, cz: 3 }],
      reason: "Try yellow retrogen",
    });
    assert.equal(reqRetrogen.json.outcome, "rejected");
    assert.equal(reqRetrogen.json.reasonCode, "CHUNK_NOT_ELIGIBLE");

    // Red corrupt/mismatch (1,1) -> REJECTED
    const reqRed = await callMcpTool(mcpUrl, "projects", {
      action: "request_scope",
      projectId,
      dimensionId: dim,
      chunks: [{ cx: 1, cz: 1 }],
      reason: "Try red mismatch",
    });
    assert.equal(reqRed.json.outcome, "rejected");
    assert.equal(reqRed.json.reasonCode, "CHUNK_NOT_ELIGIBLE");

    // Player-excluded (2,0) -> REJECTED (even though it's green & adjacent to S0!)
    const reqExcluded = await callMcpTool(mcpUrl, "projects", {
      action: "request_scope",
      projectId,
      dimensionId: dim,
      chunks: [{ cx: 2, cz: 0 }],
      reason: "Try player-erased chunk",
    });
    assert.equal(reqExcluded.json.outcome, "rejected");
    assert.equal(reqExcluded.json.reasonCode, "CHUNK_PLAYER_EXCLUDED");

    // Non-adjacent green (0,2) -> proposal_created (NOT_DIRECTLY_ADJACENT_TO_S0)
    const reqNonAdj = await callMcpTool(mcpUrl, "projects", {
      action: "request_scope",
      projectId,
      dimensionId: dim,
      chunks: [{ cx: 0, cz: 2 }],
      reason: "Non-adjacent green",
    });
    assert.equal(reqNonAdj.json.outcome, "proposal_created");
    assert.ok((reqNonAdj.json.proposalReasons as string[]).includes("NOT_DIRECTLY_ADJACENT_TO_S0"));

    // 1st adjacent green (0,1) -> auto_applied!
    const reqAuto1 = await callMcpTool(mcpUrl, "projects", {
      action: "request_scope",
      projectId,
      dimensionId: dim,
      chunks: [{ cx: 0, cz: 1 }],
      reason: "Roof overhang",
    });
    assert.equal(reqAuto1.json.outcome, "auto_applied");
    assert.deepEqual(reqAuto1.json.addedChunks, [{ cx: 0, cz: 1 }]);

    // Chain-hop check: (0,2) is now adjacent to AI's (0,1), NOT directly adjacent to S0=[(0,0),(1,0)] -> MUST create proposal!
    const reqChainHop = await callMcpTool(mcpUrl, "projects", {
      action: "request_scope",
      projectId,
      dimensionId: dim,
      chunks: [{ cx: 0, cz: 2 }],
      reason: "Attempt chain hop off AI chunk",
    });
    assert.equal(reqChainHop.json.outcome, "proposal_created");
    assert.ok((reqChainHop.json.proposalReasons as string[]).includes("NOT_DIRECTLY_ADJACENT_TO_S0"));

    // 2nd adjacent green (-1,0) -> auto_applied!
    const reqAuto2 = await callMcpTool(mcpUrl, "projects", {
      action: "request_scope",
      projectId,
      dimensionId: dim,
      chunks: [{ cx: -1, cz: 0 }],
      reason: "West garden trim",
    });
    assert.equal(reqAuto2.json.outcome, "auto_applied");

    // Revoke AI chunk (-1,0) -> aiAddedChunks loses (-1,0), BUT consumedAutoChunks NEVER refunds!
    const revokeRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/scope`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "revoke_ai_chunk", dimensionId: dim, chunks: [{ cx: -1, cz: 0 }] }),
    });
    assert.equal(revokeRes.status, 200);
    const afterRevoke = (await revokeRes.json()) as { scope: WorldChunkWorkScopeState };
    const dimScopeAfterRevoke = afterRevoke.scope.byDimension[dim]!;
    assert.deepEqual(dimScopeAfterRevoke.aiAddedChunks, ["0,1"]);
    assert.deepEqual(dimScopeAfterRevoke.aiLedger.consumedAutoChunks, ["-1,0", "0,1"]);

    // Now add a 3rd adjacent green chunk (0,-1)? Let's first write (0,-1) to r.0.-1.mca so it's green!
    fs.writeFileSync(
      path.join(worldDir, "region", "r.0.-1.mca"),
      packMcaRegion([{ lx: 0, lz: 31, rawNbt: await buildChunkNbtBytes({ cx: 0, cz: -1 }) }]),
    );
    // Requesting 3rd adjacent green (0,-1) AFTER revoke -> MUST trigger proposal_created (|U ∪ C| = 3 > 2, quota NEVER refunded!)
    const reqThird = await callMcpTool(mcpUrl, "projects", {
      action: "request_scope",
      projectId,
      dimensionId: dim,
      chunks: [{ cx: 0, cz: -1 }],
      reason: "3rd chunk after revoke",
    });
    assert.equal(reqThird.json.outcome, "proposal_created");
    assert.ok(
      (reqThird.json.proposalReasons as string[]).some((r) => r.startsWith("EXCEEDS_AUTO_QUOTA:")),
      `Expected EXCEEDS_AUTO_QUOTA, got ${JSON.stringify(reqThird.json.proposalReasons)}`,
    );
    const propId = (reqThird.json.proposal as { proposalId: string }).proposalId;

    // Player approves proposal -> promotes (0,-1) to playerChunks and opens NEW epochId!
    const oldEpoch = dimScopeAfterRevoke.aiLedger.epochId;
    const approveRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/scope`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        action: "decide_proposal",
        dimensionId: dim,
        proposalId: propId,
        decision: "approved",
      }),
    });
    assert.equal(approveRes.status, 200);
    const afterApprove = (await approveRes.json()) as { scope: WorldChunkWorkScopeState };
    assert.ok(afterApprove.scope.byDimension[dim]!.playerChunks.includes("0,-1"));
    assert.notEqual(afterApprove.scope.byDimension[dim]!.aiLedger.epochId, oldEpoch);

    // Switch mode to strict -> even adjacent green (-1,0) MUST trigger proposal_created!
    const strictRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/scope`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "set_mode", mode: "strict" }),
    });
    assert.equal(strictRes.status, 200);
    const reqStrict = await callMcpTool(mcpUrl, "projects", {
      action: "request_scope",
      projectId,
      dimensionId: dim,
      chunks: [{ cx: -1, cz: 0 }],
      reason: "Strict mode check",
    });
    assert.equal(reqStrict.json.outcome, "proposal_created");
    assert.ok((reqStrict.json.proposalReasons as string[]).includes("MODE_STRICT"));
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. WorldTileWorkerPool over HTTP (RBT2 Tile + RBTA Top Atlas + Threads + Clean Shutdown)
// ---------------------------------------------------------------------------

test("D3-A1 · WorldTileWorkerPool serves RBT2 tile & RBTA top-atlas over HTTP + mapRenderThreads resize + clean shutdown", async () => {
  const tmpHome = makeTempDir("rb-d3-tile-home-");
  const worldDir = makeTempDir("rb-d3-tile-world-");
  const daemon = new RenoblockDaemonServer({
    homeDir: tmpHome,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });

  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeSyntheticLevelDat(worldDir, { levelName: "TilePoolWorld" });
    const c00 = await buildChunkNbtBytes({ cx: 0, cz: 0, floorBlock: "minecraft:stone_bricks" });
    fs.writeFileSync(path.join(worldDir, "region", "r.0.0.mca"), packMcaRegion([{ lx: 0, lz: 0, rawNbt: c00 }]));

    await daemon.start();
    const baseUrl = daemon.baseUrl;
    const headers = { "Content-Type": "application/json", "X-Renoblock-Csrf": daemon.csrfToken };

    const openRes = await fetch(`${baseUrl}/api/projects/open-world`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worldDir }),
    });
    const opened = (await openRes.json()) as {
      project: { record: { projectId: ProjectId; source: { worldId: string } } };
    };
    const projectId = opened.project.record.projectId;
    const worldId = opened.project.record.source.worldId;

    // 1. Update mapRenderThreads via PUT /api/settings/global
    const putThreads = await fetch(`${baseUrl}/api/settings/global`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ mapRenderThreads: 2 }),
    });
    assert.equal(putThreads.status, 200);
    const t2 = (await putThreads.json()) as {
      mapRenderThreads: number;
      effectiveMapRenderThreads: number;
      cpuThreads: number;
    };
    assert.equal(t2.mapRenderThreads, 2);
    assert.equal(t2.effectiveMapRenderThreads, Math.min(2, t2.cpuThreads));

    // 2. First tile request -> Cache miss (0), valid RBT2 binary!
    const tileUrl = `${baseUrl}/api/projects/${projectId}/map/tile?dimensionId=minecraft:overworld&mode=surface&zoom=1&tileX=0&tileZ=0&includeUncommitted=1&includeTopTex=1`;
    const r1 = await fetch(tileUrl);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("x-renoblock-cache-hit"), "0");
    const b1 = new Uint8Array(await r1.arrayBuffer());
    const dv1 = new DataView(b1.buffer, b1.byteOffset, b1.byteLength);
    assert.equal(dv1.getUint32(0, true), WORLD_MAP_TILE_MAGIC);
    const decoded1 = decodeWorldMapTileBinary(b1);
    assert.equal(decoded1.tileSize, 256);
    assert.equal(decoded1.zoomLevel, 1);

    // 3. Second identical tile request -> Cache hit (1), byte-identical!
    const r2 = await fetch(tileUrl);
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get("x-renoblock-cache-hit"), "1");
    const b2 = new Uint8Array(await r2.arrayBuffer());
    assert.deepEqual(b2, b1);

    // Verify disk cache resides strictly inside <homeDir>/tile_cache/<worldId>/ and NEVER inside worldDir!
    // (Disk writes are non-blocking async so allow a brief flush window under load.)
    const diskCacheRoot = path.join(tmpHome, "tile_cache", worldId);
    const diskDeadline = Date.now() + 1000;
    while (!fs.existsSync(diskCacheRoot) && Date.now() < diskDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(fs.existsSync(diskCacheRoot), "On-disk tile cache must exist inside homeDir/tile_cache/<worldId>");
    assert.equal(fs.existsSync(path.join(worldDir, "tile_cache")), false, "NEVER write tile_cache into worldDir!");

    // 4. GET /api/projects/:id/map/top-atlas -> valid RBTA binary + X-Renoblock-Atlas-Key!
    const atlasRes = await fetch(`${baseUrl}/api/projects/${projectId}/map/top-atlas`);
    assert.equal(atlasRes.status, 200);
    const atlasKey = atlasRes.headers.get("x-renoblock-atlas-key");
    assert.ok(atlasKey && /^[0-9a-f]{16}$/.test(atlasKey), `Expected 16-hex atlas key, got ${String(atlasKey)}`);
    const atlasBytes = new Uint8Array(await atlasRes.arrayBuffer());
    const adv = new DataView(atlasBytes.buffer, atlasBytes.byteOffset, atlasBytes.byteLength);
    assert.equal(adv.getUint32(0, true), WORLD_MAP_TOP_ATLAS_MAGIC_U32);
    const decodedAtlas = decodeWorldMapTopAtlasBinary(atlasBytes);
    assert.ok(decodedAtlas.layerCount >= 1);

    // 5. Reset mapRenderThreads to 0 (auto) -> verify formula
    const resetRes = await fetch(`${baseUrl}/api/settings/global`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ mapRenderThreads: 0 }),
    });
    assert.equal(resetRes.status, 200);
    const resetJson = (await resetRes.json()) as {
      mapRenderThreads: number;
      effectiveMapRenderThreads: number;
      cpuThreads: number;
    };
    const expectedAuto = computeEffectiveMapRenderThreads(0);
    assert.equal(resetJson.mapRenderThreads, 0);
    assert.equal(resetJson.effectiveMapRenderThreads, expectedAuto.effectiveThreads);
  } finally {
    await daemon.stop();
    assert.equal(daemon.store.tilePool.getStats().activeWorkers, 0, "All tile worker threads must exit cleanly on stop()");
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Real Read-Only `temp/存档或建筑/The House`: open-world + load-window + /scene (RBS3)
// ---------------------------------------------------------------------------

test("D3-A1 · Real read-only `The House`: open-world + 2D tile + load-window -> valid RBS3 3D scene", async (t) => {
  const houseDir = locateTheHouseWorldDir();
  if (!houseDir) {
    t.skip("temp/存档或建筑/The House fixture not present in this checkout");
    return;
  }

  const tmpHome = makeTempDir("rb-d3-house-home-");
  const daemon = new RenoblockDaemonServer({
    homeDir: tmpHome,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });

  const beforeFiles = fs.readdirSync(houseDir).sort();
  try {
    await daemon.start();
    const baseUrl = daemon.baseUrl;
    const headers = { "Content-Type": "application/json", "X-Renoblock-Csrf": daemon.csrfToken };

    const openRes = await fetch(`${baseUrl}/api/projects/open-world`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worldDir: houseDir }),
    });
    assert.equal(openRes.status, 201);
    const opened = (await openRes.json()) as {
      project: { record: { projectId: ProjectId } };
      overview: WorldMapOverviewSummary;
    };
    const projectId = opened.project.record.projectId;
    assert.ok(opened.overview.totalRegions > 0, "The House must have populated regions");
    assert.ok(opened.overview.totalPopulatedChunks > 0);

    // Request a 2D tile covering initialFocus
    const focus = opened.overview.initialFocus;
    const tileX = Math.floor(focus.x / 256);
    const tileZ = Math.floor(focus.z / 256);
    const tileRes = await fetch(
      `${baseUrl}/api/projects/${projectId}/map/tile?dimensionId=${encodeURIComponent(opened.overview.dimensionId)}&mode=surface&zoom=1&tileX=${tileX}&tileZ=${tileZ}&includeUncommitted=1&includeTopTex=1`,
    );
    assert.equal(tileRes.status, 200);
    const tileDecoded = decodeWorldMapTileBinary(new Uint8Array(await tileRes.arrayBuffer()));
    assert.equal(tileDecoded.tileSize, 256);

    // Load live read-only 3D window around initialFocus (radiusChunks=2 -> 5x5 chunks, auto-trimmed Y!)
    const loadRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/load-window`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        dimensionId: opened.overview.dimensionId,
        center: { x: focus.x, y: focus.y, z: focus.z },
        radiusChunks: 2,
      }),
    });
    assert.equal(loadRes.status, 200, `load-window failed: ${loadRes.status}`);
    const loaded = (await loadRes.json()) as {
      activeWindow: WorldWindowSessionRef;
      detail: { hasActiveWindow: boolean; baseSize: { x: number; y: number; z: number } };
    };
    assert.ok(loaded.activeWindow.windowId.startsWith("win_"));
    assert.equal(loaded.detail.hasActiveWindow, true);
    assert.equal(loaded.detail.baseSize.x, 80); // 5 chunks * 16
    assert.equal(loaded.detail.baseSize.z, 80);
    assert.ok(loaded.detail.baseSize.y > 0 && loaded.detail.baseSize.y < 384, `Expected auto-trimmed Y < 384, got ${loaded.detail.baseSize.y}`);

    // GET /api/projects/:id/scene immediately serves valid RBS3 3D scene bytes!
    const sceneRes = await fetch(`${baseUrl}/api/projects/${projectId}/scene?target=current&mode=textured`);
    assert.equal(sceneRes.status, 200);
    const atlasKey = sceneRes.headers.get("x-renoblock-atlas-key");
    assert.ok(atlasKey && /^[0-9a-f]{16}$/.test(atlasKey));
    const sceneBytes = new Uint8Array(await sceneRes.arrayBuffer());
    assert.ok(sceneBytes.byteLength >= 64);
    const magicStr = new TextDecoder().decode(sceneBytes.subarray(0, 4));
    assert.equal(magicStr, "RBS3", `Expected RBS3 scene magic, got "${magicStr}"`);

    // Atlas PNG also served cleanly for the loaded window
    const atlasRes = await fetch(`${baseUrl}/api/projects/${projectId}/atlas?key=${atlasKey}`);
    assert.equal(atlasRes.status, 200);
    const pngBytes = new Uint8Array(await atlasRes.arrayBuffer());
    assert.equal(pngBytes[0], 0x89);
    assert.equal(pngBytes[1], 0x50); // 'P'
    assert.equal(pngBytes[2], 0x4e); // 'N'
    assert.equal(pngBytes[3], 0x47); // 'G'

    // Strictly read-only check on The House directory
    const afterFiles = fs.readdirSync(houseDir).sort();
    assert.deepEqual(afterFiles, beforeFiles, "The House save directory must stay 100% read-only");
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. T2 Cross-Window Small-City Parity Test
//    Shared podium + skybridge + underground room + rail across window boundary:
//    Single-window edit vs 2 overlapping offset windows merging into WorldDelta
//    MUST produce bit-identical net world-coordinate blockstates!
// ---------------------------------------------------------------------------

test("D3-A1 · T2 Cross-Window Small-City Parity: single-window vs 2 overlapping offset windows yield bit-identical world-coord blockstates", async () => {
  const tmpHome = makeTempDir("rb-d3-t2-home-");
  const worldDir = makeTempDir("rb-d3-t2-world-");
  const daemon = new RenoblockDaemonServer({
    homeDir: tmpHome,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });

  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeSyntheticLevelDat(worldDir, { levelName: "SmallCityT2" });

    // Construct synthetic small city spanning chunks (0,0)..(2,1) (world X: 0..47, Z: 0..31, Y: 58..78)
    // Boundary between Window 1 (X 2..24) and Window 2 (X 16..38) overlaps across X 16..24!
    const chunkBlocks = new Map<string, SyntheticChunkBlock[]>();
    const setWorldBlock = (wx: number, wy: number, wz: number, name: string, properties?: Record<string, string>) => {
      const cx = Math.floor(wx / 16);
      const cz = Math.floor(wz / 16);
      const k = `${cx},${cz}`;
      let arr = chunkBlocks.get(k);
      if (!arr) {
        arr = [];
        chunkBlocks.set(k, arr);
      }
      arr.push({
        lx: ((wx % 16) + 16) % 16,
        wy,
        lz: ((wz % 16) + 16) % 16,
        name,
        properties,
      });
    };

    // Sub-floor earth foundation at Y=59..63
    for (let wx = 0; wx < 48; wx++) {
      for (let wz = 0; wz < 32; wz++) {
        setWorldBlock(wx, 59, wz, "minecraft:stone");
        for (let wy = 60; wy <= 63; wy++) {
          setWorldBlock(wx, wy, wz, "minecraft:dirt");
        }
      }
    }

    // 1. Underground room crossing boundary: X [12..28], Y [60..63], Z [10..18]
    for (let wx = 12; wx <= 28; wx++) {
      for (let wz = 10; wz <= 18; wz++) {
        for (let wy = 60; wy <= 63; wy++) {
          const isWall = wx === 12 || wx === 28 || wz === 10 || wz === 18;
          if (wy === 60) {
            setWorldBlock(wx, wy, wz, "minecraft:cobblestone");
          } else if (isWall) {
            setWorldBlock(wx, wy, wz, "minecraft:cobblestone");
          } else {
            setWorldBlock(wx, wy, wz, "minecraft:air");
          }
        }
      }
    }

    // 2. Shared podium crossing boundary: X [4..36], Y=64, Z [4..24]
    for (let wx = 4; wx <= 36; wx++) {
      for (let wz = 4; wz <= 24; wz++) {
        setWorldBlock(wx, 64, wz, "minecraft:stone");
      }
    }

    // 3. Building A (West: X [6..14], Y [65..73], Z [8..16]) & Building B (East: X [26..34], Y [65..73], Z [8..16])
    const buildingXRanges: readonly (readonly [number, number])[] = [[6, 14], [26, 34]];
    for (const [x0, x1] of buildingXRanges) {
      for (let wx = x0; wx <= x1; wx++) {
        for (let wz = 8; wz <= 16; wz++) {
          for (let wy = 65; wy <= 73; wy++) {
            const isShell = wx === x0 || wx === x1 || wz === 8 || wz === 16 || wy === 73;
            if (isShell) {
              setWorldBlock(wx, wy, wz, "minecraft:oak_planks");
            }
          }
        }
      }
    }

    // 4. Skybridge connecting A & B across boundary: X [15..25], Y [70..72], Z [11..13]
    for (let wx = 15; wx <= 25; wx++) {
      for (let wz = 11; wz <= 13; wz++) {
        setWorldBlock(wx, 70, wz, "minecraft:oak_planks"); // bridge deck
        if (wz === 11 || wz === 13) {
          setWorldBlock(wx, 71, wz, "minecraft:oak_planks"); // bridge parapet
        }
      }
    }

    // 5. Rail corridor crossing boundary: X [4..36], Y=65, Z=20 (MUST remain preserved!)
    for (let wx = 4; wx <= 36; wx++) {
      setWorldBlock(wx, 65, 20, "minecraft:rail", { shape: "east_west", waterlogged: "false" });
    }

    const regionChunks = [];
    for (let cz = 0; cz <= 1; cz++) {
      for (let cx = 0; cx <= 2; cx++) {
        const blocks = chunkBlocks.get(`${cx},${cz}`) ?? [];
        regionChunks.push({
          lx: cx,
          lz: cz,
          rawNbt: await buildChunkNbtBytes({ cx, cz, blocks }),
        });
      }
    }
    fs.writeFileSync(path.join(worldDir, "region", "r.0.0.mca"), packMcaRegion(regionChunks));

    await daemon.start();
    const store = daemon.store;

    // World-coordinate renovation script generator: executes IDENTICAL architectural edits clamped
    // to whichever window's origin/bounds it runs inside!
    const buildWorldAnchoredCityScript = (origin: { x: number; y: number; z: number }, size: { x: number; y: number; z: number }) => `
export function renovate(ctx) {
  const ox = ${origin.x}, oy = ${origin.y}, oz = ${origin.z};
  const sx = ${size.x}, sy = ${size.y}, sz = ${size.z};
  const setWorld = (wx, wy, wz, blockId, props, expectedId) => {
    const lx = wx - ox, ly = wy - oy, lz = wz - oz;
    if (lx < 0 || ly < 0 || lz < 0 || lx >= sx || ly >= sy || lz >= sz) return;
    const cur = ctx.baseAt(lx, ly, lz);
    if (expectedId && cur?.blockId !== expectedId) return;
    ctx.set(lx, ly, lz, blockId, props);
  };

  ctx.inGroup("grp/podium_plaza", () => {
    for (let wx = 4; wx <= 36; wx++) {
      for (let wz = 4; wz <= 24; wz++) {
        // Keep rail support directly under Z=20 intact, upgrade rest of podium to polished_andesite / stone_bricks border
        if (wz === 20) continue;
        const border = wx === 4 || wx === 36 || wz === 4 || wz === 24;
        setWorld(wx, 64, wz, border ? "minecraft:stone_bricks" : "minecraft:polished_andesite", undefined, "minecraft:stone");
      }
    }
  }, "Reskin shared podium plaza");

  ctx.inGroup("grp/towers_and_skybridge", () => {
    // Reskin Building A & B facades + skybridge deck/parapet with spruce_planks / stripped_spruce_log accents
    for (let wx = 6; wx <= 34; wx++) {
      for (let wz = 8; wz <= 16; wz++) {
        for (let wy = 65; wy <= 73; wy++) {
          const isBridgeDeck = wx >= 15 && wx <= 25 && wz >= 11 && wz <= 13 && wy === 70;
          const isBridgeParapet = wx >= 15 && wx <= 25 && (wz === 11 || wz === 13) && wy === 71;
          if (isBridgeDeck) {
            setWorld(wx, wy, wz, "minecraft:deepslate_tile_slab", { type: "top", waterlogged: "false" }, "minecraft:oak_planks");
          } else if (isBridgeParapet) {
            setWorld(wx, wy, wz, "minecraft:spruce_planks", undefined, "minecraft:oak_planks");
          } else if ((wx >= 6 && wx <= 14) || (wx >= 26 && wx <= 34)) {
            const isCorner = (wx === 6 || wx === 14 || wx === 26 || wx === 34) && (wz === 8 || wz === 16);
            setWorld(
              wx,
              wy,
              wz,
              isCorner ? "minecraft:stripped_spruce_log" : "minecraft:spruce_planks",
              isCorner ? { axis: "y" } : undefined,
              "minecraft:oak_planks",
            );
          }
        }
      }
    }
  }, "Reskin towers and elevated skybridge");

  ctx.inGroup("grp/underground_vault", () => {
    for (let wx = 12; wx <= 28; wx++) {
      for (let wz = 10; wz <= 18; wz++) {
        for (let wy = 60; wy <= 63; wy++) {
          const isWall = wx === 12 || wx === 28 || wz === 10 || wz === 18;
          if (wy === 60) {
            setWorld(wx, wy, wz, "minecraft:polished_deepslate", undefined, "minecraft:cobblestone");
          } else if (isWall) {
            setWorld(wx, wy, wz, "minecraft:deepslate_bricks", undefined, "minecraft:cobblestone");
          }
        }
      }
    }
  }, "Reskin underground vault room");
}
`;

    // ---- RUN 1: Single full-city window ----
    const fullBounds: Bounds3 = { min: { x: 2, y: 58, z: 2 }, max: { x: 38, y: 76, z: 26 } };
    const singleProj = await store.createProjectFromWorld({
      worldDir,
      dimensionId: "minecraft:overworld",
      bounds: fullBounds,
      displayName: "T2SingleWindow",
      buildProfile: "creative_landmark",
      skipRender: true,
      actor: "cli_player",
    });
    assert.equal(singleProj.previewOnly, false);
    const singleSize = {
      x: fullBounds.max.x - fullBounds.min.x + 1,
      y: fullBounds.max.y - fullBounds.min.y + 1,
      z: fullBounds.max.z - fullBounds.min.z + 1,
    };
    const singleApply = await store.applyScript({
      projectId: singleProj.state.record.projectId,
      expectedRevision: singleProj.state.record.revision,
      actor: "cli_player",
      scriptSource: buildWorldAnchoredCityScript(fullBounds.min, singleSize),
      skipRender: true,
    });
    assert.equal(singleApply.ok, true, `Single window apply failed: ${JSON.stringify(singleApply.errorsCompact ?? singleApply.workerError)}`);

    // Collect single-window net world-coordinate blockstate map
    const singleDetail = await store.inspectHistoricalIterationReadOnly(
      singleProj.state.record.projectId,
      singleApply.iteration!.iteration,
    );
    assert.ok(singleDetail.diffChangedCount > 100, `Expected >100 changed voxels, got ${singleDetail.diffChangedCount}`);

    // Extract single-window exact world-coord net delta via store's base vs materialized IR
    // (Use a dedicated whole_world_ref project for Run 1 single-window vs Run 2 two-window!)
    // Actually let's also run Single-Window through a whole_world_ref in a second temp home OR directly compare WorldDelta!
    const tmpHomeSingle = makeTempDir("rb-d3-t2-single-home-");
    const daemonSingle = new RenoblockDaemonServer({
      homeDir: tmpHomeSingle,
      port: 0,
      writeDaemonInfo: false,
      disableBrowserRender: true,
    });
    try {
      const openedSingle = await daemonSingle.store.openWorldProject({
        worldDir,
        displayName: "T2SingleWholeWorld",
        buildProfile: "creative_landmark",
        actor: "cli_player",
      });
      const singlePid = openedSingle.project.record.projectId;
      const loadedSingle = await daemonSingle.store.loadWorldWindow(singlePid, {
        dimensionId: "minecraft:overworld",
        bounds: fullBounds,
        actor: "cli_player",
      });
      const singleWinSize = {
        x: loadedSingle.activeWindow.writableBounds.max.x - loadedSingle.activeWindow.writableBounds.min.x + 1,
        y: loadedSingle.activeWindow.writableBounds.max.y - loadedSingle.activeWindow.writableBounds.min.y + 1,
        z: loadedSingle.activeWindow.writableBounds.max.z - loadedSingle.activeWindow.writableBounds.min.z + 1,
      };
      const singleWinApply = await daemonSingle.store.applyScript({
        projectId: singlePid,
        expectedRevision: loadedSingle.project.record.revision,
        actor: "cli_player",
        scriptSource: buildWorldAnchoredCityScript(loadedSingle.activeWindow.writableBounds.min, singleWinSize),
        skipRender: true,
      });
      assert.equal(singleWinApply.ok, true, `Single whole-world apply failed: ${JSON.stringify(singleWinApply.errorsCompact ?? singleWinApply.workerError)}`);
      const singleNetMap = buildUncommittedDeltaMapForDimension(
        daemonSingle.store.getWorldDeltaStore(singlePid),
        "minecraft:overworld",
      );
      assert.ok(singleNetMap.size > 100);

      // ---- RUN 2: Two overlapping offset windows on whole_world_ref merging into WorldDelta ----
      const openedTwo = await store.openWorldProject({
        worldDir,
        displayName: "T2TwoWindowWholeWorld",
        buildProfile: "creative_landmark",
        actor: "cli_player",
      });
      const twoPid = openedTwo.project.record.projectId;

      // Window 1 (West + overlap X 16..24): X [2..24]
      const win1Bounds: Bounds3 = { min: { x: 2, y: 58, z: 2 }, max: { x: 24, y: 76, z: 26 } };
      const load1 = await store.loadWorldWindow(twoPid, {
        dimensionId: "minecraft:overworld",
        bounds: win1Bounds,
        actor: "cli_player",
      });
      const win1Size = {
        x: load1.activeWindow.writableBounds.max.x - load1.activeWindow.writableBounds.min.x + 1,
        y: load1.activeWindow.writableBounds.max.y - load1.activeWindow.writableBounds.min.y + 1,
        z: load1.activeWindow.writableBounds.max.z - load1.activeWindow.writableBounds.min.z + 1,
      };
      const apply1 = await store.applyScript({
        projectId: twoPid,
        expectedRevision: load1.project.record.revision,
        actor: "cli_player",
        scriptSource: buildWorldAnchoredCityScript(load1.activeWindow.writableBounds.min, win1Size),
        skipRender: true,
      });
      assert.equal(apply1.ok, true, `Window 1 apply failed: ${JSON.stringify(apply1.errorsCompact ?? apply1.workerError)}`);

      // Window 2 (East + overlap X 16..24): X [16..38]
      const win2Bounds: Bounds3 = { min: { x: 16, y: 58, z: 2 }, max: { x: 38, y: 76, z: 26 } };
      const load2 = await store.loadWorldWindow(twoPid, {
        dimensionId: "minecraft:overworld",
        bounds: win2Bounds,
        actor: "cli_player",
      });
      const win2Size = {
        x: load2.activeWindow.writableBounds.max.x - load2.activeWindow.writableBounds.min.x + 1,
        y: load2.activeWindow.writableBounds.max.y - load2.activeWindow.writableBounds.min.y + 1,
        z: load2.activeWindow.writableBounds.max.z - load2.activeWindow.writableBounds.min.z + 1,
      };
      const apply2 = await store.applyScript({
        projectId: twoPid,
        expectedRevision: load2.project.record.revision,
        actor: "cli_player",
        scriptSource: buildWorldAnchoredCityScript(load2.activeWindow.writableBounds.min, win2Size),
        skipRender: true,
      });
      assert.equal(apply2.ok, true, `Window 2 apply failed: ${JSON.stringify(apply2.errorsCompact ?? apply2.workerError)}`);

      // Compare bit-identical world-coordinate blockstates between Single-Window & Overlapping Two-Window WorldDelta!
      const twoNetMap = buildUncommittedDeltaMapForDimension(
        store.getWorldDeltaStore(twoPid),
        "minecraft:overworld",
      );

      assert.equal(
        twoNetMap.size,
        singleNetMap.size,
        `T2 parity voxel count mismatch: twoWindow=${twoNetMap.size} vs singleWindow=${singleNetMap.size}`,
      );
      for (const [coordKey, expectedState] of singleNetMap.entries()) {
        assert.equal(
          twoNetMap.get(coordKey),
          expectedState,
          `T2 parity mismatch at world coord ${coordKey}: got "${String(twoNetMap.get(coordKey))}", expected "${String(expectedState)}"`,
        );
      }

      // Spot-check key boundary-crossing architectural features:
      // - Skybridge center at X=20, Y=70, Z=12 -> deepslate_tile_slab
      assert.equal(twoNetMap.get("20,70,12"), "minecraft:deepslate_tile_slab[type=top,waterlogged=false]");
      // - Underground vault wall at X=20, Y=61, Z=10 -> deepslate_bricks
      assert.equal(twoNetMap.get("20,61,10"), "minecraft:deepslate_bricks");
      // - Shared podium at X=20, Y=64, Z=15 -> polished_andesite
      assert.equal(twoNetMap.get("20,64,15"), "minecraft:polished_andesite");
      // - Rail corridor at X=20, Y=65, Z=20 -> untouched (absent from delta map!)
      assert.equal(twoNetMap.has("20,65,20"), false, "Rail corridor must remain completely untouched");

      // Verify 2D map tile with includeUncommitted=1 reflects the merged multi-window delta!
      const tileOverlay = await store.getWorldMapTile(twoPid, {
        dimensionId: "minecraft:overworld",
        mode: "surface",
        zoom: 1,
        tileX: 0,
        tileZ: 0,
        includeUncommitted: true,
        includeTopTex: true,
      });
      const decodedOverlay = decodeWorldMapTileBinary(tileOverlay.binary);
      assert.equal(decodedOverlay.hasOverlayDelta, true, "2D tile with includeUncommitted=1 must mark hasOverlayDelta=true");

      // Also exercise extractNetWorldDeltaChangesFromIr sanity (imported check)
      assert.equal(typeof extractNetWorldDeltaChangesFromIr, "function");
    } finally {
      await daemonSingle.stop();
      fs.rmSync(tmpHomeSingle, { recursive: true, force: true });
    }
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. P0 Turbocharge: Thread Cap (<=16), 2x2 Pyramid Synthesis, Streaming Batch
//    Endpoint (POST /map/tiles/stream), SAB Generation Preemption & Fast 3D Switch
// ---------------------------------------------------------------------------

function parseTileStreamFrames(raw: Uint8Array): Array<{
  readonly frameType: number;
  readonly tileX: number;
  readonly tileZ: number;
  readonly payload: Uint8Array;
}> {
  const frames: Array<{
    readonly frameType: number;
    readonly tileX: number;
    readonly tileZ: number;
    readonly payload: Uint8Array;
  }> = [];
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  let pos = 0;
  while (pos + 16 <= raw.byteLength) {
    const frameType = dv.getUint32(pos, true);
    const tileX = dv.getInt32(pos + 4, true);
    const tileZ = dv.getInt32(pos + 8, true);
    const payloadLen = dv.getUint32(pos + 12, true);
    pos += 16;
    assert.ok(pos + payloadLen <= raw.byteLength, `Truncated tile stream frame at offset ${pos}`);
    frames.push({
      frameType,
      tileX,
      tileZ,
      payload: raw.subarray(pos, pos + payloadLen),
    });
    pos += payloadLen;
  }
  assert.equal(pos, raw.byteLength, "Stream must end cleanly on exact frame boundary");
  return frames;
}

test("D3-A1 P0 · computeEffectiveMapRenderThreads uses <=6->floor(cpu/2) / >6->clamp(cpu-4,4,20) and honors manual 1..cpuThreads", () => {
  const cpu = getCpuThreadCount();
  const auto = computeEffectiveMapRenderThreads(0);
  assert.equal(auto.cpuThreads, cpu);
  assert.equal(auto.configuredThreads, 0);
  const expectedAuto =
    cpu <= 6 ? Math.max(1, Math.floor(cpu / 2)) : Math.min(20, Math.max(4, cpu - 4));
  assert.equal(auto.effectiveThreads, expectedAuto);
  if (cpu >= 12) {
    assert.ok(auto.effectiveThreads >= 8, `Expected >=8 auto threads on ${cpu}-thread CPU, got ${auto.effectiveThreads}`);
  }

  const maxManual = computeEffectiveMapRenderThreads(cpu);
  assert.equal(maxManual.effectiveThreads, cpu);

  const clampedOver = computeEffectiveMapRenderThreads(cpu + 32);
  assert.equal(clampedOver.effectiveThreads, cpu);
});

test("D3-A1 P0 · 2x2 pyramid parent synthesis + POST /map/tiles/stream concurrent batch + CSRF + generation preemption", async () => {
  const tmpHome = makeTempDir("rb-d3-p0-stream-home-");
  const worldDir = makeTempDir("rb-d3-p0-stream-world-");
  const daemon = new RenoblockDaemonServer({
    homeDir: tmpHome,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });

  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeSyntheticLevelDat(worldDir, { levelName: "P0StreamWorld" });

    // Populate chunks across regions r.0.0, r.1.0, r.0.1, r.1.1 so 16 zoom=1 tiles (0..3, 0..3) all have real blocks!
    const regionCoords: readonly (readonly [number, number])[] = [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ];
    for (const [rx, rz] of regionCoords) {
      const chunks = [];
      for (const lz of [0, 16]) {
        for (const lx of [0, 16]) {
          const cx = rx * 32 + lx;
          const cz = rz * 32 + lz;
          chunks.push({
            lx,
            lz,
            rawNbt: await buildChunkNbtBytes({
              cx,
              cz,
              floorBlock: (rx + rz) % 2 === 0 ? "minecraft:grass_block" : "minecraft:stone_bricks",
            }),
          });
        }
      }
      fs.writeFileSync(path.join(worldDir, "region", `r.${rx}.${rz}.mca`), packMcaRegion(chunks));
    }

    await daemon.start();
    const baseUrl = daemon.baseUrl;
    const headers = { "Content-Type": "application/json", "X-Renoblock-Csrf": daemon.csrfToken };

    const openRes = await fetch(`${baseUrl}/api/projects/open-world`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worldDir }),
    });
    assert.equal(openRes.status, 201);
    const opened = (await openRes.json()) as { project: { record: { projectId: ProjectId } } };
    const projectId = opened.project.record.projectId;

    // 1. CSRF check on POST /map/tiles/stream
    const noCsrfRes = await fetch(`${baseUrl}/api/projects/${projectId}/map/tiles/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ zoom: 1, generation: 1, tiles: [{ tileX: 0, tileZ: 0, priority: 0 }] }),
    });
    assert.equal(noCsrfRes.status, 403);

    // 2. Stream 12 zoom=1 tiles concurrently over ONE HTTP connection
    const batchTiles: Array<{ tileX: number; tileZ: number; priority: number }> = [];
    let prio = 0;
    for (let tz = 0; tz < 3; tz++) {
      for (let tx = 0; tx < 4; tx++) {
        batchTiles.push({ tileX: tx, tileZ: tz, priority: prio++ });
      }
    }
    const streamRes = await fetch(`${baseUrl}/api/projects/${projectId}/map/tiles/stream`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        dimensionId: "minecraft:overworld",
        mode: "surface",
        zoom: 1,
        includeUncommitted: true,
        includeTopTex: true,
        generation: 1,
        tiles: batchTiles,
      }),
    });
    assert.equal(streamRes.status, 200);
    const streamBuf = new Uint8Array(await streamRes.arrayBuffer());
    const frames = parseTileStreamFrames(streamBuf);
    assert.equal(frames.length, 12, `Expected 12 streamed frames, got ${frames.length}`);

    const seenCoords = new Set<string>();
    for (const f of frames) {
      assert.equal(f.frameType, 1, `Expected frameType=1 for (${f.tileX},${f.tileZ})`);
      const dv = new DataView(f.payload.buffer, f.payload.byteOffset, f.payload.byteLength);
      assert.equal(dv.getUint32(0, true), WORLD_MAP_TILE_MAGIC);
      const decoded: WorldMapTileData = decodeWorldMapTileBinary(f.payload);
      assert.equal(decoded.tileSize, 256);
      assert.equal(decoded.zoomLevel, 1);
      assert.equal(decoded.tileX, f.tileX);
      assert.equal(decoded.tileZ, f.tileZ);
      seenCoords.add(`${f.tileX},${f.tileZ}`);
    }
    assert.equal(seenCoords.size, 12);

    // 3. 2x2 Pyramid Parent Synthesis: all 4 children (0,0),(1,0),(0,1),(1,1) at zoom=1 are now cached!
    // Requesting parent (0,0) at zoom=2 MUST synthesize in-memory in <30ms with ZERO worker load!
    const batchCtx = daemon.store.prepareWorldMapTileBatch(projectId, {
      dimensionId: "minecraft:overworld",
      mode: "surface",
      zoom: 2,
      includeUncommitted: true,
      includeTopTex: false,
    });
    const tSynth0 = performance.now();
    const parentRes = await daemon.store.tilePool.getTile({
      ...batchCtx,
      tileX: 0,
      tileZ: 0,
    });
    const synthElapsed = performance.now() - tSynth0;
    assert.equal(parentRes.synthesizedFromChildren, true, "Parent zoom=2 tile should synthesize from 4 cached zoom=1 children");
    assert.ok(synthElapsed < 100, `Expected fast <100ms 2x2 parent synthesis, got ${synthElapsed.toFixed(1)}ms`);
    const parentDecoded = decodeWorldMapTileBinary(parentRes.binary);
    assert.equal(parentDecoded.zoomLevel, 2);
    assert.equal(parentDecoded.tileX, 0);
    assert.equal(parentDecoded.tileZ, 0);
    assert.equal(parentDecoded.tileSize, 256);

    // 4. Generation preemption (queued + running SAB cancel): constrain pool to 1 worker so gen=10 builds a backlog,
    // then immediately fire gen=11 and verify gen=10 gets preempted while gen=11 delivers all tiles cleanly!
    daemon.store.tilePool.clearMemoryCaches();
    daemon.store.tilePool.setConfiguredThreads(1);

    const staleTiles: Array<{ tileX: number; tileZ: number; priority: number }> = [];
    for (let i = 0; i < 16; i++) {
      staleTiles.push({ tileX: 100 + i, tileZ: 0, priority: i });
    }
    const stalePromise = fetch(`${baseUrl}/api/projects/${projectId}/map/tiles/stream`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        dimensionId: "minecraft:overworld",
        mode: "surface",
        zoom: 1,
        generation: 10,
        tiles: staleTiles,
      }),
    }).then(async (r) => parseTileStreamFrames(new Uint8Array(await r.arrayBuffer())));

    // Yield one tick so gen=10 enters the pool, then immediately send gen=11!
    await new Promise((r) => setTimeout(r, 15));

    const freshRes = await fetch(`${baseUrl}/api/projects/${projectId}/map/tiles/stream`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        dimensionId: "minecraft:overworld",
        mode: "surface",
        zoom: 1,
        generation: 11,
        tiles: [
          { tileX: 0, tileZ: 0, priority: 0 },
          { tileX: 1, tileZ: 0, priority: 1 },
        ],
      }),
    });
    assert.equal(freshRes.status, 200);
    const freshFrames = parseTileStreamFrames(new Uint8Array(await freshRes.arrayBuffer()));
    assert.equal(freshFrames.length, 2, "Newer generation=11 must complete with all 2 tiles");
    for (const f of freshFrames) {
      assert.equal(f.frameType, 1);
      const dec = decodeWorldMapTileBinary(f.payload);
      assert.equal(dec.tileSize, 256);
    }

    const staleFrames = await stalePromise;
    assert.ok(
      staleFrames.length < staleTiles.length,
      `Stale generation=10 should be preempted before finishing all ${staleTiles.length} tiles (got ${staleFrames.length})`,
    );

    // Worker stays healthy after preemption -> subsequent single tile request succeeds cleanly
    const postCheck = await fetch(
      `${baseUrl}/api/projects/${projectId}/map/tile?dimensionId=minecraft:overworld&mode=surface&zoom=1&tileX=0&tileZ=1`,
    );
    assert.equal(postCheck.status, 200);

    // 5. Client AbortController mid-stream disconnect cleanly aborts without crashing or leaking workers
    daemon.store.tilePool.clearMemoryCaches();
    const abortAc = new AbortController();
    const abortTiles = Array.from({ length: 16 }, (_, i) => ({
      tileX: 200 + i,
      tileZ: 200,
      priority: i,
    }));
    const abortReq = fetch(`${baseUrl}/api/projects/${projectId}/map/tiles/stream`, {
      method: "POST",
      headers,
      signal: abortAc.signal,
      body: JSON.stringify({
        dimensionId: "minecraft:overworld",
        mode: "surface",
        zoom: 1,
        generation: 20,
        tiles: abortTiles,
      }),
    });
    setTimeout(() => abortAc.abort(), 10);
    await assert.rejects(abortReq);
    // Give daemon a brief tick to process res.on("close") abort and verify subsequent request succeeds cleanly
    await new Promise((r) => setTimeout(r, 40));
    const afterAbortCheck = await fetch(
      `${baseUrl}/api/projects/${projectId}/map/tile?dimensionId=minecraft:overworld&mode=surface&zoom=1&tileX=0&tileZ=0&gen=21`,
    );
    assert.equal(afterAbortCheck.status, 200);
  } finally {
    await daemon.stop();
    assert.equal(daemon.store.tilePool.getStats().activeWorkers, 0, "Zero hanging workers after stop()");
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("D3-A1 P0 · Real read-only `The House`: stream 9+ tiles + fast load-window (radiusChunks=4 < 1500ms) + instant RBS3 /scene & lazy hydration", async (t) => {
  const houseDir = locateTheHouseWorldDir();
  if (!houseDir) {
    t.skip("temp/存档或建筑/The House fixture not present in this checkout");
    return;
  }

  const tmpHome = makeTempDir("rb-d3-p0-house-home-");
  const daemon = new RenoblockDaemonServer({
    homeDir: tmpHome,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });

  const beforeFiles = fs.readdirSync(houseDir).sort();
  try {
    await daemon.start();
    const baseUrl = daemon.baseUrl;
    const headers = { "Content-Type": "application/json", "X-Renoblock-Csrf": daemon.csrfToken };

    const openRes = await fetch(`${baseUrl}/api/projects/open-world`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worldDir: houseDir }),
    });
    assert.equal(openRes.status, 201);
    const opened = (await openRes.json()) as {
      project: { record: { projectId: ProjectId } };
      overview: WorldMapOverviewSummary;
    };
    const projectId = opened.project.record.projectId;
    const focus = opened.overview.initialFocus;
    const baseTx = Math.floor(focus.x / 256);
    const baseTz = Math.floor(focus.z / 256);

    // 1. Stream 9 real tiles (3x3 around initialFocus) concurrently over 1 HTTP connection
    const streamTiles: Array<{ tileX: number; tileZ: number; priority: number }> = [];
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        streamTiles.push({
          tileX: baseTx + dx,
          tileZ: baseTz + dz,
          priority: dx * dx + dz * dz,
        });
      }
    }
    const tStream0 = performance.now();
    const streamRes = await fetch(`${baseUrl}/api/projects/${projectId}/map/tiles/stream`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        dimensionId: opened.overview.dimensionId,
        mode: "surface",
        zoom: 1,
        includeUncommitted: true,
        includeTopTex: true,
        generation: 1,
        tiles: streamTiles,
      }),
    });
    assert.equal(streamRes.status, 200);
    const streamFrames = parseTileStreamFrames(new Uint8Array(await streamRes.arrayBuffer()));
    const streamMs = Math.round(performance.now() - tStream0);
    assert.equal(streamFrames.length, 9, `Expected 9 streamed tiles on The House, got ${streamFrames.length}`);
    for (const f of streamFrames) {
      assert.equal(f.frameType, 1);
      const dec = decodeWorldMapTileBinary(f.payload);
      assert.equal(dec.tileSize, 256);
    }

    // 2. Fast 2D -> 3D switch: POST /world/load-window with radiusChunks=4 (9x9 chunks = 144x144!)
    const tLoad0 = performance.now();
    const loadRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/load-window`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        dimensionId: opened.overview.dimensionId,
        center: { x: focus.x, y: focus.y, z: focus.z },
        radiusChunks: 4,
      }),
    });
    const loadMs = Math.round(performance.now() - tLoad0);
    assert.equal(loadRes.status, 200, `load-window failed: ${loadRes.status}`);
    assert.ok(loadMs < 1500, `Expected fast radiusChunks=4 load-window < 1500ms, got ${loadMs}ms`);

    const loaded = (await loadRes.json()) as {
      activeWindow: WorldWindowSessionRef;
      detail: { hasActiveWindow: boolean; baseSize: { x: number; y: number; z: number } };
    };
    assert.equal(loaded.detail.hasActiveWindow, true);
    assert.equal(loaded.detail.baseSize.x, 144); // 9 chunks * 16
    assert.equal(loaded.detail.baseSize.z, 144);
    assert.ok(loaded.detail.baseSize.y > 0 && loaded.detail.baseSize.y < 384);

    // 3. GET /scene IMMEDIATELY serves valid RBS3 3D scene without waiting for heavy defect/facade dumps!
    const tScene0 = performance.now();
    const sceneRes = await fetch(`${baseUrl}/api/projects/${projectId}/scene?target=current&mode=textured`);
    const sceneMs = Math.round(performance.now() - tScene0);
    assert.equal(sceneRes.status, 200);
    const sceneBytes = new Uint8Array(await sceneRes.arrayBuffer());
    assert.ok(sceneBytes.byteLength >= 64);
    assert.equal(new TextDecoder().decode(sceneBytes.subarray(0, 4)), "RBS3");

    // Fast pick-info works immediately on lightweight browsing window
    const pickRes = await fetch(`${baseUrl}/api/projects/${projectId}/pick-info?x=72&y=10&z=72`);
    assert.equal(pickRes.status, 200);

    // 4. Lazy heavy analysis hydrates seamlessly on demand (e.g. GET /api/projects/:id)
    const detailRes = await fetch(`${baseUrl}/api/projects/${projectId}`);
    assert.equal(detailRes.status, 200);
    const detailJson = (await detailRes.json()) as {
      detail: { hasActiveWindow: boolean; baseSize: { x: number; y: number; z: number } };
    };
    assert.equal(detailJson.detail.hasActiveWindow, true);
    assert.equal(detailJson.detail.baseSize.x, 144);

    // Strictly read-only check on The House directory
    const afterFiles = fs.readdirSync(houseDir).sort();
    assert.deepEqual(afterFiles, beforeFiles, "The House save directory must stay 100% read-only");

    // Log measured timings for benchmark visibility
    t.diagnostic(
      `[P0 The House benchmark] 9-tile stream=${streamMs}ms | load-window(r=4, 144x${loaded.detail.baseSize.y}x144)=${loadMs}ms | immediate RBS3 /scene=${sceneMs}ms`,
    );
  } finally {
    await daemon.stop();
    assert.equal(daemon.store.tilePool.getStats().activeWorkers, 0, "Zero hanging workers after stop()");
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. Wave R2-A: acceptGzip frameType=3 wire compression, retainTiles incremental
//    preemption protection, 1s mtime stat cache invalidation & 30%/70% Y bias
// ---------------------------------------------------------------------------

test("Wave R2-A · acceptGzip emits frameType=3 gzipped RBT2 byte-identical to raw + retainTiles protects in-flight tiles + mtime cache invalidation", async () => {
  const tmpHome = makeTempDir("rb-r2a-stream-home-");
  const worldDir = makeTempDir("rb-r2a-stream-world-");
  const daemon = new RenoblockDaemonServer({
    homeDir: tmpHome,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });

  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeSyntheticLevelDat(worldDir, { levelName: "R2AWireAndRetainWorld" });

    for (const [rx, rz] of [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ] as const) {
      const chunks = [];
      for (const lz of [0, 16]) {
        for (const lx of [0, 16]) {
          const cx = rx * 32 + lx;
          const cz = rz * 32 + lz;
          chunks.push({
            lx,
            lz,
            rawNbt: await buildChunkNbtBytes({
              cx,
              cz,
              floorBlock: (rx + rz) % 2 === 0 ? "minecraft:grass_block" : "minecraft:stone_bricks",
            }),
          });
        }
      }
      fs.writeFileSync(path.join(worldDir, "region", `r.${rx}.${rz}.mca`), packMcaRegion(chunks));
    }

    await daemon.start();
    const baseUrl = daemon.baseUrl;
    const headers = { "Content-Type": "application/json", "X-Renoblock-Csrf": daemon.csrfToken };

    const openRes = await fetch(`${baseUrl}/api/projects/open-world`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worldDir }),
    });
    assert.equal(openRes.status, 201);
    const opened = (await openRes.json()) as { project: { record: { projectId: ProjectId } } };
    const projectId = opened.project.record.projectId;

    // (a) acceptGzip: true emits frameType=3 gzipped RBT2 frames that gunzip byte-for-byte equal to raw RBT2!
    const testTiles = [
      { tileX: 0, tileZ: 0, priority: 0 },
      { tileX: 1, tileZ: 0, priority: 1 },
      { tileX: 0, tileZ: 1, priority: 2 },
      { tileX: 1, tileZ: 1, priority: 3 },
    ];
    const rawStreamRes = await fetch(`${baseUrl}/api/projects/${projectId}/map/tiles/stream`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        dimensionId: "minecraft:overworld",
        mode: "surface",
        zoom: 1,
        includeUncommitted: true,
        includeTopTex: true,
        generation: 1,
        tiles: testTiles,
      }),
    });
    assert.equal(rawStreamRes.status, 200);
    const rawFrames = parseTileStreamFrames(new Uint8Array(await rawStreamRes.arrayBuffer()));
    assert.equal(rawFrames.length, 4);
    const rawByCoord = new Map<string, Uint8Array>();
    for (const f of rawFrames) {
      assert.equal(f.frameType, 1, "Default (acceptGzip omitted) MUST emit raw frameType=1");
      rawByCoord.set(`${f.tileX},${f.tileZ}`, new Uint8Array(f.payload));
    }

    const gzStreamRes = await fetch(`${baseUrl}/api/projects/${projectId}/map/tiles/stream`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        dimensionId: "minecraft:overworld",
        mode: "surface",
        zoom: 1,
        includeUncommitted: true,
        includeTopTex: true,
        generation: 2,
        acceptGzip: true,
        tiles: testTiles,
      }),
    });
    assert.equal(gzStreamRes.status, 200);
    const gzFrames = parseTileStreamFrames(new Uint8Array(await gzStreamRes.arrayBuffer()));
    assert.equal(gzFrames.length, 4);
    for (const f of gzFrames) {
      const coord = `${f.tileX},${f.tileZ}`;
      const expectedRaw = rawByCoord.get(coord);
      assert.ok(expectedRaw, `Missing raw baseline for ${coord}`);
      assert.equal(f.frameType, 3, `Expected frameType=3 gzipped RBT2 for tile ${coord}`);
      assert.ok(
        f.payload.byteLength < expectedRaw.byteLength * 0.85,
        `Expected gzip payload (${f.payload.byteLength}) < 85% of raw (${expectedRaw.byteLength})`,
      );
      const inflated = new Uint8Array(gunzipSync(f.payload));
      assert.deepEqual(inflated, expectedRaw, `Gunzipped frameType=3 payload MUST match raw RBT2 byte-for-byte for ${coord}`);
      const dec = decodeWorldMapTileBinary(inflated);
      assert.equal(dec.tileSize, 256);
      assert.equal(dec.tileX, f.tileX);
      assert.equal(dec.tileZ, f.tileZ);
    }

    // Second acceptGzip request hits WeakMap gzip cache and yields identical compressed payload
    const gzCachedRes = await fetch(`${baseUrl}/api/projects/${projectId}/map/tiles/stream`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        dimensionId: "minecraft:overworld",
        mode: "surface",
        zoom: 1,
        includeUncommitted: true,
        includeTopTex: true,
        generation: 3,
        acceptGzip: true,
        tiles: [testTiles[0]!],
      }),
    });
    assert.equal(gzCachedRes.status, 200);
    const gzCachedFrames = parseTileStreamFrames(new Uint8Array(await gzCachedRes.arrayBuffer()));
    assert.equal(gzCachedFrames.length, 1);
    assert.equal(gzCachedFrames[0]!.frameType, 3);
    assert.deepEqual(new Uint8Array(gunzipSync(gzCachedFrames[0]!.payload)), rawByCoord.get("0,0"));

    // Invalid retainTiles validation -> HTTP 400
    const badRetainRes = await fetch(`${baseUrl}/api/projects/${projectId}/map/tiles/stream`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        dimensionId: "minecraft:overworld",
        mode: "surface",
        zoom: 1,
        generation: 4,
        tiles: [],
        retainTiles: [{ tileX: 1.5, tileZ: 0 }],
      }),
    });
    assert.equal(badRetainRes.status, 400);

    // (b) Deterministic retainTiles preemption protection on WorldTileWorkerPool:
    // Constrain to 1 worker so job[0] runs while jobs[1..7] queue synchronously in the same tick.
    daemon.store.tilePool.clearMemoryCaches();
    daemon.store.tilePool.setConfiguredThreads(1);

    const batchCtx = daemon.store.prepareWorldMapTileBatch(projectId, {
      dimensionId: "minecraft:overworld",
      mode: "surface",
      zoom: 1,
      includeUncommitted: true,
      includeTopTex: true,
    });
    const gen50Promises = Array.from({ length: 8 }, (_, i) =>
      daemon.store.tilePool.getTile({
        ...batchCtx,
        tileX: 300 + i,
        tileZ: 0,
        priority: i,
        generation: 50,
      }),
    );
    const settled50Promise = Promise.allSettled(gen50Promises);

    // Retain running tile (300,0) + queued tiles (302,0) and (305,0); cancel all other 5 older-gen tiles!
    const retainSet = new Set<string>(["1:300,0", "1:302,0", "1:305,0"]);
    const cancelledCount = daemon.store.tilePool.cancelOlderGenerations(batchCtx.scopeKey, 51, retainSet);
    assert.equal(cancelledCount, 5, `Expected exactly 5 non-retained jobs cancelled, got ${cancelledCount}`);

    const settled50 = await settled50Promise;
    for (let i = 0; i < settled50.length; i++) {
      const outcome = settled50[i]!;
      const retained = i === 0 || i === 2 || i === 5;
      if (retained) {
        assert.equal(
          outcome.status,
          "fulfilled",
          `Retained tile (300+${i},0) MUST survive cancelOlderGenerations`,
        );
        const dec = decodeWorldMapTileBinary(outcome.value.binary);
        assert.equal(dec.tileX, 300 + i);
      } else {
        assert.equal(
          outcome.status,
          "rejected",
          `Non-retained tile (300+${i},0) MUST be cancelled`,
        );
        assert.ok(outcome.reason instanceof TileRequestCancelledError);
        assert.equal(outcome.reason.code, "TILE_REQUEST_CANCELLED_STALE_GENERATION");
      }
    }

    // Also verify HTTP POST /map/tiles/stream retainTiles protects retained in-flight tiles while cancelling non-retained ones!
    // Enqueue 6 gen=60 jobs directly (1 running + 5 queued), then immediately fire HTTP gen=61 with retainTiles!
    const gen60Promises = Array.from({ length: 6 }, (_, i) =>
      daemon.store.tilePool.getTile({
        ...batchCtx,
        tileX: 350 + i,
        tileZ: 0,
        priority: i,
        generation: 60,
      }),
    );
    // Attach allSettled BEFORE awaiting fetch so immediate rejections from cancelOlderGenerations are handled synchronously
    const settled60Promise = Promise.allSettled(gen60Promises);
    const httpRetainRes = await fetch(`${baseUrl}/api/projects/${projectId}/map/tiles/stream`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        dimensionId: "minecraft:overworld",
        mode: "surface",
        zoom: 1,
        generation: 61,
        acceptGzip: true,
        retainTiles: [
          { tileX: 350, tileZ: 0 },
          { tileX: 353, tileZ: 0 },
        ],
        tiles: [{ tileX: 0, tileZ: 0, priority: 0 }],
      }),
    });
    assert.equal(httpRetainRes.status, 200);
    const httpRetainFrames = parseTileStreamFrames(new Uint8Array(await httpRetainRes.arrayBuffer()));
    assert.equal(httpRetainFrames.length, 1);
    assert.equal(httpRetainFrames[0]!.frameType, 3);

    const settled60 = await settled60Promise;
    assert.equal(settled60[0]!.status, "fulfilled", "HTTP retainTiles MUST protect running tile (350,0)");
    assert.equal(settled60[3]!.status, "fulfilled", "HTTP retainTiles MUST protect queued tile (353,0)");
    // Non-retained queued tiles at the back of the queue MUST be cancelled by gen=61!
    const cancelledNonRetained = [1, 2, 4, 5].filter((idx) => settled60[idx]!.status === "rejected");
    assert.ok(
      cancelledNonRetained.length >= 2,
      `Expected non-retained older-gen tiles to be cancelled by gen=61, got ${cancelledNonRetained.length} rejected`,
    );

    // (c) Verify 1s region mtime stat cache invalidation detects immediate .mca write after invalidateTileRegionMtimeCache()
    invalidateTileRegionMtimeCache();
    const stampBefore = computeTileRegionMtimeStamp(worldDir, "minecraft:overworld", 4671, 20, 0, 1);
    assert.equal(stampBefore, "empty");
    const newRegionPath = path.join(worldDir, "region", "r.10.0.mca");
    fs.writeFileSync(
      newRegionPath,
      packMcaRegion([{ lx: 0, lz: 0, rawNbt: await buildChunkNbtBytes({ cx: 320, cz: 0 }) }]),
    );
    // Within 1s TTL, cache still serves cached "empty" stamp
    const stampCached = computeTileRegionMtimeStamp(worldDir, "minecraft:overworld", 4671, 20, 0, 1);
    assert.equal(stampCached, "empty", "Within 1,000ms TTL, stat cache should avoid redundant statSync");
    // After invalidation, disk change is immediately visible!
    invalidateTileRegionMtimeCache();
    const stampAfter = computeTileRegionMtimeStamp(worldDir, "minecraft:overworld", 4671, 20, 0, 1);
    assert.notEqual(stampAfter, "empty", "invalidateTileRegionMtimeCache() must immediately reflect new .mca file");
  } finally {
    await daemon.stop();
    assert.equal(daemon.store.tilePool.getStats().activeWorkers, 0, "Zero hanging workers after stop()");
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. Wave R2-B2: Single-.mca Parallel Region Pyramid + `.rbpy` Persistent Disk
//    Cache + Incremental Single-Region Refresh + Uncommitted Delta Fallback
// ---------------------------------------------------------------------------

function decodeStreamedFrameToRbt2(frame: {
  readonly frameType: number;
  readonly payload: Uint8Array;
}): { readonly raw: Uint8Array; readonly tile: WorldMapTileData } {
  assert.ok(
    frame.frameType === 1 || frame.frameType === 3,
    `Expected frameType 1 or 3, got ${frame.frameType}`,
  );
  const raw =
    frame.frameType === 3 ? new Uint8Array(gunzipSync(frame.payload)) : new Uint8Array(frame.payload);
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  assert.equal(dv.getUint32(0, true), WORLD_MAP_TILE_MAGIC);
  return { raw, tile: decodeWorldMapTileBinary(raw) };
}

test("Wave R2-B2 · 2x2-region pyramid builds pyramid_*.rbpy, serves zoom=4/8/16, survives restart, incrementally refreshes 1 .mca & falls back on uncommitted delta", async () => {
  const tmpHome = makeTempDir("rb-r2b-pyr-home-");
  const worldDir = makeTempDir("rb-r2b-pyr-world-");

  const writeSyntheticRegion = async (rx: number, rz: number, floorBlock: string) => {
    const chunks = [];
    for (const lz of [0, 8, 16, 24]) {
      for (const lx of [0, 8, 16, 24]) {
        chunks.push({
          lx,
          lz,
          rawNbt: await buildChunkNbtBytes({
            cx: rx * 32 + lx,
            cz: rz * 32 + lz,
            floorBlock,
          }),
        });
      }
    }
    const mcaPath = path.join(worldDir, "region", `r.${rx}.${rz}.mca`);
    fs.writeFileSync(mcaPath, packMcaRegion(chunks));
    return mcaPath;
  };

  let daemon1: RenoblockDaemonServer | null = null;
  let daemon2: RenoblockDaemonServer | null = null;
  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeSyntheticLevelDat(worldDir, { levelName: "R2BPyramidWorld" });

    const r00Path = await writeSyntheticRegion(0, 0, "minecraft:grass_block");
    await writeSyntheticRegion(1, 0, "minecraft:sand");
    await writeSyntheticRegion(0, 1, "minecraft:stone_bricks");
    await writeSyntheticRegion(1, 1, "minecraft:red_concrete");

    // ---- Session 1 (Cold): build pyramid via POST /map/tiles/stream at zoom=4, 8, 16 ----
    daemon1 = new RenoblockDaemonServer({
      homeDir: tmpHome,
      port: 0,
      writeDaemonInfo: false,
      disableBrowserRender: true,
    });
    await daemon1.start();
    const baseUrl1 = daemon1.baseUrl;
    const headers1 = { "Content-Type": "application/json", "X-Renoblock-Csrf": daemon1.csrfToken };

    const open1Res = await fetch(`${baseUrl1}/api/projects/open-world`, {
      method: "POST",
      headers: headers1,
      body: JSON.stringify({ worldDir }),
    });
    assert.equal(open1Res.status, 201);
    const opened1 = (await open1Res.json()) as {
      project: { record: { projectId: ProjectId; source: { worldId: string } } };
    };
    const projectId = opened1.project.record.projectId;
    const worldId = opened1.project.record.source.worldId;

    const streamSingleZoomTile = async (
      baseUrl: string,
      headers: Record<string, string>,
      zoom: 4 | 8 | 16,
      tileX: number,
      tileZ: number,
      generation: number,
      includeUncommitted = true,
    ) => {
      const res = await fetch(`${baseUrl}/api/projects/${projectId}/map/tiles/stream`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          dimensionId: "minecraft:overworld",
          mode: "surface",
          zoom,
          includeUncommitted,
          includeTopTex: false,
          acceptGzip: true,
          generation,
          tiles: [{ tileX, tileZ, priority: 0 }],
        }),
      });
      assert.equal(res.status, 200);
      const frames = parseTileStreamFrames(new Uint8Array(await res.arrayBuffer()));
      assert.equal(frames.length, 1, `Expected 1 frame for zoom=${zoom} (${tileX},${tileZ})`);
      return decodeStreamedFrameToRbt2(frames[0]!);
    };

    const z4Cold = await streamSingleZoomTile(baseUrl1, headers1, 4, 0, 0, 1);
    const z8Cold = await streamSingleZoomTile(baseUrl1, headers1, 8, 0, 0, 2);
    const z16Cold = await streamSingleZoomTile(baseUrl1, headers1, 16, 0, 0, 3);

    assert.equal(z4Cold.tile.zoomLevel, 4);
    assert.equal(z8Cold.tile.zoomLevel, 8);
    assert.equal(z16Cold.tile.zoomLevel, 16);
    assert.equal(z4Cold.tile.tileSize, 256);

    // Check populated surface pixels across all 4 quadrants of zoom=4 tile (0,0)
    assert.ok(z4Cold.tile.surfaceHeight![0]! > -32000, "r.0.0 quadrant must be populated");
    assert.ok(z4Cold.tile.surfaceHeight![128]! > -32000, "r.1.0 quadrant must be populated");
    assert.ok(z4Cold.tile.surfaceHeight![128 * 256]! > -32000, "r.0.1 quadrant must be populated");
    assert.ok(z4Cold.tile.surfaceHeight![128 * 256 + 128]! > -32000, "r.1.1 quadrant must be populated");

    // All 4 regions rendered ONCE at zoom=4; zoom=8 and zoom=16 reused RAM pyramid!
    const stats1 = daemon1.store.tilePool.getPyramidStats();
    assert.equal(stats1.totalRegionsRendered, 4, `Expected exactly 4 region renders, got ${stats1.totalRegionsRendered}`);
    assert.equal(stats1.cachedDimensions, 1);

    // Stop daemon 1 cleanly -> drains async `.rbpy` disk write and exits all workers!
    await daemon1.stop();
    assert.equal(daemon1.store.tilePool.getStats().activeWorkers, 0);
    daemon1 = null;

    // Verify `pyramid_*.rbpy` resides strictly under `<homeDir>/tile_cache/<worldId>/` (and ZERO `.rbt2` shards, ZERO files in worldDir!)
    const worldCacheDir = path.join(tmpHome, "tile_cache", worldId);
    assert.ok(fs.existsSync(worldCacheDir), "tile_cache/<worldId> must exist");
    const cacheEntries = fs.readdirSync(worldCacheDir);
    const rbpyFiles = cacheEntries.filter((f) => f.startsWith("pyramid_") && f.endsWith(".rbpy"));
    assert.equal(rbpyFiles.length, 1, `Expected exactly 1 pyramid_*.rbpy file, got ${JSON.stringify(cacheEntries)}`);
    assert.equal(fs.existsSync(path.join(worldDir, "tile_cache")), false, "NEVER write tile_cache inside worldDir");

    const decodedDiskPyr = decodeRegionPyramidFile(
      new Uint8Array(fs.readFileSync(path.join(worldCacheDir, rbpyFiles[0]!))),
    );
    assert.ok(decodedDiskPyr, "Persisted pyramid_*.rbpy must decode cleanly");
    assert.equal(decodedDiskPyr.entries.size, 4);

    // ---- Session 2 (Fresh daemon restart): warm `.rbpy` reload with 0 region renders ----
    daemon2 = new RenoblockDaemonServer({
      homeDir: tmpHome,
      port: 0,
      writeDaemonInfo: false,
      disableBrowserRender: true,
    });
    await daemon2.start();
    const baseUrl2 = daemon2.baseUrl;
    const headers2 = { "Content-Type": "application/json", "X-Renoblock-Csrf": daemon2.csrfToken };

    const open2Res = await fetch(`${baseUrl2}/api/projects/open-world`, {
      method: "POST",
      headers: headers2,
      body: JSON.stringify({ worldDir }),
    });
    assert.equal(open2Res.status, 200);

    const z4Warm = await streamSingleZoomTile(baseUrl2, headers2, 4, 0, 0, 1);
    const z8Warm = await streamSingleZoomTile(baseUrl2, headers2, 8, 0, 0, 2);
    assert.deepEqual(z4Warm.raw, z4Cold.raw, "Warm .rbpy reload zoom=4 tile MUST match cold tile byte-for-byte");
    assert.deepEqual(z8Warm.raw, z8Cold.raw, "Warm .rbpy reload zoom=8 tile MUST match cold tile byte-for-byte");

    const stats2Warm = daemon2.store.tilePool.getPyramidStats();
    assert.equal(stats2Warm.totalRegionsRendered, 0, "Warm .rbpy reload must render 0 .mca regions");
    assert.equal(stats2Warm.totalDiskHits, 1, "Warm reload must record disk hit");
    assert.equal(stats2Warm.lastBuildLoadedFromDisk, true);

    // ---- Incremental single-region refresh: modify ONLY r.0.0.mca -> ONLY 1 region re-renders! ----
    await writeSyntheticRegion(0, 0, "minecraft:gold_block");
    const stNew = fs.statSync(r00Path);
    const bumpedSec = stNew.mtimeMs / 1000 + 5;
    fs.utimesSync(r00Path, bumpedSec, bumpedSec);
    daemon2.store.tilePool.invalidateRegionPyramids();

    const z4Refreshed = await streamSingleZoomTile(baseUrl2, headers2, 4, 0, 0, 3);
    const stats2Inc = daemon2.store.tilePool.getPyramidStats();
    assert.equal(
      stats2Inc.lastBuildRegionsRendered,
      1,
      `Expected incremental refresh of ONLY 1 modified .mca, got ${stats2Inc.lastBuildRegionsRendered}`,
    );
    assert.equal(stats2Inc.totalRegionsRendered, 1);
    assert.equal(stats2Inc.totalIncrementalRefreshes, 1);

    // Pixel (0,0) in r.0.0 changed (grass_block -> gold_block); pixel (128,128) in untouched r.1.1 stayed identical!
    const oldR00Pixel = [...z4Warm.tile.colorRgba.subarray(0, 4)];
    const newR00Pixel = [...z4Refreshed.tile.colorRgba.subarray(0, 4)];
    assert.notDeepEqual(
      newR00Pixel,
      oldR00Pixel,
      `Modified r.0.0 pixel color should update after incremental refresh (${JSON.stringify(oldR00Pixel)} -> ${JSON.stringify(newR00Pixel)})`,
    );
    const r11PixelOff = (128 * 256 + 128) * 4;
    assert.deepEqual(
      [...z4Refreshed.tile.colorRgba.subarray(r11PixelOff, r11PixelOff + 4)],
      [...z4Warm.tile.colorRgba.subarray(r11PixelOff, r11PixelOff + 4)],
      "Untouched r.1.1 region quadrant must remain bit-identical after incremental refresh",
    );

    // ---- Uncommitted delta fallback at zoom=4: intersecting tile falls back to worker overlay; non-intersecting stays on pyramid! ----
    await daemon2.store.mergeWindowDeltaForProject(
      projectId,
      "minecraft:overworld",
      { x: 0, y: 0, z: 0 },
      [
        {
          x: 4,
          y: 65,
          z: 4,
          prevStateStr: null,
          nextStateStr: "minecraft:diamond_block",
          groupId: "grp/r2b_overlay",
        },
      ],
    );

    const z4OverlayTile00 = await streamSingleZoomTile(baseUrl2, headers2, 4, 0, 0, 4, true);
    assert.equal(
      z4OverlayTile00.tile.hasOverlayDelta,
      true,
      "zoom=4 tile (0,0) intersecting uncommitted delta MUST fall back to renderWorldMapTile with hasOverlayDelta=true",
    );

    const z4NonIntersectingTile10 = await streamSingleZoomTile(baseUrl2, headers2, 4, 1, 0, 5, true);
    assert.equal(
      z4NonIntersectingTile10.tile.hasOverlayDelta,
      false,
      "zoom=4 tile (1,0) outside uncommitted delta bounds MUST stay on fast pyramid path",
    );

    const z4BaseOnlyTile00 = await streamSingleZoomTile(baseUrl2, headers2, 4, 0, 0, 6, false);
    assert.equal(
      z4BaseOnlyTile00.tile.hasOverlayDelta,
      false,
      "zoom=4 tile (0,0) with includeUncommitted=false stays on fast pyramid path",
    );

    // ---- Single caller AbortSignal during cold rebuild must NOT cancel ensureDimensionPyramid ----
    daemon2.store.tilePool.clearMemoryCaches();
    for (const f of fs.readdirSync(worldCacheDir)) {
      if (f.startsWith("pyramid_") && f.endsWith(".rbpy")) {
        fs.rmSync(path.join(worldCacheDir, f), { force: true });
      }
    }
    const batchZ4 = daemon2.store.prepareWorldMapTileBatch(projectId, {
      dimensionId: "minecraft:overworld",
      mode: "surface",
      zoom: 4,
      includeUncommitted: false,
      includeTopTex: false,
    });
    const abortAc = new AbortController();
    const abortedCall = daemon2.store.tilePool.getTile(
      { ...batchZ4, tileX: 0, tileZ: 0, signal: abortAc.signal },
      abortAc.signal,
    );
    abortAc.abort();
    await assert.rejects(
      abortedCall,
      (err: unknown) => err instanceof TileRequestCancelledError && err.code === "TILE_REQUEST_ABORTED",
      "Aborted caller must reject immediately with TILE_REQUEST_ABORTED",
    );
    // Underlying ensureDimensionPyramid finishes cleanly in the background so the next caller succeeds!
    const afterAbortTile = await daemon2.store.tilePool.getTile({
      ...batchZ4,
      tileX: 0,
      tileZ: 0,
    });
    assert.equal(decodeWorldMapTileBinary(afterAbortTile.binary).zoomLevel, 4);
    assert.equal(daemon2.store.tilePool.getPyramidStats().cachedDimensions, 1);
  } finally {
    for (const d of [daemon1, daemon2]) {
      if (d) {
        await d.stop();
        assert.equal(d.store.tilePool.getStats().activeWorkers, 0);
      }
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("Wave R2-B2 · Real read-only `City 3 compressed` 181-region 20-thread cold vs warm full-map zoom=8 & zoom=16 benchmark", async (t) => {
  const cityDir = locateCity3WorldDir();
  if (!cityDir) {
    t.skip("temp/存档或建筑/City 3 compressed fixture not present in this checkout");
    return;
  }

  const tmpHome = makeTempDir("rb-r2b-city3-home-");
  const beforeFiles = fs.readdirSync(cityDir).sort();
  let daemonCold: RenoblockDaemonServer | null = null;
  let daemonWarm: RenoblockDaemonServer | null = null;

  try {
    // ---- 1. Cold full-map build (20-core LPT parallel fan-out) ----
    daemonCold = new RenoblockDaemonServer({
      homeDir: tmpHome,
      port: 0,
      writeDaemonInfo: false,
      disableBrowserRender: true,
    });
    await daemonCold.start();
    const coldUrl = daemonCold.baseUrl;
    const coldHeaders = { "Content-Type": "application/json", "X-Renoblock-Csrf": daemonCold.csrfToken };

    const openColdRes = await fetch(`${coldUrl}/api/projects/open-world`, {
      method: "POST",
      headers: coldHeaders,
      body: JSON.stringify({ worldDir: cityDir }),
    });
    assert.equal(openColdRes.status, 201);
    const openedCold = (await openColdRes.json()) as {
      project: { record: { projectId: ProjectId; source: { worldId: string } } };
      overview: WorldMapOverviewSummary;
    };
    const projectId = openedCold.project.record.projectId;
    const worldId = openedCold.project.record.source.worldId;
    const dim = openedCold.overview.dimensionId;
    const totalRegions = openedCold.overview.totalRegions;
    assert.ok(totalRegions >= 100, `Expected City 3 to have >=100 regions, got ${totalRegions}`);
    const regionDir = path.join(cityDir, "region");
    const nonEmptyRegions = fs
      .readdirSync(regionDir)
      .filter((f) => /^r\.-?\d+\.-?\d+\.mca$/.test(f) && fs.statSync(path.join(regionDir, f)).size >= 8192).length;
    assert.ok(nonEmptyRegions > 0, "Expected non-empty >=8192B .mca regions in City 3");

    // Build a 5x5 (25-tile) zoom=8 grid centered around initialFocus / world bounds
    const focus = openedCold.overview.initialFocus;
    const centerZ8Tx = Math.floor(focus.x / (256 * 8));
    const centerZ8Tz = Math.floor(focus.z / (256 * 8));
    const z8Tiles: Array<{ tileX: number; tileZ: number; priority: number }> = [];
    for (let dz = -2; dz <= 2; dz++) {
      for (let dx = -2; dx <= 2; dx++) {
        z8Tiles.push({
          tileX: centerZ8Tx + dx,
          tileZ: centerZ8Tz + dz,
          priority: dx * dx + dz * dz,
        });
      }
    }
    assert.equal(z8Tiles.length, 25);

    const centerZ16Tx = Math.floor(focus.x / (256 * 16));
    const centerZ16Tz = Math.floor(focus.z / (256 * 16));
    const z16Tiles: Array<{ tileX: number; tileZ: number; priority: number }> = [];
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        z16Tiles.push({
          tileX: centerZ16Tx + dx,
          tileZ: centerZ16Tz + dz,
          priority: dx * dx + dz * dz,
        });
      }
    }

    const tCold0 = performance.now();
    const coldZ8Res = await fetch(`${coldUrl}/api/projects/${projectId}/map/tiles/stream`, {
      method: "POST",
      headers: coldHeaders,
      body: JSON.stringify({
        dimensionId: dim,
        mode: "surface",
        zoom: 8,
        includeUncommitted: true,
        includeTopTex: false,
        acceptGzip: true,
        generation: 1,
        tiles: z8Tiles,
      }),
    });
    assert.equal(coldZ8Res.status, 200);
    const coldZ8Frames = parseTileStreamFrames(new Uint8Array(await coldZ8Res.arrayBuffer()));
    const coldMs = Math.round(performance.now() - tCold0);
    assert.equal(coldZ8Frames.length, 25, `Expected 25 zoom=8 frames, got ${coldZ8Frames.length}`);

    let coldPopulatedTiles = 0;
    for (const f of coldZ8Frames) {
      const { tile } = decodeStreamedFrameToRbt2(f);
      assert.equal(tile.zoomLevel, 8);
      if (tile.surfaceHeight!.some((h) => h > -32000)) coldPopulatedTiles++;
    }
    assert.ok(coldPopulatedTiles >= 4, `Expected populated City 3 zoom=8 tiles, got ${coldPopulatedTiles}`);
    assert.ok(
      coldMs < 5000,
      `Expected City 3 (${totalRegions} regions) cold 20-thread pyramid + 25-tile zoom=8 stream < 5000ms, got ${coldMs}ms`,
    );

    // Follow-up zoom=16 full-map stream hits hot RAM pyramid immediately!
    const tZ16_0 = performance.now();
    const coldZ16Res = await fetch(`${coldUrl}/api/projects/${projectId}/map/tiles/stream`, {
      method: "POST",
      headers: coldHeaders,
      body: JSON.stringify({
        dimensionId: dim,
        mode: "surface",
        zoom: 16,
        includeUncommitted: true,
        includeTopTex: false,
        acceptGzip: true,
        generation: 2,
        tiles: z16Tiles,
      }),
    });
    assert.equal(coldZ16Res.status, 200);
    const coldZ16Frames = parseTileStreamFrames(new Uint8Array(await coldZ16Res.arrayBuffer()));
    const zoom16Ms = Math.round(performance.now() - tZ16_0);
    assert.equal(coldZ16Frames.length, 9);
    for (const f of coldZ16Frames) {
      const { tile } = decodeStreamedFrameToRbt2(f);
      assert.equal(tile.zoomLevel, 16);
    }

    const coldPyrStats = daemonCold.store.tilePool.getPyramidStats();
    const threadsCfg = daemonCold.store.tilePool.getThreadConfig();
    assert.equal(
      coldPyrStats.totalRegionsRendered,
      nonEmptyRegions,
      `Expected all ${nonEmptyRegions} non-empty (>=8192B) regions out of ${totalRegions} files to render`,
    );

    // Stop cold daemon cleanly -> drains async `.rbpy` disk write
    await daemonCold.stop();
    assert.equal(daemonCold.store.tilePool.getStats().activeWorkers, 0);
    daemonCold = null;

    const worldCacheDir = path.join(tmpHome, "tile_cache", worldId);
    const rbpyFiles = fs
      .readdirSync(worldCacheDir)
      .filter((f) => f.startsWith("pyramid_") && f.endsWith(".rbpy"));
    assert.equal(rbpyFiles.length, 1, "Expected 1 persisted .rbpy file for City 3");
    const rbpyPath = path.join(worldCacheDir, rbpyFiles[0]!);
    const rbpySizeKb = Math.round((fs.statSync(rbpyPath).size / 1024) * 10) / 10;
    assert.ok(rbpySizeKb > 10, `Expected non-trivial City 3 .rbpy size, got ${rbpySizeKb} KB`);

    // ---- 2. Warm reopen on fresh daemon + 25-tile zoom=8 stream (< 500ms!) ----
    daemonWarm = new RenoblockDaemonServer({
      homeDir: tmpHome,
      port: 0,
      writeDaemonInfo: false,
      disableBrowserRender: true,
    });
    await daemonWarm.start();
    const warmUrl = daemonWarm.baseUrl;
    const warmHeaders = { "Content-Type": "application/json", "X-Renoblock-Csrf": daemonWarm.csrfToken };

    const tWarmTotal0 = performance.now();
    const openWarmRes = await fetch(`${warmUrl}/api/projects/open-world`, {
      method: "POST",
      headers: warmHeaders,
      body: JSON.stringify({ worldDir: cityDir }),
    });
    assert.equal(openWarmRes.status, 200);

    const tWarmStream0 = performance.now();
    const warmZ8Res = await fetch(`${warmUrl}/api/projects/${projectId}/map/tiles/stream`, {
      method: "POST",
      headers: warmHeaders,
      body: JSON.stringify({
        dimensionId: dim,
        mode: "surface",
        zoom: 8,
        includeUncommitted: true,
        includeTopTex: false,
        acceptGzip: true,
        generation: 1,
        tiles: z8Tiles,
      }),
    });
    assert.equal(warmZ8Res.status, 200);
    const warmZ8Frames = parseTileStreamFrames(new Uint8Array(await warmZ8Res.arrayBuffer()));
    const warmStreamMs = Math.round(performance.now() - tWarmStream0);
    const warmReopenAndStreamMs = Math.round(performance.now() - tWarmTotal0);

    assert.equal(warmZ8Frames.length, 25);
    for (const f of warmZ8Frames) {
      const { tile } = decodeStreamedFrameToRbt2(f);
      assert.equal(tile.zoomLevel, 8);
    }

    const warmPyrStats = daemonWarm.store.tilePool.getPyramidStats();
    assert.equal(warmPyrStats.totalRegionsRendered, 0, "Warm City 3 reopen MUST render 0 .mca regions");
    assert.equal(warmPyrStats.totalDiskHits, 1, "Warm City 3 reopen MUST hit .rbpy disk cache");
    assert.ok(
      warmReopenAndStreamMs < 500,
      `Expected warm reopen + 25-tile zoom=8 stream < 500ms, got ${warmReopenAndStreamMs}ms (stream=${warmStreamMs}ms)`,
    );

    // Strictly read-only verification on City 3 compressed directory
    const afterFiles = fs.readdirSync(cityDir).sort();
    assert.deepEqual(afterFiles, beforeFiles, "City 3 compressed directory MUST stay 100% read-only");

    const summaryLine =
      `[R2-B2 City 3 benchmark] files=${totalRegions} (nonEmpty>=8KB=${nonEmptyRegions}) | threads=${threadsCfg.effectiveThreads}/${threadsCfg.cpuThreads} | cold=${coldMs}ms (pyrBuild=${coldPyrStats.lastBuildElapsedMs}ms) | zoom16_9tiles=${zoom16Ms}ms | rbpy=${rbpySizeKb}KB | warm_reopen+25x_zoom8=${warmReopenAndStreamMs}ms (stream_only=${warmStreamMs}ms, disk_load=${warmPyrStats.lastBuildElapsedMs}ms)`;
    t.diagnostic(summaryLine);
    console.log(summaryLine);
  } finally {
    for (const d of [daemonCold, daemonWarm]) {
      if (d) {
        await d.stop();
        assert.equal(d.store.tilePool.getStats().activeWorkers, 0);
      }
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 9. Wave R2-C2: Streaming 3D Chunk Meshing (`POST /world/chunks/stream`) &
//    Shared Persistent Static 3D Atlas (`GET /world/atlas-3d`)
// ---------------------------------------------------------------------------

function parseChunkStreamFrames(raw: Uint8Array): Array<{
  readonly frameType: number;
  readonly chunkX: number;
  readonly chunkZ: number;
  readonly payload: Uint8Array;
}> {
  const frames: Array<{
    readonly frameType: number;
    readonly chunkX: number;
    readonly chunkZ: number;
    readonly payload: Uint8Array;
  }> = [];
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  let pos = 0;
  while (pos + 16 <= raw.byteLength) {
    const frameType = dv.getUint32(pos, true);
    const chunkX = dv.getInt32(pos + 4, true);
    const chunkZ = dv.getInt32(pos + 8, true);
    const payloadLen = dv.getUint32(pos + 12, true);
    pos += 16;
    assert.ok(pos + payloadLen <= raw.byteLength, `Truncated 3D chunk stream frame at offset ${pos}`);
    frames.push({
      frameType,
      chunkX,
      chunkZ,
      payload: raw.subarray(pos, pos + payloadLen),
    });
    pos += payloadLen;
  }
  assert.equal(pos, raw.byteLength, "3D chunk stream must end cleanly on exact frame boundary");
  return frames;
}

function decodeStreamedChunkFrameToRbm3(frame: {
  readonly frameType: number;
  readonly payload: Uint8Array;
}): { readonly raw: Uint8Array; readonly mesh: DecodedBinaryChunkMesh } {
  assert.ok(
    frame.frameType === 1 || frame.frameType === 3,
    `Expected RBM3 frameType 1 or 3, got ${frame.frameType}`,
  );
  const raw =
    frame.frameType === 3
      ? new Uint8Array(gunzipSync(frame.payload))
      : new Uint8Array(frame.payload);
  const magic = String.fromCharCode(raw[0] ?? 0, raw[1] ?? 0, raw[2] ?? 0, raw[3] ?? 0);
  assert.equal(magic, BINARY_CHUNK_MESH_MAGIC);
  return { raw, mesh: decodeBinaryChunkMesh(raw) };
}

function assertValidPngWithDimensions(
  bytes: Uint8Array,
  expectedWidth: number,
  expectedHeight: number,
): void {
  assert.ok(bytes.byteLength >= 33, `PNG too short (${bytes.byteLength} bytes)`);
  const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < pngSig.length; i++) {
    assert.equal(bytes[i], pngSig[i], `Invalid PNG signature byte at index ${i}`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ihdrWidth = dv.getUint32(16, false);
  const ihdrHeight = dv.getUint32(20, false);
  assert.equal(ihdrWidth, expectedWidth, "PNG IHDR width must match X-Renoblock-Atlas-Width");
  assert.equal(ihdrHeight, expectedHeight, "PNG IHDR height must match X-Renoblock-Atlas-Height");
}

test("Wave R2-C2 · GET /world/atlas-3d + POST /world/chunks/stream (CSRF, RBM3 raw/gzip, >100-block vertical span, retainChunks preemption & 2D/3D isolation)", async () => {
  const tmpHome = makeTempDir("rb-r2c2-stream-home-");
  const worldDir = makeTempDir("rb-r2c2-stream-world-");
  const daemon = new RenoblockDaemonServer({
    homeDir: tmpHome,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });

  try {
    fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
    await writeSyntheticLevelDat(worldDir, {
      levelName: "R2C2TallTowerWorld",
      playerPos: [8, 65, 8],
    });

    // Build a full-height synthetic tower chunk (0,0) spanning Y=-50 to Y=+120 (171 blocks > 100 blocks!)
    // plus adjacent chunks and water to verify zero 33-block truncation + hideFluids.
    const tallBlocks: SyntheticChunkBlock[] = [];
    for (let z = 0; z < 16; z++) {
      for (let x = 0; x < 16; x++) {
        tallBlocks.push({ lx: x, wy: -50, lz: z, name: "minecraft:deepslate" });
        tallBlocks.push({ lx: x, wy: 64, lz: z, name: "minecraft:stone_bricks" });
      }
    }
    for (let wy = -49; wy <= 120; wy++) {
      tallBlocks.push({ lx: 7, wy, lz: 7, name: wy % 2 === 0 ? "minecraft:oak_planks" : "minecraft:bricks" });
      tallBlocks.push({ lx: 8, wy, lz: 7, name: "minecraft:glass" });
    }
    tallBlocks.push({ lx: 4, wy: 65, lz: 4, name: "minecraft:water" });
    tallBlocks.push({ lx: 5, wy: 65, lz: 4, name: "minecraft:water" });

    const r00Chunks = [
      { lx: 0, lz: 0, rawNbt: await buildChunkNbtBytes({ cx: 0, cz: 0, blocks: tallBlocks }) },
      { lx: 1, lz: 0, rawNbt: await buildChunkNbtBytes({ cx: 1, cz: 0, floorBlock: "minecraft:grass_block", floorY: 64 }) },
      { lx: 0, lz: 1, rawNbt: await buildChunkNbtBytes({ cx: 0, cz: 1, floorBlock: "minecraft:sand", floorY: 63 }) },
      { lx: 1, lz: 1, rawNbt: await buildChunkNbtBytes({ cx: 1, cz: 1, floorBlock: "minecraft:cobblestone", floorY: 64 }) },
    ];
    fs.writeFileSync(path.join(worldDir, "region", "r.0.0.mca"), packMcaRegion(r00Chunks));

    await daemon.start();
    const baseUrl = daemon.baseUrl;
    const headers = { "Content-Type": "application/json", "X-Renoblock-Csrf": daemon.csrfToken };

    const openRes = await fetch(`${baseUrl}/api/projects/open-world`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worldDir }),
    });
    assert.equal(openRes.status, 201);
    const opened = (await openRes.json()) as { project: { record: { projectId: ProjectId } } };
    const projectId = opened.project.record.projectId;

    // 1. GET /api/projects/:id/world/atlas-3d for textured, semantic_clay, clay alias & validation
    const texAtlasRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/atlas-3d?mode=textured`);
    assert.equal(texAtlasRes.status, 200);
    assert.equal(texAtlasRes.headers.get("content-type"), "image/png");
    assert.equal(texAtlasRes.headers.get("cache-control"), "private, max-age=60");
    assert.equal(texAtlasRes.headers.get("x-content-type-options"), "nosniff");
    const texAtlasKey = texAtlasRes.headers.get("x-renoblock-atlas-key") ?? "";
    const texWidth = Number(texAtlasRes.headers.get("x-renoblock-atlas-width"));
    const texHeight = Number(texAtlasRes.headers.get("x-renoblock-atlas-height"));
    const texMissing = texAtlasRes.headers.get("x-renoblock-vanilla-missing");
    assert.ok(texAtlasKey.length >= 8, `Expected non-empty X-Renoblock-Atlas-Key, got "${texAtlasKey}"`);
    assert.ok(Number.isInteger(texWidth) && texWidth > 0, `Invalid atlas width: ${texWidth}`);
    assert.ok(Number.isInteger(texHeight) && texHeight > 0, `Invalid atlas height: ${texHeight}`);
    assert.ok(texMissing === "0" || texMissing === "1", `Expected "0" or "1", got ${texMissing}`);
    const texPngBytes = new Uint8Array(await texAtlasRes.arrayBuffer());
    assertValidPngWithDimensions(texPngBytes, texWidth, texHeight);

    // ETag 304 conditional cache hit
    const tex304Res = await fetch(`${baseUrl}/api/projects/${projectId}/world/atlas-3d`, {
      headers: { "If-None-Match": `"${texAtlasKey}"` },
    });
    assert.equal(tex304Res.status, 304);
    assert.equal(tex304Res.headers.get("x-renoblock-atlas-key"), texAtlasKey);

    const clayAtlasRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/atlas-3d?mode=semantic_clay`);
    assert.equal(clayAtlasRes.status, 200);
    const clayAtlasKey = clayAtlasRes.headers.get("x-renoblock-atlas-key") ?? "";
    const clayWidth = Number(clayAtlasRes.headers.get("x-renoblock-atlas-width"));
    const clayHeight = Number(clayAtlasRes.headers.get("x-renoblock-atlas-height"));
    assert.ok(clayAtlasKey.length >= 8);
    assert.ok(Number.isInteger(clayWidth) && clayWidth > 0);
    assert.ok(Number.isInteger(clayHeight) && clayHeight > 0);
    const clayPngBytes = new Uint8Array(await clayAtlasRes.arrayBuffer());
    assertValidPngWithDimensions(clayPngBytes, clayWidth, clayHeight);

    // ?mode=clay alias must match semantic_clay identically
    const clayAliasRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/atlas-3d?mode=clay`);
    assert.equal(clayAliasRes.status, 200);
    assert.equal(clayAliasRes.headers.get("x-renoblock-atlas-key"), clayAtlasKey);
    assert.deepEqual(new Uint8Array(await clayAliasRes.arrayBuffer()), clayPngBytes);

    // Invalid mode -> 400
    const badAtlasModeRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/atlas-3d?mode=invalid`);
    assert.equal(badAtlasModeRes.status, 400);

    // 2. CSRF protection on POST /api/projects/:id/world/chunks/stream
    const noCsrfRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/chunks/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chunks: [{ cx: 0, cz: 0 }] }),
    });
    assert.equal(noCsrfRes.status, 403);
    const noCsrfJson = (await noCsrfRes.json()) as { error: string };
    assert.equal(noCsrfJson.error, "CSRF_REQUIRED");

    // Validation errors -> 400
    const badBodyRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/chunks/stream`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "bogus", chunks: [{ cx: 0, cz: 0 }] }),
    });
    assert.equal(badBodyRes.status, 400);
    const badRetainRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/chunks/stream`, {
      method: "POST",
      headers,
      body: JSON.stringify({ chunks: [], retainChunks: [{ cx: 1.5, cz: 0 }] }),
    });
    assert.equal(badRetainRes.status, 400);

    // 3. Raw frameType=1 stream + full vertical span > 100 blocks (zero 33-block truncation!)
    const targetChunks = [
      { cx: 0, cz: 0, priority: 0 },
      { cx: 1, cz: 0, priority: 1 },
      { cx: 0, cz: 1, priority: 2 },
      { cx: 1, cz: 1, priority: 3 },
    ];
    const rawRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/chunks/stream`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        dimensionId: "minecraft:overworld",
        mode: "textured",
        hideFluids: false,
        includeUncommitted: true,
        generation: 1,
        acceptGzip: false,
        chunks: targetChunks,
      }),
    });
    assert.equal(rawRes.status, 200);
    const rawFrames = parseChunkStreamFrames(new Uint8Array(await rawRes.arrayBuffer()));
    assert.equal(rawFrames.length, 4);

    const rawByCoord = new Map<string, Uint8Array>();
    let tallChunkMesh: DecodedBinaryChunkMesh | null = null;
    for (const f of rawFrames) {
      assert.equal(f.frameType, 1, "acceptGzip:false MUST emit raw frameType=1");
      const decoded = decodeStreamedChunkFrameToRbm3(f);
      rawByCoord.set(`${f.chunkX},${f.chunkZ}`, decoded.raw);
      assert.equal(decoded.mesh.header.chunkX, f.chunkX);
      assert.equal(decoded.mesh.header.chunkZ, f.chunkZ);
      assert.equal(decoded.mesh.header.atlasKey, texAtlasKey);
      assert.equal(decoded.mesh.header.empty, false);
      assert.ok(decoded.mesh.opaque.quadCount > 0, `Chunk (${f.chunkX},${f.chunkZ}) must emit opaque quads`);
      if (f.chunkX === 0 && f.chunkZ === 0) {
        tallChunkMesh = decoded.mesh;
      }
    }
    assert.ok(tallChunkMesh, "Expected decoded tall chunk (0,0)");
    assert.equal(tallChunkMesh.header.minY, -50, "Full-height minY must reach -50");
    assert.equal(tallChunkMesh.header.maxY, 120, "Full-height maxY must reach +120");
    assert.equal(tallChunkMesh.header.sizeY, 171, "Full vertical span must be 171 (>100, zero 33-block truncation)");
    assert.ok(
      tallChunkMesh.transparent.quadCount > 0,
      "Expected transparent water/glass quads when hideFluids=false",
    );

    // 4. acceptGzip: true emits frameType=3 gzipped RBM3 matching raw byte-for-byte on gunzip!
    const gzRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/chunks/stream`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        dimensionId: "minecraft:overworld",
        mode: "textured",
        hideFluids: false,
        includeUncommitted: true,
        generation: 2,
        acceptGzip: true,
        chunks: targetChunks,
      }),
    });
    assert.equal(gzRes.status, 200);
    const gzFrames = parseChunkStreamFrames(new Uint8Array(await gzRes.arrayBuffer()));
    assert.equal(gzFrames.length, 4);
    for (const f of gzFrames) {
      const coord = `${f.chunkX},${f.chunkZ}`;
      const expectedRaw = rawByCoord.get(coord)!;
      assert.equal(f.frameType, 3, `Expected frameType=3 gzipped RBM3 for chunk ${coord}`);
      assert.ok(
        f.payload.byteLength < expectedRaw.byteLength * 0.85,
        `Expected gzip payload (${f.payload.byteLength}) < 85% of raw (${expectedRaw.byteLength})`,
      );
      const { raw: inflated, mesh } = decodeStreamedChunkFrameToRbm3(f);
      assert.deepEqual(inflated, expectedRaw, `Gunzipped RBM3 must match raw byte-for-byte for ${coord}`);
      assert.equal(mesh.header.chunkX, f.chunkX);
      assert.equal(mesh.header.chunkZ, f.chunkZ);
    }

    // Mode "clay" -> uses semantic_clay atlasKey; uncommitted delta overlay extends maxY
    await daemon.store.mergeWindowDeltaForProject(
      projectId,
      "minecraft:overworld",
      { x: 0, y: 0, z: 0 },
      [
        {
          x: 7,
          y: 140,
          z: 7,
          prevStateStr: null,
          nextStateStr: "minecraft:gold_block",
          groupId: "grp/r2c2_spire",
        },
      ],
    );
    const clayOverlayRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/chunks/stream`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        dimensionId: "minecraft:overworld",
        mode: "clay",
        hideFluids: true,
        includeUncommitted: true,
        generation: 3,
        acceptGzip: true,
        chunks: [{ cx: 0, cz: 0, priority: 0 }],
      }),
    });
    assert.equal(clayOverlayRes.status, 200);
    const clayOverlayFrames = parseChunkStreamFrames(new Uint8Array(await clayOverlayRes.arrayBuffer()));
    assert.equal(clayOverlayFrames.length, 1);
    const clayDecoded = decodeStreamedChunkFrameToRbm3(clayOverlayFrames[0]!).mesh;
    assert.equal(clayDecoded.header.atlasKey, clayAtlasKey, 'mode="clay" must use semantic_clay atlasKey');
    assert.equal(clayDecoded.header.hasOverlayDelta, true, "Uncommitted delta must mark hasOverlayDelta=true");
    assert.equal(clayDecoded.header.maxY, 140, "Uncommitted delta spire at Y=140 must extend chunk maxY");

    // 5. Neighbor region mtime stamp helper detects adjacent .mca changes after cache invalidation
    invalidateTileRegionMtimeCache();
    const nStampBefore = computeChunkNeighborRegionMtimeStamp(worldDir, "minecraft:overworld", 4671, 31, 0);
    fs.writeFileSync(
      path.join(worldDir, "region", "r.1.0.mca"),
      packMcaRegion([{ lx: 0, lz: 0, rawNbt: await buildChunkNbtBytes({ cx: 32, cz: 0 }) }]),
    );
    invalidateTileRegionMtimeCache();
    const nStampAfter = computeChunkNeighborRegionMtimeStamp(worldDir, "minecraft:overworld", 4671, 31, 0);
    assert.notEqual(
      nStampAfter,
      nStampBefore,
      "Chunk (31,0) neighbor mtime stamp must change when eastern neighbor region r.1.0.mca changes",
    );

    // 6. Deterministic retainChunks preemption protection vs non-retained cancellation + 2D/3D scope isolation
    daemon.store.tilePool.clearMemoryCaches();
    daemon.store.tilePool.setConfiguredThreads(1);

    const chunkBatchCtx = daemon.store.prepareWorldChunk3DBatch(projectId, {
      dimensionId: "minecraft:overworld",
      mode: "textured",
      hideFluids: false,
      includeUncommitted: false,
    });
    const tileBatchCtx = daemon.store.prepareWorldMapTileBatch(projectId, {
      dimensionId: "minecraft:overworld",
      mode: "surface",
      zoom: 1,
      includeUncommitted: false,
      includeTopTex: false,
    });

    // Enqueue 8 gen=50 3D chunk jobs + 1 concurrent 2D tile job (which MUST NOT be cancelled by 3D preemption!)
    const tile2DPromise = daemon.store.tilePool.getTile({
      ...tileBatchCtx,
      tileX: 0,
      tileZ: 0,
      priority: 0,
      generation: 10,
    });
    const gen50ChunkPromises = Array.from({ length: 8 }, (_, i) =>
      daemon.store.tilePool.getChunkMesh3D({
        ...chunkBatchCtx,
        chunkX: 200 + i,
        chunkZ: 0,
        priority: i,
        generation: 50,
      }),
    );
    const settled50Promise = Promise.allSettled(gen50ChunkPromises);

    const retain3D = new Set<string>(["200,0", "202,0", "205,0"]);
    const cancelled3D = daemon.store.tilePool.cancelOlderChunk3DGenerations(
      chunkBatchCtx.scopeKey,
      51,
      retain3D,
    );
    assert.equal(cancelled3D, 5, `Expected exactly 5 non-retained 3D chunk jobs cancelled, got ${cancelled3D}`);

    const [tile2DRes, settled50] = await Promise.all([tile2DPromise, settled50Promise]);
    assert.equal(
      decodeWorldMapTileBinary(tile2DRes.binary).tileSize,
      256,
      "2D tile job MUST NOT be interfered with by cancelOlderChunk3DGenerations",
    );
    for (let i = 0; i < settled50.length; i++) {
      const outcome = settled50[i]!;
      const retained = i === 0 || i === 2 || i === 5;
      if (retained) {
        assert.equal(
          outcome.status,
          "fulfilled",
          `Retained 3D chunk (200+${i},0) MUST survive cancelOlderChunk3DGenerations`,
        );
        const dec = decodeBinaryChunkMesh(outcome.value.binary);
        assert.equal(dec.header.chunkX, 200 + i);
      } else {
        assert.equal(
          outcome.status,
          "rejected",
          `Non-retained 3D chunk (200+${i},0) MUST be cancelled`,
        );
        assert.ok(outcome.reason instanceof TileRequestCancelledError);
        assert.equal(outcome.reason.code, "TILE_REQUEST_CANCELLED_STALE_GENERATION");
      }
    }

    // HTTP POST /world/chunks/stream retainChunks protects retained in-flight 3D chunks while cancelling non-retained ones!
    const gen60Promises = Array.from({ length: 6 }, (_, i) =>
      daemon.store.tilePool.getChunkMesh3D({
        ...chunkBatchCtx,
        chunkX: 250 + i,
        chunkZ: 0,
        priority: i,
        generation: 60,
      }),
    );
    const settled60Promise = Promise.allSettled(gen60Promises);
    const httpRetainRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/chunks/stream`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        dimensionId: "minecraft:overworld",
        mode: "textured",
        hideFluids: false,
        includeUncommitted: false,
        generation: 61,
        acceptGzip: true,
        retainChunks: [
          { cx: 250, cz: 0 },
          { cx: 253, cz: 0 },
        ],
        chunks: [{ cx: 0, cz: 0, priority: 0 }],
      }),
    });
    assert.equal(httpRetainRes.status, 200);
    const httpRetainFrames = parseChunkStreamFrames(new Uint8Array(await httpRetainRes.arrayBuffer()));
    assert.equal(httpRetainFrames.length, 1);
    const httpRetainMesh = decodeStreamedChunkFrameToRbm3(httpRetainFrames[0]!).mesh;
    assert.equal(httpRetainMesh.header.chunkX, 0);
    assert.equal(httpRetainMesh.header.sizeY, 171);

    const settled60 = await settled60Promise;
    assert.equal(settled60[0]!.status, "fulfilled", "HTTP retainChunks MUST protect running chunk (250,0)");
    assert.equal(settled60[3]!.status, "fulfilled", "HTTP retainChunks MUST protect queued chunk (253,0)");
    const cancelledNonRetained = [1, 2, 4, 5].filter((idx) => settled60[idx]!.status === "rejected");
    assert.ok(
      cancelledNonRetained.length >= 2,
      `Expected non-retained older-gen 3D chunks to be cancelled by gen=61, got ${cancelledNonRetained.length} rejected`,
    );
  } finally {
    await daemon.stop();
    assert.equal(daemon.store.tilePool.getStats().activeWorkers, 0, "Zero hanging workers after stop()");
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("Wave R2-C2 · Real read-only `City 3 compressed` 20-thread 25-chunk (5x5) & 81-chunk (9x9) full-height streaming 3D benchmark", async (t) => {
  const cityDir = locateCity3WorldDir();
  if (!cityDir) {
    t.skip("temp/存档或建筑/City 3 compressed fixture not present in this checkout");
    return;
  }

  const tmpHome = makeTempDir("rb-r2c2-city3-home-");
  const beforeFiles = fs.readdirSync(cityDir).sort();
  const daemon = new RenoblockDaemonServer({
    homeDir: tmpHome,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });

  try {
    await daemon.start();
    const baseUrl = daemon.baseUrl;
    const headers = { "Content-Type": "application/json", "X-Renoblock-Csrf": daemon.csrfToken };

    const openRes = await fetch(`${baseUrl}/api/projects/open-world`, {
      method: "POST",
      headers,
      body: JSON.stringify({ worldDir: cityDir }),
    });
    assert.equal(openRes.status, 201);
    const opened = (await openRes.json()) as {
      project: { record: { projectId: ProjectId } };
      overview: WorldMapOverviewSummary;
    };
    const projectId = opened.project.record.projectId;
    const dim = opened.overview.dimensionId;
    const focus = opened.overview.initialFocus;
    const centerCx = Math.floor(focus.x / 16);
    const centerCz = Math.floor(focus.z / 16);

    const buildChunkGrid = (radius: number) => {
      const list: Array<{ cx: number; cz: number; priority: number }> = [];
      for (let dz = -radius; dz <= radius; dz++) {
        for (let dx = -radius; dx <= radius; dx++) {
          list.push({
            cx: centerCx + dx,
            cz: centerCz + dz,
            priority: dx * dx + dz * dz,
          });
        }
      }
      list.sort((a, b) => a.priority - b.priority || a.cz - b.cz || a.cx - b.cx);
      return list;
    };

    const grid25 = buildChunkGrid(2); // 5x5 = 25 chunks
    const grid81 = buildChunkGrid(4); // 9x9 = 81 chunks
    assert.equal(grid25.length, 25);
    assert.equal(grid81.length, 81);

    const runGridBenchmark = async (
      chunks: readonly { cx: number; cz: number; priority: number }[],
      generation: number,
    ) => {
      const t0 = performance.now();
      const res = await fetch(`${baseUrl}/api/projects/${projectId}/world/chunks/stream`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          dimensionId: dim,
          mode: "textured",
          hideFluids: false,
          includeUncommitted: true,
          generation,
          acceptGzip: true,
          chunks,
        }),
      });
      assert.equal(res.status, 200);
      const wireBytes = new Uint8Array(await res.arrayBuffer());
      const wallMs = Math.round((performance.now() - t0) * 10) / 10;
      const frames = parseChunkStreamFrames(wireBytes);
      assert.equal(frames.length, chunks.length, `Expected ${chunks.length} frames, got ${frames.length}`);

      let rawTotalBytes = 0;
      let wirePayloadBytes = 0;
      let nonEmptyCount = 0;
      let minY = Number.POSITIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      let maxChunkSpanY = 0;
      let totalOpaqueQuads = 0;
      let totalTransparentQuads = 0;

      for (const f of frames) {
        wirePayloadBytes += f.payload.byteLength;
        const { raw, mesh } = decodeStreamedChunkFrameToRbm3(f);
        rawTotalBytes += raw.byteLength;
        if (!mesh.header.empty) {
          nonEmptyCount++;
          if (mesh.header.minY < minY) minY = mesh.header.minY;
          if (mesh.header.maxY > maxY) maxY = mesh.header.maxY;
          if (mesh.header.sizeY > maxChunkSpanY) maxChunkSpanY = mesh.header.sizeY;
          totalOpaqueQuads += mesh.opaque.quadCount;
          totalTransparentQuads += mesh.transparent.quadCount;
        }
      }

      return {
        wallMs,
        wireKb: Math.round((wireBytes.byteLength / 1024) * 10) / 10,
        wirePayloadKb: Math.round((wirePayloadBytes / 1024) * 10) / 10,
        rawKb: Math.round((rawTotalBytes / 1024) * 10) / 10,
        nonEmptyCount,
        minY,
        maxY,
        maxChunkSpanY,
        totalOpaqueQuads,
        totalTransparentQuads,
      };
    };

    // Fetch persistent static 3D atlas once upfront (just like WebUI)
    const tAtlas0 = performance.now();
    const atlasRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/atlas-3d?mode=textured`);
    assert.equal(atlasRes.status, 200);
    const atlasBytes = new Uint8Array(await atlasRes.arrayBuffer());
    const atlasMs = Math.round((performance.now() - tAtlas0) * 10) / 10;
    const atlasW = Number(atlasRes.headers.get("x-renoblock-atlas-width"));
    const atlasH = Number(atlasRes.headers.get("x-renoblock-atlas-height"));
    assertValidPngWithDimensions(atlasBytes, atlasW, atlasH);

    // 1. 25-chunk (5x5) cold stream + warm RAM hit
    const cold25 = await runGridBenchmark(grid25, 1);
    const warm25 = await runGridBenchmark(grid25, 2);
    assert.ok(cold25.nonEmptyCount >= 10, `Expected populated City 3 5x5 chunks, got ${cold25.nonEmptyCount}`);
    assert.ok(
      cold25.maxChunkSpanY > 60,
      `Expected tall City 3 full-height span > 60 blocks, got ${cold25.maxChunkSpanY} (${cold25.minY}..${cold25.maxY})`,
    );

    // 2. Clear RAM caches, re-warm static 3D atlas once, then measure full 81-chunk (9x9) cold + warm RAM hit
    daemon.store.tilePool.clearMemoryCaches();
    const atlasRes2 = await fetch(`${baseUrl}/api/projects/${projectId}/world/atlas-3d?mode=textured`);
    assert.equal(atlasRes2.status, 200);
    await atlasRes2.arrayBuffer();

    const cold81 = await runGridBenchmark(grid81, 3);
    const warm81 = await runGridBenchmark(grid81, 4);
    assert.ok(cold81.nonEmptyCount >= 25, `Expected populated City 3 9x9 chunks, got ${cold81.nonEmptyCount}`);
    assert.ok(
      cold81.maxChunkSpanY > 60,
      `Expected tall City 3 9x9 vertical span > 60 blocks, got ${cold81.maxChunkSpanY} (${cold81.minY}..${cold81.maxY})`,
    );

    const threadsCfg = daemon.store.tilePool.getThreadConfig();
    const poolStats = daemon.store.tilePool.getStats();

    // Strictly read-only verification on City 3 compressed directory
    const afterFiles = fs.readdirSync(cityDir).sort();
    assert.deepEqual(afterFiles, beforeFiles, "City 3 compressed directory MUST stay 100% read-only");

    const summaryLine =
      `[R2-C2 City 3 3D benchmark] center=(${centerCx},${centerCz}) | threads=${threadsCfg.effectiveThreads}/${threadsCfg.cpuThreads} | atlas=${atlasW}x${atlasH} (${Math.round(atlasBytes.byteLength / 1024)}KB, ${atlasMs}ms) | ` +
      `5x5(25): cold=${cold25.wallMs}ms warm=${warm25.wallMs}ms gzipWire=${cold25.wireKb}KB (raw=${cold25.rawKb}KB) Y=[${cold25.minY}..${cold25.maxY}] maxSpan=${cold25.maxChunkSpanY} quads=${cold25.totalOpaqueQuads}+${cold25.totalTransparentQuads} | ` +
      `9x9(81): cold=${cold81.wallMs}ms warm=${warm81.wallMs}ms gzipWire=${cold81.wireKb}KB (raw=${cold81.rawKb}KB) Y=[${cold81.minY}..${cold81.maxY}] maxSpan=${cold81.maxChunkSpanY} quads=${cold81.totalOpaqueQuads}+${cold81.totalTransparentQuads} | ` +
      `ramCache=${poolStats.chunk3DCacheEntries} chunks (${Math.round((poolStats.chunk3DCacheBytes / (1024 * 1024)) * 10) / 10} MiB)`;
    t.diagnostic(summaryLine);
    console.log(summaryLine);
  } finally {
    await daemon.stop();
    assert.equal(daemon.store.tilePool.getStats().activeWorkers, 0, "Zero hanging workers after stop()");
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
