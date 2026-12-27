import * as NBT from "nbtify";
import {
  makeBlockState,
  voxelIndex,
  VoxelPresence,
  type BlockStateSpec,
  type CanonicalVoxelIR,
  type CardinalDir,
  type DesensitizedBlockEntityMeta,
  type DesensitizedEntityMeta,
  type EntityPosAnchor,
  type ItemCategoryBucket,
  type OriginalSchematicFrame,
  type RawNbtSidecar,
  type Size3,
  type Vec3,
} from "@renoblock/contracts";
import { DEFAULT_MAX_DECOMPRESSED_BYTES, gunzipConcatSafe, gzipCompress } from "./gzip.js";
import {
  assertSupportedRenovationVersion,
  classifyItem,
  loadMc12111Snapshot,
  type McVersionSnapshot,
} from "./snapshot.js";

const DEFAULT_MAX_VOXELS = 2_500_000;
const MASK_64 = (1n << 64n) - 1n;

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

export interface LitematicHeaderSummary {
  readonly version: number;
  readonly subVersion: number;
  readonly dataVersion: number;
  readonly regions: readonly LitematicRegionHeader[];
  readonly overlapCount: number;
  readonly totalVolume: number;
  readonly metadata: Readonly<Record<string, unknown>>;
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
  readonly author?: string;
  readonly name?: string;
  readonly description?: string;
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

function computeMinCorner(position: Vec3, signedSize: Vec3): Vec3 {
  return {
    x: signedSize.x < 0 ? position.x + signedSize.x + 1 : position.x,
    y: signedSize.y < 0 ? position.y + signedSize.y + 1 : position.y,
    z: signedSize.z < 0 ? position.z + signedSize.z + 1 : position.z,
  };
}

function computeAbsSize(signedSize: Vec3): Size3 {
  return { x: Math.abs(signedSize.x), y: Math.abs(signedSize.y), z: Math.abs(signedSize.z) };
}

/**
 * Litematica bit-array unpacker: bitsPerEntry = max(2, ceil(log2(paletteSize))),
 * entries packed tightly across 64-bit unsigned little-bit-order longs (may span two consecutive longs).
 */
export function unpackLitematicaBlockStates(
  longs: BigInt64Array,
  volume: number,
  paletteSize: number,
): Uint16Array {
  const bitsPerEntry = Math.max(2, Math.ceil(Math.log2(Math.max(2, paletteSize))));
  const mask = (1n << BigInt(bitsPerEntry)) - 1n;
  const out = new Uint16Array(volume);

  for (let i = 0; i < volume; i++) {
    const startBit = i * bitsPerEntry;
    const startLong = startBit >>> 6;
    const bitOffset = startBit & 63;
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
      throw new Error(`Corrupt BlockStates: palette index ${idx} >= palette size ${paletteSize} at voxel ${i}`);
    }
    out[i] = idx;
  }
  return out;
}

