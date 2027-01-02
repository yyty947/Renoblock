import type {
  BinaryMeshSectionRefs,
  BinarySectionRef,
  DecodedGpuMesh,
  EncodableMeshLike,
} from "./scene-binary.js";

/**
 * 100% browser-safe, 4-byte-aligned binary wire codec (`RBM3`) for streaming full-height
 * (`16 x sizeY x 16`, chunk-local `[0..16, 0..sizeY, 0..16]`) 3D world chunks over HTTP
 * with zero base64 bloat and zero adapter overhead into `VoxelEngine.uploadMesh(m: DecodedGpuMesh)`.
 *
 * Layout:
 *   [0..3]   ASCII magic "RBM3"
 *   [4..7]   uint32LE headerByteLength
 *   [8..8+H) UTF-8 JSON BinaryChunkMeshHeader
 *   [pad4..] 4-byte-aligned raw binary sections (zero-copy TypedArray views on decode)
 *
 * Wire quantization matches `RBS3` (`scene-binary.ts`):
 * - positions: Float32 (chunk-local [0..16, 0..sizeY, 0..16] for crisp precision at any world XZ)
 * - normals:   Float32 [-1..1] -> Int8 [-127..127] (WebGL2 BYTE normalized=true)
 * - uvs:       Float32
 * - colors:    Float32 [0..1] -> Uint8 [0..255] (WebGL2 UNSIGNED_BYTE normalized=true)
 * - lights:    Uint8 [0..255] (2 bytes/vert: [blockLight*17, skyLight*17], normalized=true)
 * - indices:   Uint32
 * - occBits:   1-bit YZX occupancy grid for 16 x sizeY x 16 (index = ly * 256 + lz * 16 + lx)
 */

export const BINARY_CHUNK_MESH_MAGIC = "RBM3";

export interface BinaryChunkMeshHeader {
  readonly version: 1;
  readonly chunkX: number;
  readonly chunkZ: number;
  readonly minY: number; // inclusive world Y corresponding to local y=0
  readonly maxY: number; // inclusive world Y corresponding to local y=sizeY-1 (< minY when empty)
  readonly sizeY: number; // 0 when empty
  readonly empty: boolean;
  readonly atlasKey: string;
  readonly hasOverlayDelta: boolean;
  readonly opaque: BinaryMeshSectionRefs;
  readonly transparent: BinaryMeshSectionRefs;
  readonly occBits: BinarySectionRef; // 1-bit YZX occupancy grid for 16 x sizeY x 16 (index = ly * 256 + lz * 16 + lx)
  readonly occOccupiedCount: number;
}

export interface DecodedBinaryChunkMesh {
  readonly header: BinaryChunkMeshHeader;
  readonly opaque: DecodedGpuMesh;
  readonly transparent: DecodedGpuMesh;
  readonly occBits: Uint8Array;
}

export interface EncodeBinaryChunkMeshInput {
  readonly chunkX: number;
  readonly chunkZ: number;
  readonly minY: number;
  readonly maxY: number;
  readonly sizeY: number;
  readonly empty: boolean;
  readonly atlasKey: string;
  readonly hasOverlayDelta: boolean;
  readonly opaque: EncodableMeshLike;
  readonly transparent: EncodableMeshLike;
  readonly occBits: Uint8Array;
  readonly occOccupiedCount: number;
}

function align4(n: number): number {
  return (n + 3) & ~3;
}

function quantizeColors(src: Float32Array): Uint8Array {
  const out = new Uint8Array(src.length);
  for (let i = 0; i < src.length; i++) {
    const v = src[i]!;
    out[i] = v <= 0 ? 0 : v >= 1 ? 255 : Math.round(v * 255);
  }
  return out;
}

function quantizeNormals(src: Float32Array): Int8Array {
  const out = new Int8Array(src.length);
  for (let i = 0; i < src.length; i++) {
    const v = src[i]!;
    out[i] = Math.max(-127, Math.min(127, Math.round(v * 127)));
  }
  return out;
}

function asBytes(arr: ArrayBufferView): Uint8Array {
  return new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
}

/** Encodes a single full-height 3D world chunk mesh + 1-bit YZX occupancy grid into one 4-byte-aligned `RBM3` frame. */
export function encodeBinaryChunkMesh(input: EncodeBinaryChunkMeshInput): Uint8Array {
  const chunks: Uint8Array[] = [];
  let cursor = 0;

  const pushTyped = (arr: ArrayBufferView, count: number): BinarySectionRef => {
    const offset = align4(cursor);
    if (offset > cursor) {
      chunks.push(new Uint8Array(offset - cursor));
      cursor = offset;
    }
    const bytes = asBytes(arr);
    if (bytes.byteLength > 0) {
      chunks.push(bytes);
      cursor += bytes.byteLength;
    }
    return { offset, byteLength: bytes.byteLength, count };
  };

  const pushMesh = (m: EncodableMeshLike): BinaryMeshSectionRefs => {
    const vertexCount = m.positions.length / 3;
    const positions = pushTyped(m.positions, m.positions.length);
    const normals = pushTyped(quantizeNormals(m.normals), m.normals.length);
    const uvs = pushTyped(m.uvs, m.uvs.length);
    const colors = pushTyped(quantizeColors(m.colors), m.colors.length);
    const lights = m.lights && m.lights.length > 0 ? pushTyped(m.lights, m.lights.length) : undefined;
    const indices = pushTyped(m.indices, m.indices.length);
    return {
      quadCount: m.quadCount,
      vertexCount,
      indexCount: m.indices.length,
      positions,
      normals,
      uvs,
      colors,
      ...(lights ? { lights } : {}),
      indices,
    };
  };

  const opaque = pushMesh(input.opaque);
  const transparent = pushMesh(input.transparent);
  const occBits = pushTyped(input.occBits, input.occBits.length);

  const header: BinaryChunkMeshHeader = {
    version: 1,
    chunkX: input.chunkX,
    chunkZ: input.chunkZ,
    minY: input.minY,
    maxY: input.maxY,
    sizeY: input.sizeY,
    empty: input.empty,
    atlasKey: input.atlasKey,
    hasOverlayDelta: input.hasOverlayDelta,
    opaque,
    transparent,
    occBits,
    occOccupiedCount: input.occOccupiedCount,
  };

  const encoder = new TextEncoder();
  const headerBytes = encoder.encode(JSON.stringify(header));
  const payloadStart = align4(8 + headerBytes.byteLength);
  const totalBytes = payloadStart + align4(cursor);
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  out[0] = 0x52; // 'R'
  out[1] = 0x42; // 'B'
  out[2] = 0x4d; // 'M'
  out[3] = 0x33; // '3'
  view.setUint32(4, headerBytes.byteLength, true);
  out.set(headerBytes, 8);

  let writePos = payloadStart;
  for (const c of chunks) {
    out.set(c, writePos);
    writePos += c.byteLength;
  }
  return out;
}

