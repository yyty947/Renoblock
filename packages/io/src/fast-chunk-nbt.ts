import zlib from "node:zlib";
import { gunzipSync, unzlibSync } from "fflate";
import { DecompressionLimitError } from "./gzip.js";
import type { ChunkEligibilityReport } from "./mca-reader.js";

/**
 * Shared zero-alloc per-worker decompression scratch size (1 MiB).
 * Chunks whose uncompressed NBT payload is strictly smaller than this ceiling
 * decompress directly into the module-level scratch buffer with zero heap allocation.
 * Payloads hitting or exceeding this ceiling fall back to `node:zlib` with `maxOutputLength`
 * so `fflate` can NEVER silently truncate oversized chunks.
 */
export const ZERO_ALLOC_SCRATCH_BYTES = 1024 * 1024;
const DEFAULT_MAX_CHUNK_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
const LIGHT_ARRAY_BYTES = 2048;
const MAX_NBT_DEPTH = 512;
/** First Java 1.18 DataVersion introducing `sections[].block_states` (21w43a). */
const JAVA_1_18_MODERN_SECTIONS_DATA_VERSION = 2844;

const workerScratch = new Uint8Array(ZERO_ALLOC_SCRATCH_BYTES);
const scalarScratchU8 = new Uint8Array(8);
const scalarScratchDv = new DataView(scalarScratchU8.buffer);
const utf8Decoder = new TextDecoder("utf-8");
const EMPTY_U8 = new Uint8Array(0);

// NBT binary tag IDs (Java Edition big-endian wire format)
const TAG_END = 0;
const TAG_BYTE = 1;
const TAG_SHORT = 2;
const TAG_INT = 3;
const TAG_LONG = 4;
const TAG_FLOAT = 5;
const TAG_DOUBLE = 6;
const TAG_BYTE_ARRAY = 7;
const TAG_STRING = 8;
const TAG_LIST = 9;
const TAG_COMPOUND = 10;
const TAG_INT_ARRAY = 11;
const TAG_LONG_ARRAY = 12;

// ---------------------------------------------------------------------------
// 1. Zero-Alloc Chunk Decompression with Anti-Truncation Guard
// ---------------------------------------------------------------------------

function isZlibOutputLimitError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (code === "ERR_BUFFER_TOO_LARGE") return true;
  if (err instanceof RangeError) return true;
  const msg = (err as { message?: unknown }).message;
  if (typeof msg === "string" && msg.includes("maxOutputLength")) return true;
  return false;
}

function unzlibNodeFallback(payload: Uint8Array, maxBytes: number): Uint8Array {
  try {
    const out = zlib.inflateSync(payload, { maxOutputLength: maxBytes });
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  } catch (err) {
    if (isZlibOutputLimitError(err)) {
      throw new DecompressionLimitError(maxBytes);
    }
    throw err;
  }
}

function gunzipNodeFallback(payload: Uint8Array, maxBytes: number): Uint8Array {
  try {
    const out = zlib.gunzipSync(payload, { maxOutputLength: maxBytes });
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  } catch (err) {
    if (isZlibOutputLimitError(err)) {
      throw new DecompressionLimitError(maxBytes);
    }
    throw err;
  }
}

/**
 * Zero-alloc Zlib (MCA compression type 2) chunk decompression into the per-worker scratch buffer.
 *
 * CRITICAL: `fflate.unzlibSync(payload, { out })` silently truncates when output >= `out.byteLength`.
 * Whenever `out.byteLength > maxBytes` we throw `DecompressionLimitError(maxBytes)`.
 * Whenever `out.byteLength >= cap` we fall back to `zlib.inflateSync(..., { maxOutputLength: maxBytes })`
 * so chunks >= 1 MiB are NEVER truncated and zip-bombs > `maxBytes` still throw `DecompressionLimitError`.
 *
 * Callers MUST finish parsing or copying any retained byte slices before the next zero-alloc call.
 */
export function unzlibChunkZeroAlloc(
  payload: Uint8Array,
  maxBytes: number = DEFAULT_MAX_CHUNK_DECOMPRESSED_BYTES,
): Uint8Array {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new DecompressionLimitError(maxBytes);
  }
  const safeMax = Math.floor(maxBytes);
  const cap = Math.min(ZERO_ALLOC_SCRATCH_BYTES, safeMax + 1);
  const out = unzlibSync(payload, { out: workerScratch.subarray(0, cap) });
  if (out.byteLength > safeMax) {
    throw new DecompressionLimitError(safeMax);
  }
  if (out.byteLength >= cap) {
    return unzlibNodeFallback(payload, safeMax);
  }
  return out;
}

/**
 * Zero-alloc GZip (MCA compression type 1) chunk decompression into the per-worker scratch buffer
 * with the same anti-truncation and `maxBytes` safety guarantees as `unzlibChunkZeroAlloc`.
 *
 * Callers MUST finish parsing or copying any retained byte slices before the next zero-alloc call.
 */
export function gunzipChunkZeroAlloc(
  payload: Uint8Array,
  maxBytes: number = DEFAULT_MAX_CHUNK_DECOMPRESSED_BYTES,
): Uint8Array {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new DecompressionLimitError(maxBytes);
  }
  const safeMax = Math.floor(maxBytes);
  const cap = Math.min(ZERO_ALLOC_SCRATCH_BYTES, safeMax + 1);
  const out = gunzipSync(payload, { out: workerScratch.subarray(0, cap) });
  if (out.byteLength > safeMax) {
    throw new DecompressionLimitError(safeMax);
  }
  if (out.byteLength >= cap) {
    return gunzipNodeFallback(payload, safeMax);
  }
  return out;
}

/**
 * Zero-alloc MCA chunk payload decompressor supporting Java compression types:
 * - `1`: GZip
 * - `2`: Zlib (vanilla default)
 * - `3`: Uncompressed
 *
 * Callers MUST finish parsing or copying any retained byte slices before the next zero-alloc call.
 */
export function decompressMcaChunkZeroAlloc(
  payload: Uint8Array,
  compressionType: number,
  maxBytes: number = DEFAULT_MAX_CHUNK_DECOMPRESSED_BYTES,
): Uint8Array {
  if (compressionType === 2) {
    return unzlibChunkZeroAlloc(payload, maxBytes);
  }
  if (compressionType === 1) {
    return gunzipChunkZeroAlloc(payload, maxBytes);
  }
  if (compressionType === 3) {
    if (!Number.isFinite(maxBytes) || maxBytes < 0 || payload.byteLength > Math.floor(maxBytes)) {
      throw new DecompressionLimitError(maxBytes);
    }
    return payload;
  }
  throw new RangeError(`Unsupported MCA chunk compression type: ${compressionType}`);
}

// ---------------------------------------------------------------------------
// 2. Fast Packed Uint32 Helpers (Canonical [lo, hi] Layout, Zero BigInt)
// ---------------------------------------------------------------------------

/**
 * Unpacks MC Java 1.16+ non-spanning 64-bit packed data stored in canonical `[lo, hi]` `Uint32Array`
 * layout (`u32[2*i]` = low 32 bits, `u32[2*i+1]` = high 32 bits) into a `Uint16Array`.
 */
