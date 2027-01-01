import {
  makeBlockState,
  PermissionCode,
  posKey,
  voxelIndex,
  VoxelPresence,
  type BlockStateSpec,
  type Bounds3,
  type CanonicalVoxelIR,
  type CompactPatchOp,
  type DimensionId,
  type ExemplarTransferTriple,
  type GroupedPatchArtifact,
  type HorizontalDir,
  type ProjectId,
  type SiteIdentityDigest,
  type Size3,
  type TransformD4,
  type Vec3,
  type VoxelPresenceValue,
} from "@renoblock/contracts";
import {
  getBlockPhysics,
  loadVersionSnapshotOrFallbackReadOnly,
  transformBlockStateD4,
  transformedSize,
  transformHorizontalDir,
  transformVoxelPos,
  type McVersionSnapshot,
} from "@renoblock/io";
import {
  canReskinLockedVoxel,
  computeSiteIdentityDigest,
  getHangingEntityFootprint,
  isProtectedFunctionalBlock,
  isProtectedSpecialBlock,
  isRedstoneComponent,
  type LockComputationResult,
} from "./locks.js";

export type ExemplarExceptionKind =
  | "locked_mechanism_or_entity"
  | "do_not_copy_zone"
  | "thin_shared_wall_breach"
  | "door_headroom_blocked"
  | "entity_surface_overlap"
  | "out_of_bounds"
  | "incompatible_host_geometry";

export type VoxelFunctionalRole =
  | "air"
  | "solid_opaque"
  | "transparent_full"
  | "thin_barrier_pane"
  | "door_or_gate"
  | "climbable_or_rail"
  | "functional_or_container"
  | "other";

export interface ExemplarTransferException {
  readonly kind: ExemplarExceptionKind;
  readonly sourceRelativePos: Vec3;
  readonly targetPos: Vec3;
  readonly plannedPresence: VoxelPresenceValue;
  readonly plannedStateStr: string | null;
  readonly targetCurrentPresence: VoxelPresenceValue | null;
  readonly targetCurrentStateStr: string | null;
  readonly reason: string;
  /** Plain-Chinese explanation of why this voxel was withheld (Wave 4). */
  readonly humanLabel: string;
  readonly sourceRole?: VoxelFunctionalRole;
  readonly targetRole?: VoxelFunctionalRole;
}

export interface ExemplarTransferWarning {
  readonly kind: "shared_wall_transparency_change";
  readonly sourceRelativePos: Vec3;
  readonly targetPos: Vec3;
  readonly plannedStateStr: string | null;
  readonly targetCurrentStateStr: string | null;
  readonly reason: string;
}

export interface ExemplarShellMatchSummary {
  readonly cleanShellOps: number;
  readonly conflictingShellOps: number;
  readonly totalShellOps: number;
  readonly shellCleanRatio: number;
  readonly note: string;
}

export interface InteriorPartitionFeature {
  readonly axis: "x" | "z";
  readonly coord: number;
  readonly borderSide: HorizontalDir;
  readonly yRange: readonly [number, number];
  readonly depthBlocks: number;
  readonly hasLockedVoxels: boolean;
}

export interface ExemplarInteriorPartitionDiff {
  readonly sourceScanned: boolean;
  readonly inSourceOnly: readonly InteriorPartitionFeature[];
  readonly inTargetOnly: readonly InteriorPartitionFeature[];
  readonly shared: readonly InteriorPartitionFeature[];
  readonly summary: string;
}

export interface ExemplarLockFeatureGroup {
  readonly reason: string;
  readonly level: string;
  readonly yBand: readonly [number, number];
  readonly count: number;
  readonly bounds: Bounds3;
  readonly humanLabel: string;
}

export type ExemplarRecommendedStrategy = "apply_patch" | "parametric_script";

export interface ExemplarReconcileBrief {
  readonly shellMatchSummary: ExemplarShellMatchSummary;
  readonly interiorPartitionDiff: ExemplarInteriorPartitionDiff;
  readonly lockGroupsByFeature: readonly ExemplarLockFeatureGroup[];
  readonly recommendedStrategy: ExemplarRecommendedStrategy;
  readonly strategyRationale: string;
}

export interface ExemplarTransferPlan {
  readonly exemplarId: string;
  readonly groupId: string;
  readonly targetAnchor: Vec3;
  readonly transformD4: TransformD4;
  readonly transferablePatch: GroupedPatchArtifact;
  readonly exceptions: readonly ExemplarTransferException[];
  readonly warnings: readonly ExemplarTransferWarning[];
  readonly exceptionCountsByKind: Readonly<Record<ExemplarExceptionKind, number>>;
  readonly totalSourceOps: number;
  readonly appliedOpCount: number;
  readonly skippedByExceptionCount: number;
  readonly hasCriticalExceptions: boolean;
  readonly requiresPlayerReview: boolean;
  readonly reconcileBrief: ExemplarReconcileBrief;
  readonly summary: string;
}

export interface ExtractExemplarTransferTripleParams {
  readonly exemplarId: string;
  readonly projectId: ProjectId;
  readonly beforeIr: CanonicalVoxelIR;
  readonly afterIr: CanonicalVoxelIR;
  readonly targetSelectionBounds: Bounds3;
  readonly doNotCopyBounds?: readonly Bounds3[];
  readonly keepNotes: readonly string[];
  readonly changeNotes: readonly string[];
  readonly avoidNotes: readonly string[];
  readonly groupId?: string;
  readonly description?: string;
  readonly sourceFileSha256?: string;
  readonly dimensionId?: DimensionId;
}

export interface PlanExemplarTransferParams {
  readonly targetIr: CanonicalVoxelIR;
  readonly targetLocks: LockComputationResult;
  readonly triple: ExemplarTransferTriple;
  readonly targetAnchor: Vec3;
  readonly transformD4?: TransformD4;
  readonly targetDoNotCopyBounds?: readonly Bounds3[];
  readonly groupId?: string;
  readonly snapshot?: McVersionSnapshot;
  readonly projectId?: ProjectId;
  readonly expectedRevision?: number;
  readonly baseSiteIdentity?: SiteIdentityDigest;
  readonly sourceFileSha256?: string;
  readonly dimensionId?: DimensionId;
  /** Optional source `beforeIr` for cross-schematic interior partition comparison in `reconcileBrief`. */
  readonly sourceBeforeIr?: CanonicalVoxelIR;
}

interface NormalizedVoxel {
  readonly presence: VoxelPresenceValue;
  readonly spec: BlockStateSpec | null;
}

const HORIZ4: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const CRITICAL_EXCEPTION_KINDS: ReadonlySet<ExemplarExceptionKind> = new Set<ExemplarExceptionKind>([
  "locked_mechanism_or_entity",
  "door_headroom_blocked",
  "thin_shared_wall_breach",
  "entity_surface_overlap",
  "incompatible_host_geometry",
]);

const EXTRA_FUNCTIONAL_BLOCKS: ReadonlySet<string> = new Set<string>([
  "minecraft:crafting_table",
  "minecraft:cartography_table",
  "minecraft:fletching_table",
  "minecraft:smithing_table",
  "minecraft:loom",
  "minecraft:stonecutter",
  "minecraft:grindstone",
  "minecraft:composter",
  "minecraft:cauldron",
  "minecraft:water_cauldron",
  "minecraft:lava_cauldron",
  "minecraft:powder_snow_cauldron",
  "minecraft:chiseled_bookshelf",
  "minecraft:decorated_pot",
  "minecraft:bell",
  "minecraft:campfire",
  "minecraft:soul_campfire",
  "minecraft:conduit",
  "minecraft:beehive",
  "minecraft:bee_nest",
  "minecraft:spawner",
  "minecraft:trial_spawner",
  "minecraft:vault",
]);

const CLIMBABLE_OR_RAIL_BLOCKS: ReadonlySet<string> = new Set<string>([
  "minecraft:ladder",
  "minecraft:vine",
  "minecraft:weeping_vines",
  "minecraft:weeping_vines_plant",
  "minecraft:twisting_vines",
  "minecraft:twisting_vines_plant",
  "minecraft:cave_vines",
  "minecraft:cave_vines_plant",
  "minecraft:scaffolding",
  "minecraft:rail",
  "minecraft:powered_rail",
  "minecraft:detector_rail",
  "minecraft:activator_rail",
]);

function isVanillaAirId(blockId: string): boolean {
  return (
    blockId === "minecraft:air" ||
    blockId === "minecraft:cave_air" ||
    blockId === "minecraft:void_air"
  );
}

function vec3Eq(a: Vec3, b: Vec3): boolean {
  return a.x === b.x && a.y === b.y && a.z === b.z;
}

function cloneBounds(b: Bounds3): Bounds3 {
  return {
    min: { x: b.min.x, y: b.min.y, z: b.min.z },
    max: { x: b.max.x, y: b.max.y, z: b.max.z },
  };
}

function isInsideBounds(x: number, y: number, z: number, b: Bounds3): boolean {
  return x >= b.min.x && x <= b.max.x && y >= b.min.y && y <= b.max.y && z >= b.min.z && z <= b.max.z;
}

function isInsideAnyBounds(x: number, y: number, z: number, list: readonly Bounds3[] | undefined): boolean {
  if (!list || list.length === 0) return false;
  for (const b of list) {
    if (isInsideBounds(x, y, z, b)) return true;
  }
  return false;
}

function inIrBounds(x: number, y: number, z: number, size: Size3): boolean {
  return x >= 0 && y >= 0 && z >= 0 && x < size.x && y < size.y && z < size.z;
}

function computeMinCorner(origin: Vec3, signedSize: Vec3): Vec3 {
  return {
    x: signedSize.x < 0 ? origin.x + signedSize.x + 1 : origin.x,
    y: signedSize.y < 0 ? origin.y + signedSize.y + 1 : origin.y,
    z: signedSize.z < 0 ? origin.z + signedSize.z + 1 : origin.z,
  };
}

function effectiveWorldOrigin(ir: CanonicalVoxelIR): Vec3 {
  const f = ir.originalFrame;
  const mc = computeMinCorner(f.originalPosition, f.originalSignedSize);
  return {
    x: mc.x + f.negativeShift.x,
    y: mc.y + f.negativeShift.y,
    z: mc.z + f.negativeShift.z,
  };
}

function readNormalizedVoxel(ir: CanonicalVoxelIR, x: number, y: number, z: number): NormalizedVoxel {
  const idx = voxelIndex(x, y, z, ir.size);
  const pres = ir.presence[idx]! as VoxelPresenceValue;
  if (pres === VoxelPresence.BLOCK) {
    const spec = ir.palette[ir.paletteIndices[idx]!];
    if (spec && !isVanillaAirId(spec.blockId)) {
      return { presence: VoxelPresence.BLOCK, spec };
    }
    return { presence: VoxelPresence.AIR, spec: null };
  }
  return { presence: pres, spec: null };
}

function isDoorOrGateBlock(blockId: string): boolean {
  return blockId.endsWith("_door") || blockId.endsWith("_fence_gate") || blockId.endsWith("_trapdoor");
}

function isClimbableOrRailBlock(blockId: string): boolean {
  return CLIMBABLE_OR_RAIL_BLOCKS.has(blockId);
}

function isFunctionalOrContainerBlock(blockId: string): boolean {
  return (
    isProtectedFunctionalBlock(blockId) ||
    isProtectedSpecialBlock(blockId) ||
    isRedstoneComponent(blockId) ||
    EXTRA_FUNCTIONAL_BLOCKS.has(blockId) ||
    blockId.endsWith("_hanging_sign") ||
    blockId.endsWith("_wall_hanging_sign")
  );
}

function isThinBarrierPaneBlock(blockId: string): boolean {
  return (
    blockId.endsWith("_pane") ||
    blockId === "minecraft:iron_bars" ||
    blockId.endsWith("_fence") ||
    blockId.endsWith("_wall")
  );
}

function isTransparentFullCubeBlock(blockId: string): boolean {
  return (
    blockId === "minecraft:glass" ||
    blockId === "minecraft:tinted_glass" ||
    blockId.endsWith("_stained_glass") ||
    blockId.endsWith("_grate") ||
    blockId === "minecraft:ice" ||
    blockId === "minecraft:frosted_ice"
  );
}

function isFullSolidOpaqueBlock(spec: BlockStateSpec | null, snapshot: McVersionSnapshot): boolean {
  if (!spec) return false;
  const id = spec.blockId;
  if (
    isVanillaAirId(id) ||
    isTransparentFullCubeBlock(id) ||
    isThinBarrierPaneBlock(id) ||
    isDoorOrGateBlock(id) ||
    isClimbableOrRailBlock(id) ||
    id.endsWith("_stairs") ||
    (id.endsWith("_slab") && spec.properties.type !== "double") ||
    id.endsWith("_leaves")
  ) {
    return false;
  }
  if (id.endsWith("_slab") && spec.properties.type === "double") {
    return true;
  }
  const phys = getBlockPhysics(snapshot, spec);
  return (
    !phys.isAir &&
    !phys.isFluid &&
    phys.occludes &&
    phys.lightBlock === 15 &&
    phys.isFaceSturdyUp &&
    phys.isFaceSturdyDown &&
    phys.isFaceSturdySide
  );
}

/**
 * Classifies a voxel into an explicit functional & collision role for safe exemplar transfer compatibility.
 */
export function classifyVoxelRole(
  presence: VoxelPresenceValue,
  spec: BlockStateSpec | null,
  snapshot: McVersionSnapshot,
  hasBlockEntityAtPos = false,
): VoxelFunctionalRole {
  if (presence === VoxelPresence.AIR) return "air";
  if (presence !== VoxelPresence.BLOCK || !spec || isVanillaAirId(spec.blockId)) {
    return presence === VoxelPresence.BLOCK ? "air" : "other";
  }
  const id = spec.blockId;
  if (isDoorOrGateBlock(id)) return "door_or_gate";
  if (isClimbableOrRailBlock(id)) return "climbable_or_rail";
  if (hasBlockEntityAtPos || isFunctionalOrContainerBlock(id)) return "functional_or_container";
  if (isThinBarrierPaneBlock(id)) return "thin_barrier_pane";
  if (isTransparentFullCubeBlock(id)) return "transparent_full";
  if (isFullSolidOpaqueBlock(spec, snapshot)) return "solid_opaque";
  return "other";
}

function isThinOrFullBarrierBlock(blockId: string): boolean {
  return isThinBarrierPaneBlock(blockId) || isTransparentFullCubeBlock(blockId);
}

function isDoorCellPassable(
  presence: VoxelPresenceValue,
  spec: BlockStateSpec | null,
  dyOffset: 0 | 1,
  snapshot: McVersionSnapshot,
): boolean {
  if (presence === VoxelPresence.UNSET || presence === VoxelPresence.SKIP) return false;
  if (presence !== VoxelPresence.BLOCK || !spec || isVanillaAirId(spec.blockId)) return true;
  const id = spec.blockId;
  if (isThinOrFullBarrierBlock(id) || id.endsWith("_stairs") || id.endsWith("_slab")) return false;
  if (id === "minecraft:iron_door") return spec.properties.open === "true";
  if (id.endsWith("_door") || id.endsWith("_fence_gate")) return true;
  if (id.endsWith("_trapdoor")) {
    if (spec.properties.open === "true") return true;
    return dyOffset === 0 && spec.properties.half !== "top";
  }
  if (
    id.endsWith("_carpet") ||
    id.endsWith("_pressure_plate") ||
    id.endsWith("_button") ||
    id.endsWith("_sign") ||
    id.endsWith("_banner") ||
    id.includes("torch") ||
    id === "minecraft:lever" ||
    id === "minecraft:tripwire" ||
    id === "minecraft:string"
  ) {
    return true;
  }
  const phys = getBlockPhysics(snapshot, spec);
  return (
    phys.isAir ||
    (!phys.occludes && !phys.isFaceSturdyUp && !phys.isFaceSturdyDown && !phys.isFaceSturdySide && !phys.isFluid)
  );
}

