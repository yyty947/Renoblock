import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as NBT from "nbtify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  makeBlockState,
  voxelIndex,
  VoxelPresence,
  type CanonicalVoxelIR,
  type Size3,
  type VersionContext,
} from "@renoblock/contracts";
import {
  getBlockPhysics,
  gzipCompress,
  loadVersionSnapshot,
  MC_26_2_DATA_VERSION,
  readBlueprint,
  SUPPORTED_RENOVATION_DATA_VERSION,
  writeBlueprint,
} from "@renoblock/io";
import {
  compareSchematicsReadOnly,
  ExportFormatLossyBlockedError,
  ProjectStore,
  RenoblockDaemonServer,
} from "../index.js";

const DV_12111 = SUPPORTED_RENOVATION_DATA_VERSION; // 4671
const DV_262 = MC_26_2_DATA_VERSION; // 4903

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function resolveLocalRealFixture(fileName: string): string | null {
  const direct = path.resolve(process.cwd(), "temp/存档或建筑", fileName);
  if (fs.existsSync(direct)) return direct;
  const dotGit = path.resolve(process.cwd(), ".git");
  if (fs.existsSync(dotGit) && fs.statSync(dotGit).isFile()) {
    const text = fs.readFileSync(dotGit, "utf8").trim();
    const match = /^gitdir:\s*(.+)$/m.exec(text);
    if (match) {
      const gitDir = path.resolve(process.cwd(), match[1]!.trim());
      const mainRepo = path.resolve(gitDir, "../../..");
      const viaMain = path.resolve(mainRepo, "temp/存档或建筑", fileName);
      if (fs.existsSync(viaMain)) return viaMain;
    }
  }
  return null;
}

/** Programmatically discovers a real 26.2-only survival-obtainable full-cube solid block absent from 1.21.11. */
function discoverReal262OnlySolidBlock(): string {
  const snap12111 = loadVersionSnapshot(DV_12111);
  const snap262 = loadVersionSnapshot(DV_262);
  const onlyIn262 = Object.keys(snap262.blocks)
    .filter((id) => !(id in snap12111.blocks))
    .sort();
  assert.ok(onlyIn262.length > 0, "Expected authentic Java 26.2 snapshot to have blocks absent from 1.21.11");

  const fullCube = onlyIn262.find((id) => {
    const entry = snap262.blocks[id]!;
    if (Object.keys(entry.properties).length > 0) return false;
    if (id.endsWith("_slab") || id.endsWith("_stairs") || id.endsWith("_wall")) return false;
    const phys = getBlockPhysics(snap262, makeBlockState(id));
    return (
      phys.survivalClass === "A_NORMAL" &&
      phys.occludes &&
      phys.lightBlock === 15 &&
      phys.isRedstoneConductor &&
      phys.isFaceSturdyUp &&
      phys.isFaceSturdyDown &&
      phys.isFaceSturdySide &&
      !phys.flammable
    );
  });
  if (fullCube) return fullCube;

  const fallbackSolid = onlyIn262.find((id) => {
    const entry = snap262.blocks[id]!;
    if (Object.keys(entry.properties).length > 0) return false;
    const phys = getBlockPhysics(snap262, makeBlockState(id));
    return phys.survivalClass === "A_NORMAL" && !phys.isAir && !phys.isFluid && !phys.flammable;
  });
  assert.ok(fallbackSolid, `Could not find a plain A_NORMAL 26.2-only block in [${onlyIn262.slice(0, 10).join(", ")}]`);
  return fallbackSolid;
}

function buildSyntheticIr(params: {
  readonly dataVersion: number;
  readonly versionId: string;
  readonly format: "litematic" | "schem" | "nbt";
  readonly size: Size3;
  readonly offset?: { readonly x: number; readonly y: number; readonly z: number };
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly pendingBlockTicks?: readonly unknown[];
}) {
  const { size } = params;
  const vol = size.x * size.y * size.z;
  const palette = [makeBlockState("minecraft:air")];
  const pMap = new Map<string, number>([["minecraft:air", 0]]);
  const presence = new Uint8Array(vol).fill(VoxelPresence.AIR);
  const paletteIndices = new Uint16Array(vol);

  const set = (x: number, y: number, z: number, blockId: string, props: Record<string, string> = {}) => {
    const fullId = blockId.includes(":") ? blockId : `minecraft:${blockId}`;
    const spec = makeBlockState(fullId, props);
    let idx = pMap.get(spec.stateStr);
    if (idx === undefined) {
      idx = palette.length;
      palette.push(spec);
      pMap.set(spec.stateStr, idx);
    }
    const vi = voxelIndex(x, y, z, size);
    presence[vi] = fullId === "minecraft:air" ? VoxelPresence.AIR : VoxelPresence.BLOCK;
    paletteIndices[vi] = idx;
  };

  const setUnset = (x: number, y: number, z: number) => {
    const vi = voxelIndex(x, y, z, size);
    presence[vi] = VoxelPresence.UNSET;
    paletteIndices[vi] = 0;
  };

  const ir: CanonicalVoxelIR = {
    edition: "java",
    versionId: params.versionId,
    dataVersion: params.dataVersion,
    size,
    palette,
    presence,
    paletteIndices,
    originalFrame: {
      format: params.format,
      sourceDataVersion: params.dataVersion,
      ...(params.format === "litematic" ? { litematicVersion: 7, litematicSubVersion: 1 } : {}),
      ...(params.format === "schem" ? { schemVersion: 3 as const } : {}),
      regionName: "D2TestRegion",
      sourceRegionCount: 1,
      sourceRegionNames: ["D2TestRegion"],
      originalPosition: params.offset ?? { x: 0, y: 0, z: 0 },
      originalSignedSize: size,
      negativeShift: { x: 0, y: 0, z: 0 },
      ...(params.metadata ? { metadata: params.metadata } : {}),
    },
    sidecar: {
      blockEntities: [],
      entities: [],
      pendingBlockTicks: params.pendingBlockTicks ? [...params.pendingBlockTicks] : [],
      pendingFluidTicks: [],
    },
  };

  return { ir, set, setUnset };
}

