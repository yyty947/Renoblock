import {
  coordsFromIndex,
  normalizeDimensionId,
  PermissionCode,
  posKey,
  voxelIndex,
  VoxelPresence,
  type BaseAnalysisSnapshot,
  type BlockStateSpec,
  type CanonicalVoxelIR,
  type CardinalDir,
  type CheckFinding,
  type DefectFingerprint,
  type DeliveryBom,
  type DimensionId,
  type HorizontalDir,
  type PaletteMetricsSummary,
  type Vec3,
  type VerifyAndDeliveryReport,
} from "@renoblock/contracts";
import {
  getBlockPhysics,
  isCanonicalAirBlockId,
  loadVersionSnapshotOrFallbackReadOnly,
  type McVersionSnapshot,
} from "@renoblock/io";
import {
  areRailsPortConnected,
  getAttachmentSupportRequirement,
  getHangingEntityFootprint,
  getHumanLabelForRule,
  isActiveRailBlockId,
  isAnyRailBlockId,
  isFullGlassBlock,
  isProtectedFunctionalBlock,
  isRedstoneComponent,
} from "./locks.js";

const DIRS6: readonly [number, number, number][] = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
];

const DIR_VEC: Readonly<Record<CardinalDir, readonly [number, number, number]>> = {
  north: [0, 0, -1], south: [0, 0, 1], east: [1, 0, 0], west: [-1, 0, 0], up: [0, 1, 0], down: [0, -1, 0],
};

function makeFingerprint(ruleId: string, pos: Vec3, causeSignature: string): DefectFingerprint {
  return `${ruleId}|${posKey(pos.x, pos.y, pos.z)}|${causeSignature}`;
}

/**
 * Pure-TS 3D 16-bucket descending light-level propagation (P1-11, 1.18–26.x exact emission + lightBlock attenuation).
 * Expands from light level 15 down to 2 so every voxel settles at its exact maximum light level in one pass
 * with ZERO fixed queue-size truncation (even in multi-source corridors!).
 */
export function computeBlockLight3D(
  ir: CanonicalVoxelIR,
  snapshot: McVersionSnapshot = loadVersionSnapshotOrFallbackReadOnly(ir.dataVersion),
): Uint8Array {
  const { size, presence, palette, paletteIndices } = ir;
  const vol = size.x * size.y * size.z;
  const light = new Uint8Array(vol);
  const lightBlock = new Uint8Array(vol);
  const buckets: number[][] = Array.from({ length: 16 }, () => []);

  const palLen = palette.length;
  const palLightBlock = new Uint8Array(palLen);
  const palLightEmit = new Uint8Array(palLen);
  for (let p = 0; p < palLen; p++) {
    const phys = getBlockPhysics(snapshot, palette[p]!);
    palLightBlock[p] = phys.lightBlock;
    palLightEmit[p] = phys.lightEmission;
  }

  for (let i = 0; i < vol; i++) {
    const pres = presence[i]!;
    if (pres === VoxelPresence.BLOCK) {
      const pi = paletteIndices[i]!;
      lightBlock[i] = palLightBlock[pi]!;
      const emit = palLightEmit[pi]!;
      if (emit > 0) {
        const clampedEmit = emit > 15 ? 15 : emit;
        light[i] = clampedEmit;
        buckets[clampedEmit]!.push(i);
      }
    } else if (pres !== VoxelPresence.AIR) {
      // P0-01: UNSET/SKIP is conservatively opaque so light never propagates through unknown coverage
      lightBlock[i] = 15;
    }
  }

  const sx = size.x;
  const sz = size.z;
  const sy = size.y;
  const layer = sx * sz;
  for (let level = 15; level >= 2; level--) {
    const bucket = buckets[level]!;
    for (let bi = 0; bi < bucket.length; bi++) {
      const cur = bucket[bi]!;
      if (light[cur] !== level) continue; // Already superseded by a higher light level
      const y = Math.floor(cur / layer);
      const rem = cur - y * layer;
      const z = Math.floor(rem / sx);
      const x = rem - z * sx;
      for (let d = 0; d < 6; d++) {
        const dir = DIRS6[d]!;
        const nx = x + dir[0], ny = y + dir[1], nz = z + dir[2];
        if (nx < 0 || ny < 0 || nz < 0 || nx >= sx || ny >= sy || nz >= sz) continue;
        const ni = ny * layer + nz * sx + nx;
        const lb = lightBlock[ni]!;
        const atten = lb > 1 ? lb : 1;
        if (atten >= 15) continue;
        const nextL = level - atten;
        if (nextL > light[ni]!) {
          light[ni] = nextL;
          if (nextL >= 2) buckets[nextL]!.push(ni);
        }
      }
    }
    bucket.length = 0;
  }
  return light;
}

export interface DarkSpotDimensionOptions {
  readonly dimensionId?: DimensionId | string;
  readonly hasSkyLight?: boolean;
}

const RENOBLOCK_WORLD_EXTRACT_DESC_RE = /^Read-only world extract \(([^)]+)\)$/;

/**
 * Resolves effective skylight availability consistently across `computeSkyColumnLight`,
 * `computeSpawnableDarkSpots`, and `auditSurvival` (World-Audit A):
 * - Explicit `opts.hasSkyLight` takes precedence.
 * - Explicit `opts.dimensionId` disables skylight for `minecraft:the_nether` & `minecraft:the_end`.
 * - Falls back to Renoblock world-extract dimension provenance in `ir.originalFrame.metadata`
 *   (so Nether/End world projects never split into WebUI `nightOnly` vs AI `enclosed`).
 */
function resolveEffectiveHasSkyLight(
  ir: CanonicalVoxelIR,
  opts?: DarkSpotDimensionOptions,
): boolean {
  if (opts?.hasSkyLight !== undefined) return opts.hasSkyLight;
  let rawDim: string | undefined = opts?.dimensionId;
  if (rawDim === undefined && ir.originalFrame.metadata) {
    const meta = ir.originalFrame.metadata;
    if (typeof meta.dimensionId === "string" && meta.dimensionId.trim().length > 0) {
      rawDim = meta.dimensionId;
    } else if (typeof meta.dimension === "string" && meta.dimension.trim().length > 0) {
      rawDim = meta.dimension;
    } else if (meta.Author === "Renoblock" && typeof meta.Description === "string") {
      const m = RENOBLOCK_WORLD_EXTRACT_DESC_RE.exec(meta.Description.trim());
      if (m?.[1]) rawDim = m[1];
    }
  }
  if (rawDim !== undefined) {
    try {
      const norm = normalizeDimensionId(rawDim);
      if (norm === "minecraft:the_nether" || norm === "minecraft:the_end") return false;
    } catch {
      // Ignore malformed dimension strings and keep skylight enabled by default
    }
  }
  return true;
}

/**
 * 12-line top-down skylight column pass (`0..15`): passes cleanly through glass (`lightBlock === 0`),
 * softly attenuates through water/leaves (`lightBlock === 1`), and drops to `0` under solid roofs.
 * Returns all-zero skylight when `hasSkyLight === false` (e.g. Nether / End).
 */
export function computeSkyColumnLight(
  ir: CanonicalVoxelIR,
  snapshot: McVersionSnapshot = loadVersionSnapshotOrFallbackReadOnly(ir.dataVersion),
  opts?: DarkSpotDimensionOptions,
): Uint8Array {
  const { size, presence, palette, paletteIndices } = ir;
  const sx = size.x, sy = size.y, sz = size.z;
  const layer = sx * sz;
  const skyLight = new Uint8Array(sx * sy * sz);
  if (!resolveEffectiveHasSkyLight(ir, opts)) {
    return skyLight;
  }
  const palLightBlock = new Uint8Array(palette.length);
  for (let p = 0; p < palette.length; p++) {
    palLightBlock[p] = getBlockPhysics(snapshot, palette[p]!).lightBlock;
  }

  for (let z = 0; z < sz; z++) {
    const zOff = z * sx;
    for (let x = 0; x < sx; x++) {
      let sky = 15;
      for (let y = sy - 1; y >= 0; y--) {
        const idx = y * layer + zOff + x;
        if (presence[idx] === VoxelPresence.BLOCK) {
          const atten = palLightBlock[paletteIndices[idx]!]!;
          if (atten >= 15) sky = 0;
          else if (atten > 0) sky = sky > atten ? sky - atten : 0;
        }
        skyLight[idx] = sky;
      }
    }
  }
  return skyLight;
}

export interface SpawnableDarkSpotSet {
  readonly threshold: number; // 1 for dataVersion >= 2860 (1.18+), 8 for <= 1.17
  readonly count: number;
  readonly enclosedCount: number; // skyExposed === 0 (spawns anytime!)
  readonly nightOnlyCount: number; // skyExposed === 1 (spawns at night only; ALWAYS 0 when hasSkyLight === false)
  readonly coords: Int32Array; // packed [fx, fy, fz, ...] floor block coordinates
  readonly skyExposed: Uint8Array; // 1 = night-only, 0 = enclosed
  readonly hasSkyLight?: boolean;
}

/**
 * Uncapped spawnable dark-spot finder for MiniHUD-style 3D overlays (zero 64-item cap, zero edit-only filter!).
 * Returns floor block coordinates `(fx, fy, fz)` where air at `fy+1` and `fy+2` allows mob spawns.
 * Respects `hasSkyLight` / `dimensionId` (World-Audit A): in Nether / End (`hasSkyLight === false`),
 * `nightOnlyCount` is ALWAYS `0` and all spawnable dark spots count under `enclosedCount` / `count`.
 */
export function computeSpawnableDarkSpots(
  ir: CanonicalVoxelIR,
  blockLight: Uint8Array,
  skyLight: Uint8Array,
  snapshot: McVersionSnapshot = loadVersionSnapshotOrFallbackReadOnly(ir.dataVersion),
  opts?: DarkSpotDimensionOptions,
): SpawnableDarkSpotSet {
  const { size, presence, palette, paletteIndices } = ir;
  const sx = size.x, sy = size.y, sz = size.z;
  const layer = sx * sz;
  const threshold = ir.dataVersion >= 2860 ? 1 : 8;
  const effectiveHasSkyLight = resolveEffectiveHasSkyLight(ir, opts);

  const palValidSpawn = new Uint8Array(palette.length);
  for (let p = 0; p < palette.length; p++) {
    palValidSpawn[p] = getBlockPhysics(snapshot, palette[p]!).isValidSpawn ? 1 : 0;
  }

  let cap = 256;
  let coords = new Int32Array(cap * 3);
  let skyExposed = new Uint8Array(cap);
  let count = 0;
  let enclosedCount = 0;
  let nightOnlyCount = 0;

  for (let y = 0; y < sy - 2; y++) {
    const yOff = y * layer;
    for (let z = 0; z < sz; z++) {
      const yzOff = yOff + z * sx;
      for (let x = 0; x < sx; x++) {
        const i = yzOff + x;
        if (presence[i] !== VoxelPresence.BLOCK) continue;
        if (palValidSpawn[paletteIndices[i]!] !== 1) continue;
        const up1 = i + layer;
        const up2 = up1 + layer;
        if (presence[up1] !== VoxelPresence.AIR || presence[up2] !== VoxelPresence.AIR) continue;
        if (blockLight[up1]! >= threshold) continue;

        if (count >= cap) {
          cap *= 2;
          const nextCoords = new Int32Array(cap * 3);
          nextCoords.set(coords);
          coords = nextCoords;
          const nextSky = new Uint8Array(cap);
          nextSky.set(skyExposed);
          skyExposed = nextSky;
        }
        const cOff = count * 3;
        coords[cOff] = x;
        coords[cOff + 1] = y;
        coords[cOff + 2] = z;
        const exposed = effectiveHasSkyLight && skyLight[up1]! > 0 ? 1 : 0;
        skyExposed[count] = exposed;
        if (exposed === 1) nightOnlyCount++;
        else enclosedCount++;
        count++;
      }
    }
  }

  return {
    threshold,
    count,
    enclosedCount,
    nightOnlyCount,
    coords: coords.subarray(0, count * 3),
    skyExposed: skyExposed.subarray(0, count),
    hasSkyLight: effectiveHasSkyLight,
  };
}

function isThinBarrierBlock(blockId: string): boolean {
  return (
    blockId.endsWith("_pane") ||
    blockId === "minecraft:iron_bars" ||
    blockId.endsWith("_wall") ||
    blockId.endsWith("_fence") ||
    blockId === "minecraft:glass" ||
    blockId === "minecraft:tinted_glass" ||
    blockId.endsWith("_stained_glass")
  );
}

function isPassableAirOrDoor(ir: CanonicalVoxelIR, idx: number, snapshot: McVersionSnapshot): boolean {
  const pres = ir.presence[idx]!;
  if (pres === VoxelPresence.AIR) return true;
  if (pres !== VoxelPresence.BLOCK) return false; // P0-01: UNSET/SKIP is NEVER verified walkable air!
  const spec = ir.palette[ir.paletteIndices[idx]!]!;
  if (isThinBarrierBlock(spec.blockId)) return false;
  if (spec.blockId === "minecraft:iron_door") {
    return spec.properties.open === "true";
  }
  if (spec.blockId.endsWith("_door") || spec.blockId.endsWith("_fence_gate") || spec.blockId.endsWith("_carpet") || spec.blockId.includes("torch") || spec.blockId.endsWith("_sign")) {
    return true;
  }
  const phys = getBlockPhysics(snapshot, spec);
  return phys.isAir || (!phys.occludes && !phys.isFaceSturdyUp && !phys.isFluid);
}

/** Computes set of core functional block keys reachable by a 2-tall player walking from exterior perimeter entries (cannot leak through 1-block windows, glass panes, or interior doors!). */
function computeReachableFunctionalKeys(ir: CanonicalVoxelIR, snapshot: McVersionSnapshot): Set<string> {
  const { size, presence, palette, paletteIndices } = ir;
  const vol = size.x * size.y * size.z;
  const visited = new Uint8Array(vol);
  const queue = new Int32Array(vol);
  let qh = 0, qt = 0;

  const isExteriorOpenAir = (idx: number): boolean => {
    const pres = presence[idx]!;
    if (pres === VoxelPresence.AIR) return true;
    if (pres !== VoxelPresence.BLOCK) return false; // P0-01: UNSET/SKIP is NEVER verified exterior air!
    const spec = palette[paletteIndices[idx]!]!;
    if (isThinBarrierBlock(spec.blockId)) return false;
    if (spec.blockId.endsWith("_door") || spec.blockId.endsWith("_fence_gate")) return false;
    const phys = getBlockPhysics(snapshot, spec);
    return phys.isAir || (!phys.occludes && !phys.isFaceSturdyUp && !phys.isFluid);
  };

  const is2TallExteriorAir = (x: number, y: number, z: number): boolean => {
    if (x < 0 || y < 0 || z < 0 || x >= size.x || y + 1 >= size.y || z >= size.z) return false;
    return isExteriorOpenAir(voxelIndex(x, y, z, size)) && isExteriorOpenAir(voxelIndex(x, y + 1, z, size));
  };

  // Flood-fill 2-tall exterior walkable air columns from the 4 horizontal perimeter faces:
  // a 1-block-high window or 2-tall glass pane barrier strictly blocks exteriorAir2Tall from leaking indoors!
  const exteriorAir2Tall = new Uint8Array(vol);
  const airQueue = new Int32Array(vol);
  let aqh = 0, aqt = 0;
  for (let y = 0; y < size.y - 1; y++) {
    for (let z = 0; z < size.z; z++) {
      for (let x = 0; x < size.x; x++) {
        if (x !== 0 && z !== 0 && x !== size.x - 1 && z !== size.z - 1) continue;
        const i = voxelIndex(x, y, z, size);
        if (!exteriorAir2Tall[i] && is2TallExteriorAir(x, y, z)) {
          exteriorAir2Tall[i] = 1;
          airQueue[aqt++] = i;
        }
      }
    }
  }
  while (aqh < aqt) {
    const cur = airQueue[aqh++]!;
    const { x, y, z } = coordsFromIndex(cur, size);
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const) {
      const nx = x + dx, ny = y + dy, nz = z + dz;
      if (nx < 0 || ny < 0 || nz < 0 || nx >= size.x || ny + 1 >= size.y || nz >= size.z) continue;
      const ni = voxelIndex(nx, ny, nz, size);
      if (!exteriorAir2Tall[ni] && is2TallExteriorAir(nx, ny, nz)) {
        exteriorAir2Tall[ni] = 1;
        airQueue[aqt++] = ni;
      }
    }
  }

  const isStandable = (x: number, y: number, z: number): boolean => {
    if (x < 0 || y < 1 || z < 0 || x >= size.x || y + 1 >= size.y || z >= size.z) return false;
    const foot = voxelIndex(x, y, z, size);
    const head = voxelIndex(x, y + 1, z, size);
    const floor = voxelIndex(x, y - 1, z, size);
    if (!isPassableAirOrDoor(ir, foot, snapshot) || !isPassableAirOrDoor(ir, head, snapshot)) return false;
    if (presence[floor] !== VoxelPresence.BLOCK) return false;
    const fp = getBlockPhysics(snapshot, palette[paletteIndices[floor]!]!);
    return !fp.isAir && !fp.isFluid;
  };

  // Seed strictly from:
  // 1) standable cells on the outer perimeter OR inside 2-tall exterior walkable air (handles expandBounds eaves & open archways without entering 1-block windows or glass-sealed doors),
  // 2) verified exterior doors/fence gates directly touching 2-tall exterior walkable air.
  for (let y = 1; y < size.y - 1; y++) {
    for (let z = 0; z < size.z; z++) {
      for (let x = 0; x < size.x; x++) {
        const i = voxelIndex(x, y, z, size);
        const onEdge = x === 0 || z === 0 || x === size.x - 1 || z === size.z - 1;
        const inExteriorOpenAir = exteriorAir2Tall[i] === 1;
        let isExteriorPortalCell = false;
        if (!onEdge && !inExteriorOpenAir && presence[i] === VoxelPresence.BLOCK) {
          const bid = palette[paletteIndices[i]!]!.blockId;
          if (bid.endsWith("_door") || bid.endsWith("_fence_gate")) {
            for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
              const nx = x + dx, nz = z + dz;
              if (nx < 0 || nz < 0 || nx >= size.x || nz >= size.z) continue;
              if (exteriorAir2Tall[voxelIndex(nx, y, nz, size)] === 1) {
                isExteriorPortalCell = true;
                break;
              }
            }
          }
        }
        if ((onEdge || inExteriorOpenAir || isExteriorPortalCell) && isStandable(x, y, z) && !visited[i]) {
          visited[i] = 1;
          queue[qt++] = i;
        }
      }
    }
  }

  const reachableFunc = new Set<string>();
  const isCoreFunc = (id: string) =>
    id.endsWith("chest") || id.endsWith("_bed") || id.endsWith("furnace") || id === "minecraft:enchanting_table";

  while (qh < qt) {
    const cur = queue[qh++]!;
    const { x, y, z } = coordsFromIndex(cur, size);
    // Check adjacent core functional stations within 1-block reach
    for (let dy = -1; dy <= 1; dy++) {
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [0, 0]] as const) {
        const nx = x + dx, ny = y + dy, nz = z + dz;
        if (nx < 0 || ny < 0 || nz < 0 || nx >= size.x || ny >= size.y || nz >= size.z) continue;
        const ni = voxelIndex(nx, ny, nz, size);
        if (presence[ni] === VoxelPresence.BLOCK && isCoreFunc(palette[paletteIndices[ni]!]!.blockId)) {
          reachableFunc.add(posKey(nx, ny, nz));
        }
      }
    }
    // Step horizontally (±1 in Y for stairs/slabs/1-block jumps)
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      for (const dy of [0, 1, -1]) {
        const nx = x + dx, ny = y + dy, nz = z + dz;
        if (!isStandable(nx, ny, nz)) continue;
        const ni = voxelIndex(nx, ny, nz, size);
        if (!visited[ni]) {
          visited[ni] = 1;
          queue[qt++] = ni;
        }
      }
    }
  }
  return reachableFunc;
}

export function collectBaseDefectFingerprints(
  ir: CanonicalVoxelIR,
  snapshot: McVersionSnapshot = loadVersionSnapshotOrFallbackReadOnly(ir.dataVersion),
): Set<DefectFingerprint> {
  const dummySnap: BaseAnalysisSnapshot = {
    baseVolumeHash: "",
    versionPair: { edition: ir.edition, versionId: ir.versionId, targetDataVersion: ir.dataVersion, renderAssetSource: { customPackPaths: [], isProceduralFallback: false } },
    buildProfile: "survival_base",
    palettePolicy: { excludeSurvivalUnobtainable: true, softPenalizeExpensive: true, recycleFirst: true, excludedBlockIds: [], preferredBlockIds: [] },
    permissionMask: new Uint8Array(ir.presence.length),
    baseDefectFingerprints: new Set(),
    availablePaletteByRole: {},
    pins: [],
    skeleton: {
      schemaVer: 1, dataVersion: ir.dataVersion,
      schematicBounds: { min: { x: 0, y: 0, z: 0 }, max: { x: ir.size.x - 1, y: ir.size.y - 1, z: ir.size.z - 1 } },
      activeBuiltBounds: { min: { x: 0, y: 0, z: 0 }, max: { x: ir.size.x - 1, y: ir.size.y - 1, z: ir.size.z - 1 } },
      size: ir.size, verticalTiers: [], clusters: [], smallClusters: [], undergroundVoids: [],
      facades: [], containerSummaries: [], entitySummaries: [], topologyEdges: [],
    },
  };
  const rep = auditSurvival(ir, ir, dummySnap, new Set(), snapshot, { maxSpawnFindings: Number.POSITIVE_INFINITY, scanAllFloating: true });
  const fps = new Set<DefectFingerprint>();
  for (const f of [...rep.offline_checks.new_regressions, ...rep.offline_checks.inherited_warnings, ...rep.offline_checks.advisories]) {
    fps.add(f.fingerprint);
  }
  return fps;
}

export interface AuditSurvivalOptions {
  readonly maxSpawnFindings?: number;
  readonly scanAllFloating?: boolean;
  /** Offset of original baseIr origin (0,0,0) inside expanded editedIr (set automatically by materialize() on expandBounds!). */
  readonly baseOffset?: Vec3;
  /** Optional precomputed `computeBlockLight3D(editedIr)` to avoid redundant 3D BFS work. */
  readonly precomputedBlockLight?: Uint8Array;
  /** Optional user-banned blocklist checked identically across active audit and trialRevertGroup. */
  readonly bannedBlockIds?: readonly string[];
  /** Optional dimension context so Nether / End dark-spot checks disable skylight consistently. */
  readonly dimensionId?: DimensionId | string;
  readonly hasSkyLight?: boolean;
}

/**
 * M0 4-Item Core Survival Audit + BuildProfile-Aware Passability + Construction Defect Advisories (D-14, D-15, D-16):
 * 1. 26-adjacency floating island guard (grounded at y===0 or y===baseOffset.y; pre-existing base floating exempted via aligned baseDefectFingerprints!)
 * 2. Class C creative-only rejection & newly placed leaves `persistent="true"` check
 * 3. Chest lid `isRedstoneConductor` + hanging entity front/back sturdy double-check
 * 4. 3D BFS `blockLight` spawn-proof check (1.18+ threshold >= 1)
 * 5. BuildProfile-aware passability (aligned across baseOffset!)
 * 6. Deterministic construction advisories: `UNSEALED_PANE_DIAGONAL_GAP` & `UNSKINNED_EXTERIOR_PATCH`
 */