export function packLitematicaBlockStates(
  paletteIndices: Uint16Array,
  paletteSize: number,
): BigInt64Array {
  const bitsPerEntry = Math.max(2, Math.ceil(Math.log2(Math.max(2, paletteSize))));
  const totalBits = paletteIndices.length * bitsPerEntry;
  const longCount = Math.ceil(totalBits / 64);
  const unsigned = new BigUint64Array(longCount);

  for (let i = 0; i < paletteIndices.length; i++) {
    const val = BigInt(paletteIndices[i]!);
    const startBit = i * bitsPerEntry;
    const startLong = startBit >>> 6;
    const bitOffset = startBit & 63;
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

function desensitizeBlockEntity(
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

function normalizeEntityFromFirstCorner(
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

  let facing: CardinalDir | undefined;
  const rawFacing = clonedEnt.facing ?? clonedEnt.Facing;
  if (rawFacing !== undefined) {
    const fNum = toNum(rawFacing, -1);
    const table = id === "minecraft:painting" ? BYTE_FACING_2D : BYTE_FACING_3D;
    if (fNum >= 0 && fNum < table.length) facing = table[fNum];
  }

  return { id, pos, anchor, ...(facing ? { facing } : {}) };
}

function deepCloneNbt<T>(val: T): T {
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

async function parseLitematicRoot(bytes: Uint8Array, maxDecompressedBytes: number): Promise<Record<string, unknown>> {
  const inflated = gunzipConcatSafe(bytes, maxDecompressedBytes);
  const parsed = await NBT.read(inflated, { endian: "big", compression: null, bedrockLevel: false });
  return parsed.data as Record<string, unknown>;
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

export async function peekLitematicHeader(
  bytes: Uint8Array,
  maxDecompressedBytes: number = DEFAULT_MAX_DECOMPRESSED_BYTES,
): Promise<LitematicHeaderSummary> {
  const root = await parseLitematicRoot(bytes, maxDecompressedBytes);
  const regionsObj = (root.Regions ?? {}) as Record<string, Record<string, unknown>>;
  const regions: LitematicRegionHeader[] = [];
  let totalVolume = 0;
  for (const [name, reg] of Object.entries(regionsObj)) {
    const position = readVec3Int(reg.Position as Record<string, unknown>);
    const signedSize = readVec3Int(reg.Size as Record<string, unknown>);
    const absSize = computeAbsSize(signedSize);
    const minCorner = computeMinCorner(position, signedSize);
    const volume = absSize.x * absSize.y * absSize.z;
    totalVolume += volume;
    regions.push({
      name,
      position,
      signedSize,
      absSize,
      minCorner,
      volume,
      paletteSize: Array.isArray(reg.BlockStatePalette) ? reg.BlockStatePalette.length : 0,
      blockEntityCount: Array.isArray(reg.TileEntities) ? reg.TileEntities.length : 0,
      entityCount: Array.isArray(reg.Entities) ? reg.Entities.length : 0,
    });
  }
  return {
    version: toNum(root.Version),
    subVersion: toNum(root.SubVersion),
    dataVersion: toNum(root.MinecraftDataVersion),
    regions,
    overlapCount: countRegionOverlaps(regions),
    totalVolume,
    metadata: (root.Metadata ?? {}) as Record<string, unknown>,
  };
}

export async function readLitematic(
  bytes: Uint8Array,
  options: ReadLitematicOptions = {},
): Promise<CanonicalVoxelIR> {
  const maxBytes = options.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;
  const maxVoxels = options.maxVoxels ?? DEFAULT_MAX_VOXELS;
  const snapshot = options.snapshot ?? loadMc12111Snapshot();
  const root = await parseLitematicRoot(bytes, maxBytes);

  const litematicVersion = toNum(root.Version);
  const litematicSubVersion = toNum(root.SubVersion);
  const dataVersion = toNum(root.MinecraftDataVersion);
  if (options.requireSupportedDataVersion) {
    assertSupportedRenovationVersion(dataVersion, "litematic import");
  }
  const regionsObj = (root.Regions ?? {}) as Record<string, Record<string, unknown>>;
  const regionNames = Object.keys(regionsObj);
  if (regionNames.length === 0) throw new Error("Litematic file contains no regions");

  if (regionNames.length > 1 && !options.regionName) {
    const headers: LitematicRegionHeader[] = regionNames.map((name) => {
      const regEntry = regionsObj[name]!;
      const position = readVec3Int(regEntry.Position as Record<string, unknown>);
      const signedSize = readVec3Int(regEntry.Size as Record<string, unknown>);
      const absSize = computeAbsSize(signedSize);
      return {
        name,
        position,
        signedSize,
        absSize,
        minCorner: computeMinCorner(position, signedSize),
        volume: absSize.x * absSize.y * absSize.z,
        paletteSize: Array.isArray(regEntry.BlockStatePalette) ? regEntry.BlockStatePalette.length : 0,
        blockEntityCount: Array.isArray(regEntry.TileEntities) ? regEntry.TileEntities.length : 0,
        entityCount: Array.isArray(regEntry.Entities) ? regEntry.Entities.length : 0,
      };
    });
    const overlapCount = countRegionOverlaps(headers);
    const summary = headers
      .map(
        (h) =>
          `${h.name}(${h.absSize.x}x${h.absSize.y}x${h.absSize.z}@${h.minCorner.x},${h.minCorner.y},${h.minCorner.z}, be=${h.blockEntityCount}, ent=${h.entityCount})`,
      )
      .join(", ");
    throw new Error(
      `MULTI_REGION_UNSUPPORTED: Litematic contains ${regionNames.length} regions (overlaps=${overlapCount}): [${summary}]. Full multi-region export is not yet supported in v0.1a; pass an explicit regionName to work on a single-region subset.`,
    );
  }

  const regionName = options.regionName ?? regionNames[0]!;
  const reg = regionsObj[regionName];
  if (!reg) throw new Error(`Region "${regionName}" not found (available: ${regionNames.join(", ")})`);

  const originalPosition = readVec3Int(reg.Position as Record<string, unknown>);
  const originalSignedSize = readVec3Int(reg.Size as Record<string, unknown>);
  const size = computeAbsSize(originalSignedSize);
  const minCorner = computeMinCorner(originalPosition, originalSignedSize);
  const volume = size.x * size.y * size.z;
  if (volume <= 0) throw new Error(`Invalid region volume ${volume}`);
  if (volume > maxVoxels) {
    throw new Error(`Region "${regionName}" volume ${volume} exceeds safety limit ${maxVoxels}`);
  }

  const rawPalette = (reg.BlockStatePalette ?? []) as Array<Record<string, unknown>>;
  if (rawPalette.length === 0) throw new Error(`Region "${regionName}" has empty BlockStatePalette`);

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

  const sidecar: RawNbtSidecar = { blockEntities, entities, pendingBlockTicks, pendingFluidTicks };
  return {
    edition: "java",
    versionId: dataVersion === 4671 ? "1.21.11" : `dv-${dataVersion}`,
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

function shiftEntityInNbt(
  nbt: Record<string, unknown>,
  dx: number,
  dy: number,
  dz: number,
  legacyTileSynced?: boolean,
): void {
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
}

/**
 * Expands the IR bounding box outward while shifting negativeShift so exporting back to Litematica
 * preserves exact 1:1 world alignment (zero red boxes on untouched walls/chests).
 */
export function expandVolumeBounds(
  ir: CanonicalVoxelIR,
  pad: { negX?: number; posX?: number; negY?: number; posY?: number; negZ?: number; posZ?: number },
): CanonicalVoxelIR {
  const negX = Math.max(0, pad.negX ?? 0);
  const posX = Math.max(0, pad.posX ?? 0);
  const negY = Math.max(0, pad.negY ?? 0);
  const posY = Math.max(0, pad.posY ?? 0);
  const negZ = Math.max(0, pad.negZ ?? 0);
  const posZ = Math.max(0, pad.posZ ?? 0);
  if (negX === 0 && posX === 0 && negY === 0 && posY === 0 && negZ === 0 && posZ === 0) return ir;

  const newSize: Size3 = {
    x: ir.size.x + negX + posX,
    y: ir.size.y + negY + posY,
    z: ir.size.z + negZ + posZ,
  };
  const newVol = newSize.x * newSize.y * newSize.z;

  // Ensure minecraft:air exists in palette at an air index
  let airIdx = ir.palette.findIndex((p) => p.blockId === "minecraft:air" && Object.keys(p.properties).length === 0);
  const palette = airIdx === -1 ? [...ir.palette, makeBlockState("minecraft:air")] : [...ir.palette];
  if (airIdx === -1) airIdx = palette.length - 1;

  const presence = new Uint8Array(newVol);
  presence.fill(VoxelPresence.AIR);
  const paletteIndices = new Uint16Array(newVol);
  paletteIndices.fill(airIdx);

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
        if (ir.presence[idx] !== VoxelPresence.BLOCK) continue;
        const bid = ir.palette[ir.paletteIndices[idx]!]?.blockId;
        if (bid === "minecraft:air" || bid === "minecraft:cave_air" || bid === "minecraft:void_air") continue;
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
  const paletteMap = new Map<string, number>();
  palette.forEach((p, idx) => paletteMap.set(p.stateStr, idx));
  const paletteIndices = new Uint16Array(ir.paletteIndices);

  const intern = (spec: BlockStateSpec): number => {
    const existing = paletteMap.get(spec.stateStr);
    if (existing !== undefined) return existing;
    const idx = palette.length;
    palette.push(spec);
    paletteMap.set(spec.stateStr, idx);
    return idx;
  };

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
      paletteIndices[idx] = intern(makeBlockState(spec.blockId, nextProps));
    }
  }

  return { ...ir, palette, paletteIndices };
}

export async function writeLitematic(
  ir: CanonicalVoxelIR,
  options: WriteLitematicOptions = {},
): Promise<Uint8Array> {
  // Compact palette & convert UNSET/SKIP to air in exported region (single-region v7 export)
  const usedPalette: BlockStateSpec[] = [];
  const stateToNewIdx = new Map<string, number>();
  const intern = (spec: BlockStateSpec): number => {
    const existing = stateToNewIdx.get(spec.stateStr);
    if (existing !== undefined) return existing;
    const idx = usedPalette.length;
    usedPalette.push(spec);
    stateToNewIdx.set(spec.stateStr, idx);
    return idx;
  };

  const airIdx = intern(makeBlockState("minecraft:air"));
  const volume = ir.size.x * ir.size.y * ir.size.z;
  const remapped = new Uint16Array(volume);
  let totalBlocks = 0;

  for (let i = 0; i < volume; i++) {
    const pres = ir.presence[i]!;
    if (pres === VoxelPresence.BLOCK) {
      const spec = ir.palette[ir.paletteIndices[i]!]!;
      remapped[i] = intern(spec);
      totalBlocks++;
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
