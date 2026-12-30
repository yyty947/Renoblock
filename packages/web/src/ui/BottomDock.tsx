import { useMemo, type KeyboardEvent } from "react";
import { Badge, Button, Caption1, Tooltip } from "@fluentui/react-components";
import {
  ArrowUndoRegular,
  CheckmarkCircleRegular,
  DismissRegular,
  HistoryRegular,
  ProhibitedRegular,
  WarningRegular,
} from "@fluentui/react-icons";
import { t } from "../i18n/index.js";
import { formatActorLabel, formatGroupLabel } from "../i18n/mcLabels.js";
import type { WorkbenchController } from "../state/useWorkbench.js";
import type { ViewportImperativeApi } from "./ViewportCanvas.js";

interface BottomDockProps {
  wb: WorkbenchController;
  viewportApiRef: React.MutableRefObject<ViewportImperativeApi | null>;
  onRequestRollback: (iteration: number) => void;
}

function onCardKey(e: KeyboardEvent<HTMLElement>, action: () => void) {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    action();
  }
}

export function BottomDock({ wb, viewportApiRef, onRequestRollback }: BottomDockProps) {
  const detail = wb.detail;
  const iterations = detail?.project.iterations ?? [];
  const activeIter = detail?.project.activeIteration ?? null;
  const activeGroups = detail?.detail.activeGroups ?? [];
  const rejectedSet = new Set(wb.rejectedGroupIds);
  const tempHiddenSet = new Set(wb.temporarilyHiddenGroupIds);
  const deferredSet = new Set(wb.deferredGroupIds);
  const activeTempHiddenCount = activeGroups.filter(
    (g) => g.state === "temporarily_hidden" || (!rejectedSet.has(g.groupId) && !deferredSet.has(g.groupId) && tempHiddenSet.has(g.groupId)),
  ).length;

  // Merge Chinese descriptions from activePlan.plannedGroups so BottomDock is the single unified Outliner!
  const planDescByGroup = useMemo(() => {
    const m = new Map<string, string>();
    for (const pg of detail?.activePlan?.plannedGroups ?? []) {
      m.set(pg.groupId, pg.description);
    }
    return m;
  }, [detail?.activePlan?.plannedGroups]);

  if (!detail) return null;

  const isHistoricalPreview = wb.previewIter !== null && wb.previewIter > 0 && wb.previewIter !== activeIter;
  const isAiBusy = Boolean(wb.activeAiBusy?.active);
  const previewIterRec = isHistoricalPreview
    ? iterations.find((it) => it.iteration === wb.previewIter)
    : undefined;

  return (
    <section className="rb-bottom-dock" aria-label={t("dock.title")}>
      <div className="rb-dock-header">
        <div className="rb-row">
          <HistoryRegular fontSize={15} />
          <span>{t("dock.title")}</span>
          <Badge size="small" appearance="tint" color="informative">
            {iterations.length} 轮版本 · {previewIterRec ? previewIterRec.groupIds.length : activeGroups.length} 个分组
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
          <div className="rb-timeline-strip" role="list" aria-label="历史版本时间轴">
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
                  disabled={isAiBusy}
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
                    <strong style={{ fontSize: 12.5, whiteSpace: "nowrap" }}>版本 #{it.iteration}</strong>
                    <div className="rb-row" style={{ flexShrink: 0, gap: 4 }}>
                      <Tooltip content={it.auditPassed ? "建筑与生存检查通过" : `含 ${it.newRegressionsCount} 项待修问题`} relationship="label">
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
                      disabled={isAiBusy}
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

          {/* Right: Unified Group Outliner (Left-click toggle visibility + export; Right-click 3D highlight & focus; Hover rich desc!) */}
          <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
            <div className="rb-row-between">
              <Tooltip content="左键：即时从 3D 预览和最终导出中开启/剥离该组；右键：在 3D 中透视高亮该组改造区域" relationship="description">
                <Caption1 style={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {isHistoricalPreview ? `版本 #${wb.previewIter} 包含的分组（只读）` : t("dock.groups")}
                </Caption1>
              </Tooltip>
              {!isHistoricalPreview && activeTempHiddenCount > 0 && (
                <Tooltip content="仅恢复临时隐藏的分组，不会恢复已永久否决的分组" relationship="description">
                  <Button size="small" appearance="subtle" disabled={isAiBusy} onClick={() => void wb.enableAllGroups()}>
                    全部启用（隐藏 {activeTempHiddenCount} 组）
                  </Button>
                </Tooltip>
              )}
            </div>

            {isHistoricalPreview && previewIterRec ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <div className="rb-groups-wrap">
                  {previewIterRec.groupIds.map((gid) => {
                    const desc = planDescByGroup.get(gid);
                    return (
                      <Tooltip
                        key={gid}
                        content={desc ? `${formatGroupLabel(gid)}：${desc}` : `分组：${formatGroupLabel(gid)}（${gid}）`}
                        relationship="description"
                      >
                        <span className="rb-lock-pill neutral">{formatGroupLabel(gid)}</span>
                      </Tooltip>
                    );
                  })}
                </div>
                <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                  只读回看态：点上方「回滚到此版」生效后，即可单独开关与定位每个分组
                </Caption1>
              </div>
            ) : (
              <div className="rb-groups-wrap">
                {activeGroups.length === 0 ? (
                  <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                    当前生效为原版基准，点左侧任意版本卡片可查看或设为生效
                  </Caption1>
                ) : (
                  activeGroups.map((g) => {
                    const label = formatGroupLabel(g.groupId);
                    const desc = planDescByGroup.get(g.groupId);
                    const isHighlighted = wb.highlightedGroupId === g.groupId;
                    const isRejected = g.state === "permanently_rejected" || rejectedSet.has(g.groupId);
                    const isDeferred = !isRejected && (g.state === "deferred" || deferredSet.has(g.groupId));
                    const statusLabel = isRejected
                      ? "已永久否决（不导出，需手动点「恢复」）"
                      : isDeferred
                        ? "已延后（暂不导出）"
                        : g.enabled
                          ? "已包含在预览与导出中"
                          : "已临时隐藏（本次不导出）";
                    const tip = [
                      `${label}${desc ? `：${desc}` : ""}`,
                      `改写 ${g.opCount} 条 · ${statusLabel}`,
                      isRejected
                        ? g.bounds
                          ? "右键 3D 高亮定位 · 点右侧「恢复」可重新启用"
                          : "点右侧「恢复」可重新启用"
                        : g.bounds
                          ? "左键临时显隐 · 右键 3D 高亮定位 · 点右侧按钮永久否决"
                          : "左键临时显隐 · 点右侧按钮永久否决",
                    ].join("\n");

                    const chipStyle = isRejected
                      ? {
                          borderColor: "var(--colorPaletteRedBorderActive)",
                          background: "var(--rb-lock-red-bg)",
                          color: "var(--rb-lock-red-fg)",
                          opacity: 1,
                          borderTopRightRadius: 0,
                          borderBottomRightRadius: 0,
                        }
                      : {
                          ...(isHighlighted
                            ? { borderColor: "var(--colorBrandStroke1)", background: "var(--colorBrandBackground2)" }
                            : {}),
                          borderTopRightRadius: 0,
                          borderBottomRightRadius: 0,
                        };

                    return (
                      <div key={g.groupId} style={{ display: "inline-flex", alignItems: "center" }}>
                        <Tooltip content={tip} relationship="description">
                          <button
                            type="button"
                            role="switch"
                            aria-checked={g.enabled}
                            aria-label={`改造分组 ${label}（${statusLabel}）`}
                            className={`rb-group-chip ${g.enabled ? "enabled" : "disabled"}`}
                            style={chipStyle}
                            onMouseEnter={() => {
                              if (g.bounds) wb.setHighlightedGroupBounds(g.bounds);
                            }}
                            onMouseLeave={() => {
                              if (!isHighlighted) wb.setHighlightedGroupBounds(null);
                            }}
                            onClick={() => {
                              if (isAiBusy) return;
                              void wb.toggleGroupEnabled(g.groupId, !g.enabled);
                            }}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              if (!g.bounds) {
                                wb.pushToast("info", `分组「${label}」当前没有可定位的空间方块`);
                                return;
                              }
                              if (isHighlighted) {
                                wb.setHighlightedGroupId(null);
                                wb.setHighlightedGroupBounds(null);
                                wb.clearXrayFocus();
                              } else {
                                wb.setHighlightedGroupId(g.groupId);
                                wb.setHighlightedGroupBounds(g.bounds);
                                wb.enterXrayFocus(g.bounds, `分组：${label}`);
                                viewportApiRef.current?.flyToBounds(g.bounds);
                              }
                            }}
                          >
                            <span
                              className="rb-group-dot"
                              aria-hidden="true"
                              style={isRejected ? { background: "var(--rb-lock-red-fg)" } : undefined}
                            />
                            <span style={isRejected ? { textDecoration: "line-through" } : undefined}>{label}</span>
                            {isRejected && (
                              <span
                                style={{
                                  fontSize: 10.5,
                                  fontWeight: 600,
                                  padding: "0 4px",
                                  borderRadius: "var(--borderRadiusSmall)",
                                  background: "var(--colorNeutralBackground1)",
                                  color: "var(--rb-lock-red-fg)",
                                }}
                              >
                                已否决
                              </span>
                            )}
                          </button>
                        </Tooltip>
                        {isRejected ? (
                          <Tooltip content={`确认恢复已永久否决的分组「${label}」`} relationship="label">
                            <button
                              type="button"
                              disabled={isAiBusy}
                              aria-label={`恢复分组 ${label}`}
                              className="rb-group-chip"
                              style={{
                                borderTopLeftRadius: 0,
                                borderBottomLeftRadius: 0,
                                borderLeft: "none",
                                borderColor: "var(--colorPaletteRedBorderActive)",
                                background: "var(--colorNeutralBackground1)",
                                color: "var(--colorBrandForeground1)",
                                padding: "0 7px",
                                fontWeight: 600,
                              }}
                              onClick={() => {
                                if (isAiBusy) return;
                                void wb.decideGroup(g.groupId, "enabled");
                              }}
                            >
                              恢复
                            </button>
                          </Tooltip>
                        ) : (
                          <Tooltip content={`永久否决分组「${label}」（不包含在导出中，「全部启用」不会恢复）`} relationship="label">
                            <button
                              type="button"
                              disabled={isAiBusy}
                              aria-label={`永久否决分组 ${label}`}
                              className="rb-group-chip"
                              style={{
                                borderTopLeftRadius: 0,
                                borderBottomLeftRadius: 0,
                                borderLeft: "none",
                                padding: "0 6px",
                                color: "var(--colorNeutralForeground3)",
                              }}
                              onClick={() => {
                                if (isAiBusy) return;
                                void wb.decideGroup(g.groupId, "permanently_rejected");
                              }}
                            >
                              <ProhibitedRegular fontSize={13} />
                            </button>
                          </Tooltip>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
