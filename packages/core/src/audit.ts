import {
  coordsFromIndex,
  PermissionCode,
  posKey,
  voxelIndex,
  VoxelPresence,
  type BaseAnalysisSnapshot,
  type CanonicalVoxelIR,
  type CardinalDir,
  type CheckFinding,
  type DefectFingerprint,
  type DeliveryBom,
  type PaletteMetricsSummary,
  type Vec3,
  type VerifyAndDeliveryReport,
} from "@renoblock/contracts";
import { getBlockPhysics, loadMc12111Snapshot, type McVersionSnapshot } from "@renoblock/io";
import { isProtectedFunctionalBlock, isRedstoneComponent } from "./locks.js";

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
 * 80-line pure-TS 3D BFS `blockLight` propagation (1.18–26.x exact emission + lightBlock attenuation).
 */
export function computeBlockLight3D(
  ir: CanonicalVoxelIR,
  snapshot: McVersionSnapshot = loadMc12111Snapshot(),
): Uint8Array {
  const { size, presence, palette, paletteIndices } = ir;
  const vol = size.x * size.y * size.z;
  const light = new Uint8Array(vol);
  const lightBlock = new Uint8Array(vol);
  const queue = new Int32Array(vol * 2);
  let qh = 0, qt = 0;

  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    const spec = palette[paletteIndices[i]!]!;
    const phys = getBlockPhysics(snapshot, spec);
    lightBlock[i] = phys.lightBlock;
    if (phys.lightEmission > 0) {
      light[i] = phys.lightEmission;
      queue[qt++] = i;
    }
  }

  while (qh < qt) {
    const cur = queue[qh++]!;
    const curL = light[cur]!;
    if (curL <= 1) continue;
    const { x, y, z } = coordsFromIndex(cur, size);
    for (const [dx, dy, dz] of DIRS6) {
      const nx = x + dx, ny = y + dy, nz = z + dz;
      if (nx < 0 || ny < 0 || nz < 0 || nx >= size.x || ny >= size.y || nz >= size.z) continue;
      const ni = voxelIndex(nx, ny, nz, size);
      const atten = Math.max(1, lightBlock[ni]!);
      if (atten >= 15) continue;
      const nextL = curL - atten;
      if (nextL > light[ni]!) {
        light[ni] = nextL;
        if (qt < queue.length) queue[qt++] = ni;
      }
    }
  }
  return light;
}

function isPassableAirOrDoor(ir: CanonicalVoxelIR, idx: number, snapshot: McVersionSnapshot): boolean {
  if (ir.presence[idx] !== VoxelPresence.BLOCK) return true;
  const spec = ir.palette[ir.paletteIndices[idx]!]!;
  if (spec.blockId.endsWith("_door") || spec.blockId.endsWith("_fence_gate") || spec.blockId.endsWith("_carpet") || spec.blockId.includes("torch") || spec.blockId.endsWith("_sign")) {
    return true;
  }
  const phys = getBlockPhysics(snapshot, spec);
  return phys.isAir || (!phys.occludes && !phys.isFaceSturdyUp && !phys.isFluid);
}

