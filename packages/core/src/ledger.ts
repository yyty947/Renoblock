import {
  coordsFromIndex,
  makeBlockState,
  parseStateStr,
  PermissionCode,
  posKey,
  voxelIndex,
  VoxelPresence,
  type BlockStateSpec,
  type Bounds3,
  type CanonicalVoxelIR,
  type CompactPatchOp,
  type DimensionId,
  type GroupDecisionRecord,
  type GroupedPatchArtifact,
  type GroupToggleState,
  type RawNbtSidecar,
  type SiteIdentityDigest,
  type Vec3,
  type VoxelPresenceValue,
} from "@renoblock/contracts";
import { loadVersionSnapshotOrFallbackReadOnly, type McVersionSnapshot } from "@renoblock/io";
import {
  canonicalizeForHash,
  computeCanonicalIrContentDigest,
  computeSidecarHash,
  computeSiteIdentityDigest,
  computeStableSiteIdentityDigest,
} from "./locks.js";
import { postEditSnap2Hop } from "./update-shape.js";

export type VoxelLedgerStatus =
  | "built_as_planned"
  | "unbuilt_pending"
  | "player_hand_edited"
  | "runtime_state_only"
  | "permanently_rejected_respected"
  | "temporarily_hidden"
  | "ambiguous_conflict";

export interface VoxelLedgerEntry {
  readonly pos: Vec3;
  readonly status: VoxelLedgerStatus;
  readonly ownerGroupId: string | null;
  readonly decisionState: GroupToggleState | null;
  readonly basePresence: VoxelPresenceValue;
  readonly baseStateStr: string | null;
  readonly plannedPresence: VoxelPresenceValue | null;
  readonly plannedStateStr: string | null;
  readonly livePresence: VoxelPresenceValue;
  readonly liveStateStr: string | null;
  readonly sidecarChanged: boolean;
  readonly reason?: string;
  readonly note?: string;
}

export interface GroupLedgerProgress {
  readonly groupId: string;
  readonly order: number;
  readonly decisionState: GroupToggleState;
  readonly ownedVoxelCount: number;
  readonly builtAsPlannedCount: number;
  readonly unbuiltPendingCount: number;
  readonly playerHandEditedCount: number;
  readonly runtimeStateOnlyCount: number;
  readonly permanentlyRejectedRespectedCount: number;
  readonly temporarilyHiddenCount: number;
  readonly ambiguousConflictCount: number;
  readonly completionRatio: number;
}

export interface ConstructionLedgerSummary {
  readonly totalTrackedVoxels: number;
  readonly builtAsPlannedCount: number;
  readonly unbuiltPendingCount: number;
  readonly playerHandEditedCount: number;
  readonly architecturalHandEditCount: number;
  readonly runtimeStateOnlyCount: number;
  readonly permanentlyRejectedRespectedCount: number;
  readonly temporarilyHiddenCount: number;
  readonly ambiguousConflictCount: number;
  readonly sidecarModifiedCount: number;
  readonly protectedHandEditCount: number;
  readonly hasBlockingConflicts: boolean;
  readonly canAutoContinue: boolean;
  readonly continuationGuards: {
    readonly mustLockPositions: readonly Vec3[];
    readonly mustNotResurrectGroupIds: readonly string[];
    readonly deferredOrHiddenGroupIds: readonly string[];
    readonly requiresUserResolution: boolean;
    readonly blockingReasons: readonly string[];
  };
}

export interface ConstructionLedgerReport {
  readonly frameAligned: boolean;
  readonly baseSiteDigest: string;
  readonly liveSiteDigest: string;
  readonly baseContentDigest: string;
  readonly liveContentDigest: string;
  readonly baseSiteIdentity: SiteIdentityDigest;
  readonly liveSiteIdentity: SiteIdentityDigest;
  readonly entries: readonly VoxelLedgerEntry[];
  readonly groupProgress: Readonly<Record<string, GroupLedgerProgress>>;
  readonly protectedHandEditPositions: readonly Vec3[];
  readonly runtimeStateOnlyPositions: readonly Vec3[];
  readonly permanentlyRejectedGroupIds: readonly string[];
  readonly temporarilyHiddenGroupIds: readonly string[];
  readonly ambiguousConflicts: readonly VoxelLedgerEntry[];
  readonly summary: ConstructionLedgerSummary;
}

export interface ReconcileConstructionLedgerParams {
  readonly lastConfirmedBaseIr: CanonicalVoxelIR;
  readonly previousPatch: GroupedPatchArtifact;
  readonly lastMaterializedIr?: CanonicalVoxelIR;
  readonly groupDecisions?: readonly GroupDecisionRecord[];
  readonly permanentlyRejectedGroupIds?: readonly string[];
  readonly temporarilyHiddenGroupIds?: readonly string[];
  readonly currentLiveSiteIr: CanonicalVoxelIR;
  readonly baseSourceFileSha256?: string;
  readonly liveSourceFileSha256?: string;
  readonly dimensionId?: DimensionId;
  readonly worldBounds?: Bounds3;
  /**
   * When true, computes `liveSiteIdentity` / `liveSiteDigest` from pure canonical content
   * (`computeStableSiteIdentityDigest`) so repeated world reconciliations yield identical digests
   * regardless of `.litematic` timestamps or `liveSourceFileSha256`.
   */
  readonly stableLiveContentDigest?: boolean;
  readonly snapshot?: McVersionSnapshot;
}

interface NormalizedVoxelValue {
  readonly presence: VoxelPresenceValue;
  readonly stateStr: string | null;
}

interface VoxelOwnership {
  readonly pos: Vec3;
  readonly groupId: string;
  readonly decisionState: GroupToggleState;
  readonly planned: NormalizedVoxelValue;
  readonly invalidPlannedState: boolean;
}

const HORIZ4: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const FENCE_PANE_CONN_PROPS = new Set<string>(["north", "south", "east", "west"]);
const WALL_CONN_PROPS = new Set<string>(["north", "south", "east", "west", "up"]);
const STAIR_CONN_PROPS = new Set<string>(["shape"]);

// World-Audit B: Strict allowlists for harmless daily-play living-world runtime state deltas.
const RUNTIME_AGE_GROWTH_BLOCKS = new Set<string>([
  "minecraft:wheat",
  "minecraft:carrots",
  "minecraft:potatoes",
  "minecraft:beetroots",
  "minecraft:nether_wart",
  "minecraft:cocoa",
  "minecraft:sweet_berry_bush",
  "minecraft:torchflower_crop",
  "minecraft:pitcher_crop",
  "minecraft:melon_stem",
  "minecraft:pumpkin_stem",
  "minecraft:sugar_cane",
  "minecraft:cactus",
  "minecraft:bamboo",
  "minecraft:bamboo_sapling",
  "minecraft:kelp",
  "minecraft:weeping_vines",
  "minecraft:twisting_vines",
  "minecraft:cave_vines",
  "minecraft:chorus_flower",
  "minecraft:mangrove_propagule",
]);

const RUNTIME_LIT_BLOCKS = new Set<string>([
  "minecraft:furnace",
  "minecraft:smoker",
  "minecraft:blast_furnace",
  "minecraft:campfire",
  "minecraft:soul_campfire",
  "minecraft:candle",
  "minecraft:candle_cake",
]);

const RUNTIME_SNOWY_BLOCKS = new Set<string>([
  "minecraft:grass_block",
  "minecraft:mycelium",
  "minecraft:podzol",
]);

const RUNTIME_BEEHIVE_BLOCKS = new Set<string>([
  "minecraft:beehive",
  "minecraft:bee_nest",
]);

const RUNTIME_CONTAINER_BE_IDS = new Set<string>([
  "minecraft:chest",
  "minecraft:trapped_chest",
  "minecraft:barrel",
  "minecraft:shulker_box",
  "minecraft:copper_chest",
  "minecraft:hopper",
  "minecraft:dispenser",
  "minecraft:dropper",
  "minecraft:crafter",
  "minecraft:furnace",
  "minecraft:blast_furnace",
  "minecraft:smoker",
  "minecraft:brewing_stand",
  "minecraft:chiseled_bookshelf",
  "minecraft:decorated_pot",
  "minecraft:campfire",
  "minecraft:soul_campfire",
  "minecraft:beehive",
  "minecraft:bee_nest",
]);

const BASE_CONTAINER_RUNTIME_NBT_KEYS = new Set<string>(["Items"]);
const FURNACE_RUNTIME_NBT_KEYS = new Set<string>([
  "Items",
  "BurnTime",
  "CookTime",
  "CookTimeTotal",
  "lit_time_remaining",
  "lit_total_time",
  "cooking_time_spent",
  "cooking_total_time",
  "RecipesUsed",
  "recipes_used",
]);
const BREWING_RUNTIME_NBT_KEYS = new Set<string>(["Items", "BrewTime", "Fuel"]);
const HOPPER_RUNTIME_NBT_KEYS = new Set<string>(["Items", "TransferCooldown"]);
const CRAFTER_RUNTIME_NBT_KEYS = new Set<string>(["Items", "crafting_ticks_remaining", "triggered"]);
const CAMPFIRE_RUNTIME_NBT_KEYS = new Set<string>(["Items", "CookingTimes", "CookingTotalTimes"]);
const BEEHIVE_RUNTIME_NBT_KEYS = new Set<string>(["bees", "Bees", "flower_pos"]);
const BOOKSHELF_RUNTIME_NBT_KEYS = new Set<string>(["Items", "last_interacted_slot"]);
const DECORATED_POT_RUNTIME_NBT_KEYS = new Set<string>(["item"]);