/** Zero-copy browser/Node decoder for `RBM3` per-chunk 3D mesh frames. */
export function decodeBinaryChunkMesh(input: ArrayBuffer | Uint8Array): DecodedBinaryChunkMesh {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 12) {
    throw new Error(`Invalid binary chunk mesh: too short (${bytes.byteLength} bytes)`);
  }
  if (bytes[0] !== 0x52 || bytes[1] !== 0x42 || bytes[2] !== 0x4d || bytes[3] !== 0x33) {
    throw new Error("Invalid binary chunk mesh magic (expected RBM3)");
  }
  // Ensure 4-byte alignment of the underlying byteOffset before creating Float32/Uint32 views
  const alignedBytes = (bytes.byteOffset & 3) === 0 ? bytes : new Uint8Array(bytes);
  const dv = new DataView(alignedBytes.buffer, alignedBytes.byteOffset, alignedBytes.byteLength);
  const headerLen = dv.getUint32(4, true);
  const payloadStart = align4(8 + headerLen);
  if (payloadStart > alignedBytes.byteLength) {
    throw new Error("Corrupted binary chunk mesh: header extends past EOF");
  }
  const headerJson = new TextDecoder().decode(alignedBytes.subarray(8, 8 + headerLen));
  const header = JSON.parse(headerJson) as BinaryChunkMeshHeader;
  if (!header || header.version !== 1) {
    throw new Error(`Unsupported binary chunk mesh version: ${String((header as { version?: unknown } | null)?.version)}`);
  }

  const payloadLen = alignedBytes.byteLength - payloadStart;
  const baseByteOff = alignedBytes.byteOffset + payloadStart;
  const buf = alignedBytes.buffer;

  const checkRef = (ref: BinarySectionRef, elemBytes: number, label: string): void => {
    if (
      !ref ||
      !Number.isSafeInteger(ref.offset) ||
      !Number.isSafeInteger(ref.byteLength) ||
      !Number.isSafeInteger(ref.count) ||
      ref.offset < 0 ||
      ref.byteLength < 0 ||
      ref.count < 0 ||
      ref.count * elemBytes !== ref.byteLength ||
      ref.offset + ref.byteLength > payloadLen
    ) {
      throw new Error(`Corrupted binary chunk mesh: invalid section ref for ${label}`);
    }
    if (elemBytes > 1 && (ref.offset & (elemBytes - 1)) !== 0) {
      throw new Error(`Corrupted binary chunk mesh: unaligned section offset for ${label}`);
    }
  };

  const f32 = (ref: BinarySectionRef, label: string): Float32Array => {
    checkRef(ref, 4, label);
    return new Float32Array(buf, baseByteOff + ref.offset, ref.count);
  };
  const i8 = (ref: BinarySectionRef, label: string): Int8Array => {
    checkRef(ref, 1, label);
    return new Int8Array(buf, baseByteOff + ref.offset, ref.count);
  };
  const u8 = (ref: BinarySectionRef, label: string): Uint8Array => {
    checkRef(ref, 1, label);
    return new Uint8Array(buf, baseByteOff + ref.offset, ref.count);
  };
  const u32 = (ref: BinarySectionRef, label: string): Uint32Array => {
    checkRef(ref, 4, label);
    return new Uint32Array(buf, baseByteOff + ref.offset, ref.count);
  };

  const readMesh = (m: BinaryMeshSectionRefs, prefix: string): DecodedGpuMesh => ({
    quadCount: m.quadCount,
    vertexCount: m.vertexCount,
    indexCount: m.indexCount,
    positions: f32(m.positions, `${prefix}.positions`),
    normals: i8(m.normals, `${prefix}.normals`),
    uvs: f32(m.uvs, `${prefix}.uvs`),
    colors: u8(m.colors, `${prefix}.colors`),
    ...(m.lights ? { lights: u8(m.lights, `${prefix}.lights`) } : {}),
    indices: u32(m.indices, `${prefix}.indices`),
  });

  return {
    header,
    opaque: readMesh(header.opaque, "opaque"),
    transparent: readMesh(header.transparent, "transparent"),
    occBits: u8(header.occBits, "occBits"),
  };
}