function buildMinimalStonePlinthIr(params: {
  readonly dataVersion: number;
  readonly versionId: string;
  readonly format: "litematic" | "schem" | "nbt";
  readonly withUnsetCorner?: boolean;
  readonly withPendingTick?: boolean;
  readonly withWeOffset?: boolean;
}): CanonicalVoxelIR {
  const { ir, set, setUnset } = buildSyntheticIr({
    dataVersion: params.dataVersion,
    versionId: params.versionId,
    format: params.format,
    size: { x: 5, y: 4, z: 5 },
    offset: params.format === "nbt" ? { x: 0, y: 0, z: 0 } : { x: 10, y: 64, z: -20 },
    metadata: params.withWeOffset
      ? { WEOffsetX: -2, WEOffsetY: 0, WEOffsetZ: -3 }
      : undefined,
    pendingBlockTicks: params.withPendingTick
      ? [{ x: 2, y: 1, z: 2, i: "minecraft:stone", p: 0, t: 4 }]
      : undefined,
  });

  // Solid 5x1x5 stone base at y=0 and 3x2x3 inner stone core at y=1..2
  for (let x = 0; x < 5; x++) {
    for (let z = 0; z < 5; z++) {
      set(x, 0, z, "minecraft:stone");
    }
  }
  for (let x = 1; x <= 3; x++) {
    for (let z = 1; z <= 3; z++) {
      set(x, 1, z, "minecraft:cobblestone");
    }
  }
  set(2, 2, 2, "minecraft:torch"); // lit so zero dark spots

  if (params.withUnsetCorner) {
    // Sparse Structure .nbt UNSET voxels at outer upper corners (never touched by script!)
    setUnset(0, 3, 0);
    setUnset(4, 3, 4);
    setUnset(0, 2, 4);
  }

  return ir;
}

/** Creates a minimal synthetic 26.2 (dv=4903) world directory with 26.1+ `dimensions/minecraft/overworld/region/` layout. */
async function createSyntheticWorld262(worldDir: string): Promise<void> {
  const regionDir = path.join(worldDir, "dimensions", "minecraft", "overworld", "region");
  fs.mkdirSync(regionDir, { recursive: true });

  const levelNbt = await NBT.write(
    {
      Data: {
        LevelName: "Synthetic262World",
        DataVersion: new NBT.Int32(DV_262),
        Version: {
          Id: new NBT.Int32(DV_262),
          Name: "26.2",
        },
      },
    } as unknown as NBT.RootTagLike,
    { endian: "big", compression: null, bedrockLevel: false, rootName: "" },
  );
  fs.writeFileSync(path.join(worldDir, "level.dat"), gzipCompress(levelNbt));

  // Build one valid chunk (0,0) at DataVersion 4903 with uniform stone sections covering y=0..15
  const chunkNbt = await NBT.write(
    {
      DataVersion: new NBT.Int32(DV_262),
      xPos: new NBT.Int32(0),
      yPos: new NBT.Int32(-4),
      zPos: new NBT.Int32(0),
      Status: "minecraft:full",
      sections: [
        {
          Y: new NBT.Int8(0),
          block_states: {
            palette: [{ Name: "minecraft:stone" }],
          },
        },
      ],
      block_entities: [],
      block_ticks: [],
      fluid_ticks: [],
    } as unknown as NBT.RootTagLike,
    { endian: "big", compression: null, bedrockLevel: false, rootName: "" },
  );
  const compressed = gzipCompress(chunkNbt);
  const totalChunkBytes = 5 + compressed.byteLength;
  const sectorCount = Math.ceil(totalChunkBytes / 4096);
  const mca = Buffer.alloc((2 + sectorCount) * 4096);
  // Header location table for chunk (0,0) -> offset 2, sectorCount
  const loc = (2 << 8) | sectorCount;
  mca.writeUInt32BE(loc, 0);
  mca.writeUInt32BE(Math.floor(Date.now() / 1000), 4096);
  // Chunk header at sector 2: length (BE int32) + compression type 1 (gzip)
  const chunkStart = 2 * 4096;
  mca.writeUInt32BE(compressed.byteLength + 1, chunkStart);
  mca.writeUInt8(1, chunkStart + 4);
  Buffer.from(compressed).copy(mca, chunkStart + 5);
  fs.writeFileSync(path.join(regionDir, "r.0.0.mca"), mca);
}