const NON_MOBILE_FIXTURE_ENTITY_IDS = new Set<string>([
  "minecraft:painting",
  "minecraft:item_frame",
  "minecraft:glow_item_frame",
  "minecraft:leash_knot",
  "minecraft:armor_stand",
  "minecraft:end_crystal",
  "minecraft:block_display",
  "minecraft:item_display",
  "minecraft:text_display",
  "minecraft:interaction",
  "minecraft:marker",
  "minecraft:minecart",
  "minecraft:chest_minecart",
  "minecraft:hopper_minecart",
  "minecraft:furnace_minecart",
  "minecraft:tnt_minecart",
  "minecraft:command_block_minecart",
  "minecraft:spawner_minecart",
]);

const MOBILE_LIVING_ENTITY_IDS = new Set<string>([
  // Passive / livestock / pets / villagers / golems
  "minecraft:cow",
  "minecraft:mooshroom",
  "minecraft:sheep",
  "minecraft:pig",
  "minecraft:chicken",
  "minecraft:rabbit",
  "minecraft:horse",
  "minecraft:donkey",
  "minecraft:mule",
  "minecraft:llama",
  "minecraft:trader_llama",
  "minecraft:camel",
  "minecraft:sniffer",
  "minecraft:wolf",
  "minecraft:cat",
  "minecraft:ocelot",
  "minecraft:fox",
  "minecraft:parrot",
  "minecraft:axolotl",
  "minecraft:frog",
  "minecraft:tadpole",
  "minecraft:turtle",
  "minecraft:panda",
  "minecraft:polar_bear",
  "minecraft:goat",
  "minecraft:bee",
  "minecraft:strider",
  "minecraft:armadillo",
  "minecraft:bat",
  "minecraft:squid",
  "minecraft:glow_squid",
  "minecraft:cod",
  "minecraft:salmon",
  "minecraft:pufferfish",
  "minecraft:tropical_fish",
  "minecraft:dolphin",
  "minecraft:allay",
  "minecraft:villager",
  "minecraft:wandering_trader",
  "minecraft:iron_golem",
  "minecraft:snow_golem",
  "minecraft:happy_ghast",
  "minecraft:copper_golem",
  // Neutral / hostile wandering mobs
  "minecraft:zombie",
  "minecraft:zombie_villager",
  "minecraft:skeleton",
  "minecraft:creeper",
  "minecraft:spider",
  "minecraft:cave_spider",
  "minecraft:enderman",
  "minecraft:witch",
  "minecraft:slime",
  "minecraft:magma_cube",
  "minecraft:drowned",
  "minecraft:husk",
  "minecraft:stray",
  "minecraft:bogged",
  "minecraft:breeze",
  "minecraft:phantom",
  "minecraft:pillager",
  "minecraft:vindicator",
  "minecraft:evoker",
  "minecraft:ravager",
  "minecraft:vex",
  "minecraft:piglin",
  "minecraft:piglin_brute",
  "minecraft:zombified_piglin",
  "minecraft:hoglin",
  "minecraft:zoglin",
  "minecraft:blaze",
  "minecraft:ghast",
  "minecraft:wither_skeleton",
  "minecraft:silverfish",
  "minecraft:endermite",
  "minecraft:guardian",
  "minecraft:elder_guardian",
  "minecraft:warden",
  "minecraft:creaking",
  "minecraft:skeleton_horse",
  "minecraft:zombie_horse",
]);

function allowedHarmlessRuntimeBlockProps(blockId: string): ReadonlySet<string> | null {
  const props = new Set<string>();
  if (RUNTIME_AGE_GROWTH_BLOCKS.has(blockId)) {
    props.add("age");
  }
  if (blockId.endsWith("_sapling") || blockId === "minecraft:bamboo" || blockId === "minecraft:mangrove_propagule") {
    props.add("stage");
  }
  if (
    (blockId.endsWith("_door") && blockId !== "minecraft:iron_door") ||
    (blockId.endsWith("_trapdoor") && blockId !== "minecraft:iron_trapdoor") ||
    blockId.endsWith("_fence_gate") ||
    blockId === "minecraft:barrel"
  ) {
    props.add("open");
  }
  if (
    RUNTIME_LIT_BLOCKS.has(blockId) ||
    blockId.endsWith("_candle") ||
    blockId.endsWith("_candle_cake")
  ) {
    props.add("lit");
  }
  if (blockId === "minecraft:farmland") {
    props.add("moisture");
  }
  if (RUNTIME_SNOWY_BLOCKS.has(blockId)) {
    props.add("snowy");
  }
  if (blockId === "minecraft:composter") {
    props.add("level");
  }
  if (blockId === "minecraft:cake") {
    props.add("bites");
  }
  if (RUNTIME_BEEHIVE_BLOCKS.has(blockId)) {
    props.add("honey_level");
  }
  return props.size > 0 ? props : null;
}

/**
 * Returns true iff both values are BLOCKs with the exact same `blockId` and EVERY differing property
 * is strictly a harmless in-game runtime/living-world state property (crop `age`, door/trapdoor/gate `open`,
 * furnace/campfire/candle `lit`, farmland `moisture`, grass `snowy`, composter `level`, cake `bites`,
 * beehive `honey_level`, sapling `stage`). Rejects any rotation, facing, half, hinge, waterlogged, powered,
 * redstone, or blockId changes!
 */
function isHarmlessRuntimeBlockStateDiff(a: NormalizedVoxelValue, b: NormalizedVoxelValue): boolean {
  if (a.presence !== VoxelPresence.BLOCK || b.presence !== VoxelPresence.BLOCK) return false;
  if (!a.stateStr || !b.stateStr) return false;
  if (a.stateStr === b.stateStr) return false;
  const specA = parseStateStr(a.stateStr);
  const specB = parseStateStr(b.stateStr);
  if (specA.blockId !== specB.blockId) return false;
  const allowed = allowedHarmlessRuntimeBlockProps(specA.blockId);
  if (!allowed) return false;

  const keys = new Set<string>([...Object.keys(specA.properties), ...Object.keys(specB.properties)]);
  let hasRuntimeDiff = false;
  for (const k of keys) {
    if (specA.properties[k] !== specB.properties[k]) {
      if (!allowed.has(k)) return false;
      hasRuntimeDiff = true;
    }
  }
  return hasRuntimeDiff;
}

function isRuntimeContainerBeId(beId: string): boolean {
  return (
    RUNTIME_CONTAINER_BE_IDS.has(beId) ||
    beId.endsWith("_shulker_box") ||
    beId.endsWith("_copper_chest")
  );
}

function getAllowedRuntimeBeNbtKeys(beId: string): ReadonlySet<string> {
  if (beId === "minecraft:furnace" || beId === "minecraft:blast_furnace" || beId === "minecraft:smoker") {
    return FURNACE_RUNTIME_NBT_KEYS;
  }
  if (beId === "minecraft:brewing_stand") return BREWING_RUNTIME_NBT_KEYS;
  if (beId === "minecraft:hopper") return HOPPER_RUNTIME_NBT_KEYS;
  if (beId === "minecraft:crafter") return CRAFTER_RUNTIME_NBT_KEYS;
  if (beId === "minecraft:campfire" || beId === "minecraft:soul_campfire") return CAMPFIRE_RUNTIME_NBT_KEYS;
  if (beId === "minecraft:beehive" || beId === "minecraft:bee_nest") return BEEHIVE_RUNTIME_NBT_KEYS;
  if (beId === "minecraft:chiseled_bookshelf") return BOOKSHELF_RUNTIME_NBT_KEYS;
  if (beId === "minecraft:decorated_pot") return DECORATED_POT_RUNTIME_NBT_KEYS;
  return BASE_CONTAINER_RUNTIME_NBT_KEYS;
}

function stripAllowedNbtKeys(
  rawNbt: unknown,
  allowedKeys: ReadonlySet<string>,
): Record<string, unknown> | null {
  if (typeof rawNbt !== "object" || rawNbt === null || Array.isArray(rawNbt)) return null;
  const obj = rawNbt as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(obj)) {
    if (allowedKeys.has(k)) continue;
    out[k] = obj[k];
  }
  return out;
}

function isHarmlessContainerBeChange(
  baseBEs: readonly RawNbtSidecar["blockEntities"][number][],
  liveBEs: readonly RawNbtSidecar["blockEntities"][number][],
  baseVal: NormalizedVoxelValue,
  liveVal: NormalizedVoxelValue,
): boolean {
  if (baseVal.presence !== VoxelPresence.BLOCK || liveVal.presence !== VoxelPresence.BLOCK) return false;
  if (baseBEs.length !== 1 || liveBEs.length !== 1) return false;
  const b = baseBEs[0]!;
  const l = liveBEs[0]!;
  if (b.meta.id !== l.meta.id) return false;
  if (!vec3Eq(b.pos, l.pos)) return false;
  if (b.meta.hasSignText !== l.meta.hasSignText) return false;
  if (!isRuntimeContainerBeId(b.meta.id)) return false;

  const allowedKeys = getAllowedRuntimeBeNbtKeys(b.meta.id);
  const strippedBase = stripAllowedNbtKeys(b.rawNbt, allowedKeys);
  const strippedLive = stripAllowedNbtKeys(l.rawNbt, allowedKeys);
  if (!strippedBase || !strippedLive) return false;
  return canonicalizeForHash(strippedBase) === canonicalizeForHash(strippedLive);
}

