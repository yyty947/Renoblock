import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  makeBlockState,
  PermissionCode,
  voxelIndex,
  VoxelPresence,
  type CanonicalVoxelIR,
  type DesensitizedBlockEntityMeta,
  type DesensitizedEntityMeta,
  type GroupedPatchArtifact,
  type PatchMaterializationImpact,
  type Size3,
  type TopologySkeletonJSON,
} from "@renoblock/contracts";
import {
  collectWallSignalColumnIndices,
  computeSiteIdentityDigest,
  computeTopologicalPermissionMask,
  materializeGroupedPatch,
  settleIndirectConnections,
  SiteIdentityMismatchError,
} from "@renoblock/core";
import { loadMc12111Snapshot, writeLitematic } from "@renoblock/io";
import { compareSchematicsReadOnly, ProjectStore, RenoblockDaemonServer } from "../index.js";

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
      regionName: "Wave2Test",
      originalPosition: origin,
      originalSignedSize: size,
      negativeShift: { x: 0, y: 0, z: 0 },
      metadata: {
        Name: "SECRET_META_TITLE_DO_NOT_LEAK",
        Description: "SECRET_META_DESC_DO_NOT_LEAK",
      },
    },
    sidecar: {
      blockEntities,
      entities,
      pendingBlockTicks: [],
      pendingFluidTicks: [],
    },
  };

  return { ir, set, blockEntities, entities };
}

function decodeRleFlat(rle: readonly number[], expectedLen: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < rle.length; i += 2) {
    const val = rle[i]!;
    const run = rle[i + 1]!;
    for (let k = 0; k < run; k++) out.push(val);
  }
  assert.equal(out.length, expectedLen, `Decoded RLE length ${out.length} != expected ${expectedLen}`);
  return out;
}

/** Deterministic pure-Node RGBA PNG encoder (zero external deps, zero Math.random()). */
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
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rawScanlines = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + width * 4);
    rawScanlines[rowOff] = 0; // filter None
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

