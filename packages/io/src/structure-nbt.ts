import * as NBT from "nbtify";
import {
  makeBlockState,
  posKey,
  voxelIndex,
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
  deepCloneNbt,
  DEFAULT_MAX_VOXELS,
  desensitizeBlockEntity,
  HARD_MAX_VOXELS,
  MAX_LITEMATIC_PALETTE_LENGTH,
  normalizeEntityFromFirstCorner,
} from "./litematic.js";
import {
  assertVersionCapability,
  getVersionContext,
  isCanonicalAirBlockId,
  loadVersionSnapshotOrFallbackReadOnly,
  type McVersionSnapshot,
} from "./snapshot.js";

export interface StructureNbtHeaderInspection {
  readonly format: "nbt";
  readonly dataVersion: number;
  readonly versionId: string;
  readonly size: Size3;
  readonly volume: number;
  readonly totalVolume: number;
  readonly paletteCount: number;
  readonly paletteLength: number;
  readonly explicitBlockCount: number;
  readonly blockEntityCount: number;
  readonly entityCount: number;
  readonly defaultMaxVoxels: number;
  readonly hardMaxVoxels: number;
  readonly exceedsDefaultVoxelLimit: boolean;
  readonly exceedsHardVoxelLimit: boolean;
  readonly exceedsPaletteLimit: boolean;
}

export interface InspectStructureNbtHeaderOptions {
  readonly maxDecompressedBytes?: number;
  readonly paletteIndex?: number;
}

export interface ReadStructureNbtOptions {
  readonly paletteIndex?: number;
  readonly regionName?: string;
  readonly requireSupportedDataVersion?: boolean;
  readonly maxDecompressedBytes?: number;
  readonly maxVoxels?: number;
  readonly snapshot?: McVersionSnapshot;
}

export interface WriteStructureNbtOptions {
  readonly allowFormatLossyFields?: boolean;
  readonly compress?: boolean;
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

function parseSize3(raw: unknown): Size3 {
  if (!Array.isArray(raw) || raw.length < 3) {
    throw new Error("Invalid Structure .nbt: missing 3-element size list");
  }
  const x = toNum(raw[0], 0);
  const y = toNum(raw[1], 0);
  const z = toNum(raw[2], 0);
  if (
    !Number.isSafeInteger(x) ||
    !Number.isSafeInteger(y) ||
    !Number.isSafeInteger(z) ||
    x < 1 ||
    y < 1 ||
    z < 1
  ) {
    throw new RangeError(
      `Invalid Structure .nbt size [${String(x)}, ${String(y)}, ${String(z)}]: expected positive integers`,
    );
  }
  return { x, y, z };
}

function parsePaletteEntry(entry: unknown): BlockStateSpec {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error("Invalid Structure .nbt palette entry: expected compound");
  }
  const obj = entry as Record<string, unknown>;
  const rawName = String(obj.Name ?? "minecraft:air");
  const fullId = rawName.includes(":") ? rawName : `minecraft:${rawName}`;
  const rawProps = obj.Properties;
  const strProps: Record<string, string> = {};
  if (rawProps && typeof rawProps === "object" && !Array.isArray(rawProps)) {
    for (const [k, v] of Object.entries(rawProps as Record<string, unknown>)) {
      strProps[k] = String(v);
    }
  }
  return makeBlockState(fullId, strProps);
}

function parseAllPalettes(root: Record<string, unknown>): readonly (readonly BlockStateSpec[])[] {
  if (Array.isArray(root.palettes) && root.palettes.length > 0) {
    return root.palettes.map((pal, idx) => {
      if (!Array.isArray(pal)) {
        throw new Error(`Invalid Structure .nbt: palettes[${idx}] is not a list`);
      }
      if (pal.length > MAX_LITEMATIC_PALETTE_LENGTH) {
        throw new RangeError(
          `PALETTE_LIMIT_EXCEEDED: Structure .nbt palettes[${idx}] length ${pal.length} exceeds Uint16 limit (${MAX_LITEMATIC_PALETTE_LENGTH})`,
        );
      }
      return pal.map((entry) => parsePaletteEntry(entry));
    });
  }
  if (Array.isArray(root.palette)) {
    if (root.palette.length > MAX_LITEMATIC_PALETTE_LENGTH) {
      throw new RangeError(
        `PALETTE_LIMIT_EXCEEDED: Structure .nbt palette length ${root.palette.length} exceeds Uint16 limit (${MAX_LITEMATIC_PALETTE_LENGTH})`,
      );
    }
    return [root.palette.map((entry) => parsePaletteEntry(entry))];
  }
  throw new Error("Invalid Structure .nbt: missing palette or palettes list");
}