/**
 * Room-separation passability predicate for bounded local 3D walkable-connectivity checks:
 * walls, full glass, panes/bars/fences, doors/gates/trapdoors, slabs, stairs, fluids, and UNSET/SKIP block room passage.
 */
function isRoomWalkPassable(v: NormalizedVoxel, snapshot: McVersionSnapshot): boolean {
  if (v.presence === VoxelPresence.UNSET || v.presence === VoxelPresence.SKIP) return false;
  if (v.presence !== VoxelPresence.BLOCK || !v.spec || isVanillaAirId(v.spec.blockId)) return true;
  const id = v.spec.blockId;
  if (
    isThinOrFullBarrierBlock(id) ||
    isDoorOrGateBlock(id) ||
    id.endsWith("_stairs") ||
    id.endsWith("_slab")
  ) {
    return false;
  }
  if (
    isClimbableOrRailBlock(id) ||
    id.endsWith("_carpet") ||
    id.endsWith("_pressure_plate") ||
    id.endsWith("_button") ||
    id.endsWith("_sign") ||
    id.endsWith("_banner") ||
    id.includes("torch") ||
    id === "minecraft:lever" ||
    id === "minecraft:tripwire" ||
    id === "minecraft:string"
  ) {
    return true;
  }
  const phys = getBlockPhysics(snapshot, v.spec);
  return (
    phys.isAir ||
    (!phys.isFluid && !phys.occludes && !phys.isFaceSturdySide && !phys.isFaceSturdyUp && !phys.isFaceSturdyDown)
  );
}

function isWalkableFloorSupport(v: NormalizedVoxel, snapshot: McVersionSnapshot): boolean {
  if (v.presence !== VoxelPresence.BLOCK || !v.spec || isVanillaAirId(v.spec.blockId)) return false;
  const id = v.spec.blockId;
  if (isTransparentFullCubeBlock(id) || id.endsWith("_slab") || id.endsWith("_stairs")) return true;
  if (id.endsWith("_trapdoor") && v.spec.properties.open !== "true") return true;
  const phys = getBlockPhysics(snapshot, v.spec);
  return !phys.isAir && !phys.isFluid && (phys.isFaceSturdyUp || phys.occludes);
}

function isWalkableStepBodyCell(v: NormalizedVoxel, snapshot: McVersionSnapshot): boolean {
  if (isRoomWalkPassable(v, snapshot)) return true;
  if (v.presence === VoxelPresence.BLOCK && v.spec) {
    const id = v.spec.blockId;
    if (id.endsWith("_stairs") && v.spec.properties.half !== "top") return true;
    if (id.endsWith("_slab") && v.spec.properties.type === "bottom") return true;
  }
  return false;
}

function isNonCollidingOrAir(
  presence: VoxelPresenceValue,
  spec: BlockStateSpec | null,
  snapshot: McVersionSnapshot,
): boolean {
  if (presence === VoxelPresence.AIR) return true;
  if (presence !== VoxelPresence.BLOCK || !spec || isVanillaAirId(spec.blockId)) return true;
  return isRoomWalkPassable({ presence, spec }, snapshot);
}

function getBedPartnerPos(pos: Vec3, spec: BlockStateSpec): Vec3 | null {
  if (!spec.blockId.endsWith("_bed")) return null;
  const facing = spec.properties.facing as HorizontalDir | undefined;
  const part = spec.properties.part;
  if (!facing || (part !== "head" && part !== "foot")) return null;
  const dirVec: Readonly<Record<HorizontalDir, readonly [number, number]>> = {
    north: [0, -1],
    south: [0, 1],
    east: [1, 0],
    west: [-1, 0],
  };
  const [dx, dz] = dirVec[facing];
  // Foot faces toward head; head partner is opposite facing.
  const mult = part === "foot" ? 1 : -1;
  return { x: pos.x + dx * mult, y: pos.y, z: pos.z + dz * mult };
}

function getDoorPartnerPos(pos: Vec3, spec: BlockStateSpec): Vec3 | null {
  if (!spec.blockId.endsWith("_door")) return null;
  return spec.properties.half === "upper"
    ? { x: pos.x, y: pos.y - 1, z: pos.z }
    : { x: pos.x, y: pos.y + 1, z: pos.z };
}

function validateTargetLocks(
  targetIr: CanonicalVoxelIR,
  targetLocks: LockComputationResult,
): Set<number> {
  const vol = targetIr.size.x * targetIr.size.y * targetIr.size.z;
  if (targetLocks.permissionMask.length !== vol) {
    throw new RangeError(
      `targetLocks.permissionMask length (${targetLocks.permissionMask.length}) does not match targetIr volume (${vol})`,
    );
  }

  const statsSum =
    targetLocks.stats.red +
    targetLocks.stats.yellow +
    targetLocks.stats.orangeReskin +
    targetLocks.stats.customState +
    (targetLocks.stats.readonly ?? 0) +
    targetLocks.stats.green;
  if (statsSum !== vol) {
    throw new RangeError(
      `targetLocks.stats sum (${statsSum}) does not match targetIr volume (${vol})`,
    );
  }

  // Wave 2.5 creative_landmark smart grading may leave isolated empty command/structure/jigsaw blocks GREEN:
  const isCreativelyEditableSpecialBlockId = (id: string): boolean =>
    id === "minecraft:command_block" ||
    id === "minecraft:chain_command_block" ||
    id === "minecraft:repeating_command_block" ||
    id === "minecraft:structure_block" ||
    id === "minecraft:jigsaw";

  const beIndices = new Set<number>();
  for (const be of targetIr.sidecar.blockEntities) {
    if (inIrBounds(be.pos.x, be.pos.y, be.pos.z, targetIr.size)) {
      const bi = voxelIndex(be.pos.x, be.pos.y, be.pos.z, targetIr.size);
      beIndices.add(bi);
      if (targetLocks.permissionMask[bi] === PermissionCode.GREEN && !isCreativelyEditableSpecialBlockId(be.meta.id)) {
        throw new RangeError(
          `targetLocks identity mismatch: BlockEntity ${be.meta.id} at (${be.pos.x},${be.pos.y},${be.pos.z}) is GREEN in targetLocks`,
        );
      }
    }
  }

  for (const idx of targetLocks.observerWatchedIndices) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= vol) {
      throw new RangeError(`targetLocks.observerWatchedIndices contains out-of-range index ${idx} (vol=${vol})`);
    }
  }

  const blockReasonPrefixes = [
    "redstone:",
    "functional:",
    "protected_special_block:",
    "mod_block:",
    "sticky_block:",
    "fluid:",
  ] as const;

  for (const [idx, reason] of targetLocks.lockReasons.entries()) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= vol) {
      throw new RangeError(`targetLocks.lockReasons contains out-of-range index ${idx} (vol=${vol})`);
    }
    if (reason.startsWith("block_entity:")) {
      if (!beIndices.has(idx)) {
        throw new RangeError(
          `targetLocks identity mismatch: lockReason "${reason}" at index ${idx} has no matching BlockEntity in targetIr`,
        );
      }
      continue;
    }
    for (const prefix of blockReasonPrefixes) {
      if (reason.startsWith(prefix)) {
        const expectedBlockId = reason.slice(prefix.length);
        const pres = targetIr.presence[idx];
        const actualSpec = pres === VoxelPresence.BLOCK ? targetIr.palette[targetIr.paletteIndices[idx]!] : undefined;
        if (!actualSpec || actualSpec.blockId !== expectedBlockId) {
          throw new RangeError(
            `targetLocks identity mismatch: lockReason "${reason}" at index ${idx} does not match targetIr block "${actualSpec?.blockId ?? "AIR"}"`,
          );
        }
        break;
      }
    }
  }

  // Build O(palette.length) hard-protected lookup table & single tight scan verifying both mask stats and hard-block locks.
  // Note: isolated empty command/structure/jigsaw blocks may be explicitly allowed GREEN in creative_landmark mode
  // (Wave 2.5 smart grading), so only non-exempt special blocks + redstone + functional + mod blocks are enforced unconditionally here.
  const hardProtectedPalette = new Uint8Array(targetIr.palette.length);
  for (let p = 0; p < targetIr.palette.length; p++) {
    const id = targetIr.palette[p]!.blockId;
    if (
      !isVanillaAirId(id) &&
      (!id.startsWith("minecraft:") ||
        isRedstoneComponent(id) ||
        isProtectedFunctionalBlock(id) ||
        (isProtectedSpecialBlock(id) && !isCreativelyEditableSpecialBlockId(id)))
    ) {
      hardProtectedPalette[p] = 1;
    }
  }

  let red = 0,
    yellow = 0,
    orangeReskin = 0,
    customState = 0,
    readonlyCount = 0,
    green = 0;
  for (let i = 0; i < vol; i++) {
    const perm = targetLocks.permissionMask[i]!;
    if (perm === PermissionCode.RED) red++;
    else if (perm === PermissionCode.YELLOW) yellow++;
    else if (perm === PermissionCode.ORANGE_RESKIN) orangeReskin++;
    else if (perm === PermissionCode.CUSTOM_STATE) customState++;
    else if (perm === PermissionCode.READONLY) readonlyCount++;
    else green++;

    if (
      perm === PermissionCode.GREEN &&
      targetIr.presence[i] === VoxelPresence.BLOCK &&
      hardProtectedPalette[targetIr.paletteIndices[i]!] === 1
    ) {
      const id = targetIr.palette[targetIr.paletteIndices[i]!]!.blockId;
      throw new RangeError(
        `targetLocks identity mismatch: protected block "${id}" at index ${i} is unlocked (GREEN) in targetLocks`,
      );
    }
  }

  if (
    red !== targetLocks.stats.red ||
    yellow !== targetLocks.stats.yellow ||
    orangeReskin !== targetLocks.stats.orangeReskin ||
    customState !== targetLocks.stats.customState ||
    readonlyCount !== (targetLocks.stats.readonly ?? 0) ||
    green !== targetLocks.stats.green
  ) {
    throw new RangeError("targetLocks.stats does not match targetLocks.permissionMask counts");
  }

  return beIndices;
}

/**
 * Extracts a Before / After / Do-Not-Copy `ExemplarTransferTriple` anchored to `targetSelectionBounds.min`.
 * Excludes every voxel falling inside `doNotCopyBounds` and binds cryptographic `SiteIdentityDigest` hashes.
 */
export function extractExemplarTransferTriple(
  params: ExtractExemplarTransferTripleParams,
): ExemplarTransferTriple {
  const { beforeIr, afterIr, targetSelectionBounds } = params;

  if (!vec3Eq(beforeIr.size, afterIr.size)) {
    throw new RangeError(
      `Exemplar beforeIr (${beforeIr.size.x}x${beforeIr.size.y}x${beforeIr.size.z}) and afterIr (${afterIr.size.x}x${afterIr.size.y}x${afterIr.size.z}) sizes must match`,
    );
  }
  if (
    !vec3Eq(beforeIr.originalFrame.originalPosition, afterIr.originalFrame.originalPosition) ||
    !vec3Eq(effectiveWorldOrigin(beforeIr), effectiveWorldOrigin(afterIr))
  ) {
    throw new RangeError("Exemplar beforeIr and afterIr must share identical coordinate frame origins");
  }
  if (beforeIr.dataVersion !== afterIr.dataVersion) {
    throw new RangeError(
      `Exemplar beforeIr (DV ${beforeIr.dataVersion}) and afterIr (DV ${afterIr.dataVersion}) must share identical DataVersion`,
    );
  }

  const { min, max } = targetSelectionBounds;
  if (min.x > max.x || min.y > max.y || min.z > max.z) {
    throw new RangeError("targetSelectionBounds min must be <= max on all axes");
  }
  if (!inIrBounds(min.x, min.y, min.z, beforeIr.size) || !inIrBounds(max.x, max.y, max.z, beforeIr.size)) {
    throw new RangeError("targetSelectionBounds must fall within beforeIr/afterIr bounds");
  }

  const srcSha = params.sourceFileSha256 ?? `exemplar:${params.exemplarId}`;
  const beforeIdentity = computeSiteIdentityDigest(beforeIr, srcSha, params.dimensionId);
  const afterIdentity = computeSiteIdentityDigest(afterIr, srcSha, params.dimensionId);

  const palette: BlockStateSpec[] = [makeBlockState("minecraft:air")];
  const paletteMap = new Map<string, number>([["minecraft:air", 0]]);
  const intern = (spec: BlockStateSpec): number => {
    let idx = paletteMap.get(spec.stateStr);
    if (idx === undefined) {
      idx = palette.length;
      palette.push(spec);
      paletteMap.set(spec.stateStr, idx);
    }
    return idx;
  };

  const ops: CompactPatchOp[] = [];
  for (let y = min.y; y <= max.y; y++) {
    for (let z = min.z; z <= max.z; z++) {
      for (let x = min.x; x <= max.x; x++) {
        if (isInsideAnyBounds(x, y, z, params.doNotCopyBounds)) continue;
        const beforeVal = readNormalizedVoxel(beforeIr, x, y, z);
        const afterVal = readNormalizedVoxel(afterIr, x, y, z);
        const samePresence = beforeVal.presence === afterVal.presence;
        const sameState = (beforeVal.spec?.stateStr ?? null) === (afterVal.spec?.stateStr ?? null);
        if (samePresence && sameState) continue;

        const op: CompactPatchOp = {
          pos: { x: x - min.x, y: y - min.y, z: z - min.z },
          expectedOldPresence: beforeVal.presence,
          ...(beforeVal.spec ? { expectedOldStateIdx: intern(beforeVal.spec) } : {}),
          newPresence: afterVal.presence,
          ...(afterVal.spec ? { newStateIdx: intern(afterVal.spec) } : {}),
        };
        ops.push(op);
      }
    }
  }

  const spanSize: Size3 = {
    x: max.x - min.x + 1,
    y: max.y - min.y + 1,
    z: max.z - min.z + 1,
  };

  const extractedGroupDiff: GroupedPatchArtifact = {
    schemaVersion: 1,
    artifactId: `exemplar_diff_${params.exemplarId}_${beforeIdentity.compositeDigest.slice(0, 8)}_${afterIdentity.compositeDigest.slice(0, 8)}`,
    projectId: params.projectId,
    expectedRevision: 0,
    producer: "external_patch",
    baseSiteIdentity: beforeIdentity,
    coordinateFrame: {
      origin: {
        x: beforeIr.originalFrame.originalPosition.x + min.x,
        y: beforeIr.originalFrame.originalPosition.y + min.y,
        z: beforeIr.originalFrame.originalPosition.z + min.z,
      },
      signedSize: spanSize,
      negativeShift: { x: 0, y: 0, z: 0 },
    },
    palette,
    groups: [
      {
        groupId: params.groupId ?? `exemplar/${params.exemplarId}`,
        order: 0,
        description: params.description ?? `Exemplar diff extracted from ${params.exemplarId}`,
        intentKind: "structural_remaster",
        ops,
      },
    ],
  };

  return {
    exemplarId: params.exemplarId,
    beforeSiteDigest: beforeIdentity.compositeDigest,
    afterSiteDigest: afterIdentity.compositeDigest,
    targetSelectionBounds: cloneBounds(targetSelectionBounds),
    ...(params.doNotCopyBounds ? { doNotCopyBounds: params.doNotCopyBounds.map(cloneBounds) } : {}),
    keepNotes: [...params.keepNotes],
    changeNotes: [...params.changeNotes],
    avoidNotes: [...params.avoidNotes],
    extractedGroupDiff,
  };
}