function isNonHangingMobileEntity(ent: RawNbtSidecar["entities"][number]): boolean {
  const id = ent.meta.id;
  if (NON_MOBILE_FIXTURE_ENTITY_IDS.has(id)) return false;
  if (id.endsWith("_boat") || id.endsWith("_chest_boat") || id.endsWith("_raft") || id.endsWith("_chest_raft")) {
    return false;
  }
  if (id.endsWith("_minecart") || id.endsWith("_display")) return false;
  if (ent.meta.anchor.kind === "block_pos" || ent.meta.anchor.kind === "legacy_tile") {
    return false;
  }
  return MOBILE_LIVING_ENTITY_IDS.has(id);
}

function doesMobileEntityCollideWithActiveOps(
  ent: RawNbtSidecar["entities"][number],
  activeOwnershipByKey: ReadonlyMap<string, VoxelOwnership>,
): boolean {
  const ap = ent.meta.anchor.pos;
  const p = ent.meta.pos;
  const minX = Number.isInteger(p.x) ? ap.x : Math.min(ap.x, Math.floor(p.x - 0.45));
  const maxX = Number.isInteger(p.x) ? ap.x : Math.max(ap.x, Math.floor(p.x + 0.45));
  const minZ = Number.isInteger(p.z) ? ap.z : Math.min(ap.z, Math.floor(p.z - 0.45));
  const maxZ = Number.isInteger(p.z) ? ap.z : Math.max(ap.z, Math.floor(p.z + 0.45));
  const bodyHeight = Math.max(2, Math.ceil(ent.meta.boundingSize?.y ?? 2));
  const maxY = ap.y + bodyHeight - 1;

  for (let cx = minX; cx <= maxX; cx++) {
    for (let cz = minZ; cz <= maxZ; cz++) {
      for (let cy = ap.y; cy <= maxY; cy++) {
        if (activeOwnershipByKey.has(posKey(cx, cy, cz))) {
          return true;
        }
      }
      const floorOp = activeOwnershipByKey.get(posKey(cx, ap.y - 1, cz));
      if (floorOp && floorOp.planned.presence === VoxelPresence.AIR) {
        return true;
      }
    }
  }
  return false;
}

function canonicalizeEntityBucket(items: readonly RawNbtSidecar["entities"][number][]): string {
  return items.map((item) => canonicalizeForHash(item)).sort().join("\n");
}

function isHarmlessMobileEntityChange(
  baseEnts: readonly RawNbtSidecar["entities"][number][],
  liveEnts: readonly RawNbtSidecar["entities"][number][],
  activeOwnershipByKey: ReadonlyMap<string, VoxelOwnership>,
): boolean {
  const baseStatic: RawNbtSidecar["entities"][number][] = [];
  const liveStatic: RawNbtSidecar["entities"][number][] = [];
  const liveMobile: RawNbtSidecar["entities"][number][] = [];

  for (const ent of baseEnts) {
    if (!isNonHangingMobileEntity(ent)) {
      baseStatic.push(ent);
    }
  }
  for (const ent of liveEnts) {
    if (!isNonHangingMobileEntity(ent)) {
      liveStatic.push(ent);
    } else {
      liveMobile.push(ent);
    }
  }

  // Any hanging/static fixture entity change (painting, item_frame, armor_stand, minecart, etc.) is NEVER harmless!
  if (canonicalizeEntityBucket(baseStatic) !== canonicalizeEntityBucket(liveStatic)) {
    return false;
  }

  // Any live mobile entity colliding with an active planned op (body, head, or demolished floor) is NEVER harmless!
  for (const ent of liveMobile) {
    if (doesMobileEntityCollideWithActiveOps(ent, activeOwnershipByKey)) {
      return false;
    }
  }
  return true;
}

function isVanillaAirId(blockId: string): boolean {
  return (
    blockId === "minecraft:air" ||
    blockId === "minecraft:cave_air" ||
    blockId === "minecraft:void_air"
  );
}

function isFence(id: string): boolean {
  return id.endsWith("_fence");
}
function isWall(id: string): boolean {
  return id.endsWith("_wall");
}
function isPaneOrBars(id: string): boolean {
  return id.endsWith("_pane") || id === "minecraft:iron_bars";
}
function isStairs(id: string): boolean {
  return id.endsWith("_stairs");
}

function allowedAutoConnProps(blockId: string): ReadonlySet<string> | null {
  if (isFence(blockId) || isPaneOrBars(blockId)) return FENCE_PANE_CONN_PROPS;
  if (isWall(blockId)) return WALL_CONN_PROPS;
  if (isStairs(blockId)) return STAIR_CONN_PROPS;
  return null;
}

/**
 * Returns true iff both values are BLOCKs with the exact same vanilla connection-family blockId
 * and EVERY differing property is strictly a vanilla auto-connection property (`north/south/east/west/up/shape`).
 * Rejects any manual changes to blockId, facing, half, waterlogged, open, powered, etc.
 */
function isStrictAutoConnectionDiff(a: NormalizedVoxelValue, b: NormalizedVoxelValue): boolean {
  if (a.presence !== VoxelPresence.BLOCK || b.presence !== VoxelPresence.BLOCK) return false;
  if (!a.stateStr || !b.stateStr) return false;
  if (a.stateStr === b.stateStr) return false;
  const specA = parseStateStr(a.stateStr);
  const specB = parseStateStr(b.stateStr);
  if (specA.blockId !== specB.blockId) return false;
  const allowed = allowedAutoConnProps(specA.blockId);
  if (!allowed) return false;

  const keys = new Set<string>([...Object.keys(specA.properties), ...Object.keys(specB.properties)]);
  let hasConnDiff = false;
  for (const k of keys) {
    if (specA.properties[k] !== specB.properties[k]) {
      if (!allowed.has(k)) return false;
      hasConnDiff = true;
    }
  }
  return hasConnDiff;
}

function vec3Eq(a: Vec3, b: Vec3): boolean {
  return a.x === b.x && a.y === b.y && a.z === b.z;
}

function computeMinCorner(origin: Vec3, signedSize: Vec3): Vec3 {
  return {
    x: signedSize.x < 0 ? origin.x + signedSize.x + 1 : origin.x,
    y: signedSize.y < 0 ? origin.y + signedSize.y + 1 : origin.y,
    z: signedSize.z < 0 ? origin.z + signedSize.z + 1 : origin.z,
  };
}

function effectiveWorldOrigin(origin: Vec3, signedSize: Vec3, negativeShift: Vec3): Vec3 {
  const minCorner = computeMinCorner(origin, signedSize);
  return {
    x: minCorner.x + negativeShift.x,
    y: minCorner.y + negativeShift.y,
    z: minCorner.z + negativeShift.z,
  };
}

function inBounds(pos: Vec3, size: Vec3): boolean {
  return pos.x >= 0 && pos.y >= 0 && pos.z >= 0 && pos.x < size.x && pos.y < size.y && pos.z < size.z;
}

function readNormalizedVoxel(ir: CanonicalVoxelIR, idx: number): NormalizedVoxelValue {
  const pres = ir.presence[idx]! as VoxelPresenceValue;
  if (pres === VoxelPresence.BLOCK) {
    const spec = ir.palette[ir.paletteIndices[idx]!];
    if (spec && !isVanillaAirId(spec.blockId)) {
      return { presence: VoxelPresence.BLOCK, stateStr: spec.stateStr };
    }
    return { presence: VoxelPresence.AIR, stateStr: null };
  }
  return { presence: pres, stateStr: null };
}

function readOpTarget(
  op: CompactPatchOp,
  palette: readonly BlockStateSpec[],
): { readonly value: NormalizedVoxelValue; readonly invalid: boolean } {
  if (op.newPresence === VoxelPresence.BLOCK) {
    if (op.newStateIdx === undefined) {
      return { value: { presence: VoxelPresence.BLOCK, stateStr: null }, invalid: true };
    }
    const spec = palette[op.newStateIdx];
    if (!spec) {
      return { value: { presence: VoxelPresence.BLOCK, stateStr: null }, invalid: true };
    }
    if (isVanillaAirId(spec.blockId)) {
      return { value: { presence: VoxelPresence.AIR, stateStr: null }, invalid: false };
    }
    return { value: { presence: VoxelPresence.BLOCK, stateStr: spec.stateStr }, invalid: false };
  }
  return { value: { presence: op.newPresence, stateStr: null }, invalid: false };
}

function voxelValuesEqual(a: NormalizedVoxelValue, b: NormalizedVoxelValue): boolean {
  return a.presence === b.presence && a.stateStr === b.stateStr;
}

function extractFiniteInt(val: unknown): number | null {
  if (typeof val === "number") return Number.isInteger(val) ? val : null;
  if (val instanceof Number) {
    const n = val.valueOf();
    return Number.isInteger(n) ? n : null;
  }
  if (typeof val === "object" && val !== null && typeof (val as { valueOf?: unknown }).valueOf === "function") {
    const prim = (val as { valueOf: () => unknown }).valueOf();
    if (typeof prim === "number" && Number.isInteger(prim)) return prim;
  }
  return null;
}

