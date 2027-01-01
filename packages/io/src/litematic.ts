import * as NBT from "nbtify";
import {
  coordsFromIndex,
  makeBlockState,
  voxelIndex,
  VoxelPresence,
  type BlockStateSpec,
  type BlueprintFormat,
  type CanonicalVoxelIR,
  type CardinalDir,
  type DesensitizedBlockEntityMeta,
  type DesensitizedEntityMeta,
  type EntityPosAnchor,
  type ExportFormatLossWarning,
  type ItemCategoryBucket,
  type OriginalSchematicFrame,
  type RawNbtSidecar,
  type Size3,
  type Vec3,
} from "@renoblock/contracts";
import { DEFAULT_MAX_DECOMPRESSED_BYTES, gunzipConcatSafe, gzipCompress } from "./gzip.js";
import {
  assertVersionCapability,
  classifyItem,
  getVersionContext,
  isCanonicalAirBlockId,
  loadVersionSnapshotOrFallbackReadOnly,
  type McVersionSnapshot,
} from "./snapshot.js";

export const DEFAULT_MAX_VOXELS = 2_500_000;
export const HARD_MAX_VOXELS = 8_500_000;
export const MAX_LITEMATIC_PALETTE_LENGTH = 65_535;
const MAX_NBT_DEPTH = 512;
const MAX_METADATA_COLLECTION_LENGTH = 4096;
const MASK_64 = (1n << 64n) - 1n;
const UTF8_DECODER = new TextDecoder("utf-8");

export interface LitematicRegionHeader {
  readonly name: string;
  readonly position: Vec3;
  readonly signedSize: Vec3;
  readonly absSize: Size3;
  readonly minCorner: Vec3;
  readonly volume: number;
  readonly paletteSize: number;
  readonly blockEntityCount: number;
  readonly entityCount: number;
}

export interface LitematicInspectedRegion {
  readonly name: string;
  readonly position: Vec3;
  readonly signedSize: Vec3;
  readonly absSize: Size3;
  readonly minCorner: Vec3;
  readonly maxCorner: Vec3;
  readonly volume: number;
  readonly paletteLength: number;
  readonly paletteSize: number;
  readonly blockStatesLongCount: number;
  readonly blockEntityCount: number;
  readonly entityCount: number;
  readonly exceedsDefaultVoxelLimit: boolean;
  readonly exceedsHardVoxelLimit: boolean;
  readonly exceedsPaletteLimit: boolean;
}