function serializePaletteSpec(spec: BlockStateSpec): Record<string, unknown> {
  const hasProps = Object.keys(spec.properties).length > 0;
  return hasProps
    ? { Name: spec.blockId, Properties: { ...spec.properties } }
    : { Name: spec.blockId };
}

/**
 * Inspects a Vanilla Structure `.nbt` (gzipped or uncompressed) header without allocating voxel buffers.
 */
export async function inspectStructureNbtHeader(
  bytes: Uint8Array,
  options: InspectStructureNbtHeaderOptions = {},
): Promise<StructureNbtHeaderInspection> {
  const maxBytes = options.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;
  const inflated = gunzipConcatSafe(bytes, maxBytes);
  const parsed = await NBT.read(inflated, { endian: "big", compression: null, bedrockLevel: false });
  if (!parsed.data || typeof parsed.data !== "object" || Array.isArray(parsed.data)) {
    throw new Error("Invalid Structure .nbt: root tag is not a compound");
  }
  const root = parsed.data as Record<string, unknown>;
  const dataVersion = toNum(root.DataVersion, 0);
  const size = parseSize3(root.size);
  const volumeBig = BigInt(size.x) * BigInt(size.y) * BigInt(size.z);
  const volume = Number(volumeBig);

  let paletteCount = 0;
  let paletteLength = 0;
  if (Array.isArray(root.palettes) && root.palettes.length > 0) {
    paletteCount = root.palettes.length;
    const pIdx = options.paletteIndex ?? 0;
    const selected = root.palettes[pIdx];
    paletteLength = Array.isArray(selected) ? selected.length : 0;
  } else if (Array.isArray(root.palette)) {
    paletteCount = 1;
    paletteLength = root.palette.length;
  }

  const rawBlocks = Array.isArray(root.blocks) ? (root.blocks as Record<string, unknown>[]) : [];
  let blockEntityCount = 0;
  for (const b of rawBlocks) {
    if (b && typeof b === "object" && b.nbt && typeof b.nbt === "object") blockEntityCount++;
  }
  const rawEntities = Array.isArray(root.entities) ? root.entities : [];
  const vc = getVersionContext(dataVersion);

  return {
    format: "nbt",
    dataVersion,
    versionId: vc.versionId,
    size,
    volume,
    totalVolume: volume,
    paletteCount,
    paletteLength,
    explicitBlockCount: rawBlocks.length,
    blockEntityCount,
    entityCount: rawEntities.length,
    defaultMaxVoxels: DEFAULT_MAX_VOXELS,
    hardMaxVoxels: HARD_MAX_VOXELS,
    exceedsDefaultVoxelLimit: volumeBig > BigInt(DEFAULT_MAX_VOXELS),
    exceedsHardVoxelLimit: volumeBig > BigInt(HARD_MAX_VOXELS),
    exceedsPaletteLimit: paletteLength > MAX_LITEMATIC_PALETTE_LENGTH,
  };
}

/**
 * Reads Vanilla Structure `.nbt` (gzipped or uncompressed big-endian NBT) into `CanonicalVoxelIR`.
 *
 * CRITICAL SPARSE SEMANTIC RULE (Codex Rule #4):
 * - Coordinates OMITTED from `blocks[]` stay `VoxelPresence.UNSET` (NEVER silently turned into `AIR`!).
 * - Coordinates EXPLICITLY present in `blocks[]` with air IDs become `VoxelPresence.AIR`.
 * - Non-air entries in `blocks[]` become `VoxelPresence.BLOCK` with `block.nbt` preserved in `sidecar.blockEntities`.
 */