export function auditSurvival(
  baseIr: CanonicalVoxelIR,
  editedIr: CanonicalVoxelIR,
  baseSnapshot: BaseAnalysisSnapshot,
  editedIndices: ReadonlySet<number>,
  snapshot: McVersionSnapshot = loadVersionSnapshotOrFallbackReadOnly(editedIr.dataVersion),
  opts: AuditSurvivalOptions = {},
): VerifyAndDeliveryReport {
  const { size, presence, palette, paletteIndices } = editedIr;
  const vol = size.x * size.y * size.z;
  const profile = baseSnapshot.buildProfile;
  const baseFps = baseSnapshot.baseDefectFingerprints;
  const ox = opts.baseOffset?.x ?? 0;
  const oy = opts.baseOffset?.y ?? 0;
  const oz = opts.baseOffset?.z ?? 0;

  const newRegressions: CheckFinding[] = [];
  const inheritedWarnings: CheckFinding[] = [];
  const advisories: CheckFinding[] = [];
  let totalNewRegressionsCount = 0;

  const toBase = (p: Vec3): Vec3 => ({ x: p.x - ox, y: p.y - oy, z: p.z - oz });
  const isUnsetPresence = (p: number): boolean => p === VoxelPresence.UNSET || p === VoxelPresence.SKIP;

  // Wave 4A A3: Position-based floating inheritance lookup (supports both new `|floating` and legacy `|<blockId>` baseFps!)
  const baseFloatingPosKeys = new Set<string>();
  const baseLavaPosKeys = new Set<string>();
  for (const fp of baseFps) {
    if (fp.startsWith("FLOATING_26ADJ|")) {
      const parts = fp.split("|");
      if (parts[1]) baseFloatingPosKeys.add(parts[1]);
    } else if (fp.startsWith("LAVA_FIRE_HAZARD|")) {
      const parts = fp.split("|");
      if (parts[1] && parts[2]) baseLavaPosKeys.add(`${parts[1]}|${parts[2].split(":")[0]}`);
    }
  }

  // P0-10: Translate EVERY detected array coordinate back by baseOffset ONCE BEFORE generating its
  // DefectFingerprint or testing baseDefectFingerprints (eliminates negative-expand raw-vs-base collisions!).
  const translateToBaseFinding = (
    raw: Omit<CheckFinding, "fingerprint"> & { readonly fingerprintCause?: string },
  ): CheckFinding => {
    const bp = toBase(raw.pos);
    const fpCause = raw.fingerprintCause ?? raw.causeSignature;
    const oldCoordStr = `(${raw.pos.x},${raw.pos.y},${raw.pos.z})`;
    const newCoordStr = `(${bp.x},${bp.y},${bp.z})`;
    const message =
      (ox !== 0 || oy !== 0 || oz !== 0) && raw.message.includes(oldCoordStr)
        ? raw.message.replace(oldCoordStr, newCoordStr)
        : raw.message;
    const h = getHumanLabelForRule(raw.ruleId);
    const humanLabel = raw.humanLabel ?? h.humanLabel;
    const humanHint = raw.humanHint ?? h.humanHint;
    return {
      ruleId: raw.ruleId,
      severity: raw.severity,
      pos: bp,
      causeSignature: raw.causeSignature,
      fingerprint: makeFingerprint(raw.ruleId, bp, fpCause),
      message,
      ...(raw.advisoryOnly !== undefined ? { advisoryOnly: raw.advisoryOnly } : {}),
      humanLabel,
      ...(humanHint ? { humanHint } : {}),
    };
  };

  const isInheritedBaseDefect = (baseFinding: CheckFinding): boolean => {
    if (baseFps.has(baseFinding.fingerprint)) return true;
    if (baseFinding.ruleId === "FLOATING_26ADJ") {
      return baseFloatingPosKeys.has(posKey(baseFinding.pos.x, baseFinding.pos.y, baseFinding.pos.z));
    }
    if (baseFinding.ruleId === "LAVA_FIRE_HAZARD") {
      const srcPrefix = baseFinding.causeSignature.split(":")[0] ?? "";
      return baseLavaPosKeys.has(`${posKey(baseFinding.pos.x, baseFinding.pos.y, baseFinding.pos.z)}|${srcPrefix}`);
    }
    return false;
  };

  const pushBaseFinding = (
    baseFinding: CheckFinding,
    suppressDisplay = false,
  ): "advisory" | "inherited" | "new_regression" => {
    if (baseFinding.advisoryOnly) {
      if (!suppressDisplay) advisories.push(baseFinding);
      return "advisory";
    } else if (isInheritedBaseDefect(baseFinding)) {
      if (!suppressDisplay) inheritedWarnings.push({ ...baseFinding, severity: "WARNING" });
      return "inherited";
    } else if (baseFinding.severity === "ERROR") {
      totalNewRegressionsCount++;
      if (!suppressDisplay) newRegressions.push(baseFinding);
      return "new_regression";
    } else {
      if (!suppressDisplay) advisories.push(baseFinding);
      return "advisory";
    }
  };

  const pushFinding = (
    raw: Omit<CheckFinding, "fingerprint"> & { readonly fingerprintCause?: string; readonly fingerprint?: DefectFingerprint },
    suppressDisplay = false,
  ): "advisory" | "inherited" | "new_regression" => {
    return pushBaseFinding(translateToBaseFinding(raw), suppressDisplay);
  };

  let hasAnyUnsetInEdited = false;
  for (let i = 0; i < vol; i++) {
    if (isUnsetPresence(presence[i]!)) {
      hasAnyUnsetInEdited = true;
      break;
    }
  }

  // --- P0-01: Explicit UNVERIFIED_UNSET_COVERAGE check for edits touching or bordering UNSET/SKIP cells ---
  if (editedIndices.size > 0) {
    let adjacentUnsetWarnCount = 0;
    for (const idx of editedIndices) {
      const pos = coordsFromIndex(idx, size);
      const bp = toBase(pos);
      if (isUnsetPresence(presence[idx]!)) {
        pushFinding({
          ruleId: "UNVERIFIED_UNSET_COVERAGE",
          severity: "ERROR",
          pos,
          causeSignature: "edited_unset_voxel",
          message: `Edited voxel at (${bp.x},${bp.y},${bp.z}) has UNSET/SKIP presence (unknown coverage)`,
        });
        continue;
      }
      if (
        bp.x >= 0 && bp.y >= 0 && bp.z >= 0 &&
        bp.x < baseIr.size.x && bp.y < baseIr.size.y && bp.z < baseIr.size.z
      ) {
        const bi = voxelIndex(bp.x, bp.y, bp.z, baseIr.size);
        if (isUnsetPresence(baseIr.presence[bi]!)) {
          pushFinding({
            ruleId: "UNVERIFIED_UNSET_COVERAGE",
            severity: "ERROR",
            pos,
            causeSignature: "base_unset_modified",
            message: `Edited voxel at (${bp.x},${bp.y},${bp.z}) overwrote an UNSET/SKIP base cell with unknown coverage`,
          });
          continue;
        }
      }
      if (hasAnyUnsetInEdited && adjacentUnsetWarnCount < 32) {
        for (const [dx, dy, dz] of DIRS6) {
          const nx = pos.x + dx, ny = pos.y + dy, nz = pos.z + dz;
          if (nx < 0 || ny < 0 || nz < 0 || nx >= size.x || ny >= size.y || nz >= size.z) continue;
          if (isUnsetPresence(presence[voxelIndex(nx, ny, nz, size)]!)) {
            adjacentUnsetWarnCount++;
            pushFinding({
              ruleId: "UNVERIFIED_UNSET_COVERAGE",
              severity: "WARNING",
              pos,
              causeSignature: "adjacent_unset_neighbor",
              message: `Edited voxel at (${bp.x},${bp.y},${bp.z}) borders an UNSET/SKIP unknown-coverage cell at (${nx - ox},${ny - oy},${nz - oz}); neighborhood physics cannot be fully verified`,
            });
            break;
          }
        }
      }
    }
  }

  // --- CHECK 1: 26-Adjacency Floating Island Guard (grounded at y===0 or original ground y===oy!) ---
  // Note: natural tree leaves (`*_leaves[persistent="false"]`) do NOT propagate structural support to non-leaf blocks
  // (catches stairs/fences/walls mistakenly built onto tree canopies while keeping base trees grounded!).
  if (editedIndices.size > 0 || opts.scanAllFloating) {
    const isNaturalLeafPal = palette.map(
      (spec) => spec.blockId.endsWith("_leaves") && spec.properties.persistent !== "true",
    );
    const anchored = new Uint8Array(vol); // 1 = structural anchor (propagates to all), 2 = leaf-only anchor (propagates only to leaves)
    const q = new Int32Array(vol);
    let qh = 0, qt = 0;

    for (let i = 0; i < vol; i++) {
      if (presence[i] !== VoxelPresence.BLOCK) continue;
      const py = coordsFromIndex(i, size).y;
      if (py === 0 || py === oy) {
        anchored[i] = isNaturalLeafPal[paletteIndices[i]!] ? 2 : 1;
        q[qt++] = i;
      }
    }
    while (qh < qt) {
      const cur = q[qh++]!;
      const curState = anchored[cur]!;
      const { x, y, z } = coordsFromIndex(cur, size);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0 && dz === 0) continue;
            const nx = x + dx, ny = y + dy, nz = z + dz;
            if (nx < 0 || ny < 0 || nz < 0 || nx >= size.x || ny >= size.y || nz >= size.z) continue;
            const ni = voxelIndex(nx, ny, nz, size);
            if (presence[ni] !== VoxelPresence.BLOCK) continue;
            const nbIsNatLeaf = isNaturalLeafPal[paletteIndices[ni]!]!;
            // A leaf-only anchor (state 2) can ONLY anchor other leaves, never man-made stairs/fences/walls!
            if (curState === 2 && !nbIsNatLeaf) continue;
            const nextState = nbIsNatLeaf ? 2 : 1;
            if (anchored[ni] === 0 || (anchored[ni] === 2 && nextState === 1)) {
              anchored[ni] = nextState;
              q[qt++] = ni;
            }
          }
        }
      }
    }

    // P0-01: Track unanchored block components touching UNSET/SKIP so we NEVER falsely report them as confirmed floating
    // (nor silently accept them as verified supported!).
    let touchesUnset: Uint8Array | null = null;
    if (hasAnyUnsetInEdited) {
      touchesUnset = new Uint8Array(vol);
      let uqh = 0, uqt = 0;
      for (let i = 0; i < vol; i++) {
        if (presence[i] !== VoxelPresence.BLOCK || anchored[i]) continue;
        const { x, y, z } = coordsFromIndex(i, size);
        let adjUnset = false;
        for (let dy = -1; dy <= 1 && !adjUnset; dy++) {
          for (let dz = -1; dz <= 1 && !adjUnset; dz++) {
            for (let dx = -1; dx <= 1; dx++) {
              if (dx === 0 && dy === 0 && dz === 0) continue;
              const nx = x + dx, ny = y + dy, nz = z + dz;
              if (nx < 0 || ny < 0 || nz < 0 || nx >= size.x || ny >= size.y || nz >= size.z) continue;
              if (isUnsetPresence(presence[voxelIndex(nx, ny, nz, size)]!)) {
                adjUnset = true;
                break;
              }
            }
          }
        }
        if (adjUnset) {
          touchesUnset[i] = 1;
          q[uqt++] = i;
        }
      }
      while (uqh < uqt) {
        const cur = q[uqh++]!;
        const { x, y, z } = coordsFromIndex(cur, size);
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            for (let dx = -1; dx <= 1; dx++) {
              if (dx === 0 && dy === 0 && dz === 0) continue;
              const nx = x + dx, ny = y + dy, nz = z + dz;
              if (nx < 0 || ny < 0 || nz < 0 || nx >= size.x || ny >= size.y || nz >= size.z) continue;
              const ni = voxelIndex(nx, ny, nz, size);
              if (presence[ni] !== VoxelPresence.BLOCK || anchored[ni] || touchesUnset[ni]) continue;
              touchesUnset[ni] = 1;
              q[uqt++] = ni;
            }
          }
        }
      }
    }

    // Wave 4A A3: Lazily compute baseIr 26-adj anchoring if unanchored voxels exist and baseIr !== editedIr
    // so reskinning a pre-existing floating block inherits cleanly even when caller didn't pre-pass baseFps!
    let baseAnchoredLazy: Uint8Array | null = null;
    const isAlreadyFloatingInBase = (bp: Vec3): boolean => {
      if (baseIr === editedIr) return false;
      if (
        bp.x < 0 || bp.y < 0 || bp.z < 0 ||
        bp.x >= baseIr.size.x || bp.y >= baseIr.size.y || bp.z >= baseIr.size.z
      ) {
        return false;
      }
      const bi = voxelIndex(bp.x, bp.y, bp.z, baseIr.size);
      if (baseIr.presence[bi] !== VoxelPresence.BLOCK) return false;
      if (!baseAnchoredLazy) {
        const bVol = baseIr.size.x * baseIr.size.y * baseIr.size.z;
        const bIsNatLeaf = baseIr.palette.map(
          (spec) => spec.blockId.endsWith("_leaves") && spec.properties.persistent !== "true",
        );
        baseAnchoredLazy = new Uint8Array(bVol);
        const bq = new Int32Array(bVol);
        let bqh = 0, bqt = 0;
        for (let i = 0; i < bVol; i++) {
          if (baseIr.presence[i] !== VoxelPresence.BLOCK) continue;
          if (coordsFromIndex(i, baseIr.size).y === 0) {
            baseAnchoredLazy[i] = bIsNatLeaf[baseIr.paletteIndices[i]!] ? 2 : 1;
            bq[bqt++] = i;
          }
        }
        while (bqh < bqt) {
          const cur = bq[bqh++]!;
          const curS = baseAnchoredLazy[cur]!;
          const { x, y, z } = coordsFromIndex(cur, baseIr.size);
          for (let dy = -1; dy <= 1; dy++) {
            for (let dz = -1; dz <= 1; dz++) {
              for (let dx = -1; dx <= 1; dx++) {
                if (dx === 0 && dy === 0 && dz === 0) continue;
                const nx = x + dx, ny = y + dy, nz = z + dz;
                if (nx < 0 || ny < 0 || nz < 0 || nx >= baseIr.size.x || ny >= baseIr.size.y || nz >= baseIr.size.z) continue;
                const ni = voxelIndex(nx, ny, nz, baseIr.size);
                if (baseIr.presence[ni] !== VoxelPresence.BLOCK) continue;
                const nbLeaf = bIsNatLeaf[baseIr.paletteIndices[ni]!]!;
                if (curS === 2 && !nbLeaf) continue;
                const nextS = nbLeaf ? 2 : 1;
                if (baseAnchoredLazy[ni] === 0 || (baseAnchoredLazy[ni] === 2 && nextS === 1)) {
                  baseAnchoredLazy[ni] = nextS;
                  bq[bqt++] = ni;
                }
              }
            }
          }
        }
      }
      return baseAnchoredLazy[bi] === 0;
    };

    // Always evaluate EVERY unanchored voxel against baseDefectFingerprints (never break early on inherited defects!).
    // Display truncation applies only to output lists when !opts.scanAllFloating, never to evaluation or new regressions.
    const maxInheritedFloatDisplay = opts.scanAllFloating ? Number.POSITIVE_INFINITY : 64;
    const maxNewFloatDisplay = opts.scanAllFloating ? Number.POSITIVE_INFINITY : 256;
    let inheritedFloatDisplay = 0;
    let newFloatDisplay = 0;
    for (let i = 0; i < vol; i++) {
      if (presence[i] === VoxelPresence.BLOCK && !anchored[i]) {
        const pos = coordsFromIndex(i, size);
        const bp = toBase(pos);
        const id = palette[paletteIndices[i]!]!.blockId;
        const baseFinding = touchesUnset && touchesUnset[i] === 1
          ? translateToBaseFinding({
              ruleId: "UNVERIFIED_UNSET_COVERAGE",
              severity: "ERROR",
              pos,
              causeSignature: `support_borders_unset:${id}`,
              message: `Cannot verify 26-adjacency support for ${id} at (${bp.x},${bp.y},${bp.z}): component borders UNSET/SKIP unknown coverage`,
            })
          : translateToBaseFinding({
              ruleId: "FLOATING_26ADJ",
              severity: "ERROR",
              pos,
              causeSignature: id,
              fingerprintCause: "floating",
              message: `Floating disconnected ${id} at (${bp.x},${bp.y},${bp.z}) (26-adjacency check)`,
            });
        const inherited =
          isInheritedBaseDefect(baseFinding) ||
          (baseFinding.ruleId === "FLOATING_26ADJ" && isAlreadyFloatingInBase(bp));
        if (inherited) {
          const suppress = inheritedFloatDisplay >= maxInheritedFloatDisplay;
          if (!suppress) inheritedFloatDisplay++;
          if (!suppress) inheritedWarnings.push({ ...baseFinding, severity: "WARNING" });
        } else {
          const suppress = newFloatDisplay >= maxNewFloatDisplay;
          if (!suppress) newFloatDisplay++;
          pushBaseFinding(baseFinding, suppress);
        }
      }
    }

    // --- CHECK 1b (Wave 4A B8): Gravity blocks require direct y-1 support (NOT 26-adj diagonal!) ---
    const isGravityBlockId = (bid: string): boolean =>
      bid === "minecraft:sand" ||
      bid === "minecraft:red_sand" ||
      bid === "minecraft:gravel" ||
      bid === "minecraft:anvil" ||
      bid === "minecraft:chipped_anvil" ||
      bid === "minecraft:damaged_anvil" ||
      bid === "minecraft:dragon_egg" ||
      bid === "minecraft:suspicious_sand" ||
      bid === "minecraft:suspicious_gravel" ||
      bid.endsWith("_concrete_powder");

    const isGravityUnsupportedInIr = (irObj: CanonicalVoxelIR, gx: number, gy: number, gz: number, groundY: number): boolean => {
      if (gy <= 0 || gy === groundY) return false;
      const bi = voxelIndex(gx, gy - 1, gz, irObj.size);
      const bPres = irObj.presence[bi]!;
      if (bPres === VoxelPresence.AIR) return true;
      if (bPres !== VoxelPresence.BLOCK) return false; // UNSET handled separately
      const bPhys = getBlockPhysics(snapshot, irObj.palette[irObj.paletteIndices[bi]!]!);
      return bPhys.isAir || bPhys.isFluid;
    };

    for (let i = 0; i < vol; i++) {
      if (presence[i] !== VoxelPresence.BLOCK) continue;
      const id = palette[paletteIndices[i]!]!.blockId;
      if (!isGravityBlockId(id)) continue;
      const pos = coordsFromIndex(i, size);
      if (pos.y <= 0 || pos.y === oy) continue;
      const belowIdx = voxelIndex(pos.x, pos.y - 1, pos.z, size);
      if (isUnsetPresence(presence[belowIdx]!)) {
        if (editedIndices.has(i) || editedIndices.has(belowIdx)) {
          const bp = toBase(pos);
          pushFinding({
            ruleId: "UNVERIFIED_UNSET_COVERAGE",
            severity: "ERROR",
            pos,
            causeSignature: `gravity_below_unset:${id}`,
            message: `Gravity block ${id} at (${bp.x},${bp.y},${bp.z}) rests above UNSET/SKIP unknown coverage`,
          });
        }
        continue;
      }
      if (!isGravityUnsupportedInIr(editedIr, pos.x, pos.y, pos.z, oy)) continue;
      const bp = toBase(pos);
      const baseFinding = translateToBaseFinding({
        ruleId: "GRAVITY_NO_SUPPORT",
        severity: "ERROR",
        pos,
        causeSignature: id,
        fingerprintCause: "gravity",
        message: `Gravity block ${id} at (${bp.x},${bp.y},${bp.z}) has no direct support at y-1 and will fall`,
      });
      let inheritedInBase = isInheritedBaseDefect(baseFinding);
      if (!inheritedInBase && baseIr !== editedIr && bp.x >= 0 && bp.y >= 0 && bp.z >= 0 && bp.x < baseIr.size.x && bp.y < baseIr.size.y && bp.z < baseIr.size.z) {
        const bSelfIdx = voxelIndex(bp.x, bp.y, bp.z, baseIr.size);
        if (
          baseIr.presence[bSelfIdx] === VoxelPresence.BLOCK &&
          isGravityBlockId(baseIr.palette[baseIr.paletteIndices[bSelfIdx]!]!.blockId) &&
          isGravityUnsupportedInIr(baseIr, bp.x, bp.y, bp.z, 0)
        ) {
          inheritedInBase = true;
        }
      }
      if (inheritedInBase) {
        inheritedWarnings.push({ ...baseFinding, severity: "WARNING" });
      } else {
        pushBaseFinding(baseFinding);
      }
    }
  }

  // --- CHECK 2a: P0-10 (D-34) Survival Unbreakable Bedrock Demolition (independent of editedIndices & palettePolicy!) ---
  if (profile === "survival_base") {
    const baseBedrockPaletteIndices = new Set<number>();
    for (let pi = 0; pi < baseIr.palette.length; pi++) {
      if (baseIr.palette[pi]!.blockId === "minecraft:bedrock") {
        baseBedrockPaletteIndices.add(pi);
      }
    }
    if (baseBedrockPaletteIndices.size > 0) {
      const bSize = baseIr.size;
      for (let by = 0; by < bSize.y; by++) {
        for (let bz = 0; bz < bSize.z; bz++) {
          for (let bx = 0; bx < bSize.x; bx++) {
            const bIdx = voxelIndex(bx, by, bz, bSize);
            if (baseIr.presence[bIdx] !== VoxelPresence.BLOCK) continue;
            if (!baseBedrockPaletteIndices.has(baseIr.paletteIndices[bIdx]!)) continue;
            const ex = bx + ox, ey = by + oy, ez = bz + oz;
            let keptBedrock = false;
            if (ex >= 0 && ey >= 0 && ez >= 0 && ex < size.x && ey < size.y && ez < size.z) {
              const eIdx = voxelIndex(ex, ey, ez, size);
              if (presence[eIdx] === VoxelPresence.BLOCK && palette[paletteIndices[eIdx]!]!.blockId === "minecraft:bedrock") {
                keptBedrock = true;
              }
            }
            if (!keptBedrock) {
              pushBaseFinding(
                translateToBaseFinding({
                  ruleId: "SURVIVAL_UNBREAKABLE_DEMOLITION",
                  severity: "ERROR",
                  pos: { x: ex, y: ey, z: ez },
                  causeSignature: "minecraft:bedrock",
                  fingerprintCause: "minecraft:bedrock",
                  message: `Survival mode cannot demolish or replace unbreakable minecraft:bedrock at (${bx},${by},${bz})`,
                }),
              );
            }
          }
        }
      }
    }
  }

  // --- CHECK 2b: Class C Creative Block Rejection + New Leaves persistent="true" + Unwaxed Copper Advisory ---
  for (const idx of editedIndices) {
    if (presence[idx] !== VoxelPresence.BLOCK) continue;
    const spec = palette[paletteIndices[idx]!]!;
    const phys = getBlockPhysics(snapshot, spec);
    const pos = coordsFromIndex(idx, size);

    if (baseSnapshot.palettePolicy.excludeSurvivalUnobtainable && phys.survivalClass === "C_CREATIVE_ONLY") {
      pushFinding({
        ruleId: "CREATIVE_ONLY_BLOCK",
        severity: "ERROR",
        pos,
        causeSignature: spec.blockId,
        fingerprint: makeFingerprint("CREATIVE_ONLY_BLOCK", pos, spec.blockId),
        message: `Creative-only block ${spec.blockId} placed under survival policy`,
      });
    }
    if (spec.blockId.endsWith("_leaves") && spec.properties.persistent !== "true") {
      pushFinding({
        ruleId: "UNPERSISTENT_LEAF",
        severity: "ERROR",
        pos,
        causeSignature: spec.blockId,
        fingerprint: makeFingerprint("UNPERSISTENT_LEAF", pos, spec.blockId),
        message: `Newly placed leaf ${spec.blockId} lacks persistent="true" (will decay in survival)`,
      });
    }
    if (
      spec.blockId.includes("copper") &&
      !spec.blockId.includes("waxed_") &&
      !spec.blockId.endsWith("_ore") &&
      spec.blockId !== "minecraft:raw_copper_block"
    ) {
      pushFinding({
        ruleId: "UNWAXED_COPPER",
        severity: "WARNING",
        pos,
        causeSignature: spec.blockId,
        fingerprint: makeFingerprint("UNWAXED_COPPER", pos, spec.blockId),
        message: `Newly placed ${spec.blockId} is unwaxed and will oxidize over time`,
        advisoryOnly: true,
      });
    }
  }

  // --- CHECK 3: Chest Lid `isRedstoneConductor` + Hanging Entity Front/Back Double-Check ---
  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    const spec = palette[paletteIndices[i]!]!;
    if (spec.blockId === "minecraft:chest" || spec.blockId === "minecraft:trapped_chest" || spec.blockId === "minecraft:ender_chest") {
      const { x, y, z } = coordsFromIndex(i, size);
      if (y + 1 < size.y) {
        const upIdx = voxelIndex(x, y + 1, z, size);
        if (isUnsetPresence(presence[upIdx]!)) {
          if (editedIndices.size === 0 || editedIndices.has(i) || editedIndices.has(upIdx)) {
            const pos = { x, y: y + 1, z };
            const bChest = toBase({ x, y, z });
            pushFinding({
              ruleId: "UNVERIFIED_UNSET_COVERAGE",
              severity: editedIndices.has(i) || editedIndices.has(upIdx) ? "ERROR" : "WARNING",
              pos,
              causeSignature: "chest_lid_unset",
              message: `Chest at (${bChest.x},${bChest.y},${bChest.z}) has UNSET/SKIP unknown coverage directly above lid`,
            });
          }
        } else if (presence[upIdx] === VoxelPresence.BLOCK) {
          const upSpec = palette[paletteIndices[upIdx]!]!;
          const upPhys = getBlockPhysics(snapshot, upSpec);
          if (upPhys.isRedstoneConductor) {
            const pos = { x, y: y + 1, z };
            const bChest = toBase({ x, y, z });
            pushFinding({
              ruleId: "CHEST_LID_BLOCKED",
              severity: "ERROR",
              pos,
              causeSignature: upSpec.blockId,
              message: `Chest at (${bChest.x},${bChest.y},${bChest.z}) blocked by conductive block ${upSpec.blockId} above`,
            });
          }
        }
      }
    }
  }

  for (const ent of editedIr.sidecar.entities) {
    const id = ent.meta.id;
    if ((id === "minecraft:painting" || id === "minecraft:item_frame" || id === "minecraft:glow_item_frame") && ent.meta.facing) {
      const ap = ent.meta.anchor.pos;
      const [fx, fy, fz] = DIR_VEC[ent.meta.facing];
      const bx = ap.x - fx, by = ap.y - fy, bz = ap.z - fz;
      // Back wall must exist and have a sturdy face (never treat UNSET/SKIP as confirmed missing support!)
      let backOk = false;
      let backUnset = false;
      if (bx >= 0 && by >= 0 && bz >= 0 && bx < size.x && by < size.y && bz < size.z) {
        const bi = voxelIndex(bx, by, bz, size);
        if (isUnsetPresence(presence[bi]!)) {
          backUnset = true;
        } else if (presence[bi] === VoxelPresence.BLOCK) {
          const bPhys = getBlockPhysics(snapshot, palette[paletteIndices[bi]!]!);
          backOk = bPhys.isFaceSturdySide || bPhys.occludes;
        }
      }
      if (backUnset) {
        pushFinding({
          ruleId: "UNVERIFIED_UNSET_COVERAGE",
          severity: "ERROR",
          pos: ap,
          causeSignature: `hanging_support_unset:${id}`,
          message: `Hanging ${id} at (${ap.x - ox},${ap.y - oy},${ap.z - oz}) has UNSET/SKIP backing cell (support unverified)`,
        });
      } else if (!backOk) {
        pushFinding({
          ruleId: "HANGING_NO_SUPPORT",
          severity: "ERROR",
          pos: ap,
          causeSignature: id,
          message: `Hanging ${id} at (${ap.x},${ap.y},${ap.z}) lost its support wall behind it`,
        });
      }
      // Front cell (anchor) must NOT be replaced by an opaque solid block
      if (ap.x >= 0 && ap.y >= 0 && ap.z >= 0 && ap.x < size.x && ap.y < size.y && ap.z < size.z) {
        const aIdx = voxelIndex(ap.x, ap.y, ap.z, size);
        if (isUnsetPresence(presence[aIdx]!)) {
          pushFinding({
            ruleId: "UNVERIFIED_UNSET_COVERAGE",
            severity: "ERROR",
            pos: ap,
            causeSignature: `hanging_front_unset:${id}`,
            message: `Hanging ${id} anchor at (${ap.x - ox},${ap.y - oy},${ap.z - oz}) is in UNSET/SKIP unknown coverage`,
          });
        } else if (presence[aIdx] === VoxelPresence.BLOCK) {
          const blockSpec = palette[paletteIndices[aIdx]!]!;
          if (getBlockPhysics(snapshot, blockSpec).occludes) {
            pushFinding({
              ruleId: "HANGING_OCCLUDED",
              severity: "ERROR",
              pos: ap,
              causeSignature: blockSpec.blockId,
              message: `Hanging ${id} at (${ap.x},${ap.y},${ap.z}) occluded by solid block ${blockSpec.blockId}`,
            });
          }
        }
      }
    }

    // ENTITY_SURFACE_OVERLAP: check EVERY footprint voxel of hanging entities (e.g. all cells of a 2x2 painting,
    // item_frame, glow_item_frame) against ANY newly edited non-air block (including non-occluding levers/torches/buttons!),
    // while leaving edits on the opposite side of the backing wall unaffected!
    if (id === "minecraft:painting" || id === "minecraft:item_frame" || id === "minecraft:glow_item_frame") {
      const footprint = getHangingEntityFootprint(ent);
      for (const fp of footprint) {
        if (fp.x < 0 || fp.y < 0 || fp.z < 0 || fp.x >= size.x || fp.y >= size.y || fp.z >= size.z) continue;
        const fIdx = voxelIndex(fp.x, fp.y, fp.z, size);
        if (presence[fIdx] !== VoxelPresence.BLOCK) continue;
        const blockSpec = palette[paletteIndices[fIdx]!]!;
        if (getBlockPhysics(snapshot, blockSpec).isAir) continue;

        let baseStateStr = "AIR";
        const bx = fp.x - ox, by = fp.y - oy, bz = fp.z - oz;
        if (bx >= 0 && by >= 0 && bz >= 0 && bx < baseIr.size.x && by < baseIr.size.y && bz < baseIr.size.z) {
          const bIdx = voxelIndex(bx, by, bz, baseIr.size);
          if (baseIr.presence[bIdx] === VoxelPresence.BLOCK) {
            baseStateStr = baseIr.palette[baseIr.paletteIndices[bIdx]!]!.stateStr;
          }
        }
        const isEditedHere = editedIndices.size === 0 || editedIndices.has(fIdx) || baseStateStr !== blockSpec.stateStr;
        if (!isEditedHere) continue;

        pushFinding({
          ruleId: "ENTITY_SURFACE_OVERLAP",
          severity: "ERROR",
          pos: fp,
          causeSignature: `${id}:${blockSpec.blockId}`,
          fingerprint: makeFingerprint("ENTITY_SURFACE_OVERLAP", fp, `${id}:${blockSpec.blockId}`),
          message: `Newly placed ${blockSpec.blockId} at (${fp.x},${fp.y},${fp.z}) overlaps hanging ${id} footprint`,
        });
      }
    }
  }

  // --- CHECK 3b (Wave 4A B3): Unified Attachment Face & Vertical Support Validation ---
  // Covers rails, lanterns, torches, wall_torches, wall_signs, hanging_signs, standing signs,
  // banners, carpets, pressure_plates, levers, buttons, tripwire_hooks, and chains!
  const RAIL_SLOPE_BACKING: Readonly<Record<string, readonly [number, number]>> = {
    ascending_north: [0, -1],
    ascending_south: [0, 1],
    ascending_east: [1, 0],
    ascending_west: [-1, 0],
  };
  const canSupportRailTop = (spec: { readonly blockId: string; readonly properties: Readonly<Record<string, string>>; readonly stateStr: string }): boolean =>
    spec.blockId === "minecraft:hopper" || getBlockPhysics(snapshot, spec).isFaceSturdyUp;

  const isChainBlockId = (bid: string): boolean => bid === "minecraft:chain" || bid === "minecraft:iron_chain";
  const canSupportCeilingAttach = (spec: BlockStateSpec, strictDownOnly = false): boolean => {
    const p = getBlockPhysics(snapshot, spec);
    if (p.isFaceSturdyDown) return true;
    if (strictDownOnly) return false;
    return (
      isChainBlockId(spec.blockId) ||
      spec.blockId.endsWith("_fence") ||
      spec.blockId.endsWith("_wall") ||
      spec.blockId === "minecraft:iron_bars" ||
      spec.blockId.endsWith("_pane")
    );
  };
  const canSupportFloorCenter = (spec: BlockStateSpec): boolean => {
    const p = getBlockPhysics(snapshot, spec);
    return (
      p.isFaceSturdyUp ||
      spec.blockId.endsWith("_fence") ||
      spec.blockId.endsWith("_wall") ||
      isChainBlockId(spec.blockId)
    );
  };

  const baseStateAtEdited = (ex: number, ey: number, ez: number): string => {
    const bx = ex - ox, by = ey - oy, bz = ez - oz;
    if (bx < 0 || by < 0 || bz < 0 || bx >= baseIr.size.x || by >= baseIr.size.y || bz >= baseIr.size.z) return "AIR";
    const bi = voxelIndex(bx, by, bz, baseIr.size);
    return baseIr.presence[bi] === VoxelPresence.BLOCK
      ? baseIr.palette[baseIr.paletteIndices[bi]!]!.stateStr
      : baseIr.presence[bi] === VoxelPresence.AIR
        ? "AIR"
        : "UNSET";
  };
  const editedStateAt = (ex: number, ey: number, ez: number): string => {
    if (ex < 0 || ey < 0 || ez < 0 || ex >= size.x || ey >= size.y || ez >= size.z) return "OOB";
    const ei = voxelIndex(ex, ey, ez, size);
    return presence[ei] === VoxelPresence.BLOCK
      ? palette[paletteIndices[ei]!]!.stateStr
      : presence[ei] === VoxelPresence.AIR
        ? "AIR"
        : "UNSET";
  };
  const emitAttachmentIssue = (
    pos: Vec3,
    causeSignature: string,
    message: string,
    supportCoords: readonly Vec3[],
  ): void => {
    const baseFinding = translateToBaseFinding({
      ruleId: "UNSUPPORTED_ATTACHMENT",
      severity: "ERROR",
      pos,
      causeSignature,
      message,
    });
    if (isInheritedBaseDefect(baseFinding)) {
      inheritedWarnings.push({ ...baseFinding, severity: "WARNING" });
      return;
    }
    // If neither the attachment block nor any of its support cells changed from baseIr, treat as inherited warning
    if (baseIr !== editedIr && baseStateAtEdited(pos.x, pos.y, pos.z) === editedStateAt(pos.x, pos.y, pos.z)) {
      const anySupportChanged = supportCoords.some(
        (sc) => baseStateAtEdited(sc.x, sc.y, sc.z) !== editedStateAt(sc.x, sc.y, sc.z),
      );
      if (!anySupportChanged) {
        inheritedWarnings.push({ ...baseFinding, severity: "WARNING" });
        return;
      }
    }
    pushBaseFinding(baseFinding);
  };

  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    const spec = palette[paletteIndices[i]!]!;
    const id = spec.blockId;
    const { x, y, z } = coordsFromIndex(i, size);
    const pos = { x, y, z };

    if (isAnyRailBlockId(id)) {
      let hasSturdyFloor = y === 0;
      let floorUnset = false;
      if (!hasSturdyFloor) {
        const belowIdx = voxelIndex(x, y - 1, z, size);
        if (isUnsetPresence(presence[belowIdx]!)) {
          floorUnset = true;
        } else if (presence[belowIdx] === VoxelPresence.BLOCK) {
          const belowSpec = palette[paletteIndices[belowIdx]!]!;
          hasSturdyFloor = canSupportRailTop(belowSpec);
        }
      }
      if (floorUnset) {
        pushFinding({
          ruleId: "UNVERIFIED_UNSET_COVERAGE",
          severity: "ERROR",
          pos,
          causeSignature: `${id}:floor_unset`,
          message: `Rail ${id} at (${x - ox},${y - oy},${z - oz}) rests above UNSET/SKIP unknown coverage (support unverified)`,
        });
      } else if (!hasSturdyFloor) {
        emitAttachmentIssue(
          pos,
          `${id}:floor`,
          `Rail ${id} at (${x},${y},${z}) lacks a sturdy supporting top face at y-1`,
          [{ x, y: y - 1, z }],
        );
      }
      const backDir = spec.properties.shape ? RAIL_SLOPE_BACKING[spec.properties.shape] : undefined;
      if (backDir) {
        const bx = x + backDir[0];
        const bz = z + backDir[1];
        let hasSturdyBack = bx < 0 || bz < 0 || bx >= size.x || bz >= size.z;
        let backUnset = false;
        if (!hasSturdyBack) {
          const backIdx = voxelIndex(bx, y, bz, size);
          if (isUnsetPresence(presence[backIdx]!)) {
            backUnset = true;
          } else if (presence[backIdx] === VoxelPresence.BLOCK) {
            const backSpec = palette[paletteIndices[backIdx]!]!;
            hasSturdyBack = canSupportRailTop(backSpec);
          }
        }
        if (backUnset) {
          pushFinding({
            ruleId: "UNVERIFIED_UNSET_COVERAGE",
            severity: "ERROR",
            pos,
            causeSignature: `${id}:slope_backing_unset`,
            message: `Sloped rail ${id} (${spec.properties.shape}) at (${x - ox},${y - oy},${z - oz}) has UNSET/SKIP backing at (${bx - ox},${y - oy},${bz - oz})`,
          });
        } else if (!hasSturdyBack) {
          emitAttachmentIssue(
            pos,
            `${id}:slope_backing`,
            `Sloped rail ${id} (${spec.properties.shape}) at (${x},${y},${z}) lacks a sturdy backing block at (${bx - ox},${y - oy},${bz - oz})`,
            [{ x: bx, y, z: bz }],
          );
        }
      }
      continue;
    }

    const req = getAttachmentSupportRequirement(spec);
    if (!req) continue;

    if (req.kind === "wall_back") {
      const sx = x + req.dx, sy = y, sz = z + req.dz;
      if (sx < 0 || sz < 0 || sx >= size.x || sz >= size.z) continue;
      const sIdx = voxelIndex(sx, sy, sz, size);
      if (isUnsetPresence(presence[sIdx]!)) {
        if (editedIndices.size === 0 || editedIndices.has(i) || editedIndices.has(sIdx)) {
          pushFinding({
            ruleId: "UNVERIFIED_UNSET_COVERAGE",
            severity: "ERROR",
            pos,
            causeSignature: `${id}:wall_unset`,
            message: `Wall-mounted ${id} at (${x - ox},${y - oy},${z - oz}) has UNSET/SKIP backing cell at (${sx - ox},${sy - oy},${sz - oz})`,
          });
        }
      } else {
        const ok =
          presence[sIdx] === VoxelPresence.BLOCK &&
          getBlockPhysics(snapshot, palette[paletteIndices[sIdx]!]!).isFaceSturdySide;
        if (!ok) {
          emitAttachmentIssue(
            pos,
            `${id}:wall_back`,
            `Wall-mounted ${id} at (${x},${y},${z}) lacks a sturdy support wall at (${sx - ox},${sy - oy},${sz - oz})`,
            [{ x: sx, y: sy, z: sz }],
          );
        }
      }
    } else if (req.kind === "wall_side_any") {
      let ok = false;
      let anyUnset = false;
      const sCoords: Vec3[] = [];
      for (const [dx, dz] of req.dirs) {
        const sx = x + dx, sz = z + dz;
        if (sx < 0 || sz < 0 || sx >= size.x || sz >= size.z) {
          ok = true;
          break;
        }
        sCoords.push({ x: sx, y, z: sz });
        const sIdx = voxelIndex(sx, y, sz, size);
        if (isUnsetPresence(presence[sIdx]!)) {
          anyUnset = true;
        } else if (
          presence[sIdx] === VoxelPresence.BLOCK &&
          getBlockPhysics(snapshot, palette[paletteIndices[sIdx]!]!).isFaceSturdySide
        ) {
          ok = true;
          break;
        }
      }
      if (!ok) {
        if (anyUnset) {
          if (editedIndices.size === 0 || editedIndices.has(i)) {
            pushFinding({
              ruleId: "UNVERIFIED_UNSET_COVERAGE",
              severity: "ERROR",
              pos,
              causeSignature: `${id}:wall_side_unset`,
              message: `Wall hanging ${id} at (${x - ox},${y - oy},${z - oz}) borders UNSET/SKIP side support`,
            });
          }
        } else {
          emitAttachmentIssue(
            pos,
            `${id}:wall_side`,
            `Wall hanging ${id} at (${x},${y},${z}) lacks sturdy perpendicular wall support`,
            sCoords,
          );
        }
      }
    } else if (req.kind === "ceiling") {
      const ceilIdx = y + 1 < size.y ? voxelIndex(x, y + 1, z, size) : -1;
      if (ceilIdx >= 0 && isUnsetPresence(presence[ceilIdx]!)) {
        if (editedIndices.size === 0 || editedIndices.has(i) || editedIndices.has(ceilIdx)) {
          pushFinding({
            ruleId: "UNVERIFIED_UNSET_COVERAGE",
            severity: "ERROR",
            pos,
            causeSignature: `${id}:hanging_unset`,
            message: `Hanging ${id} at (${x - ox},${y - oy},${z - oz}) has UNSET/SKIP ceiling cell above it (support unverified)`,
          });
        }
      } else {
        const ok =
          ceilIdx >= 0 &&
          presence[ceilIdx] === VoxelPresence.BLOCK &&
          canSupportCeilingAttach(palette[paletteIndices[ceilIdx]!]!, req.strictDownOnly === true);
        if (!ok) {
          emitAttachmentIssue(
            pos,
            `${id}:hanging`,
            `Hanging ${id} at (${x},${y},${z}) lacks sturdy ceiling support at y+1`,
            ceilIdx >= 0 ? [{ x, y: y + 1, z }] : [],
          );
        }
      }
    } else if (req.kind === "floor_sturdy" || req.kind === "floor_solid" || req.kind === "floor_center" || req.kind === "floor_any_non_fluid") {
      if (y === 0) continue;
      const floorIdx = voxelIndex(x, y - 1, z, size);
      if (isUnsetPresence(presence[floorIdx]!)) {
        if (editedIndices.size === 0 || editedIndices.has(i) || editedIndices.has(floorIdx)) {
          pushFinding({
            ruleId: "UNVERIFIED_UNSET_COVERAGE",
            severity: "ERROR",
            pos,
            causeSignature: `${id}:standing_unset`,
            message: `Standing ${id} at (${x - ox},${y - oy},${z - oz}) rests on UNSET/SKIP unknown coverage (support unverified)`,
          });
        }
      } else {
        let ok = false;
        if (presence[floorIdx] === VoxelPresence.BLOCK) {
          const fSpec = palette[paletteIndices[floorIdx]!]!;
          const fPhys = getBlockPhysics(snapshot, fSpec);
          if (req.kind === "floor_sturdy") ok = fPhys.isFaceSturdyUp;
          else if (req.kind === "floor_solid") ok = fPhys.isFaceSturdyUp || fPhys.occludes;
          else if (req.kind === "floor_center") ok = canSupportFloorCenter(fSpec);
          else ok = !fPhys.isAir && !fPhys.isFluid;
        }
        if (!ok) {
          emitAttachmentIssue(
            pos,
            `${id}:standing`,
            `Standing ${id} at (${x},${y},${z}) lacks valid support directly below at y-1`,
            [{ x, y: y - 1, z }],
          );
        }
      }
    } else if (req.kind === "chain") {
      if (req.axis === "y") {
        let yTop = y;
        while (
          yTop + 1 < size.y &&
          presence[voxelIndex(x, yTop + 1, z, size)] === VoxelPresence.BLOCK &&
          isChainBlockId(palette[paletteIndices[voxelIndex(x, yTop + 1, z, size)]!]!.blockId)
        ) {
          yTop++;
        }
        let yBot = y;
        while (
          yBot - 1 >= 0 &&
          presence[voxelIndex(x, yBot - 1, z, size)] === VoxelPresence.BLOCK &&
          isChainBlockId(palette[paletteIndices[voxelIndex(x, yBot - 1, z, size)]!]!.blockId)
        ) {
          yBot--;
        }
        let topSupported = yTop + 1 >= size.y;
        if (!topSupported) {
          const ti = voxelIndex(x, yTop + 1, z, size);
          topSupported =
            isUnsetPresence(presence[ti]!) ||
            (presence[ti] === VoxelPresence.BLOCK && canSupportCeilingAttach(palette[paletteIndices[ti]!]!, false));
        }
        let botSupported = yBot === 0;
        if (!botSupported) {
          const bi = voxelIndex(x, yBot - 1, z, size);
          botSupported =
            isUnsetPresence(presence[bi]!) ||
            (presence[bi] === VoxelPresence.BLOCK && canSupportFloorCenter(palette[paletteIndices[bi]!]!));
        }
        if (!topSupported && !botSupported) {
          emitAttachmentIssue(
            pos,
            `${id}:chain_y`,
            `Vertical ${id} at (${x},${y},${z}) is unanchored at both top and bottom`,
            [
              ...(yTop + 1 < size.y ? [{ x, y: yTop + 1, z }] : []),
              ...(yBot - 1 >= 0 ? [{ x, y: yBot - 1, z }] : []),
            ],
          );
        }
      } else {
        const [dx, dz] = req.axis === "x" ? [1, 0] : [0, 1];
        let aX = x, aZ = z;
        while (
          aX - dx >= 0 && aZ - dz >= 0 &&
          presence[voxelIndex(aX - dx, y, aZ - dz, size)] === VoxelPresence.BLOCK &&
          isChainBlockId(palette[paletteIndices[voxelIndex(aX - dx, y, aZ - dz, size)]!]!.blockId)
        ) {
          aX -= dx; aZ -= dz;
        }
        let bX = x, bZ = z;
        while (
          bX + dx < size.x && bZ + dz < size.z &&
          presence[voxelIndex(bX + dx, y, bZ + dz, size)] === VoxelPresence.BLOCK &&
          isChainBlockId(palette[paletteIndices[voxelIndex(bX + dx, y, bZ + dz, size)]!]!.blockId)
        ) {
          bX += dx; bZ += dz;
        }
        const checkEnd = (ex: number, ez: number): boolean => {
          if (ex < 0 || ez < 0 || ex >= size.x || ez >= size.z) return true;
          const ei = voxelIndex(ex, y, ez, size);
          if (isUnsetPresence(presence[ei]!)) return true;
          return presence[ei] === VoxelPresence.BLOCK && getBlockPhysics(snapshot, palette[paletteIndices[ei]!]!).isFaceSturdySide;
        };
        if (!checkEnd(aX - dx, aZ - dz) && !checkEnd(bX + dx, bZ + dz)) {
          emitAttachmentIssue(
            pos,
            `${id}:chain_${req.axis}`,
            `Horizontal ${id} (axis=${req.axis}) at (${x},${y},${z}) lacks side wall anchor at either end`,
            [
              { x: aX - dx, y, z: aZ - dz },
              { x: bX + dx, y, z: bZ + dz },
            ],
          );
        }
      }
    }
  }

  // --- CHECK 4: 3D BFS `blockLight` Spawn-Proof Audit (1.18+ threshold: blockLight >= 1) ---
  const blockLight = opts.precomputedBlockLight ?? computeBlockLight3D(editedIr, snapshot);
  const palPhys = palette.map((spec) => getBlockPhysics(snapshot, spec));
  const spawnThreshold = editedIr.dataVersion >= 2860 ? 1 : 8; // >=1.18 uses 1, <=1.17 uses 8
  const maxSpawn = opts.maxSpawnFindings ?? 64;
  let newSpawnDisplay = 0;
  let inheritedSpawnDisplay = 0;
  for (let i = 0; i < vol && (newSpawnDisplay < maxSpawn || inheritedSpawnDisplay < maxSpawn); i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    const pi = paletteIndices[i]!;
    if (!palPhys[pi]!.isValidSpawn) continue;
    const spec = palette[pi]!;
    const { x, y, z } = coordsFromIndex(i, size);
    if (y + 2 >= size.y) continue;
    const up1 = voxelIndex(x, y + 1, z, size);
    const up2 = voxelIndex(x, y + 2, z, size);
    if (presence[up1] !== VoxelPresence.AIR || presence[up2] !== VoxelPresence.AIR) continue;
    if (blockLight[up1]! < spawnThreshold) {
      const pos = { x, y: y + 1, z };
      const isNearEdit =
        editedIndices.size === 0 ||
        editedIndices.has(i) ||
        editedIndices.has(up1) ||
        editedIndices.has(up2);
      if (!isNearEdit) continue;
      const baseFinding = translateToBaseFinding({
        ruleId: "SPAWN_DARK_SPOT",
        severity: profile === "survival_base" ? "WARNING" : "INFO",
        pos,
        causeSignature: `${spec.blockId}@L${blockLight[up1]!}`,
        fingerprintCause: spec.blockId,
        message: `Dark spawnable air at (${pos.x - ox},${pos.y - oy},${pos.z - oz}) above floor ${spec.blockId} at (${x - ox},${y - oy},${z - oz}) (blockLight=${blockLight[up1]!})`,
        advisoryOnly: profile === "creative_landmark",
      });
      const inherited = !baseFinding.advisoryOnly && isInheritedBaseDefect(baseFinding);
      if (inherited) {
        if (inheritedSpawnDisplay < maxSpawn) {
          inheritedSpawnDisplay++;
          pushBaseFinding(baseFinding);
        }
      } else if (newSpawnDisplay < maxSpawn) {
        newSpawnDisplay++;
        pushBaseFinding(baseFinding);
      }
    }
  }

  // --- CHECK 5: BuildProfile-Aware Passability (aligned across baseOffset; Creative Landmark = advisory-only!) ---
  if (editedIndices.size > 0) {
    const beforeReachable = computeReachableFunctionalKeys(baseIr, snapshot);
    const afterReachable = computeReachableFunctionalKeys(editedIr, snapshot);
    for (const key of beforeReachable) {
      const [bx, by, bz] = key.split(",").map(Number) as [number, number, number];
      const shiftedKey = posKey(bx + ox, by + oy, bz + oz);
      if (!afterReachable.has(shiftedKey)) {
        const pos = { x: bx + ox, y: by + oy, z: bz + oz };
        pushFinding({
          ruleId: "BLOCKED_CORE_ROUTE",
          severity: profile === "survival_base" ? "ERROR" : "WARNING",
          pos,
          causeSignature: "route_severed",
          fingerprint: makeFingerprint("BLOCKED_CORE_ROUTE", pos, "route_severed"),
          message:
            profile === "survival_base"
              ? `Previously reachable functional block at (${pos.x},${pos.y},${pos.z}) became unreachable after edits`
              : `Advisory (Creative Landmark): functional block at (${pos.x},${pos.y},${pos.z}) is no longer on a 2-tall walkable route (safe to ignore if decorative)`,
          advisoryOnly: profile === "creative_landmark",
        });
      }
    }

    // --- CHECK 5b: Door Removal/Half-Breakage (`DOOR_REMOVED_OR_BROKEN`, P0-12 + Wave 4A A3 relocation) & 2-Tall Headroom Clearance (`DOOR_HEADROOM_BLOCKED` + B7 trapdoor direction & open/powered consistency) ---
    const isDoorApproachCellClear = (
      irObj: CanonicalVoxelIR,
      x: number,
      y: number,
      z: number,
      dyOffset: 0 | 1,
      approachDx = 0,
      approachDz = 0,
    ): boolean => {
      const idx = voxelIndex(x, y, z, irObj.size);
      const pres = irObj.presence[idx]!;
      if (pres === VoxelPresence.AIR) return true;
      if (pres !== VoxelPresence.BLOCK) return false; // P0-01: UNSET/SKIP is NEVER verified clear!
      const cellSpec = irObj.palette[irObj.paletteIndices[idx]!]!;
      if (cellSpec.blockId.endsWith("_trapdoor")) {
        if (cellSpec.properties.open === "true") {
          const tf = cellSpec.properties.facing;
          // Wave 4A B7: An open trapdoor stands vertically along its wall face; if it spans perpendicular to the doorway walk axis, it blocks passage!
          if (approachDz !== 0 && (tf === "north" || tf === "south")) return false;
          if (approachDx !== 0 && (tf === "east" || tf === "west")) return false;
          return true;
        }
        if (dyOffset === 1) return false; // closed trapdoor at head height blocks passage
      }
      return isPassableAirOrDoor(irObj, idx, snapshot);
    };

    const inBase = (x: number, y: number, z: number) =>
      x >= 0 && y >= 0 && z >= 0 && x < baseIr.size.x && y < baseIr.size.y && z < baseIr.size.z;
    const inEdited = (x: number, y: number, z: number) =>
      x >= 0 && y >= 0 && z >= 0 && x < size.x && y < size.y && z < size.z;

    const getDoorApproachDirs = (facing: HorizontalDir | undefined): readonly (readonly [number, number])[] => {
      if (facing === "north" || facing === "south") return [[0, -1], [0, 1]];
      if (facing === "east" || facing === "west") return [[1, 0], [-1, 0]];
      return [[0, -1], [0, 1], [1, 0], [-1, 0]];
    };

    // Wave 4A A3: Pre-collect newly added complete valid 2-half doors with intact headroom for clean door relocation matching
    const newlyAddedCompleteDoors: Array<{ readonly x: number; readonly y: number; readonly z: number; claimed: boolean }> = [];
    for (const idx of editedIndices) {
      if (presence[idx] !== VoxelPresence.BLOCK) continue;
      const spec = palette[paletteIndices[idx]!]!;
      if (!spec.blockId.endsWith("_door") || spec.properties.half === "upper") continue;
      const { x: ex, y: ey, z: ez } = coordsFromIndex(idx, size);
      const bx = ex - ox, by = ey - oy, bz = ez - oz;
      const wasBaseDoor =
        inBase(bx, by, bz) &&
        baseIr.presence[voxelIndex(bx, by, bz, baseIr.size)] === VoxelPresence.BLOCK &&
        baseIr.palette[baseIr.paletteIndices[voxelIndex(bx, by, bz, baseIr.size)]!]!.blockId.endsWith("_door") &&
        baseIr.palette[baseIr.paletteIndices[voxelIndex(bx, by, bz, baseIr.size)]!]!.properties.half !== "upper";
      if (wasBaseDoor) continue;
      if (!inEdited(ex, ey + 1, ez)) continue;
      const eui = voxelIndex(ex, ey + 1, ez, size);
      if (presence[eui] !== VoxelPresence.BLOCK) continue;
      const upSpec = palette[paletteIndices[eui]!]!;
      const validPair =
        upSpec.blockId === spec.blockId &&
        upSpec.properties.half === "upper" &&
        (upSpec.properties.facing ?? "") === (spec.properties.facing ?? "") &&
        (upSpec.properties.hinge ?? "") === (spec.properties.hinge ?? "") &&
        (upSpec.properties.open ?? "false") === (spec.properties.open ?? "false") &&
        (upSpec.properties.powered ?? "false") === (spec.properties.powered ?? "false");
      if (!validPair) continue;
      const dirs = getDoorApproachDirs(spec.properties.facing as HorizontalDir | undefined);
      const hasClearApproach = dirs.every(([dx, dz]) => {
        if (!inEdited(ex + dx, ey, ez + dz) || !inEdited(ex + dx, ey + 1, ez + dz)) return true;
        return (
          isDoorApproachCellClear(editedIr, ex + dx, ey, ez + dz, 0, dx, dz) &&
          isDoorApproachCellClear(editedIr, ex + dx, ey + 1, ez + dz, 1, dx, dz)
        );
      });
      if (hasClearApproach) {
        newlyAddedCompleteDoors.push({ x: ex, y: ey, z: ez, claimed: false });
      }
    }

    const checkedBaseDoorLowerIndices = new Set<number>();
    const baseVol = baseIr.size.x * baseIr.size.y * baseIr.size.z;
    for (let bi = 0; bi < baseVol; bi++) {
      if (baseIr.presence[bi] !== VoxelPresence.BLOCK) continue;
      const baseSpec = baseIr.palette[baseIr.paletteIndices[bi]!]!;
      if (!baseSpec.blockId.endsWith("_door") || baseSpec.properties.half === "upper") continue;
      const { x: bx, y: by, z: bz } = coordsFromIndex(bi, baseIr.size);
      const ex = bx + ox, ey = by + oy, ez = bz + oz;
      if (!inEdited(ex, ey, ez)) continue;
      const ei = voxelIndex(ex, ey, ez, size);
      checkedBaseDoorLowerIndices.add(ei);

      // Check whether the original base door had a matching upper half
      let baseHadUpper = false;
      if (inBase(bx, by + 1, bz)) {
        const bui = voxelIndex(bx, by + 1, bz, baseIr.size);
        if (baseIr.presence[bui] === VoxelPresence.BLOCK) {
          const bUpSpec = baseIr.palette[baseIr.paletteIndices[bui]!]!;
          if (bUpSpec.blockId.endsWith("_door") && bUpSpec.properties.half === "upper") {
            baseHadUpper = true;
          }
        }
      }

      const lowerIsDoor =
        presence[ei] === VoxelPresence.BLOCK &&
        palette[paletteIndices[ei]!]!.blockId.endsWith("_door") &&
        palette[paletteIndices[ei]!]!.properties.half !== "upper";

      if (!lowerIsDoor) {
        const replacementLabel =
          presence[ei] === VoxelPresence.BLOCK
            ? palette[paletteIndices[ei]!]!.blockId
            : presence[ei] === VoxelPresence.AIR
              ? "minecraft:air"
              : "UNSET";
        // Wave 4A A3: Clean door relocation within 2 horizontal blocks on the same floor downgrades old slot to advisory
        const relocated = newlyAddedCompleteDoors.find(
          (cand) =>
            !cand.claimed &&
            cand.y === ey &&
            Math.abs(cand.x - ex) + Math.abs(cand.z - ez) <= 2,
        );
        if (relocated) {
          relocated.claimed = true;
          pushFinding({
            ruleId: "DOOR_REMOVED_OR_BROKEN",
            severity: "WARNING",
            pos: { x: ex, y: ey, z: ez },
            causeSignature: `${baseSpec.blockId}:relocated`,
            message: `Base door ${baseSpec.blockId} at (${bx},${by},${bz}) was cleanly relocated to (${relocated.x - ox},${relocated.y - oy},${relocated.z - oz})`,
            advisoryOnly: true,
          });
        } else {
          pushFinding({
            ruleId: "DOOR_REMOVED_OR_BROKEN",
            severity: "ERROR",
            pos: { x: ex, y: ey, z: ez },
            causeSignature: `${baseSpec.blockId}:removed:${replacementLabel}`,
            message: `Base door ${baseSpec.blockId} at (${bx},${by},${bz}) was removed or replaced by ${replacementLabel}`,
          });
        }
        continue;
      }

      const editedSpec = palette[paletteIndices[ei]!]!;
      if (baseHadUpper) {
        let upperValid = false;
        let upperStateMismatch = false;
        if (inEdited(ex, ey + 1, ez)) {
          const eui = voxelIndex(ex, ey + 1, ez, size);
          if (presence[eui] === VoxelPresence.BLOCK) {
            const eUpSpec = palette[paletteIndices[eui]!]!;
            if (
              eUpSpec.blockId === editedSpec.blockId &&
              eUpSpec.properties.half === "upper" &&
              (eUpSpec.properties.facing ?? "") === (editedSpec.properties.facing ?? "") &&
              (eUpSpec.properties.hinge ?? "") === (editedSpec.properties.hinge ?? "")
            ) {
              upperValid = true;
              if (
                (eUpSpec.properties.open ?? "false") !== (editedSpec.properties.open ?? "false") ||
                (eUpSpec.properties.powered ?? "false") !== (editedSpec.properties.powered ?? "false")
              ) {
                upperStateMismatch = true;
              }
            }
          }
        }
        if (!upperValid) {
          pushFinding({
            ruleId: "DOOR_REMOVED_OR_BROKEN",
            severity: "ERROR",
            pos: { x: ex, y: ey + 1, z: ez },
            causeSignature: `${baseSpec.blockId}:half_broken`,
            message: `Base door ${baseSpec.blockId} at (${bx},${by},${bz}) lost its matching upper half at (${bx},${by + 1},${bz})`,
          });
          continue;
        }
        if (upperStateMismatch) {
          pushFinding({
            ruleId: "DOOR_STATE_MISMATCH",
            severity: "ERROR",
            pos: { x: ex, y: ey, z: ez },
            causeSignature: `${editedSpec.blockId}:open_powered_mismatch`,
            message: `Door ${editedSpec.blockId} at (${bx},${by},${bz}) has mismatched open/powered state between lower and upper halves`,
          });
        }
      }

      const facing = (editedSpec.properties.facing ?? baseSpec.properties.facing) as HorizontalDir | undefined;
      let approachDirs: readonly (readonly [number, number])[] = getDoorApproachDirs(facing);

      const isBaseSideClear = (dx: number, dz: number): boolean => {
        if (inBase(bx + dx, by, bz + dz) && inBase(bx + dx, by + 1, bz + dz)) {
          return (
            isDoorApproachCellClear(baseIr, bx + dx, by, bz + dz, 0, dx, dz) &&
            isDoorApproachCellClear(baseIr, bx + dx, by + 1, bz + dz, 1, dx, dz)
          );
        }
        // Edge-flush door: outside baseIr horizontally counts as clear only when expanded & explicitly edited in candidate
        if (!inBase(bx + dx, by, bz + dz) && inEdited(ex + dx, ey, ez + dz) && inEdited(ex + dx, ey + 1, ez + dz)) {
          return (
            editedIndices.has(voxelIndex(ex + dx, ey, ez + dz, size)) ||
            editedIndices.has(voxelIndex(ex + dx, ey + 1, ez + dz, size))
          );
        }
        return false;
      };

      // Fallback for sideways-placed open doors whose passage runs perpendicular to `facing`
      if (
        (facing === "north" || facing === "south" || facing === "east" || facing === "west") &&
        baseSpec.properties.open === "true" &&
        !approachDirs.some(([dx, dz]) => isBaseSideClear(dx, dz))
      ) {
        approachDirs = facing === "north" || facing === "south" ? [[1, 0], [-1, 0]] : [[0, -1], [0, 1]];
      }

      for (const [dx, dz] of approachDirs) {
        if (!isBaseSideClear(dx, dz)) continue;
        for (const dy of [0, 1] as const) {
          const ax = ex + dx, ay = ey + dy, az = ez + dz;
          if (!inEdited(ax, ay, az)) continue;
          const aIdx = voxelIndex(ax, ay, az, size);
          if (isUnsetPresence(presence[aIdx]!)) {
            pushFinding({
              ruleId: "UNVERIFIED_UNSET_COVERAGE",
              severity: "ERROR",
              pos: { x: ax, y: ay, z: az },
              causeSignature: `door_approach_unset:dy${dy}`,
              message: `Doorway (${bx},${by},${bz}) approach cell (${ax - ox},${ay - oy},${az - oz}) is UNSET/SKIP (clearance unverified)`,
            });
            continue;
          }
          if (isDoorApproachCellClear(editedIr, ax, ay, az, dy, dx, dz)) continue;
          const blockerId = presence[aIdx] === VoxelPresence.BLOCK
            ? palette[paletteIndices[aIdx]!]!.blockId
            : "minecraft:unknown";
          const pos = { x: ax, y: ay, z: az };
          const causeSig = `${editedSpec.blockId}:${blockerId}:dy${dy}`;
          pushFinding({
            ruleId: "DOOR_HEADROOM_BLOCKED",
            severity: "ERROR",
            pos,
            causeSignature: causeSig,
            message: `Blocked ${dy === 1 ? "upper headroom" : "lower passage"} at (${ax},${ay},${az}) by ${blockerId} for doorway (${bx},${by},${bz}) (${editedSpec.blockId})`,
          });
        }
      }
    }

    // Also catch any newly created orphan single half-door OR open/powered mismatch among edited voxels (P0-12 / P1-12 / Wave 4A B7)
    const checkedNewDoorMismatch = new Set<number>();
    for (const idx of editedIndices) {
      if (presence[idx] !== VoxelPresence.BLOCK) continue;
      const spec = palette[paletteIndices[idx]!]!;
      if (!spec.blockId.endsWith("_door")) continue;
      const { x: ex, y: ey, z: ez } = coordsFromIndex(idx, size);
      const isUpper = spec.properties.half === "upper";
      const mateY = isUpper ? ey - 1 : ey + 1;
      let hasMatchingMate = false;
      let mateStateMismatch = false;
      if (inEdited(ex, mateY, ez)) {
        const mi = voxelIndex(ex, mateY, ez, size);
        if (presence[mi] === VoxelPresence.BLOCK) {
          const mate = palette[paletteIndices[mi]!]!;
          if (
            mate.blockId === spec.blockId &&
            (isUpper ? mate.properties.half !== "upper" : mate.properties.half === "upper") &&
            (mate.properties.facing ?? "") === (spec.properties.facing ?? "") &&
            (mate.properties.hinge ?? "") === (spec.properties.hinge ?? "")
          ) {
            hasMatchingMate = true;
            if (
              (mate.properties.open ?? "false") !== (spec.properties.open ?? "false") ||
              (mate.properties.powered ?? "false") !== (spec.properties.powered ?? "false")
            ) {
              mateStateMismatch = true;
            }
          }
        }
      }
      if (!hasMatchingMate) {
        if (!isUpper && checkedBaseDoorLowerIndices.has(idx)) {
          const bx = ex - ox, by = ey - oy, bz = ez - oz;
          const baseAlreadyOrphan =
            inBase(bx, by, bz) &&
            baseIr.presence[voxelIndex(bx, by, bz, baseIr.size)] === VoxelPresence.BLOCK &&
            baseIr.palette[baseIr.paletteIndices[voxelIndex(bx, by, bz, baseIr.size)]!]!.blockId.endsWith("_door") &&
            (!inBase(bx, by + 1, bz) ||
              baseIr.presence[voxelIndex(bx, by + 1, bz, baseIr.size)] !== VoxelPresence.BLOCK ||
              !baseIr.palette[baseIr.paletteIndices[voxelIndex(bx, by + 1, bz, baseIr.size)]!]!.blockId.endsWith("_door"));
          if (baseAlreadyOrphan) continue;
        }
        pushFinding({
          ruleId: "DOOR_REMOVED_OR_BROKEN",
          severity: "ERROR",
          pos: { x: ex, y: ey, z: ez },
          causeSignature: `${spec.blockId}:${isUpper ? "orphan_upper" : "orphan_lower"}`,
          message: `Broken single half-door (${spec.blockId}, half=${spec.properties.half ?? "lower"}) at (${ex - ox},${ey - oy},${ez - oz}) lacks its matching ${isUpper ? "lower" : "upper"} half`,
        });
      } else if (mateStateMismatch) {
        const lowerIdx = isUpper ? voxelIndex(ex, ey - 1, ez, size) : idx;
        if (!checkedBaseDoorLowerIndices.has(lowerIdx) && !checkedNewDoorMismatch.has(lowerIdx)) {
          checkedNewDoorMismatch.add(lowerIdx);
          const lowerY = isUpper ? ey - 1 : ey;
          pushFinding({
            ruleId: "DOOR_STATE_MISMATCH",
            severity: "ERROR",
            pos: { x: ex, y: lowerY, z: ez },
            causeSignature: `${spec.blockId}:open_powered_mismatch`,
            message: `Newly placed door ${spec.blockId} at (${ex - ox},${lowerY - oy},${ez - oz}) has mismatched open/powered state between lower and upper halves`,
          });
        }
      }
    }
  }

  // --- CHECK 6: Deterministic Construction Defect — 45° Diagonal Glass Pane / Iron Bars Unsealed Wall Gap (Wave 4A B8: also re-checks panes adjacent to removed corner pillars!) ---
  if (editedIndices.size > 0) {
    const seenPairs = new Set<string>();
    let gapCount = 0;
    const isThinPane = (id: string) => id.endsWith("_pane") || id === "minecraft:iron_bars";
    const blockIdAt = (x: number, y: number, z: number): string | null => {
      if (x < 0 || y < 0 || z < 0 || x >= size.x || y >= size.y || z >= size.z) return null;
      const idx = voxelIndex(x, y, z, size);
      return presence[idx] === VoxelPresence.BLOCK ? palette[paletteIndices[idx]!]!.blockId : null;
    };
    const paneCandidates = new Set<number>();
    for (const idx of editedIndices) {
      if (presence[idx] === VoxelPresence.BLOCK && isThinPane(palette[paletteIndices[idx]!]!.blockId)) {
        paneCandidates.add(idx);
      }
      const { x, y, z } = coordsFromIndex(idx, size);
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const nx = x + dx, nz = z + dz;
        if (nx < 0 || nz < 0 || nx >= size.x || nz >= size.z) continue;
        const ni = voxelIndex(nx, y, nz, size);
        if (presence[ni] === VoxelPresence.BLOCK && isThinPane(palette[paletteIndices[ni]!]!.blockId)) {
          paneCandidates.add(ni);
        }
      }
    }
    for (const idx of paneCandidates) {
      if (gapCount >= 24) break;
      if (presence[idx] !== VoxelPresence.BLOCK) continue;
      const id = palette[paletteIndices[idx]!]!.blockId;
      if (!isThinPane(id)) continue;
      const { x, y, z } = coordsFromIndex(idx, size);
      for (const [dx, dz] of [[1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
        const nx = x + dx, nz = z + dz;
        const diagId = blockIdAt(nx, y, nz);
        if (!diagId || (!isThinPane(diagId) && !getBlockPhysics(snapshot, palette[paletteIndices[voxelIndex(nx, y, nz, size)]!]!).occludes)) continue;
        if (blockIdAt(x + dx, y, z) === null && blockIdAt(x, y, z + dz) === null) {
          const a = x < nx || (x === nx && z < nz) ? `${x},${y},${z}|${nx},${y},${nz}` : `${nx},${y},${nz}|${x},${y},${z}`;
          if (seenPairs.has(a)) continue;
          seenPairs.add(a);
          gapCount++;
          const pos = { x, y, z };
          const bp1 = toBase(pos);
          const bp2 = toBase({ x: nx, y, z: nz });
          pushFinding({
            ruleId: "UNSEALED_PANE_DIAGONAL_GAP",
            severity: "WARNING",
            pos,
            causeSignature: id,
            fingerprint: makeFingerprint("UNSEALED_PANE_DIAGONAL_GAP", pos, id),
            message: `Unsealed 45° diagonal gap at (${bp1.x},${bp1.y},${bp1.z})<->(${bp2.x},${bp2.y},${bp2.z}): ${id} cannot connect diagonally; use full glass or add a corner post`,
            advisoryOnly: true,
          });
          if (gapCount >= 24) break;
        }
      }
    }
  }

  // --- CHECK 7: Deterministic Construction Defect — Isolated Unskinned Exterior Patch inside Renovated Wall ---
  // Filters out immutable RED/YELLOW locked voxels, redstone/functional blocks, and natural terrain so advisories stay 100% actionable!
  if (editedIndices.size >= 50) {
    let patchCount = 0;
    const NATURAL_TERRAIN_SKIP = new Set<string>([
      "minecraft:grass_block", "minecraft:dirt", "minecraft:coarse_dirt", "minecraft:podzol",
      "minecraft:mycelium", "minecraft:rooted_dirt", "minecraft:mud", "minecraft:sand",
      "minecraft:red_sand", "minecraft:gravel", "minecraft:clay", "minecraft:snow_block",
      "minecraft:stone", "minecraft:deepslate", "minecraft:tuff", "minecraft:granite",
      "minecraft:diorite", "minecraft:andesite", "minecraft:water", "minecraft:lava",
    ]);
    const INTERIOR_FUNC_SKIP = new Set([
      "minecraft:bookshelf", "minecraft:chiseled_bookshelf", "minecraft:crafting_table",
      "minecraft:furnace", "minecraft:blast_furnace", "minecraft:smoker", "minecraft:enchanting_table",
      "minecraft:anvil", "minecraft:chipped_anvil", "minecraft:damaged_anvil", "minecraft:lectern",
      "minecraft:loom", "minecraft:smithing_table", "minecraft:cartography_table", "minecraft:grindstone",
      "minecraft:stonecutter", "minecraft:brewing_stand", "minecraft:ladder", "minecraft:scaffolding",
      "minecraft:jukebox", "minecraft:note_block", "minecraft:cauldron", "minecraft:composter",
    ]);
    const hasCeilingDirectlyAbove = (x: number, y: number, z: number): boolean => {
      const topY = Math.min(size.y - 1, y + 6);
      for (let cy = y + 2; cy <= topY; cy++) {
        const ci = voxelIndex(x, cy, z, size);
        if (presence[ci] !== VoxelPresence.BLOCK) continue;
        const cid = palette[paletteIndices[ci]!]!.blockId;
        if (cid.endsWith("_leaves")) continue;
        if (getBlockPhysics(snapshot, palette[paletteIndices[ci]!]!).occludes) return true;
      }
      return false;
    };
    const isImmutableBaseLock = (x: number, y: number, z: number): boolean => {
      const bx = x - ox, by = y - oy, bz = z - oz;
      if (bx < 0 || by < 0 || bz < 0 || bx >= baseIr.size.x || by >= baseIr.size.y || bz >= baseIr.size.z) return false;
      const perm = baseSnapshot.permissionMask[voxelIndex(bx, by, bz, baseIr.size)]!;
      return perm === PermissionCode.RED || perm === PermissionCode.YELLOW || perm === PermissionCode.READONLY;
    };
    const isSolidAt = (x: number, y: number, z: number): boolean => {
      if (x < 0 || y < 0 || z < 0 || x >= size.x || y >= size.y || z >= size.z) return false;
      const idx = voxelIndex(x, y, z, size);
      if (presence[idx] !== VoxelPresence.BLOCK) return false;
      return getBlockPhysics(snapshot, palette[paletteIndices[idx]!]!).occludes;
    };
    for (let i = 0; i < vol && patchCount < 12; i++) {
      if (editedIndices.has(i) || presence[i] !== VoxelPresence.BLOCK) continue;
      const spec = palette[paletteIndices[i]!]!;
      if (
        NATURAL_TERRAIN_SKIP.has(spec.blockId) ||
        INTERIOR_FUNC_SKIP.has(spec.blockId) ||
        spec.blockId.endsWith("_ore") ||
        spec.blockId.endsWith("_leaves")
      ) continue;
      if (isRedstoneComponent(spec.blockId) || isProtectedFunctionalBlock(spec.blockId)) continue;
      if (!getBlockPhysics(snapshot, spec).occludes) continue;
      const { x, y, z } = coordsFromIndex(i, size);
      if (isImmutableBaseLock(x, y, z)) continue;
      // Skip indoor stairs / sheltered interior wall/floor patches under a roof ceiling
      if (spec.blockId.endsWith("_stairs") && hasCeilingDirectlyAbove(x, y, z)) continue;
      let exposedHoriz = false;
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const ax = x + dx, az = z + dz;
        if (ax < 0 || az < 0 || ax >= size.x || az >= size.z || presence[voxelIndex(ax, y, az, size)] !== VoxelPresence.BLOCK) {
          exposedHoriz = true;
          break;
        }
      }
      if (!exposedHoriz) continue;
      let editedDiffSolidNeighbors = 0;
      let totalSolidNeighbors = 0;
      for (const [dx, dy, dz] of DIRS6) {
        const nx = x + dx, ny = y + dy, nz = z + dz;
        if (!isSolidAt(nx, ny, nz)) continue;
        totalSolidNeighbors++;
        const ni = voxelIndex(nx, ny, nz, size);
        if (editedIndices.has(ni) && palette[paletteIndices[ni]!]!.blockId !== spec.blockId) {
          editedDiffSolidNeighbors++;
        }
      }
      if (totalSolidNeighbors >= 3 && editedDiffSolidNeighbors >= 3) {
        patchCount++;
        const pos = { x, y, z };
        pushFinding({
          ruleId: "UNSKINNED_EXTERIOR_PATCH",
          severity: "WARNING",
          pos,
          causeSignature: spec.blockId,
          fingerprint: makeFingerprint("UNSKINNED_EXTERIOR_PATCH", pos, spec.blockId),
          message: `Unedited exterior block ${spec.blockId} at (${x},${y},${z}) is surrounded by ${editedDiffSolidNeighbors} renovated wall blocks (check for missed variant or patch)`,
          advisoryOnly: true,
        });
      }
    }
  }

  // --- CHECK 7: Non-blocking Outward Horizontal Expansion Overlap Reminder (`D-18`, survival_base >3 blocks) ---
  if (profile === "survival_base") {
    const expNegX = ox;
    const expPosX = Math.max(0, size.x - ox - baseIr.size.x);
    const expNegZ = oz;
    const expPosZ = Math.max(0, size.z - oz - baseIr.size.z);
    const maxHorizExp = Math.max(expNegX, expPosX, expNegZ, expPosZ);
    if (maxHorizExp > 3) {
      const h = getHumanLabelForRule("OUTWARD_EXPANSION_OVERLAP_HINT");
      advisories.push({
        ruleId: "OUTWARD_EXPANSION_OVERLAP_HINT",
        severity: "INFO",
        pos: { x: 0, y: 0, z: 0 },
        causeSignature: `horiz_expand_${maxHorizExp}`,
        fingerprint: `OUTWARD_EXPANSION_OVERLAP_HINT:${maxHorizExp}`,
        message: `Advisory: horizontal outward expansion reached ${maxHorizExp} blocks (negX=${expNegX}, posX=${expPosX}, negZ=${expNegZ}, posZ=${expPosZ}). Verify clearance against adjacent builds when pasting back into a survival world.`,
        advisoryOnly: true,
        humanLabel: h.humanLabel,
        ...(h.humanHint ? { humanHint: h.humanHint } : {}),
      });
    }
  }

  // --- CHECK 8: Survival Fire Safety — Lava / Fire Near Flammable Wood (`LAVA_FIRE_HAZARD`, D-20) ---
  // Faithful to vanilla MC `LavaFluid.randomTick` ignition box: air at dy=1 (3x3), dy=2 (5x5), or direct side touching flammable blocks.
  {
    const seenFlam = new Set<number>();
    const maxInheritedHazardDisplay = opts.scanAllFloating ? Number.POSITIVE_INFINITY : 24;
    const maxNewHazardDisplay = opts.scanAllFloating ? Number.POSITIVE_INFINITY : 64;
    let inheritedHazardDisplay = 0;
    let newHazardDisplay = 0;
    const inVol = (x: number, y: number, z: number) =>
      x >= 0 && y >= 0 && z >= 0 && x < size.x && y < size.y && z < size.z;

    const checkAirIgnitesFlammable = (ax: number, ay: number, az: number, srcIdx: number, srcPos: Vec3, srcId: string): void => {
      if (!inVol(ax, ay, az)) return;
      const airIdx = voxelIndex(ax, ay, az, size);
      if (presence[airIdx] !== VoxelPresence.AIR) return;
      for (const [dx, dy, dz] of DIRS6) {
        const fx = ax + dx, fy = ay + dy, fz = az + dz;
        if (!inVol(fx, fy, fz)) continue;
        const fIdx = voxelIndex(fx, fy, fz, size);
        if (presence[fIdx] !== VoxelPresence.BLOCK || seenFlam.has(fIdx)) continue;
        const fPi = paletteIndices[fIdx]!;
        if (!palPhys[fPi]!.flammable) continue;
        const fSpec = palette[fPi]!;
        if (editedIndices.size > 0 && !editedIndices.has(srcIdx) && !editedIndices.has(fIdx) && !editedIndices.has(airIdx)) {
          continue;
        }
        seenFlam.add(fIdx);
        const pos = { x: fx, y: fy, z: fz };
        const baseFinding = translateToBaseFinding({
          ruleId: "LAVA_FIRE_HAZARD",
          severity: profile === "survival_base" ? "ERROR" : "WARNING",
          pos,
          causeSignature: `${srcId}:${fSpec.blockId}`,
          fingerprintCause: `${srcId}:flammable`,
          message: `Fire hazard: flammable ${fSpec.blockId} at (${fx - ox},${fy - oy},${fz - oz}) can ignite from ${srcId} at (${srcPos.x - ox},${srcPos.y - oy},${srcPos.z - oz}) via air cell (${ax - ox},${ay - oy},${az - oz})`,
          advisoryOnly: profile === "creative_landmark",
        });
        // Wave 4A A4: Inherit pre-existing exposure position when swapping flammable materials (e.g. oak -> birch)
        let inherited = !baseFinding.advisoryOnly && isInheritedBaseDefect(baseFinding);
        if (!inherited && !baseFinding.advisoryOnly && baseIr !== editedIr) {
          const bfx = fx - ox, bfy = fy - oy, bfz = fz - oz;
          const bsx = srcPos.x - ox, bsy = srcPos.y - oy, bsz = srcPos.z - oz;
          const bax = ax - ox, bay = ay - oy, baz = az - oz;
          const inB = (tx: number, ty: number, tz: number) =>
            tx >= 0 && ty >= 0 && tz >= 0 && tx < baseIr.size.x && ty < baseIr.size.y && tz < baseIr.size.z;
          if (inB(bfx, bfy, bfz) && inB(bsx, bsy, bsz) && inB(bax, bay, baz)) {
            const bfIdx = voxelIndex(bfx, bfy, bfz, baseIr.size);
            const bsIdx = voxelIndex(bsx, bsy, bsz, baseIr.size);
            const baIdx = voxelIndex(bax, bay, baz, baseIr.size);
            const baseWasFlammable =
              baseIr.presence[bfIdx] === VoxelPresence.BLOCK &&
              getBlockPhysics(snapshot, baseIr.palette[baseIr.paletteIndices[bfIdx]!]!).flammable;
            const baseHadSameSrc =
              baseIr.presence[bsIdx] === VoxelPresence.BLOCK &&
              baseIr.palette[baseIr.paletteIndices[bsIdx]!]!.blockId === srcId;
            const baseAirOpen = baseIr.presence[baIdx] === VoxelPresence.AIR;
            let baseDy2Unsealed = true;
            if (srcId === "minecraft:lava" && bay - bsy === 2 && inB(bax, bsy + 1, baz)) {
              const bmIdx = voxelIndex(bax, bsy + 1, baz, baseIr.size);
              if (
                baseIr.presence[bmIdx] === VoxelPresence.BLOCK &&
                getBlockPhysics(snapshot, baseIr.palette[baseIr.paletteIndices[bmIdx]!]!).occludes
              ) {
                baseDy2Unsealed = false;
              }
            }
            if (baseWasFlammable && baseHadSameSrc && baseAirOpen && baseDy2Unsealed) {
              inherited = true;
            }
          }
        }
        if (inherited) {
          const suppress = inheritedHazardDisplay >= maxInheritedHazardDisplay;
          if (!suppress) inheritedHazardDisplay++;
          if (!suppress) inheritedWarnings.push({ ...baseFinding, severity: "WARNING" });
        } else {
          const suppress = newHazardDisplay >= maxNewHazardDisplay;
          if (!suppress) newHazardDisplay++;
          pushBaseFinding(baseFinding, suppress);
        }
      }
    };

    for (let i = 0; i < vol; i++) {
      if (presence[i] !== VoxelPresence.BLOCK) continue;
      const srcId = palette[paletteIndices[i]!]!.blockId;
      if (srcId !== "minecraft:lava" && srcId !== "minecraft:fire") continue;
      const srcPos = coordsFromIndex(i, size);
      const { x, y, z } = srcPos;
      if (srcId === "minecraft:lava") {
        // Direct horizontal air neighbors (dy=0)
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
          checkAirIgnitesFlammable(x + dx, y, z + dz, i, srcPos, srcId);
        }
        // Vanilla LavaFluid dy=1 (3x3)
        for (let dz = -1; dz <= 1; dz++) {
          for (let dx = -1; dx <= 1; dx++) {
            checkAirIgnitesFlammable(x + dx, y + 1, z + dz, i, srcPos, srcId);
          }
        }
        // Vanilla LavaFluid dy=2 (5x5, only when column below at dy=1 is not a full occluding seal)
        for (let dz = -2; dz <= 2; dz++) {
          for (let dx = -2; dx <= 2; dx++) {
            const mx = x + dx, my = y + 1, mz = z + dz;
            if (inVol(mx, my, mz)) {
              const mIdx = voxelIndex(mx, my, mz, size);
              if (presence[mIdx] === VoxelPresence.BLOCK && palPhys[paletteIndices[mIdx]!]!.occludes) continue;
            }
            checkAirIgnitesFlammable(x + dx, y + 2, z + dz, i, srcPos, srcId);
          }
        }
      } else {
        // Active fire: 3x4x3 upward/adjacent ignition envelope
        for (let dy = -1; dy <= 2; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            for (let dx = -1; dx <= 1; dx++) {
              checkAirIgnitesFlammable(x + dx, y + dy, z + dz, i, srcPos, srcId);
            }
          }
        }
      }
    }
  }

  // --- CHECK 9: Survival Villager Trading Cell y+1 Lock & Suffocation/Escape Check (`VILLAGER_STALL_BREACH`, D-20) ---
  if (editedIndices.size > 0 && baseIr.sidecar.entities.length > 0) {
    const VILLAGER_WORKSTATIONS = new Set<string>([
      "minecraft:lectern", "minecraft:composter", "minecraft:barrel", "minecraft:smoker",
      "minecraft:blast_furnace", "minecraft:cartography_table", "minecraft:fletching_table",
      "minecraft:grindstone", "minecraft:loom", "minecraft:smithing_table",
      "minecraft:stonecutter", "minecraft:brewing_stand", "minecraft:cauldron",
      "minecraft:water_cauldron", "minecraft:lava_cauldron", "minecraft:powder_snow_cauldron",
    ]);
    const baseSpecAt = (bx: number, by: number, bz: number) => {
      if (bx < 0 || by < 0 || bz < 0 || bx >= baseIr.size.x || by >= baseIr.size.y || bz >= baseIr.size.z) return null;
      const bi = voxelIndex(bx, by, bz, baseIr.size);
      return baseIr.presence[bi] === VoxelPresence.BLOCK ? baseIr.palette[baseIr.paletteIndices[bi]!]! : null;
    };
    const editedSpecAt = (ex: number, ey: number, ez: number) => {
      if (ex < 0 || ey < 0 || ez < 0 || ex >= size.x || ey >= size.y || ez >= size.z) return null;
      const ei = voxelIndex(ex, ey, ez, size);
      return presence[ei] === VoxelPresence.BLOCK ? palette[paletteIndices[ei]!]! : null;
    };

    for (const ent of baseIr.sidecar.entities) {
      const id = ent.meta.id;
      if (id !== "minecraft:villager" && id !== "minecraft:zombie_villager") continue;
      const bx = ent.meta.anchor.pos.x;
      const by = ent.meta.anchor.pos.y;
      const bz = ent.meta.anchor.pos.z;
      const vx = bx + ox, vy = by + oy, vz = bz + oz;

      // 1. Suffocation check at (vx, vy, vz) and (vx, vy+1, vz)
      for (const dy of [0, 1] as const) {
        const cur = editedSpecAt(vx, vy + dy, vz);
        if (cur && getBlockPhysics(snapshot, cur).occludes) {
          const pos = { x: vx, y: vy + dy, z: vz };
          pushFinding({
            ruleId: "VILLAGER_STALL_BREACH",
            severity: profile === "survival_base" ? "ERROR" : "WARNING",
            pos,
            causeSignature: `suffocate:${id}`,
            fingerprint: makeFingerprint("VILLAGER_STALL_BREACH", pos, `suffocate:${id}`),
            message: `Villager at (${bx},${by},${bz}) would suffocate inside ${cur.blockId} placed at (${bx},${by + dy},${bz})`,
            advisoryOnly: profile === "creative_landmark",
          });
        }
      }

      // 2. Horizontal y+1 retaining barrier removal (villager escape!) & workstation trading window seal
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const baseY1 = baseSpecAt(bx + dx, by + 1, bz + dz);
        const editY1 = editedSpecAt(vx + dx, vy + 1, vz + dz);
        const baseY0 = baseSpecAt(bx + dx, by, bz + dz);

        if (baseY1 !== null && editY1 === null) {
          const pos = { x: vx + dx, y: vy + 1, z: vz + dz };
          pushFinding({
            ruleId: "VILLAGER_STALL_BREACH",
            severity: profile === "survival_base" ? "ERROR" : "WARNING",
            pos,
            causeSignature: "y1_barrier_removed",
            fingerprint: makeFingerprint("VILLAGER_STALL_BREACH", pos, "y1_barrier_removed"),
            message: `Villager trading stall y+1 retaining barrier (${baseY1.blockId}) at (${bx + dx},${by + 1},${bz + dz}) was cleared to air — villager can escape!`,
            advisoryOnly: profile === "creative_landmark",
          });
        } else if (baseY0 && VILLAGER_WORKSTATIONS.has(baseY0.blockId) && baseY1 === null && editY1 !== null) {
          const ep = getBlockPhysics(snapshot, editY1);
          if (ep.occludes && ep.lightBlock === 15 && ep.isFaceSturdyUp && ep.isFaceSturdyDown && ep.isFaceSturdySide) {
            const pos = { x: vx + dx, y: vy + 1, z: vz + dz };
            pushFinding({
              ruleId: "VILLAGER_STALL_BREACH",
              severity: profile === "survival_base" ? "ERROR" : "WARNING",
              pos,
              causeSignature: "trading_window_sealed",
              fingerprint: makeFingerprint("VILLAGER_STALL_BREACH", pos, "trading_window_sealed"),
              message: `Villager trading window at (${bx + dx},${by + 1},${bz + dz}) above ${baseY0.blockId} was sealed with solid ${editY1.blockId}`,
              advisoryOnly: profile === "creative_landmark",
            });
          }
        }
      }

      // 3. Stall ceiling at y+2 removed (allows villager jump-escape over 1-tall barriers)
      const baseCeil = baseSpecAt(bx, by + 2, bz);
      const editCeil = editedSpecAt(vx, vy + 2, vz);
      if (baseCeil !== null && editCeil === null) {
        const pos = { x: vx, y: vy + 2, z: vz };
        pushFinding({
          ruleId: "VILLAGER_STALL_BREACH",
          severity: profile === "survival_base" ? "ERROR" : "WARNING",
          pos,
          causeSignature: "stall_ceiling_removed",
          fingerprint: makeFingerprint("VILLAGER_STALL_BREACH", pos, "stall_ceiling_removed"),
          message: `Villager stall ceiling (${baseCeil.blockId}) at (${bx},${by + 2},${bz}) was removed`,
          advisoryOnly: profile === "creative_landmark",
        });
      }
    }
  }

  // --- CHECK 10: User-banned blocklist enforcement (shared across active audit & trialRevertGroup!) ---
  const bannedList = opts.bannedBlockIds ?? [];
  if (bannedList.length > 0) {
    const bannedSet = new Set(
      bannedList.map((id) => {
        const clean = id.trim().toLowerCase();
        return clean.includes(":") ? clean : `minecraft:${clean}`;
      }),
    );
    const maxBannedDisplay = opts.scanAllFloating ? Number.POSITIVE_INFINITY : 64;
    let bannedDisplayCount = 0;
    for (let ey = 0; ey < size.y; ey++) {
      for (let ez = 0; ez < size.z; ez++) {
        for (let ex = 0; ex < size.x; ex++) {
          const ei = voxelIndex(ex, ey, ez, size);
          if (presence[ei] !== VoxelPresence.BLOCK) continue;
          const newSpec = palette[paletteIndices[ei]!]!;
          const newId = newSpec.blockId;
          if (!bannedSet.has(newId)) continue;
          const bx = ex - ox, by = ey - oy, bz = ez - oz;
          let exemptedByExistingCount = false;
          if (bx >= 0 && by >= 0 && bz >= 0 && bx < baseIr.size.x && by < baseIr.size.y && bz < baseIr.size.z) {
            const bi = voxelIndex(bx, by, bz, baseIr.size);
            if (baseIr.presence[bi] === VoxelPresence.BLOCK) {
              const oldSpec = baseIr.palette[baseIr.paletteIndices[bi]!]!;
              // Only exempt if blockId matches AND no additional banned items were added (e.g., single->double slab or candle 1->4 MUST fire!)
              if (oldSpec.blockId === newId && itemCountForBlockSpec(newSpec) <= itemCountForBlockSpec(oldSpec)) {
                exemptedByExistingCount = true;
              }
            }
          }
          if (exemptedByExistingCount) continue;
          // P0-10: Pass array-space editedPos ONCE into pushFinding -> translateToBaseFinding translates pos & fingerprint cleanly to (bx,by,bz)
          const editedPos = { x: ex, y: ey, z: ez };
          const suppress = bannedDisplayCount >= maxBannedDisplay;
          if (!suppress) bannedDisplayCount++;
          pushFinding({
            ruleId: "USER_BANNED_BLOCK",
            severity: "ERROR",
            pos: editedPos,
            causeSignature: `banned:${newId}`,
            message: `Placed user-banned block ${newId} at (${bx},${by},${bz})`,
          }, suppress);
        }
      }
    }
  }

  // --- CHECK 11–15 (Wave 4A): Partition Bypass/Glass Seam, Enchanting Air-Gap & Sealed Containers (B1),
  // Redstone Power Env (B4), Rail/Waterway Clearance & Continuity (B5), and New Indoor Dark Spots (B9) ---
  if (editedIndices.size > 0) {
    let chMinX = size.x, chMinY = size.y, chMinZ = size.z;
    let chMaxX = -1, chMaxY = -1, chMaxZ = -1;
    for (const idx of editedIndices) {
      const p = coordsFromIndex(idx, size);
      if (p.x < chMinX) chMinX = p.x; if (p.x > chMaxX) chMaxX = p.x;
      if (p.y < chMinY) chMinY = p.y; if (p.y > chMaxY) chMaxY = p.y;
      if (p.z < chMinZ) chMinZ = p.z; if (p.z > chMaxZ) chMaxZ = p.z;
    }

    const inBaseBox = (x: number, y: number, z: number) =>
      x >= 0 && y >= 0 && z >= 0 && x < baseIr.size.x && y < baseIr.size.y && z < baseIr.size.z;
    const inEdBox = (x: number, y: number, z: number) =>
      x >= 0 && y >= 0 && z >= 0 && x < size.x && y < size.y && z < size.z;

    const isGlassAny = (bid: string): boolean =>
      isFullGlassBlock(bid) || bid === "minecraft:tinted_glass" || bid.endsWith("_pane");

    // --- CHECK 11a: ROOM_PARTITION_BYPASSED (2-block walkable interior air BFS, not passing through doors/glass!) ---
    {
      const roiMinX = Math.max(0, chMinX - 4), roiMaxX = Math.min(size.x - 1, chMaxX + 4);
      const roiMinY = Math.max(0, chMinY - 4), roiMaxY = Math.min(size.y - 1, chMaxY + 4);
      const roiMinZ = Math.max(0, chMinZ - 4), roiMaxZ = Math.min(size.z - 1, chMaxZ + 4);

      const isPassableInteriorNoDoor = (irObj: CanonicalVoxelIR, idx: number): boolean => {
        const pres = irObj.presence[idx]!;
        if (pres === VoxelPresence.AIR) return true;
        if (pres !== VoxelPresence.BLOCK) return false;
        const bid = irObj.palette[irObj.paletteIndices[idx]!]!.blockId;
        if (isThinBarrierBlock(bid) || bid.endsWith("_door") || bid.endsWith("_fence_gate") || bid.endsWith("_trapdoor")) {
          return false;
        }
        const phys = getBlockPhysics(snapshot, irObj.palette[irObj.paletteIndices[idx]!]!);
        return phys.isAir || (!phys.occludes && !phys.isFaceSturdyUp && !phys.isFluid);
      };

      const hasIndoorCeiling = (irObj: CanonicalVoxelIR, x: number, y: number, z: number): boolean => {
        const topY = Math.min(irObj.size.y - 1, y + 16);
        for (let cy = y + 2; cy <= topY; cy++) {
          const ci = voxelIndex(x, cy, z, irObj.size);
          if (irObj.presence[ci] !== VoxelPresence.BLOCK) continue;
          const cid = irObj.palette[irObj.paletteIndices[ci]!]!.blockId;
          if (cid.endsWith("_leaves")) continue;
          if (isGlassAny(cid) || getBlockPhysics(snapshot, irObj.palette[irObj.paletteIndices[ci]!]!).occludes) {
            return true;
          }
        }
        return false;
      };

      const isWalkableInteriorCell = (irObj: CanonicalVoxelIR, x: number, y: number, z: number): boolean => {
        if (x < 0 || y < 1 || z < 0 || x >= irObj.size.x || y + 1 >= irObj.size.y || z >= irObj.size.z) return false;
        const floorIdx = voxelIndex(x, y - 1, z, irObj.size);
        if (irObj.presence[floorIdx] !== VoxelPresence.BLOCK) return false;
        const fPhys = getBlockPhysics(snapshot, irObj.palette[irObj.paletteIndices[floorIdx]!]!);
        if (fPhys.isAir || fPhys.isFluid) return false;
        const footIdx = voxelIndex(x, y, z, irObj.size);
        const headIdx = voxelIndex(x, y + 1, z, irObj.size);
        if (!isPassableInteriorNoDoor(irObj, footIdx) || !isPassableInteriorNoDoor(irObj, headIdx)) return false;
        return hasIndoorCeiling(irObj, x, y, z);
      };

      // Base interior walkable components over wide box (prevents ROI crop from artificially splitting one U-shaped room!)
      const bVol = baseIr.size.x * baseIr.size.y * baseIr.size.z;
      const bPad = bVol <= 250_000 ? Math.max(baseIr.size.x, baseIr.size.y, baseIr.size.z) : 16;
      const bMinX = Math.max(0, chMinX - ox - bPad), bMaxX = Math.min(baseIr.size.x - 1, chMaxX - ox + bPad);
      const bMinY = Math.max(1, chMinY - oy - bPad), bMaxY = Math.min(baseIr.size.y - 2, chMaxY - oy + bPad);
      const bMinZ = Math.max(0, chMinZ - oz - bPad), bMaxZ = Math.min(baseIr.size.z - 1, chMaxZ - oz + bPad);

      const baseWalkable = new Uint8Array(bVol);
      for (let y = bMinY; y <= bMaxY; y++) {
        for (let z = bMinZ; z <= bMaxZ; z++) {
          for (let x = bMinX; x <= bMaxX; x++) {
            if (isWalkableInteriorCell(baseIr, x, y, z)) {
              baseWalkable[voxelIndex(x, y, z, baseIr.size)] = 1;
            }
          }
        }
      }
      const baseComp = new Int32Array(bVol);
      const baseCompSize = new Map<number, number>();
      let nextBaseComp = 0;
      const bq: number[] = [];
      for (let y = bMinY; y <= bMaxY; y++) {
        for (let z = bMinZ; z <= bMaxZ; z++) {
          for (let x = bMinX; x <= bMaxX; x++) {
            const bi = voxelIndex(x, y, z, baseIr.size);
            if (!baseWalkable[bi] || baseComp[bi] !== 0) continue;
            const cid = ++nextBaseComp;
            let cnt = 0;
            baseComp[bi] = cid;
            bq.length = 0;
            bq.push(bi);
            let qh = 0;
            while (qh < bq.length) {
              const cur = bq[qh++]!;
              cnt++;
              const cp = coordsFromIndex(cur, baseIr.size);
              for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
                for (const dy of [0, 1, -1] as const) {
                  const nx = cp.x + dx, ny = cp.y + dy, nz = cp.z + dz;
                  if (nx < bMinX || ny < bMinY || nz < bMinZ || nx > bMaxX || ny > bMaxY || nz > bMaxZ) continue;
                  const ni = voxelIndex(nx, ny, nz, baseIr.size);
                  if (baseWalkable[ni] && baseComp[ni] === 0) {
                    baseComp[ni] = cid;
                    bq.push(ni);
                  }
                }
              }
            }
            baseCompSize.set(cid, cnt);
          }
        }
      }

      if (nextBaseComp >= 2) {
        // Compute after-IR interior walkable components inside ROI ± 4
        const rSx = roiMaxX - roiMinX + 1;
        const rSy = roiMaxY - roiMinY + 1;
        const rSz = roiMaxZ - roiMinZ + 1;
        const rVol = rSx * rSy * rSz;
        const rIdx = (x: number, y: number, z: number) => ((y - roiMinY) * rSz + (z - roiMinZ)) * rSx + (x - roiMinX);
        const rCoords = (ri: number): Vec3 => {
          const lay = rSx * rSz;
          const ry = Math.floor(ri / lay);
          const rem = ri - ry * lay;
          const rz = Math.floor(rem / rSx);
          return { x: rem - rz * rSx + roiMinX, y: ry + roiMinY, z: rz + roiMinZ };
        };

        const afterWalk = new Uint8Array(rVol);
        for (let y = Math.max(1, roiMinY); y <= Math.min(size.y - 2, roiMaxY); y++) {
          for (let z = roiMinZ; z <= roiMaxZ; z++) {
            for (let x = roiMinX; x <= roiMaxX; x++) {
              if (isWalkableInteriorCell(editedIr, x, y, z)) {
                afterWalk[rIdx(x, y, z)] = 1;
              }
            }
          }
        }

        const afterComp = new Int32Array(rVol);
        const afterToBaseComps = new Map<number, Map<number, number[]>>(); // afterCid -> (baseCid -> list of rIdx)
        let nextAfterComp = 0;
        const aq: number[] = [];
        for (let ri = 0; ri < rVol; ri++) {
          if (!afterWalk[ri] || afterComp[ri] !== 0) continue;
          const aid = ++nextAfterComp;
          afterComp[ri] = aid;
          aq.length = 0;
          aq.push(ri);
          let qh = 0;
          const bMap = new Map<number, number[]>();
          while (qh < aq.length) {
            const cur = aq[qh++]!;
            const cp = rCoords(cur);
            const bx = cp.x - ox, by = cp.y - oy, bz = cp.z - oz;
            if (inBaseBox(bx, by, bz)) {
              const bc = baseComp[voxelIndex(bx, by, bz, baseIr.size)]!;
              if (bc > 0 && (baseCompSize.get(bc) ?? 0) >= 2) {
                let list = bMap.get(bc);
                if (!list) {
                  list = [];
                  bMap.set(bc, list);
                }
                list.push(cur);
              }
            }
            for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
              for (const dy of [0, 1, -1] as const) {
                const nx = cp.x + dx, ny = cp.y + dy, nz = cp.z + dz;
                if (nx < roiMinX || ny < roiMinY || nz < roiMinZ || nx > roiMaxX || ny > roiMaxY || nz > roiMaxZ) continue;
                const nri = rIdx(nx, ny, nz);
                if (afterWalk[nri] && afterComp[nri] === 0) {
                  afterComp[nri] = aid;
                  aq.push(nri);
                }
              }
            }
          }
          if (bMap.size >= 2) {
            afterToBaseComps.set(aid, bMap);
          }
        }

        const reportedMergedPairs = new Set<string>();
        for (const [aid, bMap] of afterToBaseComps.entries()) {
          const baseCids = [...bMap.keys()].sort((a, b) => a - b);
          for (let ci = 0; ci < baseCids.length; ci++) {
            for (let cj = ci + 1; cj < baseCids.length; cj++) {
              const cidA = baseCids[ci]!;
              const cidB = baseCids[cj]!;
              const pairKey = `${cidA}|${cidB}`;
              if (reportedMergedPairs.has(pairKey)) continue;
              reportedMergedPairs.add(pairKey);

              // Shortest-path BFS from cidA cells to cidB cells within afterComp === aid to pinpoint the exact bypass coord!
              const parent = new Int32Array(rVol).fill(-1);
              const visited = new Uint8Array(rVol);
              const targetSet = new Set<number>(bMap.get(cidB)!);
              const pq: number[] = [];
              for (const startRi of bMap.get(cidA)!) {
                visited[startRi] = 1;
                pq.push(startRi);
              }
              let hitRi = -1;
              let pqh = 0;
              while (pqh < pq.length && hitRi === -1) {
                const cur = pq[pqh++]!;
                const cp = rCoords(cur);
                for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
                  for (const dy of [0, 1, -1] as const) {
                    const nx = cp.x + dx, ny = cp.y + dy, nz = cp.z + dz;
                    if (nx < roiMinX || ny < roiMinY || nz < roiMinZ || nx > roiMaxX || ny > roiMaxY || nz > roiMaxZ) continue;
                    const nri = rIdx(nx, ny, nz);
                    if (afterComp[nri] !== aid || visited[nri]) continue;
                    visited[nri] = 1;
                    parent[nri] = cur;
                    if (targetSet.has(nri)) {
                      hitRi = nri;
                      break;
                    }
                    pq.push(nri);
                  }
                  if (hitRi !== -1) break;
                }
              }

              // Walk path and find the newly walkable bridge cell (prefer cell directly abutting a base partition wall!)
              const pathCoords: Vec3[] = [];
              for (let cur = hitRi; cur !== -1; cur = parent[cur]!) {
                pathCoords.push(rCoords(cur));
              }
              const bridgeCoords = pathCoords.filter((p) => {
                const bx = p.x - ox, by = p.y - oy, bz = p.z - oz;
                if (!inBaseBox(bx, by, bz)) return true;
                return baseWalkable[voxelIndex(bx, by, bz, baseIr.size)] === 0;
              });
              let bypassPos: Vec3 = bridgeCoords[Math.floor(bridgeCoords.length / 2)] ?? pathCoords[Math.floor(pathCoords.length / 2)] ?? rCoords(bMap.get(cidA)![0]!);
              // Prefer a bridge cell orthogonally adjacent to a surviving base solid wall (e.g. (52,20,183) next to partition wall at (53,20,183))
              for (const cand of bridgeCoords) {
                let adjSolidWall = false;
                for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
                  const nx = cand.x + dx, nz = cand.z + dz;
                  if (!inEdBox(nx, cand.y, nz)) continue;
                  const ni = voxelIndex(nx, cand.y, nz, size);
                  if (presence[ni] !== VoxelPresence.BLOCK) continue;
                  const nSpec = palette[paletteIndices[ni]!]!;
                  if (isGlassAny(nSpec.blockId) || !getBlockPhysics(snapshot, nSpec).occludes) continue;
                  const bnx = nx - ox, bny = cand.y - oy, bnz = nz - oz;
                  if (inBaseBox(bnx, bny, bnz) && baseIr.presence[voxelIndex(bnx, bny, bnz, baseIr.size)] === VoxelPresence.BLOCK) {
                    adjSolidWall = true;
                    break;
                  }
                }
                if (adjSolidWall) {
                  bypassPos = cand;
                  break;
                }
              }

              const bbp = toBase(bypassPos);
              pushFinding({
                ruleId: "ROOM_PARTITION_BYPASSED",
                severity: "ERROR",
                pos: bypassPos,
                causeSignature: `partition_bypass:${cidA}_${cidB}`,
                message: `Interior room partition bypassed at (${bbp.x},${bbp.y},${bbp.z}): two previously separate indoor rooms merged without a door`,
              });
            }
          }
        }
      }
    }

    // --- CHECK 11b: PARTITION_ABUTS_CONTINUOUS_GLASS (solid partition depth>=3 hitting continuous glass pane/wall) ---
    {
      const gMinX = Math.max(0, chMinX - 4), gMaxX = Math.min(size.x - 1, chMaxX + 4);
      const gMinY = Math.max(0, chMinY - 4), gMaxY = Math.min(size.y - 1, chMaxY + 4);
      const gMinZ = Math.max(0, chMinZ - 4), gMaxZ = Math.min(size.z - 1, chMaxZ + 4);

      const isSolidOpaqueNonGlass = (x: number, y: number, z: number): boolean => {
        if (!inEdBox(x, y, z)) return false;
        const idx = voxelIndex(x, y, z, size);
        if (presence[idx] !== VoxelPresence.BLOCK) return false;
        const spec = palette[paletteIndices[idx]!]!;
        if (isGlassAny(spec.blockId) || spec.blockId.endsWith("_leaves")) return false;
        const phys = getBlockPhysics(snapshot, spec);
        return phys.occludes && phys.lightBlock === 15;
      };
      const isGlassAt = (x: number, y: number, z: number): boolean => {
        if (!inEdBox(x, y, z)) return false;
        const idx = voxelIndex(x, y, z, size);
        return presence[idx] === VoxelPresence.BLOCK && isGlassAny(palette[paletteIndices[idx]!]!.blockId);
      };

      const seenGlassSeams = new Set<string>();
      for (let y = gMinY; y <= gMaxY; y++) {
        for (let z = gMinZ; z <= gMaxZ; z++) {
          for (let x = gMinX; x <= gMaxX; x++) {
            if (!isGlassAt(x, y, z)) continue;
            const gIdx = voxelIndex(x, y, z, size);
            for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
              // Both perpendicular neighbors of the glass cell must also be glass (continuous glass plane!)
              const perp1x = x - dz, perp1z = z + dx;
              const perp2x = x + dz, perp2z = z - dx;
              if (!isGlassAt(perp1x, y, perp1z) || !isGlassAt(perp2x, y, perp2z)) continue;
              // Solid partition of depth >= 3 terminating orthogonally at (x - dx, y, z - dz)
              const px = x - dx, pz = z - dz;
              if (
                !isSolidOpaqueNonGlass(px, y, pz) ||
                !isSolidOpaqueNonGlass(px - dx, y, pz - dz) ||
                !isSolidOpaqueNonGlass(px - 2 * dx, y, pz - 2 * dz)
              ) {
                continue;
              }
              // Must be a partition (at least one side perpendicular to the partition end is open air, not a solid wall parallel to glass)
              const side1Solid = isSolidOpaqueNonGlass(px - dz, y, pz + dx);
              const side2Solid = isSolidOpaqueNonGlass(px + dz, y, pz - dx);
              if (side1Solid && side2Solid) continue;

              // Only trigger if this seam or its adjacent glass/partition end was edited
              const pIdx = voxelIndex(px, y, pz, size);
              const p1Idx = voxelIndex(perp1x, y, perp1z, size);
              const p2Idx = voxelIndex(perp2x, y, perp2z, size);
              if (
                !editedIndices.has(gIdx) &&
                !editedIndices.has(pIdx) &&
                !editedIndices.has(p1Idx) &&
                !editedIndices.has(p2Idx)
              ) {
                continue;
              }

              const seamKey = `${x},${z}|${dx},${dz}`;
              if (seenGlassSeams.has(seamKey)) continue;
              seenGlassSeams.add(seamKey);
              const bgp = toBase({ x, y, z });
              pushFinding({
                ruleId: "PARTITION_ABUTS_CONTINUOUS_GLASS",
                severity: "WARNING",
                pos: { x, y, z },
                causeSignature: `partition_glass_seam:${dx}_${dz}`,
                message: `Solid interior partition terminates directly against continuous glass at (${bgp.x},${bgp.y},${bgp.z}) — add a solid mullion/pillar at the seam`,
                advisoryOnly: true,
              });
            }
          }
        }
      }
    }

    // --- CHECK 12 (Wave 4A B1): Enchanting Table 1-Block Air Gap + Sealed Containers/Workstations ---
    {
      const SEALABLE_WORKSTATIONS = new Set<string>([
        "minecraft:barrel",
        "minecraft:chest",
        "minecraft:trapped_chest",
        "minecraft:ender_chest",
        "minecraft:crafting_table",
        "minecraft:furnace",
        "minecraft:blast_furnace",
        "minecraft:smoker",
      ]);

      const isFaceInteractable = (irObj: CanonicalVoxelIR, x: number, y: number, z: number): boolean => {
        if (x < 0 || y < 0 || z < 0 || x >= irObj.size.x || y >= irObj.size.y || z >= irObj.size.z) return true;
        const idx = voxelIndex(x, y, z, irObj.size);
        const pres = irObj.presence[idx]!;
        if (pres === VoxelPresence.AIR) return true;
        if (pres !== VoxelPresence.BLOCK) return false;
        const spec = irObj.palette[irObj.paletteIndices[idx]!]!;
        if (isFullGlassBlock(spec.blockId) || spec.blockId === "minecraft:tinted_glass") return false;
        const phys = getBlockPhysics(snapshot, spec);
        return !phys.occludes;
      };

      const baseVol = baseIr.size.x * baseIr.size.y * baseIr.size.z;
      const reportedEnchantGaps = new Set<string>();
      for (let bi = 0; bi < baseVol; bi++) {
        if (baseIr.presence[bi] !== VoxelPresence.BLOCK) continue;
        const bSpec = baseIr.palette[baseIr.paletteIndices[bi]!]!;
        const bid = bSpec.blockId;
        const { x: bx, y: by, z: bz } = coordsFromIndex(bi, baseIr.size);
        const ex = bx + ox, ey = by + oy, ez = bz + oz;
        if (!inEdBox(ex, ey, ez)) continue;
        const ei = voxelIndex(ex, ey, ez, size);
        if (presence[ei] !== VoxelPresence.BLOCK || palette[paletteIndices[ei]!]!.blockId !== bid) continue;

        if (bid === "minecraft:enchanting_table") {
          for (let dy = 0; dy <= 1; dy++) {
            for (let dz = -2; dz <= 2; dz++) {
              for (let dx = -2; dx <= 2; dx++) {
                if (Math.max(Math.abs(dx), Math.abs(dz)) !== 2) continue;
                if (!inBaseBox(bx + dx, by + dy, bz + dz) || !inEdBox(ex + dx, ey + dy, ez + dz)) continue;
                const bShelfIdx = voxelIndex(bx + dx, by + dy, bz + dz, baseIr.size);
                const eShelfIdx = voxelIndex(ex + dx, ey + dy, ez + dz, size);
                if (
                  baseIr.presence[bShelfIdx] !== VoxelPresence.BLOCK ||
                  baseIr.palette[baseIr.paletteIndices[bShelfIdx]!]!.blockId !== "minecraft:bookshelf" ||
                  presence[eShelfIdx] !== VoxelPresence.BLOCK ||
                  palette[paletteIndices[eShelfIdx]!]!.blockId !== "minecraft:bookshelf"
                ) {
                  continue;
                }
                const gx = Math.trunc(dx / 2), gz = Math.trunc(dz / 2);
                if (!inBaseBox(bx + gx, by + dy, bz + gz) || !inEdBox(ex + gx, ey + dy, ez + gz)) continue;
                const bGapIdx = voxelIndex(bx + gx, by + dy, bz + gz, baseIr.size);
                const eGapIdx = voxelIndex(ex + gx, ey + dy, ez + gz, size);
                if (baseIr.presence[bGapIdx] === VoxelPresence.AIR && presence[eGapIdx] !== VoxelPresence.AIR) {
                  const gk = posKey(ex + gx, ey + dy, ez + gz);
                  if (reportedEnchantGaps.has(gk)) continue;
                  reportedEnchantGaps.add(gk);
                  const blocker =
                    presence[eGapIdx] === VoxelPresence.BLOCK
                      ? palette[paletteIndices[eGapIdx]!]!.blockId
                      : "UNSET";
                  pushFinding({
                    ruleId: "ENCHANTING_AIR_GAP_BLOCKED",
                    severity: profile === "survival_base" ? "ERROR" : "WARNING",
                    pos: { x: ex + gx, y: ey + dy, z: ez + gz },
                    causeSignature: `enchant_gap:${blocker}`,
                    message: `Enchanting air gap at (${bx + gx},${by + dy},${bz + gz}) between enchanting_table (${bx},${by},${bz}) and bookshelf was blocked by ${blocker}`,
                    advisoryOnly: profile === "creative_landmark",
                  });
                }
              }
            }
          }
        }

        if (SEALABLE_WORKSTATIONS.has(bid)) {
          let baseOpen = 0;
          let afterOpen = 0;
          for (const [dx, dy, dz] of DIRS6) {
            if (isFaceInteractable(baseIr, bx + dx, by + dy, bz + dz)) baseOpen++;
            if (isFaceInteractable(editedIr, ex + dx, ey + dy, ez + dz)) afterOpen++;
          }
          if (baseOpen > 0 && afterOpen === 0) {
            pushFinding({
              ruleId: "CONTAINER_SEALED_OFF",
              severity: profile === "survival_base" ? "ERROR" : "WARNING",
              pos: { x: ex, y: ey, z: ez },
              causeSignature: `sealed:${bid}`,
              message: `Previously accessible ${bid} at (${bx},${by},${bz}) lost all open interaction faces`,
              advisoryOnly: profile === "creative_landmark",
            });
          }
        }
      }
    }

    // --- CHECK 13 (Wave 4A B4): Newly Placed or Removed Power Sources Adjacent to Locked Redstone/Hoppers ---
    {
      const isPowerSourceBlock = (bid: string): boolean =>
        bid === "minecraft:redstone_block" ||
        bid === "minecraft:redstone_torch" ||
        bid === "minecraft:redstone_wall_torch" ||
        bid === "minecraft:lever" ||
        bid === "minecraft:daylight_detector" ||
        bid === "minecraft:observer" ||
        bid === "minecraft:trapped_chest" ||
        bid === "minecraft:target" ||
        bid === "minecraft:lightning_rod" ||
        bid === "minecraft:detector_rail" ||
        bid === "minecraft:lectern" ||
        bid.includes("sculk_sensor") ||
        bid.endsWith("_button") ||
        bid.endsWith("_pressure_plate");

      const isSensitiveRedstoneDevice = (bid: string): boolean =>
        bid === "minecraft:hopper" ||
        bid === "minecraft:dispenser" ||
        bid === "minecraft:dropper" ||
        bid === "minecraft:crafter" ||
        bid === "minecraft:piston" ||
        bid === "minecraft:sticky_piston" ||
        bid === "minecraft:redstone_wire" ||
        bid === "minecraft:repeater" ||
        bid === "minecraft:comparator" ||
        bid === "minecraft:redstone_lamp" ||
        bid === "minecraft:note_block" ||
        bid === "minecraft:tnt" ||
        bid === "minecraft:powered_rail" ||
        bid === "minecraft:activator_rail" ||
        bid === "minecraft:iron_door" ||
        bid === "minecraft:iron_trapdoor" ||
        bid.includes("copper_bulb");

      for (const idx of editedIndices) {
        const pos = coordsFromIndex(idx, size);
        const bx = pos.x - ox, by = pos.y - oy, bz = pos.z - oz;
        const afterId = presence[idx] === VoxelPresence.BLOCK ? palette[paletteIndices[idx]!]!.blockId : null;
        const baseId =
          inBaseBox(bx, by, bz) && baseIr.presence[voxelIndex(bx, by, bz, baseIr.size)] === VoxelPresence.BLOCK
            ? baseIr.palette[baseIr.paletteIndices[voxelIndex(bx, by, bz, baseIr.size)]!]!.blockId
            : null;
        const wasPower = baseId !== null && isPowerSourceBlock(baseId);
        const isPower = afterId !== null && isPowerSourceBlock(afterId);
        if (wasPower === isPower) continue;

        const affectedDevices: string[] = [];
        const seenDev = new Set<string>();
        const checkDevice = (tx: number, ty: number, tz: number) => {
          if (!inEdBox(tx, ty, tz)) return;
          const ti = voxelIndex(tx, ty, tz, size);
          if (editedIndices.has(ti) || presence[ti] !== VoxelPresence.BLOCK) return;
          const tId = palette[paletteIndices[ti]!]!.blockId;
          const tbx = tx - ox, tby = ty - oy, tbz = tz - oz;
          const isLockedRed =
            inBaseBox(tbx, tby, tbz) &&
            baseSnapshot.permissionMask[voxelIndex(tbx, tby, tbz, baseIr.size)] === PermissionCode.RED;
          if (!isSensitiveRedstoneDevice(tId) && !isLockedRed) return;
          if (isPowerSourceBlock(tId) && !isSensitiveRedstoneDevice(tId)) return;
          const dk = `${tId}@(${tbx},${tby},${tbz})`;
          if (!seenDev.has(dk)) {
            seenDev.add(dk);
            affectedDevices.push(dk);
          }
        };

        for (const [dx, dy, dz] of DIRS6) {
          const nx = pos.x + dx, ny = pos.y + dy, nz = pos.z + dz;
          checkDevice(nx, ny, nz);
          // 1-hop through a conductive block (e.g. lever/torch strongly powering a solid block touching a hopper/piston)
          if (inEdBox(nx, ny, nz)) {
            const ni = voxelIndex(nx, ny, nz, size);
            if (presence[ni] === VoxelPresence.BLOCK && getBlockPhysics(snapshot, palette[paletteIndices[ni]!]!).isRedstoneConductor) {
              for (const [dx2, dy2, dz2] of DIRS6) {
                const hx = nx + dx2, hy = ny + dy2, hz = nz + dz2;
                if (hx === pos.x && hy === pos.y && hz === pos.z) continue;
                checkDevice(hx, hy, hz);
              }
            }
          }
        }

        if (affectedDevices.length > 0) {
          const action = isPower ? `added ${afterId}` : `removed ${baseId}`;
          pushFinding({
            ruleId: "REDSTONE_POWER_ENV_CHANGED",
            severity: "WARNING",
            pos,
            causeSignature: `${isPower ? "added" : "removed"}:${isPower ? afterId : baseId}`,
            message: `Redstone power environment changed at (${bx},${by},${bz}) (${action}) adjacent to locked/redstone device(s): ${affectedDevices.slice(0, 6).join(", ")}`,
          });
        }
      }
    }

    // --- CHECK 14 (Wave 4A B5): Rail Clearance/Continuity + Ice Boatway & Bubble Column Clearance ---
    {
      const baseVol = baseIr.size.x * baseIr.size.y * baseIr.size.z;
      const baseBlockSpecAt = (x: number, y: number, z: number): BlockStateSpec | null => {
        if (!inBaseBox(x, y, z)) return null;
        const bi = voxelIndex(x, y, z, baseIr.size);
        return baseIr.presence[bi] === VoxelPresence.BLOCK ? baseIr.palette[baseIr.paletteIndices[bi]!]! : null;
      };
      const isBlockingOverhead = (ex: number, ey: number, ez: number): string | null => {
        if (!inEdBox(ex, ey, ez)) return null;
        const ei = voxelIndex(ex, ey, ez, size);
        if (presence[ei] !== VoxelPresence.BLOCK) return null;
        const spec = palette[paletteIndices[ei]!]!;
        const phys = getBlockPhysics(snapshot, spec);
        if (phys.isAir || phys.isFluid) return null;
        if (spec.blockId.endsWith("_sign") || spec.blockId.includes("torch") || spec.blockId.endsWith("_button") || spec.blockId.endsWith("_fence_gate")) {
          return null;
        }
        return phys.occludes || phys.isFaceSturdyDown || phys.isFaceSturdySide || isThinBarrierBlock(spec.blockId)
          ? spec.blockId
          : null;
      };

      const checkedBubbleCols = new Set<string>();
      for (let bi = 0; bi < baseVol; bi++) {
        if (baseIr.presence[bi] !== VoxelPresence.BLOCK) continue;
        const bSpec = baseIr.palette[baseIr.paletteIndices[bi]!]!;
        const bid = bSpec.blockId;
        const { x: bx, y: by, z: bz } = coordsFromIndex(bi, baseIr.size);
        const ex = bx + ox, ey = by + oy, ez = bz + oz;
        if (!inEdBox(ex, ey, ez)) continue;

        if (isAnyRailBlockId(bid)) {
          const ei = voxelIndex(ex, ey, ez, size);
          const stillRail = presence[ei] === VoxelPresence.BLOCK && isAnyRailBlockId(palette[paletteIndices[ei]!]!.blockId);
          const wasLockedRail = baseSnapshot.permissionMask[bi] === PermissionCode.RED || isActiveRailBlockId(bid);

          if (!stillRail) {
            // Check if this removed rail had >= 2 port-connected rail neighbors in baseIr (severed continuous span!)
            let portNeighbors = 0;
            for (let dy = -1; dy <= 1; dy++) {
              for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
                const nb = baseBlockSpecAt(bx + dx, by + dy, bz + dz);
                if (nb && isAnyRailBlockId(nb.blockId) && areRailsPortConnected(bx, by, bz, bSpec, bx + dx, by + dy, bz + dz, nb)) {
                  portNeighbors++;
                }
              }
            }
            if (portNeighbors >= 2 || (wasLockedRail && portNeighbors >= 1)) {
              pushFinding({
                ruleId: "RAIL_CONTINUITY_BROKEN",
                severity: profile === "survival_base" ? "ERROR" : "WARNING",
                pos: { x: ex, y: ey, z: ez },
                causeSignature: `rail_cut:${bid}`,
                message: `Continuous rail span severed at (${bx},${by},${bz}) (removed ${bid} that connected ${portNeighbors} track neighbors)`,
                advisoryOnly: profile === "creative_landmark",
              });
            }
          } else if (inBaseBox(bx, by + 1, bz) && baseIr.presence[voxelIndex(bx, by + 1, bz, baseIr.size)] === VoxelPresence.AIR) {
            const blocker = isBlockingOverhead(ex, ey + 1, ez);
            if (blocker) {
              pushFinding({
                ruleId: "RAIL_CLEARANCE_BLOCKED",
                severity: wasLockedRail && profile === "survival_base" ? "ERROR" : "WARNING",
                pos: { x: ex, y: ey + 1, z: ez },
                causeSignature: `rail_headroom:${blocker}`,
                message: `Solid block ${blocker} placed directly above rail (${bx},${by},${bz}) at (${bx},${by + 1},${bz})`,
                advisoryOnly: !wasLockedRail || profile === "creative_landmark",
              });
            }
          }
          continue;
        }

        // Ice boatway clearance (packed_ice / blue_ice with 2-tall AIR above in baseIr)
        if (bid === "minecraft:packed_ice" || bid === "minecraft:blue_ice") {
          if (
            inBaseBox(bx, by + 1, bz) &&
            inBaseBox(bx, by + 2, bz) &&
            baseIr.presence[voxelIndex(bx, by + 1, bz, baseIr.size)] === VoxelPresence.AIR &&
            baseIr.presence[voxelIndex(bx, by + 2, bz, baseIr.size)] === VoxelPresence.AIR
          ) {
            for (const dy of [1, 2] as const) {
              const blocker = isBlockingOverhead(ex, ey + dy, ez);
              if (blocker) {
                pushFinding({
                  ruleId: "WATERWAY_CLEARANCE_BLOCKED",
                  severity: profile === "survival_base" ? "ERROR" : "WARNING",
                  pos: { x: ex, y: ey + dy, z: ez },
                  causeSignature: `ice_boatway:${blocker}:dy${dy}`,
                  message: `Ice boatway clearance above ${bid} (${bx},${by},${bz}) blocked by ${blocker} at (${bx},${by + dy},${bz})`,
                  advisoryOnly: profile === "creative_landmark",
                });
                break;
              }
            }
          }
          continue;
        }

        // Bubble column top exit clearance
        if (
          bid === "minecraft:bubble_column" ||
          ((bid === "minecraft:soul_sand" || bid === "minecraft:magma_block") &&
            baseBlockSpecAt(bx, by + 1, bz)?.blockId === "minecraft:water")
        ) {
          const colKey = `${bx},${bz}`;
          if (checkedBubbleCols.has(colKey)) continue;
          checkedBubbleCols.add(colKey);
          let yTop = by;
          while (yTop + 1 < baseIr.size.y) {
            const up = baseBlockSpecAt(bx, yTop + 1, bz);
            if (!up || (up.blockId !== "minecraft:bubble_column" && up.blockId !== "minecraft:water")) break;
            yTop++;
          }
          if (yTop + 1 < baseIr.size.y && baseIr.presence[voxelIndex(bx, yTop + 1, bz, baseIr.size)] === VoxelPresence.AIR) {
            const blocker = isBlockingOverhead(ex, yTop + 1 + oy, ez);
            if (blocker) {
              pushFinding({
                ruleId: "WATERWAY_CLEARANCE_BLOCKED",
                severity: profile === "survival_base" ? "ERROR" : "WARNING",
                pos: { x: ex, y: yTop + 1 + oy, z: ez },
                causeSignature: `bubble_column_exit:${blocker}`,
                message: `Bubble column exit at (${bx},${yTop + 1},${bz}) was capped/blocked by ${blocker}`,
                advisoryOnly: profile === "creative_landmark",
              });
            }
          }
        }
      }
    }

    // --- CHECK 15 (Wave 4A B9): NEW_INDOOR_DARK_SPOTS inside changedBounds ± 8 ---
    {
      const baseLight = computeBlockLight3D(baseIr, snapshot);
      const afterSkyLight = computeSkyColumnLight(editedIr, snapshot, {
        dimensionId: opts.dimensionId,
        hasSkyLight: opts.hasSkyLight,
      });
      const dMinX = Math.max(0, chMinX - 8), dMaxX = Math.min(size.x - 1, chMaxX + 8);
      const dMinY = Math.max(0, chMinY - 8), dMaxY = Math.min(size.y - 3, chMaxY + 8);
      const dMinZ = Math.max(0, chMinZ - 8), dMaxZ = Math.min(size.z - 1, chMaxZ + 8);

      const basePalValidSpawn = baseIr.palette.map((s) => getBlockPhysics(snapshot, s).isValidSpawn);
      const newDarkSamples: Vec3[] = [];
      let newDarkCount = 0;

      for (let y = dMinY; y <= dMaxY; y++) {
        for (let z = dMinZ; z <= dMaxZ; z++) {
          for (let x = dMinX; x <= dMaxX; x++) {
            const i = voxelIndex(x, y, z, size);
            if (presence[i] !== VoxelPresence.BLOCK || !palPhys[paletteIndices[i]!]!.isValidSpawn) continue;
            const up1 = voxelIndex(x, y + 1, z, size);
            const up2 = voxelIndex(x, y + 2, z, size);
            if (presence[up1] !== VoxelPresence.AIR || presence[up2] !== VoxelPresence.AIR) continue;
            if (blockLight[up1]! >= spawnThreshold) continue;
            // Strictly indoor (skyLight === 0)
            if (afterSkyLight[up1]! > 0) continue;

            // Check whether this exact base-anchored floor was ALREADY a dark spawn spot in baseIr
            const bx = x - ox, by = y - oy, bz = z - oz;
            let wasAlreadyDarkInBase = false;
            if (inBaseBox(bx, by, bz) && by + 2 < baseIr.size.y) {
              const bi = voxelIndex(bx, by, bz, baseIr.size);
              const bUp1 = voxelIndex(bx, by + 1, bz, baseIr.size);
              const bUp2 = voxelIndex(bx, by + 2, bz, baseIr.size);
              if (
                baseIr.presence[bi] === VoxelPresence.BLOCK &&
                basePalValidSpawn[baseIr.paletteIndices[bi]!] &&
                baseIr.presence[bUp1] === VoxelPresence.AIR &&
                baseIr.presence[bUp2] === VoxelPresence.AIR &&
                baseLight[bUp1]! < spawnThreshold
              ) {
                wasAlreadyDarkInBase = true;
              }
            }
            if (wasAlreadyDarkInBase) continue;

            newDarkCount++;
            if (newDarkSamples.length < 8) {
              newDarkSamples.push({ x, y: y + 1, z });
            }
          }
        }
      }

      if (newDarkCount > 0) {
        const firstPos = newDarkSamples[0]!;
        const sampleText = newDarkSamples
          .map((p) => {
            const bp = toBase(p);
            return `(${bp.x},${bp.y},${bp.z})`;
          })
          .join(", ");
        pushFinding({
          ruleId: "NEW_INDOOR_DARK_SPOTS",
          severity: "WARNING",
          pos: firstPos,
          causeSignature: `new_indoor_dark:${newDarkCount}`,
          message: `Edits introduced ${newDarkCount} new indoor spawnable dark spot(s) (blockLight<${spawnThreshold}, skyLight=0); samples: ${sampleText}`,
          advisoryOnly: profile === "creative_landmark",
        });
      }
    }
  }

  return {
    buildProfile: profile,
    offline_checks: {
      passed: totalNewRegressionsCount === 0,
      new_regressions: newRegressions,
      inherited_warnings: inheritedWarnings,
      advisories,
    },
    bomByGroup: {},
  };
}

