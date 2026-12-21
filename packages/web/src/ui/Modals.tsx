import { useEffect, useState } from "react";
import {
  Badge,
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
  Dropdown,
  Input,
  Link,
  Option,
  Radio,
  RadioGroup,
  Spinner,
  Tab,
  TabList,
} from "@fluentui/react-components";
import { ArrowUploadRegular, CloudArrowDownRegular, CopyRegular, FolderOpenRegular } from "@fluentui/react-icons";
import type { BuildProfile } from "@renoblock/contracts";
import { renoblockApi, type SetupHostsResponse } from "../client/api.js";
import { browserPlatform } from "../client/platform.js";
import type { WorkbenchController } from "../state/useWorkbench.js";
import {
  BRAND_PRESET_LABELS,
  type BrandPresetId,
  type MotionIntensity,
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
  // 1. EULA Modal state
  const [eulaAccepted, setEulaAccepted] = useState(false);
  const [mirror, setMirror] = useState<"auto" | "bmclapi" | "mojang">("auto");
  const [downloadingAssets, setDownloadingAssets] = useState(false);

  // 2. Setup Modal state
  const [setupData, setSetupData] = useState<SetupHostsResponse | null>(null);
  const [selectedHost, setSelectedHost] = useState("agy");

  // 3. New Project Modal state
  const [newPath, setNewPath] = useState("");
  const [newName, setNewName] = useState("");
  const [newProfile, setNewProfile] = useState<BuildProfile>("survival_base");

  useEffect(() => {
    if (!wb.setupModalOpen || setupData) return;
    void renoblockApi
      .getSetupHosts()
      .then((res) => setSetupData(res))
      .catch((err) => wb.pushToast("error", "获取接入配置失败", err instanceof Error ? err.message : String(err)));
  }, [wb.setupModalOpen, setupData, wb]);

  const activeHostPlan = setupData?.hosts.find((h) => h.host === selectedHost) ?? setupData?.hosts[0];

  const copyText = async (txt: string, label: string) => {
    const ok = await browserPlatform.copyText(txt);
    wb.pushToast(ok ? "success" : "warning", ok ? `已复制${label}` : "复制失败");
  };

  return (
    <>
      {/* 1. Lazy Mojang EULA + BMCLAPI Vanilla Asset Download Dialog */}
      <Dialog open={wb.eulaModalOpen} onOpenChange={(_, d) => wb.setEulaModalOpen(d.open)}>
        <DialogSurface style={{ maxWidth: 520 }}>
          <DialogBody>
            <DialogTitle>下载 Minecraft 原版贴图与模型缓存</DialogTitle>
            <DialogContent style={{ display: "flex", flexDirection: "column", gap: 12, paddingTop: 6 }}>
              <Body1>
                Renoblock 严格遵守洁净室协议，安装包内不含任何 Mojang 版权素材。本机尚未缓存{" "}
                <strong>MC {wb.detail?.project.record.versionId ?? "1.21.11"}</strong> 原版贴图——同意条款后将从官方源或
                BMCLAPI 加速镜像按需下载，仅提取 <code>assets/minecraft/</code> 纹理与方块模型并立即删除原客户端包。
              </Body1>

              <RadioGroup
                layout="horizontal"
                value={mirror}
                onChange={(_, d) => setMirror(d.value as "auto" | "bmclapi" | "mojang")}
              >
                <Radio value="auto" label="自动选源（推荐）" />
                <Radio value="bmclapi" label="BMCLAPI 国内加速" />
                <Radio value="mojang" label="Mojang 官方源" />
              </RadioGroup>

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
                暂不下载（用纯色占位预览）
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
        <DialogSurface style={{ maxWidth: 680 }}>
          <DialogBody>
            <DialogTitle>接入外部编程 AI 宿主（无状态 HTTP MCP · 端口 {wb.daemonPort}）</DialogTitle>
            <DialogContent style={{ display: "flex", flexDirection: "column", gap: 12, paddingTop: 6 }}>
              {!setupData ? (
                <div className="rb-row">
                  <Spinner size="small" />
                  <Caption1>读取本机宿主配置方案…</Caption1>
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
                        borderRadius: 6,
                        background: "var(--colorNeutralBackground1)",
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
                        {h.host}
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
                          onClick={() => void copyText(activeHostPlan.snippet, `${activeHostPlan.host} 配置片段`)}
                        >
                          复制配置
                        </Button>
                      </div>
                      <pre
                        className="rb-mono"
                        style={{
                          margin: 0,
                          padding: 10,
                          borderRadius: 6,
                          background: "var(--colorNeutralBackground1)",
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

      {/* 3. Theme & Surface Personalization Dialog (with Tauri Win11 Mica / Win10 Acrylic seam!) */}
      <Dialog open={wb.themeModalOpen} onOpenChange={(_, d) => wb.setThemeModalOpen(d.open)}>
        <DialogSurface style={{ maxWidth: 480 }}>
          <DialogBody>
            <DialogTitle>外观、主题与动效设置</DialogTitle>
            <DialogContent style={{ display: "flex", flexDirection: "column", gap: 14, paddingTop: 6 }}>
              <div>
                <Caption1 style={{ fontWeight: 600 }}>明暗主题（默认浅色）</Caption1>
                <RadioGroup
                  layout="horizontal"
                  value={themeConfig.mode}
                  onChange={(_, d) => onUpdateThemeConfig({ ...themeConfig, mode: d.value as ThemeMode })}
                >
                  <Radio value="light" label="浅色" />
                  <Radio value="dark" label="深色" />
                  <Radio value="system" label="跟随系统" />
                </RadioGroup>
              </div>

              <div>
                <Caption1 style={{ fontWeight: 600 }}>品牌主色阶（预留后续自定义主题扩展接口）</Caption1>
                <Dropdown
                  style={{ width: "100%", marginTop: 4 }}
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
              </div>

              <div>
                <div className="rb-row-between">
                  <Caption1 style={{ fontWeight: 600 }}>面板表面材质</Caption1>
                  <Badge size="small" appearance="tint" color="informative">
                    已为 Tauri Win10 亚克力回退留口
                  </Badge>
                </div>
                <RadioGroup
                  value={themeConfig.surfaceStyle}
                  onChange={(_, d) => onUpdateThemeConfig({ ...themeConfig, surfaceStyle: d.value as SurfaceStyle })}
                >
                  <Radio value="translucent" label="毛玻璃浮层（浏览器推荐）" />
                  <Radio value="solid" label="纯色不透明（最低 GPU 开销 / 省电）" />
                  <Radio value="mica" label="Win11 Mica 语义（后续 Tauri 桌面端自动启用，Win10 自动降级亚克力）" />
                  <Radio value="acrylic" label="Win10 亚克力语义（后续 Tauri 桌面端显式亚克力回退）" />
                </RadioGroup>
              </div>

              <div>
                <Caption1 style={{ fontWeight: 600 }}>过渡动效强度（Fluent Motion + 3D 飞镜）</Caption1>
                <RadioGroup
                  layout="horizontal"
                  value={themeConfig.motionIntensity}
                  onChange={(_, d) =>
                    onUpdateThemeConfig({ ...themeConfig, motionIntensity: d.value as MotionIntensity })
                  }
                >
                  <Radio value="full" label="优雅完整动效（推荐）" />
                  <Radio value="reduced" label="减弱动画（瞬切）" />
                </RadioGroup>
              </div>
            </DialogContent>
            <DialogActions>
              <Button appearance="primary" onClick={() => wb.setThemeModalOpen(false)}>
                关闭
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>

      {/* 4. New / Import Project Dialog */}
      <Dialog open={wb.newProjectModalOpen} onOpenChange={(_, d) => wb.setNewProjectModalOpen(d.open)}>
        <DialogSurface style={{ maxWidth: 500 }}>
          <DialogBody>
            <DialogTitle>新建工程 / 导入 .litematic 蓝图</DialogTitle>
            <DialogContent style={{ display: "flex", flexDirection: "column", gap: 12, paddingTop: 6 }}>
              <Input
                value={newName}
                onChange={(_, d) => setNewName(d.value)}
                placeholder="可选自定义显示名称（留空自动取文件名）"
              />
              <RadioGroup
                layout="horizontal"
                value={newProfile}
                onChange={(_, d) => setNewProfile(d.value as BuildProfile)}
              >
                <Radio value="survival_base" label="生存模式（保护动线 + 回收省料）" />
                <Radio value="creative_landmark" label="创造地标（保外观与红石，豁免室内通行）" />
              </RadioGroup>

              <Button
                appearance="primary"
                icon={<ArrowUploadRegular />}
                onClick={async () => {
                  const picked = await browserPlatform.pickSchematicFile();
                  if (!picked) return;
                  wb.setNewProjectModalOpen(false);
                  await wb.uploadSchematicFile(picked.fileName, picked.bytes, newName.trim() || undefined, newProfile);
                  setNewName("");
                }}
              >
                从电脑选择 .litematic 文件上传
              </Button>

              <div className="rb-row">
                <Input
                  style={{ flex: 1 }}
                  value={newPath}
                  onChange={(_, d) => setNewPath(d.value)}
                  placeholder="或粘贴本机绝对路径 C:\...\house.litematic"
                />
                <Button
                  appearance="outline"
                  icon={<FolderOpenRegular />}
                  onClick={async () => {
                    const clean = newPath.trim().replace(/^["']|["']$/g, "");
                    if (!clean) return;
                    wb.setNewProjectModalOpen(false);
                    await wb.createProjectFromPath(clean, newName.trim() || undefined, newProfile);
                    setNewPath("");
                    setNewName("");
                  }}
                >
                  导入路径
                </Button>
              </div>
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
