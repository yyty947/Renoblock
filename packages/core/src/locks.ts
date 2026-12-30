import crypto from "node:crypto";
import {
  coordsFromIndex,
  PermissionCode,
  posKey,
  voxelIndex,
  VoxelPresence,
  type BaseAnalysisSnapshot,
  type BuildProfile,
  type CanonicalVoxelIR,
  type CardinalDir,
  type DefectFingerprint,
  type DesensitizedEntityMeta,
  type DimensionId,
  type PalettePolicy,
  type PermissionCodeValue,
  type ProjectVersionPair,
  type RawNbtSidecar,
  type SiteIdentityDigest,
  type SpatialIntentPin,
  type Vec3,
} from "@renoblock/contracts";
import { getBlockPhysics, loadMc12111Snapshot, type McVersionSnapshot } from "@renoblock/io";
import { extractHardFactSkeleton } from "./skeleton.js";

const DIRS6: readonly [number, number, number][] = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
];

const HORIZ4: readonly [number, number][] = [[1, 0], [-1, 0], [0, 1], [0, -1]];

const DIR_VEC: Readonly<Record<CardinalDir, readonly [number, number, number]>> = {
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
  up: [0, 1, 0],
  down: [0, -1, 0],
};

export function isRedstoneComponent(blockId: string): boolean {
  if (!blockId.startsWith("minecraft:")) return false;
  return (
    blockId === "minecraft:redstone_wire" ||
    blockId === "minecraft:repeater" ||
    blockId === "minecraft:comparator" ||
    blockId === "minecraft:redstone_torch" ||
    blockId === "minecraft:redstone_wall_torch" ||
    blockId === "minecraft:observer" ||
    blockId === "minecraft:piston" ||
    blockId === "minecraft:sticky_piston" ||
    blockId === "minecraft:piston_head" ||
    blockId === "minecraft:moving_piston" ||
    blockId === "minecraft:hopper" ||
    blockId === "minecraft:dispenser" ||
    blockId === "minecraft:dropper" ||
    blockId === "minecraft:crafter" ||
    blockId === "minecraft:redstone_lamp" ||
    blockId === "minecraft:redstone_block" ||
    blockId === "minecraft:target" ||
    blockId === "minecraft:note_block" ||
    blockId === "minecraft:tnt" ||
    blockId === "minecraft:daylight_detector" ||
    blockId === "minecraft:tripwire_hook" ||
    blockId === "minecraft:tripwire" ||
    blockId === "minecraft:lever" ||
    blockId === "minecraft:jukebox" ||
    blockId === "minecraft:lectern" ||
    blockId.includes("copper_bulb") ||
    blockId.includes("sculk_sensor") ||
    blockId === "minecraft:powered_rail" ||
    blockId === "minecraft:detector_rail" ||
    blockId === "minecraft:activator_rail" ||
    blockId.endsWith("_button") ||
    blockId.endsWith("_pressure_plate")
  );
}

export function isOrdinaryRail(blockId: string): boolean {
  return blockId === "minecraft:rail";
}

const RAIL_SLOPE_BACKING_DIR: Readonly<Record<string, readonly [number, number]>> = {
  ascending_north: [0, -1],
  ascending_south: [0, 1],
  ascending_east: [1, 0],
  ascending_west: [-1, 0],
};

const RAIL_CONN_12: readonly (readonly [number, number, number])[] = [
  [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1],
  [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1],
  [1, -1, 0], [-1, -1, 0], [0, -1, 1], [0, -1, -1],
];

const RAIL_SLOPE_8: readonly (readonly [number, number, number])[] = [
  [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1],
  [1, -1, 0], [-1, -1, 0], [0, -1, 1], [0, -1, -1],
];

export function isProtectedFunctionalBlock(blockId: string): boolean {
  return (
    blockId === "minecraft:chest" ||
    blockId === "minecraft:trapped_chest" ||
    blockId === "minecraft:ender_chest" ||
    blockId === "minecraft:barrel" ||
    blockId === "minecraft:furnace" ||
    blockId === "minecraft:blast_furnace" ||
    blockId === "minecraft:smoker" ||
    blockId === "minecraft:enchanting_table" ||
    blockId === "minecraft:brewing_stand" ||
    blockId === "minecraft:anvil" ||
    blockId === "minecraft:chipped_anvil" ||
    blockId === "minecraft:damaged_anvil" ||
    blockId === "minecraft:beacon" ||
    blockId === "minecraft:respawn_anchor" ||
    blockId === "minecraft:lodestone" ||
    blockId === "minecraft:nether_portal" ||
    blockId === "minecraft:end_portal" ||
    blockId === "minecraft:end_portal_frame" ||
    blockId.endsWith("_bed") ||
    blockId.endsWith("shulker_box") ||
    blockId.endsWith("_sign")
  );
}

function isCropBlock(blockId: string): boolean {
  return (
    blockId === "minecraft:wheat" ||
    blockId === "minecraft:carrots" ||
    blockId === "minecraft:potatoes" ||
    blockId === "minecraft:beetroots" ||
    blockId === "minecraft:nether_wart" ||
    blockId === "minecraft:melon_stem" ||
    blockId === "minecraft:pumpkin_stem" ||
    blockId === "minecraft:attached_melon_stem" ||
    blockId === "minecraft:attached_pumpkin_stem" ||
    blockId === "minecraft:torchflower_crop" ||
    blockId === "minecraft:pitcher_crop" ||
    blockId === "minecraft:sweet_berry_bush"
  );
}

function isAntiStickBlock(blockId: string): boolean {
  return (
    blockId === "minecraft:obsidian" ||
    blockId === "minecraft:crying_obsidian" ||
    blockId === "minecraft:bedrock" ||
    blockId === "minecraft:reinforced_deepslate" ||
    blockId.endsWith("_glazed_terracotta") ||
    isProtectedFunctionalBlock(blockId)
  );
}

function isGravityOrHazardBlock(blockId: string): boolean {
  return (
    blockId === "minecraft:sand" ||
    blockId === "minecraft:red_sand" ||
    blockId === "minecraft:gravel" ||
    blockId.endsWith("_concrete_powder") ||
    blockId === "minecraft:soul_sand" ||
    blockId === "minecraft:magma_block" ||
    blockId === "minecraft:tnt" ||
    blockId === "minecraft:slime_block" ||
    blockId === "minecraft:honey_block" ||
    blockId === "minecraft:ice" ||
    blockId === "minecraft:packed_ice" ||
    blockId === "minecraft:blue_ice" ||
    blockId === "minecraft:frosted_ice" ||
    blockId === "minecraft:powder_snow" ||
    blockId === "minecraft:sponge" ||
    blockId === "minecraft:wet_sponge" ||
    blockId === "minecraft:farmland" ||
    blockId === "minecraft:dirt_path" ||
    blockId.includes("sculk")
  );
}

const NON_MOVABLE_OR_DESTROY_ON_PUSH = new Set<string>([
  "minecraft:pumpkin",
  "minecraft:carved_pumpkin",
  "minecraft:jack_o_lantern",
  "minecraft:melon",
  "minecraft:spawner",
  "minecraft:budding_amethyst",
  "minecraft:barrier",
  "minecraft:light",
  "minecraft:structure_block",
  "minecraft:command_block",
  "minecraft:chain_command_block",
  "minecraft:repeating_command_block",
  "minecraft:jigsaw",
  "minecraft:end_portal_frame",
  "minecraft:trial_spawner",
  "minecraft:vault",
  "minecraft:reinforced_deepslate",
  "minecraft:obsidian",
  "minecraft:crying_obsidian",
  "minecraft:bedrock",
  "minecraft:lodestone",
  "minecraft:respawn_anchor",
  "minecraft:beehive",
  "minecraft:bee_nest",
  "minecraft:crafter",
  "minecraft:heavy_core",
]);

export const PROTECTED_SPECIAL_BLOCK_IDS: ReadonlySet<string> = new Set<string>([
  "minecraft:command_block",
  "minecraft:chain_command_block",
  "minecraft:repeating_command_block",
  "minecraft:structure_block",
  "minecraft:jigsaw",
  "minecraft:barrier",
  "minecraft:light",
]);

export function isProtectedSpecialBlock(blockId: string): boolean {
  return PROTECTED_SPECIAL_BLOCK_IDS.has(blockId);
}

/** Complete 1.21.11 vanilla painting variant dimensions [width, height] (all 48 variants). */
export const PAINTING_VARIANT_DIMS: Readonly<Record<string, readonly [number, number]>> = {
  kebab: [1, 1], aztec: [1, 1], alban: [1, 1], aztec2: [1, 1], bomb: [1, 1], plant: [1, 1], wasteland: [1, 1], meditative: [1, 1],
  pool: [2, 1], courbet: [2, 1], sea: [2, 1], sunset: [2, 1], creebet: [2, 1],
  wanderer: [1, 2], graham: [1, 2], prairie_ride: [1, 2],
  match: [2, 2], bust: [2, 2], stage: [2, 2], void: [2, 2], skull_and_roses: [2, 2], wither: [2, 2],
  baroque: [2, 2], humble: [2, 2], earth: [2, 2], wind: [2, 2], water: [2, 2], fire: [2, 2],
  bouquet: [3, 3], cavebird: [3, 3], cotan: [3, 3], endboss: [3, 3], fern: [3, 3], owlemons: [3, 3],
  sunflowers: [3, 3], tides: [3, 3], backyard: [3, 4], pond: [3, 4],
  fighters: [4, 2], changing: [4, 2], finding: [4, 2], lowmist: [4, 2], passage: [4, 2],
  skeleton: [4, 3], donkey_kong: [4, 3], pointer: [4, 4], pigscene: [4, 4], burning_skull: [4, 4], orb: [4, 4], unpacked: [4, 4],
};

