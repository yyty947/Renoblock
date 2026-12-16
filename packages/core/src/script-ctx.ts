import {
  coordsFromIndex,
  makeBlockState,
  PermissionCode,
  posKey,
  voxelIndex,
  VoxelPresence,
  type BaseAnalysisSnapshot,
  type BlockProperties,
  type BlockStateSpec,
  type Bounds3,
  type CanonicalVoxelIR,
  type HorizontalDir,
  type IntentPatchGroup,
  type TransformD4,
  type TrialRevertResult,
  type Vec3,
  type VoxelEditOp,
  type WritePolicy,
} from "@renoblock/contracts";
import {
  getBlockPhysics,
  loadMc12111Snapshot,
  normalizeTransientStates,
  transformBlockStateD4,
  transformVoxelPos,
  type McVersionSnapshot,
} from "@renoblock/io";
import { auditSurvival, computeBlockLight3D } from "./audit.js";
import { computeTopologicalPermissionMask, type LockComputationResult } from "./locks.js";
import { postEditSnap2Hop } from "./update-shape.js";

/** Deterministic Mulberry32 PRNG (ZERO Math.random() anywhere in Renoblock!). */
export function createSeededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashInt3(x: number, y: number, z: number, seed: number): number {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 2147483647) ^ Math.imul(seed, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Deterministic smooth 3D value noise in [0, 1] for clustered 60/30/10 material weathering (no block vomit!). */
export function deterministicNoise3D(x: number, y: number, z: number, scale = 0.25, seed = 1337): number {
  const sx = x * scale, sy = y * scale, sz = z * scale;
  const x0 = Math.floor(sx), y0 = Math.floor(sy), z0 = Math.floor(sz);
  const fx = sx - x0, fy = sy - y0, fz = sz - z0;
  const u = fx * fx * (3 - 2 * fx);
  const v = fy * fy * (3 - 2 * fy);
  const w = fz * fz * (3 - 2 * fz);
  const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
  const c000 = hashInt3(x0, y0, z0, seed), c100 = hashInt3(x0 + 1, y0, z0, seed);
  const c010 = hashInt3(x0, y0 + 1, z0, seed), c110 = hashInt3(x0 + 1, y0 + 1, z0, seed);
  const c001 = hashInt3(x0, y0, z0 + 1, seed), c101 = hashInt3(x0 + 1, y0, z0 + 1, seed);
  const c011 = hashInt3(x0, y0 + 1, z0 + 1, seed), c111 = hashInt3(x0 + 1, y0 + 1, z0 + 1, seed);
  return lerp(
    lerp(lerp(c000, c100, u), lerp(c010, c110, u), v),
    lerp(lerp(c001, c101, u), lerp(c011, c111, u), v),
    w,
  );
}

export type VoxelMask = (x: number, y: number, z: number) => boolean;
export type BlockPattern = (x: number, y: number, z: number, existing: BlockStateSpec | null) => BlockStateSpec;

export interface MaterializeResult {
  readonly ir: CanonicalVoxelIR;
  readonly editedIndices: ReadonlySet<number>;
  readonly blockedOpsCount: number;
}

/**
 * Stateless pure materialization: applies enabled IntentPatchGroups in deterministic `order`,
 * enforces RED/YELLOW hard lock firewall + 3-state WritePolicy, runs hard-clamped 2-hop `updateShape`,
 * and normalizes transient states on edited voxels ONLY!
 */
export function materialize(
  baseSnapshot: BaseAnalysisSnapshot,
  baseIr: CanonicalVoxelIR,
  groups: readonly IntentPatchGroup[],
  enabledGroupIds?: ReadonlySet<string>,
  lockResult?: LockComputationResult,
  mcSnapshot: McVersionSnapshot = loadMc12111Snapshot(),
): MaterializeResult {
  const { size } = baseIr;
  const presence = new Uint8Array(baseIr.presence);
  const palette = [...baseIr.palette];
  const paletteIndices = new Uint16Array(baseIr.paletteIndices);
  const paletteMap = new Map<string, number>();
  palette.forEach((p, idx) => paletteMap.set(p.stateStr, idx));

  const intern = (spec: BlockStateSpec): number => {
    const existing = paletteMap.get(spec.stateStr);
    if (existing !== undefined) return existing;
    const idx = palette.length;
    palette.push(spec);
    paletteMap.set(spec.stateStr, idx);
    return idx;
  };
  const airIdx = intern(makeBlockState("minecraft:air"));

  const mask = baseSnapshot.permissionMask;
  const activeGroups = [...groups]
    .filter((g) => !enabledGroupIds || enabledGroupIds.has(g.groupId))
    .sort((a, b) => a.order - b.order || a.groupId.localeCompare(b.groupId));

  const editedIndices = new Set<number>();
  let blockedOpsCount = 0;

  for (const g of activeGroups) {
    for (const op of g.ops) {
      const { x, y, z } = op.pos;
      if (x < 0 || y < 0 || z < 0 || x >= size.x || y >= size.y || z >= size.z) {
        blockedOpsCount++;
        continue;
      }
      const idx = voxelIndex(x, y, z, size);
      const perm = mask[idx]!;
      // Hard lock firewall: RED & YELLOW & READONLY cannot be overwritten!
      if (perm === PermissionCode.RED || perm === PermissionCode.YELLOW || perm === PermissionCode.READONLY) {
        blockedOpsCount++;
        continue;
      }

      const policy: WritePolicy = op.writePolicy ?? "green_replace";
      if (policy === "air_only" && presence[idx] === VoxelPresence.BLOCK) {
        blockedOpsCount++;
        continue;
      }
      if (policy === "replace_matching" && op.expectedBlockId) {
        const curId = presence[idx] === VoxelPresence.BLOCK ? palette[paletteIndices[idx]!]!.blockId : null;
        if (curId !== op.expectedBlockId) {
          blockedOpsCount++;
          continue;
        }
      }

      if (op.presence === VoxelPresence.AIR) {
        presence[idx] = VoxelPresence.AIR;
        paletteIndices[idx] = airIdx;
        editedIndices.add(idx);
      } else if (op.presence === VoxelPresence.BLOCK && op.state) {
        presence[idx] = VoxelPresence.BLOCK;
        paletteIndices[idx] = intern(op.state);
        editedIndices.add(idx);
      }
    }
  }

  let outIr: CanonicalVoxelIR = { ...baseIr, palette, presence, paletteIndices };
  const obsWatched = lockResult?.observerWatchedIndices ?? new Set<number>();
  outIr = postEditSnap2Hop(outIr, editedIndices, mask, obsWatched, mcSnapshot);
  outIr = normalizeTransientStates(outIr, editedIndices);

  return { ir: outIr, editedIndices, blockedOpsCount };
}

/**
 * Trial-revert verification (D-15): removes `groupIdToRemove`, re-runs `materialize()` on remaining groups,
 * and audits remaining edited zones for support/chest/hanging/lighting regressions!
 */
export function trialRevertGroup(
  baseSnapshot: BaseAnalysisSnapshot,
  baseIr: CanonicalVoxelIR,
  groups: readonly IntentPatchGroup[],
  groupIdToRemove: string,
  lockResult?: LockComputationResult,
  mcSnapshot: McVersionSnapshot = loadMc12111Snapshot(),
): TrialRevertResult {
  const fullMat = materialize(baseSnapshot, baseIr, groups, undefined, lockResult, mcSnapshot);
  const keepIds = new Set(groups.map((g) => g.groupId).filter((id) => id !== groupIdToRemove));
  const revertedMat = materialize(baseSnapshot, baseIr, groups, keepIds, lockResult, mcSnapshot);

  let impacted = 0;
  for (let i = 0; i < fullMat.ir.presence.length; i++) {
    const a = fullMat.ir.presence[i] === VoxelPresence.BLOCK ? fullMat.ir.palette[fullMat.ir.paletteIndices[i]!]!.stateStr : "AIR";
    const b = revertedMat.ir.presence[i] === VoxelPresence.BLOCK ? revertedMat.ir.palette[revertedMat.ir.paletteIndices[i]!]!.stateStr : "AIR";
    if (a !== b) impacted++;
  }

  const audit = auditSurvival(baseIr, revertedMat.ir, baseSnapshot, revertedMat.editedIndices, mcSnapshot);
  return {
    removedGroupId: groupIdToRemove,
    impactedRemainingVoxels: impacted,
    newRegressions: audit.offline_checks.new_regressions,
  };
}

/**
 * 5-Layer Programmable Pure-TS Renovation Script Context (`RenoblockScriptContext`, D-11 & D-15).
 * Primitives are optional high-leverage shortcuts — free loops & custom compositions remain 100% open!
 */
export class RenoblockScriptContext {
  readonly base: CanonicalVoxelIR;
  readonly snapshot: BaseAnalysisSnapshot;
  readonly mcSnapshot: McVersionSnapshot;
  private readonly curPresence: Uint8Array;
  private readonly curPalette: BlockStateSpec[];
  private readonly curPaletteMap = new Map<string, number>();
  private readonly curIndices: Uint16Array;
  private readonly airIdx: number;
  private readonly groups: Array<{ groupId: string; order: number; ops: VoxelEditOp[] }> = [];
  private activeGroup: { groupId: string; order: number; ops: VoxelEditOp[] } | null = null;
  private readonly seed: number;

  constructor(baseIr: CanonicalVoxelIR, snapshot: BaseAnalysisSnapshot, seed = 42, mcSnapshot: McVersionSnapshot = loadMc12111Snapshot()) {
    this.base = baseIr;
    this.snapshot = snapshot;
    this.mcSnapshot = mcSnapshot;
    this.seed = seed;
    this.curPresence = new Uint8Array(baseIr.presence);
    this.curPalette = [...baseIr.palette];
    this.curIndices = new Uint16Array(baseIr.paletteIndices);
    this.curPalette.forEach((p, idx) => this.curPaletteMap.set(p.stateStr, idx));
    this.airIdx = this.intern(makeBlockState("minecraft:air"));
  }

  private intern(spec: BlockStateSpec): number {
    const e = this.curPaletteMap.get(spec.stateStr);
    if (e !== undefined) return e;
    const idx = this.curPalette.length;
    this.curPalette.push(spec);
    this.curPaletteMap.set(spec.stateStr, idx);
    return idx;
  }

  // --- Layer 0: Deterministic Seed, Noise & Read-Only Queries ---
  rng(salt: number): () => number { return createSeededRng((this.seed ^ Math.imul(salt, 2654435761)) >>> 0); }
  noise3D(x: number, y: number, z: number, scale = 0.25): number { return deterministicNoise3D(x, y, z, scale, this.seed); }

  inBounds(x: number, y: number, z: number): boolean {
    return x >= 0 && y >= 0 && z >= 0 && x < this.base.size.x && y < this.base.size.y && z < this.base.size.z;
  }

  baseAt(x: number, y: number, z: number): BlockStateSpec | null {
    if (!this.inBounds(x, y, z)) return null;
    const i = voxelIndex(x, y, z, this.base.size);
    return this.base.presence[i] === VoxelPresence.BLOCK ? this.base.palette[this.base.paletteIndices[i]!]! : null;
  }

  currentAt(x: number, y: number, z: number): BlockStateSpec | null {
    if (!this.inBounds(x, y, z)) return null;
    const i = voxelIndex(x, y, z, this.base.size);
    return this.curPresence[i] === VoxelPresence.BLOCK ? this.curPalette[this.curIndices[i]!]! : null;
  }

  isGreen(x: number, y: number, z: number): boolean {
    if (!this.inBounds(x, y, z)) return false;
    const perm = this.snapshot.permissionMask[voxelIndex(x, y, z, this.base.size)]!;
    return perm === PermissionCode.GREEN || perm === PermissionCode.CUSTOM_STATE;
  }

  isAir(x: number, y: number, z: number): boolean { return this.currentAt(x, y, z) === null; }

  exposedFaces(x: number, y: number, z: number): number {
    let count = 0;
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const) {
      if (this.isAir(x + dx, y + dy, z + dz)) count++;
    }
    return count;
  }

  // --- Layer 1: Grouping, Atomic Erase/Set, 3-State WritePolicy, D4 Local Frame ---
  inGroup(groupId: string, fn: () => void): void {
    let g = this.groups.find((item) => item.groupId === groupId);
    if (!g) {
      g = { groupId, order: this.groups.length, ops: [] };
      this.groups.push(g);
    }
    const prev = this.activeGroup;
    this.activeGroup = g;
    try { fn(); } finally { this.activeGroup = prev; }
  }

  private ensureGroup(): { groupId: string; order: number; ops: VoxelEditOp[] } {
    if (this.activeGroup) return this.activeGroup;
    let g = this.groups.find((item) => item.groupId === "default/edits");
    if (!g) {
      g = { groupId: "default/edits", order: this.groups.length, ops: [] };
      this.groups.push(g);
    }
    return g;
  }

  set(
    x: number, y: number, z: number,
    specOrId: BlockStateSpec | string,
    props?: BlockProperties,
    writePolicy: WritePolicy = "green_replace",
    expectedBlockId?: string,
  ): boolean {
    if (!this.inBounds(x, y, z) || !this.isGreen(x, y, z)) return false;
    const idx = voxelIndex(x, y, z, this.base.size);
    const prevBlockId = this.curPresence[idx] === VoxelPresence.BLOCK ? this.curPalette[this.curIndices[idx]!]!.blockId : undefined;
    if (writePolicy === "air_only" && prevBlockId !== undefined) return false;
    const normExp = expectedBlockId ? (expectedBlockId.includes(":") ? expectedBlockId : `minecraft:${expectedBlockId}`) : (writePolicy === "replace_matching" ? prevBlockId : undefined);
    if (writePolicy === "replace_matching" && normExp && prevBlockId !== normExp) return false;
    const spec = typeof specOrId === "string"
      ? makeBlockState(specOrId.includes(":") ? specOrId : `minecraft:${specOrId}`, props ?? {})
      : specOrId;
    this.curPresence[idx] = VoxelPresence.BLOCK;
    this.curIndices[idx] = this.intern(spec);
    this.ensureGroup().ops.push({
      pos: { x, y, z }, presence: VoxelPresence.BLOCK, state: spec, writePolicy,
      ...(normExp ? { expectedBlockId: normExp } : {}),
    });
    return true;
  }

  clear(x: number, y: number, z: number): boolean {
    if (!this.inBounds(x, y, z) || !this.isGreen(x, y, z)) return false;
    const idx = voxelIndex(x, y, z, this.base.size);
    if (this.curPresence[idx] !== VoxelPresence.BLOCK) return false;
    this.curPresence[idx] = VoxelPresence.AIR;
    this.curIndices[idx] = this.airIdx;
    this.ensureGroup().ops.push({ pos: { x, y, z }, presence: VoxelPresence.AIR, writePolicy: "green_replace" });
    return true;
  }

  fill(bounds: Bounds3, pattern: BlockPattern | string, maskFn?: VoxelMask, writePolicy: WritePolicy = "green_replace"): number {
    const pat: BlockPattern = typeof pattern === "string" ? () => makeBlockState(pattern) : pattern;
    let changed = 0;
    for (let y = bounds.min.y; y <= bounds.max.y; y++) {
      for (let z = bounds.min.z; z <= bounds.max.z; z++) {
        for (let x = bounds.min.x; x <= bounds.max.x; x++) {
          if (maskFn && !maskFn(x, y, z)) continue;
          const existing = this.currentAt(x, y, z);
          if (this.set(x, y, z, pat(x, y, z, existing), undefined, writePolicy)) changed++;
        }
      }
    }
    return changed;
  }

  withFrame(origin: Vec3, boxSize: Vec3, d4: TransformD4, fn: (localSet: (lx: number, ly: number, lz: number, spec: BlockStateSpec, policy?: WritePolicy) => boolean) => void): void {
    fn((lx, ly, lz, spec, policy = "green_replace") => {
      const tp = transformVoxelPos({ x: lx, y: ly, z: lz }, boxSize, d4);
      const ts = transformBlockStateD4(spec, d4);
      return this.set(origin.x + tp.x, origin.y + tp.y, origin.z + tp.z, ts, undefined, policy);
    });
  }

  // --- Layer 2: WorldEdit / Axiom Composable Masks & Patterns ---
  readonly mask = {
    onlyGreen: (): VoxelMask => (x, y, z) => this.isGreen(x, y, z),
    block: (...ids: string[]): VoxelMask => {
      const set = new Set(ids.map((id) => (id.includes(":") ? id : `minecraft:${id}`)));
      return (x, y, z) => {
        const cur = this.currentAt(x, y, z);
        return cur !== null && set.has(cur.blockId);
      };
    },
    exposed: (): VoxelMask => (x, y, z) => this.currentAt(x, y, z) !== null && this.exposedFaces(x, y, z) > 0,
    and: (...masks: VoxelMask[]): VoxelMask => (x, y, z) => masks.every((m) => m(x, y, z)),
    or: (...masks: VoxelMask[]): VoxelMask => (x, y, z) => masks.some((m) => m(x, y, z)),
    not: (m: VoxelMask): VoxelMask => (x, y, z) => !m(x, y, z),
  };

  readonly pat = {
    solid: (blockId: string, props: BlockProperties = {}): BlockPattern => () =>
      makeBlockState(blockId.includes(":") ? blockId : `minecraft:${blockId}`, props),

    /** Preserves compatible state properties (facing/half/shape/axis/waterlogged/type) when swapping materials! */
    preserve: (targetBlockId: string): BlockPattern => {
      const fullId = targetBlockId.includes(":") ? targetBlockId : `minecraft:${targetBlockId}`;
      const allowedProps = this.mcSnapshot.blocks[fullId]?.properties ?? {};
      return (_x, _y, _z, existing) => {
        const kept: Record<string, string> = {};
        if (existing) {
          for (const [k, v] of Object.entries(existing.properties)) {
            if (allowedProps[k]?.includes(v)) kept[k] = v;
          }
        }
        return makeBlockState(fullId, kept);
      };
    },

    /** 3D clustered noise mixing (60/30/10 organic patches, zero noisy block-vomit!) with property preservation. */
    cluster: (entries: ReadonlyArray<{ readonly blockId: string; readonly weight: number }>, scale = 0.28): BlockPattern => {
      const total = entries.reduce((s, e) => s + e.weight, 0) || 1;
      const cumulative = entries.map((e, i) => ({
        pat: this.pat.preserve(e.blockId),
        threshold: entries.slice(0, i + 1).reduce((s, x) => s + x.weight, 0) / total,
      }));
      return (x, y, z, existing) => {
        const n = this.noise3D(x, y, z, scale);
        for (const c of cumulative) {
          if (n <= c.threshold) return c.pat(x, y, z, existing);
        }
        return cumulative[cumulative.length - 1]!.pat(x, y, z, existing);
      };
    },

    /** Axiom-style AutoShade: maps local vertical height & overhanging shadow smoothly across a dark->light ramp! */
    autoshade: (yMin: number, yMax: number, darkToLightIds: readonly string[], noiseStrength = 0.14): BlockPattern => {
      const pats = darkToLightIds.map((id) => this.pat.preserve(id));
      const span = Math.max(1, yMax - yMin);
      return (x, y, z, existing) => {
        const heightNorm = Math.max(0, Math.min(1, (y - yMin) / span));
        // Under-eave darkening when a solid block sits directly above at y+1 or y+2
        const eaveShadow = (!this.isAir(x, y + 1, z) || !this.isAir(x, y + 2, z)) ? -0.18 : 0;
        const n = (this.noise3D(x, y, z, 0.3) - 0.5) * 2 * noiseStrength;
        const t = Math.max(0, Math.min(0.999, heightNorm + eaveShadow + n));
        return pats[Math.floor(t * pats.length)]!(x, y, z, existing);
      };
    },
  };

  // --- Layer 3: Calibrated M0 High-Leverage Renovation Primitives ---

  /** 1. Property-preserving material replacement within bounds (respects locks & writePolicy). */
  preserveReplace(
    bounds: Bounds3,
    fromBlockIds: readonly string[],
    pattern: BlockPattern,
    opts?: { readonly exposedOnly?: boolean; readonly writePolicy?: WritePolicy },
  ): number {
    const m = opts?.exposedOnly
      ? this.mask.and(this.mask.onlyGreen(), this.mask.block(...fromBlockIds), this.mask.exposed())
      : this.mask.and(this.mask.onlyGreen(), this.mask.block(...fromBlockIds));
    return this.fill(bounds, pattern, m, opts?.writePolicy ?? "replace_matching");
  }

  /** 2. Corner pillars + horizontal base plinth / stringcourse / eave band framing. */
  planarFrameAndBand(
    bounds: Bounds3,
    opts: {
      readonly pillarBlock?: string;
      readonly bandYLevels?: readonly number[];
      readonly bandBlock?: string;
      readonly writePolicy?: WritePolicy;
    },
  ): number {
    let changed = 0;
    const policy = opts.writePolicy ?? "green_replace";
    const corners: readonly [number, number][] = [
      [bounds.min.x, bounds.min.z], [bounds.max.x, bounds.min.z],
      [bounds.min.x, bounds.max.z], [bounds.max.x, bounds.max.z],
    ];
    if (opts.pillarBlock) {
      const pPat = this.pat.preserve(opts.pillarBlock);
      for (const [cx, cz] of corners) {
        for (let y = bounds.min.y; y <= bounds.max.y; y++) {
          const ex = this.currentAt(cx, y, cz);
          if (this.set(cx, y, cz, pPat(cx, y, cz, ex), undefined, policy)) changed++;
        }
      }
    }
    if (opts.bandBlock && opts.bandYLevels) {
      const bPat = this.pat.preserve(opts.bandBlock);
      for (const by of opts.bandYLevels) {
        for (let x = bounds.min.x; x <= bounds.max.x; x++) {
          for (const z of [bounds.min.z, bounds.max.z]) {
            const ex = this.currentAt(x, by, z);
            if (ex && this.set(x, by, z, bPat(x, by, z, ex), undefined, policy)) changed++;
          }
        }
        for (let z = bounds.min.z + 1; z < bounds.max.z; z++) {
          for (const x of [bounds.min.x, bounds.max.x]) {
            const ex = this.currentAt(x, by, z);
            if (ex && this.set(x, by, z, bPat(x, by, z, ex), undefined, policy)) changed++;
          }
        }
      }
    }
    return changed;
  }

  /**
   * 3. Recessed window/door opening with automatic innerClearance check:
   * if interior clearance < 1 (chest/stairs behind wall), gracefully degrades to outward `air_only` frame + sill/lintel!
   */
  recessedOpening(
    openingBounds: Bounds3,
    facing: HorizontalDir,
    opts: { readonly glassBlock?: string; readonly sillStairBlock?: string; readonly lintelSlabBlock?: string; readonly shutterTrapdoor?: string },
  ): { readonly mode: "recessed" | "outward_frame"; readonly changed: number } {
    const outVec: Readonly<Record<HorizontalDir, readonly [number, number]>> = {
      north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0],
    };
    const [ox, oz] = outVec[facing];
    let canRecess = true;
    for (let y = openingBounds.min.y; y <= openingBounds.max.y && canRecess; y++) {
      for (let z = openingBounds.min.z; z <= openingBounds.max.z && canRecess; z++) {
        for (let x = openingBounds.min.x; x <= openingBounds.max.x && canRecess; x++) {
          const ix = x - ox, iz = z - oz;
          if (!this.isAir(ix, y, iz) || !this.isGreen(ix, y, iz)) canRecess = false;
        }
      }
    }

    let changed = 0;
    const glass = opts.glassBlock ?? "minecraft:glass_pane";
    if (canRecess) {
      for (let y = openingBounds.min.y; y <= openingBounds.max.y; y++) {
        for (let z = openingBounds.min.z; z <= openingBounds.max.z; z++) {
          for (let x = openingBounds.min.x; x <= openingBounds.max.x; x++) {
            if (this.clear(x, y, z)) changed++;
            if (this.set(x - ox, y, z - oz, glass, {}, "air_only")) changed++;
          }
        }
      }
    } else {
      for (let y = openingBounds.min.y; y <= openingBounds.max.y; y++) {
        for (let z = openingBounds.min.z; z <= openingBounds.max.z; z++) {
          for (let x = openingBounds.min.x; x <= openingBounds.max.x; x++) {
            if (this.set(x, y, z, glass, {}, "green_replace")) changed++;
          }
        }
      }
    }

    // Always add outward sill & lintel strictly with `air_only` so nothing existing is ever damaged!
    if (opts.sillStairBlock) {
      const opp: Record<HorizontalDir, HorizontalDir> = { north: "south", south: "north", east: "west", west: "east" };
      for (let z = openingBounds.min.z; z <= openingBounds.max.z; z++) {
        for (let x = openingBounds.min.x; x <= openingBounds.max.x; x++) {
          if (this.set(x + ox, openingBounds.min.y - 1, z + oz, opts.sillStairBlock, { facing: opp[facing], half: "top", shape: "straight", waterlogged: "false" }, "air_only")) {
            changed++;
          }
        }
      }
    }
    if (opts.lintelSlabBlock) {
      for (let z = openingBounds.min.z; z <= openingBounds.max.z; z++) {
        for (let x = openingBounds.min.x; x <= openingBounds.max.x; x++) {
          if (this.set(x + ox, openingBounds.max.y + 1, z + oz, opts.lintelSlabBlock, { type: "bottom", waterlogged: "false" }, "air_only")) {
            changed++;
          }
        }
      }
    }
    return { mode: canRecess ? "recessed" : "outward_frame", changed };
  }

  /**
   * 4. D-15 Star Primitive: `recladAndExtendRoof` — preserves existing roof silhouette!
   * - Re-clads existing roof stairs/slabs using property-preserving pattern (cluster/trim distinction)
   * - Optionally highlights gable/eave outer border with `trimStairBlock`
   * - Optionally extends sloped eaves outward by 1 block along outward stair normal with strict `air_only`
   * - Places solid backing ONLY under diagonal hip/valley leaks where air exposes sky (NEVER blindly under all stairs!)
   */
  recladAndExtendRoof(
    roofBounds: Bounds3,
    opts: {
      readonly fromRoofBlocks: readonly string[];
      readonly bodyPattern: BlockPattern;
      readonly slabPattern?: BlockPattern;
      readonly trimStairBlock?: string;
      readonly backingBlock?: string;
      readonly extendEaves?: boolean;
    },
  ): number {
    const fromSet = new Set(opts.fromRoofBlocks.map((id) => (id.includes(":") ? id : `minecraft:${id}`)));
    const roofVoxels: Array<{ x: number; y: number; z: number; spec: BlockStateSpec }> = [];
    for (let y = roofBounds.min.y; y <= roofBounds.max.y; y++) {
      for (let z = roofBounds.min.z; z <= roofBounds.max.z; z++) {
        for (let x = roofBounds.min.x; x <= roofBounds.max.x; x++) {
          const cur = this.currentAt(x, y, z);
          if (cur && fromSet.has(cur.blockId)) roofVoxels.push({ x, y, z, spec: cur });
        }
      }
    }
    if (roofVoxels.length === 0) return 0;

    let minX = 1e9, maxX = -1e9, minZ = 1e9, maxZ = -1e9;
    for (const rv of roofVoxels) {
      if (rv.x < minX) minX = rv.x; if (rv.x > maxX) maxX = rv.x;
      if (rv.z < minZ) minZ = rv.z; if (rv.z > maxZ) maxZ = rv.z;
    }

    let changed = 0;
    const trimPat = opts.trimStairBlock ? this.pat.preserve(opts.trimStairBlock) : null;
    const outDirMap: Readonly<Record<HorizontalDir, readonly [number, number]>> = {
      north: [0, 1], south: [0, -1], east: [-1, 0], west: [1, 0],
    };

    for (const rv of roofVoxels) {
      const isStair = rv.spec.blockId.endsWith("_stairs");
      const isSlab = rv.spec.blockId.endsWith("_slab");
      if (isSlab) {
        if (opts.slabPattern) {
          const nextSpec = opts.slabPattern(rv.x, rv.y, rv.z, rv.spec);
          if (this.set(rv.x, rv.y, rv.z, nextSpec, undefined, "replace_matching", rv.spec.blockId)) changed++;
        }
        continue; // NEVER overwrite roof ridge slabs with stairs!
      }

      const onOuterEdge = rv.x === minX || rv.x === maxX || rv.z === minZ || rv.z === maxZ;
      const nextSpec = trimPat && onOuterEdge && isStair
        ? trimPat(rv.x, rv.y, rv.z, rv.spec)
        : opts.bodyPattern(rv.x, rv.y, rv.z, rv.spec);
      if (this.set(rv.x, rv.y, rv.z, nextSpec, undefined, "replace_matching", rv.spec.blockId)) changed++;

      // Safe 1-block outward eave extension strictly along slope normal with `air_only`
      if (opts.extendEaves && isStair && rv.spec.properties.half === "bottom" && rv.spec.properties.facing) {
        const f = rv.spec.properties.facing as HorizontalDir;
        const [ox, oz] = outDirMap[f];
        // Extend only if outward cell is outside roof footprint & empty air
        const outOfFootprint = rv.x + ox < minX || rv.x + ox > maxX || rv.z + oz < minZ || rv.z + oz > maxZ;
        if (outOfFootprint && this.isAir(rv.x + ox, rv.y, rv.z + oz) && this.isAir(rv.x + ox, rv.y - 1, rv.z + oz)) {
          const eaveSpec = (trimPat ?? opts.bodyPattern)(rv.x + ox, rv.y - 1, rv.z + oz, rv.spec);
          if (this.set(rv.x + ox, rv.y - 1, rv.z + oz, eaveSpec, undefined, "air_only")) changed++;
        }
      }

      // Solid backing ONLY at true diagonal hip/valley corners where 3+ blocks of vertical air exist below (never crushes 2-tall attic headroom!)
      if (opts.backingBlock && isStair && rv.spec.properties.half === "bottom") {
        const isCorner = rv.spec.properties.shape && rv.spec.properties.shape !== "straight";
        if (isCorner && this.isAir(rv.x, rv.y - 1, rv.z) && this.isAir(rv.x, rv.y - 2, rv.z) && this.isAir(rv.x, rv.y - 3, rv.z)) {
          if (this.set(rv.x, rv.y - 1, rv.z, opts.backingBlock, {}, "air_only")) changed++;
        }
      }
    }
    return changed;
  }

  /** 5. Pure-TS discrete Chebyshev distance-field hipped/pitched roof with solid backing. */
  distanceFieldRoof(
    footprintBounds: Bounds3,
    baseY: number,
    opts: { readonly stairBlock: string; readonly backingBlock: string; readonly ridgeSlabBlock?: string; readonly maxHeight?: number },
  ): number {
    const w = footprintBounds.max.x - footprintBounds.min.x + 1;
    const d = footprintBounds.max.z - footprintBounds.min.z + 1;
    const maxH = opts.maxHeight ?? Math.floor(Math.min(w, d) / 2);
    let changed = 0;

    for (let z = footprintBounds.min.z; z <= footprintBounds.max.z; z++) {
      for (let x = footprintBounds.min.x; x <= footprintBounds.max.x; x++) {
        const dn = z - footprintBounds.min.z;
        const ds = footprintBounds.max.z - z;
        const dw = x - footprintBounds.min.x;
        const de = footprintBounds.max.x - x;
        const dist = Math.min(dn, ds, dw, de);
        const h = Math.min(dist, maxH);
        const y = baseY + h;

        if (h === maxH && opts.ridgeSlabBlock) {
          if (this.set(x, y, z, opts.ridgeSlabBlock, { type: "bottom", waterlogged: "false" }, "air_only")) changed++;
          if (this.set(x, y - 1, z, opts.backingBlock, {}, "air_only")) changed++;
          continue;
        }
        const facing: HorizontalDir =
          dist === dn ? "south" : dist === ds ? "north" : dist === dw ? "east" : "west";
        if (this.set(x, y, z, opts.stairBlock, { facing, half: "bottom", shape: "straight", waterlogged: "false" }, "air_only")) changed++;
        if (h > 0 && this.set(x, y - 1, z, opts.backingBlock, {}, "air_only")) changed++;
      }
    }
    return changed;
  }

  /**
   * 6. Optional safe eave/ceiling spawn-proof lighting (`D-15` slimmed M0 version):
   * Runs incremental 3D BFS `blockLight` and hangs lanterns ONLY in `air_only` cells directly below a sturdy ceiling
   * with >=2 blocks headroom below — NEVER digs floors or overrides custom lighting!
   */
  autoSpawnProofLight(
    bounds: Bounds3,
    opts?: { readonly maxLanterns?: number; readonly lanternBlock?: string },
  ): number {
    const maxLanterns = opts?.maxLanterns ?? 8;
    const lanternId = opts?.lanternBlock ?? "minecraft:lantern";
    let placed = 0;

    for (let iter = 0; iter < maxLanterns; iter++) {
      const curIr: CanonicalVoxelIR = {
        ...this.base,
        palette: this.curPalette,
        presence: this.curPresence,
        paletteIndices: this.curIndices,
      };
      const light = computeBlockLight3D(curIr, this.mcSnapshot);

      // Find darkest spawnable cell with a valid overhead hanging slot (y+3 sturdy down, y+2 air for lantern, y+1 air headroom)
      let bestSpot: Vec3 | null = null;
      let bestScore = -1;
      for (let y = bounds.min.y; y <= Math.min(bounds.max.y, this.base.size.y - 4); y++) {
        for (let z = bounds.min.z; z <= bounds.max.z; z++) {
          for (let x = bounds.min.x; x <= bounds.max.x; x++) {
            const floorSpec = this.currentAt(x, y, z);
            if (!floorSpec || !getBlockPhysics(this.mcSnapshot, floorSpec).isValidSpawn) continue;
            const up1Idx = voxelIndex(x, y + 1, z, this.base.size);
            if (this.curPresence[up1Idx] !== VoxelPresence.AIR || light[up1Idx]! >= 1) continue;
            // Check safe overhead hanging position at y+3 (so y+1, y+2 are free 2-block headroom!)
            const hangY = y + 3;
            if (hangY + 1 >= this.base.size.y) continue;
            const ceilSpec = this.currentAt(x, hangY + 1, z);
            if (!ceilSpec || !getBlockPhysics(this.mcSnapshot, ceilSpec).isFaceSturdyDown) continue;
            if (!this.isAir(x, y + 2, z) || !this.isAir(x, hangY, z) || !this.isGreen(x, hangY, z)) continue;
            // Count nearby dark spawnable spots within radius 4 to maximize coverage per lantern
            let darkNeighbors = 0;
            for (let dz = -3; dz <= 3; dz++) {
              for (let dx = -3; dx <= 3; dx++) {
                const nx = x + dx, nz = z + dz;
                if (!this.inBounds(nx, y + 1, nz)) continue;
                const ni = voxelIndex(nx, y + 1, nz, this.base.size);
                if (this.curPresence[ni] === VoxelPresence.AIR && light[ni]! === 0) darkNeighbors++;
              }
            }
            if (darkNeighbors > bestScore) {
              bestScore = darkNeighbors;
              bestSpot = { x, y: hangY, z };
            }
          }
        }
      }
      if (!bestSpot) break;
      if (this.set(bestSpot.x, bestSpot.y, bestSpot.z, lanternId, { hanging: "true", waterlogged: "false" }, "air_only")) {
        placed++;
      } else {
        break;
      }
    }
    return placed;
  }

  getGroups(): readonly IntentPatchGroup[] {
    return this.groups.map((g) => ({ groupId: g.groupId, order: g.order, ops: [...g.ops] }));
  }

  compile(lockResult?: LockComputationResult): MaterializeResult {
    return materialize(this.snapshot, this.base, this.getGroups(), undefined, lockResult ?? computeTopologicalPermissionMask(this.base, this.mcSnapshot), this.mcSnapshot);
  }
}
