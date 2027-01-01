// Renoblock Frozen Core Contracts (packages/contracts) — Pure TS, Zero Runtime Deps, <= 250 LOC

export type Edition = "java" | "bedrock";
export type BuildProfile = "survival_base" | "creative_landmark";
export type HorizontalDir = "north" | "south" | "east" | "west";
export type CardinalDir = HorizontalDir | "up" | "down";
export type WritePolicy = "air_only" | "green_replace" | "replace_matching";
export type FacadeProminence = "primary" | "secondary" | "back";
export type SurvivalTier = "early_stone" | "iron_pre_nether" | "post_nether" | "endgame";
export type PermissionLevel = "RED" | "YELLOW" | "ORANGE_RESKIN" | "CUSTOM_STATE" | "READONLY" | "GREEN";
export type SurvivalBlockClass = "A_NORMAL" | "B_EXPENSIVE" | "C_CREATIVE_ONLY" | "D_CONTEXTUAL";
export type CheckSeverity = "ERROR" | "WARNING" | "INFO";
export type StageId = "S1_COMPREHENSION" | "S2_BAY_PREVIEW" | "S3_FULL_BUILD" | "S4_VERIFY_DELIVER";
export type DefectFingerprint = string; // `${ruleId}|${posKey}|${causeSignature}`
export type ItemCategoryBucket =
  | "mining_bulk" | "building_mats" | "wood_organic" | "farming_food"
  | "redstone_tech" | "gear_combat" | "valuables" | "misc";

export interface Vec3 { readonly x: number; readonly y: number; readonly z: number; }
export type Size3 = Vec3;
export interface Bounds3 { readonly min: Vec3; readonly max: Vec3; } // inclusive
export interface TransformD4 { readonly rotY: 0 | 90 | 180 | 270; readonly mirrorX: boolean; }

export interface BoundsPad {
  readonly negX?: number; readonly posX?: number;
  readonly negY?: number; readonly posY?: number;
  readonly negZ?: number; readonly posZ?: number;
}
export const VoxelPresence = { UNSET: 0, AIR: 1, BLOCK: 2, SKIP: 3 } as const;
export type VoxelPresenceValue = (typeof VoxelPresence)[keyof typeof VoxelPresence];
export const PermissionCode = { GREEN: 0, READONLY: 1, CUSTOM_STATE: 2, ORANGE_RESKIN: 3, YELLOW: 4, RED: 5 } as const;
export type PermissionCodeValue = (typeof PermissionCode)[keyof typeof PermissionCode];

/** Canonical YZX voxel index matching Litematica layout: (y * size.z + z) * size.x + x */
export function voxelIndex(x: number, y: number, z: number, size: Size3): number {
  if (x < 0 || y < 0 || z < 0 || x >= size.x || y >= size.y || z >= size.z) {
    throw new RangeError(`Voxel (${x},${y},${z}) out of bounds (${size.x}x${size.y}x${size.z})`);
  }
  return (y * size.z + z) * size.x + x;
}

export function coordsFromIndex(index: number, size: Size3): Vec3 {
  const layer = size.x * size.z;
  const y = Math.floor(index / layer);
  const rem = index - y * layer;
  const z = Math.floor(rem / size.x);
  return { x: rem - z * size.x, y, z };
}

export function posKey(x: number, y: number, z: number): string { return `${x},${y},${z}`; }

/** Iron rule: block-state property keys and values are strictly strings (never boolean/number). */
export type BlockProperties = Readonly<Record<string, string>>;
export interface BlockStateSpec {
  readonly blockId: string;
  readonly properties: BlockProperties;
  readonly stateStr: string;
}

export function formatStateStr(blockId: string, properties: BlockProperties = {}): string {
  const keys = Object.keys(properties).sort();
  return keys.length === 0 ? blockId : `${blockId}[${keys.map((k) => `${k}=${String(properties[k])}`).join(",")}]`;
}

export function makeBlockState(blockId: string, properties: BlockProperties = {}): BlockStateSpec {
  const clean: Record<string, string> = {};
  for (const k of Object.keys(properties).sort()) clean[k] = String(properties[k]);
  return { blockId, properties: clean, stateStr: formatStateStr(blockId, clean) };
}

