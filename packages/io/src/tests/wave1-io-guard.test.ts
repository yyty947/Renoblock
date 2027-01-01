import test from "node:test";
import assert from "node:assert/strict";
import * as NBT from "nbtify";
import {
  makeBlockState,
  MC_1_21_11_VERSION_CONTEXT,
  voxelIndex,
  VoxelPresence,
  type CanonicalVoxelIR,
} from "@renoblock/contracts";
import {
  assertSupportedRenovationVersion,
  classifyItem,
  DEFAULT_MAX_VOXELS,
  DecompressionLimitError,
  getBlockPhysics,
  getVersionContext,
  gzipCompress,
  HARD_MAX_VOXELS,
  inspectLitematicHeader,
  isSupportedRenovationDataVersion,
  isValidBlockState,
  loadMc12111Snapshot,
  MAX_LITEMATIC_PALETTE_LENGTH,
  packLitematicaBlockStates,
  readLitematic,
  unpackLitematicaBlockStates,
  writeLitematic,
} from "../index.js";

async function makeSyntheticLitematicBytes(params: {
  readonly regionName: string;
  readonly position: { x: number; y: number; z: number };
  readonly signedSize: { x: number; y: number; z: number };
  readonly palette: Array<{ Name: string; Properties?: Record<string, string> }>;
  readonly blockStates: BigInt64Array;
  readonly dataVersion?: number;
  readonly version?: number;
  readonly subVersion?: number;
  readonly extraRegions?: Record<
    string,
    {
      readonly position: { x: number; y: number; z: number };
      readonly signedSize: { x: number; y: number; z: number };
      readonly palette: Array<{ Name: string }>;
      readonly blockStates: BigInt64Array;
    }
  >;
}): Promise<Uint8Array> {
  const absSize = {
    x: Math.abs(params.signedSize.x),
    y: Math.abs(params.signedSize.y),
    z: Math.abs(params.signedSize.z),
  };
  const volume = absSize.x * absSize.y * absSize.z;
  const regions: Record<string, unknown> = {
    [params.regionName]: {
      BlockStatePalette: params.palette,
      BlockStates: params.blockStates,
      Entities: [],
      PendingBlockTicks: [],
      PendingFluidTicks: [],
      Position: {
        x: new NBT.Int32(params.position.x),
        y: new NBT.Int32(params.position.y),
        z: new NBT.Int32(params.position.z),
      },
      Size: {
        x: new NBT.Int32(params.signedSize.x),
        y: new NBT.Int32(params.signedSize.y),
        z: new NBT.Int32(params.signedSize.z),
      },
      TileEntities: [],
    },
  };
  if (params.extraRegions) {
    for (const [rName, r] of Object.entries(params.extraRegions)) {
      regions[rName] = {
        BlockStatePalette: r.palette,
        BlockStates: r.blockStates,
        Entities: [],
        PendingBlockTicks: [],
        PendingFluidTicks: [],
        Position: {
          x: new NBT.Int32(r.position.x),
          y: new NBT.Int32(r.position.y),
          z: new NBT.Int32(r.position.z),
        },
        Size: {
          x: new NBT.Int32(r.signedSize.x),
          y: new NBT.Int32(r.signedSize.y),
          z: new NBT.Int32(r.signedSize.z),
        },
        TileEntities: [],
      };
    }
  }
  const rootNbt = {
    Metadata: {
      Author: "Wave1Test",
      Description: "Synthetic io-guard test fixture",
      EnclosingSize: {
        x: new NBT.Int32(absSize.x),
        y: new NBT.Int32(absSize.y),
        z: new NBT.Int32(absSize.z),
      },
      Name: params.regionName,
      RegionCount: new NBT.Int32(Object.keys(regions).length),
      TimeCreated: 1700000000000n,
      TimeModified: 1700000000000n,
      TotalBlocks: new NBT.Int32(1),
      TotalVolume: new NBT.Int32(volume),
    },
    MinecraftDataVersion: new NBT.Int32(params.dataVersion ?? 4671),
    Regions: regions,
    SubVersion: new NBT.Int32(params.subVersion ?? 1),
    Version: new NBT.Int32(params.version ?? 7),
  };
  const raw = await NBT.write(rootNbt as unknown as NBT.RootTagLike, {
    endian: "big",
    compression: null,
    bedrockLevel: false,
    rootName: "",
  });
  return gzipCompress(raw);
}

