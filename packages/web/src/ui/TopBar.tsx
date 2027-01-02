import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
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
  Divider,
  Input,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Spinner,
  Tooltip,
} from "@fluentui/react-components";
import {
  AddRegular,
  ArrowClockwiseRegular,
  CloudArrowDownRegular,
  ColorRegular,
  CopyRegular,
  CubeRegular,
  DeleteRegular,
  EditRegular,
  MapRegular,
  MoreHorizontalRegular,
  PanelBottomRegular,
  PanelRightRegular,
  PlugConnectedRegular,
  QuestionCircleRegular,
  SparkleRegular,
  WarningRegular,
} from "@fluentui/react-icons";
import type { WorldAvailabilityState } from "@renoblock/contracts";
import { t } from "../i18n/index.js";
import { formatActorLabel } from "../i18n/mcLabels.js";
import type { WorkbenchController } from "../state/useWorkbench.js";

function formatAvailabilityShortLabel(avail: WorldAvailabilityState): string {
  if (avail.light === "red") {
    if (
      avail.reasonCode === "PENDING_RECOVERY" ||
      avail.reasonCode === "MANUAL_INTERVENTION_REQUIRED"
    ) {
      return "待恢复";
    }
    return "暂勿进存档";
  }
  if (avail.light === "yellow") {
    return avail.reasonCode === "WORLD_LOCKED_EXTERNALLY" ? "外部占用" : "待确认";
  }
  return "可进存档";
}

function formatDimensionLabel(dim?: string | null): string {
  if (!dim) return "未指定维度";
  if (dim === "minecraft:overworld" || dim === "overworld") return "主世界 (minecraft:overworld)";
  if (dim === "minecraft:the_nether" || dim === "the_nether") return "下界 (minecraft:the_nether)";
  if (dim === "minecraft:the_end" || dim === "the_end") return "末地 (minecraft:the_end)";
  return dim;
}

interface TopBarProps {
  wb: WorkbenchController;
}

const SHORTCUTS: readonly [string, string][] = [
  ["左键拖拽 / 拖罗盘", "旋转 3D 视角（屏幕框选时按住 Alt+左键可旋转）"],
  ["右键 / Shift+左键", "平移画布"],
  ["F", "切换 轨道环绕 ↔ 自由漫游（游戏内视角）"],
  ["WASD（双击 W 加速）/ 空格 / Shift", "自由漫游移动与升降（滚轮调飞行速度）"],
  ["1 / 2 / 3 / 4", "浏览 / 区域规则 / 吸管禁材 / 批注"],
  ["左键拖选框面 / Alt+滚轮", "直接推拉 3D 选框六面（Shift+滚轮 每次 5 格）"],
  ["屏幕框选 / 套索 / 智能吸选", "框选与批注模式一键捕获表层并支持穿透加厚"],
  ["空格键（轨道态）", "快速切换原版与翻新"],
  ["C / D / L / M / N", "拉帘 / 改动 / 红石锁 / 暗点 / 日夜光"],
  ["X / R / Esc", "剖切 / 重置视角 / 退出聚焦或取消选框"],
  ["B / I / ?", "底栏 / 检查器 / 打开本速查"],
];

