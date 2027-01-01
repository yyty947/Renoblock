import type {
  BlueprintFormat,
  CanonicalVoxelIR,
  ExportFormatLossWarning,
} from "@renoblock/contracts";
import { DEFAULT_MAX_DECOMPRESSED_BYTES, gunzipConcatSafe } from "./gzip.js";
import {
  assertBlueprintExportCompatible,
  checkBlueprintExportCompatibility,
  inspectLitematicHeader,
  readLitematic,
  writeLitematic,
  type LitematicHeaderInspection,
} from "./litematic.js";
import {
  inspectSchemHeader,
  readSchem,
  writeSchem,
  type SchemHeaderInspection,
} from "./schem.js";
import {
  inspectStructureNbtHeader,
  readStructureNbt,
  writeStructureNbt,
  type StructureNbtHeaderInspection,
} from "./structure-nbt.js";
import {
  assertVersionCapability,
  getVersionContext,
  type McVersionSnapshot,
} from "./snapshot.js";

export { checkBlueprintExportCompatibility, assertBlueprintExportCompatible };

const UTF8_DECODER = new TextDecoder("utf-8");
const MAX_PEEK_NBT_DEPTH = 512;

export type BlueprintHeaderInspection =
  | (LitematicHeaderInspection & { readonly format: "litematic"; readonly versionId: string })
  | SchemHeaderInspection
  | StructureNbtHeaderInspection;

export interface InspectBlueprintHeaderOptions {
  readonly format?: BlueprintFormat;
  readonly fileName?: string;
  readonly maxDecompressedBytes?: number;
  readonly paletteIndex?: number;
}

export interface ReadBlueprintOptions {
  readonly format?: BlueprintFormat;
  readonly fileName?: string;
  readonly regionName?: string;
  readonly paletteIndex?: number;
  readonly requireSupportedDataVersion?: boolean;
  readonly maxDecompressedBytes?: number;
  readonly maxVoxels?: number;
  readonly snapshot?: McVersionSnapshot;
}

export interface WriteBlueprintOptions {
  readonly format?: BlueprintFormat;
  readonly allowFormatLossyFields?: boolean;
  readonly schemVersion?: 2 | 3;
  readonly preserveOriginalSignedFrame?: boolean;
  readonly name?: string;
  readonly author?: string;
  readonly description?: string;
  readonly compress?: boolean;
}

/**
 * Lightweight zero-voxel-allocation top-level NBT root key scanner for format auto-detection.
 */