function extractTickPos(tick: unknown): Vec3 | null {
  if (typeof tick !== "object" || tick === null) return null;
  const obj = tick as Record<string, unknown>;

  const x = extractFiniteInt(obj.x ?? obj.X);
  const y = extractFiniteInt(obj.y ?? obj.Y);
  const z = extractFiniteInt(obj.z ?? obj.Z);
  if (x !== null && y !== null && z !== null) {
    return { x, y, z };
  }

  const posVal = obj.pos ?? obj.Pos;
  if (Array.isArray(posVal) && posVal.length >= 3) {
    const px = extractFiniteInt(posVal[0]);
    const py = extractFiniteInt(posVal[1]);
    const pz = extractFiniteInt(posVal[2]);
    if (px !== null && py !== null && pz !== null) {
      return { x: px, y: py, z: pz };
    }
  } else if (typeof posVal === "object" && posVal !== null) {
    const pObj = posVal as Record<string, unknown>;
    const px = extractFiniteInt(pObj.x ?? pObj.X);
    const py = extractFiniteInt(pObj.y ?? pObj.Y);
    const pz = extractFiniteInt(pObj.z ?? pObj.Z);
    if (px !== null && py !== null && pz !== null) {
      return { x: px, y: py, z: pz };
    }
  }
  return null;
}

interface PositionSidecarBucket {
  readonly pos: Vec3;
  readonly hash: string;
  readonly beHash: string;
  readonly entHash: string;
  readonly pbtHash: string;
  readonly pftHash: string;
  readonly blockEntities: readonly RawNbtSidecar["blockEntities"][number][];
  readonly entities: readonly RawNbtSidecar["entities"][number][];
  readonly pendingBlockTicks: readonly unknown[];
  readonly pendingFluidTicks: readonly unknown[];
}

const EMPTY_SIDECAR_HASH = computeSidecarHash({
  blockEntities: [],
  entities: [],
  pendingBlockTicks: [],
  pendingFluidTicks: [],
});

function buildPositionSidecarHashes(sidecar: RawNbtSidecar): {
  readonly byPos: Map<string, PositionSidecarBucket>;
  readonly unpositionedHash: string;
} {
  const beByPos = new Map<string, { readonly pos: Vec3; readonly items: RawNbtSidecar["blockEntities"][number][] }>();
  for (const be of sidecar.blockEntities) {
    const key = posKey(be.pos.x, be.pos.y, be.pos.z);
    let bucket = beByPos.get(key);
    if (!bucket) {
      bucket = { pos: { x: be.pos.x, y: be.pos.y, z: be.pos.z }, items: [] };
      beByPos.set(key, bucket);
    }
    bucket.items.push(be);
  }

  const entByPos = new Map<string, { readonly pos: Vec3; readonly items: RawNbtSidecar["entities"][number][] }>();
  for (const ent of sidecar.entities) {
    const ap = ent.meta.anchor.pos;
    const key = posKey(ap.x, ap.y, ap.z);
    let bucket = entByPos.get(key);
    if (!bucket) {
      bucket = { pos: { x: ap.x, y: ap.y, z: ap.z }, items: [] };
      entByPos.set(key, bucket);
    }
    bucket.items.push(ent);
  }

  const pbtByPos = new Map<string, { readonly pos: Vec3; readonly items: unknown[] }>();
  const unpositionedPbt: unknown[] = [];
  for (const tick of sidecar.pendingBlockTicks) {
    const tp = extractTickPos(tick);
    if (!tp) {
      unpositionedPbt.push(tick);
      continue;
    }
    const key = posKey(tp.x, tp.y, tp.z);
    let bucket = pbtByPos.get(key);
    if (!bucket) {
      bucket = { pos: tp, items: [] };
      pbtByPos.set(key, bucket);
    }
    bucket.items.push(tick);
  }

  const pftByPos = new Map<string, { readonly pos: Vec3; readonly items: unknown[] }>();
  const unpositionedPft: unknown[] = [];
  for (const tick of sidecar.pendingFluidTicks) {
    const tp = extractTickPos(tick);
    if (!tp) {
      unpositionedPft.push(tick);
      continue;
    }
    const key = posKey(tp.x, tp.y, tp.z);
    let bucket = pftByPos.get(key);
    if (!bucket) {
      bucket = { pos: tp, items: [] };
      pftByPos.set(key, bucket);
    }
    bucket.items.push(tick);
  }

  const allKeys = new Set<string>([
    ...beByPos.keys(),
    ...entByPos.keys(),
    ...pbtByPos.keys(),
    ...pftByPos.keys(),
  ]);
  const byPos = new Map<string, PositionSidecarBucket>();
  for (const key of allKeys) {
    const beBucket = beByPos.get(key);
    const entBucket = entByPos.get(key);
    const pbtBucket = pbtByPos.get(key);
    const pftBucket = pftByPos.get(key);
    const pos = beBucket?.pos ?? entBucket?.pos ?? pbtBucket?.pos ?? pftBucket!.pos;
    const blockEntities = beBucket?.items ?? [];
    const entities = entBucket?.items ?? [];
    const pendingBlockTicks = pbtBucket?.items ?? [];
    const pendingFluidTicks = pftBucket?.items ?? [];
    const hash = computeSidecarHash({
      blockEntities,
      entities,
      pendingBlockTicks,
      pendingFluidTicks,
    });
    const beHash =
      blockEntities.length === 0
        ? EMPTY_SIDECAR_HASH
        : computeSidecarHash({ blockEntities, entities: [], pendingBlockTicks: [], pendingFluidTicks: [] });
    const entHash =
      entities.length === 0
        ? EMPTY_SIDECAR_HASH
        : computeSidecarHash({ blockEntities: [], entities, pendingBlockTicks: [], pendingFluidTicks: [] });
    const pbtHash =
      pendingBlockTicks.length === 0
        ? EMPTY_SIDECAR_HASH
        : computeSidecarHash({ blockEntities: [], entities: [], pendingBlockTicks, pendingFluidTicks: [] });
    const pftHash =
      pendingFluidTicks.length === 0
        ? EMPTY_SIDECAR_HASH
        : computeSidecarHash({ blockEntities: [], entities: [], pendingBlockTicks: [], pendingFluidTicks });
    byPos.set(key, {
      pos,
      hash,
      beHash,
      entHash,
      pbtHash,
      pftHash,
      blockEntities,
      entities,
      pendingBlockTicks,
      pendingFluidTicks,
    });
  }

  const unpositionedHash = computeSidecarHash({
    blockEntities: [],
    entities: [],
    pendingBlockTicks: unpositionedPbt,
    pendingFluidTicks: unpositionedPft,
  });

  return { byPos, unpositionedHash };
}

function applyNormalizedWritesAndSnap(
  baseIr: CanonicalVoxelIR,
  writes: ReadonlyArray<{ readonly idx: number; readonly val: NormalizedVoxelValue }>,
  snapshot: McVersionSnapshot,
): { readonly ir: CanonicalVoxelIR; readonly editedIndices: ReadonlySet<number> } {
  const palette = [...baseIr.palette];
  const paletteMap = new Map<string, number>();
  palette.forEach((p, idx) => paletteMap.set(p.stateStr, idx));
  const presence = new Uint8Array(baseIr.presence);
  const paletteIndices = new Uint16Array(baseIr.paletteIndices);
  const editedIndices = new Set<number>();

  const intern = (spec: BlockStateSpec): number => {
    let idx = paletteMap.get(spec.stateStr);
    if (idx === undefined) {
      idx = palette.length;
      palette.push(spec);
      paletteMap.set(spec.stateStr, idx);
    }
    return idx;
  };
  const airIdx = intern(makeBlockState("minecraft:air"));

  for (const w of writes) {
    const prev = readNormalizedVoxel(baseIr, w.idx);
    if (voxelValuesEqual(prev, w.val)) continue;
    if (w.val.presence === VoxelPresence.BLOCK && w.val.stateStr) {
      presence[w.idx] = VoxelPresence.BLOCK;
      paletteIndices[w.idx] = intern(parseStateStr(w.val.stateStr));
    } else {
      presence[w.idx] = w.val.presence;
      paletteIndices[w.idx] = airIdx;
    }
    editedIndices.add(w.idx);
  }

  const directIr: CanonicalVoxelIR = { ...baseIr, palette, presence, paletteIndices };
  if (editedIndices.size === 0) {
    return { ir: directIr, editedIndices };
  }
  const vol = baseIr.size.x * baseIr.size.y * baseIr.size.z;
  const allGreenMask = new Uint8Array(vol).fill(PermissionCode.GREEN);
  const settledIr = postEditSnap2Hop(directIr, editedIndices, allGreenMask, new Set<number>(), snapshot);
  return { ir: settledIr, editedIndices };
}

