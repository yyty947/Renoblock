import * as NBT from "nbtify";
import {
  makeBlockState,
  parseStateStr,
  VoxelPresence,
  type BlockStateSpec,
  type CanonicalVoxelIR,
  type DesensitizedBlockEntityMeta,
  type DesensitizedEntityMeta,
  type OriginalSchematicFrame,
  type RawNbtSidecar,
  type Size3,
  type Vec3,
} from "@renoblock/contracts";
import { DEFAULT_MAX_DECOMPRESSED_BYTES, gunzipConcatSafe, gzipCompress } from "./gzip.js";
import {
  assertBlueprintExportCompatible,
  assertValidVolumeBudget,
  computeMinCorner,
  deepCloneNbt,
  DEFAULT_MAX_VOXELS,
  desensitizeBlockEntity,
  HARD_MAX_VOXELS,
  MAX_LITEMATIC_PALETTE_LENGTH,
  normalizeEntityFromFirstCorner,
  shiftEntityInNbt,
} from "./litematic.js";
import {
  assertVersionCapability,
  getVersionContext,
  isCanonicalAirBlockId,
  loadVersionSnapshotOrFallbackReadOnly,
  type McVersionSnapshot,
} from "./snapshot.js";

const MAX_SCHEM_DIMENSION = 32_767; // Sponge Width/Height/Length are signed 16-bit TAG_Short