function peekNbtRootKeys(inflated: Uint8Array): Set<string> {
  const view = new DataView(inflated.buffer, inflated.byteOffset, inflated.byteLength);
  let offset = 0;

  const ensure = (n: number): void => {
    if (n < 0 || offset + n > inflated.byteLength) {
      throw new RangeError(`Truncated NBT stream while peeking root keys at offset ${offset}`);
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
  const readI32 = (): number => {
    ensure(4);
    const v = view.getInt32(offset, false);
    offset += 4;
    return v;
  };
  const readString = (): string => {
    const len = readU16();
    ensure(len);
    const s = UTF8_DECODER.decode(inflated.subarray(offset, offset + len));
    offset += len;
    return s;
  };
  const skipString = (): void => {
    const len = readU16();
    ensure(len);
    offset += len;
  };

  const skipPayload = (tagType: number, depth: number): void => {
    if (depth > MAX_PEEK_NBT_DEPTH) {
      throw new RangeError(`NBT nesting depth exceeded limit (${MAX_PEEK_NBT_DEPTH})`);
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

  const rootType = readU8();
  if (rootType !== 10) {
    throw new Error(`Invalid NBT root tag ${rootType}: expected TAG_Compound (10)`);
  }
  skipString();

  const keys = new Set<string>();
  while (true) {
    const tagType = readU8();
    if (tagType === 0) break;
    const key = readString();
    keys.add(key);
    skipPayload(tagType, 1);
  }
  return keys;
}

/**
 * Detects blueprint format (`"litematic"`, `"schem"`, or `"nbt"`) by filename extension
 * or by zero-allocation NBT root key peeking when filename is omitted or generic.
 */
export function detectBlueprintFormat(opts: {
  readonly fileName?: string;
  readonly bytes?: Uint8Array;
  readonly maxDecompressedBytes?: number;
}): BlueprintFormat {
  if (opts.fileName) {
    const lower = opts.fileName.trim().toLowerCase();
    if (lower.endsWith(".litematic")) return "litematic";
    if (lower.endsWith(".schem")) return "schem";
    if (lower.endsWith(".nbt")) return "nbt";
  }

  if (opts.bytes && opts.bytes.byteLength > 0) {
    const maxBytes = opts.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;
    const inflated = gunzipConcatSafe(opts.bytes, maxBytes);
    const keys = peekNbtRootKeys(inflated);

    if (keys.has("Regions")) return "litematic";
    if (
      keys.has("Schematic") ||
      (keys.has("Width") && keys.has("Height") && keys.has("Length") && (keys.has("BlockData") || keys.has("Blocks")))
    ) {
      return "schem";
    }
    if (keys.has("size") && keys.has("blocks") && (keys.has("palette") || keys.has("palettes"))) {
      return "nbt";
    }

    throw new Error(
      `UNRECOGNIZED_BLUEPRINT_FORMAT: NBT root keys [${[...keys].sort().join(", ")}] do not match .litematic, Sponge .schem, or Vanilla Structure .nbt`,
    );
  }

  throw new Error(
    `UNRECOGNIZED_BLUEPRINT_FORMAT: Cannot detect blueprint format from fileName="${opts.fileName ?? ""}" without blueprint bytes`,
  );
}

/**
 * Inspects any supported blueprint (`.litematic`, Sponge `.schem` v2/v3, or Vanilla Structure `.nbt`)
 * without allocating full voxel arrays.
 */
export async function inspectBlueprintHeader(
  bytes: Uint8Array,
  options: InspectBlueprintHeaderOptions = {},
): Promise<BlueprintHeaderInspection> {
  const format =
    options.format ??
    detectBlueprintFormat({
      ...(options.fileName !== undefined ? { fileName: options.fileName } : {}),
      bytes,
      ...(options.maxDecompressedBytes !== undefined
        ? { maxDecompressedBytes: options.maxDecompressedBytes }
        : {}),
    });

  if (format === "litematic") {
    const header = await inspectLitematicHeader(bytes, {
      ...(options.maxDecompressedBytes !== undefined
        ? { maxDecompressedBytes: options.maxDecompressedBytes }
        : {}),
    });
    return {
      format: "litematic",
      versionId: getVersionContext(header.dataVersion).versionId,
      ...header,
    };
  }
  if (format === "schem") {
    return inspectSchemHeader(bytes, {
      ...(options.maxDecompressedBytes !== undefined
        ? { maxDecompressedBytes: options.maxDecompressedBytes }
        : {}),
    });
  }
  return inspectStructureNbtHeader(bytes, {
    ...(options.maxDecompressedBytes !== undefined
      ? { maxDecompressedBytes: options.maxDecompressedBytes }
      : {}),
    ...(options.paletteIndex !== undefined ? { paletteIndex: options.paletteIndex } : {}),
  });
}

/**
 * Reads any supported blueprint (`.litematic`, Sponge `.schem` v2/v3, or Vanilla Structure `.nbt`)
 * into a unified `CanonicalVoxelIR`.
 */
export async function readBlueprint(
  bytes: Uint8Array,
  options: ReadBlueprintOptions = {},
): Promise<CanonicalVoxelIR> {
  const format =
    options.format ??
    detectBlueprintFormat({
      ...(options.fileName !== undefined ? { fileName: options.fileName } : {}),
      bytes,
      ...(options.maxDecompressedBytes !== undefined
        ? { maxDecompressedBytes: options.maxDecompressedBytes }
        : {}),
    });

  if (format === "litematic") {
    return readLitematic(bytes, {
      ...(options.regionName !== undefined ? { regionName: options.regionName } : {}),
      ...(options.requireSupportedDataVersion !== undefined
        ? { requireSupportedDataVersion: options.requireSupportedDataVersion }
        : {}),
      ...(options.maxDecompressedBytes !== undefined
        ? { maxDecompressedBytes: options.maxDecompressedBytes }
        : {}),
      ...(options.maxVoxels !== undefined ? { maxVoxels: options.maxVoxels } : {}),
      ...(options.snapshot !== undefined ? { snapshot: options.snapshot } : {}),
    });
  }
  if (format === "schem") {
    return readSchem(bytes, {
      ...(options.requireSupportedDataVersion !== undefined
        ? { requireSupportedDataVersion: options.requireSupportedDataVersion }
        : {}),
      ...(options.maxDecompressedBytes !== undefined
        ? { maxDecompressedBytes: options.maxDecompressedBytes }
        : {}),
      ...(options.maxVoxels !== undefined ? { maxVoxels: options.maxVoxels } : {}),
      ...(options.snapshot !== undefined ? { snapshot: options.snapshot } : {}),
    });
  }
  return readStructureNbt(bytes, {
    ...(options.paletteIndex !== undefined ? { paletteIndex: options.paletteIndex } : {}),
    ...(options.regionName !== undefined ? { regionName: options.regionName } : {}),
    ...(options.requireSupportedDataVersion !== undefined
      ? { requireSupportedDataVersion: options.requireSupportedDataVersion }
      : {}),
    ...(options.maxDecompressedBytes !== undefined
      ? { maxDecompressedBytes: options.maxDecompressedBytes }
      : {}),
    ...(options.maxVoxels !== undefined ? { maxVoxels: options.maxVoxels } : {}),
    ...(options.snapshot !== undefined ? { snapshot: options.snapshot } : {}),
  });
}

/**
 * Exports a `CanonicalVoxelIR` to `.litematic`, Sponge `.schem`, or Vanilla Structure `.nbt`.
 * Enforces `blueprintExport` version capability AND blocks lossy format conversions with
 * `EXPORT_FORMAT_LOSSY_BLOCKED` unless `allowFormatLossyFields: true` is passed explicitly.
 */
export async function writeBlueprint(
  ir: CanonicalVoxelIR,
  options: WriteBlueprintOptions = {},
): Promise<Uint8Array> {
  const format: BlueprintFormat = options.format ?? ir.originalFrame.format;
  assertVersionCapability(ir.dataVersion, "blueprintExport", `${format} blueprint export`);

  const warnings: readonly ExportFormatLossWarning[] = assertBlueprintExportCompatible(ir, format, {
    ...(options.schemVersion !== undefined ? { schemVersion: options.schemVersion } : {}),
    ...(options.allowFormatLossyFields !== undefined
      ? { allowFormatLossyFields: options.allowFormatLossyFields }
      : {}),
  });
  void warnings;

  if (format === "litematic") {
    return writeLitematic(ir, {
      ...(options.preserveOriginalSignedFrame !== undefined
        ? { preserveOriginalSignedFrame: options.preserveOriginalSignedFrame }
        : {}),
      allowUnsetAsAir: options.allowFormatLossyFields === true,
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.author !== undefined ? { author: options.author } : {}),
      ...(options.description !== undefined ? { description: options.description } : {}),
    });
  }
  if (format === "schem") {
    return writeSchem(ir, {
      ...(options.schemVersion !== undefined ? { schemVersion: options.schemVersion } : {}),
      ...(options.allowFormatLossyFields !== undefined
        ? { allowFormatLossyFields: options.allowFormatLossyFields }
        : {}),
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.author !== undefined ? { author: options.author } : {}),
    });
  }
  return writeStructureNbt(ir, {
    ...(options.allowFormatLossyFields !== undefined
      ? { allowFormatLossyFields: options.allowFormatLossyFields }
      : {}),
    ...(options.compress !== undefined ? { compress: options.compress } : {}),
  });
}
