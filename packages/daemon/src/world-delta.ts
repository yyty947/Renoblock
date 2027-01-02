import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  chunkKey,
  makeBlockState,
  normalizeDimensionId,
  parseChunkKey,
  parseStateStr,
  posKey,
  VoxelPresence,
  voxelIndex,
  type BlockStateSpec,
  type CanonicalVoxelIR,
  type ChunkCoord,
  type DimensionId,
  type Vec3,
  type WorldDeltaEntry,
  type WorldDeltaLayerSummary,
} from "@renoblock/contracts";
import { assertPathInside, atomicWriteJson } from "./paths.js";

export interface DimensionWorldDelta {
  readonly dimensionId: DimensionId;
  baseRevision: number;
  updatedAtIso: string;
  /** Keyed by world-absolute `"x,y,z"` integer coordinates. */
  readonly entries: Map<string, WorldDeltaEntry>;
  /** Derived `"cx,cz"` keys for all chunks containing at least one delta entry. */
  readonly touchedChunks: Set<string>;
}

export interface WorldDeltaStore {
  readonly byDimension: Map<DimensionId, DimensionWorldDelta>;
}

interface PersistedDimensionWorldDeltaFile {
  readonly schemaVersion: 1;
  readonly dimensionId: DimensionId;
  readonly baseRevision: number;
  readonly updatedAtIso: string;
  readonly entries: readonly WorldDeltaEntry[];
}

function floorDiv(n: number, d: number): number {
  return Math.floor(n / d);
}

function compareChunkCoords(a: ChunkCoord, b: ChunkCoord): number {
  return a.cx - b.cx || a.cz - b.cz;
}

function compareWorldDeltaEntries(a: WorldDeltaEntry, b: WorldDeltaEntry): number {
  return a.y - b.y || a.z - b.z || a.x - b.x;
}

function rebuildTouchedChunks(dimDelta: DimensionWorldDelta): void {
  dimDelta.touchedChunks.clear();
  for (const entry of dimDelta.entries.values()) {
    dimDelta.touchedChunks.add(chunkKey(floorDiv(entry.x, 16), floorDiv(entry.z, 16)));
  }
}

export function createEmptyWorldDeltaStore(): WorldDeltaStore {
  return { byDimension: new Map() };
}

export function getOrCreateDimensionDelta(
  deltaStore: WorldDeltaStore,
  dim: DimensionId | string,
): DimensionWorldDelta {
  const normDim = normalizeDimensionId(String(dim));
  let cur = deltaStore.byDimension.get(normDim);
  if (!cur) {
    cur = {
      dimensionId: normDim,
      baseRevision: 1,
      updatedAtIso: new Date().toISOString(),
      entries: new Map(),
      touchedChunks: new Set(),
    };
    deltaStore.byDimension.set(normDim, cur);
  }
  return cur;
}

export function getDimensionDeltaSlug(dim: DimensionId | string): string {
  const normDim = normalizeDimensionId(String(dim));
  return normDim.replace(/[^a-z0-9_.-]/gi, "__");
}

export function getWorldDeltaDir(projectDir: string): string {
  return assertPathInside(projectDir, path.join(projectDir, "world_delta"));
}

export function getWorldDeltaFilePath(projectDir: string, dim: DimensionId | string): string {
  const slug = getDimensionDeltaSlug(dim);
  return assertPathInside(projectDir, path.join(projectDir, "world_delta", `${slug}.json`));
}

