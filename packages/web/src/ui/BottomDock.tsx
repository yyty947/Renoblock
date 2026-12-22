import { Badge, Button, Caption1, Switch, Tooltip } from "@fluentui/react-components";
import { ArrowUndoRegular, CheckmarkCircleRegular, DismissRegular, HistoryRegular, WarningRegular } from "@fluentui/react-icons";
import { t } from "../i18n/index.js";
import { formatActorLabel } from "../i18n/mcLabels.js";
import type { WorkbenchController } from "../state/useWorkbench.js";
import { DockSlideUp } from "./motion.js";

interface BottomDockProps {
  wb: WorkbenchController;
  onRequestRollback: (iteration: number) => void;
}

export function BottomDock({ wb, onRequestRollback }: BottomDockProps) {
  const detail = wb.detail;
  const iterations = detail?.project.iterations ?? [];
  const activeIter = detail?.project.activeIteration ?? null;
  const activeGroups = detail?.detail.activeGroups ?? [];
  const disabledSet = new Set(detail?.project.disabledGroupIds ?? []);

  const isHistoricalPreview = wb.previewIter !== null && wb.previewIter > 0 && wb.previewIter !== activeIter;
  const previewIterRec = isHistoricalPreview
    ? iterations.find((it) => it.iteration === wb.previewIter)
    : undefined;

  return (
    <DockSlideUp visible={wb.dockOpen && detail !== null} unmountOnExit>
      <section className="rb-bottom-dock" aria-label={t("dock.title")}>
        <div className="rb-dock-header">
          <div className="rb-row">
            <HistoryRegular fontSize={15} />
            <span>{t("dock.title")}</span>
            <Badge size="small" appearance="tint" color="informative">
              {iterations.length} 轮迭代 · {previewIterRec ? previewIterRec.groupIds.length : activeGroups.length} 个分组
            </Badge>
          </div>
          <Button
            size="small"
            appearance="subtle"
            icon={<DismissRegular />}
            aria-label="收起底栏"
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
                <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>未修改原档（只读基准）</Caption1>
                {activeIter !== null && (
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<ArrowUndoRegular />}
                    style={{ alignSelf: "flex-start", marginTop: 2 }}
                    onClick={(e) => {
                      e.stopPropagation();
                      onRequestRollback(0);
                    }}
                  >
                    回滚至原版
                  </Button>
                )}
              </div>

              {iterations.map((it) => {
                const isActive = it.iteration === activeIter;
                const isViewing =
                  wb.previewIter === it.iteration || (wb.previewIter === null && isActive && !wb.showBaseOnly);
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
                        <Tooltip content={it.auditPassed ? "离线生存体检通过" : `含 ${it.newRegressionsCount} 项待修问题`} relationship="label">
                          {it.auditPassed ? (
                            <CheckmarkCircleRegular fontSize={14} style={{ color: "var(--colorPaletteGreenForeground1)" }} />
                          ) : (
                            <WarningRegular fontSize={14} style={{ color: "var(--colorPaletteRedForeground1)" }} />
                          )}
                        </Tooltip>
                        {isActive && (
                          <Badge size="small" appearance="tint" color="brand">
                            {t("dock.active")}
                          </Badge>
                        )}
                      </div>
                    </div>
                    {it.summary && (
                      <Caption1
                        style={{
                          color: "var(--colorNeutralForeground1)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {it.summary}
                      </Caption1>
                    )}
                    <Caption1 style={{ color: "var(--colorNeutralForeground2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      改动 {it.totalChangedVoxels ?? 0} 格 · {it.groupIds.length} 组
                    </Caption1>
                    <Caption1 style={{ color: "var(--colorNeutralForeground3)", fontSize: 11 }}>
                      {formatActorLabel(it.client)} ·{" "}
                      {it.createdAtIso
                        ? new Date(it.createdAtIso).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
                        : ""}
                    </Caption1>
                    {!isActive && (
                      <Button
                        size="small"
                        appearance="subtle"
                        icon={<ArrowUndoRegular />}
                        style={{ alignSelf: "flex-start", marginTop: 2 }}
                        onClick={(e) => {
                          e.stopPropagation();
                          onRequestRollback(it.iteration);
                        }}
                      >
                        设为生效
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Right: Live Group Toggle Chips (or read-only groups during historical preview) */}
            <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
              <div className="rb-row-between">
                <Tooltip content="关闭任意分组即可实时剥离该部分翻新效果并刷新材料单" relationship="description">
                  <Caption1 style={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {isHistoricalPreview ? `迭代 #${wb.previewIter} 包含的分组（只读）` : t("dock.groups")}
                  </Caption1>
                </Tooltip>
                {!isHistoricalPreview && disabledSet.size > 0 && (
                  <Button
                    size="small"
                    appearance="subtle"
                    onClick={() => void wb.enableAllGroups()}
                  >
                    恢复全部（已关 {disabledSet.size} 组）
                  </Button>
                )}
              </div>

              {isHistoricalPreview && previewIterRec ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div className="rb-groups-wrap">
                    {previewIterRec.groupIds.map((gid) => (
                      <Badge key={gid} size="medium" appearance="outline" className="rb-mono">
                        {gid}
                      </Badge>
                    ))}
                  </div>
                  <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                    只读回看态：点上方「回滚到此版」生效后，即可单独开关每个分组
                  </Caption1>
                </div>
              ) : (
                <div className="rb-groups-wrap">
                  {activeGroups.length === 0 ? (
                    <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                      当前生效为原版基准，点左侧任意迭代卡片可查看或设为生效
                    </Caption1>
                  ) : (
                    activeGroups.map((g) => (
                      <Tooltip
                        key={g.groupId}
                        content={`分组 ${g.groupId}（含 ${g.opCount} 条写入指令），关闭可单独撤回该部分`}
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
                            background: g.enabled ? "var(--colorNeutralBackground1)" : "var(--colorNeutralBackground4)",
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
              )}
            </div>
          </div>
        )}
      </section>
    </DockSlideUp>
  );
}