// Blocks that do NOT drop themselves without Silk Touch (excluded from unconditional direct salvage)
function requiresSilkTouchToRecover(blockId: string): boolean {
  const id = blockId.replace(/^minecraft:/, "");
  return (
    id === "glass" ||
    id === "tinted_glass" ||
    id === "glass_pane" ||
    id.endsWith("_glass") ||
    id.endsWith("_glass_pane") ||
    id === "ice" ||
    id === "packed_ice" ||
    id === "blue_ice" ||
    id === "glowstone" ||
    id === "sea_lantern" ||
    id === "bookshelf" ||
    id === "chiseled_bookshelf" ||
    id === "ender_chest" ||
    id === "grass_block" ||
    id === "mycelium" ||
    id === "podzol" ||
    id === "crimson_nylium" ||
    id === "warped_nylium" ||
    id === "clay" ||
    id === "snow_block" ||
    id === "campfire" ||
    id === "soul_campfire" ||
    id === "gilded_blackstone" ||
    id === "amethyst_cluster" ||
    id.endsWith("_bud") ||
    id.endsWith("_ore") ||
    id.endsWith("_leaves") ||
    id.startsWith("sculk")
  );
}

const WOOD_TYPES = ["oak", "spruce", "birch", "jungle", "acacia", "dark_oak", "mangrove", "cherry", "pale_oak"] as const;