/**
 * Returns every occupied face-air voxel for a hanging entity (`painting`, `item_frame`, `glow_item_frame`).
 * Matches MC Java painting footprint along `facing.rotateYCCW()` and `start = -floor((dim - 1) / 2)`.
 */
export function getHangingEntityFootprint(ent: {
  readonly meta: DesensitizedEntityMeta;
  readonly rawNbt: unknown;
}): Vec3[] {
  const ap = ent.meta.anchor.pos;
  const id = ent.meta.id;
  const facing = ent.meta.facing;
  if (id !== "minecraft:painting" || !facing || facing === "up" || facing === "down") {
    return [{ x: ap.x, y: ap.y, z: ap.z }];
  }

  let pw = 1;
  let ph = 1;
  const raw = ent.rawNbt && typeof ent.rawNbt === "object" ? (ent.rawNbt as Record<string, unknown>) : null;
  const rawVariant = raw?.variant ?? raw?.Motive;
  const clampPaintingDim = (n: number): number => Math.max(1, Math.min(16, Math.round(n)));
  if (typeof rawVariant === "string" && rawVariant.trim().length > 0) {
    const key = rawVariant.trim().replace(/^minecraft:/, "");
    const dims = PAINTING_VARIANT_DIMS[key];
    if (dims) {
      pw = dims[0];
      ph = dims[1];
    }
  } else if (rawVariant && typeof rawVariant === "object") {
    const rv = rawVariant as Record<string, unknown>;
    const rw = Number(rv.width);
    const rh = Number(rv.height);
    if (Number.isFinite(rw) && rw >= 1 && Number.isFinite(rh) && rh >= 1) {
      pw = clampPaintingDim(rw);
      ph = clampPaintingDim(rh);
    }
  } else if (ent.meta.boundingSize) {
    const bs = ent.meta.boundingSize;
    const horiz = facing === "north" || facing === "south" ? bs.x : bs.z;
    if (Number.isFinite(horiz) && horiz >= 1) pw = clampPaintingDim(horiz);
    if (Number.isFinite(bs.y) && bs.y >= 1) ph = clampPaintingDim(bs.y);
  }

  const ccw: readonly [number, number] =
    facing === "north" ? [-1, 0] : facing === "east" ? [0, -1] : facing === "south" ? [1, 0] : [0, 1];
  const startW = -Math.floor((pw - 1) / 2);
  const startH = -Math.floor((ph - 1) / 2);
  const cells: Vec3[] = [];
  for (let dw = 0; dw < pw; dw++) {
    for (let dh = 0; dh < ph; dh++) {
      cells.push({
        x: ap.x + ccw[0] * (startW + dw),
        y: ap.y + startH + dh,
        z: ap.z + ccw[1] * (startW + dw),
      });
    }
  }
  return cells;
}

export function isFullGlassBlock(blockId: string): boolean {
  return blockId === "minecraft:glass" || blockId.endsWith("_stained_glass");
}

export function isInertStairBlock(blockId: string): boolean {
  return blockId.startsWith("minecraft:") && blockId.endsWith("_stairs");
}

export function isWoodenDoorBlock(blockId: string): boolean {
  return (
    blockId.startsWith("minecraft:") &&
    blockId.endsWith("_door") &&
    blockId !== "minecraft:iron_door" &&
    !blockId.includes("copper_door")
  );
}

/**
 * Strict movable inert solid cube predicate for piston push chains (D-16 Phase B+):
 * Every INERT_SOLID_CONDUCTOR cube whose MC 1.21.11 piston push reaction is strictly NORMAL
 * (excludes DESTROY blocks like pumpkin/melon, BLOCK/immovable blocks, PUSH_ONLY glazed terracotta,
 * sticky/slime/honey, gravity blocks, block entities, and redstone components).
 */
export function isMovableInertSolidConductor(
  spec: { readonly blockId: string; readonly properties: Readonly<Record<string, string>>; readonly stateStr: string } | null,
  snapshot: McVersionSnapshot = loadMc12111Snapshot(),
): boolean {
  if (!spec) return false;
  if (NON_MOVABLE_OR_DESTROY_ON_PUSH.has(spec.blockId)) return false;
  return isInertSolidConductor(spec, snapshot);
}

/**
 * Strict INERT_SOLID_CONDUCTOR whitelist predicate (D-16):
 * Full 1x1x1 opaque solid conductive vanilla cube that is neither functional, redstone,
 * anti-stick, sticky, gravity-affected, nor bubble-column generator (soul_sand/magma).
 * Swapping between two INERT_SOLID_CONDUCTOR blocks is 100% electrically & structurally identical in MC 1.21.11!
 */
export function isInertSolidConductor(
  spec: { readonly blockId: string; readonly properties: Readonly<Record<string, string>>; readonly stateStr: string } | null,
  snapshot: McVersionSnapshot = loadMc12111Snapshot(),
): boolean {
  if (!spec) return false;
  const id = spec.blockId;
  if (!id.startsWith("minecraft:")) return false;
  if (
    isRedstoneComponent(id) ||
    isProtectedFunctionalBlock(id) ||
    isProtectedSpecialBlock(id) ||
    isAntiStickBlock(id) ||
    isGravityOrHazardBlock(id)
  ) {
    return false;
  }
  if (id.endsWith("_leaves") || id.endsWith("_slab") || id.endsWith("_stairs") || id.endsWith("_door") || id.endsWith("_trapdoor") || id.endsWith("_fence") || id.endsWith("_fence_gate") || id.endsWith("_wall") || id.endsWith("_pane")) {
    return false;
  }
  const phys = getBlockPhysics(snapshot, spec);
  return (
    phys.isRedstoneConductor &&
    phys.occludes &&
    phys.lightBlock === 15 &&
    phys.isFaceSturdyUp &&
    phys.isFaceSturdyDown &&
    phys.isFaceSturdySide &&
    !phys.isAir &&
    !phys.isFluid
  );
}

/**
 * Evaluates whether a locked cell permits a physics-/collision-equivalent in-place reskin (D-16).
 * - GREEN / CUSTOM_STATE: freely editable
 * - ORANGE_RESKIN: strictly in-place inert-solid <-> inert-solid (or full-glass <-> full-glass), NEVER clear to air!
 * - YELLOW (`mob_buffer` / `mob_floor` / `armor_stand_floor` ONLY): strictly 1:1 collision-equivalent swap (fence<->fence, gate<->gate, wall<->wall, inertSolid<->inertSolid), NEVER clear to air!
 * - RED / READONLY / all other YELLOW locks: strictly immutable.
 */
export function canReskinLockedVoxel(
  perm: PermissionCodeValue,
  reason: string | undefined,
  oldSpec: { readonly blockId: string; readonly properties: Readonly<Record<string, string>>; readonly stateStr: string } | null,
  newSpec: { readonly blockId: string; readonly properties: Readonly<Record<string, string>>; readonly stateStr: string } | null,
  snapshot: McVersionSnapshot = loadMc12111Snapshot(),
): boolean {
  if (perm === PermissionCode.GREEN || perm === PermissionCode.CUSTOM_STATE) return true;
  if (perm === PermissionCode.RED || perm === PermissionCode.READONLY) return false;
  if (!oldSpec || !newSpec) return false;

  if (perm === PermissionCode.ORANGE_RESKIN) {
    if (reason === "piston_push_chain_movable") {
      return isMovableInertSolidConductor(oldSpec, snapshot) && isMovableInertSolidConductor(newSpec, snapshot);
    }
    if (isInertSolidConductor(oldSpec, snapshot) && isInertSolidConductor(newSpec, snapshot)) return true;
    if (isFullGlassBlock(oldSpec.blockId) && isFullGlassBlock(newSpec.blockId)) return true;
    return false;
  }

  if (perm === PermissionCode.YELLOW) {
    if (reason === "piston_push_chain_stair" || reason === "qc_stair_reskin") {
      if (!isInertStairBlock(oldSpec.blockId) || !isInertStairBlock(newSpec.blockId)) return false;
      return (
        (oldSpec.properties.facing ?? "north") === (newSpec.properties.facing ?? "north") &&
        (oldSpec.properties.half ?? "bottom") === (newSpec.properties.half ?? "bottom") &&
        (oldSpec.properties.shape ?? "straight") === (newSpec.properties.shape ?? "straight") &&
        (oldSpec.properties.waterlogged ?? "false") === (newSpec.properties.waterlogged ?? "false")
      );
    }
    if (reason === "fluid_wooden_door") {
      if (!isWoodenDoorBlock(oldSpec.blockId) || !isWoodenDoorBlock(newSpec.blockId)) return false;
      return (
        (oldSpec.properties.facing ?? "north") === (newSpec.properties.facing ?? "north") &&
        (oldSpec.properties.half ?? "lower") === (newSpec.properties.half ?? "lower") &&
        (oldSpec.properties.hinge ?? "left") === (newSpec.properties.hinge ?? "left") &&
        (oldSpec.properties.open ?? "false") === (newSpec.properties.open ?? "false") &&
        (oldSpec.properties.powered ?? "false") === (newSpec.properties.powered ?? "false")
      );
    }
    if (reason && (reason.startsWith("villager_stall_y1:") || reason.startsWith("villager_stall_ceiling:"))) {
      const o = oldSpec.blockId;
      const n = newSpec.blockId;
      if (o.endsWith("_trapdoor") && n.endsWith("_trapdoor")) {
        return (
          (oldSpec.properties.facing ?? "north") === (newSpec.properties.facing ?? "north") &&
          (oldSpec.properties.half ?? "bottom") === (newSpec.properties.half ?? "bottom") &&
          (oldSpec.properties.open ?? "false") === (newSpec.properties.open ?? "false")
        );
      }
      if (o.endsWith("_slab") && n.endsWith("_slab")) {
        return (oldSpec.properties.type ?? "bottom") === (newSpec.properties.type ?? "bottom");
      }
      if (o.endsWith("_pane") && n.endsWith("_pane")) return true;
      if (o.endsWith("_wall") && n.endsWith("_wall")) return true;
      if (o.endsWith("_fence") && n.endsWith("_fence")) return true;
      if (isFullGlassBlock(o) && isFullGlassBlock(n)) return true;
      if (isInertSolidConductor(oldSpec, snapshot) && isInertSolidConductor(newSpec, snapshot)) return true;
      return false;
    }
    const isMobOrStandEnclosure =
      reason !== undefined &&
      (reason.startsWith("mob_buffer:") || reason.startsWith("mob_floor:") || reason === "armor_stand_floor");
    if (!isMobOrStandEnclosure) return false;
    const o = oldSpec.blockId;
    const n = newSpec.blockId;
    if (o.endsWith("_fence") && n.endsWith("_fence")) return true;
    if (o.endsWith("_fence_gate") && n.endsWith("_fence_gate")) {
      return (oldSpec.properties.open ?? "false") === (newSpec.properties.open ?? "false");
    }
    if (o.endsWith("_wall") && n.endsWith("_wall")) return true;
    if (isInertSolidConductor(oldSpec, snapshot) && isInertSolidConductor(newSpec, snapshot)) return true;
    return false;
  }

  return false;
}

