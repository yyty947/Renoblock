import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { deflateSync, gzipSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import * as NBT from "nbtify";
import type { Bounds3, WorldAvailabilityState } from "@renoblock/contracts";
import { extractWorldWindowToIr, packSectionBlockStates } from "@renoblock/io";
import {
  acquireWorldSessionLock,
  ProjectStore,
  RenoblockDaemonServer,
  WorldLockBusyError,
  WorldLockPermissionError,
} from "../index.js";

const execFileAsync = promisify(execFile);
const CLI_DIST_PATH = path.resolve(import.meta.dirname, "..", "cli.js");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256File(p: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

async function writeSyntheticLevelDat(
  worldDir: string,
  opts: {
    readonly dataVersion?: number;
    readonly versionId?: number;
    readonly levelName?: string;
    readonly seed?: bigint;
    readonly playerPos?: readonly [number, number, number];
    readonly playerDimension?: string;
  } = {},
): Promise<void> {
  const dv = opts.dataVersion ?? 4671;
  const verId = opts.versionId ?? dv;
  const dataObj: Record<string, unknown> = {
    DataVersion: new NBT.Int32(dv),
    LevelName: opts.levelName ?? "D1DaemonTestWorld",
    Version: { Id: new NBT.Int32(verId), Name: dv === 4671 ? "1.21.11" : `dv-${dv}` },
    ...(opts.seed !== undefined ? { WorldGenSettings: { seed: opts.seed } } : {}),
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

async function buildHouseRegionBytes(opts: {
  readonly extraBlock?: { readonly x: number; readonly y: number; readonly z: number; readonly blockId: string };
  readonly airBlockId?: "minecraft:air" | "minecraft:cave_air" | "minecraft:void_air";
  readonly wallOverride?: (x: number, y: number, z: number) => string | null;
} = {}): Promise<Buffer> {
  const airId = opts.airBlockId ?? "minecraft:air";
  const buildChunk = async (cx: number, cz: number, withHouse: boolean): Promise<Uint8Array> => {
    const palette: Record<string, unknown>[] = [{ Name: airId }];
    const palMap = new Map<string, number>([[airId, 0]]);
    const intern = (name: string): number => {
      let idx = palMap.get(name);
      if (idx === undefined) {
        idx = palette.length;
        palette.push({ Name: name });
        palMap.set(name, idx);
      }
      return idx;
    };
    const indices = new Uint16Array(4096);
    if (withHouse) {
      for (let x = 2; x <= 6; x++) {
        for (let z = 2; z <= 6; z++) {
          indices[0 * 256 + z * 16 + x] = intern("minecraft:stone"); // y=64 stone floor
          if (x === 2 || x === 6 || z === 2 || z === 6) {
            for (const ly of [1, 2]) {
              const ov = opts.wallOverride ? opts.wallOverride(x, 64 + ly, z) : null;
              indices[ly * 256 + z * 16 + x] = intern(ov ?? "minecraft:oak_planks");
            }
          }
        }
      }
      if (opts.extraBlock) {
        const { x, y, z, blockId } = opts.extraBlock;
        const ly = y - 64;
        if (x >= 0 && x < 16 && z >= 0 && z < 16 && ly >= 0 && ly < 16) {
          indices[ly * 256 + z * 16 + x] = intern(blockId);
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
  return out;
}

async function createSyntheticWorld12111(
  worldDir: string,
  opts: {
    readonly airBlockId?: "minecraft:air" | "minecraft:cave_air" | "minecraft:void_air";
    readonly levelName?: string;
    readonly seed?: bigint;
  } = {},
): Promise<{
  readonly bounds: Bounds3;
  readonly mcaPath: string;
}> {
  fs.mkdirSync(path.join(worldDir, "region"), { recursive: true });
  fs.mkdirSync(path.join(worldDir, "voxy"), { recursive: true }); // Must stay completely untouched!
  fs.writeFileSync(path.join(worldDir, "voxy", "marker.txt"), "keep-me-untouched");

  await writeSyntheticLevelDat(worldDir, {
    levelName: opts.levelName ?? "D1DaemonTestWorld",
    seed: opts.seed,
  });

  const out = await buildHouseRegionBytes({ airBlockId: opts.airBlockId });
  const mcaPath = path.join(worldDir, "region", "r.0.0.mca");
  fs.writeFileSync(mcaPath, out);

  return {
    bounds: { min: { x: 1, y: 64, z: 1 }, max: { x: 7, y: 67, z: 7 } },
    mcaPath,
  };
}

async function setupApprovedWorldProject(
  homeDir: string,
  worldDir: string,
  bounds: Bounds3,
  opts: {
    readonly store?: ProjectStore;
    readonly buildProfile?: "creative_landmark" | "survival_base";
    readonly scriptSource?: string;
    readonly displayName?: string;
  } = {},
) {
  const store = opts.store ?? new ProjectStore({ homeDir, disableBrowserRender: true });
  const created = await store.createProjectFromWorld({
    worldDir,
    dimensionId: "minecraft:overworld",
    bounds,
    displayName: opts.displayName ?? "D1TestHouse",
    buildProfile: opts.buildProfile ?? "creative_landmark",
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
    scriptSource:
      opts.scriptSource ??
      `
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

test("D1 Gate 1 & P0-01: session.lock mutual exclusion, hardlink/symlink rejection, permission distinction, Win32 inner error & timeout freeze", async () => {
  const worldDir = makeTempDir("rb_d1_lock_");
  try {
    // 1. Standard mutual exclusion & 3-byte snowman persistence
    const lock1 = await acquireWorldSessionLock(worldDir);
    try {
      if (process.platform === "win32") {
        assert.throws(() => fs.readFileSync(path.join(worldDir, "session.lock")));
      }
      await assert.rejects(
        () => acquireWorldSessionLock(worldDir),
        (err: unknown) =>
          err instanceof WorldLockBusyError ||
          (err instanceof Error && err.message.includes("WORLD_IN_USE_BY_MINECRAFT")),
      );
    } finally {
      await lock1.release();
    }

    const lockPath = path.join(worldDir, "session.lock");
    assert.equal(fs.existsSync(lockPath), true);
    assert.deepEqual([...fs.readFileSync(lockPath)], [0xe2, 0x98, 0x83]);

    // 2. P0-01 Hardlink `session.lock` (nlink === 2): BOTH pre-open AND post-open (under FileShare.None) reject WITHOUT truncating the 8,192-byte file!
    fs.rmSync(lockPath, { force: true });
    const preciousFile = path.join(worldDir, "precious_8k.bin");
    fs.writeFileSync(preciousFile, Buffer.alloc(8192, 0x5a));
    fs.linkSync(preciousFile, lockPath);

    await assert.rejects(
      () => acquireWorldSessionLock(worldDir),
      /SESSION_LOCK_HARDLINK_REJECTED/,
    );
    assert.equal(fs.statSync(preciousFile).size, 8192, "Pre-open hardlink rejection must not touch shared file");

    // Test post-open verification inside FileShare.None (simulating TOCTOU hardlink swap before helper open)
    await assert.rejects(
      () => acquireWorldSessionLock(worldDir, { _debugSkipPreOpenHardlinkCheck: true }),
      /SESSION_LOCK_HARDLINK_REJECTED/,
    );
    assert.equal(
      fs.statSync(preciousFile).size,
      8192,
      "Post-open hardlink check under FileShare.None MUST reject before writing/truncating a single byte!",
    );
    fs.rmSync(lockPath, { force: true });

    // 3. P0-01 Read-only `session.lock` -> MUST report SESSION_LOCK_PERMISSION_DENIED, NOT WORLD_IN_USE_BY_MINECRAFT!
    fs.writeFileSync(lockPath, Buffer.from([0xe2, 0x98, 0x83]));
    fs.chmodSync(lockPath, 0o444);
    try {
      await assert.rejects(
        () => acquireWorldSessionLock(worldDir),
        (err: unknown) =>
          err instanceof WorldLockPermissionError ||
          (err instanceof Error && err.message.includes("SESSION_LOCK_PERMISSION_DENIED")),
      );
    } finally {
      fs.chmodSync(lockPath, 0o666);
    }

    // 4. P1-12 Win32 inner error extraction on File::Replace (code 5, NOT outer 5377!) + timeout handle freeze
    if (process.platform === "win32") {
      const lock2 = await acquireWorldSessionLock(worldDir);
      const tmp = path.join(worldDir, "rep.tmp");
      const dst = path.join(worldDir, "rep.dst");
      const bak = path.join(worldDir, "rep.bak");
      fs.writeFileSync(tmp, "new-bytes");
      fs.writeFileSync(dst, "old-bytes");
      fs.chmodSync(dst, 0o444);
      try {
        await assert.rejects(
          () => lock2.replaceFileAtomic(tmp, dst, bak),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /ATOMIC_REPLACE_FAILED:5:/, `Expected real inner Win32 code 5, got: ${err.message}`);
            assert.ok(!err.message.includes(":5377:"), `Must NOT report outer wrapper 5377: ${err.message}`);
            return true;
          },
        );
        assert.equal(fs.readFileSync(dst, "utf8"), "old-bytes");
      } finally {
        fs.chmodSync(dst, 0o666);
        await lock2.release();
      }
    }

    // 5. P1-12 Timeout freezes handle & rejects subsequent replaceFileAtomic with WORLD_LOCK_HANDLE_FROZEN
    const lockTimeout = await acquireWorldSessionLock(worldDir, {
      replaceTimeoutMs: 250,
      _debugDelayReplaceMs: 1200,
    });
    const tTmp = path.join(worldDir, "to.tmp");
    const tDst = path.join(worldDir, "to.dst");
    const tBak = path.join(worldDir, "to.bak");
    fs.writeFileSync(tTmp, "a");
    fs.writeFileSync(tDst, "b");
    try {
      await assert.rejects(
        () => lockTimeout.replaceFileAtomic(tTmp, tDst, tBak),
        /ATOMIC_REPLACE_TIMEOUT/,
      );
      assert.equal(lockTimeout.frozen, true);
      await assert.rejects(
        () => lockTimeout.replaceFileAtomic(tTmp, tDst, tBak),
        /WORLD_LOCK_HANDLE_FROZEN/,
      );
    } finally {
      await lockTimeout.release();
    }
  } finally {
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("Deliverable 1 & P0-01 Junction: worldWriteBack capability gate & cross-world region junction blocked before touching World B", async () => {
  const homeDir = makeTempDir("rb_d1_p001_home_");
  const worldA = makeTempDir("rb_d1_worldA_");
  const worldB = makeTempDir("rb_d1_worldB_");
  try {
    const { bounds } = await createSyntheticWorld12111(worldA, { levelName: "WorldA" });
    const { mcaPath: mcaB } = await createSyntheticWorld12111(worldB, { levelName: "WorldB" });
    const origShaB = sha256File(mcaB);

    const { store, projectId, revision } = await setupApprovedWorldProject(homeDir, worldA, bounds);
    try {
      // A. Replace WorldA/region with a directory junction pointing to WorldB/region!
      fs.rmSync(path.join(worldA, "region"), { recursive: true, force: true });
      fs.symlinkSync(path.join(worldB, "region"), path.join(worldA, "region"), "junction");

      // Hold exclusive lock on WorldB (just like Codex P0-01 repro!)
      const lockB = await acquireWorldSessionLock(worldB);
      try {
        const preview = await store.previewWorldWriteBack({
          projectId,
          expectedRevision: revision,
          actor: "cli_player",
        });
        assert.equal(preview.eligible, false);
        assert.ok(
          preview.blockers.some((b) => b.code === "WORLD_PATH_SYMLINK_ESCAPE"),
          `Expected WORLD_PATH_SYMLINK_ESCAPE blocker, got ${JSON.stringify(preview.blockers)}`,
        );

        await assert.rejects(
          () =>
            store.commitWorldWriteBack({
              projectId,
              expectedRevision: revision,
              expectedPreviewDigest: preview.previewDigest,
              playerConfirmedExternalBackup: true,
              actor: "cli_player",
            }),
          /WORLD_PATH_SYMLINK_ESCAPE|WRITEBACK_CONFIRMATION_NONCE/,
        );
      } finally {
        await lockB.release();
      }
      assert.equal(sha256File(mcaB), origShaB, "World B .mca MUST remain 100% untouched!");

      // B. Deliverable 1: capabilities.worldWriteBack === false (DataVersion 4903) blocks BOTH preview & commit!
      const pJsonPath = path.join(homeDir, "projects", projectId, "project.json");
      const rawProj = JSON.parse(fs.readFileSync(pJsonPath, "utf8")) as { record: { dataVersion: number } };
      rawProj.record.dataVersion = 4903;
      fs.writeFileSync(pJsonPath, JSON.stringify(rawProj, null, 2));

      const dvPreview = await store.previewWorldWriteBack({ projectId, actor: "cli_player" });
      assert.equal(dvPreview.eligible, false);
      assert.ok(dvPreview.blockers.some((b) => b.code === "WORLD_WRITEBACK_DISABLED_FOR_VERSION"));

      await assert.rejects(
        () =>
          store.commitWorldWriteBack({
            projectId,
            expectedRevision: revision,
            expectedPreviewDigest: dvPreview.previewDigest,
            playerConfirmedExternalBackup: true,
            actor: "cli_player",
          }),
        /WORLD_WRITEBACK_DISABLED_FOR_VERSION/,
      );
    } finally {
      await store.close();
    }
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(worldA, { recursive: true, force: true });
    fs.rmSync(worldB, { recursive: true, force: true });
  }
});

test("D1 full player-only lifecycle: preview(nonce) -> commit -> live verify -> rollback -> re-approve -> commit (+ refuses rollback after in-game change & blocks AI/MCP)", async () => {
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

      // 2. Preview succeeds, issues single-use confirmationNonce & reports Voxy notice without touching voxy/
      const preview = await store.previewWorldWriteBack({
        projectId,
        expectedRevision: revision,
        actor: "cli_player",
      });
      assert.equal(preview.eligible, true, JSON.stringify(preview.blockers));
      assert.equal(preview.targetRegionFile, "r.0.0.mca");
      assert.equal(preview.netChangedVoxels, 32);
      assert.ok(typeof preview.confirmationNonce === "string" && preview.confirmationNonce.startsWith("wb_"));
      assert.equal(preview.staleModLodCaches.length, 1);
      assert.equal(preview.staleModLodCaches[0]!.mod, "voxy");

      // 3. Missing external backup confirmation & wrong confirmationNonce MUST fail!
      await assert.rejects(
        () =>
          store.commitWorldWriteBack({
            projectId,
            expectedRevision: revision,
            expectedPreviewDigest: preview.previewDigest,
            confirmationNonce: preview.confirmationNonce,
            playerConfirmedExternalBackup: false,
            actor: "cli_player",
          }),
        /EXTERNAL_BACKUP_CONFIRMATION_REQUIRED/,
      );
      await assert.rejects(
        () =>
          store.commitWorldWriteBack({
            projectId,
            expectedRevision: revision,
            expectedPreviewDigest: preview.previewDigest,
            confirmationNonce: "wb_bogus_nonce",
            playerConfirmedExternalBackup: true,
            actor: "cli_player",
          }),
        /WRITEBACK_CONFIRMATION_NONCE_INVALID/,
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
              confirmationNonce: preview.confirmationNonce,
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
        confirmationNonce: preview.confirmationNonce,
        playerConfirmedExternalBackup: true,
        actor: "cli_player",
      });
      assert.equal(receipt.phase, "committed");
      assert.equal(receipt.originalMcaSha256, origSha);
      assert.equal(receipt.untouchedChunkSlotsVerified, 1);
      assert.equal(sha256File(mcaPath), receipt.committedNewMcaSha256);
      assert.equal(fs.readFileSync(path.join(worldDir, "voxy", "marker.txt"), "utf8"), "keep-me-untouched");
      assert.deepEqual(fs.readdirSync(path.join(worldDir, "region")), ["r.0.0.mca"]);

      const afterExt = await extractWorldWindowToIr(worldDir, bounds);
      const wallStates = afterExt.ir.palette.map((p) => p.blockId);
      assert.ok(wallStates.includes("minecraft:stone_bricks"));
      assert.ok(!wallStates.includes("minecraft:oak_planks"));

      // 6. Explicit rollback restores EXACT byte-for-byte original SHA-256 & invalidates old approval/preview!
      const rolled = await store.rollbackWorldWriteBack({
        projectId,
        txId: receipt.txId,
        actor: "cli_player",
      });
      assert.equal(rolled.restoredSha256, origSha);
      assert.equal(sha256File(mcaPath), origSha);

      // P1-11: Replaying old revision/preview/nonce after rollback MUST fail!
      await assert.rejects(
        () =>
          store.commitWorldWriteBack({
            projectId,
            expectedRevision: revision,
            expectedPreviewDigest: preview.previewDigest,
            confirmationNonce: preview.confirmationNonce,
            playerConfirmedExternalBackup: true,
            actor: "cli_player",
          }),
        /CONFLICT_REVISION_STALE|WRITEBACK_CONFIRMATION_NONCE_INVALID/,
      );

      // 7. Re-approve, fresh preview & commit, then mutate live .mca -> rollback MUST refuse!
      const curRevAfterRollback = store.getPersistedProject(projectId).record.revision;
      const reApproved = await store.approveDelivery({
        projectId,
        expectedRevision: curRevAfterRollback,
        actor: "cli_player",
        note: "Re-approve after rollback",
      });
      const rev2 = reApproved.syncHeader.currentRevision;
      const preview2 = await store.previewWorldWriteBack({
        projectId,
        expectedRevision: rev2,
        actor: "cli_player",
      });
      assert.equal(preview2.eligible, true, JSON.stringify(preview2.blockers));
      const receipt2 = await store.commitWorldWriteBack({
        projectId,
        expectedRevision: rev2,
        expectedPreviewDigest: preview2.previewDigest,
        confirmationNonce: preview2.confirmationNonce,
        playerConfirmedExternalBackup: true,
        actor: "cli_player",
      });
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

test("P0-02 & P1-12: copied journal to Project B or copied project dir halts with JOURNAL_PROJECT_MISMATCH; truncated journal blocks commits & deleteProject", async () => {
  const homeDir = makeTempDir("rb_d1_p002_home_");
  const homeDirCopy = makeTempDir("rb_d1_p002_copy_");
  const worldA = makeTempDir("rb_d1_p002_worldA_");
  const worldB = makeTempDir("rb_d1_p002_worldB_");
  try {
    const { bounds: boundsA, mcaPath: mcaA } = await createSyntheticWorld12111(worldA, { levelName: "WorldA" });
    const { bounds: boundsB, mcaPath: mcaB } = await createSyntheticWorld12111(worldB, { levelName: "WorldB" });
    const origShaB = sha256File(mcaB);

    const store = new ProjectStore({ homeDir, disableBrowserRender: true });
    try {
      const a = await setupApprovedWorldProject(homeDir, worldA, boundsA, { store, displayName: "ProjA" });
      const b = await setupApprovedWorldProject(homeDir, worldB, boundsB, { store, displayName: "ProjB" });

      // 1. Commit in Project A, then copy `world_backups/<txId>` into Project B!
      const prevA = await store.previewWorldWriteBack({ projectId: a.projectId, expectedRevision: a.revision, actor: "cli_player" });
      const recA = await store.commitWorldWriteBack({
        projectId: a.projectId,
        expectedRevision: a.revision,
        expectedPreviewDigest: prevA.previewDigest,
        confirmationNonce: prevA.confirmationNonce,
        playerConfirmedExternalBackup: true,
        actor: "cli_player",
      });
      const committedShaA = sha256File(mcaA);

      const srcTxDir = path.join(homeDir, "projects", a.projectId, "world_backups", recA.txId);
      const dstTxDir = path.join(homeDir, "projects", b.projectId, "world_backups", recA.txId);
      fs.cpSync(srcTxDir, dstTxDir, { recursive: true });

      // Attempting rollback OR recover on Project B using Project A's copied journal MUST throw JOURNAL_PROJECT_MISMATCH!
      await assert.rejects(
        () => store.rollbackWorldWriteBack({ projectId: b.projectId, txId: recA.txId, actor: "cli_player" }),
        /JOURNAL_PROJECT_MISMATCH/,
      );
      await assert.rejects(
        () => store.recoverWorldWriteBack({ projectId: b.projectId, txId: recA.txId, actor: "cli_player" }),
        /JOURNAL_PROJECT_MISMATCH/,
      );
      assert.equal(sha256File(mcaA), committedShaA, "Project A's .mca MUST NOT be rolled back by Project B!");
      assert.equal(sha256File(mcaB), origShaB, "Project B's .mca MUST NOT be modified!");
      fs.rmSync(dstTxDir, { recursive: true, force: true });

      // 2. Crash Project B at `staged`, copy Project B dir to `homeDirCopy`, run recover in copy -> MUST throw JOURNAL_PROJECT_MISMATCH & leave original staged temp file untouched!
      const prevB = await store.previewWorldWriteBack({ projectId: b.projectId, expectedRevision: b.revision, actor: "cli_player" });
      await assert.rejects(
        () =>
          store.commitWorldWriteBack({
            projectId: b.projectId,
            expectedRevision: b.revision,
            expectedPreviewDigest: prevB.previewDigest,
            confirmationNonce: prevB.confirmationNonce,
            playerConfirmedExternalBackup: true,
            actor: "cli_player",
            _debugFaultInjection: "crash_after_staged",
          }),
        /DEBUG_SIMULATED_CRASH:.*:staged/,
      );
      const stagedTxId = store.getWorldWriteBackStatus(b.projectId).pendingTransactions[0]!.txId;
      const stagedTmpFile = path.join(worldB, "region", `r.0.0.mca.rb_tmp_${stagedTxId}`);
      assert.equal(fs.existsSync(stagedTmpFile), true);

      fs.cpSync(path.join(homeDir, "projects", b.projectId), path.join(homeDirCopy, "projects", b.projectId), {
        recursive: true,
      });
      const copyStore = new ProjectStore({ homeDir: homeDirCopy, disableBrowserRender: true });
      try {
        await assert.rejects(
          () => copyStore.recoverWorldWriteBack({ projectId: b.projectId, txId: stagedTxId, actor: "cli_player" }),
          /JOURNAL_PROJECT_MISMATCH/,
        );
        assert.equal(
          fs.existsSync(stagedTmpFile),
          true,
          "Copied project dir MUST NOT delete original transaction's staged file!",
        );
      } finally {
        await copyStore.close();
      }

      // 3. P1-12 Truncated `journal.json` (41 bytes) MUST surface as blocking `manual_intervention_required` and block commits & deleteProject!
      const jPathB = path.join(homeDir, "projects", b.projectId, "world_backups", stagedTxId, "journal.json");
      const origJournalContent = fs.readFileSync(jPathB);
      fs.writeFileSync(jPathB, origJournalContent.subarray(0, 41));

      const corruptStatus = store.getWorldWriteBackStatus(b.projectId);
      assert.equal(corruptStatus.hasPendingRecovery, true);
      assert.equal(corruptStatus.pendingTransactions[0]!.phase, "manual_intervention_required");
      assert.match(String(corruptStatus.pendingTransactions[0]!.lastError), /CORRUPT_OR_TRUNCATED_JOURNAL/);

      await assert.rejects(
        () => store.deleteProject(b.projectId, "webui"),
        /PROJECT_HAS_PENDING_WRITEBACK_TX/,
      );
      const corruptRec = await store.recoverWorldWriteBack({
        projectId: b.projectId,
        txId: stagedTxId,
        actor: "cli_player",
      });
      assert.equal(corruptRec.finalPhase, "manual_intervention_required");
      assert.equal(fs.existsSync(stagedTmpFile), true, "Corrupt journal recovery must not delete evidence");
    } finally {
      await store.close();
    }
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(homeDirCopy, { recursive: true, force: true });
    fs.rmSync(worldA, { recursive: true, force: true });
    fs.rmSync(worldB, { recursive: true, force: true });
  }
});

test("P0-03: dual ProjectStore cross-process lock & optimistic revision guard prevent stale commit from clobbering newer zoneRules/approval", async () => {
  const homeDir = makeTempDir("rb_d1_p003_home_");
  const worldDir = makeTempDir("rb_d1_p003_world_");
  try {
    const { bounds, mcaPath } = await createSyntheticWorld12111(worldDir);
    const origSha = sha256File(mcaPath);

    const storeA = new ProjectStore({ homeDir, disableBrowserRender: true });
    const storeB = new ProjectStore({ homeDir, disableBrowserRender: true });
    try {
      const { projectId, revision } = await setupApprovedWorldProject(homeDir, worldDir, bounds, { store: storeA });
      const prevA = await storeA.previewWorldWriteBack({
        projectId,
        expectedRevision: revision,
        actor: "cli_player",
      });
      assert.equal(prevA.eligible, true);

      // Case 1: storeB commits a new player protection rule (rev -> rev+1, invalidating approval) BEFORE storeA commits rev
      const confB = await storeB.configureProject({
        projectId,
        expectedRevision: revision,
        actor: "webui",
        patch: {
          zoneRules: [
            {
              id: "player_lock_1_1_1",
              label: "Do Not Touch (1,1,1)",
              bounds: { min: { x: 1, y: 1, z: 1 }, max: { x: 1, y: 1, z: 1 } },
              intensity: "locked",
            },
          ],
        },
      });
      assert.equal(confB.state.record.revision, revision + 1);
      assert.equal(confB.state.record.zoneRules.length, 1);

      await assert.rejects(
        () =>
          storeA.commitWorldWriteBack({
            projectId,
            expectedRevision: revision,
            expectedPreviewDigest: prevA.previewDigest,
            confirmationNonce: prevA.confirmationNonce,
            playerConfirmedExternalBackup: true,
            actor: "cli_player",
          }),
        /CONFLICT_REVISION_STALE/,
      );
      assert.equal(sha256File(mcaPath), origSha, "Stale storeA MUST NOT write .mca after storeB locked a zone!");
      const persisted = storeB.getPersistedProject(projectId);
      assert.equal(persisted.record.revision, revision + 1);
      assert.equal(persisted.record.zoneRules.length, 1, "Newer player protection rule MUST NOT be clobbered!");
      assert.ok(persisted.approvalBinding?.invalidatedReason, "Invalidated approval marker MUST survive!");

      // Case 2: True concurrent race between storeA (commit) and storeB (configureProject) at the SAME revision -> cross-process `.project.lock` serializes them so EXACTLY ONE wins and ZERO updates are lost!
      // Clear (1,1,1) lock first so the build passes audit/promises and can be approved for the true concurrent race
      const cleared = await storeA.configureProject({
        projectId,
        expectedRevision: persisted.record.revision,
        actor: "webui",
        patch: { zoneRules: [] },
      });
      const apprRace = await storeA.approveDelivery({
        projectId,
        expectedRevision: cleared.state.record.revision,
        actor: "cli_player",
      });
      const revForRace = apprRace.syncHeader.currentRevision;
      const prevRace = await storeA.previewWorldWriteBack({
        projectId,
        expectedRevision: revForRace,
        actor: "cli_player",
      });
      assert.equal(prevRace.eligible, true);

      const [resA, resB] = await Promise.allSettled([
        storeA.commitWorldWriteBack({
          projectId,
          expectedRevision: revForRace,
          expectedPreviewDigest: prevRace.previewDigest,
          confirmationNonce: prevRace.confirmationNonce,
          playerConfirmedExternalBackup: true,
          actor: "cli_player",
        }),
        storeB.configureProject({
          projectId,
          expectedRevision: revForRace,
          actor: "webui",
          patch: {
            zoneRules: [
              {
                id: "race_lock_1_1_1",
                label: "Race Lock",
                bounds: { min: { x: 1, y: 1, z: 1 }, max: { x: 1, y: 1, z: 1 } },
                intensity: "locked",
              },
            ],
          },
        }),
      ]);

      // Exactly one succeeds and the other gets CONFLICT_REVISION_STALE (never silent lost-update!)
      assert.notEqual(resA.status, resB.status, `Expected strict mutual exclusion (1 fulfilled, 1 rejected), got A=${resA.status}, B=${resB.status}`);
      const finalState = storeA.getPersistedProject(projectId);
      assert.equal(finalState.record.revision, revForRace + 1);
      if (resB.status === "fulfilled") {
        assert.equal(finalState.record.zoneRules.length, 1);
        assert.equal(sha256File(mcaPath), origSha);
      } else {
        assert.notEqual(sha256File(mcaPath), origSha);
      }
    } finally {
      await storeA.close();
      await storeB.close();
    }
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("D1 Gate 3 + P0-04 + P0-05 + P1-14: crash drills, 3rd-version preservation, missing-target wx create, single-read rollback, rolling_back resume & post-commit warning separation", async () => {
  const homeDir = makeTempDir("rb_d1_crash_home_");
  const worldDir = makeTempDir("rb_d1_crash_world_");
  try {
    const { bounds, mcaPath } = await createSyntheticWorld12111(worldDir);
    const origSha = sha256File(mcaPath);
    const thirdVersionBytes = await buildHouseRegionBytes({
      extraBlock: { x: 4, y: 65, z: 4, blockId: "minecraft:gold_block" },
    });
    const thirdVersionSha = crypto.createHash("sha256").update(thirdVersionBytes).digest("hex");

    const { store, projectId, revision } = await setupApprovedWorldProject(homeDir, worldDir, bounds);
    let curRev = revision;
    const ensureApproved = async () => {
      const st = store.getPersistedProject(projectId);
      curRev = st.record.revision;
      const p = await store.previewWorldWriteBack({ projectId, expectedRevision: curRev, actor: "cli_player" });
      if (!p.eligible && p.blockers.some((b) => b.code.startsWith("APPROVAL_BINDING_INVALID"))) {
        const appr = await store.approveDelivery({ projectId, expectedRevision: curRev, actor: "cli_player" });
        curRev = appr.syncHeader.currentRevision;
        return await store.previewWorldWriteBack({ projectId, expectedRevision: curRev, actor: "cli_player" });
      }
      return p;
    };

    try {
      // Drill A: Crash after `staged` -> blocks new commits & deleteProject -> explicit txId recover -> `aborted`
      const p1 = await ensureApproved();
      assert.equal(p1.eligible, true);
      await assert.rejects(
        () =>
          store.commitWorldWriteBack({
            projectId,
            expectedRevision: curRev,
            expectedPreviewDigest: p1.previewDigest,
            confirmationNonce: p1.confirmationNonce,
            playerConfirmedExternalBackup: true,
            actor: "cli_player",
            _debugFaultInjection: "crash_after_staged",
          }),
        /DEBUG_SIMULATED_CRASH:.*:staged/,
      );
      const stA = store.getWorldWriteBackStatus(projectId);
      assert.equal(stA.hasPendingRecovery, true);
      const txA = stA.pendingTransactions[0]!.txId;
      assert.equal(stA.pendingTransactions[0]!.phase, "staged");

      await assert.rejects(() => store.deleteProject(projectId, "webui"), /PROJECT_HAS_PENDING_WRITEBACK_TX/);
      await assert.rejects(
        () =>
          store.commitWorldWriteBack({
            projectId,
            expectedRevision: curRev,
            expectedPreviewDigest: p1.previewDigest,
            playerConfirmedExternalBackup: true,
            actor: "cli_player",
          }),
        /PENDING_WRITEBACK_TX_REQUIRES_RECOVERY/,
      );

      const recA = await store.recoverWorldWriteBack({ projectId, txId: txA, actor: "cli_player" });
      assert.equal(recA.finalPhase, "aborted");
      assert.equal(sha256File(mcaPath), origSha);
      assert.deepEqual(fs.readdirSync(path.join(worldDir, "region")), ["r.0.0.mca"]);

      // Drill B: Post-replace target corruption -> automatic in-lock rollback restores original byte-for-byte!
      const p2 = await ensureApproved();
      await assert.rejects(
        () =>
          store.commitWorldWriteBack({
            projectId,
            expectedRevision: curRev,
            expectedPreviewDigest: p2.previewDigest,
            confirmationNonce: p2.confirmationNonce,
            playerConfirmedExternalBackup: true,
            actor: "cli_player",
            _debugFaultInjection: "corrupt_target_after_swap",
          }),
        /POST_REPLACE_VERIFY_FAILED/,
      );
      assert.equal(sha256File(mcaPath), origSha, "Auto in-lock rollback must restore original .mca");
      assert.equal(store.getWorldWriteBackStatus(projectId).hasPendingRecovery, false);

      // Drill C + P0-05 Row 1: Crash right after swap (`replacing`) AND durable backup moved aside while sameVolBackupPath intact -> recover repairs durable backup, marks `committed`, AND rollback succeeds!
      const p3 = await ensureApproved();
      await assert.rejects(
        () =>
          store.commitWorldWriteBack({
            projectId,
            expectedRevision: curRev,
            expectedPreviewDigest: p3.previewDigest,
            confirmationNonce: p3.confirmationNonce,
            playerConfirmedExternalBackup: true,
            actor: "cli_player",
            _debugFaultInjection: "crash_after_replacing_after_swap",
          }),
        /DEBUG_SIMULATED_CRASH:.*:replacing_after_swap/,
      );
      const txC = store.getWorldWriteBackStatus(projectId).pendingTransactions[0]!.txId;
      const durableBackupC = path.join(homeDir, "projects", projectId, "world_backups", txC, "backup_r.0.0.mca");
      fs.renameSync(durableBackupC, `${durableBackupC}.quarantine`);
      const recC = await store.recoverWorldWriteBack({ projectId, txId: txC, actor: "cli_player" });
      assert.equal(recC.finalPhase, "committed");
      assert.equal(fs.existsSync(durableBackupC), true, "Recover MUST repair durable backup from sameVolBackupPath before deleting it!");
      assert.equal(sha256File(durableBackupC), origSha);

      // Now test P0-05 single-read rollback + `rolling_back` resume!
      // Sub-drill C1: crash_after_rolling_back_before_swap -> recover resumes rollback cleanly!
      await assert.rejects(
        () =>
          store.rollbackWorldWriteBack({
            projectId,
            txId: txC,
            actor: "cli_player",
            _debugFaultInjection: "crash_after_rolling_back_before_swap",
          }),
        /DEBUG_SIMULATED_CRASH:.*:rolling_back_before_swap/,
      );
      assert.equal(store.getWorldWriteBackStatus(projectId).pendingTransactions[0]!.phase, "rolling_back");
      await assert.rejects(() => store.deleteProject(projectId, "webui"), /PROJECT_HAS_PENDING_WRITEBACK_TX/);
      const recRollback = await store.recoverWorldWriteBack({ projectId, txId: txC, actor: "cli_player" });
      assert.equal(recRollback.finalPhase, "rolled_back");
      assert.equal(sha256File(mcaPath), origSha);
      // Restore base & activeIteration manually via rollback metadata or re-sync for next drills:
      // Since recover finalized rolled_back after commit had advanced baseline, re-create clean project for Drills D-G
    } finally {
      await store.close();
    }

    // Fresh project on same worldDir (now back at origSha) for Drills D, E, F, G, H!
    const { store: store2, projectId: pid2, revision: rev2Init } = await setupApprovedWorldProject(
      homeDir,
      worldDir,
      bounds,
    );
    let rev2 = rev2Init;
    try {
      // Drill D (P0-04): Missing-target exclusive create (`openSync("wx")`) refuses to overwrite newly reappeared 3rd version!
      const p4 = await store2.previewWorldWriteBack({ projectId: pid2, expectedRevision: rev2, actor: "cli_player" });
      await assert.rejects(
        () =>
          store2.commitWorldWriteBack({
            projectId: pid2,
            expectedRevision: rev2,
            expectedPreviewDigest: p4.previewDigest,
            confirmationNonce: p4.confirmationNonce,
            playerConfirmedExternalBackup: true,
            actor: "cli_player",
            _debugFaultInjection: "crash_after_replacing_before_swap",
          }),
        /DEBUG_SIMULATED_CRASH:.*:replacing_before_swap/,
      );
      const txD = store2.getWorldWriteBackStatus(pid2).pendingTransactions[0]!.txId;
      fs.rmSync(mcaPath);
      const recDReappear = await store2.recoverWorldWriteBack({
        projectId: pid2,
        txId: txD,
        actor: "cli_player",
        _debugHooks: {
          onBeforeMissingTargetRestoreCreate: (targetPath) => {
            fs.writeFileSync(targetPath, thirdVersionBytes);
          },
        },
      });
      assert.equal(recDReappear.finalPhase, "manual_intervention_required");
      assert.equal(sha256File(mcaPath), thirdVersionSha, "Exclusive wx restore MUST NEVER overwrite reappeared 3rd version!");

      // Reset mcaPath missing to verify normal missing-target recovery STILL restores origSha cleanly!
      fs.rmSync(mcaPath);
      const recDOk = await store2.recoverWorldWriteBack({ projectId: pid2, txId: txD, actor: "cli_player" });
      assert.equal(recDOk.finalPhase, "rolled_back");
      assert.equal(sha256File(mcaPath), origSha);

      // Drill E (P0-04): 3rd version slips in right after `replacing` journal persisted (before swap) -> preserved & never overwritten!
      const p5 = await store2.previewWorldWriteBack({ projectId: pid2, expectedRevision: rev2, actor: "cli_player" });
      await assert.rejects(
        () =>
          store2.commitWorldWriteBack({
            projectId: pid2,
            expectedRevision: rev2,
            expectedPreviewDigest: p5.previewDigest,
            confirmationNonce: p5.confirmationNonce,
            playerConfirmedExternalBackup: true,
            actor: "cli_player",
            _debugHooks: {
              onAfterReplacingBeforeSwap: ({ targetMcaPath }) => {
                fs.writeFileSync(targetMcaPath, thirdVersionBytes);
              },
            },
          }),
        /THIRD_VERSION_DETECTED_BEFORE_SWAP/,
      );
      assert.equal(sha256File(mcaPath), thirdVersionSha, "3rd version inserted before swap MUST survive untouched!");
      const txE = store2.getWorldWriteBackStatus(pid2).pendingTransactions[0]!.txId;
      // Restore origSha and recover txE to clear pending state for Drill F
      fs.writeFileSync(mcaPath, fs.readFileSync(path.join(homeDir, "projects", pid2, "world_backups", txE, "backup_r.0.0.mca")));
      const recEClear = await store2.recoverWorldWriteBack({ projectId: pid2, txId: txE, actor: "cli_player" });
      assert.equal(recEClear.finalPhase, "aborted");

      // Drill F (P0-04): Valid 3rd version slips in AFTER swap before live verify -> NOT overwritten by auto-rollback!
      const p6 = await store2.previewWorldWriteBack({ projectId: pid2, expectedRevision: rev2, actor: "cli_player" });
      await assert.rejects(
        () =>
          store2.commitWorldWriteBack({
            projectId: pid2,
            expectedRevision: rev2,
            expectedPreviewDigest: p6.previewDigest,
            confirmationNonce: p6.confirmationNonce,
            playerConfirmedExternalBackup: true,
            actor: "cli_player",
            _debugHooks: {
              onAfterSwapBeforeVerify: ({ targetMcaPath }) => {
                fs.writeFileSync(targetMcaPath, thirdVersionBytes);
              },
            },
          }),
        /THIRD_VERSION_DETECTED_AFTER_SWAP/,
      );
      assert.equal(sha256File(mcaPath), thirdVersionSha, "Valid 3rd version after swap MUST NOT be clobbered by auto-rollback!");
      const txF = store2.getWorldWriteBackStatus(pid2).pendingTransactions[0]!.txId;
      fs.writeFileSync(mcaPath, fs.readFileSync(path.join(homeDir, "projects", pid2, "world_backups", txF, "backup_r.0.0.mca")));
      await store2.recoverWorldWriteBack({ projectId: pid2, txId: txF, actor: "cli_player" });

      // Drill G (P0-05 + P1-14): Post-commit metadata refresh failure NEVER throws "commit failed", AND single-read rollback ignores post-read backup corruption!
      const p7 = await store2.previewWorldWriteBack({ projectId: pid2, expectedRevision: rev2, actor: "cli_player" });
      const rec7 = await store2.commitWorldWriteBack({
        projectId: pid2,
        expectedRevision: rev2,
        expectedPreviewDigest: p7.previewDigest,
        confirmationNonce: p7.confirmationNonce,
        playerConfirmedExternalBackup: true,
        actor: "cli_player",
        _debugFaultInjection: "fail_post_commit_state_save",
      });
      assert.equal(rec7.phase, "committed");
      assert.match(String(rec7.postCommitWarning), /POST_COMMIT_METADATA_REFRESH_FAILED/);

      // Single-read rollback: even if backup file is corrupted to 41 bytes AFTER single-read verification, rollback STILL writes exact verified origSha!
      const rbSingleRead = await store2.rollbackWorldWriteBack({
        projectId: pid2,
        txId: rec7.txId,
        actor: "cli_player",
        _debugHooks: {
          onRollbackAfterReadBeforeSwap: ({ backupMcaPath }) => {
            fs.writeFileSync(backupMcaPath, Buffer.alloc(41, 0xaa));
          },
        },
      });
      assert.equal(rbSingleRead.restoredSha256, origSha);
      assert.equal(sha256File(mcaPath), origSha, "Single-read rollback MUST restore verified buffer, NEVER 41 corrupt bytes!");
    } finally {
      await store2.close();
    }
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("P0-08: rollback rejects single-player Pos AABB collision (exact & edge-overlapping) and level.dat DataVersion mismatch", async () => {
  const homeDir = makeTempDir("rb_d1_p008_home_");
  const worldDir = makeTempDir("rb_d1_p008_world_");
  try {
    const { bounds, mcaPath } = await createSyntheticWorld12111(worldDir);
    const origSha = sha256File(mcaPath);

    // Demolish 2 wall blocks at local (1,1,1) & (1,2,1) -> world (2,65,2) & (2,66,2)
    const { store, projectId, revision } = await setupApprovedWorldProject(homeDir, worldDir, bounds, {
      scriptSource: `
        export function renovate(ctx) {
          ctx.inGroup("doorway", () => {
            ctx.set(1, 1, 1, "minecraft:air");
            ctx.set(1, 2, 1, "minecraft:air");
          }, "Cut doorway opening");
        }
      `,
    });
    try {
      const prev = await store.previewWorldWriteBack({ projectId, expectedRevision: revision, actor: "cli_player" });
      assert.equal(prev.eligible, true, JSON.stringify(prev.blockers));
      const rec = await store.commitWorldWriteBack({
        projectId,
        expectedRevision: revision,
        expectedPreviewDigest: prev.previewDigest,
        confirmationNonce: prev.confirmationNonce,
        playerConfirmedExternalBackup: true,
        actor: "cli_player",
      });
      const committedSha = sha256File(mcaPath);

      // 1. Player standing directly in opening (2.5, 65.0, 2.5) -> rollback MUST reject!
      await writeSyntheticLevelDat(worldDir, { playerPos: [2.5, 65.0, 2.5], playerDimension: "minecraft:overworld" });
      await assert.rejects(
        () => store.rollbackWorldWriteBack({ projectId, txId: rec.txId, actor: "cli_player" }),
        /ROLLBACK_PLAYER_POSITION_CONFLICT/,
      );
      assert.equal(sha256File(mcaPath), committedSha);

      // 2. Player edge-overlapping into (2,65,2) from X=1.8 (half-width 0.30 -> 2.10!) -> rollback MUST reject!
      await writeSyntheticLevelDat(worldDir, { playerPos: [1.8, 65.0, 2.5], playerDimension: "minecraft:overworld" });
      await assert.rejects(
        () => store.rollbackWorldWriteBack({ projectId, txId: rec.txId, actor: "cli_player" }),
        /ROLLBACK_PLAYER_POSITION_CONFLICT/,
      );
      assert.equal(sha256File(mcaPath), committedSha);

      // 3. Player moved clear (4.5, 65.0, 4.5), BUT level.dat upgraded to DataVersion 4903 -> rollback MUST reject!
      await writeSyntheticLevelDat(worldDir, {
        dataVersion: 4903,
        versionId: 4903,
        playerPos: [4.5, 65.0, 4.5],
        playerDimension: "minecraft:overworld",
      });
      await assert.rejects(
        () => store.rollbackWorldWriteBack({ projectId, txId: rec.txId, actor: "cli_player" }),
        /LEVEL_DAT_VERSION_MISMATCH/,
      );
      assert.equal(sha256File(mcaPath), committedSha);

      // 4. Restore level.dat DataVersion 4671 with player clear -> rollback SUCCEEDS!
      await writeSyntheticLevelDat(worldDir, {
        dataVersion: 4671,
        versionId: 4671,
        playerPos: [4.5, 65.0, 4.5],
        playerDimension: "minecraft:overworld",
      });
      const rbOk = await store.rollbackWorldWriteBack({ projectId, txId: rec.txId, actor: "cli_player" });
      assert.equal(rbOk.restoredSha256, origSha);
      assert.equal(sha256File(mcaPath), origSha);
    } finally {
      await store.close();
    }
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("P1-09: deterministic reconcile_live digest, Round-2 edit after commit, cave_air/void_air zero false drift, survival progress sync & independent history", async () => {
  const homeDir = makeTempDir("rb_d1_p109_home_");
  const worldDir = makeTempDir("rb_d1_p109_world_");
  const caveWorldDir = makeTempDir("rb_d1_p109_cave_");
  const survWorldDir = makeTempDir("rb_d1_p109_surv_");
  try {
    // 1. Repeated `reconcile_live` returns identical timestamp-free `liveSiteDigest`!
    const { bounds, mcaPath } = await createSyntheticWorld12111(worldDir);
    const { store, projectId, revision } = await setupApprovedWorldProject(homeDir, worldDir, bounds);
    try {
      const rec1 = await store.reconcileLiveSite({ projectId });
      await new Promise((r) => setTimeout(r, 25));
      const rec2 = await store.reconcileLiveSite({ projectId });
      assert.equal(
        rec1.liveSiteDigest,
        rec2.liveSiteDigest,
        "Repeated reconcile_live calls MUST produce identical timestamp-free liveSiteDigest!",
      );

      // 2. History independence: Iter #1 changes 32 wall blocks; Iter #2 hides `walls` group -> Iter #1 STILL shows 32!
      const hidden = await store.manageGroups({
        projectId,
        action: "toggle",
        groupId: "walls",
        decision: "temporarily_hidden",
        expectedRevision: revision,
        actor: "webui",
      });
      const revAfterHide = (hidden.syncHeader as { currentRevision: number }).currentRevision;
      const iter2 = await store.applyScript({
        projectId,
        expectedRevision: revAfterHide,
        actor: "cli_player",
        summary: "Iter 2 with walls hidden",
        skipRender: true,
        scriptSource: `
          export function renovate(ctx) {
            ctx.inGroup("walls", () => {
              ctx.set(1, 1, 1, "minecraft:stone_bricks");
            });
          }
        `,
      });
      assert.equal(iter2.ok, true);
      const hist1BeforeRebase = await store.inspectHistoricalIterationReadOnly(projectId, 1);
      assert.equal(hist1BeforeRebase.diffChangedCount, 32, "Iter #1 MUST remain 32 blocks even when Iter #2 hides `walls`!");
      assert.ok(hist1BeforeRebase.enabledGroupIds.includes("walls"));

      // Restore Iter #1 and un-hide `walls` so we can commit Round 1!
      const rbHist = await store.getScriptHistory({
        projectId,
        action: "rollback",
        iteration: 1,
        expectedRevision: iter2.syncHeader.currentRevision,
        actor: "webui",
      });
      const unhidden = await store.manageGroups({
        projectId,
        action: "toggle",
        groupId: "walls",
        decision: "enabled",
        expectedRevision: (rbHist.syncHeader as { currentRevision: number }).currentRevision,
        actor: "webui",
      });
      const apprR1 = await store.approveDelivery({
        projectId,
        expectedRevision: (unhidden.syncHeader as { currentRevision: number }).currentRevision,
        actor: "cli_player",
      });
      const revR1 = apprR1.syncHeader.currentRevision;
      const prevR1 = await store.previewWorldWriteBack({ projectId, expectedRevision: revR1, actor: "cli_player" });
      assert.equal(prevR1.eligible, true);
      const commitR1 = await store.commitWorldWriteBack({
        projectId,
        expectedRevision: revR1,
        expectedPreviewDigest: prevR1.previewDigest,
        confirmationNonce: prevR1.confirmationNonce,
        playerConfirmedExternalBackup: true,
        actor: "cli_player",
      });
      assert.equal(commitR1.phase, "committed");

      // 3. Round-2 edit after commit: edit 1 floor block -> NOT blocked by our own 32 committed wall blocks!
      const revAfterCommit = store.getPersistedProject(projectId).record.revision;
      const iterR2 = await store.applyScript({
        projectId,
        expectedRevision: revAfterCommit,
        actor: "cli_player",
        summary: "Round 2: upgrade 1 floor block",
        skipRender: true,
        scriptSource: `
          export function renovate(ctx) {
            ctx.inGroup("floor_accent", () => {
              ctx.set(3, 0, 3, "minecraft:polished_andesite");
            }, "Upgrade center floor block");
          }
        `,
      });
      assert.equal(iterR2.ok, true);
      const apprR2 = await store.approveDelivery({
        projectId,
        expectedRevision: iterR2.syncHeader.currentRevision,
        actor: "cli_player",
      });
      const prevR2 = await store.previewWorldWriteBack({
        projectId,
        expectedRevision: apprR2.syncHeader.currentRevision,
        actor: "cli_player",
      });
      assert.equal(prevR2.eligible, true, `Round 2 preview MUST succeed without LIVE_WORLD_DRIFT_DETECTED: ${JSON.stringify(prevR2.blockers)}`);
      assert.equal(prevR2.netChangedVoxels, 1);
      const commitR2 = await store.commitWorldWriteBack({
        projectId,
        expectedRevision: apprR2.syncHeader.currentRevision,
        expectedPreviewDigest: prevR2.previewDigest,
        confirmationNonce: prevR2.confirmationNonce,
        playerConfirmedExternalBackup: true,
        actor: "cli_player",
      });
      assert.equal(commitR2.phase, "committed");

      const afterR2 = await extractWorldWindowToIr(worldDir, bounds);
      const palR2 = afterR2.ir.palette.map((p) => p.blockId);
      assert.ok(palR2.includes("minecraft:stone_bricks"), "Round-1 walls preserved");
      assert.ok(palR2.includes("minecraft:polished_andesite"), "Round-2 floor applied");

      // Cold-restart history independence: fresh ProjectStore STILL views Iter #1 as 32 blocks after rebases!
      const coldStore = new ProjectStore({ homeDir, disableBrowserRender: true });
      try {
        const hist1AfterColdRestart = await coldStore.inspectHistoricalIterationReadOnly(projectId, 1);
        assert.equal(hist1AfterColdRestart.diffChangedCount, 32, "Cold restart MUST still view Iter #1 as 32 blocks!");
      } finally {
        await coldStore.close();
      }

      // 4. `cave_air` / `void_air` world: ZERO false LIVE_WORLD_DRIFT_DETECTED on preview & commit!
      const { bounds: caveBounds } = await createSyntheticWorld12111(caveWorldDir, { airBlockId: "minecraft:cave_air" });
      const caveProj = await setupApprovedWorldProject(homeDir, caveWorldDir, caveBounds, {
        store,
        displayName: "CaveAirHouse",
      });
      const cavePrev = await store.previewWorldWriteBack({
        projectId: caveProj.projectId,
        expectedRevision: caveProj.revision,
        actor: "cli_player",
      });
      assert.equal(cavePrev.eligible, true, `cave_air world MUST NOT trigger false drift: ${JSON.stringify(cavePrev.blockers)}`);
      const caveCommit = await store.commitWorldWriteBack({
        projectId: caveProj.projectId,
        expectedRevision: caveProj.revision,
        expectedPreviewDigest: cavePrev.previewDigest,
        confirmationNonce: cavePrev.confirmationNonce,
        playerConfirmedExternalBackup: true,
        actor: "cli_player",
      });
      assert.equal(caveCommit.phase, "committed");

      // 5. Survival progress sync: player builds 16 of 32 planned stone_bricks in game (0 hand-edits!) -> acceptLiveHandEdits(positions: [], syncCompletedProgress: true) refreshes remaining BOM to 16!
      const { bounds: survBounds, mcaPath: survMca } = await createSyntheticWorld12111(survWorldDir);
      const survProj = await setupApprovedWorldProject(homeDir, survWorldDir, survBounds, {
        store,
        buildProfile: "survival_base",
        displayName: "SurvivalProgressHouse",
      });
      // Replace exactly the y=65 perimeter layer (16 of 32 oak_planks wall blocks) with stone_bricks in live .mca!
      const halfBuiltBytes = await buildHouseRegionBytes({
        wallOverride: (_x, y, _z) => (y === 65 ? "minecraft:stone_bricks" : null),
      });
      fs.writeFileSync(survMca, halfBuiltBytes);

      const survRec = await store.reconcileLiveSite({ projectId: survProj.projectId });
      assert.equal(survRec.summary.builtAsPlannedCount, 16);
      assert.equal(survRec.summary.unbuiltPendingCount, 16);
      assert.equal(survRec.protectedHandEditPositions.length, 0);

      const synced = await store.acceptLiveHandEdits({
        projectId: survProj.projectId,
        expectedRevision: survProj.revision,
        expectedLiveSiteDigest: survRec.liveSiteDigest,
        positions: [],
        syncCompletedProgress: true,
        actor: "webui",
      });
      assert.equal(synced.rebased, true);
      assert.equal(synced.syncedCompletedCount, 16);
      const brickNet = synced.remainingBom?.netPlace.find((e) => e.blockId === "minecraft:stone_bricks");
      assert.equal(brickNet?.count, 16, "Remaining BOM MUST drop from 32 to 16 after syncing 16 built blocks!");
    } finally {
      await store.close();
    }
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(worldDir, { recursive: true, force: true });
    fs.rmSync(caveWorldDir, { recursive: true, force: true });
    fs.rmSync(survWorldDir, { recursive: true, force: true });
  }
});

test("P0-06 + P1-10 + P1-11 + P1-12: REST auth/recover validation, MCP tools/list===9, exportDelivery blocks worldDir, CLI flag checks & WorldAvailabilityState cross-project aggregation + SSE", async () => {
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
    const { bounds, mcaPath } = await createSyntheticWorld12111(worldDir);
    const origSha = sha256File(mcaPath);

    // Create TWO projects (projA, projB) bound to the SAME physical worldDir!
    const projA = await setupApprovedWorldProject(homeDir, worldDir, bounds, {
      store: server.store,
      displayName: "SharedWorldA",
    });
    const projB = await setupApprovedWorldProject(homeDir, worldDir, bounds, {
      store: server.store,
      displayName: "SharedWorldB",
    });

    // 1. P1-10: Actual MCP `tools/list` MUST equal 9 with ZERO write-back tools!
    const mcpTransport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp?client=test`));
    const mcpClient = new Client({ name: "d1-audit-test", version: "1.0.0" });
    await mcpClient.connect(mcpTransport);
    try {
      const listed = await mcpClient.listTools();
      assert.equal(listed.tools.length, 9, `Expected exactly 9 MCP tools, got ${listed.tools.length}: ${listed.tools.map((t) => t.name).join(",")}`);
      for (const t of listed.tools) {
        assert.ok(!/writeback|world_commit|world_recover|world_rollback/i.test(t.name));
      }
    } finally {
      await mcpClient.close();
    }

    // 2. P1-10: `exportDelivery` MUST block outputPath resolving inside ANY linked project's worldDir!
    await assert.rejects(
      () =>
        server.store.exportDelivery({
          projectId: projA.projectId,
          expectedRevision: projA.revision,
          outputPath: path.join(worldDir, "sneaky_note.litematic"),
        }),
      /EXPORT_PROTECTED_WORLD_DIR/,
    );

    // 3. Unauthenticated POST MUST be 403; P0-06 recover MUST reject missing/non-string `txId` (e.g. `17`) with 400!
    const unauth = await fetch(`${baseUrl}/api/projects/${projA.projectId}/world/writeback/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(unauth.status, 403);

    for (const badBody of [{}, { txId: 17 }, { txId: "" }, { txId: "   " }]) {
      const badRec = await fetch(`${baseUrl}/api/projects/${projA.projectId}/world/writeback/recover`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Renoblock-Player-Secret": server.cliPlayerSecret,
        },
        body: JSON.stringify(badBody),
      });
      assert.equal(badRec.status, 400, `Expected 400 for recover body ${JSON.stringify(badBody)}, got ${badRec.status}`);
    }

    // P1-11: Preview rejects non-integer string `expectedRevision` with 400!
    const badPrevRev = await fetch(`${baseUrl}/api/projects/${projA.projectId}/world/writeback/preview`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Renoblock-Player-Secret": server.cliPlayerSecret,
      },
      body: JSON.stringify({ expectedRevision: "3" }),
    });
    assert.equal(badPrevRev.status, 400);

    // P1-11: PREVIEW_DIGEST_MISMATCH MUST NEVER leak livePreviewDigest!
    const realPrevA = await server.store.previewWorldWriteBack({
      projectId: projA.projectId,
      expectedRevision: projA.revision,
      actor: "cli_player",
    });
    await assert.rejects(
      () =>
        server.store.commitWorldWriteBack({
          projectId: projA.projectId,
          expectedRevision: projA.revision,
          expectedPreviewDigest: "f".repeat(64),
          confirmationNonce: realPrevA.confirmationNonce,
          playerConfirmedExternalBackup: true,
          actor: "cli_player",
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.ok(!err.message.includes(realPrevA.previewDigest), "Error MUST NOT leak current livePreviewDigest!");
        return true;
      },
    );

    // 4. P1-11 CLI strict flag validation: `--dry-run=true --commit`, non-integer `--expected-revision`, empty `--tx`
    const runCliFail = async (args: string[]): Promise<string> => {
      try {
        await execFileAsync(process.execPath, [CLI_DIST_PATH, ...args], { timeout: 10_000 });
        assert.fail(`Expected CLI to fail for args: ${args.join(" ")}`);
      } catch (err) {
        const e = err as { stderr?: string; stdout?: string; message?: string };
        return `${e.stderr ?? ""}${e.stdout ?? ""}${e.message ?? ""}`;
      }
    };
    const conflictOut = await runCliFail([
      "world",
      "writeback",
      "--project",
      projA.projectId,
      "--dry-run=true",
      "--commit",
      "--confirm-backup",
      "--preview-digest",
      realPrevA.previewDigest,
      "--expected-revision",
      String(projA.revision),
      "--home",
      homeDir,
    ]);
    assert.match(conflictOut, /CLI_CONFLICTING_FLAGS/);
    assert.equal(sha256File(mcaPath), origSha, "--dry-run=true --commit MUST NOT modify .mca!");

    const badIntOut = await runCliFail([
      "world",
      "writeback",
      "--project",
      projA.projectId,
      "--dry-run",
      "--expected-revision=abc",
      "--home",
      homeDir,
    ]);
    assert.match(badIntOut, /CLI_INVALID_INTEGER/);

    const emptyTxOut = await runCliFail([
      "world",
      "recover",
      "--project",
      projA.projectId,
      "--tx",
      "--home",
      homeDir,
    ]);
    assert.match(emptyTxOut, /WRITEBACK_TX_ID_REQUIRED/);

    // 5. WorldAvailabilityState green/yellow/red aggregation across ProjA & ProjB + SSE `world.availability`!
    const avA1 = (await (await fetch(`${baseUrl}/api/projects/${projA.projectId}/world/availability`)).json()) as WorldAvailabilityState;
    const avB1 = (await (await fetch(`${baseUrl}/api/projects/${projB.projectId}/world/availability`)).json()) as WorldAvailabilityState;
    assert.equal(avA1.light, "green");
    assert.equal(avA1.reasonCode, "SAFE_TO_ENTER");
    assert.equal(avB1.light, "green");

    // External session.lock -> YELLOW on both projects (Windows live read probe)
    if (process.platform === "win32") {
      const extLock = await acquireWorldSessionLock(worldDir);
      try {
        const avYellow = (await (await fetch(`${baseUrl}/api/projects/${projB.projectId}/world/availability`)).json()) as WorldAvailabilityState;
        assert.equal(avYellow.light, "yellow");
        assert.equal(avYellow.reasonCode, "WORLD_LOCKED_EXTERNALLY");
      } finally {
        await extLock.release();
      }
    }

    // Subscribe to SSE `/api/events` to capture `world.availability` transitions!
    const sseController = new AbortController();
    const sseEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
    const sseRes = await fetch(`${baseUrl}/api/events`, { signal: sseController.signal });
    const sseReader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuf = "";
    const pumpSse = (async () => {
      try {
        while (true) {
          const { value, done } = await sseReader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          const frames = sseBuf.split("\n\n");
          sseBuf = frames.pop() ?? "";
          for (const frame of frames) {
            const evLine = frame.split("\n").find((l) => l.startsWith("event:"));
            const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
            if (evLine && dataLine) {
              sseEvents.push({
                event: evLine.slice(6).trim(),
                data: JSON.parse(dataLine.slice(5).trim()) as Record<string, unknown>,
              });
            }
          }
        }
      } catch {
        // aborted on cleanup
      }
    })();

    // Crash ProjA at `staged` -> BOTH ProjA and ProjB MUST immediately report RED `PENDING_RECOVERY`, AND ProjB preview is blocked!
    await assert.rejects(
      () =>
        server.store.commitWorldWriteBack({
          projectId: projA.projectId,
          expectedRevision: projA.revision,
          expectedPreviewDigest: realPrevA.previewDigest,
          confirmationNonce: realPrevA.confirmationNonce,
          playerConfirmedExternalBackup: true,
          actor: "cli_player",
          _debugFaultInjection: "crash_after_staged",
        }),
      /DEBUG_SIMULATED_CRASH:.*:staged/,
    );

    const statusA = (await (await fetch(`${baseUrl}/api/projects/${projA.projectId}/world/writeback/status`)).json()) as {
      hasPendingRecovery: boolean;
      pendingTransactions: Array<{ txId: string }>;
      availability: WorldAvailabilityState;
    };
    const avBRed = (await (await fetch(`${baseUrl}/api/projects/${projB.projectId}/world/availability`)).json()) as WorldAvailabilityState;
    assert.equal(statusA.hasPendingRecovery, true);
    const pendingTxIdA = statusA.pendingTransactions[0]!.txId;
    assert.equal(statusA.availability.light, "red");
    assert.equal(statusA.availability.reasonCode, "PENDING_RECOVERY");
    assert.equal(avBRed.light, "red", "Sibling project B on the SAME physical world MUST turn RED!");
    assert.ok(avBRed.pendingTxIds?.includes(pendingTxIdA));

    // ProjB preview MUST also block with PHYSICAL_WORLD_HAS_PENDING_WRITEBACK_TX!
    const prevBBlocked = await server.store.previewWorldWriteBack({
      projectId: projB.projectId,
      expectedRevision: projB.revision,
      actor: "cli_player",
    });
    assert.equal(prevBBlocked.eligible, false);
    assert.ok(prevBBlocked.blockers.some((b) => b.code === "PHYSICAL_WORLD_HAS_PENDING_WRITEBACK_TX"));

    // Recover ProjA -> BOTH ProjA & ProjB return to GREEN and SSE received `world.availability` events!
    const recRes = await fetch(`${baseUrl}/api/projects/${projA.projectId}/world/writeback/recover`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Renoblock-Player-Secret": server.cliPlayerSecret,
      },
      body: JSON.stringify({ txId: pendingTxIdA }),
    });
    assert.equal(recRes.status, 200);

    const avAGreen = (await (await fetch(`${baseUrl}/api/projects/${projA.projectId}/world/availability`)).json()) as WorldAvailabilityState;
    const avBGreen = (await (await fetch(`${baseUrl}/api/projects/${projB.projectId}/world/availability`)).json()) as WorldAvailabilityState;
    assert.equal(avAGreen.light, "green");
    assert.equal(avBGreen.light, "green");

    await new Promise((r) => setTimeout(r, 80));
    sseController.abort();
    await pumpSse;
    const avSse = sseEvents.filter((e) => e.event === "world.availability");
    assert.ok(avSse.length >= 2, `Expected >=2 world.availability SSE events, got ${avSse.length}`);
    assert.ok(
      avSse.some((e) => (e.data.payload as { light?: string })?.light === "red"),
      "SSE must emit red during commit/pending",
    );
    assert.ok(
      avSse.some((e) => (e.data.payload as { light?: string })?.light === "green"),
      "SSE must emit green once recovered",
    );
  } finally {
    await server.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});