export interface LitematicHeaderSummary {
  readonly version: number;
  readonly subVersion: number;
  readonly dataVersion: number;
  readonly regions: readonly LitematicRegionHeader[];
  readonly overlapCount: number;
  readonly totalVolume: number;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface LitematicHeaderInspection {
  readonly dataVersion: number;
  readonly litematicVersion: number;
  readonly litematicSubVersion: number;
  readonly regionNames: readonly string[];
  readonly regions: readonly LitematicInspectedRegion[];
  readonly overlapCount: number;
  readonly totalVolume: number;
  readonly defaultMaxVoxels: number;
  readonly hardMaxVoxels: number;
  readonly exceedsDefaultVoxelLimit: boolean;
  readonly exceedsHardVoxelLimit: boolean;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface InspectLitematicHeaderOptions {
  readonly maxDecompressedBytes?: number;
}

export interface ReadLitematicOptions {
  readonly regionName?: string;
  readonly requireSupportedDataVersion?: boolean;
  readonly maxDecompressedBytes?: number;
  readonly maxVoxels?: number;
  readonly snapshot?: McVersionSnapshot;
}

export interface WriteLitematicOptions {
  readonly preserveOriginalSignedFrame?: boolean;
  readonly allowUnsetAsAir?: boolean;
  readonly author?: string;
  readonly name?: string;
  readonly description?: string;
}

/**
 * Validates integer 3D dimensions and enforces a unified voxel budget BEFORE allocating typed arrays (P0-11).
 */
export function assertValidVolumeBudget(
  size: Size3,
  maxVoxels: number = DEFAULT_MAX_VOXELS,
  context = "volume",
): number {
  if (
    !Number.isSafeInteger(size.x) ||
    !Number.isSafeInteger(size.y) ||
    !Number.isSafeInteger(size.z) ||
    size.x < 1 ||
    size.y < 1 ||
    size.z < 1
  ) {
    throw new RangeError(
      `Invalid ${context} dimensions (${String(size.x)}x${String(size.y)}x${String(size.z)}): expected positive safe integers`,
    );
  }
  if (!Number.isSafeInteger(maxVoxels) || maxVoxels < 1) {
    throw new RangeError(`Invalid maxVoxels ${String(maxVoxels)}: must be a positive safe integer`);
  }
  if (maxVoxels > HARD_MAX_VOXELS) {
    throw new RangeError(
      `VOXEL_LIMIT_EXCEEDED: Requested maxVoxels ${maxVoxels} exceeds hard safety ceiling ${HARD_MAX_VOXELS}`,
    );
  }
  const volumeBig = BigInt(size.x) * BigInt(size.y) * BigInt(size.z);
  if (volumeBig > BigInt(maxVoxels)) {
    throw new RangeError(
      `VOXEL_LIMIT_EXCEEDED: ${context} volume ${volumeBig.toString()} (${size.x}x${size.y}x${size.z}) exceeds limit ${maxVoxels}`,
    );
  }
  return Number(volumeBig);
}

export interface BoundedPaletteInterner {
  intern(spec: BlockStateSpec): number;
  getAirIndex(): number;
}

const CANONICAL_AIR_SPEC = makeBlockState("minecraft:air");

/**
 * Bounded palette interner with automatic unused-entry compaction before throwing `PALETTE_LIMIT_EXCEEDED` (P0-11).
 * Prevents Uint16 palette index wraparound (>= 65536) and guarantees `palette.length <= maxPaletteLength` (default 65535).
 */
export function createBoundedPaletteInterner(
  palette: BlockStateSpec[],
  paletteIndices: Uint16Array,
  presence: Uint8Array,
  maxPaletteLength: number = MAX_LITEMATIC_PALETTE_LENGTH,
): BoundedPaletteInterner {
  if (!Number.isSafeInteger(maxPaletteLength) || maxPaletteLength < 1 || maxPaletteLength > MAX_LITEMATIC_PALETTE_LENGTH) {
    throw new RangeError(
      `Invalid maxPaletteLength ${String(maxPaletteLength)}: must be in 1..${MAX_LITEMATIC_PALETTE_LENGTH}`,
    );
  }
  const paletteMap = new Map<string, number>();
  for (let i = 0; i < palette.length; i++) {
    const st = palette[i]!.stateStr;
    if (!paletteMap.has(st)) paletteMap.set(st, i);
  }

  const compactUnused = (): void => {
    const usedOld = new Uint8Array(palette.length);
    let hasConfirmedAir = false;
    for (let i = 0; i < presence.length; i++) {
      const pres = presence[i]!;
      if (pres === VoxelPresence.BLOCK) {
        const pi = paletteIndices[i]!;
        if (pi < usedOld.length) usedOld[pi] = 1;
      } else if (pres === VoxelPresence.AIR) {
        hasConfirmedAir = true;
      }
    }
    const existingAirOldIdx = paletteMap.get(CANONICAL_AIR_SPEC.stateStr);
    if (hasConfirmedAir && existingAirOldIdx !== undefined && existingAirOldIdx < usedOld.length) {
      usedOld[existingAirOldIdx] = 1;
    }

    const remap = new Int32Array(palette.length).fill(-1);
    const nextPalette: BlockStateSpec[] = [];
    const nextMap = new Map<string, number>();
    for (let oldIdx = 0; oldIdx < palette.length; oldIdx++) {
      if (usedOld[oldIdx] !== 1) continue;
      const spec = palette[oldIdx]!;
      const dup = nextMap.get(spec.stateStr);
      if (dup !== undefined) {
        remap[oldIdx] = dup;
      } else {
        const newIdx = nextPalette.length;
        nextPalette.push(spec);
        nextMap.set(spec.stateStr, newIdx);
        remap[oldIdx] = newIdx;
      }
    }

    const remappedAirIdx = nextMap.get(CANONICAL_AIR_SPEC.stateStr) ?? 0;
    for (let i = 0; i < presence.length; i++) {
      const pres = presence[i]!;
      if (pres === VoxelPresence.BLOCK) {
        const mapped = remap[paletteIndices[i]!]!;
        paletteIndices[i] = mapped >= 0 ? mapped : 0;
      } else if (pres === VoxelPresence.AIR) {
        paletteIndices[i] = remappedAirIdx;
      } else {
        paletteIndices[i] = 0;
      }
    }

    palette.length = 0;
    for (const spec of nextPalette) palette.push(spec);
    paletteMap.clear();
    for (const [k, v] of nextMap.entries()) paletteMap.set(k, v);
  };

  const intern = (spec: BlockStateSpec): number => {
    const existing = paletteMap.get(spec.stateStr);
    if (existing !== undefined) return existing;
    if (palette.length >= maxPaletteLength) {
      compactUnused();
      const afterCompact = paletteMap.get(spec.stateStr);
      if (afterCompact !== undefined) return afterCompact;
      if (palette.length >= maxPaletteLength) {
        throw new RangeError(
          `PALETTE_LIMIT_EXCEEDED: Active palette reached maximum supported Uint16 length (${maxPaletteLength}) even after compacting unused entries; cannot intern "${spec.stateStr}"`,
        );
      }
    }
    const idx = palette.length;
    palette.push(spec);
    paletteMap.set(spec.stateStr, idx);
    return idx;
  };

  return {
    intern,
    getAirIndex(): number {
      return intern(CANONICAL_AIR_SPEC);
    },
  };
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

function readVec3Int(obj: Record<string, unknown> | undefined): Vec3 {
  return { x: toNum(obj?.x), y: toNum(obj?.y), z: toNum(obj?.z) };
}

export function computeMinCorner(position: Vec3, signedSize: Vec3): Vec3 {
  return {
    x: signedSize.x < 0 ? position.x + signedSize.x + 1 : position.x,
    y: signedSize.y < 0 ? position.y + signedSize.y + 1 : position.y,
    z: signedSize.z < 0 ? position.z + signedSize.z + 1 : position.z,
  };
}

export function computeAbsSize(signedSize: Vec3): Size3 {
  return { x: Math.abs(signedSize.x), y: Math.abs(signedSize.y), z: Math.abs(signedSize.z) };
}

function computeLitematicaBitsPerEntry(paletteLength: number): number {
  if (!Number.isSafeInteger(paletteLength) || paletteLength < 1) {
    throw new RangeError(`Invalid Litematica paletteLength ${paletteLength}: must be an integer >= 1`);
  }
  if (paletteLength > MAX_LITEMATIC_PALETTE_LENGTH) {
    throw new RangeError(
      `PALETTE_LIMIT_EXCEEDED: Litematica paletteLength ${paletteLength} exceeds maximum supported Uint16 palette size (${MAX_LITEMATIC_PALETTE_LENGTH})`,
    );
  }
  const bitsPerEntry = Math.max(2, Math.ceil(Math.log2(Math.max(2, paletteLength))));
  if (!Number.isSafeInteger(bitsPerEntry) || bitsPerEntry < 2 || bitsPerEntry > 16) {
    throw new RangeError(`Invalid Litematica bitsPerEntry ${bitsPerEntry} for paletteLength ${paletteLength}`);
  }
  return bitsPerEntry;
}

/**
 * Litematica bit-array unpacker: bitsPerEntry = max(2, ceil(log2(max(2, paletteSize)))),
 * entries packed tightly across 64-bit unsigned little-bit-order longs (may span two consecutive longs).
 */
export function unpackLitematicaBlockStates(
  longs: BigInt64Array,
  volume: number,
  paletteSize: number,
): Uint16Array {
  if (!(longs instanceof BigInt64Array)) {
    throw new TypeError("Invalid Litematica BlockStates: expected BigInt64Array");
  }
  if (!Number.isSafeInteger(volume) || volume < 0) {
    throw new RangeError(`Invalid Litematica volume ${volume}: must be a non-negative integer`);
  }
  const bitsPerEntry = computeLitematicaBitsPerEntry(paletteSize);
  if (volume === 0) {
    return new Uint16Array(0);
  }
  const requiredLongs = Number((BigInt(volume) * BigInt(bitsPerEntry) + 63n) / 64n);
  if (paletteSize > 1 && longs.length < requiredLongs) {
    throw new RangeError(
      `TRUNCATED_BLOCK_STATES: BlockStates has ${longs.length} longs, expected at least ${requiredLongs} for volume=${volume}, paletteLength=${paletteSize}, bitsPerEntry=${bitsPerEntry}`,
    );
  }

  const out = new Uint16Array(volume);
  if (paletteSize === 1 && longs.length === 0) {
    // Single-entry palette can legally omit or provide an empty BlockStates array; all voxels are index 0.
    return out;
  }

  const mask = (1n << BigInt(bitsPerEntry)) - 1n;

  for (let i = 0; i < volume; i++) {
    const startBit = i * bitsPerEntry;
    const startLong = Math.floor(startBit / 64);
    const bitOffset = startBit - startLong * 64;
    const lo = BigInt.asUintN(64, longs[startLong] ?? 0n);
    let val: bigint;
    if (bitOffset + bitsPerEntry <= 64) {
      val = (lo >> BigInt(bitOffset)) & mask;
    } else {
      const hi = BigInt.asUintN(64, longs[startLong + 1] ?? 0n);
      val = ((lo >> BigInt(bitOffset)) | (hi << BigInt(64 - bitOffset))) & mask;
    }
    const idx = Number(val);
    if (idx >= paletteSize) {
      throw new RangeError(`Corrupt BlockStates: palette index ${idx} >= palette size ${paletteSize} at voxel ${i}`);
    }
    out[i] = idx;
  }
  return out;
}

export function packLitematicaBlockStates(
  paletteIndices: Uint16Array,
  paletteSize: number,
): BigInt64Array {
  const bitsPerEntry = computeLitematicaBitsPerEntry(paletteSize);
  const longCount = Number((BigInt(paletteIndices.length) * BigInt(bitsPerEntry) + 63n) / 64n);
  const unsigned = new BigUint64Array(longCount);

  for (let i = 0; i < paletteIndices.length; i++) {
    const idx = paletteIndices[i]!;
    if (idx >= paletteSize) {
      throw new RangeError(`Corrupt palette index ${idx} >= palette size ${paletteSize} at voxel ${i}`);
    }
    const val = BigInt(idx);
    const startBit = i * bitsPerEntry;
    const startLong = Math.floor(startBit / 64);
    const bitOffset = startBit - startLong * 64;
    unsigned[startLong] = (unsigned[startLong]! | ((val << BigInt(bitOffset)) & MASK_64)) & MASK_64;
    if (bitOffset + bitsPerEntry > 64) {
      unsigned[startLong + 1] = (unsigned[startLong + 1]! | (val >> BigInt(64 - bitOffset))) & MASK_64;
    }
  }

  const signed = new BigInt64Array(longCount);
  for (let i = 0; i < longCount; i++) {
    signed[i] = BigInt.asIntN(64, unsigned[i]!);
  }
  return signed;
}

function hasNonEmptySignLines(textCompound: unknown): boolean {
  if (!textCompound || typeof textCompound !== "object") return false;
  const messages = (textCompound as Record<string, unknown>).messages;
  if (!Array.isArray(messages)) return false;
  for (const m of messages) {
    if (typeof m === "string") {
      const trimmed = m.trim();
      if (trimmed !== "" && trimmed !== '""' && trimmed !== '{"text":""}') return true;
    } else if (m && typeof m === "object") {
      const txt = (m as Record<string, unknown>).text;
      if (typeof txt === "string" && txt.trim().length > 0) return true;
    }
  }
  return false;
}

export function desensitizeBlockEntity(
  rawTe: Record<string, unknown>,
  snapshot: McVersionSnapshot,
): DesensitizedBlockEntityMeta {
  const id = String(rawTe.id ?? "minecraft:unknown");
  const pos = readVec3Int(rawTe);
  const items = Array.isArray(rawTe.Items) ? (rawTe.Items as Record<string, unknown>[]) : [];
  const buckets: Partial<Record<ItemCategoryBucket, number>> = {};
  let filledSlots = 0;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const itemId = typeof item.id === "string" ? item.id : null;
    if (!itemId) continue;
    filledSlots++;
    const count = Math.max(1, toNum(item.count ?? item.Count, 1));
    const bucket = classifyItem(snapshot, itemId);
    buckets[bucket] = (buckets[bucket] ?? 0) + count;
  }
  // Check single-slot BEs like jukebox/lectern/decorated_pot/campfire without exposing text/CustomName
  const hasSingleItem = Boolean(rawTe.RecordItem || rawTe.Book || rawTe.item);
  const isNonEmpty = filledSlots > 0 || hasSingleItem;
  const hasSignText =
    hasNonEmptySignLines(rawTe.front_text) ||
    hasNonEmptySignLines(rawTe.back_text) ||
    Boolean(rawTe.Text1 || rawTe.Text2 || rawTe.Text3 || rawTe.Text4);

  return {
    id,
    pos,
    isNonEmpty,
    ...(filledSlots > 0 ? { filledSlots } : {}),
    hasSignText,
    ...(Object.keys(buckets).length > 0 ? { itemCategoryBuckets: buckets } : {}),
  };
}

const BYTE_FACING_3D: readonly CardinalDir[] = ["down", "up", "north", "south", "west", "east"];
const BYTE_FACING_2D: readonly CardinalDir[] = ["south", "west", "north", "east"]; // Painting 2D horizontal data value

function parseIntArrayPos(val: unknown): Vec3 | null {
  if (val instanceof Int32Array && val.length >= 3) {
    return { x: val[0]!, y: val[1]!, z: val[2]! };
  }
  if (Array.isArray(val) && val.length >= 3) {
    return { x: toNum(val[0]), y: toNum(val[1]), z: toNum(val[2]) };
  }
  return null;
}

export function normalizeEntityFromFirstCorner(
  clonedEnt: Record<string, unknown>,
  firstCornerOffset: Vec3,
): DesensitizedEntityMeta {
  const id = String(clonedEnt.id ?? "minecraft:unknown");
  const dx = firstCornerOffset.x;
  const dy = firstCornerOffset.y;
  const dz = firstCornerOffset.z;

  // In Litematica v7, ALL entity coords (Pos, 1.21.5+ block_pos/sleeping_pos/home_pos/bound_pos, TileX/Y/Z)
  // are stored relative to Region.Position (first corner). Normalize unconditionally into min-corner space!
  const rawPosList = Array.isArray(clonedEnt.Pos) ? clonedEnt.Pos : [0, 0, 0];
  const pos: Vec3 = {
    x: toNum(rawPosList[0]) + dx,
    y: toNum(rawPosList[1]) + dy,
    z: toNum(rawPosList[2]) + dz,
  };
  if (Array.isArray(clonedEnt.Pos)) {
    clonedEnt.Pos = [pos.x, pos.y, pos.z];
  }

  const extraBlockPositions: Record<string, Vec3> = {};
  for (const key of ["sleeping_pos", "home_pos", "bound_pos"] as const) {
    const parsed = parseIntArrayPos(clonedEnt[key]);
    if (parsed) {
      const shifted = { x: parsed.x + dx, y: parsed.y + dy, z: parsed.z + dz };
      extraBlockPositions[key] = shifted;
      clonedEnt[key] = new Int32Array([shifted.x, shifted.y, shifted.z]);
    }
  }

  let anchor: EntityPosAnchor;
  const rawBlockPos = parseIntArrayPos(clonedEnt.block_pos);
  const hasLegacyTile =
    clonedEnt.TileX !== undefined && clonedEnt.TileY !== undefined && clonedEnt.TileZ !== undefined;
  if (rawBlockPos) {
    const shifted = { x: rawBlockPos.x + dx, y: rawBlockPos.y + dy, z: rawBlockPos.z + dz };
    clonedEnt.block_pos = new Int32Array([shifted.x, shifted.y, shifted.z]);
    const legacyTileSynced =
      hasLegacyTile &&
      toNum(clonedEnt.TileX) === rawBlockPos.x &&
      toNum(clonedEnt.TileY) === rawBlockPos.y &&
      toNum(clonedEnt.TileZ) === rawBlockPos.z;
    // Keep originally matching legacy TileX/Y/Z in lockstep with block_pos; preserve pre-existing mismatches untouched.
    if (legacyTileSynced) {
      clonedEnt.TileX = new NBT.Int32(shifted.x);
      clonedEnt.TileY = new NBT.Int32(shifted.y);
      clonedEnt.TileZ = new NBT.Int32(shifted.z);
    }
    anchor = {
      kind: "block_pos",
      pos: shifted,
      ...(hasLegacyTile ? { legacyTileSynced } : {}),
      ...(Object.keys(extraBlockPositions).length > 0 ? { extraBlockPositions } : {}),
    };
  } else if (hasLegacyTile) {
    const shifted = {
      x: toNum(clonedEnt.TileX) + dx,
      y: toNum(clonedEnt.TileY) + dy,
      z: toNum(clonedEnt.TileZ) + dz,
    };
    clonedEnt.TileX = new NBT.Int32(shifted.x);
    clonedEnt.TileY = new NBT.Int32(shifted.y);
    clonedEnt.TileZ = new NBT.Int32(shifted.z);
    anchor = {
      kind: "legacy_tile",
      pos: shifted,
      ...(Object.keys(extraBlockPositions).length > 0 ? { extraBlockPositions } : {}),
    };
  } else {
    anchor = {
      kind: "double_pos",
      pos: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
      ...(Object.keys(extraBlockPositions).length > 0 ? { extraBlockPositions } : {}),
    };
  }

  // Recursively normalize nested Passengers into the same coordinate frame when shifting.
  if ((dx !== 0 || dy !== 0 || dz !== 0) && Array.isArray(clonedEnt.Passengers)) {
    for (const passenger of clonedEnt.Passengers) {
      if (passenger && typeof passenger === "object" && !Array.isArray(passenger)) {
        shiftEntityInNbt(passenger as Record<string, unknown>, dx, dy, dz, undefined, 1);
      }
    }
  }

  let facing: CardinalDir | undefined;
  const rawFacing = clonedEnt.facing ?? clonedEnt.Facing;
  if (rawFacing !== undefined) {
    const fNum = toNum(rawFacing, -1);
    const table = id === "minecraft:painting" ? BYTE_FACING_2D : BYTE_FACING_3D;
    if (fNum >= 0 && fNum < table.length) facing = table[fNum];
  }

  return { id, pos, anchor, ...(facing ? { facing } : {}) };
}

export function deepCloneNbt<T>(val: T): T {
  if (val === null || typeof val !== "object") return val;
  if (val instanceof NBT.Int8) return new NBT.Int8(val.valueOf()) as unknown as T;
  if (val instanceof NBT.Int16) return new NBT.Int16(val.valueOf()) as unknown as T;
  if (val instanceof NBT.Int32) return new NBT.Int32(val.valueOf()) as unknown as T;
  if (val instanceof NBT.Float32) return new NBT.Float32(val.valueOf()) as unknown as T;
  if (val instanceof Int8Array) return new Int8Array(val) as unknown as T;
  if (val instanceof Int32Array) return new Int32Array(val) as unknown as T;
  if (val instanceof BigInt64Array) return new BigInt64Array(val) as unknown as T;
  if (Array.isArray(val)) return val.map((item) => deepCloneNbt(item)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    out[k] = deepCloneNbt(v);
  }
  return out as T;
}

/**
 * Zero-voxel-allocation selective big-endian Java NBT scanner for `.litematic` headers.
 * Skips `BlockStates` long-array payloads in O(1) and skips palette/entity/tile-entity payloads
 * without allocating `Uint8Array(volume)`, `Uint16Array(volume)`, or `BigInt64Array`.
 */
function inspectLitematicHeaderFromInflated(inflated: Uint8Array): LitematicHeaderInspection {
  const view = new DataView(inflated.buffer, inflated.byteOffset, inflated.byteLength);
  let offset = 0;

  const ensure = (n: number): void => {
    if (n < 0 || offset + n > inflated.byteLength) {
      throw new RangeError(
        `Truncated Litematic NBT stream at offset ${offset} (needed ${n} bytes, length=${inflated.byteLength})`,
      );
    }
  };
  const readU8 = (): number => {
    ensure(1);
    return inflated[offset++]!;
  };
  const readU16 = (): number => {
    ensure(2);
    const v = view.getUint16(offset, false);
    offset += 2;
    return v;
  };
  const readI8 = (): number => {
    ensure(1);
    const v = view.getInt8(offset);
    offset += 1;
    return v;
  };
  const readI16 = (): number => {
    ensure(2);
    const v = view.getInt16(offset, false);
    offset += 2;
    return v;
  };
  const readI32 = (): number => {
    ensure(4);
    const v = view.getInt32(offset, false);
    offset += 4;
    return v;
  };
  const readI64 = (): bigint => {
    ensure(8);
    const v = view.getBigInt64(offset, false);
    offset += 8;
    return v;
  };
  const readF32 = (): number => {
    ensure(4);
    const v = view.getFloat32(offset, false);
    offset += 4;
    return v;
  };
  const readF64 = (): number => {
    ensure(8);
    const v = view.getFloat64(offset, false);
    offset += 8;
    return v;
  };
  const readString = (): string => {
    const len = readU16();
    ensure(len);
    const str = UTF8_DECODER.decode(inflated.subarray(offset, offset + len));
    offset += len;
    return str;
  };
  const skipString = (): void => {
    const len = readU16();
    ensure(len);
    offset += len;
  };

  const skipPayload = (tagType: number, depth: number): void => {
    if (depth > MAX_NBT_DEPTH) {
      throw new RangeError(`Litematic NBT nesting depth exceeded limit (${MAX_NBT_DEPTH})`);
    }
    switch (tagType) {
      case 1: ensure(1); offset += 1; return;
      case 2: ensure(2); offset += 2; return;
      case 3:
      case 5: ensure(4); offset += 4; return;
      case 4:
      case 6: ensure(8); offset += 8; return;
      case 7: {
        const len = readI32();
        if (len < 0) throw new RangeError(`Invalid NBT ByteArray length ${len}`);
        ensure(len);
        offset += len;
        return;
      }
      case 8: skipString(); return;
      case 9: {
        const elemType = readU8();
        const len = readI32();
        if (len <= 0) return;
        if (elemType === 0) throw new Error(`Invalid NBT List: non-empty TAG_End list (length=${len})`);
        if (elemType === 1) { ensure(len); offset += len; return; }
        if (elemType === 2) { ensure(len * 2); offset += len * 2; return; }
        if (elemType === 3 || elemType === 5) { ensure(len * 4); offset += len * 4; return; }
        if (elemType === 4 || elemType === 6) { ensure(len * 8); offset += len * 8; return; }
        for (let i = 0; i < len; i++) skipPayload(elemType, depth + 1);
        return;
      }
      case 10: {
        while (true) {
          const childType = readU8();
          if (childType === 0) return;
          skipString();
          skipPayload(childType, depth + 1);
        }
      }
      case 11: {
        const len = readI32();
        if (len < 0) throw new RangeError(`Invalid NBT IntArray length ${len}`);
        ensure(len * 4);
        offset += len * 4;
        return;
      }
      case 12: {
        const len = readI32();
        if (len < 0) throw new RangeError(`Invalid NBT LongArray length ${len}`);
        ensure(len * 8);
        offset += len * 8;
        return;
      }
      default:
        throw new Error(`Unsupported NBT tag type ${tagType} at offset ${offset - 1}`);
    }
  };

  const readNumeric = (tagType: number, depth: number): number => {
    switch (tagType) {
      case 1: return readI8();
      case 2: return readI16();
      case 3: return readI32();
      case 4: return Number(readI64());
      case 5: return readF32();
      case 6: return readF64();
      default:
        skipPayload(tagType, depth);
        return 0;
    }
  };

  const readVec3Compound = (depth: number): Vec3 => {
    if (depth > MAX_NBT_DEPTH) {
      throw new RangeError(`Litematic NBT nesting depth exceeded limit (${MAX_NBT_DEPTH})`);
    }
    let x = 0;
    let y = 0;
    let z = 0;
    while (true) {
      const childType = readU8();
      if (childType === 0) break;
      const key = readString();
      if (key === "x") x = readNumeric(childType, depth + 1);
      else if (key === "y") y = readNumeric(childType, depth + 1);
      else if (key === "z") z = readNumeric(childType, depth + 1);
      else skipPayload(childType, depth + 1);
    }
    return { x, y, z };
  };

  const readListCountAndSkip = (tagType: number, depth: number): number => {
    if (tagType !== 9) {
      skipPayload(tagType, depth);
      return 0;
    }
    const elemType = readU8();
    const len = readI32();
    if (len <= 0) return 0;
    if (elemType === 0) throw new Error(`Invalid NBT List: non-empty TAG_End list (length=${len})`);
    if (elemType === 1) { ensure(len); offset += len; return len; }
    if (elemType === 2) { ensure(len * 2); offset += len * 2; return len; }
    if (elemType === 3 || elemType === 5) { ensure(len * 4); offset += len * 4; return len; }
    if (elemType === 4 || elemType === 6) { ensure(len * 8); offset += len * 8; return len; }
    for (let i = 0; i < len; i++) skipPayload(elemType, depth + 1);
    return len;
  };

  const readLongArrayCountAndSkip = (tagType: number, depth: number): number => {
    if (tagType !== 12) {
      skipPayload(tagType, depth);
      return 0;
    }
    const len = readI32();
    if (len < 0) throw new RangeError(`Invalid NBT LongArray length ${len}`);
    ensure(len * 8);
    offset += len * 8;
    return len;
  };

  const readMetadataValue = (tagType: number, depth: number): unknown => {
    if (depth > MAX_NBT_DEPTH) {
      throw new RangeError(`Litematic NBT nesting depth exceeded limit (${MAX_NBT_DEPTH})`);
    }
    switch (tagType) {
      case 1: return readI8();
      case 2: return readI16();
      case 3: return readI32();
      case 4: return readI64();
      case 5: return readF32();
      case 6: return readF64();
      case 7: {
        const len = readI32();
        if (len < 0) throw new RangeError(`Invalid NBT ByteArray length ${len}`);
        ensure(len);
        if (len > MAX_METADATA_COLLECTION_LENGTH) {
          offset += len;
          return { truncatedByteArrayLength: len };
        }
        const arr = new Int8Array(len);
        for (let i = 0; i < len; i++) arr[i] = view.getInt8(offset + i);
        offset += len;
        return arr;
      }
      case 8: return readString();
      case 9: {
        const elemType = readU8();
        const len = readI32();
        if (len <= 0) return [];
        if (elemType === 0) throw new Error(`Invalid NBT List: non-empty TAG_End list (length=${len})`);
        if (len > MAX_METADATA_COLLECTION_LENGTH) {
          for (let i = 0; i < len; i++) skipPayload(elemType, depth + 1);
          return { truncatedListLength: len };
        }
        const out: unknown[] = [];
        for (let i = 0; i < len; i++) out.push(readMetadataValue(elemType, depth + 1));
        return out;
      }
      case 10: {
        const obj: Record<string, unknown> = {};
        while (true) {
          const childType = readU8();
          if (childType === 0) break;
          const k = readString();
          obj[k] = readMetadataValue(childType, depth + 1);
        }
        return obj;
      }
      case 11: {
        const len = readI32();
        if (len < 0) throw new RangeError(`Invalid NBT IntArray length ${len}`);
        ensure(len * 4);
        if (len > MAX_METADATA_COLLECTION_LENGTH) {
          offset += len * 4;
          return { truncatedIntArrayLength: len };
        }
        const arr = new Int32Array(len);
        for (let i = 0; i < len; i++) arr[i] = view.getInt32(offset + i * 4, false);
        offset += len * 4;
        return arr;
      }
      case 12: {
        const len = readI32();
        if (len < 0) throw new RangeError(`Invalid NBT LongArray length ${len}`);
        ensure(len * 8);
        if (len > MAX_METADATA_COLLECTION_LENGTH) {
          offset += len * 8;
          return { truncatedLongArrayLength: len };
        }
        const arr = new BigInt64Array(len);
        for (let i = 0; i < len; i++) arr[i] = view.getBigInt64(offset + i * 8, false);
        offset += len * 8;
        return arr;
      }
      default:
        throw new Error(`Unsupported NBT tag type ${tagType} at offset ${offset - 1}`);
    }
  };

  const rootType = readU8();
  if (rootType !== 10) {
    throw new Error(`Invalid Litematic NBT root tag ${rootType}: expected TAG_Compound (10)`);
  }
  skipString();

  let litematicVersion = 0;
  let litematicSubVersion = 0;
  let dataVersion = 0;
  let metadata: Record<string, unknown> = {};
  const regions: LitematicInspectedRegion[] = [];
  let totalVolume = 0;

  while (true) {
    const tagType = readU8();
    if (tagType === 0) break;
    const key = readString();
    if (key === "Version") {
      litematicVersion = readNumeric(tagType, 1);
    } else if (key === "SubVersion") {
      litematicSubVersion = readNumeric(tagType, 1);
    } else if (key === "MinecraftDataVersion") {
      dataVersion = readNumeric(tagType, 1);
    } else if (key === "Metadata" && tagType === 10) {
      metadata = readMetadataValue(10, 1) as Record<string, unknown>;
    } else if (key === "Regions" && tagType === 10) {
      while (true) {
        const regTagType = readU8();
        if (regTagType === 0) break;
        const regionName = readString();
        if (regTagType !== 10) {
          skipPayload(regTagType, 2);
          continue;
        }
        let position: Vec3 = { x: 0, y: 0, z: 0 };
        let signedSize: Vec3 = { x: 0, y: 0, z: 0 };
        let paletteLength = 0;
        let blockStatesLongCount = 0;
        let blockEntityCount = 0;
        let entityCount = 0;

        while (true) {
          const fieldType = readU8();
          if (fieldType === 0) break;
          const fieldName = readString();
          if (fieldName === "Position" && fieldType === 10) {
            position = readVec3Compound(3);
          } else if (fieldName === "Size" && fieldType === 10) {
            signedSize = readVec3Compound(3);
          } else if (fieldName === "BlockStatePalette") {
            paletteLength = readListCountAndSkip(fieldType, 3);
          } else if (fieldName === "BlockStates") {
            blockStatesLongCount = readLongArrayCountAndSkip(fieldType, 3);
          } else if (fieldName === "TileEntities") {
            blockEntityCount = readListCountAndSkip(fieldType, 3);
          } else if (fieldName === "Entities") {
            entityCount = readListCountAndSkip(fieldType, 3);
          } else {
            skipPayload(fieldType, 3);
          }
        }

        const absSize = computeAbsSize(signedSize);
        const minCorner = computeMinCorner(position, signedSize);
        const maxCorner: Vec3 = {
          x: minCorner.x + Math.max(0, absSize.x - 1),
          y: minCorner.y + Math.max(0, absSize.y - 1),
          z: minCorner.z + Math.max(0, absSize.z - 1),
        };
        const volume = absSize.x * absSize.y * absSize.z;
        totalVolume += volume;
        regions.push({
          name: regionName,
          position,
          signedSize,
          absSize,
          minCorner,
          maxCorner,
          volume,
          paletteLength,
          paletteSize: paletteLength,
          blockStatesLongCount,
          blockEntityCount,
          entityCount,
          exceedsDefaultVoxelLimit: volume > DEFAULT_MAX_VOXELS,
          exceedsHardVoxelLimit: volume > HARD_MAX_VOXELS,
          exceedsPaletteLimit: paletteLength > MAX_LITEMATIC_PALETTE_LENGTH,
        });
      }
    } else {
      skipPayload(tagType, 1);
    }
  }

  return {
    dataVersion,
    litematicVersion,
    litematicSubVersion,
    regionNames: regions.map((r) => r.name),
    regions,
    overlapCount: countRegionOverlaps(regions),
    totalVolume,
    defaultMaxVoxels: DEFAULT_MAX_VOXELS,
    hardMaxVoxels: HARD_MAX_VOXELS,
    exceedsDefaultVoxelLimit: regions.some((r) => r.exceedsDefaultVoxelLimit) || totalVolume > DEFAULT_MAX_VOXELS,
    exceedsHardVoxelLimit: regions.some((r) => r.exceedsHardVoxelLimit) || totalVolume > HARD_MAX_VOXELS,
    metadata,
  };
}

function countRegionOverlaps(regions: readonly LitematicRegionHeader[]): number {
  let overlaps = 0;
  for (let i = 0; i < regions.length; i++) {
    const a = regions[i]!;
    const aMaxX = a.minCorner.x + a.absSize.x - 1;
    const aMaxY = a.minCorner.y + a.absSize.y - 1;
    const aMaxZ = a.minCorner.z + a.absSize.z - 1;
    for (let j = i + 1; j < regions.length; j++) {
      const b = regions[j]!;
      const bMaxX = b.minCorner.x + b.absSize.x - 1;
      const bMaxY = b.minCorner.y + b.absSize.y - 1;
      const bMaxZ = b.minCorner.z + b.absSize.z - 1;
      if (
        a.minCorner.x <= bMaxX && b.minCorner.x <= aMaxX &&
        a.minCorner.y <= bMaxY && b.minCorner.y <= aMaxY &&
        a.minCorner.z <= bMaxZ && b.minCorner.z <= aMaxZ
      ) {
        overlaps++;
      }
    }
  }
  return overlaps;
}

/**
 * Inspects `.litematic` metadata and region bounds/palette sizes without allocating
 * `Uint8Array(volume)` / `Uint16Array(volume)` or unpacking `BlockStates`.
 */
export async function inspectLitematicHeader(
  bytes: Uint8Array,
  options: InspectLitematicHeaderOptions = {},
): Promise<LitematicHeaderInspection> {
  const maxDecompressedBytes = options.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;
  const inflated = gunzipConcatSafe(bytes, maxDecompressedBytes);
  return inspectLitematicHeaderFromInflated(inflated);
}

export async function peekLitematicHeader(
  bytes: Uint8Array,
  maxDecompressedBytes: number = DEFAULT_MAX_DECOMPRESSED_BYTES,
): Promise<LitematicHeaderSummary> {
  const inspected = await inspectLitematicHeader(bytes, { maxDecompressedBytes });
  return {
    version: inspected.litematicVersion,
    subVersion: inspected.litematicSubVersion,
    dataVersion: inspected.dataVersion,
    regions: inspected.regions.map((r) => ({
      name: r.name,
      position: r.position,
      signedSize: r.signedSize,
      absSize: r.absSize,
      minCorner: r.minCorner,
      volume: r.volume,
      paletteSize: r.paletteLength,
      blockEntityCount: r.blockEntityCount,
      entityCount: r.entityCount,
    })),
    overlapCount: inspected.overlapCount,
    totalVolume: inspected.totalVolume,
    metadata: inspected.metadata,
  };
}

export async function readLitematic(
  bytes: Uint8Array,
  options: ReadLitematicOptions = {},
): Promise<CanonicalVoxelIR> {
  const maxBytes = options.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;
  const maxVoxels = options.maxVoxels ?? DEFAULT_MAX_VOXELS;
  if (!Number.isSafeInteger(maxVoxels) || maxVoxels < 1) {
    throw new RangeError(`Invalid maxVoxels ${maxVoxels}: must be a positive safe integer`);
  }
  if (maxVoxels > HARD_MAX_VOXELS) {
    throw new RangeError(
      `VOXEL_LIMIT_EXCEEDED: Requested maxVoxels ${maxVoxels} exceeds hard safety ceiling ${HARD_MAX_VOXELS}`,
    );
  }

  const inflated = gunzipConcatSafe(bytes, maxBytes);
  const header = inspectLitematicHeaderFromInflated(inflated);

  if (options.requireSupportedDataVersion !== false) {
    assertVersionCapability(header.dataVersion, "sameVersionEdit", "litematic import");
  }
  if (header.regionNames.length === 0) throw new Error("Litematic file contains no regions");

  if (header.regionNames.length > 1 && !options.regionName) {
    const summary = header.regions
      .map(
        (h) =>
          `${h.name}(${h.absSize.x}x${h.absSize.y}x${h.absSize.z}@${h.minCorner.x},${h.minCorner.y},${h.minCorner.z}, be=${h.blockEntityCount}, ent=${h.entityCount})`,
      )
      .join(", ");
    throw new Error(
      `MULTI_REGION_UNSUPPORTED: Litematic contains ${header.regionNames.length} regions (overlaps=${header.overlapCount}): [${summary}]. Full multi-region export is not yet supported in v0.1a; pass an explicit regionName to work on a single-region subset.`,
    );
  }

  const regionName = options.regionName ?? header.regionNames[0]!;
  const regionHeader = header.regions.find((r) => r.name === regionName);
  if (!regionHeader) {
    throw new Error(`Region "${regionName}" not found (available: ${header.regionNames.join(", ")})`);
  }
  if (regionHeader.volume <= 0 || !Number.isFinite(regionHeader.volume)) {
    throw new Error(`Invalid region volume ${regionHeader.volume}`);
  }
  if (regionHeader.volume > maxVoxels) {
    throw new RangeError(
      `VOXEL_LIMIT_EXCEEDED: Region "${regionName}" volume ${regionHeader.volume} exceeds limit ${maxVoxels} ` +
      `(size=${regionHeader.absSize.x}x${regionHeader.absSize.y}x${regionHeader.absSize.z}, ` +
      `bounds=[${regionHeader.minCorner.x},${regionHeader.minCorner.y},${regionHeader.minCorner.z}]..[${regionHeader.maxCorner.x},${regionHeader.maxCorner.y},${regionHeader.maxCorner.z}]).`,
    );
  }
  if (regionHeader.paletteLength === 0) {
    throw new Error(`Region "${regionName}" has empty BlockStatePalette`);
  }
  if (regionHeader.paletteLength > MAX_LITEMATIC_PALETTE_LENGTH) {
    throw new RangeError(
      `PALETTE_LIMIT_EXCEEDED: Region "${regionName}" BlockStatePalette length ${regionHeader.paletteLength} exceeds maximum supported Uint16 palette size (${MAX_LITEMATIC_PALETTE_LENGTH})`,
    );
  }

  const snapshot = options.snapshot ?? loadVersionSnapshotOrFallbackReadOnly(header.dataVersion);
  const parsed = await NBT.read(inflated, { endian: "big", compression: null, bedrockLevel: false });
  const root = parsed.data as Record<string, unknown>;

  const litematicVersion = toNum(root.Version);
  const litematicSubVersion = toNum(root.SubVersion);
  const dataVersion = toNum(root.MinecraftDataVersion);
  const regionsObj = (root.Regions ?? {}) as Record<string, Record<string, unknown>>;
  const regionNames = Object.keys(regionsObj);
  const reg = regionsObj[regionName];
  if (!reg) throw new Error(`Region "${regionName}" not found (available: ${regionNames.join(", ")})`);

  const originalPosition = readVec3Int(reg.Position as Record<string, unknown>);
  const originalSignedSize = readVec3Int(reg.Size as Record<string, unknown>);
  const size = computeAbsSize(originalSignedSize);
  const minCorner = computeMinCorner(originalPosition, originalSignedSize);
  const volume = size.x * size.y * size.z;

  const rawPalette = (reg.BlockStatePalette ?? []) as Array<Record<string, unknown>>;
  if (rawPalette.length === 0) throw new Error(`Region "${regionName}" has empty BlockStatePalette`);
  if (rawPalette.length > MAX_LITEMATIC_PALETTE_LENGTH) {
    throw new RangeError(
      `PALETTE_LIMIT_EXCEEDED: Region "${regionName}" BlockStatePalette length ${rawPalette.length} exceeds maximum supported Uint16 palette size (${MAX_LITEMATIC_PALETTE_LENGTH})`,
    );
  }

  const palette: BlockStateSpec[] = rawPalette.map((entry) => {
    const blockId = String(entry.Name ?? "minecraft:air");
    const rawProps = (entry.Properties ?? {}) as Record<string, unknown>;
    const strProps: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawProps)) strProps[k] = String(v);
    return makeBlockState(blockId, strProps);
  });