/** Computes set of core functional block keys reachable by a 2-tall player walking from doors/perimeter air. */
function computeReachableFunctionalKeys(ir: CanonicalVoxelIR, snapshot: McVersionSnapshot): Set<string> {
  const { size, presence, palette, paletteIndices } = ir;
  const vol = size.x * size.y * size.z;
  const visited = new Uint8Array(vol);
  const queue = new Int32Array(vol);
  let qh = 0, qt = 0;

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

  // Seed from exterior perimeter standable cells & doors
  for (let y = 1; y < size.y - 1; y++) {
    for (let z = 0; z < size.z; z++) {
      for (let x = 0; x < size.x; x++) {
        const i = voxelIndex(x, y, z, size);
        const onEdge = x === 0 || z === 0 || x === size.x - 1 || z === size.z - 1;
        const isDoorCell = presence[i] === VoxelPresence.BLOCK && palette[paletteIndices[i]!]!.blockId.endsWith("_door");
        if ((onEdge || isDoorCell) && isStandable(x, y, z) && !visited[i]) {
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

  const toBase = (p: Vec3): Vec3 => ({ x: p.x - ox, y: p.y - oy, z: p.z - oz });

  const normalizeToBaseFinding = (f: CheckFinding): CheckFinding => {
    if (ox === 0 && oy === 0 && oz === 0) return f;
    const bp = toBase(f.pos);
    const oldCoordStr = `(${f.pos.x},${f.pos.y},${f.pos.z})`;
    const newCoordStr = `(${bp.x},${bp.y},${bp.z})`;
    return {
      ...f,
      pos: bp,
      fingerprint: makeFingerprint(f.ruleId, bp, f.causeSignature),
      message: f.message.includes(oldCoordStr) ? f.message.replace(oldCoordStr, newCoordStr) : f.message,
    };
  };

  const isInheritedBaseDefect = (f: CheckFinding): boolean => {
    if (baseFps.has(f.fingerprint)) return true;
    const bp = toBase(f.pos);
    if (baseFps.has(makeFingerprint(f.ruleId, bp, f.causeSignature))) return true;
    return false;
  };

  const pushFinding = (raw: CheckFinding) => {
    const f = normalizeToBaseFinding(raw);
    if (f.advisoryOnly) {
      advisories.push(f);
    } else if (isInheritedBaseDefect(raw) || baseFps.has(f.fingerprint)) {
      inheritedWarnings.push({ ...f, severity: "WARNING" });
    } else if (f.severity === "ERROR") {
      newRegressions.push(f);
    } else {
      advisories.push(f);
    }
  };

  // --- CHECK 1: 26-Adjacency Floating Island Guard (grounded at y===0 or original ground y===oy!) ---
  if (editedIndices.size > 0 || opts.scanAllFloating) {
    const anchored = new Uint8Array(vol);
    const q = new Int32Array(vol);
    let qh = 0, qt = 0;

    for (let i = 0; i < vol; i++) {
      if (presence[i] !== VoxelPresence.BLOCK) continue;
      const py = coordsFromIndex(i, size).y;
      if (py === 0 || py === oy) {
        anchored[i] = 1;
        q[qt++] = i;
      }
    }
    while (qh < qt) {
      const cur = q[qh++]!;
      const { x, y, z } = coordsFromIndex(cur, size);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0 && dz === 0) continue;
            const nx = x + dx, ny = y + dy, nz = z + dz;
            if (nx < 0 || ny < 0 || nz < 0 || nx >= size.x || ny >= size.y || nz >= size.z) continue;
            const ni = voxelIndex(nx, ny, nz, size);
            if (presence[ni] === VoxelPresence.BLOCK && !anchored[ni]) {
              anchored[ni] = 1;
              q[qt++] = ni;
            }
          }
        }
      }
    }
    let floatCap = 0;
    for (let i = 0; i < vol; i++) {
      if (presence[i] === VoxelPresence.BLOCK && !anchored[i]) {
        const pos = coordsFromIndex(i, size);
        const id = palette[paletteIndices[i]!]!.blockId;
        if (!opts.scanAllFloating && floatCap >= 64) break;
        floatCap++;
        pushFinding({
          ruleId: "FLOATING_26ADJ",
          severity: "ERROR",
          pos,
          causeSignature: id,
          fingerprint: makeFingerprint("FLOATING_26ADJ", pos, id),
          message: `Floating disconnected ${id} at (${pos.x},${pos.y},${pos.z}) (26-adjacency check)`,
        });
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
        if (presence[upIdx] === VoxelPresence.BLOCK) {
          const upSpec = palette[paletteIndices[upIdx]!]!;
          const upPhys = getBlockPhysics(snapshot, upSpec);
          if (upPhys.isRedstoneConductor) {
            const pos = { x, y: y + 1, z };
            pushFinding({
              ruleId: "CHEST_LID_BLOCKED",
              severity: "ERROR",
              pos,
              causeSignature: upSpec.blockId,
              fingerprint: makeFingerprint("CHEST_LID_BLOCKED", pos, upSpec.blockId),
              message: `Chest at (${x},${y},${z}) blocked by conductive block ${upSpec.blockId} above`,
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
      // Back wall must exist and have a sturdy face
      let backOk = false;
      if (bx >= 0 && by >= 0 && bz >= 0 && bx < size.x && by < size.y && bz < size.z) {
        const bi = voxelIndex(bx, by, bz, size);
        if (presence[bi] === VoxelPresence.BLOCK) {
          const bPhys = getBlockPhysics(snapshot, palette[paletteIndices[bi]!]!);
          backOk = bPhys.isFaceSturdySide || bPhys.occludes;
        }
      }
      if (!backOk) {
        pushFinding({
          ruleId: "HANGING_NO_SUPPORT",
          severity: "ERROR",
          pos: ap,
          causeSignature: id,
          fingerprint: makeFingerprint("HANGING_NO_SUPPORT", ap, id),
          message: `Hanging ${id} at (${ap.x},${ap.y},${ap.z}) lost its support wall behind it`,
        });
      }
      // Front cell (anchor) must NOT be replaced by an opaque solid block
      if (ap.x >= 0 && ap.y >= 0 && ap.z >= 0 && ap.x < size.x && ap.y < size.y && ap.z < size.z) {
        const aIdx = voxelIndex(ap.x, ap.y, ap.z, size);
        if (presence[aIdx] === VoxelPresence.BLOCK) {
          const blockSpec = palette[paletteIndices[aIdx]!]!;
          if (getBlockPhysics(snapshot, blockSpec).occludes) {
            pushFinding({
              ruleId: "HANGING_OCCLUDED",
              severity: "ERROR",
              pos: ap,
              causeSignature: blockSpec.blockId,
              fingerprint: makeFingerprint("HANGING_OCCLUDED", ap, blockSpec.blockId),
              message: `Hanging ${id} at (${ap.x},${ap.y},${ap.z}) occluded by solid block ${blockSpec.blockId}`,
            });
          }
        }
      }
    }
  }

  // --- CHECK 3b: Strict Vertical Attachment Support for Lanterns & Standing Torches (catches diagonal-wall floating!) ---
  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    const spec = palette[paletteIndices[i]!]!;
    const id = spec.blockId;
    const isLantern = id === "minecraft:lantern" || id === "minecraft:soul_lantern";
    const isStandingTorch = id === "minecraft:torch" || id === "minecraft:soul_torch" || id === "minecraft:redstone_torch";
    if (!isLantern && !isStandingTorch) continue;
    const { x, y, z } = coordsFromIndex(i, size);
    const pos = { x, y, z };
    if (isLantern && spec.properties.hanging === "true") {
      const hasCeiling = y + 1 < size.y && presence[voxelIndex(x, y + 1, z, size)] === VoxelPresence.BLOCK;
      if (!hasCeiling) {
        pushFinding({
          ruleId: "UNSUPPORTED_ATTACHMENT",
          severity: "ERROR",
          pos,
          causeSignature: `${id}:hanging`,
          fingerprint: makeFingerprint("UNSUPPORTED_ATTACHMENT", pos, `${id}:hanging`),
          message: `Hanging ${id} at (${x},${y},${z}) has empty air directly above it (must attach to a ceiling block at y+1)`,
        });
      }
    } else {
      const hasFloor = y === 0 || presence[voxelIndex(x, y - 1, z, size)] === VoxelPresence.BLOCK;
      if (!hasFloor) {
        pushFinding({
          ruleId: "UNSUPPORTED_ATTACHMENT",
          severity: "ERROR",
          pos,
          causeSignature: `${id}:standing`,
          fingerprint: makeFingerprint("UNSUPPORTED_ATTACHMENT", pos, `${id}:standing`),
          message: `Standing ${id} at (${x},${y},${z}) has empty air directly below it (must rest on a support block at y-1)`,
        });
      }
    }
  }

  // --- CHECK 4: 3D BFS `blockLight` Spawn-Proof Audit (1.18+ threshold: blockLight >= 1) ---
  const blockLight = computeBlockLight3D(editedIr, snapshot);
  const spawnThreshold = editedIr.dataVersion >= 2860 ? 1 : 8; // >=1.18 uses 1, <=1.17 uses 8
  const maxSpawn = opts.maxSpawnFindings ?? 64;
  let spawnFindingCount = 0;
  for (let i = 0; i < vol && spawnFindingCount < maxSpawn; i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    const spec = palette[paletteIndices[i]!]!;
    const phys = getBlockPhysics(snapshot, spec);
    if (!phys.isValidSpawn) continue;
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
      spawnFindingCount++;
      pushFinding({
        ruleId: "SPAWN_DARK_SPOT",
        severity: profile === "survival_base" ? "WARNING" : "INFO",
        pos,
        causeSignature: `${spec.blockId}@L${blockLight[up1]!}`,
        fingerprint: makeFingerprint("SPAWN_DARK_SPOT", pos, spec.blockId),
        message: `Dark spawnable air at (${pos.x},${pos.y},${pos.z}) above floor ${spec.blockId} at (${x - ox},${y - oy},${z - oz}) (blockLight=${blockLight[up1]!})`,
        advisoryOnly: profile === "creative_landmark",
      });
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
      if (NATURAL_TERRAIN_SKIP.has(spec.blockId) || spec.blockId.endsWith("_ore") || spec.blockId.endsWith("_leaves")) continue;
      if (isRedstoneComponent(spec.blockId) || isProtectedFunctionalBlock(spec.blockId)) continue;
      if (!getBlockPhysics(snapshot, spec).occludes) continue;
      const { x, y, z } = coordsFromIndex(i, size);
      if (isImmutableBaseLock(x, y, z)) continue;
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

  return {
    buildProfile: profile,
    offline_checks: {
      passed: newRegressions.length === 0,
      new_regressions: newRegressions,
      inherited_warnings: inheritedWarnings,
      advisories,
    },
    bomByGroup: {},
  };
}

// One-way valid MC crafting recycle families (strictly prevents illegal reverse crafting like leaves/planks -> logs!)
function getSourceRecycleFamilies(demolishedId: string): string[] {
  const id = demolishedId.replace(/^minecraft:/, "");
  if (id === "cobblestone" || id === "stone") return ["stone_crafted"];
  if (id === "cobbled_deepslate") return ["deepslate_crafted"];
  for (const wood of ["oak", "spruce", "birch", "jungle", "acacia", "dark_oak", "mangrove", "cherry", "pale_oak"] as const) {
    if (id === `${wood}_log` || id === `${wood}_wood`) return [`wood_from_log_${wood}`];
    if (id === `${wood}_planks`) return [`wood_from_planks_${wood}`];
  }
  return [];
}

function getTargetRecycleFamilies(placedId: string): string[] {
  const id = placedId.replace(/^minecraft:/, "");
  if (id === "stone" || id.startsWith("stone_brick") || id.startsWith("smooth_stone") || id.startsWith("cobblestone_")) return ["stone_crafted"];
  if (id.startsWith("deepslate_")) return ["deepslate_crafted"];
  for (const wood of ["oak", "spruce", "birch", "jungle", "acacia", "dark_oak", "mangrove", "cherry", "pale_oak"] as const) {
    if (id === `stripped_${wood}_log` || id === `${wood}_planks` || id === `${wood}_stairs` || id === `${wood}_slab` || id === `${wood}_fence`) {
      return [`wood_from_planks_${wood}`, `wood_from_log_${wood}`];
    }
  }
  return [];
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
 * and `Recycle-First` net material deduction (cuts 40-70% survival farming when upgrading cobblestone/logs!).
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
        const newSpec = editedIr.presence[ei] === VoxelPresence.BLOCK ? editedIr.palette[editedIr.paletteIndices[ei]!]! : null;
        const bx = ex - ox, by = ey - oy, bz = ez - oz;
        let oldSpec = null;
        if (bx >= 0 && by >= 0 && bz >= 0 && bx < bSize.x && by < bSize.y && bz < bSize.z) {
          const bi = voxelIndex(bx, by, bz, bSize);
          oldSpec = baseIr.presence[bi] === VoxelPresence.BLOCK ? baseIr.palette[baseIr.paletteIndices[bi]!]! : null;
        }
        if ((oldSpec?.stateStr ?? "AIR") === (newSpec?.stateStr ?? "AIR")) continue;
        const oldId = oldSpec?.blockId ?? null;
        const newId = newSpec?.blockId ?? null;
        if (oldId === newId) continue;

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
          const hazard: "waterlogged" | "gravity" | undefined =
            oldSpec.properties.waterlogged === "true"
              ? "waterlogged"
              : oldId === "minecraft:sand" || oldId === "minecraft:gravel" || oldId.endsWith("_concrete_powder")
                ? "gravity"
                : undefined;
          const cur = demolishMap.get(oldId) ?? { count: 0 };
          cur.count++;
          if (hazard && !cur.hazard) cur.hazard = hazard;
          demolishMap.set(oldId, cur);
        }
        if (newId) {
          placeMap.set(newId, (placeMap.get(newId) ?? 0) + 1);
        }
      }
    }
  }

  // Recycle-First: Step 1 exact same-blockId direct reuse, Step 2 one-way forward MC crafting reuse
  let recycleSavingsCount = 0;
  const directPool = new Map<string, number>();
  const familyPool = new Map<string, number>();
  if (recycleFirst) {
    for (const [id, info] of demolishMap.entries()) directPool.set(id, info.count);
  }

  // First pass: direct identical blockId reuse (e.g., relocated bricks/terracotta/glass/stone_bricks)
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
    }
    if (needed > 0) remainingPlace.set(blockId, needed);
  }

  // Build one-way crafting family pools ONLY from leftover unconsumed demolished blocks
  if (recycleFirst) {
    for (const [id, leftover] of directPool.entries()) {
      if (leftover <= 0) continue;
      for (const fam of getSourceRecycleFamilies(id)) {
        familyPool.set(fam, (familyPool.get(fam) ?? 0) + leftover);
      }
    }
  }

  const netPlace: Array<{ blockId: string; count: number; shulkerBoxes: number }> = [];
  for (const [blockId, rawNeeded] of remainingPlace.entries()) {
    let needed = rawNeeded;
    if (recycleFirst) {
      for (const fam of getTargetRecycleFamilies(blockId)) {
        const avail = familyPool.get(fam) ?? 0;
        const used = Math.min(needed, avail);
        if (used > 0) {
          needed -= used;
          familyPool.set(fam, avail - used);
          recycleSavingsCount += used;
          if (needed === 0) break;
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
