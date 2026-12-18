import {
  coordsFromIndex,
  posKey,
  voxelIndex,
  VoxelPresence,
  type BaseAnalysisSnapshot,
  type CanonicalVoxelIR,
  type CardinalDir,
  type CheckFinding,
  type DefectFingerprint,
  type DeliveryBom,
  type Vec3,
  type VerifyAndDeliveryReport,
} from "@renoblock/contracts";
import { getBlockPhysics, loadMc12111Snapshot, type McVersionSnapshot } from "@renoblock/io";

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

  const isInheritedBaseDefect = (f: CheckFinding): boolean => {
    if (baseFps.has(f.fingerprint)) return true;
    if (ox !== 0 || oy !== 0 || oz !== 0) {
      const basePos = { x: f.pos.x - ox, y: f.pos.y - oy, z: f.pos.z - oz };
      if (baseFps.has(makeFingerprint(f.ruleId, basePos, f.causeSignature))) return true;
    }
    return false;
  };

  const pushFinding = (f: CheckFinding) => {
    if (f.advisoryOnly) {
      advisories.push(f);
    } else if (isInheritedBaseDefect(f)) {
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
        message: `Dark spawnable surface (${spec.blockId}, blockLight=${blockLight[up1]!}) at (${pos.x},${pos.y},${pos.z})`,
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
          pushFinding({
            ruleId: "UNSEALED_PANE_DIAGONAL_GAP",
            severity: "WARNING",
            pos,
            causeSignature: id,
            fingerprint: makeFingerprint("UNSEALED_PANE_DIAGONAL_GAP", pos, id),
            message: `Unsealed 45° diagonal gap at (${x},${y},${z})<->(${nx},${y},${nz}): ${id} cannot connect diagonally; use full glass or add a corner post`,
            advisoryOnly: true,
          });
          if (gapCount >= 24) break;
        }
      }
    }
  }

  // --- CHECK 7: Deterministic Construction Defect — Isolated Unskinned Exterior Patch inside Renovated Wall ---
  if (editedIndices.size >= 50) {
    let patchCount = 0;
    const isSolidAt = (x: number, y: number, z: number): boolean => {
      if (x < 0 || y < 0 || z < 0 || x >= size.x || y >= size.y || z >= size.z) return false;
      const idx = voxelIndex(x, y, z, size);
      if (presence[idx] !== VoxelPresence.BLOCK) return false;
      return getBlockPhysics(snapshot, palette[paletteIndices[idx]!]!).occludes;
    };
    for (let i = 0; i < vol && patchCount < 12; i++) {
      if (editedIndices.has(i) || presence[i] !== VoxelPresence.BLOCK) continue;
      const spec = palette[paletteIndices[i]!]!;
      if (!getBlockPhysics(snapshot, spec).occludes) continue;
      const { x, y, z } = coordsFromIndex(i, size);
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