  const rawStates = reg.BlockStates;
  if (!(rawStates instanceof BigInt64Array)) {
    throw new Error(`Region "${regionName}" BlockStates is not a BigInt64Array`);
  }
  const paletteIndices = unpackLitematicaBlockStates(rawStates, volume, palette.length);
  const presence = new Uint8Array(volume);
  const isAirPalette = palette.map(
    (p) => p.blockId === "minecraft:air" || p.blockId === "minecraft:cave_air" || p.blockId === "minecraft:void_air",
  );
  for (let i = 0; i < volume; i++) {
    presence[i] = isAirPalette[paletteIndices[i]!] ? VoxelPresence.AIR : VoxelPresence.BLOCK;
  }

  const firstCornerOffset: Vec3 = {
    x: originalPosition.x - minCorner.x,
    y: originalPosition.y - minCorner.y,
    z: originalPosition.z - minCorner.z,
  };

  const rawTileEntities = Array.isArray(reg.TileEntities) ? (reg.TileEntities as Record<string, unknown>[]) : [];
  const blockEntities = rawTileEntities.map((te) => {
    const cloned = deepCloneNbt(te);
    const meta = desensitizeBlockEntity(cloned, snapshot);
    return { pos: meta.pos, meta, rawNbt: cloned };
  });