export function loadWorldDeltaStore(projectDir: string): WorldDeltaStore {
  const store = createEmptyWorldDeltaStore();
  const dir = getWorldDeltaDir(projectDir);
  if (!fs.existsSync(dir)) return store;
  let files: fs.Dirent[];
  try {
    files = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return store;
  }
  for (const ent of files) {
    if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
    const full = path.join(dir, ent.name);
    try {
      const parsed = JSON.parse(fs.readFileSync(full, "utf8")) as Partial<PersistedDimensionWorldDeltaFile>;
      if (parsed?.schemaVersion !== 1 || typeof parsed.dimensionId !== "string" || !Array.isArray(parsed.entries)) {
        continue;
      }
      const normDim = normalizeDimensionId(parsed.dimensionId);
      const dimDelta = getOrCreateDimensionDelta(store, normDim);
      dimDelta.baseRevision = typeof parsed.baseRevision === "number" ? parsed.baseRevision : 1;
      dimDelta.updatedAtIso =
        typeof parsed.updatedAtIso === "string" ? parsed.updatedAtIso : new Date().toISOString();
      for (const raw of parsed.entries) {
        if (
          !raw ||
          typeof raw.x !== "number" ||
          typeof raw.y !== "number" ||
          typeof raw.z !== "number" ||
          typeof raw.groupId !== "string"
        ) {
          continue;
        }
        const wx = Math.trunc(raw.x);
        const wy = Math.trunc(raw.y);
        const wz = Math.trunc(raw.z);
        const prev = raw.prevStateStr === null ? null : String(raw.prevStateStr);
        const next = raw.nextStateStr === null ? null : String(raw.nextStateStr);
        if (prev === next) continue;
        dimDelta.entries.set(posKey(wx, wy, wz), {
          x: wx,
          y: wy,
          z: wz,
          prevStateStr: prev,
          nextStateStr: next,
          groupId: raw.groupId,
        });
      }
      rebuildTouchedChunks(dimDelta);
    } catch {
      // Skip malformed sidecar cleanly
    }
  }
  return store;
}

export async function saveWorldDeltaDimension(
  projectDir: string,
  deltaStore: WorldDeltaStore,
  dim: DimensionId | string,
): Promise<void> {
  const normDim = normalizeDimensionId(String(dim));
  const filePath = getWorldDeltaFilePath(projectDir, normDim);
  const dimDelta = deltaStore.byDimension.get(normDim);
  if (!dimDelta || dimDelta.entries.size === 0) {
    if (fs.existsSync(filePath)) {
      fs.rmSync(filePath, { force: true });
    }
    return;
  }
  const entries = [...dimDelta.entries.values()].sort(compareWorldDeltaEntries);
  const payload: PersistedDimensionWorldDeltaFile = {
    schemaVersion: 1,
    dimensionId: normDim,
    baseRevision: dimDelta.baseRevision,
    updatedAtIso: dimDelta.updatedAtIso,
    entries,
  };
  await atomicWriteJson(filePath, payload);
}

/**
 * Deterministic world-absolute sparse delta merge:
 * - Translates each change by `windowOrigin` (`wx = windowOrigin.x + e.x`, etc.).
 * - Overwrites same-coordinate entries while STRICTLY preserving original `prevStateStr` from first touch.
 * - Automatically prunes no-op entries whenever `nextStateStr === original prevStateStr`.
 */
export function mergeWindowPatchIntoWorldDelta(
  deltaStore: WorldDeltaStore,
  dim: DimensionId | string,
  windowOrigin: Vec3,
  netChanges: readonly WorldDeltaEntry[],
  opts?: { readonly baseRevision?: number },
): {
  readonly mergedCount: number;
  readonly removedNoOpCount: number;
  readonly totalEntries: number;
  readonly summary: WorldDeltaLayerSummary;
} {
  const normDim = normalizeDimensionId(String(dim));
  const dimDelta = getOrCreateDimensionDelta(deltaStore, normDim);
  const ox = Math.trunc(windowOrigin.x);
  const oy = Math.trunc(windowOrigin.y);
  const oz = Math.trunc(windowOrigin.z);

  let mergedCount = 0;
  let removedNoOpCount = 0;

  for (const ch of netChanges) {
    const wx = ox + Math.trunc(ch.x);
    const wy = oy + Math.trunc(ch.y);
    const wz = oz + Math.trunc(ch.z);
    const key = posKey(wx, wy, wz);
    const existing = dimDelta.entries.get(key);

    if (existing) {
      if (ch.nextStateStr === existing.prevStateStr) {
        dimDelta.entries.delete(key);
        removedNoOpCount++;
      } else {
        dimDelta.entries.set(key, {
          x: wx,
          y: wy,
          z: wz,
          prevStateStr: existing.prevStateStr, // Strictly preserve original disk baseline!
          nextStateStr: ch.nextStateStr,
          groupId: ch.groupId,
        });
        mergedCount++;
      }
    } else {
      if (ch.nextStateStr === ch.prevStateStr) {
        continue;
      }
      dimDelta.entries.set(key, {
        x: wx,
        y: wy,
        z: wz,
        prevStateStr: ch.prevStateStr,
        nextStateStr: ch.nextStateStr,
        groupId: ch.groupId,
      });
      mergedCount++;
    }
  }

  if (opts?.baseRevision !== undefined) {
    dimDelta.baseRevision = opts.baseRevision;
  }
  dimDelta.updatedAtIso = new Date().toISOString();
  rebuildTouchedChunks(dimDelta);

  return {
    mergedCount,
    removedNoOpCount,
    totalEntries: dimDelta.entries.size,
    summary: summarizeWorldDelta(deltaStore, normDim),
  };
}

