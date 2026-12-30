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
  type Size3,
  type TransformD4,
  type Vec3,
  type VoxelPresenceValue,
} from "@renoblock/contracts";
import {
  getBlockPhysics,
  loadMc12111Snapshot,
  transformBlockStateD4,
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

export interface ExemplarTransferException {
  readonly kind: ExemplarExceptionKind;
  readonly sourceRelativePos: Vec3;
  readonly targetPos: Vec3;
  readonly plannedPresence: VoxelPresenceValue;
  readonly plannedStateStr: string | null;
  readonly targetCurrentPresence: VoxelPresenceValue | null;
  readonly targetCurrentStateStr: string | null;
  readonly reason: string;
}

export interface ExemplarTransferPlan {
  readonly exemplarId: string;
  readonly groupId: string;
  readonly targetAnchor: Vec3;
  readonly transformD4: TransformD4;
  readonly transferablePatch: GroupedPatchArtifact;
  readonly exceptions: readonly ExemplarTransferException[];
  readonly exceptionCountsByKind: Readonly<Record<ExemplarExceptionKind, number>>;
  readonly totalSourceOps: number;
  readonly appliedOpCount: number;
  readonly skippedByExceptionCount: number;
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
  readonly sourceFileSha256?: string;
  readonly dimensionId?: DimensionId;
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
    if (spec && spec.blockId !== "minecraft:air") {
      return { presence: VoxelPresence.BLOCK, spec };
    }
    return { presence: VoxelPresence.AIR, spec: null };
  }
  return { presence: pres, spec: null };
}