  const rawEntities = Array.isArray(reg.Entities) ? (reg.Entities as Record<string, unknown>[]) : [];
  const entities = rawEntities.map((ent) => {
    const cloned = deepCloneNbt(ent);
    const meta = normalizeEntityFromFirstCorner(cloned, firstCornerOffset);
    return { meta, rawNbt: cloned };
  });

  const pendingBlockTicks = Array.isArray(reg.PendingBlockTicks) ? deepCloneNbt(reg.PendingBlockTicks) : [];
  const pendingFluidTicks = Array.isArray(reg.PendingFluidTicks) ? deepCloneNbt(reg.PendingFluidTicks) : [];

  const originalFrame: OriginalSchematicFrame = {
    format: "litematic",
    sourceDataVersion: dataVersion,
    litematicVersion,
    litematicSubVersion,
    regionName,
    sourceRegionCount: regionNames.length,
    sourceRegionNames: regionNames,
    originalPosition,
    originalSignedSize,
    negativeShift: { x: 0, y: 0, z: 0 },
    metadata: deepCloneNbt((root.Metadata ?? {}) as Record<string, unknown>),
  };

  const versionCtx = getVersionContext(dataVersion);
  const sidecar: RawNbtSidecar = { blockEntities, entities, pendingBlockTicks, pendingFluidTicks };
  return {
    edition: versionCtx.edition,
    versionId: versionCtx.versionId,
    dataVersion,
    size,
    palette,
    presence,
    paletteIndices,
    originalFrame,
    sidecar,
  };
}

