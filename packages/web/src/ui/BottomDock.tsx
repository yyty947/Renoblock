import type { KeyboardEvent } from "react";
import { Badge, Button, Caption1, Tooltip } from "@fluentui/react-components";
import { ArrowUndoRegular, CheckmarkCircleRegular, DismissRegular, HistoryRegular, WarningRegular } from "@fluentui/react-icons";
import { t } from "../i18n/index.js";
import { formatActorLabel, formatGroupLabel } from "../i18n/mcLabels.js";
import type { WorkbenchController } from "../state/useWorkbench.js";
import { DockSlideUp } from "./motion.js";

interface BottomDockProps {
  wb: WorkbenchController;
  onRequestRollback: (iteration: number) => void;
}

function onCardKey(e: KeyboardEvent<HTMLElement>, action: () => void) {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    action();
  }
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
            {/* Left: Horizontal Iteration Timeline (keyboard accessible + right-edge scroll fade!) */}
            <div className="rb-timeline-strip" role="list" aria-label="历史迭代时间轴">
              <div
                role="button"
                tabIndex={0}
                className={`rb-iter-card ${wb.showBaseOnly && wb.previewIter === null ? "selected" : ""}`}
                onClick={() => {
                  wb.setPreviewIter(null);
                  wb.setCurtainEnabled(false);
                  wb.setShowBaseOnly(true);
                }}
                onKeyDown={(e) =>
                  onCardKey(e, () => {
                    wb.setPreviewIter(null);
                    wb.setCurtainEnabled(false);
                    wb.setShowBaseOnly(true);
                  })
                }
              >
                <div className="rb-row-between" style={{ minWidth: 0 }}>
                  <strong style={{ fontSize: 12.5 }}>{t("dock.base")}</strong>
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
                const selectIt = () => {
                  wb.setShowBaseOnly(false);
                  wb.setPreviewIter(isActive ? null : it.iteration);
                };
                return (
                  <div
                    key={it.iteration}
                    role="button"
                    tabIndex={0}
                    className={`rb-iter-card ${isViewing ? "selected" : ""}`}
                    onClick={selectIt}
                    onKeyDown={(e) => onCardKey(e, selectIt)}
                    title={it.summary}
                  >
                    <div className="rb-row-between" style={{ minWidth: 0 }}>
                      <strong style={{ fontSize: 12.5, whiteSpace: "nowrap" }}>迭代 #{it.iteration}</strong>
                      <div className="rb-row" style={{ flexShrink: 0, gap: 4 }}>
                        <Tooltip content={it.auditPassed ? "离线生存体检通过" : `含 ${it.newRegressionsCount} 项待修问题`} relationship="label">
                          {it.auditPassed ? (
                            <CheckmarkCircleRegular fontSize={15} style={{ color: "var(--colorPaletteGreenForeground1)" }} />
                          ) : (
                            <WarningRegular fontSize={15} style={{ color: "var(--colorPaletteRedForeground1)" }} />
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
                          display: "-webkit-box",
                          WebkitLineClamp: 2,
                          WebkitBoxOrient: "vertical",
                          overflow: "hidden",
                        }}
                      >
                        {it.summary}
                      </Caption1>
                    )}
                    <Caption1 style={{ color: "var(--colorNeutralForeground2)", fontVariantNumeric: "tabular-nums" }}>
                      改动 {it.totalChangedVoxels ?? 0} 格 · {it.groupIds.length} 组 · {formatActorLabel(it.client)}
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

            {/* Right: Compact 28px Group Toggle Chips (accessible role="switch" + Chinese labels!) */}
            <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
              <div className="rb-row-between">
                <Tooltip content="关闭任意改造分组即可实时剥离该部分效果并刷新净材料单" relationship="description">
                  <Caption1 style={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {isHistoricalPreview ? `迭代 #${wb.previewIter} 包含的分组（只读）` : t("dock.groups")}
                  </Caption1>
                </Tooltip>
                {!isHistoricalPreview && disabledSet.size > 0 && (
                  <Button size="small" appearance="subtle" onClick={() => void wb.enableAllGroups()}>
                    恢复全部（已关 {disabledSet.size} 组）
                  </Button>
                )}
              </div>

              {isHistoricalPreview && previewIterRec ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div className="rb-groups-wrap">
                    {previewIterRec.groupIds.map((gid) => (
                      <Tooltip key={gid} content={`原始分组 ID：${gid}`} relationship="label">
                        <span className="rb-lock-pill neutral">{formatGroupLabel(gid)}</span>
                      </Tooltip>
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
                    activeGroups.map((g) => {
                      const label = formatGroupLabel(g.groupId);
                      return (
                        <Tooltip
                          key={g.groupId}
                          content={`${label}（原始 ID：${g.groupId} · ${g.opCount} 条写入指令）— 点击${g.enabled ? "关闭" : "重新启用"}`}
                          relationship="description"
                        >
                          <button
                            type="button"
                            role="switch"
                            aria-checked={g.enabled}
                            aria-label={`改造分组 ${label}（${g.enabled ? "已启用" : "已关闭"}）`}
                            className={`rb-group-chip ${g.enabled ? "enabled" : "disabled"}`}
                            onClick={() => void wb.toggleGroupEnabled(g.groupId, !g.enabled)}
                          >
                            <span className="rb-group-dot" aria-hidden="true" />
                            <span>{label}</span>
                          </button>
                        </Tooltip>
                      );
                    })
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