function hasBuiltCausalNeighbor(
  pos: Vec3,
  blockId: string,
  builtEditedIndices: ReadonlySet<number>,
  size: Vec3,
  liveIr: CanonicalVoxelIR,
): boolean {
  if (builtEditedIndices.size === 0) return false;
  // Direct horizontal neighbor built?
  for (const [dx, dz] of HORIZ4) {
    const nx = pos.x + dx;
    const nz = pos.z + dz;
    if (nx < 0 || nz < 0 || nx >= size.x || nz >= size.z) continue;
    if (builtEditedIndices.has(voxelIndex(nx, pos.y, nz, size))) return true;
  }
  // Vertical wall column cascade: walk upward through contiguous *_wall cells checking above & horizontal neighbors
  if (isWall(blockId)) {
    for (let cy = pos.y + 1; cy < size.y; cy++) {
      const ci = voxelIndex(pos.x, cy, pos.z, size);
      if (builtEditedIndices.has(ci)) return true;
      const cell = readNormalizedVoxel(liveIr, ci);
      if (cell.presence !== VoxelPresence.BLOCK || !cell.stateStr) break;
      const cSpec = parseStateStr(cell.stateStr);
      if (!isWall(cSpec.blockId)) break;
      for (const [dx, dz] of HORIZ4) {
        const nx = pos.x + dx;
        const nz = pos.z + dz;
        if (nx < 0 || nz < 0 || nx >= size.x || nz >= size.z) continue;
        if (builtEditedIndices.has(voxelIndex(nx, cy, nz, size))) return true;
      }
    }
  }
  return false;
}

function compareVec3Yzx(a: Vec3, b: Vec3): number {
  return a.y - b.y || a.z - b.z || a.x - b.x;
}

/**
 * Tri-Way Construction Ledger (Pillar C Stage 1-2, hardened for P0-14):
 * Reconciles `lastConfirmedBaseIr` + `previousPatch` (with real materialized/settled state and explicit player
 * group decisions) against `currentLiveSiteIr` using exact per-voxel op ownership and complete position-keyed
 * sidecar hashes (blockEntities, entities, pendingBlockTicks, pendingFluidTicks).
 * Never guesses coordinates on frame/identity mismatch, never lets non-enabled groups override enabled ownership,
 * separates vanilla auto-connected neighbors (`derived_connection_match`) from genuine player hand-edits,
 * never resurrects `permanently_rejected` groups, and flags sidecar-only mutations as `ambiguous_conflict`.
 */