export interface SchemHeaderInspection {
  readonly format: "schem";
  readonly schemVersion: 2 | 3;
  readonly dataVersion: number;
  readonly versionId: string;
  readonly size: Size3;
  readonly offset: Vec3;
  readonly weOffset?: Vec3;
  readonly volume: number;
  readonly totalVolume: number;
  readonly paletteLength: number;
  readonly blockDataByteLength: number;
  readonly blockEntityCount: number;
  readonly entityCount: number;
  readonly hasBiomes: boolean;
  readonly defaultMaxVoxels: number;
  readonly hardMaxVoxels: number;
  readonly exceedsDefaultVoxelLimit: boolean;
  readonly exceedsHardVoxelLimit: boolean;
  readonly exceedsPaletteLimit: boolean;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface InspectSchemHeaderOptions {
  readonly maxDecompressedBytes?: number;
}

export interface ReadSchemOptions {
  readonly requireSupportedDataVersion?: boolean;
  readonly maxDecompressedBytes?: number;
  readonly maxVoxels?: number;
  readonly snapshot?: McVersionSnapshot;
}

export interface WriteSchemOptions {
  readonly schemVersion?: 2 | 3;
  readonly allowFormatLossyFields?: boolean;
  readonly author?: string;
  readonly name?: string;
}

function toNum(v: unknown, fallback = 0): number {
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  if (v && typeof v === "object" && "valueOf" in v) {
    const prim = (v as { valueOf(): unknown }).valueOf();
    if (typeof prim === "number") return prim;
    if (typeof prim === "bigint") return Number(prim);
  }
  return fallback;
}

function isStrictInt(v: unknown): boolean {
  if (typeof v === "number") return Number.isSafeInteger(v);
  if (typeof v === "bigint") return true;
  if (v instanceof NBT.Int8 || v instanceof NBT.Int16 || v instanceof NBT.Int32) {
    return Number.isSafeInteger(v.valueOf());
  }
  return false;
}

function readInt3(val: unknown, fallback: Vec3 = { x: 0, y: 0, z: 0 }): Vec3 {
  if (val instanceof Int32Array && val.length >= 3) {
    return { x: val[0]!, y: val[1]!, z: val[2]! };
  }
  if (Array.isArray(val) && val.length >= 3) {
    return { x: toNum(val[0], fallback.x), y: toNum(val[1], fallback.y), z: toNum(val[2], fallback.z) };
  }
  return { ...fallback };
}

function extractWeOffset(metadata: Record<string, unknown> | undefined): Vec3 | undefined {
  if (!metadata) return undefined;
  if (
    metadata.WEOffsetX !== undefined &&
    metadata.WEOffsetY !== undefined &&
    metadata.WEOffsetZ !== undefined
  ) {
    return {
      x: toNum(metadata.WEOffsetX),
      y: toNum(metadata.WEOffsetY),
      z: toNum(metadata.WEOffsetZ),
    };
  }
  const we = metadata.WorldEdit;
  if (we && typeof we === "object" && !Array.isArray(we)) {
    const off = (we as Record<string, unknown>).Offset;
    if (off instanceof Int32Array && off.length >= 3) {
      return { x: off[0]!, y: off[1]!, z: off[2]! };
    }
    if (Array.isArray(off) && off.length >= 3) {
      return { x: toNum(off[0]), y: toNum(off[1]), z: toNum(off[2]) };
    }
  }
  return undefined;
}

function unwrapSchemRoot(root: Record<string, unknown>): Record<string, unknown> {
  if (
    root.Version === undefined &&
    root.Schematic &&
    typeof root.Schematic === "object" &&
    !Array.isArray(root.Schematic)
  ) {
    return root.Schematic as Record<string, unknown>;
  }
  return root;
}

function parseSchemStateStr(rawKey: string): BlockStateSpec {
  const parsed = parseStateStr(rawKey);
  const fullId = parsed.blockId.includes(":") ? parsed.blockId : `minecraft:${parsed.blockId}`;
  return fullId === parsed.blockId ? parsed : makeBlockState(fullId, parsed.properties);
}

/**
 * Decodes Sponge Schematic unsigned LEB128 varint-encoded BlockData into dense palette indices.
 * Strictly rejects truncation, 32-bit varint overflow, and out-of-range/unmapped palette indices.
 */
export function decodeSchemVarints(
  bytes: Int8Array | Uint8Array,
  expectedVolume: number,
  rawIdToDenseIndex: ReadonlyMap<number, number> | Int32Array,
): Uint16Array {
  if (!(bytes instanceof Int8Array) && !(bytes instanceof Uint8Array)) {
    throw new TypeError("Invalid Sponge BlockData: expected Int8Array or Uint8Array");
  }
  if (!Number.isSafeInteger(expectedVolume) || expectedVolume < 0) {
    throw new RangeError(`Invalid Sponge volume ${expectedVolume}: expected non-negative integer`);
  }

  const out = new Uint16Array(expectedVolume);
  const len = bytes.length;
  let cursor = 0;

  for (let i = 0; i < expectedVolume; i++) {
    let value = 0;
    let shift = 0;
    let byteCount = 0;

    while (true) {
      if (cursor >= len) {
        throw new RangeError(
          `TRUNCATED_SCHEM_BLOCK_DATA: Unexpected end of varint BlockData at voxel ${i}/${expectedVolume} (byte ${cursor}/${len})`,
        );
      }
      const b = bytes[cursor++]! & 0xff;
      byteCount++;
      if (byteCount > 5 || (byteCount === 5 && (b & 0xf0) !== 0)) {
        throw new RangeError(
          `VARINT_OVERFLOW: Sponge BlockData varint exceeds 32-bit unsigned range at voxel ${i} (byte ${cursor - 1})`,
        );
      }
      value |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }

    const rawId = value >>> 0;
    let denseIdx: number | undefined;
    if (rawIdToDenseIndex instanceof Int32Array) {
      if (rawId < rawIdToDenseIndex.length) {
        const mapped = rawIdToDenseIndex[rawId]!;
        if (mapped >= 0) denseIdx = mapped;
      }
    } else {
      denseIdx = rawIdToDenseIndex.get(rawId);
    }

    if (denseIdx === undefined) {
      throw new RangeError(
        `INVALID_SCHEM_PALETTE_INDEX: Sponge BlockData references unmapped palette index ${rawId} at voxel ${i}`,
      );
    }
    if (denseIdx >= MAX_LITEMATIC_PALETTE_LENGTH) {
      throw new RangeError(
        `PALETTE_LIMIT_EXCEEDED: Sponge dense palette index ${denseIdx} exceeds Uint16 limit (${MAX_LITEMATIC_PALETTE_LENGTH})`,
      );
    }
    out[i] = denseIdx;
  }

  if (cursor < len) {
    throw new RangeError(
      `TRAILING_SCHEM_BLOCK_DATA: Sponge BlockData has ${len - cursor} unexpected trailing byte(s) after decoding ${expectedVolume} voxels`,
    );
  }

  return out;
}

/**
 * Encodes dense Uint16 palette indices as unsigned LEB128 varints packed into a signed NBT ByteArray (`Int8Array`).
 */
export function encodeSchemVarints(indices: Uint16Array): Int8Array {
  const maxBytes = indices.length * 3;
  const buf = new Uint8Array(maxBytes);
  let pos = 0;

  for (let i = 0; i < indices.length; i++) {
    let v = indices[i]! >>> 0;
    while ((v & ~0x7f) !== 0) {
      buf[pos++] = (v & 0x7f) | 0x80;
      v >>>= 7;
    }
    buf[pos++] = v & 0x7f;
  }

  return new Int8Array(buf.buffer, buf.byteOffset, pos);
}

interface ParsedSchemRaw {
  readonly schem: Record<string, unknown>;
  readonly schemVersion: 2 | 3;
  readonly dataVersion: number;
  readonly size: Size3;
  readonly offset: Vec3;
  readonly weOffset?: Vec3;
  readonly metadata: Record<string, unknown>;
  readonly paletteObj: Record<string, unknown>;
  readonly blockData: Int8Array | Uint8Array;
  readonly rawBlockEntities: readonly Record<string, unknown>[];
  readonly rawEntities: readonly Record<string, unknown>[];
  readonly hasBiomes: boolean;
}

async function parseSchemContainer(
  bytes: Uint8Array,
  maxDecompressedBytes: number,
): Promise<ParsedSchemRaw> {
  const inflated = gunzipConcatSafe(bytes, maxDecompressedBytes);
  const parsed = await NBT.read(inflated, { endian: "big", compression: null, bedrockLevel: false });
  if (!parsed.data || typeof parsed.data !== "object" || Array.isArray(parsed.data)) {
    throw new Error("Invalid Sponge .schem NBT: root tag is not a compound");
  }

  const schem = unwrapSchemRoot(parsed.data as Record<string, unknown>);
  const rawVersion = toNum(schem.Version, 0);
  if (rawVersion !== 2 && rawVersion !== 3) {
    throw new Error(
      `UNSUPPORTED_SCHEM_VERSION: Sponge schematic Version ${rawVersion} is not supported (expected Version 2 or 3).`,
    );
  }
  const schemVersion: 2 | 3 = rawVersion;
  const dataVersion = toNum(schem.DataVersion, 0);

  const width = toNum(schem.Width, 0);
  const height = toNum(schem.Height, 0);
  const length = toNum(schem.Length, 0);
  const size: Size3 = { x: width, y: height, z: length };
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    !Number.isSafeInteger(length) ||
    width < 1 ||
    height < 1 ||
    length < 1
  ) {
    throw new RangeError(
      `Invalid Sponge .schem dimensions (${String(width)}x${String(height)}x${String(length)}): expected positive integers`,
    );
  }