/**
 * Extracts exact window-local `WorldDeltaEntry[]` net changes between a window's `baseIr` and
 * materialized `nextIr` (accounting for `baseOffset`). Suitable for passing directly into
 * `mergeWindowPatchIntoWorldDelta(deltaStore, dim, windowOrigin, changes)`.
 */
export function extractNetWorldDeltaChangesFromIr(
  baseIr: CanonicalVoxelIR,
  nextIr: CanonicalVoxelIR,
  baseOffset: Vec3 = { x: 0, y: 0, z: 0 },
  opts?: {
    readonly groupIdByPosKey?: ReadonlyMap<string, string>;
    readonly defaultGroupId?: string;
  },
): WorldDeltaEntry[] {
  const defaultGroupId = opts?.defaultGroupId ?? "renovation";
  const groupIdByPosKey = opts?.groupIdByPosKey;
  const minX = Math.min(0, -baseOffset.x);
  const minY = Math.min(0, -baseOffset.y);
  const minZ = Math.min(0, -baseOffset.z);
  const maxX = Math.max(baseIr.size.x - 1, nextIr.size.x - 1 - baseOffset.x);
  const maxY = Math.max(baseIr.size.y - 1, nextIr.size.y - 1 - baseOffset.y);
  const maxZ = Math.max(baseIr.size.z - 1, nextIr.size.z - 1 - baseOffset.z);

  const readState = (ir: CanonicalVoxelIR, x: number, y: number, z: number): string | null => {
    if (x < 0 || y < 0 || z < 0 || x >= ir.size.x || y >= ir.size.y || z >= ir.size.z) {
      return null;
    }
    const idx = voxelIndex(x, y, z, ir.size);
    if (ir.presence[idx] !== VoxelPresence.BLOCK) return null;
    const spec = ir.palette[ir.paletteIndices[idx]!];
    if (!spec || spec.blockId === "minecraft:air" || spec.blockId === "minecraft:cave_air" || spec.blockId === "minecraft:void_air") {
      return null;
    }
    return spec.stateStr;
  };

  const out: WorldDeltaEntry[] = [];
  for (let y = minY; y <= maxY; y++) {
    for (let z = minZ; z <= maxZ; z++) {
      for (let x = minX; x <= maxX; x++) {
        const prevStateStr = readState(baseIr, x, y, z);
        const nextStateStr = readState(nextIr, x + baseOffset.x, y + baseOffset.y, z + baseOffset.z);
        if (prevStateStr === nextStateStr) continue;
        const gid = groupIdByPosKey?.get(posKey(x, y, z)) ?? defaultGroupId;
        out.push({
          x,
          y,
          z,
          prevStateStr,
          nextStateStr,
          groupId: gid,
        });
      }
    }
  }
  return out;
}

/**
 * Builds a `ReadonlyMap<string, string | null>` (`"x,y,z"` -> `nextStateStr`) ready to pass
 * straight into `renderWorldMapTile({ uncommittedDeltas })`.
 */
export function buildUncommittedDeltaMapForDimension(
  deltaStore: WorldDeltaStore,
  dim: DimensionId | string,
  enabledGroupIds?: ReadonlySet<string> | readonly string[],
): ReadonlyMap<string, string | null> {
  const normDim = normalizeDimensionId(String(dim));
  const dimDelta = deltaStore.byDimension.get(normDim);
  const out = new Map<string, string | null>();
  if (!dimDelta || dimDelta.entries.size === 0) return out;

  const filterSet: ReadonlySet<string> | null =
    enabledGroupIds === undefined
      ? null
      : enabledGroupIds instanceof Set
        ? enabledGroupIds
        : new Set(enabledGroupIds);

  for (const [k, entry] of dimDelta.entries) {
    if (filterSet && !filterSet.has(entry.groupId)) continue;
    out.set(k, entry.nextStateStr);
  }
  return out;
}