export function reconcileConstructionLedger(
  params: ReconcileConstructionLedgerParams,
): ConstructionLedgerReport {
  const { lastConfirmedBaseIr, previousPatch, currentLiveSiteIr } = params;
  const snapshot = params.snapshot ?? loadVersionSnapshotOrFallbackReadOnly(lastConfirmedBaseIr.dataVersion);

  const dimensionId = params.dimensionId ?? previousPatch.baseSiteIdentity.dimensionId;
  const baseSourceSha = params.baseSourceFileSha256 ?? previousPatch.baseSiteIdentity.sourceFileSha256;
  const liveSourceSha = params.liveSourceFileSha256 ?? baseSourceSha;

  const baseContentDigest = computeCanonicalIrContentDigest(lastConfirmedBaseIr, {
    dimensionId,
    worldBounds: params.worldBounds,
  });
  const liveContentDigest = computeCanonicalIrContentDigest(currentLiveSiteIr, {
    dimensionId,
    worldBounds: params.worldBounds,
  });

  const legacyBaseIdentity = computeSiteIdentityDigest(lastConfirmedBaseIr, baseSourceSha, dimensionId);
  const stableBaseIdentity = computeStableSiteIdentityDigest(lastConfirmedBaseIr, {
    dimensionId,
    worldBounds: params.worldBounds,
  });
  const useStableBaseIdentity =
    legacyBaseIdentity.compositeDigest !== previousPatch.baseSiteIdentity.compositeDigest &&
    stableBaseIdentity.compositeDigest === previousPatch.baseSiteIdentity.compositeDigest;
  const baseSiteIdentity = useStableBaseIdentity ? stableBaseIdentity : legacyBaseIdentity;
  const liveSiteIdentity =
    params.stableLiveContentDigest === true || useStableBaseIdentity
      ? computeStableSiteIdentityDigest(currentLiveSiteIr, {
          dimensionId,
          worldBounds: params.worldBounds,
        })
      : computeSiteIdentityDigest(currentLiveSiteIr, liveSourceSha, dimensionId);
  const baseSiteDigest = baseSiteIdentity.compositeDigest;
  const liveSiteDigest = liveSiteIdentity.compositeDigest;

  // Resolve deterministic per-group decision state:
  // `permanently_rejected` is strictly distinct from `temporarily_hidden` / `deferred` and never silently resurrected.
  const decisionMap = new Map<string, GroupToggleState>();
  if (params.groupDecisions && params.groupDecisions.length > 0) {
    const orderedDecisions = [...params.groupDecisions].sort((a, b) => {
      if (a.decidedAtIso && b.decidedAtIso && a.decidedAtIso !== b.decidedAtIso) {
        return a.decidedAtIso.localeCompare(b.decidedAtIso);
      }
      return 0;
    });
    for (const rec of orderedDecisions) {
      decisionMap.set(rec.groupId, rec.state);
    }
  }
  if (params.temporarilyHiddenGroupIds) {
    for (const gid of params.temporarilyHiddenGroupIds) {
      if (decisionMap.get(gid) !== "permanently_rejected") {
        decisionMap.set(gid, "temporarily_hidden");
      }
    }
  }
  if (params.permanentlyRejectedGroupIds) {
    for (const gid of params.permanentlyRejectedGroupIds) {
      decisionMap.set(gid, "permanently_rejected");
    }
  }

  const sortedGroups = [...previousPatch.groups].sort(
    (a, b) => a.order - b.order || a.groupId.localeCompare(b.groupId),
  );
  for (const g of sortedGroups) {
    if (!decisionMap.has(g.groupId)) {
      decisionMap.set(g.groupId, "enabled");
    }
  }

  const permanentlyRejectedGroupIds = [...decisionMap.entries()]
    .filter(([, state]) => state === "permanently_rejected")
    .map(([gid]) => gid)
    .sort();
  const temporarilyHiddenGroupIds = [...decisionMap.entries()]
    .filter(([, state]) => state === "temporarily_hidden")
    .map(([gid]) => gid)
    .sort();
  const deferredOrHiddenGroupIds = [...decisionMap.entries()]
    .filter(([, state]) => state === "temporarily_hidden" || state === "deferred")
    .map(([gid]) => gid)
    .sort();

  // Check strict frame alignment AND baseSiteIdentity digest binding BEFORE touching any coordinates.
  const baseOrigin = effectiveWorldOrigin(
    lastConfirmedBaseIr.originalFrame.originalPosition,
    lastConfirmedBaseIr.originalFrame.originalSignedSize,
    lastConfirmedBaseIr.originalFrame.negativeShift,
  );
  const liveOrigin = effectiveWorldOrigin(
    currentLiveSiteIr.originalFrame.originalPosition,
    currentLiveSiteIr.originalFrame.originalSignedSize,
    currentLiveSiteIr.originalFrame.negativeShift,
  );
  const patchOrigin = effectiveWorldOrigin(
    previousPatch.coordinateFrame.origin,
    previousPatch.coordinateFrame.signedSize,
    previousPatch.coordinateFrame.negativeShift,
  );

  const frameMismatchReasons: string[] = [];
  if (lastConfirmedBaseIr.dataVersion !== currentLiveSiteIr.dataVersion) {
    frameMismatchReasons.push(
      `data_version_mismatch(base=${lastConfirmedBaseIr.dataVersion},live=${currentLiveSiteIr.dataVersion})`,
    );
  }
  if (previousPatch.baseSiteIdentity.dataVersion !== lastConfirmedBaseIr.dataVersion) {
    frameMismatchReasons.push(
      `patch_data_version_mismatch(base=${lastConfirmedBaseIr.dataVersion},patch=${previousPatch.baseSiteIdentity.dataVersion})`,
    );
  }
  if (previousPatch.baseSiteIdentity.compositeDigest !== baseSiteIdentity.compositeDigest) {
    frameMismatchReasons.push(
      `base_site_identity_mismatch(patch=${previousPatch.baseSiteIdentity.compositeDigest.slice(0, 12)},base=${baseSiteIdentity.compositeDigest.slice(0, 12)})`,
    );
  }
  if (!vec3Eq(lastConfirmedBaseIr.size, currentLiveSiteIr.size)) {
    frameMismatchReasons.push(
      `size_mismatch(base=${lastConfirmedBaseIr.size.x}x${lastConfirmedBaseIr.size.y}x${lastConfirmedBaseIr.size.z},live=${currentLiveSiteIr.size.x}x${currentLiveSiteIr.size.y}x${currentLiveSiteIr.size.z})`,
    );
  }
  if (!vec3Eq(baseOrigin, liveOrigin)) {
    frameMismatchReasons.push(
      `origin_mismatch(base=${posKey(baseOrigin.x, baseOrigin.y, baseOrigin.z)},live=${posKey(liveOrigin.x, liveOrigin.y, liveOrigin.z)})`,
    );
  }
  if (!vec3Eq(baseOrigin, patchOrigin)) {
    frameMismatchReasons.push(
      `patch_origin_mismatch(base=${posKey(baseOrigin.x, baseOrigin.y, baseOrigin.z)},patch=${posKey(patchOrigin.x, patchOrigin.y, patchOrigin.z)})`,
    );
  }
  if (params.lastMaterializedIr) {
    const matIr = params.lastMaterializedIr;
    const matOrigin = effectiveWorldOrigin(
      matIr.originalFrame.originalPosition,
      matIr.originalFrame.originalSignedSize,
      matIr.originalFrame.negativeShift,
    );
    if (matIr.dataVersion !== lastConfirmedBaseIr.dataVersion) {
      frameMismatchReasons.push(
        `materialized_data_version_mismatch(base=${lastConfirmedBaseIr.dataVersion},mat=${matIr.dataVersion})`,
      );
    }
    if (!vec3Eq(matIr.size, lastConfirmedBaseIr.size)) {
      frameMismatchReasons.push(
        `materialized_size_mismatch(base=${lastConfirmedBaseIr.size.x}x${lastConfirmedBaseIr.size.y}x${lastConfirmedBaseIr.size.z},mat=${matIr.size.x}x${matIr.size.y}x${matIr.size.z})`,
      );
    }
    if (!vec3Eq(matOrigin, baseOrigin)) {
      frameMismatchReasons.push(
        `materialized_origin_mismatch(base=${posKey(baseOrigin.x, baseOrigin.y, baseOrigin.z)},mat=${posKey(matOrigin.x, matOrigin.y, matOrigin.z)})`,
      );
    }
  }

  if (frameMismatchReasons.length > 0) {
    const reason = `frame_mismatch:${frameMismatchReasons.join(";")}`;
    const conflictEntry: VoxelLedgerEntry = {
      pos: { x: 0, y: 0, z: 0 },
      status: "ambiguous_conflict",
      ownerGroupId: null,
      decisionState: null,
      basePresence: VoxelPresence.UNSET,
      baseStateStr: null,
      plannedPresence: null,
      plannedStateStr: null,
      livePresence: VoxelPresence.UNSET,
      liveStateStr: null,
      sidecarChanged: false,
      reason,
    };

    const emptyProgress: Record<string, GroupLedgerProgress> = {};
    for (const g of sortedGroups) {
      emptyProgress[g.groupId] = {
        groupId: g.groupId,
        order: g.order,
        decisionState: decisionMap.get(g.groupId) ?? "enabled",
        ownedVoxelCount: 0,
        builtAsPlannedCount: 0,
        unbuiltPendingCount: 0,
        playerHandEditedCount: 0,
        runtimeStateOnlyCount: 0,
        permanentlyRejectedRespectedCount: 0,
        temporarilyHiddenCount: 0,
        ambiguousConflictCount: 0,
        completionRatio: 0,
      };
    }

    return {
      frameAligned: false,
      baseSiteDigest,
      liveSiteDigest,
      baseContentDigest,
      liveContentDigest,
      baseSiteIdentity,
      liveSiteIdentity,
      entries: [conflictEntry],
      groupProgress: emptyProgress,
      protectedHandEditPositions: [],
      runtimeStateOnlyPositions: [],
      permanentlyRejectedGroupIds,
      temporarilyHiddenGroupIds,
      ambiguousConflicts: [conflictEntry],
      summary: {
        totalTrackedVoxels: 1,
        builtAsPlannedCount: 0,
        unbuiltPendingCount: 0,
        playerHandEditedCount: 0,
        architecturalHandEditCount: 0,
        runtimeStateOnlyCount: 0,
        permanentlyRejectedRespectedCount: 0,
        temporarilyHiddenCount: 0,
        ambiguousConflictCount: 1,
        sidecarModifiedCount: 0,
        protectedHandEditCount: 0,
        hasBlockingConflicts: true,
        canAutoContinue: false,
        continuationGuards: {
          mustLockPositions: [],
          mustNotResurrectGroupIds: permanentlyRejectedGroupIds,
          deferredOrHiddenGroupIds,
          requiresUserResolution: true,
          blockingReasons: [reason],
        },
      },
    };
  }

  // 1. Build per-voxel ownership separating ENABLED groups from NON-ENABLED groups (P0-14).
  //    Non-enabled (`permanently_rejected` / `temporarily_hidden` / `deferred`) groups NEVER overwrite
  //    active ownership of an `enabled` group!
  const activeOwnershipByKey = new Map<string, VoxelOwnership>();
  const inactiveOwnershipByKey = new Map<string, VoxelOwnership>();
  const permanentlyRejectedTargetsByKey = new Map<string, VoxelOwnership[]>();

  interface SequencedOp {
    readonly groupId: string;
    readonly groupOrder: number;
    readonly decisionState: GroupToggleState;
    readonly op: CompactPatchOp;
    readonly opIndex: number;
  }

  const enabledOps: SequencedOp[] = [];
  const inactiveOps: SequencedOp[] = [];

  for (const g of sortedGroups) {
    const decisionState = decisionMap.get(g.groupId) ?? "enabled";
    g.ops.forEach((op, opIndex) => {
      if (op.newPresence === VoxelPresence.SKIP || op.newPresence === VoxelPresence.UNSET) return;
      const item: SequencedOp = { groupId: g.groupId, groupOrder: g.order, decisionState, op, opIndex };
      if (decisionState === "enabled") {
        enabledOps.push(item);
      } else {
        inactiveOps.push(item);
      }
    });
  }

  const compareSequencedOps = (a: SequencedOp, b: SequencedOp): number => {
    if (a.op.sequence !== undefined && b.op.sequence !== undefined && a.op.sequence !== b.op.sequence) {
      return a.op.sequence - b.op.sequence;
    }
    return a.groupOrder - b.groupOrder || a.groupId.localeCompare(b.groupId) || a.opIndex - b.opIndex;
  };

  enabledOps.sort(compareSequencedOps);
  inactiveOps.sort(compareSequencedOps);

  for (const item of enabledOps) {
    const { value: planned, invalid } = readOpTarget(item.op, previousPatch.palette);
    const key = posKey(item.op.pos.x, item.op.pos.y, item.op.pos.z);
    activeOwnershipByKey.set(key, {
      pos: { x: item.op.pos.x, y: item.op.pos.y, z: item.op.pos.z },
      groupId: item.groupId,
      decisionState: "enabled",
      planned,
      invalidPlannedState: invalid,
    });
  }

  for (const item of inactiveOps) {
    const { value: planned, invalid } = readOpTarget(item.op, previousPatch.palette);
    const key = posKey(item.op.pos.x, item.op.pos.y, item.op.pos.z);
    const own: VoxelOwnership = {
      pos: { x: item.op.pos.x, y: item.op.pos.y, z: item.op.pos.z },
      groupId: item.groupId,
      decisionState: item.decisionState,
      planned,
      invalidPlannedState: invalid,
    };
    inactiveOwnershipByKey.set(key, own);
    if (item.decisionState === "permanently_rejected") {
      let list = permanentlyRejectedTargetsByKey.get(key);
      if (!list) {
        list = [];
        permanentlyRejectedTargetsByKey.set(key, list);
      }
      list.push(own);
    }
  }

  const size = lastConfirmedBaseIr.size;
  const vol = size.x * size.y * size.z;

  // 1b. Compute expected materialized/settled state for enabled ops:
  //     - Use real `params.lastMaterializedIr` when provided, OR deterministically compute via `postEditSnap2Hop`.
  //     - Also compute `builtSettledIr` induced specifically by the enabled ops that are ACTUALLY built in `currentLiveSiteIr`
  //       so auto-connected neighbors match only real causal settlements and never hide hand-edits next to unbuilt ops!
  let fullEnabledExpectedIr: CanonicalVoxelIR;
  if (params.lastMaterializedIr) {
    fullEnabledExpectedIr = params.lastMaterializedIr;
  } else {
    const enabledWrites: Array<{ readonly idx: number; readonly val: NormalizedVoxelValue }> = [];
    for (const own of activeOwnershipByKey.values()) {
      if (own.invalidPlannedState || !inBounds(own.pos, size)) continue;
      enabledWrites.push({ idx: voxelIndex(own.pos.x, own.pos.y, own.pos.z, size), val: own.planned });
    }
    fullEnabledExpectedIr = applyNormalizedWritesAndSnap(lastConfirmedBaseIr, enabledWrites, snapshot).ir;
  }

  const builtWrites: Array<{ readonly idx: number; readonly val: NormalizedVoxelValue }> = [];
  for (const own of activeOwnershipByKey.values()) {
    if (own.invalidPlannedState || !inBounds(own.pos, size)) continue;
    const idx = voxelIndex(own.pos.x, own.pos.y, own.pos.z, size);
    const liveVal = readNormalizedVoxel(currentLiveSiteIr, idx);
    const expectedFullVal = readNormalizedVoxel(fullEnabledExpectedIr, idx);
    const directBuilt =
      voxelValuesEqual(liveVal, own.planned) ||
      (voxelValuesEqual(liveVal, expectedFullVal) && isStrictAutoConnectionDiff(own.planned, liveVal));
    if (directBuilt) {
      builtWrites.push({ idx, val: liveVal });
    }
  }
  const { ir: builtSettledIr, editedIndices: builtEditedIndices } = applyNormalizedWritesAndSnap(
    lastConfirmedBaseIr,
    builtWrites,
    snapshot,
  );

  // 2. Build complete position-keyed sidecar hashes (blockEntities + entities + pendingBlockTicks + pendingFluidTicks).
  const baseSidecar = buildPositionSidecarHashes(lastConfirmedBaseIr.sidecar);
  const liveSidecar = buildPositionSidecarHashes(currentLiveSiteIr.sidecar);
  const baseSidecarByKey = baseSidecar.byPos;
  const liveSidecarByKey = liveSidecar.byPos;

  // 3. Collect all relevant voxel coordinates:
  //    (a) every voxel touched by enabled OR inactive groups in `previousPatch`,
  //    (b) every voxel where base and live block state/presence differ,
  //    (c) every voxel where position-keyed sidecar NBT changed.
  const relevantPositions = new Map<string, Vec3>();
  for (const [key, own] of activeOwnershipByKey.entries()) {
    relevantPositions.set(key, own.pos);
  }
  for (const [key, own] of inactiveOwnershipByKey.entries()) {
    if (!relevantPositions.has(key)) {
      relevantPositions.set(key, own.pos);
    }
  }

  for (let i = 0; i < vol; i++) {
    const baseVal = readNormalizedVoxel(lastConfirmedBaseIr, i);
    const liveVal = readNormalizedVoxel(currentLiveSiteIr, i);
    if (!voxelValuesEqual(baseVal, liveVal)) {
      const pos = coordsFromIndex(i, size);
      relevantPositions.set(posKey(pos.x, pos.y, pos.z), pos);
    }
  }

  const sidecarChangedKeys = new Set<string>();
  const allSidecarKeys = new Set<string>([...baseSidecarByKey.keys(), ...liveSidecarByKey.keys()]);
  for (const key of allSidecarKeys) {
    const bEntry = baseSidecarByKey.get(key);
    const lEntry = liveSidecarByKey.get(key);
    if (bEntry?.hash !== lEntry?.hash) {
      sidecarChangedKeys.add(key);
      if (!relevantPositions.has(key)) {
        const pos = lEntry?.pos ?? bEntry!.pos;
        relevantPositions.set(key, pos);
      }
    }
  }

  // Defense-in-depth: detect unpositioned tick diffs or any whole-sidecar hash divergence not yet mapped to a voxel
  const globalUnpositionedSidecarChanged =
    baseSidecar.unpositionedHash !== liveSidecar.unpositionedHash ||
    (sidecarChangedKeys.size === 0 && baseSiteIdentity.sidecarHash !== liveSiteIdentity.sidecarHash);
  if (globalUnpositionedSidecarChanged) {
    const originKey = posKey(0, 0, 0);
    sidecarChangedKeys.add(originKey);
    if (!relevantPositions.has(originKey)) {
      relevantPositions.set(originKey, { x: 0, y: 0, z: 0 });
    }
  }

  // 4. Deterministic YZX-ordered classification across all relevant voxels.
  const orderedPositions = [...relevantPositions.entries()].sort(([, a], [, b]) => compareVec3Yzx(a, b));

  interface MutableGroupCounters {
    readonly groupId: string;
    readonly order: number;
    readonly decisionState: GroupToggleState;
    ownedVoxelCount: number;
    builtAsPlannedCount: number;
    unbuiltPendingCount: number;
    playerHandEditedCount: number;
    runtimeStateOnlyCount: number;
    permanentlyRejectedRespectedCount: number;
    temporarilyHiddenCount: number;
    ambiguousConflictCount: number;
  }

  const groupCounters = new Map<string, MutableGroupCounters>();
  for (const g of sortedGroups) {
    groupCounters.set(g.groupId, {
      groupId: g.groupId,
      order: g.order,
      decisionState: decisionMap.get(g.groupId) ?? "enabled",
      ownedVoxelCount: 0,
      builtAsPlannedCount: 0,
      unbuiltPendingCount: 0,
      playerHandEditedCount: 0,
      runtimeStateOnlyCount: 0,
      permanentlyRejectedRespectedCount: 0,
      temporarilyHiddenCount: 0,
      ambiguousConflictCount: 0,
    });
  }

  const entries: VoxelLedgerEntry[] = [];
  const protectedHandEditPositions: Vec3[] = [];
  const runtimeStateOnlyPositions: Vec3[] = [];
  const ambiguousConflicts: VoxelLedgerEntry[] = [];
  const blockingReasonSet = new Set<string>();

  let builtAsPlannedCount = 0;
  let unbuiltPendingCount = 0;
  let playerHandEditedCount = 0;
  let runtimeStateOnlyCount = 0;
  let permanentlyRejectedRespectedCount = 0;
  let temporarilyHiddenCount = 0;
  let ambiguousConflictCount = 0;
  let sidecarModifiedCount = 0;

  const matchesDerivedAutoConnection = (
    pos: Vec3,
    idx: number,
    baseVal: NormalizedVoxelValue,
    liveVal: NormalizedVoxelValue,
  ): NormalizedVoxelValue | null => {
    if (!isStrictAutoConnectionDiff(baseVal, liveVal)) return null;
    const liveSpec = parseStateStr(liveVal.stateStr!);
    if (!hasBuiltCausalNeighbor(pos, liveSpec.blockId, builtEditedIndices, size, currentLiveSiteIr)) {
      return null;
    }
    const builtSettledVal = readNormalizedVoxel(builtSettledIr, idx);
    if (voxelValuesEqual(liveVal, builtSettledVal)) {
      return builtSettledVal;
    }
    if (params.lastMaterializedIr) {
      const matVal = readNormalizedVoxel(params.lastMaterializedIr, idx);
      if (voxelValuesEqual(liveVal, matVal)) {
        return matVal;
      }
    }
    return null;
  };

  for (const [key, pos] of orderedPositions) {
    const activeOwner = activeOwnershipByKey.get(key);
    const inactiveOwner = inactiveOwnershipByKey.get(key);
    const effectiveOwner = activeOwner ?? inactiveOwner;
    const sidecarChanged = sidecarChangedKeys.has(key);
    const posInBounds = inBounds(pos, size);
    const idx = posInBounds ? voxelIndex(pos.x, pos.y, pos.z, size) : -1;

    const baseVal: NormalizedVoxelValue = posInBounds
      ? readNormalizedVoxel(lastConfirmedBaseIr, idx)
      : { presence: VoxelPresence.UNSET, stateStr: null };
    const liveVal: NormalizedVoxelValue = posInBounds
      ? readNormalizedVoxel(currentLiveSiteIr, idx)
      : { presence: VoxelPresence.UNSET, stateStr: null };

    const blockUnchanged = voxelValuesEqual(baseVal, liveVal);
    const harmlessBlockRuntimeDiff = !blockUnchanged && isHarmlessRuntimeBlockStateDiff(baseVal, liveVal);

    // Inspect per-component sidecar delta to separate harmless container inventory / wandering mobile entities
    // (on voxels NOT owned by or colliding with any active planned op) from blocking sidecar conflicts.
    const bSidecar = baseSidecarByKey.get(key);
    const lSidecar = liveSidecarByKey.get(key);
    const beChanged = sidecarChanged && (bSidecar?.beHash ?? EMPTY_SIDECAR_HASH) !== (lSidecar?.beHash ?? EMPTY_SIDECAR_HASH);
    const entChanged = sidecarChanged && (bSidecar?.entHash ?? EMPTY_SIDECAR_HASH) !== (lSidecar?.entHash ?? EMPTY_SIDECAR_HASH);
    const pbtChanged = sidecarChanged && (bSidecar?.pbtHash ?? EMPTY_SIDECAR_HASH) !== (lSidecar?.pbtHash ?? EMPTY_SIDECAR_HASH);
    const pftChanged = sidecarChanged && (bSidecar?.pftHash ?? EMPTY_SIDECAR_HASH) !== (lSidecar?.pftHash ?? EMPTY_SIDECAR_HASH);
    const globalUnpositionedAtPos = globalUnpositionedSidecarChanged && pos.x === 0 && pos.y === 0 && pos.z === 0;

    let harmlessSidecarRuntime = !sidecarChanged;
    if (sidecarChanged) {
      if (
        activeOwner === undefined &&
        !globalUnpositionedAtPos &&
        !pbtChanged &&
        !pftChanged &&
        (!beChanged || isHarmlessContainerBeChange(bSidecar?.blockEntities ?? [], lSidecar?.blockEntities ?? [], baseVal, liveVal)) &&
        (!entChanged || isHarmlessMobileEntityChange(bSidecar?.entities ?? [], lSidecar?.entities ?? [], activeOwnershipByKey))
      ) {
        harmlessSidecarRuntime = true;
      } else {
        harmlessSidecarRuntime = false;
      }
    }

    const resolveRuntimeOnlyReason = (): string => {
      if (harmlessBlockRuntimeDiff && sidecarChanged) return "runtime_block_and_sidecar_state_only";
      if (harmlessBlockRuntimeDiff) return "runtime_block_state_only";
      if (beChanged && entChanged) return "runtime_container_and_entity_state_only";
      if (beChanged) return "runtime_container_inventory_only";
      return "runtime_entity_moved";
    };

    let status: VoxelLedgerStatus;
    let reason: string | undefined;
    let note: string | undefined;
    let plannedPresence: VoxelPresenceValue | null = effectiveOwner ? effectiveOwner.planned.presence : null;
    let plannedStateStr: string | null = effectiveOwner ? effectiveOwner.planned.stateStr : null;

    if (!posInBounds) {
      status = "ambiguous_conflict";
      reason = effectiveOwner ? "planned_op_out_of_bounds" : "sidecar_out_of_bounds";
    } else if (effectiveOwner?.invalidPlannedState) {
      status = "ambiguous_conflict";
      reason = "invalid_planned_state_index";
    } else if (sidecarChanged && !harmlessSidecarRuntime && (blockUnchanged || harmlessBlockRuntimeDiff || effectiveOwner !== undefined)) {
      status = "ambiguous_conflict";
      reason = "sidecar_modified";
    } else if (activeOwner) {
      // Enabled group owns this voxel — non-enabled overlapping groups NEVER override it!
      const planned = activeOwner.planned;
      const expectedFullVal = readNormalizedVoxel(fullEnabledExpectedIr, idx);
      const matchesDirectPlanned = voxelValuesEqual(liveVal, planned);
      const matchesSettledDirectPlanned =
        !matchesDirectPlanned &&
        isStrictAutoConnectionDiff(planned, liveVal) &&
        (voxelValuesEqual(liveVal, readNormalizedVoxel(builtSettledIr, idx)) ||
          voxelValuesEqual(liveVal, expectedFullVal));
      const plannedKeepsBlockRole =
        voxelValuesEqual(planned, baseVal) || isHarmlessRuntimeBlockStateDiff(baseVal, planned);

      if (matchesDirectPlanned || matchesSettledDirectPlanned) {
        status = "built_as_planned";
        if (matchesSettledDirectPlanned) {
          note = "derived_connection_match";
          plannedPresence = liveVal.presence;
          plannedStateStr = liveVal.stateStr;
        }
      } else if (blockUnchanged) {
        status = "unbuilt_pending";
      } else if (harmlessBlockRuntimeDiff && plannedKeepsBlockRole) {
        status = "runtime_state_only";
        reason = "runtime_block_state_only";
      } else {
        // Check if player manually built a permanently_rejected overlapping group's distinct target!
        const permRejectedOnPos = permanentlyRejectedTargetsByKey.get(key);
        const builtRejectedTarget = permRejectedOnPos?.some(
          (r) => !r.invalidPlannedState && voxelValuesEqual(liveVal, r.planned) && !voxelValuesEqual(r.planned, planned),
        );
        if (builtRejectedTarget) {
          status = "ambiguous_conflict";
          reason = "permanently_rejected_manually_built";
        } else {
          status = "player_hand_edited";
        }
      }
    } else if (inactiveOwner) {
      const planned = inactiveOwner.planned;
      const derivedMatch = !blockUnchanged ? matchesDerivedAutoConnection(pos, idx, baseVal, liveVal) : null;
      if (inactiveOwner.decisionState === "permanently_rejected") {
        if (!blockUnchanged && voxelValuesEqual(liveVal, planned)) {
          status = "ambiguous_conflict";
          reason = "permanently_rejected_manually_built";
        } else if (blockUnchanged && !sidecarChanged) {
          status = "permanently_rejected_respected";
        } else if ((blockUnchanged || harmlessBlockRuntimeDiff) && harmlessSidecarRuntime) {
          status = "runtime_state_only";
          reason = resolveRuntimeOnlyReason();
        } else if (derivedMatch) {
          status = "permanently_rejected_respected";
          note = "derived_connection_match";
        } else {
          status = "player_hand_edited";
        }
      } else {
        // temporarily_hidden or deferred
        if (blockUnchanged && !sidecarChanged) {
          status = "temporarily_hidden";
        } else if ((blockUnchanged || harmlessBlockRuntimeDiff) && harmlessSidecarRuntime) {
          status = "runtime_state_only";
          reason = resolveRuntimeOnlyReason();
        } else if (derivedMatch) {
          status = "temporarily_hidden";
          note = "derived_connection_match";
        } else {
          status = "player_hand_edited";
        }
      }
    } else {
      // Untouched directly by previousPatch:
      // 1) Separate harmless in-game runtime/living-world state deltas from architectural hand-edits.
      // 2) Check if strictly explained by vanilla auto-connection settlement.
      // 3) Otherwise treat as a genuine architectural player hand-edit!
      if ((blockUnchanged || harmlessBlockRuntimeDiff) && harmlessSidecarRuntime) {
        status = "runtime_state_only";
        reason = resolveRuntimeOnlyReason();
      } else {
        const derivedMatch = !blockUnchanged ? matchesDerivedAutoConnection(pos, idx, baseVal, liveVal) : null;
        if (derivedMatch) {
          status = "built_as_planned";
          note = "derived_connection_match";
          plannedPresence = derivedMatch.presence;
          plannedStateStr = derivedMatch.stateStr;
        } else {
          status = "player_hand_edited";
        }
      }
    }

    const entry: VoxelLedgerEntry = {
      pos,
      status,
      ownerGroupId: effectiveOwner ? effectiveOwner.groupId : null,
      decisionState: effectiveOwner ? effectiveOwner.decisionState : null,
      basePresence: baseVal.presence,
      baseStateStr: baseVal.stateStr,
      plannedPresence,
      plannedStateStr,
      livePresence: liveVal.presence,
      liveStateStr: liveVal.stateStr,
      sidecarChanged,
      ...(reason !== undefined ? { reason } : {}),
      ...(note !== undefined ? { note } : {}),
    };
    entries.push(entry);

    if (sidecarChanged) sidecarModifiedCount++;

    switch (status) {
      case "built_as_planned":
        builtAsPlannedCount++;
        break;
      case "unbuilt_pending":
        unbuiltPendingCount++;
        break;
      case "player_hand_edited":
        playerHandEditedCount++;
        protectedHandEditPositions.push(pos);
        break;
      case "runtime_state_only":
        runtimeStateOnlyCount++;
        runtimeStateOnlyPositions.push(pos);
        break;
      case "permanently_rejected_respected":
        permanentlyRejectedRespectedCount++;
        break;
      case "temporarily_hidden":
        temporarilyHiddenCount++;
        break;
      case "ambiguous_conflict":
        ambiguousConflictCount++;
        ambiguousConflicts.push(entry);
        protectedHandEditPositions.push(pos);
        if (reason) blockingReasonSet.add(reason);
        break;
    }

    if (effectiveOwner) {
      const gc = groupCounters.get(effectiveOwner.groupId);
      if (gc) {
        gc.ownedVoxelCount++;
        switch (status) {
          case "built_as_planned":
            gc.builtAsPlannedCount++;
            break;
          case "unbuilt_pending":
            gc.unbuiltPendingCount++;
            break;
          case "player_hand_edited":
            gc.playerHandEditedCount++;
            break;
          case "runtime_state_only":
            gc.runtimeStateOnlyCount++;
            break;
          case "permanently_rejected_respected":
            gc.permanentlyRejectedRespectedCount++;
            break;
          case "temporarily_hidden":
            gc.temporarilyHiddenCount++;
            break;
          case "ambiguous_conflict":
            gc.ambiguousConflictCount++;
            break;
        }
      }
    }
  }

  const groupProgress: Record<string, GroupLedgerProgress> = {};
  for (const gc of groupCounters.values()) {
    const completionRatio =
      gc.decisionState !== "enabled"
        ? 0
        : gc.ownedVoxelCount === 0
          ? 1
          : gc.builtAsPlannedCount / gc.ownedVoxelCount;
    groupProgress[gc.groupId] = {
      groupId: gc.groupId,
      order: gc.order,
      decisionState: gc.decisionState,
      ownedVoxelCount: gc.ownedVoxelCount,
      builtAsPlannedCount: gc.builtAsPlannedCount,
      unbuiltPendingCount: gc.unbuiltPendingCount,
      playerHandEditedCount: gc.playerHandEditedCount,
      runtimeStateOnlyCount: gc.runtimeStateOnlyCount,
      permanentlyRejectedRespectedCount: gc.permanentlyRejectedRespectedCount,
      temporarilyHiddenCount: gc.temporarilyHiddenCount,
      ambiguousConflictCount: gc.ambiguousConflictCount,
      completionRatio,
    };
  }

  const hasBlockingConflicts = ambiguousConflicts.length > 0;
  const blockingReasons = [...blockingReasonSet].sort();

  return {
    frameAligned: true,
    baseSiteDigest,
    liveSiteDigest,
    baseContentDigest,
    liveContentDigest,
    baseSiteIdentity,
    liveSiteIdentity,
    entries,
    groupProgress,
    protectedHandEditPositions,
    runtimeStateOnlyPositions,
    permanentlyRejectedGroupIds,
    temporarilyHiddenGroupIds,
    ambiguousConflicts,
    summary: {
      totalTrackedVoxels: entries.length,
      builtAsPlannedCount,
      unbuiltPendingCount,
      playerHandEditedCount,
      architecturalHandEditCount: playerHandEditedCount,
      runtimeStateOnlyCount,
      permanentlyRejectedRespectedCount,
      temporarilyHiddenCount,
      ambiguousConflictCount,
      sidecarModifiedCount,
      protectedHandEditCount: protectedHandEditPositions.length,
      hasBlockingConflicts,
      canAutoContinue: !hasBlockingConflicts,
      continuationGuards: {
        mustLockPositions: protectedHandEditPositions,
        mustNotResurrectGroupIds: permanentlyRejectedGroupIds,
        deferredOrHiddenGroupIds,
        requiresUserResolution: hasBlockingConflicts,
        blockingReasons,
      },
    },
  };
}
