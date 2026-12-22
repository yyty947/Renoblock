import { useCallback, useEffect, useRef, useState } from "react";
import type {
  Bounds3,
  BuildProfile,
  ProjectEdgePolicy,
  ProjectId,
  SurvivalProgressPreset,
  Vec3,
  ZoneIntentRule,
} from "@renoblock/contracts";
import {
  renoblockApi,
  RevisionConflictError,
  type ActiveClientInfo,
  type ExportDeliveryResponse,
  type PickVoxelInfo,
  type ProjectDetailResponse,
  type ProjectListItem,
  type VanillaAssetsStatus,
} from "../client/api.js";
import { browserPlatform } from "../client/platform.js";
import type { BoxFace, ViewportToolMode } from "../engine/voxelEngine.js";

export type InspectorTabId = "review" | "rules" | "export";

export interface ToastNotice {
  readonly id: number;
  readonly intent: "success" | "info" | "warning" | "error";
  readonly title: string;
  readonly body?: string;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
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

export function useWorkbench() {
  const [bootLoading, setBootLoading] = useState(true);
  const [daemonPort, setDaemonPort] = useState(19417);
  const [daemonVersion, setDaemonVersion] = useState("0.0.1");
  const [sseConnected, setSseConnected] = useState(false);
  const [vanillaAssets, setVanillaAssets] = useState<VanillaAssetsStatus | null>(null);
  const [activeClients, setActiveClients] = useState<readonly ActiveClientInfo[]>([]);
  const [projects, setProjects] = useState<readonly ProjectListItem[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<ProjectId | null>(() => readHashProjectId());
  const [detail, setDetail] = useState<ProjectDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [sceneRevisionTick, setSceneRevisionTick] = useState(0);

  // Viewport controls
  const [toolMode, setToolMode] = useState<ViewportToolMode>("browse");
  const [renderMode, setRenderMode] = useState<"textured" | "manmade" | "clay">("textured");
  const [hideFluids, setHideFluids] = useState(false);
  const [showBaseOnly, setShowBaseOnly] = useState(false);
  const [curtainEnabled, setCurtainEnabled] = useState(false);
  const [curtainRatio, setCurtainRatio] = useState(0.5);
  const [diffEnabled, setDiffEnabled] = useState(false);
  const [nightMixTarget, setNightMixTarget] = useState(0);
  const [showLocks, setShowLocks] = useState(false);
  const [showDarkSpots, setShowDarkSpots] = useState(false);
  const [showEntities, setShowEntities] = useState(true);
  const [previewIter, setPreviewIter] = useState<number | null>(null);
  const [clipMin, setClipMin] = useState<Vec3>({ x: 0, y: 0, z: 0 });
  const [clipMax, setClipMax] = useState<Vec3>({ x: 64, y: 64, z: 64 });
  const [clipBoundsLimit, setClipBoundsLimit] = useState<Bounds3>({
    min: { x: 0, y: 0, z: 0 },
    max: { x: 64, y: 64, z: 64 },
  });

  // Selection & rules interaction
  const [boxCornerA, setBoxCornerA] = useState<Vec3 | null>(null);
  const [boxDraft, setBoxDraft] = useState<Bounds3 | null>(null);
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [lockedBoxFace, setLockedBoxFace] = useState<BoxFace | null>(null);
  const [hoveredBoxFace, setHoveredBoxFace] = useState<BoxFace | null>(null);
  const [pickedInfo, setPickedInfo] = useState<PickVoxelInfo | null>(null);
  const [hoveredRuleId, setHoveredRuleId] = useState<string | null>(null);
  const [selectedRuleId, setSelectedRuleId] = useState<string | null>(null);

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
  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [toasts, setToasts] = useState<readonly ToastNotice[]>([]);

  const eulaPromptedOnceRef = useRef(false);
  const activeProjectIdRef = useRef<ProjectId | null>(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const toastSeqRef = useRef(1);
  const toastTimersRef = useRef<Map<number, number>>(new Map());

  const dismissToast = useCallback((id: number) => {
    const tid = toastTimersRef.current.get(id);
    if (tid !== undefined) {
      window.clearTimeout(tid);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const scheduleToastDismiss = useCallback(
    (id: number, delayMs: number) => {
      const prev = toastTimersRef.current.get(id);
      if (prev !== undefined) window.clearTimeout(prev);
      const tid = window.setTimeout(() => {
        toastTimersRef.current.delete(id);
        setToasts((list) => list.filter((item) => item.id !== id));
      }, delayMs);
      toastTimersRef.current.set(id, tid);
    },
    [],
  );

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
    ) => {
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
      const ms = action ? 7000 : intent === "error" || intent === "warning" ? 8000 : 4200;
      scheduleToastDismiss(id, ms);
    },
    [scheduleToastDismiss],
  );

  const refreshProjectsList = useCallback(async (): Promise<readonly ProjectListItem[]> => {
    const list = await renoblockApi.listProjects();
    setProjects(list);
    return list;
  }, []);

  const loadProjectDetail = useCallback(
    async (pid: ProjectId, resetClip = false) => {
      setDetailLoading(true);
      try {
        const res = await renoblockApi.getProjectDetail(pid);
        setDetail(res);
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
          setEditingRuleId(null);
          setLockedBoxFace(null);
          setHoveredBoxFace(null);
          setPickedInfo(null);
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
      } catch (err) {
        pushToast("error", "加载工程失败", err instanceof Error ? err.message : String(err));
      } finally {
        setDetailLoading(false);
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
        setProjects(boot.projects);

        const hashId = readHashProjectId();
        const chosen =
          (hashId && boot.projects.some((p) => p.projectId === hashId) ? hashId : boot.projects[0]?.projectId) ?? null;
        setActiveProjectId(chosen);
        writeHashProjectId(chosen);
        if (chosen) {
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
        if (ev.event === "client.seen") {
          const client = String(ev.payload.client ?? "unknown");
          setActiveClients((prev) => {
            const others = prev.filter((c) => c.client !== client);
            return [{ client, lastSeenIso: ev.timestampIso, projectId: ev.projectId }, ...others].slice(0, 6);
          });
          return;
        }
        void refreshProjectsList().then((list) => {
          const curId = activeProjectIdRef.current;
          if (ev.event === "project.deleted" && ev.projectId === curId) {
            const fallback = list[0]?.projectId ?? null;
            setActiveProjectId(fallback);
            writeHashProjectId(fallback);
            if (fallback) void loadProjectDetail(fallback, true);
            else setDetail(null);
            return;
          }
          if (curId && (!ev.projectId || ev.projectId === curId)) {
            void loadProjectDetail(curId, false);
            setSceneRevisionTick((n) => n + 1);
            if (ev.event === "iteration.applied") {
              setPreviewIter(null);
              setShowBaseOnly(false);
              setDockOpen(true);
              pushToast("success", "收到 AI 新一轮翻新成果", `已自动刷新 3D 场景与体检结果`);
            } else if (ev.event === "plan.proposed") {
              setInspectorOpen(true);
              setInspectorTab("review");
              pushToast("info", "外部 AI 提交了改建方案", "可在右侧「审阅与方案」查看并审批");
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

  // Global keyboard shortcuts (P0 F18 fix: NEVER hijacks focused interactive controls or open dialogs!)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target) {
        if (target.isContentEditable) return;
        const interactive = target.closest(
          'input, textarea, select, button, a, [role="button"], [role="switch"], [role="checkbox"], [role="radio"], [role="tab"], [role="combobox"], [role="menuitem"], [role="slider"]',
        );
        if (interactive) return;
      }
      // Never intercept keys while any modal dialog is open
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;

      const key = e.key.toLowerCase();
      if (e.key === "1") {
        setToolMode("browse");
      } else if (e.key === "2") {
        setToolMode("box");
      } else if (e.key === "3") {
        setToolMode("eyedropper");
      } else if (e.key === "Escape") {
        setBoxCornerA(null);
        setBoxDraft(null);
        setEditingRuleId(null);
        setLockedBoxFace(null);
        setHelpOpen(false);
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
  }, [detail?.detail.hasActiveIteration, previewIter]);

  const nudgeBoxDraftFace = useCallback((face: BoxFace, outwardDelta: number) => {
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
          pushToast("error", `${label}失败`, err instanceof Error ? err.message : String(err));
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
        survivalFilter?: { enabled?: boolean; preset?: SurvivalProgressPreset; bannedBlockIds?: readonly string[] };
        edgePolicy?: ProjectEdgePolicy;
        requireWebUiApproval?: boolean;
      },
      successTitle?: string,
      triggerSceneReload = false,
    ) => {
      if (!activeProjectId || !detail) return false;
      const res = await runMutation("保存工程设置", () =>
        renoblockApi.patchProject(activeProjectId, {
          expectedRevision: detail.project.record.revision,
          ...patch,
        }),
      );
      if (!res) return false;
      await Promise.all([refreshProjectsList(), loadProjectDetail(activeProjectId, false)]);
      if (triggerSceneReload) setSceneRevisionTick((n) => n + 1);
      if (successTitle) pushToast("success", successTitle);
      return true;
    },
    [activeProjectId, detail, loadProjectDetail, pushToast, refreshProjectsList, runMutation],
  );

  const toggleBlockBan = useCallback(
    async (blockId: string) => {
      if (!detail) return;
      const cur = detail.project.record.survivalFilter.bannedBlockIds;
      const exists = cur.includes(blockId);
      const next = exists ? cur.filter((b) => b !== blockId) : [...cur, blockId];
      const ok = await patchActiveProject(
        { survivalFilter: { bannedBlockIds: next } },
        exists ? `已移出禁用列表：${blockId}` : `已拉黑方块：${blockId}`,
      );
      if (ok && pickedInfo && pickedInfo.blockId === blockId) {
        setPickedInfo({ ...pickedInfo, isBanned: !exists });
      }
    },
    [detail, patchActiveProject, pickedInfo],
  );

  const toggleGroupEnabled = useCallback(
    async (groupId: string, enabled: boolean) => {
      if (!activeProjectId || !detail) return;
      const res = await runMutation("切换改造分组", () =>
        renoblockApi.toggleGroup(activeProjectId, {
          groupId,
          enabled,
          expectedRevision: detail.project.record.revision,
        }),
      );
      if (!res) return;
      setPreviewIter(null);
      await loadProjectDetail(activeProjectId, false);
      setSceneRevisionTick((n) => n + 1);
    },
    [activeProjectId, detail, loadProjectDetail, runMutation],
  );

  const enableAllGroups = useCallback(async () => {
    if (!activeProjectId || !detail) return;
    const allIds = detail.detail.activeGroups.map((g) => g.groupId);
    const res = await runMutation("恢复全部分组", () =>
      renoblockApi.toggleGroup(activeProjectId, {
        enabledGroupIds: allIds,
        expectedRevision: detail.project.record.revision,
      }),
    );
    if (!res) return;
    setPreviewIter(null);
    await loadProjectDetail(activeProjectId, false);
    setSceneRevisionTick((n) => n + 1);
    pushToast("success", "已恢复启用全部分组");
  }, [activeProjectId, detail, loadProjectDetail, pushToast, runMutation]);

  const rollbackToIteration = useCallback(
    async (iteration: number) => {
      if (!activeProjectId || !detail) return;
      const res = await runMutation(`回滚到迭代 #${iteration}`, () =>
        renoblockApi.rollbackIteration(activeProjectId, iteration, detail.project.record.revision),
      );
      if (!res) return;
      setPreviewIter(null);
      setShowBaseOnly(iteration === 0);
      await Promise.all([refreshProjectsList(), loadProjectDetail(activeProjectId, false)]);
      setSceneRevisionTick((n) => n + 1);
      pushToast("success", iteration === 0 ? "已回滚到原版基准" : `已回滚并生效迭代 #${iteration}`);
    },
    [activeProjectId, detail, loadProjectDetail, pushToast, refreshProjectsList, runMutation],
  );

  const decideActivePlan = useCallback(
    async (decision: "approved" | "changes_requested", feedback?: string) => {
      if (!activeProjectId || !detail?.activePlan) return;
      const res = await runMutation(decision === "approved" ? "批准改建方案" : "退回修改方案", () =>
        renoblockApi.decidePlan(activeProjectId, detail.activePlan!.planId, decision, feedback),
      );
      if (!res) return;
      await loadProjectDetail(activeProjectId, false);
      pushToast("success", decision === "approved" ? "已批准方案，AI 可按此继续施工" : "已退回修改意见");
    },
    [activeProjectId, detail, loadProjectDetail, pushToast, runMutation],
  );

  const cloneActiveProject = useCallback(async () => {
    if (!activeProjectId) return;
    const res = await runMutation("克隆工程副本", () => renoblockApi.cloneProject(activeProjectId));
    if (!res) return;
    await refreshProjectsList();
    const pid = res.project.record.projectId;
    setActiveProjectId(pid);
    writeHashProjectId(pid);
    await loadProjectDetail(pid, true);
    pushToast("success", "已克隆新工程", res.project.record.displayName);
  }, [activeProjectId, loadProjectDetail, pushToast, refreshProjectsList, runMutation]);

  const deleteActiveProject = useCallback(
    async (pidToDelete?: ProjectId) => {
      const targetId = pidToDelete ?? activeProjectId;
      if (!targetId) return;
      const res = await runMutation("删除工程", () => renoblockApi.deleteProject(targetId));
      if (!res) return;
      const list = await refreshProjectsList();
      if (targetId === activeProjectId) {
        const nextId = list[0]?.projectId ?? null;
        setActiveProjectId(nextId);
        writeHashProjectId(nextId);
        if (nextId) await loadProjectDetail(nextId, true);
        else setDetail(null);
      }
      pushToast("info", "已删除工程（原蓝图文件不受影响）");
    },
    [activeProjectId, loadProjectDetail, pushToast, refreshProjectsList, runMutation],
  );

  const uploadResourcePackZip = useCallback(
    async (fileName: string, bytes: Uint8Array) => {
      if (!activeProjectId || !detail) return;
      const res = await runMutation("加载自定义资源包", () =>
        renoblockApi.uploadResourcePack(activeProjectId, {
          bytes,
          fileName,
          expectedRevision: detail.project.record.revision,
        }),
      );
      if (!res) return;
      await loadProjectDetail(activeProjectId, false);
      setSceneRevisionTick((n) => n + 1);
      pushToast("success", "自定义资源包已生效", fileName);
    },
    [activeProjectId, detail, loadProjectDetail, pushToast, runMutation],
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
      if (activeProjectId) {
        await loadProjectDetail(activeProjectId, false);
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
      const res = await runMutation("导出原位投影与净材料单", () =>
        renoblockApi.exportDelivery(activeProjectId, { recycleFirst, ...(outputPath ? { outputPath } : {}) }),
      );
      if (!res) return null;
      setLastExport(res);
      pushToast("success", "导出成功", `已写出到 ${res.outputPath}`);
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
      lines.push(
        `- 生存选材预设：${r.survivalFilter.preset}${r.survivalFilter.bannedBlockIds.length > 0 ? `，拉黑方块：${r.survivalFilter.bannedBlockIds.join(", ")}` : ""}`,
      );
    }
    if (r.zoneRules.length > 0) {
      lines.push(`- 3D 区域规则（共 ${r.zoneRules.length} 条）：`);
      for (const z of r.zoneRules) {
        const box = z.bounds
          ? `[${z.bounds.min.x}..${z.bounds.max.x}, Y=${z.bounds.min.y}..${z.bounds.max.y}, ${z.bounds.min.z}..${z.bounds.max.z}]`
          : z.clusterId ?? "全区";
        lines.push(`  * [${z.intensity}] ${z.label} ${box}${z.note ? ` — ${z.note}` : ""}`);
      }
    }
    const ok = await browserPlatform.copyText(lines.join("\n"));
    pushToast(ok ? "success" : "warning", ok ? "已复制变更提示到剪贴板" : "复制失败，请手动复制");
  }, [detail, pushToast]);

  const exportAnnotationsMd = useCallback(
    async (allProjects: boolean) => {
      if (!allProjects && !activeProjectId) return null;
      const res = await runMutation(allProjects ? "汇总全部工程批注" : "一键交卷写入批注文件", () =>
        allProjects
          ? renoblockApi.exportAllAnnotationsMd()
          : renoblockApi.exportAnnotationsMd(activeProjectId!),
      );
      if (!res) return null;
      await browserPlatform.copyText(
        `我在 Renoblock 3D 工作台导出了最新批注交卷单，请直接读取文件：${res.filePath}\n\n${res.markdown}`,
      );
      pushToast("success", "一键交卷完成（已写盘并复制给 AI）", res.filePath);
      return res;
    },
    [activeProjectId, pushToast, runMutation],
  );

  return {
    bootLoading,
    daemonPort,
    daemonVersion,
    sseConnected,
    vanillaAssets,
    activeClients,
    projects,
    activeProjectId,
    detail,
    detailLoading,
    sceneRevisionTick,
    toolMode,
    setToolMode,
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
    showLocks,
    setShowLocks,
    showDarkSpots,
    setShowDarkSpots,
    showEntities,
    setShowEntities,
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
    editingRuleId,
    setEditingRuleId,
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
    enableAllGroups,
    rollbackToIteration,
    decideActivePlan,
    cloneActiveProject,
    deleteActiveProject,
    uploadResourcePackZip,
    downloadVanillaAssets,
    exportDelivery,
    copyChangePrompt,
    exportAnnotationsMd,
  };
}

export type WorkbenchController = ReturnType<typeof useWorkbench>;