interface CraftingRecycleInput {
  readonly pool: string;
  readonly unitsPerBlock: number;
}

interface CraftingRecycleOutput {
  readonly pool: string;
  readonly inputPerBatch: number;
  readonly outputPerBatch: number;
}

function itemCountForBlockSpec(spec: BlockStateSpec): number {
  if (spec.blockId.endsWith("_slab") && spec.properties.type === "double") return 2;
  if (spec.properties.half === "upper") return 0;
  if (spec.blockId.endsWith("_bed") && spec.properties.part === "head") return 0;
  for (const multiKey of ["candles", "pickles", "eggs", "flower_amount"] as const) {
    const raw = spec.properties[multiKey];
    if (raw !== undefined) {
      const n = Number(raw);
      if (Number.isInteger(n) && n >= 1) return n;
    }
  }
  return 1;
}

// Exact non-Silk-Touch demolished drop -> survival crafting unit pool
function getSourceCraftingInputs(demolishedId: string): CraftingRecycleInput[] {
  const id = demolishedId.replace(/^minecraft:/, "");
  if (id === "cobblestone" || id === "stone") return [{ pool: "stone_crafted", unitsPerBlock: 1 }];
  if (id === "cobbled_deepslate" || id === "deepslate") return [{ pool: "deepslate_crafted", unitsPerBlock: 1 }];
  for (const wood of WOOD_TYPES) {
    // Log (4-sided bark) vs Wood (6-sided bark) are DISTINCT pools:
    // 1 log -> 1 stripped_log (axe) OR 4 planks; 4 logs -> 3 wood (cannot 1:1 swap log <-> wood!)
    if (id === `${wood}_log`) {
      return [
        { pool: `wood_log_${wood}`, unitsPerBlock: 1 },
        { pool: `wood_planks_${wood}`, unitsPerBlock: 4 },
      ];
    }
    if (id === `${wood}_wood`) {
      return [
        { pool: `wood_bark_${wood}`, unitsPerBlock: 1 },
        { pool: `wood_planks_${wood}`, unitsPerBlock: 4 },
      ];
    }
    if (id === `stripped_${wood}_log` || id === `stripped_${wood}_wood`) {
      return [{ pool: `wood_planks_${wood}`, unitsPerBlock: 4 }];
    }
    // Planks NEVER reverse-craft into logs or stripped logs!
    if (id === `${wood}_planks`) {
      return [{ pool: `wood_planks_${wood}`, unitsPerBlock: 1 }];
    }
  }
  return [];
}

