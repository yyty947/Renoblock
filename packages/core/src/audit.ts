import {
  coordsFromIndex,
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
  type HorizontalDir,
  type PaletteMetricsSummary,
  type Vec3,
  type VerifyAndDeliveryReport,
} from "@renoblock/contracts";
import {
  getBlockPhysics,
  isCanonicalAirBlockId,
  loadMc12111Snapshot,
  type McVersionSnapshot,
} from "@renoblock/io";
import { getHangingEntityFootprint, isProtectedFunctionalBlock, isRedstoneComponent } from "./locks.js";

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
  snapshot: McVersionSnapshot = loadMc12111Snapshot(),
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

/**
 * 12-line top-down skylight column pass (`0..15`): passes cleanly through glass (`lightBlock === 0`),
 * softly attenuates through water/leaves (`lightBlock === 1`), and drops to `0` under solid roofs.
 */
export function computeSkyColumnLight(
  ir: CanonicalVoxelIR,
  snapshot: McVersionSnapshot = loadMc12111Snapshot(),
): Uint8Array {
  const { size, presence, palette, paletteIndices } = ir;
  const sx = size.x, sy = size.y, sz = size.z;
  const layer = sx * sz;
  const skyLight = new Uint8Array(sx * sy * sz);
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
  readonly nightOnlyCount: number; // skyExposed === 1 (spawns at night only)
  readonly coords: Int32Array; // packed [fx, fy, fz, ...] floor block coordinates
  readonly skyExposed: Uint8Array; // 1 = night-only, 0 = enclosed
}

/**
 * Uncapped spawnable dark-spot finder for MiniHUD-style 3D overlays (zero 64-item cap, zero edit-only filter!).
 * Returns floor block coordinates `(fx, fy, fz)` where air at `fy+1` and `fy+2` allows mob spawns.
 */