function isFullSolidOpaqueBlock(spec: BlockStateSpec | null, snapshot: McVersionSnapshot): boolean {
  if (!spec) return false;
  const id = spec.blockId;
  if (
    id === "minecraft:air" ||
    id === "minecraft:glass" ||
    id === "minecraft:tinted_glass" ||
    id.endsWith("_stained_glass") ||
    id.endsWith("_pane") ||
    id === "minecraft:iron_bars" ||
    id.endsWith("_stairs") ||
    id.endsWith("_slab") ||
    id.endsWith("_door") ||
    id.endsWith("_trapdoor") ||
    id.endsWith("_fence") ||
    id.endsWith("_fence_gate") ||
    id.endsWith("_wall") ||
    id.endsWith("_leaves")
  ) {
    return false;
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

function isDoorCellPassable(
  presence: VoxelPresenceValue,
  spec: BlockStateSpec | null,
  dyOffset: 0 | 1,
  snapshot: McVersionSnapshot,
): boolean {
  if (presence !== VoxelPresence.BLOCK || !spec) return true;
  const id = spec.blockId;
  if (isThinBarrierBlock(id) || id.endsWith("_stairs") || id.endsWith("_slab")) return false;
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
 * Room-enclosure barrier predicate for 2D horizontal exterior-air flood-fill at layer Y:
 * blocks exterior air from leaking indoors through walls, doors, glass, panes, stairs, slabs, or fences.
 */
function isRoomEnclosureBarrier(ir: CanonicalVoxelIR, x: number, y: number, z: number, snapshot: McVersionSnapshot): boolean {
  const v = readNormalizedVoxel(ir, x, y, z);
  if (v.presence !== VoxelPresence.BLOCK || !v.spec) return false;
  const id = v.spec.blockId;
  if (
    isThinBarrierBlock(id) ||
    id.endsWith("_door") ||
    id.endsWith("_fence_gate") ||
    id.endsWith("_stairs") ||
    id.endsWith("_slab") ||
    id.endsWith("_trapdoor")
  ) {
    return true;
  }
  const phys = getBlockPhysics(snapshot, v.spec);
  return phys.occludes || phys.isFaceSturdySide || phys.isFaceSturdyUp;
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

/**
 * Plans a D4-transformed transfer of an `ExemplarTransferTriple` onto `targetIr` at `targetAnchor`.
 * Automatically withholds unsafe or incompatible ops into `exceptions` in strict priority order
 * instead of blindly overwriting locks, entities, door headroom, thin shared partitions, or mismatched geometry.
 */
export function planExemplarTransfer(params: PlanExemplarTransferParams): ExemplarTransferPlan {
  const { targetIr, targetLocks, triple, targetAnchor } = params;
  const snapshot = params.snapshot ?? loadMc12111Snapshot();
  const d4: TransformD4 = params.transformD4 ?? { rotY: 0, mirrorX: false };
  const outGroupId = params.groupId ?? `exemplar_transfer/${triple.exemplarId}`;

  const vol = targetIr.size.x * targetIr.size.y * targetIr.size.z;
  if (targetLocks.permissionMask.length !== vol) {
    throw new RangeError(
      `targetLocks.permissionMask length (${targetLocks.permissionMask.length}) does not match targetIr volume (${vol})`,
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

  // Lazy per-Y 2D horizontal exterior-air flood-fill cache (1 = reaches schematic horizontal perimeter, 0 = interior/barrier).
  const exteriorLayerCache = new Map<number, Uint8Array>();
  const getExteriorLayer = (y: number): Uint8Array => {
    const cached = exteriorLayerCache.get(y);
    if (cached) return cached;
    const sx = targetIr.size.x;
    const sz = targetIr.size.z;
    const layer = new Uint8Array(sx * sz);
    const queue = new Int32Array(sx * sz);
    let qh = 0;
    let qt = 0;

    const tryEnqueue = (x: number, z: number) => {
      const li = z * sx + x;
      if (layer[li] === 1) return;
      if (isRoomEnclosureBarrier(targetIr, x, y, z, snapshot)) return;
      layer[li] = 1;
      queue[qt++] = li;
    };

    for (let x = 0; x < sx; x++) {
      tryEnqueue(x, 0);
      tryEnqueue(x, sz - 1);
    }
    for (let z = 0; z < sz; z++) {
      tryEnqueue(0, z);
      tryEnqueue(sx - 1, z);
    }

    while (qh < qt) {
      const cur = queue[qh++]!;
      const cz = Math.floor(cur / sx);
      const cx = cur - cz * sx;
      for (const [dx, dz] of HORIZ4) {
        const nx = cx + dx;
        const nz = cz + dz;
        if (nx < 0 || nz < 0 || nx >= sx || nz >= sz) continue;
        tryEnqueue(nx, nz);
      }
    }
    exteriorLayerCache.set(y, layer);
    return layer;
  };

  const isOpenNonSolidTarget = (x: number, y: number, z: number): boolean => {
    if (!inIrBounds(x, y, z, targetIr.size)) return false;
    const v = readNormalizedVoxel(targetIr, x, y, z);
    if (v.presence !== VoxelPresence.BLOCK || !v.spec) return true;
    return !isFullSolidOpaqueBlock(v.spec, snapshot);
  };

  const isSideInteriorOrLocked = (x: number, y: number, z: number): { readonly interior: boolean; readonly locked: boolean } => {
    if (!inIrBounds(x, y, z, targetIr.size)) return { interior: false, locked: false };
    const idx = voxelIndex(x, y, z, targetIr.size);
    const locked = targetLocks.permissionMask[idx]! >= PermissionCode.READONLY;
    const extLayer = getExteriorLayer(y);
    const interior = extLayer[z * targetIr.size.x + x] === 0;
    return { interior, locked };
  };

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

      // Candidate adjacent door at same Y (either lower or upper half) or lower half at ty - 1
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

      // If the planned block is passable in this doorway slot, it does not block headroom/passage.
      if (isDoorCellPassable(VoxelPresence.BLOCK, newSpec, dyOffset, snapshot)) continue;

      // Only flag doorway cells that are actually clear in targetIr (prevents false hits on solid wall jambs).
      if (!isDoorCellPassable(targetVal.presence, targetVal.spec, dyOffset, snapshot)) continue;

      // Direction vector FROM door TO (tx, ty, tz) is (-dx, -dz).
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
        // Allow perpendicular passage check only for open sideways doors or when both primary facing sides are obstructed.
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

  const checkThinSharedWallBreach = (
    tx: number,
    ty: number,
    tz: number,
    targetVal: NormalizedVoxel,
    newPresence: VoxelPresenceValue,
    newSpec: BlockStateSpec | null,
  ): string | null => {
    if (targetVal.presence !== VoxelPresence.BLOCK || !isFullSolidOpaqueBlock(targetVal.spec, snapshot)) {
      return null;
    }
    const breachesSolidity =
      newPresence === VoxelPresence.AIR ||
      (newPresence === VoxelPresence.BLOCK && !isFullSolidOpaqueBlock(newSpec, snapshot));
    if (!breachesSolidity) return null;

    const axes: readonly (readonly [string, number, number])[] = [
      ["x", 1, 0],
      ["z", 0, 1],
    ];
    for (const [axisName, ax, az] of axes) {
      const sideAMatch = isOpenNonSolidTarget(tx - ax, ty, tz - az);
      const sideBMatch = isOpenNonSolidTarget(tx + ax, ty, tz + az);
      if (!sideAMatch || !sideBMatch) continue;

      const sideA = isSideInteriorOrLocked(tx - ax, ty, tz - az);
      const sideB = isSideInteriorOrLocked(tx + ax, ty, tz + az);

      if (sideA.locked || sideB.locked) {
        return `thin_1block_${axisName}_partition_protects_locked_neighbor`;
      }
      if (sideA.interior && sideB.interior) {
        return `thin_1block_${axisName}_partition_separates_distinct_interior_rooms`;
      }
    }
    return null;
  };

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
  const exceptions: ExemplarTransferException[] = [];
  const counts: Record<ExemplarExceptionKind, number> = {
    locked_mechanism_or_entity: 0,
    do_not_copy_zone: 0,
    thin_shared_wall_breach: 0,
    door_headroom_blocked: 0,
    entity_surface_overlap: 0,
    out_of_bounds: 0,
    incompatible_host_geometry: 0,
  };

  const recordException = (
    kind: ExemplarExceptionKind,
    sourceRelativePos: Vec3,
    targetPos: Vec3,
    plannedPresence: VoxelPresenceValue,
    plannedStateStr: string | null,
    targetCurrentPresence: VoxelPresenceValue | null,
    targetCurrentStateStr: string | null,
    reason: string,
  ) => {
    counts[kind]++;
    exceptions.push({
      kind,
      sourceRelativePos,
      targetPos,
      plannedPresence,
      plannedStateStr,
      targetCurrentPresence,
      targetCurrentStateStr,
      reason,
    });
  };

  for (const op of sourceOps) {
    const localTransformed = transformVoxelPos(op.pos, span, d4);
    const tx = targetAnchor.x + localTransformed.x;
    const ty = targetAnchor.y + localTransformed.y;
    const tz = targetAnchor.z + localTransformed.z;
    const targetPos: Vec3 = { x: tx, y: ty, z: tz };
    const sourceRelPos: Vec3 = { x: op.pos.x, y: op.pos.y, z: op.pos.z };

    let transformedNewSpec: BlockStateSpec | null = null;
    let effectiveNewPresence: VoxelPresenceValue = op.newPresence;
    if (op.newPresence === VoxelPresence.BLOCK && op.newStateIdx !== undefined) {
      const rawSpec = triple.extractedGroupDiff.palette[op.newStateIdx];
      if (rawSpec && rawSpec.blockId !== "minecraft:air") {
        transformedNewSpec = transformBlockStateD4(rawSpec, d4);
      } else {
        effectiveNewPresence = VoxelPresence.AIR;
      }
    } else if (op.newPresence === VoxelPresence.BLOCK) {
      effectiveNewPresence = VoxelPresence.AIR;
    }

    const plannedStateStr = transformedNewSpec ? transformedNewSpec.stateStr : null;
    const placesNonAir =
      effectiveNewPresence === VoxelPresence.BLOCK &&
      transformedNewSpec !== null &&
      !getBlockPhysics(snapshot, transformedNewSpec).isAir;

    // Priority 1: out_of_bounds
    if (!inIrBounds(tx, ty, tz, targetIr.size)) {
      recordException(
        "out_of_bounds",
        sourceRelPos,
        targetPos,
        effectiveNewPresence,
        plannedStateStr,
        null,
        null,
        `target_(${tx},${ty},${tz})_outside_bounds_(${targetIr.size.x}x${targetIr.size.y}x${targetIr.size.z})`,
      );
      continue;
    }

    const targetVal = readNormalizedVoxel(targetIr, tx, ty, tz);
    const targetStateStr = targetVal.spec ? targetVal.spec.stateStr : null;

    // Priority 2: do_not_copy_zone
    if (isInsideAnyBounds(tx, ty, tz, params.targetDoNotCopyBounds)) {
      recordException(
        "do_not_copy_zone",
        sourceRelPos,
        targetPos,
        effectiveNewPresence,
        plannedStateStr,
        targetVal.presence,
        targetStateStr,
        "target_inside_do_not_copy_bounds",
      );
      continue;
    }

    const tIdx = voxelIndex(tx, ty, tz, targetIr.size);
    const perm = targetLocks.permissionMask[tIdx]!;
    const lockReason = targetLocks.lockReasons.get(tIdx);
    const entId = entityOccupiedByKey.get(posKey(tx, ty, tz));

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
      recordException(
        "entity_surface_overlap",
        sourceRelPos,
        targetPos,
        effectiveNewPresence,
        plannedStateStr,
        targetVal.presence,
        targetStateStr,
        `places_${transformedNewSpec!.blockId}_onto_occupied_${entId}_footprint`,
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
      recordException(
        "locked_mechanism_or_entity",
        sourceRelPos,
        targetPos,
        effectiveNewPresence,
        plannedStateStr,
        targetVal.presence,
        targetStateStr,
        lockDetail,
      );
      continue;
    }

    // Priority 4: entity_surface_overlap (safety catch when entity exists on an ORANGE_RESKIN or unlocked cell)
    if (placesNonAir && entId !== undefined) {
      recordException(
        "entity_surface_overlap",
        sourceRelPos,
        targetPos,
        effectiveNewPresence,
        plannedStateStr,
        targetVal.presence,
        targetStateStr,
        `places_${transformedNewSpec!.blockId}_onto_occupied_${entId}_footprint`,
      );
      continue;
    }

    // Priority 5: door_headroom_blocked
    if (placesNonAir && transformedNewSpec) {
      const doorReason = checkDoorHeadroomBlocked(tx, ty, tz, transformedNewSpec);
      if (doorReason !== null) {
        recordException(
          "door_headroom_blocked",
          sourceRelPos,
          targetPos,
          effectiveNewPresence,
          plannedStateStr,
          targetVal.presence,
          targetStateStr,
          doorReason,
        );
        continue;
      }
    }

    // Priority 6: thin_shared_wall_breach
    const thinWallReason = checkThinSharedWallBreach(tx, ty, tz, targetVal, effectiveNewPresence, transformedNewSpec);
    if (thinWallReason !== null) {
      recordException(
        "thin_shared_wall_breach",
        sourceRelPos,
        targetPos,
        effectiveNewPresence,
        plannedStateStr,
        targetVal.presence,
        targetStateStr,
        thinWallReason,
      );
      continue;
    }

    // Priority 7: incompatible_host_geometry
    if (op.expectedOldPresence === VoxelPresence.BLOCK && targetVal.presence !== VoxelPresence.BLOCK) {
      recordException(
        "incompatible_host_geometry",
        sourceRelPos,
        targetPos,
        effectiveNewPresence,
        plannedStateStr,
        targetVal.presence,
        targetStateStr,
        "expected_host_block_but_target_is_air",
      );
      continue;
    }
    if (op.expectedOldPresence === VoxelPresence.AIR && targetVal.presence === VoxelPresence.BLOCK) {
      recordException(
        "incompatible_host_geometry",
        sourceRelPos,
        targetPos,
        effectiveNewPresence,
        plannedStateStr,
        targetVal.presence,
        targetStateStr,
        `expected_host_air_but_target_is_${targetVal.spec?.blockId ?? "block"}`,
      );
      continue;
    }

    // Op passed all 7 checks — emit into transferablePatch!
    safeOps.push({
      pos: targetPos,
      expectedOldPresence: targetVal.presence,
      ...(targetVal.spec ? { expectedOldStateIdx: internOut(targetVal.spec) } : {}),
      newPresence: effectiveNewPresence,
      ...(transformedNewSpec ? { newStateIdx: internOut(transformedNewSpec) } : {}),
      ...(op.writePolicy ? { writePolicy: op.writePolicy } : {}),
    });
  }

  const targetSiteIdentity = computeSiteIdentityDigest(
    targetIr,
    params.sourceFileSha256 ?? `transfer:${triple.exemplarId}`,
    params.dimensionId,
  );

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

  const activeKinds = (Object.entries(counts) as [ExemplarExceptionKind, number][])
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k}=${n}`)
    .join(", ");

  const summary =
    exceptions.length === 0
      ? `Exemplar "${triple.exemplarId}" transfer at (${targetAnchor.x},${targetAnchor.y},${targetAnchor.z}) [rotY=${d4.rotY}, mirrorX=${d4.mirrorX}]: ${safeOps.length}/${sourceOps.length} ops transferable, 0 exceptions.`
      : `Exemplar "${triple.exemplarId}" transfer at (${targetAnchor.x},${targetAnchor.y},${targetAnchor.z}) [rotY=${d4.rotY}, mirrorX=${d4.mirrorX}]: ${safeOps.length}/${sourceOps.length} ops transferable, ${exceptions.length} withheld (${activeKinds}).`;

  return {
    exemplarId: triple.exemplarId,
    groupId: outGroupId,
    targetAnchor: { ...targetAnchor },
    transformD4: { ...d4 },
    transferablePatch,
    exceptions,
    exceptionCountsByKind: counts,
    totalSourceOps: sourceOps.length,
    appliedOpCount: safeOps.length,
    skippedByExceptionCount: exceptions.length,
    summary,
  };
}
