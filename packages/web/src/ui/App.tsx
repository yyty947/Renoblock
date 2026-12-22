import { useEffect, useMemo, useRef, useState } from "react";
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
import { DismissRegular, HistoryRegular } from "@fluentui/react-icons";
import { t } from "../i18n/index.js";
import { useWorkbench } from "../state/useWorkbench.js";
import {
  applySurfaceCssVars,
  buildFluentTheme,
  loadStoredThemeConfig,
  resolveEffectiveColorMode,
  resolveReducedMotion,
  saveThemeConfig,
  type ThemeConfig,
} from "../theme/themeConfig.js";
import { BottomDock } from "./BottomDock.js";
import { EmptyState } from "./EmptyState.js";
import { Modals } from "./Modals.js";
import { RightInspector } from "./RightInspector.js";
import { TopBar } from "./TopBar.js";
import { ViewportCanvas, type ViewportImperativeApi } from "./ViewportCanvas.js";

export function App() {
  const wb = useWorkbench();
  const [themeConfig, setThemeConfig] = useState<ThemeConfig>(() => loadStoredThemeConfig());
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== "undefined" ? Boolean(window.matchMedia?.("(prefers-color-scheme: dark)").matches) : false,
  );
  const [pendingRollbackIter, setPendingRollbackIter] = useState<number | null>(null);
  const viewportApiRef = useRef<ViewportImperativeApi | null>(null);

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
    applySurfaceCssVars(themeConfig, effectiveColorMode);
  }, [themeConfig, effectiveColorMode]);

  const handleUpdateTheme = (next: ThemeConfig) => {
    setThemeConfig(next);
    saveThemeConfig(next);
  };

  return (
    <FluentProvider theme={fluentTheme} style={{ width: "100%", height: "100%" }}>
      <div className="rb-shell">
        <TopBar wb={wb} />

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
              {/* Non-overlapping in-flow single-line banner for read-only historical preview */}
              {wb.previewIter !== null && wb.previewIter > 0 && (
                <div className="rb-hist-strip" role="status">
                  <div className="rb-hist-strip-text">
                    <HistoryRegular fontSize={15} style={{ flexShrink: 0 }} />
                    <span>{t("hud.histPreview", { iter: wb.previewIter })}</span>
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

              <ViewportCanvas
                wb={wb}
                effectiveColorMode={effectiveColorMode}
                reducedMotion={reducedMotion}
                viewportApiRef={viewportApiRef}
              />
              <BottomDock wb={wb} onRequestRollback={(iter) => setPendingRollbackIter(iter)} />
            </div>

            <RightInspector wb={wb} viewportApiRef={viewportApiRef} />
          </div>
        )}

        <Modals wb={wb} themeConfig={themeConfig} onUpdateThemeConfig={handleUpdateTheme} />

        {/* Rollback confirmation dialog */}
        <Dialog open={pendingRollbackIter !== null} onOpenChange={(_, d) => { if (!d.open) setPendingRollbackIter(null); }}>
          <DialogSurface className="rb-dialog-surface" style={{ maxWidth: 420 }}>
            <DialogBody>
              <DialogTitle>
                {pendingRollbackIter === 0 ? "确认回滚到原版基准？" : `确认回滚并生效迭代 #${pendingRollbackIter}？`}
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

        {/* Toast Notifications (top-right under TopBar, never covering bottom-right inspector buttons) */}
        <div className="rb-toast-stack" aria-live="polite">
          {wb.toasts.map((toast) => (
            <div key={toast.id} className="rb-toast-card">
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
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<DismissRegular />}
                  aria-label="关闭通知"
                  onClick={() => wb.dismissToast(toast.id)}
                />
              </div>
              {toast.body && (
                <Caption1 style={{ color: "var(--colorNeutralForeground2)", wordBreak: "break-all" }}>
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