export async function readStructureNbt(
  bytes: Uint8Array,
  options: ReadStructureNbtOptions = {},
): Promise<CanonicalVoxelIR> {
  const maxBytes = options.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;
  const maxVoxels = options.maxVoxels ?? DEFAULT_MAX_VOXELS;

  const inflated = gunzipConcatSafe(bytes, maxBytes);
  const parsed = await NBT.read(inflated, { endian: "big", compression: null, bedrockLevel: false });
  if (!parsed.data || typeof parsed.data !== "object" || Array.isArray(parsed.data)) {
    throw new Error("Invalid Structure .nbt: root tag is not a compound");
  }
  const root = parsed.data as Record<string, unknown>;
  const dataVersion = toNum(root.DataVersion, 0);

  if (options.requireSupportedDataVersion !== false) {
    assertVersionCapability(dataVersion, "sameVersionEdit", "structure nbt import");
  }

  const size = parseSize3(root.size);
  const volume = assertValidVolumeBudget(size, maxVoxels, "structure nbt import");

  const allPalettes = parseAllPalettes(root);
  const paletteCount = allPalettes.length;
  const paletteIndex = options.paletteIndex ?? 0;
  if (!Number.isSafeInteger(paletteIndex) || paletteIndex < 0 || paletteIndex >= paletteCount) {
    throw new RangeError(
      `Invalid Structure .nbt paletteIndex ${paletteIndex}: available palettes 0..${paletteCount - 1}`,
    );
  }
  const selectedPalette = [...allPalettes[paletteIndex]!];

  const rawBlocks = Array.isArray(root.blocks) ? (root.blocks as Record<string, unknown>[]) : [];
  if (rawBlocks.length > 0 && selectedPalette.length === 0) {
    throw new Error("Invalid Structure .nbt: blocks[] is non-empty but selected palette is empty");
  }

  // Initialize presence to VoxelPresence.UNSET (0) — omitted coordinates MUST stay UNSET!
  const presence = new Uint8Array(volume); // VoxelPresence.UNSET === 0
  const paletteIndices = new Uint16Array(volume);

  const snapshot = options.snapshot ?? loadVersionSnapshotOrFallbackReadOnly(dataVersion);
  const blockEntities: Array<{
    readonly pos: Vec3;
    readonly meta: DesensitizedBlockEntityMeta;
    readonly rawNbt: unknown;
  }> = [];

  for (let bi = 0; bi < rawBlocks.length; bi++) {
    const entry = rawBlocks[bi];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`Invalid Structure .nbt blocks[${bi}]: expected compound`);
    }
    const rawPos = entry.pos;
    if (!Array.isArray(rawPos) || rawPos.length < 3) {
      throw new Error(`Invalid Structure .nbt blocks[${bi}]: missing 3-element pos list`);
    }
    const bx = toNum(rawPos[0], NaN);
    const by = toNum(rawPos[1], NaN);
    const bz = toNum(rawPos[2], NaN);
    if (
      !Number.isSafeInteger(bx) ||
      !Number.isSafeInteger(by) ||
      !Number.isSafeInteger(bz) ||
      bx < 0 ||
      by < 0 ||
      bz < 0 ||
      bx >= size.x ||
      by >= size.y ||
      bz >= size.z
    ) {
      throw new RangeError(
        `Invalid Structure .nbt blocks[${bi}] pos (${bx},${by},${bz}) out of bounds (${size.x}x${size.y}x${size.z})`,
      );
    }

    const stateIdx = toNum(entry.state, -1);
    if (!Number.isSafeInteger(stateIdx) || stateIdx < 0 || stateIdx >= selectedPalette.length) {
      throw new RangeError(
        `Invalid Structure .nbt blocks[${bi}] state ${stateIdx} out of palette range 0..${selectedPalette.length - 1}`,
      );
    }

    const vIdx = voxelIndex(bx, by, bz, size);
    const spec = selectedPalette[stateIdx]!;
    paletteIndices[vIdx] = stateIdx;
    presence[vIdx] = isCanonicalAirBlockId(spec.blockId) ? VoxelPresence.AIR : VoxelPresence.BLOCK;

    if (entry.nbt && typeof entry.nbt === "object" && !Array.isArray(entry.nbt)) {
      const cloned = deepCloneNbt(entry.nbt) as Record<string, unknown>;
      if (typeof cloned.id !== "string" || cloned.id.length === 0) {
        cloned.id = spec.blockId;
      }
      cloned.x = new NBT.Int32(bx);
      cloned.y = new NBT.Int32(by);
      cloned.z = new NBT.Int32(bz);
      const meta = desensitizeBlockEntity(cloned, snapshot);
      blockEntities.push({ pos: meta.pos, meta, rawNbt: cloned });
    }
  }

  const rawEntities = Array.isArray(root.entities) ? (root.entities as Record<string, unknown>[]) : [];
  const entities: Array<{
    readonly meta: DesensitizedEntityMeta;
    readonly rawNbt: unknown;
  }> = [];

  for (let ei = 0; ei < rawEntities.length; ei++) {
    const entry = rawEntities[ei];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rawNbtObj =
      entry.nbt && typeof entry.nbt === "object" && !Array.isArray(entry.nbt)
        ? (deepCloneNbt(entry.nbt) as Record<string, unknown>)
        : {};
    const rawPos = Array.isArray(entry.pos)
      ? entry.pos
      : Array.isArray(rawNbtObj.Pos)
        ? rawNbtObj.Pos
        : [0, 0, 0];
    rawNbtObj.Pos = [toNum(rawPos[0]), toNum(rawPos[1]), toNum(rawPos[2])];
    if (typeof rawNbtObj.id !== "string" || rawNbtObj.id.length === 0) {
      rawNbtObj.id = "minecraft:unknown";
    }
    const meta = normalizeEntityFromFirstCorner(rawNbtObj, { x: 0, y: 0, z: 0 });
    entities.push({ meta, rawNbt: rawNbtObj });
  }

  const regionName = options.regionName ?? "Structure";
  const frameMetadata: Record<string, unknown> = {};
  if (paletteCount > 1) {
    frameMetadata.__renoblockStructurePalettes = allPalettes.map((pal) => [...pal]);
    frameMetadata.__renoblockSelectedPaletteIndex = paletteIndex;
  }

  const originalFrame: OriginalSchematicFrame = {
    format: "nbt",
    sourceDataVersion: dataVersion,
    paletteCount,
    regionName,
    sourceRegionCount: 1,
    sourceRegionNames: [regionName],
    originalPosition: { x: 0, y: 0, z: 0 },
    originalSignedSize: size,
    negativeShift: { x: 0, y: 0, z: 0 },
    ...(Object.keys(frameMetadata).length > 0 ? { metadata: frameMetadata } : {}),
  };

  const versionCtx = getVersionContext(dataVersion);
  const sidecar: RawNbtSidecar = {
    blockEntities,
    entities,
    pendingBlockTicks: [],
    pendingFluidTicks: [],
  };

  return {
    edition: versionCtx.edition,
    versionId: versionCtx.versionId,
    dataVersion,
    size,
    palette: selectedPalette,
    presence,
    paletteIndices,
    originalFrame,
    sidecar,
  };
}

