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
  CloudArrowDownRegular,
  ColorRegular,
  CopyRegular,
  CubeRegular,
  DeleteRegular,
  EditRegular,
  MoreHorizontalRegular,
  PanelBottomRegular,
  PanelRightRegular,
  PlugConnectedRegular,
  QuestionCircleRegular,
  SparkleRegular,
} from "@fluentui/react-icons";
import { t } from "../i18n/index.js";
import { formatActorLabel } from "../i18n/mcLabels.js";
import type { WorkbenchController } from "../state/useWorkbench.js";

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
  const activeProject = wb.detail?.project.record;
  const aiOnline = wb.activeClients.length > 0;
  const isAiBusy = Boolean(wb.activeAiBusy?.active);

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
        {wb.busyMessage && (
          <div className="rb-row" style={{ paddingRight: 4 }}>
            <Spinner size="tiny" />
            <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>{wb.busyMessage}…</Caption1>
          </div>
        )}

        {activeProject && (
          <Menu>
            <MenuTrigger disableButtonEnhancement>
              <Tooltip content="当前工程管理（重命名 / 克隆 / 删除）" relationship="label">
                <Button size="small" appearance="subtle" icon={<MoreHorizontalRegular />} aria-label="当前工程管理" />
              </Tooltip>
            </MenuTrigger>
            <MenuPopover>
              <MenuList>
                <MenuItem icon={<EditRegular />} disabled={isAiBusy} onClick={openRename}>
                  {t("topbar.rename")}
                </MenuItem>
                <MenuItem icon={<CopyRegular />} onClick={() => void wb.cloneActiveProject()}>
                  {t("topbar.clone")}
                </MenuItem>
                <MenuItem icon={<DeleteRegular />} disabled={isAiBusy} onClick={() => setDeleteConfirmOpen(true)}>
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

        {activeProject && (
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
        <DialogSurface className="rb-dialog-surface" style={{ maxWidth: 420 }}>
          <DialogBody>
            <DialogTitle>确认删除工程？</DialogTitle>
            <DialogContent>
              <Body1>
                将移除工作台里的工程「<strong>{activeProject?.displayName}</strong>」及其所有 3D 规则批注和历史迭代记录（你电脑里原本的{" "}
                <code>.litematic</code> 原始文件不会被删除）。此操作不可撤销。
              </Body1>
            </DialogContent>
            <DialogActions>
              <Button appearance="secondary" onClick={() => setDeleteConfirmOpen(false)}>
                取消
              </Button>
              <Button
                appearance="primary"
                className="rb-btn-danger"
                onClick={async () => {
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
