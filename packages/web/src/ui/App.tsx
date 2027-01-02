import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import {
  Badge,
  Body1,
  Button,
  Caption1,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentProvider,
  Spinner,
} from "@fluentui/react-components";
import { DismissRegular, HistoryRegular, PlugDisconnectedRegular } from "@fluentui/react-icons";
import { t } from "../i18n/index.js";
import { formatActorLabel } from "../i18n/mcLabels.js";
import { useWorkbench } from "../state/useWorkbench.js";
import {
  applySurfaceCssVars,
  buildFluentTheme,
  loadStoredPanelSizes,
  loadStoredThemeConfig,
  resolveEffectiveColorMode,
  resolveReducedMotion,
  saveStoredPanelSizes,
  saveThemeConfig,
  type StoredPanelSizes,
  type ThemeConfig,
} from "../theme/themeConfig.js";
import { BottomDock } from "./BottomDock.js";
import { EmptyState } from "./EmptyState.js";
import { Modals } from "./Modals.js";
import { RightInspector } from "./RightInspector.js";
import { TopBar } from "./TopBar.js";
import { ViewportCanvas, type ViewportImperativeApi } from "./ViewportCanvas.js";
import { WorldMapCanvas } from "./WorldMapCanvas.js";

export function App() {
  const wb = useWorkbench();
  const [themeConfig, setThemeConfig] = useState<ThemeConfig>(() => loadStoredThemeConfig());
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== "undefined" ? Boolean(window.matchMedia?.("(prefers-color-scheme: dark)").matches) : false,
  );
  const [pendingRollbackIter, setPendingRollbackIter] = useState<number | null>(null);
  const lastRollbackIterRef = useRef<number>(0);
  if (pendingRollbackIter !== null) {
    lastRollbackIterRef.current = pendingRollbackIter;
  }
  const displayRollbackIter = pendingRollbackIter ?? lastRollbackIterRef.current;
  const [panelSizes, setPanelSizes] = useState<StoredPanelSizes>(() => loadStoredPanelSizes());
  const [resizingAxis, setResizingAxis] = useState<"none" | "inspector" | "dock">("none");
  const viewportApiRef = useRef<ViewportImperativeApi | null>(null);
  const panelSizesRef = useRef(panelSizes);
  panelSizesRef.current = panelSizes;

  const resizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
    };
  }, []);

  const startResizeInspector = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    resizeCleanupRef.current?.();
    const startX = e.clientX;
    const startW = panelSizesRef.current.inspectorWidth;
    setResizingAxis("inspector");
    const onMove = (mv: PointerEvent) => {
      const maxW = Math.min(580, Math.round(window.innerWidth * 0.42));
      const nextW = Math.max(280, Math.min(maxW, Math.round(startW - (mv.clientX - startX))));
      setPanelSizes((prev) => ({ ...prev, inspectorWidth: nextW }));
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      window.removeEventListener("blur", cleanup);
      resizeCleanupRef.current = null;
      setResizingAxis("none");
      saveStoredPanelSizes(panelSizesRef.current);
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
    window.addEventListener("blur", cleanup);
  };

  const startResizeDock = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    resizeCleanupRef.current?.();
    const startY = e.clientY;
    const startH = panelSizesRef.current.dockHeight;
    setResizingAxis("dock");
    const onMove = (mv: PointerEvent) => {
      const maxH = Math.min(440, Math.round(window.innerHeight * 0.42));
      const nextH = Math.max(140, Math.min(maxH, Math.round(startH - (mv.clientY - startY))));
      setPanelSizes((prev) => ({ ...prev, dockHeight: nextH }));
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      window.removeEventListener("blur", cleanup);
      resizeCleanupRef.current = null;
      setResizingAxis("none");
      saveStoredPanelSizes(panelSizesRef.current);
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
    window.addEventListener("blur", cleanup);
  };

  const resetInspectorWidth = () => {
    const next = { ...panelSizesRef.current, inspectorWidth: 360 };
    setPanelSizes(next);
    saveStoredPanelSizes(next);
  };

  const resetDockHeight = () => {
    const next = { ...panelSizesRef.current, dockHeight: 204 };
    setPanelSizes(next);
    saveStoredPanelSizes(next);
  };

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const effectiveColorMode: "light" | "dark" =
    themeConfig.mode === "system" ? (systemDark ? "dark" : "light") : resolveEffectiveColorMode(themeConfig.mode);
  const reducedMotion = resolveReducedMotion(themeConfig);

  const fluentTheme = useMemo(
    () => buildFluentTheme(themeConfig, effectiveColorMode),
    [themeConfig, effectiveColorMode],
  );

  useEffect(() => {
    applySurfaceCssVars(themeConfig, effectiveColorMode, reducedMotion);
  }, [themeConfig, effectiveColorMode, reducedMotion]);

  const handleUpdateTheme = (next: ThemeConfig) => {
    setThemeConfig(next);
    saveThemeConfig(next);
  };

  const showHistStrip = !wb.isMap2DActive && wb.previewIter !== null && wb.previewIter > 0;
  const showAiBusyStrip = Boolean(wb.activeAiBusy?.active);
  const showSseOffline = !wb.bootLoading && !wb.sseConnected;
  const aiBusyToolLabel =
    wb.activeAiBusy?.tool === "script_apply"
      ? "编译并应用翻新脚本"
      : wb.activeAiBusy?.tool === "propose_plan"
        ? "整理并提交改建方案"
        : wb.activeAiBusy?.tool === "projects:configure"
          ? "同步工程配置"
          : "更新工程状态";

  const hasWorkspace = !wb.bootLoading && Boolean(wb.activeProjectId);
  const showDockSlot = !wb.isMap2DActive && wb.dockOpen && wb.detail !== null;
  const showInspectorSlot = !wb.isMap2DActive && wb.inspectorOpen && wb.detail !== null;
  const toastBottomPx = !hasWorkspace
    ? 24
    : (showDockSlot ? panelSizes.dockHeight : 0) + 58;

  const shellStyle = {
    "--rb-inspector-w": `${panelSizes.inspectorWidth}px`,
    "--rb-dock-h": `${panelSizes.dockHeight}px`,
    "--rb-toast-bottom": `${toastBottomPx}px`,
  } as CSSProperties;

  return (
    <FluentProvider theme={fluentTheme} style={{ width: "100%", height: "100%" }}>
      <div className={`rb-shell ${resizingAxis !== "none" ? "rb-resizing" : ""}`} style={shellStyle}>
        <TopBar wb={wb} />

        {/* Non-blocking SSE disconnect notice strip (F23!) */}
        <div className={`rb-strip-collapse ${showSseOffline ? "open" : ""}`} aria-live="polite">
          <div>
            {showSseOffline && (
              <div className="rb-hist-strip" role="status">
                <div className="rb-hist-strip-text">
                  <PlugDisconnectedRegular fontSize={15} style={{ flexShrink: 0 }} />
                  <span>与本地 Renoblock 服务实时通道暂时断开，正在自动重连…（可确认 19417 端口仍在运行）</span>
                </div>
                <Button size="small" appearance="subtle" onClick={() => window.location.reload()}>
                  立即刷新
                </Button>
              </div>
            )}
          </div>
        </div>

        {wb.bootLoading ? (
          <div className="rb-empty-stage">
            <div className="rb-row">
              <Spinner size="medium" />
              <span>正在连接 Renoblock 本地工作台…</span>
            </div>
          </div>
        ) : !wb.activeProjectId ? (
          <EmptyState wb={wb} />
        ) : (
          <div className="rb-workspace">
            <div className="rb-center-col">
              {/* Smooth collapsible in-flow AI construction guard bar (blocks config edits only; 3D viewport stays 100% live!) */}
              <div className={`rb-strip-collapse ${showAiBusyStrip ? "open" : ""}`} aria-hidden={!showAiBusyStrip}>
                <div>
                  {showAiBusyStrip && (
                    <div className="rb-ai-busy-strip" role="status">
                      <div className="rb-hist-strip-text">
                        <Spinner size="extra-tiny" />
                        <span>
                          {formatActorLabel(wb.activeAiBusy?.client)} 正在{aiBusyToolLabel}…已临时暂停配置修改防冲突（3D 旋转/漫游/拉帘不受影响）
                        </span>
                      </div>
                      <Button
                        size="small"
                        appearance="subtle"
                        style={{ whiteSpace: "nowrap", flexShrink: 0 }}
                        onClick={() => void wb.clearActiveAiBusy()}
                      >
                        强制解除
                      </Button>
                    </div>
                  )}
                </div>
              </div>

              {/* Smooth collapsible in-flow historical read-only preview bar (F10!) */}
              <div className={`rb-strip-collapse ${showHistStrip ? "open" : ""}`} aria-hidden={!showHistStrip}>
                <div>
                  {showHistStrip && (
                    <div className="rb-hist-strip" role="status">
                      <div className="rb-hist-strip-text">
                        <HistoryRegular fontSize={15} style={{ flexShrink: 0 }} />
                        <span>{t("hud.histPreview", { iter: wb.previewIter! })}</span>
                      </div>
                      <div className="rb-row" style={{ flexShrink: 0 }}>
                        <Button size="small" appearance="subtle" onClick={() => wb.setPreviewIter(null)}>
                          {t("hud.backToActive")}
                        </Button>
                        <Button
                          size="small"
                          appearance="primary"
                          onClick={() => setPendingRollbackIter(wb.previewIter)}
                        >
                          {t("hud.rollbackHere")}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {wb.isMap2DActive ? (
                <WorldMapCanvas
                  wb={wb}
                  themeConfig={themeConfig}
                  effectiveColorMode={effectiveColorMode}
                  reducedMotion={reducedMotion}
                />
              ) : (
                <ViewportCanvas
                  key={themeConfig.antialias ? "gl-aa" : "gl-noaa"}
                  wb={wb}
                  themeConfig={themeConfig}
                  effectiveColorMode={effectiveColorMode}
                  reducedMotion={reducedMotion}
                  viewportApiRef={viewportApiRef}
                />
              )}
              <div
                className={`rb-dock-slot ${showDockSlot ? "open" : ""}`}
                aria-hidden={!showDockSlot}
              >
                <div
                  className={`rb-splitter-h ${resizingAxis === "dock" ? "active" : ""}`}
                  role="separator"
                  aria-orientation="horizontal"
                  aria-label="拖拽调整底栏高度（双击恢复默认）"
                  title="上下拖拽调整底栏高度，双击恢复默认"
                  onPointerDown={startResizeDock}
                  onDoubleClick={resetDockHeight}
                />
                <BottomDock
                  wb={wb}
                  viewportApiRef={viewportApiRef}
                  onRequestRollback={(iter) => setPendingRollbackIter(iter)}
                />
              </div>
            </div>

            {/* Smooth width-animated & user-resizable Right Inspector (keyed by activeProjectId so drafts never leak!) */}
            <div
              className={`rb-inspector-slot ${showInspectorSlot ? "open" : ""}`}
              aria-hidden={!showInspectorSlot}
            >
              <div
                className={`rb-splitter-v ${resizingAxis === "inspector" ? "active" : ""}`}
                role="separator"
                aria-orientation="vertical"
                aria-label="拖拽调整右侧栏宽度（双击恢复默认）"
                title="左右拖拽调整右侧栏宽度，双击恢复默认"
                onPointerDown={startResizeInspector}
                onDoubleClick={resetInspectorWidth}
              />
              <RightInspector
                key={wb.activeProjectId ?? "none"}
                wb={wb}
                viewportApiRef={viewportApiRef}
              />
            </div>
          </div>
        )}

        <Modals wb={wb} themeConfig={themeConfig} onUpdateThemeConfig={handleUpdateTheme} />

        {/* Rollback confirmation dialog */}
        <Dialog open={pendingRollbackIter !== null} onOpenChange={(_, d) => { if (!d.open) setPendingRollbackIter(null); }}>
          <DialogSurface className="rb-dialog-surface" style={{ maxWidth: 420 }}>
            <DialogBody>
              <DialogTitle>
                {displayRollbackIter === 0 ? "确认回滚到原版基准？" : `确认回滚并生效迭代 #${displayRollbackIter}？`}
              </DialogTitle>
              <DialogContent>
                <Body1>
                  回滚后，该版本将成为当前生效成品（历史记录仍会保留，可随时再切换回来）。
                </Body1>
              </DialogContent>
              <DialogActions>
                <Button appearance="secondary" onClick={() => setPendingRollbackIter(null)}>
                  取消
                </Button>
                <Button
                  appearance="primary"
                  onClick={async () => {
                    const target = pendingRollbackIter;
                    setPendingRollbackIter(null);
                    if (target !== null) await wb.rollbackToIteration(target);
                  }}
                >
                  确认回滚
                </Button>
              </DialogActions>
            </DialogBody>
          </DialogSurface>
        </Dialog>

        {/* Top-center Toast Stack with hover-pause & Undo action support (F17 + F22!) */}
        <div className="rb-toast-stack" aria-live="polite">
          {wb.toasts.map((toast) => (
            <div
              key={toast.id}
              className={`rb-toast-card ${toast.leaving ? "leaving" : ""}`}
              onMouseEnter={() => wb.pauseToast(toast.id)}
              onMouseLeave={() => wb.resumeToast(toast.id, toast.intent)}
            >
              <div className="rb-row-between">
                <div className="rb-row">
                  <Badge
                    size="extra-small"
                    color={
                      toast.intent === "error"
                        ? "danger"
                        : toast.intent === "warning"
                          ? "warning"
                          : toast.intent === "success"
                            ? "success"
                            : "brand"
                    }
                  />
                  <strong style={{ fontSize: 12.5 }}>{toast.title}</strong>
                </div>
                <div className="rb-row" style={{ gap: 2 }}>
                  {toast.actionLabel && toast.onAction && (
                    <Button
                      size="small"
                      appearance="subtle"
                      onClick={() => {
                        toast.onAction?.();
                        wb.dismissToast(toast.id);
                      }}
                    >
                      {toast.actionLabel}
                    </Button>
                  )}
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<DismissRegular />}
                    aria-label="关闭通知"
                    onClick={() => wb.dismissToast(toast.id)}
                  />
                </div>
              </div>
              {toast.body && (
                <Caption1 style={{ color: "var(--colorNeutralForeground2)", overflowWrap: "anywhere" }}>
                  {toast.body}
                </Caption1>
              )}
            </div>
          ))}
        </div>
      </div>
    </FluentProvider>
  );
}