export function unpackNonSpanningU32(
  u32: Uint32Array,
  longCount: number,
  count: number,
  bitsPerEntry: number,
  paletteLength: number,
): Uint16Array {
  const entriesPerLong = Math.floor(64 / bitsPerEntry);
  const requiredLongs = Math.ceil(count / entriesPerLong);
  if (longCount !== requiredLongs || u32.length < requiredLongs * 2) {
    throw new RangeError(
      `Invalid packed data length: got ${longCount}, expected ${requiredLongs} (bits=${bitsPerEntry}, count=${count})`,
    );
  }
  const out = new Uint16Array(count);

  // Fast path for the dominant 4-bit block_states case (256 longs * 16 = 4096)
  if (bitsPerEntry === 4 && count === 4096) {
    if (paletteLength === 16) {
      for (let li = 0, idx = 0; li < 256; li++) {
        const base = li << 1;
        const lo = u32[base]!;
        const hi = u32[base + 1]!;
        out[idx] = lo & 0xf;
        out[idx + 1] = (lo >>> 4) & 0xf;
        out[idx + 2] = (lo >>> 8) & 0xf;
        out[idx + 3] = (lo >>> 12) & 0xf;
        out[idx + 4] = (lo >>> 16) & 0xf;
        out[idx + 5] = (lo >>> 20) & 0xf;
        out[idx + 6] = (lo >>> 24) & 0xf;
        out[idx + 7] = (lo >>> 28) & 0xf;
        out[idx + 8] = hi & 0xf;
        out[idx + 9] = (hi >>> 4) & 0xf;
        out[idx + 10] = (hi >>> 8) & 0xf;
        out[idx + 11] = (hi >>> 12) & 0xf;
        out[idx + 12] = (hi >>> 16) & 0xf;
        out[idx + 13] = (hi >>> 20) & 0xf;
        out[idx + 14] = (hi >>> 24) & 0xf;
        out[idx + 15] = (hi >>> 28) & 0xf;
        idx += 16;
      }
      return out;
    }
    for (let li = 0, idx = 0; li < 256; li++) {
      const base = li << 1;
      let w = u32[base]!;
      for (let j = 0; j < 8; j++, idx++) {
        const pIdx = w & 0xf;
        if (pIdx >= paletteLength) {
          throw new RangeError(`Palette index ${pIdx} >= paletteLength ${paletteLength}`);
        }
        out[idx] = pIdx;
        w >>>= 4;
      }
      w = u32[base + 1]!;
      for (let j = 0; j < 8; j++, idx++) {
        const pIdx = w & 0xf;
        if (pIdx >= paletteLength) {
          throw new RangeError(`Palette index ${pIdx} >= paletteLength ${paletteLength}`);
        }
        out[idx] = pIdx;
        w >>>= 4;
      }
    }
    return out;
  }

  // General fast 32-bit Uint32 unpacker for all non-spanning bit widths (1..30)
  const mask = (1 << bitsPerEntry) - 1;
  const loCount = Math.floor(32 / bitsPerEntry);
  const straddleBit = loCount * bitsPerEntry;
  const hasStraddle = straddleBit < 32 && loCount < entriesPerLong;
  const loRem = 32 - straddleBit;
  const hiConsume = bitsPerEntry - loRem;
  const hiCount = entriesPerLong - loCount - (hasStraddle ? 1 : 0);

  let idx = 0;
  for (let li = 0; li < requiredLongs && idx < count; li++) {
    const base = li << 1;
    let lo = u32[base]!;
    let hi = u32[base + 1]!;

    for (let j = 0; j < loCount && idx < count; j++, idx++) {
      const pIdx = lo & mask;
      if (pIdx >= paletteLength) {
        throw new RangeError(`Palette index ${pIdx} >= paletteLength ${paletteLength}`);
      }
      out[idx] = pIdx;
      lo >>>= bitsPerEntry;
    }

    if (hasStraddle && idx < count) {
      const pIdx = (lo | (hi << loRem)) & mask;
      if (pIdx >= paletteLength) {
        throw new RangeError(`Palette index ${pIdx} >= paletteLength ${paletteLength}`);
      }
      out[idx] = pIdx;
      idx++;
      hi >>>= hiConsume;
    }

    for (let j = 0; j < hiCount && idx < count; j++, idx++) {
      const pIdx = hi & mask;
      if (pIdx >= paletteLength) {
        throw new RangeError(`Palette index ${pIdx} >= paletteLength ${paletteLength}`);
      }
      out[idx] = pIdx;
      hi >>>= bitsPerEntry;
    }
  }
  return out;
}

/**
 * O(1) single-entry palette index sample from canonical `[lo, hi]` `Uint32Array` packed longs.
 * Zero BigInt, zero full-section unpack.
 */
export function sampleSinglePackedU32(
  u32: Uint32Array,
  longCount: number,
  bitsPerEntry: number,
  entriesPerLong: number,
  mask: number,
  paletteLen: number,
  localIdx: number,
  loOffset = 0,
  hiOffset = 1,
): number {
  const longIdx = Math.floor(localIdx / entriesPerLong);
  if (longIdx < 0 || longIdx >= longCount) {
    throw new RangeError(
      `Packed long index ${longIdx} out of range [0, ${longCount}) for localIdx=${localIdx}`,
    );
  }
  const bitPos = (localIdx - longIdx * entriesPerLong) * bitsPerEntry;
  const base = longIdx << 1;
  let pIdx: number;
  if (bitPos + bitsPerEntry <= 32) {
    pIdx = (u32[base + loOffset]! >>> bitPos) & mask;
  } else if (bitPos >= 32) {
    pIdx = (u32[base + hiOffset]! >>> (bitPos - 32)) & mask;
  } else {
    const lo = u32[base + loOffset]!;
    const hi = u32[base + hiOffset]!;
    pIdx = ((lo >>> bitPos) | (hi << (32 - bitPos))) & mask;
  }
  if (pIdx >= paletteLen) {
    throw new RangeError(`Palette index ${pIdx} >= paletteLength ${paletteLen}`);
  }
  return pIdx;
}

// ---------------------------------------------------------------------------
// 3. Zero-Alloc Skip-Reading Binary NBT Chunk Parser (Module-Level Hot Cursor)
// ---------------------------------------------------------------------------

export interface FastParsedPaletteEntry {
  readonly name: string;
  readonly properties?: Readonly<Record<string, string>>;
}

export interface FastParsedChunkSection {
  readonly sy: number;
  readonly isLegacyPre118: boolean;
  readonly blockPalette: readonly FastParsedPaletteEntry[] | null;
  /**
   * Big-endian NBT `TAG_Long_Array` unpacked straight into owned little-endian `[lo, hi]`
   * `Uint32Array` (`u32[2*i]` = low 32 bits, `u32[2*i+1]` = high 32 bits) with ZERO BigInt.
   */
  readonly blockDataU32: Uint32Array | null;
  readonly blockDataLongCount: number;
  readonly biomePalette: readonly string[] | null;
  readonly biomeDataU32: Uint32Array | null;
  readonly biomeDataLongCount: number;
  /** Owned 2048-byte copy when valid, or null when omitted/corrupt. */
  readonly blockLight: Uint8Array | null;
  /** Owned 2048-byte copy when valid, or null when omitted/corrupt. */
  readonly skyLight: Uint8Array | null;
  /** True if BlockLight or SkyLight existed with invalid type or byte length (!== 2048). */
  readonly hasCorruptLightArray: boolean;
  /** True if modern `block_states` (or legacy palette entry) violated strict structural invariants. */
  readonly hasCorruptBlockStates: boolean;
  readonly corruptBlockStatesReason?: string;
}

export interface FastParsedChunkNbt {
  readonly dataVersion: number;
  readonly hasXPos: boolean;
  readonly xPos: number | undefined;
  readonly xPosIsStrictInt: boolean;
  readonly hasZPos: boolean;
  readonly zPos: number | undefined;
  readonly zPosIsStrictInt: boolean;
  readonly status: string;
  readonly isLightOn: boolean;
  readonly hasBlendingData: boolean;
  readonly hasBelowZeroRetrogen: boolean;
  readonly hasNonEmptyUpgradeData: boolean;
  readonly hasLegacyLevelContainer: boolean;
  readonly hasCorruptSections: boolean;
  readonly corruptSectionsReason: string | null;
  readonly sections: readonly FastParsedChunkSection[];
}

interface ParsedSectionsListResult {
  readonly sections: FastParsedChunkSection[];
  readonly error: string | null;
}

// Synchronous single-threaded parser cursor (zero closure allocation per chunk!)
let curBuf: Uint8Array = EMPTY_U8;
let curPos = 0;
let curEnd = 0;

// Reusable scalar output registers (zero small-object allocs per scalar read)
let scalarIsNumeric = false;
let scalarIsStrictInt = false;
let scalarValue = 0;

function ensureBytes(n: number): void {
  if (n < 0 || curPos + n > curEnd) {
    throw new RangeError(
      `Unexpected EOF in NBT stream at offset ${curPos} (needed ${n}B, len=${curEnd})`,
    );
  }
}

function readU8(): number {
  if (curPos >= curEnd) {
    throw new RangeError(`Unexpected EOF in NBT stream at offset ${curPos}`);
  }
  return curBuf[curPos++]!;
}

function readU16BE(): number {
  if (curPos + 2 > curEnd) {
    throw new RangeError(`Unexpected EOF in NBT stream at offset ${curPos} (needed 2B, len=${curEnd})`);
  }
  const v = (curBuf[curPos]! << 8) | curBuf[curPos + 1]!;
  curPos += 2;
  return v;
}

