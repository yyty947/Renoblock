import { useState } from "react";
import {
  Badge,
  Button,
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
import type { WorkbenchController } from "../state/useWorkbench.js";

interface TopBarProps {
  wb: WorkbenchController;
}

export function TopBar({ wb }: TopBarProps) {
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameText, setRenameText] = useState("");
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
              title={`${proj.displayName} (${proj.projectId} · Rev ${proj.revision})`}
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
            onClick={() => wb.setNewProjectModalOpen(true)}
          >
            {wb.projects.length === 0 ? t("topbar.newProject") : undefined}
          </Button>
        </Tooltip>
      </div>

      <div className="rb-row" style={{ flexShrink: 0 }}>
        {activeProject && (
          <Menu>
            <MenuTrigger disableButtonEnhancement>
              <Tooltip content="当前工程操作" relationship="label">
                <Button size="small" appearance="subtle" icon={<MoreHorizontalRegular />} />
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
                <MenuItem icon={<DeleteRegular />} onClick={() => void wb.deleteActiveProject()}>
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
              ? `近期活跃外部宿主：${wb.activeClients.map((c) => c.client).join("、")}`
              : "未检测到外部 AI 调用，可随时点击「接入 AI」配置任意编程 Agent"
          }
          relationship="description"
        >
          <Badge
            appearance={aiOnline ? "tint" : "outline"}
            color={aiOnline ? "success" : "informative"}
            icon={aiOnline ? <SparkleRegular /> : undefined}
            style={{ cursor: "pointer", padding: "0 8px", height: 24 }}
            onClick={() => wb.setSetupModalOpen(true)}
          >
            {aiOnline ? `${t("topbar.aiOnline")} (${wb.activeClients[0]!.client})` : t("topbar.aiIdle")}
          </Badge>
        </Tooltip>

        <Button
          size="small"
          appearance="subtle"
          icon={<PlugConnectedRegular />}
          onClick={() => wb.setSetupModalOpen(true)}
        >
          {t("topbar.connectAi")}
        </Button>

        <Tooltip content={t("topbar.theme")} relationship="label">
          <Button
            size="small"
            appearance="subtle"
            icon={<ColorRegular />}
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
                onClick={() => wb.setDockOpen((v) => !v)}
              />
            </Tooltip>
            <Tooltip content={t("topbar.inspectorToggle")} relationship="label">
              <Button
                size="small"
                appearance={wb.inspectorOpen ? "secondary" : "subtle"}
                icon={<PanelRightRegular />}
                onClick={() => wb.setInspectorOpen((v) => !v)}
              />
            </Tooltip>
          </>
        )}
      </div>

      <Dialog open={renameOpen} onOpenChange={(_, d) => setRenameOpen(d.open)}>
        <DialogSurface>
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
    </header>
  );
}
