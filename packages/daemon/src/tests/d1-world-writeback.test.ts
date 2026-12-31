import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { deflateSync, gzipSync } from "node:zlib";
import * as NBT from "nbtify";
import type { Bounds3 } from "@renoblock/contracts";
import { extractWorldWindowToIr, packSectionBlockStates } from "@renoblock/io";
import {
  acquireWorldSessionLock,
  ProjectStore,
  RenoblockDaemonServer,
  WorldLockBusyError,
} from "../index.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256File(p: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

async function createSyntheticWorld12111(worldDir: string): Promise<{
  readonly bounds: Bounds3;
  readonly mcaPath: string;
}> {
  fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
  fs.mkdirSync(path.join(worldDir, "voxy"), { recursive: true }); // Must stay completely untouched!
  fs.writeFileSync(path.join(worldDir, "voxy", "marker.txt"), "keep-me-untouched");

  const lvlRaw = await NBT.write(
    new NBT.NBTData(
      {
        Data: {
          DataVersion: new NBT.Int32(4671),
          LevelName: "D1DaemonTestWorld",
          Version: { Id: new NBT.Int32(4671), Name: "1.21.11" },
        },
      },
      { endian: "big", compression: null, bedrockLevel: false },
    ),
    { endian: "big", compression: null, bedrockLevel: false },
  );
  fs.writeFileSync(path.join(worldDir, "level.dat"), gzipSync(Buffer.from(lvlRaw)));

  const buildChunk = async (cx: number, cz: number, withHouse: boolean): Promise<Uint8Array> => {
    const palette: Record<string, unknown>[] = [{ Name: "minecraft:air" }];
    const indices = new Uint16Array(4096);
    if (withHouse) {
      palette.push({ Name: "minecraft:stone" }, { Name: "minecraft:oak_planks" });
      for (let x = 2; x <= 6; x++) {
        for (let z = 2; z <= 6; z++) {
          indices[0 * 256 + z * 16 + x] = 1; // y=64 stone floor
          if (x === 2 || x === 6 || z === 2 || z === 6) {
            indices[1 * 256 + z * 16 + x] = 2; // y=65 oak_planks wall
            indices[2 * 256 + z * 16 + x] = 2; // y=66 oak_planks wall
          }
        }
      }
    }
    const blockStates =
      palette.length === 1
        ? { palette }
        : { palette, data: packSectionBlockStates(indices, palette.length) };
    const root = {
      DataVersion: new NBT.Int32(4671),
      Status: "minecraft:full",
      xPos: new NBT.Int32(cx),
      zPos: new NBT.Int32(cz),
      yPos: new NBT.Int32(-4),
      LastUpdate: 100n,
      InhabitedTime: 50n,
      isLightOn: new NBT.Int8(1),
      Heightmaps: { WORLD_SURFACE: new BigInt64Array(37) },
      sections: [
        {
          Y: new NBT.Int8(3),
          biomes: { palette: ["minecraft:plains"] },
          block_states: { palette: [{ Name: "minecraft:dirt" }] },
          SkyLight: new Int8Array(2048).fill(-1),
        },
        {
          Y: new NBT.Int8(4),
          biomes: { palette: ["minecraft:plains"] },
          block_states: blockStates,
          BlockLight: new Int8Array(2048),
          SkyLight: new Int8Array(2048).fill(-1),
        },
      ],
      block_entities: [],
      block_ticks: [],
      fluid_ticks: [],
      PostProcessing: [],
      structures: { starts: {}, References: {} },
    };
    const raw = await NBT.write(
      new NBT.NBTData(root, { endian: "big", compression: null, bedrockLevel: false }),
      { endian: "big", compression: null, bedrockLevel: false },
    );
    return new Uint8Array(raw);
  };

  const c00 = deflateSync(Buffer.from(await buildChunk(0, 0, true)));
  const c10 = deflateSync(Buffer.from(await buildChunk(1, 0, false)));

  const packRec = (comp: Buffer): { buf: Buffer; sectors: number } => {
    const len = comp.byteLength + 1;
    const sectors = Math.ceil((4 + len) / 4096);
    const b = Buffer.alloc(sectors * 4096);
    b.writeUInt32BE(len, 0);
    b[4] = 2;
    comp.copy(b, 5);
    return { buf: b, sectors };
  };
  const r0 = packRec(c00);
  const r1 = packRec(c10);
  const out = Buffer.alloc((2 + r0.sectors + r1.sectors) * 4096);
  r0.buf.copy(out, 2 * 4096);
  out.writeUInt32BE(((2 << 8) | r0.sectors) >>> 0, 0);
  out.writeUInt32BE(1700000001, 4096);
  r1.buf.copy(out, (2 + r0.sectors) * 4096);
  out.writeUInt32BE((((2 + r0.sectors) << 8) | r1.sectors) >>> 0, 4);
  out.writeUInt32BE(1700000002, 4096 + 4);

  const mcaPath = path.join(worldDir, "region", "r.0.0.mca");
  fs.writeFileSync(mcaPath, out);

  return {
    bounds: { min: { x: 1, y: 64, z: 1 }, max: { x: 7, y: 67, z: 7 } },
    mcaPath,
  };
}