function readI32BE(): number {
  if (curPos + 4 > curEnd) {
    throw new RangeError(`Unexpected EOF in NBT stream at offset ${curPos} (needed 4B, len=${curEnd})`);
  }
  const v =
    (curBuf[curPos]! << 24) |
    (curBuf[curPos + 1]! << 16) |
    (curBuf[curPos + 2]! << 8) |
    curBuf[curPos + 3]!;
  curPos += 4;
  return v;
}

function readI64AsNumberBE(): number {
  if (curPos + 8 > curEnd) {
    throw new RangeError(`Unexpected EOF in NBT stream at offset ${curPos} (needed 8B, len=${curEnd})`);
  }
  const hi =
    (curBuf[curPos]! << 24) |
    (curBuf[curPos + 1]! << 16) |
    (curBuf[curPos + 2]! << 8) |
    curBuf[curPos + 3]!;
  const lo =
    ((curBuf[curPos + 4]! << 24) |
      (curBuf[curPos + 5]! << 16) |
      (curBuf[curPos + 6]! << 8) |
      curBuf[curPos + 7]!) >>>
    0;
  curPos += 8;
  if (hi >= -0x200000 && hi < 0x200000) {
    return hi * 4294967296 + lo;
  }
  return Number((BigInt(hi) << 32n) | BigInt(lo));
}

function readF32BE(): number {
  ensureBytes(4);
  scalarScratchU8[0] = curBuf[curPos]!;
  scalarScratchU8[1] = curBuf[curPos + 1]!;
  scalarScratchU8[2] = curBuf[curPos + 2]!;
  scalarScratchU8[3] = curBuf[curPos + 3]!;
  curPos += 4;
  return scalarScratchDv.getFloat32(0, false);
}

function readF64BE(): number {
  ensureBytes(8);
  scalarScratchU8[0] = curBuf[curPos]!;
  scalarScratchU8[1] = curBuf[curPos + 1]!;
  scalarScratchU8[2] = curBuf[curPos + 2]!;
  scalarScratchU8[3] = curBuf[curPos + 3]!;
  scalarScratchU8[4] = curBuf[curPos + 4]!;
  scalarScratchU8[5] = curBuf[curPos + 5]!;
  scalarScratchU8[6] = curBuf[curPos + 6]!;
  scalarScratchU8[7] = curBuf[curPos + 7]!;
  curPos += 8;
  return scalarScratchDv.getFloat64(0, false);
}

function eqAscii(buf: Uint8Array, off: number, len: number, target: string): boolean {
  if (len !== target.length) return false;
  for (let i = 0; i < len; i++) {
    if (buf[off + i] !== target.charCodeAt(i)) return false;
  }
  return true;
}

function decodeUtf8Slice(buf: Uint8Array, start: number, len: number): string {
  if (len === 0) return "";
  if (len <= 64) {
    let allAscii = true;
    for (let i = 0; i < len; i++) {
      if ((buf[start + i]! & 0x80) !== 0) {
        allAscii = false;
        break;
      }
    }
    if (allAscii) {
      let out = "";
      let i = start;
      const stop = start + len;
      while (i + 8 <= stop) {
        out += String.fromCharCode(
          buf[i]!,
          buf[i + 1]!,
          buf[i + 2]!,
          buf[i + 3]!,
          buf[i + 4]!,
          buf[i + 5]!,
          buf[i + 6]!,
          buf[i + 7]!,
        );
        i += 8;
      }
      while (i < stop) {
        out += String.fromCharCode(buf[i]!);
        i++;
      }
      return out;
    }
  }
  return utf8Decoder.decode(buf.subarray(start, start + len));
}

function readNbtString(): string {
  const len = readU16BE();
  ensureBytes(len);
  const s = decodeUtf8Slice(curBuf, curPos, len);
  curPos += len;
  return s;
}

function unpackBeLongArrayToU32(
  buf: Uint8Array,
  byteOffset: number,
  longCount: number,
): Uint32Array {
  const out = new Uint32Array(longCount * 2);
  let p = byteOffset;
  for (let i = 0; i < longCount; i++) {
    const hi = ((buf[p]! << 24) | (buf[p + 1]! << 16) | (buf[p + 2]! << 8) | buf[p + 3]!) >>> 0;
    const lo = ((buf[p + 4]! << 24) | (buf[p + 5]! << 16) | (buf[p + 6]! << 8) | buf[p + 7]!) >>> 0;
    const dst = i << 1;
    out[dst] = lo;
    out[dst + 1] = hi;
    p += 8;
  }
  return out;
}

function skipTagPayload(tagType: number, depth: number): void {
  const buf = curBuf;
  const end = curEnd;
  switch (tagType) {
    case TAG_BYTE:
      if (curPos + 1 > end) throw new RangeError(`Unexpected EOF in NBT stream at offset ${curPos}`);
      curPos += 1;
      return;
    case TAG_SHORT:
      if (curPos + 2 > end) throw new RangeError(`Unexpected EOF in NBT stream at offset ${curPos}`);
      curPos += 2;
      return;
    case TAG_INT:
    case TAG_FLOAT:
      if (curPos + 4 > end) throw new RangeError(`Unexpected EOF in NBT stream at offset ${curPos}`);
      curPos += 4;
      return;
    case TAG_LONG:
    case TAG_DOUBLE:
      if (curPos + 8 > end) throw new RangeError(`Unexpected EOF in NBT stream at offset ${curPos}`);
      curPos += 8;
      return;
    case TAG_BYTE_ARRAY: {
      const len = readI32BE();
      if (len < 0) throw new RangeError(`Negative TAG_Byte_Array length: ${len}`);
      if (curPos + len > end) throw new RangeError(`Unexpected EOF in NBT stream at offset ${curPos}`);
      curPos += len;
      return;
    }
    case TAG_STRING: {
      const len = readU16BE();
      if (curPos + len > end) throw new RangeError(`Unexpected EOF in NBT stream at offset ${curPos}`);
      curPos += len;
      return;
    }
    case TAG_LIST: {
      if (depth >= MAX_NBT_DEPTH) throw new RangeError("NBT nesting depth exceeded");
      const elemType = readU8();
      const len = readI32BE();
      if (len < 0) throw new RangeError(`Negative TAG_List length: ${len}`);
      if (len === 0) {
        if (elemType > TAG_LONG_ARRAY) {
          throw new RangeError(`Invalid NBT list elemType: ${elemType}`);
        }
        return;
      }
      switch (elemType) {
        case TAG_BYTE:
          ensureBytes(len);
          curPos += len;
          return;
        case TAG_SHORT:
          ensureBytes(len * 2);
          curPos += len * 2;
          return;
        case TAG_INT:
        case TAG_FLOAT:
          ensureBytes(len * 4);
          curPos += len * 4;
          return;
        case TAG_LONG:
        case TAG_DOUBLE:
          ensureBytes(len * 8);
          curPos += len * 8;
          return;
        case TAG_END:
          throw new RangeError(`Invalid non-empty TAG_List of TAG_End (len=${len})`);
        case TAG_BYTE_ARRAY:
        case TAG_STRING:
        case TAG_LIST:
        case TAG_COMPOUND:
        case TAG_INT_ARRAY:
        case TAG_LONG_ARRAY: {
          const nextDepth = depth + 1;
          for (let i = 0; i < len; i++) {
            skipTagPayload(elemType, nextDepth);
          }
          return;
        }
        default:
          throw new RangeError(`Invalid NBT list elemType: ${elemType}`);
      }
    }
    case TAG_COMPOUND: {
      if (depth >= MAX_NBT_DEPTH) throw new RangeError("NBT nesting depth exceeded");
      const nextDepth = depth + 1;
      while (true) {
        if (curPos >= end) throw new RangeError(`Unexpected EOF in NBT stream at offset ${curPos}`);
        const childType = buf[curPos++]!;
        if (childType === TAG_END) return;
        if (curPos + 2 > end) throw new RangeError(`Unexpected EOF in NBT stream at offset ${curPos}`);
        const nameLen = (buf[curPos]! << 8) | buf[curPos + 1]!;
        curPos += 2;
        if (curPos + nameLen > end) throw new RangeError(`Unexpected EOF in NBT stream at offset ${curPos}`);
        curPos += nameLen;
        skipTagPayload(childType, nextDepth);
      }
    }
    case TAG_INT_ARRAY: {
      const len = readI32BE();
      if (len < 0) throw new RangeError(`Negative TAG_Int_Array length: ${len}`);
      ensureBytes(len * 4);
      curPos += len * 4;
      return;
    }
    case TAG_LONG_ARRAY: {
      const len = readI32BE();
      if (len < 0) throw new RangeError(`Negative TAG_Long_Array length: ${len}`);
      ensureBytes(len * 8);
      curPos += len * 8;
      return;
    }
    default:
      throw new RangeError(`Invalid NBT tag type: ${tagType}`);
  }
}

