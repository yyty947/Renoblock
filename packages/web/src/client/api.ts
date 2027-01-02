import {
  decodeWorldMapTileBinary,
  MC_1_21_11_VERSION_CONTEXT,
  MC_26_2_VERSION_CONTEXT,
  type BlueprintFormat,
  type Bounds3,
  type BuildProfile,
  type CheckFinding,
  type ChunkCoord,
  type ChunkScopeIsland,
  type ChunkScopeMode,
  type DeliveryBom,
  type DimensionId,
  type ExportDeliveryReceipt,
  type ExportFormatLossWarning,
  type GlobalResourcePackEntry,
  type GlobalWorkbenchSettings,
  type GroupToggleState,
  type HabitableStory,
  type PlanProposal,
  type PlayerApprovalBinding,
  type ProjectEdgePolicy,
  type ProjectId,
  type ProjectRecord,
  type Size3,
  type SurvivalPaletteFilter,
  type Vec3,
  type VersionContext,
  type WorldAvailabilityState,
  type WorldChunkWorkScopeState,
  type WorldDeltaLayerSummary,
  type WorldMapOverviewSummary,
  type WorldMapRenderMode,
  type WorldMapTileData,
  type WorldMapZoomLevel,
  type WorldWindowFreshnessCheck,
  type WorldWindowSessionRef,
  type WorldWriteBackJournal,
  type WorldWriteBackPreview,
  type WorldWriteBackReceipt,
  type ZoneAnnotation,
  type ZoneIntentRule,
} from "@renoblock/contracts";
import {
  decodeBinaryChunkMesh,
  decodeBinaryScene,
  decodeWorldMapTopAtlasBinary,
  type DecodedBinaryChunkMesh,
  type DecodedBinaryScene,
  type WorldMapTopAtlasData,
} from "@renoblock/render/browser";

export interface GlobalSettingsResponse extends GlobalWorkbenchSettings {
  readonly effectiveMapRenderThreads?: number;
  readonly cpuThreads?: number;
}

export interface VanillaAssetsStatus {
  readonly cached: boolean;
  readonly versionId: string;
  readonly cacheZipPath?: string;
  readonly cacheDir: string;
}

export interface ActiveClientInfo {
  readonly client: string;
  readonly lastSeenIso: string;
  readonly projectId?: string;
}

export interface ProjectListItem {
  readonly projectId: ProjectId;
  readonly displayName: string;
  readonly buildProfile: BuildProfile;
  readonly versionId: string;
  readonly updatedAtIso: string;
  readonly revision: number;
  readonly activeIteration: number | null;
  readonly iterationCount: number;
  readonly lastWriter?: { readonly client: string; readonly updatedAtIso: string };
  readonly isActiveInWebUi?: boolean;
  readonly activePacksCount?: number;
  readonly edgePolicy?: ProjectEdgePolicy;
}

export interface IterationRecord {
  readonly iteration: number;
  readonly createdAtIso: string;
  readonly client: string;
  readonly summary: string;
  readonly seed: number;
  readonly scriptRelPath: string;
  readonly groupIds: readonly string[];
  readonly totalChangedVoxels: number;
  readonly auditPassed: boolean;
  readonly newRegressionsCount: number;
  readonly darkSpotsEnclosed: number;
  readonly recycleSavingsCount: number;
}

export interface RevisionLogEntry {
  readonly revision: number;
  readonly timestampIso: string;
  readonly actor: string;
  readonly summary: string;
  readonly changedFields: readonly string[];
}

export interface ApprovalBindingStatus {
  readonly valid: boolean;
  readonly reason?: string;
}

export interface PersistedProjectState {
  readonly record: ProjectRecord;
  readonly sourceDir?: string;
  readonly activeIteration: number | null;
  readonly disabledGroupIds: readonly string[];
  readonly temporarilyHiddenGroupIds?: readonly string[];
  readonly deferredGroupIds?: readonly string[];
  readonly rejectedGroupIds?: readonly string[];
  readonly approvalBinding?: PlayerApprovalBinding | null;
  readonly iterations: readonly IterationRecord[];
  readonly plans: readonly PlanProposal[];
  readonly activePlanId?: string;
  readonly revisionLog: readonly RevisionLogEntry[];
}

export interface ProjectDetailData {
  readonly baseSize: Size3;
  readonly currentSize: Size3;
  readonly baseOffset: Vec3;
  readonly hasActiveIteration: boolean;
  readonly stories: readonly HabitableStory[];
  readonly naturalRatio: number;
  readonly activeBuiltBounds: Bounds3;
  readonly recycleStock: readonly string[];
  readonly lockStats: {
    readonly red: number;
    readonly yellow: number;
    readonly orangeReskin: number;
    readonly customState: number;
    readonly green: number;
  };
  readonly activeGroups: readonly {
    readonly groupId: string;
    readonly order: number;
    readonly opCount: number;
    readonly enabled: boolean;
    readonly state?: GroupToggleState;
    readonly bounds?: Bounds3 | null;
  }[];
  readonly activeAudit: {
    readonly passed: boolean;
    readonly newRegressions: readonly CheckFinding[];
    readonly inheritedWarnings: readonly CheckFinding[];
    readonly advisories: readonly CheckFinding[];
  } | null;
  readonly activeBom: DeliveryBom | null;
  readonly activeBomFull?: DeliveryBom | null;
  readonly activeDiff: {
    readonly totalChangedVoxels?: number;
    readonly changedBounds?: Bounds3 | null;
    readonly netChanged?: number;
    readonly added?: number;
    readonly removed?: number;
    readonly replaced?: number;
  } | null;
  readonly darkSpotsSummary: {
    readonly total: number;
    readonly enclosed: number;
    readonly nightOnly: number;
    readonly builtArea?: {
      readonly total: number;
      readonly enclosed: number;
      readonly nightOnly: number;
    };
    readonly inheritedUnderground?: number;
    readonly coords: readonly (readonly [number, number, number])[];
    readonly samples?: readonly {
      readonly x: number;
      readonly y: number;
      readonly z: number;
      readonly skyExposed: boolean;
      readonly inBuiltArea: boolean;
    }[];
  };
  readonly baseDarkSpotsSummary: {
    readonly total: number;
    readonly enclosed: number;
    readonly nightOnly: number;
  };
  readonly isWholeWorld?: boolean;
  readonly hasActiveWindow?: boolean;
  readonly activeWindow?: WorldWindowSessionRef | null;
  readonly worldScope?: WorldChunkWorkScopeState;
  readonly worldIslands?: readonly ChunkScopeIsland[];
  readonly worldDeltaSummary?: WorldDeltaLayerSummary | null;
}

export interface AiBusyInfo {
  readonly active: boolean;
  readonly projectId: ProjectId;
  readonly client?: string;
  readonly tool?: string;
  readonly startedAtIso?: string;
  readonly expiresAtIso?: string;
  readonly reason?: "active" | "completed" | "timeout" | "manual_override";
}

export interface AiSyncStatus {
  readonly lastAiSyncedRevision: number | null;
  readonly lastAiSyncedClient: string | null;
  readonly pendingWebUiChangesCount: number;
  readonly globalPacksChangedSinceAi: boolean;
  readonly pendingSummaries: readonly string[];
}

export interface ProjectDetailResponse {
  readonly project: PersistedProjectState;
  readonly versionContext?: VersionContext;
  readonly activePlan?: PlanProposal;
  readonly annotations?: readonly ZoneAnnotation[];
  readonly approvalBinding?: PlayerApprovalBinding | null;
  readonly approvalBindingStatus?: ApprovalBindingStatus;
  readonly vanillaAssetsMissing: boolean;
  readonly globalPacks?: readonly GlobalResourcePackEntry[];
  readonly globalSettings?: GlobalSettingsResponse;
  readonly aiBusy?: AiBusyInfo;
  readonly aiSyncStatus?: AiSyncStatus;
  readonly detail: ProjectDetailData;
}

