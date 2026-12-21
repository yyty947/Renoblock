import type { Size3, Vec3 } from "@renoblock/contracts";

/**
 * Browser-safe, 4-byte-aligned binary wire codec (`RBS3`) for streaming 3D WebGL2 scenes
 * from `packages/daemon` to `packages/web` over loopback HTTP with zero base64 bloat.
 *
 * Layout:
 *   [0..3]   ASCII magic "RBS3"
 *   [4..7]   uint32LE headerByteLength
 *   [8..8+H) UTF-8 JSON BinarySceneHeader
 *   [pad4..] 4-byte-aligned raw binary sections (zero-copy TypedArray views on decode)
 *
 * Wire quantization saves ~35% bandwidth & GPU VRAM:
 * - colors: Float32 [0..1] -> Uint8 [0..255] (WebGL2 UNSIGNED_BYTE normalized=true)
 * - normals: Float32 [-1..1] -> Int8 [-127..127] (WebGL2 BYTE normalized=true)
 * - lights: Uint8 [0..255] (WebGL2 UNSIGNED_BYTE normalized=true)
 */

export const BINARY_SCENE_MAGIC = "RBS3";

export interface BinarySectionRef {
  readonly offset: number; // byte offset relative to payload start (guaranteed multiple of 4)
  readonly byteLength: number;
  readonly count: number; // element count (e.g. floats / bytes / uint32s)
}

export interface BinaryMeshSectionRefs {
  readonly quadCount: number;
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly positions: BinarySectionRef;
  readonly normals: BinarySectionRef;
  readonly uvs: BinarySectionRef;
  readonly colors: BinarySectionRef;
  readonly lights?: BinarySectionRef;
  readonly indices: BinarySectionRef;
}

export interface BinaryLineSectionRefs {
  readonly vertexCount: number;
  readonly positions: BinarySectionRef;
  readonly colors: BinarySectionRef;
}

export interface BinarySceneHeader {
  readonly version: 1;
  readonly target: "base" | "current";
  readonly iteration: number | null;
  readonly isHistoricalPreview: boolean;
  readonly mode: "textured" | "manmade" | "clay";
  readonly hideFluids: boolean;
  readonly vanillaAssetsMissing: boolean;
  readonly atlasKey: string;
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly whiteUv: readonly [number, number, number, number];
  readonly size: Size3;
  readonly baseSize: Size3;
  readonly baseOffset: Vec3;
  readonly boundsMin: Vec3;
  readonly boundsMax: Vec3;
  readonly opaqueUnchangedIdxCount: number;
  readonly transparentUnchangedIdxCount: number;
  readonly darkSpotsCount: number;
  readonly diffChangedBlocks: number;
  readonly diffRemovedBlocks: number;
  readonly occOccupiedCount: number;
  readonly meshes: {
    readonly opaque: BinaryMeshSectionRefs;
    readonly transparent: BinaryMeshSectionRefs;
    readonly locks?: BinaryMeshSectionRefs;
    readonly entities?: BinaryMeshSectionRefs;
    readonly darkQuads?: BinaryMeshSectionRefs;
    readonly darkLines?: BinaryLineSectionRefs;
    readonly diffRemoved?: BinaryMeshSectionRefs;
  };
  readonly occBits: BinarySectionRef;
  readonly occNaturalBits?: BinarySectionRef;
}

export interface DecodedGpuMesh {
  readonly quadCount: number;
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly positions: Float32Array;
  readonly normals: Int8Array;
  readonly uvs: Float32Array;
  readonly colors: Uint8Array;
  readonly lights?: Uint8Array;
  readonly indices: Uint32Array;
}

export interface DecodedGpuLines {
  readonly vertexCount: number;
  readonly positions: Float32Array;
  readonly colors: Uint8Array;
}

export interface DecodedBinaryScene {
  readonly header: BinarySceneHeader;
  readonly opaque: DecodedGpuMesh;
  readonly transparent: DecodedGpuMesh;
  readonly locks?: DecodedGpuMesh;
  readonly entities?: DecodedGpuMesh;
  readonly darkQuads?: DecodedGpuMesh;
  readonly darkLines?: DecodedGpuLines;
  readonly diffRemoved?: DecodedGpuMesh;
  readonly occBits: Uint8Array;
  readonly occNaturalBits?: Uint8Array;
}

