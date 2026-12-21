import { useEffect, useMemo, useRef, useState } from "react";
import { Badge, Button, Caption1, FluentProvider, Spinner } from "@fluentui/react-components";
import { DismissRegular } from "@fluentui/react-icons";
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
              <ViewportCanvas
                wb={wb}
                effectiveColorMode={effectiveColorMode}
                reducedMotion={reducedMotion}
                viewportApiRef={viewportApiRef}
              />
              <BottomDock wb={wb} />
            </div>

            <RightInspector wb={wb} viewportApiRef={viewportApiRef} />
          </div>
        )}

        <Modals wb={wb} themeConfig={themeConfig} onUpdateThemeConfig={handleUpdateTheme} />

        {/* Subtle Busy Pill */}
        {wb.busyMessage && (
          <div
            className="rb-hud rb-row"
            style={{
              position: "fixed",
              top: 56,
              left: "50%",
              transform: "translateX(-50%)",
              zIndex: 80,
              padding: "6px 14px",
            }}
          >
            <Spinner size="tiny" />
            <Caption1>{wb.busyMessage}…</Caption1>
          </div>
        )}

        {/* Toast Notifications */}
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