export interface BootstrapResponse {
  readonly version: string;
  readonly port: number;
  readonly csrfToken: string;
  readonly vanillaAssets: VanillaAssetsStatus;
  readonly activeClients: readonly ActiveClientInfo[];
  readonly globalPacks?: readonly GlobalResourcePackEntry[];
  readonly globalSettings?: GlobalSettingsResponse;
  readonly aiBusyByProject?: Readonly<Record<string, AiBusyInfo>>;
  readonly projects: readonly ProjectListItem[];
}

export interface OpenWholeWorldResponse {
  readonly created: boolean;
  readonly reusedExisting: boolean;
  readonly project: PersistedProjectState;
  readonly overview: WorldMapOverviewSummary;
  readonly scope: WorldChunkWorkScopeState;
  readonly vanillaAssetsMissing: boolean;
}

export interface WorldMapOverviewResponse {
  readonly overview: WorldMapOverviewSummary;
  readonly scope: WorldChunkWorkScopeState;
  readonly islands: readonly ChunkScopeIsland[];
  readonly activeWindow: WorldWindowSessionRef | null;
  readonly deltaSummary: WorldDeltaLayerSummary | null;
  readonly effectiveMapRenderThreads: number;
  readonly cpuThreads: number;
}

export interface WorldMapTileStreamTileRequest {
  readonly tileX: number;
  readonly tileZ: number;
  readonly priority: number;
}

export interface WorldMapTileStreamRequest {
  readonly dimensionId: DimensionId;
  readonly mode: WorldMapRenderMode;
  readonly cutY?: number;
  readonly zoom: WorldMapZoomLevel;
  readonly includeUncommitted?: boolean;
  readonly includeTopTex?: boolean;
  readonly acceptGzip?: boolean;
  readonly generation: number;
  readonly tiles: readonly WorldMapTileStreamTileRequest[];
  readonly retainTiles?: readonly { readonly tileX: number; readonly tileZ: number }[];
}

export interface WorldMapTileStreamCallbacks {
  readonly onTile: (tileX: number, tileZ: number, tile: WorldMapTileData) => void;
  readonly onTileError?: (tileX: number, tileZ: number) => void;
}

export type World3DAtlasMode = "textured" | "semantic_clay";

export interface World3DAtlasResponse {
  readonly atlasBitmap: ImageBitmap;
  readonly atlasKey: string;
  readonly width: number;
  readonly height: number;
}

export interface WorldChunk3DStreamChunkRequest {
  readonly cx: number;
  readonly cz: number;
  readonly priority: number;
}

export interface WorldChunk3DStreamRequest {
  readonly dimensionId?: DimensionId;
  readonly mode?: World3DAtlasMode;
  readonly hideFluids?: boolean;
  readonly includeUncommitted?: boolean;
  readonly generation: number;
  readonly acceptGzip?: boolean;
  readonly retainChunks?: readonly { readonly cx: number; readonly cz: number }[];
  readonly chunks: readonly WorldChunk3DStreamChunkRequest[];
}

export interface WorldChunk3DStreamCallbacks {
  readonly onChunk: (cx: number, cz: number, mesh: DecodedBinaryChunkMesh) => void;
  readonly onChunkError?: (cx: number, cz: number) => void;
}

export type WorldScopeActionRequest =
  | {
      readonly action: "add_chunks";
      readonly dimensionId: DimensionId;
      readonly chunks: readonly ChunkCoord[];
      readonly expectedRevision?: number;
    }
  | {
      readonly action: "erase_chunks";
      readonly dimensionId: DimensionId;
      readonly chunks: readonly ChunkCoord[];
      readonly uncommittedPolicy?: "keep_draft" | "revert_draft";
      readonly expectedRevision?: number;
    }
  | {
      readonly action: "set_mode";
      readonly mode: ChunkScopeMode;
      readonly expectedRevision?: number;
    }
  | {
      readonly action: "label_anchor";
      readonly dimensionId: DimensionId;
      readonly anchor: ChunkCoord;
      readonly label: string;
      readonly expectedRevision?: number;
    }
  | {
      readonly action: "decide_proposal";
      readonly dimensionId: DimensionId;
      readonly proposalId: string;
      readonly decision: "approved" | "rejected";
      readonly expectedRevision?: number;
    }
  | {
      readonly action: "revoke_ai_chunk";
      readonly dimensionId: DimensionId;
      readonly chunks: readonly ChunkCoord[];
      readonly expectedRevision?: number;
    };

export interface WorldScopeMutationResponse {
  readonly scope: WorldChunkWorkScopeState;
  readonly islands: readonly ChunkScopeIsland[];
  readonly project: PersistedProjectState;
}

export interface LoadWorldWindowResponse {
  readonly activeWindow: WorldWindowSessionRef;
  readonly project: PersistedProjectState;
  readonly detail: ProjectDetailResponse["detail"];
  readonly vanillaAssetsMissing: boolean;
}

export interface ToggleGroupsResponse {
  readonly syncHeader?: Record<string, unknown>;
  readonly enabledGroupIds?: readonly string[];
  readonly disabledGroupIds?: readonly string[];
  readonly temporarilyHiddenGroupIds?: readonly string[];
  readonly deferredGroupIds?: readonly string[];
  readonly rejectedGroupIds?: readonly string[];
  readonly approvalBindingStatus?: ApprovalBindingStatus;
  readonly auditPassed?: boolean;
  readonly newRegressionsCount?: number;
  readonly recycleSavingsCount?: number;
}

export interface ApproveDeliveryResponse {
  readonly approvalBinding: PlayerApprovalBinding;
  readonly approvalBindingStatus: ApprovalBindingStatus;
  readonly syncHeader?: Record<string, unknown>;
}

export type SmartSelectKind = "same_block" | "room";

export interface SmartSelectResult {
  readonly matched: boolean;
  readonly mode: SmartSelectKind;
  readonly reason?: string;
  readonly blockId?: string;
  readonly bounds?: Bounds3;
  readonly voxelCount?: number;
  readonly truncated?: boolean;
  readonly depthDirs?: readonly ("+x" | "-x" | "+y" | "-y" | "+z" | "-z")[];
}

export interface PickVoxelInfo {
  readonly pos: Vec3;
  readonly blockId: string | null;
  readonly properties: Readonly<Record<string, string>>;
  readonly lock: { readonly code: number; readonly level: string; readonly reason?: string };
  readonly sameBlockCount: number;
  readonly isBanned: boolean;
  readonly isInRecycleStock: boolean;
}

export interface HostSetupPlan {
  readonly host: string;
  readonly mcpUrl: string;
  readonly configPath: string;
  readonly configFormat: string;
  readonly snippet: string;
  readonly skillTargetDir: string;
  readonly notes: string;
}

export interface SetupHostsResponse {
  readonly port: number;
  readonly hosts: readonly HostSetupPlan[];
  readonly copyPastePrompt: string;
}

export type ExportDeliveryResponse = ExportDeliveryReceipt;

export interface WorldWriteBackStatusResponse {
  readonly projectId: ProjectId;
  readonly revision: number;
  readonly worldSource: {
    readonly worldDir: string;
    readonly dimensionId: DimensionId;
    readonly bounds: Bounds3;
  } | null;
  readonly freshness: WorldWindowFreshnessCheck | null;
  readonly availability?: WorldAvailabilityState | null;
  readonly journals: readonly WorldWriteBackJournal[];
  readonly pendingTransactions: readonly WorldWriteBackJournal[];
  readonly hasPendingRecovery: boolean;
}

export interface WorldWriteBackRecoverResponse {
  readonly txId: string;
  readonly previousPhase: WorldWriteBackJournal["phase"];
  readonly finalPhase: WorldWriteBackJournal["phase"];
  readonly targetMcaPath: string;
  readonly note: string;
}

export interface WorldWriteBackRollbackResponse {
  readonly txId: string;
  readonly projectId: ProjectId;
  readonly targetMcaPath: string;
  readonly restoredSha256: string;
  readonly rolledBackAtIso: string;
}