  const offset = readInt3(schem.Offset, { x: 0, y: 0, z: 0 });
  const metadata =
    schem.Metadata && typeof schem.Metadata === "object" && !Array.isArray(schem.Metadata)
      ? (schem.Metadata as Record<string, unknown>)
      : {};
  const weOffset = extractWeOffset(metadata);

  let paletteObj: Record<string, unknown>;
  let blockData: Int8Array | Uint8Array;
  let rawBlockEntities: readonly Record<string, unknown>[];
  let hasBiomes: boolean;

  if (schemVersion === 3) {
    const blocks = schem.Blocks;
    if (!blocks || typeof blocks !== "object" || Array.isArray(blocks)) {
      throw new Error("Invalid Sponge v3 .schem: missing Blocks compound");
    }
    const blocksObj = blocks as Record<string, unknown>;
    if (!blocksObj.Palette || typeof blocksObj.Palette !== "object" || Array.isArray(blocksObj.Palette)) {
      throw new Error("Invalid Sponge v3 .schem: missing Blocks.Palette compound");
    }
    paletteObj = blocksObj.Palette as Record<string, unknown>;
    if (!(blocksObj.Data instanceof Int8Array) && !(blocksObj.Data instanceof Uint8Array)) {
      throw new Error("Invalid Sponge v3 .schem: Blocks.Data must be a ByteArray");
    }
    blockData = blocksObj.Data;
    rawBlockEntities = Array.isArray(blocksObj.BlockEntities)
      ? (blocksObj.BlockEntities as Record<string, unknown>[])
      : [];
    hasBiomes = Boolean(schem.Biomes && typeof schem.Biomes === "object" && !Array.isArray(schem.Biomes));
  } else {
    if (!schem.Palette || typeof schem.Palette !== "object" || Array.isArray(schem.Palette)) {
      throw new Error("Invalid Sponge v2 .schem: missing Palette compound");
    }
    paletteObj = schem.Palette as Record<string, unknown>;
    if (!(schem.BlockData instanceof Int8Array) && !(schem.BlockData instanceof Uint8Array)) {
      throw new Error("Invalid Sponge v2 .schem: BlockData must be a ByteArray");
    }
    blockData = schem.BlockData;
    rawBlockEntities = Array.isArray(schem.BlockEntities)
      ? (schem.BlockEntities as Record<string, unknown>[])
      : Array.isArray(schem.TileEntities)
        ? (schem.TileEntities as Record<string, unknown>[])
        : [];
    hasBiomes = schem.BiomeData !== undefined || schem.BiomePalette !== undefined;
  }

  const rawEntities = Array.isArray(schem.Entities)
    ? (schem.Entities as Record<string, unknown>[])
    : [];

