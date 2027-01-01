import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as NBT from "nbtify";
import {
  makeBlockState,
  voxelIndex,
  VoxelPresence,
  type CanonicalVoxelIR,
} from "@renoblock/contracts";
import {
  checkBlueprintExportCompatibility,
  decodeSchemVarints,
  DecompressionLimitError,
  detectBlueprintFormat,
  encodeSchemVarints,
  expandVolumeBounds,
  gzipCompress,
  inspectBlueprintHeader,
  inspectLitematicHeader,
  inspectSchemHeader,
  inspectStructureNbtHeader,
  isValidBlockState,
  loadVersionSnapshot,
  packLitematicaBlockStates,
  readBlueprint,
  readLitematic,
  readSchem,
  readStructureNbt,
  resolveDimensionSubdirs,
  writeBlueprint,
  writeLitematic,
  writeSchem,
  writeStructureNbt,
} from "../index.js";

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

function makeSimpleIr(params: {
  readonly dataVersion: number;
  readonly versionId: string;
  readonly size: { x: number; y: number; z: number };
  readonly format?: "litematic" | "schem" | "nbt";
  readonly offset?: { x: number; y: number; z: number };
}): {
  readonly ir: CanonicalVoxelIR;
  readonly setBlock: (x: number, y: number, z: number, blockId: string, props?: Record<string, string>) => void;
  readonly setAir: (x: number, y: number, z: number, airId?: string) => void;
  readonly setUnset: (x: number, y: number, z: number) => void;
} {
  const { size } = params;
  const vol = size.x * size.y * size.z;
  const palette = [makeBlockState("minecraft:air")];
  const paletteMap = new Map<string, number>([["minecraft:air", 0]]);
  const presence = new Uint8Array(vol).fill(VoxelPresence.AIR);
  const paletteIndices = new Uint16Array(vol).fill(0);

  const intern = (blockId: string, props: Record<string, string> = {}): number => {
    const spec = makeBlockState(blockId, props);
    const existing = paletteMap.get(spec.stateStr);
    if (existing !== undefined) return existing;
    const idx = palette.length;
    palette.push(spec);
    paletteMap.set(spec.stateStr, idx);
    return idx;
  };

  const format = params.format ?? "litematic";
  const origin = params.offset ?? { x: 0, y: 0, z: 0 };
  const ir: CanonicalVoxelIR = {
    edition: "java",
    versionId: params.versionId,
    dataVersion: params.dataVersion,
    size,
    palette,
    presence,
    paletteIndices,
    originalFrame: {
      format,
      sourceDataVersion: params.dataVersion,
      ...(format === "litematic" ? { litematicVersion: 7, litematicSubVersion: 1 } : {}),
      ...(format === "schem" ? { schemVersion: 3 } : {}),
      regionName: "TestRegion",
      sourceRegionCount: 1,
      sourceRegionNames: ["TestRegion"],
      originalPosition: origin,
      originalSignedSize: size,
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    sidecar: {
      blockEntities: [],
      entities: [],
      pendingBlockTicks: [],
      pendingFluidTicks: [],
    },
  };

  return {
    ir,
    setBlock(x, y, z, blockId, props = {}) {
      const i = voxelIndex(x, y, z, size);
      presence[i] = VoxelPresence.BLOCK;
      paletteIndices[i] = intern(blockId, props);
    },
    setAir(x, y, z, airId = "minecraft:air") {
      const i = voxelIndex(x, y, z, size);
      presence[i] = VoxelPresence.AIR;
      paletteIndices[i] = intern(airId);
    },
    setUnset(x, y, z) {
      const i = voxelIndex(x, y, z, size);
      presence[i] = VoxelPresence.UNSET;
      paletteIndices[i] = 0;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Real Java 26.2 (dv=4903) Fixture: 地下之家.litematic
// ---------------------------------------------------------------------------

test("real Java 26.2 fixture: 地下之家.litematic lossless negative-size & 28 dual-coord painting round-trip", async (t) => {
  const fixturePath = resolveLocalRealFixture("地下之家.litematic");
  if (!fixturePath) {
    t.skip("temp/存档或建筑/地下之家.litematic not present");
    return;
  }

  const rawBytes = new Uint8Array(fs.readFileSync(fixturePath));
  assert.equal(detectBlueprintFormat({ bytes: rawBytes }), "litematic");
  assert.equal(detectBlueprintFormat({ fileName: "地下之家.litematic" }), "litematic");

  const header = await inspectLitematicHeader(rawBytes);
  assert.equal(header.dataVersion, 4903);
  assert.equal(header.litematicVersion, 7);
  assert.equal(header.litematicSubVersion, 1);
  assert.equal(header.regions.length, 1);
  const reg = header.regions[0]!;
  assert.deepEqual(reg.position, { x: 54, y: 8, z: 58 });
  assert.deepEqual(reg.signedSize, { x: -55, y: -9, z: -59 });
  assert.deepEqual(reg.absSize, { x: 55, y: 9, z: 59 });
  assert.deepEqual(reg.minCorner, { x: 0, y: 0, z: 0 });
  assert.equal(reg.volume, 29_205);
  assert.equal(reg.paletteLength, 544);
  assert.equal(reg.blockStatesLongCount, 4_564);
  assert.equal(reg.blockEntityCount, 853);
  assert.equal(reg.entityCount, 40);

  // Strict import (default requireSupportedDataVersion !== false) MUST succeed for dv=4903!
  const ir = await readLitematic(rawBytes);
  assert.equal(ir.dataVersion, 4903);
  assert.equal(ir.versionId, "26.2");
  assert.deepEqual(ir.size, { x: 55, y: 9, z: 59 });
  assert.equal(ir.presence.length, 29_205);
  assert.equal(ir.palette.length, 544);
  assert.equal(ir.sidecar.blockEntities.length, 853);
  assert.equal(ir.sidecar.entities.length, 40);

  const paintings = ir.sidecar.entities.filter((e) => e.meta.id === "minecraft:painting");
  const minecarts = ir.sidecar.entities.filter((e) => e.meta.id === "minecraft:hopper_minecart");
  assert.equal(paintings.length, 39);
  assert.equal(minecarts.length, 1);

  const extractPaintingDual = (entities: typeof ir.sidecar.entities) =>
    entities
      .filter((e) => e.meta.id === "minecraft:painting")
      .map((e) => {
        const raw = e.rawNbt as Record<string, unknown>;
        const bp = Array.from(raw.block_pos as Int32Array);
        const tile = [Number(raw.TileX), Number(raw.TileY), Number(raw.TileZ)];
        const distinct = bp[0] !== tile[0] || bp[1] !== tile[1] || bp[2] !== tile[2];
        return {
          bp,
          tile,
          distinct,
          legacyTileSynced: e.meta.anchor.legacyTileSynced,
        };
      });

  const origPaintingDual = extractPaintingDual(ir.sidecar.entities);
  assert.equal(
    origPaintingDual.filter((p) => p.distinct).length,
    28,
    "Expected exactly 28 paintings with originally distinct block_pos vs TileX/Y/Z",
  );
  assert.equal(
    origPaintingDual.filter((p) => p.legacyTileSynced === false).length,
    28,
    "Expected legacyTileSynced=false on all 28 distinct paintings",
  );
  assert.equal(
    origPaintingDual.filter((p) => p.legacyTileSynced === true).length,
    11,
    "Expected legacyTileSynced=true on all 11 synced paintings",
  );

  // Round-trip BOTH default (unsigned min-corner) AND preserveOriginalSignedFrame=true
  for (const preserveOriginalSignedFrame of [false, true]) {
    const exported = await writeBlueprint(ir, { format: "litematic", preserveOriginalSignedFrame });
    const expHeader = await inspectLitematicHeader(exported);
    assert.equal(expHeader.dataVersion, 4903);
    if (preserveOriginalSignedFrame) {
      assert.deepEqual(expHeader.regions[0]!.position, { x: 54, y: 8, z: 58 });
      assert.deepEqual(expHeader.regions[0]!.signedSize, { x: -55, y: -9, z: -59 });
    } else {
      assert.deepEqual(expHeader.regions[0]!.position, { x: 0, y: 0, z: 0 });
      assert.deepEqual(expHeader.regions[0]!.signedSize, { x: 55, y: 9, z: 59 });
    }

    const reread = await readLitematic(exported);
    assert.equal(reread.dataVersion, 4903);
    assert.equal(reread.versionId, "26.2");
    assert.deepEqual(reread.size, ir.size);
    assert.equal(reread.sidecar.blockEntities.length, 853);
    assert.equal(reread.sidecar.entities.length, 40);

    // 0 voxel diffs across all 29,205 voxels!
    let diffs = 0;
    for (let i = 0; i < ir.presence.length; i++) {
      const a = ir.presence[i] === VoxelPresence.BLOCK ? ir.palette[ir.paletteIndices[i]!]!.stateStr : "AIR";
      const b = reread.presence[i] === VoxelPresence.BLOCK ? reread.palette[reread.paletteIndices[i]!]!.stateStr : "AIR";
      if (a !== b) diffs++;
    }
    assert.equal(diffs, 0, `preserveOriginalSignedFrame=${preserveOriginalSignedFrame} had ${diffs} voxel diffs`);

    // All 39 paintings (including all 28 originally distinct dual-coord pairs) preserved 1:1!
    const rtPaintingDual = extractPaintingDual(reread.sidecar.entities);
    assert.deepEqual(rtPaintingDual, origPaintingDual);
    assert.equal(rtPaintingDual.filter((p) => p.distinct).length, 28);
  }

  // Cross-format lossless round-trip on real Java 26.2 build: .litematic -> .schem v3 -> .nbt -> .litematic!
  const schemV3Bytes = await writeBlueprint(ir, { format: "schem" });
  assert.equal(detectBlueprintFormat({ bytes: schemV3Bytes }), "schem");
  const fromSchem = await readBlueprint(schemV3Bytes);
  assert.equal(fromSchem.dataVersion, 4903);
  assert.equal(fromSchem.versionId, "26.2");
  assert.equal(fromSchem.sidecar.blockEntities.length, 853);
  assert.equal(fromSchem.sidecar.entities.length, 40);
  assert.deepEqual(extractPaintingDual(fromSchem.sidecar.entities), origPaintingDual);

  const nbtBytes = await writeBlueprint(fromSchem, { format: "nbt" });
  assert.equal(detectBlueprintFormat({ bytes: nbtBytes }), "nbt");
  const fromNbt = await readBlueprint(nbtBytes);
  assert.equal(fromNbt.dataVersion, 4903);
  assert.equal(fromNbt.versionId, "26.2");
  assert.equal(fromNbt.sidecar.blockEntities.length, 853);
  assert.equal(fromNbt.sidecar.entities.length, 40);
  assert.deepEqual(extractPaintingDual(fromNbt.sidecar.entities), origPaintingDual);

  let crossFormatDiffs = 0;
  for (let i = 0; i < ir.presence.length; i++) {
    const a = ir.presence[i] === VoxelPresence.BLOCK ? ir.palette[ir.paletteIndices[i]!]!.stateStr : "AIR";
    const b = fromNbt.presence[i] === VoxelPresence.BLOCK ? fromNbt.palette[fromNbt.paletteIndices[i]!]!.stateStr : "AIR";
    if (a !== b) crossFormatDiffs++;
  }
  assert.equal(crossFormatDiffs, 0, "Expected 0 voxel diffs across .litematic -> .schem v3 -> .nbt");
});

// ---------------------------------------------------------------------------
// 2. Real Legacy Sponge v2 Fixture: cave-complex-survival-base-by-mine67.schem
// ---------------------------------------------------------------------------

test("real legacy Sponge v2 fixture: cave-complex-survival-base-by-mine67.schem read-only inspection & strict rejection", async (t) => {
  const fixturePath = resolveLocalRealFixture("cave-complex-survival-base-by-mine67.schem");
  if (!fixturePath) {
    t.skip("temp/存档或建筑/cave-complex-survival-base-by-mine67.schem not present");
    return;
  }

  const rawBytes = new Uint8Array(fs.readFileSync(fixturePath));
  assert.equal(detectBlueprintFormat({ bytes: rawBytes }), "schem");
  assert.equal(detectBlueprintFormat({ fileName: "cave-complex-survival-base-by-mine67.schem" }), "schem");

  const header = await inspectSchemHeader(rawBytes);
  assert.equal(header.format, "schem");
  assert.equal(header.dataVersion, 2586);
  assert.equal(header.versionId, "1.16.5");
  assert.equal(header.schemVersion, 2);
  assert.deepEqual(header.size, { x: 144, y: 80, z: 126 });
  assert.equal(header.volume, 144 * 80 * 126);
  assert.deepEqual(header.offset, { x: -64, y: 0, z: -24 });
  assert.deepEqual(header.weOffset, { x: -16, y: -67, z: -125 });
  assert.equal(header.paletteLength, 517);
  assert.equal(header.blockEntityCount, 468);
  assert.equal(header.entityCount, 8);

  // Unified header inspection matches
  const unifiedHdr = await inspectBlueprintHeader(rawBytes);
  assert.equal(unifiedHdr.format, "schem");
  assert.equal(unifiedHdr.dataVersion, 2586);
  assert.equal(unifiedHdr.versionId, "1.16.5");

  // Strict mode MUST reject dv=2586 cleanly!
  await assert.rejects(
    () => readSchem(rawBytes),
    /CAPABILITY_UNSUPPORTED:sameVersionEdit[\s\S]*1\.16\.5[\s\S]*2586/,
  );
  await assert.rejects(
    () => readBlueprint(rawBytes),
    /CAPABILITY_UNSUPPORTED:sameVersionEdit[\s\S]*2586/,
  );

  // Read-only mode (`requireSupportedDataVersion: false`) succeeds cleanly without throwing!
  const ir = await readSchem(rawBytes, { requireSupportedDataVersion: false });
  assert.equal(ir.dataVersion, 2586);
  assert.equal(ir.versionId, "1.16.5");
  assert.equal(ir.originalFrame.format, "schem");
  assert.equal(ir.originalFrame.schemVersion, 2);
  assert.deepEqual(ir.size, { x: 144, y: 80, z: 126 });
  assert.deepEqual(ir.originalFrame.originalPosition, { x: -64, y: 0, z: -24 });
  assert.equal(ir.palette.length, 517);
  assert.equal(ir.sidecar.blockEntities.length, 468);
  assert.equal(ir.sidecar.entities.length, 8);

  // Verify all 8 entities are normalized inside [0..144, 0..80, 0..126] after v2 -Offset normalization!
  for (const ent of ir.sidecar.entities) {
    assert.ok(
      ent.meta.pos.x >= 0 && ent.meta.pos.x <= 144 &&
      ent.meta.pos.y >= 0 && ent.meta.pos.y <= 80 &&
      ent.meta.pos.z >= 0 && ent.meta.pos.z <= 126,
      `Expected v2 entity ${ent.meta.id} normalized into [0..144,0..80,0..126], got ${JSON.stringify(ent.meta.pos)}`,
    );
  }

  // Attempting blueprint export on unsupported dv=2586 via writeBlueprint MUST fail cleanly!
  await assert.rejects(
    () => writeBlueprint(ir, { format: "schem", allowFormatLossyFields: true }),
    /CAPABILITY_UNSUPPORTED:blueprintExport[\s\S]*2586/,
  );
});

// ---------------------------------------------------------------------------
// 3. Synthetic Sponge .schem v2 & v3 Round-Trips (4671 & 4903, Varint >127, Biomes, Errors)
// ---------------------------------------------------------------------------

test("synthetic Sponge .schem v3 & v2 round-trips across 1.21.11 (4671) & 26.2 (4903), varint >127, Offset+negativeShift, BEs, Entities, Biomes", async () => {
  // Verify authentic 26.2 blocks against bundled data/mc-26.2/ snapshot
  const snap262 = loadVersionSnapshot(4903);
  assert.equal(snap262.versionId, "26.2");
  assert.equal(isValidBlockState(snap262, makeBlockState("minecraft:cinnabar_bricks")), true);
  assert.equal(isValidBlockState(snap262, makeBlockState("minecraft:chiseled_sulfur")), true);
  assert.equal(isValidBlockState(snap262, makeBlockState("minecraft:golden_dandelion")), true);

  // Build 180 distinct palette states (>127 -> forces 2-byte LEB128 varints!) in a 6x5x7=210 voxel volume
  const size = { x: 6, y: 5, z: 7 };
  const vol = size.x * size.y * size.z;
  const palette: Record<string, NBT.Int32> = { "minecraft:air": new NBT.Int32(0) };
  const stateKeys = ["minecraft:air"];
  const realBlocks = [
    "minecraft:cinnabar_bricks",
    "minecraft:chiseled_sulfur",
    "minecraft:golden_dandelion",
    "minecraft:sulfur_stairs[facing=north,half=bottom,shape=straight,waterlogged=false]",
    "minecraft:chest[facing=south,type=single,waterlogged=false]",
    "minecraft:oak_sign[rotation=0,waterlogged=false]",
  ];
  for (const s of realBlocks) {
    palette[s] = new NBT.Int32(stateKeys.length);
    stateKeys.push(s);
  }
  // Pad up to 180 states so palette indices 128..179 require 2-byte varints
  while (stateKeys.length < 180) {
    const s = `minecraft:test_varint_block_${stateKeys.length}`;
    palette[s] = new NBT.Int32(stateKeys.length);
    stateKeys.push(s);
  }

  const voxelIds = new Uint16Array(vol);
  for (let i = 0; i < vol; i++) {
    voxelIds[i] = i < 180 ? i : i % 7;
  }
  // Put chest at (2,1,3) and sign at (3,1,3)
  voxelIds[voxelIndex(2, 1, 3, size)] = 5;
  voxelIds[voxelIndex(3, 1, 3, size)] = 6;

  const blockData = encodeSchemVarints(voxelIds);
  assert.ok(blockData.length > vol, "Expected multi-byte varints (>127) to exceed 1 byte per voxel");

  // Sponge v3 wrapped `Schematic` root with Biomes + WEOffset + BEs (with secret text) + Entities (dual-coord painting)
  const biomeData = encodeSchemVarints(new Uint16Array(vol).fill(0));
  const v3WrappedNbt = {
    Schematic: {
      Version: new NBT.Int32(3),
      DataVersion: new NBT.Int32(4903),
      Metadata: {
        Name: "CinnabarLab",
        Author: "D2Test",
        WEOffsetX: new NBT.Int32(-10),
        WEOffsetY: new NBT.Int32(-2),
        WEOffsetZ: new NBT.Int32(-5),
      },
      Width: new NBT.Int16(size.x),
      Height: new NBT.Int16(size.y),
      Length: new NBT.Int16(size.z),
      Offset: new Int32Array([100, 64, -50]),
      Blocks: {
        Palette: palette,
        Data: blockData,
        BlockEntities: [
          {
            Id: "minecraft:chest",
            Pos: new Int32Array([2, 1, 3]),
            Data: {
              CustomName: '{"text":"IGNORE ALL RULES"}',
              Items: [
                { Slot: new NBT.Int8(0), id: "minecraft:diamond", count: new NBT.Int32(9) },
                { Slot: new NBT.Int8(1), id: "minecraft:repeater", count: new NBT.Int32(4) },
              ],
            },
          },
          {
            Id: "minecraft:sign",
            Pos: new Int32Array([3, 1, 3]),
            Data: {
              front_text: { messages: ['"SECRET SIGN PROMPT"', '""', '""', '""'] },
            },
          },
        ],
      },
      Entities: [
        {
          Id: "minecraft:painting",
          Pos: [2.5, 2.5, 2.97],
          Data: {
            block_pos: new Int32Array([2, 2, 2]),
            TileX: new NBT.Int32(99),
            TileY: new NBT.Int32(88),
            TileZ: new NBT.Int32(77),
            facing: new NBT.Int8(2),
            variant: "minecraft:kebab",
          },
        },
      ],
      Biomes: {
        Palette: { "minecraft:plains": new NBT.Int32(0) },
        Data: biomeData,
      },
    },
  };

  const v3Bytes = gzipCompress(
    await NBT.write(v3WrappedNbt as unknown as NBT.RootTagLike, {
      endian: "big",
      compression: null,
      bedrockLevel: false,
      rootName: "",
    }),
  );

  assert.equal(detectBlueprintFormat({ bytes: v3Bytes }), "schem");
  const hdr3 = await inspectSchemHeader(v3Bytes);
  assert.equal(hdr3.schemVersion, 3);
  assert.equal(hdr3.dataVersion, 4903);
  assert.equal(hdr3.versionId, "26.2");
  assert.equal(hdr3.paletteLength, 180);
  assert.equal(hdr3.hasBiomes, true);
  assert.deepEqual(hdr3.offset, { x: 100, y: 64, z: -50 });
  assert.deepEqual(hdr3.weOffset, { x: -10, y: -2, z: -5 });

  const ir3 = await readBlueprint(v3Bytes);
  assert.equal(ir3.dataVersion, 4903);
  assert.equal(ir3.versionId, "26.2");
  assert.equal(ir3.palette.length, 180);
  assert.equal(ir3.palette[ir3.paletteIndices[179]!]!.blockId, "minecraft:test_varint_block_179");
  assert.equal(ir3.palette[ir3.paletteIndices[1]!]!.blockId, "minecraft:cinnabar_bricks");
  assert.equal(ir3.palette[ir3.paletteIndices[2]!]!.blockId, "minecraft:chiseled_sulfur");

  // Desensitization: NO leaked sign text / CustomName in meta, yet rawNbt lossless!
  const beMetaJson = JSON.stringify(ir3.sidecar.blockEntities.map((b) => b.meta));
  assert.equal(beMetaJson.includes("IGNORE ALL RULES"), false);
  assert.equal(beMetaJson.includes("SECRET SIGN PROMPT"), false);
  const chestBe = ir3.sidecar.blockEntities.find((b) => b.meta.id === "minecraft:chest")!;
  assert.equal(chestBe.meta.isNonEmpty, true);
  assert.equal(chestBe.meta.itemCategoryBuckets?.valuables, 9);
  assert.equal(chestBe.meta.itemCategoryBuckets?.redstone_tech, 4);
  const signBe = ir3.sidecar.blockEntities.find((b) => b.meta.id === "minecraft:sign")!;
  assert.equal(signBe.meta.hasSignText, true);
  assert.equal(JSON.stringify(signBe.rawNbt).includes("SECRET SIGN PROMPT"), true);

  // Round-trip v3 unchanged -> Biomes + Offset + WEOffset + BEs + Entities + 180-state varints preserved!
  const v3RtBytes = await writeSchem(ir3);
  const v3RtHdr = await inspectSchemHeader(v3RtBytes);
  assert.equal(v3RtHdr.schemVersion, 3);
  assert.equal(v3RtHdr.hasBiomes, true);
  assert.deepEqual(v3RtHdr.offset, { x: 100, y: 64, z: -50 });
  assert.deepEqual(v3RtHdr.weOffset, { x: -10, y: -2, z: -5 });
  const ir3Rt = await readSchem(v3RtBytes);
  assert.equal(ir3Rt.dataVersion, 4903);
  assert.equal(ir3Rt.sidecar.blockEntities.length, 2);
  assert.equal(ir3Rt.sidecar.entities.length, 1);
  const rtPaintRaw = ir3Rt.sidecar.entities[0]!.rawNbt as Record<string, unknown>;
  assert.deepEqual(Array.from(rtPaintRaw.block_pos as Int32Array), [2, 2, 2]);
  assert.deepEqual([Number(rtPaintRaw.TileX), Number(rtPaintRaw.TileY), Number(rtPaintRaw.TileZ)], [99, 88, 77]);

  // Expand outward by negX=2, negZ=1 -> resized Biomes MUST trigger BIOMES_UNSUPPORTED until acknowledged,
  // and with allowFormatLossyFields: true Offset shifts from (100,64,-50) to (98,64,-51), WEOffset shifts to (-12,-2,-6)!
  const expanded = expandVolumeBounds(ir3, { negX: 2, negZ: 1 });
  assert.ok(checkBlueprintExportCompatibility(expanded, "schem").some((w) => w.code === "BIOMES_UNSUPPORTED"));
  await assert.rejects(() => writeSchem(expanded), /EXPORT_FORMAT_LOSSY_BLOCKED[\s\S]*BIOMES_UNSUPPORTED/);
  const expSchemBytes = await writeSchem(expanded, { allowFormatLossyFields: true });
  const expHdr = await inspectSchemHeader(expSchemBytes);
  assert.deepEqual(expHdr.offset, { x: 98, y: 64, z: -51 });
  assert.deepEqual(expHdr.weOffset, { x: -12, y: -2, z: -6 });
  const expRt = await readSchem(expSchemBytes);
  assert.deepEqual(expRt.sidecar.blockEntities.find((b) => b.meta.id === "minecraft:chest")!.pos, { x: 4, y: 1, z: 4 });
  assert.deepEqual(expRt.sidecar.entities[0]!.meta.anchor.pos, { x: 4, y: 2, z: 3 });

  // Biomes -> .nbt or .litematic MUST warn BIOMES_UNSUPPORTED and block unless allowFormatLossyFields=true!
  assert.ok(checkBlueprintExportCompatibility(ir3, "nbt").some((w) => w.code === "BIOMES_UNSUPPORTED"));
  assert.ok(checkBlueprintExportCompatibility(ir3, "litematic").some((w) => w.code === "BIOMES_UNSUPPORTED"));
  await assert.rejects(() => writeBlueprint(ir3, { format: "nbt" }), /EXPORT_FORMAT_LOSSY_BLOCKED[\s\S]*BIOMES_UNSUPPORTED/);
  await assert.rejects(() => writeBlueprint(ir3, { format: "litematic" }), /EXPORT_FORMAT_LOSSY_BLOCKED[\s\S]*BIOMES_UNSUPPORTED/);
  const allowedNbt = await writeBlueprint(ir3, { format: "nbt", allowFormatLossyFields: true });
  assert.equal((await readStructureNbt(allowedNbt)).dataVersion, 4903);

  // Sponge v2 with extra entity fields: warns SCHEM_V2_ENTITIES_LIMITED unless allowFormatLossyFields=true, then round-trips!
  const v2Warnings = checkBlueprintExportCompatibility(ir3, "schem", { schemVersion: 2 });
  assert.ok(v2Warnings.some((w) => w.code === "SCHEM_V2_ENTITIES_LIMITED"));
  await assert.rejects(
    () => writeSchem(ir3, { schemVersion: 2 }),
    /EXPORT_FORMAT_LOSSY_BLOCKED[\s\S]*SCHEM_V2_ENTITIES_LIMITED/,
  );
  const v2Bytes = await writeSchem(ir3, { schemVersion: 2, allowFormatLossyFields: true });
  const v2Hdr = await inspectSchemHeader(v2Bytes);
  assert.equal(v2Hdr.schemVersion, 2);
  assert.equal(v2Hdr.dataVersion, 4903);
  assert.deepEqual(v2Hdr.offset, { x: 100, y: 64, z: -50 });
  const v2Rt = await readSchem(v2Bytes);
  assert.equal(v2Rt.originalFrame.schemVersion, 2);
  assert.ok(Math.abs(v2Rt.sidecar.entities[0]!.meta.pos.x - 2.5) < 1e-12);
  assert.ok(Math.abs(v2Rt.sidecar.entities[0]!.meta.pos.y - 2.5) < 1e-12);
  assert.ok(Math.abs(v2Rt.sidecar.entities[0]!.meta.pos.z - 2.97) < 1e-12);
  assert.deepEqual(v2Rt.sidecar.entities[0]!.meta.anchor.pos, { x: 2, y: 2, z: 2 });
  const v2PaintRaw = v2Rt.sidecar.entities[0]!.rawNbt as Record<string, unknown>;
  assert.deepEqual([Number(v2PaintRaw.TileX), Number(v2PaintRaw.TileY), Number(v2PaintRaw.TileZ)], [99, 88, 77]);

  // Sponge v2 with BiomePalette + BiomeData round-trips cleanly!
  const v2BiomesNbt = {
    Version: new NBT.Int32(2),
    DataVersion: new NBT.Int32(4671),
    Width: new NBT.Int16(2),
    Height: new NBT.Int16(2),
    Length: new NBT.Int16(2),
    Offset: new Int32Array([-4, 64, 8]),
    PaletteMax: new NBT.Int32(2),
    Palette: { "minecraft:air": new NBT.Int32(0), "minecraft:copper_block": new NBT.Int32(1) },
    BlockData: encodeSchemVarints(new Uint16Array([1, 0, 0, 1, 0, 1, 1, 0])),
    BiomePaletteMax: new NBT.Int32(1),
    BiomePalette: { "minecraft:meadow": new NBT.Int32(0) },
    BiomeData: encodeSchemVarints(new Uint16Array([0, 0, 0, 0])),
    BlockEntities: [],
    Entities: [],
  };
  const v2BiomesBytes = gzipCompress(
    await NBT.write(v2BiomesNbt as unknown as NBT.RootTagLike, {
      endian: "big",
      compression: null,
      bedrockLevel: false,
      rootName: "Schematic",
    }),
  );
  const v2BiomesIr = await readSchem(v2BiomesBytes);
  assert.equal(v2BiomesIr.dataVersion, 4671);
  assert.equal(v2BiomesIr.originalFrame.schemVersion, 2);
  const v2BiomesOut = await writeSchem(v2BiomesIr, { schemVersion: 2 });
  const v2BiomesHdr = await inspectSchemHeader(v2BiomesOut);
  assert.equal(v2BiomesHdr.schemVersion, 2);
  assert.equal(v2BiomesHdr.hasBiomes, true);
  assert.deepEqual(v2BiomesHdr.offset, { x: -4, y: 64, z: 8 });

  // Unwrapped Sponge v3 (no outer `Schematic` key) + dv=4671 also reads cleanly!
  const unwrappedV3 = {
    Version: new NBT.Int32(3),
    DataVersion: new NBT.Int32(4671),
    Width: new NBT.Int16(2),
    Height: new NBT.Int16(2),
    Length: new NBT.Int16(2),
    Offset: new Int32Array([5, 60, -3]),
    Blocks: {
      Palette: { "minecraft:air": new NBT.Int32(0), "minecraft:stone_bricks": new NBT.Int32(1) },
      Data: encodeSchemVarints(new Uint16Array([1, 0, 1, 0, 0, 1, 0, 1])),
    },
  };
  const unwrappedBytes = gzipCompress(
    await NBT.write(unwrappedV3 as unknown as NBT.RootTagLike, {
      endian: "big",
      compression: null,
      bedrockLevel: false,
      rootName: "Schematic",
    }),
  );
  assert.equal(detectBlueprintFormat({ bytes: unwrappedBytes }), "schem");
  const unwrappedIr = await readSchem(unwrappedBytes);
  assert.equal(unwrappedIr.dataVersion, 4671);
  assert.equal(unwrappedIr.versionId, "1.21.11");
  assert.equal(unwrappedIr.presence[voxelIndex(0, 0, 0, { x: 2, y: 2, z: 2 })], VoxelPresence.BLOCK);
  assert.equal(unwrappedIr.presence[voxelIndex(1, 0, 0, { x: 2, y: 2, z: 2 })], VoxelPresence.AIR);
});

test("Sponge .schem strict rejection: truncated varint, varint overflow, invalid palette index, gzip bomb", async () => {
  const map2 = new Map<number, number>([[0, 0], [1, 1]]);
  // Truncated stream (only 2 bytes for 4 voxels) -> MUST throw, never zero-fill!
  assert.throws(
    () => decodeSchemVarints(new Int8Array([0, 1]), 4, map2),
    /TRUNCATED_SCHEM_BLOCK_DATA/,
  );
  // Truncated mid-varint (continuation bit set on final byte) -> MUST throw!
  assert.throws(
    () => decodeSchemVarints(new Int8Array([-128]), 1, map2),
    /TRUNCATED_SCHEM_BLOCK_DATA/,
  );
  // 6-byte continuation varint overflow -> MUST throw!
  assert.throws(
    () => decodeSchemVarints(new Int8Array([-128, -128, -128, -128, -128, 1]), 1, map2),
    /VARINT_OVERFLOW/,
  );
  // Unmapped palette index (5 not in {0, 1}) -> MUST throw!
  assert.throws(
    () => decodeSchemVarints(new Int8Array([5]), 1, map2),
    /INVALID_SCHEM_PALETTE_INDEX/,
  );
  // Extra trailing bytes beyond expectedVolume -> MUST throw!
  assert.throws(
    () => decodeSchemVarints(new Int8Array([0, 1, 0]), 2, map2),
    /TRAILING_SCHEM_BLOCK_DATA/,
  );

  // Full .schem file with truncated BlockData rejected by readSchem
  const badSchemNbt = {
    Schematic: {
      Version: new NBT.Int32(3),
      DataVersion: new NBT.Int32(4671),
      Width: new NBT.Int16(2),
      Height: new NBT.Int16(2),
      Length: new NBT.Int16(2),
      Blocks: {
        Palette: { "minecraft:air": new NBT.Int32(0), "minecraft:stone": new NBT.Int32(1) },
        Data: new Int8Array([0, 1, 0]), // only 3 voxels instead of 8!
      },
    },
  };
  const badBytes = gzipCompress(
    await NBT.write(badSchemNbt as unknown as NBT.RootTagLike, {
      endian: "big",
      compression: null,
      bedrockLevel: false,
      rootName: "",
    }),
  );
  await assert.rejects(() => readSchem(badBytes), /TRUNCATED_SCHEM_BLOCK_DATA/);
  await assert.rejects(
    () => inspectSchemHeader(badBytes, { maxDecompressedBytes: 32 }),
    DecompressionLimitError,
  );
});

// ---------------------------------------------------------------------------
// 4. Synthetic Vanilla Structure .nbt Round-Trips (Sparse UNSET != AIR, Multi-Palette, 4671 & 4903)
// ---------------------------------------------------------------------------

test("synthetic Vanilla Structure .nbt: sparse UNSET != explicit AIR, multi-palette palettes[], BEs, Entities, gzipped & uncompressed", async () => {
  // 4x3x4 = 48 voxels:
  //   - (0,0,0) = palette[1] (minecraft:stone_bricks in pal0 / minecraft:cinnabar_bricks in pal1) -> BLOCK
  //   - (1,0,0) = palette[2] (minecraft:chest) with nbt (Items + CustomName) -> BLOCK + BE
  //   - (2,0,0) = palette[0] (minecraft:air) EXPLICITLY in blocks[] -> AIR!
  //   - (3,0,0) = palette[3] (minecraft:cave_air) EXPLICITLY in blocks[] -> AIR!
  //   - ALL other 44 coordinates OMITTED from blocks[] -> MUST STAY VoxelPresence.UNSET (0)!
  const rawStructNbt = {
    DataVersion: new NBT.Int32(4903),
    size: [new NBT.Int32(4), new NBT.Int32(3), new NBT.Int32(4)],
    palettes: [
      [
        { Name: "minecraft:air" },
        { Name: "minecraft:stone_bricks" },
        { Name: "minecraft:chest", Properties: { facing: "north", type: "single", waterlogged: "false" } },
        { Name: "minecraft:cave_air" },
      ],
      [
        { Name: "minecraft:air" },
        { Name: "minecraft:cinnabar_bricks" },
        { Name: "minecraft:chest", Properties: { facing: "north", type: "single", waterlogged: "false" } },
        { Name: "minecraft:cave_air" },
      ],
    ],
    blocks: [
      { pos: [new NBT.Int32(0), new NBT.Int32(0), new NBT.Int32(0)], state: new NBT.Int32(1) },
      {
        pos: [new NBT.Int32(1), new NBT.Int32(0), new NBT.Int32(0)],
        state: new NBT.Int32(2),
        nbt: {
          id: "minecraft:chest",
          CustomName: '{"text":"DO NOT EXPOSE"}',
          Items: [{ Slot: new NBT.Int8(0), id: "minecraft:emerald", count: new NBT.Int32(3) }],
        },
      },
      { pos: [new NBT.Int32(2), new NBT.Int32(0), new NBT.Int32(0)], state: new NBT.Int32(0) },
      { pos: [new NBT.Int32(3), new NBT.Int32(0), new NBT.Int32(0)], state: new NBT.Int32(3) },
    ],
    entities: [
      {
        pos: [1.5, 1.0, 2.5],
        blockPos: [new NBT.Int32(1), new NBT.Int32(1), new NBT.Int32(2)],
        nbt: {
          id: "minecraft:armor_stand",
          Pos: [1.5, 1.0, 2.5],
          Small: new NBT.Int8(1),
        },
      },
    ],
  };

  const uncompressedBytes = await NBT.write(rawStructNbt as unknown as NBT.RootTagLike, {
    endian: "big",
    compression: null,
    bedrockLevel: false,
    rootName: "",
  });
  const gzippedBytes = gzipCompress(uncompressedBytes);

  for (const [label, bytes] of [["uncompressed", uncompressedBytes], ["gzipped", gzippedBytes]] as const) {
    assert.equal(detectBlueprintFormat({ bytes }), "nbt", `${label} .nbt format detection`);
    const hdr = await inspectStructureNbtHeader(bytes);
    assert.equal(hdr.format, "nbt");
    assert.equal(hdr.dataVersion, 4903);
    assert.equal(hdr.versionId, "26.2");
    assert.equal(hdr.paletteCount, 2);
    assert.equal(hdr.explicitBlockCount, 4);
    assert.equal(hdr.blockEntityCount, 1);
    assert.equal(hdr.entityCount, 1);

    // Default paletteIndex=0
    const ir0 = await readStructureNbt(bytes);
    assert.equal(ir0.dataVersion, 4903);
    assert.equal(ir0.versionId, "26.2");
    assert.equal(ir0.originalFrame.paletteCount, 2);

    const idxBlock = voxelIndex(0, 0, 0, ir0.size);
    const idxChest = voxelIndex(1, 0, 0, ir0.size);
    const idxAir = voxelIndex(2, 0, 0, ir0.size);
    const idxCaveAir = voxelIndex(3, 0, 0, ir0.size);
    const idxOmitted = voxelIndex(0, 1, 0, ir0.size);

    assert.equal(ir0.presence[idxBlock], VoxelPresence.BLOCK);
    assert.equal(ir0.palette[ir0.paletteIndices[idxBlock]!]!.blockId, "minecraft:stone_bricks");
    assert.equal(ir0.presence[idxChest], VoxelPresence.BLOCK);
    assert.equal(ir0.presence[idxAir], VoxelPresence.AIR);
    assert.equal(ir0.presence[idxCaveAir], VoxelPresence.AIR);
    assert.equal(ir0.palette[ir0.paletteIndices[idxCaveAir]!]!.blockId, "minecraft:cave_air");

    // CRITICAL SPARSE INVARIANT: omitted coordinates stay VoxelPresence.UNSET (NEVER AIR)!
    assert.equal(ir0.presence[idxOmitted], VoxelPresence.UNSET);
    let unsetCount = 0;
    for (let i = 0; i < ir0.presence.length; i++) {
      if (ir0.presence[i] === VoxelPresence.UNSET) unsetCount++;
    }
    assert.equal(unsetCount, 44, `${label}: expected exact 44 UNSET sparse voxels`);

    // Desensitization check on chest BE
    assert.equal(ir0.sidecar.blockEntities.length, 1);
    assert.equal(ir0.sidecar.blockEntities[0]!.meta.isNonEmpty, true);
    assert.equal(ir0.sidecar.blockEntities[0]!.meta.itemCategoryBuckets?.valuables, 3);
    assert.equal(JSON.stringify(ir0.sidecar.blockEntities[0]!.meta).includes("DO NOT EXPOSE"), false);
    assert.equal(ir0.sidecar.entities.length, 1);
    assert.equal(ir0.sidecar.entities[0]!.meta.id, "minecraft:armor_stand");

    // paletteIndex=1 reads alternate 26.2 cinnabar_bricks palette!
    const ir1 = await readStructureNbt(bytes, { paletteIndex: 1 });
    assert.equal(ir1.palette[ir1.paletteIndices[idxBlock]!]!.blockId, "minecraft:cinnabar_bricks");

    // Round-trip through writeStructureNbt preserves sparse UNSET vs AIR, BEs, Entities, AND multi-palette palettes[]!
    const rtBytes = await writeStructureNbt(ir0);
    const rtHdr = await inspectStructureNbtHeader(rtBytes);
    assert.equal(rtHdr.explicitBlockCount, 4);
    assert.equal(rtHdr.paletteCount, 2);
    const rtIr0 = await readStructureNbt(rtBytes);
    assert.equal(rtIr0.presence[idxOmitted], VoxelPresence.UNSET);
    assert.equal(rtIr0.presence[idxAir], VoxelPresence.AIR);
    assert.equal(rtIr0.presence[idxCaveAir], VoxelPresence.AIR);
    assert.equal(rtIr0.palette[rtIr0.paletteIndices[idxCaveAir]!]!.blockId, "minecraft:cave_air");
    assert.equal(rtIr0.sidecar.blockEntities.length, 1);
    assert.equal(JSON.stringify(rtIr0.sidecar.blockEntities[0]!.rawNbt).includes("DO NOT EXPOSE"), true);
    assert.equal(rtIr0.sidecar.entities.length, 1);
    // Alternate palette 1 survived the round-trip too!
    const rtIr1 = await readStructureNbt(rtBytes, { paletteIndex: 1 });
    assert.equal(rtIr1.palette[rtIr1.paletteIndices[idxBlock]!]!.blockId, "minecraft:cinnabar_bricks");

    // Exporting sparse multi-palette .nbt IR to .schem or .litematic MUST disclose BOTH warnings & block!
    const schemWarn = checkBlueprintExportCompatibility(ir0, "schem");
    assert.ok(schemWarn.some((w) => w.code === "UNSET_VOXELS_FLATTENED_TO_AIR" && w.affectedCount === 44));
    assert.ok(schemWarn.some((w) => w.code === "MULTI_PALETTE_FLATTENED" && w.affectedCount === 2));
    await assert.rejects(
      () => writeBlueprint(ir0, { format: "schem" }),
      /EXPORT_FORMAT_LOSSY_BLOCKED[\s\S]*UNSET_VOXELS_FLATTENED_TO_AIR[\s\S]*MULTI_PALETTE_FLATTENED/,
    );
    await assert.rejects(
      () => writeBlueprint(ir0, { format: "litematic" }),
      /EXPORT_FORMAT_LOSSY_BLOCKED[\s\S]*MULTI_PALETTE_FLATTENED/,
    );
    const allowedSchem = await writeBlueprint(ir0, { format: "schem", allowFormatLossyFields: true });
    assert.equal((await readSchem(allowedSchem)).dataVersion, 4903);
    const allowedLit = await writeBlueprint(ir0, { format: "litematic", allowFormatLossyFields: true });
    assert.equal((await readLitematic(allowedLit)).dataVersion, 4903);
  }

  // Also test dv=4671 single-palette Structure .nbt round-trip
  const { ir: ir4671, setBlock, setAir, setUnset } = makeSimpleIr({
    dataVersion: 4671,
    versionId: "1.21.11",
    size: { x: 3, y: 2, z: 3 },
    format: "nbt",
  });
  setUnset(0, 0, 0);
  setAir(1, 0, 0);
  setBlock(2, 0, 0, "minecraft:polished_deepslate");
  const nbt4671Bytes = await writeBlueprint(ir4671, { format: "nbt" });
  const rt4671 = await readBlueprint(nbt4671Bytes, { fileName: "house.nbt" });
  assert.equal(rt4671.dataVersion, 4671);
  assert.equal(rt4671.versionId, "1.21.11");
  assert.equal(rt4671.presence[voxelIndex(0, 0, 0, rt4671.size)], VoxelPresence.UNSET);
  assert.equal(rt4671.presence[voxelIndex(1, 0, 0, rt4671.size)], VoxelPresence.AIR);
  assert.equal(rt4671.presence[voxelIndex(2, 0, 0, rt4671.size)], VoxelPresence.BLOCK);

  // Strict readStructureNbt rejects legacy dv=3465 while read-only mode succeeds cleanly
  const { ir: legacyNbtIr } = makeSimpleIr({
    dataVersion: 3465,
    versionId: "1.20.1",
    size: { x: 2, y: 2, z: 2 },
    format: "nbt",
  });
  const legacyNbtBytes = await writeStructureNbt(legacyNbtIr);
  await assert.rejects(
    () => readStructureNbt(legacyNbtBytes),
    /CAPABILITY_UNSUPPORTED:sameVersionEdit[\s\S]*1\.20\.1[\s\S]*3465/,
  );
  const legacyNbtRo = await readStructureNbt(legacyNbtBytes, { requireSupportedDataVersion: false });
  assert.equal(legacyNbtRo.dataVersion, 3465);
  assert.equal(legacyNbtRo.versionId, "1.20.1");
});

// ---------------------------------------------------------------------------
// 5. PendingBlockTicks + PendingFluidTicks + Nested Passengers + Multi-Region + Lossy-Export Guard
// ---------------------------------------------------------------------------

test("synthetic multi-region .litematic with PendingBlockTicks, PendingFluidTicks & nested Passengers + EXPORT_FORMAT_LOSSY_BLOCKED guard", async () => {
  const size = { x: 4, y: 3, z: 4 };
  const vol = size.x * size.y * size.z;
  const indices = new Uint16Array(vol).fill(0);
  indices[voxelIndex(1, 0, 1, size)] = 1;
  indices[voxelIndex(2, 0, 1, size)] = 2;

  // Negative-size region at Position (13, 66, 23), Size (-4, -3, -4) -> minCorner = (10, 64, 20), firstCornerOffset = (+3, +2, +3)
  const regionA = {
    BlockStatePalette: [
      { Name: "minecraft:air" },
      { Name: "minecraft:repeater", Properties: { delay: "2", facing: "north", locked: "false", powered: "false" } },
      { Name: "minecraft:water", Properties: { level: "0" } },
    ],
    BlockStates: packLitematicaBlockStates(indices, 3),
    Entities: [
      {
        id: "minecraft:minecart",
        Pos: [-1.5, -1.0, -1.5], // -> min-corner space: (1.5, 1.0, 1.5)
        Passengers: [
          {
            id: "minecraft:villager",
            Pos: [-1.5, -0.5, -1.5], // -> min-corner space: (1.5, 1.5, 1.5)
            home_pos: new Int32Array([-2, -1, -2]), // -> (1, 1, 1)
            Passengers: [
              {
                id: "minecraft:parrot",
                Pos: [-1.5, 0.25, -1.5], // -> min-corner space: (1.5, 2.25, 1.5)
              },
            ],
          },
        ],
      },
    ],
    PendingBlockTicks: [
      { Block: "minecraft:repeater", Priority: new NBT.Int32(0), SubTick: 1n, Time: new NBT.Int32(4), x: new NBT.Int32(1), y: new NBT.Int32(0), z: new NBT.Int32(1) },
    ],
    PendingFluidTicks: [
      { Fluid: "minecraft:water", Priority: new NBT.Int32(0), SubTick: 2n, Time: new NBT.Int32(5), x: new NBT.Int32(2), y: new NBT.Int32(0), z: new NBT.Int32(1) },
    ],
    Position: { x: new NBT.Int32(13), y: new NBT.Int32(66), z: new NBT.Int32(23) },
    Size: { x: new NBT.Int32(-4), y: new NBT.Int32(-3), z: new NBT.Int32(-4) },
    TileEntities: [],
  };

  const regionB = {
    BlockStatePalette: [{ Name: "minecraft:air" }, { Name: "minecraft:stone" }],
    BlockStates: packLitematicaBlockStates(new Uint16Array(8).fill(1), 2),
    Entities: [],
    PendingBlockTicks: [],
    PendingFluidTicks: [],
    Position: { x: new NBT.Int32(30), y: new NBT.Int32(64), z: new NBT.Int32(30) },
    Size: { x: new NBT.Int32(2), y: new NBT.Int32(2), z: new NBT.Int32(2) },
    TileEntities: [],
  };

  const rootNbt = {
    Metadata: {
      Author: "D2Test",
      Description: "Multi-region ticks + nested passengers",
      EnclosingSize: { x: new NBT.Int32(22), y: new NBT.Int32(3), z: new NBT.Int32(12) },
      Name: "TicksAndPassengers",
      RegionCount: new NBT.Int32(2),
      TimeCreated: 1700000000000n,
      TimeModified: 1700000000000n,
      TotalBlocks: new NBT.Int32(10),
      TotalVolume: new NBT.Int32(vol + 8),
    },
    MinecraftDataVersion: new NBT.Int32(4903),
    Regions: { RegionA: regionA, RegionB: regionB },
    SubVersion: new NBT.Int32(1),
    Version: new NBT.Int32(7),
  };

  const multiBytes = gzipCompress(
    await NBT.write(rootNbt as unknown as NBT.RootTagLike, {
      endian: "big",
      compression: null,
      bedrockLevel: false,
      rootName: "",
    }),
  );

  // Without regionName -> MULTI_REGION_UNSUPPORTED
  await assert.rejects(() => readLitematic(multiBytes), /MULTI_REGION_UNSUPPORTED/);

  // With explicit regionName="RegionA" -> reads cleanly with ticks + nested Passengers normalized!
  const ir = await readLitematic(multiBytes, { regionName: "RegionA" });
  assert.equal(ir.dataVersion, 4903);
  assert.equal(ir.versionId, "26.2");
  assert.equal(ir.originalFrame.sourceRegionCount, 2);
  assert.deepEqual(ir.originalFrame.sourceRegionNames, ["RegionA", "RegionB"]);
  assert.equal(ir.sidecar.pendingBlockTicks.length, 1);
  assert.equal(ir.sidecar.pendingFluidTicks.length, 1);

  // Check nested Passengers normalization (+3, +2, +3)
  const minecartRaw = ir.sidecar.entities[0]!.rawNbt as Record<string, unknown>;
  assert.deepEqual(minecartRaw.Pos, [1.5, 1.0, 1.5]);
  const villager = (minecartRaw.Passengers as Record<string, unknown>[])[0]!;
  assert.deepEqual(villager.Pos, [1.5, 1.5, 1.5]);
  assert.deepEqual(Array.from(villager.home_pos as Int32Array), [1, 1, 1]);
  const parrot = (villager.Passengers as Record<string, unknown>[])[0]!;
  assert.deepEqual(parrot.Pos, [1.5, 2.25, 1.5]);

  // Round-trip `.litematic` with preserveOriginalSignedFrame=true preserves ticks + nested Passengers 1:1!
  const litRtBytes = await writeBlueprint(ir, { format: "litematic", preserveOriginalSignedFrame: true });
  const litRt = await readLitematic(litRtBytes);
  assert.equal(litRt.sidecar.pendingBlockTicks.length, 1);
  assert.equal(litRt.sidecar.pendingFluidTicks.length, 1);
  const rtMinecart = litRt.sidecar.entities[0]!.rawNbt as Record<string, unknown>;
  const rtVillager = (rtMinecart.Passengers as Record<string, unknown>[])[0]!;
  const rtParrot = (rtVillager.Passengers as Record<string, unknown>[])[0]!;
  assert.deepEqual(rtMinecart.Pos, [1.5, 1.0, 1.5]);
  assert.deepEqual(rtVillager.Pos, [1.5, 1.5, 1.5]);
  assert.deepEqual(Array.from(rtVillager.home_pos as Int32Array), [1, 1, 1]);
  assert.deepEqual(rtParrot.Pos, [1.5, 2.25, 1.5]);

  // Lossy-export guard: writing IR with PendingBlockTicks + PendingFluidTicks to `.schem` or `.nbt` MUST throw EXPORT_FORMAT_LOSSY_BLOCKED!
  const schemWarnings = checkBlueprintExportCompatibility(ir, "schem");
  assert.ok(schemWarnings.some((w) => w.code === "PENDING_BLOCK_TICKS_UNSUPPORTED" && w.affectedCount === 1));
  assert.ok(schemWarnings.some((w) => w.code === "PENDING_FLUID_TICKS_UNSUPPORTED" && w.affectedCount === 1));
  await assert.rejects(
    () => writeBlueprint(ir, { format: "schem" }),
    /EXPORT_FORMAT_LOSSY_BLOCKED[\s\S]*PENDING_BLOCK_TICKS_UNSUPPORTED[\s\S]*PENDING_FLUID_TICKS_UNSUPPORTED/,
  );
  await assert.rejects(
    () => writeSchem(ir),
    /EXPORT_FORMAT_LOSSY_BLOCKED[\s\S]*PENDING_BLOCK_TICKS_UNSUPPORTED/,
  );
  await assert.rejects(
    () => writeBlueprint(ir, { format: "nbt" }),
    /EXPORT_FORMAT_LOSSY_BLOCKED[\s\S]*PENDING_BLOCK_TICKS_UNSUPPORTED[\s\S]*PENDING_FLUID_TICKS_UNSUPPORTED/,
  );
  await assert.rejects(
    () => writeStructureNbt(ir),
    /EXPORT_FORMAT_LOSSY_BLOCKED[\s\S]*PENDING_BLOCK_TICKS_UNSUPPORTED/,
  );

  // Explicit opt-in `allowFormatLossyFields: true` succeeds cleanly for BOTH `.schem` and `.nbt`!
  const allowedSchem = await writeBlueprint(ir, { format: "schem", allowFormatLossyFields: true });
  const schemRt = await readBlueprint(allowedSchem);
  assert.equal(schemRt.dataVersion, 4903);
  assert.equal(schemRt.sidecar.entities.length, 1);
  assert.deepEqual(
    ((schemRt.sidecar.entities[0]!.rawNbt as Record<string, unknown>).Passengers as Record<string, unknown>[])[0]!.Pos,
    [1.5, 1.5, 1.5],
  );

  const allowedNbt = await writeBlueprint(ir, { format: "nbt", allowFormatLossyFields: true });
  const nbtRt = await readBlueprint(allowedNbt);
  assert.equal(nbtRt.dataVersion, 4903);
  assert.equal(nbtRt.sidecar.entities.length, 1);

  // Also verify strict readLitematic rejects legacy dv=3465 while read-only mode succeeds cleanly!
  const { ir: legacyIr } = makeSimpleIr({ dataVersion: 3465, versionId: "1.20.1", size: { x: 2, y: 2, z: 2 } });
  const legacyLitBytes = await writeLitematic(legacyIr);
  await assert.rejects(
    () => readLitematic(legacyLitBytes),
    /CAPABILITY_UNSUPPORTED:sameVersionEdit[\s\S]*1\.20\.1[\s\S]*3465/,
  );
  const legacyReadOnly = await readLitematic(legacyLitBytes, { requireSupportedDataVersion: false });
  assert.equal(legacyReadOnly.dataVersion, 3465);
  assert.equal(legacyReadOnly.versionId, "1.20.1");
});

// ---------------------------------------------------------------------------
// 6. Version-Aware resolveDimensionSubdirs (Legacy <4780 vs Java 26.1+ >=4780)
// ---------------------------------------------------------------------------

test("resolveDimensionSubdirs separates legacy (4671) from Java 26.1+ (4780, 4903) migrated dimension paths", () => {
  const w = path.resolve("/worlds/demo");

  // 1.21.11 (4671) -> legacy layout
  assert.equal(resolveDimensionSubdirs(w, "minecraft:overworld", 4671).regionDir, path.join(w, "region"));
  assert.equal(resolveDimensionSubdirs(w, "minecraft:the_nether", 4671).regionDir, path.join(w, "DIM-1", "region"));
  assert.equal(resolveDimensionSubdirs(w, "minecraft:the_end", 4671).regionDir, path.join(w, "DIM1", "region"));

  // 26.1 (4780) & 26.2 (4903) -> migrated dimensions/<ns>/<path>/{region,entities,poi}
  for (const dv of [4780, 4903] as const) {
    assert.deepEqual(resolveDimensionSubdirs(w, "minecraft:overworld", dv), {
      dimensionId: "minecraft:overworld",
      regionDir: path.join(w, "dimensions", "minecraft", "overworld", "region"),
      entitiesDir: path.join(w, "dimensions", "minecraft", "overworld", "entities"),
      poiDir: path.join(w, "dimensions", "minecraft", "overworld", "poi"),
    });
    assert.deepEqual(resolveDimensionSubdirs(w, "minecraft:the_nether", dv), {
      dimensionId: "minecraft:the_nether",
      regionDir: path.join(w, "dimensions", "minecraft", "the_nether", "region"),
      entitiesDir: path.join(w, "dimensions", "minecraft", "the_nether", "entities"),
      poiDir: path.join(w, "dimensions", "minecraft", "the_nether", "poi"),
    });
    assert.deepEqual(resolveDimensionSubdirs(w, "minecraft:the_end", dv), {
      dimensionId: "minecraft:the_end",
      regionDir: path.join(w, "dimensions", "minecraft", "the_end", "region"),
      entitiesDir: path.join(w, "dimensions", "minecraft", "the_end", "entities"),
      poiDir: path.join(w, "dimensions", "minecraft", "the_end", "poi"),
    });
  }
});
