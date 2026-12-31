import { useCallback, useEffect, useRef, useState } from "react";
import type {
  Bounds3,
  BuildProfile,
  GlobalResourcePackEntry,
  GlobalWorkbenchSettings,
  GroupToggleState,
  ProjectEdgePolicy,
  ProjectId,
  SurvivalProgressPreset,
  Vec3,
  WorldWindowFreshnessCheck,
  WorldWriteBackPreview,
  WorldWriteBackReceipt,
  ZoneAnnotation,
  ZoneIntentRule,
} from "@renoblock/contracts";
import {
  renoblockApi,
  RevisionConflictError,
  type ActiveClientInfo,
  type AiBusyInfo,
  type ApprovalBindingStatus,
  type ExportDeliveryResponse,
  type PickVoxelInfo,
  type ProjectDetailResponse,
  type ProjectListItem,
  type VanillaAssetsStatus,
  type WorldLiveReconcileResponse,
  type WorldWriteBackStatusResponse,
} from "../client/api.js";
import { browserPlatform } from "../client/platform.js";
import type { BoxFace, SelectionSubMode, ViewportCameraMode, ViewportToolMode } from "../engine/voxelEngine.js";
import { formatMcBlockName } from "../i18n/mcLabels.js";

export type InspectorTabId = "review" | "rules" | "export";