function shiftIntPosInNbt(nbt: Record<string, unknown>, dx: number, dy: number, dz: number): void {
  if (nbt.x !== undefined) nbt.x = new NBT.Int32(toNum(nbt.x) + dx);
  if (nbt.y !== undefined) nbt.y = new NBT.Int32(toNum(nbt.y) + dy);
  if (nbt.z !== undefined) nbt.z = new NBT.Int32(toNum(nbt.z) + dz);
}

export function shiftEntityInNbt(
  nbt: Record<string, unknown>,
  dx: number,
  dy: number,
  dz: number,
  legacyTileSynced?: boolean,
  depth = 0,
): void {
  if (depth > 32) return;
  if (Array.isArray(nbt.Pos) && nbt.Pos.length >= 3) {
    nbt.Pos = [toNum(nbt.Pos[0]) + dx, toNum(nbt.Pos[1]) + dy, toNum(nbt.Pos[2]) + dz];
  }
  const rawBlockPos = parseIntArrayPos(nbt.block_pos);
  const hasLegacyTile = nbt.TileX !== undefined && nbt.TileY !== undefined && nbt.TileZ !== undefined;
  const shouldShiftLegacyTile =
    hasLegacyTile &&
    (legacyTileSynced !== undefined
      ? legacyTileSynced
      : !rawBlockPos ||
        (toNum(nbt.TileX) === rawBlockPos.x &&
          toNum(nbt.TileY) === rawBlockPos.y &&
          toNum(nbt.TileZ) === rawBlockPos.z));

  for (const key of ["block_pos", "sleeping_pos", "home_pos", "bound_pos"] as const) {
    const p = parseIntArrayPos(nbt[key]);
    if (p) nbt[key] = new Int32Array([p.x + dx, p.y + dy, p.z + dz]);
  }
  if (shouldShiftLegacyTile) {
    nbt.TileX = new NBT.Int32(toNum(nbt.TileX) + dx);
    nbt.TileY = new NBT.Int32(toNum(nbt.TileY) + dy);
    nbt.TileZ = new NBT.Int32(toNum(nbt.TileZ) + dz);
  }
  if (Array.isArray(nbt.Passengers)) {
    for (const passenger of nbt.Passengers) {
      if (passenger && typeof passenger === "object" && !Array.isArray(passenger)) {
        shiftEntityInNbt(passenger as Record<string, unknown>, dx, dy, dz, undefined, depth + 1);
      }
    }
  }
}

export function hasBlueprintBiomesMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (!metadata) return false;
  return (
    metadata.__renoblockBiomes !== undefined ||
    metadata.Biomes !== undefined ||
    metadata.BiomeData !== undefined ||
    metadata.BiomePalette !== undefined
  );
}

/**
 * Computes honest, deterministic format-loss warnings BEFORE exporting a `CanonicalVoxelIR`
 * to `.litematic`, `.schem`, or `.nbt` so lossless sidecar/sparse/palette/biome data is NEVER silently dropped.
 */
