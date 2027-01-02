import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  computeConnectedChunkIslands,
  type BlueprintFormat,
  type Bounds3,
  type BuildProfile,
  type ChunkScopeIsland,
  type DimensionId,
  type ExportFormatLossWarning,
  type GlobalResourcePackEntry,
  type GroupToggleState,
  type ProjectEdgePolicy,
  type ProjectId,
  type SurvivalProgressPreset,
  type Vec3,
  type VersionContext,
  type WorldAvailabilityState,
  type WorldMapRenderMode,
  type WorldWindowFreshnessCheck,
  type WorldWriteBackPreview,
  type WorldWriteBackReceipt,
  type WorldWriteBackTxPhase,
  type ZoneAnnotation,
  type ZoneIntentRule,
} from "@renoblock/contracts";
import {
  ExportFormatLossyBlockedError,
  inferProjectSourceFormat,
  isSupportedBlueprintFileName,
  renoblockApi,
  resolveProjectVersionContext,
  RevisionConflictError,
  ScopeEraseUncommittedError,
  type ActiveClientInfo,
  type AiBusyInfo,
  type ApprovalBindingStatus,
  type ExportDeliveryResponse,
  type GlobalSettingsResponse,
  type PickVoxelInfo,
  type ProjectDetailResponse,
  type ProjectListItem,
  type VanillaAssetsStatus,
  type WorldLiveReconcileResponse,
  type WorldMapOverviewResponse,
  type WorldScopeActionRequest,
  type WorldScopeMutationResponse,
  type WorldWriteBackRecoverResponse,
  type WorldWriteBackRollbackResponse,
  type WorldWriteBackStatusResponse,
} from "../client/api.js";
import { browserPlatform } from "../client/platform.js";
import type { BoxFace, SelectionSubMode, ViewportCameraMode, ViewportToolMode } from "../engine/voxelEngine.js";
import type { WorldMapCameraState } from "../engine/worldMapEngine.js";
import { formatMcBlockName } from "../i18n/mcLabels.js";

export type InspectorTabId = "review" | "rules" | "export";
export type WorldViewMode = "map2d" | "view3d";

export interface WorldScopeMutationOutcome {
  readonly ok: boolean;
  readonly res?: WorldScopeMutationResponse;
  readonly eraseConflict?: ScopeEraseUncommittedError;
}

export interface PendingLossyExportState {
  readonly format: BlueprintFormat;
  readonly recycleFirst: boolean;
  readonly outputPath?: string;
  readonly rawMessage: string;
  readonly warnings: readonly ExportFormatLossWarning[];
}

export interface ToastNotice {
  readonly id: number;
  readonly intent: "success" | "info" | "warning" | "error";
  readonly title: string;
  readonly body?: string;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
  readonly leaving?: boolean;
}

export interface BlockingErrorState {
  readonly title: string;
  readonly summary: string;
  readonly nextStep?: string;
  readonly rawDetail?: string;
}

export interface AssetDownloadProgress {
  readonly versionId: string;
  readonly phase: "manifest" | "downloading" | "verifying" | "extracting" | "done";
  readonly source?: string;
  readonly percent?: number;
  readonly loadedBytes?: number;
  readonly totalBytes?: number;
  readonly message: string;
}

const WORLD_3D_RADIUS_STORAGE_KEY = "renoblock.world3dRadiusChunks.v1";
const DEFAULT_WORLD_3D_RADIUS_CHUNKS = 6;

function clampWorld3dRadiusChunks(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_WORLD_3D_RADIUS_CHUNKS;
  return Math.max(4, Math.min(16, Math.round(value)));
}

function loadStoredWorld3dRadiusChunks(): number {
  try {
    const raw = localStorage.getItem(WORLD_3D_RADIUS_STORAGE_KEY);
    if (raw === null) return DEFAULT_WORLD_3D_RADIUS_CHUNKS;
    return clampWorld3dRadiusChunks(Number(raw));
  } catch {
    return DEFAULT_WORLD_3D_RADIUS_CHUNKS;
  }
}

function readHashProjectId(): ProjectId | null {
  if (typeof window === "undefined") return null;
  const m = /project=(proj_[0-9a-f]{8})/.exec(window.location.hash);
  return m ? (m[1] as ProjectId) : null;
}

function writeHashProjectId(id: ProjectId | null): void {
  if (typeof window === "undefined") return;
  const nextHash = id ? `#project=${id}` : "";
  if (window.location.hash !== nextHash) {
    window.history.replaceState(null, "", nextHash || window.location.pathname);
  }
}

function applyDepthPadToBounds(base: Bounds3, dirs: readonly BoxFace[], pad: number): Bounds3 {
  if (pad <= 0 || dirs.length === 0) return base;
  let minX = base.min.x, minY = base.min.y, minZ = base.min.z;
  let maxX = base.max.x, maxY = base.max.y, maxZ = base.max.z;
  for (const d of dirs) {
    if (d === "+x") maxX += pad;
    else if (d === "-x") minX -= pad;
    else if (d === "+y") maxY += pad;
    else if (d === "-y") minY -= pad;
    else if (d === "+z") maxZ += pad;
    else if (d === "-z") minZ -= pad;
  }
  return { min: { x: minX, y: minY, z: minZ }, max: { x: maxX, y: maxY, z: maxZ } };
}