/**
 * Reads a numeric scalar into module-level `scalarIsNumeric`, `scalarIsStrictInt`, `scalarValue`
 * with 1:1 parity against `nbtify` + `isStrictNbtInt` / `toNum`:
 * - `TAG_Byte`, `TAG_Short`, `TAG_Int`, `TAG_Long` -> `isStrictInt = true`
 * - `TAG_Float` -> `isStrictInt = false` (nbtify wraps Float32)
 * - `TAG_Double` -> `isStrictInt = Number.isSafeInteger(val)` (nbtify decodes JS number)
 */
function readNumericScalarIntoRegs(tagType: number, depth: number): void {
  switch (tagType) {
    case TAG_BYTE: {
      const b = readU8();
      scalarIsNumeric = true;
      scalarIsStrictInt = true;
      scalarValue = (b << 24) >> 24;
      return;
    }
    case TAG_SHORT: {
      const v = readU16BE();
      scalarIsNumeric = true;
      scalarIsStrictInt = true;
      scalarValue = (v << 16) >> 16;
      return;
    }
    case TAG_INT:
      scalarIsNumeric = true;
      scalarIsStrictInt = true;
      scalarValue = readI32BE();
      return;
    case TAG_LONG:
      scalarIsNumeric = true;
      scalarIsStrictInt = true;
      scalarValue = readI64AsNumberBE();
      return;
    case TAG_FLOAT:
      scalarIsNumeric = true;
      scalarIsStrictInt = false;
      scalarValue = readF32BE();
      return;
    case TAG_DOUBLE: {
      const v = readF64BE();
      scalarIsNumeric = true;
      scalarIsStrictInt = Number.isSafeInteger(v);
      scalarValue = v;
      return;
    }
    default:
      skipTagPayload(tagType, depth);
      scalarIsNumeric = false;
      scalarIsStrictInt = false;
      scalarValue = Number.NaN;
      return;
  }
}

function readNonEmptyCompoundFlag(tagType: number, depth: number): boolean {
  if (tagType !== TAG_COMPOUND) {
    skipTagPayload(tagType, depth);
    return false;
  }
  if (depth >= MAX_NBT_DEPTH) throw new RangeError("NBT nesting depth exceeded");
  const firstTag = readU8();
  if (firstTag === TAG_END) return false;
  const firstNameLen = readU16BE();
  ensureBytes(firstNameLen);
  curPos += firstNameLen;
  skipTagPayload(firstTag, depth + 1);
  while (true) {
    const childType = readU8();
    if (childType === TAG_END) break;
    const nameLen = readU16BE();
    ensureBytes(nameLen);
    curPos += nameLen;
    skipTagPayload(childType, depth + 1);
  }
  return true;
}

function parsePaletteEntryCompound(
  depth: number,
): { readonly entry: FastParsedPaletteEntry | null; readonly error: string | null } {
  if (depth >= MAX_NBT_DEPTH) throw new RangeError("NBT nesting depth exceeded");
  const buf = curBuf;
  let name: string | null = null;
  let properties: Record<string, string> | undefined;
  let entryError: string | null = null;

  while (true) {
    const tagType = readU8();
    if (tagType === TAG_END) break;
    const nameLen = readU16BE();
    ensureBytes(nameLen);
    const nameOff = curPos;
    curPos += nameLen;

    if (nameLen === 4 && eqAscii(buf, nameOff, 4, "Name")) {
      if (tagType === TAG_STRING) {
        const s = readNbtString();
        if (s.length === 0) {
          entryError ??= "Corrupt section palette entry: empty Name";
        } else {
          name = s;
        }
      } else {
        skipTagPayload(tagType, depth + 1);
        entryError ??= "Corrupt section palette entry: non-string Name";
      }
    } else if (nameLen === 10 && eqAscii(buf, nameOff, 10, "Properties")) {
      if (tagType === TAG_COMPOUND) {
        const props: Record<string, string> = {};
        while (true) {
          const pTagType = readU8();
          if (pTagType === TAG_END) break;
          const pKey = readNbtString();
          if (pTagType === TAG_STRING) {
            props[pKey] = readNbtString();
          } else {
            readNumericScalarIntoRegs(pTagType, depth + 2);
            props[pKey] = scalarIsNumeric ? String(scalarValue) : "[object Object]";
          }
        }
        properties = props;
      } else {
        skipTagPayload(tagType, depth + 1);
        entryError ??= "Corrupt section palette entry: Properties is not a compound";
      }
    } else {
      skipTagPayload(tagType, depth + 1);
    }
  }

  if (entryError !== null) {
    return { entry: null, error: entryError };
  }
  if (name === null || name.length === 0) {
    return { entry: null, error: "Corrupt section palette entry: missing Name" };
  }
  return {
    entry: properties !== undefined ? { name, properties } : { name },
    error: null,
  };
}

function parsePaletteList(
  tagType: number,
  depth: number,
): { readonly palette: FastParsedPaletteEntry[] | null; readonly error: string | null } {
  if (tagType !== TAG_LIST) {
    skipTagPayload(tagType, depth);
    return { palette: null, error: "Corrupt section palette: not a TAG_List" };
  }
  if (depth >= MAX_NBT_DEPTH) throw new RangeError("NBT nesting depth exceeded");
  const elemType = readU8();
  const len = readI32BE();
  if (len < 0) throw new RangeError(`Negative TAG_List length: ${len}`);
  if (len === 0) {
    if (elemType > TAG_LONG_ARRAY) {
      throw new RangeError(`Invalid NBT list elemType: ${elemType}`);
    }
    return { palette: null, error: "Corrupt section palette: empty palette list" };
  }
  if (elemType !== TAG_COMPOUND) {
    if (elemType === TAG_END) {
      throw new RangeError(`Invalid non-empty TAG_List of TAG_End (len=${len})`);
    }
    for (let i = 0; i < len; i++) {
      skipTagPayload(elemType, depth + 1);
    }
    return { palette: null, error: "Corrupt section palette: entries are not compounds" };
  }

  const palette = new Array<FastParsedPaletteEntry>(len);
  let firstError: string | null = null;
  for (let i = 0; i < len; i++) {
    const res = parsePaletteEntryCompound(depth + 1);
    if (res.error !== null) {
      firstError ??= res.error;
    } else {
      palette[i] = res.entry!;
    }
  }
  if (firstError !== null) {
    return { palette: null, error: firstError };
  }
  return { palette, error: null };
}