/**
 * Writes a `CanonicalVoxelIR` to Vanilla Structure `.nbt` format.
 * Preserves sparse semantics: omits `VoxelPresence.UNSET`/`SKIP`, explicitly writes `VoxelPresence.AIR` & `BLOCK`
 * (attaching matching block entity `nbt`), preserves multi-palette `palettes[]` when unmodified, and enforces
 * `checkBlueprintExportCompatibility(ir, "nbt")` unless `allowFormatLossyFields: true`.
 */
export async function writeStructureNbt(
  ir: CanonicalVoxelIR,
  options: WriteStructureNbtOptions = {},
): Promise<Uint8Array> {
  assertBlueprintExportCompatible(ir, "nbt", {
    ...(options.allowFormatLossyFields !== undefined
      ? { allowFormatLossyFields: options.allowFormatLossyFields }
      : {}),
  });

  assertValidVolumeBudget(ir.size, HARD_MAX_VOXELS, "writeStructureNbt");

  const beByPos = new Map<string, Record<string, unknown>>();
  for (const be of ir.sidecar.blockEntities) {
    const cloned = deepCloneNbt(be.rawNbt) as Record<string, unknown>;
    delete cloned.x;
    delete cloned.y;
    delete cloned.z;
    if (typeof cloned.id !== "string" || cloned.id.length === 0) {
      cloned.id = be.meta.id;
    }
    beByPos.set(posKey(be.pos.x, be.pos.y, be.pos.z), cloned);
  }

  // Check if preserved multi-palette array can be written back losslessly with exact index alignment
  const prevMeta = (ir.originalFrame.metadata ?? {}) as Record<string, unknown>;
  const savedPalettes = Array.isArray(prevMeta.__renoblockStructurePalettes)
    ? (prevMeta.__renoblockStructurePalettes as readonly (readonly BlockStateSpec[])[])
    : undefined;
  const savedSelectedIdx =
    typeof prevMeta.__renoblockSelectedPaletteIndex === "number"
      ? prevMeta.__renoblockSelectedPaletteIndex
      : 0;

  let canPreserveMultiPalette = false;
  if (
    savedPalettes &&
    savedPalettes.length > 1 &&
    savedSelectedIdx >= 0 &&
    savedSelectedIdx < savedPalettes.length
  ) {
    const origSelected = savedPalettes[savedSelectedIdx]!;
    canPreserveMultiPalette = true;
    for (let i = 0; i < ir.presence.length; i++) {
      const pres = ir.presence[i]!;
      if (pres === VoxelPresence.UNSET || pres === VoxelPresence.SKIP) continue;
      const pIdx = ir.paletteIndices[i]!;
      const curSpec = ir.palette[pIdx];
      const origSpec = origSelected[pIdx];
      if (!curSpec || !origSpec || curSpec.stateStr !== origSpec.stateStr) {
        canPreserveMultiPalette = false;
        break;
      }
    }
  }

  const usedPalette: BlockStateSpec[] = [];
  const stateToIdx = new Map<string, number>();
  const intern = (spec: BlockStateSpec): number => {
    const existing = stateToIdx.get(spec.stateStr);
    if (existing !== undefined) return existing;
    const idx = usedPalette.length;
    if (idx >= MAX_LITEMATIC_PALETTE_LENGTH) {
      throw new RangeError(
        `PALETTE_LIMIT_EXCEEDED: Exported Structure .nbt palette exceeds Uint16 limit (${MAX_LITEMATIC_PALETTE_LENGTH})`,
      );
    }
    usedPalette.push(spec);
    stateToIdx.set(spec.stateStr, idx);
    return idx;
  };

  const canonicalAirSpec = makeBlockState("minecraft:air");
  const blocksNbt: Array<Record<string, unknown>> = [];

  for (let y = 0; y < ir.size.y; y++) {
    for (let z = 0; z < ir.size.z; z++) {
      for (let x = 0; x < ir.size.x; x++) {
        const idx = voxelIndex(x, y, z, ir.size);
        const pres = ir.presence[idx]!;
        if (pres === VoxelPresence.UNSET || pres === VoxelPresence.SKIP) {
          // Sparse omission — UNSET/SKIP is NEVER written as AIR!
          continue;
        }

        let outStateIdx: number;
        if (canPreserveMultiPalette) {
          outStateIdx = ir.paletteIndices[idx]!;
        } else if (pres === VoxelPresence.AIR) {
          const curSpec = ir.palette[ir.paletteIndices[idx]!];
          outStateIdx = intern(curSpec && isCanonicalAirBlockId(curSpec.blockId) ? curSpec : canonicalAirSpec);
        } else {
          const spec = ir.palette[ir.paletteIndices[idx]!];
          if (!spec) {
            throw new RangeError(
              `Corrupt IR palette index ${ir.paletteIndices[idx]} >= palette length ${ir.palette.length} at (${x},${y},${z})`,
            );
          }
          outStateIdx = intern(spec);
        }

        const blockEntry: Record<string, unknown> = {
          pos: [new NBT.Int32(x), new NBT.Int32(y), new NBT.Int32(z)],
          state: new NBT.Int32(outStateIdx),
        };
        if (pres === VoxelPresence.BLOCK) {
          const beNbt = beByPos.get(posKey(x, y, z));
          if (beNbt) blockEntry.nbt = deepCloneNbt(beNbt);
        }
        blocksNbt.push(blockEntry);
      }
    }
  }

  const entitiesNbt = ir.sidecar.entities.map((ent) => {
    const raw = deepCloneNbt(ent.rawNbt) as Record<string, unknown>;
    return {
      pos: [ent.meta.pos.x, ent.meta.pos.y, ent.meta.pos.z],
      blockPos: [
        new NBT.Int32(ent.meta.anchor.pos.x),
        new NBT.Int32(ent.meta.anchor.pos.y),
        new NBT.Int32(ent.meta.anchor.pos.z),
      ],
      nbt: raw,
    };
  });

  const rootNbt: Record<string, unknown> = {
    size: [new NBT.Int32(ir.size.x), new NBT.Int32(ir.size.y), new NBT.Int32(ir.size.z)],
    entities: entitiesNbt,
    blocks: blocksNbt,
    ...(canPreserveMultiPalette && savedPalettes
      ? {
          palettes: savedPalettes.map((pal) => pal.map((spec) => serializePaletteSpec(spec))),
        }
      : {
          palette: usedPalette.map((spec) => serializePaletteSpec(spec)),
        }),
    DataVersion: new NBT.Int32(ir.dataVersion),
  };

  const rawBytes = await NBT.write(rootNbt as unknown as NBT.RootTagLike, {
    endian: "big",
    compression: null,
    bedrockLevel: false,
    rootName: "",
  });

  return options.compress === false ? rawBytes : gzipCompress(rawBytes);
}