export interface DecorativeSpecialBlockNotice {
  readonly count: number;
  readonly samplePositions: readonly Vec3[];
}

export interface ComputeLockOptions {
  readonly buildProfile?: BuildProfile;
}

export interface LockComputationResult {
  readonly permissionMask: Uint8Array;
  readonly lockReasons: ReadonlyMap<number, string>;
  readonly observerWatchedIndices: ReadonlySet<number>;
  readonly decorativeSpecialBlockNotice?: DecorativeSpecialBlockNotice;
  readonly stats: {
    readonly red: number;
    readonly yellow: number;
    readonly orangeReskin: number;
    readonly customState: number;
    readonly readonly?: number;
    readonly green: number;
  };
}

const COMMAND_BLOCK_IDS: ReadonlySet<string> = new Set([
  "minecraft:command_block",
  "minecraft:chain_command_block",
  "minecraft:repeating_command_block",
]);

const STRUCT_JIGSAW_IDS: ReadonlySet<string> = new Set([
  "minecraft:structure_block",
  "minecraft:jigsaw",
]);

function unwrapNbtPrimitive(v: unknown): unknown {
  if (v && typeof v === "object" && "valueOf" in v) {
    return (v as { valueOf(): unknown }).valueOf();
  }
  return v;
}

function isNonEmptyNbtString(v: unknown): boolean {
  const prim = unwrapNbtPrimitive(v);
  return typeof prim === "string" && prim.trim().length > 0;
}

function isNbtTruthyFlag(v: unknown): boolean {
  const prim = unwrapNbtPrimitive(v);
  return prim === true || prim === 1 || prim === 1n;
}

/**
 * Computes deterministic Red / Yellow / CustomState / Green topological protection mask (D-05, D-13, D-15):
 * - RED: Redstone/mechanical core + support/attachment + conductive neighbors + QC zones + piston 12-block chains
 *   + slime/honey domains + observer watch/output + note_block base/air + containers/BEs/enchanting/farmland+crops
 *   + entity attachment walls & occupied spaces + non-minecraft:* mod blocks + ice/water-elevator stop signs
 *   + active command/structure/jigsaw blocks (and barrier/light; isolated empty ones stay RED in survival_base, GREEN+notice in creative_landmark).
 * - YELLOW: Anti-stick slime buffers + diagonal climbing-wire cutoff air + fluid-retaining walls + chest/shulker lid
 *   clearance + sculk wool buffers + 1-block mod/entity buffer.
 * - READONLY: UNSET/SKIP unknown-coverage cells (`unknown_coverage_unset`) and wall-signal neighbors.
 * - CUSTOM_STATE: Preserves intentional special states (waterlogged, persistent leaves) against updateShape clobbering.
 */