test("unpackLitematicaBlockStates rejects empty and truncated bitstreams instead of zero-filling", () => {
  // Empty long array with volume=2, paletteLength=2 MUST throw
  assert.throws(
    () => unpackLitematicaBlockStates(new BigInt64Array(0), 2, 2),
    /TRUNCATED_BLOCK_STATES[\s\S]*expected at least 1/,
  );

  // 33 voxels * 2 bits = 66 bits -> requires 2 longs; 1 long is truncated
  assert.throws(
    () => unpackLitematicaBlockStates(new BigInt64Array(1), 33, 2),
    /TRUNCATED_BLOCK_STATES[\s\S]*expected at least 2/,
  );

  // 100 voxels * 3 bits (paletteLength=5) = 300 bits -> requires 5 longs; 4 longs is truncated
  assert.throws(
    () => unpackLitematicaBlockStates(new BigInt64Array(4), 100, 5),
    /TRUNCATED_BLOCK_STATES[\s\S]*expected at least 5/,
  );

  // Exact required length succeeds
  const exact = unpackLitematicaBlockStates(new BigInt64Array(5), 100, 5);
  assert.equal(exact.length, 100);

  // Single-entry palette (paletteLength=1) with empty BlockStates is legally all index 0
  const singlePalette = unpackLitematicaBlockStates(new BigInt64Array(0), 16, 1);
  assert.equal(singlePalette.length, 16);
  assert.ok(singlePalette.every((v) => v === 0));

  // volume=0 returns empty Uint16Array without failing
  const emptyVol = unpackLitematicaBlockStates(new BigInt64Array(0), 0, 2);
  assert.equal(emptyVol.length, 0);

  // Negative volume or invalid paletteLength < 1 throws RangeError
  assert.throws(() => unpackLitematicaBlockStates(new BigInt64Array(1), -1, 2), RangeError);
  assert.throws(() => unpackLitematicaBlockStates(new BigInt64Array(1), 2, 0), RangeError);
});