export interface WorldScanRegionSummary {
  readonly fileName: string;
  readonly rx: number;
  readonly rz: number;
  readonly fileSizeBytes: number;
  readonly worldBoundsXZ: {
    readonly minX: number;
    readonly maxX: number;
    readonly minZ: number;
    readonly maxZ: number;
  };
  readonly populatedChunkSlots: number;
  readonly emptyChunkSlots: number;
  readonly corruptChunkSlots: number;
}

export interface WorldScanResponse {
  readonly readOnly: true;
  readonly candidateHintsOnly: true;
  readonly worldDir: string;
  readonly dimensionId: DimensionId;
  readonly levelName?: string;
  readonly dataVersion?: number;
  readonly versionName?: string;
  readonly playerPos?: Vec3;
  readonly playerDimension?: DimensionId;
  readonly spawnPos?: Vec3;
  readonly regionCount: number;
  readonly validRegionCount: number;
  readonly populatedChunkSlots: number;
  readonly emptyChunkSlots: number;
  readonly corruptRegionCount: number;
  readonly regionSummaries: readonly WorldScanRegionSummary[];
  readonly elapsedMs: number;
  readonly warnings: readonly string[];
}

export interface CreateProjectFromWorldResponse {
  readonly previewOnly?: boolean;
  readonly project?: PersistedProjectState;
  readonly projectId: ProjectId | null;
  readonly origin: Vec3;
  readonly dimensionId: DimensionId;
  readonly vanillaAssetsMissing?: boolean;
  readonly warnings: readonly string[];
}

export interface WorldLiveReconcileResponse {
  readonly syncHeader: { readonly projectId: ProjectId; readonly currentRevision: number };
  readonly liveSourceKind: "litematic" | "world_mca";
  readonly frameAligned: boolean;
  readonly canAutoContinue: boolean;
  readonly liveSiteDigest: string;
  readonly protectedHandEditPositions: readonly Vec3[];
  readonly remainingBom?: DeliveryBom | null;
  readonly summary: {
    readonly builtAsPlannedCount: number;
    readonly playerHandEditedCount: number;
    readonly runtimeStateOnlyCount?: number;
    readonly unbuiltPendingCount: number;
    readonly ambiguousConflictCount: number;
  };
}

export interface ExportAnnotationsResponse {
  readonly markdown: string;
  readonly filePath: string;
  readonly projectCount: number;
  readonly ruleCount: number;
}

export interface AnnotationListResponse {
  readonly annotations: readonly ZoneAnnotation[];
  readonly syncHeader?: Record<string, unknown>;
}

export interface AnnotationMutationResponse {
  readonly annotation: ZoneAnnotation;
  readonly annotations: readonly ZoneAnnotation[];
  readonly syncHeader?: Record<string, unknown>;
}

export interface AnnotationDeleteResponse {
  readonly deleted: true;
  readonly annotationId: string;
  readonly annotations: readonly ZoneAnnotation[];
  readonly syncHeader?: Record<string, unknown>;
}

export interface SseEventMessage {
  readonly type: string;
  readonly timestampIso: string;
  readonly projectId?: string;
  readonly payload: Record<string, unknown>;
}

export const SUPPORTED_BLUEPRINT_EXT_RE = /\.(litematic|schem|nbt)$/i;

export function isSupportedBlueprintFileName(nameOrPath: string): boolean {
  return SUPPORTED_BLUEPRINT_EXT_RE.test(nameOrPath.trim());
}

export function inferBlueprintFormatFromFileName(nameOrPath?: string | null): BlueprintFormat {
  const clean = (nameOrPath ?? "").trim().toLowerCase();
  if (clean.endsWith(".schem")) return "schem";
  if (clean.endsWith(".nbt")) return "nbt";
  return "litematic";
}

export function inferProjectSourceFormat(record: ProjectRecord): BlueprintFormat {
  if (record.source.mode === "embedded_schematic") {
    if (record.source.originalFileName) {
      return inferBlueprintFormatFromFileName(record.source.originalFileName);
    }
    return inferBlueprintFormatFromFileName(record.source.relativeBasePath);
  }
  return "litematic";
}

export function resolveProjectVersionContext(detail: ProjectDetailResponse): VersionContext {
  if (detail.versionContext) return detail.versionContext;
  const record = detail.project.record;
  if (record.dataVersion === 4671) return MC_1_21_11_VERSION_CONTEXT;
  if (record.dataVersion === 4903) return MC_26_2_VERSION_CONTEXT;
  return {
    edition: record.edition,
    versionId: record.versionId,
    dataVersion: record.dataVersion,
    physicsSnapshotId: "inferred",
    rulesVersion: MC_1_21_11_VERSION_CONTEXT.rulesVersion,
    capabilities: {
      identify: record.dataVersion > 0,
      readOnly: true,
      sameVersionEdit: false,
      render: false,
      blueprintExport: false,
      worldWriteBack: false,
      liveActionVerify: false,
    },
  };
}

const LOSS_WARNING_FALLBACK_LABELS: Readonly<Record<ExportFormatLossWarning["code"], string>> = {
  PENDING_BLOCK_TICKS_UNSUPPORTED: "待执行红石/方块刻（该格式不支持保存）",
  PENDING_FLUID_TICKS_UNSUPPORTED: "待执行流体刻（该格式不支持保存）",
  UNSET_VOXELS_FLATTENED_TO_AIR: "未采集空隙（将按空气格落盘）",
  MULTI_PALETTE_FLATTENED: "多调色板信息（将合并为单一调色板）",
  BIOMES_UNSUPPORTED: "生物群系数据（该格式不支持保存）",
  SCHEM_V2_ENTITIES_LIMITED: "实体数据（Sponge v2 支持有限）",
};

export function formatExportLossWarningLine(warning: ExportFormatLossWarning): string {
  const label =
    (warning.humanLabel && warning.humanLabel.trim()) ||
    LOSS_WARNING_FALLBACK_LABELS[warning.code] ||
    warning.message;
  if (warning.affectedCount > 0 && !label.includes(String(warning.affectedCount))) {
    return `${label}（涉及 ${warning.affectedCount} 处）`;
  }
  return label;
}

export class ExportFormatLossyBlockedError extends Error {
  readonly targetFormat?: BlueprintFormat;
  readonly warnings: readonly ExportFormatLossWarning[];
  constructor(
    message: string,
    targetFormat?: BlueprintFormat,
    warnings: readonly ExportFormatLossWarning[] = [],
  ) {
    super(message);
    this.name = "ExportFormatLossyBlockedError";
    this.targetFormat = targetFormat;
    this.warnings = warnings;
  }
}

export class ScopeEraseUncommittedError extends Error {
  readonly affectedChunks: readonly ChunkCoord[];
  readonly affectedVoxelCount: number;
  readonly affectedGroupIds: readonly string[];
  constructor(
    message: string,
    affectedChunks: readonly ChunkCoord[],
    affectedVoxelCount: number,
    affectedGroupIds: readonly string[],
  ) {
    super(message);
    this.name = "ScopeEraseUncommittedError";
    this.affectedChunks = affectedChunks;
    this.affectedVoxelCount = affectedVoxelCount;
    this.affectedGroupIds = affectedGroupIds;
  }
}

export class RevisionConflictError extends Error {
  readonly currentRevision: number;
  readonly expectedRevision: number;
  constructor(message: string, expectedRevision: number, currentRevision: number) {
    super(message);
    this.expectedRevision = expectedRevision;
    this.currentRevision = currentRevision;
  }
}

export class RenoblockApiClient {
  private csrfToken = "";
  private readonly atlasBitmapCache = new Map<string, ImageBitmap>();

  setCsrfToken(token: string): void {
    this.csrfToken = token;
  }