test("D2 · Real 26.2 地下之家.litematic: ProjectStore create, versionContext, 26.2-only script placement, .litematic & .schem export read-back, and GameTest rejection", async (t) => {
  const fixturePath = resolveLocalRealFixture("地下之家.litematic");
  if (!fixturePath) {
    t.skip("temp/存档或建筑/地下之家.litematic not present in this environment");
    return;
  }

  const block262 = discoverReal262OnlySolidBlock();
  const homeDir = makeTempDir("rb_d2_real262_");
  const store = new ProjectStore({ homeDir, disableBrowserRender: true });
  try {
    const created = await store.createProjectFromPath({
      schematicPath: fixturePath,
      displayName: "UndergroundHome262",
      buildProfile: "survival_base",
      actor: "cli_player",
      renderOverview: false,
    });
    const projectId = created.state.record.projectId;
    assert.equal(created.state.record.dataVersion, DV_262);
    assert.equal(created.state.record.versionId, "26.2");
    assert.equal(created.state.record.source.mode, "embedded_schematic");
    assert.equal(created.state.record.source.relativeBasePath, "source/base.litematic");

    // 1. Assert honest 7-capability VersionContext across detail, overview, and desensitized workspace!
    const detail = await store.getProjectDetail(projectId);
    const detailVc = detail.versionContext as VersionContext;
    assert.ok(detailVc, "getProjectDetail MUST emit versionContext");
    assert.equal(detailVc.dataVersion, DV_262);
    assert.equal(detailVc.versionId, "26.2");
    assert.equal(detailVc.capabilities.identify, true);
    assert.equal(detailVc.capabilities.readOnly, true);
    assert.equal(detailVc.capabilities.sameVersionEdit, true);
    assert.equal(detailVc.capabilities.render, true);
    assert.equal(detailVc.capabilities.blueprintExport, true);
    assert.equal(detailVc.capabilities.worldWriteBack, false);
    assert.equal(detailVc.capabilities.liveActionVerify, false);

    const overview = await store.getProjectOverview({ projectId, skipRender: true });
    assert.deepEqual(overview.versionContext, detailVc);

    const ws = await store.exportDesensitizedWorkspace(projectId, { target: "base" });
    const wsDoc = JSON.parse(fs.readFileSync(ws.workspaceExportPath, "utf8")) as {
      versionContext: VersionContext;
    };
    assert.deepEqual(wsDoc.versionContext, detailVc);

    // 2. Run applyScript placing a real 26.2-only block on a safe GREEN solid stone/dirt voxel!
    const scriptSource = `
export function renovate(ctx) {
  const targetBlock = ${JSON.stringify(block262)};
  const { min, max } = ctx.getBounds();
  let placed = null;
  ctx.inGroup("d2/262_block_test", () => {
    for (let y = min.y; y <= max.y && !placed; y++) {
      for (let z = min.z; z <= max.z && !placed; z++) {
        for (let x = min.x; x <= max.x && !placed; x++) {
          if (!ctx.isGreen(x, y, z)) continue;
          const cur = ctx.currentAt(x, y, z);
          if (!cur) continue;
          if (
            cur.blockId === "minecraft:stone" ||
            cur.blockId === "minecraft:cobblestone" ||
            cur.blockId === "minecraft:dirt" ||
            cur.blockId === "minecraft:deepslate" ||
            cur.blockId === "minecraft:oak_planks" ||
            cur.blockId === "minecraft:spruce_planks"
          ) {
            if (ctx.set(x, y, z, targetBlock, {}, "green_replace")) {
              placed = { x, y, z };
            }
          }
        }
      }
    }
  });
  if (!placed) throw new Error("No editable GREEN solid block found in 地下之家.litematic");
  console.log("PLACED_262_AT:" + placed.x + "," + placed.y + "," + placed.z);
}
`;
    const applied = await store.applyScript({
      projectId,
      expectedRevision: created.state.record.revision,
      actor: "mcp:test",
      scriptSource,
      summary: `Place real 26.2-only block (${block262})`,
      skipRender: true,
    });
    assert.equal(applied.ok, true, `26.2 applyScript should pass: ${applied.workerError ?? JSON.stringify(applied.auditSummary)}`);
    assert.ok(applied.diff && applied.diff.totalChangedVoxels >= 1);
    const placedLog = (applied.logs ?? []).find((l) => l.startsWith("PLACED_262_AT:"));
    assert.ok(placedLog, "Expected PLACED_262_AT log line");
    const [px, py, pz] = placedLog!.slice("PLACED_262_AT:".length).split(",").map(Number) as [number, number, number];
    const revAfterApply = applied.syncHeader.currentRevision;

    // 3. Export to .litematic and verify 1:1 read-back contains the 26.2-only block at exact coord
    const expLit = await store.exportDelivery({
      projectId,
      expectedRevision: revAfterApply,
      format: "litematic",
    });
    assert.equal(expLit.format, "litematic");
    assert.ok(expLit.outputPath.endsWith(".litematic"));
    assert.equal(expLit.litematicPath, expLit.outputPath);
    assert.equal(expLit.dataVersion, DV_262);
    const reLit = await readBlueprint(new Uint8Array(fs.readFileSync(expLit.outputPath)), {
      format: "litematic",
      requireSupportedDataVersion: true,
    });
    assert.equal(reLit.dataVersion, DV_262);
    const litIdx = voxelIndex(px + expLit.baseOffset.x, py + expLit.baseOffset.y, pz + expLit.baseOffset.z, reLit.size);
    assert.equal(reLit.palette[reLit.paletteIndices[litIdx]!]!.blockId, block262);

    // 4. Export to .schem (handling pending ticks honestly if present in real build) & verify 1:1 read-back!
    let expSchem: Awaited<ReturnType<ProjectStore["exportDelivery"]>>;
    try {
      expSchem = await store.exportDelivery({
        projectId,
        expectedRevision: revAfterApply,
        format: "schem",
      });
    } catch (err) {
      assert.ok(
        err instanceof ExportFormatLossyBlockedError,
        `Unexpected error exporting 地下之家 to .schem: ${String(err)}`,
      );
      assert.ok(err.warnings.length > 0);
      expSchem = await store.exportDelivery({
        projectId,
        expectedRevision: revAfterApply,
        format: "schem",
        allowFormatLossyFields: true,
      });
      assert.ok((expSchem.formatLossWarnings?.length ?? 0) > 0);
    }
    assert.equal(expSchem.format, "schem");
    assert.ok(expSchem.outputPath.endsWith(".schem"));
    assert.equal(expSchem.litematicPath, expSchem.outputPath);
    const reSchem = await readBlueprint(new Uint8Array(fs.readFileSync(expSchem.outputPath)), {
      format: "schem",
      requireSupportedDataVersion: true,
    });
    assert.equal(reSchem.dataVersion, DV_262);
    const schemIdx = voxelIndex(
      px + expSchem.baseOffset.x,
      py + expSchem.baseOffset.y,
      pz + expSchem.baseOffset.z,
      reSchem.size,
    );
    assert.equal(reSchem.palette[reSchem.paletteIndices[schemIdx]!]!.blockId, block262);

    // 5. Verify runProjectGameTest on dv=4903 rejects with CAPABILITY_UNSUPPORTED:liveActionVerify!
    await assert.rejects(
      async () =>
        await store.runProjectGameTest({
          projectId,
          actor: "cli_player",
          acceptMojangEula: true,
        }),
      /CAPABILITY_UNSUPPORTED:liveActionVerify/,
    );
  } finally {
    await store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("D2 · Real 1.16.5 cave-complex-survival-base-by-mine67.schem (dv=2586) rejected cleanly with CAPABILITY_UNSUPPORTED:sameVersionEdit", async (t) => {
  const fixturePath = resolveLocalRealFixture("cave-complex-survival-base-by-mine67.schem");
  if (!fixturePath) {
    t.skip("temp/存档或建筑/cave-complex-survival-base-by-mine67.schem not present in this environment");
    return;
  }

  const homeDir = makeTempDir("rb_d2_real1165_");
  const store = new ProjectStore({ homeDir, disableBrowserRender: true });
  try {
    const rawBytes = new Uint8Array(fs.readFileSync(fixturePath));
    await assert.rejects(
      async () =>
        await store.createProjectFromBytes({
          rawBytes,
          originalFileName: path.basename(fixturePath),
          renderOverview: false,
        }),
      /CAPABILITY_UNSUPPORTED:sameVersionEdit/,
    );
  } finally {
    await store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("D2 · Synthetic Sponge .schem v3 (4671 & 4903): create -> script_apply (per-version block enforcement) -> exportDelivery & compareSchematicsReadOnly roundtrip", async () => {
  const block262 = discoverReal262OnlySolidBlock();
  const homeDir = makeTempDir("rb_d2_schem_rt_");
  const store = new ProjectStore({ homeDir, disableBrowserRender: true });
  try {
    for (const cfg of [
      { dv: DV_12111, versionId: "1.21.11", validBlock: "minecraft:stone_bricks" },
      { dv: DV_262, versionId: "26.2", validBlock: block262 },
    ] as const) {
      const baseIr = buildMinimalStonePlinthIr({
        dataVersion: cfg.dv,
        versionId: cfg.versionId,
        format: "schem",
        withWeOffset: true,
      });
      const schemBytes = await writeBlueprint(baseIr, { format: "schem" });
      const origSchemPath = path.join(homeDir, `input_${cfg.dv}.schem`);
      fs.writeFileSync(origSchemPath, schemBytes);

      const created = await store.createProjectFromBytes({
        rawBytes: schemBytes,
        originalFileName: `base_${cfg.dv}.schem`,
        buildProfile: "survival_base",
        actor: "cli_player",
        renderOverview: false,
      });
      const pid = created.state.record.projectId;
      assert.equal(created.state.record.dataVersion, cfg.dv);
      assert.equal(created.state.record.source.mode, "embedded_schematic");
      assert.equal(created.state.record.source.relativeBasePath, "source/base.schem");

      let currentRev = created.state.record.revision;

      // On 1.21.11 (4671), placing a 26.2-only block MUST be rejected as INVALID_BLOCK_STATE!
      if (cfg.dv === DV_12111) {
        const badApply = await store.applyScript({
          projectId: pid,
          expectedRevision: currentRev,
          actor: "mcp:test",
          scriptSource: `
export function renovate(ctx) {
  ctx.inGroup("test/bad262", () => {
    ctx.set(1, 1, 1, ${JSON.stringify(block262)}, {}, "green_replace");
  });
}
`,
          skipRender: true,
        });
        assert.equal(badApply.ok, false, "1.21.11 project MUST reject 26.2-only block");
        assert.ok(
          (badApply.impact?.invalidBlockStateCount ?? 0) >= 1,
          `Expected invalidBlockStateCount >= 1, got ${JSON.stringify(badApply.impact)}`,
        );
        currentRev = badApply.syncHeader.currentRevision;
      }

      // Valid same-version script edit succeeds cleanly!
      const goodApply = await store.applyScript({
        projectId: pid,
        expectedRevision: currentRev,
        actor: "mcp:test",
        scriptSource: `
export function renovate(ctx) {
  ctx.inGroup("test/plinth", () => {
    ctx.set(1, 1, 1, ${JSON.stringify(cfg.validBlock)}, {}, "green_replace");
  });
}
`,
        skipRender: true,
      });
      assert.equal(
        goodApply.ok,
        true,
        `dv=${cfg.dv} valid script should pass: ${goodApply.workerError ?? JSON.stringify(goodApply.auditSummary)}`,
      );

      // Default export preserves source format (.schem)!
      const exported = await store.exportDelivery({
        projectId: pid,
        expectedRevision: goodApply.syncHeader.currentRevision,
      });
      assert.equal(exported.format, "schem");
      assert.ok(exported.outputPath.endsWith(".schem"));
      assert.equal(exported.litematicPath, exported.outputPath);
      assert.equal(exported.dataVersion, cfg.dv);

      const reRead = await readBlueprint(new Uint8Array(fs.readFileSync(exported.outputPath)), {
        format: "schem",
        requireSupportedDataVersion: true,
      });
      assert.equal(reRead.dataVersion, cfg.dv);
      assert.deepEqual(reRead.originalFrame.originalPosition, { x: 10, y: 64, z: -20 });
      const idx = voxelIndex(1, 1, 1, reRead.size);
      assert.equal(reRead.palette[reRead.paletteIndices[idx]!]!.blockId, cfg.validBlock);

      // compareSchematicsReadOnly works on .schem files for both 4671 & 4903!
      const compared = await compareSchematicsReadOnly(origSchemPath, exported.outputPath, {
        buildProfile: "survival_base",
      });
      assert.equal(compared.passed, true);
      assert.equal(compared.diff.totalChangedVoxels, 1);

      // reconcileLiveSite works on .schem files for both 4671 & 4903!
      const reconciled = await store.reconcileLiveSite({
        projectId: pid,
        liveSchematicPath: exported.outputPath,
      });
      assert.equal(reconciled.frameAligned, true);
      assert.equal(reconciled.summary.builtAsPlannedCount, 1);
    }
  } finally {
    await store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("D2 · Synthetic sparse Structure .nbt (4671 & 4903): preserves VoxelPresence.UNSET across create -> script_apply -> .nbt export & blocks silent .schem flattening", async () => {
  const block262 = discoverReal262OnlySolidBlock();
  const homeDir = makeTempDir("rb_d2_nbt_rt_");
  const store = new ProjectStore({ homeDir, disableBrowserRender: true });
  try {
    for (const cfg of [
      { dv: DV_12111, versionId: "1.21.11", validBlock: "minecraft:stone_bricks" },
      { dv: DV_262, versionId: "26.2", validBlock: block262 },
    ] as const) {
      const baseIr = buildMinimalStonePlinthIr({
        dataVersion: cfg.dv,
        versionId: cfg.versionId,
        format: "nbt",
        withUnsetCorner: true,
      });
      const nbtBytes = await writeBlueprint(baseIr, { format: "nbt" });

      const created = await store.createProjectFromBytes({
        rawBytes: nbtBytes,
        originalFileName: `sparse_${cfg.dv}.nbt`,
        buildProfile: "survival_base",
        actor: "cli_player",
        renderOverview: false,
      });
      const pid = created.state.record.projectId;
      assert.equal(created.state.record.dataVersion, cfg.dv);
      assert.equal(created.state.record.source.mode, "embedded_schematic");
      assert.equal(created.state.record.source.relativeBasePath, "source/base.nbt");

      // Edit a GREEN cobblestone voxel without touching UNSET cells
      const applied = await store.applyScript({
        projectId: pid,
        expectedRevision: created.state.record.revision,
        actor: "mcp:test",
        scriptSource: `
export function renovate(ctx) {
  ctx.inGroup("test/sparse_edit", () => {
    ctx.set(1, 1, 1, ${JSON.stringify(cfg.validBlock)}, {}, "green_replace");
  });
}
`,
        skipRender: true,
      });
      assert.equal(
        applied.ok,
        true,
        `dv=${cfg.dv} sparse .nbt edit should pass: ${applied.workerError ?? JSON.stringify(applied.auditSummary)}`,
      );
      const rev = applied.syncHeader.currentRevision;

      // Export back to default format (.nbt) MUST preserve VoxelPresence.UNSET 1:1!
      const expNbt = await store.exportDelivery({
        projectId: pid,
        expectedRevision: rev,
      });
      assert.equal(expNbt.format, "nbt");
      assert.ok(expNbt.outputPath.endsWith(".nbt"));
      assert.equal(expNbt.litematicPath, expNbt.outputPath);
      const reNbt = await readBlueprint(new Uint8Array(fs.readFileSync(expNbt.outputPath)), {
        format: "nbt",
        requireSupportedDataVersion: true,
      });
      assert.equal(reNbt.dataVersion, cfg.dv);
      assert.equal(reNbt.presence[voxelIndex(0, 3, 0, reNbt.size)], VoxelPresence.UNSET);
      assert.equal(reNbt.presence[voxelIndex(4, 3, 4, reNbt.size)], VoxelPresence.UNSET);
      assert.equal(reNbt.presence[voxelIndex(0, 2, 4, reNbt.size)], VoxelPresence.UNSET);
      assert.equal(reNbt.presence[voxelIndex(1, 1, 1, reNbt.size)], VoxelPresence.BLOCK);
      assert.equal(reNbt.palette[reNbt.paletteIndices[voxelIndex(1, 1, 1, reNbt.size)]!]!.blockId, cfg.validBlock);

      // Exporting sparse .nbt to .schem without allowFormatLossyFields MUST throw ExportFormatLossyBlockedError!
      await assert.rejects(
        async () =>
          await store.exportDelivery({
            projectId: pid,
            expectedRevision: rev,
            format: "schem",
          }),
        (err: unknown) => {
          assert.ok(err instanceof ExportFormatLossyBlockedError);
          assert.equal(err.targetFormat, "schem");
          assert.ok(err.message.startsWith("EXPORT_FORMAT_LOSSY_BLOCKED:"));
          assert.ok(err.warnings.some((w) => w.code === "UNSET_VOXELS_FLATTENED_TO_AIR"));
          return true;
        },
      );

      // With allowFormatLossyFields: true, export to .schem succeeds and discloses warnings!
      const expSchemLossy = await store.exportDelivery({
        projectId: pid,
        expectedRevision: rev,
        format: "schem",
        allowFormatLossyFields: true,
      });
      assert.equal(expSchemLossy.format, "schem");
      assert.ok(expSchemLossy.outputPath.endsWith(".schem"));
      assert.ok(
        expSchemLossy.formatLossWarnings?.some((w) => w.code === "UNSET_VOXELS_FLATTENED_TO_AIR"),
        "Expected UNSET_VOXELS_FLATTENED_TO_AIR in formatLossWarnings",
      );
    }
  } finally {
    await store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("D2 · createProjectFromWorld rejects 26.2 (dv=4903) world cleanly with CAPABILITY_UNSUPPORTED:worldWriteBack", async () => {
  const homeDir = makeTempDir("rb_d2_world262_home_");
  const worldDir = makeTempDir("rb_d2_world262_save_");
  const store = new ProjectStore({ homeDir, disableBrowserRender: true });
  try {
    await createSyntheticWorld262(worldDir);
    await assert.rejects(
      async () =>
        await store.createProjectFromWorld({
          worldDir,
          dimensionId: "minecraft:overworld",
          bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 3, y: 3, z: 3 } },
          skipRender: true,
          actor: "cli_player",
        }),
      /CAPABILITY_UNSUPPORTED:worldWriteBack/,
    );
  } finally {
    await store.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(worldDir, { recursive: true, force: true });
  }
});

test("D2 · HTTP REST (.schem/.nbt upload, /from-path, 400 EXPORT_FORMAT_LOSSY_BLOCKED -> 200 opt-in, versionContext) & MCP tools/list === exact 9 tools", async () => {
  const homeDir = makeTempDir("rb_d2_http_");
  const daemon = new RenoblockDaemonServer({
    homeDir,
    port: 0,
    writeDaemonInfo: false,
    disableBrowserRender: true,
  });
  try {
    const info = await daemon.start();
    const baseUrl = `http://127.0.0.1:${info.port}`;
    const mutHeaders = (extra: Record<string, string> = {}) => ({
      "X-Renoblock-Csrf": daemon.csrfToken,
      ...extra,
    });

    // 1. POST /api/projects/upload with Sponge .schem (dv=4903)
    const schem262Bytes = await writeBlueprint(
      buildMinimalStonePlinthIr({ dataVersion: DV_262, versionId: "26.2", format: "schem" }),
      { format: "schem" },
    );
    // Also verify headerless upload auto-detects Sponge .schem from NBT root keys!
    const headerlessSchemRes = await fetch(`${baseUrl}/api/projects/upload`, {
      method: "POST",
      headers: mutHeaders({
        "Content-Type": "application/octet-stream",
      }),
      body: Buffer.from(schem262Bytes),
    });
    assert.equal(headerlessSchemRes.status, 201, await headerlessSchemRes.clone().text());
    const headerlessSchemJson = (await headerlessSchemRes.json()) as {
      project: { record: { dataVersion: number; source: { relativeBasePath: string } } };
    };
    assert.equal(headerlessSchemJson.project.record.dataVersion, DV_262);
    assert.equal(headerlessSchemJson.project.record.source.relativeBasePath, "source/base.schem");

    const upSchemRes = await fetch(`${baseUrl}/api/projects/upload`, {
      method: "POST",
      headers: mutHeaders({
        "Content-Type": "application/octet-stream",
        "X-Renoblock-Filename": encodeURIComponent("tower_262.schem"),
      }),
      body: Buffer.from(schem262Bytes),
    });
    assert.equal(upSchemRes.status, 201, await upSchemRes.clone().text());
    const upSchemJson = (await upSchemRes.json()) as {
      project: { record: { projectId: string; dataVersion: number; source: { relativeBasePath: string } } };
    };
    const schemProjId = upSchemJson.project.record.projectId;
    assert.equal(upSchemJson.project.record.dataVersion, DV_262);
    assert.equal(upSchemJson.project.record.source.relativeBasePath, "source/base.schem");

    // GET /api/projects/:id MUST return real versionContext for 26.2!
    const detailRes = await fetch(`${baseUrl}/api/projects/${schemProjId}`);
    assert.equal(detailRes.status, 200);
    const detailJson = (await detailRes.json()) as { versionContext: VersionContext };
    assert.equal(detailJson.versionContext.dataVersion, DV_262);
    assert.equal(detailJson.versionContext.capabilities.sameVersionEdit, true);
    assert.equal(detailJson.versionContext.capabilities.blueprintExport, true);
    assert.equal(detailJson.versionContext.capabilities.worldWriteBack, false);
    assert.equal(detailJson.versionContext.capabilities.liveActionVerify, false);

    // 2. POST /api/projects/from-path with .schem path
    const schemDiskPath = path.join(homeDir, "from_path_test.schem");
    fs.writeFileSync(schemDiskPath, schem262Bytes);
    const fromPathRes = await fetch(`${baseUrl}/api/projects/from-path`, {
      method: "POST",
      headers: mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ schematicPath: schemDiskPath, displayName: "FromPathSchem" }),
    });
    assert.equal(fromPathRes.status, 201, await fromPathRes.clone().text());
    const fromPathJson = (await fromPathRes.json()) as {
      project: { record: { dataVersion: number; source: { relativeBasePath: string } } };
    };
    assert.equal(fromPathJson.project.record.dataVersion, DV_262);
    assert.equal(fromPathJson.project.record.source.relativeBasePath, "source/base.schem");

    // 3. POST /api/projects/upload with sparse Structure .nbt (contains UNSET)
    const nbtBytes = await writeBlueprint(
      buildMinimalStonePlinthIr({
        dataVersion: DV_12111,
        versionId: "1.21.11",
        format: "nbt",
        withUnsetCorner: true,
      }),
      { format: "nbt" },
    );
    const upNbtRes = await fetch(`${baseUrl}/api/projects/upload`, {
      method: "POST",
      headers: mutHeaders({
        "Content-Type": "application/octet-stream",
        "X-Renoblock-Filename": encodeURIComponent("sparse_piece.nbt"),
      }),
      body: Buffer.from(nbtBytes),
    });
    assert.equal(upNbtRes.status, 201, await upNbtRes.clone().text());
    const upNbtJson = (await upNbtRes.json()) as {
      project: { record: { projectId: string; revision: number; source: { relativeBasePath: string } } };
    };
    const nbtProjId = upNbtJson.project.record.projectId;
    assert.equal(upNbtJson.project.record.source.relativeBasePath, "source/base.nbt");

    // Export sparse .nbt project to .schem -> HTTP 400 EXPORT_FORMAT_LOSSY_BLOCKED with formatLossWarnings!
    const blockedUnsetRes = await fetch(`${baseUrl}/api/projects/${nbtProjId}/export`, {
      method: "POST",
      headers: mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ expectedRevision: upNbtJson.project.record.revision, format: "schem" }),
    });
    assert.equal(blockedUnsetRes.status, 400);
    const blockedUnsetJson = (await blockedUnsetRes.json()) as {
      error: string;
      message: string;
      format: string;
      formatLossWarnings: Array<{ code: string; affectedCount: number }>;
    };
    assert.equal(blockedUnsetJson.error, "EXPORT_FORMAT_LOSSY_BLOCKED");
    assert.equal(blockedUnsetJson.format, "schem");
    assert.ok(blockedUnsetJson.formatLossWarnings.some((w) => w.code === "UNSET_VOXELS_FLATTENED_TO_AIR"));

    // Retry with allowFormatLossyFields: true -> HTTP 200!
    const okUnsetRes = await fetch(`${baseUrl}/api/projects/${nbtProjId}/export`, {
      method: "POST",
      headers: mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        expectedRevision: upNbtJson.project.record.revision,
        format: "schem",
        allowFormatLossyFields: true,
      }),
    });
    assert.equal(okUnsetRes.status, 200, await okUnsetRes.clone().text());
    const okUnsetJson = (await okUnsetRes.json()) as {
      format: string;
      outputPath: string;
      litematicPath: string;
      formatLossWarnings: Array<{ code: string }>;
    };
    assert.equal(okUnsetJson.format, "schem");
    assert.ok(okUnsetJson.outputPath.endsWith(".schem"));
    assert.equal(okUnsetJson.litematicPath, okUnsetJson.outputPath);
    assert.ok(okUnsetJson.formatLossWarnings.some((w) => w.code === "UNSET_VOXELS_FLATTENED_TO_AIR"));

    // 4. Upload .litematic with PendingBlockTicks -> export to .schem returns 400 PENDING_BLOCK_TICKS_UNSUPPORTED, then 200 with opt-in!
    const litTicksBytes = await writeBlueprint(
      buildMinimalStonePlinthIr({
        dataVersion: DV_12111,
        versionId: "1.21.11",
        format: "litematic",
        withPendingTick: true,
      }),
      { format: "litematic" },
    );
    const upLitRes = await fetch(`${baseUrl}/api/projects/upload`, {
      method: "POST",
      headers: mutHeaders({
        "Content-Type": "application/octet-stream",
        "X-Renoblock-Filename": encodeURIComponent("with_ticks.litematic"),
      }),
      body: Buffer.from(litTicksBytes),
    });
    assert.equal(upLitRes.status, 201);
    const upLitJson = (await upLitRes.json()) as {
      project: { record: { projectId: string; revision: number } };
    };
    const tickProjId = upLitJson.project.record.projectId;
    const tickRev = upLitJson.project.record.revision;

    const blockedTickRes = await fetch(`${baseUrl}/api/projects/${tickProjId}/export`, {
      method: "POST",
      headers: mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ expectedRevision: tickRev, format: "schem" }),
    });
    assert.equal(blockedTickRes.status, 400);
    const blockedTickJson = (await blockedTickRes.json()) as {
      error: string;
      formatLossWarnings: Array<{ code: string; affectedCount: number }>;
    };
    assert.equal(blockedTickJson.error, "EXPORT_FORMAT_LOSSY_BLOCKED");
    assert.ok(blockedTickJson.formatLossWarnings.some((w) => w.code === "PENDING_BLOCK_TICKS_UNSUPPORTED"));

    const okTickRes = await fetch(`${baseUrl}/api/projects/${tickProjId}/export`, {
      method: "POST",
      headers: mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ expectedRevision: tickRev, format: "schem", allowFormatLossyFields: true }),
    });
    assert.equal(okTickRes.status, 200, await okTickRes.clone().text());
    const okTickJson = (await okTickRes.json()) as {
      format: string;
      outputPath: string;
      formatLossWarnings: Array<{ code: string }>;
    };
    assert.equal(okTickJson.format, "schem");
    assert.ok(okTickJson.outputPath.endsWith(".schem"));
    assert.ok(okTickJson.formatLossWarnings.some((w) => w.code === "PENDING_BLOCK_TICKS_UNSUPPORTED"));

    // 5. MCP tools/list MUST equal EXACTLY 9 tools & export_delivery supports format + allowFormatLossyFields!
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp?client=d2test&images=path`));
    const mcpClient = new Client({ name: "d2-multiver-test", version: "1.0.0" });
    await mcpClient.connect(transport);
    try {
      const listed = await mcpClient.listTools();
      assert.equal(
        listed.tools.length,
        9,
        `MCP tool count MUST remain strictly 9, got ${listed.tools.length}: ${listed.tools.map((t) => t.name).join(", ")}`,
      );
      const exportTool = listed.tools.find((t) => t.name === "export_delivery");
      assert.ok(exportTool, "export_delivery tool must exist");
      const props = (exportTool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      assert.ok("format" in props, "export_delivery MUST expose optional `format` input");
      assert.ok("allowFormatLossyFields" in props, "export_delivery MUST expose optional `allowFormatLossyFields` input");

      // MCP export_delivery without allowFormatLossyFields returns structured EXPORT_FORMAT_LOSSY_BLOCKED error
      const mcpBlocked = await mcpClient.callTool({
        name: "export_delivery",
        arguments: { projectId: tickProjId, expectedRevision: tickRev, format: "schem" },
      });
      assert.equal(mcpBlocked.isError, true);
      const blockedText = (mcpBlocked.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      const blockedParsed = JSON.parse(blockedText) as { error: string; formatLossWarnings: Array<{ code: string }> };
      assert.equal(blockedParsed.error, "EXPORT_FORMAT_LOSSY_BLOCKED");
      assert.ok(blockedParsed.formatLossWarnings.some((w) => w.code === "PENDING_BLOCK_TICKS_UNSUPPORTED"));

      // MCP export_delivery with allowFormatLossyFields: true succeeds!
      const mcpOk = await mcpClient.callTool({
        name: "export_delivery",
        arguments: {
          projectId: tickProjId,
          expectedRevision: tickRev,
          format: "schem",
          allowFormatLossyFields: true,
        },
      });
      assert.ok(!mcpOk.isError, `Expected MCP opt-in export to succeed: ${JSON.stringify(mcpOk.content)}`);
      const okParsed = JSON.parse((mcpOk.content as Array<{ type: string; text?: string }>)[0]?.text ?? "{}") as {
        format: string;
        outputPath: string;
      };
      assert.equal(okParsed.format, "schem");
      assert.ok(okParsed.outputPath.endsWith(".schem"));
    } finally {
      await mcpClient.close();
    }
  } finally {
    await daemon.stop();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