  return {
    schem,
    schemVersion,
    dataVersion,
    size,
    offset,
    ...(weOffset ? { weOffset } : {}),
    metadata,
    paletteObj,
    blockData,
    rawBlockEntities,
    rawEntities,
    hasBiomes,
  };
}

/**
 * Inspects Sponge `.schem` (v2 & v3) metadata, dimensions, offset, palette size, and entity/BE counts
 * without decoding varints or allocating voxel buffers.
 */
export async function inspectSchemHeader(
  bytes: Uint8Array,
  options: InspectSchemHeaderOptions = {},
): Promise<SchemHeaderInspection> {
  const maxBytes = options.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;
  const parsed = await parseSchemContainer(bytes, maxBytes);
  const volumeBig = BigInt(parsed.size.x) * BigInt(parsed.size.y) * BigInt(parsed.size.z);
  const volume = Number(volumeBig);
  const paletteLength = Object.keys(parsed.paletteObj).length;
  const vc = getVersionContext(parsed.dataVersion);

  return {
    format: "schem",
    schemVersion: parsed.schemVersion,
    dataVersion: parsed.dataVersion,
    versionId: vc.versionId,
    size: parsed.size,
    offset: parsed.offset,
    ...(parsed.weOffset ? { weOffset: parsed.weOffset } : {}),
    volume,
    totalVolume: volume,
    paletteLength,
    blockDataByteLength: parsed.blockData.length,
    blockEntityCount: parsed.rawBlockEntities.length,
    entityCount: parsed.rawEntities.length,
    hasBiomes: parsed.hasBiomes,
    defaultMaxVoxels: DEFAULT_MAX_VOXELS,
    hardMaxVoxels: HARD_MAX_VOXELS,
    exceedsDefaultVoxelLimit: volumeBig > BigInt(DEFAULT_MAX_VOXELS),
    exceedsHardVoxelLimit: volumeBig > BigInt(HARD_MAX_VOXELS),
    exceedsPaletteLimit: paletteLength > MAX_LITEMATIC_PALETTE_LENGTH,
    metadata: deepCloneNbt(parsed.metadata),
  };
}

/**
 * Reads Sponge `.schem` v2 or v3 bytes into a `CanonicalVoxelIR` with strict gzip-bomb,
 * volume-budget, varint, palette-range, version-capability, and desensitization guarantees.
 */