export function computeSpawnableDarkSpots(
  ir: CanonicalVoxelIR,
  blockLight: Uint8Array,
  skyLight: Uint8Array,
  snapshot: McVersionSnapshot = loadMc12111Snapshot(),
): SpawnableDarkSpotSet {
  const { size, presence, palette, paletteIndices } = ir;
  const sx = size.x, sy = size.y, sz = size.z;
  const layer = sx * sz;
  const threshold = ir.dataVersion >= 2860 ? 1 : 8;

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
        const exposed = skyLight[up1]! > 0 ? 1 : 0;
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
  snapshot: McVersionSnapshot = loadMc12111Snapshot(),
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
  snapshot: McVersionSnapshot = loadMc12111Snapshot(),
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
    return {
      ruleId: raw.ruleId,
      severity: raw.severity,
      pos: bp,
      causeSignature: raw.causeSignature,
      fingerprint: makeFingerprint(raw.ruleId, bp, fpCause),
      message,
      ...(raw.advisoryOnly !== undefined ? { advisoryOnly: raw.advisoryOnly } : {}),
    };
  };

  const isInheritedBaseDefect = (baseFinding: CheckFinding): boolean => baseFps.has(baseFinding.fingerprint);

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
              message: `Floating disconnected ${id} at (${bp.x},${bp.y},${bp.z}) (26-adjacency check)`,
            });
        const inherited = isInheritedBaseDefect(baseFinding);
        if (inherited) {
          const suppress = inheritedFloatDisplay >= maxInheritedFloatDisplay;
          if (!suppress) inheritedFloatDisplay++;
          pushBaseFinding(baseFinding, suppress);
        } else {
          const suppress = newFloatDisplay >= maxNewFloatDisplay;
          if (!suppress) newFloatDisplay++;
          pushBaseFinding(baseFinding, suppress);
        }
      }
    }
  }

  // --- CHECK 2: Class C Creative Block Rejection + New Leaves persistent="true" + Unwaxed Copper Advisory ---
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

  // --- CHECK 3b: Strict Vertical Attachment Support for Lanterns, Standing Torches & Rails ---
  const RAIL_SLOPE_BACKING: Readonly<Record<string, readonly [number, number]>> = {
    ascending_north: [0, -1],
    ascending_south: [0, 1],
    ascending_east: [1, 0],
    ascending_west: [-1, 0],
  };
  // In MC Java `BaseRailBlock`, both floor support and sloped rail backing test `canSupportRigidBlock` (isFaceSturdyUp, plus hoppers!)
  const canSupportRailTop = (spec: { readonly blockId: string; readonly properties: Readonly<Record<string, string>>; readonly stateStr: string }): boolean =>
    spec.blockId === "minecraft:hopper" || getBlockPhysics(snapshot, spec).isFaceSturdyUp;

  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    const spec = palette[paletteIndices[i]!]!;
    const id = spec.blockId;
    const isLantern = id === "minecraft:lantern" || id === "minecraft:soul_lantern";
    const isStandingTorch = id === "minecraft:torch" || id === "minecraft:soul_torch" || id === "minecraft:redstone_torch";
    const isAnyRail =
      id === "minecraft:rail" ||
      id === "minecraft:powered_rail" ||
      id === "minecraft:detector_rail" ||
      id === "minecraft:activator_rail";
    if (!isLantern && !isStandingTorch && !isAnyRail) continue;
    const { x, y, z } = coordsFromIndex(i, size);
    const pos = { x, y, z };
    if (isAnyRail) {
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
        pushFinding({
          ruleId: "UNSUPPORTED_ATTACHMENT",
          severity: "ERROR",
          pos,
          causeSignature: `${id}:floor`,
          message: `Rail ${id} at (${x},${y},${z}) lacks a sturdy supporting top face at y-1`,
        });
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
          pushFinding({
            ruleId: "UNSUPPORTED_ATTACHMENT",
            severity: "ERROR",
            pos,
            causeSignature: `${id}:slope_backing`,
            message: `Sloped rail ${id} (${spec.properties.shape}) at (${x},${y},${z}) lacks a sturdy backing block at (${bx - ox},${y - oy},${bz - oz})`,
          });
        }
      }
      continue;
    }
    if (isLantern && spec.properties.hanging === "true") {
      const ceilIdx = y + 1 < size.y ? voxelIndex(x, y + 1, z, size) : -1;
      if (ceilIdx >= 0 && isUnsetPresence(presence[ceilIdx]!)) {
        pushFinding({
          ruleId: "UNVERIFIED_UNSET_COVERAGE",
          severity: "ERROR",
          pos,
          causeSignature: `${id}:hanging_unset`,
          message: `Hanging ${id} at (${x - ox},${y - oy},${z - oz}) has UNSET/SKIP ceiling cell above it (support unverified)`,
        });
      } else if (ceilIdx < 0 || presence[ceilIdx] !== VoxelPresence.BLOCK) {
        pushFinding({
          ruleId: "UNSUPPORTED_ATTACHMENT",
          severity: "ERROR",
          pos,
          causeSignature: `${id}:hanging`,
          message: `Hanging ${id} at (${x},${y},${z}) has empty air directly above it (must attach to a ceiling block at y+1)`,
        });
      }
    } else {
      const floorIdx = y > 0 ? voxelIndex(x, y - 1, z, size) : -1;
      if (floorIdx >= 0 && isUnsetPresence(presence[floorIdx]!)) {
        pushFinding({
          ruleId: "UNVERIFIED_UNSET_COVERAGE",
          severity: "ERROR",
          pos,
          causeSignature: `${id}:standing_unset`,
          message: `Standing ${id} at (${x - ox},${y - oy},${z - oz}) rests on UNSET/SKIP unknown coverage (support unverified)`,
        });
      } else if (y > 0 && presence[floorIdx] !== VoxelPresence.BLOCK) {
        pushFinding({
          ruleId: "UNSUPPORTED_ATTACHMENT",
          severity: "ERROR",
          pos,
          causeSignature: `${id}:standing`,
          message: `Standing ${id} at (${x},${y},${z}) has empty air directly below it (must rest on a support block at y-1)`,
        });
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

    // --- CHECK 5b: Door Removal/Half-Breakage (`DOOR_REMOVED_OR_BROKEN`, P0-12) & 2-Tall Headroom Clearance (`DOOR_HEADROOM_BLOCKED`) ---
    const isDoorApproachCellClear = (irObj: CanonicalVoxelIR, x: number, y: number, z: number, dyOffset: 0 | 1): boolean => {
      const idx = voxelIndex(x, y, z, irObj.size);
      const pres = irObj.presence[idx]!;
      if (pres === VoxelPresence.AIR) return true;
      if (pres !== VoxelPresence.BLOCK) return false; // P0-01: UNSET/SKIP is NEVER verified clear!
      const cellSpec = irObj.palette[irObj.paletteIndices[idx]!]!;
      if (cellSpec.blockId.endsWith("_trapdoor")) {
        if (cellSpec.properties.open === "true") return true;
        if (dyOffset === 1) return false; // closed trapdoor at head height blocks passage
      }
      return isPassableAirOrDoor(irObj, idx, snapshot);
    };

    const inBase = (x: number, y: number, z: number) =>
      x >= 0 && y >= 0 && z >= 0 && x < baseIr.size.x && y < baseIr.size.y && z < baseIr.size.z;
    const inEdited = (x: number, y: number, z: number) =>
      x >= 0 && y >= 0 && z >= 0 && x < size.x && y < size.y && z < size.z;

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
        pushFinding({
          ruleId: "DOOR_REMOVED_OR_BROKEN",
          severity: "ERROR",
          pos: { x: ex, y: ey, z: ez },
          causeSignature: `${baseSpec.blockId}:removed:${replacementLabel}`,
          message: `Base door ${baseSpec.blockId} at (${bx},${by},${bz}) was removed or replaced by ${replacementLabel}`,
        });
        continue;
      }

      const editedSpec = palette[paletteIndices[ei]!]!;
      if (baseHadUpper) {
        let upperValid = false;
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
      }

      const facing = (editedSpec.properties.facing ?? baseSpec.properties.facing) as HorizontalDir | undefined;
      let approachDirs: readonly (readonly [number, number])[];
      if (facing === "north" || facing === "south") {
        approachDirs = [[0, -1], [0, 1]];
      } else if (facing === "east" || facing === "west") {
        approachDirs = [[1, 0], [-1, 0]];
      } else {
        approachDirs = [[0, -1], [0, 1], [1, 0], [-1, 0]];
      }

      const isBaseSideClear = (dx: number, dz: number): boolean => {
        if (inBase(bx + dx, by, bz + dz) && inBase(bx + dx, by + 1, bz + dz)) {
          return (
            isDoorApproachCellClear(baseIr, bx + dx, by, bz + dz, 0) &&
            isDoorApproachCellClear(baseIr, bx + dx, by + 1, bz + dz, 1)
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
          if (isDoorApproachCellClear(editedIr, ax, ay, az, dy)) continue;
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

    // Also catch any newly created orphan single half-door among edited voxels (P0-12 / P1-12)
    for (const idx of editedIndices) {
      if (presence[idx] !== VoxelPresence.BLOCK) continue;
      const spec = palette[paletteIndices[idx]!]!;
      if (!spec.blockId.endsWith("_door")) continue;
      const { x: ex, y: ey, z: ez } = coordsFromIndex(idx, size);
      const isUpper = spec.properties.half === "upper";
      const mateY = isUpper ? ey - 1 : ey + 1;
      let hasMatchingMate = false;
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
          }
        }
      }
      if (!hasMatchingMate) {
        if (!isUpper && checkedBaseDoorLowerIndices.has(idx)) {
          // Already emitted half_broken above if base had upper; only skip if base itself was already an orphan lower door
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
      }
    }
  }

  // --- CHECK 6: Deterministic Construction Defect — 45° Diagonal Glass Pane / Iron Bars Unsealed Wall Gap ---
  if (editedIndices.size > 0) {
    const seenPairs = new Set<string>();
    let gapCount = 0;
    const isThinPane = (id: string) => id.endsWith("_pane") || id === "minecraft:iron_bars";
    const blockIdAt = (x: number, y: number, z: number): string | null => {
      if (x < 0 || y < 0 || z < 0 || x >= size.x || y >= size.y || z >= size.z) return null;
      const idx = voxelIndex(x, y, z, size);
      return presence[idx] === VoxelPresence.BLOCK ? palette[paletteIndices[idx]!]!.blockId : null;
    };
    for (const idx of editedIndices) {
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
      advisories.push({
        ruleId: "OUTWARD_EXPANSION_OVERLAP_HINT",
        severity: "INFO",
        pos: { x: 0, y: 0, z: 0 },
        causeSignature: `horiz_expand_${maxHorizExp}`,
        fingerprint: `OUTWARD_EXPANSION_OVERLAP_HINT:${maxHorizExp}`,
        message: `Advisory: horizontal outward expansion reached ${maxHorizExp} blocks (negX=${expNegX}, posX=${expPosX}, negZ=${expNegZ}, posZ=${expPosZ}). Verify clearance against adjacent builds when pasting back into a survival world.`,
        advisoryOnly: true,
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
          message: `Fire hazard: flammable ${fSpec.blockId} at (${fx - ox},${fy - oy},${fz - oz}) can ignite from ${srcId} at (${srcPos.x - ox},${srcPos.y - oy},${srcPos.z - oz}) via air cell (${ax - ox},${ay - oy},${az - oz})`,
          advisoryOnly: profile === "creative_landmark",
        });
        const inherited = !baseFinding.advisoryOnly && isInheritedBaseDefect(baseFinding);
        if (inherited) {
          const suppress = inheritedHazardDisplay >= maxInheritedHazardDisplay;
          if (!suppress) inheritedHazardDisplay++;
          pushBaseFinding(baseFinding, suppress);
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

  const itemCountForSpec = itemCountForBlockSpec;

  for (let ey = 0; ey < eSize.y; ey++) {
    for (let ez = 0; ez < eSize.z; ez++) {
      for (let ex = 0; ex < eSize.x; ex++) {
        const ei = voxelIndex(ex, ey, ez, eSize);
        const rawNewSpec = editedIr.presence[ei] === VoxelPresence.BLOCK ? editedIr.palette[editedIr.paletteIndices[ei]!]! : null;
        const newSpec = rawNewSpec && !isCanonicalAirBlockId(rawNewSpec.blockId) ? rawNewSpec : null;
        const bx = ex - ox, by = ey - oy, bz = ez - oz;
        let oldSpec = null;
        if (bx >= 0 && by >= 0 && bz >= 0 && bx < bSize.x && by < bSize.y && bz < bSize.z) {
          const bi = voxelIndex(bx, by, bz, bSize);
          const rawOldSpec = baseIr.presence[bi] === VoxelPresence.BLOCK ? baseIr.palette[baseIr.paletteIndices[bi]!]! : null;
          oldSpec = rawOldSpec && !isCanonicalAirBlockId(rawOldSpec.blockId) ? rawOldSpec : null;
        }
        if ((oldSpec?.stateStr ?? "AIR") === (newSpec?.stateStr ?? "AIR")) continue;
        const oldId = oldSpec?.blockId ?? null;
        const newId = newSpec?.blockId ?? null;
        if (oldId && newId && oldId === newId && oldSpec && newSpec) {
          const oldCnt = itemCountForSpec(oldSpec);
          const newCnt = itemCountForSpec(newSpec);
          if (newCnt > oldCnt) {
            placeMap.set(newId, (placeMap.get(newId) ?? 0) + (newCnt - oldCnt));
          } else if (oldCnt > newCnt) {
            const cur = demolishMap.get(oldId) ?? { count: 0 };
            cur.count += oldCnt - newCnt;
            demolishMap.set(oldId, cur);
          }
          continue;
        }

        if (oldId && newId) {
          const tool = detectInPlaceTool(oldId, newId);
          if (tool) {
            const k = `${oldId}->${newId}`;
            const cur = toolMap.get(k) ?? { fromBlockId: oldId, toBlockId: newId, tool, count: 0 };
            cur.count++;
            toolMap.set(k, cur);
            continue;
          }
        }

        if (oldId && oldSpec) {
          const cnt = itemCountForSpec(oldSpec);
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
          const cnt = itemCountForSpec(newSpec);
          if (cnt > 0) {
            placeMap.set(newId, (placeMap.get(newId) ?? 0) + cnt);
          }
        }
      }
    }
  }

  let recycleSavingsCount = 0;
  let silkTouchConditionalCount = 0;
  const directPool = new Map<string, number>();
  const silkTouchDemolished = new Map<string, number>();
  if (recycleFirst) {
    for (const [id, info] of demolishMap.entries()) {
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