export function checkBlueprintExportCompatibility(
  ir: CanonicalVoxelIR,
  targetFormat: BlueprintFormat,
  opts?: { readonly schemVersion?: 2 | 3 },
): readonly ExportFormatLossWarning[] {
  const warnings: ExportFormatLossWarning[] = [];
  const pendingBlockTickCount = ir.sidecar.pendingBlockTicks.length;
  const pendingFluidTickCount = ir.sidecar.pendingFluidTicks.length;
  let unsetVoxelCount = 0;
  for (let i = 0; i < ir.presence.length; i++) {
    const p = ir.presence[i]!;
    if (p === VoxelPresence.UNSET || p === VoxelPresence.SKIP) unsetVoxelCount++;
  }
  const paletteCount = ir.originalFrame.paletteCount ?? 1;
  const hasBiomes = hasBlueprintBiomesMetadata(ir.originalFrame.metadata);

  if (targetFormat === "schem") {
    const schemVersion = opts?.schemVersion ?? 3;
    const savedBiomes = ir.originalFrame.metadata?.__renoblockBiomes as
      | { readonly version: 2 | 3; readonly size: Size3 }
      | undefined;
    if (
      savedBiomes &&
      (savedBiomes.version !== schemVersion ||
        savedBiomes.size.x !== ir.size.x ||
        savedBiomes.size.y !== ir.size.y ||
        savedBiomes.size.z !== ir.size.z)
    ) {
      warnings.push({
        code: "BIOMES_UNSUPPORTED",
        targetFormat,
        affectedCount: 1,
        message: `Embedded Sponge v${savedBiomes.version} Biomes (${savedBiomes.size.x}x${savedBiomes.size.y}x${savedBiomes.size.z}) cannot be preserved verbatim when exporting Sponge v${schemVersion} (${ir.size.x}x${ir.size.y}x${ir.size.z}).`,
        humanLabel: `原有 Sponge v${savedBiomes.version} 群系数据在导出 v${schemVersion} 或尺寸变化后无法原样保留`,
      });
    }
    if (pendingBlockTickCount > 0) {
      warnings.push({
        code: "PENDING_BLOCK_TICKS_UNSUPPORTED",
        targetFormat,
        affectedCount: pendingBlockTickCount,
        message: `Sponge .schem does not support PendingBlockTicks (${pendingBlockTickCount} scheduled block tick(s) would be dropped).`,
        humanLabel: `Sponge .schem 不支持待执行方块计划刻（将丢失 ${pendingBlockTickCount} 条）`,
      });
    }
    if (pendingFluidTickCount > 0) {
      warnings.push({
        code: "PENDING_FLUID_TICKS_UNSUPPORTED",
        targetFormat,
        affectedCount: pendingFluidTickCount,
        message: `Sponge .schem does not support PendingFluidTicks (${pendingFluidTickCount} scheduled fluid tick(s) would be dropped).`,
        humanLabel: `Sponge .schem 不支持待执行流体计划刻（将丢失 ${pendingFluidTickCount} 条）`,
      });
    }
    if (unsetVoxelCount > 0) {
      warnings.push({
        code: "UNSET_VOXELS_FLATTENED_TO_AIR",
        targetFormat,
        affectedCount: unsetVoxelCount,
        message: `Sponge .schem is dense and cannot distinguish UNSET/SKIP voids from air (${unsetVoxelCount} voxel(s) would be flattened to minecraft:air).`,
        humanLabel: `Sponge .schem 不支持稀疏留空（${unsetVoxelCount} 格未设置体素将被压平为空气）`,
      });
    }
    if (paletteCount > 1) {
      warnings.push({
        code: "MULTI_PALETTE_FLATTENED",
        targetFormat,
        affectedCount: paletteCount,
        message: `Sponge .schem supports only a single palette (${paletteCount} structure palettes would be flattened to the active palette).`,
        humanLabel: `Sponge .schem 仅支持单套调色板（原 ${paletteCount} 套调色板将被合并为当前套）`,
      });
    }
    if (schemVersion === 2 && ir.sidecar.entities.length > 0) {
      let extraFieldEntityCount = 0;
      for (const ent of ir.sidecar.entities) {
        if (ent.rawNbt && typeof ent.rawNbt === "object" && !Array.isArray(ent.rawNbt)) {
          const keys = Object.keys(ent.rawNbt as Record<string, unknown>);
          if (keys.some((k) => k !== "id" && k !== "Id" && k !== "Pos")) {
            extraFieldEntityCount++;
          }
        }
      }
      if (extraFieldEntityCount > 0) {
        warnings.push({
          code: "SCHEM_V2_ENTITIES_LIMITED",
          targetFormat,
          affectedCount: extraFieldEntityCount,
          message: `Sponge .schem v2 flattens entity NBT without v3 Data isolation (${extraFieldEntityCount} entity/entities carry extended NBT fields). Prefer Sponge v3 for lossless entity export.`,
          humanLabel: `Sponge .schem v2 对扩展实体字段支持有限（涉及 ${extraFieldEntityCount} 个实体，建议导出 v3）`,
        });
      }
    }
  } else if (targetFormat === "nbt") {
    if (pendingBlockTickCount > 0) {
      warnings.push({
        code: "PENDING_BLOCK_TICKS_UNSUPPORTED",
        targetFormat,
        affectedCount: pendingBlockTickCount,
        message: `Vanilla Structure .nbt does not support PendingBlockTicks (${pendingBlockTickCount} scheduled block tick(s) would be dropped).`,
        humanLabel: `原版结构 .nbt 不支持待执行方块计划刻（将丢失 ${pendingBlockTickCount} 条）`,
      });
    }
    if (pendingFluidTickCount > 0) {
      warnings.push({
        code: "PENDING_FLUID_TICKS_UNSUPPORTED",
        targetFormat,
        affectedCount: pendingFluidTickCount,
        message: `Vanilla Structure .nbt does not support PendingFluidTicks (${pendingFluidTickCount} scheduled fluid tick(s) would be dropped).`,
        humanLabel: `原版结构 .nbt 不支持待执行流体计划刻（将丢失 ${pendingFluidTickCount} 条）`,
      });
    }
    if (hasBiomes) {
      warnings.push({
        code: "BIOMES_UNSUPPORTED",
        targetFormat,
        affectedCount: 1,
        message: "Vanilla Structure .nbt does not support embedded biome data (Biomes would be dropped).",
        humanLabel: "原版结构 .nbt 不支持群系数据（将丢失原有群系信息）",
      });
    }
    if (paletteCount > 1) {
      const savedPalettes = ir.originalFrame.metadata?.__renoblockStructurePalettes as
        | readonly (readonly BlockStateSpec[])[]
        | undefined;
      const selectedIdx =
        typeof ir.originalFrame.metadata?.__renoblockSelectedPaletteIndex === "number"
          ? ir.originalFrame.metadata.__renoblockSelectedPaletteIndex
          : 0;
      let canPreserveMulti = false;
      if (savedPalettes && savedPalettes.length > 1 && selectedIdx >= 0 && selectedIdx < savedPalettes.length) {
        const origSelected = savedPalettes[selectedIdx]!;
        canPreserveMulti = true;
        for (let i = 0; i < ir.presence.length; i++) {
          const pres = ir.presence[i]!;
          if (pres === VoxelPresence.UNSET || pres === VoxelPresence.SKIP) continue;
          const pIdx = ir.paletteIndices[i]!;
          const curSpec = ir.palette[pIdx];
          const origSpec = origSelected[pIdx];
          if (!curSpec || !origSpec || curSpec.stateStr !== origSpec.stateStr) {
            canPreserveMulti = false;
            break;
          }
        }
      }
      if (!canPreserveMulti) {
        warnings.push({
          code: "MULTI_PALETTE_FLATTENED",
          targetFormat,
          affectedCount: paletteCount,
          message: `Edited Structure .nbt can no longer preserve all ${paletteCount} original alternate palettes (will flatten to active palette).`,
          humanLabel: `编辑后的原版结构 .nbt 无法保留原 ${paletteCount} 套备用调色板（将展平为当前单套调色板）`,
        });
      }
    }
  } else if (targetFormat === "litematic") {
    if (hasBiomes) {
      warnings.push({
        code: "BIOMES_UNSUPPORTED",
        targetFormat,
        affectedCount: 1,
        message: "Litematica .litematic does not support embedded biome data (Biomes would be dropped).",
        humanLabel: "Litematica .litematic 不支持群系数据（将丢失原有群系信息）",
      });
    }
    if (paletteCount > 1) {
      warnings.push({
        code: "MULTI_PALETTE_FLATTENED",
        targetFormat,
        affectedCount: paletteCount,
        message: `Litematica .litematic supports only a single palette per region (${paletteCount} structure palettes would be flattened to the active palette).`,
        humanLabel: `Litematica .litematic 仅支持单套调色板（原 ${paletteCount} 套调色板将被合并为当前套）`,
      });
    }
    if (unsetVoxelCount > 0) {
      warnings.push({
        code: "UNSET_VOXELS_FLATTENED_TO_AIR",
        targetFormat,
        affectedCount: unsetVoxelCount,
        message: `Litematica .litematic is dense and cannot distinguish UNSET/SKIP voids from air (${unsetVoxelCount} voxel(s) would be flattened to minecraft:air).`,
        humanLabel: `Litematica .litematic 不支持稀疏留空（${unsetVoxelCount} 格未设置体素将被压平为空气）`,
      });
    }
  }

  return warnings;
}

export function assertBlueprintExportCompatible(
  ir: CanonicalVoxelIR,
  targetFormat: BlueprintFormat,
  opts?: { readonly schemVersion?: 2 | 3; readonly allowFormatLossyFields?: boolean },
): readonly ExportFormatLossWarning[] {
  const warnings = checkBlueprintExportCompatibility(ir, targetFormat, {
    ...(opts?.schemVersion !== undefined ? { schemVersion: opts.schemVersion } : {}),
  });
  if (warnings.length > 0 && opts?.allowFormatLossyFields !== true) {
    const summary = warnings.map((w) => `${w.code}(${w.affectedCount})`).join(", ");
    throw new Error(
      `EXPORT_FORMAT_LOSSY_BLOCKED: Refusing to silently drop data when exporting to ".${targetFormat}": [${summary}]. ` +
      `Pass { allowFormatLossyFields: true } explicitly to acknowledge lossy export.`,
    );
  }
  return warnings;
}

/**
 * Expands the IR bounding box outward while shifting negativeShift so exporting back to Litematica
 * preserves exact 1:1 world alignment (zero red boxes on untouched walls/chests).
 */