test("unpack/pack and writeLitematic guard against paletteLength > 65535 (Uint16 overflow)", async () => {
  assert.equal(MAX_LITEMATIC_PALETTE_LENGTH, 65_535);

  // paletteLength=65537 and 65536 throw explicit RangeError
  assert.throws(
    () => unpackLitematicaBlockStates(new BigInt64Array(1), 1, 65_537),
    /PALETTE_LIMIT_EXCEEDED/,
  );
  assert.throws(
    () => unpackLitematicaBlockStates(new BigInt64Array(1), 1, 65_536),
    /PALETTE_LIMIT_EXCEEDED/,
  );
  assert.throws(
    () => packLitematicaBlockStates(new Uint16Array([0]), 65_537),
    /PALETTE_LIMIT_EXCEEDED/,
  );
  assert.throws(
    () => packLitematicaBlockStates(new Uint16Array([0]), 65_536),
    /PALETTE_LIMIT_EXCEEDED/,
  );

  // Boundary paletteLength=65535 (16 bits per entry) round-trips without silent truncation
  const boundaryIndices = new Uint16Array([0, 1, 32_767, 32_768, 65_534, 42, 65_534]);
  const packed = packLitematicaBlockStates(boundaryIndices, 65_535);
  assert.equal(packed.length, Math.ceil((boundaryIndices.length * 16) / 64));
  const unpacked = unpackLitematicaBlockStates(packed, boundaryIndices.length, 65_535);
  assert.deepEqual(unpacked, boundaryIndices);

  // pack rejects out-of-range voxel palette index
  assert.throws(
    () => packLitematicaBlockStates(new Uint16Array([0, 5]), 5),
    /Corrupt palette index 5 >= palette size 5/,
  );

  // writeLitematic rejects IR whose palette exceeds 65535
  const oversizedPalette = Array.from({ length: 65_537 }, (_, i) =>
    makeBlockState(`minecraft:test_block_${i}`),
  );
  const badIr: CanonicalVoxelIR = {
    edition: "java",
    versionId: "1.21.11",
    dataVersion: 4671,
    size: { x: 1, y: 1, z: 1 },
    palette: oversizedPalette,
    presence: new Uint8Array([VoxelPresence.BLOCK]),
    paletteIndices: new Uint16Array([0]),
    originalFrame: {
      format: "litematic",
      sourceDataVersion: 4671,
      litematicVersion: 7,
      litematicSubVersion: 1,
      regionName: "OversizedPalette",
      originalPosition: { x: 0, y: 0, z: 0 },
      originalSignedSize: { x: 1, y: 1, z: 1 },
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    sidecar: { blockEntities: [], entities: [], pendingBlockTicks: [], pendingFluidTicks: [] },
  };
  await assert.rejects(() => writeLitematic(badIr), /PALETTE_LIMIT_EXCEEDED/);

  // readLitematic rejects NBT file with 65537 palette entries, while inspectLitematicHeader still inspects it
  const nbtOversizedPalette = Array.from({ length: 65_537 }, (_, i) => ({
    Name: `minecraft:stone_${i}`,
  }));
  const oversizedPaletteBytes = await makeSyntheticLitematicBytes({
    regionName: "HugePaletteRegion",
    position: { x: 0, y: 64, z: 0 },
    signedSize: { x: 2, y: 1, z: 1 },
    palette: nbtOversizedPalette,
    blockStates: new BigInt64Array(1),
  });
  const inspectedPalette = await inspectLitematicHeader(oversizedPaletteBytes);
  assert.equal(inspectedPalette.regions[0]!.paletteLength, 65_537);
  assert.equal(inspectedPalette.regions[0]!.exceedsPaletteLimit, true);
  await assert.rejects(() => readLitematic(oversizedPaletteBytes), /PALETTE_LIMIT_EXCEEDED/);

  // readLitematic rejects NBT file with empty BlockStates when volume > 0 && paletteLength > 1
  const emptyStatesBytes = await makeSyntheticLitematicBytes({
    regionName: "EmptyStatesRegion",
    position: { x: 0, y: 64, z: 0 },
    signedSize: { x: 2, y: 1, z: 1 },
    palette: [{ Name: "minecraft:air" }, { Name: "minecraft:stone" }],
    blockStates: new BigInt64Array(0),
  });
  await assert.rejects(() => readLitematic(emptyStatesBytes), /TRUNCATED_BLOCK_STATES/);
});

test("3,467,196-voxel (3x B3 Starship) schematic rejects on default readLitematic cap, inspects cleanly, and reads with explicit maxVoxels", async () => {
  assert.equal(DEFAULT_MAX_VOXELS, 2_500_000);
  assert.equal(HARD_MAX_VOXELS, 8_500_000);

  // 137 * 57 * 444 = 3,467,196 voxels (3x B3 Starship along Z)
  const size = { x: 137, y: 57, z: 444 };
  const volume = size.x * size.y * size.z;
  assert.equal(volume, 3_467_196);

  // Build valid 2-bit packed BlockStates (108,350 longs) with 3 sentinel stone blocks (start, mid, last)
  const bitsPerEntry = 2;
  const requiredLongs = Math.ceil((volume * bitsPerEntry) / 64);
  assert.equal(requiredLongs, 108_350);
  const blockStates = new BigInt64Array(requiredLongs);

  const setTwoBit = (idx: number, paletteIdx: bigint): void => {
    const startBit = idx * bitsPerEntry;
    const startLong = Math.floor(startBit / 64);
    const bitOffset = startBit - startLong * 64;
    const cur = BigInt.asUintN(64, blockStates[startLong]!);
    const updated = cur | (paletteIdx << BigInt(bitOffset));
    blockStates[startLong] = BigInt.asIntN(64, updated);
  };
  const firstIdx = voxelIndex(0, 0, 0, size);
  const midIdx = voxelIndex(68, 28, 222, size);
  const lastIdx = voxelIndex(136, 56, 443, size);
  assert.equal(lastIdx, volume - 1);
  setTwoBit(firstIdx, 1n);
  setTwoBit(midIdx, 1n);
  setTwoBit(lastIdx, 1n);

  const bytes = await makeSyntheticLitematicBytes({
    regionName: "Starship3x",
    position: { x: 10, y: 64, z: -20 },
    signedSize: { x: -137, y: 57, z: 444 },
    palette: [{ Name: "minecraft:air" }, { Name: "minecraft:iron_block" }],
    blockStates,
    dataVersion: 4671,
    version: 7,
    subVersion: 1,
  });

  // 1. Default readLitematic rejects with VOXEL_LIMIT_EXCEEDED + region name + exact volume + bounds
  await assert.rejects(
    () => readLitematic(bytes),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /VOXEL_LIMIT_EXCEEDED/);
      assert.match(err.message, /Starship3x/);
      assert.match(err.message, /3467196/);
      assert.match(err.message, /137x57x444/);
      // Position=(10,64,-20), signedSize=(-137,57,444) => minCorner=(-126,64,-20), maxCorner=(10,120,423)
      assert.match(err.message, /\[-126,64,-20\]\.\.\[10,120,423\]/);
      return true;
    },
  );

  // 2. inspectLitematicHeader succeeds cleanly WITHOUT allocating voxel arrays or unpacking BlockStates
  const header = await inspectLitematicHeader(bytes);
  assert.equal(header.dataVersion, 4671);
  assert.equal(header.litematicVersion, 7);
  assert.equal(header.litematicSubVersion, 1);
  assert.deepEqual(header.regionNames, ["Starship3x"]);
  assert.equal(header.regions.length, 1);
  assert.equal(header.totalVolume, 3_467_196);
  assert.equal(header.exceedsDefaultVoxelLimit, true);
  assert.equal(header.exceedsHardVoxelLimit, false);

  const reg = header.regions[0]!;
  assert.equal(reg.name, "Starship3x");
  assert.deepEqual(reg.position, { x: 10, y: 64, z: -20 });
  assert.deepEqual(reg.signedSize, { x: -137, y: 57, z: 444 });
  assert.deepEqual(reg.absSize, { x: 137, y: 57, z: 444 });
  assert.deepEqual(reg.minCorner, { x: -126, y: 64, z: -20 });
  assert.deepEqual(reg.maxCorner, { x: 10, y: 120, z: 423 });
  assert.equal(reg.volume, 3_467_196);
  assert.equal(reg.paletteLength, 2);
  assert.equal(reg.blockStatesLongCount, 108_350);
  assert.equal(reg.exceedsDefaultVoxelLimit, true);
  assert.equal(reg.exceedsHardVoxelLimit, false);
  assert.equal(reg.exceedsPaletteLimit, false);

  // 3. inspectLitematicHeader respects maxDecompressedBytes breaker
  await assert.rejects(
    () => inspectLitematicHeader(bytes, { maxDecompressedBytes: 1024 }),
    DecompressionLimitError,
  );

  // 4. Explicit maxVoxels override within HARD_MAX_VOXELS (8,500,000) succeeds and unpacks accurately
  const ir = await readLitematic(bytes, { maxVoxels: 4_000_000 });
  assert.deepEqual(ir.size, size);
  assert.equal(ir.paletteIndices.length, volume);
  assert.equal(ir.paletteIndices[firstIdx], 1);
  assert.equal(ir.paletteIndices[midIdx], 1);
  assert.equal(ir.paletteIndices[lastIdx], 1);
  assert.equal(ir.paletteIndices[1], 0);
  assert.equal(ir.presence[lastIdx], VoxelPresence.BLOCK);
  assert.equal(ir.presence[1], VoxelPresence.AIR);

  // 5. Requesting maxVoxels above HARD_MAX_VOXELS is rejected
  await assert.rejects(
    () => readLitematic(bytes, { maxVoxels: HARD_MAX_VOXELS + 1 }),
    /VOXEL_LIMIT_EXCEEDED/,
  );
});