export interface EncodableMeshLike {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly colors: Float32Array;
  readonly lights?: Uint8Array;
  readonly indices: Uint32Array;
  readonly quadCount: number;
}

export interface EncodableLinesLike {
  readonly positions: Float32Array;
  readonly colors: Float32Array;
  readonly vertexCount: number;
}

export interface EncodeBinarySceneInput {
  readonly target: "base" | "current";
  readonly iteration: number | null;
  readonly isHistoricalPreview: boolean;
  readonly mode: "textured" | "manmade" | "clay";
  readonly hideFluids: boolean;
  readonly vanillaAssetsMissing: boolean;
  readonly atlasKey: string;
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly whiteUv: readonly [number, number, number, number];
  readonly size: Size3;
  readonly baseSize: Size3;
  readonly baseOffset: Vec3;
  readonly boundsMin: Vec3;
  readonly boundsMax: Vec3;
  readonly opaqueUnchangedIdxCount: number;
  readonly transparentUnchangedIdxCount: number;
  readonly darkSpotsCount: number;
  readonly diffChangedBlocks: number;
  readonly diffRemovedBlocks: number;
  readonly opaque: EncodableMeshLike;
  readonly transparent: EncodableMeshLike;
  readonly locks?: EncodableMeshLike;
  readonly entities?: EncodableMeshLike;
  readonly darkQuads?: EncodableMeshLike;
  readonly darkLines?: EncodableLinesLike;
  readonly diffRemoved?: EncodableMeshLike;
  readonly occBits: Uint8Array;
  readonly occOccupiedCount: number;
  readonly occNaturalBits?: Uint8Array;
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

/** Encodes a scene + detached overlays + 1-bit occupancy bitmap into one 4-byte-aligned binary frame. */
export function encodeBinaryScene(input: EncodeBinarySceneInput): Uint8Array {
  const chunks: Uint8Array[] = [];
  let cursor = 0;

  const pushTyped = (arr: ArrayBufferView, count: number): BinarySectionRef => {
    const offset = align4(cursor);
    if (offset > cursor) {
      chunks.push(new Uint8Array(offset - cursor));
      cursor = offset;
    }
    const bytes = asBytes(arr);
    chunks.push(bytes);
    cursor += bytes.byteLength;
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

  const pushLines = (l: EncodableLinesLike): BinaryLineSectionRefs => {
    const positions = pushTyped(l.positions, l.positions.length);
    const colors = pushTyped(quantizeColors(l.colors), l.colors.length);
    return { vertexCount: l.vertexCount, positions, colors };
  };

  const opaque = pushMesh(input.opaque);
  const transparent = pushMesh(input.transparent);
  const locks = input.locks && input.locks.quadCount > 0 ? pushMesh(input.locks) : undefined;
  const entities = input.entities && input.entities.quadCount > 0 ? pushMesh(input.entities) : undefined;
  const darkQuads = input.darkQuads && input.darkQuads.quadCount > 0 ? pushMesh(input.darkQuads) : undefined;
  const darkLines = input.darkLines && input.darkLines.vertexCount > 0 ? pushLines(input.darkLines) : undefined;
  const diffRemoved = input.diffRemoved && input.diffRemoved.quadCount > 0 ? pushMesh(input.diffRemoved) : undefined;
  const occBits = pushTyped(input.occBits, input.occBits.length);
  const occNaturalBits =
    input.occNaturalBits && input.occNaturalBits.length > 0
      ? pushTyped(input.occNaturalBits, input.occNaturalBits.length)
      : undefined;

  const header: BinarySceneHeader = {
    version: 1,
    target: input.target,
    iteration: input.iteration,
    isHistoricalPreview: input.isHistoricalPreview,
    mode: input.mode,
    hideFluids: input.hideFluids,
    vanillaAssetsMissing: input.vanillaAssetsMissing,
    atlasKey: input.atlasKey,
    atlasWidth: input.atlasWidth,
    atlasHeight: input.atlasHeight,
    whiteUv: input.whiteUv,
    size: input.size,
    baseSize: input.baseSize,
    baseOffset: input.baseOffset,
    boundsMin: input.boundsMin,
    boundsMax: input.boundsMax,
    opaqueUnchangedIdxCount: input.opaqueUnchangedIdxCount,
    transparentUnchangedIdxCount: input.transparentUnchangedIdxCount,
    darkSpotsCount: input.darkSpotsCount,
    diffChangedBlocks: input.diffChangedBlocks,
    diffRemovedBlocks: input.diffRemovedBlocks,
    occOccupiedCount: input.occOccupiedCount,
    meshes: {
      opaque,
      transparent,
      ...(locks ? { locks } : {}),
      ...(entities ? { entities } : {}),
      ...(darkQuads ? { darkQuads } : {}),
      ...(darkLines ? { darkLines } : {}),
      ...(diffRemoved ? { diffRemoved } : {}),
    },
    occBits,
    ...(occNaturalBits ? { occNaturalBits } : {}),
  };

  const encoder = new TextEncoder();
  const headerBytes = encoder.encode(JSON.stringify(header));
  const payloadStart = align4(8 + headerBytes.byteLength);
  const totalBytes = payloadStart + align4(cursor);
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  out[0] = 0x52; // 'R'
  out[1] = 0x42; // 'B'
  out[2] = 0x53; // 'S'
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

/** Zero-copy browser/Node decoder for `RBS3` binary scene frames. */
export function decodeBinaryScene(input: ArrayBuffer | Uint8Array): DecodedBinaryScene {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 12) {
    throw new Error(`Invalid binary scene: too short (${bytes.byteLength} bytes)`);
  }
  if (bytes[0] !== 0x52 || bytes[1] !== 0x42 || bytes[2] !== 0x53 || bytes[3] !== 0x33) {
    throw new Error("Invalid binary scene magic (expected RBS3)");
  }
  // Ensure 4-byte alignment of the underlying byteOffset before creating Float32/Uint32 views
  const alignedBytes = (bytes.byteOffset & 3) === 0 ? bytes : new Uint8Array(bytes);
  const dv = new DataView(alignedBytes.buffer, alignedBytes.byteOffset, alignedBytes.byteLength);
  const headerLen = dv.getUint32(4, true);
  const payloadStart = align4(8 + headerLen);
  if (payloadStart > alignedBytes.byteLength) {
    throw new Error("Corrupted binary scene: header extends past EOF");
  }
  const headerJson = new TextDecoder().decode(alignedBytes.subarray(8, 8 + headerLen));
  const header = JSON.parse(headerJson) as BinarySceneHeader;

  const baseByteOff = alignedBytes.byteOffset + payloadStart;
  const buf = alignedBytes.buffer;

  const f32 = (ref: BinarySectionRef): Float32Array => new Float32Array(buf, baseByteOff + ref.offset, ref.count);
  const i8 = (ref: BinarySectionRef): Int8Array => new Int8Array(buf, baseByteOff + ref.offset, ref.count);
  const u8 = (ref: BinarySectionRef): Uint8Array => new Uint8Array(buf, baseByteOff + ref.offset, ref.count);
  const u32 = (ref: BinarySectionRef): Uint32Array => new Uint32Array(buf, baseByteOff + ref.offset, ref.count);

  const readMesh = (m: BinaryMeshSectionRefs): DecodedGpuMesh => ({
    quadCount: m.quadCount,
    vertexCount: m.vertexCount,
    indexCount: m.indexCount,
    positions: f32(m.positions),
    normals: i8(m.normals),
    uvs: f32(m.uvs),
    colors: u8(m.colors),
    ...(m.lights ? { lights: u8(m.lights) } : {}),
    indices: u32(m.indices),
  });

  const readLines = (l: BinaryLineSectionRefs): DecodedGpuLines => ({
    vertexCount: l.vertexCount,
    positions: f32(l.positions),
    colors: u8(l.colors),
  });

  return {
    header,
    opaque: readMesh(header.meshes.opaque),
    transparent: readMesh(header.meshes.transparent),
    ...(header.meshes.locks ? { locks: readMesh(header.meshes.locks) } : {}),
    ...(header.meshes.entities ? { entities: readMesh(header.meshes.entities) } : {}),
    ...(header.meshes.darkQuads ? { darkQuads: readMesh(header.meshes.darkQuads) } : {}),
    ...(header.meshes.darkLines ? { darkLines: readLines(header.meshes.darkLines) } : {}),
    ...(header.meshes.diffRemoved ? { diffRemoved: readMesh(header.meshes.diffRemoved) } : {}),
    occBits: u8(header.occBits),
    ...(header.occNaturalBits ? { occNaturalBits: u8(header.occNaturalBits) } : {}),
  };
}