export function parseStateStr(stateStr: string): BlockStateSpec {
  const idx = stateStr.indexOf("[");
  if (idx === -1) return makeBlockState(stateStr.trim(), {});
  const blockId = stateStr.slice(0, idx).trim();
  const body = stateStr.slice(idx + 1, stateStr.endsWith("]") ? -1 : stateStr.length).trim();
  const props: Record<string, string> = {};
  if (body.length > 0) {
    for (const pair of body.split(",")) {
      const eq = pair.indexOf("=");
      if (eq !== -1) props[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
    }
  }
  return makeBlockState(blockId, props);
}

// 1. CanonicalVoxelIR & OriginalSchematicFrame
export interface DesensitizedBlockEntityMeta {
  readonly id: string; readonly pos: Vec3;
  readonly isNonEmpty: boolean; readonly filledSlots?: number; readonly hasSignText: boolean;
  readonly itemCategoryBuckets?: Readonly<Partial<Record<ItemCategoryBucket, number>>>;
}

export interface EntityPosAnchor {
  readonly kind: "block_pos" | "legacy_tile" | "double_pos";
  readonly pos: Vec3;
  readonly legacyTileSynced?: boolean;
  readonly extraBlockPositions?: Readonly<Record<string, Vec3>>; // 1.21.5+ sleeping_pos / home_pos / bound_pos
}

export interface DesensitizedEntityMeta {
  readonly id: string; readonly pos: Vec3; readonly anchor: EntityPosAnchor;
  readonly facing?: CardinalDir; readonly boundingSize?: Vec3;
}

export interface RawNbtSidecar {
  readonly blockEntities: ReadonlyArray<{ readonly pos: Vec3; readonly meta: DesensitizedBlockEntityMeta; readonly rawNbt: unknown }>;
  readonly entities: ReadonlyArray<{ readonly meta: DesensitizedEntityMeta; readonly rawNbt: unknown }>;
  readonly pendingBlockTicks: ReadonlyArray<unknown>;
  readonly pendingFluidTicks: ReadonlyArray<unknown>;
}

export type BlueprintFormat = "litematic" | "schem" | "nbt";

export interface ExportFormatLossWarning {
  readonly code:
    | "PENDING_BLOCK_TICKS_UNSUPPORTED"
    | "PENDING_FLUID_TICKS_UNSUPPORTED"
    | "UNSET_VOXELS_FLATTENED_TO_AIR"
    | "MULTI_PALETTE_FLATTENED"
    | "BIOMES_UNSUPPORTED"
    | "SCHEM_V2_ENTITIES_LIMITED";
  readonly targetFormat: BlueprintFormat;
  readonly affectedCount: number;
  readonly message: string;
  readonly humanLabel: string;
}

export interface OriginalSchematicFrame {
  readonly format: BlueprintFormat;
  readonly sourceDataVersion: number;
  readonly litematicVersion?: number; readonly litematicSubVersion?: number;
  readonly schemVersion?: 2 | 3;
  readonly paletteCount?: number;
  readonly regionName: string;
  readonly sourceRegionCount?: number;
  readonly sourceRegionNames?: readonly string[];
  readonly originalPosition: Vec3; readonly originalSignedSize: Vec3;
  readonly negativeShift: Vec3; // Added to Region.Position on outward -X/-Y/-Z expansion for 1:1 alignment
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface CanonicalVoxelIR {
  readonly edition: Edition; readonly versionId: string; readonly dataVersion: number;
  readonly size: Size3; readonly palette: readonly BlockStateSpec[];
  readonly presence: Uint8Array; readonly paletteIndices: Uint16Array;
  readonly originalFrame: OriginalSchematicFrame; readonly sidecar: RawNbtSidecar;
}

// 2. BaseAnalysisSnapshot, Physics Predicates & ProjectVersionPair
export interface PalettePolicy {
  readonly excludeSurvivalUnobtainable: boolean; readonly softPenalizeExpensive: boolean;
  readonly survivalTier?: SurvivalTier; readonly recycleFirst: boolean;
  readonly excludedBlockIds: readonly string[]; readonly preferredBlockIds: readonly string[];
}

export interface ProjectVersionPair {
  readonly edition: Edition; readonly versionId: string; readonly targetDataVersion: number;
  readonly renderAssetSource: {
    readonly vanillaCacheKey?: string; readonly customPackPaths: readonly string[]; readonly isProceduralFallback: boolean;
  };
}

export interface BlockPhysicsPredicate {
  readonly isAir: boolean; readonly isFluid: boolean; readonly isRedstoneConductor: boolean;
  readonly isValidSpawn: boolean; readonly isFaceSturdyUp: boolean; readonly isFaceSturdyDown: boolean;
  readonly isFaceSturdySide: boolean; readonly lightEmission: number; readonly lightBlock: number;
  readonly occludes: boolean; readonly flammable: boolean; readonly survivalClass: SurvivalBlockClass;
}

export interface SpatialIntentPin { readonly id: string; readonly pos: Vec3; readonly kind: "keep" | "improve" | "lock"; readonly note: string; }

export interface BaseAnalysisSnapshot {
  readonly baseVolumeHash: string; readonly versionPair: ProjectVersionPair;
  readonly buildProfile: BuildProfile; readonly palettePolicy: PalettePolicy;
  readonly permissionMask: Uint8Array; readonly baseDefectFingerprints: ReadonlySet<DefectFingerprint>;
  readonly availablePaletteByRole: Readonly<Record<string, readonly string[]>>;
  readonly pins: readonly SpatialIntentPin[]; readonly skeleton: TopologySkeletonJSON;
}

// 3. TopologySkeletonJSON (02), Bounded Probes & ComprehensionReceiptJSON (03)
export interface NeutralCluster {
  readonly clusterId: string; readonly bounds: Bounds3; readonly voxelCount: number;
  readonly topBlocks: readonly { readonly blockId: string; readonly count: number }[];
  readonly doorCount: number; readonly containerCount: number; readonly entityCount: number;
  readonly isSmallAmbiguous: boolean; // Unfrozen when green; edits isolate to misc/cleanup
}

export interface UndergroundVoid {
  readonly voidId: string; readonly bounds: Bounds3; readonly entryAnchors: readonly Vec3[];
  readonly volumeAir: number; readonly cappedAtNaturalCave: boolean; readonly linkedClusterIds: readonly string[];
}

export interface FacadePatch {
  readonly id: string; readonly clusterId: string; readonly facing: HorizontalDir; readonly bounds: Bounds3;
  readonly innerClearanceMin: number; readonly prominence?: FacadeProminence;
  readonly blockedOutwardFaces: Readonly<Partial<Record<CardinalDir, boolean>>>;
  readonly attachedFunctionalCount: number; readonly doorCoords: readonly Vec3[];
}

export interface TopologyEdge {
  readonly kind: "BOUNDS" | "HOSTED_ON" | "VERTICAL_LINK" | "ROOF_ENVELOPE" | "GROUND_STEP";
  readonly fromId: string; readonly toId: string; readonly detail: string;
}

export interface PackBlockVisualDrift {
  readonly blockId: string; readonly packOverridden: boolean; readonly deltaE: number;
  readonly visualDrift: "NONE" | "LOW" | "HIGH";
  readonly packOklab?: readonly [number, number, number]; readonly roughness?: number;
}

export interface HabitableStory {
  readonly storyId: string; readonly yFloor: number; readonly ceilingY: number; readonly headroomMin: number;
  readonly bounds: Bounds3; readonly area: number; readonly enclosure: "enclosed" | "semi_open"; readonly functionalCount: number;
  readonly floorTag?: "skylight_deck";
  readonly skylightRatio?: number;
}

export interface BoundaryContextSummary {
  readonly croppedEdges: readonly HorizontalDir[];
  readonly boundaryNaturalTerrain?: { readonly yRange: readonly [number, number]; readonly count: number; readonly edges: readonly HorizontalDir[] };
  readonly doorElevations: readonly { readonly y: number; readonly count: number; readonly facings: readonly HorizontalDir[] }[];
  readonly boundaryCutInterfaces: readonly { readonly edge: HorizontalDir; readonly kind: "rail" | "path_or_road" | "water" | "cavity" | "manmade"; readonly yRange: readonly [number, number]; readonly count: number }[];
}

export interface StyleDnaSummary {
  /** Objective material-category shares over man-made shell voxels (omitted when custom pack overrides >25% textures). */
  readonly shellMix?: {
    readonly smoothSynthetic: number;
    readonly glazing: number;
    readonly cutMasonry: number;
    readonly roughStone: number;
    readonly timber: number;
    readonly foliage: number;
  };
  /** Objective median OKLab lightness/chroma over man-made shell (uses active resource pack OKLab when loaded). */
  readonly albedoOklab: {
    readonly medianL: number;
    readonly medianChroma: number;
    readonly polarity: "light" | "mid" | "dark";
    readonly source: "resource_pack" | "vanilla_approx";
  };
  /** Share of upper roof-envelope voxels that are pitched stairs vs flat blocks (0 = flat roof, 1 = fully pitched). */
  readonly roofPitchedRatio: number;
  /** Non-terrain interior/architectural lighting signature (excludes outdoor surface grass torches). */
  readonly lightingSignature: {
    readonly architecturalClean: Readonly<Record<string, number>>;
    readonly flameRustic: Readonly<Record<string, number>>;
  };
  /** Objective share (0..1) of man-made base blocks introduced in MC 1.14+. */
  readonly post114Share: number;
  /** Emitted ONLY when buildProfile is survival_base (recycleFirst=true): top recyclable man-made blocks on site. */
  readonly recycleStock?: readonly string[];
}

export interface PaletteMetricsSummary {
  readonly newlyPlacedTotal: number;
  readonly post114Count: number;
  readonly post114Share: number;
  readonly deepslateTuffSpruceShare: number;
  readonly lightingTotal: number;
  readonly lanternFroglightShare: number;
  readonly recycleReuseRate: number;
}

export interface TopologySkeletonJSON {
  readonly schemaVer: 1; readonly dataVersion: number;
  readonly schematicBounds: Bounds3; readonly activeBuiltBounds: Bounds3; readonly size: Size3;
  readonly verticalTiers: readonly {
    readonly yMin: number; readonly yMax: number; readonly footprintArea: number;
    readonly bounds?: { readonly minX: number; readonly maxX: number; readonly minZ: number; readonly maxZ: number };
    readonly dominantBlock?: string;
  }[];
  readonly clusters: readonly NeutralCluster[]; readonly smallClusters: readonly NeutralCluster[];
  readonly undergroundVoids: readonly UndergroundVoid[]; readonly facades: readonly FacadePatch[];
  readonly stories?: readonly HabitableStory[];
  readonly boundaryContext?: BoundaryContextSummary;
  readonly styleDna?: StyleDnaSummary;
  readonly truncatedClusters?: number;
  readonly naturalRatio?: number;
  readonly containerSummaries: readonly DesensitizedBlockEntityMeta[];
  readonly entitySummaries: readonly DesensitizedEntityMeta[];
  readonly topologyEdges: readonly TopologyEdge[];
  readonly packVisualDrifts?: readonly PackBlockVisualDrift[];
}

export interface ComprehensionReceiptJSON {
  readonly baseVolumeHash: string; readonly floorsEstimate: number;
  readonly mainEntranceFacing: HorizontalDir | "unknown";
  readonly protectedWallAnchors: readonly Vec3[];
  readonly packVisualSummary?: string; // 1-sentence check when packVisualDrifts has HIGH items
}

// 4. IntentPatch, Script Context & materialize()
export interface VoxelEditOp {
  readonly pos: Vec3; readonly presence: VoxelPresenceValue;
  readonly state?: BlockStateSpec; readonly writePolicy?: WritePolicy; readonly expectedBlockId?: string;
}

export interface IntentPatchGroup {
  readonly groupId: string; readonly order: number; readonly draftRef?: string; readonly ops: readonly VoxelEditOp[];
}

export interface TrialRevertResult {
  readonly removedGroupId: string;
  readonly impactedRemainingVoxels: number;
  readonly newRegressions: readonly CheckFinding[];
  readonly activeGroupIdsBefore?: readonly string[];
  readonly activeGroupIdsAfter?: readonly string[];
}

// 5. RunBundleManifest (00) & VerifyAndDeliveryReport (05)
export interface StageReceipt {
  readonly stage: StageId; readonly baseVolumeHash: string; readonly status: "pass" | "fail" | "paused";
  readonly timestampIso: string; readonly artifactPaths: readonly string[];
}

export interface RunBundleManifest {
  readonly schema_ver: string; readonly renderer_hash: string; readonly primitives_ver: string;
  readonly prompt_hash: string; readonly seed: number; readonly stages: readonly StageReceipt[];
}

export interface CheckFinding {
  readonly ruleId: string; readonly severity: CheckSeverity; readonly pos: Vec3;
  readonly causeSignature: string; readonly fingerprint: DefectFingerprint;
  readonly message: string; readonly advisoryOnly?: boolean;
  /** Optional concise plain-Chinese label for player-facing summaries (Wave 4). */
  readonly humanLabel?: string;
  readonly humanHint?: string;
}

export interface DeliveryBom {
  readonly demolish: readonly { readonly blockId: string; readonly count: number; readonly hazard?: "waterlogged" | "gravity" }[];
  readonly inPlaceToolConvert: readonly { readonly fromBlockId: string; readonly toBlockId: string; readonly tool: "axe_strip" | "honeycomb_wax" | "shovel_path"; readonly count: number }[];
  readonly netPlace: readonly { readonly blockId: string; readonly count: number; readonly shulkerBoxes: number }[];
  readonly recycleSavingsCount: number;
  readonly conditionalSavingsNote?: string;
}

export type DeliveryKind = "base_original" | "verified_delivery" | "diagnostic_draft";
export type DeliveryAuditStatus = "passed" | "failed" | "missing" | "base_unmodified";

export interface ExportDeliveryReceipt {
  readonly deliveryId: string;
  readonly projectId: ProjectId;
  readonly revision: number;
  readonly dataVersion: number;
  readonly versionId: string;
  readonly format?: BlueprintFormat;
  readonly formatLossWarnings?: readonly ExportFormatLossWarning[];
  readonly regionName: string;
  readonly sourceRegionCount: number;
  readonly deliveryKind: DeliveryKind;
  readonly litematicPath: string;
  readonly outputPath: string;
  readonly byteLength: number;
  readonly bomJsonPath: string;
  readonly bomMarkdownPath: string;
  readonly exportedSize: Size3;
  readonly baseOffset: Vec3;
  readonly activeGroupIds: readonly string[];
  readonly enabledGroupIds: readonly string[];
  readonly disabledGroupIds: readonly string[];
  readonly bom: DeliveryBom;
  readonly auditPassed: boolean;
  readonly auditStatus: DeliveryAuditStatus;
  readonly newRegressionsCount: number;
}

export interface VerifyAndDeliveryReport {
  readonly buildProfile: BuildProfile;
  readonly offline_checks: {
    readonly passed: boolean; readonly new_regressions: readonly CheckFinding[];
    readonly inherited_warnings: readonly CheckFinding[]; readonly advisories: readonly CheckFinding[];
  };
  readonly live_mc_verified?: { readonly passed: boolean; readonly engine: "gametest" | "manual_litematica"; readonly ticksRun: number; readonly notes?: string };
  readonly bomByGroup: Readonly<Record<string, DeliveryBom>>;
}

// 6. Step 5a (v0.1a) Workbench & Host Contracts (D-16 / D-18 / D-20)
export type ZoneIntentIntensity = "locked" | "reskin" | "light_remodel" | "deep_rebuild";
export type ExteriorOrnamentIntensity = "minimal" | "balanced" | "ornate";
export type LandmarkProtectionLevel = "none" | "tweakable" | "strict";
export type SurvivalProgressPreset = "early" | "mid_nether" | "late_end";
export type ProjectId = string; // Pure ASCII slug: `proj_<8hex>`
export type ProjectStorageMode = "embedded_schematic" | "readonly_world_ref";
export type PlanApprovalMode = "chat_or_ui" | "strict_webui";
export type PlanProposalStatus = "proposed" | "approved" | "changes_requested" | "superseded";
export type ProjectEdgePolicy = "preserve_seamless" | "standalone_framed" | "ask_if_cut";

export const PROJECT_ID_RE = /^proj_[0-9a-f]{8}$/;
export function isValidProjectId(id: string): boolean { return PROJECT_ID_RE.test(id); }

export interface ZoneIntentRule {
  readonly id: string;
  readonly label?: string;
  readonly bounds?: Bounds3; // Base-anchored inclusive 3D box (may contain negative coords after expansion)
  readonly clusterId?: string;
  /** 4th tier `"locked"` unifies manual Do-Not-Touch protection alongside the 3 renovation intensities (D-20). */
  readonly intensity: ZoneIntentIntensity;
  readonly exteriorOrnament?: ExteriorOrnamentIntensity;
  readonly landmarkProtection?: LandmarkProtectionLevel;
  readonly allowMove?: boolean;
  readonly allowTerrainEdit?: boolean;
  /** Player-only explicit override: treat pistons/redstone inside this zone as editable decorative blocks (MCP hosts NEVER allowed to enable!). */
  readonly unlockDecorativeRedstone?: boolean;
  readonly note?: string;
}

/** Lightweight player review annotation sticky-note, strictly decoupled from hard lock ZoneIntentRule (Wave 4). */
export interface ZoneAnnotation {
  readonly id: string;
  readonly label?: string;
  readonly bounds: Bounds3;
  readonly quickTags?: readonly string[];
  readonly comment: string;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export type SettingOrigin = "system_default" | "player_confirmed" | "inferred";

export interface ProjectSettingsOrigin {
  readonly buildProfile?: SettingOrigin;
  readonly survivalFilter?: SettingOrigin;
  readonly edgePolicy?: SettingOrigin;
}

/** Auto-downgrades `strict` landmark protection to `tweakable` when conflicting with `allowMove` / `allowTerrainEdit` (D-16). */
export function resolveZoneIntentRule(rule: ZoneIntentRule): {
  readonly rule: ZoneIntentRule;
  readonly effectiveLandmarkProtection: LandmarkProtectionLevel;
  readonly downgradedWarning?: string;
} {
  const requested = rule.landmarkProtection ?? "none";
  if (requested === "strict" && (rule.allowMove || rule.allowTerrainEdit)) {
    return {
      rule: { ...rule, landmarkProtection: "tweakable" },
      effectiveLandmarkProtection: "tweakable",
      downgradedWarning: `Zone "${rule.label ?? rule.id}" downgraded landmarkProtection from strict to tweakable because allowMove/allowTerrainEdit is enabled.`,
    };
  }
  return { rule, effectiveLandmarkProtection: requested };
}

export interface SurvivalPaletteFilter {
  readonly enabled: boolean;
  readonly preset: SurvivalProgressPreset;
  readonly bannedBlockIds: readonly string[];
  readonly preferredBlockIds?: readonly string[];
  readonly recycleFirst?: boolean;
}

export type ProjectSourceRef =
  | {
      readonly mode: "embedded_schematic";
      readonly originalFileName: string;
      readonly relativeBasePath: string; // e.g. "source/base.litematic" (immutable copy <= 16 MiB)
      readonly sizeBytes: number;
      readonly sha256: string;
    }
  | {
      readonly mode: "readonly_world_ref";
      readonly worldDir: string;
      readonly dimension: "overworld" | "the_nether" | "the_end" | DimensionId;
      readonly selectionBounds: Bounds3;
      readonly regionFilesWhitelist: readonly string[]; // Strict whitelist: level.dat + hit region/entities/*.mca only
    };

export interface GlobalResourcePackEntry {
  readonly id: string; // "pack_<8hex>"
  readonly name: string;
  readonly sourcePath: string;
  readonly kind: "zip" | "dir";
  readonly managedCopy: boolean;
  readonly enabled: boolean;
  readonly fileCount?: number;
  readonly addedAtIso: string;
}

export interface ProjectRecord {
  readonly projectId: ProjectId;
  readonly displayName: string; // User-editable UTF-8/CJK display label; never used as directory name
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
  readonly buildProfile: BuildProfile;
  readonly edition: Edition;
  readonly versionId: string;
  readonly dataVersion: number;
  readonly source: ProjectSourceRef;
  readonly customPackPaths: readonly string[];
  readonly revision: number;
  readonly lastWriter?: { readonly client: string; readonly updatedAtIso: string };
  readonly zoneRules: readonly ZoneIntentRule[];
  /** Lightweight player review annotations (decoupled from hard lock rules). */
  readonly annotations?: readonly ZoneAnnotation[];
  readonly survivalFilter: SurvivalPaletteFilter;
  readonly maxExpandBlocks?: number;
  readonly requireWebUiApproval?: boolean;
  readonly edgePolicy?: ProjectEdgePolicy;
  readonly settingsOrigin?: ProjectSettingsOrigin;
}

export interface PlanProposal {
  readonly planId: string;
  readonly projectId: ProjectId;
  readonly baseRevision: number;
  readonly createdAtIso: string;
  readonly proposedByClient: string;
  readonly summary: string;
  readonly preserveLineage: boolean;
  readonly recycledAnchors: readonly string[];
  readonly contrastTrimBlocks: readonly string[];
  readonly plannedGroups: readonly {
    readonly groupId: string;
    readonly description: string;
    readonly bounds?: Bounds3;
  }[];
  readonly registeredLandmarks?: readonly { readonly label: string; readonly bounds: Bounds3; readonly protection: LandmarkProtectionLevel }[];
  readonly approvalMode: PlanApprovalMode;
  readonly status: PlanProposalStatus;
  readonly userFeedback?: string;
  readonly decidedAtIso?: string;
}

// 7. D-29 Frozen Wave 0 Contracts (VersionContext, DimensionId, CoverageState, GroupedPatchArtifact, SiteIdentity, ApprovalBinding & Exemplar)
export type DimensionId = `${string}:${string}`;

const DIMENSION_ID_RE = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/;

const LEGACY_DIMENSION_ALIASES: Readonly<Record<string, DimensionId>> = {
  overworld: "minecraft:overworld",
  the_nether: "minecraft:the_nether",
  nether: "minecraft:the_nether",
  the_end: "minecraft:the_end",
  end: "minecraft:the_end",
};

export function isValidDimensionId(id: string): id is DimensionId {
  return DIMENSION_ID_RE.test(id);
}

export function normalizeDimensionId(raw: string): DimensionId {
  const trimmed = raw.trim().toLowerCase();
  const aliased = LEGACY_DIMENSION_ALIASES[trimmed];
  if (aliased) return aliased;
  if (isValidDimensionId(trimmed)) return trimmed;
  throw new RangeError(`Invalid DimensionId "${raw}": expected namespace:path or legacy overworld/the_nether/the_end`);
}

export interface DimensionEnvProfile {
  readonly dimensionId: DimensionId;
  readonly minY: number;
  readonly maxY: number;
  readonly hasSkyLight: boolean;
  readonly hasCeiling: boolean;
  readonly ultrawarm: boolean;
  readonly natural: boolean;
}

export interface VersionCapabilityMatrix {
  readonly identify: boolean;
  readonly readOnly: boolean;
  readonly sameVersionEdit: boolean;
  readonly render: boolean;
  readonly blueprintExport: boolean;
  readonly worldWriteBack: boolean;
  readonly liveActionVerify: boolean;
}

export interface VersionContext {
  readonly edition: Edition;
  readonly versionId: string;
  readonly dataVersion: number;
  readonly physicsSnapshotId: string;
  readonly rulesVersion: string;
  readonly capabilities: VersionCapabilityMatrix;
}

export const MC_1_21_11_VERSION_CONTEXT: VersionContext = {
  edition: "java",
  versionId: "1.21.11",
  dataVersion: 4671,
  physicsSnapshotId: "mc-1.21.11-dv4671-v1",
  rulesVersion: "d29-v1",
  capabilities: {
    identify: true,
    readOnly: true,
    sameVersionEdit: true,
    render: true,
    blueprintExport: true,
    worldWriteBack: true, // Unlocked after D1 single-file atomic + live MC 1.21.11 verification
    liveActionVerify: true,
  },
};

/**
 * Java 26.2 (DataVersion 4903) — D2 declarative capability context.
 * Backed by authentic offline `data/mc-26.2/` (misode/mcmeta@26.2-summary + net.minestom:data:26.2-rv3).
 * Strictly separates blueprint capabilities from world/GameTest: `worldWriteBack` & `liveActionVerify`
 * stay FALSE until Java 26.1+ migrated dimension dirs / UUID playerdata & 26.2 server GameTest are verified!
 */
export const MC_26_2_VERSION_CONTEXT: VersionContext = {
  edition: "java",
  versionId: "26.2",
  dataVersion: 4903,
  physicsSnapshotId: "mc-26.2-dv4903-v1",
  rulesVersion: "d32-v1",
  capabilities: {
    identify: true,
    readOnly: true,
    sameVersionEdit: true,
    render: true,
    blueprintExport: true,
    worldWriteBack: false,
    liveActionVerify: false,
  },
};

/** Strictly separates observed data state from why a boundary stops — unknown/missing is NEVER treated as safe air. */
export type ChunkDataState =
  | "known_block"
  | "known_air"
  | "unloaded"
  | "missing_slot"
  | "corrupt_or_unsupported";

export type BoundarySourceKind =
  | "user_crop"
  | "confirmed_pruned"
  | "likely_ungenerated"
  | "real_air"
  | "water"
  | "unknown";

export interface CoverageRegionSpec {
  readonly bounds: Bounds3;
  readonly dataState: ChunkDataState;
  readonly boundarySource?: BoundarySourceKind;
  readonly evidenceNote?: string;
}

/** Semantic site identity binding geometry + sidecar (blockEntities/entities/ticks) + source digest. */
export interface SiteIdentityDigest {
  readonly geometryHash: string;
  readonly sidecarHash: string;
  readonly sourceFileSha256: string;
  readonly dataVersion: number;
  readonly dimensionId?: DimensionId;
  readonly frameOrigin: Vec3;
  readonly frameSignedSize: Vec3;
  readonly compositeDigest: string;
}

export type PatchProducerKind =
  | "script_apply"
  | "external_patch"
  | "external_full_litematic"
  | "manual_import";

export type GroupIntentKind =
  | "keep_as_is"
  | "skin_refresh"
  | "structural_remaster"
  | "rebuild_interior"
  | "fix_mechanism";

export interface CompactPatchOp {
  readonly pos: Vec3;
  readonly expectedOldPresence?: VoxelPresenceValue;
  readonly expectedOldStateIdx?: number;
  readonly newPresence: VoxelPresenceValue;
  readonly newStateIdx?: number;
  readonly writePolicy?: WritePolicy;
  /** Optional monotonic write sequence across groups to preserve exact script call order on cross-group re-entry (P0-04). */
  readonly sequence?: number;
}

export interface GroupedPatchEntry {
  readonly groupId: string;
  readonly order: number;
  readonly description: string;
  readonly intentKind?: GroupIntentKind;
  readonly rationale?: string;
  readonly dependsOnGroupIds?: readonly string[];
  readonly readDepsBounds?: Bounds3;
  readonly ops: readonly CompactPatchOp[];
}

export interface GroupedPatchArtifact {
  readonly schemaVersion: 1;
  readonly artifactId: string;
  readonly projectId: ProjectId;
  readonly expectedRevision: number;
  readonly opId?: string;
  readonly producer: PatchProducerKind;
  readonly baseSiteIdentity: SiteIdentityDigest;
  readonly coordinateFrame: {
    readonly origin: Vec3;
    readonly signedSize: Vec3;
    readonly negativeShift: Vec3;
  };
  readonly palette: readonly BlockStateSpec[];
  readonly groups: readonly GroupedPatchEntry[];
}

export interface IndirectRiskBranch {
  readonly kind: "signal_chain_suspect" | "locked_neighbor" | "boundary_truncated" | "non_convergent" | "unknown_neighbor";
  readonly triggerPos: Vec3;
  readonly affectedPos: Vec3;
  readonly groupIds: readonly string[];
  readonly reason: string;
  readonly humanLabel?: string;
  readonly humanHint?: string;
}

export interface RejectedOpDetail {
  readonly pos: Vec3;
  readonly groupId: string;
  readonly reason: string;
  readonly oldStateStr?: string;
  readonly attemptedStateStr?: string;
}

export interface ModifiedCandidateSample {
  readonly pos: Vec3;
  readonly groupId: string;
  readonly requestedStateStr: string;
  readonly materializedStateStr: string;
}

export interface GlobalWorkbenchSettings {
  /** Global opt-in (default false): allow AI hosts to read untrusted blueprint text (signs/books/item CustomName/command strings) on demand via inspect_space. */
  readonly allowAiBlueprintTextRead: boolean;
}

export interface PatchMaterializationImpact {
  readonly requestedOpCount: number;
  readonly appliedDirectCount: number;
  readonly preSkippedCount: number;
  readonly blockedByLockCount: number;
  readonly blockedByPolicyCount: number;
  readonly invalidBlockStateCount: number;
  readonly noOpSameValueCount: number;
  readonly modifiedCandidateStateCount: number;
  readonly derivedIndirectCount: number;
  readonly explicitNetChangedCount: number;
  readonly indirectNetChangedCount: number;
  readonly pausedRiskBranches: readonly IndirectRiskBranch[];
  readonly allRequestedPromisesMet: boolean;
  readonly resultSiteDigest: string;
  readonly unverifiedReasons: readonly string[];
  readonly rejectedOpsSample?: readonly RejectedOpDetail[];
  readonly modifiedCandidateSamples?: readonly ModifiedCandidateSample[];
}

/** Separates temporary WebUI preview hiding from permanent player rejection (D-29). */
export type GroupToggleState = "enabled" | "temporarily_hidden" | "deferred" | "permanently_rejected";

export interface GroupDecisionRecord {
  readonly groupId: string;
  readonly state: GroupToggleState;
  readonly decidedBy: "webui_player" | "cli_explicit";
  readonly decidedAtIso: string;
  readonly reason?: string;
}

export interface PlayerApprovalBinding {
  readonly approvalId: string;
  readonly projectId: ProjectId;
  readonly revision: number;
  readonly approvedBy: "webui_player" | "cli_explicit";
  readonly baseSiteDigest: string;
  readonly enabledGroupIds: readonly string[];
  readonly rulesDigest: string;
  readonly resultSiteDigest: string;
  readonly requiredEvidenceDigests: readonly string[];
  readonly approvedAtIso: string;
  readonly invalidatedReason?: string;
}

export function isApprovalBindingValid(
  binding: PlayerApprovalBinding | null | undefined,
  current: {
    readonly projectId: ProjectId;
    readonly revision?: number;
    readonly baseSiteDigest: string;
    readonly enabledGroupIds: readonly string[];
    readonly rulesDigest: string;
    readonly resultSiteDigest: string;
    readonly requiredEvidenceDigests?: readonly string[];
  },
): { readonly valid: boolean; readonly reason?: string } {
  if (!binding) return { valid: false, reason: "NO_APPROVAL_BINDING" };
  if (binding.invalidatedReason) return { valid: false, reason: binding.invalidatedReason };
  if (binding.projectId !== current.projectId) return { valid: false, reason: "PROJECT_MISMATCH" };
  if (current.revision !== undefined && binding.revision !== current.revision) {
    return { valid: false, reason: "REVISION_MISMATCH" };
  }
  if (binding.baseSiteDigest !== current.baseSiteDigest) return { valid: false, reason: "BASE_SITE_CHANGED" };
  if (binding.rulesDigest !== current.rulesDigest) return { valid: false, reason: "RULES_CHANGED" };
  if (binding.resultSiteDigest !== current.resultSiteDigest) return { valid: false, reason: "RESULT_SITE_CHANGED" };
  const a = [...binding.enabledGroupIds].sort();
  const b = [...current.enabledGroupIds].sort();
  if (a.length !== b.length || a.some((id, i) => id !== b[i])) {
    return { valid: false, reason: "ENABLED_GROUPS_CHANGED" };
  }
  if (current.requiredEvidenceDigests !== undefined) {
    const ea = [...binding.requiredEvidenceDigests].sort();
    const eb = [...current.requiredEvidenceDigests].sort();
    if (ea.length !== eb.length || ea.some((d, i) => d !== eb[i])) {
      return { valid: false, reason: "REQUIRED_EVIDENCE_CHANGED" };
    }
  }
  return { valid: true };
}

/** Pillar C (Stage 1-2): Before / After / Do-Not-Copy exemplar triple for owner-taught transfer. */
export interface ExemplarTransferTriple {
  readonly exemplarId: string;
  readonly beforeSiteDigest: string;
  readonly afterSiteDigest: string;
  readonly targetSelectionBounds: Bounds3;
  readonly doNotCopyBounds?: readonly Bounds3[];
  readonly keepNotes: readonly string[];
  readonly changeNotes: readonly string[];
  readonly avoidNotes: readonly string[];
  readonly extractedGroupDiff: GroupedPatchArtifact;
}

/** Milestone D1: Single-version 1.21.11 offline `.mca` surgical local write-back contracts. */
export type WorldWriteBackTxPhase =
  | "prepared"
  | "staged"
  | "replacing"
  | "rolling_back"
  | "committed"
  | "aborted"
  | "rolled_back"
  | "manual_intervention_required";

export type WorldAvailabilityLight = "green" | "yellow" | "red";

export type WorldAvailabilityReasonCode =
  | "SAFE_TO_ENTER"
  | "WRITEBACK_IN_PROGRESS"
  | "PENDING_RECOVERY"
  | "MANUAL_INTERVENTION_REQUIRED"
  | "WORLD_LOCKED_EXTERNALLY"
  | "WORLD_IDENTITY_UNVERIFIED"
  | "DAEMON_DISCONNECTED";

export interface WorldAvailabilityState {
  readonly light: WorldAvailabilityLight;
  readonly worldDir: string;
  readonly worldName: string;
  readonly dimensionId?: DimensionId;
  readonly reasonCode: WorldAvailabilityReasonCode;
  readonly summary: string;
  readonly detail: string;
  readonly nextAction?: string;
  readonly pendingTxIds?: readonly string[];
  readonly affectedRegionFiles?: readonly string[];
  readonly checkedAtIso: string;
}

export interface StaleModLodCacheNotice {
  readonly mod: "voxy" | "distant_horizons";
  readonly detectedPath: string;
  readonly notice: string;
}

export interface WorldWriteBackBlocker {
  readonly code: string;
  readonly message: string;
  readonly humanLabel: string;
  readonly samplePositions?: readonly Vec3[];
}

export interface WorldWriteBackPreview {
  readonly readOnly: true;
  readonly eligible: boolean;
  readonly previewDigest: string;
  readonly confirmationNonce?: string;
  readonly projectId: ProjectId;
  readonly revision: number;
  readonly worldDir: string;
  readonly worldName?: string;
  readonly dimensionId: DimensionId;
  readonly bounds?: Bounds3;
  readonly dataVersion: number;
  readonly targetRegionFile: string | null;
  readonly targetRegionCoord: { readonly rx: number; readonly rz: number } | null;
  readonly touchedRegionCount: number;
  readonly modifiedChunkCoords: readonly { readonly cx: number; readonly cz: number }[];
  readonly netChangedVoxels: number;
  readonly crossChunkLightBoundaryVoxels: number;
  readonly crossChunkLightNotice?: string;
  readonly staleModLodCaches: readonly StaleModLodCacheNotice[];
  readonly blockers: readonly WorldWriteBackBlocker[];
  readonly warnings: readonly string[];
}

export interface WorldWriteBackJournal {
  readonly schemaVersion: 1;
  readonly txId: string;
  readonly projectId: ProjectId;
  readonly revision: number;
  readonly previewDigest: string;
  readonly phase: WorldWriteBackTxPhase;
  readonly worldDir: string;
  readonly worldIdentityFingerprint?: string;
  readonly dimensionId: DimensionId;
  readonly targetRegionFile: string;
  readonly targetMcaPath: string;
  readonly backupMcaPath: string;
  readonly sameVolBackupPath: string;
  readonly sameVolRollbackBackupPath?: string;
  readonly stagedTmpPath: string;
  readonly originalMcaSha256: string;
  readonly stagedNewMcaSha256?: string;
  readonly netChangedVoxels: number;
  readonly modifiedChunkCoords: readonly { readonly cx: number; readonly cz: number }[];
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
  readonly committedAtIso?: string;
  readonly rolledBackAtIso?: string;
  readonly lastError?: string;
  readonly recoveryNote?: string;
}

export interface WorldWindowRegionStamp {
  readonly regionFile: string;
  readonly rx: number;
  readonly rz: number;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  /** Map of `slotIdx` (chunks overlapping extracted `worldBounds` only) -> 4-byte MCA header timestamp. */
  readonly chunkTimestamps: Readonly<Record<string, number>>;
}

export interface WorldWindowFreshnessCheck {
  readonly checkedAtIso: string;
  readonly status: "fresh" | "changed" | "missing_region" | "no_stamp" | "unknown";
  readonly changedChunks: readonly {
    readonly cx: number;
    readonly cz: number;
    readonly prevTs: number;
    readonly currTs: number;
  }[];
  readonly message: string;
}

export interface WorldWriteBackReceipt {
  readonly txId: string;
  readonly projectId: ProjectId;
  readonly revision: number;
  readonly phase: WorldWriteBackTxPhase;
  readonly worldDir: string;
  readonly dimensionId: DimensionId;
  readonly targetRegionFile: string;
  readonly targetMcaPath: string;
  readonly backupMcaPath: string;
  readonly originalMcaSha256: string;
  readonly committedNewMcaSha256: string;
  readonly netChangedVoxels: number;
  readonly modifiedChunkCount: number;
  readonly untouchedChunkSlotsVerified: number;
  readonly crossChunkLightNotice?: string;
  readonly staleModLodCaches: readonly StaleModLodCacheNotice[];
  readonly committedAtIso: string;
}

/** Milestone D2/D3 multi-workzone & multi-window schema readiness (D-32). */
export interface WorldWorkzoneSpec {
  readonly workzoneId: string;
  readonly label: string;
  readonly dimensionId: DimensionId;
  readonly bounds: Bounds3;
  readonly dataVersion: number;
  readonly createdAtIso: string;
  readonly lastSyncedWorldStamp?: readonly WorldWindowRegionStamp[];
}

export interface MultiWindowDeltaRef {
  readonly workzoneId: string;
  readonly windowBounds: Bounds3;
  readonly patchRelPath: string;
  readonly baseSiteDigest: string;
  readonly revision: number;
}