function parseModernBlockStates(
  tagType: number,
  depth: number,
): {
  readonly palette: FastParsedPaletteEntry[] | null;
  readonly dataU32: Uint32Array | null;
  readonly dataLongCount: number;
  readonly corruptReason: string | null;
} {
  if (tagType !== TAG_COMPOUND) {
    skipTagPayload(tagType, depth);
    return {
      palette: null,
      dataU32: null,
      dataLongCount: 0,
      corruptReason: "Corrupt block_states: not a compound",
    };
  }
  if (depth >= MAX_NBT_DEPTH) throw new RangeError("NBT nesting depth exceeded");

  const buf = curBuf;
  let palette: FastParsedPaletteEntry[] | null = null;
  let paletteError: string | null = null;
  let hasPaletteTag = false;

  let hasDataTag = false;
  let dataIsLongArray = false;
  let dataByteOffset = 0;
  let dataLongCount = 0;

  while (true) {
    const childType = readU8();
    if (childType === TAG_END) break;
    const nameLen = readU16BE();
    ensureBytes(nameLen);
    const nameOff = curPos;
    curPos += nameLen;

    if (nameLen === 7 && eqAscii(buf, nameOff, 7, "palette")) {
      hasPaletteTag = true;
      const palRes = parsePaletteList(childType, depth + 1);
      palette = palRes.palette;
      paletteError = palRes.error;
    } else if (nameLen === 4 && eqAscii(buf, nameOff, 4, "data")) {
      hasDataTag = true;
      if (childType === TAG_LONG_ARRAY) {
        const len = readI32BE();
        if (len < 0) throw new RangeError(`Negative TAG_Long_Array length: ${len}`);
        ensureBytes(len * 8);
        dataIsLongArray = true;
        dataByteOffset = curPos;
        dataLongCount = len;
        curPos += len * 8;
      } else {
        dataIsLongArray = false;
        skipTagPayload(childType, depth + 1);
      }
    } else {
      skipTagPayload(childType, depth + 1);
    }
  }

  if (!hasPaletteTag) {
    return {
      palette: null,
      dataU32: null,
      dataLongCount: 0,
      corruptReason: "Corrupt block_states: missing palette",
    };
  }
  if (paletteError !== null || !palette || palette.length === 0) {
    return {
      palette: null,
      dataU32: null,
      dataLongCount: 0,
      corruptReason: paletteError ?? "Corrupt block_states: empty palette",
    };
  }

  if (palette.length === 1) {
    if (hasDataTag) {
      return {
        palette: null,
        dataU32: null,
        dataLongCount: 0,
        corruptReason: "Corrupt block_states: single-entry palette must omit data",
      };
    }
    return { palette, dataU32: null, dataLongCount: 0, corruptReason: null };
  }

  if (!hasDataTag || !dataIsLongArray) {
    return {
      palette: null,
      dataU32: null,
      dataLongCount: 0,
      corruptReason: "Corrupt block_states: missing or non-LongArray data",
    };
  }
  const bitsPerEntry = Math.max(4, Math.ceil(Math.log2(palette.length)));
  const entriesPerLong = Math.floor(64 / bitsPerEntry);
  const requiredLongs = Math.ceil(4096 / entriesPerLong);
  if (dataLongCount !== requiredLongs) {
    return {
      palette: null,
      dataU32: null,
      dataLongCount: 0,
      corruptReason: `Corrupt block_states.data length: got ${dataLongCount}, expected ${requiredLongs}`,
    };
  }
  const dataU32 = unpackBeLongArrayToU32(buf, dataByteOffset, dataLongCount);
  return { palette, dataU32, dataLongCount, corruptReason: null };
}

function parseBiomesCompound(
  tagType: number,
  depth: number,
): {
  readonly biomePalette: string[] | null;
  readonly biomeDataU32: Uint32Array | null;
  readonly biomeDataLongCount: number;
} {
  if (tagType !== TAG_COMPOUND) {
    skipTagPayload(tagType, depth);
    return { biomePalette: null, biomeDataU32: null, biomeDataLongCount: 0 };
  }
  if (depth >= MAX_NBT_DEPTH) throw new RangeError("NBT nesting depth exceeded");

  const buf = curBuf;
  let palette: string[] | null = null;
  let dataIsLongArray = false;
  let dataByteOffset = 0;
  let dataLongCount = 0;

  while (true) {
    const childType = readU8();
    if (childType === TAG_END) break;
    const nameLen = readU16BE();
    ensureBytes(nameLen);
    const nameOff = curPos;
    curPos += nameLen;

    if (nameLen === 7 && eqAscii(buf, nameOff, 7, "palette")) {
      if (childType === TAG_LIST) {
        const elemType = readU8();
        const len = readI32BE();
        if (len < 0) throw new RangeError(`Negative TAG_List length: ${len}`);
        if (len === 0) {
          if (elemType > TAG_LONG_ARRAY) {
            throw new RangeError(`Invalid NBT list elemType: ${elemType}`);
          }
        } else if (elemType === TAG_STRING) {
          const pal = new Array<string>(len);
          for (let i = 0; i < len; i++) {
            const s = readNbtString();
            pal[i] = s.length > 0 ? s : "minecraft:plains";
          }
          palette = pal;
        } else {
          if (elemType === TAG_END) {
            throw new RangeError(`Invalid non-empty TAG_List of TAG_End (len=${len})`);
          }
          for (let i = 0; i < len; i++) {
            skipTagPayload(elemType, depth + 2);
          }
        }
      } else {
        skipTagPayload(childType, depth + 1);
      }
    } else if (nameLen === 4 && eqAscii(buf, nameOff, 4, "data")) {
      if (childType === TAG_LONG_ARRAY) {
        const len = readI32BE();
        if (len < 0) throw new RangeError(`Negative TAG_Long_Array length: ${len}`);
        ensureBytes(len * 8);
        dataIsLongArray = true;
        dataByteOffset = curPos;
        dataLongCount = len;
        curPos += len * 8;
      } else {
        skipTagPayload(childType, depth + 1);
      }
    } else {
      skipTagPayload(childType, depth + 1);
    }
  }

  if (!palette || palette.length === 0) {
    return { biomePalette: null, biomeDataU32: null, biomeDataLongCount: 0 };
  }
  if (palette.length === 1 || !dataIsLongArray) {
    return { biomePalette: palette, biomeDataU32: null, biomeDataLongCount: 0 };
  }
  const bitsPerEntry = Math.max(1, Math.ceil(Math.log2(palette.length)));
  const entriesPerLong = Math.floor(64 / bitsPerEntry);
  const requiredLongs = Math.ceil(64 / entriesPerLong);
  if (dataLongCount !== requiredLongs) {
    return { biomePalette: palette, biomeDataU32: null, biomeDataLongCount: 0 };
  }
  const biomeDataU32 = unpackBeLongArrayToU32(buf, dataByteOffset, dataLongCount);
  return { biomePalette: palette, biomeDataU32, biomeDataLongCount: dataLongCount };
}

function parseLightArray(
  tagType: number,
  depth: number,
): { readonly arr: Uint8Array | null; readonly corrupt: boolean } {
  if (tagType !== TAG_BYTE_ARRAY) {
    skipTagPayload(tagType, depth);
    return { arr: null, corrupt: true };
  }
  const len = readI32BE();
  if (len < 0) throw new RangeError(`Negative TAG_Byte_Array length: ${len}`);
  ensureBytes(len);
  if (len !== LIGHT_ARRAY_BYTES) {
    curPos += len;
    return { arr: null, corrupt: true };
  }
  const owned = curBuf.slice(curPos, curPos + LIGHT_ARRAY_BYTES);
  curPos += LIGHT_ARRAY_BYTES;
  return { arr: owned, corrupt: false };
}