export function expandVolumeBounds(
  ir: CanonicalVoxelIR,
  pad: { negX?: number; posX?: number; negY?: number; posY?: number; negZ?: number; posZ?: number },
  maxVoxels: number = DEFAULT_MAX_VOXELS,
): CanonicalVoxelIR {
  const normPad = (name: string, raw: number | undefined): number => {
    if (raw === undefined) return 0;
    if (!Number.isSafeInteger(raw)) {
      throw new RangeError(`Invalid expandVolumeBounds padding ${name}=${String(raw)}: expected safe integer`);
    }
    return Math.max(0, raw);
  };
  const negX = normPad("negX", pad.negX);
  const posX = normPad("posX", pad.posX);
  const negY = normPad("negY", pad.negY);
  const posY = normPad("posY", pad.posY);
  const negZ = normPad("negZ", pad.negZ);
  const posZ = normPad("posZ", pad.posZ);
  if (negX === 0 && posX === 0 && negY === 0 && posY === 0 && negZ === 0 && posZ === 0) return ir;

  const newSize: Size3 = {
    x: ir.size.x + negX + posX,
    y: ir.size.y + negY + posY,
    z: ir.size.z + negZ + posZ,
  };
  const newVol = assertValidVolumeBudget(newSize, maxVoxels, "expandVolumeBounds");

  const palette = [...ir.palette];
  const presence = new Uint8Array(newVol);
  presence.fill(VoxelPresence.AIR);
  const paletteIndices = new Uint16Array(newVol);

  for (let y = 0; y < ir.size.y; y++) {
    for (let z = 0; z < ir.size.z; z++) {
      for (let x = 0; x < ir.size.x; x++) {
        const oldIdx = voxelIndex(x, y, z, ir.size);
        const newIdx = voxelIndex(x + negX, y + negY, z + negZ, newSize);
        presence[newIdx] = ir.presence[oldIdx]!;
        paletteIndices[newIdx] = ir.paletteIndices[oldIdx]!;
      }
    }
  }

  // Ensure minecraft:air exists via bounded palette interner (compacts unused entries before throwing PALETTE_LIMIT_EXCEEDED)
  const interner = createBoundedPaletteInterner(palette, paletteIndices, presence);
  const airIdx = interner.getAirIndex();
  for (let i = 0; i < newVol; i++) {
    if (presence[i] === VoxelPresence.AIR) {
      paletteIndices[i] = airIdx;
    }
  }

  const blockEntities = ir.sidecar.blockEntities.map((be) => {
    const raw = deepCloneNbt(be.rawNbt) as Record<string, unknown>;
    shiftIntPosInNbt(raw, negX, negY, negZ);
    const pos = { x: be.pos.x + negX, y: be.pos.y + negY, z: be.pos.z + negZ };
    return { pos, meta: { ...be.meta, pos }, rawNbt: raw };
  });

  const entities = ir.sidecar.entities.map((ent) => {
    const raw = deepCloneNbt(ent.rawNbt) as Record<string, unknown>;
    shiftEntityInNbt(raw, negX, negY, negZ, ent.meta.anchor.legacyTileSynced);
    const pos = { x: ent.meta.pos.x + negX, y: ent.meta.pos.y + negY, z: ent.meta.pos.z + negZ };
    const anchorPos = { x: ent.meta.anchor.pos.x + negX, y: ent.meta.anchor.pos.y + negY, z: ent.meta.anchor.pos.z + negZ };
    const extraBlockPositions = ent.meta.anchor.extraBlockPositions
      ? Object.fromEntries(
          Object.entries(ent.meta.anchor.extraBlockPositions).map(([k, v]) => [
            k,
            { x: v.x + negX, y: v.y + negY, z: v.z + negZ },
          ]),
        )
      : undefined;
    return {
      meta: {
        ...ent.meta,
        pos,
        anchor: {
          ...ent.meta.anchor,
          pos: anchorPos,
          ...(extraBlockPositions ? { extraBlockPositions } : {}),
        },
      },
      rawNbt: raw,
    };
  });

  const shiftTicks = (ticks: readonly unknown[]) =>
    ticks.map((t) => {
      const cloned = deepCloneNbt(t) as Record<string, unknown>;
      shiftIntPosInNbt(cloned, negX, negY, negZ);
      return cloned;
    });

  return {
    ...ir,
    size: newSize,
    palette,
    presence,
    paletteIndices,
    originalFrame: {
      ...ir.originalFrame,
      negativeShift: {
        x: ir.originalFrame.negativeShift.x - negX,
        y: ir.originalFrame.negativeShift.y - negY,
        z: ir.originalFrame.negativeShift.z - negZ,
      },
    },
    sidecar: {
      blockEntities,
      entities,
      pendingBlockTicks: shiftTicks(ir.sidecar.pendingBlockTicks),
      pendingFluidTicks: shiftTicks(ir.sidecar.pendingFluidTicks),
    },
  };
}

/**
 * Tight-trims unused all-air outer slices (typically leftover corners from expandVolumeBounds)
 * while NEVER shrinking below `preserveBounds` (original base footprint) and updating `negativeShift`
 * so Litematica never renders air-demolition red boxes on untouched surrounding terrain/neighbors.
 */
export function trimAirBounds(
  ir: CanonicalVoxelIR,
  preserveBounds?: { readonly min: Vec3; readonly max: Vec3 },
): { readonly ir: CanonicalVoxelIR; readonly trimmedNeg: Vec3 } {
  let minX = preserveBounds ? Math.max(0, preserveBounds.min.x) : ir.size.x;
  let minY = preserveBounds ? Math.max(0, preserveBounds.min.y) : ir.size.y;
  let minZ = preserveBounds ? Math.max(0, preserveBounds.min.z) : ir.size.z;
  let maxX = preserveBounds ? Math.min(ir.size.x - 1, preserveBounds.max.x) : -1;
  let maxY = preserveBounds ? Math.min(ir.size.y - 1, preserveBounds.max.y) : -1;
  let maxZ = preserveBounds ? Math.min(ir.size.z - 1, preserveBounds.max.z) : -1;

  for (let y = 0; y < ir.size.y; y++) {
    for (let z = 0; z < ir.size.z; z++) {
      for (let x = 0; x < ir.size.x; x++) {
        const idx = voxelIndex(x, y, z, ir.size);
        const pres = ir.presence[idx]!;
        if (pres === VoxelPresence.AIR) continue;
        if (pres === VoxelPresence.BLOCK) {
          const bid = ir.palette[ir.paletteIndices[idx]!]?.blockId;
          if (bid && isCanonicalAirBlockId(bid)) continue;
        }
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
      }
    }
  }
  for (const be of ir.sidecar.blockEntities) {
    if (be.pos.x < minX) minX = be.pos.x; if (be.pos.x > maxX) maxX = be.pos.x;
    if (be.pos.y < minY) minY = be.pos.y; if (be.pos.y > maxY) maxY = be.pos.y;
    if (be.pos.z < minZ) minZ = be.pos.z; if (be.pos.z > maxZ) maxZ = be.pos.z;
  }
  for (const ent of ir.sidecar.entities) {
    const ap = ent.meta.anchor.pos;
    if (ap.x < minX) minX = ap.x; if (ap.x > maxX) maxX = ap.x;
    if (ap.y < minY) minY = ap.y; if (ap.y > maxY) maxY = ap.y;
    if (ap.z < minZ) minZ = ap.z; if (ap.z > maxZ) maxZ = ap.z;
  }

  minX = Math.max(0, minX); minY = Math.max(0, minY); minZ = Math.max(0, minZ);
  maxX = Math.min(ir.size.x - 1, maxX); maxY = Math.min(ir.size.y - 1, maxY); maxZ = Math.min(ir.size.z - 1, maxZ);

  if (maxX < minX || maxY < minY || maxZ < minZ) return { ir, trimmedNeg: { x: 0, y: 0, z: 0 } };
  if (minX === 0 && minY === 0 && minZ === 0 && maxX === ir.size.x - 1 && maxY === ir.size.y - 1 && maxZ === ir.size.z - 1) {
    return { ir, trimmedNeg: { x: 0, y: 0, z: 0 } };
  }

  const newSize: Size3 = { x: maxX - minX + 1, y: maxY - minY + 1, z: maxZ - minZ + 1 };
  const newVol = newSize.x * newSize.y * newSize.z;
  const presence = new Uint8Array(newVol);
  const paletteIndices = new Uint16Array(newVol);

  for (let y = 0; y < newSize.y; y++) {
    for (let z = 0; z < newSize.z; z++) {
      for (let x = 0; x < newSize.x; x++) {
        const oldIdx = voxelIndex(x + minX, y + minY, z + minZ, ir.size);
        const newIdx = voxelIndex(x, y, z, newSize);
        presence[newIdx] = ir.presence[oldIdx]!;
        paletteIndices[newIdx] = ir.paletteIndices[oldIdx]!;
      }
    }
  }

  const dx = -minX, dy = -minY, dz = -minZ;
  const blockEntities = ir.sidecar.blockEntities.map((be) => {
    const raw = deepCloneNbt(be.rawNbt) as Record<string, unknown>;
    shiftIntPosInNbt(raw, dx, dy, dz);
    const pos = { x: be.pos.x + dx, y: be.pos.y + dy, z: be.pos.z + dz };
    return { pos, meta: { ...be.meta, pos }, rawNbt: raw };
  });
  const entities = ir.sidecar.entities.map((ent) => {
    const raw = deepCloneNbt(ent.rawNbt) as Record<string, unknown>;
    shiftEntityInNbt(raw, dx, dy, dz, ent.meta.anchor.legacyTileSynced);
    const pos = { x: ent.meta.pos.x + dx, y: ent.meta.pos.y + dy, z: ent.meta.pos.z + dz };
    const anchorPos = { x: ent.meta.anchor.pos.x + dx, y: ent.meta.anchor.pos.y + dy, z: ent.meta.anchor.pos.z + dz };
    const extraBlockPositions = ent.meta.anchor.extraBlockPositions
      ? Object.fromEntries(
          Object.entries(ent.meta.anchor.extraBlockPositions).map(([k, v]) => [
            k,
            { x: v.x + dx, y: v.y + dy, z: v.z + dz },
          ]),
        )
      : undefined;
    return {
      meta: {
        ...ent.meta,
        pos,
        anchor: { ...ent.meta.anchor, pos: anchorPos, ...(extraBlockPositions ? { extraBlockPositions } : {}) },
      },
      rawNbt: raw,
    };
  });
  const shiftTicks = (ticks: readonly unknown[]) =>
    ticks.map((t) => {
      const cloned = deepCloneNbt(t) as Record<string, unknown>;
      shiftIntPosInNbt(cloned, dx, dy, dz);
      return cloned;
    });

  return {
    ir: {
      ...ir,
      size: newSize,
      presence,
      paletteIndices,
      originalFrame: {
        ...ir.originalFrame,
        negativeShift: {
          x: ir.originalFrame.negativeShift.x + minX,
          y: ir.originalFrame.negativeShift.y + minY,
          z: ir.originalFrame.negativeShift.z + minZ,
        },
      },
      sidecar: {
        blockEntities,
        entities,
        pendingBlockTicks: shiftTicks(ir.sidecar.pendingBlockTicks),
        pendingFluidTicks: shiftTicks(ir.sidecar.pendingFluidTicks),
      },
    },
    trimmedNeg: { x: minX, y: minY, z: minZ },
  };
}

