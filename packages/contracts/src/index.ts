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

export interface OriginalSchematicFrame {
  readonly format: "litematic" | "schem" | "nbt";
  readonly sourceDataVersion: number;
  readonly litematicVersion?: number; readonly litematicSubVersion?: number;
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
  readonly note?: string;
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
      readonly dimension: "overworld" | "the_nether" | "the_end";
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
  readonly survivalFilter: SurvivalPaletteFilter;
  readonly maxExpandBlocks?: number;
  readonly requireWebUiApproval?: boolean;
  readonly edgePolicy?: ProjectEdgePolicy;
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
