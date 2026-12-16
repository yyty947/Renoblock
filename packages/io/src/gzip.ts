import { gzipSync, Inflate } from "fflate";

export const DEFAULT_MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024; // 256 MiB anti-zip-bomb breaker

export class DecompressionLimitError extends Error {
  readonly limitBytes: number;
  constructor(limitBytes: number) {
    super(`GZip decompression exceeded safety limit of ${limitBytes} bytes`);
    this.name = "DecompressionLimitError";
    this.limitBytes = limitBytes;
  }
}

/**
 * Parses an RFC 1952 GZip header starting at `offset` and returns the byte offset of the raw DEFLATE stream.
 */
function parseGzipHeaderEnd(buf: Uint8Array, offset: number): number {
  if (offset + 10 > buf.length || buf[offset] !== 0x1f || buf[offset + 1] !== 0x8b) {
    throw new Error(`Invalid GZip magic header at byte offset ${offset}`);
  }
  if (buf[offset + 2] !== 8) {
    throw new Error(`Unsupported GZip compression method ${buf[offset + 2]} at offset ${offset}`);
  }
  const flg = buf[offset + 3]!;
  let pos = offset + 10;
  // FEXTRA
  if (flg & 0x04) {
    if (pos + 2 > buf.length) throw new Error("Truncated GZip FEXTRA header");
    const xlen = buf[pos]! | (buf[pos + 1]! << 8);
    pos += 2 + xlen;
  }
  // FNAME (zero-terminated)
  if (flg & 0x08) {
    while (pos < buf.length && buf[pos] !== 0) pos++;
    pos++;
  }
  // FCOMMENT (zero-terminated)
  if (flg & 0x10) {
    while (pos < buf.length && buf[pos] !== 0) pos++;
    pos++;
  }
  // FHCRC
  if (flg & 0x02) {
    pos += 2;
  }
  if (pos > buf.length) throw new Error("Truncated GZip header");
  return pos;
}

/**
 * Safely decompresses single-member or concatenated multi-member GZip streams with a hard byte circuit breaker.
 * If the input is not GZip (no 0x1f 0x8b magic), returns a slice copy subject to maxBytes.
 */
export function gunzipConcatSafe(
  input: Uint8Array,
  maxBytes: number = DEFAULT_MAX_DECOMPRESSED_BYTES,
): Uint8Array {
  if (input.length < 2 || input[0] !== 0x1f || input[1] !== 0x8b) {
    if (input.length > maxBytes) throw new DecompressionLimitError(maxBytes);
    return input.slice();
  }

  const chunks: Uint8Array[] = [];
  let totalOut = 0;
  let offset = 0;
  const CHUNK_STEP = 16 * 1024;

  while (offset < input.length) {
    // Allow trailing zero padding only if no more magic bytes remain
    if (input[offset] !== 0x1f || input[offset + 1] !== 0x8b) {
      throw new Error(`Unexpected trailing bytes at offset ${offset} in GZip stream`);
    }
    const deflateStart = parseGzipHeaderEnd(input, offset);
    let memberDone = false;
    let memberError: Error | null = null;
    let bytesConsumedInDeflate = 0;

    // Feed small slices into raw Inflate so we can abort immediately on maxBytes AND find member boundary
    const inflater = new Inflate();
    inflater.ondata = (chunk: Uint8Array, final: boolean) => {
      totalOut += chunk.length;
      if (totalOut > maxBytes) {
        memberError = new DecompressionLimitError(maxBytes);
        return;
      }
      if (chunk.length > 0) chunks.push(chunk);
      if (final) memberDone = true;
    };

    // Push incrementally; detect member end via fflate Inflate internal finish + exact boundary search
    let pos = deflateStart;
    while (pos < input.length && !memberDone && !memberError) {
      const end = Math.min(pos + CHUNK_STEP, input.length);
      const slice = input.subarray(pos, end);
      const isLast = end === input.length;
      try {
        inflater.push(slice, isLast);
      } catch (err) {
        if (memberError) throw memberError;
        throw err;
      }
      if (memberError) throw memberError;
      if (memberDone) {
        // Compute exact consumed bytes within the final slice by binary/byte probing if more data follows
        if (end < input.length || slice.length > 8) {
          // Find next GZip member magic after the 8-byte trailer (CRC32 + ISIZE)
          bytesConsumedInDeflate = findNextMemberOffset(input, deflateStart, end) - deflateStart;
        } else {
          bytesConsumedInDeflate = end - deflateStart;
        }
        break;
      }
      pos = end;
    }

    if (memberError) throw memberError;
    if (!memberDone) throw new Error(`Truncated GZip member starting at offset ${offset}`);
    offset = deflateStart + bytesConsumedInDeflate;
  }

  const out = new Uint8Array(totalOut);
  let cursor = 0;
  for (const c of chunks) {
    out.set(c, cursor);
    cursor += c.length;
  }
  return out;
}

/**
 * Locates the exact start of the next concatenated GZip member (or input.length if single/last member).
 */
function findNextMemberOffset(input: Uint8Array, deflateStart: number, upperBound: number): number {
  // Fast probe: if no 0x1f 0x8b 0x08 exists after deflateStart + 8, this is the final member.
  let scan = deflateStart + 2;
  const candidates: number[] = [];
  while (scan + 10 <= input.length) {
    if (input[scan] === 0x1f && input[scan + 1] === 0x8b && input[scan + 2] === 8 && (input[scan + 3]! & 0xe0) === 0) {
      candidates.push(scan);
    }
    scan++;
  }
  if (candidates.length === 0) return input.length;

  // Verify exact deflate stream end by checking each candidate >= deflateStart + 10 (at least 2B deflate + 8B trailer)
  for (const cand of candidates) {
    if (cand < deflateStart + 10) continue;
    const deflateEnd = cand - 8;
    if (deflateEnd <= deflateStart || deflateEnd > upperBound) continue;
    let ok = false;
    try {
      const testInf = new Inflate();
      testInf.ondata = (_c: Uint8Array, final: boolean) => { if (final) ok = true; };
      testInf.push(input.subarray(deflateStart, deflateEnd), true);
    } catch {
      ok = false;
    }
    if (ok) return cand;
  }
  return input.length;
}

export function gzipCompress(input: Uint8Array): Uint8Array {
  return gzipSync(input, { level: 6 });
}
