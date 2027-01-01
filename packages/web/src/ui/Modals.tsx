import { useEffect, useRef, useState, type DragEvent } from "react";
import {
  Body1,
  Button,
  Caption1,
  Checkbox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Divider,
  Dropdown,
  Field,
  Input,
  Link,
  Option,
  Radio,
  RadioGroup,
  Spinner,
  Switch,
  Tab,
  TabList,
} from "@fluentui/react-components";
import { ArrowUploadRegular, CloudArrowDownRegular, CopyRegular, FolderOpenRegular } from "@fluentui/react-icons";
import type { BuildProfile } from "@renoblock/contracts";
import { isSupportedBlueprintFileName, renoblockApi, type SetupHostsResponse } from "../client/api.js";
import { browserPlatform } from "../client/platform.js";
import { formatHostName } from "../i18n/mcLabels.js";
import type { WorkbenchController } from "../state/useWorkbench.js";
import {
  BRAND_PRESET_LABELS,
  type BrandPresetId,
  type MotionIntensity,
  type RenderQualityPreset,
  type SurfaceStyle,
  type ThemeConfig,
  type ThemeMode,
} from "../theme/themeConfig.js";

interface ModalsProps {
  wb: WorkbenchController;
  themeConfig: ThemeConfig;
  onUpdateThemeConfig: (next: ThemeConfig) => void;
}