function parseSectionCompound(
  sectionIdx: number,
  depth: number,
): { readonly section: FastParsedChunkSection | null; readonly error: string | null } {
  if (depth >= MAX_NBT_DEPTH) throw new RangeError("NBT nesting depth exceeded");

  const buf = curBuf;
  let hasY = false;
  let sy = 0;
  let yIsStrictInt = false;

  let hasModernBlockStates = false;
  let modernPalette: FastParsedPaletteEntry[] | null = null;
  let modernDataU32: Uint32Array | null = null;
  let modernDataLongCount = 0;
  let modernCorruptReason: string | null = null;

  let hasLegacyPalette = false;
  let legacyPalette: FastParsedPaletteEntry[] | null = null;
  let legacyPaletteError: string | null = null;
  let hasLegacyBlockStates = false;
  let legacyDataIsLongArray = false;
  let legacyDataByteOffset = 0;
  let legacyDataLongCount = 0;
  let hasLegacyBlocks = false;

  let biomePalette: string[] | null = null;
  let biomeDataU32: Uint32Array | null = null;
  let biomeDataLongCount = 0;

  let blockLight: Uint8Array | null = null;
  let skyLight: Uint8Array | null = null;
  let hasCorruptLightArray = false;

  while (true) {
    const tagType = readU8();
    if (tagType === TAG_END) break;
    const nameLen = readU16BE();
    ensureBytes(nameLen);
    const nameOff = curPos;
    curPos += nameLen;

    switch (nameLen) {
      case 1:
        if (buf[nameOff] === 0x59 /* 'Y' */) {
          hasY = true;
          readNumericScalarIntoRegs(tagType, depth + 1);
          yIsStrictInt = scalarIsStrictInt;
          sy = scalarValue;
        } else {
          skipTagPayload(tagType, depth + 1);
        }
        break;
      case 6:
        if (eqAscii(buf, nameOff, 6, "biomes")) {
          const bRes = parseBiomesCompound(tagType, depth + 1);
          biomePalette = bRes.biomePalette;
          biomeDataU32 = bRes.biomeDataU32;
          biomeDataLongCount = bRes.biomeDataLongCount;
        } else if (eqAscii(buf, nameOff, 6, "Blocks")) {
          hasLegacyBlocks = true;
          skipTagPayload(tagType, depth + 1);
        } else {
          skipTagPayload(tagType, depth + 1);
        }
        break;
      case 7:
        if (eqAscii(buf, nameOff, 7, "Palette")) {
          hasLegacyPalette = true;
          const palRes = parsePaletteList(tagType, depth + 1);
          legacyPalette = palRes.palette;
          legacyPaletteError = palRes.error;
        } else {
          skipTagPayload(tagType, depth + 1);
        }
        break;
      case 8:
        if (eqAscii(buf, nameOff, 8, "SkyLight")) {
          const lRes = parseLightArray(tagType, depth + 1);
          skyLight = lRes.arr;
          if (lRes.corrupt) hasCorruptLightArray = true;
        } else {
          skipTagPayload(tagType, depth + 1);
        }
        break;
      case 10:
        if (eqAscii(buf, nameOff, 10, "BlockLight")) {
          const lRes = parseLightArray(tagType, depth + 1);
          blockLight = lRes.arr;
          if (lRes.corrupt) hasCorruptLightArray = true;
        } else {
          skipTagPayload(tagType, depth + 1);
        }
        break;
      case 11:
        if (eqAscii(buf, nameOff, 11, "BlockStates")) {
          hasLegacyBlockStates = true;
          if (tagType === TAG_LONG_ARRAY) {
            const len = readI32BE();
            if (len < 0) throw new RangeError(`Negative TAG_Long_Array length: ${len}`);
            ensureBytes(len * 8);
            legacyDataIsLongArray = true;
            legacyDataByteOffset = curPos;
            legacyDataLongCount = len;
            curPos += len * 8;
          } else {
            skipTagPayload(tagType, depth + 1);
          }
        } else {
          skipTagPayload(tagType, depth + 1);
        }
        break;
      case 12:
        if (eqAscii(buf, nameOff, 12, "block_states")) {
          hasModernBlockStates = true;
          const bsRes = parseModernBlockStates(tagType, depth + 1);
          modernPalette = bsRes.palette;
          modernDataU32 = bsRes.dataU32;
          modernDataLongCount = bsRes.dataLongCount;
          modernCorruptReason = bsRes.corruptReason;
        } else {
          skipTagPayload(tagType, depth + 1);
        }
        break;
      default:
        skipTagPayload(tagType, depth + 1);
        break;
    }
  }

  if (!hasY || !yIsStrictInt) {
    return {
      section: null,
      error: `Corrupt MCA chunk: section[${sectionIdx}] has missing or non-integer Y`,
    };
  }

  const isLegacyPre118 =
    !hasModernBlockStates && (hasLegacyPalette || hasLegacyBlockStates || hasLegacyBlocks);

  let blockPalette: FastParsedPaletteEntry[] | null = null;
  let blockDataU32: Uint32Array | null = null;
  let blockDataLongCount = 0;
  let hasCorruptBlockStates = false;
  let corruptBlockStatesReason: string | undefined;

  if (hasModernBlockStates) {
    if (modernCorruptReason !== null) {
      hasCorruptBlockStates = true;
      corruptBlockStatesReason = modernCorruptReason;
    } else {
      blockPalette = modernPalette;
      blockDataU32 = modernDataU32;
      blockDataLongCount = modernDataLongCount;
    }
  } else if (hasLegacyPalette) {
    if (legacyPalette && legacyPalette.length > 0) {
      blockPalette = legacyPalette;
      if (legacyPalette.length > 1 && legacyDataIsLongArray) {
        const bitsPerEntry = Math.max(4, Math.ceil(Math.log2(legacyPalette.length)));
        const entriesPerLong = Math.floor(64 / bitsPerEntry);
        const nonSpanningLongs = Math.ceil(4096 / entriesPerLong);
        if (legacyDataLongCount === nonSpanningLongs) {
          blockDataU32 = unpackBeLongArrayToU32(buf, legacyDataByteOffset, legacyDataLongCount);
          blockDataLongCount = legacyDataLongCount;
        }
      }
    } else if (
      legacyPaletteError !== null &&
      legacyPaletteError !== "Corrupt section palette: empty palette list"
    ) {
      hasCorruptBlockStates = true;
      corruptBlockStatesReason = legacyPaletteError;
    }
  }

  return {
    section: {
      sy,
      isLegacyPre118,
      blockPalette,
      blockDataU32,
      blockDataLongCount,
      biomePalette,
      biomeDataU32,
      biomeDataLongCount,
      blockLight,
      skyLight,
      hasCorruptLightArray,
      hasCorruptBlockStates,
      ...(corruptBlockStatesReason !== undefined ? { corruptBlockStatesReason } : {}),
    },
    error: null,
  };
}

function parseSectionsList(tagType: number, depth: number): ParsedSectionsListResult {
  if (tagType !== TAG_LIST) {
    skipTagPayload(tagType, depth);
    return {
      sections: [],
      error: "Corrupt MCA chunk: sections field is not an array",
    };
  }
  if (depth >= MAX_NBT_DEPTH) throw new RangeError("NBT nesting depth exceeded");
  const elemType = readU8();
  const len = readI32BE();
  if (len < 0) throw new RangeError(`Negative TAG_List length: ${len}`);
  if (len === 0) {
    if (elemType > TAG_LONG_ARRAY) {
      throw new RangeError(`Invalid NBT list elemType: ${elemType}`);
    }
    return { sections: [], error: null };
  }
  if (elemType !== TAG_COMPOUND) {
    if (elemType === TAG_END) {
      throw new RangeError(`Invalid non-empty TAG_List of TAG_End (len=${len})`);
    }
    for (let i = 0; i < len; i++) {
      skipTagPayload(elemType, depth + 1);
    }
    return {
      sections: [],
      error: "Corrupt MCA chunk: section[0] is not a compound object",
    };
  }

  const sections: FastParsedChunkSection[] = [];
  // Zero-alloc duplicate-Y tracking via 64-bit bitmask for standard [-32..31], Set fallback outside
  let seenNegMask = 0;
  let seenPosMask = 0;
  let seenExtraYs: Set<number> | null = null;
  let firstError: string | null = null;

  for (let i = 0; i < len; i++) {
    const res = parseSectionCompound(i, depth + 1);
    if (res.error !== null) {
      firstError ??= res.error;
    } else if (res.section !== null) {
      const sy = res.section.sy;
      let isDup = false;
      if (sy >= 0 && sy < 32) {
        const bit = 1 << sy;
        if ((seenPosMask & bit) !== 0) isDup = true;
        else seenPosMask |= bit;
      } else if (sy >= -32 && sy < 0) {
        const bit = 1 << (sy + 32);
        if ((seenNegMask & bit) !== 0) isDup = true;
        else seenNegMask |= bit;
      } else {
        seenExtraYs ??= new Set<number>();
        if (seenExtraYs.has(sy)) isDup = true;
        else seenExtraYs.add(sy);
      }
      if (isDup) {
        firstError ??= `Corrupt MCA chunk: duplicate section Y=${sy}`;
      } else {
        sections.push(res.section);
      }
    }
  }

  return { sections, error: firstError };
}

/**
 * Synchronous, zero-alloc skip-reading Java Edition binary NBT chunk parser.
 * Parses ONLY chunk eligibility metadata and `sections` (`block_states`, `biomes`, `BlockLight`, `SkyLight`,
 * plus legacy pre-1.18 `Level.Sections` / `Palette` / `BlockStates` / `Blocks`).
 * Skips all heavy irrelevant tags (`structures`, `block_entities`, `entities`, `Heightmaps`, `PostProcessing`,
 * `block_ticks`, `fluid_ticks`, `CarvingMasks`, `Lights`, `Biomes`, `InhabitedTime`, `LastUpdate`, etc.)
 * purely by advancing byte offset with ZERO JS object or string allocations.
 *
 * All retained `Uint32Array` and `Uint8Array` slices are owned copies detached from `rawBytes`,
 * making it completely safe to reuse `rawBytes` (e.g. `workerScratch`) immediately after this call returns.
 */