export function TopBar({ wb }: TopBarProps) {
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameText, setRenameText] = useState("");
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [availPopoverOpen, setAvailPopoverOpen] = useState(false);
  const activeProject = wb.detail?.project.record;
  const projectMatchesActive = Boolean(wb.activeProjectId && activeProject?.projectId === wb.activeProjectId);
  const aiOnline = wb.activeClients.length > 0;
  const isAiBusy = Boolean(wb.activeAiBusy?.active);
  const worldAvail = wb.worldAvailability;
  const showWorldAvailPill = Boolean(
    wb.activeProjectId && (wb.worldWriteBackStatus?.worldSource || worldAvail),
  );
  const hasPendingWriteBackRecovery = Boolean(
    wb.worldWriteBackStatus?.hasPendingRecovery ||
      (wb.worldWriteBackStatus?.pendingTransactions.length ?? 0) > 0,
  );
  const committedLocalBackupsCount =
    wb.worldWriteBackStatus?.journals.filter((j) => j.phase === "committed").length ?? 0;
  const deleteProjectBlocked =
    hasPendingWriteBackRecovery || wb.writeBackBusy || wb.detailLoading || !projectMatchesActive;

  // WinUI 3 / Fluent 2 sliding active-tab underline indicator (scroll-safe via offsetLeft inside .rb-tabs-strip!)
  const tabsStripRef = useRef<HTMLDivElement | null>(null);
  const tabElsRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [indicator, setIndicator] = useState<{ left: number; width: number; visible: boolean }>({
    left: 0,
    width: 0,
    visible: false,
  });
  const [indicatorAnimated, setIndicatorAnimated] = useState(false);

  const measureIndicator = useCallback(() => {
    const pid = wb.activeProjectId;
    if (!pid) {
      setIndicator((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }
    const el = tabElsRef.current.get(pid);
    if (!el) {
      setIndicator((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }
    const inset = 10;
    const nextLeft = el.offsetLeft + inset;
    const nextWidth = Math.max(16, el.offsetWidth - inset * 2);
    setIndicator((prev) =>
      prev.visible && prev.left === nextLeft && prev.width === nextWidth
        ? prev
        : { left: nextLeft, width: nextWidth, visible: true },
    );
  }, [wb.activeProjectId]);

  useLayoutEffect(() => {
    measureIndicator();
    const pid = wb.activeProjectId;
    if (pid) {
      tabElsRef.current.get(pid)?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
    }
  }, [measureIndicator, wb.activeProjectId, wb.projects]);

  useEffect(() => {
    if (!indicator.visible || indicatorAnimated) return;
    const id = requestAnimationFrame(() => setIndicatorAnimated(true));
    return () => cancelAnimationFrame(id);
  }, [indicator.visible, indicatorAnimated]);

  useEffect(() => {
    const strip = tabsStripRef.current;
    if (!strip || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measureIndicator());
    ro.observe(strip);
    return () => ro.disconnect();
  }, [measureIndicator]);

  const openRename = () => {
    if (!activeProject) return;
    setRenameText(activeProject.displayName);
    setRenameOpen(true);
  };

  const confirmRename = async () => {
    const trimmed = renameText.trim();
    if (!trimmed) return;
    const ok = await wb.patchActiveProject({ displayName: trimmed }, `已重命名为「${trimmed}」`);
    if (ok) setRenameOpen(false);
  };

  return (
    <header className="rb-topbar">
      <div className="rb-brand">
        <span className="rb-brand-mark" aria-hidden="true">
          <CubeRegular fontSize={14} />
        </span>
        <span>{t("app.title")}</span>
      </div>

      <div ref={tabsStripRef} className="rb-tabs-strip" role="tablist" aria-label="工程标签栏">
        {wb.projects.map((proj) => {
          const isActive = proj.projectId === wb.activeProjectId;
          return (
            <button
              key={proj.projectId}
              ref={(node) => {
                if (node) tabElsRef.current.set(proj.projectId, node);
                else tabElsRef.current.delete(proj.projectId);
              }}
              type="button"
              role="tab"
              aria-selected={isActive}
              className={`rb-project-tab ${isActive ? "active" : ""}`}
              onClick={() => void wb.selectProject(proj.projectId)}
              title={`${proj.displayName}（MC ${proj.versionId} · 修订 ${proj.revision}）`}
            >
              <span>{proj.displayName}</span>
              {isActive && wb.detailLoading && <Spinner size="extra-tiny" />}
              {proj.activeIteration !== null && (
                <Badge size="small" appearance="tint" color="brand">
                  #{proj.activeIteration}
                </Badge>
              )}
            </button>
          );
        })}
        <span
          aria-hidden="true"
          className={`rb-tabs-indicator ${indicatorAnimated ? "animated" : ""}`}
          style={{
            transform: `translate3d(${indicator.left}px, 0, 0)`,
            width: `${indicator.width}px`,
            opacity: indicator.visible ? 1 : 0,
          }}
        />
      </div>

      {/* Pinned outside scroll fade mask so "+ 新建" is NEVER clipped on multi-project overflow! */}
      <Tooltip content={t("topbar.newProject")} relationship="label">
        <Button
          size="small"
          appearance="subtle"
          icon={<AddRegular />}
          aria-label={t("topbar.newProject")}
          style={{ flexShrink: 0 }}
          onClick={() => wb.setNewProjectModalOpen(true)}
        >
          {wb.projects.length === 0 ? t("topbar.newProject") : undefined}
        </Button>
      </Tooltip>

      <div className="rb-row" style={{ flexShrink: 0 }}>
        {wb.isWholeWorld && (
          <div className="rb-view-switcher" role="group" aria-label="切换 2D 存档总览与 3D 视口">
            <button
              type="button"
              className={`rb-view-switch-btn rb-focusable ${wb.worldViewMode === "map2d" ? "active" : ""}`}
              aria-pressed={wb.worldViewMode === "map2d"}
              onClick={() => void wb.switchWorldViewMode("map2d")}
            >
              <MapRegular fontSize={14} />
              <span>2D 总览</span>
            </button>
            <button
              type="button"
              className={`rb-view-switch-btn rb-focusable ${wb.worldViewMode === "view3d" ? "active" : ""}`}
              aria-pressed={wb.worldViewMode === "view3d"}
              onClick={() => void wb.switchWorldViewMode("view3d")}
            >
              <CubeRegular fontSize={14} />
              <span>3D 视口</span>
            </button>
          </div>
        )}

        {wb.busyMessage && (
          <div className="rb-row" style={{ paddingRight: 4 }}>
            <Spinner size="tiny" />
            <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>{wb.busyMessage}…</Caption1>
          </div>
        )}

        {showWorldAvailPill && worldAvail && (() => {
          const light = worldAvail.light;
          const shortLabel = formatAvailabilityShortLabel(worldAvail);
          const pillColors =
            light === "red"
              ? {
                  bg: "var(--rb-lock-red-bg)",
                  fg: "var(--rb-lock-red-fg)",
                  dot: "var(--rb-lock-red-fg)",
                  border: "color-mix(in srgb, var(--rb-lock-red-fg) 30%, transparent)",
                }
              : light === "yellow"
                ? {
                    bg: "var(--rb-lock-yellow-bg)",
                    fg: "var(--rb-lock-yellow-fg)",
                    dot: "var(--rb-lock-yellow-fg)",
                    border: "color-mix(in srgb, var(--rb-lock-yellow-fg) 26%, transparent)",
                  }
                : {
                    bg: "var(--rb-lock-green-bg)",
                    fg: "var(--rb-lock-green-fg)",
                    dot: "var(--rb-lock-green-fg)",
                    border: "color-mix(in srgb, var(--rb-lock-green-fg) 22%, transparent)",
                  };
          const tooltipText = availPopoverOpen
            ? ""
            : `${worldAvail.worldName} · ${worldAvail.summary}\n${worldAvail.detail}${
                light === "green" ? "\n仅确认 Renoblock 未占用；不保证其他编辑器未占用" : ""
              }`;
          return (
            <Popover
              open={availPopoverOpen}
              onOpenChange={(_, d) => setAvailPopoverOpen(d.open)}
              trapFocus={false}
              positioning="below-end"
            >
              <PopoverTrigger disableButtonEnhancement>
                <Tooltip content={tooltipText} relationship="description">
                  <button
                    type="button"
                    className="rb-focusable"
                    aria-label={`存档可用性：${shortLabel}（${worldAvail.summary}）`}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      height: 26,
                      padding: "0 9px",
                      borderRadius: 999,
                      border: `1px solid ${pillColors.border}`,
                      background: pillColors.bg,
                      color: pillColors.fg,
                      fontFamily: "inherit",
                      fontSize: 12,
                      fontWeight: 600,
                      lineHeight: 1,
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                      flexShrink: 0,
                      transition:
                        "background-color var(--rb-dur-micro) var(--rb-ease-std), border-color var(--rb-dur-micro) var(--rb-ease-std)",
                    }}
                  >
                    <span
                      aria-hidden="true"
                      style={{
                        width: 7,
                        height: 7,
                        borderRadius: 999,
                        background: pillColors.dot,
                        flexShrink: 0,
                      }}
                    />
                    <span>{shortLabel}</span>
                  </button>
                </Tooltip>
              </PopoverTrigger>
              <PopoverSurface
                style={{
                  width: 340,
                  padding: 12,
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                <div className="rb-row-between">
                  <div className="rb-row" style={{ gap: 6, minWidth: 0 }}>
                    <span
                      aria-hidden="true"
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 999,
                        background: pillColors.dot,
                        flexShrink: 0,
                      }}
                    />
                    <strong style={{ fontSize: 13 }}>{worldAvail.summary}</strong>
                  </div>
                  <Badge
                    size="small"
                    appearance="tint"
                    color={light === "red" ? "danger" : light === "yellow" ? "warning" : "success"}
                  >
                    {shortLabel}
                  </Badge>
                </div>

                <div
                  style={{
                    padding: "7px 9px",
                    borderRadius: "var(--borderRadiusMedium)",
                    background: "var(--colorNeutralBackground2)",
                    border: "1px solid var(--colorNeutralStroke2)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 3,
                  }}
                >
                  <Caption1 style={{ color: "var(--colorNeutralForeground1)" }}>
                    <strong>存档：</strong>
                    {worldAvail.worldName}
                  </Caption1>
                  {worldAvail.worldDir && (
                    <Caption1
                      className="rb-mono"
                      style={{ color: "var(--colorNeutralForeground3)", overflowWrap: "anywhere", fontSize: 11 }}
                    >
                      {worldAvail.worldDir}
                    </Caption1>
                  )}
                  <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
                    <strong>维度：</strong>
                    {formatDimensionLabel(worldAvail.dimensionId ?? wb.worldWriteBackStatus?.worldSource?.dimensionId)}
                  </Caption1>
                </div>

                <Caption1 style={{ color: "var(--colorNeutralForeground1)", lineHeight: 1.45 }}>
                  {worldAvail.detail}
                </Caption1>

                {worldAvail.pendingTxIds && worldAvail.pendingTxIds.length > 0 && (
                  <Caption1 className="rb-mono" style={{ color: "var(--rb-lock-red-fg)", overflowWrap: "anywhere" }}>
                    未决事务：{worldAvail.pendingTxIds.join("、")}
                  </Caption1>
                )}

                {worldAvail.affectedRegionFiles && worldAvail.affectedRegionFiles.length > 0 && (
                  <Caption1 className="rb-mono" style={{ color: "var(--colorNeutralForeground2)", overflowWrap: "anywhere" }}>
                    涉及区域：{worldAvail.affectedRegionFiles.join("、")}
                  </Caption1>
                )}

                {light === "green" && (
                  <Caption1 style={{ color: "var(--colorNeutralForeground3)", lineHeight: 1.4 }}>
                    仅确认 Renoblock 未占用；不保证其他编辑器未占用
                  </Caption1>
                )}

                {worldAvail.nextAction && (
                  <Caption1 style={{ color: "var(--colorNeutralForeground2)", lineHeight: 1.4 }}>
                    下一步：{worldAvail.nextAction}
                  </Caption1>
                )}

                <Divider />
                <div className="rb-row-between" style={{ gap: 6 }}>
                  {light === "red" ? (
                    <>
                      <Button
                        size="small"
                        appearance="primary"
                        onClick={() => {
                          wb.setInspectorOpen(true);
                          wb.setInspectorTab("export");
                          setAvailPopoverOpen(false);
                        }}
                      >
                        前往导出与恢复
                      </Button>
                      <Button
                        size="small"
                        appearance="subtle"
                        disabled={wb.writeBackBusy || wb.availabilityChecking}
                        icon={<ArrowClockwiseRegular />}
                        onClick={() => void wb.recheckWorldAvailability()}
                      >
                        重新核对
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="small"
                      appearance={light === "yellow" ? "primary" : "secondary"}
                      disabled={wb.writeBackBusy || wb.availabilityChecking}
                      icon={wb.availabilityChecking ? <Spinner size="extra-tiny" /> : <ArrowClockwiseRegular />}
                      onClick={() => void wb.recheckWorldAvailability()}
                    >
                      重新核对
                    </Button>
                  )}
                </div>
              </PopoverSurface>
            </Popover>
          );
        })()}

        {activeProject && (
          <Menu>
            <MenuTrigger disableButtonEnhancement>
              <Tooltip content="当前工程管理（重命名 / 克隆 / 删除）" relationship="label">
                <Button size="small" appearance="subtle" icon={<MoreHorizontalRegular />} aria-label="当前工程管理" />
              </Tooltip>
            </MenuTrigger>
            <MenuPopover>
              <MenuList>
                <MenuItem
                  icon={<EditRegular />}
                  disabled={isAiBusy || wb.detailLoading || !projectMatchesActive}
                  onClick={openRename}
                >
                  {t("topbar.rename")}
                </MenuItem>
                <MenuItem
                  icon={<CopyRegular />}
                  disabled={wb.detailLoading || !projectMatchesActive}
                  onClick={() => void wb.cloneActiveProject()}
                >
                  {t("topbar.clone")}
                </MenuItem>
                <MenuItem
                  icon={<DeleteRegular />}
                  disabled={isAiBusy || wb.writeBackBusy || wb.detailLoading || !projectMatchesActive}
                  onClick={() => setDeleteConfirmOpen(true)}
                >
                  {t("topbar.delete")}
                </MenuItem>
              </MenuList>
            </MenuPopover>
          </Menu>
        )}

        {wb.detail?.vanillaAssetsMissing && (
          <Button
            size="small"
            appearance="outline"
            icon={<CloudArrowDownRegular />}
            onClick={() => wb.setEulaModalOpen(true)}
          >
            {t("topbar.assetsMissing")}
          </Button>
        )}

        <Tooltip
          content={
            aiOnline
              ? `已连接外部 AI 助手：${wb.activeClients.map((c) => formatActorLabel(c.client)).join("、")}（点击查看接入配置）`
              : "当前可独立看房体检；点击一键配置外部 AI 助手（Claude Code / Codex / Antigravity 等）"
          }
          relationship="description"
        >
          <Button
            size="small"
            appearance={aiOnline ? "secondary" : "outline"}
            icon={aiOnline ? <SparkleRegular /> : <PlugConnectedRegular />}
            onClick={() => wb.setSetupModalOpen(true)}
          >
            {aiOnline
              ? `${t("topbar.aiOnline")} (${formatActorLabel(wb.activeClients[0]!.client)})`
              : t("topbar.connectAi")}
          </Button>
        </Tooltip>

        {/* Help & Keyboard Shortcuts + 4-Tier Lock Legend Popover (F27!) */}
        <Popover
          open={wb.helpOpen}
          onOpenChange={(_, d) => wb.setHelpOpen(d.open)}
          trapFocus={false}
          positioning="below-end"
        >
          <PopoverTrigger disableButtonEnhancement>
            <Tooltip
              content={wb.helpOpen ? "" : "快捷键、操控指南与保护锁说明（按 ?）"}
              relationship="label"
            >
              <Button
                size="small"
                appearance={wb.helpOpen ? "secondary" : "subtle"}
                icon={<QuestionCircleRegular />}
                aria-label="快捷键与帮助说明"
              />
            </Tooltip>
          </PopoverTrigger>
          <PopoverSurface style={{ width: 320, padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
            <strong style={{ fontSize: 13 }}>快捷键与 3D 操控速查</strong>
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              {SHORTCUTS.map(([k, desc]) => (
                <div key={k} className="rb-row-between" style={{ fontSize: 12 }}>
                  <span className="rb-mono" style={{ fontWeight: 600, color: "var(--colorBrandForeground1)" }}>
                    {k}
                  </span>
                  <span style={{ color: "var(--colorNeutralForeground2)" }}>{desc}</span>
                </div>
              ))}
            </div>
            <Divider />
            <strong style={{ fontSize: 12.5 }}>四档物理保护锁说明</strong>
            <div style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12 }}>
              <div className="rb-row">
                <span className="rb-lock-pill red">红锁·禁改</span>
                <span>红石核心、容器与实体区，禁止修改</span>
              </div>
              <div className="rb-row">
                <span className="rb-lock-pill orange">橙锁·仅改面皮</span>
                <span>背墙与防水壳，仅可原地换实心方块</span>
              </div>
              <div className="rb-row">
                <span className="rb-lock-pill yellow">黄锁·慎改</span>
                <span>功能水/岩浆与生物围栏，仅限碰撞等价</span>
              </div>
              <div className="rb-row">
                <span className="rb-lock-pill green">绿灯·自由改</span>
                <span>无物理依赖，可自由塑形改造</span>
              </div>
            </div>
          </PopoverSurface>
        </Popover>

        <Tooltip content={t("topbar.theme")} relationship="label">
          <Button
            size="small"
            appearance="subtle"
            icon={<ColorRegular />}
            aria-label={t("topbar.theme")}
            onClick={() => wb.setThemeModalOpen(true)}
          />
        </Tooltip>

        {activeProject && !wb.isMap2DActive && (
          <>
            <Tooltip content={`${t("topbar.dockToggle")}（快捷键 B）`} relationship="label">
              <Button
                size="small"
                appearance={wb.dockOpen ? "secondary" : "subtle"}
                icon={<PanelBottomRegular />}
                aria-label={t("topbar.dockToggle")}
                onClick={() => wb.setDockOpen((v) => !v)}
              />
            </Tooltip>
            <Tooltip content={`${t("topbar.inspectorToggle")}（快捷键 I）`} relationship="label">
              <Button
                size="small"
                appearance={wb.inspectorOpen ? "secondary" : "subtle"}
                icon={<PanelRightRegular />}
                aria-label={t("topbar.inspectorToggle")}
                onClick={() => wb.setInspectorOpen((v) => !v)}
              />
            </Tooltip>
          </>
        )}
      </div>

      {/* Rename Project Dialog */}
      <Dialog open={renameOpen} onOpenChange={(_, d) => setRenameOpen(d.open)}>
        <DialogSurface className="rb-dialog-surface">
          <DialogBody>
            <DialogTitle>{t("topbar.rename")}</DialogTitle>
            <DialogContent>
              <Input
                value={renameText}
                onChange={(_, d) => setRenameText(d.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void confirmRename();
                }}
                style={{ width: "100%", marginTop: 8 }}
                placeholder="输入新的工程显示名（支持中文）"
              />
            </DialogContent>
            <DialogActions>
              <Button appearance="secondary" onClick={() => setRenameOpen(false)}>
                取消
              </Button>
              <Button appearance="primary" onClick={() => void confirmRename()}>
                保存
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>

      {/* Delete Project Confirmation Dialog */}
      <Dialog open={deleteConfirmOpen} onOpenChange={(_, d) => setDeleteConfirmOpen(d.open)}>
        <DialogSurface className="rb-dialog-surface" style={{ maxWidth: 440 }}>
          <DialogBody>
            <DialogTitle>确认删除工程？</DialogTitle>
            <DialogContent style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <Body1>
                将移除工作台里的工程「<strong>{activeProject?.displayName}</strong>」及其所有 3D 规则批注和历史迭代记录（你电脑里原本的{" "}
                <code>.litematic</code> 与原始世界存档文件不会被删除）。此操作不可撤销。
              </Body1>
              {hasPendingWriteBackRecovery && (
                <div
                  role="alert"
                  style={{
                    padding: "8px 10px",
                    borderRadius: "var(--borderRadiusMedium)",
                    background: "var(--rb-lock-red-bg)",
                    color: "var(--rb-lock-red-fg)",
                    border: "1px solid var(--colorPaletteRedBorderActive)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                    fontSize: 12.5,
                  }}
                >
                  <div className="rb-row" style={{ gap: 6 }}>
                    <WarningRegular fontSize={16} style={{ flexShrink: 0 }} />
                    <strong>存在未完成的存档直写事务，必须先恢复后才能删除工程</strong>
                  </div>
                  <Caption1 style={{ color: "inherit", opacity: 0.92 }}>
                    删除工程会一并移除未决事务日志与局部还原快照，导致无法在工作台恢复中断写回。
                  </Caption1>
                  <div>
                    <Button
                      size="small"
                      appearance="secondary"
                      onClick={() => {
                        setDeleteConfirmOpen(false);
                        wb.setInspectorOpen(true);
                        wb.setInspectorTab("export");
                      }}
                    >
                      前往「导出」页恢复事务
                    </Button>
                  </div>
                </div>
              )}
              {!hasPendingWriteBackRecovery && wb.writeBackBusy && (
                <div
                  role="alert"
                  style={{
                    padding: "8px 10px",
                    borderRadius: "var(--borderRadiusMedium)",
                    background: "var(--rb-lock-red-bg)",
                    color: "var(--rb-lock-red-fg)",
                    fontSize: 12.5,
                  }}
                >
                  <strong>当前正在执行存档直写或恢复操作，请等待完成后再删除工程。</strong>
                </div>
              )}
              {committedLocalBackupsCount > 0 && (
                <div
                  role="status"
                  style={{
                    padding: "8px 10px",
                    borderRadius: "var(--borderRadiusMedium)",
                    background: "var(--rb-lock-yellow-bg)",
                    color: "var(--rb-lock-yellow-fg)",
                    border: "1px solid var(--colorPaletteMarigoldBorderActive)",
                    fontSize: 12,
                    lineHeight: 1.45,
                  }}
                >
                  <strong>本地回滚快照提醒：</strong>此工程内保存了{" "}
                  <strong>{committedLocalBackupsCount}</strong> 份已提交直写的局部{" "}
                  <code>.mca</code> 回滚快照；删除工程会同时删除这些本地回滚快照，删除后将无法在工作台一键回滚对应直写。
                </div>
              )}
            </DialogContent>
            <DialogActions>
              <Button appearance="secondary" onClick={() => setDeleteConfirmOpen(false)}>
                取消
              </Button>
              <Button
                appearance="primary"
                className="rb-btn-danger"
                disabled={deleteProjectBlocked}
                onClick={async () => {
                  if (deleteProjectBlocked) return;
                  setDeleteConfirmOpen(false);
                  await wb.deleteActiveProject();
                }}
              >
                确认删除
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </header>
  );
}