const CRAFTABLE_DEEPSLATE_SLABS = new Set([
  "cobbled_deepslate_slab",
  "polished_deepslate_slab",
  "deepslate_brick_slab",
  "deepslate_tile_slab",
]);
const CRAFTABLE_DEEPSLATE_BLOCKS = new Set([
  "cobbled_deepslate",
  "cobbled_deepslate_stairs",
  "cobbled_deepslate_wall",
  "polished_deepslate",
  "polished_deepslate_stairs",
  "polished_deepslate_wall",
  "deepslate_bricks",
  "cracked_deepslate_bricks",
  "deepslate_brick_stairs",
  "deepslate_brick_wall",
  "deepslate_tiles",
  "cracked_deepslate_tiles",
  "deepslate_tile_stairs",
  "deepslate_tile_wall",
  "chiseled_deepslate",
  "deepslate",
]);

// Exact forward MC crafting / stonecutter recipes with true batch yields (never under-reports netPlace or matches *_ore!)
function getTargetCraftingOutput(placedId: string): CraftingRecycleOutput | null {
  const id = placedId.replace(/^minecraft:/, "");
  if (id === "cobblestone_slab" || id === "stone_brick_slab" || id === "stone_slab" || id === "smooth_stone_slab") {
    return { pool: "stone_crafted", inputPerBatch: 1, outputPerBatch: 2 };
  }
  if (id === "stone" || id.startsWith("stone_brick") || id === "smooth_stone" || id.startsWith("cobblestone_")) {
    return { pool: "stone_crafted", inputPerBatch: 1, outputPerBatch: 1 };
  }
  if (CRAFTABLE_DEEPSLATE_SLABS.has(id)) {
    return { pool: "deepslate_crafted", inputPerBatch: 1, outputPerBatch: 2 };
  }
  if (CRAFTABLE_DEEPSLATE_BLOCKS.has(id)) {
    return { pool: "deepslate_crafted", inputPerBatch: 1, outputPerBatch: 1 };
  }
  for (const wood of WOOD_TYPES) {
    if (id === `stripped_${wood}_log`) {
      return { pool: `wood_log_${wood}`, inputPerBatch: 1, outputPerBatch: 1 };
    }
    if (id === `stripped_${wood}_wood`) {
      return { pool: `wood_bark_${wood}`, inputPerBatch: 1, outputPerBatch: 1 };
    }
    if (id === `${wood}_planks`) {
      return { pool: `wood_planks_${wood}`, inputPerBatch: 1, outputPerBatch: 1 };
    }
    if (id === `${wood}_stairs`) {
      return { pool: `wood_planks_${wood}`, inputPerBatch: 6, outputPerBatch: 4 };
    }
    if (id === `${wood}_slab`) {
      return { pool: `wood_planks_${wood}`, inputPerBatch: 3, outputPerBatch: 6 };
    }
    if (id === `${wood}_fence`) {
      return { pool: `wood_planks_${wood}`, inputPerBatch: 5, outputPerBatch: 3 };
    }
  }
  return null;
}