function buildExceptionHumanLabel(kind: ExemplarExceptionKind, reason: string): string {
  switch (kind) {
    case "locked_mechanism_or_entity":
      if (reason.startsWith("orange_reskin_denied:")) {
        return "受保护邻接方块仅允许同态换材，不能拆空或改变形状";
      }
      if (
        reason.includes("redstone") ||
        reason.includes("observer") ||
        reason.includes("piston") ||
        reason.includes("qc_")
      ) {
        return "红石机关或邻近传导格受保护，禁止直接覆盖";
      }
      if (reason.includes("block_entity") || reason.includes("functional:") || reason.includes("chest")) {
        return "箱子或功能方块受保护，禁止直接覆盖";
      }
      if (reason.includes("fluid")) {
        return "水体或流体挡墙受保护，禁止直接破坏";
      }
      return "受保护的机关、容器或实体格，已自动跳过";
    case "do_not_copy_zone":
      return "位于禁复制保护区内，已保留原样";
    case "thin_shared_wall_breach":
      if (reason.includes("merges_distinct_interior_room")) {
        return "拆除此墙会打通两间原本独立的室内房间";
      }
      if (reason.includes("protects_locked_neighbor")) {
        return "此隔墙紧贴受保护设施，不能直接打穿";
      }
      return "拆除此薄墙会破坏房间封闭性或漏空到室外";
    case "door_headroom_blocked":
      if (reason.startsWith("refused_overwriting_")) {
        return "目标格是现有门或活板门，不能被普通墙体覆盖";
      }
      if (reason.startsWith("coupled_")) {
        return "双格门另一半受阻，整扇门已成对保留";
      }
      return "放置此方块会挡住现有门的通行净空";
    case "entity_surface_overlap":
      return "目标格有画、展示框或盔甲架等实体，不能放置方块";
    case "out_of_bounds":
      return "变换后的坐标超出目标建筑边界";
    case "incompatible_host_geometry":
      if (reason === "expected_host_block_but_target_is_air") {
        return "源处有实心墙体但目标处是空气，基础结构不匹配";
      }
      if (reason.startsWith("expected_host_air_but_target_is_")) {
        return "源处是空气但目标处已有方块，基础结构不匹配";
      }
      if (reason.includes("climbable_or_rail")) {
        return "目标格是梯子或铁轨，不能被普通方块覆盖";
      }
      if (reason.includes("functional_or_container")) {
        return "目标格是工作台或功能设施，不能被普通方块覆盖";
      }
      if (reason.startsWith("coupled_")) {
        return "成对结构的另一半受阻，已整组跳过避免残缺";
      }
      return "目标位置的基础结构与示范不一致，已跳过";
  }
}

function buildLockGroupHumanLabel(level: string, reason: string): string {
  if (reason.includes("qc_") || reason.includes("piston") || reason.includes("redstone") || reason.includes("observer")) {
    return level === "ORANGE_RESKIN"
      ? "紧贴机关的实心外墙，仅可同态换材不可拆空"
      : "红石机关或信号敏感区，禁止直接改形";
  }
  if (reason.includes("pane") || reason.includes("glass")) {
    return "与受保护区域相连的玻璃或薄片隔断";
  }
  if (reason.includes("block_entity") || reason.includes("functional")) {
    return "容器或功能设施受保护，禁止覆盖";
  }
  if (reason.includes("fluid")) {
    return "挡水/流体边界受保护，防止漏水";
  }
  if (reason.includes("entity") || reason.includes("painting")) {
    return "实体占据或挂画背墙受保护";
  }
  if (level === "ORANGE_RESKIN") return "允许同态换材的邻接保护格";
  if (level === "YELLOW") return "需保持形状或连接关系的黄锁保护格";
  return "红锁保护格，禁止修改";
}

function levelNameFromCode(code: number): string {
  if (code === PermissionCode.RED) return "RED";
  if (code === PermissionCode.YELLOW) return "YELLOW";
  if (code === PermissionCode.ORANGE_RESKIN) return "ORANGE_RESKIN";
  if (code === PermissionCode.READONLY) return "READONLY";
  if (code === PermissionCode.CUSTOM_STATE) return "CUSTOM_STATE";
  return "GREEN";
}

const HORIZ_DIR_VEC: Readonly<Record<HorizontalDir, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

/**
 * Scans all 4 horizontal borders immediately outside `box` for orthogonal solid interior partitions
 * (depth >= 2, height >= 2, flanked by interior air/passable space) so asymmetric interior diffs
 * (like extra/missing cabin dividers) surface immediately on turn 1.
 */
function scanBorderingInteriorPartitions(
  ir: CanonicalVoxelIR,
  box: Bounds3,
  snapshot: McVersionSnapshot,
  locks?: LockComputationResult,
): InteriorPartitionFeature[] {
  const MAX_DEPTH = 4;
  const results: InteriorPartitionFeature[] = [];
  const isSolid = (x: number, y: number, z: number): boolean => {
    if (!inIrBounds(x, y, z, ir.size)) return false;
    const v = readNormalizedVoxel(ir, x, y, z);
    return v.presence === VoxelPresence.BLOCK && isFullSolidOpaqueBlock(v.spec, snapshot);
  };
  const isPassable = (x: number, y: number, z: number): boolean => {
    if (!inIrBounds(x, y, z, ir.size)) return false;
    const v = readNormalizedVoxel(ir, x, y, z);
    return isRoomWalkPassable(v, snapshot);
  };
  const isLocked = (x: number, y: number, z: number): boolean => {
    if (!locks || !inIrBounds(x, y, z, ir.size)) return false;
    return locks.permissionMask[voxelIndex(x, y, z, ir.size)]! !== PermissionCode.GREEN;
  };

  const scanSide = (borderSide: HorizontalDir) => {
    const [dx, dz] = HORIZ_DIR_VEC[borderSide];
    const isXBorder = dx !== 0; // east/west border -> partitions are Z-planes extending along X
    const partitionAxis: "x" | "z" = isXBorder ? "z" : "x";
    const startPlane = isXBorder
      ? dx > 0
        ? box.max.x
        : box.min.x
      : dz > 0
        ? box.max.z
        : box.min.z;
    const alongMin = isXBorder ? box.min.z : box.min.x;
    const alongMax = isXBorder ? box.max.z : box.max.x;

    for (let coord = alongMin; coord <= alongMax; coord++) {
      let minY = 1e9;
      let maxY = -1e9;
      let validRows = 0;
      let maxDepthSeen = 0;
      let hasLockedVoxels = false;

      for (let y = box.min.y; y <= box.max.y; y++) {
        // Count consecutive solid blocks extending outward from box border (starting at depth=1 immediately bordering the box)
        let depth = 0;
        let hasInteriorAirFlank = false;
        let rowLocked = false;
        for (let d = 1; d <= MAX_DEPTH; d++) {
          const px = isXBorder ? startPlane + dx * d : coord;
          const pz = isXBorder ? coord : startPlane + dz * d;
          if (!isSolid(px, y, pz)) break;
          depth++;
          if (isLocked(px, y, pz)) rowLocked = true;
          // Check passable air flanking the partition along the orthogonal axis so solid rock masses aren't misread as walls
          const flank1X = isXBorder ? px : coord - 1;
          const flank1Z = isXBorder ? coord - 1 : pz;
          const flank2X = isXBorder ? px : coord + 1;
          const flank2Z = isXBorder ? coord + 1 : pz;
          if (isPassable(flank1X, y, flank1Z) || isPassable(flank2X, y, flank2Z)) {
            hasInteriorAirFlank = true;
          }
        }
        // Also check d=0 on the box face for lock metadata
        if (depth >= 2 && hasInteriorAirFlank) {
          const faceX = isXBorder ? startPlane : coord;
          const faceZ = isXBorder ? coord : startPlane;
          if (isLocked(faceX, y, faceZ)) rowLocked = true;
          validRows++;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
          if (depth > maxDepthSeen) maxDepthSeen = depth;
          if (rowLocked) hasLockedVoxels = true;
        }
      }

      if (validRows >= 2) {
        results.push({
          axis: partitionAxis,
          coord,
          borderSide,
          yRange: [minY, maxY],
          depthBlocks: maxDepthSeen,
          hasLockedVoxels,
        });
      }
    }
  };

  scanSide("east");
  scanSide("west");
  scanSide("north");
  scanSide("south");
  return results;
}

interface CandidateEvalOp {
  readonly op: CompactPatchOp;
  readonly sourceRelPos: Vec3;
  readonly targetPos: Vec3;
  readonly targetKey: string;
  readonly targetVal: NormalizedVoxel;
  readonly targetStateStr: string | null;
  readonly effectiveNewPresence: VoxelPresenceValue;
  readonly transformedNewSpec: BlockStateSpec | null;
  readonly plannedStateStr: string | null;
  readonly sourceOldRole: VoxelFunctionalRole;
  readonly targetRole: VoxelFunctionalRole;
  readonly newRole: VoxelFunctionalRole;
  readonly breachMode: "none" | "open_air_hole" | "recess_solid_wall" | "transparency_only";
}

/**
 * Plans a D4-transformed transfer of an `ExemplarTransferTriple` onto `targetIr` at `targetAnchor`.
 * Automatically withholds unsafe or incompatible ops into `exceptions` in strict priority order
 * instead of blindly overwriting locks, entities, doors/climbables/functional blocks, door headroom,
 * multi-layer/thin shared partitions, or mismatched host geometry.
 */