export function computeTopologicalPermissionMask(
  ir: CanonicalVoxelIR,
  snapshot: McVersionSnapshot = loadMc12111Snapshot(),
  options?: ComputeLockOptions,
): LockComputationResult {
  const { size, presence, palette, paletteIndices } = ir;
  const vol = size.x * size.y * size.z;
  const buildProfile: BuildProfile = options?.buildProfile ?? "survival_base";
  const mask = new Uint8Array(vol); // defaults to PermissionCode.GREEN (0)
  const reasons = new Map<number, string>();
  const observerWatchedIndices = new Set<number>();

  const inBounds = (x: number, y: number, z: number) =>
    x >= 0 && y >= 0 && z >= 0 && x < size.x && y < size.y && z < size.z;

  const isUnknownIdx = (idx: number): boolean =>
    presence[idx] === VoxelPresence.UNSET || presence[idx] === VoxelPresence.SKIP;

  const isUnknownAt = (x: number, y: number, z: number): boolean => {
    if (!inBounds(x, y, z)) return false;
    return isUnknownIdx(voxelIndex(x, y, z, size));
  };

  const isConfirmedAirAt = (x: number, y: number, z: number): boolean => {
    if (!inBounds(x, y, z)) return false;
    return presence[voxelIndex(x, y, z, size)] === VoxelPresence.AIR;
  };

  // P0-01: Mark ALL UNSET/SKIP voxels READONLY ("unknown_coverage_unset") upfront so unknown coverage is never editable
  for (let i = 0; i < vol; i++) {
    if (isUnknownIdx(i)) {
      mask[i] = PermissionCode.READONLY;
      reasons.set(i, "unknown_coverage_unset");
    }
  }

  const setPerm = (x: number, y: number, z: number, level: PermissionCodeValue, reason: string) => {
    if (!inBounds(x, y, z)) return;
    const idx = voxelIndex(x, y, z, size);
    if (isUnknownIdx(idx)) {
      // Never reclassify UNSET/SKIP unknown-coverage voxels as confirmed dry air clearances or reskinnable!
      mask[idx] = PermissionCode.READONLY;
      reasons.set(idx, "unknown_coverage_unset");
      return;
    }
    if (
      level > mask[idx]! ||
      (level === PermissionCode.ORANGE_RESKIN && mask[idx] === PermissionCode.ORANGE_RESKIN && reason === "piston_push_chain_movable")
    ) {
      mask[idx] = level;
      reasons.set(idx, reason);
    }
  };

  const blockAt = (x: number, y: number, z: number) => {
    if (!inBounds(x, y, z)) return null;
    const idx = voxelIndex(x, y, z, size);
    if (presence[idx] !== VoxelPresence.BLOCK) return null;
    return palette[paletteIndices[idx]!]!;
  };

  const setReskinOrStrict = (
    x: number,
    y: number,
    z: number,
    fallbackLevel: PermissionCodeValue,
    reason: string,
    allowGlass = false,
  ) => {
    const b = blockAt(x, y, z);
    if (b && (isInertSolidConductor(b, snapshot) || (allowGlass && isFullGlassBlock(b.blockId)))) {
      setPerm(x, y, z, PermissionCode.ORANGE_RESKIN, reason);
    } else {
      setPerm(x, y, z, fallbackLevel, reason);
    }
  };

  // Pre-index BlockEntities & smart-grade active vs isolated-empty command/structure/jigsaw blocks
  const beByIndex = new Map<number, (typeof ir.sidecar.blockEntities)[number]>();
  for (const be of ir.sidecar.blockEntities) {
    if (inBounds(be.pos.x, be.pos.y, be.pos.z)) {
      beByIndex.set(voxelIndex(be.pos.x, be.pos.y, be.pos.z, size), be);
    }
  }

  const hasAdjacentRedstone = (x: number, y: number, z: number): boolean => {
    for (const [dx, dy, dz] of DIRS6) {
      const nb = blockAt(x + dx, y + dy, z + dz);
      if (nb && isRedstoneComponent(nb.blockId)) return true;
    }
    return false;
  };

  const commandBlockIndices = new Set<number>();
  const activeCommandBlocks = new Set<number>();
  const activeStructJigsaw = new Set<number>();

  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    const bid = palette[paletteIndices[i]!]!.blockId;
    if (COMMAND_BLOCK_IDS.has(bid)) {
      commandBlockIndices.add(i);
      const { x, y, z } = coordsFromIndex(i, size);
      const raw = beByIndex.get(i)?.rawNbt as Record<string, unknown> | undefined;
      if (
        (raw && (isNonEmptyNbtString(raw.Command) || isNbtTruthyFlag(raw.auto))) ||
        hasAdjacentRedstone(x, y, z)
      ) {
        activeCommandBlocks.add(i);
      }
    } else if (STRUCT_JIGSAW_IDS.has(bid)) {
      const { x, y, z } = coordsFromIndex(i, size);
      const raw = beByIndex.get(i)?.rawNbt as Record<string, unknown> | undefined;
      if (
        (raw &&
          (isNonEmptyNbtString(raw.name) ||
            isNonEmptyNbtString(raw.target) ||
            isNonEmptyNbtString(raw.pool))) ||
        hasAdjacentRedstone(x, y, z)
      ) {
        activeStructJigsaw.add(i);
      }
    }
  }

  // Transitive 6-adjacent active command-block chain propagation
  if (activeCommandBlocks.size > 0 && commandBlockIndices.size > activeCommandBlocks.size) {
    const cmdQueue = [...activeCommandBlocks];
    let qh = 0;
    while (qh < cmdQueue.length) {
      const cur = cmdQueue[qh++]!;
      const { x, y, z } = coordsFromIndex(cur, size);
      for (const [dx, dy, dz] of DIRS6) {
        const nx = x + dx, ny = y + dy, nz = z + dz;
        if (!inBounds(nx, ny, nz)) continue;
        const ni = voxelIndex(nx, ny, nz, size);
        if (commandBlockIndices.has(ni) && !activeCommandBlocks.has(ni)) {
          activeCommandBlocks.add(ni);
          cmdQueue.push(ni);
        }
      }
    }
  }

  // Mark active command/structure/jigsaw blocks RED with specific reasons BEFORE generic BE loop
  for (const idx of activeCommandBlocks) {
    const { x, y, z } = coordsFromIndex(idx, size);
    setPerm(x, y, z, PermissionCode.RED, "active_command_block");
  }
  for (const idx of activeStructJigsaw) {
    const { x, y, z } = coordsFromIndex(idx, size);
    const bid = palette[paletteIndices[idx]!]!.blockId;
    setPerm(x, y, z, PermissionCode.RED, `active_special_block:${bid}`);
  }

  const decorativeSpecialCandidates: number[] = [];

  // Mark BlockEntity positions RED unconditionally EXCEPT command/structure/jigsaw blocks
  // (which are explicitly smart-graded above and in step 1b with accurate active/protected/creative reasons).
  for (const be of ir.sidecar.blockEntities) {
    if (!inBounds(be.pos.x, be.pos.y, be.pos.z)) continue;
    const bAt = blockAt(be.pos.x, be.pos.y, be.pos.z);
    if (bAt !== null && (COMMAND_BLOCK_IDS.has(bAt.blockId) || STRUCT_JIGSAW_IDS.has(bAt.blockId))) {
      continue;
    }
    setPerm(be.pos.x, be.pos.y, be.pos.z, PermissionCode.RED, `block_entity:${be.meta.id}`);
  }

  for (const ent of ir.sidecar.entities) {
    const ap = ent.meta.anchor.pos;
    const id = ent.meta.id;
    setPerm(ap.x, ap.y, ap.z, PermissionCode.RED, `entity:${id}`);

    if ((id === "minecraft:painting" || id === "minecraft:item_frame" || id === "minecraft:glow_item_frame") && ent.meta.facing) {
      const fVec = DIR_VEC[ent.meta.facing];
      // Wall block directly behind hanging entity = anchor - facing
      if (id === "minecraft:painting") {
        for (const fp of getHangingEntityFootprint(ent)) {
          setPerm(fp.x, fp.y, fp.z, PermissionCode.RED, "painting_occupied_air");
          setReskinOrStrict(fp.x - fVec[0], fp.y - fVec[1], fp.z - fVec[2], PermissionCode.RED, "painting_support_wall", true);
        }
      } else {
        setReskinOrStrict(ap.x - fVec[0], ap.y - fVec[1], ap.z - fVec[2], PermissionCode.RED, "item_frame_support_wall", true);
      }
    } else if (id === "minecraft:armor_stand") {
      setPerm(ap.x, ap.y + 1, ap.z, PermissionCode.RED, "armor_stand_upper");
      setPerm(ap.x, ap.y - 1, ap.z, PermissionCode.YELLOW, "armor_stand_floor");
    } else {
      // Live mobs (cow/panda/llama/villager): protect 2-tall occupied column + standing floor + 1-block enclosure buffer
      setPerm(ap.x, ap.y + 1, ap.z, PermissionCode.RED, `mob_upper:${id}`);
      setPerm(ap.x, ap.y - 1, ap.z, PermissionCode.YELLOW, `mob_floor:${id}`);
      for (const [dx, dz] of HORIZ4) {
        setPerm(ap.x + dx, ap.y, ap.z + dz, PermissionCode.YELLOW, `mob_buffer:${id}`);
      }
      // Villager trading cell y+1 retaining barrier & ceiling lock (prevents villager escape over 1-tall workstations!)
      if (id === "minecraft:villager" || id === "minecraft:zombie_villager") {
        for (const [dx, dz] of HORIZ4) {
          if (blockAt(ap.x + dx, ap.y + 1, ap.z + dz) !== null) {
            setPerm(ap.x + dx, ap.y + 1, ap.z + dz, PermissionCode.YELLOW, `villager_stall_y1:${id}`);
          }
        }
        if (blockAt(ap.x, ap.y + 2, ap.z) !== null) {
          setPerm(ap.x, ap.y + 2, ap.z, PermissionCode.YELLOW, `villager_stall_ceiling:${id}`);
        }
      }
    }
  }

  // Pre-classify open ambient ocean water vs functional water (D-23):
  // Large perimeter-connected sea water at/below modal sea surface stays GREEN (buildable for struts/arches),
  // while waterfalls above sea level, farm canals, bubble columns, indoor pools, entity cells & dry-side retaining walls stay strictly protected!
  const isFluidBlock = (bid: string) =>
    bid === "minecraft:water" || bid === "minecraft:lava" || bid === "minecraft:bubble_column";
  const openAmbientOcean = new Uint8Array(vol);
  {
    const colTopWaterY = new Map<number, number>();
    let perimWaterCols = 0;
    for (let z = 0; z < size.z; z++) {
      for (let x = 0; x < size.x; x++) {
        if (x !== 0 && x !== size.x - 1 && z !== 0 && z !== size.z - 1) continue;
        for (let y = size.y - 1; y >= 0; y--) {
          if (isUnknownAt(x, y, z)) break;
          const b = blockAt(x, y, z);
          if (!b) continue;
          if (b.blockId === "minecraft:water") {
            colTopWaterY.set(y, (colTopWaterY.get(y) ?? 0) + 1);
            perimWaterCols++;
          }
          break;
        }
      }
    }
    if (perimWaterCols >= 16) {
      let seaSurfaceY = -1;
      let bestCount = 0;
      for (const [yVal, cnt] of colTopWaterY.entries()) {
        if (cnt > bestCount || (cnt === bestCount && yVal > seaSurfaceY)) {
          bestCount = cnt;
          seaSurfaceY = yVal;
        }
      }
      if (seaSurfaceY >= 0) {
        const isFunctionalWaterCell = (wx: number, wy: number, wz: number, wIdx: number): boolean => {
          if (wy > seaSurfaceY) return true;
          if (mask[wIdx]! >= PermissionCode.YELLOW) return true; // entity / mob / redstone cell
          for (const [dx, dy, dz] of DIRS6) {
            if (isUnknownAt(wx + dx, wy + dy, wz + dz)) return true;
            const nb = blockAt(wx + dx, wy + dy, wz + dz);
            if (!nb) continue;
            const nid = nb.blockId;
            if (
              nid === "minecraft:farmland" ||
              nid === "minecraft:soul_sand" ||
              nid === "minecraft:magma_block" ||
              nid === "minecraft:bubble_column" ||
              nid === "minecraft:packed_ice" ||
              nid === "minecraft:blue_ice" ||
              isRedstoneComponent(nid) ||
              isProtectedFunctionalBlock(nid)
            ) {
              return true;
            }
          }
          return false;
        };

        const seen = new Uint8Array(vol);
        const queue = new Int32Array(vol);
        let qh = 0, qt = 0;
        for (let y = 0; y <= seaSurfaceY; y++) {
          for (let z = 0; z < size.z; z++) {
            for (let x = 0; x < size.x; x++) {
              if (x !== 0 && x !== size.x - 1 && z !== 0 && z !== size.z - 1) continue;
              const idx = voxelIndex(x, y, z, size);
              if (seen[idx] || presence[idx] !== VoxelPresence.BLOCK) continue;
              if (palette[paletteIndices[idx]!]!.blockId !== "minecraft:water") continue;
              if (isFunctionalWaterCell(x, y, z, idx)) continue;
              seen[idx] = 1;
              queue[qt++] = idx;
            }
          }
        }
        while (qh < qt) {
          const cur = queue[qh++]!;
          const { x: cx, y: cy, z: cz } = coordsFromIndex(cur, size);
          for (const [dx, dy, dz] of DIRS6) {
            const nx = cx + dx, ny = cy + dy, nz = cz + dz;
            if (nx < 0 || ny < 0 || nz < 0 || nx >= size.x || ny > seaSurfaceY || nz >= size.z) continue;
            const ni = voxelIndex(nx, ny, nz, size);
            if (seen[ni] || presence[ni] !== VoxelPresence.BLOCK) continue;
            if (palette[paletteIndices[ni]!]!.blockId !== "minecraft:water") continue;
            if (isFunctionalWaterCell(nx, ny, nz, ni)) continue;
            seen[ni] = 1;
            queue[qt++] = ni;
          }
        }
        if (qt >= 64) {
          for (let k = 0; k < qt; k++) openAmbientOcean[queue[k]!] = 1;
        }
      }
    }
  }

  const isAquaticSubmergedBlock = (bid: string): boolean =>
    bid === "minecraft:seagrass" ||
    bid === "minecraft:tall_seagrass" ||
    bid === "minecraft:kelp" ||
    bid === "minecraft:kelp_plant" ||
    bid === "minecraft:sea_pickle" ||
    bid.includes("coral");
  const NATURAL_SEABED_IDS = new Set([
    "minecraft:stone", "minecraft:deepslate", "minecraft:dirt", "minecraft:coarse_dirt",
    "minecraft:grass_block", "minecraft:sand", "minecraft:red_sand", "minecraft:gravel",
    "minecraft:clay", "minecraft:mud", "minecraft:sandstone", "minecraft:tuff",
    "minecraft:granite", "minecraft:diorite", "minecraft:andesite", "minecraft:bedrock",
  ]);
  const isNaturalSeabedBlock = (bid: string): boolean =>
    NATURAL_SEABED_IDS.has(bid) || bid.endsWith("_ore");

  const hasDryCavityNeighbor = (wx: number, wy: number, wz: number): boolean => {
    for (const [dx, dy, dz] of DIRS6) {
      const nx = wx + dx, ny = wy + dy, nz = wz + dz;
      if (nx < 0 || ny < 0 || nz < 0 || nx >= size.x || ny >= size.y || nz >= size.z) continue;
      if (isUnknownAt(nx, ny, nz)) continue; // P0-01: never treat UNSET/SKIP as confirmed dry air!
      if (isConfirmedAirAt(nx, ny, nz)) return true; // confirmed dry air pocket behind this wall/floor!
      const nb = blockAt(nx, ny, nz);
      if (!nb) continue;
      if (isFluidBlock(nb.blockId) || nb.properties.waterlogged === "true" || isAquaticSubmergedBlock(nb.blockId)) {
        continue;
      }
      if (!getBlockPhysics(snapshot, nb).occludes) return true;
    }
    return false;
  };

  // Main voxel topological scan
  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    const spec = palette[paletteIndices[i]!]!;
    const id = spec.blockId;
    const { x, y, z } = coordsFromIndex(i, size);

    // 1. Mod Firewall (D-13): ALL non-minecraft:* blocks RED + 1-block YELLOW buffer
    if (!id.startsWith("minecraft:")) {
      setPerm(x, y, z, PermissionCode.RED, `mod_block:${id}`);
      for (const [dx, dy, dz] of DIRS6) setPerm(x + dx, y + dy, z + dz, PermissionCode.YELLOW, "mod_buffer");
      continue;
    }

    // 1b. Special map/technical/command blocks with smart active vs creative decorative grading
    if (isProtectedSpecialBlock(id)) {
      if (COMMAND_BLOCK_IDS.has(id)) {
        if (activeCommandBlocks.has(i)) {
          setPerm(x, y, z, PermissionCode.RED, "active_command_block");
        } else if (buildProfile === "creative_landmark") {
          decorativeSpecialCandidates.push(i);
        } else {
          setPerm(x, y, z, PermissionCode.RED, `protected_special_block:${id}`);
        }
      } else if (STRUCT_JIGSAW_IDS.has(id)) {
        if (activeStructJigsaw.has(i)) {
          setPerm(x, y, z, PermissionCode.RED, `active_special_block:${id}`);
        } else if (buildProfile === "creative_landmark") {
          decorativeSpecialCandidates.push(i);
        } else {
          setPerm(x, y, z, PermissionCode.RED, `protected_special_block:${id}`);
        }
      } else {
        // barrier & light remain RED by default in all profiles
        setPerm(x, y, z, PermissionCode.RED, `protected_special_block:${id}`);
      }
    }

    // 2. Functional blocks, containers, beds, signs, portals
    if (isProtectedFunctionalBlock(id)) {
      setPerm(x, y, z, PermissionCode.RED, `functional:${id}`);
      if (id === "minecraft:chest" || id === "minecraft:trapped_chest" || id === "minecraft:ender_chest") {
        setPerm(x, y + 1, z, PermissionCode.YELLOW, "chest_lid_clearance");
      }
      if (id.endsWith("shulker_box")) {
        const f = (spec.properties.facing as CardinalDir | undefined) ?? "up";
        const [dx, dy, dz] = DIR_VEC[f];
        setPerm(x + dx, y + dy, z + dz, PermissionCode.YELLOW, "shulker_open_clearance");
      }
      if (id === "minecraft:enchanting_table") {
        // Protect active bookshelves in the 5x5x2 ring (dx,dz in {-2,2}, dy in {0,1}) + air transmitter ring
        for (let dy = 0; dy <= 1; dy++) {
          for (let dz = -2; dz <= 2; dz++) {
            for (let dx = -2; dx <= 2; dx++) {
              if (Math.max(Math.abs(dx), Math.abs(dz)) === 2) {
                const b = blockAt(x + dx, y + dy, z + dz);
                if (b?.blockId === "minecraft:bookshelf") {
                  setPerm(x + dx, y + dy, z + dz, PermissionCode.RED, "enchanting_bookshelf");
                }
              }
            }
          }
        }
      }
      if (id === "minecraft:nether_portal") {
        for (const [dx, dy, dz] of DIRS6) {
          if (blockAt(x + dx, y + dy, z + dz)?.blockId === "minecraft:obsidian") {
            setPerm(x + dx, y + dy, z + dz, PermissionCode.RED, "nether_portal_frame");
          }
        }
      }
      // Lock sign attachment wall or standing floor so signs never pop off (inert solid wall may reskin in place!)
      if (id.endsWith("_wall_sign") && spec.properties.facing) {
        const [dx, dy, dz] = DIR_VEC[spec.properties.facing as CardinalDir];
        setReskinOrStrict(x - dx, y - dy, z - dz, PermissionCode.RED, "wall_sign_support", false);
      } else if (id.endsWith("_sign") && !id.includes("hanging")) {
        setReskinOrStrict(x, y - 1, z, PermissionCode.RED, "standing_sign_support", false);
      }
    }

    // 3. Farmland & crops + hydrating water protection (D-15)
    if (id === "minecraft:farmland" || isCropBlock(id)) {
      setPerm(x, y, z, PermissionCode.RED, "farmland_crop");
      if (id === "minecraft:farmland") {
        setPerm(x, y + 1, z, PermissionCode.YELLOW, "farmland_headroom");
      }
    }

    // 4. Fluids (water/lava/waterlogged): functional water locked YELLOW; open ambient ocean stays GREEN while still locking dry-side hull retaining walls!
    if (isFluidBlock(id) || spec.properties.waterlogged === "true") {
      const isOpenOcean = id === "minecraft:water" && openAmbientOcean[i] === 1;
      if (!isOpenOcean) {
        setPerm(x, y, z, PermissionCode.YELLOW, `fluid:${id}`);
      }
      const below = blockAt(x, y - 1, z);
      if (below && !isFluidBlock(below.blockId) && !isAquaticSubmergedBlock(below.blockId)) {
        // Lock dry-side hull floors AND any manmade underwater roof/hull touching open ocean (protects 2-thick hulls!),
        // while leaving pure natural ocean floor (stone/sand/dirt with no dry cavity behind) GREEN for strut footings!
        if (!isOpenOcean || !isNaturalSeabedBlock(below.blockId) || hasDryCavityNeighbor(x, y - 1, z)) {
          setReskinOrStrict(x, y - 1, z, PermissionCode.YELLOW, "fluid_floor", true);
        }
      }
      for (const [dx, dz] of HORIZ4) {
        const nb = blockAt(x + dx, y, z + dz);
        if (nb && !isFluidBlock(nb.blockId) && !isAquaticSubmergedBlock(nb.blockId)) {
          if (nb.blockId.endsWith("_sign") || nb.blockId.endsWith("_button") || nb.blockId.endsWith("_fence_gate")) {
            setPerm(x + dx, y, z + dz, PermissionCode.RED, "water_stop_fixture");
          } else if (isWoodenDoorBlock(nb.blockId)) {
            setPerm(x + dx, y, z + dz, PermissionCode.YELLOW, "fluid_wooden_door");
          } else if (!isOpenOcean || !isNaturalSeabedBlock(nb.blockId) || hasDryCavityNeighbor(x + dx, y, z + dz)) {
            setReskinOrStrict(x + dx, y, z + dz, PermissionCode.YELLOW, "fluid_retaining_wall", true);
          }
        }
      }
    }

    // 5. Ice boatway (D-15): packed_ice/blue_ice with 2-tall confirmed air above (never UNSET/SKIP!)
    if (id === "minecraft:packed_ice" || id === "minecraft:blue_ice") {
      if (isConfirmedAirAt(x, y + 1, z) && isConfirmedAirAt(x, y + 2, z)) {
        setPerm(x, y, z, PermissionCode.YELLOW, "ice_boatway_surface");
      }
    }

    // 6. Redstone & Mechanical Topological Locks (D-05)
    if (isRedstoneComponent(id)) {
      setPerm(x, y, z, PermissionCode.RED, `redstone:${id}`);

      // Floor support under dust, active rails, repeaters, comparators, plates, standing redstone torch
      if (
        id === "minecraft:redstone_wire" || id === "minecraft:repeater" || id === "minecraft:comparator" ||
        id === "minecraft:redstone_torch" || id.endsWith("rail") || id.endsWith("_pressure_plate") ||
        id === "minecraft:lever" || id.endsWith("_button")
      ) {
        setReskinOrStrict(x, y - 1, z, PermissionCode.RED, "redstone_support_floor", false);
      }

      // Sloped active rail backing block protection (removing backing breaks ascending rail!)
      if (id.endsWith("rail") && spec.properties.shape) {
        const backDir = RAIL_SLOPE_BACKING_DIR[spec.properties.shape];
        if (backDir) {
          setReskinOrStrict(x + backDir[0], y, z + backDir[1], PermissionCode.RED, "rail_slope_backing", false);
        }
      }

      // Ceiling & wall attachment for redstone_wall_torch / lever / button / tripwire_hook
      if ((id === "minecraft:lever" || id.endsWith("_button")) && spec.properties.face === "ceiling") {
        setReskinOrStrict(x, y + 1, z, PermissionCode.RED, "redstone_ceiling_anchor", false);
      } else if (
        (id === "minecraft:redstone_wall_torch" || id === "minecraft:tripwire_hook" ||
          ((id === "minecraft:lever" || id.endsWith("_button")) && spec.properties.face === "wall")) &&
        spec.properties.facing
      ) {
        const [dx, dy, dz] = DIR_VEC[spec.properties.facing as CardinalDir];
        setReskinOrStrict(x - dx, y - dy, z - dz, PermissionCode.RED, "redstone_wall_anchor", false);
      }

      // Conductive neighbors around dust/repeaters/comparators/torches (inert solid may reskin to another inert solid!)
      if (
        id === "minecraft:redstone_wire" || id === "minecraft:repeater" || id === "minecraft:comparator" ||
        id === "minecraft:redstone_torch" || id === "minecraft:redstone_wall_torch"
      ) {
        for (const [dx, dy, dz] of DIRS6) {
          const nb = blockAt(x + dx, y + dy, z + dz);
          if (nb && getBlockPhysics(snapshot, nb).isRedstoneConductor) {
            setReskinOrStrict(x + dx, y + dy, z + dz, PermissionCode.RED, "redstone_conductive_neighbor", false);
          }
        }
      }

      // Climbing redstone wire diagonal cutoff protection: AIR stays strict YELLOW; existing solid inert cube may reskin in place (still cuts off identically!)
      if (id === "minecraft:redstone_wire") {
        for (const [dx, dz] of HORIZ4) {
          if (blockAt(x + dx, y + 1, z + dz)?.blockId === "minecraft:redstone_wire") {
            setReskinOrStrict(x, y + 1, z, PermissionCode.YELLOW, "climbing_wire_cutoff_air", false);
          }
        }
      }

      // Comparator reading container through solid block
      if (id === "minecraft:comparator" && spec.properties.facing) {
        const [dx, dy, dz] = DIR_VEC[spec.properties.facing as CardinalDir];
        // Facing points toward input (in MC comparator facing points opposite output, i.e., toward rear input)
        setPerm(x + dx, y + dy, z + dz, PermissionCode.RED, "comparator_input_block");
        setPerm(x + dx * 2, y + dy * 2, z + dz * 2, PermissionCode.RED, "comparator_behind_wall_source");
      }

      // Observer: watched front block + output rear block (NEVER touched by updateShape!)
      if (id === "minecraft:observer" && spec.properties.facing) {
        const [dx, dy, dz] = DIR_VEC[spec.properties.facing as CardinalDir];
        if (inBounds(x + dx, y + dy, z + dz)) {
          observerWatchedIndices.add(voxelIndex(x + dx, y + dy, z + dz, size));
          setPerm(x + dx, y + dy, z + dz, PermissionCode.RED, "observer_watched_face");
        }
        setPerm(x - dx, y - dy, z - dz, PermissionCode.RED, "observer_output_face");
      }

      // Note block: instrument base (y-1) + top air (y+1)
      if (id === "minecraft:note_block") {
        setPerm(x, y - 1, z, PermissionCode.RED, "noteblock_instrument_base");
        setPerm(x, y + 1, z, PermissionCode.RED, "noteblock_top_air");
      }

      // QC (Quasi-Connectivity) zone for pistons, dispensers, droppers: inert solid shell may reskin; inert stairs 1:1 shape-reskin; air stays strictly locked!
      if (id === "minecraft:piston" || id === "minecraft:sticky_piston" || id === "minecraft:dispenser" || id === "minecraft:dropper") {
        const setQcCell = (qx: number, qy: number, qz: number, fallback: PermissionCodeValue, reason: string) => {
          const qb = blockAt(qx, qy, qz);
          if (qb && isInertSolidConductor(qb, snapshot)) {
            setPerm(qx, qy, qz, PermissionCode.ORANGE_RESKIN, reason);
          } else if (qb && isInertStairBlock(qb.blockId)) {
            setPerm(qx, qy, qz, PermissionCode.YELLOW, "qc_stair_reskin");
          } else {
            setPerm(qx, qy, qz, fallback, reason);
          }
        };
        setQcCell(x, y + 1, z, PermissionCode.RED, "qc_zone");
        for (const [dx, dy, dz] of DIRS6) {
          setQcCell(x + dx, y + dy, z + dz, PermissionCode.RED, "qc_neighbor");
          setQcCell(x + dx, y + 1 + dy, z + dz, PermissionCode.YELLOW, "qc_upper_buffer");
        }
        if ((id === "minecraft:piston" || id === "minecraft:sticky_piston") && spec.properties.facing) {
          const [dx, dy, dz] = DIR_VEC[spec.properties.facing as CardinalDir];
          for (let step = 1; step <= 12; step++) {
            const px = x + dx * step, py = y + dy * step, pz = z + dz * step;
            if (!inBounds(px, py, pz)) break;
            if (isUnknownAt(px, py, pz)) {
              // P0-01: stop without assuming unknown neighbor is confirmed empty clearance
              break;
            }
            const pb = blockAt(px, py, pz);
            if (!pb) {
              setPerm(px, py, pz, PermissionCode.YELLOW, "piston_extension_clearance");
              break;
            }
            if (isAntiStickBlock(pb.blockId)) {
              setPerm(px, py, pz, PermissionCode.YELLOW, "piston_immovable_stop");
              break;
            }
            if (isMovableInertSolidConductor(pb, snapshot)) {
              setPerm(px, py, pz, PermissionCode.ORANGE_RESKIN, "piston_push_chain_movable");
            } else if (isInertStairBlock(pb.blockId)) {
              setPerm(px, py, pz, PermissionCode.YELLOW, "piston_push_chain_stair");
            } else {
              setPerm(px, py, pz, PermissionCode.RED, "piston_push_chain");
            }
          }
        }
      }

      // Sculk sensor wool occlusion protection
      if (id.includes("sculk_sensor")) {
        for (let dy = -2; dy <= 2; dy++) {
          for (let dz = -3; dz <= 3; dz++) {
            for (let dx = -3; dx <= 3; dx++) {
              if (blockAt(x + dx, y + dy, z + dz)?.blockId.endsWith("_wool")) {
                setPerm(x + dx, y + dy, z + dz, PermissionCode.YELLOW, "sculk_wool_occlusion");
              }
            }
          }
        }
      }
    }

    // 7. Slime / Honey block sticky domain + anti-stick YELLOW buffers
    if (id === "minecraft:slime_block" || id === "minecraft:honey_block") {
      setPerm(x, y, z, PermissionCode.RED, `sticky_block:${id}`);
      for (const [dx, dy, dz] of DIRS6) {
        const nb = blockAt(x + dx, y + dy, z + dz);
        if (nb && isAntiStickBlock(nb.blockId)) {
          setPerm(x + dx, y + dy, z + dz, PermissionCode.YELLOW, "slime_anti_stick_stop");
        } else {
          setPerm(x + dx, y + dy, z + dz, PermissionCode.YELLOW, "slime_adjacent_buffer");
        }
      }
    }
  }

  // 6b. Decision 1A: Ordinary `minecraft:rail` 12-neighbor connected BFS.
  // Any rail network connected to powered/detector/activator rails, redstone, hoppers, or minecart entities stays RED;
  // isolated decorative `minecraft:rail` stays GREEN so AI can safely renovate/adjust it.
  const ordinaryRailSet = new Set<number>();
  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    if (isOrdinaryRail(palette[paletteIndices[i]!]!.blockId)) {
      ordinaryRailSet.add(i);
    }
  }
  if (ordinaryRailSet.size > 0) {
    const minecartCells = new Set<number>();
    for (const ent of ir.sidecar.entities) {
      if (!ent.meta.id.endsWith("minecart")) continue;
      const ap = ent.meta.anchor.pos;
      if (inBounds(ap.x, ap.y, ap.z)) minecartCells.add(voxelIndex(ap.x, ap.y, ap.z, size));
      if (inBounds(ap.x, ap.y - 1, ap.z)) minecartCells.add(voxelIndex(ap.x, ap.y - 1, ap.z, size));
    }

    const activeRailVisited = new Set<number>();
    const railQueue: number[] = [];

    for (const idx of ordinaryRailSet) {
      const { x, y, z } = coordsFromIndex(idx, size);
      let isSeed = minecartCells.has(idx);
      if (!isSeed) {
        for (const [dx, dy, dz] of DIRS6) {
          const nb = blockAt(x + dx, y + dy, z + dz);
          if (nb && isRedstoneComponent(nb.blockId)) {
            isSeed = true;
            break;
          }
        }
      }
      if (!isSeed) {
        for (const [dx, dy, dz] of RAIL_SLOPE_8) {
          const nb = blockAt(x + dx, y + dy, z + dz);
          if (
            nb &&
            (nb.blockId === "minecraft:powered_rail" ||
              nb.blockId === "minecraft:detector_rail" ||
              nb.blockId === "minecraft:activator_rail")
          ) {
            isSeed = true;
            break;
          }
        }
      }
      if (!isSeed) {
        const below2 = blockAt(x, y - 2, z);
        if (below2 && below2.blockId === "minecraft:hopper") {
          isSeed = true;
        }
      }
      if (!isSeed) {
        for (const [dx, dy, dz] of DIRS6) {
          const cx = x + dx, cy = y + dy, cz = z + dz;
          const cond = blockAt(cx, cy, cz);
          if (!cond || !getBlockPhysics(snapshot, cond).isRedstoneConductor) continue;
          for (const [pdx, pdy, pdz] of DIRS6) {
            const px = cx + pdx, py = cy + pdy, pz = cz + pdz;
            if (px === x && py === y && pz === z) continue;
            const pNb = blockAt(px, py, pz);
            if (pNb && isRedstoneComponent(pNb.blockId)) {
              isSeed = true;
              break;
            }
          }
          if (isSeed) break;
        }
      }
      if (isSeed) {
        activeRailVisited.add(idx);
        railQueue.push(idx);
      }
    }

    let head = 0;
    while (head < railQueue.length) {
      const curIdx = railQueue[head++]!;
      const { x, y, z } = coordsFromIndex(curIdx, size);
      const spec = palette[paletteIndices[curIdx]!]!;
      setPerm(x, y, z, PermissionCode.RED, "active_rail_network");
      setReskinOrStrict(x, y - 1, z, PermissionCode.RED, "redstone_support_floor", false);
      if (spec.properties.shape) {
        const backDir = RAIL_SLOPE_BACKING_DIR[spec.properties.shape];
        if (backDir) {
          setReskinOrStrict(x + backDir[0], y, z + backDir[1], PermissionCode.RED, "rail_slope_backing", false);
        }
      }
      for (const [dx, dy, dz] of RAIL_CONN_12) {
        const nx = x + dx, ny = y + dy, nz = z + dz;
        if (!inBounds(nx, ny, nz)) continue;
        const nIdx = voxelIndex(nx, ny, nz, size);
        if (ordinaryRailSet.has(nIdx) && !activeRailVisited.has(nIdx)) {
          activeRailVisited.add(nIdx);
          railQueue.push(nIdx);
        }
      }
    }
  }

  // 6c. Non-dust vertical wall-signal column lock (Wave 1 P0, e.g. City 3 W4 instant vertical wallstone):
  // Detect vertical contiguous `*_wall` columns of height >= 6 with adjacent redstone / `*_trapdoor` / piston /
  // observer / detector_rail (top, bottom, or any of the 4 horizontal sides along the column).
  // Locks the wall column RED and its 4 horizontal neighbors READONLY (preserving higher locks) so neither direct
  // edits nor postEditSnap2Hop break the vertical wall-state cascade. Short (<6) or standalone decorative walls stay GREEN.
  const isWallBlock = (bid: string): boolean => bid.startsWith("minecraft:") && bid.endsWith("_wall");
  const isWallSignalTrigger = (bid: string): boolean =>
    isRedstoneComponent(bid) ||
    bid.endsWith("_trapdoor") ||
    bid === "minecraft:piston" ||
    bid === "minecraft:sticky_piston" ||
    bid === "minecraft:piston_head" ||
    bid === "minecraft:observer" ||
    bid === "minecraft:detector_rail";

  for (let z = 0; z < size.z; z++) {
    for (let x = 0; x < size.x; x++) {
      let y = 0;
      while (y < size.y) {
        const b = blockAt(x, y, z);
        if (!b || !isWallBlock(b.blockId)) {
          y++;
          continue;
        }
        const yStart = y;
        while (y + 1 < size.y) {
          const nb = blockAt(x, y + 1, z);
          if (!nb || !isWallBlock(nb.blockId)) break;
          y++;
        }
        const yEnd = y;
        y++;
        if (yEnd - yStart + 1 < 6) continue;

        let hasTriggerAdj = false;
        const topBlock = blockAt(x, yEnd + 1, z);
        if (topBlock && isWallSignalTrigger(topBlock.blockId)) hasTriggerAdj = true;
        const botBlock = blockAt(x, yStart - 1, z);
        if (!hasTriggerAdj && botBlock && isWallSignalTrigger(botBlock.blockId)) hasTriggerAdj = true;
        if (!hasTriggerAdj) {
          for (let cy = yStart; cy <= yEnd && !hasTriggerAdj; cy++) {
            for (const [dx, dz] of HORIZ4) {
              const side = blockAt(x + dx, cy, z + dz);
              if (side && isWallSignalTrigger(side.blockId)) {
                hasTriggerAdj = true;
                break;
              }
            }
          }
        }
        if (!hasTriggerAdj) continue;

        for (let cy = yStart; cy <= yEnd; cy++) {
          setPerm(x, cy, z, PermissionCode.RED, "wall_signal_column");
          for (const [dx, dz] of HORIZ4) {
            setPerm(x + dx, cy, z + dz, PermissionCode.READONLY, "wall_signal_neighbor");
          }
        }
        if (topBlock && topBlock.blockId.endsWith("_trapdoor")) {
          setPerm(x, yEnd + 1, z, PermissionCode.RED, "wall_signal_trigger");
        } else if (inBounds(x, yEnd + 1, z)) {
          setPerm(x, yEnd + 1, z, PermissionCode.READONLY, "wall_signal_cap");
        }
        if (botBlock && botBlock.blockId.endsWith("_trapdoor")) {
          setPerm(x, yStart - 1, z, PermissionCode.RED, "wall_signal_trigger");
        }
      }
    }
  }

  // 8. Custom intentional states (preserve original waterlogged / persistent decorative leaves from updateShape clobber).
  // Runs after 6b/6c so still-GREEN cells get CUSTOM_STATE without overriding READONLY wall-signal neighbors!
  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK || mask[i] !== PermissionCode.GREEN) continue;
    const spec = palette[paletteIndices[i]!]!;
    const id = spec.blockId;
    if (spec.properties.waterlogged === "true" || (id.endsWith("_leaves") && spec.properties.persistent === "true")) {
      const { x, y, z } = coordsFromIndex(i, size);
      setPerm(x, y, z, PermissionCode.CUSTOM_STATE, "custom_intentional_state");
    }
  }

  let decorativeSpecialCount = 0;
  const decorativeSpecialSamples: Vec3[] = [];
  for (const candIdx of decorativeSpecialCandidates) {
    if (mask[candIdx] === PermissionCode.GREEN) {
      decorativeSpecialCount++;
      if (decorativeSpecialSamples.length < 16) {
        decorativeSpecialSamples.push(coordsFromIndex(candIdx, size));
      }
    }
  }

  let red = 0, yellow = 0, orangeReskin = 0, customState = 0, readonlyCount = 0, green = 0;
  for (let i = 0; i < vol; i++) {
    const p = mask[i]!;
    if (p === PermissionCode.RED) red++;
    else if (p === PermissionCode.YELLOW) yellow++;
    else if (p === PermissionCode.ORANGE_RESKIN) orangeReskin++;
    else if (p === PermissionCode.CUSTOM_STATE) customState++;
    else if (p === PermissionCode.READONLY) readonlyCount++;
    else green++;
  }

  return {
    permissionMask: mask,
    lockReasons: reasons,
    observerWatchedIndices,
    ...(decorativeSpecialCount > 0
      ? {
          decorativeSpecialBlockNotice: {
            count: decorativeSpecialCount,
            samplePositions: decorativeSpecialSamples,
          },
        }
      : {}),
    stats: { red, yellow, orangeReskin, customState, readonly: readonlyCount, green },
  };
}