export function parseFastChunkNbt(rawBytes: Uint8Array): FastParsedChunkNbt {
  curBuf = rawBytes;
  curPos = 0;
  curEnd = rawBytes.byteLength;

  try {
    if (curEnd < 3) {
      throw new RangeError(`Truncated NBT stream (${curEnd}B)`);
    }
    const rootType = readU8();
    if (rootType !== TAG_COMPOUND) {
      throw new RangeError(`Invalid NBT root tag type ${rootType}: expected TAG_Compound (10)`);
    }
    const rootNameLen = readU16BE();
    ensureBytes(rootNameLen);
    curPos += rootNameLen;

    const buf = curBuf;

    // Root-level fields (tracked separately from `Level` because compound key order is arbitrary!)
    let dataVersion = 0;
    let hasRootXPos = false;
    let rootXPos: number | undefined;
    let rootXPosStrictInt = false;
    let hasRootZPos = false;
    let rootZPos: number | undefined;
    let rootZPosStrictInt = false;
    let rootStatus: string | null = null;
    let hasRootIsLightOn = false;
    let rootIsLightOn = false;
    let rootHasBlendingData = false;
    let rootHasBelowZeroRetrogen = false;
    let rootHasNonEmptyUpgradeData = false;
    let hasRootSections = false;
    let rootSectionsRes: ParsedSectionsListResult | null = null;
    let hasRootUpperSections = false;
    let rootUpperSectionsRes: ParsedSectionsListResult | null = null;
    let hasLevelTag = false;
    let hasLevelCompound = false;

    // Legacy `Level` compound fields
    let hasLevelXPos = false;
    let levelXPos: number | undefined;
    let levelXPosStrictInt = false;
    let hasLevelZPos = false;
    let levelZPos: number | undefined;
    let levelZPosStrictInt = false;
    let levelStatus: string | null = null;
    let hasLevelIsLightOn = false;
    let levelIsLightOn = false;
    let levelHasBlendingData = false;
    let levelHasBelowZeroRetrogen = false;
    let levelHasNonEmptyUpgradeData = false;
    let hasLevelSections = false;
    let levelSectionsRes: ParsedSectionsListResult | null = null;

    // Root compound scan loop (zero allocations on all skipped heavy tags!)
    while (true) {
      const tagType = readU8();
      if (tagType === TAG_END) break;
      const nameLen = readU16BE();
      ensureBytes(nameLen);
      const nameOff = curPos;
      curPos += nameLen;

      switch (nameLen) {
        case 4:
          if (eqAscii(buf, nameOff, 4, "xPos")) {
            hasRootXPos = true;
            readNumericScalarIntoRegs(tagType, 1);
            rootXPos = scalarIsNumeric ? scalarValue : undefined;
            rootXPosStrictInt = scalarIsStrictInt;
          } else if (eqAscii(buf, nameOff, 4, "zPos")) {
            hasRootZPos = true;
            readNumericScalarIntoRegs(tagType, 1);
            rootZPos = scalarIsNumeric ? scalarValue : undefined;
            rootZPosStrictInt = scalarIsStrictInt;
          } else {
            skipTagPayload(tagType, 1);
          }
          break;
        case 5:
          if (eqAscii(buf, nameOff, 5, "Level")) {
            hasLevelTag = true;
            if (tagType === TAG_COMPOUND) {
              hasLevelCompound = true;
              while (true) {
                const lTagType = readU8();
                if (lTagType === TAG_END) break;
                const lNameLen = readU16BE();
                ensureBytes(lNameLen);
                const lNameOff = curPos;
                curPos += lNameLen;

                switch (lNameLen) {
                  case 4:
                    if (eqAscii(buf, lNameOff, 4, "xPos")) {
                      hasLevelXPos = true;
                      readNumericScalarIntoRegs(lTagType, 2);
                      levelXPos = scalarIsNumeric ? scalarValue : undefined;
                      levelXPosStrictInt = scalarIsStrictInt;
                    } else if (eqAscii(buf, lNameOff, 4, "zPos")) {
                      hasLevelZPos = true;
                      readNumericScalarIntoRegs(lTagType, 2);
                      levelZPos = scalarIsNumeric ? scalarValue : undefined;
                      levelZPosStrictInt = scalarIsStrictInt;
                    } else {
                      skipTagPayload(lTagType, 2);
                    }
                    break;
                  case 6:
                    if (eqAscii(buf, lNameOff, 6, "Status")) {
                      if (lTagType === TAG_STRING) {
                        const s = readNbtString();
                        if (s.length > 0) levelStatus = s;
                      } else {
                        skipTagPayload(lTagType, 2);
                      }
                    } else {
                      skipTagPayload(lTagType, 2);
                    }
                    break;
                  case 8:
                    if (eqAscii(buf, lNameOff, 8, "Sections")) {
                      hasLevelSections = true;
                      levelSectionsRes = parseSectionsList(lTagType, 2);
                    } else {
                      skipTagPayload(lTagType, 2);
                    }
                    break;
                  case 9:
                    if (eqAscii(buf, lNameOff, 9, "isLightOn")) {
                      hasLevelIsLightOn = true;
                      readNumericScalarIntoRegs(lTagType, 2);
                      levelIsLightOn = scalarIsNumeric && scalarValue !== 0;
                    } else {
                      skipTagPayload(lTagType, 2);
                    }
                    break;
                  case 11:
                    if (eqAscii(buf, lNameOff, 11, "UpgradeData")) {
                      if (readNonEmptyCompoundFlag(lTagType, 2)) {
                        levelHasNonEmptyUpgradeData = true;
                      }
                    } else {
                      skipTagPayload(lTagType, 2);
                    }
                    break;
                  case 13:
                    if (eqAscii(buf, lNameOff, 13, "blending_data")) {
                      levelHasBlendingData = true;
                      skipTagPayload(lTagType, 2);
                    } else {
                      skipTagPayload(lTagType, 2);
                    }
                    break;
                  case 19:
                    if (eqAscii(buf, lNameOff, 19, "below_zero_retrogen")) {
                      levelHasBelowZeroRetrogen = true;
                      skipTagPayload(lTagType, 2);
                    } else {
                      skipTagPayload(lTagType, 2);
                    }
                    break;
                  default:
                    skipTagPayload(lTagType, 2);
                    break;
                }
              }
            } else {
              skipTagPayload(tagType, 1);
            }
          } else {
            skipTagPayload(tagType, 1);
          }
          break;
        case 6:
          if (eqAscii(buf, nameOff, 6, "Status")) {
            if (tagType === TAG_STRING) {
              const s = readNbtString();
              if (s.length > 0) rootStatus = s;
            } else {
              skipTagPayload(tagType, 1);
            }
          } else {
            skipTagPayload(tagType, 1);
          }
          break;
        case 8:
          if (eqAscii(buf, nameOff, 8, "sections")) {
            hasRootSections = true;
            rootSectionsRes = parseSectionsList(tagType, 1);
          } else if (eqAscii(buf, nameOff, 8, "Sections")) {
            hasRootUpperSections = true;
            rootUpperSectionsRes = parseSectionsList(tagType, 1);
          } else {
            skipTagPayload(tagType, 1);
          }
          break;
        case 9:
          if (eqAscii(buf, nameOff, 9, "isLightOn")) {
            hasRootIsLightOn = true;
            readNumericScalarIntoRegs(tagType, 1);
            rootIsLightOn = scalarIsNumeric && scalarValue !== 0;
          } else {
            skipTagPayload(tagType, 1);
          }
          break;
        case 11:
          if (eqAscii(buf, nameOff, 11, "DataVersion")) {
            readNumericScalarIntoRegs(tagType, 1);
            dataVersion = scalarIsNumeric && Number.isFinite(scalarValue) ? scalarValue : 0;
          } else if (eqAscii(buf, nameOff, 11, "UpgradeData")) {
            if (readNonEmptyCompoundFlag(tagType, 1)) {
              rootHasNonEmptyUpgradeData = true;
            }
          } else {
            skipTagPayload(tagType, 1);
          }
          break;
        case 13:
          if (eqAscii(buf, nameOff, 13, "blending_data")) {
            rootHasBlendingData = true;
            skipTagPayload(tagType, 1);
          } else {
            skipTagPayload(tagType, 1);
          }
          break;
        case 19:
          if (eqAscii(buf, nameOff, 19, "below_zero_retrogen")) {
            rootHasBelowZeroRetrogen = true;
            skipTagPayload(tagType, 1);
          } else {
            skipTagPayload(tagType, 1);
          }
          break;
        default:
          skipTagPayload(tagType, 1);
          break;
      }
    }

    // Merge root + legacy `Level` container with exact parity to `mca-reader.ts`
    const useLevelContainer = hasLevelCompound && !hasRootSections;
    const hasLegacyLevelContainer = hasLevelTag && !hasRootSections;

    const hasXPos = hasRootXPos || (useLevelContainer && hasLevelXPos);
    const xPos = hasRootXPos ? rootXPos : useLevelContainer ? levelXPos : undefined;
    const xPosIsStrictInt = hasRootXPos
      ? rootXPosStrictInt
      : useLevelContainer
        ? levelXPosStrictInt
        : false;

    const hasZPos = hasRootZPos || (useLevelContainer && hasLevelZPos);
    const zPos = hasRootZPos ? rootZPos : useLevelContainer ? levelZPos : undefined;
    const zPosIsStrictInt = hasRootZPos
      ? rootZPosStrictInt
      : useLevelContainer
        ? levelZPosStrictInt
        : false;

    const status = rootStatus ?? levelStatus ?? "unknown";
    const isLightOn = hasRootIsLightOn
      ? rootIsLightOn
      : hasLevelCompound && hasLevelIsLightOn
        ? levelIsLightOn
        : false;

    const hasBlendingData = rootHasBlendingData || (useLevelContainer && levelHasBlendingData);
    const hasBelowZeroRetrogen =
      rootHasBelowZeroRetrogen || (useLevelContainer && levelHasBelowZeroRetrogen);
    const hasNonEmptyUpgradeData =
      rootHasNonEmptyUpgradeData || (useLevelContainer && levelHasNonEmptyUpgradeData);

    // Exact sections source priority matching `indexChunkSectionsStrict` in `mca-reader.ts`
    let selectedSections: ParsedSectionsListResult;
    if (hasRootSections && rootSectionsRes !== null) {
      selectedSections = rootSectionsRes;
    } else if (hasRootUpperSections && rootUpperSectionsRes !== null) {
      selectedSections = rootUpperSectionsRes;
    } else if (hasLevelCompound && hasLevelSections && levelSectionsRes !== null) {
      selectedSections = levelSectionsRes;
    } else {
      selectedSections = { sections: [], error: null };
    }

    return {
      dataVersion,
      hasXPos,
      xPos,
      xPosIsStrictInt,
      hasZPos,
      zPos,
      zPosIsStrictInt,
      status,
      isLightOn,
      hasBlendingData,
      hasBelowZeroRetrogen,
      hasNonEmptyUpgradeData,
      hasLegacyLevelContainer,
      hasCorruptSections: selectedSections.error !== null,
      corruptSectionsReason: selectedSections.error,
      sections: selectedSections.sections,
    };
  } finally {
    curBuf = EMPTY_U8;
    curPos = 0;
    curEnd = 0;
  }
}