export function planExemplarTransfer(params: PlanExemplarTransferParams): ExemplarTransferPlan {
  const { targetIr, targetLocks, triple, targetAnchor } = params;
  const snapshot = params.snapshot ?? loadVersionSnapshotOrFallbackReadOnly(targetIr.dataVersion);
  const d4: TransformD4 = params.transformD4 ?? { rotY: 0, mirrorX: false };
  const outGroupId = params.groupId ?? `exemplar_transfer/${triple.exemplarId}`;

  if (targetIr.dataVersion !== triple.extractedGroupDiff.baseSiteIdentity.dataVersion) {
    throw new RangeError(
      `Exemplar DataVersion (${triple.extractedGroupDiff.baseSiteIdentity.dataVersion}) does not match targetIr DataVersion (${targetIr.dataVersion})`,
    );
  }
  if (
    params.expectedRevision !== undefined &&
    (!Number.isInteger(params.expectedRevision) || params.expectedRevision < 0)
  ) {
    throw new RangeError(`expectedRevision must be a non-negative integer, got ${params.expectedRevision}`);
  }

  const beIndices = validateTargetLocks(targetIr, targetLocks);

  let targetSiteIdentity: SiteIdentityDigest;
  if (params.baseSiteIdentity) {
    const computedForProvided = computeSiteIdentityDigest(
      targetIr,
      params.baseSiteIdentity.sourceFileSha256,
      params.baseSiteIdentity.dimensionId ?? params.dimensionId,
    );
    if (
      params.baseSiteIdentity.dataVersion !== targetIr.dataVersion ||
      computedForProvided.compositeDigest !== params.baseSiteIdentity.compositeDigest
    ) {
      throw new RangeError(
        `Provided baseSiteIdentity (${params.baseSiteIdentity.compositeDigest.slice(0, 12)}) does not match targetIr (${computedForProvided.compositeDigest.slice(0, 12)})`,
      );
    }
    targetSiteIdentity = params.baseSiteIdentity;
  } else {
    targetSiteIdentity = computeSiteIdentityDigest(
      targetIr,
      params.sourceFileSha256 ?? `transfer:${triple.exemplarId}`,
      params.dimensionId,
    );
  }

  const span: Size3 = {
    x: triple.targetSelectionBounds.max.x - triple.targetSelectionBounds.min.x + 1,
    y: triple.targetSelectionBounds.max.y - triple.targetSelectionBounds.min.y + 1,
    z: triple.targetSelectionBounds.max.z - triple.targetSelectionBounds.min.z + 1,
  };

  // Deduplicate source ops by relative position in deterministic group order (last write wins).
  const sortedSourceGroups = [...triple.extractedGroupDiff.groups].sort(
    (a, b) => a.order - b.order || a.groupId.localeCompare(b.groupId),
  );
  const sourceOpByRelKey = new Map<string, CompactPatchOp>();
  for (const g of sortedSourceGroups) {
    for (const op of g.ops) {
      if (op.newPresence === VoxelPresence.SKIP || op.newPresence === VoxelPresence.UNSET) continue;
      sourceOpByRelKey.set(posKey(op.pos.x, op.pos.y, op.pos.z), op);
    }
  }
  const sourceOps = [...sourceOpByRelKey.values()].sort(
    (a, b) => a.pos.y - b.pos.y || a.pos.z - b.pos.z || a.pos.x - b.pos.x,
  );

  // Pre-index all entity-occupied voxels in targetIr (hanging footprints + non-hanging positions).
  const entityOccupiedByKey = new Map<string, string>();
  for (const ent of targetIr.sidecar.entities) {
    const id = ent.meta.id;
    if (id === "minecraft:painting" || id === "minecraft:item_frame" || id === "minecraft:glow_item_frame") {
      for (const fp of getHangingEntityFootprint(ent)) {
        entityOccupiedByKey.set(posKey(fp.x, fp.y, fp.z), id);
      }
    } else {
      const ap = ent.meta.anchor.pos;
      entityOccupiedByKey.set(posKey(ap.x, ap.y, ap.z), id);
      const px = Math.floor(ent.meta.pos.x);
      const py = Math.floor(ent.meta.pos.y);
      const pz = Math.floor(ent.meta.pos.z);
      entityOccupiedByKey.set(posKey(px, py, pz), id);
      const isTwoTall =
        ent.meta.boundingSize !== undefined
          ? ent.meta.boundingSize.y > 1
          : id === "minecraft:armor_stand" || !id.endsWith("minecart");
      if (isTwoTall) {
        entityOccupiedByKey.set(posKey(ap.x, ap.y + 1, ap.z), id);
      }
    }
  }

  const checkDoorHeadroomBlocked = (
    tx: number,
    ty: number,
    tz: number,
    newSpec: BlockStateSpec,
  ): string | null => {
    const targetVal = readNormalizedVoxel(targetIr, tx, ty, tz);

    for (const [dx, dz] of HORIZ4) {
      const nx = tx + dx;
      const nz = tz + dz;
      if (!inIrBounds(nx, ty, nz, targetIr.size)) continue;

      let doorSpec: BlockStateSpec | null = null;
      let doorY = ty;
      let dyOffset: 0 | 1 = 0;

      const sameY = readNormalizedVoxel(targetIr, nx, ty, nz);
      if (sameY.presence === VoxelPresence.BLOCK && sameY.spec?.blockId.endsWith("_door")) {
        doorSpec = sameY.spec;
        doorY = ty;
        dyOffset = sameY.spec.properties.half === "upper" ? 1 : 0;
      } else if (ty > 0) {
        const belowY = readNormalizedVoxel(targetIr, nx, ty - 1, nz);
        if (
          belowY.presence === VoxelPresence.BLOCK &&
          belowY.spec?.blockId.endsWith("_door") &&
          belowY.spec.properties.half !== "upper"
        ) {
          doorSpec = belowY.spec;
          doorY = ty - 1;
          dyOffset = 1;
        }
      }

      if (!doorSpec) continue;

      if (isDoorCellPassable(VoxelPresence.BLOCK, newSpec, dyOffset, snapshot)) continue;
      if (!isDoorCellPassable(targetVal.presence, targetVal.spec, dyOffset, snapshot)) continue;

      const fromDoorDx = -dx;
      const fromDoorDz = -dz;
      const facing = doorSpec.properties.facing as HorizontalDir | undefined;
      const isAlongFacingAxis =
        facing === "north" || facing === "south"
          ? fromDoorDx === 0 && Math.abs(fromDoorDz) === 1
          : facing === "east" || facing === "west"
            ? Math.abs(fromDoorDx) === 1 && fromDoorDz === 0
            : true;

      if (!isAlongFacingAxis && facing) {
        const primaryDirs: readonly (readonly [number, number])[] =
          facing === "north" || facing === "south" ? [[0, -1], [0, 1]] : [[1, 0], [-1, 0]];
        const baseDoorY = doorSpec.properties.half === "upper" ? doorY - 1 : doorY;
        const primaryClear = primaryDirs.some(([px, pz]) => {
          const cx = nx + px;
          const cz = nz + pz;
          if (!inIrBounds(cx, baseDoorY, cz, targetIr.size)) return false;
          const v0 = readNormalizedVoxel(targetIr, cx, baseDoorY, cz);
          if (!isDoorCellPassable(v0.presence, v0.spec, 0, snapshot)) return false;
          if (baseDoorY + 1 < targetIr.size.y) {
            const v1 = readNormalizedVoxel(targetIr, cx, baseDoorY + 1, cz);
            if (!isDoorCellPassable(v1.presence, v1.spec, 1, snapshot)) return false;
          }
          return true;
        });
        if (primaryClear && doorSpec.properties.open !== "true") {
          continue;
        }
      }

      return `obstructs_${dyOffset === 1 ? "upper_headroom" : "lower_passage"}_of_${doorSpec.blockId}_at_(${nx},${doorY},${nz})`;
    }

    return null;
  };

  const exceptions: ExemplarTransferException[] = [];
  const warnings: ExemplarTransferWarning[] = [];
  const counts: Record<ExemplarExceptionKind, number> = {
    locked_mechanism_or_entity: 0,
    do_not_copy_zone: 0,
    thin_shared_wall_breach: 0,
    door_headroom_blocked: 0,
    entity_surface_overlap: 0,
    out_of_bounds: 0,
    incompatible_host_geometry: 0,
  };

  const blockedKeys = new Set<string>();
  const blockedDoorTargetKeys = new Set<string>();
  const blockedPlannedDoorKeys = new Set<string>();
  const blockedBedKeys = new Set<string>();
  const blockedCarveOpenKeys = new Set<string>();
  const allCarveOpenTargetKeys = new Set<string>();

  const recordException = (
    kind: ExemplarExceptionKind,
    sourceRelativePos: Vec3,
    targetPos: Vec3,
    plannedPresence: VoxelPresenceValue,
    plannedStateStr: string | null,
    targetCurrentPresence: VoxelPresenceValue | null,
    targetCurrentStateStr: string | null,
    reason: string,
    sourceRole?: VoxelFunctionalRole,
    targetRole?: VoxelFunctionalRole,
  ) => {
    counts[kind]++;
    blockedKeys.add(posKey(targetPos.x, targetPos.y, targetPos.z));
    exceptions.push({
      kind,
      sourceRelativePos,
      targetPos,
      plannedPresence,
      plannedStateStr,
      targetCurrentPresence,
      targetCurrentStateStr,
      reason,
      humanLabel: buildExceptionHumanLabel(kind, reason),
      ...(sourceRole !== undefined ? { sourceRole } : {}),
      ...(targetRole !== undefined ? { targetRole } : {}),
    });
  };

  // Phase 1: Per-op Priority 1..5 & structural/role compatibility screening (collecting candidates for whole-group Phase 2 connectivity check)
  const phase1Candidates: CandidateEvalOp[] = [];
  let opMinX = Infinity,
    opMinY = Infinity,
    opMinZ = Infinity;
  let opMaxX = -Infinity,
    opMaxY = -Infinity,
    opMaxZ = -Infinity;

  for (const op of sourceOps) {
    const localTransformed = transformVoxelPos(op.pos, span, d4);
    const tx = targetAnchor.x + localTransformed.x;
    const ty = targetAnchor.y + localTransformed.y;
    const tz = targetAnchor.z + localTransformed.z;
    const targetPos: Vec3 = { x: tx, y: ty, z: tz };
    const targetKey = posKey(tx, ty, tz);
    const sourceRelPos: Vec3 = { x: op.pos.x, y: op.pos.y, z: op.pos.z };

    // Decode source expectedOld spec & role
    let sourceOldPresence: VoxelPresenceValue = op.expectedOldPresence ?? VoxelPresence.UNSET;
    let sourceOldSpec: BlockStateSpec | null = null;
    if (sourceOldPresence === VoxelPresence.BLOCK && op.expectedOldStateIdx !== undefined) {
      const rawOld = triple.extractedGroupDiff.palette[op.expectedOldStateIdx];
      if (rawOld && !isVanillaAirId(rawOld.blockId)) {
        sourceOldSpec = rawOld;
      } else if (rawOld && isVanillaAirId(rawOld.blockId)) {
        sourceOldPresence = VoxelPresence.AIR;
      }
    }
    const sourceOldRole =
      sourceOldPresence === VoxelPresence.UNSET
        ? "other"
        : classifyVoxelRole(sourceOldPresence, sourceOldSpec, snapshot);

    // Strictly validate planned newStateIdx (NEVER silently fall back to AIR on missing/invalid newStateIdx!)
    let transformedNewSpec: BlockStateSpec | null = null;
    let effectiveNewPresence: VoxelPresenceValue = op.newPresence;
    let invalidNewState = false;
    if (op.newPresence === VoxelPresence.BLOCK) {
      if (
        op.newStateIdx === undefined ||
        !Number.isInteger(op.newStateIdx) ||
        op.newStateIdx < 0 ||
        op.newStateIdx >= triple.extractedGroupDiff.palette.length
      ) {
        invalidNewState = true;
      } else {
        const rawSpec = triple.extractedGroupDiff.palette[op.newStateIdx];
        if (!rawSpec) {
          invalidNewState = true;
        } else if (isVanillaAirId(rawSpec.blockId)) {
          effectiveNewPresence = VoxelPresence.AIR;
        } else {
          transformedNewSpec = transformBlockStateD4(rawSpec, d4);
        }
      }
    }

    const plannedStateStr = transformedNewSpec ? transformedNewSpec.stateStr : null;
    const isCarvingOpen =
      !invalidNewState &&
      sourceOldRole === "solid_opaque" &&
      isNonCollidingOrAir(effectiveNewPresence, transformedNewSpec, snapshot);
    if (isCarvingOpen) {
      allCarveOpenTargetKeys.add(targetKey);
    }

    const markCoupledBlock = (targetSpec: BlockStateSpec | null, newSpec: BlockStateSpec | null) => {
      if (isCarvingOpen) {
        blockedCarveOpenKeys.add(targetKey);
      }
      if (targetSpec?.blockId.endsWith("_door")) {
        blockedDoorTargetKeys.add(targetKey);
        const partner = getDoorPartnerPos(targetPos, targetSpec);
        if (partner) blockedDoorTargetKeys.add(posKey(partner.x, partner.y, partner.z));
      }
      if (newSpec?.blockId.endsWith("_door")) {
        blockedPlannedDoorKeys.add(targetKey);
        const partner = getDoorPartnerPos(targetPos, newSpec);
        if (partner) blockedPlannedDoorKeys.add(posKey(partner.x, partner.y, partner.z));
      }
      if (targetSpec?.blockId.endsWith("_bed")) {
        blockedBedKeys.add(targetKey);
        const partner = getBedPartnerPos(targetPos, targetSpec);
        if (partner) blockedBedKeys.add(posKey(partner.x, partner.y, partner.z));
      }
      if (newSpec?.blockId.endsWith("_bed")) {
        blockedBedKeys.add(targetKey);
        const partner = getBedPartnerPos(targetPos, newSpec);
        if (partner) blockedBedKeys.add(posKey(partner.x, partner.y, partner.z));
      }
    };

    // Priority 1: out_of_bounds
    if (!inIrBounds(tx, ty, tz, targetIr.size)) {
      markCoupledBlock(null, transformedNewSpec);
      recordException(
        "out_of_bounds",
        sourceRelPos,
        targetPos,
        effectiveNewPresence,
        plannedStateStr,
        null,
        null,
        `target_(${tx},${ty},${tz})_outside_bounds_(${targetIr.size.x}x${targetIr.size.y}x${targetIr.size.z})`,
        sourceOldRole,
      );
      continue;
    }

    const targetVal = readNormalizedVoxel(targetIr, tx, ty, tz);
    const targetStateStr = targetVal.spec ? targetVal.spec.stateStr : null;
    const tIdx = voxelIndex(tx, ty, tz, targetIr.size);
    const targetRole = classifyVoxelRole(targetVal.presence, targetVal.spec, snapshot, beIndices.has(tIdx));

    // Priority 2: do_not_copy_zone
    if (isInsideAnyBounds(tx, ty, tz, params.targetDoNotCopyBounds)) {
      markCoupledBlock(targetVal.spec, transformedNewSpec);
      recordException(
        "do_not_copy_zone",
        sourceRelPos,
        targetPos,
        effectiveNewPresence,
        plannedStateStr,
        targetVal.presence,
        targetStateStr,
        "target_inside_do_not_copy_bounds",
        sourceOldRole,
        targetRole,
      );
      continue;
    }

    // Malformed op with BLOCK presence missing valid newStateIdx -> incompatible_host_geometry (never fall back to AIR!)
    if (invalidNewState) {
      markCoupledBlock(targetVal.spec, null);
      recordException(
        "incompatible_host_geometry",
        sourceRelPos,
        targetPos,
        op.newPresence,
        null,
        targetVal.presence,
        targetStateStr,
        `missing_or_invalid_newStateIdx_${String(op.newStateIdx)}`,
        sourceOldRole,
        targetRole,
      );
      continue;
    }

    const perm = targetLocks.permissionMask[tIdx]!;
    const lockReason = targetLocks.lockReasons.get(tIdx);

    // Unknown / skipped target voxels are NEVER safe to write!
    if (targetVal.presence === VoxelPresence.UNSET || targetVal.presence === VoxelPresence.SKIP) {
      const kind: ExemplarExceptionKind =
        perm !== PermissionCode.GREEN ? "locked_mechanism_or_entity" : "incompatible_host_geometry";
      markCoupledBlock(targetVal.spec, transformedNewSpec);
      recordException(
        kind,
        sourceRelPos,
        targetPos,
        effectiveNewPresence,
        plannedStateStr,
        targetVal.presence,
        targetStateStr,
        targetVal.presence === VoxelPresence.UNSET ? "target_voxel_is_unset_unknown" : "target_voxel_is_skip",
        sourceOldRole,
        targetRole,
      );
      continue;
    }

    const placesNonAir =
      effectiveNewPresence === VoxelPresence.BLOCK &&
      transformedNewSpec !== null &&
      !getBlockPhysics(snapshot, transformedNewSpec).isAir;
    const entId = entityOccupiedByKey.get(targetKey);

    const targetIsHardBlock =
      targetVal.spec !== null &&
      (!targetVal.spec.blockId.startsWith("minecraft:") ||
        isRedstoneComponent(targetVal.spec.blockId) ||
        isProtectedFunctionalBlock(targetVal.spec.blockId) ||
        isProtectedSpecialBlock(targetVal.spec.blockId));

    const isEntityCellLock =
      perm === PermissionCode.GREEN ||
      (lockReason !== undefined &&
        (lockReason.startsWith("entity:") ||
          lockReason === "painting_occupied_air" ||
          lockReason === "armor_stand_upper" ||
          lockReason.startsWith("mob_upper:")));

    // Entity surface overlap check (disambiguated from generic RED entity-air locks produced by computeTopologicalPermissionMask)
    if (placesNonAir && entId !== undefined && !targetIsHardBlock && isEntityCellLock) {
      markCoupledBlock(targetVal.spec, transformedNewSpec);
      recordException(
        "entity_surface_overlap",
        sourceRelPos,
        targetPos,
        effectiveNewPresence,
        plannedStateStr,
        targetVal.presence,
        targetStateStr,
        `places_${transformedNewSpec!.blockId}_onto_occupied_${entId}_footprint`,
        sourceOldRole,
        targetRole,
      );
      continue;
    }

    // Priority 3: locked_mechanism_or_entity
    let blockedByLock = false;
    let lockDetail = lockReason ?? `permission_code_${perm}`;
    if (
      perm === PermissionCode.RED ||
      perm === PermissionCode.YELLOW ||
      perm === PermissionCode.READONLY ||
      perm === PermissionCode.CUSTOM_STATE
    ) {
      blockedByLock = true;
    } else if (perm === PermissionCode.ORANGE_RESKIN) {
      if (
        effectiveNewPresence !== VoxelPresence.BLOCK ||
        !transformedNewSpec ||
        !canReskinLockedVoxel(perm, lockReason, targetVal.spec, transformedNewSpec, snapshot)
      ) {
        blockedByLock = true;
        lockDetail = `orange_reskin_denied:${lockReason ?? "non_reskinnable"}`;
      }
    }

    if (blockedByLock) {
      markCoupledBlock(targetVal.spec, transformedNewSpec);
      recordException(
        "locked_mechanism_or_entity",
        sourceRelPos,
        targetPos,
        effectiveNewPresence,
        plannedStateStr,
        targetVal.presence,
        targetStateStr,
        lockDetail,
        sourceOldRole,
        targetRole,
      );
      continue;
    }

    // Priority 4: entity_surface_overlap (safety catch when entity exists on an ORANGE_RESKIN or unlocked cell)
    if (placesNonAir && entId !== undefined) {
      markCoupledBlock(targetVal.spec, transformedNewSpec);
      recordException(
        "entity_surface_overlap",
        sourceRelPos,
        targetPos,
        effectiveNewPresence,
        plannedStateStr,
        targetVal.presence,
        targetStateStr,
        `places_${transformedNewSpec!.blockId}_onto_occupied_${entId}_footprint`,
        sourceOldRole,
        targetRole,
      );
      continue;
    }

    const newRole = classifyVoxelRole(effectiveNewPresence, transformedNewSpec, snapshot);

    // Priority 5a: Functional / Collision-Role protection for doors, gates, trapdoors (P0-12)
    // NEVER allow plain wall fabric / air / non-door exemplar ops to overwrite a door, fence gate, or trapdoor!
    if (targetRole === "door_or_gate" && !(sourceOldRole === "door_or_gate" && newRole === "door_or_gate")) {
      markCoupledBlock(targetVal.spec, transformedNewSpec);
      recordException(
        "door_headroom_blocked",
        sourceRelPos,
        targetPos,
        effectiveNewPresence,
        plannedStateStr,
        targetVal.presence,
        targetStateStr,
        `refused_overwriting_${targetVal.spec!.blockId}_with_${transformedNewSpec?.blockId ?? "minecraft:air"}_from_${sourceOldRole}`,
        sourceOldRole,
        targetRole,
      );
      continue;
    }

    // Priority 5b: Functional / Collision-Role protection for climbables, rails, and functional/container blocks (P0-12)
    if (targetRole === "climbable_or_rail" && !(sourceOldRole === "climbable_or_rail" && newRole === "climbable_or_rail")) {
      markCoupledBlock(targetVal.spec, transformedNewSpec);
      recordException(
        "incompatible_host_geometry",
        sourceRelPos,
        targetPos,
        effectiveNewPresence,
        plannedStateStr,
        targetVal.presence,
        targetStateStr,
        `refused_overwriting_climbable_or_rail_${targetVal.spec!.blockId}_from_${sourceOldRole}`,
        sourceOldRole,
        targetRole,
      );
      continue;
    }

    if (
      targetRole === "functional_or_container" &&
      !(sourceOldRole === "functional_or_container" && newRole === "functional_or_container")
    ) {
      markCoupledBlock(targetVal.spec, transformedNewSpec);
      recordException(
        "incompatible_host_geometry",
        sourceRelPos,
        targetPos,
        effectiveNewPresence,
        plannedStateStr,
        targetVal.presence,
        targetStateStr,
        `refused_overwriting_functional_or_container_${targetVal.spec!.blockId}_from_${sourceOldRole}`,
        sourceOldRole,
        targetRole,
      );
      continue;
    }

    // Priority 5c: Door headroom / passage clearance check for blocks placed adjacent to an existing door
    if (placesNonAir && transformedNewSpec) {
      const doorReason = checkDoorHeadroomBlocked(tx, ty, tz, transformedNewSpec);
      if (doorReason !== null) {
        markCoupledBlock(targetVal.spec, transformedNewSpec);
        recordException(
          "door_headroom_blocked",
          sourceRelPos,
          targetPos,
          effectiveNewPresence,
          plannedStateStr,
          targetVal.presence,
          targetStateStr,
          doorReason,
          sourceOldRole,
          targetRole,
        );
        continue;
      }
    }

    // Classify potential partition breach mode for Phase 2 whole-group bounded local 3D connectivity check (P1-09)
    let breachMode: CandidateEvalOp["breachMode"] = "none";
    const newIsNonColliding = isNonCollidingOrAir(effectiveNewPresence, transformedNewSpec, snapshot);
    if (targetRole === "solid_opaque") {
      if (newIsNonColliding) {
        breachMode = "open_air_hole";
      } else if (newRole === "transparent_full") {
        breachMode = "transparency_only";
      } else if (newRole !== "solid_opaque") {
        // Replacing a full solid partition block with recessed stairs/slab/thin pane
        breachMode = "recess_solid_wall";
      }
    } else if (targetRole === "transparent_full") {
      if (newIsNonColliding) {
        breachMode = "open_air_hole";
      } else if (newRole !== "solid_opaque" && newRole !== "transparent_full") {
        breachMode = "recess_solid_wall";
      }
    } else if (targetRole === "thin_barrier_pane") {
      if (newIsNonColliding) {
        breachMode = "open_air_hole";
      }
    }

    if (tx < opMinX) opMinX = tx;
    if (ty < opMinY) opMinY = ty;
    if (tz < opMinZ) opMinZ = tz;
    if (tx > opMaxX) opMaxX = tx;
    if (ty > opMaxY) opMaxY = ty;
    if (tz > opMaxZ) opMaxZ = tz;

    phase1Candidates.push({
      op,
      sourceRelPos,
      targetPos,
      targetKey,
      targetVal,
      targetStateStr,
      effectiveNewPresence,
      transformedNewSpec,
      plannedStateStr,
      sourceOldRole,
      targetRole,
      newRole,
      breachMode,
    });
  }

  // Phase 2: Bounded Local 3D Walkable-Connectivity Check & Post-Patch Outward-Hull Enclosure Simulation (P1-09 + Wave 4)
  const breachCandidateByKey = new Map<string, CandidateEvalOp>();
  const transparencyCandidateByKey = new Map<string, CandidateEvalOp>();
  const postEditOverlayByKey = new Map<string, NormalizedVoxel>();
  const wouldFailPriority7HostCompat = (cand: CandidateEvalOp): boolean => {
    if (cand.op.expectedOldPresence === VoxelPresence.BLOCK && cand.targetVal.presence !== VoxelPresence.BLOCK) {
      return true;
    }
    if (cand.op.expectedOldPresence === VoxelPresence.AIR && cand.targetVal.presence === VoxelPresence.BLOCK) {
      return true;
    }
    if (
      (cand.sourceOldRole === "door_or_gate" ||
        cand.sourceOldRole === "climbable_or_rail" ||
        cand.sourceOldRole === "functional_or_container") &&
      cand.targetRole !== cand.sourceOldRole
    ) {
      return true;
    }
    return false;
  };
  for (const c of phase1Candidates) {
    // Only apply sealing/placement ops that won't be withheld at Priority 7 so failed hull blocks can never falsely seal!
    if (c.breachMode !== "none" || !wouldFailPriority7HostCompat(c)) {
      postEditOverlayByKey.set(c.targetKey, {
        presence: c.effectiveNewPresence,
        spec: c.transformedNewSpec,
      });
    }
    if (c.breachMode === "open_air_hole" || c.breachMode === "recess_solid_wall") {
      breachCandidateByKey.set(c.targetKey, c);
    } else if (c.breachMode === "transparency_only") {
      transparencyCandidateByKey.set(c.targetKey, c);
    }
  }

  const PAD_H = 12;
  const PAD_Y = 6;
  const boxMinX = Number.isFinite(opMinX) ? Math.max(0, opMinX - PAD_H) : 0;
  const boxMaxX = Number.isFinite(opMaxX) ? Math.min(targetIr.size.x - 1, opMaxX + PAD_H) : 0;
  const boxMinY = Number.isFinite(opMinY) ? Math.max(0, opMinY - PAD_Y) : 0;
  const boxMaxY = Number.isFinite(opMaxY) ? Math.min(targetIr.size.y - 1, opMaxY + PAD_Y) : 0;
  const boxMinZ = Number.isFinite(opMinZ) ? Math.max(0, opMinZ - PAD_H) : 0;
  const boxMaxZ = Number.isFinite(opMaxZ) ? Math.min(targetIr.size.z - 1, opMaxZ + PAD_H) : 0;
  const boxSx = boxMaxX - boxMinX + 1;
  const boxSy = boxMaxY - boxMinY + 1;
  const boxSz = boxMaxZ - boxMinZ + 1;

  const getSimVoxel = (x: number, y: number, z: number, usePostEdit: boolean): NormalizedVoxel => {
    if (usePostEdit) {
      const ov = postEditOverlayByKey.get(posKey(x, y, z));
      if (ov) return ov;
    }
    return readNormalizedVoxel(targetIr, x, y, z);
  };

  const inLocalBox = (x: number, y: number, z: number): boolean =>
    x >= boxMinX && x <= boxMaxX && y >= boxMinY && y <= boxMaxY && z >= boxMinZ && z <= boxMaxZ;

  const localIdx3 = (x: number, y: number, z: number): number =>
    ((y - boxMinY) * boxSz + (z - boxMinZ)) * boxSx + (x - boxMinX);

  const isStandingValid = (x: number, y: number, z: number, usePostEdit: boolean): boolean => {
    if (!inIrBounds(x, y, z, targetIr.size)) return false;
    const feet = getSimVoxel(x, y, z, usePostEdit);
    if (!isWalkableStepBodyCell(feet, snapshot)) return false;
    if (y + 1 < targetIr.size.y) {
      const head = getSimVoxel(x, y + 1, z, usePostEdit);
      if (!isRoomWalkPassable(head, snapshot)) return false;
    }
    if (feet.presence === VoxelPresence.BLOCK && feet.spec && isClimbableOrRailBlock(feet.spec.blockId)) {
      return true;
    }
    if (y === 0) return false;
    const below = getSimVoxel(x, y - 1, z, usePostEdit);
    return isWalkableFloorSupport(below, snapshot);
  };

  // Find a walkable standing elevation within [sy - 3 .. sy] at column (sx, sz)
  const findWalkableAnchorY = (sx: number, sy: number, sz: number, usePostEdit: boolean): number | null => {
    if (!inIrBounds(sx, sy, sz, targetIr.size)) return null;
    if (!isRoomWalkPassable(getSimVoxel(sx, sy, sz, usePostEdit), snapshot)) return null;
    const minCheckY = Math.max(1, sy - 3);
    for (let cy = sy; cy >= minCheckY; cy--) {
      if (!isRoomWalkPassable(getSimVoxel(sx, cy, sz, usePostEdit), snapshot)) break;
      if (isStandingValid(sx, cy, sz, usePostEdit)) {
        // Verify uninterrupted passable column from standing feet up to sy
        let clear = true;
        for (let ty = cy; ty <= sy; ty++) {
          if (!isRoomWalkPassable(getSimVoxel(sx, ty, sz, usePostEdit), snapshot)) {
            clear = false;
            break;
          }
        }
        if (clear) return cy;
      }
    }
    return null;
  };

  const hasOpenSkyAt = (x: number, y: number, z: number, usePostEdit = false): boolean => {
    for (let cy = y + 1; cy < targetIr.size.y; cy++) {
      const v = getSimVoxel(x, cy, z, usePostEdit);
      if (v.presence === VoxelPresence.BLOCK && v.spec && !isVanillaAirId(v.spec.blockId)) {
        return false;
      }
    }
    return true;
  };

  // Lazily-built 3D 6-connected passable enclosure components (pre-edit vs post-edit) for outward-hull expansion verification.
  interface BeforeEnclosureCompMeta {
    reachesOpenSky: boolean;
    hasWalkableFloor: boolean;
    touchesBoxFace: boolean;
  }
  interface PostEnclosureCompMeta {
    readonly beforeComps: Set<number>;
    readonly postSkyBeforeComps: Set<number>;
    postSkyAtCarvedCell: boolean;
    readonly boxFaceBeforeComps: Set<number>;
    boxFaceAtCarvedCell: boolean;
    touchedNewSealBlock: boolean;
  }
  interface EnclosureSimulationContext {
    readonly beforeCompId: Int32Array;
    readonly beforeMeta: readonly BeforeEnclosureCompMeta[];
    readonly postCompId: Int32Array;
    readonly postMeta: readonly PostEnclosureCompMeta[];
  }
  let cachedEnclosureCtx: EnclosureSimulationContext | null = null;
  const DIRS6_LOCAL: readonly (readonly [number, number, number])[] = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
  ];
  const getEnclosureContext = (): EnclosureSimulationContext => {
    if (cachedEnclosureCtx) return cachedEnclosureCtx;
    const total = boxSx * boxSy * boxSz;
    const layer = boxSx * boxSz;
    const q = new Int32Array(total);

    // 1. Pre-edit 6-connected passable components
    const beforeCompId = new Int32Array(total).fill(-1);
    const beforeMeta: BeforeEnclosureCompMeta[] = [];
    for (let li = 0; li < total; li++) {
      if (beforeCompId[li] !== -1) continue;
      const cyRel = Math.floor(li / layer);
      const rem = li - cyRel * layer;
      const czRel = Math.floor(rem / boxSx);
      const cxRel = rem - czRel * boxSx;
      const x0 = boxMinX + cxRel;
      const y0 = boxMinY + cyRel;
      const z0 = boxMinZ + czRel;
      if (!isRoomWalkPassable(getSimVoxel(x0, y0, z0, false), snapshot)) continue;

      const cid = beforeMeta.length;
      const meta: BeforeEnclosureCompMeta = {
        reachesOpenSky: false,
        hasWalkableFloor: false,
        touchesBoxFace: false,
      };
      beforeMeta.push(meta);
      beforeCompId[li] = cid;
      let qh = 0, qt = 0;
      q[qt++] = li;
      while (qh < qt) {
        const cur = q[qh++]!;
        const yRel = Math.floor(cur / layer);
        const r = cur - yRel * layer;
        const zRel = Math.floor(r / boxSx);
        const xRel = r - zRel * boxSx;
        const cx = boxMinX + xRel;
        const cy = boxMinY + yRel;
        const cz = boxMinZ + zRel;

        if (!meta.reachesOpenSky && hasOpenSkyAt(cx, cy, cz, false)) {
          meta.reachesOpenSky = true;
        }
        if (
          !meta.touchesBoxFace &&
          (cx === boxMinX || cx === boxMaxX || cy === boxMinY || cy === boxMaxY || cz === boxMinZ || cz === boxMaxZ)
        ) {
          meta.touchesBoxFace = true;
        }
        if (!meta.hasWalkableFloor && isStandingValid(cx, cy, cz, false)) {
          meta.hasWalkableFloor = true;
        }

        for (const [dx, dy, dz] of DIRS6_LOCAL) {
          const nx = cx + dx, ny = cy + dy, nz = cz + dz;
          if (!inLocalBox(nx, ny, nz)) continue;
          const nli = localIdx3(nx, ny, nz);
          if (beforeCompId[nli] !== -1) continue;
          if (!isRoomWalkPassable(getSimVoxel(nx, ny, nz, false), snapshot)) continue;
          beforeCompId[nli] = cid;
          q[qt++] = nli;
        }
      }
    }

    // 2. Post-edit 6-connected passable components (with patch's own new solid/glass shell blocks applied!)
    const postCompId = new Int32Array(total).fill(-1);
    const postMeta: PostEnclosureCompMeta[] = [];
    for (let li = 0; li < total; li++) {
      if (postCompId[li] !== -1) continue;
      const cyRel = Math.floor(li / layer);
      const rem = li - cyRel * layer;
      const czRel = Math.floor(rem / boxSx);
      const cxRel = rem - czRel * boxSx;
      const x0 = boxMinX + cxRel;
      const y0 = boxMinY + cyRel;
      const z0 = boxMinZ + czRel;
      if (!isRoomWalkPassable(getSimVoxel(x0, y0, z0, true), snapshot)) continue;

      const pcid = postMeta.length;
      const meta: PostEnclosureCompMeta = {
        beforeComps: new Set<number>(),
        postSkyBeforeComps: new Set<number>(),
        postSkyAtCarvedCell: false,
        boxFaceBeforeComps: new Set<number>(),
        boxFaceAtCarvedCell: false,
        touchedNewSealBlock: false,
      };
      postMeta.push(meta);
      postCompId[li] = pcid;
      let qh = 0, qt = 0;
      q[qt++] = li;
      while (qh < qt) {
        const cur = q[qh++]!;
        const yRel = Math.floor(cur / layer);
        const r = cur - yRel * layer;
        const zRel = Math.floor(r / boxSx);
        const xRel = r - zRel * boxSx;
        const cx = boxMinX + xRel;
        const cy = boxMinY + yRel;
        const cz = boxMinZ + zRel;

        const bCid = beforeCompId[cur]!;
        if (bCid >= 0) meta.beforeComps.add(bCid);

        if (hasOpenSkyAt(cx, cy, cz, true)) {
          if (bCid >= 0) meta.postSkyBeforeComps.add(bCid);
          else meta.postSkyAtCarvedCell = true;
        }
        if (
          cx === boxMinX ||
          cx === boxMaxX ||
          cy === boxMinY ||
          cy === boxMaxY ||
          cz === boxMinZ ||
          cz === boxMaxZ
        ) {
          if (bCid >= 0) meta.boxFaceBeforeComps.add(bCid);
          else meta.boxFaceAtCarvedCell = true;
        }

        for (const [dx, dy, dz] of DIRS6_LOCAL) {
          const nx = cx + dx, ny = cy + dy, nz = cz + dz;
          if (!inLocalBox(nx, ny, nz)) continue;
          const nli = localIdx3(nx, ny, nz);
          const nv = getSimVoxel(nx, ny, nz, true);
          if (!isRoomWalkPassable(nv, snapshot)) {
            if (!meta.touchedNewSealBlock && postEditOverlayByKey.has(posKey(nx, ny, nz))) {
              meta.touchedNewSealBlock = true;
            }
            continue;
          }
          if (postCompId[nli] !== -1) continue;
          postCompId[nli] = pcid;
          q[qt++] = nli;
        }
      }
    }

    cachedEnclosureCtx = { beforeCompId, beforeMeta, postCompId, postMeta };
    return cachedEnclosureCtx;
  };

  // Bounded local 3D walkable BFS (or horizontal layer BFS when no floor exists in a floating wall slice)
  const checkLocalConnectivity = (
    a: Vec3,
    b: Vec3,
    usePostEdit: boolean,
  ): {
    readonly connected: boolean;
    readonly sideAIsOpenOutdoor: boolean;
    readonly sideBIsOpenOutdoor: boolean;
  } => {
    const standYA = findWalkableAnchorY(a.x, a.y, a.z, usePostEdit);
    const standYB = findWalkableAnchorY(b.x, b.y, b.z, usePostEdit);

    if (standYA !== null && standYB !== null) {
      const total = boxSx * boxSy * boxSz;
      const visited = new Uint8Array(total);
      const queue = new Int32Array(total);
      let qh = 0;
      let qt = 0;

      const startIdx = localIdx3(a.x, standYA, a.z);
      const goalIdx = localIdx3(b.x, standYB, b.z);
      if (startIdx === goalIdx) {
        return { connected: true, sideAIsOpenOutdoor: false, sideBIsOpenOutdoor: false };
      }

      visited[startIdx] = 1;
      queue[qt++] = startIdx;
      let aReachedBoundaryWithSky =
        (a.x === boxMinX || a.x === boxMaxX || a.z === boxMinZ || a.z === boxMaxZ) &&
        hasOpenSkyAt(a.x, standYA, a.z);

      const pushNode = (nx: number, ny: number, nz: number): boolean => {
        if (!inLocalBox(nx, ny, nz)) return false;
        const li = localIdx3(nx, ny, nz);
        if (visited[li] === 1) return false;
        visited[li] = 1;
        if (li === goalIdx) return true;
        if (
          (nx === boxMinX || nx === boxMaxX || nz === boxMinZ || nz === boxMaxZ) &&
          hasOpenSkyAt(nx, ny, nz)
        ) {
          aReachedBoundaryWithSky = true;
        }
        queue[qt++] = li;
        return false;
      };

      while (qh < qt) {
        const cur = queue[qh++]!;
        const layer = boxSx * boxSz;
        const cyRel = Math.floor(cur / layer);
        const rem = cur - cyRel * layer;
        const czRel = Math.floor(rem / boxSx);
        const cxRel = rem - czRel * boxSx;
        const cx = boxMinX + cxRel;
        const cy = boxMinY + cyRel;
        const cz = boxMinZ + czRel;

        for (const [dx, dz] of HORIZ4) {
          const nx = cx + dx;
          const nz = cz + dz;
          if (nx < boxMinX || nx > boxMaxX || nz < boxMinZ || nz > boxMaxZ) continue;

          // Level step (dy = 0)
          if (isStandingValid(nx, cy, nz, usePostEdit)) {
            if (pushNode(nx, cy, nz)) {
              return { connected: true, sideAIsOpenOutdoor: false, sideBIsOpenOutdoor: false };
            }
          }
          // Step up (dy = +1): requires headroom at (cx, cy+2, cz)
          if (
            cy + 1 <= boxMaxY &&
            (cy + 2 >= targetIr.size.y || isRoomWalkPassable(getSimVoxel(cx, cy + 2, cz, usePostEdit), snapshot)) &&
            isStandingValid(nx, cy + 1, nz, usePostEdit)
          ) {
            if (pushNode(nx, cy + 1, nz)) {
              return { connected: true, sideAIsOpenOutdoor: false, sideBIsOpenOutdoor: false };
            }
          }
          // Step down (dy = -1): requires clear horizontal entry at (nx, cy, nz) & (nx, cy+1, nz)
          if (
            cy - 1 >= boxMinY &&
            isRoomWalkPassable(getSimVoxel(nx, cy, nz, usePostEdit), snapshot) &&
            (cy + 1 >= targetIr.size.y || isRoomWalkPassable(getSimVoxel(nx, cy + 1, nz, usePostEdit), snapshot)) &&
            isStandingValid(nx, cy - 1, nz, usePostEdit)
          ) {
            if (pushNode(nx, cy - 1, nz)) {
              return { connected: true, sideAIsOpenOutdoor: false, sideBIsOpenOutdoor: false };
            }
          }
        }

        // Vertical climb along ladder/vine/scaffolding
        const curFeet = getSimVoxel(cx, cy, cz, usePostEdit);
        const curClimbable =
          curFeet.presence === VoxelPresence.BLOCK && curFeet.spec && isClimbableOrRailBlock(curFeet.spec.blockId);
        if (curClimbable && cy + 1 <= boxMaxY && isStandingValid(cx, cy + 1, cz, usePostEdit)) {
          if (pushNode(cx, cy + 1, cz)) {
            return { connected: true, sideAIsOpenOutdoor: false, sideBIsOpenOutdoor: false };
          }
        }
        if (cy - 1 >= boxMinY) {
          const belowFeet = getSimVoxel(cx, cy - 1, cz, usePostEdit);
          const belowClimbable =
            belowFeet.presence === VoxelPresence.BLOCK &&
            belowFeet.spec &&
            isClimbableOrRailBlock(belowFeet.spec.blockId);
          if ((curClimbable || belowClimbable) && isStandingValid(cx, cy - 1, cz, usePostEdit)) {
            if (pushNode(cx, cy - 1, cz)) {
              return { connected: true, sideAIsOpenOutdoor: false, sideBIsOpenOutdoor: false };
            }
          }
        }
      }

      // Check if side B reaches open outdoor sky at localBox boundary (using identical 3D walkable steps)
      let bReachedBoundaryWithSky =
        (b.x === boxMinX || b.x === boxMaxX || b.z === boxMinZ || b.z === boxMaxZ) &&
        hasOpenSkyAt(b.x, standYB, b.z);
      const visitedB = new Uint8Array(total);
      const qB = new Int32Array(total);
      let bh = 0;
      let bt = 0;
      visitedB[goalIdx] = 1;
      qB[bt++] = goalIdx;
      const pushNodeB = (nx: number, ny: number, nz: number) => {
        if (!inLocalBox(nx, ny, nz)) return;
        const li = localIdx3(nx, ny, nz);
        if (visitedB[li] === 1) return;
        visitedB[li] = 1;
        if (
          (nx === boxMinX || nx === boxMaxX || nz === boxMinZ || nz === boxMaxZ) &&
          hasOpenSkyAt(nx, ny, nz)
        ) {
          bReachedBoundaryWithSky = true;
        }
        qB[bt++] = li;
      };
      while (bh < bt && !bReachedBoundaryWithSky) {
        const cur = qB[bh++]!;
        const layer = boxSx * boxSz;
        const cyRel = Math.floor(cur / layer);
        const rem = cur - cyRel * layer;
        const czRel = Math.floor(rem / boxSx);
        const cxRel = rem - czRel * boxSx;
        const cx = boxMinX + cxRel;
        const cy = boxMinY + cyRel;
        const cz = boxMinZ + czRel;
        for (const [dx, dz] of HORIZ4) {
          const nx = cx + dx;
          const nz = cz + dz;
          if (nx < boxMinX || nx > boxMaxX || nz < boxMinZ || nz > boxMaxZ) continue;
          if (isStandingValid(nx, cy, nz, usePostEdit)) {
            pushNodeB(nx, cy, nz);
          }
          if (
            cy + 1 <= boxMaxY &&
            (cy + 2 >= targetIr.size.y || isRoomWalkPassable(getSimVoxel(cx, cy + 2, cz, usePostEdit), snapshot)) &&
            isStandingValid(nx, cy + 1, nz, usePostEdit)
          ) {
            pushNodeB(nx, cy + 1, nz);
          }
          if (
            cy - 1 >= boxMinY &&
            isRoomWalkPassable(getSimVoxel(nx, cy, nz, usePostEdit), snapshot) &&
            (cy + 1 >= targetIr.size.y || isRoomWalkPassable(getSimVoxel(nx, cy + 1, nz, usePostEdit), snapshot)) &&
            isStandingValid(nx, cy - 1, nz, usePostEdit)
          ) {
            pushNodeB(nx, cy - 1, nz);
          }
        }
      }

      return {
        connected: false,
        sideAIsOpenOutdoor: aReachedBoundaryWithSky,
        sideBIsOpenOutdoor: bReachedBoundaryWithSky,
      };
    }

    // Fallback for floating-slice schematics lacking floor blocks: bounded 2D horizontal cavity BFS at layer a.y
    const layerSize = boxSx * boxSz;
    const vis = new Uint8Array(layerSize);
    const q = new Int32Array(layerSize);
    let qh = 0;
    let qt = 0;
    const idx2 = (x: number, z: number) => (z - boxMinZ) * boxSx + (x - boxMinX);
    const s2 = idx2(a.x, a.z);
    const g2 = idx2(b.x, b.z);
    if (s2 === g2) {
      return { connected: true, sideAIsOpenOutdoor: false, sideBIsOpenOutdoor: false };
    }
    vis[s2] = 1;
    q[qt++] = s2;
    let aEdgeSky = false;
    while (qh < qt) {
      const cur = q[qh++]!;
      const cz = boxMinZ + Math.floor(cur / boxSx);
      const cx = boxMinX + (cur % boxSx);
      if ((cx === boxMinX || cx === boxMaxX || cz === boxMinZ || cz === boxMaxZ) && hasOpenSkyAt(cx, a.y, cz)) {
        aEdgeSky = true;
      }
      for (const [dx, dz] of HORIZ4) {
        const nx = cx + dx;
        const nz = cz + dz;
        if (nx < boxMinX || nx > boxMaxX || nz < boxMinZ || nz > boxMaxZ) continue;
        const ni = idx2(nx, nz);
        if (vis[ni] === 1) continue;
        if (!isRoomWalkPassable(getSimVoxel(nx, a.y, nz, usePostEdit), snapshot)) continue;
        if (ni === g2) {
          return { connected: true, sideAIsOpenOutdoor: false, sideBIsOpenOutdoor: false };
        }
        vis[ni] = 1;
        q[qt++] = ni;
      }
    }

    let bEdgeSky = false;
    const visB = new Uint8Array(layerSize);
    const qB = new Int32Array(layerSize);
    let bh = 0;
    let bt = 0;
    visB[g2] = 1;
    qB[bt++] = g2;
    while (bh < bt && !bEdgeSky) {
      const cur = qB[bh++]!;
      const cz = boxMinZ + Math.floor(cur / boxSx);
      const cx = boxMinX + (cur % boxSx);
      if ((cx === boxMinX || cx === boxMaxX || cz === boxMinZ || cz === boxMaxZ) && hasOpenSkyAt(cx, b.y, cz)) {
        bEdgeSky = true;
        break;
      }
      for (const [dx, dz] of HORIZ4) {
        const nx = cx + dx;
        const nz = cz + dz;
        if (nx < boxMinX || nx > boxMaxX || nz < boxMinZ || nz > boxMaxZ) continue;
        const ni = idx2(nx, nz);
        if (visB[ni] === 1) continue;
        if (!isRoomWalkPassable(getSimVoxel(nx, b.y, nz, usePostEdit), snapshot)) continue;
        visB[ni] = 1;
        qB[bt++] = ni;
      }
    }

    return {
      connected: false,
      sideAIsOpenOutdoor: aEdgeSky,
      sideBIsOpenOutdoor: bEdgeSky,
    };
  };

  // Cache connectivity results across identical (sideA, sideB, usePostEdit) pairs within this transfer
  const connCache = new Map<
    string,
    { readonly connected: boolean; readonly sideAIsOpenOutdoor: boolean; readonly sideBIsOpenOutdoor: boolean }
  >();
  const getLocalConnectivity = (a: Vec3, b: Vec3, usePostEdit: boolean) => {
    const k = `${usePostEdit ? "A" : "B"}|${a.x},${a.y},${a.z}|${b.x},${b.y},${b.z}`;
    const hit = connCache.get(k);
    if (hit) return hit;
    const res = checkLocalConnectivity(a, b, usePostEdit);
    connCache.set(k, res);
    return res;
  };

  const evaluatePartitionBreach = (
    cand: CandidateEvalOp,
  ): { readonly exceptionReason: string | null; readonly warningReason: string | null } => {
    if (cand.breachMode === "none") {
      return { exceptionReason: null, warningReason: null };
    }
    const { x: tx, y: ty, z: tz } = cand.targetPos;
    const axes: readonly (readonly [string, number, number])[] = [
      ["x", 1, 0],
      ["z", 0, 1],
    ];

    for (const [axisName, ax, az] of axes) {
      // Walk outward across contiguous multi-layer breach (or transparency) ops so carving a 2-layer wall cannot slip past single-voxel checks!
      let stepNeg = 1;
      let stepPos = 1;
      const canTraverseSpan = (k: string): boolean =>
        cand.breachMode === "transparency_only"
          ? transparencyCandidateByKey.has(k) || breachCandidateByKey.has(k)
          : breachCandidateByKey.has(k);
      while (stepNeg <= 4) {
        const k = posKey(tx - ax * stepNeg, ty, tz - az * stepNeg);
        if (!canTraverseSpan(k)) break;
        stepNeg++;
      }
      while (stepPos <= 4) {
        const k = posKey(tx + ax * stepPos, ty, tz + az * stepPos);
        if (!canTraverseSpan(k)) break;
        stepPos++;
      }

      const sideA: Vec3 = { x: tx - ax * stepNeg, y: ty, z: tz - az * stepNeg };
      const sideB: Vec3 = { x: tx + ax * stepPos, y: ty, z: tz + az * stepPos };
      if (!inIrBounds(sideA.x, sideA.y, sideA.z, targetIr.size) || !inIrBounds(sideB.x, sideB.y, sideB.z, targetIr.size)) {
        continue;
      }

      const sideAVal = readNormalizedVoxel(targetIr, sideA.x, sideA.y, sideA.z);
      const sideBVal = readNormalizedVoxel(targetIr, sideB.x, sideB.y, sideB.z);
      if (!isRoomWalkPassable(sideAVal, snapshot) || !isRoomWalkPassable(sideBVal, snapshot)) {
        continue;
      }

      const spanThickness = stepNeg + stepPos - 1;
      const sideALocked =
        targetLocks.permissionMask[voxelIndex(sideA.x, sideA.y, sideA.z, targetIr.size)]! >= PermissionCode.READONLY;
      const sideBLocked =
        targetLocks.permissionMask[voxelIndex(sideB.x, sideB.y, sideB.z, targetIr.size)]! >= PermissionCode.READONLY;

      if (cand.breachMode === "transparency_only") {
        // Full transparent glass preserves physical 1x1x1 collision & airtight separation: emit softer warning, NEVER block as walkthrough breach!
        const beforeConn = getLocalConnectivity(sideA, sideB, false);
        if (sideALocked || sideBLocked || (!beforeConn.connected && !beforeConn.sideAIsOpenOutdoor && !beforeConn.sideBIsOpenOutdoor)) {
          return {
            exceptionReason: null,
            warningReason: `solid_to_transparent_full_on_${spanThickness}block_${axisName}_shared_partition_preserves_collision_review_privacy`,
          };
        }
        continue;
      }

      if (sideALocked || sideBLocked) {
        return {
          exceptionReason: `thin_${spanThickness}block_${axisName}_partition_protects_locked_neighbor`,
          warningReason: null,
        };
      }

      const beforeConn = getLocalConnectivity(sideA, sideB, false);
      if (beforeConn.connected) {
        // Both sides already belong to the same walkable room/corridor before editing
        continue;
      }

      if (cand.breachMode === "open_air_hole") {
        // Wave 4 outward-hull enclosure check: if this unlocked wall separates an enclosed interior room
        // from outdoor air AND the patch itself constructs a sealed new outer enclosure around the removed wall
        // without leaking to exterior air or merging a DIFFERENT interior room, it is NOT a partition breach!
        const enc = getEnclosureContext();
        const aIdx = inLocalBox(sideA.x, sideA.y, sideA.z) ? localIdx3(sideA.x, sideA.y, sideA.z) : -1;
        const bIdx = inLocalBox(sideB.x, sideB.y, sideB.z) ? localIdx3(sideB.x, sideB.y, sideB.z) : -1;
        const tLocalIdx = inLocalBox(tx, ty, tz) ? localIdx3(tx, ty, tz) : -1;
        const compA = aIdx >= 0 ? enc.beforeCompId[aIdx]! : -1;
        const compB = bIdx >= 0 ? enc.beforeCompId[bIdx]! : -1;
        const aIsOutdoor =
          beforeConn.sideAIsOpenOutdoor || (compA >= 0 && enc.beforeMeta[compA]!.reachesOpenSky);
        const bIsOutdoor =
          beforeConn.sideBIsOpenOutdoor || (compB >= 0 && enc.beforeMeta[compB]!.reachesOpenSky);

        if (aIsOutdoor !== bIsOutdoor && compA >= 0 && compB >= 0 && compA !== compB && tLocalIdx >= 0) {
          const intComp = aIsOutdoor ? compB : compA;
          const extComp = aIsOutdoor ? compA : compB;
          const pcIdx = enc.postCompId[tLocalIdx]!;
          if (pcIdx >= 0) {
            const pc = enc.postMeta[pcIdx]!;
            const leaksToPostSky =
              pc.postSkyAtCarvedCell ||
              [...pc.postSkyBeforeComps].some((c) => c !== intComp);
            const leaksOutViaOutdoorBoxFace =
              pc.boxFaceAtCarvedCell ||
              pc.boxFaceBeforeComps.has(extComp) ||
              [...pc.boxFaceBeforeComps].some((c) => c !== intComp && enc.beforeMeta[c]!.reachesOpenSky);
            const intHasFloor = enc.beforeMeta[intComp]!.hasWalkableFloor;
            const mergesDistinctInteriorRoom = [...pc.beforeComps].some(
              (c) =>
                c !== intComp &&
                c !== extComp &&
                !enc.beforeMeta[c]!.reachesOpenSky &&
                (!intHasFloor || enc.beforeMeta[c]!.hasWalkableFloor),
            );

            if (mergesDistinctInteriorRoom) {
              return {
                exceptionReason: `outward_hull_expansion_${axisName}_merges_distinct_interior_room`,
                warningReason: null,
              };
            }
            if (!leaksToPostSky && !leaksOutViaOutdoorBoxFace && pc.touchedNewSealBlock) {
              // Sealed outward hull expansion: interior room stays airtight and does not merge any other room!
              continue;
            }
          }
        }

        // Opening air / non-colliding hole across a partition between disconnected spaces!
        const afterConn = getLocalConnectivity(sideA, sideB, true);
        if (cand.targetRole === "thin_barrier_pane") {
          return {
            exceptionReason: afterConn.connected
              ? `thin_barrier_pane_${axisName}_removal_connects_disconnected_walkable_spaces`
              : `thin_barrier_pane_${axisName}_removal_opens_gap_between_disconnected_spaces`,
            warningReason: null,
          };
        }
        return {
          exceptionReason: afterConn.connected
            ? `${spanThickness}block_${axisName}_partition_breach_connects_disconnected_walkable_spaces`
            : `${spanThickness}block_${axisName}_partition_breach_opens_hole_between_disconnected_spaces`,
          warningReason: null,
        };
      }

      // cand.breachMode === "recess_solid_wall" (e.g. solid_opaque -> glass_pane / stairs / slab):
      // Block when separating two enclosed interior spaces; allow exterior facade glazing when one side is open outdoor sky.
      if (!beforeConn.sideAIsOpenOutdoor && !beforeConn.sideBIsOpenOutdoor) {
        return {
          exceptionReason: `thin_${spanThickness}block_${axisName}_partition_separates_distinct_interior_rooms`,
          warningReason: null,
        };
      }
    }

    return { exceptionReason: null, warningReason: null };
  };

  // Phase 2 + Priority 7 evaluation
  const survivedCandidates: CandidateEvalOp[] = [];
  for (const cand of phase1Candidates) {
    // Priority 6: thin_shared_wall_breach (and soft shared_wall_transparency_change warning)
    const { exceptionReason, warningReason } = evaluatePartitionBreach(cand);
    if (exceptionReason !== null) {
      if (cand.breachMode === "open_air_hole") {
        blockedCarveOpenKeys.add(cand.targetKey);
      }
      recordException(
        "thin_shared_wall_breach",
        cand.sourceRelPos,
        cand.targetPos,
        cand.effectiveNewPresence,
        cand.plannedStateStr,
        cand.targetVal.presence,
        cand.targetStateStr,
        exceptionReason,
        cand.sourceOldRole,
        cand.targetRole,
      );
      continue;
    }

    // Priority 7: incompatible_host_geometry (presence & functional role compatibility)
    if (cand.op.expectedOldPresence === VoxelPresence.BLOCK && cand.targetVal.presence !== VoxelPresence.BLOCK) {
      recordException(
        "incompatible_host_geometry",
        cand.sourceRelPos,
        cand.targetPos,
        cand.effectiveNewPresence,
        cand.plannedStateStr,
        cand.targetVal.presence,
        cand.targetStateStr,
        "expected_host_block_but_target_is_air",
        cand.sourceOldRole,
        cand.targetRole,
      );
      continue;
    }
    if (cand.op.expectedOldPresence === VoxelPresence.AIR && cand.targetVal.presence === VoxelPresence.BLOCK) {
      recordException(
        "incompatible_host_geometry",
        cand.sourceRelPos,
        cand.targetPos,
        cand.effectiveNewPresence,
        cand.plannedStateStr,
        cand.targetVal.presence,
        cand.targetStateStr,
        `expected_host_air_but_target_is_${cand.targetVal.spec?.blockId ?? "block"}`,
        cand.sourceOldRole,
        cand.targetRole,
      );
      continue;
    }
    if (
      (cand.sourceOldRole === "door_or_gate" ||
        cand.sourceOldRole === "climbable_or_rail" ||
        cand.sourceOldRole === "functional_or_container") &&
      cand.targetRole !== cand.sourceOldRole
    ) {
      recordException(
        "incompatible_host_geometry",
        cand.sourceRelPos,
        cand.targetPos,
        cand.effectiveNewPresence,
        cand.plannedStateStr,
        cand.targetVal.presence,
        cand.targetStateStr,
        `expected_host_${cand.sourceOldRole}_but_target_is_${cand.targetRole}`,
        cand.sourceOldRole,
        cand.targetRole,
      );
      continue;
    }

    if (warningReason !== null) {
      warnings.push({
        kind: "shared_wall_transparency_change",
        sourceRelativePos: cand.sourceRelPos,
        targetPos: cand.targetPos,
        plannedStateStr: cand.plannedStateStr,
        targetCurrentStateStr: cand.targetStateStr,
        reason: warningReason,
      });
    }

    survivedCandidates.push(cand);
  }

  // Phase 3: Coupled-Feature Atomicity Pass (withhold surviving partner half of any split 2-block door or bed!)
  const survivedByKey = new Map<string, CandidateEvalOp>(survivedCandidates.map((c) => [c.targetKey, c]));
  const finalCandidates: CandidateEvalOp[] = [];

  for (const cand of survivedCandidates) {
    let atomicWithholdKind: ExemplarExceptionKind | null = null;
    let atomicWithholdReason: string | null = null;

    // 1) Target is an existing 2-block door whose partner half was blocked/withheld
    if (cand.targetVal.spec?.blockId.endsWith("_door")) {
      const partner = getDoorPartnerPos(cand.targetPos, cand.targetVal.spec);
      const partnerKey = partner ? posKey(partner.x, partner.y, partner.z) : null;
      if (blockedDoorTargetKeys.has(cand.targetKey) || (partnerKey !== null && blockedKeys.has(partnerKey))) {
        atomicWithholdKind = "door_headroom_blocked";
        atomicWithholdReason = `coupled_door_half_withheld_for_atomicity_${cand.targetVal.spec.blockId}`;
      }
    }

    // 2) Planned op places a 2-block door whose partner half is missing or blocked
    if (atomicWithholdKind === null && cand.transformedNewSpec?.blockId.endsWith("_door")) {
      const partner = getDoorPartnerPos(cand.targetPos, cand.transformedNewSpec);
      const partnerKey = partner ? posKey(partner.x, partner.y, partner.z) : null;
      const partnerOp = partnerKey ? survivedByKey.get(partnerKey) : undefined;
      const partnerAlreadyMatches =
        partner !== null &&
        inIrBounds(partner.x, partner.y, partner.z, targetIr.size) &&
        readNormalizedVoxel(targetIr, partner.x, partner.y, partner.z).spec?.blockId === cand.transformedNewSpec.blockId;
      const partnerPlannedMatches =
        partnerOp !== undefined && partnerOp.transformedNewSpec?.blockId === cand.transformedNewSpec.blockId;
      if (
        blockedPlannedDoorKeys.has(cand.targetKey) ||
        (partnerKey !== null && blockedKeys.has(partnerKey)) ||
        (!partnerPlannedMatches && !partnerAlreadyMatches)
      ) {
        atomicWithholdKind = "door_headroom_blocked";
        atomicWithholdReason = `coupled_planned_door_half_withheld_for_atomicity_${cand.transformedNewSpec.blockId}`;
      }
    }

    // 3) Target or planned op touches 1 half of a 2-block bed whose partner half was blocked
    if (atomicWithholdKind === null && (cand.targetVal.spec?.blockId.endsWith("_bed") || cand.transformedNewSpec?.blockId.endsWith("_bed"))) {
      const bedSpec = cand.transformedNewSpec?.blockId.endsWith("_bed")
        ? cand.transformedNewSpec
        : cand.targetVal.spec!;
      const partner = getBedPartnerPos(cand.targetPos, bedSpec);
      const partnerKey = partner ? posKey(partner.x, partner.y, partner.z) : null;
      if (blockedBedKeys.has(cand.targetKey) || (partnerKey !== null && blockedKeys.has(partnerKey))) {
        atomicWithholdKind = "incompatible_host_geometry";
        atomicWithholdReason = `coupled_bed_half_withheld_for_atomicity_${bedSpec.blockId}`;
      }
    }

    // 4) Coupled vertical 2-tall doorway carve: if one half of a vertical solid->air opening was critically blocked, withhold its partner half cleanly
    if (
      atomicWithholdKind === null &&
      cand.breachMode === "open_air_hole" &&
      allCarveOpenTargetKeys.has(cand.targetKey)
    ) {
      const aboveKey = posKey(cand.targetPos.x, cand.targetPos.y + 1, cand.targetPos.z);
      const belowKey = posKey(cand.targetPos.x, cand.targetPos.y - 1, cand.targetPos.z);
      if (
        (allCarveOpenTargetKeys.has(aboveKey) && blockedCarveOpenKeys.has(aboveKey)) ||
        (allCarveOpenTargetKeys.has(belowKey) && blockedCarveOpenKeys.has(belowKey))
      ) {
        atomicWithholdKind = "incompatible_host_geometry";
        atomicWithholdReason = "coupled_doorway_opening_half_withheld_for_atomicity";
      }
    }

    if (atomicWithholdKind !== null && atomicWithholdReason !== null) {
      recordException(
        atomicWithholdKind,
        cand.sourceRelPos,
        cand.targetPos,
        cand.effectiveNewPresence,
        cand.plannedStateStr,
        cand.targetVal.presence,
        cand.targetStateStr,
        atomicWithholdReason,
        cand.sourceOldRole,
        cand.targetRole,
      );
      continue;
    }

    finalCandidates.push(cand);
  }

  // Emit transferablePatch from final atomically safe ops
  const outPalette: BlockStateSpec[] = [makeBlockState("minecraft:air")];
  const outPaletteMap = new Map<string, number>([["minecraft:air", 0]]);
  const internOut = (spec: BlockStateSpec): number => {
    let idx = outPaletteMap.get(spec.stateStr);
    if (idx === undefined) {
      idx = outPalette.length;
      outPalette.push(spec);
      outPaletteMap.set(spec.stateStr, idx);
    }
    return idx;
  };

  const safeOps: CompactPatchOp[] = [];
  for (const cand of finalCandidates) {
    safeOps.push({
      pos: cand.targetPos,
      expectedOldPresence: cand.targetVal.presence,
      ...(cand.targetVal.spec ? { expectedOldStateIdx: internOut(cand.targetVal.spec) } : {}),
      newPresence: cand.effectiveNewPresence,
      ...(cand.transformedNewSpec ? { newStateIdx: internOut(cand.transformedNewSpec) } : {}),
      ...(cand.op.writePolicy ? { writePolicy: cand.op.writePolicy } : {}),
    });
  }

  const transferablePatch: GroupedPatchArtifact = {
    schemaVersion: 1,
    artifactId: `exemplar_transfer_${triple.exemplarId}_${targetSiteIdentity.compositeDigest.slice(0, 8)}_r${d4.rotY}_${d4.mirrorX ? "mx" : "nomx"}_${targetAnchor.x}_${targetAnchor.y}_${targetAnchor.z}`,
    projectId: params.projectId ?? triple.extractedGroupDiff.projectId,
    expectedRevision: params.expectedRevision ?? 0,
    producer: "external_patch",
    baseSiteIdentity: targetSiteIdentity,
    coordinateFrame: {
      origin: { ...targetIr.originalFrame.originalPosition },
      signedSize: { ...targetIr.originalFrame.originalSignedSize },
      negativeShift: { ...targetIr.originalFrame.negativeShift },
    },
    palette: outPalette,
    groups: [
      {
        groupId: outGroupId,
        order: 0,
        description: `Exemplar "${triple.exemplarId}" transfer at (${targetAnchor.x},${targetAnchor.y},${targetAnchor.z}) [rotY=${d4.rotY}, mirrorX=${d4.mirrorX}]`,
        intentKind: "structural_remaster",
        ops: safeOps,
      },
    ],
  };

  const hasCriticalExceptions = exceptions.some((e) => CRITICAL_EXCEPTION_KINDS.has(e.kind));
  const requiresPlayerReview = exceptions.length > 0 || warnings.length > 0;

  const activeKinds = (Object.entries(counts) as [ExemplarExceptionKind, number][])
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k}=${n}`)
    .join(", ");

  const warningSuffix = warnings.length > 0 ? ` (${warnings.length} transparency review warning(s))` : "";
  const summary =
    exceptions.length === 0
      ? `Exemplar "${triple.exemplarId}" transfer at (${targetAnchor.x},${targetAnchor.y},${targetAnchor.z}) [rotY=${d4.rotY}, mirrorX=${d4.mirrorX}]: ${safeOps.length}/${sourceOps.length} ops transferable, 0 exceptions${warningSuffix}.`
      : `Exemplar "${triple.exemplarId}" transfer at (${targetAnchor.x},${targetAnchor.y},${targetAnchor.z}) [rotY=${d4.rotY}, mirrorX=${d4.mirrorX}]: ${safeOps.length}/${sourceOps.length} ops transferable, ${exceptions.length} withheld (${activeKinds})${warningSuffix}.`;

  // --- Wave 4: Architect-Oriented Compact `reconcileBrief` for Asymmetric-Interior Transfers ---
  const tSpan = transformedSize(span, d4);
  const targetBox: Bounds3 = {
    min: { x: targetAnchor.x, y: targetAnchor.y, z: targetAnchor.z },
    max: {
      x: targetAnchor.x + tSpan.x - 1,
      y: targetAnchor.y + tSpan.y - 1,
      z: targetAnchor.z + tSpan.z - 1,
    },
  };

  // 1) Shell Match Summary: ops on the outer envelope (protruding into air or sitting on box exterior perimeter)
  const finalSafeKeySet = new Set(finalCandidates.map((c) => c.targetKey));
  let cleanShellOps = 0;
  let conflictingShellOps = 0;
  for (const op of sourceOps) {
    const localT = transformVoxelPos(op.pos, span, d4);
    const tx = targetAnchor.x + localT.x;
    const ty = targetAnchor.y + localT.y;
    const tz = targetAnchor.z + localT.z;
    const onBoxPerimeter =
      localT.x === 0 ||
      localT.x === tSpan.x - 1 ||
      localT.y === 0 ||
      localT.y === tSpan.y - 1 ||
      localT.z === 0 ||
      localT.z === tSpan.z - 1;
    const isAirPlacement = op.expectedOldPresence === VoxelPresence.AIR;
    if (!onBoxPerimeter && !isAirPlacement) continue;
    if (finalSafeKeySet.has(posKey(tx, ty, tz))) cleanShellOps++;
    else conflictingShellOps++;
  }
  const totalShellOps = cleanShellOps + conflictingShellOps;
  const shellCleanRatio =
    totalShellOps > 0 ? Number((cleanShellOps / totalShellOps).toFixed(3)) : 1;
  const shellMatchSummary: ExemplarShellMatchSummary = {
    cleanShellOps,
    conflictingShellOps,
    totalShellOps,
    shellCleanRatio,
    note:
      conflictingShellOps === 0
        ? `外壳包络 100% 干净匹配（${cleanShellOps}/${totalShellOps} 格无冲突）。`
        : `外壳包络 ${cleanShellOps}/${totalShellOps} 格干净匹配（${(shellCleanRatio * 100).toFixed(0)}%），有 ${conflictingShellOps} 格存在冲突。`,
  };

  // 2) Interior Partition Diff: compare orthogonal solid partitions (depth >= 2) bordering source box vs target box
  const targetPartitions = scanBorderingInteriorPartitions(targetIr, targetBox, snapshot, targetLocks);
  let sourceIrForPartitions: CanonicalVoxelIR | null = params.sourceBeforeIr ?? null;
  if (!sourceIrForPartitions) {
    const srcB = triple.targetSelectionBounds;
    const fitsTarget =
      inIrBounds(srcB.min.x, srcB.min.y, srcB.min.z, targetIr.size) &&
      inIrBounds(srcB.max.x, srcB.max.y, srcB.max.z, targetIr.size);
    const srcId = triple.extractedGroupDiff.baseSiteIdentity;
    const sameBuildFrame =
      triple.beforeSiteDigest === targetSiteIdentity.compositeDigest ||
      (srcId.geometryHash === targetSiteIdentity.geometryHash &&
        srcId.sidecarHash === targetSiteIdentity.sidecarHash) ||
      (srcId.sourceFileSha256 === targetSiteIdentity.sourceFileSha256 &&
        vec3Eq(srcId.frameSignedSize, targetIr.originalFrame.originalSignedSize)) ||
      (vec3Eq(srcId.frameOrigin, targetSiteIdentity.frameOrigin) &&
        vec3Eq(srcId.frameSignedSize, targetSiteIdentity.frameSignedSize) &&
        srcId.dataVersion === targetSiteIdentity.dataVersion);
    if (fitsTarget && sameBuildFrame) {
      sourceIrForPartitions = targetIr;
    }
  }

  const partKey = (p: InteriorPartitionFeature) => `${p.borderSide}:${p.axis}:${p.coord}`;
  const inSourceOnly: InteriorPartitionFeature[] = [];
  const inTargetOnly: InteriorPartitionFeature[] = [];
  const sharedPartitions: InteriorPartitionFeature[] = [];

  if (sourceIrForPartitions) {
    const srcBox = triple.targetSelectionBounds;
    const rawSourcePartitions = scanBorderingInteriorPartitions(sourceIrForPartitions, srcBox, snapshot);
    const mappedSourceByKey = new Map<string, InteriorPartitionFeature>();
    for (const sp of rawSourcePartitions) {
      const mappedSide = transformHorizontalDir(sp.borderSide, d4);
      const relSample: Vec3 =
        sp.axis === "z"
          ? { x: 0, y: Math.max(0, sp.yRange[0] - srcBox.min.y), z: sp.coord - srcBox.min.z }
          : { x: sp.coord - srcBox.min.x, y: Math.max(0, sp.yRange[0] - srcBox.min.y), z: 0 };
      const mappedLocal = transformVoxelPos(relSample, span, d4);
      const mappedAxis: "x" | "z" =
        d4.rotY === 90 || d4.rotY === 270 ? (sp.axis === "z" ? "x" : "z") : sp.axis;
      const mappedCoord =
        mappedAxis === "z" ? targetAnchor.z + mappedLocal.z : targetAnchor.x + mappedLocal.x;
      const mappedYMin = targetAnchor.y + (sp.yRange[0] - srcBox.min.y);
      const mappedYMax = targetAnchor.y + (sp.yRange[1] - srcBox.min.y);
      const mapped: InteriorPartitionFeature = {
        axis: mappedAxis,
        coord: mappedCoord,
        borderSide: mappedSide,
        yRange: [mappedYMin, mappedYMax],
        depthBlocks: sp.depthBlocks,
        hasLockedVoxels: false,
      };
      mappedSourceByKey.set(partKey(mapped), mapped);
    }

    const targetByKey = new Map<string, InteriorPartitionFeature>(targetPartitions.map((tp) => [partKey(tp), tp]));
    for (const [k, tp] of targetByKey.entries()) {
      if (mappedSourceByKey.has(k)) sharedPartitions.push(tp);
      else inTargetOnly.push(tp);
    }
    for (const [k, sp] of mappedSourceByKey.entries()) {
      if (!targetByKey.has(k)) inSourceOnly.push(sp);
    }
  } else {
    inTargetOnly.push(...targetPartitions);
  }

  const fmtPart = (p: InteriorPartitionFeature) =>
    `${p.axis.toUpperCase()}=${p.coord}(${p.borderSide},Y=${p.yRange[0]}..${p.yRange[1]}${p.hasLockedVoxels ? ",含锁" : ""})`;
  const interiorPartitionDiff: ExemplarInteriorPartitionDiff = {
    sourceScanned: sourceIrForPartitions !== null,
    inSourceOnly,
    inTargetOnly,
    shared: sharedPartitions,
    summary:
      inSourceOnly.length === 0 && inTargetOnly.length === 0
        ? `源侧与目标侧邻接室内隔墙完全一致（共用 ${sharedPartitions.length} 道）。`
        : `隔墙差异：目标侧多出 [${inTargetOnly.map(fmtPart).join(", ") || "无"}]，源侧独有 [${inSourceOnly.map(fmtPart).join(", ") || "无"}]，共用 ${sharedPartitions.length} 道。`,
  };

  // 3) Target Lock Groups by Feature: group target locks inside targetBox (+ locked exceptions) by (level, reason, yBand)
  interface LockBucket {
    readonly level: string;
    readonly reason: string;
    minY: number;
    maxY: number;
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
    count: number;
  }
  const lockPointsByKey = new Map<string, Array<{ x: number; y: number; z: number }>>();
  const seenLockIdx = new Set<number>();
  const collectLockAt = (x: number, y: number, z: number) => {
    if (!inIrBounds(x, y, z, targetIr.size)) return;
    const idx = voxelIndex(x, y, z, targetIr.size);
    if (seenLockIdx.has(idx)) return;
    const code = targetLocks.permissionMask[idx]!;
    if (code === PermissionCode.GREEN) return;
    seenLockIdx.add(idx);
    const level = levelNameFromCode(code);
    const reason = targetLocks.lockReasons.get(idx) ?? level;
    const k = `${level}::${reason}`;
    let list = lockPointsByKey.get(k);
    if (!list) {
      list = [];
      lockPointsByKey.set(k, list);
    }
    list.push({ x, y, z });
  };
  const scanMinX = Math.max(0, targetBox.min.x);
  const scanMaxX = Math.min(targetIr.size.x - 1, targetBox.max.x);
  const scanMinY = Math.max(0, targetBox.min.y);
  const scanMaxY = Math.min(targetIr.size.y - 1, targetBox.max.y);
  const scanMinZ = Math.max(0, targetBox.min.z);
  const scanMaxZ = Math.min(targetIr.size.z - 1, targetBox.max.z);
  for (let y = scanMinY; y <= scanMaxY; y++) {
    for (let z = scanMinZ; z <= scanMaxZ; z++) {
      for (let x = scanMinX; x <= scanMaxX; x++) {
        collectLockAt(x, y, z);
      }
    }
  }
  for (const ex of exceptions) {
    if (ex.kind === "locked_mechanism_or_entity") {
      collectLockAt(ex.targetPos.x, ex.targetPos.y, ex.targetPos.z);
    }
  }

  const lockBuckets: LockBucket[] = [];
  for (const [key, pts] of lockPointsByKey.entries()) {
    const sep = key.indexOf("::");
    const level = key.slice(0, sep);
    const reason = key.slice(sep + 2);
    pts.sort((a, b) => a.y - b.y || a.z - b.z || a.x - b.x);
    // Split into contiguous yBands (gap > 2 splits upper/lower deck locks cleanly)
    let cur: LockBucket | null = null;
    for (const p of pts) {
      if (!cur || p.y > cur.maxY + 2) {
        cur = {
          level,
          reason,
          minY: p.y,
          maxY: p.y,
          minX: p.x,
          maxX: p.x,
          minZ: p.z,
          maxZ: p.z,
          count: 1,
        };
        lockBuckets.push(cur);
      } else {
        cur.count++;
        if (p.y > cur.maxY) cur.maxY = p.y;
        if (p.x < cur.minX) cur.minX = p.x;
        if (p.x > cur.maxX) cur.maxX = p.x;
        if (p.z < cur.minZ) cur.minZ = p.z;
        if (p.z > cur.maxZ) cur.maxZ = p.z;
      }
    }
  }

  const LOCK_SEV_ORDER: Readonly<Record<string, number>> = {
    RED: 0,
    READONLY: 1,
    YELLOW: 2,
    ORANGE_RESKIN: 3,
    CUSTOM_STATE: 4,
  };
  lockBuckets.sort(
    (a, b) =>
      (LOCK_SEV_ORDER[a.level] ?? 9) - (LOCK_SEV_ORDER[b.level] ?? 9) ||
      b.count - a.count ||
      a.minY - b.minY ||
      a.reason.localeCompare(b.reason),
  );
  const lockGroupsByFeature: ExemplarLockFeatureGroup[] = lockBuckets.slice(0, 24).map((b) => ({
    reason: b.reason,
    level: b.level,
    yBand: [b.minY, b.maxY],
    count: b.count,
    bounds: {
      min: { x: b.minX, y: b.minY, z: b.minZ },
      max: { x: b.maxX, y: b.maxY, z: b.maxZ },
    },
    humanLabel: buildLockGroupHumanLabel(b.level, b.reason),
  }));

  const hasAsymmetricPartitions =
    sourceIrForPartitions !== null && (inSourceOnly.length > 0 || inTargetOnly.length > 0);
  const transferRatio = sourceOps.length > 0 ? safeOps.length / sourceOps.length : 1;
  const recommendedStrategy: ExemplarRecommendedStrategy =
    hasAsymmetricPartitions ||
    exceptions.length >= 6 ||
    (hasCriticalExceptions && transferRatio < 0.85) ||
    (lockGroupsByFeature.length >= 3 && exceptions.length > 0)
      ? "parametric_script"
      : "apply_patch";
  const strategyRationale =
    recommendedStrategy === "parametric_script"
      ? hasAsymmetricPartitions
        ? `目标侧存在室内隔墙不对称（${interiorPartitionDiff.summary}），建议基于本简报编写参数化脚本，外壳直接镜像复用、隔墙位收口为实心分界肋。`
        : `目标侧存在 ${exceptions.length} 处例外（涉及 ${lockGroupsByFeature.length} 组锁区），建议改用参数化脚本按功能区语义重组，避免机械扣留形成夹层。`
      : `外壳与内部约束高度一致（${safeOps.length}/${sourceOps.length} 格可直接迁移），可直接应用自动生成的补丁。`;

  const reconcileBrief: ExemplarReconcileBrief = {
    shellMatchSummary,
    interiorPartitionDiff,
    lockGroupsByFeature,
    recommendedStrategy,
    strategyRationale,
  };

  return {
    exemplarId: triple.exemplarId,
    groupId: outGroupId,
    targetAnchor: { ...targetAnchor },
    transformD4: { ...d4 },
    transferablePatch,
    exceptions,
    warnings,
    exceptionCountsByKind: counts,
    totalSourceOps: sourceOps.length,
    appliedOpCount: safeOps.length,
    skippedByExceptionCount: exceptions.length,
    hasCriticalExceptions,
    requiresPlayerReview,
    reconcileBrief,
    summary,
  };
}