export async function readSchem(
  bytes: Uint8Array,
  options: ReadSchemOptions = {},
): Promise<CanonicalVoxelIR> {
  const maxBytes = options.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;
  const maxVoxels = options.maxVoxels ?? DEFAULT_MAX_VOXELS;

  const parsed = await parseSchemContainer(bytes, maxBytes);

  if (options.requireSupportedDataVersion !== false) {
    assertVersionCapability(parsed.dataVersion, "sameVersionEdit", "schem import");
  }

  const volume = assertValidVolumeBudget(parsed.size, maxVoxels, "schem import");

  // Parse Palette: map stateStr -> raw integer ID, sort by raw ID for deterministic dense indexing
  const rawEntries: Array<{ readonly rawId: number; readonly spec: BlockStateSpec }> = [];
  const seenRawIds = new Set<number>();
  let maxRawId = 0;

  for (const [stateKey, rawVal] of Object.entries(parsed.paletteObj)) {
    if (!isStrictInt(rawVal)) {
      throw new RangeError(`Invalid Sponge Palette entry "${stateKey}": index must be an integer`);
    }
    const rawId = toNum(rawVal, -1);
    if (!Number.isSafeInteger(rawId) || rawId < 0) {
      throw new RangeError(`Invalid Sponge Palette index ${rawId} for "${stateKey}": must be >= 0`);
    }
    if (seenRawIds.has(rawId)) {
      throw new RangeError(`Duplicate Sponge Palette index ${rawId} for "${stateKey}"`);
    }
    seenRawIds.add(rawId);
    if (rawId > maxRawId) maxRawId = rawId;
    rawEntries.push({ rawId, spec: parseSchemStateStr(stateKey) });
  }

  if (rawEntries.length === 0) {
    throw new Error("Invalid Sponge .schem: Palette is empty");
  }
  if (rawEntries.length > MAX_LITEMATIC_PALETTE_LENGTH) {
    throw new RangeError(
      `PALETTE_LIMIT_EXCEEDED: Sponge Palette length ${rawEntries.length} exceeds maximum supported Uint16 palette size (${MAX_LITEMATIC_PALETTE_LENGTH})`,
    );
  }

  rawEntries.sort((a, b) => a.rawId - b.rawId);
  const palette: BlockStateSpec[] = new Array(rawEntries.length);
  const useFastArray = maxRawId < 1_000_000;
  const rawIdToDense: Int32Array | Map<number, number> = useFastArray
    ? new Int32Array(maxRawId + 1).fill(-1)
    : new Map<number, number>();

  for (let denseIdx = 0; denseIdx < rawEntries.length; denseIdx++) {
    const entry = rawEntries[denseIdx]!;
    palette[denseIdx] = entry.spec;
    if (rawIdToDense instanceof Int32Array) {
      rawIdToDense[entry.rawId] = denseIdx;
    } else {
      rawIdToDense.set(entry.rawId, denseIdx);
    }
  }

  const paletteIndices = decodeSchemVarints(parsed.blockData, volume, rawIdToDense);
  const presence = new Uint8Array(volume);
  const isAirPalette = palette.map((p) => isCanonicalAirBlockId(p.blockId));
  for (let i = 0; i < volume; i++) {
    presence[i] = isAirPalette[paletteIndices[i]!] ? VoxelPresence.AIR : VoxelPresence.BLOCK;
  }

  const snapshot = options.snapshot ?? loadVersionSnapshotOrFallbackReadOnly(parsed.dataVersion);

  // Normalize & desensitize BlockEntities identically to litematic.ts
  const blockEntities: Array<{
    readonly pos: Vec3;
    readonly meta: DesensitizedBlockEntityMeta;
    readonly rawNbt: unknown;
  }> = [];

  for (const rawBe of parsed.rawBlockEntities) {
    if (!rawBe || typeof rawBe !== "object" || Array.isArray(rawBe)) continue;
    const pos =
      rawBe.Pos !== undefined
        ? readInt3(rawBe.Pos)
        : { x: toNum(rawBe.x), y: toNum(rawBe.y), z: toNum(rawBe.z) };
    const canonical: Record<string, unknown> = {};

    if (
      parsed.schemVersion === 3 &&
      rawBe.Data &&
      typeof rawBe.Data === "object" &&
      !Array.isArray(rawBe.Data)
    ) {
      for (const [k, v] of Object.entries(rawBe.Data as Record<string, unknown>)) {
        canonical[k] = deepCloneNbt(v);
      }
    }
    for (const [k, v] of Object.entries(rawBe)) {
      if (k === "Pos" || k === "Id" || k === "id" || (parsed.schemVersion === 3 && k === "Data")) {
        continue;
      }
      canonical[k] = deepCloneNbt(v);
    }

    const dataId =
      parsed.schemVersion === 3 &&
      rawBe.Data &&
      typeof rawBe.Data === "object" &&
      typeof (rawBe.Data as Record<string, unknown>).id === "string"
        ? String((rawBe.Data as Record<string, unknown>).id)
        : undefined;
    const beId = String(rawBe.Id ?? rawBe.id ?? dataId ?? "minecraft:unknown");
    canonical.id = beId;
    canonical.x = new NBT.Int32(pos.x);
    canonical.y = new NBT.Int32(pos.y);
    canonical.z = new NBT.Int32(pos.z);

    const meta = desensitizeBlockEntity(canonical, snapshot);
    blockEntities.push({ pos: meta.pos, meta, rawNbt: canonical });
  }

  // Normalize & desensitize Entities identically to litematic.ts
  // Sponge v2 (WorldEdit/FAWE) stores Entity.Pos in Offset-shifted space (`local + Offset`);
  // Sponge v3 stores Entity.Pos strictly relative to schematic `[0,0,0]`.
  const entityOriginShift: Vec3 =
    parsed.schemVersion === 2
      ? { x: -parsed.offset.x, y: -parsed.offset.y, z: -parsed.offset.z }
      : { x: 0, y: 0, z: 0 };

  const entities: Array<{
    readonly meta: DesensitizedEntityMeta;
    readonly rawNbt: unknown;
  }> = [];

  for (const rawEnt of parsed.rawEntities) {
    if (!rawEnt || typeof rawEnt !== "object" || Array.isArray(rawEnt)) continue;
    const canonical: Record<string, unknown> = {};

    if (
      parsed.schemVersion === 3 &&
      rawEnt.Data &&
      typeof rawEnt.Data === "object" &&
      !Array.isArray(rawEnt.Data)
    ) {
      for (const [k, v] of Object.entries(rawEnt.Data as Record<string, unknown>)) {
        canonical[k] = deepCloneNbt(v);
      }
    }
    for (const [k, v] of Object.entries(rawEnt)) {
      if (k === "Id" || k === "id" || k === "Pos" || (parsed.schemVersion === 3 && k === "Data")) {
        continue;
      }
      canonical[k] = deepCloneNbt(v);
    }

    const dataId =
      parsed.schemVersion === 3 &&
      rawEnt.Data &&
      typeof rawEnt.Data === "object" &&
      typeof (rawEnt.Data as Record<string, unknown>).id === "string"
        ? String((rawEnt.Data as Record<string, unknown>).id)
        : undefined;
    canonical.id = String(rawEnt.Id ?? rawEnt.id ?? dataId ?? "minecraft:unknown");

    const rawPos = Array.isArray(rawEnt.Pos)
      ? rawEnt.Pos
      : Array.isArray(canonical.Pos)
        ? canonical.Pos
        : [0, 0, 0];
    canonical.Pos = [toNum(rawPos[0]), toNum(rawPos[1]), toNum(rawPos[2])];

    const meta = normalizeEntityFromFirstCorner(canonical, entityOriginShift);
    entities.push({ meta, rawNbt: canonical });
  }

  const preservedMetadata: Record<string, unknown> = deepCloneNbt(parsed.metadata);
  if (parsed.hasBiomes) {
    if (parsed.schemVersion === 3) {
      preservedMetadata.__renoblockBiomes = {
        version: 3,
        size: { ...parsed.size },
        biomes: deepCloneNbt(parsed.schem.Biomes),
      };
    } else {
      preservedMetadata.__renoblockBiomes = {
        version: 2,
        size: { ...parsed.size },
        ...(parsed.schem.BiomePalette !== undefined
          ? { biomePalette: deepCloneNbt(parsed.schem.BiomePalette) }
          : {}),
        ...(parsed.schem.BiomeData !== undefined
          ? { biomeData: deepCloneNbt(parsed.schem.BiomeData) }
          : {}),
        ...(parsed.schem.BiomePaletteMax !== undefined
          ? { biomePaletteMax: toNum(parsed.schem.BiomePaletteMax) }
          : {}),
      };
    }
  }

  const metaName =
    typeof parsed.metadata.Name === "string" && parsed.metadata.Name.trim().length > 0
      ? parsed.metadata.Name.trim()
      : "Schematic";

  const originalFrame: OriginalSchematicFrame = {
    format: "schem",
    sourceDataVersion: parsed.dataVersion,
    schemVersion: parsed.schemVersion,
    regionName: metaName,
    sourceRegionCount: 1,
    sourceRegionNames: [metaName],
    originalPosition: parsed.offset,
    originalSignedSize: parsed.size,
    negativeShift: { x: 0, y: 0, z: 0 },
    metadata: preservedMetadata,
  };

  const versionCtx = getVersionContext(parsed.dataVersion);
  const sidecar: RawNbtSidecar = {
    blockEntities,
    entities,
    pendingBlockTicks: [],
    pendingFluidTicks: [],
  };

  return {
    edition: versionCtx.edition,
    versionId: versionCtx.versionId,
    dataVersion: parsed.dataVersion,
    size: parsed.size,
    palette,
    presence,
    paletteIndices,
    originalFrame,
    sidecar,
  };
}

