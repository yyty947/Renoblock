import { useState, type DragEvent } from "react";
import { Body1, Button, Caption1, Input, Title2 } from "@fluentui/react-components";
import { ArrowUploadRegular, CubeRegular, FolderOpenRegular, PlugConnectedRegular } from "@fluentui/react-icons";
import { browserPlatform } from "../client/platform.js";
import { t } from "../i18n/index.js";
import type { WorkbenchController } from "../state/useWorkbench.js";

interface EmptyStateProps {
  wb: WorkbenchController;
}

export function EmptyState({ wb }: EmptyStateProps) {
  const [dragging, setDragging] = useState(false);
  const [pathInput, setPathInput] = useState("");

  const onDrop = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    await wb.uploadSchematicFile(file.name, bytes);
  };

  const onPickFile = async () => {
    const picked = await browserPlatform.pickSchematicFile();
    if (!picked) return;
    await wb.uploadSchematicFile(picked.fileName, picked.bytes);
  };

  const onImportPath = async () => {
    const p = pathInput.trim().replace(/^["']|["']$/g, "");
    if (!p) {
      wb.pushToast("info", "请先粘贴本机蓝图路径（.litematic / .schem / .nbt）");
      return;
    }
    await wb.createProjectFromPath(p);
    setPathInput("");
  };

  return (
    <div className="rb-empty-stage">
      <div
        className={`rb-dropzone ${dragging ? "dragging" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => void onDrop(e)}
      >
        <div
          style={{
            width: 54,
            height: 54,
            borderRadius: "var(--borderRadiusLarge)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: "var(--colorBrandBackground2)",
            color: "var(--colorBrandForeground1)",
          }}
        >
          <CubeRegular fontSize={30} />
        </div>

        <Title2>{dragging ? t("empty.dropActive") : t("empty.headline")}</Title2>
        <Body1 style={{ color: "var(--colorNeutralForeground2)", maxWidth: 480 }}>{t("empty.desc")}</Body1>

        <div className="rb-row" style={{ flexWrap: "wrap", justifyContent: "center", marginTop: 6 }}>
          <Button appearance="primary" size="large" icon={<ArrowUploadRegular />} onClick={() => void onPickFile()}>
            {t("empty.pickFile")}
          </Button>
          <Button
            appearance="secondary"
            size="large"
            icon={<FolderOpenRegular />}
            onClick={() => wb.openNewProjectModal("world")}
          >
            {t("empty.importWorld")}
          </Button>
          <Button
            appearance="outline"
            size="large"
            icon={<PlugConnectedRegular />}
            onClick={() => wb.setSetupModalOpen(true)}
          >
            {t("empty.connectAi")}
          </Button>
        </div>

        <div className="rb-row" style={{ width: "100%", maxWidth: 480, marginTop: 10 }}>
          <Input
            style={{ flex: 1 }}
            aria-label="本机蓝图绝对路径"
            value={pathInput}
            onChange={(_, d) => setPathInput(d.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void onImportPath();
            }}
            placeholder={t("empty.pastePath")}
          />
          <Button appearance="outline" icon={<FolderOpenRegular />} onClick={() => void onImportPath()}>
            {t("empty.importPath")}
          </Button>
        </div>

        <Caption1 style={{ color: "var(--colorNeutralForeground3)", marginTop: 4 }}>{t("empty.sizeHint")}</Caption1>
        <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
          本地服务 http://127.0.0.1:{wb.daemonPort} · v{wb.daemonVersion}
        </Caption1>
      </div>
    </div>
  );
}