// ---------------------------------------------------------------------------
// 4. Chunk Status & D-34 / P0-4 Eligibility Classifier (1:1 Parity with mca-reader.ts)
// ---------------------------------------------------------------------------

/**
 * Returns true iff the chunk `Status` represents a fully generated chunk (`"full"` or `"minecraft:full"`).
 */
export function isFastChunkStatusFull(status: string): boolean {
  return status === "full" || status === "minecraft:full";
}

/**
 * 1:1 parity classifier matching `classifyDecodedChunkEligibility` in `packages/io/src/mca-reader.ts`.
 * - Complete `blending_data` chunks WITHOUT `below_zero_retrogen` stay `stable` (`green`).
 * - Legacy pre-1.18 `Level.Sections` (`Palette`/`BlockStates`/`Blocks`), pending `below_zero_retrogen`,
 *   non-empty `UpgradeData`, or non-`full` chunks are classified `yellow`.
 * - Slot coordinate mismatches (`xPos !== cx || zPos !== cz`), corrupt sections, or missing/mismatched
 *   `DataVersion` are classified `red`.
 */
export function classifyFastChunkEligibility(
  parsed: FastParsedChunkNbt,
  expectedCx: number,
  expectedCz: number,
  expectedDataVersion?: number,
): ChunkEligibilityReport {
  const chunkDv = parsed.dataVersion;
  const status = parsed.status;
  const hasBlendingData = parsed.hasBlendingData;
  const hasBelowZeroRetrogen = parsed.hasBelowZeroRetrogen;
  const hasUpgradeData = parsed.hasNonEmptyUpgradeData;

  if (
    (parsed.hasXPos && (!parsed.xPosIsStrictInt || parsed.xPos !== expectedCx)) ||
    (parsed.hasZPos && (!parsed.zPosIsStrictInt || parsed.zPos !== expectedCz))
  ) {
    return {
      stability: "slot_mismatch",
      trafficLight: "red",
      writable: false,
      canFillAbsentSectionsAsAir: false,
      status,
      dataVersion: chunkDv,
      hasBlendingData,
      hasBelowZeroRetrogen,
      hasLegacySections: false,
      reason: `chunk_slot_mismatch:expected=(${expectedCx},${expectedCz}),actual=(${String(parsed.xPos)},${String(parsed.zPos)})`,
    };
  }

  if (parsed.hasCorruptSections) {
    return {
      stability: "corrupt",
      trafficLight: "red",
      writable: false,
      canFillAbsentSectionsAsAir: false,
      status,
      dataVersion: chunkDv,
      hasBlendingData,
      hasBelowZeroRetrogen,
      hasLegacySections: false,
      reason: `corrupt_sections:${parsed.corruptSectionsReason ?? "invalid_sections"}`,
    };
  }

  let hasLegacySections = false;
  for (let i = 0; i < parsed.sections.length; i++) {
    if (parsed.sections[i]!.isLegacyPre118) {
      hasLegacySections = true;
      break;
    }
  }

  if (
    hasLegacySections ||
    (chunkDv > 0 && chunkDv < JAVA_1_18_MODERN_SECTIONS_DATA_VERSION) ||
    parsed.hasLegacyLevelContainer
  ) {
    return {
      stability: "legacy_unconverted",
      trafficLight: "yellow",
      writable: false,
      canFillAbsentSectionsAsAir: false,
      status,
      dataVersion: chunkDv,
      hasBlendingData,
      hasBelowZeroRetrogen,
      hasLegacySections: true,
      reason: `legacy_unconverted_chunk:dv=${chunkDv}`,
    };
  }

  if (!(chunkDv > 0)) {
    return {
      stability: "unsupported_version",
      trafficLight: "red",
      writable: false,
      canFillAbsentSectionsAsAir: false,
      status,
      dataVersion: 0,
      hasBlendingData,
      hasBelowZeroRetrogen,
      hasLegacySections: false,
      reason: "missing_chunk_data_version",
    };
  }

  if (
    expectedDataVersion !== undefined &&
    expectedDataVersion > 0 &&
    chunkDv !== expectedDataVersion
  ) {
    return {
      stability: "unsupported_version",
      trafficLight: "red",
      writable: false,
      canFillAbsentSectionsAsAir: false,
      status,
      dataVersion: chunkDv,
      hasBlendingData,
      hasBelowZeroRetrogen,
      hasLegacySections: false,
      reason: `mismatched_chunk_data_version:${chunkDv}!=${expectedDataVersion}`,
    };
  }

  if (hasBelowZeroRetrogen) {
    return {
      stability: "retrogen_pending",
      trafficLight: "yellow",
      writable: false,
      canFillAbsentSectionsAsAir: false,
      status,
      dataVersion: chunkDv,
      hasBlendingData,
      hasBelowZeroRetrogen: true,
      hasLegacySections: false,
      reason: `below_zero_retrogen_pending:status=${status}`,
    };
  }

  if (hasUpgradeData) {
    return {
      stability: "retrogen_pending",
      trafficLight: "yellow",
      writable: false,
      canFillAbsentSectionsAsAir: false,
      status,
      dataVersion: chunkDv,
      hasBlendingData,
      hasBelowZeroRetrogen: false,
      hasLegacySections: false,
      reason: `upgrade_data_pending:status=${status}`,
    };
  }

  if (!isFastChunkStatusFull(status)) {
    return {
      stability: "incomplete",
      trafficLight: "yellow",
      writable: false,
      canFillAbsentSectionsAsAir: false,
      status,
      dataVersion: chunkDv,
      hasBlendingData,
      hasBelowZeroRetrogen: false,
      hasLegacySections: false,
      reason: `chunk_status:${status}`,
    };
  }

  return {
    stability: "stable",
    trafficLight: "green",
    writable: true,
    canFillAbsentSectionsAsAir: true,
    status,
    dataVersion: chunkDv,
    hasBlendingData,
    hasBelowZeroRetrogen: false,
    hasLegacySections: false,
    reason: "stable",
  };
}