export interface ToastNotice {
  readonly id: number;
  readonly intent: "success" | "info" | "warning" | "error";
  readonly title: string;
  readonly body?: string;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
  readonly leaving?: boolean;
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

function formatUserFacingError(raw: string): string {
  if (raw.includes("APPROVAL_BINDING_INVALID")) {
    return "当前成品或启用分组已变更，导出前请先重新点击批准当前成品。";
  }
  if (raw.includes("APPROVAL_BLOCKED_AUDIT_FAILED")) {
    return "当前成品还有未通过的体检或承诺问题，暂时无法批准交付。";
  }
  if (raw.includes("EXPORT_BLOCKED_AUDIT_FAILED")) {
    return "当前方案还有未修完的体检红灯问题，已阻止正式导出。请先在审阅栏查看并修复后再导出。";
  }
  if (raw.includes("EXPORT_FILE_EXISTS")) {
    return "目标导出文件已存在，为防覆盖原件已拦截，请换一个新的文件名再导出。";
  }
  if (raw.includes("EXPORT_PROTECTED_PATH")) {
    return "为保护原文件与存档安全，不允许写入原蓝图、工程底座或 .minecraft/saves 目录。";
  }
  if (raw.includes("EXPORT_DIAGNOSTIC_PATH_ISOLATED")) {
    return "未通过体检的诊断草稿只能保存在工程隔离导出目录内，不能写到外部路径。";
  }
  if (raw.includes("EXPORT_REPLAY_FAILED") || raw.includes("SCRIPT_INTEGRITY_MISMATCH")) {
    return "当前迭代脚本重放失败或文件已被外部改动，已阻止导出以免输出旧底稿。";
  }
  if (raw.includes("BASE_INTEGRITY_MISMATCH")) {
    return "工程底稿文件摘要与导入时不一致，请重新导入干净蓝图后再继续。";
  }
  if (raw.includes("EXPORT_REVISION_REQUIRED")) {
    return "缺少当前工程修订号，请刷新工程后再试。";
  }
  if (raw.includes("MULTI_REGION_UNSUPPORTED")) {
    return "检测到多区域蓝图，当前版本不支持自动合并多区导出；请先选择单个区域或拆分后再导入。";
  }
  if (raw.includes("Unsupported Minecraft DataVersion")) {
    return "该蓝图版本暂未通过翻新验证，当前仅支持 Java 1.21.11（DataVersion 4671）蓝图。";
  }
  return raw;
}

export function useWorkbench() {
  const [bootLoading, setBootLoading] = useState(true);
  const [daemonPort, setDaemonPort] = useState(19417);
  const [daemonVersion, setDaemonVersion] = useState("0.0.1");
  const [sseConnected, setSseConnected] = useState(false);
  const [vanillaAssets, setVanillaAssets] = useState<VanillaAssetsStatus | null>(null);
  const [activeClients, setActiveClients] = useState<readonly ActiveClientInfo[]>([]);
  const [globalPacks, setGlobalPacks] = useState<readonly GlobalResourcePackEntry[]>([]);
  const [globalSettings, setGlobalSettings] = useState<GlobalWorkbenchSettings>({
    allowAiBlueprintTextRead: false,
  });
  const [aiBusyByProject, setAiBusyByProject] = useState<Readonly<Record<string, AiBusyInfo>>>({});
  const [projects, setProjects] = useState<readonly ProjectListItem[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<ProjectId | null>(() => readHashProjectId());
  const [detail, setDetail] = useState<ProjectDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [sceneRevisionTick, setSceneRevisionTick] = useState(0);
  const [baseSceneRevisionTick, setBaseSceneRevisionTick] = useState(0);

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
  const [setupModalOpen, setSetupModalOpen] = useState(false);
  const [themeModalOpen, setThemeModalOpen] = useState(false);
  const [newProjectModalOpen, setNewProjectModalOpen] = useState(false);
  const [lastExport, setLastExport] = useState<ExportDeliveryResponse | null>(null);
  const [worldWriteBackStatus, setWorldWriteBackStatus] = useState<WorldWriteBackStatusResponse | null>(null);
  const [worldFreshness, setWorldFreshness] = useState<WorldWindowFreshnessCheck | null>(null);
  const [dismissedFreshnessKey, setDismissedFreshnessKey] = useState<string | null>(null);
  const [worldReconcilePreview, setWorldReconcilePreview] = useState<WorldLiveReconcileResponse | null>(null);
  const [worldWriteBackPreview, setWorldWriteBackPreview] = useState<WorldWriteBackPreview | null>(null);
  const [lastWorldWriteBackReceipt, setLastWorldWriteBackReceipt] = useState<WorldWriteBackReceipt | null>(null);
  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [toasts, setToasts] = useState<readonly ToastNotice[]>([]);

  const eulaPromptedOnceRef = useRef(false);
  const lastFreshnessCheckMsRef = useRef<number>(0);
  const worldHasSourceRef = useRef<boolean>(false);
  worldHasSourceRef.current = Boolean(worldWriteBackStatus?.worldSource);
  const activeProjectIdRef = useRef<ProjectId | null>(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const detailRef = useRef<ProjectDetailResponse | null>(detail);
  detailRef.current = detail;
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

  const loadProjectDetail = useCallback(
    async (pid: ProjectId, resetClip = false) => {
      const reqId = ++detailReqSeqRef.current;
      setDetailLoading(true);
      try {
        const res = await renoblockApi.getProjectDetail(pid);
        if (reqId !== detailReqSeqRef.current) return;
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
        // Passive read-only world write-back status & <0.3ms freshness check (zero background polling!)
        void renoblockApi
          .getWorldWriteBackStatus(pid)
          .then((wbStatus) => {
            if (reqId !== detailReqSeqRef.current) return;
            setWorldWriteBackStatus(wbStatus);
            setWorldFreshness(wbStatus.freshness);
            lastFreshnessCheckMsRef.current = Date.now();
          })
          .catch(() => {
            // Non-fatal for blueprint-only projects
          });
        if (resetClip) {
          setWorldWriteBackPreview(null);
          setWorldReconcilePreview(null);
          setLastWorldWriteBackReceipt(null);
          setDismissedFreshnessKey(null);
        }
      } catch (err) {
        if (reqId === detailReqSeqRef.current) {
          pushToast("error", "加载工程失败", err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (reqId === detailReqSeqRef.current) {
          setDetailLoading(false);
        }
      }
    },
    [pushToast],
  );

  // Initial bootstrap + SSE subscription
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const boot = await renoblockApi.bootstrap();
        if (!alive) return;
        setDaemonPort(boot.port);
        setDaemonVersion(boot.version);
        setVanillaAssets(boot.vanillaAssets);
        setActiveClients(boot.activeClients);
        if (boot.globalPacks) setGlobalPacks(boot.globalPacks);
        if (boot.globalSettings) setGlobalSettings(boot.globalSettings);
        if (boot.aiBusyByProject) setAiBusyByProject(boot.aiBusyByProject);
        setProjects(boot.projects);

        const hashId = readHashProjectId();
        const chosen =
          (hashId && boot.projects.some((p) => p.projectId === hashId) ? hashId : boot.projects[0]?.projectId) ?? null;
        setActiveProjectId(chosen);
        writeHashProjectId(chosen);
        if (chosen) {
          void renoblockApi.setActiveWebUiProject(chosen);
          await loadProjectDetail(chosen, true);
        }
      } catch (err) {
        if (alive) {
          pushToast("error", "无法连接 Renoblock 守护进程", err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (alive) setBootLoading(false);
      }
    })();

    const unsub = renoblockApi.subscribeEvents(
      (ev) => {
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
        if (ev.type === "packs.updated") {
          const nextPacks = ev.payload.packs as readonly GlobalResourcePackEntry[] | undefined;
          if (Array.isArray(nextPacks)) setGlobalPacks(nextPacks);
          setBaseSceneRevisionTick((n) => n + 1);
          setSceneRevisionTick((n) => n + 1);
          if (activeProjectIdRef.current) void loadProjectDetail(activeProjectIdRef.current, false);
          return;
        }
        if (ev.type === "assets.status") {
          setVanillaAssets((prev) => (prev ? { ...prev, cached: Boolean(ev.payload.cached) } : prev));
          setBaseSceneRevisionTick((n) => n + 1);
          setSceneRevisionTick((n) => n + 1);
          if (activeProjectIdRef.current) void loadProjectDetail(activeProjectIdRef.current, false);
          return;
        }
        void refreshProjectsList().then((list) => {
          const curId = activeProjectIdRef.current;
          if (ev.type === "project.deleted" && ev.projectId === curId) {
            const fallback = list[0]?.projectId ?? null;
            setActiveProjectId(fallback);
            writeHashProjectId(fallback);
            void renoblockApi.setActiveWebUiProject(fallback);
            if (fallback) void loadProjectDetail(fallback, true);
            else setDetail(null);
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
      (ok) => setSseConnected(ok),
    );

    const onHash = () => {
      const hid = readHashProjectId();
      if (hid && hid !== activeProjectIdRef.current) {
        setActiveProjectId(hid);
        void loadProjectDetail(hid, true);
      }
    };
    window.addEventListener("hashchange", onHash);
    return () => {
      alive = false;
      unsub();
      window.removeEventListener("hashchange", onHash);
    };
  }, [loadProjectDetail, pushToast, refreshProjectsList]);

  // Passive focus-time <0.3ms chunk-timestamp freshness check (ONLY active world-backed project, >=15s debounce, 0 background timers!)
  useEffect(() => {
    const onFocus = () => {
      const pid = activeProjectIdRef.current;
      if (!pid || !worldHasSourceRef.current) return;
      if (document.visibilityState && document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastFreshnessCheckMsRef.current < 15_000) return;
      lastFreshnessCheckMsRef.current = now;
      void renoblockApi
        .getWorldFreshness(pid)
        .then((fresh) => {
          if (activeProjectIdRef.current === pid) {
            setWorldFreshness(fresh);
          }
        })
        .catch(() => {});
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
    };
  }, []);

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
      setActiveProjectId(pid);
      writeHashProjectId(pid);
      void renoblockApi.setActiveWebUiProject(pid);
      await loadProjectDetail(pid, true);
    },
    [loadProjectDetail],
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
          const rawMsg = err instanceof Error ? err.message : String(err);
          pushToast("error", `${label}失败`, formatUserFacingError(rawMsg));
        }
        return null;
      } finally {
        setBusyMessage(null);
      }
    },
    [loadProjectDetail, pushToast],
  );

  const uploadSchematicFile = useCallback(
    async (fileName: string, bytes: Uint8Array, displayName?: string, buildProfile?: BuildProfile) => {
      const res = await runMutation("导入蓝图", () =>
        renoblockApi.uploadSchematic({ bytes, fileName, displayName, buildProfile }),
      );
      if (!res) return;
      await refreshProjectsList();
      const pid = res.project.record.projectId;
      setActiveProjectId(pid);
      writeHashProjectId(pid);
      void renoblockApi.setActiveWebUiProject(pid);
      await loadProjectDetail(pid, true);
      pushToast("success", "蓝图导入成功", `已创建工程「${res.project.record.displayName}」`);
    },
    [loadProjectDetail, pushToast, refreshProjectsList, runMutation],
  );

  const createProjectFromPath = useCallback(
    async (schematicPath: string, displayName?: string, buildProfile?: BuildProfile) => {
      const res = await runMutation("从路径导入蓝图", () =>
        renoblockApi.createProjectByPath({ schematicPath, displayName, buildProfile }),
      );
      if (!res) return;
      await refreshProjectsList();
      const pid = res.project.record.projectId;
      setActiveProjectId(pid);
      writeHashProjectId(pid);
      void renoblockApi.setActiveWebUiProject(pid);
      await loadProjectDetail(pid, true);
      pushToast("success", "蓝图导入成功", `已创建工程「${res.project.record.displayName}」`);
    },
    [loadProjectDetail, pushToast, refreshProjectsList, runMutation],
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

  const fetchGlobalSettings = useCallback(async (): Promise<GlobalWorkbenchSettings | null> => {
    try {
      const res = await renoblockApi.fetchGlobalSettings();
      setGlobalSettings(res);
      return res;
    } catch (err) {
      pushToast("error", "读取全局设置失败", err instanceof Error ? err.message : String(err));
      return null;
    }
  }, [pushToast]);

  const updateGlobalSettings = useCallback(
    async (patch: { readonly allowAiBlueprintTextRead: boolean }): Promise<GlobalWorkbenchSettings | null> => {
      const res = await runMutation("更新全局设置", () => renoblockApi.updateGlobalSettings(patch));
      if (!res) return null;
      setGlobalSettings(res);
      pushToast(
        "success",
        res.allowAiBlueprintTextRead
          ? "已开启：允许 AI 按需读取蓝图内文字"
          : "已关闭：禁止 AI 读取蓝图内文字",
      );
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
    setActiveProjectId(pid);
    writeHashProjectId(pid);
    void renoblockApi.setActiveWebUiProject(pid);
    await loadProjectDetail(pid, true);
    pushToast("success", "已克隆新工程", res.project.record.displayName);
  }, [loadProjectDetail, pushToast, refreshProjectsList, runMutation]);

  const deleteActiveProject = useCallback(
    async (pidToDelete?: ProjectId) => {
      const targetId = pidToDelete ?? activeProjectIdRef.current;
      if (!targetId) return;
      const res = await runMutation("删除工程", () => renoblockApi.deleteProject(targetId));
      if (!res) return;
      const list = await refreshProjectsList();
      if (targetId === activeProjectIdRef.current) {
        const nextId = list[0]?.projectId ?? null;
        setActiveProjectId(nextId);
        writeHashProjectId(nextId);
        void renoblockApi.setActiveWebUiProject(nextId);
        if (nextId) await loadProjectDetail(nextId, true);
        else setDetail(null);
      }
      pushToast("info", "已删除工程（原蓝图文件不受影响）");
    },
    [loadProjectDetail, pushToast, refreshProjectsList, runMutation],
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
      const res = await runMutation("下载原版材质（Mojang / BMCLAPI）", () =>
        renoblockApi.downloadVanillaAssets({
          versionId: detail?.project.record.versionId ?? "1.21.11",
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
    },
    [activeProjectId, detail?.project.record.versionId, loadProjectDetail, pushToast, runMutation],
  );

  const exportDelivery = useCallback(
    async (recycleFirst: boolean, outputPath?: string) => {
      if (!activeProjectId) return null;
      const expectedRevision = detail?.project.record.revision;
      const res = await runMutation("导出原位投影与净材料单", () =>
        renoblockApi.exportDelivery(activeProjectId, {
          recycleFirst,
          ...(outputPath ? { outputPath } : {}),
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        }),
      );
      if (!res) return null;
      setLastExport(res);
      pushToast("success", "导出成功", `已写出到 ${res.outputPath}`);
      return res;
    },
    [activeProjectId, detail?.project.record.revision, pushToast, runMutation],
  );

  const dismissWorldFreshnessBanner = useCallback(() => {
    if (!worldFreshness) return;
    const key = `${worldFreshness.status}:${worldFreshness.changedChunks.map((c) => `${c.cx},${c.cz}:${c.currTs}`).join("|")}`;
    setDismissedFreshnessKey(key);
  }, [worldFreshness]);

  const reconcileLiveWorldSite = useCallback(async () => {
    if (!activeProjectId) return null;
    const res = await runMutation("读取存档最新实景对账", () => renoblockApi.reconcileLiveWorld(activeProjectId));
    if (!res) return null;
    setWorldReconcilePreview(res);
    return res;
  }, [activeProjectId, runMutation]);

  const acceptLiveWorldSite = useCallback(
    async (protectMode: "advisory" | "lock") => {
      if (!activeProjectId || !worldReconcilePreview) return false;
      const res = await runMutation("将游戏内实景并入工程底稿", () =>
        renoblockApi.acceptLiveWorldEdits(activeProjectId, {
          expectedRevision: detail?.project.record.revision,
          expectedLiveSiteDigest: worldReconcilePreview.liveSiteDigest,
          positions: worldReconcilePreview.protectedHandEditPositions,
          protectMode,
        }),
      );
      if (!res) return false;
      setWorldReconcilePreview(null);
      setWorldWriteBackPreview(null);
      setDismissedFreshnessKey(null);
      await loadProjectDetail(activeProjectId, false);
      setBaseSceneRevisionTick((n) => n + 1);
      setSceneRevisionTick((n) => n + 1);
      pushToast(
        "success",
        "已同步最新存档实景",
        protectMode === "lock" ? "已并入底稿并为你的手改加上红锁。" : "已并入底稿，并会在后续提醒 AI 尊重你的手改。",
      );
      return true;
    },
    [activeProjectId, detail?.project.record.revision, loadProjectDetail, pushToast, runMutation, worldReconcilePreview],
  );

  const previewWorldWriteBack = useCallback(async () => {
    if (!activeProjectId) return null;
    const expectedRevision = detail?.project.record.revision;
    const res = await runMutation("预检单区域 .mca 直写条件", () =>
      renoblockApi.previewWorldWriteBack(activeProjectId, expectedRevision),
    );
    if (!res) return null;
    setWorldWriteBackPreview(res);
    return res;
  }, [activeProjectId, detail?.project.record.revision, runMutation]);

  const commitWorldWriteBack = useCallback(async () => {
    if (!activeProjectId || !worldWriteBackPreview?.eligible) return null;
    setBusyMessage("正在安全写入原存档（持锁约 1 秒）...");
    try {
      const receipt = await renoblockApi.commitWorldWriteBack(activeProjectId, {
        expectedRevision: worldWriteBackPreview.revision,
        expectedPreviewDigest: worldWriteBackPreview.previewDigest,
        playerConfirmedExternalBackup: true,
      });
      setLastWorldWriteBackReceipt(receipt);
      setWorldWriteBackPreview(null);
      const st = await renoblockApi.getWorldWriteBackStatus(activeProjectId);
      setWorldWriteBackStatus(st);
      setWorldFreshness(st.freshness);
      pushToast("success", "已安全写回原存档", `目标区域：${receipt.targetRegionFile}（已校验 ${receipt.untouchedChunkSlotsVerified} 个未改区块无损）`);
      return receipt;
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      if (rawMsg.includes("WORLD_IN_USE_BY_MINECRAFT")) {
        pushToast(
          "warning",
          "存档正被 Minecraft 占用",
          "请先在游戏里点「保存并退回标题画面」（无需关闭游戏），再点重试；或直接使用上方导出 .litematic 蓝图。",
        );
      } else {
        pushToast("error", "写回原存档失败", rawMsg);
      }
      return null;
    } finally {
      setBusyMessage(null);
    }
  }, [activeProjectId, pushToast, worldWriteBackPreview]);

  const recoverWorldWriteBack = useCallback(
    async (txId?: string) => {
      if (!activeProjectId) return null;
      const res = await runMutation("恢复中断的存档直写事务", () =>
        renoblockApi.recoverWorldWriteBack(activeProjectId, txId),
      );
      if (!res) return null;
      const st = await renoblockApi.getWorldWriteBackStatus(activeProjectId);
      setWorldWriteBackStatus(st);
      setWorldFreshness(st.freshness);
      pushToast("info", `事务已收口（${res.finalPhase}）`, res.note);
      return res;
    },
    [activeProjectId, pushToast, runMutation],
  );

  const rollbackWorldWriteBack = useCallback(
    async (txId: string) => {
      if (!activeProjectId) return null;
      const res = await runMutation("回滚上次存档直写", () =>
        renoblockApi.rollbackWorldWriteBack(activeProjectId, txId),
      );
      if (!res) return null;
      setLastWorldWriteBackReceipt(null);
      setWorldWriteBackPreview(null);
      const st = await renoblockApi.getWorldWriteBackStatus(activeProjectId);
      setWorldWriteBackStatus(st);
      setWorldFreshness(st.freshness);
      pushToast("success", "已完整还原写前区域文件", `已按原始哈希无损还原（${txId}）`);
      return res;
    },
    [activeProjectId, pushToast, runMutation],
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
    setupModalOpen,
    setSetupModalOpen,
    themeModalOpen,
    setThemeModalOpen,
    newProjectModalOpen,
    setNewProjectModalOpen,
    lastExport,
    worldWriteBackStatus,
    worldFreshness,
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