test("Wave 2 (1): Desensitized workspace export strips sign/book/CustomName prose, preserves exact SiteIdentityDigest/palette/locks, and keeps MCP tool count < 10", async () => {
  const tmpHome = makeTempDir("rb-w2-export-");
  const daemon = new RenoblockDaemonServer({
    homeDir: tmpHome,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });
  try {
    const info = await daemon.start();
    const mcpUrl = `http://127.0.0.1:${info.port}/mcp?client=agy`;

    // Verify MCP tool count remains strictly < 10 (exact 9 tools!)
    const transport = new StreamableHTTPClientTransport(new URL(mcpUrl));
    const client = new Client({ name: "w2-tool-check", version: "0.0.1" });
    await client.connect(transport);
    const listed = await client.listTools();
    await client.close();
    assert.equal(listed.tools.length, 9, `MCP tool count MUST remain 9 (<10), got ${listed.tools.length}`);

    // Build schematic containing sign text, written book text, item CustomName, and entity CustomName
    const b = makeIrBuilder({ x: 7, y: 5, z: 7 }, { x: 100, y: 64, z: -50 });
    for (let x = 0; x < 7; x++) {
      for (let z = 0; z < 7; z++) b.set(x, 0, z, "minecraft:stone");
    }
    b.set(2, 1, 2, "minecraft:oak_sign", { rotation: "0", waterlogged: "false" });
    b.set(4, 1, 2, "minecraft:chest", { facing: "north", type: "single", waterlogged: "false" });
    b.set(3, 1, 4, "minecraft:redstone_wire", {
      east: "none",
      north: "none",
      south: "none",
      west: "none",
      power: "0",
    });

    b.blockEntities.push({
      pos: { x: 2, y: 1, z: 2 },
      meta: { id: "minecraft:oak_sign", pos: { x: 2, y: 1, z: 2 }, isNonEmpty: false, hasSignText: true },
      rawNbt: {
        id: "minecraft:sign",
        x: 2,
        y: 1,
        z: 2,
        front_text: { messages: ['"SECRET_SIGN_PASSWORD_12345"', '""', '""', '""'] },
      },
    });
    b.blockEntities.push({
      pos: { x: 4, y: 1, z: 2 },
      meta: {
        id: "minecraft:chest",
        pos: { x: 4, y: 1, z: 2 },
        isNonEmpty: true,
        filledSlots: 2,
        hasSignText: false,
        itemCategoryBuckets: { gear_combat: 1, misc: 1 },
      },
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
                title: { raw: "SECRET_BOOK_TITLE_777" },
                author: "SECRET_AUTHOR",
                pages: [{ raw: "SECRET_BOOK_PAGE_99999" }],
              },
            },
          },
          {
            Slot: 1,
            id: "minecraft:diamond_sword",
            count: 1,
            components: {
              "minecraft:custom_name": '"SECRET_SWORD_CUSTOM_NAME_XYZ"',
            },
          },
        ],
      },
    });
    b.entities.push({
      meta: {
        id: "minecraft:armor_stand",
        pos: { x: 5, y: 1, z: 5 },
        anchor: { kind: "double_pos", pos: { x: 5, y: 1, z: 5 } },
      },
      rawNbt: {
        id: "minecraft:armor_stand",
        Pos: [5.5, 1.0, 5.5],
        CustomName: '"SECRET_ENTITY_CUSTOM_NAME_ABC"',
      },
    });

    const litBytes = await writeLitematic(b.ir);
    const litPath = path.join(tmpHome, "sensitive_build.litematic");
    fs.writeFileSync(litPath, litBytes);

    const created = await daemon.store.createProject({
      schematicPath: litPath,
      actor: "webui",
      renderOverview: false,
    });
    const projectId = created.state.record.projectId;

    // Export desensitized workspace via MCP inspect_space(mode="export_workspace")
    const expRes = await callMcpTool(mcpUrl, "inspect_space", {
      projectId,
      mode: "export_workspace",
    });
    assert.equal(expRes.isError, false, expRes.rawText);

    const exportPath = String(expRes.json.workspaceExportPath);
    const binaryPath = String(expRes.json.workspaceBinaryPath);
    assert.ok(fs.existsSync(exportPath), "workspace.json must be written on disk");
    assert.ok(fs.existsSync(binaryPath), "voxels.bin must be written on disk");

    const workspaceRaw = fs.readFileSync(exportPath, "utf8");
    const forbiddenSecrets = [
      "SECRET_SIGN_PASSWORD_12345",
      "SECRET_BOOK_TITLE_777",
      "SECRET_BOOK_PAGE_99999",
      "SECRET_AUTHOR",
      "SECRET_SWORD_CUSTOM_NAME_XYZ",
      "SECRET_ENTITY_CUSTOM_NAME_ABC",
      "SECRET_META_TITLE_DO_NOT_LEAK",
      "SECRET_META_DESC_DO_NOT_LEAK",
      "rawNbt",
    ];
    for (const secret of forbiddenSecrets) {
      assert.equal(workspaceRaw.includes(secret), false, `workspace.json leaked sensitive text: ${secret}`);
      assert.equal(expRes.rawText.includes(secret), false, `MCP response leaked sensitive text: ${secret}`);
    }

    const ws = JSON.parse(workspaceRaw) as {
      schemaVersion: number;
      projectId: string;
      revision: number;
      versionContext: { dataVersion: number };
      siteIdentity: { compositeDigest: string; geometryHash: string; sidecarHash: string; sourceFileSha256: string };
      size: Size3;
      origin: { x: number; y: number; z: number };
      palette: Array<{ blockId: string; stateStr: string }>;
      voxelPresence: { length: number; rle: number[] };
      paletteIndices: { length: number; rle: number[] };
      permissionMask: { length: number; rle: number[] };
      binaryPayload: {
        presence: { offset: number; byteLength: number };
        paletteIndices: { offset: number; byteLength: number };
        permissionMask: { offset: number; byteLength: number };
      };
      blockEntitiesSummary: Array<{ id: string; isNonEmpty: boolean; hasSignText: boolean }>;
      entitiesSummary: Array<{ id: string; pos: { x: number; y: number; z: number } }>;
    };

    assert.equal(ws.schemaVersion, 1);
    assert.equal(ws.projectId, projectId);
    assert.equal(ws.versionContext.dataVersion, 4671);
    assert.deepEqual(ws.size, { x: 7, y: 5, z: 7 });
    assert.deepEqual(ws.origin, { x: 100, y: 64, z: -50 });

    // Verify exact SiteIdentityDigest matches base schematic sha256 + roundtripped IR
    const diskSha = crypto.createHash("sha256").update(litBytes).digest("hex");
    assert.equal(ws.siteIdentity.sourceFileSha256, diskSha);
    assert.equal(
      (expRes.json.siteIdentity as { compositeDigest: string }).compositeDigest,
      ws.siteIdentity.compositeDigest,
    );

    // Verify RLE & binary payload decode cleanly to exact redstone/sign/chest locks and block indices
    const vol = 7 * 5 * 7;
    const decPresence = decodeRleFlat(ws.voxelPresence.rle, vol);
    const decPalIdx = decodeRleFlat(ws.paletteIndices.rle, vol);
    const decPerm = decodeRleFlat(ws.permissionMask.rle, vol);

    const redstoneIdx = voxelIndex(3, 1, 4, ws.size);
    const chestIdx = voxelIndex(4, 1, 2, ws.size);
    const signIdx = voxelIndex(2, 1, 2, ws.size);
    const greenIdx = voxelIndex(0, 1, 0, ws.size);

    assert.equal(decPresence[redstoneIdx], VoxelPresence.BLOCK);
    assert.equal(ws.palette[decPalIdx[redstoneIdx]!]!.blockId, "minecraft:redstone_wire");
    assert.equal(decPerm[redstoneIdx], PermissionCode.RED);
    assert.equal(decPerm[chestIdx], PermissionCode.RED);
    assert.equal(decPerm[signIdx], PermissionCode.RED);
    assert.equal(decPerm[greenIdx], PermissionCode.GREEN);

    // Verify voxels.bin binary payload matches RLE 1:1
    const bin = fs.readFileSync(binaryPath);
    const binPresence = new Uint8Array(bin.buffer, bin.byteOffset + ws.binaryPayload.presence.offset, vol);
    const binPalDv = new DataView(
      bin.buffer,
      bin.byteOffset + ws.binaryPayload.paletteIndices.offset,
      ws.binaryPayload.paletteIndices.byteLength,
    );
    const binPerm = new Uint8Array(bin.buffer, bin.byteOffset + ws.binaryPayload.permissionMask.offset, vol);
    assert.equal(binPresence[redstoneIdx], VoxelPresence.BLOCK);
    assert.equal(binPalDv.getUint16(redstoneIdx * 2, true), decPalIdx[redstoneIdx]);
    assert.equal(binPerm[redstoneIdx], PermissionCode.RED);

    // Verify desensitized counts & summaries
    const counts = expRes.json.desensitizedCounts as {
      blockEntities: number;
      nonEmptyContainers: number;
      signsWithText: number;
      entities: number;
    };
    assert.equal(counts.blockEntities, 2);
    assert.equal(counts.nonEmptyContainers, 1);
    assert.equal(counts.signsWithText, 1);
    assert.equal(counts.entities, 1);
    assert.equal(ws.blockEntitiesSummary.some((x) => x.hasSignText === true), true);
    assert.equal(ws.blockEntitiesSummary.some((x) => x.isNonEmpty === true), true);
    assert.equal(ws.entitiesSummary.length, 1);
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Wave 2 (2): GroupedPatchArtifact ingest persists patchRelPath, rejects digest mismatch, replays without script worker, and enforces dependsOnGroupIds in trial_revert", async () => {
  const tmpHome = makeTempDir("rb-w2-patch-");
  const daemon = new RenoblockDaemonServer({
    homeDir: tmpHome,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });
  try {
    const info = await daemon.start();
    const mcpUrl = `http://127.0.0.1:${info.port}/mcp?client=agy`;

    const b = makeIrBuilder({ x: 8, y: 6, z: 8 });
    for (let x = 0; x < 8; x++) {
      for (let z = 0; z < 8; z++) b.set(x, 0, z, "minecraft:stone");
    }
    const litPath = path.join(tmpHome, "base.litematic");
    fs.writeFileSync(litPath, await writeLitematic(b.ir));

    const created = await daemon.store.createProject({
      schematicPath: litPath,
      actor: "webui",
      renderOverview: false,
    });
    const projectId = created.state.record.projectId;
    let rev = created.state.record.revision;

    // Export workspace to grab exact baseSiteIdentity
    const wsExp = await daemon.store.exportDesensitizedWorkspace(projectId);
    const baseSiteIdentity = wsExp.siteIdentity;

    // 1) Wrong baseSiteIdentity digest MUST fail cleanly (both core API & MCP script_apply)
    const badDigestPatch: GroupedPatchArtifact = {
      schemaVersion: 1,
      artifactId: "patch_bad_digest",
      projectId,
      expectedRevision: rev,
      producer: "external_patch",
      baseSiteIdentity: { ...baseSiteIdentity, compositeDigest: "0".repeat(64) },
      coordinateFrame: {
        origin: { x: 0, y: 0, z: 0 },
        signedSize: b.ir.size,
        negativeShift: { x: 0, y: 0, z: 0 },
      },
      palette: [makeBlockState("minecraft:stone_bricks")],
      groups: [
        {
          groupId: "grp/plinth",
          order: 0,
          description: "Bad digest test",
          ops: [{ pos: { x: 2, y: 1, z: 2 }, newPresence: VoxelPresence.BLOCK, newStateIdx: 0 }],
        },
      ],
    };
    assert.throws(
      () => materializeGroupedPatch(b.ir, badDigestPatch, undefined, { baseSiteIdentity }),
      SiteIdentityMismatchError,
    );
    const badDigestPath = path.join(tmpHome, "bad_digest.patch.json");
    fs.writeFileSync(badDigestPath, JSON.stringify(badDigestPatch, null, 2));
    const badDigestRes = await callMcpTool(mcpUrl, "script_apply", {
      projectId,
      expectedRevision: rev,
      patchPath: badDigestPath,
      skipRender: true,
    });
    assert.equal(badDigestRes.isError, false);
    assert.equal(badDigestRes.json.ok, false);
    assert.match(String(badDigestRes.json.workerError), /SITE_IDENTITY_MISMATCH/);

    // 2) Clean multi-group GroupedPatchArtifact with transitive dependsOnGroupIds
    const cleanPatch: GroupedPatchArtifact = {
      schemaVersion: 1,
      artifactId: "patch_clean_dep",
      projectId,
      expectedRevision: rev,
      producer: "external_patch",
      baseSiteIdentity,
      coordinateFrame: {
        origin: { x: 0, y: 0, z: 0 },
        signedSize: b.ir.size,
        negativeShift: { x: 0, y: 0, z: 0 },
      },
      palette: [
        makeBlockState("minecraft:stone_bricks"),
        makeBlockState("minecraft:spruce_planks"),
        makeBlockState("minecraft:oak_planks"),
      ],
      groups: [
        {
          groupId: "grp/plinth",
          order: 0,
          description: "Base plinth course",
          ops: [{ pos: { x: 2, y: 1, z: 2 }, newPresence: VoxelPresence.BLOCK, newStateIdx: 0 }],
        },
        {
          groupId: "grp/pillars",
          order: 1,
          description: "Pillar dependent on plinth",
          dependsOnGroupIds: ["grp/plinth"],
          ops: [{ pos: { x: 4, y: 1, z: 2 }, newPresence: VoxelPresence.BLOCK, newStateIdx: 1 }],
        },
        {
          groupId: "grp/trim",
          order: 2,
          description: "Trim transitively dependent on pillars",
          dependsOnGroupIds: ["grp/pillars"],
          ops: [{ pos: { x: 6, y: 1, z: 2 }, newPresence: VoxelPresence.BLOCK, newStateIdx: 2 }],
        },
      ],
    };
    const cleanPatchPath = path.join(tmpHome, "clean_multi.patch.json");
    fs.writeFileSync(cleanPatchPath, JSON.stringify(cleanPatch, null, 2));

    const applyRes = await callMcpTool(mcpUrl, "script_apply", {
      projectId,
      expectedRevision: rev,
      patchPath: cleanPatchPath,
      skipRender: true,
    });
    assert.equal(applyRes.isError, false, applyRes.rawText);
    assert.equal(applyRes.json.ok, true);
    const impact = applyRes.json.impact as PatchMaterializationImpact;
    assert.equal(impact.allRequestedPromisesMet, true);
    assert.equal(impact.appliedDirectCount, 3);
    assert.equal(impact.explicitNetChangedCount, 3);
    assert.equal((applyRes.json.auditSummary as { passed: boolean }).passed, true);

    const iterRec = applyRes.json.iteration as {
      iteration: number;
      patchRelPath?: string;
      scriptRelPath: string;
    };
    assert.ok(iterRec.patchRelPath, "IterationRecord MUST persist patchRelPath");
    assert.equal(iterRec.scriptRelPath, "", "Patch-only iteration has no raw .mjs script");
    const persistedPatchPath = path.join(tmpHome, "projects", projectId, iterRec.patchRelPath!);
    assert.ok(fs.existsSync(persistedPatchPath), "Persisted patch.json must exist on disk");
    rev = (applyRes.json.syncHeader as { currentRevision: number }).currentRevision;

    // 3) Cold-reload a fresh ProjectStore (NO script.mjs exists -> proves replay runs purely from patchRelPath!)
    const coldStore = new ProjectStore({ homeDir: tmpHome, disableBrowserRender: true });
    try {
      const listed = await coldStore.manageGroups({ projectId, action: "list" });
      assert.equal((listed.groups as unknown[]).length, 3);

      // Historical read-only preview via binary scene also replays purely from patchRelPath!
      const scene = await coldStore.getBinaryScene(projectId, { iter: iterRec.iteration });
      assert.ok(scene.bytes.byteLength > 0);

      // Trial-revert prerequisite grp/plinth -> MUST flag transitive dependents ["grp/pillars", "grp/trim"] & remainingPromisesMet=false
      const revPlinth = await coldStore.manageGroups({
        projectId,
        action: "trial_revert",
        groupId: "grp/plinth",
      });
      assert.deepEqual(revPlinth.affectedDependentGroupIds, ["grp/pillars", "grp/trim"]);
      assert.equal(revPlinth.remainingPromisesMet, false);

      // Trial-revert leaf grp/trim -> clean!
      const revTrim = await coldStore.manageGroups({
        projectId,
        action: "trial_revert",
        groupId: "grp/trim",
      });
      assert.deepEqual(revTrim.affectedDependentGroupIds, []);
      assert.equal(revTrim.remainingPromisesMet, true);

      // trial_revert_all MUST report allPassed === false and surface affectedDependentGroupIds
      const revAll = await coldStore.manageGroups({ projectId, action: "trial_revert_all" });
      assert.equal(revAll.allPassed, false);
      const rows = revAll.results as Array<{
        removedGroupId: string;
        affectedDependentGroupIds?: string[];
        remainingPromisesMet: boolean;
      }>;
      const plinthRow = rows.find((r) => r.removedGroupId === "grp/plinth");
      assert.ok(plinthRow);
      assert.deepEqual(plinthRow.affectedDependentGroupIds, ["grp/pillars", "grp/trim"]);
      assert.equal(plinthRow.remainingPromisesMet, false);
    } finally {
      await coldStore.close();
    }

    // 4) Normal script_apply(scriptSource) ALSO persists patchRelPath!
    const scriptRes = await daemon.store.applyScript({
      projectId,
      expectedRevision: rev,
      actor: "mcp:agy",
      skipRender: true,
      scriptSource: `export function renovate(ctx) {
  ctx.inGroup("scr/accent", () => {
    ctx.set(1, 1, 1, "minecraft:stone_bricks");
  });
}`,
    });
    assert.equal(scriptRes.ok, true);
    assert.ok(scriptRes.iteration?.patchRelPath, "Normal script_apply MUST also persist patchRelPath");
    assert.ok(
      fs.existsSync(path.join(tmpHome, "projects", projectId, scriptRes.iteration!.patchRelPath!)),
      "Normal script_apply patch.json must exist on disk",
    );
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Wave 2 (3): Zero-Silent-Alteration-PASS rejects locked RED target, fabricated block ID, policy breach, and full .litematic candidate altering locked block", async () => {
  const tmpHome = makeTempDir("rb-w2-nosilent-");
  const daemon = new RenoblockDaemonServer({
    homeDir: tmpHome,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });
  try {
    const info = await daemon.start();
    const mcpUrl = `http://127.0.0.1:${info.port}/mcp?client=agy`;

    const baseBuilder = makeIrBuilder({ x: 8, y: 5, z: 8 });
    for (let x = 0; x < 8; x++) {
      for (let z = 0; z < 8; z++) baseBuilder.set(x, 0, z, "minecraft:stone");
    }
    // Locked RED redstone wire at (2, 1, 2) + editable GREEN stone at (5, 1, 5)
    baseBuilder.set(2, 1, 2, "minecraft:redstone_wire", {
      east: "none",
      north: "none",
      south: "none",
      west: "none",
      power: "0",
    });
    baseBuilder.set(5, 1, 5, "minecraft:stone");

    const baseBytes = await writeLitematic(baseBuilder.ir);
    const basePath = path.join(tmpHome, "base_redstone.litematic");
    fs.writeFileSync(basePath, baseBytes);

    const created = await daemon.store.createProject({
      schematicPath: basePath,
      actor: "webui",
      renderOverview: false,
    });
    const projectId = created.state.record.projectId;
    const rev = created.state.record.revision;
    const baseSiteIdentity = (await daemon.store.exportDesensitizedWorkspace(projectId)).siteIdentity;

    // (a1) Patch targeting RED redstone_wire -> blockedByLockCount >= 1, allRequestedPromisesMet === false, ok === false, auditSummary.passed === false
    const redAttackPatch: GroupedPatchArtifact = {
      schemaVersion: 1,
      artifactId: "patch_red_attack",
      projectId,
      expectedRevision: rev,
      producer: "external_patch",
      baseSiteIdentity,
      coordinateFrame: {
        origin: { x: 0, y: 0, z: 0 },
        signedSize: baseBuilder.ir.size,
        negativeShift: { x: 0, y: 0, z: 0 },
      },
      palette: [makeBlockState("minecraft:stone_bricks")],
      groups: [
        {
          groupId: "attack/red",
          order: 0,
          description: "Attempts to overwrite RED redstone wire",
          ops: [
            { pos: { x: 5, y: 1, z: 5 }, newPresence: VoxelPresence.BLOCK, newStateIdx: 0 },
            { pos: { x: 2, y: 1, z: 2 }, newPresence: VoxelPresence.BLOCK, newStateIdx: 0 },
          ],
        },
      ],
    };
    const redPatchPath = path.join(tmpHome, "red_attack.patch.json");
    fs.writeFileSync(redPatchPath, JSON.stringify(redAttackPatch));
    const redRes = await callMcpTool(mcpUrl, "script_apply", {
      projectId,
      expectedRevision: rev,
      patchPath: redPatchPath,
      skipRender: true,
    });
    assert.equal(redRes.isError, false);
    assert.equal(redRes.json.ok, false, "Patch targeting RED block MUST return ok=false");
    assert.equal((redRes.json.auditSummary as { passed: boolean }).passed, false, "auditSummary.passed MUST be false");
    const redImpact = redRes.json.impact as PatchMaterializationImpact;
    assert.equal(redImpact.allRequestedPromisesMet, false);
    assert.equal(redImpact.blockedByLockCount, 1);

    // (a2) Patch with fabricated block ID -> invalidBlockStateCount >= 1, allRequestedPromisesMet === false, ok === false, auditSummary.passed === false
    const fakeIdPatch: GroupedPatchArtifact = {
      schemaVersion: 1,
      artifactId: "patch_fake_block",
      projectId,
      expectedRevision: rev,
      producer: "external_patch",
      baseSiteIdentity,
      coordinateFrame: {
        origin: { x: 0, y: 0, z: 0 },
        signedSize: baseBuilder.ir.size,
        negativeShift: { x: 0, y: 0, z: 0 },
      },
      palette: [makeBlockState("minecraft:mythril_hyper_cube")],
      groups: [
        {
          groupId: "attack/fake",
          order: 0,
          description: "Fabricated block ID",
          ops: [{ pos: { x: 5, y: 1, z: 5 }, newPresence: VoxelPresence.BLOCK, newStateIdx: 0 }],
        },
      ],
    };
    const fakePatchPath = path.join(tmpHome, "fake_block.patch.json");
    fs.writeFileSync(fakePatchPath, JSON.stringify(fakeIdPatch));
    const fakeRes = await callMcpTool(mcpUrl, "script_apply", {
      projectId,
      expectedRevision: rev,
      patchPath: fakePatchPath,
      skipRender: true,
    });
    assert.equal(fakeRes.isError, false);
    assert.equal(fakeRes.json.ok, false, "Fabricated block ID patch MUST return ok=false");
    assert.equal((fakeRes.json.auditSummary as { passed: boolean }).passed, false);
    const fakeImpact = fakeRes.json.impact as PatchMaterializationImpact;
    assert.equal(fakeImpact.allRequestedPromisesMet, false);
    assert.equal(fakeImpact.invalidBlockStateCount, 1);

    // (a3) Patch violating air_only policy -> blockedByPolicyCount >= 1, ok === false, passed === false
    const policyPatch: GroupedPatchArtifact = {
      schemaVersion: 1,
      artifactId: "patch_policy_fail",
      projectId,
      expectedRevision: rev,
      producer: "external_patch",
      baseSiteIdentity,
      coordinateFrame: {
        origin: { x: 0, y: 0, z: 0 },
        signedSize: baseBuilder.ir.size,
        negativeShift: { x: 0, y: 0, z: 0 },
      },
      palette: [makeBlockState("minecraft:stone_bricks")],
      groups: [
        {
          groupId: "attack/policy",
          order: 0,
          description: "air_only on solid stone",
          ops: [
            {
              pos: { x: 5, y: 1, z: 5 },
              newPresence: VoxelPresence.BLOCK,
              newStateIdx: 0,
              writePolicy: "air_only",
            },
          ],
        },
      ],
    };
    const policyPatchPath = path.join(tmpHome, "policy_fail.patch.json");
    fs.writeFileSync(policyPatchPath, JSON.stringify(policyPatch));
    const policyRes = await callMcpTool(mcpUrl, "script_apply", {
      projectId,
      expectedRevision: rev,
      patchPath: policyPatchPath,
      skipRender: true,
    });
    assert.equal(policyRes.json.ok, false);
    assert.equal((policyRes.json.auditSummary as { passed: boolean }).passed, false);
    assert.equal((policyRes.json.impact as PatchMaterializationImpact).blockedByPolicyCount, 1);
    assert.equal((policyRes.json.impact as PatchMaterializationImpact).allRequestedPromisesMet, false);

    // (b) Read-only full .litematic candidate altering locked RED redstone_wire at (2,1,2) -> MUST FAIL (never silent PASS!)
    const badCand = makeIrBuilder({ x: 8, y: 5, z: 8 });
    for (let x = 0; x < 8; x++) {
      for (let z = 0; z < 8; z++) badCand.set(x, 0, z, "minecraft:stone");
    }
    badCand.set(2, 1, 2, "minecraft:oak_planks"); // illegally replaced RED redstone_wire!
    badCand.set(5, 1, 5, "minecraft:stone_bricks"); // legal GREEN change
    const badCandBytes = await writeLitematic(badCand.ir);
    const badCandPath = path.join(tmpHome, "bad_candidate.litematic");
    fs.writeFileSync(badCandPath, badCandBytes);

    // Zero-AI pure deterministic compareSchematicsReadOnly
    const cmpBad = await compareSchematicsReadOnly(basePath, badCandPath);
    assert.equal(cmpBad.passed, false, "compareSchematicsReadOnly MUST return passed=false on locked edit");
    assert.equal(cmpBad.impact.allRequestedPromisesMet, false);
    assert.equal(cmpBad.impact.blockedByLockCount, 1);
    assert.equal(cmpBad.audit.offline_checks.passed, false);
    // Original schematics strictly untouched byte-for-byte
    assert.deepEqual(new Uint8Array(fs.readFileSync(basePath)), baseBytes);
    assert.deepEqual(new Uint8Array(fs.readFileSync(badCandPath)), badCandBytes);

    // Read-only store.inspectCandidateLitematic
    const inspBad = await daemon.store.inspectCandidateLitematic(projectId, badCandPath);
    assert.equal(inspBad.passed, false);
    assert.equal(inspBad.impact.blockedByLockCount, 1);
    assert.equal(daemon.store.getPersistedProject(projectId).record.revision, rev, "inspectCandidateLitematic is strictly read-only");

    // MCP script_apply({ candidateLitematicPath }) MUST reject with ok=false and auditSummary.passed=false
    const mcpCandBad = await callMcpTool(mcpUrl, "script_apply", {
      projectId,
      expectedRevision: rev,
      candidateLitematicPath: badCandPath,
      skipRender: true,
    });
    assert.equal(mcpCandBad.isError, false);
    assert.equal(mcpCandBad.json.ok, false);
    assert.equal((mcpCandBad.json.auditSummary as { passed: boolean }).passed, false);
    assert.equal((mcpCandBad.json.impact as PatchMaterializationImpact).allRequestedPromisesMet, false);
    assert.equal((mcpCandBad.json.impact as PatchMaterializationImpact).blockedByLockCount, 1);

    // Positive control: clean full .litematic candidate modifying ONLY GREEN stone at (5,1,5) passes cleanly!
    const cleanCand = makeIrBuilder({ x: 8, y: 5, z: 8 });
    for (let x = 0; x < 8; x++) {
      for (let z = 0; z < 8; z++) cleanCand.set(x, 0, z, "minecraft:stone");
    }
    cleanCand.set(2, 1, 2, "minecraft:redstone_wire", {
      east: "none",
      north: "none",
      south: "none",
      west: "none",
      power: "0",
    });
    cleanCand.set(5, 1, 5, "minecraft:stone_bricks");
    const cleanCandPath = path.join(tmpHome, "clean_candidate.litematic");
    fs.writeFileSync(cleanCandPath, await writeLitematic(cleanCand.ir));

    const cmpClean = await compareSchematicsReadOnly(basePath, cleanCandPath);
    assert.equal(cmpClean.passed, true);
    assert.equal(cmpClean.impact.allRequestedPromisesMet, true);
    assert.equal(cmpClean.impact.explicitNetChangedCount, 1);

    const mcpCandClean = await callMcpTool(mcpUrl, "script_apply", {
      projectId,
      expectedRevision: rev,
      candidateLitematicPath: cleanCandPath,
      skipRender: true,
    });
    assert.equal(mcpCandClean.isError, false);
    assert.equal(mcpCandClean.json.ok, true);
    assert.equal((mcpCandClean.json.auditSummary as { passed: boolean }).passed, true);
    assert.equal((mcpCandClean.json.impact as PatchMaterializationImpact).allRequestedPromisesMet, true);

    // (c) Negative originalSignedSize alignment regression:
    // Base saved with negative signedSize (-5, 5, -5) at Position (10, 64, 10) -> minCorner (6, 64, 6),
    // compared against writeLitematic-exported candidate (positive Size (5, 5, 5) at Position (6, 64, 6)):
    // MUST align 1:1 (candShift = 0,0,0 -> exact 1 changed voxel, zero 4-block shift!).
    const negBase = makeIrBuilder({ x: 5, y: 5, z: 5 }, { x: 10, y: 64, z: 10 });
    const negBaseIr: CanonicalVoxelIR = {
      ...negBase.ir,
      originalFrame: {
        ...negBase.ir.originalFrame,
        originalPosition: { x: 10, y: 64, z: 10 },
        originalSignedSize: { x: -5, y: 5, z: -5 },
      },
    };
    for (let x = 0; x < 5; x++) {
      for (let z = 0; z < 5; z++) negBase.set(x, 0, z, "minecraft:stone");
    }
    negBase.set(2, 1, 2, "minecraft:cobblestone");
    const negBasePath = path.join(tmpHome, "neg_signed_base.litematic");
    fs.writeFileSync(negBasePath, await writeLitematic(negBaseIr, { preserveOriginalSignedFrame: true }));

    // Export candidate using default writeLitematic (emits positive Size (5,5,5) at minCorner (6,64,6))
    const negCand = makeIrBuilder({ x: 5, y: 5, z: 5 }, { x: 10, y: 64, z: 10 });
    const negCandIr: CanonicalVoxelIR = {
      ...negCand.ir,
      originalFrame: {
        ...negCand.ir.originalFrame,
        originalPosition: { x: 10, y: 64, z: 10 },
        originalSignedSize: { x: -5, y: 5, z: -5 },
      },
    };
    for (let x = 0; x < 5; x++) {
      for (let z = 0; z < 5; z++) negCand.set(x, 0, z, "minecraft:stone");
    }
    negCand.set(2, 1, 2, "minecraft:stone_bricks"); // single GREEN voxel changed!
    const negCandPath = path.join(tmpHome, "neg_signed_cand.litematic");
    fs.writeFileSync(negCandPath, await writeLitematic(negCandIr));

    const negCmp = await compareSchematicsReadOnly(negBasePath, negCandPath);
    assert.equal(negCmp.passed, true, "Negative signedSize base vs writeLitematic positive-size candidate MUST align 1:1");
    assert.equal(negCmp.impact.requestedOpCount, 1, `Expected exact 1 diff op (no misalignment), got ${negCmp.impact.requestedOpCount}`);
    assert.equal(negCmp.impact.explicitNetChangedCount, 1);
    assert.deepEqual(negCmp.patchArtifact.groups[0]!.ops[0]!.pos, { x: 2, y: 1, z: 2 });

    // Also verify via project create + inspectCandidateLitematic + MCP script_apply(candidateLitematicPath)
    const negProj = await daemon.store.createProject({
      schematicPath: negBasePath,
      actor: "webui",
      renderOverview: false,
    });
    const negInsp = await daemon.store.inspectCandidateLitematic(negProj.state.record.projectId, negCandPath);
    assert.equal(negInsp.passed, true);
    assert.equal(negInsp.impact.requestedOpCount, 1);
    const negApply = await callMcpTool(mcpUrl, "script_apply", {
      projectId: negProj.state.record.projectId,
      expectedRevision: negProj.state.record.revision,
      candidateLitematicPath: negCandPath,
      skipRender: true,
    });
    assert.equal(negApply.isError, false);
    assert.equal(negApply.json.ok, true);
    assert.equal((negApply.json.impact as PatchMaterializationImpact).explicitNetChangedCount, 1);
  } finally {
    await daemon.stop();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("Wave 2 (4): Indirect connection-family settlement cascades GREEN 10-block wall column cleanly, pauses locked W4 wall-signal column, boundary-truncated column & locked neighbor", () => {
  const mc = loadMc12111Snapshot();

  // (a) GREEN 10-block decorative vertical wall column (y=0..9) + fence, pane & stair indirect settlement
  {
    const size: Size3 = { x: 12, y: 12, z: 8 };
    const base = makeIrBuilder(size);
    const direct = makeIrBuilder(size);

    for (let y = 0; y < 10; y++) {
      const sideH = y === 9 ? "low" : "tall";
      const wallProps = {
        east: sideH,
        west: sideH,
        north: "none",
        south: "none",
        up: "false",
        waterlogged: "false",
      };
      base.set(3, y, 3, "minecraft:stone_brick_wall", wallProps);
      base.set(2, y, 3, "minecraft:stone");
      base.set(4, y, 3, "minecraft:stone");
      direct.set(3, y, 3, "minecraft:stone_brick_wall", wallProps);
      direct.set(2, y, 3, "minecraft:stone");
      direct.set(4, y, 3, "minecraft:stone");
    }
    // Also place a GREEN oak_fence at (8, 1, 3), a glass_pane at (8, 1, 5), and a stair at (8, 2, 3)
    base.set(8, 1, 3, "minecraft:oak_fence", { north: "false", south: "false", east: "false", west: "false", waterlogged: "false" });
    direct.set(8, 1, 3, "minecraft:oak_fence", { north: "false", south: "false", east: "false", west: "false", waterlogged: "false" });
    base.set(8, 1, 5, "minecraft:glass_pane", { north: "false", south: "false", east: "false", west: "false", waterlogged: "false" });
    direct.set(8, 1, 5, "minecraft:glass_pane", { north: "false", south: "false", east: "false", west: "false", waterlogged: "false" });
    base.set(8, 2, 3, "minecraft:oak_stairs", { facing: "north", half: "bottom", shape: "straight", waterlogged: "false" });
    direct.set(8, 2, 3, "minecraft:oak_stairs", { facing: "north", half: "bottom", shape: "straight", waterlogged: "false" });

    // Explicit edits: cap the 10-block wall column at (3, 10, 3) + place stone next to fence/pane + perpendicular stair
    direct.set(3, 10, 3, "minecraft:stone");
    direct.set(9, 1, 3, "minecraft:stone");
    direct.set(9, 1, 5, "minecraft:stone");
    direct.set(8, 2, 2, "minecraft:oak_stairs", { facing: "east", half: "bottom", shape: "straight", waterlogged: "false" });

    const lockRes = computeTopologicalPermissionMask(base.ir, mc);
    const explicit = new Set<number>([
      voxelIndex(3, 10, 3, size),
      voxelIndex(9, 1, 3, size),
      voxelIndex(9, 1, 5, size),
      voxelIndex(8, 2, 2, size),
    ]);

    const res = settleIndirectConnections({
      baseIr: base.ir,
      directIr: direct.ir,
      explicitChangedIndices: explicit,
      permissionMask: lockRes.permissionMask,
      lockReasons: lockRes.lockReasons,
      observerWatchedIndices: lockRes.observerWatchedIndices,
      wallSignalColumnIndices: collectWallSignalColumnIndices(lockRes),
      boundaryTruncated: false,
      snapshot: mc,
    });

    assert.equal(res.explicitNetChangedCount, 4);
    assert.equal(res.pausedRiskBranches.length, 0, `Expected 0 pausedRiskBranches on GREEN decorative column, got ${JSON.stringify(res.pausedRiskBranches)}`);
    // 10 wall blocks + 1 fence + 1 pane + 1 stair = 13 derived indirect mutations!
    assert.equal(res.indirectNetChangedCount, 13);
    assert.equal(res.derivedIndirectCount, 13);

    // Every single block in the 10-block decorative column (y=0..9) flipped up="true"!
    for (let y = 0; y < 10; y++) {
      const idx = voxelIndex(3, y, 3, size);
      const spec = res.ir.palette[res.ir.paletteIndices[idx]!]!;
      assert.equal(spec.properties.up, "true", `Decorative wall at y=${y} should cascade up="true"`);
      assert.equal(res.derivedIndices.has(idx), true);
    }
    // Fence, pane & stair settled too
    assert.equal(res.ir.palette[res.ir.paletteIndices[voxelIndex(8, 1, 3, size)]!]!.properties.east, "true");
    assert.equal(res.ir.palette[res.ir.paletteIndices[voxelIndex(8, 1, 5, size)]!]!.properties.east, "true");
    assert.equal(res.ir.palette[res.ir.paletteIndices[voxelIndex(8, 2, 3, size)]!]!.properties.shape, "outer_right");

    // (c) Same GREEN 10-block wall touching y=0 with boundaryTruncated=true MUST pause with boundary_truncated!
    const truncRes = settleIndirectConnections({
      baseIr: base.ir,
      directIr: direct.ir,
      explicitChangedIndices: new Set<number>([voxelIndex(3, 10, 3, size)]),
      permissionMask: lockRes.permissionMask,
      boundaryTruncated: true,
      snapshot: mc,
    });
    assert.equal(truncRes.pausedRiskBranches.length, 1);
    assert.equal(truncRes.pausedRiskBranches[0]!.kind, "boundary_truncated");
    assert.equal(truncRes.indirectNetChangedCount, 0, "Boundary-truncated wall column MUST remain untouched");
    for (let y = 0; y < 10; y++) {
      assert.equal(truncRes.ir.palette[truncRes.ir.paletteIndices[voxelIndex(3, y, 3, size)]!]!.properties.up, "false");
    }

    // Also verify end-to-end materializeGroupedPatch with boundaryTruncated=true fails allRequestedPromisesMet!
    const baseDigest = computeSiteIdentityDigest(base.ir, "b".repeat(64));
    const capPatch: GroupedPatchArtifact = {
      schemaVersion: 1,
      artifactId: "patch_cap_wall",
      projectId: "proj_12345678",
      expectedRevision: 1,
      producer: "external_patch",
      baseSiteIdentity: baseDigest,
      coordinateFrame: {
        origin: { x: 0, y: 0, z: 0 },
        signedSize: size,
        negativeShift: { x: 0, y: 0, z: 0 },
      },
      palette: [makeBlockState("minecraft:stone")],
      groups: [
        {
          groupId: "cap/wall",
          order: 0,
          description: "Cap top of decorative wall",
          ops: [{ pos: { x: 3, y: 10, z: 3 }, newPresence: VoxelPresence.BLOCK, newStateIdx: 0 }],
        },
      ],
    };
    const matClean = materializeGroupedPatch(base.ir, capPatch, lockRes, {
      baseSiteIdentity: baseDigest,
      boundaryTruncated: false,
      snapshot: mc,
    });
    assert.equal(matClean.impact.allRequestedPromisesMet, true);
    assert.equal(matClean.impact.explicitNetChangedCount, 1);
    assert.equal(matClean.impact.indirectNetChangedCount, 10);
    assert.equal(matClean.impact.pausedRiskBranches.length, 0);

    const matTrunc = materializeGroupedPatch(base.ir, capPatch, lockRes, {
      baseSiteIdentity: baseDigest,
      boundaryTruncated: true,
      snapshot: mc,
    });
    assert.equal(matTrunc.impact.allRequestedPromisesMet, false, "Paused boundary_truncated branch MUST set allRequestedPromisesMet=false");
    assert.equal(matTrunc.impact.pausedRiskBranches.length, 1);
    assert.equal(matTrunc.impact.pausedRiskBranches[0]!.kind, "boundary_truncated");
    assert.equal(matTrunc.impact.indirectNetChangedCount, 0);
  }

  // (b) Locked W4-style 8-block vertical wall-signal column pauses with IndirectRiskBranch ("signal_chain_suspect") and stays untouched!
  {
    const size: Size3 = { x: 10, y: 12, z: 10 };
    const base = makeIrBuilder(size);
    const direct = makeIrBuilder(size);

    for (let y = 1; y <= 8; y++) {
      const sideH = y === 8 ? "low" : "tall";
      const wallProps = {
        east: sideH,
        west: sideH,
        north: "none",
        south: "none",
        up: "false",
        waterlogged: "false",
      };
      base.set(4, y, 4, "minecraft:stone_brick_wall", wallProps);
      base.set(3, y, 4, "minecraft:stone");
      base.set(5, y, 4, "minecraft:stone");
      direct.set(4, y, 4, "minecraft:stone_brick_wall", wallProps);
      direct.set(3, y, 4, "minecraft:stone");
      direct.set(5, y, 4, "minecraft:stone");
    }
    // W4 trigger: iron_trapdoor on top at (4, 9, 4) + observer at bottom (4, 0, 4)
    base.set(4, 9, 4, "minecraft:iron_trapdoor", {
      facing: "north",
      half: "bottom",
      open: "false",
      powered: "false",
      waterlogged: "false",
    });
    direct.set(4, 9, 4, "minecraft:iron_trapdoor", {
      facing: "north",
      half: "bottom",
      open: "false",
      powered: "false",
      waterlogged: "false",
    });
    base.set(4, 0, 4, "minecraft:observer", { facing: "up", powered: "false" });
    direct.set(4, 0, 4, "minecraft:observer", { facing: "up", powered: "false" });

    // Explicit edit places stone adjacent on south side of top wall (4, 8, 5) — would flip south="low" & up="true"!
    direct.set(4, 8, 5, "minecraft:stone");

    const lockRes = computeTopologicalPermissionMask(base.ir, mc);
    const wallSignalIndices = collectWallSignalColumnIndices(lockRes, base.ir);
    assert.equal(wallSignalIndices.size, 8, "All 8 blocks of W4 column (including observer-watched bottom) must be collected");

    const settled = settleIndirectConnections({
      baseIr: base.ir,
      directIr: direct.ir,
      explicitChangedIndices: new Set<number>([voxelIndex(4, 8, 5, size)]),
      permissionMask: lockRes.permissionMask,
      lockReasons: lockRes.lockReasons,
      observerWatchedIndices: lockRes.observerWatchedIndices,
      wallSignalColumnIndices: wallSignalIndices,
      groupIdsByIndex: new Map([[voxelIndex(4, 8, 5, size), ["ext/side_trim"]]]),
      snapshot: mc,
    });

    assert.equal(settled.indirectNetChangedCount, 0, "Locked W4 column MUST NOT be mutated");
    assert.equal(settled.derivedIndirectCount, 0);
    assert.equal(settled.pausedRiskBranches.length, 1);
    const br = settled.pausedRiskBranches[0]!;
    assert.equal(br.kind, "signal_chain_suspect");
    assert.deepEqual(br.triggerPos, { x: 4, y: 8, z: 5 });
    assert.deepEqual(br.affectedPos, { x: 4, y: 8, z: 4 });
    assert.deepEqual(br.groupIds, ["ext/side_trim"]);

    // Verify EVERY single block in the W4 column (y=1..8) is 100% untouched!
    for (let y = 1; y <= 8; y++) {
      const idx = voxelIndex(4, y, 4, size);
      const spec = settled.ir.palette[settled.ir.paletteIndices[idx]!]!;
      assert.equal(spec.properties.south, "none", `W4 wall at y=${y} must remain south="none"`);
      assert.equal(spec.properties.up, "false", `W4 wall at y=${y} must remain up="false"`);
    }

    // (d) Also verify non-signal locked_neighbor on a user-locked RED fence
    const fenceBase = makeIrBuilder({ x: 6, y: 4, z: 6 });
    const fenceDirect = makeIrBuilder({ x: 6, y: 4, z: 6 });
    fenceBase.set(2, 1, 2, "minecraft:oak_fence", {
      north: "false",
      south: "false",
      east: "false",
      west: "false",
      waterlogged: "false",
    });
    fenceDirect.set(2, 1, 2, "minecraft:oak_fence", {
      north: "false",
      south: "false",
      east: "false",
      west: "false",
      waterlogged: "false",
    });
    fenceDirect.set(3, 1, 2, "minecraft:stone");
    const customMask = new Uint8Array(6 * 4 * 6);
    customMask[voxelIndex(2, 1, 2, { x: 6, y: 4, z: 6 })] = PermissionCode.RED;
    const fenceRes = settleIndirectConnections({
      baseIr: fenceBase.ir,
      directIr: fenceDirect.ir,
      explicitChangedIndices: new Set<number>([voxelIndex(3, 1, 2, { x: 6, y: 4, z: 6 })]),
      permissionMask: customMask,
      lockReasons: new Map([[voxelIndex(2, 1, 2, { x: 6, y: 4, z: 6 }), "user_zone_locked:z1"]]),
      snapshot: mc,
    });
    assert.equal(fenceRes.pausedRiskBranches.length, 1);
    assert.equal(fenceRes.pausedRiskBranches[0]!.kind, "locked_neighbor");
    assert.equal(
      fenceRes.ir.palette[fenceRes.ir.paletteIndices[voxelIndex(2, 1, 2, { x: 6, y: 4, z: 6 })]!]!.properties.east,
      "false",
    );
  }
});

test("Wave 2 (5): Custom resource pack OKLab wiring switches styleDna.albedoOklab.source to 'resource_pack' with real pack colors", async () => {
  const tmpHome = makeTempDir("rb-w2-packoklab-");
  const store = new ProjectStore({ homeDir: tmpHome, disableBrowserRender: true });
  try {
    // Build a simple oak_planks + stone_bricks house shell (man-made blocks so StyleDna samples them!)
    const b = makeIrBuilder({ x: 8, y: 6, z: 8 });
    for (let x = 1; x <= 6; x++) {
      for (let z = 1; z <= 6; z++) {
        b.set(x, 0, z, "minecraft:stone_bricks");
        if (x === 1 || x === 6 || z === 1 || z === 6) {
          for (let y = 1; y <= 4; y++) {
            b.set(x, y, z, "minecraft:oak_planks");
          }
        }
      }
    }
    const litPath = path.join(tmpHome, "cottage.litematic");
    fs.writeFileSync(litPath, await writeLitematic(b.ir));

    // 1) Without custom pack -> styleDna.albedoOklab.source MUST be "vanilla_approx"
    const created = await store.createProject({
      schematicPath: litPath,
      actor: "webui",
      renderOverview: false,
    });
    const projectId = created.state.record.projectId;
    const skelVanilla = JSON.parse(
      fs.readFileSync(created.analysisPaths.skeletonJsonPath, "utf8"),
    ) as TopologySkeletonJSON;
    assert.equal(skelVanilla.styleDna?.albedoOklab.source, "vanilla_approx");

    // 2) Create a synthetic custom resource pack overriding oak_planks & stone_bricks with vivid cyan/bright textures
    const packDir = path.join(tmpHome, "synth_neon_pack");
    const texDir = path.join(packDir, "assets", "minecraft", "textures", "block");
    fs.mkdirSync(texDir, { recursive: true });
    fs.writeFileSync(
      path.join(packDir, "pack.mcmeta"),
      JSON.stringify({ pack: { pack_format: 75, description: "Synthetic Test Pack" } }),
    );
    // Vivid bright cyan (high lightness + high chroma vs brown oak_planks / gray stone_bricks)
    const brightCyanPng = encodeSolidRgbaPng(16, 16, 40, 235, 245, 255);
    fs.writeFileSync(path.join(texDir, "oak_planks.png"), brightCyanPng);
    fs.writeFileSync(path.join(texDir, "stone_bricks.png"), brightCyanPng);

    await store.configureProject({
      projectId,
      expectedRevision: created.state.record.revision,
      actor: "webui",
      patch: { customPackPaths: [packDir] },
    });

    const skelPack = JSON.parse(
      fs.readFileSync(created.analysisPaths.skeletonJsonPath, "utf8"),
    ) as TopologySkeletonJSON;
    assert.equal(
      skelPack.styleDna?.albedoOklab.source,
      "resource_pack",
      "Custom pack MUST switch styleDna.albedoOklab.source to 'resource_pack'",
    );
    assert.ok(
      (skelPack.styleDna?.albedoOklab.medianL ?? 0) >= 0.80,
      `Expected bright pack medianL >= 0.80, got ${skelPack.styleDna?.albedoOklab.medianL}`,
    );
    assert.ok(
      (skelPack.styleDna?.albedoOklab.medianChroma ?? 0) >= 0.10,
      `Expected vivid cyan pack medianChroma >= 0.10, got ${skelPack.styleDna?.albedoOklab.medianChroma}`,
    );
    assert.equal(skelPack.styleDna?.albedoOklab.polarity, "light");
  } finally {
    await store.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
