import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { makeBlockState, voxelIndex, VoxelPresence, type CanonicalVoxelIR } from "@renoblock/contracts";
import { buildOccupancyBitmap } from "@renoblock/render";
import {
  decodeBinaryScene,
  DEFAULT_LIGHT_STUDIO_BG,
  pickVoxelDDA,
  VOXEL_FRAGMENT_SHADER,
} from "@renoblock/render/browser";
import { RenoblockDaemonServer } from "../index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..", "..");
const SYNTHETIC_FIXTURE = path.join(REPO_ROOT, "fixtures", "synthetic", "02_negative_size_overhang_house.litematic");

function makeSmallWaterIr(): CanonicalVoxelIR {
  const sx = 6, sy = 4, sz = 4;
  const vol = sx * sy * sz;
  const presence = new Uint8Array(vol).fill(VoxelPresence.AIR);
  const paletteIndices = new Uint16Array(vol);
  const palette = [
    makeBlockState("minecraft:air"),
    makeBlockState("minecraft:water", { level: "0" }),
    makeBlockState("minecraft:stone_bricks"),
  ];
  const set = (x: number, y: number, z: number, pi: number) => {
    const i = voxelIndex(x, y, z, { x: sx, y: sy, z: sz });
    presence[i] = VoxelPresence.BLOCK;
    paletteIndices[i] = pi;
  };
  // Water wall at x=1, solid stone_bricks wall behind it at x=3
  for (let y = 0; y < sy; y++) {
    for (let z = 0; z < sz; z++) {
      set(1, y, z, 1);
      set(3, y, z, 2);
    }
  }
  return {
    edition: "java",
    versionId: "1.21.11",
    dataVersion: 4671,
    size: { x: sx, y: sy, z: sz },
    originalFrame: {
      format: "litematic",
      sourceDataVersion: 4671,
      regionName: "water_dda",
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

test("Slice 3A render/browser: hideFluids skips water in DDA picking & shader exposes uDiffDim", () => {
  assert.ok(VOXEL_FRAGMENT_SHADER.includes("uniform vec2 uDiffDim;"));
  assert.equal(DEFAULT_LIGHT_STUDIO_BG.length, 3);

  const ir = makeSmallWaterIr();
  const occWithWater = buildOccupancyBitmap(ir);
  const occHideFluids = buildOccupancyBitmap(ir, { hideFluids: true });
  const clip = { min: { x: 0, y: 0, z: 0 }, max: { x: 6, y: 4, z: 4 } };

  const hitWater = pickVoxelDDA(
    { x: -2, y: 1.5, z: 1.5 },
    { x: 1, y: 0, z: 0 },
    { size: ir.size, baseOffset: { x: 0, y: 0, z: 0 }, meshOffset: { x: 0, y: 0, z: 0 }, occBits: occWithWater.bits },
    clip,
  );
  assert.equal(hitWater?.baseCoord.x, 1, "without hideFluids, ray should hit water at x=1");

  const hitHull = pickVoxelDDA(
    { x: -2, y: 1.5, z: 1.5 },
    { x: 1, y: 0, z: 0 },
    { size: ir.size, baseOffset: { x: 0, y: 0, z: 0 }, meshOffset: { x: 0, y: 0, z: 0 }, occBits: occHideFluids.bits },
    clip,
  );
  assert.equal(hitHull?.baseCoord.x, 3, "with hideFluids=true, ray must pass through water and hit stone_bricks at x=3");
});

test("Slice 3A daemon REST: upload, 413 cap, binary RBS3 scene + diff + atlas ETag, read-only iter preview, pick-info, rollback, annotations & setup", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-s3a-home-"));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-s3a-work-"));
  const daemon = new RenoblockDaemonServer({ homeDir, port: 0, disableBrowserRender: true });
  try {
    await daemon.start();
    const base = daemon.baseUrl;

    // 1. Bootstrap CSRF + hosts setup
    const bootRes = await fetch(`${base}/api/bootstrap`);
    assert.equal(bootRes.status, 200);
    const boot = (await bootRes.json()) as { csrfToken: string };
    const csrfHeaders = { "X-Renoblock-Csrf": boot.csrfToken };

    const hostsRes = await fetch(`${base}/api/setup/hosts`);
    assert.equal(hostsRes.status, 200);
    const hostsJson = (await hostsRes.json()) as { hosts: unknown[]; copyPastePrompt: string };
    assert.equal(hostsJson.hosts.length, 6);
    assert.ok(hostsJson.copyPastePrompt.includes("http://127.0.0.1:"));

    // 2. Upload 413 guard (declared > 16 MiB)
    const tooBigRes = await fetch(`${base}/api/projects/upload`, {
      method: "POST",
      headers: {
        ...csrfHeaders,
        "Content-Type": "application/octet-stream",
        "X-Renoblock-Filename": "huge.litematic",
      },
      body: new Uint8Array(16 * 1024 * 1024 + 16),
    });
    assert.equal(tooBigRes.status, 413);

    // 3. Raw binary upload with CJK filename
    const fixtureBytes = new Uint8Array(fs.readFileSync(SYNTHETIC_FIXTURE));
    const upRes = await fetch(`${base}/api/projects/upload`, {
      method: "POST",
      headers: {
        ...csrfHeaders,
        "Content-Type": "application/octet-stream",
        "X-Renoblock-Filename": encodeURIComponent("测试老屋.litematic"),
        "X-Renoblock-Display-Name": encodeURIComponent("测试老屋 3A"),
      },
      body: fixtureBytes,
    });
    assert.equal(upRes.status, 201);
    const uploaded = (await upRes.json()) as { project: { record: { projectId: string; displayName: string; revision: number } } };
    const projectId = uploaded.project.record.projectId;
    assert.equal(uploaded.project.record.displayName, "测试老屋 3A");

    // 4. Enriched GET /api/projects/:id + PATCH edgePolicy + zoneRules + bannedBlocks
    const detRes = await fetch(`${base}/api/projects/${projectId}`);
    assert.equal(detRes.status, 200);
    const detJson = (await detRes.json()) as { detail: { baseSize: { x: number }; lockStats: { green: number } } };
    assert.ok(detJson.detail.baseSize.x > 0);

    const patchRes = await fetch(`${base}/api/projects/${projectId}`, {
      method: "PATCH",
      headers: { ...csrfHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        expectedRevision: 1,
        edgePolicy: "preserve_seamless",
        survivalFilter: { bannedBlockIds: ["minecraft:diamond_block"] },
        zoneRules: [
          {
            id: "z1",
            label: "保留屋檐",
            intensity: "locked",
            bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 2, y: 2, z: 2 } },
            note: "这里不要动",
          },
        ],
      }),
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()) as {
      state: { record: { edgePolicy?: string; revision: number } };
      syncHeader: { activeConstraints: { edgePolicy?: string } };
    };
    assert.equal(patched.state.record.edgePolicy, "preserve_seamless");
    assert.equal(patched.syncHeader.activeConstraints.edgePolicy, "preserve_seamless");

    // 5. Apply 2 iterations via store (iter 1 expands -X and swaps + clears; iter 2 swaps another block)
    const s1 = path.join(workDir, "iter1.mjs");
    fs.writeFileSync(
      s1,
      `export function renovate(ctx) {
  ctx.expandBounds({ negX: 2 });
  ctx.inGroup("iter1/expand_and_edit", () => {
    ctx.set(-1, 1, 1, "minecraft:stone_bricks");
    for (let y = 0; y < ctx.base.size.y; y++) {
      for (let z = 0; z < ctx.base.size.z; z++) {
        for (let x = 3; x < ctx.base.size.x; x++) {
          const b = ctx.baseAt(x, y, z);
          if (b && b.blockId === "minecraft:cobblestone") ctx.safeSet(x, y, z, "minecraft:mossy_stone_bricks");
        }
      }
    }
  });
}
`,
      "utf8",
    );
    await daemon.store.applyScript({
      projectId: projectId as `proj_${string}`,
      expectedRevision: patched.state.record.revision,
      actor: "test",
      scriptPath: s1,
      skipRender: true,
    });
    const stAfter1 = daemon.store.getPersistedProject(projectId as `proj_${string}`);

    const s2 = path.join(workDir, "iter2.mjs");
    fs.writeFileSync(
      s2,
      `export function renovate(ctx) {
  ctx.inGroup("iter2/oak_floor", () => {
    for (let z = 3; z < ctx.base.size.z; z++) {
      for (let x = 3; x < ctx.base.size.x; x++) {
        const b = ctx.baseAt(x, 0, z);
        if (b && b.blockId === "minecraft:cobblestone") ctx.safeSet(x, 0, z, "minecraft:spruce_planks");
      }
    }
  });
}
`,
      "utf8",
    );
    await daemon.store.applyScript({
      projectId: projectId as `proj_${string}`,
      expectedRevision: stAfter1.record.revision,
      actor: "test",
      scriptPath: s2,
      skipRender: true,
    });

    // 6. Binary scene for current (iter 2) + unaligned sub-slice decode check + atlas ETag 304
    const curSceneRes = await fetch(`${base}/api/projects/${projectId}/scene?target=current&mode=textured&hideFluids=1`);
    assert.equal(curSceneRes.status, 200);
    const curBuf = new Uint8Array(await curSceneRes.arrayBuffer());
    // Deliberately shift by 1 byte to prove decodeBinaryScene aligns unaligned Uint8Array views safely!
    const unalignedWrap = new Uint8Array(curBuf.byteLength + 1);
    unalignedWrap.set(curBuf, 1);
    const decodedCur = decodeBinaryScene(unalignedWrap.subarray(1));
    assert.equal(decodedCur.header.iteration, 2);
    assert.equal(decodedCur.header.isHistoricalPreview, false);
    assert.equal(decodedCur.header.hideFluids, true);
    assert.ok(decodedCur.header.diffChangedBlocks > 0, "current scene must detect changed blocks");
    assert.ok(
      decodedCur.header.opaqueUnchangedIdxCount < decodedCur.opaque.indexCount,
      "unchanged index split must separate changed quads for 2-pass Diff Overlay",
    );

    const atlasKey = decodedCur.header.atlasKey;
    const atlasRes = await fetch(`${base}/api/projects/${projectId}/atlas?key=${atlasKey}`);
    assert.equal(atlasRes.status, 200);
    const etag = atlasRes.headers.get("etag");
    assert.equal(etag, `"${atlasKey}"`);
    const atlasPng = new Uint8Array(await atlasRes.arrayBuffer());
    assert.equal(atlasPng[0], 0x89); // PNG magic

    const atlas304 = await fetch(`${base}/api/projects/${projectId}/atlas?key=${atlasKey}`, {
      headers: { "If-None-Match": etag! },
    });
    assert.equal(atlas304.status, 304);

    // 7. Read-only historical preview iter=1 (with negX=2 expansion) MUST NOT mutate activeIteration!
    const prev1Res = await fetch(`${base}/api/projects/${projectId}/scene?iter=1`);
    assert.equal(prev1Res.status, 200);
    const decodedPrev1 = decodeBinaryScene(await prev1Res.arrayBuffer());
    assert.equal(decodedPrev1.header.iteration, 1);
    assert.equal(decodedPrev1.header.isHistoricalPreview, true);
    assert.equal(decodedPrev1.header.baseOffset.x, 1, "historical iter=1 preserves its tight-trimmed negX=1 baseOffset");
    assert.equal(
      daemon.store.getPersistedProject(projectId as `proj_${string}`).activeIteration,
      2,
      "read-only historical preview MUST NOT mutate activeIteration",
    );

    // 8. pick-info on expanded negative coord (-1, 1, 1) of historical iter=1
    const pickRes = await fetch(`${base}/api/projects/${projectId}/pick-info?x=-1&y=1&z=1&iter=1`);
    assert.equal(pickRes.status, 200);
    const pickJson = (await pickRes.json()) as { blockId: string; lock: { level: string }; sameBlockCount: number };
    assert.equal(pickJson.blockId, "minecraft:stone_bricks");
    assert.equal(pickJson.lock.level, "GREEN");
    assert.ok(pickJson.sameBlockCount >= 1);

    // 9. Explicit Rollback to iter 1 via REST
    const rbRes = await fetch(`${base}/api/projects/${projectId}/rollback`, {
      method: "POST",
      headers: { ...csrfHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ iteration: 1 }),
    });
    assert.equal(rbRes.status, 200);
    assert.equal(daemon.store.getPersistedProject(projectId as `proj_${string}`).activeIteration, 1);

    // 10. One-click annotations export (.md) single & all projects
    const annRes = await fetch(`${base}/api/projects/${projectId}/annotations/export-md`, {
      method: "POST",
      headers: csrfHeaders,
    });
    assert.equal(annRes.status, 200);
    const annJson = (await annRes.json()) as { markdown: string; filePath: string; ruleCount: number };
    assert.equal(annJson.ruleCount, 1);
    assert.ok(annJson.markdown.includes("保留屋檐"));
    assert.ok(annJson.markdown.includes("minecraft:diamond_block"));
    assert.ok(fs.existsSync(annJson.filePath));

    const annAllRes = await fetch(`${base}/api/annotations/export-all-md`, {
      method: "POST",
      headers: csrfHeaders,
    });
    assert.equal(annAllRes.status, 200);
    const annAllJson = (await annAllRes.json()) as { projectCount: number; filePath: string };
    assert.equal(annAllJson.projectCount, 1);
    assert.ok(fs.existsSync(annAllJson.filePath));
  } finally {
    await daemon.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