async function setupApprovedWorldProject(homeDir: string, worldDir: string, bounds: Bounds3) {
  const store = new ProjectStore({ homeDir, disableBrowserRender: true });
  const created = await store.createProjectFromWorld({
    worldDir,
    dimensionId: "minecraft:overworld",
    bounds,
    displayName: "D1TestHouse",
    buildProfile: "creative_landmark",
    skipRender: true,
    actor: "cli_player",
  });
  assert.equal(created.previewOnly, false);
  const projectId = created.state.record.projectId;

  const applied = await store.applyScript({
    projectId,
    expectedRevision: created.state.record.revision,
    actor: "cli_player",
    summary: "Upgrade walls to stone_bricks",
    skipRender: true,
    scriptSource: `
      export function renovate(ctx) {
        ctx.inGroup("walls", () => {
          for (let y = 1; y <= 2; y++) {
            for (let x = 0; x < ctx.base.size.x; x++) {
              for (let z = 0; z < ctx.base.size.z; z++) {
                if (ctx.baseAt(x, y, z)?.blockId === "minecraft:oak_planks") {
                  ctx.set(x, y, z, "minecraft:stone_bricks");
                }
              }
            }
          }
        }, "Replace oak_planks walls with stone_bricks");
      }
    `,
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const revAfterApply = applied.syncHeader.currentRevision;

  const approved = await store.approveDelivery({
    projectId,
    expectedRevision: revAfterApply,
    actor: "cli_player",
    note: "Player approved for D1 write-back",
  });

  return { store, projectId, revision: approved.syncHeader.currentRevision };
}

test("D1 Gate 1: exclusive session.lock enforces mutual exclusion & releases cleanly without deleting session.lock", async () => {
  const worldDir = makeTempDir("rb_d1_lock_");
  try {
    const lock1 = await acquireWorldSessionLock(worldDir);
    try {
      // Under FileShare.None on Windows, even readFileSync from another process must fail with EBUSY/EACCES!
      if (process.platform === "win32") {
        assert.throws(() => fs.readFileSync(path.join(worldDir, "session.lock")));
      }

      // Second concurrent lock acquisition MUST fail fast with WORLD_IN_USE_BY_MINECRAFT!
      await assert.rejects(
        () => acquireWorldSessionLock(worldDir),
        (err: unknown) =>
          err instanceof WorldLockBusyError ||
          (err instanceof Error && err.message.includes("WORLD_IN_USE_BY_MINECRAFT")),
      );
    } finally {
      await lock1.release();
    }

    // session.lock MUST remain on disk with exact 3-byte MC UTF-8 snowman `☃`, and a fresh lock now succeeds!
    assert.equal(fs.existsSync(path.join(worldDir, "session.lock")), true);
    const bytes = fs.readFileSync(path.join(worldDir, "session.lock"));
    assert.deepEqual([...bytes], [0xe2, 0x98, 0x83]);
    const lock2 = await acquireWorldSessionLock(worldDir);
    await lock2.release();
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("D1 full player-only lifecycle: preview -> commit -> live verify -> rollback (+ refuses rollback after in-game change & blocks AI/MCP actor)", async () => {
  const homeDir = makeTempDir("rb_d1_home_");
  const worldDir = makeTempDir("rb_d1_world_");
  try {
    const { bounds, mcaPath } = await createSyntheticWorld12111(worldDir);
    const origSha = sha256File(mcaPath);

    const { store, projectId, revision } = await setupApprovedWorldProject(homeDir, worldDir, bounds);
    try {
      // 1. Non-player actor (AI/MCP) MUST be rejected!
      await assert.rejects(
        () => store.previewWorldWriteBack({ projectId, actor: "mcp_client" }),
        /WORLD_WRITEBACK_PLAYER_ONLY/,
      );
      await assert.rejects(
        () =>
          store.commitWorldWriteBack({
            projectId,
            expectedRevision: revision,
            expectedPreviewDigest: "0".repeat(64),
            playerConfirmedExternalBackup: true,
            actor: "mcp_client",
          }),
        /WORLD_WRITEBACK_PLAYER_ONLY/,
      );

      // 2. Preview succeeds and reports Voxy notice without touching voxy/
      const preview = await store.previewWorldWriteBack({
        projectId,
        expectedRevision: revision,
        actor: "cli_player",
      });
      assert.equal(preview.eligible, true, JSON.stringify(preview.blockers));
      assert.equal(preview.targetRegionFile, "r.0.0.mca");
      assert.equal(preview.netChangedVoxels, 32); // 16 perimeter wall blocks * 2 height
      assert.equal(preview.staleModLodCaches.length, 1);
      assert.equal(preview.staleModLodCaches[0]!.mod, "voxy");

      // 3. Missing external backup confirmation MUST fail!
      await assert.rejects(
        () =>
          store.commitWorldWriteBack({
            projectId,
            expectedRevision: revision,
            expectedPreviewDigest: preview.previewDigest,
            playerConfirmedExternalBackup: false,
            actor: "cli_player",
          }),
        /EXTERNAL_BACKUP_CONFIRMATION_REQUIRED/,
      );

      // 4. Holding session.lock externally (simulating open Minecraft) MUST block commit!
      const externalMcLock = await acquireWorldSessionLock(worldDir);
      try {
        await assert.rejects(
          () =>
            store.commitWorldWriteBack({
              projectId,
              expectedRevision: revision,
              expectedPreviewDigest: preview.previewDigest,
              playerConfirmedExternalBackup: true,
              actor: "cli_player",
            }),
          /WORLD_IN_USE_BY_MINECRAFT/,
        );
      } finally {
        await externalMcLock.release();
      }
      assert.equal(sha256File(mcaPath), origSha, "Blocked write must leave original .mca untouched");

      // 5. Commit succeeds atomically & live world now has stone_bricks!
      const receipt = await store.commitWorldWriteBack({
        projectId,
        expectedRevision: revision,
        expectedPreviewDigest: preview.previewDigest,
        playerConfirmedExternalBackup: true,
        actor: "cli_player",
      });
      assert.equal(receipt.phase, "committed");
      assert.equal(receipt.originalMcaSha256, origSha);
      assert.equal(receipt.untouchedChunkSlotsVerified, 1); // chunk (1,0) untouched
      assert.equal(sha256File(mcaPath), receipt.committedNewMcaSha256);
      assert.equal(fs.readFileSync(path.join(worldDir, "voxy", "marker.txt"), "utf8"), "keep-me-untouched");
      // Zero leftover sibling temp/bak files in world region dir!
      assert.deepEqual(fs.readdirSync(path.join(worldDir, "region")), ["r.0.0.mca"]);

      // Verify via independent extractWorldWindowToIr
      const afterExt = await extractWorldWindowToIr(worldDir, bounds);
      const wallStates = afterExt.ir.palette.map((p) => p.blockId);
      assert.ok(wallStates.includes("minecraft:stone_bricks"));
      assert.ok(!wallStates.includes("minecraft:oak_planks"));

      // 6. Explicit rollback restores EXACT byte-for-byte original SHA-256!
      const rolled = await store.rollbackWorldWriteBack({
        projectId,
        txId: receipt.txId,
        actor: "cli_player",
      });
      assert.equal(rolled.restoredSha256, origSha);
      assert.equal(sha256File(mcaPath), origSha);

      // 7. Re-commit, then simulate player playing & modifying the .mca -> rollback MUST refuse!
      const preview2 = await store.previewWorldWriteBack({ projectId, expectedRevision: revision, actor: "cli_player" });
      assert.equal(preview2.eligible, true);
      const receipt2 = await store.commitWorldWriteBack({
        projectId,
        expectedRevision: revision,
        expectedPreviewDigest: preview2.previewDigest,
        playerConfirmedExternalBackup: true,
        actor: "cli_player",
      });
      // Mutate 1 byte of timestamp header in live .mca to simulate MC saving newer gameplay
      const liveBuf = fs.readFileSync(mcaPath);
      liveBuf.writeUInt32BE(liveBuf.readUInt32BE(4096) + 99, 4096);
      fs.writeFileSync(mcaPath, liveBuf);

      await assert.rejects(
        () => store.rollbackWorldWriteBack({ projectId, txId: receipt2.txId, actor: "cli_player" }),
        /LIVE_WORLD_MODIFIED_SINCE_WRITEBACK/,
      );
    } finally {
      await store.close();
    }
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("D1 Gate 3 crash & corruption recovery drills: prepared/staged/replacing/post-swap-corrupt/missing-target/3rd-hash", async () => {
  const homeDir = makeTempDir("rb_d1_crash_home_");
  const worldDir = makeTempDir("rb_d1_crash_world_");
  try {
    const { bounds, mcaPath } = await createSyntheticWorld12111(worldDir);
    const origSha = sha256File(mcaPath);
    const { store, projectId, revision } = await setupApprovedWorldProject(homeDir, worldDir, bounds);
    try {
      // Drill A: Crash after `staged` -> blocks new commits until explicit recover -> recovers cleanly to `aborted`
      const p1 = await store.previewWorldWriteBack({ projectId, expectedRevision: revision, actor: "cli_player" });
      assert.equal(p1.eligible, true);
      await assert.rejects(
        () =>
          store.commitWorldWriteBack({
            projectId,
            expectedRevision: revision,
            expectedPreviewDigest: p1.previewDigest,
            playerConfirmedExternalBackup: true,
            actor: "cli_player",
            _debugFaultInjection: "crash_after_staged",
          }),
        /DEBUG_SIMULATED_CRASH:.*:staged/,
      );
      const stA = store.getWorldWriteBackStatus(projectId);
      assert.equal(stA.hasPendingRecovery, true);
      assert.equal(stA.pendingTransactions[0]!.phase, "staged");

      // New commit MUST be blocked until player explicitly recovers!
      await assert.rejects(
        () =>
          store.commitWorldWriteBack({
            projectId,
            expectedRevision: revision,
            expectedPreviewDigest: p1.previewDigest,
            playerConfirmedExternalBackup: true,
            actor: "cli_player",
          }),
        /PENDING_WRITEBACK_TX_REQUIRES_RECOVERY/,
      );

      const recA = await store.recoverWorldWriteBack({ projectId, actor: "cli_player" });
      assert.equal(recA.finalPhase, "aborted");
      assert.equal(sha256File(mcaPath), origSha);
      assert.deepEqual(fs.readdirSync(path.join(worldDir, "region")), ["r.0.0.mca"]);

      // Drill B: Post-replace target corruption -> automatic in-lock rollback restores original byte-for-byte!
      const p2 = await store.previewWorldWriteBack({ projectId, expectedRevision: revision, actor: "cli_player" });
      await assert.rejects(
        () =>
          store.commitWorldWriteBack({
            projectId,
            expectedRevision: revision,
            expectedPreviewDigest: p2.previewDigest,
            playerConfirmedExternalBackup: true,
            actor: "cli_player",
            _debugFaultInjection: "corrupt_target_after_swap",
          }),
        /POST_REPLACE_VERIFY_FAILED/,
      );
      assert.equal(sha256File(mcaPath), origSha, "Auto in-lock rollback must restore original .mca");
      assert.equal(store.getWorldWriteBackStatus(projectId).hasPendingRecovery, false);

      // Drill C: Crash right after `ReplaceFileW` succeeded (`replacing` phase) -> recover verifies & finalizes `committed`!
      const p3 = await store.previewWorldWriteBack({ projectId, expectedRevision: revision, actor: "cli_player" });
      await assert.rejects(
        () =>
          store.commitWorldWriteBack({
            projectId,
            expectedRevision: revision,
            expectedPreviewDigest: p3.previewDigest,
            playerConfirmedExternalBackup: true,
            actor: "cli_player",
            _debugFaultInjection: "crash_after_replacing_after_swap",
          }),
        /DEBUG_SIMULATED_CRASH:.*:replacing_after_swap/,
      );
      const recC = await store.recoverWorldWriteBack({ projectId, actor: "cli_player" });
      assert.equal(recC.finalPhase, "committed");
      assert.notEqual(sha256File(mcaPath), origSha);
      // Roll back Drill C to run Drills D & E on clean original
      await store.rollbackWorldWriteBack({ projectId, txId: recC.txId, actor: "cli_player" });
      assert.equal(sha256File(mcaPath), origSha);

      // Drill D: Crash in `replacing` AND target file disappeared -> recover restores backup to `rolled_back`!
      const p4 = await store.previewWorldWriteBack({ projectId, expectedRevision: revision, actor: "cli_player" });
      await assert.rejects(
        () =>
          store.commitWorldWriteBack({
            projectId,
            expectedRevision: revision,
            expectedPreviewDigest: p4.previewDigest,
            playerConfirmedExternalBackup: true,
            actor: "cli_player",
            _debugFaultInjection: "crash_after_replacing_before_swap",
          }),
        /DEBUG_SIMULATED_CRASH:.*:replacing_before_swap/,
      );
      fs.rmSync(mcaPath); // Simulate mid-swap disappearance
      const recD = await store.recoverWorldWriteBack({ projectId, actor: "cli_player" });
      assert.equal(recD.finalPhase, "rolled_back");
      assert.equal(sha256File(mcaPath), origSha);

      // Drill E: Crash in `replacing` AND live target has unknown 3rd hash -> MUST refuse overwrite (`manual_intervention_required`)!
      const p5 = await store.previewWorldWriteBack({ projectId, expectedRevision: revision, actor: "cli_player" });
      await assert.rejects(
        () =>
          store.commitWorldWriteBack({
            projectId,
            expectedRevision: revision,
            expectedPreviewDigest: p5.previewDigest,
            playerConfirmedExternalBackup: true,
            actor: "cli_player",
            _debugFaultInjection: "crash_after_replacing_before_swap",
          }),
        /DEBUG_SIMULATED_CRASH:.*:replacing_before_swap/,
      );
      const foreignBytes = Buffer.from("unknown-third-party-or-newer-mc-save-bytes");
      fs.writeFileSync(mcaPath, foreignBytes);
      const foreignSha = sha256File(mcaPath);
      const recE = await store.recoverWorldWriteBack({ projectId, actor: "cli_player" });
      assert.equal(recE.finalPhase, "manual_intervention_required");
      assert.equal(sha256File(mcaPath), foreignSha, "Recovery MUST NEVER overwrite an unknown 3rd hash!");
    } finally {
      await store.close();
    }
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("D1 REST endpoints enforce player CSRF/cliPlayerSecret auth and never expose write-back over MCP", async () => {
  const homeDir = makeTempDir("rb_d1_http_home_");
  const worldDir = makeTempDir("rb_d1_http_world_");
  const server = new RenoblockDaemonServer({
    homeDir,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });
  try {
    const started = await server.start();
    const baseUrl = `http://127.0.0.1:${started.port}`;
    const { bounds } = await createSyntheticWorld12111(worldDir);
    const created = await server.store.createProjectFromWorld({
      worldDir,
      bounds,
      displayName: "HttpD1",
      buildProfile: "creative_landmark",
      skipRender: true,
      actor: "cli_player",
    });
    assert.equal(created.previewOnly, false);
    const projectId = created.state.record.projectId;

    // Unauthenticated POST MUST be 403!
    const unauth = await fetch(`${baseUrl}/api/projects/${projectId}/world/writeback/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(unauth.status, 403);

    // Authenticated player preview works and reports NO_ACTIVE_RENOVATION_TO_WRITE cleanly
    const authRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/writeback/preview`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Renoblock-Player-Secret": server.cliPlayerSecret,
      },
      body: "{}",
    });
    assert.equal(authRes.status, 200);
    const body = (await authRes.json()) as { eligible: boolean; blockers: Array<{ code: string }> };
    assert.equal(body.eligible, false);
    assert.ok(body.blockers.some((b) => b.code === "NO_ACTIVE_RENOVATION_TO_WRITE"));

      // Status GET works
    const statusRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/writeback/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { hasPendingRecovery: boolean; freshness: { status: string } };
    assert.equal(statusJson.hasPendingRecovery, false);
    assert.equal(statusJson.freshness.status, "fresh");

    // Passive freshness GET works (<0.3ms)
    const freshRes = await fetch(`${baseUrl}/api/projects/${projectId}/world/freshness`);
    assert.equal(freshRes.status, 200);
    const freshJson = (await freshRes.json()) as { status: string };
    assert.equal(freshJson.status, "fresh");
  } finally {
    await server.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});