function parseUserFacingError(raw: string, fallbackTitle: string): BlockingErrorState {
  const cleanRaw = raw.trim();
  const capMatch = /CAPABILITY_UNSUPPORTED:(\w+)(?::\s*Minecraft\s+([^\s(]+)\s*\(DataVersion\s+(\d+)\))?/i.exec(cleanRaw);
  if (capMatch) {
    const cap = capMatch[1] ?? "";
    const ver = capMatch[2];
    const dv = capMatch[3];
    const detectedLabel = ver && dv ? `Minecraft Java ${ver}（DataVersion ${dv}）` : "该游戏版本";
    if (cap === "sameVersionEdit") {
      return {
        title: "暂不支持该版本的蓝图翻新",
        summary: `当前文件属于 ${detectedLabel}。Renoblock 为确保方块属性、红石机关与实体 100% 无损，坚持同版精修（不做跨版本自动转换），目前已完成验证的版本为 Java 1.21.11（DataVersion 4671）与 Java 26.2（DataVersion 4903）。`,
        nextStep: "请先在受支持的高版本 Minecraft 中加载并重新保存蓝图，或使用 Chunker 等外部转换工具升级至 Java 1.21.11 / 26.2 后再导入。",
        rawDetail: cleanRaw,
      };
    }
    if (cap === "worldWriteBack") {
      return {
        title: "当前版本暂未开放原存档直写",
        summary: `当前工程属于 ${detectedLabel}，暂不开放原存档 .mca 直写（目前原存档直写仅在 Java 1.21.11 上通过真机验证）。`,
        nextStep: "请直接使用「导出」功能导出 .litematic / .schem / .nbt 蓝图，再在游戏内投影粘贴。",
        rawDetail: cleanRaw,
      };
    }
    if (cap === "liveActionVerify") {
      return {
        title: "当前版本暂未开放真机红石仿真",
        summary: `当前工程属于 ${detectedLabel}，真机红石仿真目前仅支持 Java 1.21.11（DataVersion 4671）。`,
        nextStep: "你仍可正常完成 3D 检查、AI 翻新与蓝图导出，并在游戏内手动验证红石机械。",
        rawDetail: cleanRaw,
      };
    }
    return {
      title: "当前游戏版本暂不支持此操作",
      summary: `${detectedLabel} 尚未通过该功能的同版无损验证。`,
      nextStep: "请确认文件版本为 Java 1.21.11（4671）或 Java 26.2（4903）后再试。",
      rawDetail: cleanRaw,
    };
  }
  if (cleanRaw.includes("Unsupported Minecraft DataVersion")) {
    const dvMatch = /DataVersion\s+(\d+)/i.exec(cleanRaw);
    const dvHint = dvMatch ? `（DataVersion ${dvMatch[1]}）` : "";
    return {
      title: "暂不支持该游戏版本",
      summary: `检测到的蓝图或存档版本${dvHint}尚未通过翻新验证。当前同版无损支持 Java 1.21.11（4671）与 Java 26.2（4903）蓝图，本地存档直写目前仅支持 Java 1.21.11（4671）。`,
      nextStep: "请将蓝图或存档升级至受支持版本后重试。",
      rawDetail: cleanRaw,
    };
  }
  if (cleanRaw.includes("WORLD_IN_USE_BY_MINECRAFT")) {
    return {
      title: "存档正被 Minecraft 占用",
      summary: "检测到目标存档的 session.lock 正被游戏客户端或其他工具持有，为防止损坏存档，已暂停本次写入操作。",
      nextStep: "请先在游戏内点击「保存并退回标题画面」（无需关闭整个游戏），再回来重试；或直接使用导出蓝图。",
      rawDetail: cleanRaw,
    };
  }
  if (cleanRaw.includes("WORLD_WINDOW_CONTAINS_UNSET_CHUNKS") || cleanRaw.includes("missing_chunk") || cleanRaw.includes("incompleteChunk")) {
    return {
      title: "选定坐标范围包含未生成或未完整加载的区块",
      summary: "存档中该坐标区域存在尚未生成的空白区块，为避免写回时损坏地形边界，已阻止直接创建可写工程。",
      nextStep: "请缩小 X / Z 坐标范围，使其完全落在已探索并生成的区块内后重试。",
      rawDetail: cleanRaw,
    };
  }
  if (cleanRaw.includes("WORLD_WINDOW_BUDGET_EXCEEDED") || cleanRaw.includes("exceeds max")) {
    return {
      title: "选定的存档区域过大",
      summary: "所选坐标范围超出了单窗口安全体素或区块上限，直接加载可能导致内存与渲染压力过高。",
      nextStep: "请收窄 X / Y / Z 坐标范围（建议单次导入核心建筑周围 ±16 至 ±64 格范围）后重试。",
      rawDetail: cleanRaw,
    };
  }
  if (cleanRaw.includes("World directory does not exist") || cleanRaw.includes("Region directory not found")) {
    return {
      title: "未找到有效的 Minecraft 存档目录",
      summary: "所选路径不存在，或该目录下缺少对应维度的 region 区域文件。",
      nextStep: "请选择包含 level.dat 与 region 文件夹的具体存档根目录（例如 .minecraft/saves/你的存档名）。",
      rawDetail: cleanRaw,
    };
  }
  if (cleanRaw.includes("APPROVAL_BINDING_INVALID")) {
    return {
      title: "导出前需重新批准当前成品",
      summary: "当前成品或已启用分组发生了变更，原有的批准记录已失效。",
      nextStep: "请先在「审阅与体检」或底部栏重新点击「批准当前成品」，再执行导出。",
      rawDetail: cleanRaw,
    };
  }
  if (cleanRaw.includes("APPROVAL_BLOCKED_AUDIT_FAILED") || cleanRaw.includes("EXPORT_BLOCKED_AUDIT_FAILED")) {
    return {
      title: "体检未通过，已阻止正式交付",
      summary: "当前成品仍有未解决的生存或红石体检红灯问题，为避免导出的建筑不可玩，已拦截本次操作。",
      nextStep: "请在右侧「审阅与体检」面板查看具体红灯项并修复后重试。",
      rawDetail: cleanRaw,
    };
  }
  if (cleanRaw.includes("EXPORT_FILE_EXISTS")) {
    return {
      title: "目标导出文件已存在",
      summary: "为防止意外覆盖已有蓝图文件，Renoblock 禁止直接覆盖同名目标文件。",
      nextStep: "请更换一个新的输出文件名后再导出。",
      rawDetail: cleanRaw,
    };
  }
  if (cleanRaw.includes("EXPORT_PROTECTED_PATH")) {
    return {
      title: "目标路径受保护，无法写入",
      summary: "为保护原始文件与游戏存档安全，不允许直接导出到原蓝图、工程底稿目录或 .minecraft/saves 目录。",
      nextStep: "请改为导出到桌面、下载目录或工程默认导出目录。",
      rawDetail: cleanRaw,
    };
  }
  if (cleanRaw.includes("EXPORT_DIAGNOSTIC_PATH_ISOLATED")) {
    return {
      title: "诊断草稿仅限保存在隔离目录",
      summary: "未通过体检的诊断草稿不允许直接写出到外部路径。",
      nextStep: "请留空自定义路径以保存到工程默认隔离目录，或先修复体检问题。",
      rawDetail: cleanRaw,
    };
  }
  if (cleanRaw.includes("EXPORT_REPLAY_FAILED") || cleanRaw.includes("SCRIPT_INTEGRITY_MISMATCH")) {
    return {
      title: "当前迭代脚本重放校验失败",
      summary: "当前迭代脚本执行失败或文件已被外部篡改，已阻止导出以免输出错误或陈旧的底稿。",
      nextStep: "请检查最近一次修改记录，或回滚到上一正常迭代后重试。",
      rawDetail: cleanRaw,
    };
  }
  if (cleanRaw.includes("BASE_INTEGRITY_MISMATCH")) {
    return {
      title: "工程底稿完整性校验失败",
      summary: "工程原始底稿的摘要与导入时记录的不一致，可能已被外部工具修改或损坏。",
      nextStep: "请重新导入一份干净的原始蓝图来创建新工程。",
      rawDetail: cleanRaw,
    };
  }
  if (cleanRaw.includes("EXPORT_REVISION_REQUIRED")) {
    return {
      title: "工程状态需要刷新",
      summary: "缺少当前工程的最新修订号，无法确认导出目标版本。",
      nextStep: "请刷新页面后重试导出。",
      rawDetail: cleanRaw,
    };
  }
  if (cleanRaw.includes("MULTI_REGION_UNSUPPORTED")) {
    return {
      title: "暂不支持多区域合并蓝图",
      summary: "检测到该 .litematic 包含多个独立选区，当前版本不支持自动合并多区读写。",
      nextStep: "请在游戏内 Litematica 中只截取单个区域，或拆分为单区域蓝图后再导入。",
      rawDetail: cleanRaw,
    };
  }
  if (cleanRaw.includes("EXPORT_FORMAT_LOSSY_BLOCKED")) {
    return {
      title: "目标格式无法无损保存全部字段",
      summary: "所选导出格式无法完整保存部分高级数据（如待执行红石/流体刻、多变体调色板或未采集空隙）。",
      nextStep: "建议改用 .litematic 无损格式导出，或在导出面板确认接受取舍后继续。",
      rawDetail: cleanRaw,
    };
  }
  if (cleanRaw.includes("WRITEBACK_TX_ID_REQUIRED")) {
    return {
      title: "缺少直写事务编号",
      summary: "恢复或回滚存档直写时必须明确指定对应的事务编号 (txId)。",
      nextStep: "请刷新存档直写状态后，通过界面对应按钮重新触发。",
      rawDetail: cleanRaw,
    };
  }
  if (cleanRaw.includes("EXTERNAL_BACKUP_CONFIRMATION_REQUIRED")) {
    return {
      title: "请先完成备份与退出确认",
      summary: "直写原存档前，需要先确认你已自备完整存档副本，且已在游戏内退回标题画面。",
      nextStep: "请在写回确认区勾选相关确认项后再提交。",
      rawDetail: cleanRaw,
    };
  }
  if (cleanRaw.includes("WRITEBACK_PREVIEW_DIGEST") || cleanRaw.includes("CONFIRMATION_NONCE")) {
    return {
      title: "写回预检结果已失效",
      summary: "工程内容或存档状态在预检后已发生变化，原有的预检凭证已过期或被使用。",
      nextStep: "请重新点击「预览写回检查」，核对无误后再提交写回。",
      rawDetail: cleanRaw,
    };
  }
  if (cleanRaw.includes("PENDING_RECOVERY") || cleanRaw.includes("PENDING_WRITEBACK")) {
    return {
      title: "存在未收口的存档直写事务",
      summary: "该工程有一笔尚未完成或中断的存档直写事务，为保障存档完整性，必须先恢复收口才能继续操作。",
      nextStep: "请在右侧「导出 / 存档直写」卡片中点击「恢复中断事务」。",
      rawDetail: cleanRaw,
    };
  }
  if (cleanRaw.includes("Failed to obtain vanilla assets") || cleanRaw.includes("SHA-1 mismatch")) {
    return {
      title: "原版贴图下载失败",
      summary: "从所选下载源获取或校验 Minecraft 原版资源包失败，可能是网络波动或下载源暂时不可达。",
      nextStep: "请尝试切换为「BMCLAPI 国内加速」或「Mojang 官方源」后重新下载。",
      rawDetail: cleanRaw,
    };
  }
  if (cleanRaw.includes("Failed to fetch") || cleanRaw.includes("NetworkError") || cleanRaw.includes("ECONNREFUSED")) {
    return {
      title: "无法连接本地 Renoblock 服务",
      summary: "浏览器无法与本地 19417 守护进程通信，服务可能尚未启动或刚刚重启。",
      nextStep: "请确认本地 Renoblock 服务正在运行，稍候刷新页面重试。",
      rawDetail: cleanRaw,
    };
  }
  return {
    title: fallbackTitle,
    summary: cleanRaw || "操作未能完成，请查看技术详情或重试。",
    rawDetail: cleanRaw || undefined,
  };
}

function isAbortError(err: unknown): boolean {
  return (
    (typeof DOMException !== "undefined" && err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

function normalizeWorldDirKey(dir: string | null | undefined): string {
  if (!dir) return "";
  return dir.trim().replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
}

function getWorldFolderName(worldDir: string | null | undefined): string {
  if (!worldDir) return "未命名存档";
  const cleaned = worldDir.trim().replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? cleaned;
}

function isWorldAvailabilityState(val: unknown): val is WorldAvailabilityState {
  if (!val || typeof val !== "object") return false;
  const o = val as Record<string, unknown>;
  return (
    (o.light === "green" || o.light === "yellow" || o.light === "red") &&
    typeof o.worldDir === "string" &&
    typeof o.worldName === "string" &&
    typeof o.reasonCode === "string" &&
    typeof o.summary === "string" &&
    typeof o.detail === "string"
  );
}

function extractWorldAvailability(payload: Record<string, unknown>): WorldAvailabilityState | null {
  if (isWorldAvailabilityState(payload)) return payload;
  if (isWorldAvailabilityState(payload.availability)) return payload.availability;
  return null;
}

function computeFreshnessSemanticKey(freshness: WorldWindowFreshnessCheck | null): string | null {
  if (!freshness) return null;
  const chunks = freshness.changedChunks
    .map((c) => `${c.cx},${c.cz}:${c.prevTs}->${c.currTs}`)
    .join("|");
  return `${freshness.status}:${chunks}`;
}

function formatWriteBackPhaseLabel(phase: WorldWriteBackTxPhase): string {
  switch (phase) {
    case "prepared":
      return "已准备 (prepared)";
    case "staged":
      return "已暂存 (staged)";
    case "replacing":
      return "替换写入中 (replacing)";
    case "rolling_back":
      return "回滚还原中 (rolling_back)";
    case "committed":
      return "已写回 (committed)";
    case "aborted":
      return "已中止 (aborted)";
    case "rolled_back":
      return "已回滚 (rolled_back)";
    case "manual_intervention_required":
      return "需人工核对 (manual_intervention_required)";
  }
}

export function useWorkbench() {
  const [bootLoading, setBootLoading] = useState(true);
  const [daemonPort, setDaemonPort] = useState(19417);
  const [daemonVersion, setDaemonVersion] = useState("0.0.1");
  const [sseConnected, setSseConnected] = useState(false);
  const [vanillaAssets, setVanillaAssets] = useState<VanillaAssetsStatus | null>(null);
  const [activeClients, setActiveClients] = useState<readonly ActiveClientInfo[]>([]);
  const [globalPacks, setGlobalPacks] = useState<readonly GlobalResourcePackEntry[]>([]);
  const [globalSettings, setGlobalSettings] = useState<GlobalSettingsResponse>({
    allowAiBlueprintTextRead: false,
  });
  const [aiBusyByProject, setAiBusyByProject] = useState<Readonly<Record<string, AiBusyInfo>>>({});
  const [projects, setProjects] = useState<readonly ProjectListItem[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<ProjectId | null>(() => readHashProjectId());
  const [detail, setDetail] = useState<ProjectDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [sceneRevisionTick, setSceneRevisionTick] = useState(0);
  const [baseSceneRevisionTick, setBaseSceneRevisionTick] = useState(0);

  // D3-A1 Whole-World 2D Overview state
  const [worldViewMode, setWorldViewMode] = useState<WorldViewMode>("map2d");
  const [worldMapDimension, setWorldMapDimension] = useState<DimensionId>("minecraft:overworld");
  const [worldMapOverview, setWorldMapOverview] = useState<WorldMapOverviewResponse | null>(null);
  const [worldMapOverviewLoading, setWorldMapOverviewLoading] = useState(false);
  const [worldMapTileRevisionTick, setWorldMapTileRevisionTick] = useState(0);
  const [world3dRadiusChunks, setWorld3dRadiusChunksState] = useState<number>(() =>
    loadStoredWorld3dRadiusChunks(),
  );
  const world3dRadiusChunksRef = useRef<number>(world3dRadiusChunks);
  world3dRadiusChunksRef.current = world3dRadiusChunks;

  const setWorld3dRadiusChunks = useCallback((next: number) => {
    const clamped = clampWorld3dRadiusChunks(next);
    world3dRadiusChunksRef.current = clamped;
    setWorld3dRadiusChunksState(clamped);
    try {
      localStorage.setItem(WORLD_3D_RADIUS_STORAGE_KEY, String(clamped));
    } catch {
      // ignore storage errors
    }
  }, []);

  // Viewport controls
  const [toolMode, setToolModeRaw] = useState<ViewportToolMode>("browse");
  const [selectionSubMode, setSelectionSubMode] = useState<SelectionSubMode>("two_point");
  const [smartSelectKind, setSmartSelectKind] = useState<"same_block" | "room">("same_block");
  const [draftPurpose, setDraftPurpose] = useState<"rule" | "annotation">("rule");
  const [cameraMode, setCameraMode] = useState<ViewportCameraMode>("orbit");
  const [flyPointerLocked, setFlyPointerLocked] = useState(false);
  const [flySpeed, setFlySpeed] = useState(16);
  const [flySprinting, setFlySprinting] = useState(false);
  const [renderMode, setRenderMode] = useState<"textured" | "manmade" | "clay">("textured");
  const [hideFluids, setHideFluids] = useState(false);
  const [showBaseOnly, setShowBaseOnly] = useState(false);
  const [curtainEnabled, setCurtainEnabled] = useState(false);
  const [curtainRatio, setCurtainRatio] = useState(0.5);
  const [diffEnabled, setDiffEnabled] = useState(false);
  const [nightMixTarget, setNightMixTarget] = useState(0);
  const [nightTemp, setNightTemp] = useState(0); // -1 (cold) .. 0 (normal) .. +1 (warm)
  const [showLocks, setShowLocks] = useState(false);
  const [showDarkSpots, setShowDarkSpots] = useState(false);
  const [showEntities, setShowEntities] = useState(true);
  const [showZoneRules, setShowZoneRules] = useState(true);
  const [showAnnotations, setShowAnnotations] = useState(true);
  const [previewIter, setPreviewIter] = useState<number | null>(null);
  const [clipMin, setClipMin] = useState<Vec3>({ x: 0, y: 0, z: 0 });
  const [clipMax, setClipMax] = useState<Vec3>({ x: 64, y: 64, z: 64 });
  const [clipBoundsLimit, setClipBoundsLimit] = useState<Bounds3>({
    min: { x: 0, y: 0, z: 0 },
    max: { x: 64, y: 64, z: 64 },
  });

  // Selection, rules, annotations, X-Ray Focus (Decision 3A) & Group highlight interaction
  const [boxCornerA, setBoxCornerA] = useState<Vec3 | null>(null);
  const [boxDraft, setBoxDraft] = useState<Bounds3 | null>(null);
  const [surfaceBaseBounds, setSurfaceBaseBounds] = useState<Bounds3 | null>(null);
  const [surfaceDepthDirs, setSurfaceDepthDirs] = useState<readonly BoxFace[]>([]);
  const [surfaceDepthPad, setSurfaceDepthPad] = useState<0 | 2 | 4 | null>(null);
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [editingAnnotationId, setEditingAnnotationId] = useState<string | null>(null);
  const [lockedBoxFace, setLockedBoxFace] = useState<BoxFace | null>(null);
  const [hoveredBoxFace, setHoveredBoxFace] = useState<BoxFace | null>(null);
  const [pickedInfo, setPickedInfo] = useState<PickVoxelInfo | null>(null);
  const [hoveredRuleId, setHoveredRuleId] = useState<string | null>(null);
  const [selectedRuleId, setSelectedRuleId] = useState<string | null>(null);
  const [hoveredAnnotationId, setHoveredAnnotationId] = useState<string | null>(null);
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
  const [focusBounds, setFocusBounds] = useState<Bounds3 | null>(null);
  const [focusLabel, setFocusLabel] = useState<string | null>(null);
  const [highlightedGroupId, setHighlightedGroupId] = useState<string | null>(null);
  const [highlightedGroupBounds, setHighlightedGroupBounds] = useState<Bounds3 | null>(null);

  // Panels & Modals
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<InspectorTabId>("review");
  const [dockOpen, setDockOpen] = useState(false);
  const [cutawayOpen, setCutawayOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [eulaModalOpen, setEulaModalOpen] = useState(false);
  const [assetDownloadProgress, setAssetDownloadProgress] = useState<AssetDownloadProgress | null>(null);
  const [setupModalOpen, setSetupModalOpen] = useState(false);
  const [themeModalOpen, setThemeModalOpen] = useState(false);
  const [newProjectModalOpen, setNewProjectModalOpen] = useState(false);
  const [newProjectModalTab, setNewProjectModalTab] = useState<"blueprint" | "world">("blueprint");
  const [blockingError, setBlockingError] = useState<BlockingErrorState | null>(null);
  const [lastExport, setLastExport] = useState<ExportDeliveryResponse | null>(null);
  const [pendingLossyExport, setPendingLossyExport] = useState<PendingLossyExportState | null>(null);
  const [worldWriteBackStatus, setWorldWriteBackStatus] = useState<WorldWriteBackStatusResponse | null>(null);
  const [worldFreshness, setWorldFreshness] = useState<WorldWindowFreshnessCheck | null>(null);
  const [worldAvailabilityRaw, setWorldAvailabilityRaw] = useState<WorldAvailabilityState | null>(null);
  const [availabilityChecking, setAvailabilityChecking] = useState(false);
  const [writeBackBusy, setWriteBackBusy] = useState(false);
  const [dismissedFreshnessKey, setDismissedFreshnessKey] = useState<string | null>(null);
  const [worldReconcilePreview, setWorldReconcilePreview] = useState<WorldLiveReconcileResponse | null>(null);
  const [worldWriteBackPreview, setWorldWriteBackPreview] = useState<WorldWriteBackPreview | null>(null);
  const [lastWorldWriteBackReceipt, setLastWorldWriteBackReceipt] = useState<WorldWriteBackReceipt | null>(null);
  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [toasts, setToasts] = useState<readonly ToastNotice[]>([]);

  const eulaPromptedOnceRef = useRef(false);
  const lastFreshnessCheckMsRef = useRef<number>(0);
  const freshnessInFlightPidRef = useRef<ProjectId | null>(null);
  const worldHasSourceRef = useRef<boolean>(false);
  worldHasSourceRef.current = Boolean(worldWriteBackStatus?.worldSource);
  const worldWriteBackStatusRef = useRef<WorldWriteBackStatusResponse | null>(worldWriteBackStatus);
  worldWriteBackStatusRef.current = worldWriteBackStatus;
  const worldAvailabilityRef = useRef<WorldAvailabilityState | null>(worldAvailabilityRaw);
  worldAvailabilityRef.current = worldAvailabilityRaw;
  const writeBackBusyRef = useRef<boolean>(writeBackBusy);
  writeBackBusyRef.current = writeBackBusy;
  const detailLoadingRef = useRef<boolean>(detailLoading);
  detailLoadingRef.current = detailLoading;
  const activeProjectIdRef = useRef<ProjectId | null>(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const detailRef = useRef<ProjectDetailResponse | null>(detail);
  detailRef.current = detail;
  const globalSettingsRef = useRef<GlobalSettingsResponse>(globalSettings);
  globalSettingsRef.current = globalSettings;
  const worldMapDimensionRef = useRef<DimensionId>(worldMapDimension);
  worldMapDimensionRef.current = worldMapDimension;
  const worldMapOverviewRef = useRef<WorldMapOverviewResponse | null>(worldMapOverview);
  worldMapOverviewRef.current = worldMapOverview;
  const worldViewModeByProjectRef = useRef<Map<ProjectId, WorldViewMode>>(new Map());
  const worldMapDimByProjectRef = useRef<Map<ProjectId, DimensionId>>(new Map());
  const worldMapCameraByKeyRef = useRef<Map<string, WorldMapCameraState>>(new Map());
  const worldMapModeByKeyRef = useRef<Map<string, { readonly mode: WorldMapRenderMode; readonly cutY: number }>>(new Map());
  const last3dWorldFocusByKeyRef = useRef<Map<string, { readonly x: number; readonly z: number }>>(new Map());
  const isMap2DActiveRef = useRef<boolean>(false);
  const cameraModeRef = useRef<ViewportCameraMode>(cameraMode);
  cameraModeRef.current = cameraMode;
  const flyPointerLockedRef = useRef<boolean>(flyPointerLocked);
  flyPointerLockedRef.current = flyPointerLocked;
  const lastPointerLockExitMsRef = useRef<number>(0);
  const focusBoundsRef = useRef<Bounds3 | null>(focusBounds);
  focusBoundsRef.current = focusBounds;
  const boxDraftRef = useRef<Bounds3 | null>(boxDraft);
  boxDraftRef.current = boxDraft;
  const boxCornerARef = useRef<Vec3 | null>(boxCornerA);
  boxCornerARef.current = boxCornerA;
  const toolModeRef = useRef<ViewportToolMode>(toolMode);
  toolModeRef.current = toolMode;
  const editingRuleIdRef = useRef<string | null>(editingRuleId);
  editingRuleIdRef.current = editingRuleId;
  const editingAnnotationIdRef = useRef<string | null>(editingAnnotationId);
  editingAnnotationIdRef.current = editingAnnotationId;
  const surfaceBaseBoundsRef = useRef<Bounds3 | null>(surfaceBaseBounds);
  surfaceBaseBoundsRef.current = surfaceBaseBounds;
  const surfaceDepthDirsRef = useRef<readonly BoxFace[]>(surfaceDepthDirs);
  surfaceDepthDirsRef.current = surfaceDepthDirs;

  const openNewProjectModal = useCallback((tab: "blueprint" | "world" = "blueprint") => {
    setNewProjectModalTab(tab);
    setNewProjectModalOpen(true);
  }, []);

  const showBlockingError = useCallback((fallbackTitle: string, errOrRaw: unknown) => {
    const rawMsg = errOrRaw instanceof Error ? errOrRaw.message : String(errOrRaw ?? "");
    setBlockingError(parseUserFacingError(rawMsg, fallbackTitle));
  }, []);

  const clearBlockingError = useCallback(() => {
    setBlockingError(null);
  }, []);

  const setToolMode = useCallback(
    (next: ViewportToolMode | ((prev: ViewportToolMode) => ViewportToolMode)) => {
      setToolModeRaw((prev) => {
        const resolved = typeof next === "function" ? next(prev) : next;
        if (resolved !== prev) {
          setBoxCornerA(null);
          if (resolved === "annotate") {
            setSelectionSubMode("screen_box");
            if (editingRuleIdRef.current === null && editingAnnotationIdRef.current === null) {
              setDraftPurpose("annotation");
            }
          } else if (resolved === "box") {
            if (editingRuleIdRef.current === null && editingAnnotationIdRef.current === null) {
              setDraftPurpose("rule");
            }
          }
        }
        return resolved;
      });
    },
    [],
  );

  const clearSelectionDraft = useCallback((exitToBrowse = false) => {
    setBoxDraft(null);
    setBoxCornerA(null);
    setSurfaceBaseBounds(null);
    setSurfaceDepthDirs([]);
    setSurfaceDepthPad(null);
    setEditingRuleId(null);
    setEditingAnnotationId(null);
    setLockedBoxFace(null);
    if (exitToBrowse) setToolModeRaw("browse");
  }, []);

  const applySurfaceSelection = useCallback(
    (bounds: Bounds3, depthDirs: readonly BoxFace[], purpose: "rule" | "annotation") => {
      setDraftPurpose(purpose);
      setEditingRuleId(null);
      setEditingAnnotationId(null);
      setBoxCornerA(null);
      setLockedBoxFace(null);
      setSurfaceBaseBounds(bounds);
      setSurfaceDepthDirs(depthDirs);
      setSurfaceDepthPad(0);
      setBoxDraft(bounds);
      setInspectorOpen(true);
      setInspectorTab("rules");
    },
    [],
  );

  const applySurfaceDepth = useCallback((pad: 0 | 2 | 4) => {
    const base = surfaceBaseBoundsRef.current;
    if (!base) return;
    const dirs = surfaceDepthDirsRef.current;
    setSurfaceDepthPad(pad);
    setBoxDraft(applyDepthPadToBounds(base, dirs, pad));
  }, []);

  const setBoxDraftDirect = useCallback((bounds: Bounds3) => {
    setSurfaceDepthPad(null);
    setBoxDraft(bounds);
  }, []);
  const toastSeqRef = useRef(1);
  const toastTimersRef = useRef<Map<number, number>>(new Map());
  const flyToastIdRef = useRef<number | null>(null);
  const detailReqSeqRef = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  const worldStatusReqSeqRef = useRef(0);
  const worldStatusAbortRef = useRef<AbortController | null>(null);
  const worldAvailReqSeqRef = useRef(0);
  const worldAvailAbortRef = useRef<AbortController | null>(null);
  const worldFreshnessReqSeqRef = useRef(0);
  const worldFreshnessAbortRef = useRef<AbortController | null>(null);
  const worldPreviewReqSeqRef = useRef(0);
  const worldPreviewAbortRef = useRef<AbortController | null>(null);
  const worldOverviewReqSeqRef = useRef(0);
  const worldOverviewAbortRef = useRef<AbortController | null>(null);
  const reconcileReqSeqRef = useRef(0);
  const sseConnectedEverRef = useRef(false);
  const sseDisconnectedRef = useRef(false);
  const bootSucceededRef = useRef(false);
  const bootInFlightRef = useRef(false);
  const reconnectSeqRef = useRef(0);

  const abortProjectScopedRequests = useCallback(() => {
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    detailReqSeqRef.current += 1;

    worldStatusAbortRef.current?.abort();
    worldStatusAbortRef.current = null;
    worldStatusReqSeqRef.current += 1;

    worldAvailAbortRef.current?.abort();
    worldAvailAbortRef.current = null;
    worldAvailReqSeqRef.current += 1;

    worldFreshnessAbortRef.current?.abort();
    worldFreshnessAbortRef.current = null;
    worldFreshnessReqSeqRef.current += 1;
    freshnessInFlightPidRef.current = null;

    worldPreviewAbortRef.current?.abort();
    worldPreviewAbortRef.current = null;
    worldPreviewReqSeqRef.current += 1;

    worldOverviewAbortRef.current?.abort();
    worldOverviewAbortRef.current = null;
    worldOverviewReqSeqRef.current += 1;

    reconcileReqSeqRef.current += 1;
  }, []);

  const clearProjectTransientState = useCallback(() => {
    abortProjectScopedRequests();
    worldHasSourceRef.current = false;
    worldWriteBackStatusRef.current = null;
    worldAvailabilityRef.current = null;
    worldMapOverviewRef.current = null;
    lastFreshnessCheckMsRef.current = 0;
    setWorldWriteBackStatus(null);
    setWorldFreshness(null);
    setWorldAvailabilityRaw(null);
    setWorldReconcilePreview(null);
    setWorldWriteBackPreview(null);
    setLastWorldWriteBackReceipt(null);
    setWorldMapOverview(null);
    setWorldMapOverviewLoading(false);
    setLastExport(null);
    setPendingLossyExport(null);
    setDismissedFreshnessKey(null);
    last3dWorldFocusByKeyRef.current.clear();
  }, [abortProjectScopedRequests]);

  const setLocalWriteBackRed = useCallback(
    (opLabel: string, detailText: string, txId?: string) => {
      const ws = worldWriteBackStatusRef.current?.worldSource;
      const prevAvail = worldAvailabilityRef.current;
      const worldDir = prevAvail?.worldDir ?? ws?.worldDir ?? "";
      const next: WorldAvailabilityState = {
        light: "red",
        worldDir,
        worldName: prevAvail?.worldName ?? getWorldFolderName(worldDir),
        ...(prevAvail?.dimensionId ?? ws?.dimensionId ? { dimensionId: prevAvail?.dimensionId ?? ws?.dimensionId } : {}),
        reasonCode: "WRITEBACK_IN_PROGRESS",
        summary: `暂勿进存档 · 正在${opLabel}`,
        detail: detailText,
        nextAction: "请等待当前操作完成并确认状态后再进入 Minecraft。",
        ...(txId ? { pendingTxIds: [txId] } : {}),
        checkedAtIso: new Date().toISOString(),
      };
      worldAvailabilityRef.current = next;
      setWorldAvailabilityRaw(next);
    },
    [],
  );

  const dismissToast = useCallback((id: number) => {
    const tid = toastTimersRef.current.get(id);
    if (tid !== undefined) {
      window.clearTimeout(tid);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.map((item) => (item.id === id ? { ...item, leaving: true } : item)));
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 110);
  }, []);

  const scheduleToastDismiss = useCallback(
    (id: number, delayMs: number) => {
      const prev = toastTimersRef.current.get(id);
      if (prev !== undefined) window.clearTimeout(prev);
      const tid = window.setTimeout(() => {
        toastTimersRef.current.delete(id);
        setToasts((list) => list.map((item) => (item.id === id ? { ...item, leaving: true } : item)));
        window.setTimeout(() => {
          setToasts((list) => list.filter((item) => item.id !== id));
        }, 110);
      }, delayMs);
      toastTimersRef.current.set(id, tid);
    },
    [],
  );

  const handleFlyPointerLockChange = useCallback((locked: boolean) => {
    if (!locked && flyPointerLockedRef.current) {
      lastPointerLockExitMsRef.current = performance.now();
    }
    setFlyPointerLocked(locked);
  }, []);

  const enterXrayFocus = useCallback((bounds: Bounds3, label: string) => {
    setFocusBounds(bounds);
    setFocusLabel(label);
  }, []);

  const clearXrayFocus = useCallback(() => {
    setFocusBounds(null);
    setFocusLabel(null);
  }, []);

  const pauseToast = useCallback((id: number) => {
    const tid = toastTimersRef.current.get(id);
    if (tid !== undefined) {
      window.clearTimeout(tid);
      toastTimersRef.current.delete(id);
    }
  }, []);

  const resumeToast = useCallback(
    (id: number, intent: ToastNotice["intent"]) => {
      scheduleToastDismiss(id, intent === "error" || intent === "warning" ? 5000 : 2800);
    },
    [scheduleToastDismiss],
  );

  const pushToast = useCallback(
    (
      intent: ToastNotice["intent"],
      title: string,
      body?: string,
      action?: { readonly label: string; readonly onClick: () => void },
      customDurationMs?: number,
    ): number => {
      const id = toastSeqRef.current++;
      setToasts((prev) => [
        ...prev.slice(-3),
        {
          id,
          intent,
          title,
          body,
          ...(action ? { actionLabel: action.label, onAction: action.onClick } : {}),
        },
      ]);
      const ms = customDurationMs ?? (action ? 7000 : intent === "error" || intent === "warning" ? 8000 : 4200);
      scheduleToastDismiss(id, ms);
      return id;
    },
    [scheduleToastDismiss],
  );

  const changeCameraMode = useCallback(
    (next: ViewportCameraMode | ((prev: ViewportCameraMode) => ViewportCameraMode)) => {
      setCameraMode((prev) => {
        const resolved = typeof next === "function" ? next(prev) : next;
        if (resolved === "fly" && prev !== "fly") {
          if (flyToastIdRef.current !== null) dismissToast(flyToastIdRef.current);
          flyToastIdRef.current = pushToast(
            "info",
            "已进入自由漫游模式",
            "点画面锁视角 · WASD 移动（双击 W 加速）· 空格/Shift 升降 · 滚轮调速 · 按 F 切回轨道",
            undefined,
            3500,
          );
        } else if (resolved === "orbit" && prev === "fly") {
          setFlySprinting(false);
          if (flyToastIdRef.current !== null) {
            dismissToast(flyToastIdRef.current);
            flyToastIdRef.current = null;
          }
        }
        return resolved;
      });
    },
    [dismissToast, pushToast],
  );

  const refreshProjectsList = useCallback(async (): Promise<readonly ProjectListItem[]> => {
    const list = await renoblockApi.listProjects();
    setProjects(list);
    return list;
  }, []);

  const fetchWorldAvailability = useCallback(
    async (pid: ProjectId): Promise<WorldAvailabilityState | null> => {
      worldAvailAbortRef.current?.abort();
      const controller = new AbortController();
      worldAvailAbortRef.current = controller;
      const reqId = ++worldAvailReqSeqRef.current;
      try {
        const avail = await renoblockApi.getWorldAvailability(pid, controller.signal);
        if (
          controller.signal.aborted ||
          reqId !== worldAvailReqSeqRef.current ||
          activeProjectIdRef.current !== pid
        ) {
          return null;
        }
        if (!writeBackBusyRef.current) {
          worldAvailabilityRef.current = avail;
          setWorldAvailabilityRaw(avail);
        }
        return avail;
      } catch (err) {
        if (isAbortError(err)) return null;
        return null;
      } finally {
        if (worldAvailAbortRef.current === controller) {
          worldAvailAbortRef.current = null;
        }
      }
    },
    [],
  );

  const fetchWorldWriteBackStatus = useCallback(
    async (
      pid: ProjectId,
      opts?: { readonly throwOnError?: boolean; readonly skipAvailabilityFallback?: boolean },
    ): Promise<WorldWriteBackStatusResponse | null> => {
      worldStatusAbortRef.current?.abort();
      const controller = new AbortController();
      worldStatusAbortRef.current = controller;
      const reqId = ++worldStatusReqSeqRef.current;
      try {
        const wbStatus = await renoblockApi.getWorldWriteBackStatus(pid, controller.signal);
        if (
          controller.signal.aborted ||
          reqId !== worldStatusReqSeqRef.current ||
          activeProjectIdRef.current !== pid ||
          wbStatus.projectId !== pid
        ) {
          return null;
        }
        // Supersede any older in-flight focus freshness request for this project
        worldFreshnessAbortRef.current?.abort();
        worldFreshnessAbortRef.current = null;
        worldFreshnessReqSeqRef.current += 1;
        freshnessInFlightPidRef.current = null;

        worldWriteBackStatusRef.current = wbStatus;
        worldHasSourceRef.current = Boolean(wbStatus.worldSource);
        setWorldWriteBackStatus(wbStatus);
        setWorldFreshness(wbStatus.freshness);
        if (wbStatus.freshness && wbStatus.freshness.status !== "unknown") {
          lastFreshnessCheckMsRef.current = Date.now();
        }
        if (!writeBackBusyRef.current) {
          if (wbStatus.availability !== undefined) {
            worldAvailabilityRef.current = wbStatus.availability;
            setWorldAvailabilityRaw(wbStatus.availability);
          } else if (wbStatus.worldSource && !opts?.skipAvailabilityFallback) {
            void fetchWorldAvailability(pid);
          } else if (!wbStatus.worldSource) {
            worldAvailabilityRef.current = null;
            setWorldAvailabilityRaw(null);
          }
        }
        return wbStatus;
      } catch (err) {
        if (isAbortError(err)) return null;
        if (opts?.throwOnError) throw err;
        return null;
      } finally {
        if (worldStatusAbortRef.current === controller) {
          worldStatusAbortRef.current = null;
        }
      }
    },
    [fetchWorldAvailability],
  );

  const fetchWorldMapOverview = useCallback(
    async (pid: ProjectId, dimensionId?: DimensionId): Promise<WorldMapOverviewResponse | null> => {
      worldOverviewAbortRef.current?.abort();
      const controller = new AbortController();
      worldOverviewAbortRef.current = controller;
      const reqId = ++worldOverviewReqSeqRef.current;
      setWorldMapOverviewLoading(true);
      try {
        const res = await renoblockApi.getWorldMapOverview(pid, dimensionId, controller.signal);
        if (
          controller.signal.aborted ||
          reqId !== worldOverviewReqSeqRef.current ||
          activeProjectIdRef.current !== pid
        ) {
          return null;
        }
        worldMapOverviewRef.current = res;
        setWorldMapOverview(res);
        worldMapDimensionRef.current = res.overview.dimensionId;
        setWorldMapDimension(res.overview.dimensionId);
        worldMapDimByProjectRef.current.set(pid, res.overview.dimensionId);
        if (typeof res.effectiveMapRenderThreads === "number" || typeof res.cpuThreads === "number") {
          setGlobalSettings((prev) => ({
            ...prev,
            ...(typeof res.effectiveMapRenderThreads === "number"
              ? { effectiveMapRenderThreads: res.effectiveMapRenderThreads }
              : {}),
            ...(typeof res.cpuThreads === "number" ? { cpuThreads: res.cpuThreads } : {}),
          }));
        }
        return res;
      } catch (err) {
        if (isAbortError(err)) return null;
        if (reqId === worldOverviewReqSeqRef.current && activeProjectIdRef.current === pid) {
          showBlockingError("加载 2D 存档总览失败", err);
        }
        return null;
      } finally {
        if (worldOverviewAbortRef.current === controller) {
          worldOverviewAbortRef.current = null;
        }
        if (reqId === worldOverviewReqSeqRef.current) {
          setWorldMapOverviewLoading(false);
        }
      }
    },
    [showBlockingError],
  );

  const loadProjectDetail = useCallback(
    async (pid: ProjectId, resetClip = false, skipWorldStatus = false) => {
      detailAbortRef.current?.abort();
      const controller = new AbortController();
      detailAbortRef.current = controller;
      const reqId = ++detailReqSeqRef.current;
      detailLoadingRef.current = true;
      setDetailLoading(true);
      try {
        const res = await renoblockApi.getProjectDetail(pid, controller.signal);
        if (
          controller.signal.aborted ||
          reqId !== detailReqSeqRef.current ||
          activeProjectIdRef.current !== pid ||
          res.project.record.projectId !== pid
        ) {
          return;
        }
        detailRef.current = res;
        setDetail(res);
        if (res.globalPacks) setGlobalPacks(res.globalPacks);
        if (res.globalSettings) setGlobalSettings(res.globalSettings);
        if (res.aiBusy) {
          setAiBusyByProject((prev) => ({ ...prev, [pid]: res.aiBusy! }));
        }
        const minX = Math.min(0, -res.detail.baseOffset.x);
        const minY = Math.min(0, -res.detail.baseOffset.y);
        const minZ = Math.min(0, -res.detail.baseOffset.z);
        const maxX = Math.max(res.detail.baseSize.x - 1, res.detail.currentSize.x - 1 - res.detail.baseOffset.x);
        const maxY = Math.max(res.detail.baseSize.y - 1, res.detail.currentSize.y - 1 - res.detail.baseOffset.y);
        const maxZ = Math.max(res.detail.baseSize.z - 1, res.detail.currentSize.z - 1 - res.detail.baseOffset.z);
        const fullLim: Bounds3 = {
          min: { x: minX, y: minY, z: minZ },
          max: { x: maxX, y: maxY, z: maxZ },
        };
        setClipBoundsLimit(fullLim);
        if (resetClip) {
          setClipMin(fullLim.min);
          setClipMax(fullLim.max);
          setPreviewIter(null);
          setBoxCornerA(null);
          setBoxDraft(null);
          setSurfaceBaseBounds(null);
          setSurfaceDepthDirs([]);
          setSurfaceDepthPad(null);
          setEditingRuleId(null);
          setEditingAnnotationId(null);
          setLockedBoxFace(null);
          setHoveredBoxFace(null);
          setHoveredAnnotationId(null);
          setSelectedAnnotationId(null);
          setPickedInfo(null);
          setFocusBounds(null);
          setFocusLabel(null);
          setHighlightedGroupId(null);
          setHighlightedGroupBounds(null);
          setLastExport(null);
          setPendingLossyExport(null);
          setShowBaseOnly(!res.detail.hasActiveIteration);
          setCurtainEnabled(false);
          setDiffEnabled(false);
          if (res.project.iterations.length > 0) setDockOpen(true);
        }
        // Lazy Mojang EULA prompt: ONLY when an actual blueprint is loaded and vanilla assets are missing!
        if (res.vanillaAssetsMissing && !eulaPromptedOnceRef.current) {
          eulaPromptedOnceRef.current = true;
          setEulaModalOpen(true);
        }
        // Passive read-only world write-back status, availability & freshness check (triple-guarded, zero background polling!)
        if (!skipWorldStatus) {
          void fetchWorldWriteBackStatus(pid);
        }
        const isWholeWorldProj =
          Boolean(res.detail.isWholeWorld) || res.project.record.source.mode === "whole_world_ref";
        if (isWholeWorldProj) {
          const defaultDim: DimensionId =
            worldMapDimByProjectRef.current.get(pid) ??
            (res.project.record.source.mode === "whole_world_ref"
              ? res.project.record.source.defaultDimensionId
              : "minecraft:overworld");
          worldMapDimensionRef.current = defaultDim;
          setWorldMapDimension(defaultDim);
          if (resetClip) {
            const remembered = worldViewModeByProjectRef.current.get(pid);
            const nextMode: WorldViewMode =
              remembered === "view3d" && res.detail.hasActiveWindow ? "view3d" : "map2d";
            worldViewModeByProjectRef.current.set(pid, nextMode);
            setWorldViewMode(nextMode);
          }
          void fetchWorldMapOverview(pid, defaultDim);
        } else {
          setWorldViewMode("view3d");
          worldMapOverviewRef.current = null;
          setWorldMapOverview(null);
        }
        if (resetClip) {
          setWorldWriteBackPreview(null);
          setWorldReconcilePreview(null);
          setLastWorldWriteBackReceipt(null);
          setDismissedFreshnessKey(null);
        }
      } catch (err) {
        if (isAbortError(err)) return;
        if (reqId === detailReqSeqRef.current && activeProjectIdRef.current === pid) {
          showBlockingError("加载工程失败", err);
        }
      } finally {
        if (detailAbortRef.current === controller) {
          detailAbortRef.current = null;
        }
        if (reqId === detailReqSeqRef.current) {
          detailLoadingRef.current = false;
          setDetailLoading(false);
        }
      }
    },
    [fetchWorldMapOverview, fetchWorldWriteBackStatus, showBlockingError],
  );

  // Initial bootstrap + SSE subscription (with full daemon-reconnect recovery & CSRF refresh!)
  useEffect(() => {
    let alive = true;
    const applyBootstrap = async (isReconnect: boolean) => {
      const seq = ++reconnectSeqRef.current;
      bootInFlightRef.current = true;
      try {
        const boot = await renoblockApi.bootstrap();
        if (!alive || seq !== reconnectSeqRef.current) return;
        bootSucceededRef.current = true;
        setDaemonPort(boot.port);
        setDaemonVersion(boot.version);
        setVanillaAssets(boot.vanillaAssets);
        setActiveClients(boot.activeClients);
        if (boot.globalPacks) setGlobalPacks(boot.globalPacks);
        if (boot.globalSettings) setGlobalSettings(boot.globalSettings);
        if (boot.aiBusyByProject) setAiBusyByProject(boot.aiBusyByProject);
        setProjects(boot.projects);

        const preferredId = isReconnect ? activeProjectIdRef.current : readHashProjectId();
        const chosen =
          (preferredId && boot.projects.some((p) => p.projectId === preferredId)
            ? preferredId
            : boot.projects[0]?.projectId) ?? null;

        const switchedProject = chosen !== activeProjectIdRef.current;
        activeProjectIdRef.current = chosen;
        setActiveProjectId(chosen);
        writeHashProjectId(chosen);
        if (switchedProject) {
          clearProjectTransientState();
        }
        if (chosen) {
          void renoblockApi.setActiveWebUiProject(chosen);
          await loadProjectDetail(chosen, !isReconnect || switchedProject, isReconnect);
          if (!alive || seq !== reconnectSeqRef.current || activeProjectIdRef.current !== chosen) return;
          if (isReconnect) {
            await Promise.all([
              fetchWorldWriteBackStatus(chosen, { skipAvailabilityFallback: true }),
              fetchWorldAvailability(chosen),
            ]);
            if (!alive || seq !== reconnectSeqRef.current || activeProjectIdRef.current !== chosen) return;
            setBaseSceneRevisionTick((n) => n + 1);
            setSceneRevisionTick((n) => n + 1);
            pushToast("info", "已重新连接本地 Renoblock 服务", "已刷新访问凭据、存档可用性状态与 3D 场景");
          }
        } else {
          detailRef.current = null;
          setDetail(null);
        }
      } finally {
        if (seq === reconnectSeqRef.current) {
          bootInFlightRef.current = false;
        }
      }
    };

    (async () => {
      try {
        await applyBootstrap(false);
      } catch (err) {
        if (alive) {
          showBlockingError("无法连接 Renoblock 守护进程", err);
        }
      } finally {
        if (alive) setBootLoading(false);
      }
    })();

    const unsub = renoblockApi.subscribeEvents(
      (ev) => {
        if (ev.type === "world.availability") {
          const avail = extractWorldAvailability(ev.payload);
          if (!avail) return;
          const curPid = activeProjectIdRef.current;
          const curWorldDir =
            worldWriteBackStatusRef.current?.worldSource?.worldDir ??
            worldAvailabilityRef.current?.worldDir ??
            null;
          const matchesProject = Boolean(ev.projectId && curPid && ev.projectId === curPid);
          const matchesWorld =
            Boolean(curWorldDir) &&
            normalizeWorldDirKey(curWorldDir) === normalizeWorldDirKey(avail.worldDir);
          if (!matchesProject && !matchesWorld) return;
          if (writeBackBusyRef.current && avail.light !== "red") return;
          worldAvailabilityRef.current = avail;
          setWorldAvailabilityRaw(avail);
          return;
        }
        if (ev.type === "ai.busy") {
          const busyPid = (ev.projectId ?? (ev.payload.projectId as string | undefined)) as ProjectId | undefined;
          if (busyPid) {
            const nextBusy: AiBusyInfo = {
              active: Boolean(ev.payload.active),
              projectId: busyPid,
              ...(typeof ev.payload.client === "string" ? { client: ev.payload.client } : {}),
              ...(typeof ev.payload.tool === "string" ? { tool: ev.payload.tool } : {}),
              ...(typeof ev.payload.startedAtIso === "string" ? { startedAtIso: ev.payload.startedAtIso } : {}),
              ...(typeof ev.payload.expiresAtIso === "string" ? { expiresAtIso: ev.payload.expiresAtIso } : {}),
            };
            setAiBusyByProject((prev) => ({ ...prev, [busyPid]: nextBusy }));
          }
          return;
        }
        if (ev.type === "client.seen") {
          const client = String(ev.payload.client ?? "unknown");
          setActiveClients((prev) => {
            const others = prev.filter((c) => c.client !== client);
            return [{ client, lastSeenIso: ev.timestampIso, projectId: ev.projectId }, ...others].slice(0, 6);
          });
          // Clear "待 AI 同步" badge immediately when external AI reads/syncs the active project!
          if (ev.payload.synced === true && ev.projectId && ev.projectId === activeProjectIdRef.current) {
            void loadProjectDetail(ev.projectId, false);
          }
          return;
        }
        if (ev.type === "world.scope") {
          const curPid = activeProjectIdRef.current;
          if (curPid && (!ev.projectId || ev.projectId === curPid)) {
            void fetchWorldMapOverview(curPid, worldMapDimensionRef.current);
            void loadProjectDetail(curPid, false);
          }
          return;
        }
        if (ev.type === "world.window") {
          const curPid = activeProjectIdRef.current;
          if (curPid && (!ev.projectId || ev.projectId === curPid)) {
            void loadProjectDetail(curPid, true);
            void fetchWorldMapOverview(curPid, worldMapDimensionRef.current);
            setBaseSceneRevisionTick((n) => n + 1);
            setSceneRevisionTick((n) => n + 1);
            setWorldMapTileRevisionTick((n) => n + 1);
          }
          return;
        }
        if (ev.type === "packs.updated") {
          const nextPacks = ev.payload.packs as readonly GlobalResourcePackEntry[] | undefined;
          if (Array.isArray(nextPacks)) setGlobalPacks(nextPacks);
          setBaseSceneRevisionTick((n) => n + 1);
          setSceneRevisionTick((n) => n + 1);
          setWorldMapTileRevisionTick((n) => n + 1);
          if (activeProjectIdRef.current) void loadProjectDetail(activeProjectIdRef.current, false);
          return;
        }
        if (ev.type === "assets.status") {
          const isCached = Boolean(ev.payload.cached);
          const phase = typeof ev.payload.phase === "string" ? ev.payload.phase : undefined;
          if (!isCached && phase) {
            setAssetDownloadProgress({
              versionId: typeof ev.payload.versionId === "string" ? ev.payload.versionId : "1.21.11",
              phase: phase as AssetDownloadProgress["phase"],
              ...(typeof ev.payload.source === "string" ? { source: ev.payload.source } : {}),
              ...(typeof ev.payload.percent === "number" ? { percent: ev.payload.percent } : {}),
              ...(typeof ev.payload.loadedBytes === "number" ? { loadedBytes: ev.payload.loadedBytes } : {}),
              ...(typeof ev.payload.totalBytes === "number" ? { totalBytes: ev.payload.totalBytes } : {}),
              message: typeof ev.payload.message === "string" ? ev.payload.message : "正在下载原版贴图…",
            });
            return;
          }
          setAssetDownloadProgress(null);
          setVanillaAssets((prev) => (prev ? { ...prev, cached: isCached } : prev));
          if (isCached) {
            setBaseSceneRevisionTick((n) => n + 1);
            setSceneRevisionTick((n) => n + 1);
            setWorldMapTileRevisionTick((n) => n + 1);
            if (activeProjectIdRef.current) void loadProjectDetail(activeProjectIdRef.current, false);
          }
          return;
        }
        void refreshProjectsList().then((list) => {
          const curId = activeProjectIdRef.current;
          if (ev.type === "project.deleted" && ev.projectId === curId) {
            const fallback = list[0]?.projectId ?? null;
            activeProjectIdRef.current = fallback;
            setActiveProjectId(fallback);
            clearProjectTransientState();
            writeHashProjectId(fallback);
            void renoblockApi.setActiveWebUiProject(fallback);
            if (fallback) void loadProjectDetail(fallback, true);
            else {
              detailRef.current = null;
              setDetail(null);
            }
            return;
          }
          if (curId && (!ev.projectId || ev.projectId === curId)) {
            void loadProjectDetail(curId, false);
            if (ev.type === "project.updated") {
              const changed = (ev.payload.changedFields as readonly string[] | undefined) ?? [];
              if (changed.includes("zoneRules") || changed.includes("customPackPaths") || changed.includes("buildProfile")) {
                setBaseSceneRevisionTick((n) => n + 1);
              }
              if (changed.includes("customPackPaths") || changed.includes("zoneRules")) {
                setSceneRevisionTick((n) => n + 1);
              }
            } else {
              setSceneRevisionTick((n) => n + 1);
            }
            if (ev.type === "iteration.applied") {
              setPreviewIter(null);
              setShowBaseOnly(false);
              setDockOpen(true);
              pushToast("success", "收到 AI 新一轮翻新成果", "已自动刷新 3D 场景与检查结果");
            } else if (ev.type === "plan.proposed") {
              setInspectorOpen(true);
              setInspectorTab("review");
              pushToast("info", "外部 AI 提交了改建方案", "可在右侧「审阅与体检」查看并审批");
            }
          }
        });
      },
      (ok) => {
        setSseConnected(ok);
        if (!ok) {
          sseDisconnectedRef.current = true;
          // Mark worldAvailability temporarily yellow while disconnected — NEVER downgrade an active RED state!
          setWorldAvailabilityRaw((prev) => {
            const ws = worldWriteBackStatusRef.current?.worldSource;
            if (!prev && !ws) return prev;
            if (
              prev?.light === "red" ||
              writeBackBusyRef.current ||
              worldWriteBackStatusRef.current?.hasPendingRecovery
            ) {
              const nextRed: WorldAvailabilityState = prev ?? {
                light: "red",
                worldDir: ws?.worldDir ?? "",
                worldName: getWorldFolderName(ws?.worldDir),
                ...(ws?.dimensionId ? { dimensionId: ws.dimensionId } : {}),
                reasonCode: writeBackBusyRef.current ? "WRITEBACK_IN_PROGRESS" : "PENDING_RECOVERY",
                summary: "暂勿进存档 · 断连期间存在未确认直写",
                detail: "与本地 Renoblock 服务断开时正处于直写或待恢复状态，请在重连后先核对或恢复事务再进入 Minecraft。",
                nextAction: "等待服务重连后在「导出」页核对或恢复中断事务。",
                checkedAtIso: new Date().toISOString(),
              };
              worldAvailabilityRef.current = nextRed;
              return nextRed;
            }
            const nextYellow: WorldAvailabilityState = {
              light: "yellow",
              worldDir: prev?.worldDir ?? ws?.worldDir ?? "",
              worldName: prev?.worldName ?? getWorldFolderName(ws?.worldDir),
              ...(prev?.dimensionId ?? ws?.dimensionId
                ? { dimensionId: prev?.dimensionId ?? ws?.dimensionId }
                : {}),
              reasonCode: "DAEMON_DISCONNECTED",
              summary: "待确认 · 本地服务连接已断开",
              detail: "与本地 Renoblock 服务的实时通道暂时断开，当前无法确认存档占用与事务状态；重连后会自动重新核对。",
              nextAction: "等待服务重连，或稍后点击「重新核对」刷新存档状态。",
              checkedAtIso: new Date().toISOString(),
            };
            worldAvailabilityRef.current = nextYellow;
            return nextYellow;
          });
          return;
        }
        const hadDisconnect = sseDisconnectedRef.current;
        sseConnectedEverRef.current = true;
        if (hadDisconnect) {
          sseDisconnectedRef.current = false;
          void applyBootstrap(true).catch(() => {
            // Will retry on next SSE reconnect cycle
          });
        } else if (!bootSucceededRef.current && !bootInFlightRef.current) {
          void applyBootstrap(false).catch(() => {
            // Will retry on next SSE reconnect cycle
          });
        }
      },
    );

    const onHash = () => {
      const hid = readHashProjectId();
      if (hid && hid !== activeProjectIdRef.current) {
        activeProjectIdRef.current = hid;
        setActiveProjectId(hid);
        clearProjectTransientState();
        void loadProjectDetail(hid, true);
      }
    };
    window.addEventListener("hashchange", onHash);
    return () => {
      alive = false;
      abortProjectScopedRequests();
      unsub();
      window.removeEventListener("hashchange", onHash);
    };
  }, [
    abortProjectScopedRequests,
    clearProjectTransientState,
    fetchWorldAvailability,
    fetchWorldMapOverview,
    fetchWorldWriteBackStatus,
    loadProjectDetail,
    pushToast,
    refreshProjectsList,
  ]);

  // Passive focus-time chunk-timestamp freshness check (ONLY active world-backed project, >=15s debounce on success only, triple-guarded!)
  useEffect(() => {
    const onFocus = () => {
      const pid = activeProjectIdRef.current;
      if (!pid || !worldHasSourceRef.current) return;
      if (document.visibilityState && document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastFreshnessCheckMsRef.current < 15_000) return;
      if (freshnessInFlightPidRef.current === pid) return;

      worldFreshnessAbortRef.current?.abort();
      const controller = new AbortController();
      worldFreshnessAbortRef.current = controller;
      const reqId = ++worldFreshnessReqSeqRef.current;
      freshnessInFlightPidRef.current = pid;

      void renoblockApi
        .getWorldFreshness(pid, controller.signal)
        .then((fresh) => {
          if (
            controller.signal.aborted ||
            reqId !== worldFreshnessReqSeqRef.current ||
            activeProjectIdRef.current !== pid
          ) {
            return;
          }
          setWorldFreshness(fresh);
          if (fresh.status !== "unknown") {
            lastFreshnessCheckMsRef.current = Date.now();
          }
        })
        .catch(() => {
          // Do NOT consume the 15s debounce when freshness check fails!
        })
        .finally(() => {
          if (worldFreshnessAbortRef.current === controller) {
            worldFreshnessAbortRef.current = null;
          }
          if (freshnessInFlightPidRef.current === pid) {
            freshnessInFlightPidRef.current = null;
          }
        });
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  // Automatically invalidate stale D1 write-back preview & lossy export prompt whenever activeProjectId, revision, or freshness state changes!
  const activeRevision = detail?.project.record.revision ?? null;
  const freshnessSemanticKey = computeFreshnessSemanticKey(worldFreshness);
  useEffect(() => {
    setWorldWriteBackPreview(null);
  }, [activeProjectId, activeRevision, freshnessSemanticKey]);

  useEffect(() => {
    setPendingLossyExport(null);
  }, [activeProjectId, activeRevision]);

  // Global keyboard shortcuts (P0 F18 fix: NEVER hijacks focused interactive controls or open dialogs!)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      // Never intercept keys while any modal dialog is open
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;

      const target = e.target as HTMLElement | null;
      const isTextOrMenuInput = Boolean(
        target?.isContentEditable ||
          target?.closest('input, textarea, select, [role="combobox"], [role="menuitem"], [role="option"], [role="listbox"]'),
      );
      if (isTextOrMenuInput) return;

      // `Escape` must ALWAYS exit X-Ray Focus / box draft / Free-Fly even when a sidebar button still holds focus!
      if (e.key === "Escape") {
        if (performance.now() - lastPointerLockExitMsRef.current < 260) return;
        if (cameraModeRef.current === "fly" && !flyPointerLockedRef.current) {
          changeCameraMode("orbit");
          return;
        }
        if (focusBoundsRef.current) {
          setFocusBounds(null);
          setFocusLabel(null);
          return;
        }
        if (boxDraftRef.current || boxCornerARef.current) {
          clearSelectionDraft(true);
          return;
        }
        if (toolModeRef.current !== "browse") {
          setToolMode("browse");
          return;
        }
        setHighlightedGroupId(null);
        setHighlightedGroupBounds(null);
        setHelpOpen(false);
        return;
      }

      if (target) {
        const interactive = target.closest(
          'button, a, [role="button"], [role="switch"], [role="checkbox"], [role="radio"], [role="tab"], [role="slider"]',
        );
        if (interactive) return;
      }

      const key = e.key.toLowerCase();
      // When in 2D World Map overview, keep 2D shortcuts (Space-pan, 1/2/3) free for WorldMapCanvas,
      // while preserving shared Day/Night (`N`) and Help (`?`)!
      if (isMap2DActiveRef.current) {
        if (e.key === "?" || (e.shiftKey && key === "/")) {
          setHelpOpen((v) => !v);
        } else if (key === "n" && activeProjectIdRef.current) {
          setNightMixTarget((v) => (v > 0.5 ? 0 : 1));
        }
        return;
      }

      // In Free-Fly mode (or active Pointer Lock), reserve WASD/Space/Shift for 3D flight!
      if (cameraModeRef.current === "fly" || flyPointerLockedRef.current) {
        if (key === "f") {
          changeCameraMode("orbit");
          return;
        }
        if (key === "w" || key === "a" || key === "s" || key === "d" || e.code === "Space" || e.key === "Shift") {
          return;
        }
      }

      if (e.key === "1") {
        setToolMode("browse");
      } else if (e.key === "2") {
        setToolMode("box");
      } else if (e.key === "3") {
        setToolMode("eyedropper");
      } else if (e.key === "4") {
        setToolMode("annotate");
      } else if (key === "f" && activeProjectIdRef.current) {
        changeCameraMode((m) => (m === "fly" ? "orbit" : "fly"));
      } else if (e.key === "?" || (e.shiftKey && key === "/")) {
        setHelpOpen((v) => !v);
      } else if (
        e.code === "Space" &&
        activeProjectIdRef.current &&
        (detail?.detail.hasActiveIteration || (previewIter !== null && previewIter > 0))
      ) {
        e.preventDefault();
        setCurtainEnabled(false);
        setShowBaseOnly((prev) => !prev);
      } else if (activeProjectIdRef.current) {
        const hasIter = Boolean(detail?.detail.hasActiveIteration) || (previewIter !== null && previewIter > 0);
        if (key === "c" && hasIter) {
          setShowBaseOnly(false);
          setCurtainEnabled((v) => !v);
        } else if (key === "d" && hasIter) {
          setShowBaseOnly(false);
          setDiffEnabled((v) => !v);
        } else if (key === "l") {
          setShowLocks((v) => !v);
        } else if (key === "m") {
          setShowDarkSpots((v) => !v);
        } else if (key === "n") {
          setNightMixTarget((v) => (v > 0.5 ? 0 : 1));
        } else if (key === "x") {
          setCutawayOpen((v) => !v);
        } else if (key === "b") {
          setDockOpen((v) => !v);
        } else if (key === "i") {
          setInspectorOpen((v) => !v);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [changeCameraMode, clearSelectionDraft, detail?.detail.hasActiveIteration, previewIter, setToolMode]);

  const nudgeBoxDraftFace = useCallback((face: BoxFace, outwardDelta: number) => {
    setSurfaceDepthPad(null);
    setBoxDraft((prev) => {
      if (!prev) return prev;
      let { x: minX, y: minY, z: minZ } = prev.min;
      let { x: maxX, y: maxY, z: maxZ } = prev.max;
      if (face === "+x") maxX = Math.max(minX, maxX + outwardDelta);
      else if (face === "-x") minX = Math.min(maxX, minX - outwardDelta);
      else if (face === "+y") maxY = Math.max(minY, maxY + outwardDelta);
      else if (face === "-y") minY = Math.min(maxY, minY - outwardDelta);
      else if (face === "+z") maxZ = Math.max(minZ, maxZ + outwardDelta);
      else if (face === "-z") minZ = Math.min(maxZ, minZ - outwardDelta);
      return {
        min: { x: minX, y: minY, z: minZ },
        max: { x: maxX, y: maxY, z: maxZ },
      };
    });
  }, []);

  const ensureBoundsVisible = useCallback((bounds: Bounds3) => {
    setClipMin((prev) => ({
      x: Math.min(prev.x, bounds.min.x),
      y: Math.min(prev.y, bounds.min.y),
      z: Math.min(prev.z, bounds.min.z),
    }));
    setClipMax((prev) => ({
      x: Math.max(prev.x, bounds.max.x),
      y: Math.max(prev.y, bounds.max.y),
      z: Math.max(prev.z, bounds.max.z),
    }));
  }, []);

  const selectProject = useCallback(
    async (pid: ProjectId) => {
      activeProjectIdRef.current = pid;
      setActiveProjectId(pid);
      clearProjectTransientState();
      writeHashProjectId(pid);
      void renoblockApi.setActiveWebUiProject(pid);
      await loadProjectDetail(pid, true);
    },
    [clearProjectTransientState, loadProjectDetail],
  );

  const runMutation = useCallback(
    async <T,>(label: string, fn: () => Promise<T>): Promise<T | null> => {
      setBusyMessage(label);
      try {
        return await fn();
      } catch (err) {
        if (err instanceof RevisionConflictError) {
          pushToast("warning", "检测到外部 AI 刚更新了工程", "已为你同步最新状态，请再操作一次。");
          if (activeProjectIdRef.current) await loadProjectDetail(activeProjectIdRef.current, false);
        } else {
          showBlockingError(`${label}失败`, err);
        }
        return null;
      } finally {
        setBusyMessage(null);
      }
    },
    [loadProjectDetail, pushToast, showBlockingError],
  );

  const uploadSchematicFile = useCallback(
    async (fileName: string, bytes: Uint8Array, displayName?: string, buildProfile?: BuildProfile) => {
      if (!isSupportedBlueprintFileName(fileName)) {
        pushToast("warning", "不支持的蓝图格式", "仅支持 .litematic / .schem / .nbt 格式的蓝图文件。");
        return;
      }
      const res = await runMutation("导入蓝图", () =>
        renoblockApi.uploadSchematic({ bytes, fileName, displayName, buildProfile }),
      );
      if (!res) return;
      await refreshProjectsList();
      const pid = res.project.record.projectId;
      activeProjectIdRef.current = pid;
      setActiveProjectId(pid);
      clearProjectTransientState();
      writeHashProjectId(pid);
      void renoblockApi.setActiveWebUiProject(pid);
      await loadProjectDetail(pid, true);
      pushToast("success", "蓝图导入成功", `已创建工程「${res.project.record.displayName}」`);
    },
    [clearProjectTransientState, loadProjectDetail, pushToast, refreshProjectsList, runMutation],
  );

  const createProjectFromPath = useCallback(
    async (schematicPath: string, displayName?: string, buildProfile?: BuildProfile) => {
      const cleanPath = schematicPath.trim().replace(/^["']|["']$/g, "");
      if (!isSupportedBlueprintFileName(cleanPath)) {
        pushToast("warning", "不支持的蓝图路径", "请输入 .litematic、.schem 或 .nbt 蓝图文件的绝对路径。");
        return;
      }
      const res = await runMutation("从路径导入蓝图", () =>
        renoblockApi.createProjectByPath({ schematicPath: cleanPath, displayName, buildProfile }),
      );
      if (!res) return;
      await refreshProjectsList();
      const pid = res.project.record.projectId;
      activeProjectIdRef.current = pid;
      setActiveProjectId(pid);
      clearProjectTransientState();
      writeHashProjectId(pid);
      void renoblockApi.setActiveWebUiProject(pid);
      await loadProjectDetail(pid, true);
      pushToast("success", "蓝图导入成功", `已创建工程「${res.project.record.displayName}」`);
    },
    [clearProjectTransientState, loadProjectDetail, pushToast, refreshProjectsList, runMutation],
  );

  const createProjectFromWorld = useCallback(
    async (opts: {
      worldDir: string;
      dimensionId?: DimensionId | string;
      bounds: Bounds3;
      displayName?: string;
      buildProfile?: BuildProfile;
    }): Promise<boolean> => {
      const cleanDir = opts.worldDir.trim().replace(/^["']|["']$/g, "");
      if (!cleanDir) {
        showBlockingError("无法导入本地存档", "World directory does not exist");
        return false;
      }
      const res = await runMutation("从本地存档导入区域", () =>
        renoblockApi.createProjectFromWorld({
          worldDir: cleanDir,
          dimensionId: opts.dimensionId,
          bounds: opts.bounds,
          displayName: opts.displayName,
          buildProfile: opts.buildProfile,
          skipRender: true,
        }),
      );
      if (!res || res.previewOnly || !res.project) {
        if (res?.previewOnly) {
          showBlockingError("选定坐标范围无法直接创建工程", "WORLD_WINDOW_CONTAINS_UNSET_CHUNKS");
        }
        return false;
      }
      await refreshProjectsList();
      const pid = res.project.record.projectId;
      activeProjectIdRef.current = pid;
      setActiveProjectId(pid);
      clearProjectTransientState();
      writeHashProjectId(pid);
      void renoblockApi.setActiveWebUiProject(pid);
      await loadProjectDetail(pid, true);
      pushToast("success", "本地存档区域导入成功", `已创建工程「${res.project.record.displayName}」`);
      return true;
    },
    [clearProjectTransientState, loadProjectDetail, pushToast, refreshProjectsList, runMutation, showBlockingError],
  );

  const openWholeWorld = useCallback(
    async (opts: {
      readonly worldDir: string;
      readonly displayName?: string;
      readonly buildProfile?: BuildProfile;
      readonly defaultDimensionId?: DimensionId;
    }): Promise<boolean> => {
      const cleanDir = opts.worldDir.trim().replace(/^["']|["']$/g, "");
      if (!cleanDir) {
        showBlockingError("无法打开本地存档", "World directory does not exist");
        return false;
      }
      const res = await runMutation("打开存档总览", () =>
        renoblockApi.openWholeWorld({
          worldDir: cleanDir,
          ...(opts.displayName ? { displayName: opts.displayName } : {}),
          ...(opts.buildProfile ? { buildProfile: opts.buildProfile } : {}),
          ...(opts.defaultDimensionId ? { defaultDimensionId: opts.defaultDimensionId } : {}),
        }),
      );
      if (!res) return false;
      await refreshProjectsList();
      const pid = res.project.record.projectId;
      activeProjectIdRef.current = pid;
      setActiveProjectId(pid);
      clearProjectTransientState();
      writeHashProjectId(pid);
      void renoblockApi.setActiveWebUiProject(pid);
      worldViewModeByProjectRef.current.set(pid, "map2d");
      setWorldViewMode("map2d");
      worldMapDimByProjectRef.current.set(pid, res.overview.dimensionId);
      worldMapDimensionRef.current = res.overview.dimensionId;
      setWorldMapDimension(res.overview.dimensionId);
      // Seed overview immediately from open-world response so 4KB region silhouettes paint in 0ms!
      const dimScope = res.scope.byDimension[res.overview.dimensionId];
      const seededIslands = dimScope
        ? computeConnectedChunkIslands(
            res.overview.dimensionId,
            dimScope.playerChunks,
            dimScope.aiAddedChunks,
            dimScope.anchoredLabels,
          )
        : [];
      const seededOverview: WorldMapOverviewResponse = {
        overview: res.overview,
        scope: res.scope,
        islands: seededIslands,
        activeWindow: null,
        deltaSummary: null,
        effectiveMapRenderThreads: globalSettingsRef.current.effectiveMapRenderThreads ?? 1,
        cpuThreads: globalSettingsRef.current.cpuThreads ?? 4,
      };
      worldMapOverviewRef.current = seededOverview;
      setWorldMapOverview(seededOverview);
      await loadProjectDetail(pid, true);
      if (res.reusedExisting) {
        pushToast("info", "该存档已有工程，已为你直接切换过去", res.project.record.displayName);
      } else {
        pushToast("success", "已打开存档总览", res.project.record.displayName);
      }
      return true;
    },
    [clearProjectTransientState, loadProjectDetail, pushToast, refreshProjectsList, runMutation, showBlockingError],
  );

  const selectWorldMapDimension = useCallback(
    async (dim: DimensionId) => {
      const pid = activeProjectIdRef.current;
      worldMapDimensionRef.current = dim;
      setWorldMapDimension(dim);
      if (!pid) return;
      worldMapDimByProjectRef.current.set(pid, dim);
      await fetchWorldMapOverview(pid, dim);
    },
    [fetchWorldMapOverview],
  );

  const getSavedWorldMapCamera = useCallback(
    (projectId: ProjectId, dimensionId: DimensionId): WorldMapCameraState | null => {
      return worldMapCameraByKeyRef.current.get(`${projectId}::${dimensionId}`) ?? null;
    },
    [],
  );

  const saveWorldMapCamera = useCallback(
    (projectId: ProjectId, dimensionId: DimensionId, cam: WorldMapCameraState) => {
      worldMapCameraByKeyRef.current.set(`${projectId}::${dimensionId}`, cam);
    },
    [],
  );

  const getSavedWorldMapMode = useCallback(
    (projectId: ProjectId, dimensionId: DimensionId): { readonly mode: WorldMapRenderMode; readonly cutY: number } | null => {
      return worldMapModeByKeyRef.current.get(`${projectId}::${dimensionId}`) ?? null;
    },
    [],
  );

  const saveWorldMapMode = useCallback(
    (projectId: ProjectId, dimensionId: DimensionId, mode: WorldMapRenderMode, cutY: number) => {
      worldMapModeByKeyRef.current.set(`${projectId}::${dimensionId}`, { mode, cutY });
    },
    [],
  );

  const setLast3dWorldFocus = useCallback((dimensionId: DimensionId, worldX: number, worldZ: number) => {
    const pid = activeProjectIdRef.current;
    if (!pid || !Number.isFinite(worldX) || !Number.isFinite(worldZ)) return;
    last3dWorldFocusByKeyRef.current.set(`${pid}::${dimensionId}`, { x: worldX, z: worldZ });
  }, []);

  const consumeLast3dWorldFocus = useCallback(
    (dimensionId: DimensionId): { readonly x: number; readonly z: number } | null => {
      const pid = activeProjectIdRef.current;
      if (!pid) return null;
      const key = `${pid}::${dimensionId}`;
      const found = last3dWorldFocusByKeyRef.current.get(key) ?? null;
      if (found) {
        last3dWorldFocusByKeyRef.current.delete(key);
      }
      return found;
    },
    [],
  );

  const mutateWorldScope = useCallback(
    async (req: WorldScopeActionRequest): Promise<WorldScopeMutationOutcome> => {
      const pid = activeProjectIdRef.current;
      if (!pid) return { ok: false };
      const expectedRevision = req.expectedRevision ?? detailRef.current?.project.record.revision;
      setBusyMessage("更新施工围栏");
      try {
        const res = await renoblockApi.mutateWorldScope(pid, {
          ...req,
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        });
        setWorldMapOverview((prev) =>
          prev
            ? {
                ...prev,
                scope: res.scope,
                islands: res.islands,
              }
            : prev,
        );
        if (req.action === "erase_chunks" && req.uncommittedPolicy === "revert_draft") {
          setWorldMapTileRevisionTick((n) => n + 1);
          setSceneRevisionTick((n) => n + 1);
        }
        void loadProjectDetail(pid, false);
        void fetchWorldMapOverview(pid, worldMapDimensionRef.current);
        return { ok: true, res };
      } catch (err) {
        if (err instanceof ScopeEraseUncommittedError) {
          return { ok: false, eraseConflict: err };
        }
        if (err instanceof RevisionConflictError) {
          pushToast("warning", "检测到外部 AI 刚更新了工程", "已为你同步最新施工围栏，请再操作一次。");
          await Promise.all([
            loadProjectDetail(pid, false),
            fetchWorldMapOverview(pid, worldMapDimensionRef.current),
          ]);
        } else {
          showBlockingError("更新施工围栏失败", err);
        }
        return { ok: false };
      } finally {
        setBusyMessage(null);
      }
    },
    [fetchWorldMapOverview, loadProjectDetail, pushToast, showBlockingError],
  );

  const loadWorldWindow = useCallback(
    async (opts: {
      readonly dimensionId: DimensionId;
      readonly center?: Vec3;
      readonly radiusChunks?: number;
      readonly bounds?: Bounds3;
      readonly switchTo3D?: boolean;
    }): Promise<boolean> => {
      const pid = activeProjectIdRef.current;
      if (!pid) return false;
      // Cap single-IR activeWindow extraction to radius <= 4 (<= 9x9 chunks) so entering 3D stays <150ms
      // and never hits vertical Y clamping; full-height world3dRadiusChunks (4..16) streams dynamically in 3D!
      const effectiveIrRadius =
        !opts.bounds && opts.radiusChunks !== undefined
          ? Math.min(4, Math.max(0, Math.round(opts.radiusChunks)))
          : opts.radiusChunks;
      const res = await runMutation("加载 3D 视口区域", () =>
        renoblockApi.loadWorldWindow(pid, {
          dimensionId: opts.dimensionId,
          ...(opts.center ? { center: opts.center } : {}),
          ...(effectiveIrRadius !== undefined ? { radiusChunks: effectiveIrRadius } : {}),
          ...(opts.bounds ? { bounds: opts.bounds } : {}),
        }),
      );
      if (!res) return false;
      last3dWorldFocusByKeyRef.current.delete(`${pid}::${opts.dimensionId}`);

      setDetail((prev) => {
        if (!prev || prev.project.record.projectId !== pid) return prev;
        const nextDetail: ProjectDetailResponse = {
          ...prev,
          project: res.project,
          detail: {
            ...res.detail,
            isWholeWorld: true,
            hasActiveWindow: true,
            activeWindow: res.activeWindow,
          },
          vanillaAssetsMissing: res.vanillaAssetsMissing,
        };
        detailRef.current = nextDetail;
        return nextDetail;
      });
      setWorldMapOverview((prev) => (prev ? { ...prev, activeWindow: res.activeWindow } : prev));

      const minX = Math.min(0, -res.detail.baseOffset.x);
      const minY = Math.min(0, -res.detail.baseOffset.y);
      const minZ = Math.min(0, -res.detail.baseOffset.z);
      const maxX = Math.max(res.detail.baseSize.x - 1, res.detail.currentSize.x - 1 - res.detail.baseOffset.x);
      const maxY = Math.max(res.detail.baseSize.y - 1, res.detail.currentSize.y - 1 - res.detail.baseOffset.y);
      const maxZ = Math.max(res.detail.baseSize.z - 1, res.detail.currentSize.z - 1 - res.detail.baseOffset.z);
      const fullLim: Bounds3 = {
        min: { x: minX, y: minY, z: minZ },
        max: { x: maxX, y: maxY, z: maxZ },
      };
      setClipBoundsLimit(fullLim);
      setClipMin(fullLim.min);
      setClipMax(fullLim.max);
      setShowBaseOnly(!res.detail.hasActiveIteration);
      setCurtainEnabled(false);
      setDiffEnabled(false);
      setBaseSceneRevisionTick((n) => n + 1);
      setSceneRevisionTick((n) => n + 1);

      if (res.vanillaAssetsMissing && !eulaPromptedOnceRef.current) {
        eulaPromptedOnceRef.current = true;
        setEulaModalOpen(true);
      }

      if (opts.switchTo3D !== false) {
        worldViewModeByProjectRef.current.set(pid, "view3d");
        setWorldViewMode("view3d");
      }
      void fetchWorldWriteBackStatus(pid);
      return true;
    },
    [fetchWorldWriteBackStatus, runMutation],
  );

  const loadWorldWindowForIsland = useCallback(
    async (island: ChunkScopeIsland): Promise<boolean> => {
      const ov = worldMapOverviewRef.current;
      const defaultY =
        ov && ov.overview.dimensionId === island.dimensionId
          ? ov.overview.initialFocus.y
          : island.dimensionId === "minecraft:the_nether"
            ? 64
            : 72;
      const cxMid = Math.floor((island.boundsBlockXZ.minX + island.boundsBlockXZ.maxX) / 2);
      const czMid = Math.floor((island.boundsBlockXZ.minZ + island.boundsBlockXZ.maxZ) / 2);
      const spanCx = island.boundsChunk.maxCx - island.boundsChunk.minCx + 1;
      const spanCz = island.boundsChunk.maxCz - island.boundsChunk.minCz + 1;
      const radiusChunks = clampWorld3dRadiusChunks(
        Math.max(world3dRadiusChunksRef.current, Math.ceil(Math.max(spanCx, spanCz) / 2)),
      );
      return await loadWorldWindow({
        dimensionId: island.dimensionId,
        center: { x: cxMid, y: Math.round(defaultY), z: czMid },
        radiusChunks,
        switchTo3D: true,
      });
    },
    [loadWorldWindow],
  );

  const switchWorldViewMode = useCallback(
    async (nextMode: WorldViewMode): Promise<void> => {
      const pid = activeProjectIdRef.current;
      const curDetail = detailRef.current;
      if (!pid || !curDetail) return;
      const isWhole =
        Boolean(curDetail.detail.isWholeWorld) || curDetail.project.record.source.mode === "whole_world_ref";
      if (!isWhole) return;

      if (nextMode === "map2d") {
        worldViewModeByProjectRef.current.set(pid, "map2d");
        setWorldViewMode("map2d");
        if (!worldMapOverviewRef.current) {
          void fetchWorldMapOverview(pid, worldMapDimensionRef.current);
        }
        return;
      }

      // Switching to 3D: reuse loaded window if present, else auto-load around current 2D camera focus
      if (curDetail.detail.hasActiveWindow) {
        worldViewModeByProjectRef.current.set(pid, "view3d");
        setWorldViewMode("view3d");
        return;
      }
      const dim = worldMapDimensionRef.current;
      const savedCam = worldMapCameraByKeyRef.current.get(`${pid}::${dim}`);
      const ov = worldMapOverviewRef.current;
      const focusX = savedCam ? Math.round(savedCam.centerX) : Math.round(ov?.overview.initialFocus.x ?? 0);
      const focusZ = savedCam ? Math.round(savedCam.centerZ) : Math.round(ov?.overview.initialFocus.z ?? 0);
      const focusY = Math.round(ov?.overview.initialFocus.y ?? (dim === "minecraft:the_nether" ? 64 : 72));
      await loadWorldWindow({
        dimensionId: dim,
        center: { x: focusX, y: focusY, z: focusZ },
        radiusChunks: world3dRadiusChunksRef.current,
        switchTo3D: true,
      });
    },
    [fetchWorldMapOverview, loadWorldWindow],
  );

  const patchActiveProject = useCallback(
    async (
      patch: {
        displayName?: string;
        buildProfile?: BuildProfile;
        customPackPaths?: readonly string[];
        zoneRules?: readonly ZoneIntentRule[];
        survivalFilter?: { enabled?: boolean; preset?: SurvivalProgressPreset; bannedBlockIds?: readonly string[]; recycleFirst?: boolean };
        edgePolicy?: ProjectEdgePolicy;
        requireWebUiApproval?: boolean;
      },
      successTitle?: string,
      triggerSceneReload = false,
      guardProjectId?: ProjectId,
    ) => {
      const pid = activeProjectIdRef.current;
      if (guardProjectId && pid !== guardProjectId) {
        pushToast("warning", "已切换工程，请切回原工程再撤销");
        return false;
      }
      const curDetail = detailRef.current;
      if (!pid || !curDetail) return false;
      const res = await runMutation("保存工程设置", () =>
        renoblockApi.patchProject(pid, {
          expectedRevision: curDetail.project.record.revision,
          ...patch,
        }),
      );
      if (!res) return false;
      await Promise.all([refreshProjectsList(), loadProjectDetail(pid, false)]);
      if (triggerSceneReload) {
        setBaseSceneRevisionTick((n) => n + 1);
        setSceneRevisionTick((n) => n + 1);
      }
      if (successTitle) pushToast("success", successTitle);
      return true;
    },
    [loadProjectDetail, pushToast, refreshProjectsList, runMutation],
  );

  const toggleBlockBan = useCallback(
    async (blockId: string) => {
      const curDetail = detailRef.current;
      if (!curDetail) return;
      const cur = curDetail.project.record.survivalFilter.bannedBlockIds;
      const exists = cur.includes(blockId);
      const next = exists ? cur.filter((b) => b !== blockId) : [...cur, blockId];
      const zhName = formatMcBlockName(blockId);
      const ok = await patchActiveProject(
        { survivalFilter: { bannedBlockIds: next } },
        exists ? `已移出禁用清单：${zhName}` : `已禁止 AI 使用：${zhName}`,
      );
      if (ok && pickedInfo && pickedInfo.blockId === blockId) {
        setPickedInfo({ ...pickedInfo, isBanned: !exists });
      }
    },
    [patchActiveProject, pickedInfo],
  );

  const clearAllZoneRules = useCallback(async () => {
    const originPid = activeProjectIdRef.current;
    const curDetail = detailRef.current;
    if (!originPid || !curDetail || curDetail.project.record.zoneRules.length === 0) return;
    const prevRules = [...curDetail.project.record.zoneRules];
    setBoxDraft(null);
    setBoxCornerA(null);
    setEditingRuleId(null);
    setSelectedRuleId(null);
    const ok = await patchActiveProject({ zoneRules: [] }, undefined, true);
    if (ok) {
      pushToast("info", `已清空全部 ${prevRules.length} 条区域规则`, undefined, {
        label: "撤销",
        onClick: () => {
          if (activeProjectIdRef.current !== originPid) {
            pushToast("warning", "已切换工程，请切回原工程再撤销");
            return;
          }
          void patchActiveProject({ zoneRules: prevRules }, "已恢复全部区域规则", true);
        },
      });
    }
  }, [patchActiveProject, pushToast]);

  const createAnnotation = useCallback(
    async (opts: {
      readonly label?: string;
      readonly bounds: Bounds3;
      readonly quickTags?: readonly string[];
      readonly comment: string;
    }): Promise<ZoneAnnotation | null> => {
      const pid = activeProjectIdRef.current;
      const curDetail = detailRef.current;
      if (!pid || !curDetail) return null;
      const res = await runMutation("保存审阅批注", () =>
        renoblockApi.createAnnotation(pid, {
          ...(opts.label?.trim() ? { label: opts.label.trim() } : {}),
          bounds: opts.bounds,
          ...(opts.quickTags && opts.quickTags.length > 0 ? { quickTags: opts.quickTags } : {}),
          comment: opts.comment.trim(),
          expectedRevision: curDetail.project.record.revision,
        }),
      );
      if (!res) return null;
      await Promise.all([refreshProjectsList(), loadProjectDetail(pid, false)]);
      pushToast("success", "已保存审阅批注", res.annotation.label ?? res.annotation.comment.slice(0, 36));
      return res.annotation;
    },
    [loadProjectDetail, pushToast, refreshProjectsList, runMutation],
  );

  const updateAnnotation = useCallback(
    async (
      annotationId: string,
      opts: {
        readonly label?: string | null;
        readonly bounds?: Bounds3;
        readonly quickTags?: readonly string[] | null;
        readonly comment?: string;
      },
    ): Promise<ZoneAnnotation | null> => {
      const pid = activeProjectIdRef.current;
      const curDetail = detailRef.current;
      if (!pid || !curDetail) return null;
      const res = await runMutation("更新审阅批注", () =>
        renoblockApi.updateAnnotation(pid, annotationId, {
          ...opts,
          expectedRevision: curDetail.project.record.revision,
        }),
      );
      if (!res) return null;
      await Promise.all([refreshProjectsList(), loadProjectDetail(pid, false)]);
      pushToast("success", "已更新审阅批注", res.annotation.label ?? res.annotation.comment.slice(0, 36));
      return res.annotation;
    },
    [loadProjectDetail, pushToast, refreshProjectsList, runMutation],
  );

  const deleteAnnotation = useCallback(
    async (annotationId: string): Promise<boolean> => {
      const originPid = activeProjectIdRef.current;
      const curDetail = detailRef.current;
      if (!originPid || !curDetail) return false;
      const currentAnns = curDetail.annotations ?? curDetail.project.record.annotations ?? [];
      const removed = currentAnns.find((a) => a.id === annotationId);
      const res = await runMutation("删除审阅批注", () =>
        renoblockApi.deleteAnnotation(originPid, annotationId, curDetail.project.record.revision),
      );
      if (!res) return false;
      if (editingAnnotationIdRef.current === annotationId) {
        clearSelectionDraft(true);
      }
      await Promise.all([refreshProjectsList(), loadProjectDetail(originPid, false)]);
      if (removed) {
        pushToast("info", `已删除批注「${removed.label ?? removed.comment.slice(0, 18)}」`, undefined, {
          label: "撤销",
          onClick: () => {
            if (activeProjectIdRef.current !== originPid) {
              pushToast("warning", "已切换工程，请切回原工程再撤销");
              return;
            }
            void createAnnotation({
              label: removed.label,
              bounds: removed.bounds,
              quickTags: removed.quickTags,
              comment: removed.comment,
            });
          },
        });
      }
      return true;
    },
    [clearSelectionDraft, createAnnotation, loadProjectDetail, pushToast, refreshProjectsList, runMutation],
  );

  const toggleGroupEnabled = useCallback(
    async (groupId: string, enabled: boolean) => {
      const pid = activeProjectIdRef.current;
      const curDetail = detailRef.current;
      if (!pid || !curDetail) return;
      const rejectedSet = new Set(curDetail.project.rejectedGroupIds ?? []);
      if (rejectedSet.has(groupId)) {
        pushToast("info", "该分组已被永久否决", "常规预览开关不会恢复永久否决的分组，请点击该分组上的「恢复」按钮");
        return;
      }
      const res = await runMutation("切换预览分组", () =>
        renoblockApi.toggleGroup(pid, {
          groupId,
          enabled,
          decision: enabled ? "enabled" : "temporarily_hidden",
          expectedRevision: curDetail.project.record.revision,
        }),
      );
      if (!res) return;
      setPreviewIter(null);
      await loadProjectDetail(pid, false);
      setSceneRevisionTick((n) => n + 1);
    },
    [loadProjectDetail, pushToast, runMutation],
  );

  const decideGroup = useCallback(
    async (groupId: string, decision: GroupToggleState, reason?: string) => {
      const pid = activeProjectIdRef.current;
      const curDetail = detailRef.current;
      if (!pid || !curDetail) return null;
      const rejectedSet = new Set(curDetail.project.rejectedGroupIds ?? []);
      const isRestoringRejected = decision === "enabled" && rejectedSet.has(groupId);
      const label =
        decision === "permanently_rejected"
          ? "永久否决分组"
          : isRestoringRejected
            ? "恢复永久否决分组"
            : decision === "deferred"
              ? "延后处理分组"
              : decision === "temporarily_hidden"
                ? "临时隐藏分组"
                : "启用分组";
      const res = await runMutation(label, () =>
        renoblockApi.toggleGroup(pid, {
          groupId,
          decision,
          enabled: decision === "enabled",
          ...(decision === "permanently_rejected" ? { permanentReject: true } : {}),
          ...(isRestoringRejected ? { restoreRejected: true } : {}),
          ...(reason ? { reason } : {}),
          expectedRevision: curDetail.project.record.revision,
        }),
      );
      if (!res) return null;
      setPreviewIter(null);
      await loadProjectDetail(pid, false);
      setSceneRevisionTick((n) => n + 1);
      if (decision === "permanently_rejected") {
        pushToast("info", "已永久否决该分组", "导出将不包含此分组，「全部启用」也不会自动恢复");
      } else if (isRestoringRejected) {
        pushToast("success", "已恢复该分组", "已重新纳入 3D 预览与最终导出");
      }
      return res;
    },
    [loadProjectDetail, pushToast, runMutation],
  );

  const enableAllGroups = useCallback(async () => {
    const pid = activeProjectIdRef.current;
    const curDetail = detailRef.current;
    if (!pid || !curDetail) return;
    const rejectedSet = new Set(curDetail.project.rejectedGroupIds ?? []);
    const deferredSet = new Set(curDetail.project.deferredGroupIds ?? []);
    // Regular preview "enable all" ONLY clears temporary preview hides; it NEVER clears permanently rejected groups.
    const previewIds = curDetail.detail.activeGroups
      .map((g) => g.groupId)
      .filter((id) => !rejectedSet.has(id) && !deferredSet.has(id));
    const res = await runMutation("恢复预览分组", () =>
      renoblockApi.toggleGroup(pid, {
        enabledGroupIds: previewIds,
        expectedRevision: curDetail.project.record.revision,
      }),
    );
    if (!res) return;
    setPreviewIter(null);
    await loadProjectDetail(pid, false);
    setSceneRevisionTick((n) => n + 1);
    pushToast(
      "success",
      rejectedSet.size > 0
        ? `已恢复全部临时隐藏分组（保留 ${rejectedSet.size} 组永久否决）`
        : "已全部启用预览分组",
    );
  }, [loadProjectDetail, pushToast, runMutation]);

  const approveDelivery = useCallback(
    async (note?: string) => {
      const pid = activeProjectIdRef.current;
      const curDetail = detailRef.current;
      if (!pid || !curDetail) return null;
      const res = await runMutation("批准当前成品", () =>
        renoblockApi.approveDelivery(pid, {
          expectedRevision: curDetail.project.record.revision,
          ...(note ? { note } : {}),
        }),
      );
      if (!res) return null;
      await Promise.all([refreshProjectsList(), loadProjectDetail(pid, false)]);
      pushToast("success", "已批准当前成品", "当前成品与启用分组已绑定确认，可直接导出");
      return res;
    },
    [loadProjectDetail, pushToast, refreshProjectsList, runMutation],
  );

  const fetchGlobalSettings = useCallback(async (): Promise<GlobalSettingsResponse | null> => {
    try {
      const res = await renoblockApi.fetchGlobalSettings();
      setGlobalSettings(res);
      return res;
    } catch (err) {
      showBlockingError("读取全局设置失败", err);
      return null;
    }
  }, [showBlockingError]);

  const updateGlobalSettings = useCallback(
    async (patch: {
      readonly allowAiBlueprintTextRead?: boolean;
      readonly mapRenderThreads?: number;
    }): Promise<GlobalSettingsResponse | null> => {
      const cur = globalSettingsRef.current;
      const payload = {
        allowAiBlueprintTextRead:
          patch.allowAiBlueprintTextRead !== undefined
            ? patch.allowAiBlueprintTextRead
            : cur.allowAiBlueprintTextRead,
        ...(patch.mapRenderThreads !== undefined
          ? { mapRenderThreads: patch.mapRenderThreads }
          : cur.mapRenderThreads !== undefined
            ? { mapRenderThreads: cur.mapRenderThreads }
            : {}),
      };
      const res = await runMutation("更新全局设置", () => renoblockApi.updateGlobalSettings(payload));
      if (!res) return null;
      setGlobalSettings(res);
      if (patch.mapRenderThreads !== undefined) {
        const eff = res.effectiveMapRenderThreads ?? res.mapRenderThreads;
        pushToast(
          "success",
          patch.mapRenderThreads === 0
            ? `2D 地图后台线程已设为自动${eff ? `（当前 ${eff} 线程）` : ""}`
            : `2D 地图后台线程已设为 ${eff ?? patch.mapRenderThreads} 线程`,
        );
      } else if (patch.allowAiBlueprintTextRead !== undefined) {
        pushToast(
          "success",
          res.allowAiBlueprintTextRead
            ? "已开启：允许 AI 按需读取蓝图内文字"
            : "已关闭：禁止 AI 读取蓝图内文字",
        );
      }
      return res;
    },
    [pushToast, runMutation],
  );

  const rollbackToIteration = useCallback(
    async (iteration: number) => {
      const pid = activeProjectIdRef.current;
      const curDetail = detailRef.current;
      if (!pid || !curDetail) return;
      const res = await runMutation(`回滚到迭代 #${iteration}`, () =>
        renoblockApi.rollbackIteration(pid, iteration, curDetail.project.record.revision),
      );
      if (!res) return;
      setPreviewIter(null);
      setShowBaseOnly(iteration === 0);
      await Promise.all([refreshProjectsList(), loadProjectDetail(pid, false)]);
      setSceneRevisionTick((n) => n + 1);
      pushToast("success", iteration === 0 ? "已回滚到原版基准" : `已回滚并生效迭代 #${iteration}`);
    },
    [loadProjectDetail, pushToast, refreshProjectsList, runMutation],
  );

  const decideActivePlan = useCallback(
    async (decision: "approved" | "changes_requested", feedback?: string) => {
      const pid = activeProjectIdRef.current;
      const planId = detailRef.current?.activePlan?.planId;
      if (!pid || !planId) return;
      const res = await runMutation(decision === "approved" ? "批准改建方案" : "退回修改方案", () =>
        renoblockApi.decidePlan(pid, planId, decision, feedback),
      );
      if (!res) return;
      await loadProjectDetail(pid, false);
      pushToast("success", decision === "approved" ? "已批准方案，AI 可按此继续施工" : "已退回修改意见");
    },
    [loadProjectDetail, pushToast, runMutation],
  );

  const cloneActiveProject = useCallback(async () => {
    const curPid = activeProjectIdRef.current;
    if (!curPid) return;
    const res = await runMutation("克隆工程副本", () => renoblockApi.cloneProject(curPid));
    if (!res) return;
    await refreshProjectsList();
    const pid = res.project.record.projectId;
    activeProjectIdRef.current = pid;
    setActiveProjectId(pid);
    clearProjectTransientState();
    writeHashProjectId(pid);
    void renoblockApi.setActiveWebUiProject(pid);
    await loadProjectDetail(pid, true);
    pushToast("success", "已克隆新工程", res.project.record.displayName);
  }, [clearProjectTransientState, loadProjectDetail, pushToast, refreshProjectsList, runMutation]);

  const deleteActiveProject = useCallback(
    async (pidToDelete?: ProjectId) => {
      const targetId = pidToDelete ?? activeProjectIdRef.current;
      if (!targetId) return;
      if (
        targetId === activeProjectIdRef.current &&
        (worldWriteBackStatusRef.current?.hasPendingRecovery ||
          (worldWriteBackStatusRef.current?.pendingTransactions.length ?? 0) > 0)
      ) {
        showBlockingError("禁止删除工程", "PENDING_RECOVERY");
        return;
      }
      if (writeBackBusyRef.current) {
        pushToast("warning", "正在执行存档写回操作", "请等待当前直写或恢复操作完成后再删除工程。");
        return;
      }
      const res = await runMutation("删除工程", () => renoblockApi.deleteProject(targetId));
      if (!res) return;
      const list = await refreshProjectsList();
      if (targetId === activeProjectIdRef.current) {
        const nextId = list[0]?.projectId ?? null;
        activeProjectIdRef.current = nextId;
        setActiveProjectId(nextId);
        clearProjectTransientState();
        writeHashProjectId(nextId);
        void renoblockApi.setActiveWebUiProject(nextId);
        if (nextId) await loadProjectDetail(nextId, true);
        else {
          detailRef.current = null;
          setDetail(null);
        }
      }
      pushToast("info", "已删除工程（原蓝图与原始存档文件不受影响）");
    },
    [clearProjectTransientState, loadProjectDetail, pushToast, refreshProjectsList, runMutation],
  );

  const uploadResourcePackZip = useCallback(
    async (fileName: string, bytes: Uint8Array) => {
      const res = await runMutation("导入全局资源包 (.zip)", () =>
        renoblockApi.uploadGlobalPackZip({ bytes, fileName }),
      );
      if (!res) return;
      setGlobalPacks(res.packs);
      setBaseSceneRevisionTick((n) => n + 1);
      setSceneRevisionTick((n) => n + 1);
      if (activeProjectIdRef.current) await loadProjectDetail(activeProjectIdRef.current, false);
      pushToast("success", "资源包已导入并全局启用", res.pack.name);
    },
    [loadProjectDetail, pushToast, runMutation],
  );

  const importResourcePackFolder = useCallback(async () => {
    const res = await runMutation("打开文件夹选择框", () => renoblockApi.pickNativePackFolder(true));
    if (!res || res.cancelled) return;
    if (res.packs) setGlobalPacks(res.packs);
    setBaseSceneRevisionTick((n) => n + 1);
    setSceneRevisionTick((n) => n + 1);
    if (activeProjectIdRef.current) await loadProjectDetail(activeProjectIdRef.current, false);
    pushToast("success", "资源包文件夹已挂载并全局启用", res.pack?.name ?? res.path ?? "");
  }, [loadProjectDetail, pushToast, runMutation]);

  const addGlobalPackPath = useCallback(
    async (packPath: string) => {
      const res = await runMutation("挂载资源包", () => renoblockApi.addGlobalPackPath(packPath));
      if (!res) return;
      setGlobalPacks(res.packs);
      setBaseSceneRevisionTick((n) => n + 1);
      setSceneRevisionTick((n) => n + 1);
      if (activeProjectIdRef.current) await loadProjectDetail(activeProjectIdRef.current, false);
      pushToast("success", "资源包已挂载并全局启用", res.pack.name);
    },
    [loadProjectDetail, pushToast, runMutation],
  );

  const toggleGlobalPack = useCallback(
    async (packId: string, enabled: boolean) => {
      const res = await runMutation(enabled ? "启用资源包" : "停用资源包", () =>
        renoblockApi.setGlobalPackEnabled(packId, enabled),
      );
      if (!res) return;
      setGlobalPacks(res.packs);
      setBaseSceneRevisionTick((n) => n + 1);
      setSceneRevisionTick((n) => n + 1);
      if (activeProjectIdRef.current) await loadProjectDetail(activeProjectIdRef.current, false);
      pushToast("info", enabled ? `已启用资源包：${res.pack.name}` : `已停用资源包：${res.pack.name}`);
    },
    [loadProjectDetail, pushToast, runMutation],
  );

  const removeGlobalPack = useCallback(
    async (packId: string) => {
      const res = await runMutation("移除资源包", () => renoblockApi.removeGlobalPack(packId));
      if (!res) return;
      setGlobalPacks(res.packs);
      setBaseSceneRevisionTick((n) => n + 1);
      setSceneRevisionTick((n) => n + 1);
      if (activeProjectIdRef.current) await loadProjectDetail(activeProjectIdRef.current, false);
      const removedPath = res.removed.sourcePath;
      const canReAdd = !res.removed.managedCopy;
      pushToast(
        "info",
        `已移除资源包：${res.removed.name}`,
        undefined,
        canReAdd
          ? {
              label: "撤销",
              onClick: () => {
                void addGlobalPackPath(removedPath);
              },
            }
          : undefined,
      );
    },
    [addGlobalPackPath, loadProjectDetail, pushToast, runMutation],
  );

  const downloadVanillaAssets = useCallback(
    async (mirror: "auto" | "mojang" | "bmclapi") => {
      const versionId = detail?.project.record.versionId ?? "1.21.11";
      setAssetDownloadProgress({
        versionId,
        phase: "manifest",
        message: "正在连接下载源并获取版本清单…",
      });
      try {
        const res = await runMutation("下载原版材质（Mojang / BMCLAPI）", () =>
          renoblockApi.downloadVanillaAssets({
            versionId,
            acceptMojangEula: true,
            mirror,
          }),
        );
        if (!res) return false;
        setVanillaAssets((prev) => (prev ? { ...prev, cached: true } : null));
        setEulaModalOpen(false);
        if (activeProjectIdRef.current) {
          await loadProjectDetail(activeProjectIdRef.current, false);
          setBaseSceneRevisionTick((n) => n + 1);
          setSceneRevisionTick((n) => n + 1);
        }
        pushToast("success", "原版材质就绪", `来源：${res.mirrorUsed}（提取 ${res.extractedEntries} 项纹理模型）`);
        return true;
      } finally {
        setAssetDownloadProgress(null);
      }
    },
    [activeProjectId, detail?.project.record.versionId, loadProjectDetail, pushToast, runMutation],
  );

  const clearPendingLossyExport = useCallback(() => {
    setPendingLossyExport(null);
  }, []);

  const exportDelivery = useCallback(
    async (
      recycleFirst: boolean,
      outputPath?: string,
      opts?: {
        readonly format?: BlueprintFormat;
        readonly allowFormatLossyFields?: boolean;
        readonly allowDiagnosticDraft?: boolean;
      },
    ) => {
      const pid = activeProjectIdRef.current;
      const curDetail = detailRef.current;
      if (!pid || !curDetail) return null;
      const expectedRevision = curDetail.project.record.revision;
      const targetFormat: BlueprintFormat =
        opts?.format ?? inferProjectSourceFormat(curDetail.project.record);
      setPendingLossyExport(null);
      setBusyMessage("导出蓝图与施工材料单");
      try {
        const res = await renoblockApi.exportDelivery(pid, {
          recycleFirst,
          ...(outputPath ? { outputPath } : {}),
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          ...(opts?.format ? { format: opts.format } : {}),
          ...(opts?.allowFormatLossyFields !== undefined
            ? { allowFormatLossyFields: opts.allowFormatLossyFields }
            : {}),
          ...(opts?.allowDiagnosticDraft !== undefined
            ? { allowDiagnosticDraft: opts.allowDiagnosticDraft }
            : {}),
        });
        if (activeProjectIdRef.current !== pid) return null;
        setLastExport(res);
        setPendingLossyExport(null);
        const lossCount = res.formatLossWarnings?.length ?? 0;
        pushToast(
          lossCount > 0 ? "warning" : "success",
          lossCount > 0 ? "导出完成（含格式取舍提示）" : "导出成功",
          `已写出到 ${res.outputPath}`,
        );
        return res;
      } catch (err) {
        if (activeProjectIdRef.current !== pid) return null;
        if (err instanceof RevisionConflictError) {
          pushToast("warning", "检测到外部 AI 刚更新了工程", "已为你同步最新状态，请再操作一次。");
          await loadProjectDetail(pid, false);
          return null;
        }
        if (err instanceof ExportFormatLossyBlockedError) {
          const blockedFormat = err.targetFormat ?? targetFormat;
          setPendingLossyExport({
            format: blockedFormat,
            recycleFirst,
            ...(outputPath ? { outputPath } : {}),
            rawMessage: err.message,
            warnings: err.warnings,
          });
          pushToast(
            "warning",
            `所选 .${blockedFormat} 格式需确认后导出`,
            "该格式无法完整存储部分高级字段，请在导出区查看说明后选择改用 .litematic 或确认继续。",
          );
          return null;
        }
        showBlockingError("导出蓝图与施工材料单失败", err);
        return null;
      } finally {
        setBusyMessage(null);
      }
    },
    [loadProjectDetail, pushToast, showBlockingError],
  );

  const dismissWorldFreshnessBanner = useCallback(() => {
    if (!worldFreshness) return;
    const key = `${worldFreshness.status}:${worldFreshness.changedChunks.map((c) => `${c.cx},${c.cz}:${c.currTs}`).join("|")}`;
    setDismissedFreshnessKey(key);
  }, [worldFreshness]);

  const recheckWorldAvailability = useCallback(async () => {
    const pid = activeProjectIdRef.current;
    if (!pid || writeBackBusyRef.current) return null;
    setAvailabilityChecking(true);
    try {
      const [st, avail] = await Promise.all([
        fetchWorldWriteBackStatus(pid, { skipAvailabilityFallback: true }),
        fetchWorldAvailability(pid),
      ]);
      if (activeProjectIdRef.current !== pid) return null;
      const resolved = avail ?? st?.availability ?? null;
      if (resolved && !writeBackBusyRef.current) {
        worldAvailabilityRef.current = resolved;
        setWorldAvailabilityRaw(resolved);
      } else if (!st && !avail && !writeBackBusyRef.current) {
        pushToast("warning", "重新核对存档状态失败", "暂时无法连接到本地 Renoblock 服务，请确认服务正在运行后重试。");
      }
      return resolved;
    } finally {
      setAvailabilityChecking(false);
    }
  }, [fetchWorldAvailability, fetchWorldWriteBackStatus, pushToast]);

  const reconcileLiveWorldSite = useCallback(async () => {
    const pid = activeProjectIdRef.current;
    const curDetail = detailRef.current;
    if (!pid || !curDetail || curDetail.project.record.projectId !== pid) return null;
    if (detailLoadingRef.current || writeBackBusyRef.current) return null;
    const reqId = ++reconcileReqSeqRef.current;
    const res = await runMutation("读取存档最新实景对账", () => renoblockApi.reconcileLiveWorld(pid));
    if (!res || reqId !== reconcileReqSeqRef.current || activeProjectIdRef.current !== pid) return null;
    setWorldReconcilePreview(res);
    return res;
  }, [runMutation]);

  const acceptLiveWorldSite = useCallback(
    async (protectMode: "advisory" | "lock", opts?: { readonly syncCompletedProgress?: boolean }) => {
      const pid = activeProjectIdRef.current;
      const curDetail = detailRef.current;
      if (!pid || !curDetail || curDetail.project.record.projectId !== pid || !worldReconcilePreview) return false;
      if (detailLoadingRef.current || writeBackBusyRef.current) return false;
      const syncCompletedProgress =
        opts?.syncCompletedProgress ?? worldReconcilePreview.summary.builtAsPlannedCount > 0;
      const res = await runMutation("将游戏内实景并入工程底稿", () =>
        renoblockApi.acceptLiveWorldEdits(pid, {
          expectedRevision: curDetail.project.record.revision,
          expectedLiveSiteDigest: worldReconcilePreview.liveSiteDigest,
          positions: worldReconcilePreview.protectedHandEditPositions,
          protectMode,
          ...(syncCompletedProgress ? { syncCompletedProgress: true } : {}),
        }),
      );
      if (!res || activeProjectIdRef.current !== pid) return false;
      const onlyCompleted =
        worldReconcilePreview.protectedHandEditPositions.length === 0 &&
        worldReconcilePreview.summary.builtAsPlannedCount > 0;
      const completedCount = worldReconcilePreview.summary.builtAsPlannedCount;
      setWorldReconcilePreview(null);
      setWorldWriteBackPreview(null);
      setDismissedFreshnessKey(null);
      await loadProjectDetail(pid, false);
      setBaseSceneRevisionTick((n) => n + 1);
      setSceneRevisionTick((n) => n + 1);
      pushToast(
        "success",
        onlyCompleted ? "已同步已完成施工进度" : "已同步最新存档实景",
        onlyCompleted
          ? `已推进底稿并同步 ${completedCount} 格已完成施工进度。`
          : protectMode === "lock"
            ? "已并入底稿并为你的手改加上红锁。"
            : "已并入底稿，并会在后续提醒 AI 尊重你的手改。",
      );
      return true;
    },
    [loadProjectDetail, pushToast, runMutation, worldReconcilePreview],
  );

  const previewWorldWriteBack = useCallback(async () => {
    const pid = activeProjectIdRef.current;
    const curDetail = detailRef.current;
    if (!pid || !curDetail || curDetail.project.record.projectId !== pid) return null;
    if (detailLoadingRef.current || writeBackBusyRef.current) return null;
    if (resolveProjectVersionContext(curDetail).capabilities.worldWriteBack === false) {
      pushToast(
        "warning",
        "当前版本暂不支持原存档直写",
        `MC ${curDetail.project.record.versionId} 当前仅开放蓝图读写，暂不开放原存档直写。`,
      );
      return null;
    }
    const expectedRevision = curDetail.project.record.revision;

    worldPreviewAbortRef.current?.abort();
    const controller = new AbortController();
    worldPreviewAbortRef.current = controller;
    const reqId = ++worldPreviewReqSeqRef.current;

    setBusyMessage("预检单区域 .mca 直写条件");
    try {
      const res = await renoblockApi.previewWorldWriteBack(pid, expectedRevision, controller.signal);
      if (
        controller.signal.aborted ||
        reqId !== worldPreviewReqSeqRef.current ||
        activeProjectIdRef.current !== pid ||
        res.projectId !== pid
      ) {
        return null;
      }
      setWorldWriteBackPreview(res);
      return res;
    } catch (err) {
      if (isAbortError(err)) return null;
      if (reqId !== worldPreviewReqSeqRef.current || activeProjectIdRef.current !== pid) return null;
      if (err instanceof RevisionConflictError) {
        pushToast("warning", "检测到外部 AI 刚更新了工程", "已为你同步最新状态，请再操作一次。");
        if (activeProjectIdRef.current === pid) await loadProjectDetail(pid, false);
      } else {
        showBlockingError("预检单区域 .mca 直写条件失败", err);
      }
      return null;
    } finally {
      if (worldPreviewAbortRef.current === controller) {
        worldPreviewAbortRef.current = null;
      }
      if (reqId === worldPreviewReqSeqRef.current) {
        setBusyMessage((prev) => (prev === "预检单区域 .mca 直写条件" ? null : prev));
      }
    }
  }, [loadProjectDetail, pushToast, showBlockingError]);

  const commitWorldWriteBack = useCallback(async () => {
    const pid = activeProjectIdRef.current;
    const curDetail = detailRef.current;
    const preview = worldWriteBackPreview;
    if (!pid || !curDetail || curDetail.project.record.projectId !== pid) return null;
    if (detailLoadingRef.current || writeBackBusyRef.current) return null;
    if (resolveProjectVersionContext(curDetail).capabilities.worldWriteBack === false) {
      pushToast(
        "warning",
        "当前版本暂不支持原存档直写",
        `MC ${curDetail.project.record.versionId} 当前仅开放蓝图读写，暂不开放原存档直写。`,
      );
      return null;
    }
    if (!preview?.eligible || preview.projectId !== pid || preview.revision !== curDetail.project.record.revision) {
      pushToast("warning", "预检结果已失效", "当前工程或版本已变化，请先重新点击「预览写回检查」。");
      return null;
    }

    writeBackBusyRef.current = true;
    setWriteBackBusy(true);
    setBusyMessage("正在安全写入原存档（持锁约 1 秒）");
    setLocalWriteBackRed(
      "写回原存档",
      `正在对 ${preview.targetRegionFile ?? "目标区域"} 执行原子写回与回读校验，完成前请勿进入 Minecraft。`,
    );

    let receipt: WorldWriteBackReceipt | null = null;
    try {
      receipt = await renoblockApi.commitWorldWriteBack(pid, {
        expectedRevision: preview.revision,
        expectedPreviewDigest: preview.previewDigest,
        ...(preview.confirmationNonce ? { confirmationNonce: preview.confirmationNonce } : {}),
        playerConfirmedExternalBackup: true,
      });
    } catch (err) {
      showBlockingError("写回原存档失败", err);
      writeBackBusyRef.current = false;
      setWriteBackBusy(false);
      setBusyMessage(null);
      if (activeProjectIdRef.current === pid) {
        const st = await fetchWorldWriteBackStatus(pid, { skipAvailabilityFallback: true });
        const avail = st?.availability ?? (await fetchWorldAvailability(pid));
        if (!st && !avail && activeProjectIdRef.current === pid) {
          setLocalWriteBackRed(
            "核对写回结果",
            "写回请求异常且无法刷新存档状态，请先点击「重新核对」确认原档完整与锁已释放后再进入 Minecraft。",
          );
        }
      }
      return null;
    }

    // Commit POST succeeded: ALWAYS persist receipt & show success toast regardless of follow-up status GET!
    if (activeProjectIdRef.current === pid) {
      setLastWorldWriteBackReceipt(receipt);
      setWorldWriteBackPreview(null);
    }
    pushToast(
      "success",
      "已安全写回原存档",
      `目标区域：${receipt.targetRegionFile}（已校验 ${receipt.untouchedChunkSlotsVerified} 个未改区块无损）`,
    );

    writeBackBusyRef.current = false;
    setWriteBackBusy(false);
    setBusyMessage(null);

    if (activeProjectIdRef.current === pid) {
      try {
        const st = await fetchWorldWriteBackStatus(pid, { throwOnError: true, skipAvailabilityFallback: true });
        if (st && st.availability === undefined && activeProjectIdRef.current === pid) {
          await fetchWorldAvailability(pid);
        }
      } catch {
        if (activeProjectIdRef.current === pid) {
          const nextYellow: WorldAvailabilityState = {
            light: "yellow",
            worldDir: receipt.worldDir,
            worldName: worldAvailabilityRef.current?.worldName ?? getWorldFolderName(receipt.worldDir),
            dimensionId: receipt.dimensionId,
            reasonCode: "WORLD_IDENTITY_UNVERIFIED",
            summary: "待确认 · 写回已成功但状态刷新失败",
            detail: "写回已成功落盘，但刷新存档状态失败，请稍后点击「重新核对」确认后再进入存档。",
            nextAction: "点击「重新核对」刷新存档可用性状态。",
            checkedAtIso: new Date().toISOString(),
          };
          worldAvailabilityRef.current = nextYellow;
          setWorldAvailabilityRaw(nextYellow);
          pushToast("warning", "写回已成功，刷新状态失败", "写回已成功，刷新状态失败，请稍后点重新核对");
        }
      }
    }
    return receipt;
  }, [
    fetchWorldAvailability,
    fetchWorldWriteBackStatus,
    pushToast,
    setLocalWriteBackRed,
    worldWriteBackPreview,
  ]);

  const recoverWorldWriteBack = useCallback(
    async (txId: string) => {
      const pid = activeProjectIdRef.current;
      const curDetail = detailRef.current;
      const cleanTxId = typeof txId === "string" ? txId.trim() : "";
      if (!pid || !curDetail || curDetail.project.record.projectId !== pid) return null;
      if (detailLoadingRef.current || writeBackBusyRef.current) return null;
      if (!cleanTxId) {
        showBlockingError("无法恢复事务", "WRITEBACK_TX_ID_REQUIRED");
        return null;
      }

      writeBackBusyRef.current = true;
      setWriteBackBusy(true);
      setBusyMessage("恢复中断的存档直写事务");
      setLocalWriteBackRed(
        "恢复中断事务",
        `正在核对并恢复事务 ${cleanTxId}，完成前请勿进入 Minecraft。`,
        cleanTxId,
      );

      let res: WorldWriteBackRecoverResponse | null = null;
      try {
        res = await renoblockApi.recoverWorldWriteBack(pid, cleanTxId);
      } catch (err) {
        showBlockingError("恢复中断事务失败", err);
        writeBackBusyRef.current = false;
        setWriteBackBusy(false);
        setBusyMessage(null);
        if (activeProjectIdRef.current === pid) {
          const st = await fetchWorldWriteBackStatus(pid, { skipAvailabilityFallback: true });
          const avail = st?.availability ?? (await fetchWorldAvailability(pid));
          if (!st && !avail && activeProjectIdRef.current === pid) {
            setLocalWriteBackRed(
              "核对恢复结果",
              `事务 ${cleanTxId} 恢复调用失败且无法刷新状态，请先点击「重新核对」确认后再进入 Minecraft。`,
              cleanTxId,
            );
          }
        }
        return null;
      }

      if (res.finalPhase === "manual_intervention_required") {
        showBlockingError(
          `事务 ${res.txId} 需要人工核对处理`,
          res.note || "检测到现场或备份不一致，已保留证据并停止自动覆写，请人工核对后再进入存档。",
        );
      } else {
        pushToast("info", `事务已收口（${formatWriteBackPhaseLabel(res.finalPhase)}）`, res.note);
      }

      writeBackBusyRef.current = false;
      setWriteBackBusy(false);
      setBusyMessage(null);

      if (activeProjectIdRef.current === pid) {
        try {
          const st = await fetchWorldWriteBackStatus(pid, { throwOnError: true, skipAvailabilityFallback: true });
          if (st && st.availability === undefined && activeProjectIdRef.current === pid) {
            await fetchWorldAvailability(pid);
          }
        } catch {
          if (activeProjectIdRef.current === pid) {
            if (res.finalPhase === "manual_intervention_required") {
              setLocalWriteBackRed(
                "等待人工核对",
                `事务 ${res.txId} 需要人工核对处理，且刷新状态失败，请稍后点「重新核对」。`,
                res.txId,
              );
            }
            pushToast("warning", "恢复操作已返回，刷新状态失败", "请稍后点击「重新核对」确认最新存档状态。");
          }
        }
      }
      return res;
    },
    [fetchWorldAvailability, fetchWorldWriteBackStatus, pushToast, setLocalWriteBackRed],
  );

  const rollbackWorldWriteBack = useCallback(
    async (txId: string) => {
      const pid = activeProjectIdRef.current;
      const curDetail = detailRef.current;
      const cleanTxId = typeof txId === "string" ? txId.trim() : "";
      if (!pid || !curDetail || curDetail.project.record.projectId !== pid) return null;
      if (detailLoadingRef.current || writeBackBusyRef.current) return null;
      if (!cleanTxId) {
        showBlockingError("无法回滚写回", "WRITEBACK_TX_ID_REQUIRED");
        return null;
      }

      writeBackBusyRef.current = true;
      setWriteBackBusy(true);
      setBusyMessage("回滚上次存档直写");
      setLocalWriteBackRed(
        "回滚还原原存档",
        `正在按写前快照无损还原事务 ${cleanTxId}，完成前请勿进入 Minecraft。`,
        cleanTxId,
      );

      let res: WorldWriteBackRollbackResponse | null = null;
      try {
        res = await renoblockApi.rollbackWorldWriteBack(pid, cleanTxId);
      } catch (err) {
        showBlockingError("回滚存档直写失败", err);
        writeBackBusyRef.current = false;
        setWriteBackBusy(false);
        setBusyMessage(null);
        if (activeProjectIdRef.current === pid) {
          const st = await fetchWorldWriteBackStatus(pid, { skipAvailabilityFallback: true });
          const avail = st?.availability ?? (await fetchWorldAvailability(pid));
          if (!st && !avail && activeProjectIdRef.current === pid) {
            setLocalWriteBackRed(
              "核对回滚结果",
              `事务 ${cleanTxId} 回滚请求异常且无法刷新状态，请先点击「重新核对」确认后再进入 Minecraft。`,
              cleanTxId,
            );
          }
        }
        return null;
      }

      if (activeProjectIdRef.current === pid) {
        setLastWorldWriteBackReceipt(null);
        setWorldWriteBackPreview(null);
      }
      pushToast("success", "已完整还原写前区域文件", `已按原始哈希无损还原（${res.txId}）`);

      writeBackBusyRef.current = false;
      setWriteBackBusy(false);
      setBusyMessage(null);

      if (activeProjectIdRef.current === pid) {
        try {
          const st = await fetchWorldWriteBackStatus(pid, { throwOnError: true, skipAvailabilityFallback: true });
          if (st && st.availability === undefined && activeProjectIdRef.current === pid) {
            await fetchWorldAvailability(pid);
          }
        } catch {
          if (activeProjectIdRef.current === pid) {
            const nextYellow: WorldAvailabilityState = {
              light: "yellow",
              worldDir: worldWriteBackStatusRef.current?.worldSource?.worldDir ?? worldAvailabilityRef.current?.worldDir ?? "",
              worldName:
                worldAvailabilityRef.current?.worldName ??
                getWorldFolderName(worldWriteBackStatusRef.current?.worldSource?.worldDir),
              ...(worldWriteBackStatusRef.current?.worldSource?.dimensionId
                ? { dimensionId: worldWriteBackStatusRef.current.worldSource.dimensionId }
                : {}),
              reasonCode: "WORLD_IDENTITY_UNVERIFIED",
              summary: "待确认 · 回滚已成功但状态刷新失败",
              detail: "写前区域文件已成功还原，但刷新存档状态失败，请稍后点击「重新核对」确认后再进档。",
              nextAction: "点击「重新核对」刷新存档可用性状态。",
              checkedAtIso: new Date().toISOString(),
            };
            worldAvailabilityRef.current = nextYellow;
            setWorldAvailabilityRaw(nextYellow);
            pushToast("warning", "回滚已成功，刷新状态失败", "写前区域文件已还原，请稍后点重新核对刷新状态。");
          }
        }
      }
      return res;
    },
    [fetchWorldAvailability, fetchWorldWriteBackStatus, pushToast, setLocalWriteBackRed],
  );

  const copyChangePrompt = useCallback(async () => {
    if (!detail) return;
    const r = detail.project.record;
    const lines = [
      `我刚刚在 Renoblock 3D 工作台更新了工程「${r.displayName}」（projectId: ${r.projectId}, revision: ${r.revision}）的规则与批注，请先调用 projects(action="overview", projectId="${r.projectId}") 同步最新约束再继续翻新：`,
    ];
    if (r.edgePolicy) lines.push(`- 选区边界策略：${r.edgePolicy}`);
    if (r.survivalFilter.enabled) {
      lines.push(`- 生存选材预设：${r.survivalFilter.preset}`);
    }
    if (r.survivalFilter.bannedBlockIds.length > 0) {
      lines.push(`- 禁用方块黑名单：${r.survivalFilter.bannedBlockIds.join(", ")}`);
    }
    if (r.zoneRules.length > 0) {
      lines.push(`- 3D 区域规则（共 ${r.zoneRules.length} 条）：`);
      for (const z of r.zoneRules) {
        const box = z.bounds
          ? `[${z.bounds.min.x}..${z.bounds.max.x}, Y=${z.bounds.min.y}..${z.bounds.max.y}, ${z.bounds.min.z}..${z.bounds.max.z}]`
          : z.clusterId ?? "全区";
        const unlockTag = z.unlockDecorativeRedstone ? " [已解锁装饰红石/活塞]" : "";
        lines.push(`  * [${z.intensity}] ${z.label ?? z.id} ${box}${unlockTag}${z.note ? ` — ${z.note}` : ""}`);
      }
    }
    const anns = detail.annotations ?? r.annotations ?? [];
    if (anns.length > 0) {
      lines.push(`- 审阅批注便签（共 ${anns.length} 条）：`);
      for (const ann of anns) {
        const box = `[${ann.bounds.min.x}..${ann.bounds.max.x}, Y=${ann.bounds.min.y}..${ann.bounds.max.y}, ${ann.bounds.min.z}..${ann.bounds.max.z}]`;
        const tags = ann.quickTags && ann.quickTags.length > 0 ? ` [${ann.quickTags.join(" / ")}]` : "";
        lines.push(`  * ${ann.label ? `${ann.label} ` : ""}${box}${tags}：${ann.comment}`);
      }
    }
    const ok = await browserPlatform.copyText(lines.join("\n"));
    pushToast(ok ? "success" : "warning", ok ? "已复制变更提示到剪贴板" : "复制失败，请手动复制");
  }, [detail, pushToast]);

  const exportAnnotationsMd = useCallback(
    async (allProjects: boolean) => {
      if (!allProjects && !activeProjectId) return null;
      const res = await runMutation(allProjects ? "汇总全部工程修改单" : "导出修改单给 AI", () =>
        allProjects
          ? renoblockApi.exportAllAnnotationsMd()
          : renoblockApi.exportAnnotationsMd(activeProjectId!),
      );
      if (!res) return null;
      await browserPlatform.copyText(
        `我在 Renoblock 3D 工作台导出了最新修改单，请直接读取文件：${res.filePath}\n\n${res.markdown}`,
      );
      pushToast("success", "修改单已写盘并复制给 AI", res.filePath);
      return res;
    },
    [activeProjectId, pushToast, runMutation],
  );

  const clearActiveAiBusy = useCallback(async () => {
    const pid = activeProjectIdRef.current;
    if (!pid) return;
    const res = await runMutation("解除 AI 施工锁定", () => renoblockApi.clearAiBusy(pid));
    if (!res) return;
    setAiBusyByProject((prev) => ({ ...prev, [pid]: res.aiBusy }));
    pushToast("info", "已手动解除施工保护", "现可继续编辑规则与选材设置");
  }, [pushToast, runMutation]);

  const activeAiBusy: AiBusyInfo | null =
    activeProjectId && aiBusyByProject[activeProjectId]?.active ? aiBusyByProject[activeProjectId]! : null;
  const pendingSyncChangesCount = detail?.aiSyncStatus?.pendingWebUiChangesCount ?? 0;
  const globalPacksChangedSinceAi = detail?.aiSyncStatus?.globalPacksChangedSinceAi ?? false;
  const pendingSyncSummaries = detail?.aiSyncStatus?.pendingSummaries ?? [];
  const rejectedGroupIds: readonly string[] = detail?.project.rejectedGroupIds ?? [];
  const deferredGroupIds: readonly string[] = detail?.project.deferredGroupIds ?? [];
  const temporarilyHiddenGroupIds: readonly string[] =
    detail?.project.temporarilyHiddenGroupIds !== undefined
      ? detail.project.temporarilyHiddenGroupIds
      : (detail?.project.disabledGroupIds ?? []).filter(
          (id) => !rejectedGroupIds.includes(id) && !deferredGroupIds.includes(id),
        );
  const approvalBindingStatus: ApprovalBindingStatus | null = detail?.approvalBindingStatus ?? null;
  const annotations: readonly ZoneAnnotation[] = detail?.annotations ?? detail?.project.record.annotations ?? [];
  const versionContext = useMemo<VersionContext | null>(
    () => (detail ? resolveProjectVersionContext(detail) : null),
    [detail],
  );

  // Authoritative 3-color World Availability state (RED ALWAYS overrides YELLOW/GREEN!)
  const worldAvailability = useMemo<WorldAvailabilityState | null>(() => {
    const ws = worldWriteBackStatus?.worldSource ?? null;
    const pendingTxs = worldWriteBackStatus?.pendingTransactions ?? [];
    const hasPending = Boolean(worldWriteBackStatus?.hasPendingRecovery || pendingTxs.length > 0);
    if (!activeProjectId || (!ws && !worldAvailabilityRaw)) return null;

    if (writeBackBusy) {
      if (worldAvailabilityRaw?.light === "red") return worldAvailabilityRaw;
      const dir = worldAvailabilityRaw?.worldDir ?? ws?.worldDir ?? "";
      return {
        light: "red",
        worldDir: dir,
        worldName: worldAvailabilityRaw?.worldName ?? getWorldFolderName(dir),
        ...(worldAvailabilityRaw?.dimensionId ?? ws?.dimensionId
          ? { dimensionId: worldAvailabilityRaw?.dimensionId ?? ws?.dimensionId }
          : {}),
        reasonCode: "WRITEBACK_IN_PROGRESS",
        summary: "暂勿进存档 · 正在执行直写或恢复操作",
        detail: "当前正在操作存档区域文件，完成前请勿进入 Minecraft。",
        nextAction: "请等待当前操作完成并确认绿灯后再进入存档。",
        checkedAtIso: new Date().toISOString(),
      };
    }

    if (hasPending) {
      const pendingTxIds = pendingTxs.map((tx) => tx.txId);
      const affectedRegionFiles = [...new Set(pendingTxs.map((tx) => tx.targetRegionFile).filter(Boolean))];
      if (worldAvailabilityRaw?.light === "red") {
        return {
          ...worldAvailabilityRaw,
          ...(worldAvailabilityRaw.pendingTxIds?.length
            ? {}
            : pendingTxIds.length > 0
              ? { pendingTxIds }
              : {}),
          ...(worldAvailabilityRaw.affectedRegionFiles?.length
            ? {}
            : affectedRegionFiles.length > 0
              ? { affectedRegionFiles }
              : {}),
        };
      }
      const hasManual = pendingTxs.some((tx) => tx.phase === "manual_intervention_required");
      const dir = worldAvailabilityRaw?.worldDir ?? ws?.worldDir ?? pendingTxs[0]?.worldDir ?? "";
      const dim = worldAvailabilityRaw?.dimensionId ?? ws?.dimensionId ?? pendingTxs[0]?.dimensionId;
      return {
        light: "red",
        worldDir: dir,
        worldName: worldAvailabilityRaw?.worldName ?? getWorldFolderName(dir),
        ...(dim ? { dimensionId: dim } : {}),
        reasonCode: hasManual ? "MANUAL_INTERVENTION_REQUIRED" : "PENDING_RECOVERY",
        summary: hasManual ? "待恢复 · 需要人工核对处理" : "待恢复 · 存在未完成的直写事务",
        detail: hasManual
          ? "上次直写或恢复检测到现场不一致，已保留备份与现场证据，请先核对处理后再进入 Minecraft。"
          : "检测到未完成的存档直写事务，请先在「导出」页恢复后再进入 Minecraft。",
        nextAction: "前往「导出」页查看并恢复对应中断事务。",
        ...(pendingTxIds.length > 0 ? { pendingTxIds } : {}),
        ...(affectedRegionFiles.length > 0 ? { affectedRegionFiles } : {}),
        checkedAtIso: worldAvailabilityRaw?.checkedAtIso ?? new Date().toISOString(),
      };
    }

    if (worldAvailabilityRaw) {
      return worldAvailabilityRaw;
    }

    return {
      light: "yellow",
      worldDir: ws!.worldDir,
      worldName: getWorldFolderName(ws!.worldDir),
      dimensionId: ws!.dimensionId,
      reasonCode: "WORLD_IDENTITY_UNVERIFIED",
      summary: "待确认 · 尚未核对存档状态",
      detail: "尚未取得最新的存档占用与事务核对结果，请点击「重新核对」确认后再进入存档。",
      nextAction: "点击「重新核对」刷新存档可用性状态。",
      checkedAtIso: new Date().toISOString(),
    };
  }, [activeProjectId, worldAvailabilityRaw, worldWriteBackStatus, writeBackBusy]);

  const isWholeWorld = Boolean(
    detail &&
      (detail.detail.isWholeWorld || detail.project.record.source.mode === "whole_world_ref"),
  );
  const hasActiveWindow = Boolean(!isWholeWorld || detail?.detail.hasActiveWindow);
  const isMap2DActive = Boolean(isWholeWorld && worldViewMode === "map2d");
  isMap2DActiveRef.current = isMap2DActive;

  return {
    bootLoading,
    daemonPort,
    daemonVersion,
    sseConnected,
    vanillaAssets,
    activeClients,
    globalPacks,
    globalSettings,
    fetchGlobalSettings,
    updateGlobalSettings,
    activeAiBusy,
    clearActiveAiBusy,
    pendingSyncChangesCount,
    globalPacksChangedSinceAi,
    pendingSyncSummaries,
    rejectedGroupIds,
    temporarilyHiddenGroupIds,
    deferredGroupIds,
    approvalBindingStatus,
    annotations,
    projects,
    activeProjectId,
    detail,
    detailLoading,
    sceneRevisionTick,
    baseSceneRevisionTick,
    isWholeWorld,
    hasActiveWindow,
    isMap2DActive,
    worldViewMode,
    switchWorldViewMode,
    worldMapDimension,
    selectWorldMapDimension,
    worldMapOverview,
    worldMapOverviewLoading,
    worldMapTileRevisionTick,
    world3dRadiusChunks,
    setWorld3dRadiusChunks,
    fetchWorldMapOverview,
    getSavedWorldMapCamera,
    saveWorldMapCamera,
    getSavedWorldMapMode,
    saveWorldMapMode,
    setLast3dWorldFocus,
    consumeLast3dWorldFocus,
    openWholeWorld,
    mutateWorldScope,
    loadWorldWindow,
    loadWorldWindowForIsland,
    toolMode,
    setToolMode,
    selectionSubMode,
    setSelectionSubMode,
    smartSelectKind,
    setSmartSelectKind,
    draftPurpose,
    setDraftPurpose,
    cameraMode,
    setCameraMode: changeCameraMode,
    flyPointerLocked,
    handleFlyPointerLockChange,
    flySpeed,
    setFlySpeed,
    flySprinting,
    setFlySprinting,
    renderMode,
    setRenderMode,
    hideFluids,
    setHideFluids,
    showBaseOnly,
    setShowBaseOnly,
    curtainEnabled,
    setCurtainEnabled,
    curtainRatio,
    setCurtainRatio,
    diffEnabled,
    setDiffEnabled,
    nightMixTarget,
    setNightMixTarget,
    nightTemp,
    setNightTemp,
    showLocks,
    setShowLocks,
    showDarkSpots,
    setShowDarkSpots,
    showEntities,
    setShowEntities,
    showZoneRules,
    setShowZoneRules,
    showAnnotations,
    setShowAnnotations,
    previewIter,
    setPreviewIter,
    clipMin,
    setClipMin,
    clipMax,
    setClipMax,
    clipBoundsLimit,
    boxCornerA,
    setBoxCornerA,
    boxDraft,
    setBoxDraft,
    setBoxDraftDirect,
    surfaceBaseBounds,
    surfaceDepthDirs,
    surfaceDepthPad,
    applySurfaceSelection,
    applySurfaceDepth,
    clearSelectionDraft,
    editingRuleId,
    setEditingRuleId,
    editingAnnotationId,
    setEditingAnnotationId,
    lockedBoxFace,
    setLockedBoxFace,
    hoveredBoxFace,
    setHoveredBoxFace,
    nudgeBoxDraftFace,
    ensureBoundsVisible,
    pickedInfo,
    setPickedInfo,
    hoveredRuleId,
    setHoveredRuleId,
    selectedRuleId,
    setSelectedRuleId,
    hoveredAnnotationId,
    setHoveredAnnotationId,
    selectedAnnotationId,
    setSelectedAnnotationId,
    focusBounds,
    focusLabel,
    enterXrayFocus,
    clearXrayFocus,
    highlightedGroupId,
    setHighlightedGroupId,
    highlightedGroupBounds,
    setHighlightedGroupBounds,
    clearAllZoneRules,
    createAnnotation,
    updateAnnotation,
    deleteAnnotation,
    inspectorOpen,
    setInspectorOpen,
    inspectorTab,
    setInspectorTab,
    dockOpen,
    setDockOpen,
    cutawayOpen,
    setCutawayOpen,
    helpOpen,
    setHelpOpen,
    eulaModalOpen,
    setEulaModalOpen,
    assetDownloadProgress,
    setupModalOpen,
    setSetupModalOpen,
    themeModalOpen,
    setThemeModalOpen,
    newProjectModalOpen,
    setNewProjectModalOpen,
    newProjectModalTab,
    setNewProjectModalTab,
    openNewProjectModal,
    blockingError,
    showBlockingError,
    clearBlockingError,
    lastExport,
    pendingLossyExport,
    clearPendingLossyExport,
    versionContext,
    worldWriteBackStatus,
    worldFreshness,
    worldAvailability,
    availabilityChecking,
    writeBackBusy,
    dismissedFreshnessKey,
    worldReconcilePreview,
    setWorldReconcilePreview,
    worldWriteBackPreview,
    lastWorldWriteBackReceipt,
    busyMessage,
    toasts,
    pushToast,
    dismissToast,
    pauseToast,
    resumeToast,
    selectProject,
    uploadSchematicFile,
    createProjectFromPath,
    createProjectFromWorld,
    patchActiveProject,
    toggleBlockBan,
    toggleGroupEnabled,
    decideGroup,
    enableAllGroups,
    approveDelivery,
    rollbackToIteration,
    decideActivePlan,
    cloneActiveProject,
    deleteActiveProject,
    uploadResourcePackZip,
    importResourcePackFolder,
    addGlobalPackPath,
    toggleGlobalPack,
    removeGlobalPack,
    downloadVanillaAssets,
    exportDelivery,
    dismissWorldFreshnessBanner,
    recheckWorldAvailability,
    reconcileLiveWorldSite,
    acceptLiveWorldSite,
    previewWorldWriteBack,
    commitWorldWriteBack,
    recoverWorldWriteBack,
    rollbackWorldWriteBack,
    copyChangePrompt,
    exportAnnotationsMd,
  };
}

export type WorkbenchController = ReturnType<typeof useWorkbench>;