/**
 * Writes a `CanonicalVoxelIR` to Sponge `.schem` format (defaults to Sponge v3 wrapped `Schematic` root;
 * pass `{ schemVersion: 2 }` to write Sponge v2).
 * Enforces `checkBlueprintExportCompatibility(ir, "schem")` unless `allowFormatLossyFields: true`.
 */
export async function writeSchem(
  ir: CanonicalVoxelIR,
  options: WriteSchemOptions = {},
): Promise<Uint8Array> {
  const schemVersion: 2 | 3 = options.schemVersion ?? 3;
  assertBlueprintExportCompatible(ir, "schem", {
    schemVersion,
    ...(options.allowFormatLossyFields !== undefined
      ? { allowFormatLossyFields: options.allowFormatLossyFields }
      : {}),
  });

  if (
    ir.size.x > MAX_SCHEM_DIMENSION ||
    ir.size.y > MAX_SCHEM_DIMENSION ||
    ir.size.z > MAX_SCHEM_DIMENSION
  ) {
    throw new RangeError(
      `SCHEM_DIMENSION_LIMIT_EXCEEDED: Sponge .schem dimensions (${ir.size.x}x${ir.size.y}x${ir.size.z}) exceed signed Int16 max (${MAX_SCHEM_DIMENSION})`,
    );
  }
  const volume = assertValidVolumeBudget(ir.size, HARD_MAX_VOXELS, "writeSchem");

  // Compact used palette states in deterministic order
  const usedPalette: BlockStateSpec[] = [];
  const stateToIdx = new Map<string, number>();
  const intern = (spec: BlockStateSpec): number => {
    const existing = stateToIdx.get(spec.stateStr);
    if (existing !== undefined) return existing;
    const idx = usedPalette.length;
    if (idx >= MAX_LITEMATIC_PALETTE_LENGTH) {
      throw new RangeError(
        `PALETTE_LIMIT_EXCEEDED: Exported Sponge palette exceeds Uint16 limit (${MAX_LITEMATIC_PALETTE_LENGTH})`,
      );
    }
    usedPalette.push(spec);
    stateToIdx.set(spec.stateStr, idx);
    return idx;
  };

  const remapped = new Uint16Array(volume);
  const canonicalAirSpec = makeBlockState("minecraft:air");

  for (let i = 0; i < volume; i++) {
    const pres = ir.presence[i]!;
    if (pres === VoxelPresence.BLOCK) {
      const pIdx = ir.paletteIndices[i]!;
      const spec = ir.palette[pIdx];
      if (!spec) {
        throw new RangeError(`Corrupt IR palette index ${pIdx} >= palette length ${ir.palette.length} at voxel ${i}`);
      }
      remapped[i] = intern(spec);
    } else if (pres === VoxelPresence.AIR) {
      const spec = ir.palette[ir.paletteIndices[i]!];
      remapped[i] = intern(spec && isCanonicalAirBlockId(spec.blockId) ? spec : canonicalAirSpec);
    } else {
      // Explicitly allowed via allowFormatLossyFields: true
      remapped[i] = intern(canonicalAirSpec);
    }
  }

  const paletteNbt: Record<string, NBT.Int32> = {};
  for (let i = 0; i < usedPalette.length; i++) {
    paletteNbt[usedPalette[i]!.stateStr] = new NBT.Int32(i);
  }
  const encodedBlockData = encodeSchemVarints(remapped);

  // Exact 1:1 in-place Offset = origMinCorner + negativeShift
  const frame = ir.originalFrame;
  const origMin = computeMinCorner(frame.originalPosition, frame.originalSignedSize);
  const outOffset: Vec3 = {
    x: origMin.x + frame.negativeShift.x,
    y: origMin.y + frame.negativeShift.y,
    z: origMin.z + frame.negativeShift.z,
  };

  // Preserve clean Metadata (including WEOffsetX/Y/Z shifted by negativeShift), never leaking internal keys
  const prevMeta = (frame.metadata ?? {}) as Record<string, unknown>;
  const outMeta: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(prevMeta)) {
    if (k.startsWith("__renoblock")) continue;
    outMeta[k] = deepCloneNbt(v);
  }
  if (
    prevMeta.WEOffsetX !== undefined &&
    prevMeta.WEOffsetY !== undefined &&
    prevMeta.WEOffsetZ !== undefined
  ) {
    outMeta.WEOffsetX = new NBT.Int32(toNum(prevMeta.WEOffsetX) + frame.negativeShift.x);
    outMeta.WEOffsetY = new NBT.Int32(toNum(prevMeta.WEOffsetY) + frame.negativeShift.y);
    outMeta.WEOffsetZ = new NBT.Int32(toNum(prevMeta.WEOffsetZ) + frame.negativeShift.z);
  }
  if (options.name !== undefined) outMeta.Name = options.name;
  else if (outMeta.Name === undefined) outMeta.Name = frame.regionName;
  if (options.author !== undefined) outMeta.Author = options.author;
  else if (outMeta.Author === undefined) outMeta.Author = "Renoblock";
  if (outMeta.Date === undefined) outMeta.Date = BigInt(Date.now());

  const savedBiomes = prevMeta.__renoblockBiomes as
    | {
        readonly version: 2 | 3;
        readonly size: Size3;
        readonly biomes?: unknown;
        readonly biomePalette?: unknown;
        readonly biomeData?: unknown;
        readonly biomePaletteMax?: number;
      }
    | undefined;
  const biomesSizeMatches =
    savedBiomes !== undefined &&
    savedBiomes.size.x === ir.size.x &&
    savedBiomes.size.y === ir.size.y &&
    savedBiomes.size.z === ir.size.z;

  if (schemVersion === 3) {
    const blockEntitiesNbt = ir.sidecar.blockEntities.map((be) => {
      const cloned = deepCloneNbt(be.rawNbt) as Record<string, unknown>;
      const data: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(cloned)) {
        if (k === "id" || k === "Id" || k === "x" || k === "y" || k === "z" || k === "Pos") continue;
        data[k] = v;
      }
      const entry: Record<string, unknown> = {
        Id: be.meta.id,
        Pos: new Int32Array([be.pos.x, be.pos.y, be.pos.z]),
      };
      if (Object.keys(data).length > 0) entry.Data = data;
      return entry;
    });

    const entitiesNbt = ir.sidecar.entities.map((ent) => {
      const cloned = deepCloneNbt(ent.rawNbt) as Record<string, unknown>;
      const data: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(cloned)) {
        if (k === "id" || k === "Id" || k === "Pos") continue;
        data[k] = v;
      }
      const entry: Record<string, unknown> = {
        Id: ent.meta.id,
        Pos: [ent.meta.pos.x, ent.meta.pos.y, ent.meta.pos.z],
      };
      if (Object.keys(data).length > 0) entry.Data = data;
      return entry;
    });

    const schematicCompound: Record<string, unknown> = {
      Version: new NBT.Int32(3),
      DataVersion: new NBT.Int32(ir.dataVersion),
      Metadata: outMeta,
      Width: new NBT.Int16(ir.size.x),
      Height: new NBT.Int16(ir.size.y),
      Length: new NBT.Int16(ir.size.z),
      Offset: new Int32Array([outOffset.x, outOffset.y, outOffset.z]),
      Blocks: {
        Palette: paletteNbt,
        Data: encodedBlockData,
        BlockEntities: blockEntitiesNbt,
      },
      Entities: entitiesNbt,
    };

    if (biomesSizeMatches && savedBiomes.version === 3 && savedBiomes.biomes !== undefined) {
      schematicCompound.Biomes = deepCloneNbt(savedBiomes.biomes);
    }

    const rawNbt = await NBT.write(
      { Schematic: schematicCompound } as unknown as NBT.RootTagLike,
      { endian: "big", compression: null, bedrockLevel: false, rootName: "" },
    );
    return gzipCompress(rawNbt);
  }

  // Sponge v2
  const blockEntitiesV2 = ir.sidecar.blockEntities.map((be) => {
    const cloned = deepCloneNbt(be.rawNbt) as Record<string, unknown>;
    const entry: Record<string, unknown> = {
      Id: be.meta.id,
      Pos: new Int32Array([be.pos.x, be.pos.y, be.pos.z]),
    };
    for (const [k, v] of Object.entries(cloned)) {
      if (k === "id" || k === "Id" || k === "x" || k === "y" || k === "z" || k === "Pos") continue;
      entry[k] = v;
    }
    return entry;
  });

  const entitiesV2 = ir.sidecar.entities.map((ent) => {
    const cloned = deepCloneNbt(ent.rawNbt) as Record<string, unknown>;
    if (outOffset.x !== 0 || outOffset.y !== 0 || outOffset.z !== 0) {
      shiftEntityInNbt(
        cloned,
        outOffset.x,
        outOffset.y,
        outOffset.z,
        ent.meta.anchor.legacyTileSynced,
      );
    }
    const entry: Record<string, unknown> = {
      Id: ent.meta.id,
      Pos: [
        ent.meta.pos.x + outOffset.x,
        ent.meta.pos.y + outOffset.y,
        ent.meta.pos.z + outOffset.z,
      ],
    };
    for (const [k, v] of Object.entries(cloned)) {
      if (k === "id" || k === "Id" || k === "Pos") continue;
      entry[k] = v;
    }
    return entry;
  });

  const rootV2: Record<string, unknown> = {
    Version: new NBT.Int32(2),
    DataVersion: new NBT.Int32(ir.dataVersion),
    Metadata: outMeta,
    Width: new NBT.Int16(ir.size.x),
    Height: new NBT.Int16(ir.size.y),
    Length: new NBT.Int16(ir.size.z),
    Offset: new Int32Array([outOffset.x, outOffset.y, outOffset.z]),
    PaletteMax: new NBT.Int32(usedPalette.length),
    Palette: paletteNbt,
    BlockData: encodedBlockData,
    BlockEntities: blockEntitiesV2,
    Entities: entitiesV2,
  };

  if (biomesSizeMatches && savedBiomes.version === 2) {
    if (savedBiomes.biomePalette !== undefined) rootV2.BiomePalette = deepCloneNbt(savedBiomes.biomePalette);
    if (savedBiomes.biomeData !== undefined) rootV2.BiomeData = deepCloneNbt(savedBiomes.biomeData);
    if (savedBiomes.biomePaletteMax !== undefined) {
      rootV2.BiomePaletteMax = new NBT.Int32(savedBiomes.biomePaletteMax);
    }
  }

  const rawNbt = await NBT.write(rootV2 as unknown as NBT.RootTagLike, {
    endian: "big",
    compression: null,
    bedrockLevel: false,
    rootName: "Schematic",
  });
  return gzipCompress(rawNbt);
}
