import { useState } from "react";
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
  Input,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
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
  SparkleRegular,
} from "@fluentui/react-icons";
import { t } from "../i18n/index.js";
import { formatActorLabel } from "../i18n/mcLabels.js";
import type { WorkbenchController } from "../state/useWorkbench.js";

interface TopBarProps {
  wb: WorkbenchController;
}

export function TopBar({ wb }: TopBarProps) {
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameText, setRenameText] = useState("");
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const activeProject = wb.detail?.project.record;
  const aiOnline = wb.activeClients.length > 0;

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
        <span className="rb-brand-mark">
          <CubeRegular fontSize={14} />
        </span>
        <span>{t("app.title")}</span>
      </div>

      <div className="rb-tabs-strip" role="tablist" aria-label="工程标签栏">
        {wb.projects.map((proj) => {
          const isActive = proj.projectId === wb.activeProjectId;
          return (
            <button
              key={proj.projectId}
              type="button"
              role="tab"
              aria-selected={isActive}
              className={`rb-project-tab ${isActive ? "active" : ""}`}
              onClick={() => void wb.selectProject(proj.projectId)}
              title={`${proj.displayName}（第 ${proj.revision} 版）`}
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

        <Tooltip content={t("topbar.newProject")} relationship="label">
          <Button
            size="small"
            appearance="subtle"
            icon={<AddRegular />}
            aria-label={t("topbar.newProject")}
            onClick={() => wb.setNewProjectModalOpen(true)}
          >
            {wb.projects.length === 0 ? t("topbar.newProject") : undefined}
          </Button>
        </Tooltip>
      </div>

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
                <MenuItem icon={<EditRegular />} onClick={openRename}>
                  {t("topbar.rename")}
                </MenuItem>
                <MenuItem icon={<CopyRegular />} onClick={() => void wb.cloneActiveProject()}>
                  {t("topbar.clone")}
                </MenuItem>
                <MenuItem icon={<DeleteRegular />} onClick={() => setDeleteConfirmOpen(true)}>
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
              ? `已连接外部 AI 助手：${wb.activeClients.map((c) => formatActorLabel(c.client)).join("、")}（点击查看配置）`
              : "当前为本地离线看房模式，点击可一键配置外部 AI 助手"
          }
          relationship="description"
        >
          <Button
            size="small"
            appearance={aiOnline ? "secondary" : "subtle"}
            icon={aiOnline ? <SparkleRegular /> : <PlugConnectedRegular />}
            onClick={() => wb.setSetupModalOpen(true)}
          >
            {aiOnline
              ? `${t("topbar.aiOnline")} (${formatActorLabel(wb.activeClients[0]!.client).split(" ")[0]})`
              : t("topbar.aiIdle")}
          </Button>
        </Tooltip>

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
            <Tooltip content={t("topbar.dockToggle")} relationship="label">
              <Button
                size="small"
                appearance={wb.dockOpen ? "secondary" : "subtle"}
                icon={<PanelBottomRegular />}
                aria-label={t("topbar.dockToggle")}
                onClick={() => wb.setDockOpen((v) => !v)}
              />
            </Tooltip>
            <Tooltip content={t("topbar.inspectorToggle")} relationship="label">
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
                style={{ backgroundColor: "var(--colorPaletteRedBackground3)", borderColor: "var(--colorPaletteRedBackground3)" }}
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