export function findUncommittedInChunks(
  deltaStore: WorldDeltaStore,
  dim: DimensionId | string,
  chunks: readonly (ChunkCoord | string)[],
): {
  readonly affectedChunks: readonly ChunkCoord[];
  readonly affectedVoxelCount: number;
  readonly affectedGroupIds: readonly string[];
  readonly entries: readonly WorldDeltaEntry[];
} {
  const normDim = normalizeDimensionId(String(dim));
  const dimDelta = deltaStore.byDimension.get(normDim);
  if (!dimDelta || dimDelta.entries.size === 0 || chunks.length === 0) {
    return { affectedChunks: [], affectedVoxelCount: 0, affectedGroupIds: [], entries: [] };
  }

  const targetChunkKeys = new Set<string>();
  for (const c of chunks) {
    if (typeof c === "string") {
      const p = parseChunkKey(c);
      if (p) targetChunkKeys.add(chunkKey(p.cx, p.cz));
    } else if (c && Number.isFinite(c.cx) && Number.isFinite(c.cz)) {
      targetChunkKeys.add(chunkKey(Math.trunc(c.cx), Math.trunc(c.cz)));
    }
  }

  const affectedChunkKeys = new Set<string>();
  const affectedGroupIds = new Set<string>();
  const entries: WorldDeltaEntry[] = [];

  for (const entry of dimDelta.entries.values()) {
    const ck = chunkKey(floorDiv(entry.x, 16), floorDiv(entry.z, 16));
    if (!targetChunkKeys.has(ck)) continue;
    affectedChunkKeys.add(ck);
    affectedGroupIds.add(entry.groupId);
    entries.push(entry);
  }

  const affectedChunks = [...affectedChunkKeys]
    .map((k) => parseChunkKey(k)!)
    .sort(compareChunkCoords);

  return {
    affectedChunks,
    affectedVoxelCount: entries.length,
    affectedGroupIds: [...affectedGroupIds].sort(),
    entries: entries.sort(compareWorldDeltaEntries),
  };
}

export function revertWorldDeltaChunks(
  deltaStore: WorldDeltaStore,
  dim: DimensionId | string,
  chunks: readonly (ChunkCoord | string)[],
): {
  readonly removedCount: number;
  readonly remainingCount: number;
  readonly summary: WorldDeltaLayerSummary;
} {
  const normDim = normalizeDimensionId(String(dim));
  const dimDelta = deltaStore.byDimension.get(normDim);
  if (!dimDelta || dimDelta.entries.size === 0 || chunks.length === 0) {
    return {
      removedCount: 0,
      remainingCount: dimDelta?.entries.size ?? 0,
      summary: summarizeWorldDelta(deltaStore, normDim),
    };
  }

  const targetChunkKeys = new Set<string>();
  for (const c of chunks) {
    if (typeof c === "string") {
      const p = parseChunkKey(c);
      if (p) targetChunkKeys.add(chunkKey(p.cx, p.cz));
    } else if (c && Number.isFinite(c.cx) && Number.isFinite(c.cz)) {
      targetChunkKeys.add(chunkKey(Math.trunc(c.cx), Math.trunc(c.cz)));
    }
  }

  let removedCount = 0;
  for (const [k, entry] of dimDelta.entries) {
    const ck = chunkKey(floorDiv(entry.x, 16), floorDiv(entry.z, 16));
    if (targetChunkKeys.has(ck)) {
      dimDelta.entries.delete(k);
      removedCount++;
    }
  }

  if (removedCount > 0) {
    dimDelta.updatedAtIso = new Date().toISOString();
    rebuildTouchedChunks(dimDelta);
  }

  return {
    removedCount,
    remainingCount: dimDelta.entries.size,
    summary: summarizeWorldDelta(deltaStore, normDim),
  };
}

export function summarizeWorldDelta(
  deltaStore: WorldDeltaStore,
  dim: DimensionId | string,
): WorldDeltaLayerSummary {
  const normDim = normalizeDimensionId(String(dim));
  const dimDelta = deltaStore.byDimension.get(normDim);
  if (!dimDelta || dimDelta.entries.size === 0) {
    return {
      dimensionId: normDim,
      changedVoxelCount: 0,
      touchedChunks: [],
      touchedRegionFiles: [],
      groupIds: [],
    };
  }

  const touchedChunks = [...dimDelta.touchedChunks]
    .map((k) => parseChunkKey(k)!)
    .filter(Boolean)
    .sort(compareChunkCoords);

  const regionFiles = new Set<string>();
  for (const c of touchedChunks) {
    const rx = floorDiv(c.cx, 32);
    const rz = floorDiv(c.cz, 32);
    regionFiles.add(`r.${rx}.${rz}.mca`);
  }

  const groupIds = new Set<string>();
  for (const entry of dimDelta.entries.values()) {
    groupIds.add(entry.groupId);
  }

  return {
    dimensionId: normDim,
    changedVoxelCount: dimDelta.entries.size,
    touchedChunks,
    touchedRegionFiles: [...regionFiles].sort(),
    groupIds: [...groupIds].sort(),
  };
}