function detectInPlaceTool(fromId: string, toId: string): "axe_strip" | "honeycomb_wax" | "shovel_path" | null {
  const f = fromId.replace(/^minecraft:/, "");
  const t = toId.replace(/^minecraft:/, "");
  if (t === `stripped_${f}` && (f.endsWith("_log") || f.endsWith("_wood") || f.endsWith("_stem") || f.endsWith("_hyphae"))) {
    return "axe_strip";
  }
  if (t === `waxed_${f}` && f.includes("copper")) return "honeycomb_wax";
  if ((f === "grass_block" || f === "dirt" || f === "coarse_dirt") && t === "dirt_path") return "shovel_path";
  return null;
}

function accumulateBomVoxelDelta(
  oldSpec: BlockStateSpec | null,
  newSpec: BlockStateSpec | null,
  demolishMap: Map<string, { count: number; hazard?: "waterlogged" | "gravity" }>,
  toolMap: Map<string, { fromBlockId: string; toBlockId: string; tool: "axe_strip" | "honeycomb_wax" | "shovel_path"; count: number }>,
  placeMap: Map<string, number>,
): void {
  if ((oldSpec?.stateStr ?? "AIR") === (newSpec?.stateStr ?? "AIR")) return;
  const oldId = oldSpec?.blockId ?? null;
  const newId = newSpec?.blockId ?? null;
  if (oldId && newId && oldId === newId && oldSpec && newSpec) {
    const oldCnt = itemCountForBlockSpec(oldSpec);
    const newCnt = itemCountForBlockSpec(newSpec);
    if (newCnt > oldCnt) {
      placeMap.set(newId, (placeMap.get(newId) ?? 0) + (newCnt - oldCnt));
    } else if (oldCnt > newCnt) {
      const cur = demolishMap.get(oldId) ?? { count: 0 };
      cur.count += oldCnt - newCnt;
      demolishMap.set(oldId, cur);
    }
    return;
  }

  if (oldId && newId) {
    const tool = detectInPlaceTool(oldId, newId);
    if (tool) {
      const k = `${oldId}->${newId}`;
      const cur = toolMap.get(k) ?? { fromBlockId: oldId, toBlockId: newId, tool, count: 0 };
      cur.count++;
      toolMap.set(k, cur);
      return;
    }
  }

  if (oldId && oldSpec) {
    const cnt = itemCountForBlockSpec(oldSpec);
    if (cnt > 0) {
      const hazard: "waterlogged" | "gravity" | undefined =
        oldSpec.properties.waterlogged === "true"
          ? "waterlogged"
          : oldId === "minecraft:sand" || oldId === "minecraft:gravel" || oldId.endsWith("_concrete_powder")
            ? "gravity"
            : undefined;
      const cur = demolishMap.get(oldId) ?? { count: 0 };
      cur.count += cnt;
      if (hazard && !cur.hazard) cur.hazard = hazard;
      demolishMap.set(oldId, cur);
    }
  }
  if (newId && newSpec) {
    const cnt = itemCountForBlockSpec(newSpec);
    if (cnt > 0) {
      placeMap.set(newId, (placeMap.get(newId) ?? 0) + cnt);
    }
  }
}