/**
 * Normalizes transient block states on EDITED voxels only to avoid Litematica orange `Wrong State` false-missing spam:
 * - Newly placed leaves force `persistent="true"` and valid `distance="7"` if absent
 * - Newly edited doors/trapdoors/fence_gates clear accidental `powered="true"`
 * Untouched original voxels are never modified.
 */
export function normalizeTransientStates(
  ir: CanonicalVoxelIR,
  editedVoxelIndices: ReadonlySet<number>,
): CanonicalVoxelIR {
  if (editedVoxelIndices.size === 0) return ir;
  const palette = [...ir.palette];
  const paletteIndices = new Uint16Array(ir.paletteIndices);
  const interner = createBoundedPaletteInterner(palette, paletteIndices, ir.presence);

  for (const idx of editedVoxelIndices) {
    if (ir.presence[idx] !== VoxelPresence.BLOCK) continue;
    const spec = palette[paletteIndices[idx]!]!;
    let changed = false;
    const nextProps: Record<string, string> = { ...spec.properties };

    if (spec.blockId.endsWith("_leaves")) {
      if (nextProps.persistent !== "true") { nextProps.persistent = "true"; changed = true; }
      if (!nextProps.distance) { nextProps.distance = "7"; changed = true; }
    }
    if (
      (spec.blockId.endsWith("_door") || spec.blockId.endsWith("_trapdoor") || spec.blockId.endsWith("_fence_gate")) &&
      nextProps.powered === "true"
    ) {
      nextProps.powered = "false";
      changed = true;
    }

    if (changed) {
      paletteIndices[idx] = interner.intern(makeBlockState(spec.blockId, nextProps));
    }
  }

  return { ...ir, palette, paletteIndices };
}

export async function writeLitematic(
  ir: CanonicalVoxelIR,
  options: WriteLitematicOptions = {},
): Promise<Uint8Array> {
  if (ir.palette.length > MAX_LITEMATIC_PALETTE_LENGTH) {
    throw new RangeError(
      `PALETTE_LIMIT_EXCEEDED: Cannot write litematic with palette length ${ir.palette.length} (max ${MAX_LITEMATIC_PALETTE_LENGTH})`,
    );
  }
  const volume = assertValidVolumeBudget(ir.size, HARD_MAX_VOXELS, "writeLitematic");

  // P0-01: Reject UNSET / SKIP voxels by default so unknown world coverage is NEVER silently exported as air!
  if (!options.allowUnsetAsAir) {
    let unsetCount = 0;
    let firstUnsetIdx = -1;
    for (let i = 0; i < volume; i++) {
      const pres = ir.presence[i]!;
      if (pres === VoxelPresence.UNSET || pres === VoxelPresence.SKIP) {
        if (firstUnsetIdx === -1) firstUnsetIdx = i;
        unsetCount++;
      }
    }
    if (unsetCount > 0) {
      const firstPos = coordsFromIndex(firstUnsetIdx, ir.size);
      throw new Error(
        `UNSET_VOXELS_IN_EXPORT: Refusing to export litematic with ${unsetCount} UNSET/SKIP voxel(s) (first at (${firstPos.x},${firstPos.y},${firstPos.z})). Narrow the selection to complete coverage or pass { allowUnsetAsAir: true } explicitly.`,
      );
    }
  }

  // Compact palette & convert explicitly opted-in UNSET/SKIP to air in exported region (single-region v7 export)
  const usedPalette: BlockStateSpec[] = [];
  const stateToNewIdx = new Map<string, number>();
  const intern = (spec: BlockStateSpec): number => {
    const existing = stateToNewIdx.get(spec.stateStr);
    if (existing !== undefined) return existing;
    const idx = usedPalette.length;
    if (idx >= MAX_LITEMATIC_PALETTE_LENGTH) {
      throw new RangeError(
        `PALETTE_LIMIT_EXCEEDED: Exported palette length exceeds maximum supported Uint16 palette size (${MAX_LITEMATIC_PALETTE_LENGTH})`,
      );
    }
    usedPalette.push(spec);
    stateToNewIdx.set(spec.stateStr, idx);
    return idx;
  };

  const airIdx = intern(makeBlockState("minecraft:air"));
  const remapped = new Uint16Array(volume);
  let totalBlocks = 0;

  for (let i = 0; i < volume; i++) {
    const pres = ir.presence[i]!;
    if (pres === VoxelPresence.BLOCK) {
      const pIdx = ir.paletteIndices[i]!;
      const spec = ir.palette[pIdx];
      if (!spec) {
        throw new RangeError(`Corrupt IR palette index ${pIdx} >= palette length ${ir.palette.length} at voxel ${i}`);
      }
      if (isCanonicalAirBlockId(spec.blockId)) {
        remapped[i] = airIdx;
      } else {
        remapped[i] = intern(spec);
        totalBlocks++;
      }
    } else {
      remapped[i] = airIdx;
    }
  }

  const blockStatesLongs = packLitematicaBlockStates(remapped, usedPalette.length);
  const blockStatePaletteNbt = usedPalette.map((spec) => {
    const hasProps = Object.keys(spec.properties).length > 0;
    return hasProps
      ? { Name: spec.blockId, Properties: { ...spec.properties } }
      : { Name: spec.blockId };
  });

  const frame = ir.originalFrame;
  const origMin = computeMinCorner(frame.originalPosition, frame.originalSignedSize);
  const origAbs = computeAbsSize(frame.originalSignedSize);
  const isUnshiftedSameSize =
    frame.negativeShift.x === 0 &&
    frame.negativeShift.y === 0 &&
    frame.negativeShift.z === 0 &&
    ir.size.x === origAbs.x &&
    ir.size.y === origAbs.y &&
    ir.size.z === origAbs.z;

  const useSigned = Boolean(options.preserveOriginalSignedFrame && isUnshiftedSameSize);
  const outPos: Vec3 = useSigned
    ? frame.originalPosition
    : {
        x: origMin.x + frame.negativeShift.x,
        y: origMin.y + frame.negativeShift.y,
        z: origMin.z + frame.negativeShift.z,
      };
  const outSize: Vec3 = useSigned ? frame.originalSignedSize : ir.size;
  const exportEntityShift: Vec3 = useSigned
    ? { x: origMin.x - frame.originalPosition.x, y: origMin.y - frame.originalPosition.y, z: origMin.z - frame.originalPosition.z }
    : { x: 0, y: 0, z: 0 };

  const nowMs = BigInt(Date.now());
  const prevMeta = (frame.metadata ?? {}) as Record<string, unknown>;
  const metadataNbt = {
    Author: String(options.author ?? prevMeta.Author ?? "Renoblock"),
    Description: String(options.description ?? prevMeta.Description ?? "Exported by Renoblock (GPL-3.0)"),
    EnclosingSize: {
      x: new NBT.Int32(ir.size.x),
      y: new NBT.Int32(ir.size.y),
      z: new NBT.Int32(ir.size.z),
    },
    Name: String(options.name ?? prevMeta.Name ?? frame.regionName),
    RegionCount: new NBT.Int32(1),
    TimeCreated: typeof prevMeta.TimeCreated === "bigint" ? prevMeta.TimeCreated : nowMs,
    TimeModified: nowMs,
    TotalBlocks: new NBT.Int32(totalBlocks),
    TotalVolume: new NBT.Int32(volume),
  };

  const regionNbt = {
    BlockStatePalette: blockStatePaletteNbt,
    BlockStates: blockStatesLongs,
    Entities: ir.sidecar.entities.map((e) => {
      const cloned = deepCloneNbt(e.rawNbt) as Record<string, unknown>;
      if (exportEntityShift.x !== 0 || exportEntityShift.y !== 0 || exportEntityShift.z !== 0) {
        shiftEntityInNbt(
          cloned,
          exportEntityShift.x,
          exportEntityShift.y,
          exportEntityShift.z,
          e.meta.anchor.legacyTileSynced,
        );
      }
      return cloned;
    }),
    PendingBlockTicks: deepCloneNbt(ir.sidecar.pendingBlockTicks),
    PendingFluidTicks: deepCloneNbt(ir.sidecar.pendingFluidTicks),
    Position: { x: new NBT.Int32(outPos.x), y: new NBT.Int32(outPos.y), z: new NBT.Int32(outPos.z) },
    Size: { x: new NBT.Int32(outSize.x), y: new NBT.Int32(outSize.y), z: new NBT.Int32(outSize.z) },
    TileEntities: ir.sidecar.blockEntities.map((be) => deepCloneNbt(be.rawNbt)),
  };

  const rootNbt = {
    Metadata: metadataNbt,
    MinecraftDataVersion: new NBT.Int32(ir.dataVersion),
    Regions: { [frame.regionName]: regionNbt },
    SubVersion: new NBT.Int32(frame.litematicSubVersion ?? 1),
    Version: new NBT.Int32(frame.litematicVersion ?? 7),
  };

  const rawNbtBytes = await NBT.write(rootNbt as unknown as NBT.RootTagLike, {
    endian: "big",
    compression: null,
    bedrockLevel: false,
    rootName: "",
  });
  return gzipCompress(rawNbtBytes);
}