export function Modals({ wb, themeConfig, onUpdateThemeConfig }: ModalsProps) {
  const [eulaAccepted, setEulaAccepted] = useState(false);
  const [mirror, setMirror] = useState<"auto" | "bmclapi" | "mojang">("auto");
  const [downloadingAssets, setDownloadingAssets] = useState(false);

  const [setupData, setSetupData] = useState<SetupHostsResponse | null>(null);
  const [selectedHost, setSelectedHost] = useState("agy");

  const [newPath, setNewPath] = useState("");
  const [newName, setNewName] = useState("");
  const [newProfile, setNewProfile] = useState<BuildProfile>("survival_base");
  const [blueprintDragOver, setBlueprintDragOver] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const blueprintFileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!wb.newProjectModalOpen) {
      setBlueprintDragOver(false);
      setImportError(null);
    }
  }, [wb.newProjectModalOpen]);

  const handlePickedBlueprintFile = async (file: File) => {
    if (!isSupportedBlueprintFileName(file.name)) {
      const msg = "仅支持 .litematic / .schem / .nbt 格式的蓝图文件，请重新选择。";
      setImportError(msg);
      wb.pushToast("warning", "不支持的蓝图格式", msg);
      return;
    }
    setImportError(null);
    setBlueprintDragOver(false);
    const bytes = new Uint8Array(await file.arrayBuffer());
    wb.setNewProjectModalOpen(false);
    await wb.uploadSchematicFile(file.name, bytes, newName.trim() || undefined, newProfile);
    setNewName("");
    setNewPath("");
  };

  const handleBlueprintDrop = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setBlueprintDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    await handlePickedBlueprintFile(file);
  };

  const handleImportPath = async () => {
    const clean = newPath.trim().replace(/^["']|["']$/g, "");
    if (!clean) {
      setImportError("请先粘贴本机蓝图路径（支持 .litematic / .schem / .nbt）。");
      return;
    }
    if (!isSupportedBlueprintFileName(clean)) {
      setImportError("路径后缀不受支持，请输入 .litematic、.schem 或 .nbt 蓝图路径。");
      return;
    }
    setImportError(null);
    wb.setNewProjectModalOpen(false);
    await wb.createProjectFromPath(clean, newName.trim() || undefined, newProfile);
    setNewPath("");
    setNewName("");
  };

  useEffect(() => {
    if (!wb.setupModalOpen || setupData) return;
    void renoblockApi
      .getSetupHosts()
      .then((res) => setSetupData(res))
      .catch((err) => wb.pushToast("error", "获取接入配置失败", err instanceof Error ? err.message : String(err)));
  }, [wb.setupModalOpen, setupData, wb]);

  useEffect(() => {
    if (!wb.themeModalOpen) return;
    void wb.fetchGlobalSettings();
  }, [wb.themeModalOpen, wb.fetchGlobalSettings]);

  const activeHostPlan = setupData?.hosts.find((h) => h.host === selectedHost) ?? setupData?.hosts[0];

  const copyText = async (txt: string, label: string) => {
    const ok = await browserPlatform.copyText(txt);
    wb.pushToast(ok ? "success" : "warning", ok ? `已复制${label}` : "复制失败");
  };

  const browserSurfaceChoice: "translucent" | "solid" =
    themeConfig.surfaceStyle === "solid" ? "solid" : "translucent";

  return (
    <>
      {/* 1. Lazy Mojang EULA + BMCLAPI Vanilla Asset Download Dialog */}
      <Dialog open={wb.eulaModalOpen} onOpenChange={(_, d) => wb.setEulaModalOpen(d.open)}>
        <DialogSurface className="rb-dialog-surface" style={{ maxWidth: 520 }}>
          <DialogBody>
            <DialogTitle>下载 Minecraft 原版贴图与模型缓存</DialogTitle>
            <DialogContent style={{ display: "flex", flexDirection: "column", gap: 12, paddingTop: 6 }}>
              <Body1>
                出于版权合规要求，软件安装包内不附带游戏原版素材。本机尚未缓存{" "}
                <strong>MC {wb.detail?.project.record.versionId ?? "1.21.11"}</strong> 原版贴图——同意条款后将从官方源或
                BMCLAPI 加速源按需下载，仅提取方块纹理与模型到本地缓存并立即删除临时文件。
              </Body1>

              <Field label="下载来源">
                <RadioGroup
                  layout="horizontal"
                  value={mirror}
                  onChange={(_, d) => setMirror(d.value as "auto" | "bmclapi" | "mojang")}
                >
                  <Radio value="auto" label="自动选源（推荐）" />
                  <Radio value="bmclapi" label="BMCLAPI 国内加速" />
                  <Radio value="mojang" label="Mojang 官方源" />
                </RadioGroup>
              </Field>

              <Checkbox
                checked={eulaAccepted}
                onChange={(_, d) => setEulaAccepted(Boolean(d.checked))}
                label={
                  <span>
                    继续即代表我已阅读并同意{" "}
                    <Link href="https://www.minecraft.net/en-us/eula" target="_blank" rel="noreferrer">
                      Minecraft 最终用户许可协议 (EULA)
                    </Link>
                  </span>
                }
              />
            </DialogContent>
            <DialogActions>
              <Button appearance="secondary" onClick={() => wb.setEulaModalOpen(false)}>
                暂不下载（纯色占位预览）
              </Button>
              <Button
                appearance="primary"
                disabled={!eulaAccepted || downloadingAssets}
                icon={downloadingAssets ? <Spinner size="tiny" /> : <CloudArrowDownRegular />}
                onClick={async () => {
                  setDownloadingAssets(true);
                  await wb.downloadVanillaAssets(mirror);
                  setDownloadingAssets(false);
                }}
              >
                {downloadingAssets ? "正在提取原版贴图…" : "同意并下载缓存"}
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>

      {/* 2. 6-Host External AI Setup Dialog */}
      <Dialog open={wb.setupModalOpen} onOpenChange={(_, d) => wb.setSetupModalOpen(d.open)}>
        <DialogSurface className="rb-dialog-surface" style={{ maxWidth: 680 }}>
          <DialogBody>
            <DialogTitle>连接外部 AI 助手</DialogTitle>
            <DialogContent style={{ display: "flex", flexDirection: "column", gap: 12, paddingTop: 6 }}>
              <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
                本地工作台服务地址：<code>http://127.0.0.1:{wb.daemonPort}/mcp</code>
              </Caption1>
              {!setupData ? (
                <div className="rb-row">
                  <Spinner size="small" />
                  <Caption1>读取本机 AI 助手配置方案…</Caption1>
                </div>
              ) : (
                <>
                  <div className="rb-section-card">
                    <div className="rb-row-between">
                      <strong style={{ fontSize: 13 }}>最省心方式：复制下面 5 行直接发给你的 AI 自动配好</strong>
                      <Button
                        size="small"
                        appearance="primary"
                        icon={<CopyRegular />}
                        onClick={() => void copyText(setupData.copyPastePrompt, "一键配置提示词")}
                      >
                        复制提示词
                      </Button>
                    </div>
                    <pre
                      className="rb-mono"
                      style={{
                        margin: 0,
                        padding: 10,
                        borderRadius: "var(--borderRadiusMedium)",
                        background: "var(--colorNeutralBackground2)",
                        overflowX: "auto",
                        whiteSpace: "pre-wrap",
                      }}
                    >
                      {setupData.copyPastePrompt}
                    </pre>
                  </div>

                  <TabList
                    size="small"
                    selectedValue={selectedHost}
                    onTabSelect={(_, d) => setSelectedHost(String(d.value))}
                  >
                    {setupData.hosts.map((h) => (
                      <Tab key={h.host} value={h.host}>
                        {formatHostName(h.host)}
                      </Tab>
                    ))}
                  </TabList>

                  {activeHostPlan && (
                    <div className="rb-section-card">
                      <div className="rb-row-between">
                        <div>
                          <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
                            配置文件：<code>{activeHostPlan.configPath}</code>
                          </Caption1>
                          <div>
                            <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>{activeHostPlan.notes}</Caption1>
                          </div>
                        </div>
                        <Button
                          size="small"
                          appearance="outline"
                          icon={<CopyRegular />}
                          onClick={() => void copyText(activeHostPlan.snippet, `${formatHostName(activeHostPlan.host)} 配置片段`)}
                        >
                          复制配置
                        </Button>
                      </div>
                      <pre
                        className="rb-mono"
                        style={{
                          margin: 0,
                          padding: 10,
                          borderRadius: "var(--borderRadiusMedium)",
                          background: "var(--colorNeutralBackground2)",
                          overflowX: "auto",
                        }}
                      >
                        {activeHostPlan.snippet}
                      </pre>
                      <Caption1 className="rb-mono" style={{ color: "var(--colorBrandForeground1)" }}>
                        命令行一键安装：renoblock setup --host {activeHostPlan.host} --apply
                      </Caption1>
                    </div>
                  )}
                </>
              )}
            </DialogContent>
            <DialogActions>
              <Button appearance="primary" onClick={() => wb.setSetupModalOpen(false)}>
                完成
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>

      {/* 3. Dedicated WinUI 3 Appearance & 3D Quality Settings Dialog */}
      <Dialog open={wb.themeModalOpen} onOpenChange={(_, d) => wb.setThemeModalOpen(d.open)}>
        <DialogSurface className="rb-dialog-surface" style={{ maxWidth: 468 }}>
          <DialogBody>
            <DialogTitle>外观与 3D 画质设置</DialogTitle>
            <DialogContent style={{ display: "flex", flexDirection: "column", gap: 12, paddingTop: 6 }}>
              <Field label="明暗模式">
                <RadioGroup
                  layout="horizontal"
                  value={themeConfig.mode}
                  onChange={(_, d) => onUpdateThemeConfig({ ...themeConfig, mode: d.value as ThemeMode })}
                >
                  <Radio value="light" label="浅色" />
                  <Radio value="dark" label="深色" />
                  <Radio value="system" label="跟随系统" />
                </RadioGroup>
              </Field>

              <Field label="强调主色">
                <Dropdown
                  style={{ width: "100%" }}
                  value={BRAND_PRESET_LABELS[themeConfig.brandPreset]}
                  selectedOptions={[themeConfig.brandPreset]}
                  onOptionSelect={(_, d) =>
                    onUpdateThemeConfig({ ...themeConfig, brandPreset: d.optionValue as BrandPresetId })
                  }
                >
                  {(Object.keys(BRAND_PRESET_LABELS) as BrandPresetId[]).map((k) => (
                    <Option key={k} value={k}>
                      {BRAND_PRESET_LABELS[k]}
                    </Option>
                  ))}
                </Dropdown>
              </Field>

              <Field label="3D 浮层表面效果">
                <RadioGroup
                  layout="horizontal"
                  value={browserSurfaceChoice}
                  onChange={(_, d) => onUpdateThemeConfig({ ...themeConfig, surfaceStyle: d.value as SurfaceStyle })}
                >
                  <Radio value="translucent" label="半透明毛玻璃（推荐）" />
                  <Radio value="solid" label="纯色不透明（省电）" />
                </RadioGroup>
              </Field>

              <Field label="界面过渡动画与 3D 飞镜">
                <RadioGroup
                  layout="horizontal"
                  value={themeConfig.motionIntensity}
                  onChange={(_, d) =>
                    onUpdateThemeConfig({ ...themeConfig, motionIntensity: d.value as MotionIntensity })
                  }
                >
                  <Radio value="full" label="顺滑完整动画（推荐）" />
                  <Radio value="reduced" label="减弱动画（瞬切无闪烁）" />
                </RadioGroup>
              </Field>

              <Divider />
              <strong style={{ fontSize: 13 }}>3D 渲染画质（低配可降档保流畅，全部即时生效）</strong>

              <Field label="渲染清晰度与抗闪烁（DPR 倍率 + 像素锐利 Mipmap）">
                <RadioGroup
                  layout="horizontal"
                  value={themeConfig.renderQuality}
                  onChange={(_, d) =>
                    onUpdateThemeConfig({ ...themeConfig, renderQuality: d.value as RenderQualityPreset })
                  }
                >
                  <Radio value="low" label="低配流畅 (1× · 关过滤)" />
                  <Radio value="balanced" label="均衡 (1.5× · 锐利抗闪烁)" />
                  <Radio value="high" label="高清极致 (原生 · 锐利抗闪烁)" />
                </RadioGroup>
              </Field>

              <div className="rb-row-between">
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 600 }}>原版风格天空渐变背景</div>
                  <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                    地平线到天顶柔和过渡（日夜自适应，几乎无性能损耗）
                  </Caption1>
                </div>
                <Switch
                  aria-label="原版风格天空渐变背景"
                  checked={themeConfig.skyGradient}
                  onChange={(_, d) => onUpdateThemeConfig({ ...themeConfig, skyGradient: d.checked })}
                />
              </div>

              <div className="rb-row-between">
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 600 }}>日间室内柔和光影</div>
                  <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                    根据建筑采光轻微压暗深层室内与洞穴，增强立体层次
                  </Caption1>
                </div>
                <Switch
                  aria-label="日间室内柔和光影"
                  checked={themeConfig.smoothDayLight}
                  onChange={(_, d) => onUpdateThemeConfig({ ...themeConfig, smoothDayLight: d.checked })}
                />
              </div>

              <div className="rb-row-between">
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 600 }}>硬件抗锯齿 (MSAA)</div>
                  <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                    消除斜边锯齿；核显/低配设备关闭可显著提帧（切换时自动重载画布）
                  </Caption1>
                </div>
                <Switch
                  aria-label="硬件抗锯齿"
                  checked={themeConfig.antialias}
                  onChange={(_, d) => onUpdateThemeConfig({ ...themeConfig, antialias: d.checked })}
                />
              </div>

              <Divider />
              <div className="rb-row-between">
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 600 }}>
                    允许 AI 读取蓝图内文字（告示牌 / 书本 / 命令方块说明）
                  </div>
                  <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                    默认关闭以防陌生蓝图隐藏指令干扰；翻新自己建的老存档时可按需开启，方便 AI 读懂房间名与机关备注。
                  </Caption1>
                </div>
                <Switch
                  aria-label="允许 AI 读取蓝图内文字（告示牌 / 书本 / 命令方块说明）"
                  checked={wb.globalSettings.allowAiBlueprintTextRead}
                  onChange={(_, d) => void wb.updateGlobalSettings({ allowAiBlueprintTextRead: d.checked })}
                />
              </div>
            </DialogContent>
            <DialogActions>
              <Button appearance="primary" onClick={() => wb.setThemeModalOpen(false)}>
                完成
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>

      {/* 4. New / Import Project Dialog */}
      <Dialog open={wb.newProjectModalOpen} onOpenChange={(_, d) => wb.setNewProjectModalOpen(d.open)}>
        <DialogSurface className="rb-dialog-surface" style={{ maxWidth: 520 }}>
          <DialogBody>
            <DialogTitle>新建工程 / 导入蓝图（.litematic / .schem / .nbt）</DialogTitle>
            <DialogContent style={{ display: "flex", flexDirection: "column", gap: 12, paddingTop: 6 }}>
              <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
                同版无损支持 Java 1.21.11 与 26.2 蓝图（不做跨版本升级）
              </Caption1>
              <Field label="显示名称（可选）">
                <Input
                  value={newName}
                  onChange={(_, d) => setNewName(d.value)}
                  placeholder="留空自动取蓝图文件名"
                />
              </Field>
              <Field label="建筑模式">
                <RadioGroup
                  layout="horizontal"
                  value={newProfile}
                  onChange={(_, d) => setNewProfile(d.value as BuildProfile)}
                >
                  <Radio value="survival_base" label="生存基地（保护动线 + 回收省料）" />
                  <Radio value="creative_landmark" label="创造地标（保外观与红石）" />
                </RadioGroup>
              </Field>

              <input
                ref={blueprintFileInputRef}
                type="file"
                accept=".litematic,.schem,.nbt"
                aria-label="选择蓝图文件（.litematic / .schem / .nbt）"
                style={{ display: "none" }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) void handlePickedBlueprintFile(file);
                }}
              />

              <Button
                appearance="primary"
                icon={<ArrowUploadRegular />}
                onClick={() => blueprintFileInputRef.current?.click()}
              >
                从电脑选择蓝图文件（.litematic / .schem / .nbt）
              </Button>

              <div
                className={`rb-pack-dropzone ${blueprintDragOver ? "dragging" : ""}`}
                style={{ padding: "12px 10px", cursor: "pointer" }}
                role="button"
                tabIndex={0}
                aria-label="拖拽蓝图文件到此处，或按回车选择文件"
                onClick={() => blueprintFileInputRef.current?.click()}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    blueprintFileInputRef.current?.click();
                  }
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setBlueprintDragOver(true);
                }}
                onDragLeave={() => setBlueprintDragOver(false)}
                onDrop={(e) => void handleBlueprintDrop(e)}
              >
                <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
                  {blueprintDragOver
                    ? "松开鼠标即可导入蓝图"
                    : "也可直接拖入 .litematic / .schem / .nbt 蓝图文件到这里"}
                </Caption1>
              </div>

              <div className="rb-row">
                <Input
                  style={{ flex: 1 }}
                  aria-label="本机绝对路径"
                  value={newPath}
                  onChange={(_, d) => {
                    setNewPath(d.value);
                    if (importError) setImportError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleImportPath();
                  }}
                  placeholder="或粘贴本机绝对路径 C:\...\house.litematic / .schem / .nbt"
                />
                <Button
                  appearance="outline"
                  icon={<FolderOpenRegular />}
                  onClick={() => void handleImportPath()}
                >
                  导入路径
                </Button>
              </div>

              {importError && (
                <Caption1 role="alert" style={{ color: "var(--colorPaletteRedForeground1)" }}>
                  {importError}
                </Caption1>
              )}
            </DialogContent>
            <DialogActions>
              <Button appearance="secondary" onClick={() => wb.setNewProjectModalOpen(false)}>
                取消
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </>
  );
}