  private mutHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      "X-Renoblock-Csrf": this.csrfToken,
      ...(extra ?? {}),
    };
  }

  private async requestJson<T>(url: string, init?: RequestInit): Promise<T> {
    const res = await fetch(url, init);
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as {
        message?: string;
        error?: string;
        expectedRevision?: number;
        currentRevision?: number;
        format?: BlueprintFormat;
        targetFormat?: BlueprintFormat;
        formatLossWarnings?: readonly ExportFormatLossWarning[];
        warnings?: readonly ExportFormatLossWarning[];
        affectedChunks?: readonly ChunkCoord[];
        affectedVoxelCount?: number;
        affectedGroupIds?: readonly string[];
      };
      const rawMsg = errBody.message ?? errBody.error ?? `HTTP ${res.status}`;
      if (
        errBody.error === "EXPORT_FORMAT_LOSSY_BLOCKED" ||
        rawMsg.includes("EXPORT_FORMAT_LOSSY_BLOCKED")
      ) {
        const warnings = Array.isArray(errBody.formatLossWarnings)
          ? errBody.formatLossWarnings
          : Array.isArray(errBody.warnings)
            ? errBody.warnings
            : [];
        const fmt = errBody.format ?? errBody.targetFormat ?? warnings[0]?.targetFormat;
        throw new ExportFormatLossyBlockedError(rawMsg, fmt, warnings);
      }
      if (
        errBody.error === "SCOPE_ERASE_HAS_UNCOMMITTED" ||
        rawMsg.includes("SCOPE_ERASE_HAS_UNCOMMITTED")
      ) {
        throw new ScopeEraseUncommittedError(
          errBody.message ?? "被擦除的区块包含尚未写回的翻新改动，请选择如何处理。",
          Array.isArray(errBody.affectedChunks) ? errBody.affectedChunks : [],
          typeof errBody.affectedVoxelCount === "number" ? errBody.affectedVoxelCount : 0,
          Array.isArray(errBody.affectedGroupIds) ? errBody.affectedGroupIds : [],
        );
      }
      if (res.status === 409) {
        throw new RevisionConflictError(
          errBody.message ?? "工程版本已被外部 AI 更新，请刷新后重试。",
          errBody.expectedRevision ?? 0,
          errBody.currentRevision ?? 0,
        );
      }
      throw new Error(rawMsg);
    }
    return (await res.json()) as T;
  }

  async bootstrap(): Promise<BootstrapResponse> {
    const data = await this.requestJson<BootstrapResponse>("/api/bootstrap");
    this.csrfToken = data.csrfToken;
    return data;
  }

  async listProjects(): Promise<readonly ProjectListItem[]> {
    const data = await this.requestJson<{ projects: readonly ProjectListItem[] }>("/api/projects");
    return data.projects;
  }

  async getProjectDetail(projectId: ProjectId, signal?: AbortSignal): Promise<ProjectDetailResponse> {
    return await this.requestJson<ProjectDetailResponse>(`/api/projects/${projectId}`, signal ? { signal } : undefined);
  }

  async createProjectByPath(opts: {
    schematicPath: string;
    displayName?: string;
    buildProfile?: BuildProfile;
  }): Promise<{ project: PersistedProjectState; vanillaAssetsMissing: boolean }> {
    return await this.requestJson("/api/projects", {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ ...opts, renderOverview: false }),
    });
  }

  async uploadSchematic(opts: {
    bytes: Uint8Array;
    fileName: string;
    displayName?: string;
    buildProfile?: BuildProfile;
  }): Promise<{ project: PersistedProjectState; vanillaAssetsMissing: boolean }> {
    const bodyBuf = new Uint8Array(opts.bytes);
    return await this.requestJson("/api/projects/upload", {
      method: "POST",
      headers: this.mutHeaders({
        "Content-Type": "application/octet-stream",
        "X-Renoblock-Filename": encodeURIComponent(opts.fileName),
        ...(opts.displayName ? { "X-Renoblock-Display-Name": encodeURIComponent(opts.displayName) } : {}),
        ...(opts.buildProfile ? { "X-Renoblock-Profile": opts.buildProfile } : {}),
      }),
      body: bodyBuf,
    });
  }

  async patchProject(
    projectId: ProjectId,
    patch: {
      expectedRevision: number;
      displayName?: string;
      buildProfile?: BuildProfile;
      customPackPaths?: readonly string[];
      zoneRules?: readonly ZoneIntentRule[];
      survivalFilter?: Partial<SurvivalPaletteFilter>;
      maxExpandBlocks?: number | null;
      requireWebUiApproval?: boolean;
      edgePolicy?: ProjectEdgePolicy;
    },
  ): Promise<{ state: PersistedProjectState; warnings: readonly string[] }> {
    return await this.requestJson(`/api/projects/${projectId}`, {
      method: "PATCH",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(patch),
    });
  }

  async clearAiBusy(projectId: ProjectId): Promise<{ ok: boolean; aiBusy: AiBusyInfo }> {
    return await this.requestJson(`/api/projects/${projectId}/ai-busy/clear`, {
      method: "POST",
      headers: this.mutHeaders(),
    });
  }

  async cloneProject(projectId: ProjectId, displayName?: string): Promise<{ project: PersistedProjectState }> {
    return await this.requestJson(`/api/projects/${projectId}/clone`, {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(displayName ? { displayName } : {}),
    });
  }

  async deleteProject(projectId: ProjectId): Promise<{ deleted: true; projectId: ProjectId }> {
    return await this.requestJson(`/api/projects/${projectId}`, {
      method: "DELETE",
      headers: this.mutHeaders(),
    });
  }

  async toggleGroup(
    projectId: ProjectId,
    opts: {
      groupId?: string;
      enabled?: boolean;
      enabledGroupIds?: readonly string[];
      decision?: GroupToggleState;
      permanentReject?: boolean;
      restoreRejected?: boolean;
      reason?: string;
      expectedRevision: number;
    },
  ): Promise<ToggleGroupsResponse> {
    return await this.requestJson<ToggleGroupsResponse>(`/api/projects/${projectId}/groups/toggle`, {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(opts),
    });
  }

  async approveDelivery(
    projectId: ProjectId,
    opts: { expectedRevision?: number; note?: string; feedback?: string } = {},
  ): Promise<ApproveDeliveryResponse> {
    return await this.requestJson<ApproveDeliveryResponse>(`/api/projects/${projectId}/approve`, {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(opts),
    });
  }

  async fetchGlobalSettings(): Promise<GlobalSettingsResponse> {
    return await this.requestJson<GlobalSettingsResponse>("/api/settings/global");
  }

  async updateGlobalSettings(
    patch: { readonly allowAiBlueprintTextRead?: boolean; readonly mapRenderThreads?: number },
  ): Promise<GlobalSettingsResponse> {
    return await this.requestJson<GlobalSettingsResponse>("/api/settings/global", {
      method: "PUT",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(patch),
    });
  }

  async rollbackIteration(
    projectId: ProjectId,
    iteration: number,
    expectedRevision: number,
  ): Promise<{ rolledBackToIteration: number | null }> {
    return await this.requestJson(`/api/projects/${projectId}/rollback`, {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ iteration, expectedRevision }),
    });
  }

  async decidePlan(
    projectId: ProjectId,
    planId: string,
    decision: "approved" | "changes_requested",
    feedback?: string,
  ): Promise<Record<string, unknown>> {
    return await this.requestJson(`/api/projects/${projectId}/plans/${encodeURIComponent(planId)}/decide`, {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ decision, ...(feedback ? { feedback } : {}) }),
    });
  }

  async uploadGlobalPackZip(opts: {
    bytes: Uint8Array;
    fileName: string;
  }): Promise<{ pack: GlobalResourcePackEntry; packs: readonly GlobalResourcePackEntry[] }> {
    const bodyBuf = new Uint8Array(opts.bytes);
    return await this.requestJson("/api/packs/upload", {
      method: "POST",
      headers: this.mutHeaders({
        "Content-Type": "application/octet-stream",
        "X-Renoblock-Filename": encodeURIComponent(opts.fileName),
      }),
      body: bodyBuf,
    });
  }

  async addGlobalPackPath(
    packPath: string,
  ): Promise<{ pack: GlobalResourcePackEntry; packs: readonly GlobalResourcePackEntry[] }> {
    return await this.requestJson("/api/packs/add-path", {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ packPath }),
    });
  }

  async setGlobalPackEnabled(
    packId: string,
    enabled: boolean,
  ): Promise<{ pack: GlobalResourcePackEntry; packs: readonly GlobalResourcePackEntry[] }> {
    return await this.requestJson(`/api/packs/${encodeURIComponent(packId)}`, {
      method: "PATCH",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ enabled }),
    });
  }

  async removeGlobalPack(
    packId: string,
  ): Promise<{ removed: GlobalResourcePackEntry; packs: readonly GlobalResourcePackEntry[] }> {
    return await this.requestJson(`/api/packs/${encodeURIComponent(packId)}`, {
      method: "DELETE",
      headers: this.mutHeaders(),
    });
  }

  async pickNativePackFolder(autoMountPack = true): Promise<{
    cancelled: boolean;
    path?: string;
    pack?: GlobalResourcePackEntry;
    packs?: readonly GlobalResourcePackEntry[];
  }> {
    return await this.requestJson("/api/dialog/pick-folder", {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ autoMountPack }),
    });
  }

  async pickNativeFolder(title?: string): Promise<{ cancelled: boolean; path?: string }> {
    return await this.requestJson("/api/dialog/pick-folder", {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ autoMountPack: false, ...(title ? { title } : {}) }),
    });
  }

  async scanWorld(opts: {
    worldDir: string;
    dimensionId?: DimensionId | string;
    sampleRegions?: number;
    inspectChunkHeaders?: boolean;
  }): Promise<WorldScanResponse> {
    return await this.requestJson<WorldScanResponse>("/api/world/scan", {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(opts),
    });
  }

  async createProjectFromWorld(opts: {
    worldDir: string;
    dimensionId?: DimensionId | string;
    bounds: Bounds3;
    displayName?: string;
    buildProfile?: BuildProfile;
    skipRender?: boolean;
  }): Promise<CreateProjectFromWorldResponse> {
    return await this.requestJson<CreateProjectFromWorldResponse>("/api/projects/from-world", {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ ...opts, skipRender: opts.skipRender ?? true }),
    });
  }

  async openWholeWorld(opts: {
    worldDir: string;
    displayName?: string;
    buildProfile?: BuildProfile;
    defaultDimensionId?: DimensionId;
  }): Promise<OpenWholeWorldResponse> {
    return await this.requestJson<OpenWholeWorldResponse>("/api/projects/open-world", {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(opts),
    });
  }

  async getWorldMapOverview(
    projectId: ProjectId,
    dimensionId?: DimensionId,
    signal?: AbortSignal,
  ): Promise<WorldMapOverviewResponse> {
    const qs = dimensionId ? `?dimensionId=${encodeURIComponent(dimensionId)}` : "";
    return await this.requestJson<WorldMapOverviewResponse>(
      `/api/projects/${projectId}/map/overview${qs}`,
      signal ? { signal } : undefined,
    );
  }

  async fetchWorldMapTile(
    projectId: ProjectId,
    opts: {
      readonly dimensionId: DimensionId;
      readonly mode: WorldMapRenderMode;
      readonly cutY: number;
      readonly zoom: WorldMapZoomLevel;
      readonly tileX: number;
      readonly tileZ: number;
      readonly includeUncommitted: boolean;
      readonly includeTopTex: boolean;
    },
    signal?: AbortSignal,
  ): Promise<WorldMapTileData> {
    const qs = new URLSearchParams({
      dimensionId: opts.dimensionId,
      mode: opts.mode,
      cutY: String(Math.trunc(opts.cutY)),
      zoom: String(opts.zoom),
      tileX: String(Math.trunc(opts.tileX)),
      tileZ: String(Math.trunc(opts.tileZ)),
      includeUncommitted: opts.includeUncommitted ? "1" : "0",
      includeTopTex: opts.includeTopTex ? "1" : "0",
    });
    const res = await fetch(`/api/projects/${projectId}/map/tile?${qs.toString()}`, signal ? { signal } : undefined);
    if (!res.ok) {
      const txt = await res.text().catch(() => `HTTP ${res.status}`);
      throw new Error(`加载 2D 地图瓦片失败：${txt}`);
    }
    const buf = await res.arrayBuffer();
    return decodeWorldMapTileBinary(buf);
  }

  /**
   * Streams multiple RBT2 2D map tiles over a single chunked HTTP response (`POST /map/tiles/stream`)
   * so the daemon's full worker thread pool runs concurrently without hitting browser's 6-connection
   * HTTP/1.1 limit. Falls back gracefully to `fetchWorldMapTile` on 404 or missing stream body.
   */
  async streamWorldMapTiles(
    projectId: ProjectId,
    req: WorldMapTileStreamRequest,
    callbacks: WorldMapTileStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<void> {
    if (req.tiles.length === 0 || signal?.aborted) return;

    const payload = {
      dimensionId: req.dimensionId,
      mode: req.mode,
      ...(req.cutY !== undefined ? { cutY: Math.trunc(req.cutY) } : {}),
      zoom: req.zoom,
      ...(req.includeUncommitted !== undefined ? { includeUncommitted: req.includeUncommitted } : {}),
      ...(req.includeTopTex !== undefined ? { includeTopTex: req.includeTopTex } : {}),
      acceptGzip: req.acceptGzip ?? (typeof DecompressionStream === "function"),
      generation: req.generation,
      tiles: req.tiles.map((t) => ({
        tileX: Math.trunc(t.tileX),
        tileZ: Math.trunc(t.tileZ),
        priority: t.priority,
      })),
      ...(req.retainTiles && req.retainTiles.length > 0
        ? {
            retainTiles: req.retainTiles.map((t) => ({
              tileX: Math.trunc(t.tileX),
              tileZ: Math.trunc(t.tileZ),
            })),
          }
        : {}),
    };

    const res = await fetch(`/api/projects/${projectId}/map/tiles/stream`, {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(payload),
      ...(signal ? { signal } : {}),
    });

    if (res.status === 404 || res.body === null) {
      if (res.body) {
        void res.body.cancel().catch(() => {});
      }
      await this.streamWorldMapTilesFallback(projectId, req, callbacks, signal);
      return;
    }

    if (!res.ok) {
      const txt = await res.text().catch(() => `HTTP ${res.status}`);
      throw new Error(`流式加载 2D 地图瓦片失败：${txt}`);
    }

    const reader = res.body.getReader();
    const FRAME_HEADER_BYTES = 16;
    const MAX_FRAME_PAYLOAD_BYTES = 64 * 1024 * 1024;
    const pendingDecodes: Promise<void>[] = [];
    let buf = new Uint8Array(256 * 1024);
    let readPos = 0;
    let writePos = 0;

    try {
      while (true) {
        if (signal?.aborted) {
          void reader.cancel().catch(() => {});
          return;
        }
        const { done, value } = await reader.read();
        if (signal?.aborted) {
          void reader.cancel().catch(() => {});
          return;
        }
        if (value && value.byteLength > 0) {
          if (writePos + value.byteLength > buf.byteLength) {
            if (readPos > 0) {
              buf.copyWithin(0, readPos, writePos);
              writePos -= readPos;
              readPos = 0;
            }
            if (writePos + value.byteLength > buf.byteLength) {
              const nextCap = Math.max(buf.byteLength * 2, writePos + value.byteLength);
              const nextBuf = new Uint8Array(nextCap);
              nextBuf.set(buf.subarray(0, writePos), 0);
              buf = nextBuf;
            }
          }
          buf.set(value, writePos);
          writePos += value.byteLength;

          while (writePos - readPos >= FRAME_HEADER_BYTES) {
            const dv = new DataView(buf.buffer, buf.byteOffset + readPos, FRAME_HEADER_BYTES);
            const frameType = dv.getUint32(0, true);
            const tileX = dv.getInt32(4, true);
            const tileZ = dv.getInt32(8, true);
            const payloadByteLen = dv.getUint32(12, true);
            if (payloadByteLen > MAX_FRAME_PAYLOAD_BYTES) {
              throw new RangeError(`RBT2 stream frame payload too large: ${payloadByteLen}B`);
            }
            const totalFrameBytes = FRAME_HEADER_BYTES + payloadByteLen;
            if (writePos - readPos < totalFrameBytes) {
              break;
            }

            const payloadStart = readPos + FRAME_HEADER_BYTES;
            const payloadEnd = payloadStart + payloadByteLen;
            readPos = payloadEnd;

            if (frameType === 1 && payloadByteLen > 0) {
              try {
                const tile = decodeWorldMapTileBinary(buf.subarray(payloadStart, payloadEnd));
                if (!signal?.aborted) {
                  callbacks.onTile(tileX, tileZ, tile);
                }
              } catch {
                if (!signal?.aborted) {
                  callbacks.onTileError?.(tileX, tileZ);
                }
              }
            } else if (frameType === 3 && payloadByteLen > 0) {
              const gzCopy = buf.slice(payloadStart, payloadEnd);
              const decodePromise = (async () => {
                try {
                  const rawBuf = await new Response(
                    new Blob([gzCopy]).stream().pipeThrough(new DecompressionStream("gzip")),
                  ).arrayBuffer();
                  if (signal?.aborted) return;
                  const tile = decodeWorldMapTileBinary(rawBuf);
                  if (!signal?.aborted) {
                    callbacks.onTile(tileX, tileZ, tile);
                  }
                } catch {
                  if (!signal?.aborted) {
                    callbacks.onTileError?.(tileX, tileZ);
                  }
                }
              })();
              pendingDecodes.push(decodePromise);
            } else if (frameType === 2) {
              if (!signal?.aborted) {
                callbacks.onTileError?.(tileX, tileZ);
              }
            }

            if (signal?.aborted) {
              void reader.cancel().catch(() => {});
              return;
            }
          }

          if (readPos === writePos) {
            readPos = 0;
            writePos = 0;
          }
        }
        if (done) break;
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore if already released
      }
      if (pendingDecodes.length > 0) {
        await Promise.allSettled(pendingDecodes);
      }
    }
  }

  private async streamWorldMapTilesFallback(
    projectId: ProjectId,
    req: WorldMapTileStreamRequest,
    callbacks: WorldMapTileStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<void> {
    const queue = req.tiles;
    let nextIdx = 0;
    const workerCount = Math.min(6, queue.length);
    const workers: Promise<void>[] = [];
    for (let w = 0; w < workerCount; w++) {
      workers.push(
        (async () => {
          while (!signal?.aborted) {
            const idx = nextIdx++;
            if (idx >= queue.length) break;
            const item = queue[idx]!;
            try {
              const tile = await this.fetchWorldMapTile(
                projectId,
                {
                  dimensionId: req.dimensionId,
                  mode: req.mode,
                  cutY: Math.trunc(req.cutY ?? 0),
                  zoom: req.zoom,
                  tileX: item.tileX,
                  tileZ: item.tileZ,
                  includeUncommitted: Boolean(req.includeUncommitted),
                  includeTopTex: Boolean(req.includeTopTex),
                },
                signal,
              );
              if (!signal?.aborted) {
                callbacks.onTile(item.tileX, item.tileZ, tile);
              }
            } catch {
              if (!signal?.aborted) {
                callbacks.onTileError?.(item.tileX, item.tileZ);
              }
            }
          }
        })(),
      );
    }
    await Promise.all(workers);
  }

  async fetchWorldMapTopAtlas(
    projectId: ProjectId,
    signal?: AbortSignal,
  ): Promise<WorldMapTopAtlasData | null> {
    const res = await fetch(`/api/projects/${projectId}/map/top-atlas`, signal ? { signal } : undefined);
    if (res.status === 404 || res.status === 204) return null;
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    if (buf.byteLength < 16) return null;
    return decodeWorldMapTopAtlasBinary(buf);
  }

  async fetchWorld3DAtlas(
    projectId: ProjectId,
    mode: World3DAtlasMode,
    signal?: AbortSignal,
  ): Promise<World3DAtlasResponse> {
    const qs = new URLSearchParams({ mode });
    const res = await fetch(
      `/api/projects/${projectId}/world/atlas-3d?${qs.toString()}`,
      signal ? { signal } : undefined,
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => `HTTP ${res.status}`);
      throw new Error(`加载 3D 区块贴图图集失败：${txt}`);
    }
    const atlasKey = res.headers.get("X-Renoblock-Atlas-Key")?.trim() || `${projectId}:${mode}`;
    const headerW = Number(res.headers.get("X-Renoblock-Atlas-Width") ?? 0);
    const headerH = Number(res.headers.get("X-Renoblock-Atlas-Height") ?? 0);
    const cacheKey = `world3d|${atlasKey}`;
    const cached = this.atlasBitmapCache.get(cacheKey);
    if (cached) {
      // Refresh LRU ordering and release response stream cleanly
      this.atlasBitmapCache.delete(cacheKey);
      this.atlasBitmapCache.set(cacheKey, cached);
      void res.body?.cancel().catch(() => {});
      return {
        atlasBitmap: cached,
        atlasKey,
        width: headerW > 0 ? headerW : cached.width,
        height: headerH > 0 ? headerH : cached.height,
      };
    }
    const blob = await res.blob();
    const bitmap = await createImageBitmap(blob);
    if (this.atlasBitmapCache.size >= 24) {
      const oldest = this.atlasBitmapCache.keys().next().value;
      if (oldest !== undefined) {
        this.atlasBitmapCache.get(oldest)?.close();
        this.atlasBitmapCache.delete(oldest);
      }
    }
    this.atlasBitmapCache.set(cacheKey, bitmap);
    return {
      atlasBitmap: bitmap,
      atlasKey,
      width: headerW > 0 ? headerW : bitmap.width,
      height: headerH > 0 ? headerH : bitmap.height,
    };
  }

  /**
   * Streams full-height RBM3 3D chunk meshes over a single chunked HTTP response
   * (`POST /world/chunks/stream`) using 16-byte LE framing + async gzip decompression.
   */
  async streamWorldChunks3D(
    projectId: ProjectId,
    req: WorldChunk3DStreamRequest,
    callbacks: WorldChunk3DStreamCallbacks,
    signal?: AbortSignal,
  ): Promise<void> {
    if (req.chunks.length === 0 || signal?.aborted) return;

    const payload = {
      ...(req.dimensionId ? { dimensionId: req.dimensionId } : {}),
      ...(req.mode ? { mode: req.mode } : {}),
      ...(req.hideFluids !== undefined ? { hideFluids: req.hideFluids } : {}),
      ...(req.includeUncommitted !== undefined ? { includeUncommitted: req.includeUncommitted } : {}),
      generation: req.generation,
      acceptGzip: req.acceptGzip ?? (typeof DecompressionStream === "function"),
      ...(req.retainChunks && req.retainChunks.length > 0
        ? {
            retainChunks: req.retainChunks.map((c) => ({
              cx: Math.trunc(c.cx),
              cz: Math.trunc(c.cz),
            })),
          }
        : {}),
      chunks: req.chunks.map((c) => ({
        cx: Math.trunc(c.cx),
        cz: Math.trunc(c.cz),
        priority: c.priority,
      })),
    };

    const res = await fetch(`/api/projects/${projectId}/world/chunks/stream`, {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(payload),
      ...(signal ? { signal } : {}),
    });

    if (res.status === 404 || res.body === null) {
      if (res.body) {
        void res.body.cancel().catch(() => {});
      }
      return;
    }

    if (!res.ok) {
      const txt = await res.text().catch(() => `HTTP ${res.status}`);
      throw new Error(`流式加载 3D 区块失败：${txt}`);
    }

    const reader = res.body.getReader();
    const FRAME_HEADER_BYTES = 16;
    const MAX_FRAME_PAYLOAD_BYTES = 64 * 1024 * 1024;
    const pendingDecodes: Promise<void>[] = [];
    let buf = new Uint8Array(256 * 1024);
    let readPos = 0;
    let writePos = 0;

    try {
      while (true) {
        if (signal?.aborted) {
          void reader.cancel().catch(() => {});
          return;
        }
        const { done, value } = await reader.read();
        if (signal?.aborted) {
          void reader.cancel().catch(() => {});
          return;
        }
        if (value && value.byteLength > 0) {
          if (writePos + value.byteLength > buf.byteLength) {
            if (readPos > 0) {
              buf.copyWithin(0, readPos, writePos);
              writePos -= readPos;
              readPos = 0;
            }
            if (writePos + value.byteLength > buf.byteLength) {
              const nextCap = Math.max(buf.byteLength * 2, writePos + value.byteLength);
              const nextBuf = new Uint8Array(nextCap);
              nextBuf.set(buf.subarray(0, writePos), 0);
              buf = nextBuf;
            }
          }
          buf.set(value, writePos);
          writePos += value.byteLength;

          while (writePos - readPos >= FRAME_HEADER_BYTES) {
            const dv = new DataView(buf.buffer, buf.byteOffset + readPos, FRAME_HEADER_BYTES);
            const frameType = dv.getUint32(0, true);
            const cx = dv.getInt32(4, true);
            const cz = dv.getInt32(8, true);
            const payloadByteLen = dv.getUint32(12, true);
            if (payloadByteLen > MAX_FRAME_PAYLOAD_BYTES) {
              throw new RangeError(`RBM3 stream frame payload too large: ${payloadByteLen}B`);
            }
            const totalFrameBytes = FRAME_HEADER_BYTES + payloadByteLen;
            if (writePos - readPos < totalFrameBytes) {
              break;
            }

            const payloadStart = readPos + FRAME_HEADER_BYTES;
            const payloadEnd = payloadStart + payloadByteLen;
            readPos = payloadEnd;

            if (frameType === 1 && payloadByteLen > 0) {
              try {
                // Copy frame bytes so zero-copy TypedArray views never alias the streaming scratch buffer
                const frameCopy = buf.slice(payloadStart, payloadEnd);
                const mesh = decodeBinaryChunkMesh(frameCopy);
                if (!signal?.aborted) {
                  callbacks.onChunk(cx, cz, mesh);
                }
              } catch {
                if (!signal?.aborted) {
                  callbacks.onChunkError?.(cx, cz);
                }
              }
            } else if (frameType === 3 && payloadByteLen > 0) {
              const gzCopy = buf.slice(payloadStart, payloadEnd);
              const decodePromise = (async () => {
                try {
                  const rawBuf = await new Response(
                    new Blob([gzCopy]).stream().pipeThrough(new DecompressionStream("gzip")),
                  ).arrayBuffer();
                  if (signal?.aborted) return;
                  const mesh = decodeBinaryChunkMesh(rawBuf);
                  if (!signal?.aborted) {
                    callbacks.onChunk(cx, cz, mesh);
                  }
                } catch {
                  if (!signal?.aborted) {
                    callbacks.onChunkError?.(cx, cz);
                  }
                }
              })();
              pendingDecodes.push(decodePromise);
            } else if (frameType === 2) {
              if (!signal?.aborted) {
                callbacks.onChunkError?.(cx, cz);
              }
            }

            if (signal?.aborted) {
              void reader.cancel().catch(() => {});
              return;
            }
          }

          if (readPos === writePos) {
            readPos = 0;
            writePos = 0;
          }
        }
        if (done) break;
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore if already released
      }
      if (pendingDecodes.length > 0) {
        await Promise.allSettled(pendingDecodes);
      }
    }
  }

  async mutateWorldScope(
    projectId: ProjectId,
    req: WorldScopeActionRequest,
  ): Promise<WorldScopeMutationResponse> {
    return await this.requestJson<WorldScopeMutationResponse>(`/api/projects/${projectId}/world/scope`, {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(req),
    });
  }

  async loadWorldWindow(
    projectId: ProjectId,
    opts: {
      readonly dimensionId: DimensionId;
      readonly center?: Vec3;
      readonly radiusChunks?: number;
      readonly bounds?: Bounds3;
    },
  ): Promise<LoadWorldWindowResponse> {
    return await this.requestJson<LoadWorldWindowResponse>(`/api/projects/${projectId}/world/load-window`, {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(opts),
    });
  }

  async setActiveWebUiProject(projectId: ProjectId | null): Promise<void> {
    await this.requestJson("/api/ui/active-project", {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ projectId }),
    }).catch(() => {});
  }

  async uploadResourcePack(
    projectId: ProjectId,
    opts: { bytes: Uint8Array; fileName: string; expectedRevision: number },
  ): Promise<{ state: PersistedProjectState; uploadedPackPath: string }> {
    const bodyBuf = new Uint8Array(opts.bytes);
    return await this.requestJson(`/api/projects/${projectId}/packs/upload`, {
      method: "POST",
      headers: this.mutHeaders({
        "Content-Type": "application/octet-stream",
        "X-Renoblock-Filename": encodeURIComponent(opts.fileName),
        "X-Renoblock-Expected-Revision": String(opts.expectedRevision),
      }),
      body: bodyBuf,
    });
  }

  async exportDelivery(
    projectId: ProjectId,
    opts: {
      outputPath?: string;
      recycleFirst?: boolean;
      expectedRevision?: number;
      allowDiagnosticDraft?: boolean;
      format?: BlueprintFormat;
      allowFormatLossyFields?: boolean;
    },
  ): Promise<ExportDeliveryResponse> {
    return await this.requestJson(`/api/projects/${projectId}/export`, {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(opts),
    });
  }

  async getWorldFreshness(projectId: ProjectId, signal?: AbortSignal): Promise<WorldWindowFreshnessCheck> {
    return await this.requestJson<WorldWindowFreshnessCheck>(
      `/api/projects/${projectId}/world/freshness`,
      signal ? { signal } : undefined,
    );
  }

  async getWorldAvailability(projectId: ProjectId, signal?: AbortSignal): Promise<WorldAvailabilityState | null> {
    const data = await this.requestJson<
      WorldAvailabilityState | { readonly availability?: WorldAvailabilityState | null } | null
    >(`/api/projects/${projectId}/world/availability`, signal ? { signal } : undefined);
    if (!data) return null;
    if (typeof data === "object" && "availability" in data && !("light" in data)) {
      return data.availability ?? null;
    }
    return data as WorldAvailabilityState;
  }

  async getWorldWriteBackStatus(projectId: ProjectId, signal?: AbortSignal): Promise<WorldWriteBackStatusResponse> {
    return await this.requestJson<WorldWriteBackStatusResponse>(
      `/api/projects/${projectId}/world/writeback/status`,
      signal ? { signal } : undefined,
    );
  }

  async previewWorldWriteBack(
    projectId: ProjectId,
    expectedRevision?: number,
    signal?: AbortSignal,
  ): Promise<WorldWriteBackPreview> {
    return await this.requestJson<WorldWriteBackPreview>(`/api/projects/${projectId}/world/writeback/preview`, {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(expectedRevision !== undefined ? { expectedRevision } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  async commitWorldWriteBack(
    projectId: ProjectId,
    opts: {
      readonly expectedRevision: number;
      readonly expectedPreviewDigest: string;
      readonly confirmationNonce?: string;
      readonly playerConfirmedExternalBackup: true;
    },
  ): Promise<WorldWriteBackReceipt> {
    return await this.requestJson<WorldWriteBackReceipt>(`/api/projects/${projectId}/world/writeback/commit`, {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(opts),
    });
  }

  async recoverWorldWriteBack(
    projectId: ProjectId,
    txId: string,
  ): Promise<WorldWriteBackRecoverResponse> {
    const cleanTxId = typeof txId === "string" ? txId.trim() : "";
    if (!cleanTxId) {
      throw new Error("WRITEBACK_TX_ID_REQUIRED: 恢复中断事务时必须明确指定事务编号 (txId)。");
    }
    return await this.requestJson<WorldWriteBackRecoverResponse>(`/api/projects/${projectId}/world/writeback/recover`, {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ txId: cleanTxId }),
    });
  }

  async rollbackWorldWriteBack(
    projectId: ProjectId,
    txId: string,
  ): Promise<WorldWriteBackRollbackResponse> {
    const cleanTxId = typeof txId === "string" ? txId.trim() : "";
    if (!cleanTxId) {
      throw new Error("WRITEBACK_TX_ID_REQUIRED: 回滚存档直写时必须明确指定事务编号 (txId)。");
    }
    return await this.requestJson<WorldWriteBackRollbackResponse>(`/api/projects/${projectId}/world/writeback/rollback`, {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ txId: cleanTxId }),
    });
  }

  async reconcileLiveWorld(projectId: ProjectId): Promise<WorldLiveReconcileResponse> {
    return await this.requestJson<WorldLiveReconcileResponse>(`/api/projects/${projectId}/ledger/reconcile`, {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: "{}",
    });
  }

  async acceptLiveWorldEdits(
    projectId: ProjectId,
    opts: {
      readonly expectedRevision?: number;
      readonly expectedLiveSiteDigest?: string;
      readonly positions?: readonly Vec3[];
      readonly protectMode?: "advisory" | "lock";
      readonly syncCompletedProgress?: boolean;
      readonly reason?: string;
    },
  ): Promise<unknown> {
    return await this.requestJson(`/api/projects/${projectId}/ledger/accept-live`, {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(opts),
    });
  }

  async exportAnnotationsMd(projectId: ProjectId): Promise<ExportAnnotationsResponse> {
    return await this.requestJson(`/api/projects/${projectId}/annotations/export-md`, {
      method: "POST",
      headers: this.mutHeaders(),
    });
  }

  async listAnnotations(projectId: ProjectId): Promise<AnnotationListResponse> {
    return await this.requestJson<AnnotationListResponse>(`/api/projects/${projectId}/annotations`);
  }

  async createAnnotation(
    projectId: ProjectId,
    opts: {
      readonly label?: string;
      readonly bounds: Bounds3;
      readonly quickTags?: readonly string[];
      readonly comment: string;
      readonly expectedRevision?: number;
    },
  ): Promise<AnnotationMutationResponse> {
    return await this.requestJson<AnnotationMutationResponse>(`/api/projects/${projectId}/annotations`, {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(opts),
    });
  }

  async updateAnnotation(
    projectId: ProjectId,
    annotationId: string,
    opts: {
      readonly label?: string | null;
      readonly bounds?: Bounds3;
      readonly quickTags?: readonly string[] | null;
      readonly comment?: string;
      readonly expectedRevision?: number;
    },
  ): Promise<AnnotationMutationResponse> {
    return await this.requestJson<AnnotationMutationResponse>(
      `/api/projects/${projectId}/annotations/${encodeURIComponent(annotationId)}`,
      {
        method: "PUT",
        headers: this.mutHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(opts),
      },
    );
  }

  async deleteAnnotation(
    projectId: ProjectId,
    annotationId: string,
    expectedRevision?: number,
  ): Promise<AnnotationDeleteResponse> {
    const qs = expectedRevision !== undefined ? `?expectedRevision=${encodeURIComponent(String(expectedRevision))}` : "";
    return await this.requestJson<AnnotationDeleteResponse>(
      `/api/projects/${projectId}/annotations/${encodeURIComponent(annotationId)}${qs}`,
      {
        method: "DELETE",
        headers: this.mutHeaders(),
      },
    );
  }

  async exportAllAnnotationsMd(): Promise<ExportAnnotationsResponse> {
    return await this.requestJson("/api/annotations/export-all-md", {
      method: "POST",
      headers: this.mutHeaders(),
    });
  }

  async downloadVanillaAssets(opts: {
    versionId?: string;
    acceptMojangEula: boolean;
    mirror: "auto" | "mojang" | "bmclapi";
  }): Promise<{ cached: boolean; mirrorUsed: string; extractedEntries: number }> {
    return await this.requestJson("/api/assets/download", {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(opts),
    });
  }

  async getSetupHosts(): Promise<SetupHostsResponse> {
    return await this.requestJson<SetupHostsResponse>("/api/setup/hosts");
  }

  async fetchBinaryScene(
    projectId: ProjectId,
    opts: { target: "base" | "current"; iter?: number; mode: "textured" | "manmade" | "clay"; hideFluids: boolean },
    signal?: AbortSignal,
  ): Promise<{ scene: DecodedBinaryScene; atlasBitmap: ImageBitmap }> {
    const qs = new URLSearchParams({
      target: opts.target,
      mode: opts.mode,
      hideFluids: opts.hideFluids ? "1" : "0",
    });
    if (opts.iter !== undefined) qs.set("iter", String(opts.iter));
    const res = await fetch(`/api/projects/${projectId}/scene?${qs.toString()}`, { signal });
    if (!res.ok) {
      const txt = await res.text().catch(() => `HTTP ${res.status}`);
      throw new Error(`加载 3D 场景失败：${txt}`);
    }
    const buf = await res.arrayBuffer();
    const scene = decodeBinaryScene(buf);
    const atlasBitmap = await this.fetchAtlasBitmap(projectId, scene.header.atlasKey, signal);
    return { scene, atlasBitmap };
  }

  private async fetchAtlasBitmap(projectId: ProjectId, atlasKey: string, signal?: AbortSignal): Promise<ImageBitmap> {
    const cached = this.atlasBitmapCache.get(atlasKey);
    if (cached) return cached;
    const res = await fetch(`/api/projects/${projectId}/atlas?key=${encodeURIComponent(atlasKey)}`, { signal });
    if (!res.ok) throw new Error(`加载贴图图集失败 (HTTP ${res.status})`);
    const blob = await res.blob();
    const bitmap = await createImageBitmap(blob);
    if (this.atlasBitmapCache.size >= 20) {
      const oldest = this.atlasBitmapCache.keys().next().value;
      if (oldest !== undefined) {
        this.atlasBitmapCache.get(oldest)?.close();
        this.atlasBitmapCache.delete(oldest);
      }
    }
    this.atlasBitmapCache.set(atlasKey, bitmap);
    return bitmap;
  }

  async pickVoxelInfo(
    projectId: ProjectId,
    opts: { x: number; y: number; z: number; target: "base" | "current"; iter?: number },
  ): Promise<PickVoxelInfo> {
    const qs = new URLSearchParams({
      x: String(opts.x),
      y: String(opts.y),
      z: String(opts.z),
      target: opts.target,
    });
    if (opts.iter !== undefined) qs.set("iter", String(opts.iter));
    return await this.requestJson<PickVoxelInfo>(`/api/projects/${projectId}/pick-info?${qs.toString()}`);
  }

  async smartSelectRegion(
    projectId: ProjectId,
    opts: {
      x: number;
      y: number;
      z: number;
      normal?: Vec3;
      mode: SmartSelectKind;
      target: "base" | "current";
      iter?: number;
      clipBounds?: Bounds3;
      maxVoxels?: number;
    },
  ): Promise<SmartSelectResult> {
    return await this.requestJson<SmartSelectResult>(`/api/projects/${projectId}/smart-select`, {
      method: "POST",
      headers: this.mutHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(opts),
    });
  }

  subscribeEvents(onEvent: (ev: SseEventMessage) => void, onStatus?: (connected: boolean) => void): () => void {
    const es = new EventSource("/api/events");
    const eventNames = [
      "project.created",
      "project.updated",
      "project.deleted",
      "iteration.applied",
      "plan.proposed",
      "plan.decided",
      "groups.updated",
      "packs.updated",
      "ai.busy",
      "assets.status",
      "client.seen",
      "world.availability",
      "world.scope",
      "world.window",
    ];
    es.onopen = () => onStatus?.(true);
    es.onerror = () => onStatus?.(false);
    const handler = (e: MessageEvent) => {
      try {
        const raw = JSON.parse(String(e.data)) as Partial<SseEventMessage> & { event?: string };
        const parsed: SseEventMessage = {
          type: raw.type ?? raw.event ?? e.type,
          timestampIso: raw.timestampIso ?? new Date().toISOString(),
          ...(raw.projectId ? { projectId: raw.projectId } : {}),
          payload: raw.payload ?? {},
        };
        onEvent(parsed);
      } catch {
        // Ignore malformed SSE keep-alive
      }
    };
    for (const name of eventNames) {
      es.addEventListener(name, handler);
    }
    return () => {
      for (const name of eventNames) es.removeEventListener(name, handler);
      es.close();
    };
  }
}

export const renoblockApi = new RenoblockApiClient();
