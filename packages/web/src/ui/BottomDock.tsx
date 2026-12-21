import { Badge, Button, Caption1, Switch, Tooltip } from "@fluentui/react-components";
import { ArrowUndoRegular, CheckmarkCircleRegular, DismissRegular, HistoryRegular, WarningRegular } from "@fluentui/react-icons";
import { renoblockApi } from "../client/api.js";
import { t } from "../i18n/index.js";
import type { WorkbenchController } from "../state/useWorkbench.js";
import { DockSlideUp } from "./motion.js";

interface BottomDockProps {
  wb: WorkbenchController;
}

export function BottomDock({ wb }: BottomDockProps) {
  const detail = wb.detail;
  const iterations = detail?.project.iterations ?? [];
  const activeIter = detail?.project.activeIteration ?? null;
  const activeGroups = detail?.detail.activeGroups ?? [];
  const disabledSet = new Set(detail?.project.disabledGroupIds ?? []);

  return (
    <DockSlideUp visible={wb.dockOpen && detail !== null} unmountOnExit>
      <section className="rb-bottom-dock" aria-label={t("dock.title")}>
        <div className="rb-dock-header">
          <div className="rb-row">
            <HistoryRegular fontSize={15} />
            <span>{t("dock.title")}</span>
            <Badge size="small" appearance="tint" color="informative">
              {iterations.length} 轮迭代 · {activeGroups.length} 个分组
            </Badge>
          </div>
          <Button
            size="small"
            appearance="subtle"
            icon={<DismissRegular />}
            onClick={() => wb.setDockOpen(false)}
          />
        </div>

        {iterations.length === 0 ? (
          <div style={{ padding: "12px 16px" }}>
            <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>{t("dock.noIter")}</Caption1>
          </div>
        ) : (
          <div className="rb-dock-body">
            {/* Left: Horizontal Iteration Timeline */}
            <div className="rb-timeline-strip">
              <div
                className={`rb-iter-card ${wb.showBaseOnly && wb.previewIter === null ? "selected" : ""}`}
                onClick={() => {
                  wb.setPreviewIter(null);
                  wb.setCurtainEnabled(false);
                  wb.setShowBaseOnly(true);
                }}
              >
                <div className="rb-row-between">
                  <strong style={{ fontSize: 12 }}>{t("dock.base")}</strong>
                  {activeIter === null && (
                    <Badge size="small" appearance="tint" color="brand">
                      {t("dock.active")}
                    </Badge>
                  )}
                </div>
                <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
                  未修改原档（只读）
                </Caption1>
                {activeIter !== null && (
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<ArrowUndoRegular />}
                    style={{ alignSelf: "flex-start", marginTop: 2 }}
                    onClick={(e) => {
                      e.stopPropagation();
                      void wb.rollbackToIteration(0);
                    }}
                  >
                    回滚至原版
                  </Button>
                )}
              </div>

              {iterations.map((it) => {
                const isActive = it.iteration === activeIter;
                const isViewing =
                  (wb.previewIter === it.iteration) || (wb.previewIter === null && isActive && !wb.showBaseOnly);
                return (
                  <div
                    key={it.iteration}
                    className={`rb-iter-card ${isViewing ? "selected" : ""}`}
                    onClick={() => {
                      wb.setShowBaseOnly(false);
                      wb.setPreviewIter(isActive ? null : it.iteration);
                    }}
                    title={it.summary}
                  >
                    <div className="rb-row-between">
                      <strong style={{ fontSize: 12 }}>迭代 #{it.iteration}</strong>
                      <div className="rb-row">
                        {it.auditPassed ? (
                          <CheckmarkCircleRegular fontSize={14} style={{ color: "var(--colorPaletteGreenForeground1)" }} />
                        ) : (
                          <WarningRegular fontSize={14} style={{ color: "var(--colorPaletteRedForeground1)" }} />
                        )}
                        {isActive && (
                          <Badge size="small" appearance="tint" color="brand">
                            {t("dock.active")}
                          </Badge>
                        )}
                      </div>
                    </div>
                    <Caption1 style={{ color: "var(--colorNeutralForeground2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      改动 {it.totalChangedVoxels ?? 0} 格 · {it.groupIds.length} 组
                    </Caption1>
                    <Caption1 style={{ color: "var(--colorNeutralForeground3)", fontSize: 11 }}>
                      {it.client} · {it.createdAtIso ? new Date(it.createdAtIso).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) : ""}
                    </Caption1>
                    {!isActive && (
                      <Button
                        size="small"
                        appearance="subtle"
                        icon={<ArrowUndoRegular />}
                        style={{ alignSelf: "flex-start", marginTop: 2 }}
                        onClick={(e) => {
                          e.stopPropagation();
                          void wb.rollbackToIteration(it.iteration);
                        }}
                      >
                        设为生效
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Right: Live Group Toggle Chips */}
            <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
              <div className="rb-row-between">
                <Caption1 style={{ fontWeight: 600 }}>
                  {t("dock.groups")}（关闭任意分组即可实时剥离并刷新材料单）
                </Caption1>
                {disabledSet.size > 0 && (
                  <Button
                    size="small"
                    appearance="subtle"
                    onClick={() => {
                      if (!wb.activeProjectId || !detail) return;
                      void renoblockApi
                        .toggleGroup(wb.activeProjectId, {
                          enabledGroupIds: activeGroups.map((g) => g.groupId),
                          expectedRevision: detail.project.record.revision,
                        })
                        .then(() => wb.selectProject(wb.activeProjectId!))
                        .catch((err) => wb.pushToast("error", "恢复全部分组失败", err instanceof Error ? err.message : String(err)));
                    }}
                  >
                    恢复全部（已禁用 {disabledSet.size} 组）
                  </Button>
                )}
              </div>
              <div className="rb-groups-wrap">
                {activeGroups.length === 0 ? (
                  <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>当前版本暂无分组记录</Caption1>
                ) : (
                  activeGroups.map((g) => (
                    <Tooltip
                      key={g.groupId}
                      content={`分组 ${g.groupId}（含 ${g.opCount} 条写入指令）`}
                      relationship="description"
                    >
                      <div
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 4,
                          padding: "2px 8px 2px 4px",
                          borderRadius: 999,
                          border: "1px solid var(--colorNeutralStroke2)",
                          background: g.enabled ? "var(--colorNeutralBackground2)" : "var(--colorNeutralBackground4)",
                          opacity: g.enabled ? 1 : 0.65,
                        }}
                      >
                        <Switch
                          checked={g.enabled}
                          onChange={(_, d) => void wb.toggleGroupEnabled(g.groupId, d.checked)}
                          style={{ margin: 0 }}
                        />
                        <span className="rb-mono" style={{ fontSize: 11.5 }}>
                          {g.groupId}
                        </span>
                      </div>
                    </Tooltip>
                  ))
                )}
              </div>
            </div>
          </div>
        )}
      </section>
    </DockSlideUp>
  );
}