export function computeBaseVolumeHash(ir: CanonicalVoxelIR): string {
  const h = crypto.createHash("sha256");
  h.update(`${ir.edition}|${ir.dataVersion}|${ir.size.x}x${ir.size.y}x${ir.size.z}|`);
  h.update(ir.palette.map((p) => p.stateStr).join(";"));
  h.update(Buffer.from(ir.presence.buffer, ir.presence.byteOffset, ir.presence.byteLength));
  h.update(Buffer.from(ir.paletteIndices.buffer, ir.paletteIndices.byteOffset, ir.paletteIndices.byteLength));
  return h.digest("hex").slice(0, 16);
}

/** Deterministic canonical serializer handling raw NBT values (BigInt, TypedArrays, nbtify boxed Numbers, sorted object keys). */
function canonicalizeForHash(val: unknown): string {
  if (val === null) return "null";
  if (val === undefined) return "undefined";
  const t = typeof val;
  if (t === "boolean") return val ? "b:true" : "b:false";
  if (t === "number") {
    const n = val as number;
    return Number.isNaN(n) ? "n:NaN" : Object.is(n, -0) ? "n:-0" : `n:${String(n)}`;
  }
  if (t === "bigint") return `bi:${(val as bigint).toString()}`;
  if (t === "string") return `s:${JSON.stringify(val)}`;
  if (val instanceof Number) {
    const tag = val.constructor?.name ?? "Number";
    const n = val.valueOf();
    return `${tag}:${Number.isNaN(n) ? "NaN" : Object.is(n, -0) ? "-0" : String(n)}`;
  }
  if (val instanceof Boolean) return `B:${String(val.valueOf())}`;
  if (val instanceof String) return `S:${JSON.stringify(val.valueOf())}`;
  if (ArrayBuffer.isView(val)) {
    const tag = val.constructor?.name ?? "TypedArray";
    if (val instanceof BigInt64Array || val instanceof BigUint64Array) {
      return `${tag}[${Array.from(val, (x) => x.toString()).join(",")}]`;
    }
    if (val instanceof DataView) {
      const bytes = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
      return `${tag}[${Array.from(bytes, (x) => String(x)).join(",")}]`;
    }
    return `${tag}[${Array.from(val as unknown as ArrayLike<number>, (x) => String(x)).join(",")}]`;
  }
  if (Array.isArray(val)) {
    return `[${val.map((item) => canonicalizeForHash(item)).join(",")}]`;
  }
  if (val instanceof Map) {
    const entries = [...val.entries()]
      .map(([k, v]) => `${canonicalizeForHash(k)}=>${canonicalizeForHash(v)}`)
      .sort();
    return `Map{${entries.join(",")}}`;
  }
  if (val instanceof Set) {
    const items = [...val.values()].map((item) => canonicalizeForHash(item)).sort();
    return `Set[${items.join(",")}]`;
  }
  if (t === "object") {
    const obj = val as Record<string, unknown>;
    if (typeof obj.valueOf === "function") {
      const prim = obj.valueOf();
      if (prim !== val && (typeof prim === "number" || typeof prim === "bigint" || typeof prim === "boolean" || typeof prim === "string")) {
        const tag = (val as object).constructor?.name ?? "Box";
        return `${tag}:${canonicalizeForHash(prim)}`;
      }
    }
    const keys = Object.keys(obj).sort();
    const parts: string[] = [];
    for (const k of keys) {
      const v = obj[k];
      if (v === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${canonicalizeForHash(v)}`);
    }
    return `{${parts.join(",")}}`;
  }
  return `u:${String(val)}`;
}

/**
 * Canonical deterministic SHA-256 hex hash of `RawNbtSidecar`
 * (`blockEntities`, `entities`, `pendingBlockTicks`, `pendingFluidTicks`, including `rawNbt`).
 */
export function computeSidecarHash(sidecar: RawNbtSidecar): string {
  const h = crypto.createHash("sha256");
  const feedSorted = (tag: string, items: readonly unknown[]) => {
    const encoded = items.map((item) => canonicalizeForHash(item)).sort();
    h.update(`${tag}:${encoded.length}\n`);
    for (const s of encoded) {
      h.update(`${s.length}:${s}\n`);
    }
  };
  feedSorted("BE", sidecar.blockEntities);
  feedSorted("ENT", sidecar.entities);
  feedSorted("PBT", sidecar.pendingBlockTicks);
  feedSorted("PFT", sidecar.pendingFluidTicks);
  return h.digest("hex");
}

/**
 * Computes semantic `SiteIdentityDigest` binding voxel geometry + sidecar NBT + source file SHA-256 + coordinate frame.
 */
export function computeSiteIdentityDigest(
  ir: CanonicalVoxelIR,
  sourceFileSha256: string,
  dimensionId?: DimensionId,
): SiteIdentityDigest {
  const geometryHash = computeBaseVolumeHash(ir);
  const sidecarHash = computeSidecarHash(ir.sidecar);
  const frameOrigin: Vec3 = {
    x: ir.originalFrame.originalPosition.x,
    y: ir.originalFrame.originalPosition.y,
    z: ir.originalFrame.originalPosition.z,
  };
  const frameSignedSize: Vec3 = {
    x: ir.originalFrame.originalSignedSize.x,
    y: ir.originalFrame.originalSignedSize.y,
    z: ir.originalFrame.originalSignedSize.z,
  };
  const negativeShift: Vec3 = {
    x: ir.originalFrame.negativeShift.x,
    y: ir.originalFrame.negativeShift.y,
    z: ir.originalFrame.negativeShift.z,
  };
  const origMinCorner: Vec3 = {
    x: frameSignedSize.x < 0 ? frameOrigin.x + frameSignedSize.x + 1 : frameOrigin.x,
    y: frameSignedSize.y < 0 ? frameOrigin.y + frameSignedSize.y + 1 : frameOrigin.y,
    z: frameSignedSize.z < 0 ? frameOrigin.z + frameSignedSize.z + 1 : frameOrigin.z,
  };
  const effectiveMinCorner: Vec3 = {
    x: origMinCorner.x + negativeShift.x,
    y: origMinCorner.y + negativeShift.y,
    z: origMinCorner.z + negativeShift.z,
  };

  const h = crypto.createHash("sha256");
  h.update(
    [
      "site_v2",
      geometryHash,
      sidecarHash,
      sourceFileSha256,
      String(ir.dataVersion),
      dimensionId ?? "",
      `${frameOrigin.x},${frameOrigin.y},${frameOrigin.z}`,
      `${frameSignedSize.x},${frameSignedSize.y},${frameSignedSize.z}`,
      `${negativeShift.x},${negativeShift.y},${negativeShift.z}`,
      `${effectiveMinCorner.x},${effectiveMinCorner.y},${effectiveMinCorner.z}`,
      `${ir.size.x}x${ir.size.y}x${ir.size.z}`,
    ].join("|"),
  );
  const compositeDigest = h.digest("hex");

  return {
    geometryHash,
    sidecarHash,
    sourceFileSha256,
    dataVersion: ir.dataVersion,
    ...(dimensionId !== undefined ? { dimensionId } : {}),
    frameOrigin,
    frameSignedSize,
    compositeDigest,
  };
}

export interface BuildSnapshotOptions {
  readonly buildProfile?: BuildProfile;
  readonly palettePolicy?: Partial<PalettePolicy>;
  readonly pins?: readonly SpatialIntentPin[];
  readonly baseDefectFingerprints?: ReadonlySet<DefectFingerprint>;
  readonly snapshot?: McVersionSnapshot;
  readonly customPackPaths?: readonly string[];
}

export function createBaseAnalysisSnapshot(
  ir: CanonicalVoxelIR,
  options: BuildSnapshotOptions = {},
): { readonly snapshot: BaseAnalysisSnapshot; readonly lockResult: LockComputationResult } {
  const mcSnap = options.snapshot ?? loadMc12111Snapshot();
  const buildProfile: BuildProfile = options.buildProfile ?? "survival_base";
  const palettePolicy: PalettePolicy = {
    excludeSurvivalUnobtainable: options.palettePolicy?.excludeSurvivalUnobtainable ?? (buildProfile === "survival_base"),
    softPenalizeExpensive: options.palettePolicy?.softPenalizeExpensive ?? (buildProfile === "survival_base"),
    survivalTier: options.palettePolicy?.survivalTier,
    recycleFirst: options.palettePolicy?.recycleFirst ?? (buildProfile === "survival_base"),
    excludedBlockIds: options.palettePolicy?.excludedBlockIds ?? [],
    preferredBlockIds: options.palettePolicy?.preferredBlockIds ?? [],
  };
  const lockResult = computeTopologicalPermissionMask(ir, mcSnap, { buildProfile });
  const skeleton = extractHardFactSkeleton(ir, mcSnap, {
    includeRecycleStock: buildProfile === "survival_base" && palettePolicy.recycleFirst,
  });

  const versionPair: ProjectVersionPair = {
    edition: ir.edition,
    versionId: ir.versionId,
    targetDataVersion: ir.dataVersion,
    renderAssetSource: { customPackPaths: options.customPackPaths ? [...options.customPackPaths] : [], isProceduralFallback: false },
  };

  // Pre-screen available vanilla blocks by role (never creative-only when survival filter active)
  const excludedSet = new Set(palettePolicy.excludedBlockIds);
  const availableWall: string[] = [];
  const availableRoof: string[] = [];
  const availableTrim: string[] = [];
  for (const id of Object.keys(mcSnap.blocks)) {
    if (excludedSet.has(id)) continue;
    const phys = getBlockPhysics(mcSnap, { blockId: id, properties: {}, stateStr: id });
    if (palettePolicy.excludeSurvivalUnobtainable && phys.survivalClass === "C_CREATIVE_ONLY") continue;
    if (id.endsWith("_planks") || id.endsWith("_bricks") || id.endsWith("_concrete") || id.endsWith("_terracotta")) {
      availableWall.push(id);
    } else if (id.endsWith("_stairs") || id.endsWith("_slab")) {
      availableRoof.push(id);
    } else if (id.endsWith("_log") || id.endsWith("_wall") || id.endsWith("_fence")) {
      availableTrim.push(id);
    }
  }

  const baseSnapshot: BaseAnalysisSnapshot = {
    baseVolumeHash: computeBaseVolumeHash(ir),
    versionPair,
    buildProfile,
    palettePolicy,
    permissionMask: lockResult.permissionMask,
    baseDefectFingerprints: options.baseDefectFingerprints ?? new Set<DefectFingerprint>(),
    availablePaletteByRole: { wall: availableWall, roof: availableRoof, trim: availableTrim },
    pins: options.pins ?? [],
    skeleton,
  };

  return { snapshot: baseSnapshot, lockResult };
}