function isNonRecyclableSurvivalBlock(blockId: string): boolean {
  return (
    blockId === "minecraft:bedrock" ||
    blockId === "minecraft:barrier" ||
    blockId === "minecraft:light" ||
    blockId === "minecraft:end_portal_frame" ||
    blockId === "minecraft:command_block" ||
    blockId === "minecraft:chain_command_block" ||
    blockId === "minecraft:repeating_command_block" ||
    blockId === "minecraft:structure_block" ||
    blockId === "minecraft:jigsaw"
  );
}

function finalizeDeliveryBom(
  demolishMap: Map<string, { count: number; hazard?: "waterlogged" | "gravity" }>,
  toolMap: Map<string, { fromBlockId: string; toBlockId: string; tool: "axe_strip" | "honeycomb_wax" | "shovel_path"; count: number }>,
  placeMap: Map<string, number>,
  recycleFirst: boolean,
): DeliveryBom {
  let recycleSavingsCount = 0;
  let silkTouchConditionalCount = 0;
  const directPool = new Map<string, number>();
  const silkTouchDemolished = new Map<string, number>();
  if (recycleFirst) {
    for (const [id, info] of demolishMap.entries()) {
      if (isNonRecyclableSurvivalBlock(id)) {
        continue;
      }
      if (requiresSilkTouchToRecover(id)) {
        silkTouchDemolished.set(id, (silkTouchDemolished.get(id) ?? 0) + info.count);
      } else if (id === "minecraft:stone") {
        directPool.set("minecraft:cobblestone", (directPool.get("minecraft:cobblestone") ?? 0) + info.count);
      } else if (id === "minecraft:deepslate") {
        directPool.set("minecraft:cobbled_deepslate", (directPool.get("minecraft:cobbled_deepslate") ?? 0) + info.count);
      } else {
        directPool.set(id, (directPool.get(id) ?? 0) + info.count);
      }
    }
  }

  const remainingPlace = new Map<string, number>();
  for (const [blockId, rawCount] of [...placeMap.entries()].sort((a, b) => b[1] - a[1])) {
    let needed = rawCount;
    if (recycleFirst) {
      const directAvail = directPool.get(blockId) ?? 0;
      const directUsed = Math.min(needed, directAvail);
      if (directUsed > 0) {
        needed -= directUsed;
        directPool.set(blockId, directAvail - directUsed);
        recycleSavingsCount += directUsed;
      }
      const silkAvail = silkTouchDemolished.get(blockId) ?? 0;
      if (silkAvail > 0 && needed > 0) {
        silkTouchConditionalCount += Math.min(needed, silkAvail);
      }
    }
    if (needed > 0) remainingPlace.set(blockId, needed);
  }

  // Step 2: two-stage exact crafting pools so log-only targets (stripped_log) aren't starved by plank targets,
  // AND converting 1 log -> 4 planks preserves leftover planks in an integer unit pool (zero remainder evaporation!).
  const remainingLeftovers = new Map<string, number>();
  if (recycleFirst) {
    for (const [id, leftover] of directPool.entries()) {
      if (leftover > 0) remainingLeftovers.set(id, leftover);
    }
  }

  // Stage 2a: discrete 1:1 log/bark targets (stripped_*_log from *_log, stripped_*_wood from *_wood) consume first
  const afterLogStage = new Map<string, number>();
  for (const [blockId, rawNeeded] of remainingPlace.entries()) {
    let needed = rawNeeded;
    const recipe = recycleFirst ? getTargetCraftingOutput(blockId) : null;
    if (recipe && (recipe.pool.startsWith("wood_log_") || recipe.pool.startsWith("wood_bark_"))) {
      for (const [srcId, availBlocks] of remainingLeftovers.entries()) {
        if (availBlocks <= 0 || needed <= 0) continue;
        if (!getSourceCraftingInputs(srcId).some((inp) => inp.pool === recipe.pool)) continue;
        const used = Math.min(needed, availBlocks);
        remainingLeftovers.set(srcId, availBlocks - used);
        needed -= used;
        recycleSavingsCount += used;
      }
    }
    if (needed > 0) afterLogStage.set(blockId, needed);
  }

  // Stage 2b: materialize unified integer unit pools (logs * 4 + planks * 1 -> wood_planks_<wood>, stone/deepslate * 1)
  const unitPools = new Map<string, number>();
  if (recycleFirst) {
    for (const [srcId, availBlocks] of remainingLeftovers.entries()) {
      if (availBlocks <= 0) continue;
      for (const inp of getSourceCraftingInputs(srcId)) {
        if (inp.pool.startsWith("wood_log_") || inp.pool.startsWith("wood_bark_")) continue;
        unitPools.set(inp.pool, (unitPools.get(inp.pool) ?? 0) + availBlocks * inp.unitsPerBlock);
      }
    }
  }

  const netPlace: Array<{ blockId: string; count: number; shulkerBoxes: number }> = [];
  for (const [blockId, rawNeeded] of afterLogStage.entries()) {
    let needed = rawNeeded;
    if (recycleFirst) {
      const recipe = getTargetCraftingOutput(blockId);
      if (recipe && !recipe.pool.startsWith("wood_log_") && !recipe.pool.startsWith("wood_bark_")) {
        const availUnits = unitPools.get(recipe.pool) ?? 0;
        const maxBatchesFromAvail = Math.floor(availUnits / recipe.inputPerBatch);
        const maxCraftable = maxBatchesFromAvail * recipe.outputPerBatch;
        if (maxCraftable > 0) {
          const saved = Math.min(needed, maxCraftable);
          const batchesUsed = Math.ceil(saved / recipe.outputPerBatch);
          unitPools.set(recipe.pool, availUnits - batchesUsed * recipe.inputPerBatch);
          needed -= saved;
          recycleSavingsCount += saved;
        }
      }
    }
    if (needed > 0) {
      netPlace.push({ blockId, count: needed, shulkerBoxes: Number((needed / (27 * 64)).toFixed(2)) });
    }
  }

  return {
    demolish: [...demolishMap.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .map(([blockId, v]) => ({ blockId, count: v.count, ...(v.hazard ? { hazard: v.hazard } : {}) })),
    inPlaceToolConvert: [...toolMap.values()].sort((a, b) => b.count - a.count),
    netPlace,
    recycleSavingsCount,
    ...(silkTouchConditionalCount > 0
      ? {
          conditionalSavingsNote: `另有 ${silkTouchConditionalCount} 个需精准采集（Silk Touch）才能回收的方块（如玻璃/书架/冰）未计入无条件省料。`,
        }
      : {}),
  };
}

/**
 * Computes survival DeliveryBom with in-place tool conversions (`axe_strip`/`honeycomb_wax`/`shovel_path`)
 * and strict yield-accurate `Recycle-First` net material deduction (never allows reverse crafting,
 * Silk-Touch-required drops without disclosure, or partial-batch under-reporting!).
 */
export function computeDeliveryBom(
  baseIr: CanonicalVoxelIR,
  editedIr: CanonicalVoxelIR,
  recycleFirst = true,
  baseOffset: Vec3 = { x: 0, y: 0, z: 0 },
): DeliveryBom {
  const demolishMap = new Map<string, { count: number; hazard?: "waterlogged" | "gravity" }>();
  const toolMap = new Map<string, { fromBlockId: string; toBlockId: string; tool: "axe_strip" | "honeycomb_wax" | "shovel_path"; count: number }>();
  const placeMap = new Map<string, number>();

  const { size: eSize } = editedIr;
  const { size: bSize } = baseIr;
  const ox = baseOffset.x, oy = baseOffset.y, oz = baseOffset.z;

  for (let ey = 0; ey < eSize.y; ey++) {
    for (let ez = 0; ez < eSize.z; ez++) {
      for (let ex = 0; ex < eSize.x; ex++) {
        const ei = voxelIndex(ex, ey, ez, eSize);
        const rawNewSpec = editedIr.presence[ei] === VoxelPresence.BLOCK ? editedIr.palette[editedIr.paletteIndices[ei]!]! : null;
        const newSpec = rawNewSpec && !isCanonicalAirBlockId(rawNewSpec.blockId) ? rawNewSpec : null;
        const bx = ex - ox, by = ey - oy, bz = ez - oz;
        let oldSpec: BlockStateSpec | null = null;
        if (bx >= 0 && by >= 0 && bz >= 0 && bx < bSize.x && by < bSize.y && bz < bSize.z) {
          const bi = voxelIndex(bx, by, bz, bSize);
          const rawOldSpec = baseIr.presence[bi] === VoxelPresence.BLOCK ? baseIr.palette[baseIr.paletteIndices[bi]!]! : null;
          oldSpec = rawOldSpec && !isCanonicalAirBlockId(rawOldSpec.blockId) ? rawOldSpec : null;
        }
        accumulateBomVoxelDelta(oldSpec, newSpec, demolishMap, toolMap, placeMap);
      }
    }
  }

  return finalizeDeliveryBom(demolishMap, toolMap, placeMap, recycleFirst);
}

export interface RemainingDeliveryBomOptions {
  /** Optional base-anchored positions to skip (e.g. preserved player hand-edits not yet absorbed into `targetIr`). */
  readonly ignoreBasePositions?: readonly Vec3[] | ReadonlySet<string>;
}

/**
 * World-Audit C: Computes exact remaining survival `DeliveryBom` (`netPlace`, `inPlaceToolConvert`,
 * `demolish`, `recycleSavingsCount`) directly from the player's **actual live site** (`currentLiveIr`)
 * to `targetIr`. Re-evaluates demolish & Recycle-First against currently standing live blocks
 * (NEVER multiplies total BOM by a completion percentage and NEVER assumes already-demolished blocks
 * are still in the player's inventory!). Skips UNSET/SKIP unknown-coverage voxels safely.
 */
export function computeRemainingDeliveryBom(
  currentLiveIr: CanonicalVoxelIR,
  targetIr: CanonicalVoxelIR,
  recycleFirst = true,
  baseOffset: Vec3 = { x: 0, y: 0, z: 0 },
  opts?: RemainingDeliveryBomOptions,
): DeliveryBom {
  const demolishMap = new Map<string, { count: number; hazard?: "waterlogged" | "gravity" }>();
  const toolMap = new Map<string, { fromBlockId: string; toBlockId: string; tool: "axe_strip" | "honeycomb_wax" | "shovel_path"; count: number }>();
  const placeMap = new Map<string, number>();

  let ignoreKeys: ReadonlySet<string> | null = null;
  if (opts?.ignoreBasePositions) {
    if (Array.isArray(opts.ignoreBasePositions)) {
      const s = new Set<string>();
      for (const p of opts.ignoreBasePositions) {
        s.add(posKey(p.x, p.y, p.z));
      }
      ignoreKeys = s;
    } else {
      ignoreKeys = opts.ignoreBasePositions as ReadonlySet<string>;
    }
  }

  const { size: tSize } = targetIr;
  const { size: lSize } = currentLiveIr;
  const ox = baseOffset.x, oy = baseOffset.y, oz = baseOffset.z;

  for (let ty = 0; ty < tSize.y; ty++) {
    for (let tz = 0; tz < tSize.z; tz++) {
      for (let tx = 0; tx < tSize.x; tx++) {
        const ti = voxelIndex(tx, ty, tz, tSize);
        const tPres = targetIr.presence[ti]!;
        if (tPres === VoxelPresence.UNSET || tPres === VoxelPresence.SKIP) continue;

        const lx = tx - ox, ly = ty - oy, lz = tz - oz;
        if (ignoreKeys && ignoreKeys.has(posKey(lx, ly, lz))) continue;

        let liveSpec: BlockStateSpec | null = null;
        if (lx >= 0 && ly >= 0 && lz >= 0 && lx < lSize.x && ly < lSize.y && lz < lSize.z) {
          const li = voxelIndex(lx, ly, lz, lSize);
          const lPres = currentLiveIr.presence[li]!;
          if (lPres === VoxelPresence.UNSET || lPres === VoxelPresence.SKIP) continue;
          const rawLiveSpec = lPres === VoxelPresence.BLOCK ? currentLiveIr.palette[currentLiveIr.paletteIndices[li]!]! : null;
          liveSpec = rawLiveSpec && !isCanonicalAirBlockId(rawLiveSpec.blockId) ? rawLiveSpec : null;
        }

        const rawTargetSpec = tPres === VoxelPresence.BLOCK ? targetIr.palette[targetIr.paletteIndices[ti]!]! : null;
        const targetSpec = rawTargetSpec && !isCanonicalAirBlockId(rawTargetSpec.blockId) ? rawTargetSpec : null;

        accumulateBomVoxelDelta(liveSpec, targetSpec, demolishMap, toolMap, placeMap);
      }
    }
  }

  // Handle any live blocks outside a trimmed `targetIr` bounding box (implicitly demolished to air)
  for (let ly = 0; ly < lSize.y; ly++) {
    const ty = ly + oy;
    for (let lz = 0; lz < lSize.z; lz++) {
      const tz = lz + oz;
      for (let lx = 0; lx < lSize.x; lx++) {
        const tx = lx + ox;
        if (tx >= 0 && ty >= 0 && tz >= 0 && tx < tSize.x && ty < tSize.y && tz < tSize.z) continue;
        if (ignoreKeys && ignoreKeys.has(posKey(lx, ly, lz))) continue;
        const li = voxelIndex(lx, ly, lz, lSize);
        if (currentLiveIr.presence[li] !== VoxelPresence.BLOCK) continue;
        const rawLiveSpec = currentLiveIr.palette[currentLiveIr.paletteIndices[li]!]!;
        if (isCanonicalAirBlockId(rawLiveSpec.blockId)) continue;
        accumulateBomVoxelDelta(rawLiveSpec, null, demolishMap, toolMap, placeMap);
      }
    }
  }

  return finalizeDeliveryBom(demolishMap, toolMap, placeMap, recycleFirst);
}

const EXACT_114_BLOCKS = new Set<string>([
  "lantern", "barrel", "bell", "blast_furnace", "campfire", "cartography_table",
  "composter", "fletching_table", "grindstone", "lectern", "loom", "smithing_table",
  "smoker", "stonecutter", "scaffolding", "bamboo", "cornflower", "lily_of_the_valley",
  "wither_rose", "sweet_berry_bush", "jigsaw",
  "granite_stairs", "polished_granite_stairs", "diorite_stairs", "polished_diorite_stairs",
  "andesite_stairs", "polished_andesite_stairs", "stone_stairs", "mossy_stone_brick_stairs",
  "mossy_cobblestone_stairs", "smooth_sandstone_stairs", "smooth_red_sandstone_stairs",
  "smooth_quartz_stairs", "red_nether_brick_stairs", "end_stone_brick_stairs",
  "granite_slab", "polished_granite_slab", "diorite_slab", "polished_diorite_slab",
  "andesite_slab", "polished_andesite_slab", "mossy_stone_brick_slab", "mossy_cobblestone_slab",
  "smooth_sandstone_slab", "smooth_red_sandstone_slab", "smooth_quartz_slab", "smooth_stone_slab",
  "red_nether_brick_slab", "end_stone_brick_slab", "cut_sandstone_slab", "cut_red_sandstone_slab",
  "brick_wall", "prismarine_wall", "red_sandstone_wall", "mossy_stone_brick_wall",
  "granite_wall", "stone_brick_wall", "nether_brick_wall", "andesite_wall",
  "red_nether_brick_wall", "sandstone_wall", "end_stone_brick_wall", "diorite_wall",
]);

/** Objective MC Java edition version check: true iff block was introduced in 1.14+ (Village & Pillage or later). */
export function isPost114BlockId(blockId: string): boolean {
  const n = blockId.replace(/^minecraft:/, "");
  if (EXACT_114_BLOCKS.has(n)) return true;
  if (/_sign$|_wall_sign$/.test(n) && !/^oak_/.test(n)) return true;
  if (/^(bee_nest|beehive|honey_block|honeycomb_block)$/.test(n)) return true;
  if (/(blackstone|basalt|crimson|warped|soul_lantern|soul_torch|soul_campfire|soul_soil|soul_fire|netherite|crying_obsidian|respawn_anchor|lodestone|target|shroomlight|quartz_bricks|cracked_nether_bricks|chiseled_nether_bricks|gilded_blackstone|chain|iron_chain|ancient_debris|weeping_vines|twisting_vines|nether_sprouts|nether_gold_ore)/.test(n)) return true;
  if (/(deepslate|tuff|copper|calcite|amethyst|azalea|moss_|glow_lichen|spore_blossom|hanging_roots|rooted_dirt|dripstone|lightning_rod|tinted_glass|candle|powder_snow|sculk|raw_iron|raw_gold|raw_copper|flowering_azalea|small_dripleaf|big_dripleaf)/.test(n)) return true;
  if (/(mangrove|mud|froglight|reinforced_deepslate|frogspawn)/.test(n)) return true;
  if (/(cherry_|bamboo_|hanging_sign|chiseled_bookshelf|decorated_pot|calibrated_sculk|pink_petals|pitcher_|torchflower|sniffer_egg|suspicious_)/.test(n)) return true;
  if (/(crafter|heavy_core|trial_spawner|vault|pale_oak|pale_moss|pale_hanging|creaking|resin|eyeblossom|firefly|leaf_litter|wildflowers|cactus_flower|dry_grass)/.test(n)) return true;
  return false;
}

const LIGHT_EMITTER_SHORT_IDS = new Set<string>([
  "torch", "wall_torch", "soul_torch", "soul_wall_torch", "glowstone", "sea_lantern",
  "redstone_lamp", "lantern", "soul_lantern", "shroomlight", "ochre_froglight",
  "verdant_froglight", "pearlescent_froglight", "end_rod", "jack_o_lantern",
  "campfire", "soul_campfire", "candle",
]);

/** Pure non-blocking M5 palette & homogenization telemetry (zero gating rules). */
export function computePaletteMetrics(
  baseIr: CanonicalVoxelIR,
  editedIr: CanonicalVoxelIR,
  baseOffset: Vec3 = { x: 0, y: 0, z: 0 },
): PaletteMetricsSummary {
  const ox = baseOffset.x, oy = baseOffset.y, oz = baseOffset.z;
  const baseBlockSet = new Set<string>();
  for (let i = 0; i < baseIr.presence.length; i++) {
    if (baseIr.presence[i] === VoxelPresence.BLOCK) {
      baseBlockSet.add(baseIr.palette[baseIr.paletteIndices[i]!]!.blockId);
    }
  }
  let newlyPlacedTotal = 0;
  let post114Count = 0;
  let dtsCount = 0;
  let lightingTotal = 0;
  let lanternFroglightCount = 0;
  let reusedFromBaseCount = 0;

  const { size, presence, palette, paletteIndices } = editedIr;
  for (let y = 0; y < size.y; y++) {
    for (let z = 0; z < size.z; z++) {
      for (let x = 0; x < size.x; x++) {
        const ai = voxelIndex(x, y, z, size);
        if (presence[ai] !== VoxelPresence.BLOCK) continue;
        const aId = palette[paletteIndices[ai]!]!.blockId;
        const bx = x - ox, by = y - oy, bz = z - oz;
        let bId = "minecraft:air";
        if (bx >= 0 && by >= 0 && bz >= 0 && bx < baseIr.size.x && by < baseIr.size.y && bz < baseIr.size.z) {
          const bi = voxelIndex(bx, by, bz, baseIr.size);
          if (baseIr.presence[bi] === VoxelPresence.BLOCK) bId = baseIr.palette[baseIr.paletteIndices[bi]!]!.blockId;
        }
        if (aId === bId) continue;

        newlyPlacedTotal++;
        if (isPost114BlockId(aId)) post114Count++;
        const n = aId.replace(/^minecraft:/, "");
        if (n.includes("deepslate") || n.includes("tuff") || n.includes("spruce")) dtsCount++;
        if (baseBlockSet.has(aId)) reusedFromBaseCount++;
        if (LIGHT_EMITTER_SHORT_IDS.has(n) || n.endsWith("_candle")) {
          lightingTotal++;
          if (n === "lantern" || n === "soul_lantern" || n.includes("froglight")) lanternFroglightCount++;
        }
      }
    }
  }

  return {
    newlyPlacedTotal,
    post114Count,
    post114Share: Number((post114Count / Math.max(1, newlyPlacedTotal)).toFixed(3)),
    deepslateTuffSpruceShare: Number((dtsCount / Math.max(1, newlyPlacedTotal)).toFixed(3)),
    lightingTotal,
    lanternFroglightShare: Number((lanternFroglightCount / Math.max(1, lightingTotal)).toFixed(3)),
    recycleReuseRate: Number((reusedFromBaseCount / Math.max(1, newlyPlacedTotal)).toFixed(3)),
  };
}