test("inspectLitematicHeader summarizes multi-region schematics and overlaps", async () => {
  const bytes = await makeSyntheticLitematicBytes({
    regionName: "WingA",
    position: { x: 0, y: 64, z: 0 },
    signedSize: { x: 4, y: 4, z: 4 },
    palette: [{ Name: "minecraft:air" }, { Name: "minecraft:stone" }],
    blockStates: new BigInt64Array(2),
    extraRegions: {
      WingB: {
        position: { x: 2, y: 64, z: 0 },
        signedSize: { x: 4, y: 4, z: 4 },
        palette: [{ Name: "minecraft:air" }, { Name: "minecraft:oak_planks" }, { Name: "minecraft:glass" }],
        blockStates: new BigInt64Array(2),
      },
    },
  });

  const header = await inspectLitematicHeader(bytes);
  assert.deepEqual(header.regionNames, ["WingA", "WingB"]);
  assert.equal(header.overlapCount, 1);
  assert.equal(header.totalVolume, 128);
  assert.equal(header.regions[0]!.paletteLength, 2);
  assert.equal(header.regions[1]!.paletteLength, 3);
  assert.equal(header.exceedsDefaultVoxelLimit, false);
});

test("getVersionContext returns MC_1_21_11_VERSION_CONTEXT for 4671 and read-only/unsupported context for other DataVersions", () => {
  const supported = getVersionContext(4671);
  assert.strictEqual(supported, MC_1_21_11_VERSION_CONTEXT);
  assert.equal(supported.edition, "java");
  assert.equal(supported.versionId, "1.21.11");
  assert.equal(supported.dataVersion, 4671);
  assert.equal(supported.capabilities.identify, true);
  assert.equal(supported.capabilities.readOnly, true);
  assert.equal(supported.capabilities.sameVersionEdit, true);
  assert.equal(supported.capabilities.render, true);
  assert.equal(supported.capabilities.blueprintExport, true);
  assert.equal(supported.capabilities.worldWriteBack, true);
  assert.equal(supported.capabilities.liveActionVerify, true);

  // D2: Java 26.2 (dv=4903) has authentic offline snapshot for blueprints, while worldWriteBack & liveActionVerify STAY FALSE!
  const v262 = getVersionContext(4903);
  assert.equal(v262.edition, "java");
  assert.equal(v262.versionId, "26.2");
  assert.equal(v262.dataVersion, 4903);
  assert.equal(v262.capabilities.identify, true);
  assert.equal(v262.capabilities.readOnly, true);
  assert.equal(v262.capabilities.sameVersionEdit, true);
  assert.equal(v262.capabilities.render, true);
  assert.equal(v262.capabilities.blueprintExport, true);
  assert.equal(v262.capabilities.worldWriteBack, false);
  assert.equal(v262.capabilities.liveActionVerify, false);

  for (const [dv, expectedLabel] of [
    [2586, "1.16.5"],
    [3465, "1.20.1"],
    [4780, "26.1"],
    [99999, "dv-99999"],
  ] as const) {
    const unsupported = getVersionContext(dv);
    assert.equal(unsupported.edition, "java");
    assert.equal(unsupported.dataVersion, dv);
    assert.equal(unsupported.versionId, expectedLabel);
    assert.equal(unsupported.capabilities.identify, true);
    assert.equal(unsupported.capabilities.readOnly, true);
    assert.equal(unsupported.capabilities.sameVersionEdit, false);
    assert.equal(unsupported.capabilities.render, false);
    assert.equal(unsupported.capabilities.blueprintExport, false);
    assert.equal(unsupported.capabilities.worldWriteBack, false);
    assert.equal(unsupported.capabilities.liveActionVerify, false);
  }

  const unknownZero = getVersionContext(0);
  assert.equal(unknownZero.dataVersion, 0);
  assert.equal(unknownZero.capabilities.identify, false);
  assert.equal(unknownZero.capabilities.readOnly, true);
  assert.equal(unknownZero.capabilities.sameVersionEdit, false);
  assert.equal(unknownZero.capabilities.blueprintExport, false);
  assert.equal(unknownZero.capabilities.worldWriteBack, false);
  assert.equal(unknownZero.capabilities.liveActionVerify, false);

  // Confirm existing snapshot exports stay 100% intact
  assert.equal(isSupportedRenovationDataVersion(4671), true);
  assert.equal(isSupportedRenovationDataVersion(4903), true);
  assert.equal(isSupportedRenovationDataVersion(3465), false);
  assert.doesNotThrow(() => assertSupportedRenovationVersion(4671));
  assert.doesNotThrow(() => assertSupportedRenovationVersion(4903));
  assert.throws(() => assertSupportedRenovationVersion(3465), /Unsupported Minecraft DataVersion 3465/);
  const snap = loadMc12111Snapshot();
  assert.equal(isValidBlockState(snap, makeBlockState("minecraft:stone")), true);
  assert.equal(getBlockPhysics(snap, makeBlockState("minecraft:stone")).occludes, true);
  assert.equal(classifyItem(snap, "minecraft:diamond"), "valuables");
});