export function computeWorldDeltaDigest(
  deltaStore: WorldDeltaStore,
  dim: DimensionId | string,
  enabledGroupIds?: ReadonlySet<string> | readonly string[],
): string {
  const map = buildUncommittedDeltaMapForDimension(deltaStore, dim, enabledGroupIds);
  if (map.size === 0) return "none";
  const keys = [...map.keys()].sort();
  const h = crypto.createHash("sha256");
  for (const k of keys) {
    h.update(k);
    h.update("=");
    h.update(map.get(k) ?? "<air>");
    h.update("\n");
  }
  return h.digest("hex").slice(0, 16);
}

/**
 * Overlays active uncommitted `WorldDelta` entries onto an extracted live window IR in-place-copy
 * so 3D scene/pick/smart-select immediately reflects pending multi-window edits.
 */
export function applyWorldDeltaOverlayToIr(
  ir: CanonicalVoxelIR,
  windowOrigin: Vec3,
  deltaStore: WorldDeltaStore,
  dim: DimensionId | string,
  enabledGroupIds?: ReadonlySet<string> | readonly string[],
): { readonly ir: CanonicalVoxelIR; readonly appliedCount: number } {
  const normDim = normalizeDimensionId(String(dim));
  const dimDelta = deltaStore.byDimension.get(normDim);
  if (!dimDelta || dimDelta.entries.size === 0) {
    return { ir, appliedCount: 0 };
  }

  const filterSet: ReadonlySet<string> | null =
    enabledGroupIds === undefined
      ? null
      : enabledGroupIds instanceof Set
        ? enabledGroupIds
        : new Set(enabledGroupIds);

  const ox = Math.trunc(windowOrigin.x);
  const oy = Math.trunc(windowOrigin.y);
  const oz = Math.trunc(windowOrigin.z);

  const matching: Array<{ readonly idx: number; readonly nextStateStr: string | null }> = [];
  for (const entry of dimDelta.entries.values()) {
    if (filterSet && !filterSet.has(entry.groupId)) continue;
    const lx = entry.x - ox;
    const ly = entry.y - oy;
    const lz = entry.z - oz;
    if (
      lx < 0 || ly < 0 || lz < 0 ||
      lx >= ir.size.x || ly >= ir.size.y || lz >= ir.size.z
    ) {
      continue;
    }
    matching.push({
      idx: voxelIndex(lx, ly, lz, ir.size),
      nextStateStr: entry.nextStateStr,
    });
  }

  if (matching.length === 0) {
    return { ir, appliedCount: 0 };
  }

  const palette: BlockStateSpec[] = [...ir.palette];
  const paletteMap = new Map<string, number>();
  for (let i = 0; i < palette.length; i++) {
    paletteMap.set(palette[i]!.stateStr, i);
  }
  const internState = (spec: BlockStateSpec): number => {
    const existing = paletteMap.get(spec.stateStr);
    if (existing !== undefined) return existing;
    const idx = palette.length;
    palette.push(spec);
    paletteMap.set(spec.stateStr, idx);
    return idx;
  };

  const airIdx = internState(makeBlockState("minecraft:air"));
  const presence = new Uint8Array(ir.presence);
  const paletteIndices = new Uint16Array(ir.paletteIndices);

  for (const m of matching) {
    if (m.nextStateStr === null) {
      presence[m.idx] = VoxelPresence.AIR;
      paletteIndices[m.idx] = airIdx;
    } else {
      const spec = parseStateStr(m.nextStateStr);
      if (
        spec.blockId === "minecraft:air" ||
        spec.blockId === "minecraft:cave_air" ||
        spec.blockId === "minecraft:void_air"
      ) {
        presence[m.idx] = VoxelPresence.AIR;
        paletteIndices[m.idx] = airIdx;
      } else {
        presence[m.idx] = VoxelPresence.BLOCK;
        paletteIndices[m.idx] = internState(spec);
      }
    }
  }

  return {
    ir: {
      ...ir,
      palette,
      presence,
      paletteIndices,
    },
    appliedCount: matching.length,
  };
}
