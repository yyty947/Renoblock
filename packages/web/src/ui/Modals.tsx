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
  ProgressBar,
  Radio,
  RadioGroup,
  Spinner,
  Switch,
  Tab,
  TabList,
} from "@fluentui/react-components";
import {
  ArrowUploadRegular,
  CloudArrowDownRegular,
  CopyRegular,
  ErrorCircleRegular,
  FolderOpenRegular,
  SearchRegular,
} from "@fluentui/react-icons";
import type { Bounds3, BuildProfile, DimensionId } from "@renoblock/contracts";
import {
  isSupportedBlueprintFileName,
  renoblockApi,
  type SetupHostsResponse,
  type WorldScanResponse,
} from "../client/api.js";
import { browserPlatform } from "../client/platform.js";
import { t } from "../i18n/index.js";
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

  // Thin local-world import state (D1 single-region window testing)
  const [worldDir, setWorldDir] = useState("");
  const [worldDimension, setWorldDimension] = useState<DimensionId>("minecraft:overworld");
  const [worldScanning, setWorldScanning] = useState(false);
  const [worldScan, setWorldScan] = useState<WorldScanResponse | null>(null);
  const [worldMinX, setWorldMinX] = useState("-16");
  const [worldMinY, setWorldMinY] = useState("60");
  const [worldMinZ, setWorldMinZ] = useState("-16");
  const [worldMaxX, setWorldMaxX] = useState("15");
  const [worldMaxY, setWorldMaxY] = useState("96");
  const [worldMaxZ, setWorldMaxZ] = useState("15");
  const [worldImporting, setWorldImporting] = useState(false);

  useEffect(() => {
    if (!wb.newProjectModalOpen) {
      setBlueprintDragOver(false);
      setImportError(null);
    }
  }, [wb.newProjectModalOpen]);

  const dimYRange = (dim: DimensionId): readonly [number, number] =>
    dim === "minecraft:overworld" ? [-64, 319] : [0, 255];

  const applyCenterQuickBounds = (cx: number, cy: number, cz: number, dim: DimensionId, halfXZ = 16) => {
    const [yLow, yHigh] = dimYRange(dim);
    setWorldMinX(String(Math.floor(cx - halfXZ)));
    setWorldMaxX(String(Math.floor(cx + halfXZ - 1)));
    setWorldMinY(String(Math.max(yLow, Math.floor(cy - 8))));
    setWorldMaxY(String(Math.min(yHigh, Math.floor(cy + 24))));
    setWorldMinZ(String(Math.floor(cz - halfXZ)));
    setWorldMaxZ(String(Math.floor(cz + halfXZ - 1)));
  };

  const runWorldScan = async (dirInput?: string, dimOverride?: DimensionId) => {
    const cleanDir = (dirInput ?? worldDir).trim().replace(/^["']|["']$/g, "");
    const targetDim = dimOverride ?? worldDimension;
    if (!cleanDir) {
      setImportError("请先选择或粘贴本地存档根目录（包含 level.dat 与 region 文件夹）。");
      return;
    }
    setImportError(null);
    setWorldScanning(true);
    try {
      const scanned = await renoblockApi.scanWorld({
        worldDir: cleanDir,
        dimensionId: targetDim,
        sampleRegions: 0,
      });
      setWorldScan(scanned);
      if (scanned.playerPos && (!scanned.playerDimension || scanned.playerDimension === scanned.dimensionId)) {
        applyCenterQuickBounds(scanned.playerPos.x, scanned.playerPos.y, scanned.playerPos.z, scanned.dimensionId);
      } else if (scanned.spawnPos && scanned.dimensionId === "minecraft:overworld") {
        applyCenterQuickBounds(scanned.spawnPos.x, scanned.spawnPos.y, scanned.spawnPos.z, scanned.dimensionId);
      } else if (scanned.regionSummaries[0]) {
        const b = scanned.regionSummaries[0].worldBoundsXZ;
        const midX = Math.floor((b.minX + b.maxX) / 2);
        const midZ = Math.floor((b.minZ + b.maxZ) / 2);
        applyCenterQuickBounds(midX, 68, midZ, scanned.dimensionId);
      }
    } catch (err) {
      setWorldScan(null);
      wb.showBlockingError("扫描本地存档失败", err);
    } finally {
      setWorldScanning(false);
    }
  };

  const handlePickWorldFolder = async () => {
    try {
      const picked = await renoblockApi.pickNativeFolder("选择 Minecraft 存档文件夹");
      if (picked.cancelled || !picked.path) return;
      setWorldDir(picked.path);
      setImportError(null);
      await runWorldScan(picked.path, worldDimension);
    } catch (err) {
      wb.showBlockingError("打开文件夹选择框失败", err);
    }
  };

  const parsedWorldBounds = ((): { bounds: Bounds3; sx: number; sy: number; sz: number; volume: number } | null => {
    const minX = Number(worldMinX.trim());
    const minY = Number(worldMinY.trim());
    const minZ = Number(worldMinZ.trim());
    const maxX = Number(worldMaxX.trim());
    const maxY = Number(worldMaxY.trim());
    const maxZ = Number(worldMaxZ.trim());
    if (
      !Number.isInteger(minX) ||
      !Number.isInteger(minY) ||
      !Number.isInteger(minZ) ||
      !Number.isInteger(maxX) ||
      !Number.isInteger(maxY) ||
      !Number.isInteger(maxZ)
    ) {
      return null;
    }
    if (minX > maxX || minY > maxY || minZ > maxZ) return null;
    const sx = maxX - minX + 1;
    const sy = maxY - minY + 1;
    const sz = maxZ - minZ + 1;
    return {
      bounds: { min: { x: minX, y: minY, z: minZ }, max: { x: maxX, y: maxY, z: maxZ } },
      sx,
      sy,
      sz,
      volume: sx * sy * sz,
    };
  })();

  const handleImportWorld = async () => {
    const cleanDir = worldDir.trim().replace(/^["']|["']$/g, "");
    if (!cleanDir) {
      setImportError("请先选择或粘贴本地存档目录。");
      return;
    }
    if (!parsedWorldBounds) {
      setImportError("请输入合法的整数坐标范围，且最小坐标不得大于最大坐标。");
      return;
    }
    setImportError(null);
    setWorldImporting(true);
    try {
      const ok = await wb.createProjectFromWorld({
        worldDir: cleanDir,
        dimensionId: worldDimension,
        bounds: parsedWorldBounds.bounds,
        displayName: newName.trim() || undefined,
        buildProfile: newProfile,
      });
      if (ok) {
        wb.setNewProjectModalOpen(false);
        setNewName("");
      }
    } finally {
      setWorldImporting(false);
    }
  };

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
      .catch((err) => wb.showBlockingError("获取接入配置失败", err));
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

  const lastBlockingErrorRef = useRef(wb.blockingError);
  if (wb.blockingError) {
    lastBlockingErrorRef.current = wb.blockingError;
  }
  const displayBlockingError = wb.blockingError ?? lastBlockingErrorRef.current;

  const dlProg = wb.assetDownloadProgress;
  const dlButtonLabel = (() => {
    if (!dlProg) return "正在准备…";
    if (dlProg.phase === "manifest") return "获取清单中…";
    if (dlProg.phase === "downloading") {
      return dlProg.percent !== undefined ? `下载中 ${dlProg.percent}%` : "下载中…";
    }
    if (dlProg.phase === "verifying") return "校验完整性…";
    if (dlProg.phase === "extracting") return "提取贴图中…";
    return "即将完成…";
  })();
  const dlBytesText = (() => {
    if (!dlProg || dlProg.phase !== "downloading") return null;
    if (typeof dlProg.loadedBytes !== "number") return null;
    const loadedMb = (dlProg.loadedBytes / (1024 * 1024)).toFixed(1);
    if (typeof dlProg.totalBytes === "number" && dlProg.totalBytes > 0) {
      const totalMb = (dlProg.totalBytes / (1024 * 1024)).toFixed(1);
      const pct = dlProg.percent !== undefined ? `${dlProg.percent}% · ` : "";
      return `${pct}${loadedMb} / ${totalMb} MB`;
    }
    return `${loadedMb} MB`;
  })();

  return (
    <>
      {/* 1. Lazy Mojang EULA + BMCLAPI Vanilla Asset Download Dialog */}
      <Dialog
        open={wb.eulaModalOpen}
        onOpenChange={(_, d) => {
          if (!d.open && downloadingAssets) return;
          wb.setEulaModalOpen(d.open);
        }}
      >
        <DialogSurface className="rb-dialog-surface" style={{ maxWidth: 520 }}>
          <DialogBody>
            <DialogTitle>下载 Minecraft 原版贴图与模型缓存</DialogTitle>
            <DialogContent style={{ display: "flex", flexDirection: "column", gap: 12, paddingTop: 6 }}>
              <Body1>
                出于版权合规要求，软件安装包内不附带游戏原版素材。本机尚未缓存{" "}
                <strong>MC&nbsp;{wb.detail?.project.record.versionId ?? "1.21.11"}</strong> 原版贴图——同意条款后将从官方源或
                BMCLAPI 加速源按需下载，仅提取方块纹理与模型到本地缓存并立即删除临时文件。
              </Body1>

              <Field label="下载来源">
                <RadioGroup
                  layout="horizontal"
                  disabled={downloadingAssets}
                  value={mirror}
                  onChange={(_, d) => setMirror(d.value as "auto" | "bmclapi" | "mojang")}
                >
                  <Radio value="auto" label="自动选源（推荐）" />
                  <Radio value="bmclapi" label="BMCLAPI 国内加速" />
                  <Radio value="mojang" label="Mojang 官方源" />
                </RadioGroup>
              </Field>

              <Checkbox
                disabled={downloadingAssets}
                checked={eulaAccepted}
                onChange={(_, d) => setEulaAccepted(Boolean(d.checked))}
                label={
                  <span>
                    继续即代表我已阅读并同意{" "}
                    <Link href={t("eula.url")} target="_blank" rel="noreferrer">
                      Minecraft 最终用户许可协议 (EULA)
                    </Link>
                  </span>
                }
              />

              {(downloadingAssets || dlProg) && (
                <div
                  className="rb-section-card"
                  style={{ display: "flex", flexDirection: "column", gap: 6, padding: "10px 12px" }}
                  aria-live="polite"
                >
                  <div className="rb-row-between" style={{ gap: 8 }}>
                    <Caption1 style={{ fontWeight: 600 }}>
                      {dlProg?.message ?? "正在准备下载原版资源…"}
                    </Caption1>
                    {dlBytesText && (
                      <Caption1 className="rb-mono" style={{ color: "var(--colorNeutralForeground2)", whiteSpace: "nowrap" }}>
                        {dlBytesText}
                      </Caption1>
                    )}
                  </div>
                  <ProgressBar
                    value={
                      dlProg?.phase === "downloading" && typeof dlProg.percent === "number"
                        ? dlProg.percent / 100
                        : undefined
                    }
                  />
                </div>
              )}
            </DialogContent>
            <DialogActions
              fluid
              style={{ display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "nowrap" }}
            >
              <Button
                appearance="secondary"
                style={{ whiteSpace: "nowrap" }}
                disabled={downloadingAssets}
                onClick={() => wb.setEulaModalOpen(false)}
              >
                暂不下载（纯色预览）
              </Button>
              <Button
                appearance="primary"
                style={{ whiteSpace: "nowrap" }}
                disabled={!eulaAccepted || downloadingAssets}
                icon={downloadingAssets ? <Spinner size="tiny" /> : <CloudArrowDownRegular />}
                onClick={async () => {
                  setDownloadingAssets(true);
                  try {
                    await wb.downloadVanillaAssets(mirror);
                  } finally {
                    setDownloadingAssets(false);
                  }
                }}
              >
                {downloadingAssets ? dlButtonLabel : "同意并下载"}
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

      {/* 4. New / Import Project Dialog (Blueprint + Local World Tabs) */}
      <Dialog open={wb.newProjectModalOpen} onOpenChange={(_, d) => wb.setNewProjectModalOpen(d.open)}>
        <DialogSurface className="rb-dialog-surface" style={{ maxWidth: 560 }}>
          <DialogBody>
            <DialogTitle>新建工程</DialogTitle>
            <DialogContent
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 10,
                paddingTop: 6,
                overflowX: "hidden",
                maxHeight: "calc(100vh - 180px)",
              }}
            >
              <TabList
                size="small"
                selectedValue={wb.newProjectModalTab}
                onTabSelect={(_, d) => {
                  wb.setNewProjectModalTab(d.value as "blueprint" | "world");
                  setImportError(null);
                }}
              >
                <Tab value="blueprint">蓝图文件 (.litematic / .schem / .nbt)</Tab>
                <Tab value="world">本地存档 (Java 1.21.11)</Tab>
              </TabList>

              <Field label="显示名称（可选）">
                <Input
                  value={newName}
                  onChange={(_, d) => setNewName(d.value)}
                  placeholder={wb.newProjectModalTab === "world" ? "留空自动取存档与区域名称" : "留空自动取蓝图文件名"}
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

              {wb.newProjectModalTab === "blueprint" ? (
                <>
                  <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
                    同版无损支持 Java 1.21.11（4671）与 Java 26.2（4903）蓝图（不做跨版本升级）
                  </Caption1>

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
                </>
              ) : (
                <>
                  <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
                    仅支持同版 Java 1.21.11（DataVersion 4671）存档单区域提取与直写。打开前请先退出该存档并自行保留一份完整备份（Renoblock 不会替你复制整份存档）。
                  </Caption1>

                  <Field label="本地存档目录（含 level.dat 与 region）">
                    <div className="rb-row" style={{ gap: 6 }}>
                      <Input
                        style={{ flex: 1, minWidth: 0 }}
                        input={{ style: { minWidth: 0 } }}
                        aria-label="本地存档目录路径"
                        value={worldDir}
                        onChange={(_, d) => {
                          setWorldDir(d.value);
                          if (worldScan && worldScan.worldDir !== d.value.trim()) setWorldScan(null);
                          if (importError) setImportError(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void runWorldScan();
                        }}
                        placeholder="如 C:\...\saves\MyWorld_copy"
                      />
                      <Button
                        appearance="outline"
                        icon={<FolderOpenRegular />}
                        style={{ whiteSpace: "nowrap" }}
                        onClick={() => void handlePickWorldFolder()}
                      >
                        选目录
                      </Button>
                      <Button
                        appearance="secondary"
                        icon={worldScanning ? <Spinner size="tiny" /> : <SearchRegular />}
                        style={{ whiteSpace: "nowrap" }}
                        disabled={worldScanning || !worldDir.trim()}
                        onClick={() => void runWorldScan()}
                      >
                        扫描
                      </Button>
                    </div>
                  </Field>

                  <Field label="目标维度">
                    <RadioGroup
                      layout="horizontal"
                      value={worldDimension}
                      onChange={(_, d) => {
                        const nextDim = d.value as DimensionId;
                        setWorldDimension(nextDim);
                        if (worldDir.trim()) void runWorldScan(worldDir, nextDim);
                      }}
                    >
                      <Radio value="minecraft:overworld" label="主世界" />
                      <Radio value="minecraft:the_nether" label="下界" />
                      <Radio value="minecraft:the_end" label="末地" />
                    </RadioGroup>
                  </Field>

                  {worldScan && (
                    <div
                      className="rb-section-card"
                      style={{ display: "flex", flexDirection: "column", gap: 6, padding: "8px 10px" }}
                    >
                      <div className="rb-row-between" style={{ gap: 8 }}>
                        <strong style={{ fontSize: 12.5 }}>
                          {worldScan.levelName || "未命名存档"}
                        </strong>
                        <Caption1 className="rb-mono" style={{ color: "var(--colorNeutralForeground2)" }}>
                          {worldScan.versionName ? `MC ${worldScan.versionName}` : "未知版本"}
                          {worldScan.dataVersion ? ` (dv=${worldScan.dataVersion})` : ""}
                        </Caption1>
                      </div>
                      <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
                        有效区域 {worldScan.validRegionCount} 个 · 已生成区块 {worldScan.populatedChunkSlots} 个（耗时 {Math.round(worldScan.elapsedMs)} ms）
                      </Caption1>
                      {worldScan.dataVersion !== undefined && worldScan.dataVersion !== 4671 && (
                        <Caption1 style={{ color: "var(--colorPaletteRedForeground1)" }}>
                          检测到该存档 DataVersion 为 {worldScan.dataVersion}，当前本地存档提取与直写仅支持 Java 1.21.11（4671）。
                        </Caption1>
                      )}
                      <div className="rb-row" style={{ flexWrap: "wrap", gap: 6, marginTop: 2 }}>
                        {worldScan.playerPos && (
                          <Button
                            size="small"
                            appearance="outline"
                            style={{ fontSize: 12, minHeight: 26, height: "auto", padding: "3px 9px" }}
                            onClick={() => {
                              const targetDim = worldScan.playerDimension ?? worldDimension;
                              if (targetDim !== worldDimension) setWorldDimension(targetDim);
                              applyCenterQuickBounds(
                                worldScan.playerPos!.x,
                                worldScan.playerPos!.y,
                                worldScan.playerPos!.z,
                                targetDim,
                              );
                            }}
                          >
                            填玩家下线点 ±16 格 ({worldScan.playerPos.x}, {worldScan.playerPos.y}, {worldScan.playerPos.z})
                          </Button>
                        )}
                        {worldScan.spawnPos && worldDimension === "minecraft:overworld" && (
                          <Button
                            size="small"
                            appearance="outline"
                            style={{ fontSize: 12, minHeight: 26, height: "auto", padding: "3px 9px" }}
                            onClick={() =>
                              applyCenterQuickBounds(
                                worldScan.spawnPos!.x,
                                worldScan.spawnPos!.y,
                                worldScan.spawnPos!.z,
                                "minecraft:overworld",
                              )
                            }
                          >
                            填出生点 ±16 格 ({worldScan.spawnPos.x}, {worldScan.spawnPos.y}, {worldScan.spawnPos.z})
                          </Button>
                        )}
                        {worldScan.regionSummaries[0] && (
                          <Button
                            size="small"
                            appearance="outline"
                            style={{ fontSize: 12, minHeight: 26, height: "auto", padding: "3px 9px" }}
                            onClick={() => {
                              const b = worldScan.regionSummaries[0]!.worldBoundsXZ;
                              applyCenterQuickBounds(
                                Math.floor((b.minX + b.maxX) / 2),
                                68,
                                Math.floor((b.minZ + b.maxZ) / 2),
                                worldDimension,
                              );
                            }}
                          >
                            填首片已加载区块 (32×32)
                          </Button>
                        )}
                      </div>
                    </div>
                  )}

                  <Field
                    label={
                      parsedWorldBounds
                        ? `提取坐标范围（${parsedWorldBounds.sx}×${parsedWorldBounds.sy}×${parsedWorldBounds.sz} · ${parsedWorldBounds.volume.toLocaleString()} 格）`
                        : "提取坐标范围（请输入整数，且最小坐标 ≤ 最大坐标）"
                    }
                  >
                    <div
                      style={{
                        display: "grid",
                        gridTemplateColumns: "34px repeat(3, minmax(0, 1fr))",
                        gap: 6,
                        alignItems: "center",
                        width: "100%",
                      }}
                    >
                      <Caption1 style={{ color: "var(--colorNeutralForeground2)", whiteSpace: "nowrap" }}>最小</Caption1>
                      <Input
                        size="small"
                        style={{ minWidth: 0, width: "100%" }}
                        input={{ style: { minWidth: 0, width: "100%" } }}
                        aria-label="最小 X"
                        value={worldMinX}
                        onChange={(_, d) => setWorldMinX(d.value)}
                        contentBefore="X"
                      />
                      <Input
                        size="small"
                        style={{ minWidth: 0, width: "100%" }}
                        input={{ style: { minWidth: 0, width: "100%" } }}
                        aria-label="最小 Y"
                        value={worldMinY}
                        onChange={(_, d) => setWorldMinY(d.value)}
                        contentBefore="Y"
                      />
                      <Input
                        size="small"
                        style={{ minWidth: 0, width: "100%" }}
                        input={{ style: { minWidth: 0, width: "100%" } }}
                        aria-label="最小 Z"
                        value={worldMinZ}
                        onChange={(_, d) => setWorldMinZ(d.value)}
                        contentBefore="Z"
                      />
                      <Caption1 style={{ color: "var(--colorNeutralForeground2)", whiteSpace: "nowrap" }}>最大</Caption1>
                      <Input
                        size="small"
                        style={{ minWidth: 0, width: "100%" }}
                        input={{ style: { minWidth: 0, width: "100%" } }}
                        aria-label="最大 X"
                        value={worldMaxX}
                        onChange={(_, d) => setWorldMaxX(d.value)}
                        contentBefore="X"
                      />
                      <Input
                        size="small"
                        style={{ minWidth: 0, width: "100%" }}
                        input={{ style: { minWidth: 0, width: "100%" } }}
                        aria-label="最大 Y"
                        value={worldMaxY}
                        onChange={(_, d) => setWorldMaxY(d.value)}
                        contentBefore="Y"
                      />
                      <Input
                        size="small"
                        style={{ minWidth: 0, width: "100%" }}
                        input={{ style: { minWidth: 0, width: "100%" } }}
                        aria-label="最大 Z"
                        value={worldMaxZ}
                        onChange={(_, d) => setWorldMaxZ(d.value)}
                        contentBefore="Z"
                      />
                    </div>
                  </Field>
                </>
              )}

              {importError && (
                <Caption1 role="alert" style={{ color: "var(--colorPaletteRedForeground1)" }}>
                  {importError}
                </Caption1>
              )}
            </DialogContent>
            <DialogActions fluid style={{ display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "nowrap" }}>
              <Button appearance="secondary" style={{ whiteSpace: "nowrap" }} onClick={() => wb.setNewProjectModalOpen(false)}>
                取消
              </Button>
              {wb.newProjectModalTab === "world" && (
                <Button
                  appearance="primary"
                  style={{ whiteSpace: "nowrap" }}
                  disabled={worldImporting || !worldDir.trim() || !parsedWorldBounds}
                  icon={worldImporting ? <Spinner size="tiny" /> : <FolderOpenRegular />}
                  onClick={() => void handleImportWorld()}
                >
                  {worldImporting ? "正在读取存档区域…" : "导入存档区域"}
                </Button>
              )}
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>

      {/* 5. Unified Tier-2 Centered Blocking Error Dialog (single consistent style for all blocking errors) */}
      <Dialog
        open={Boolean(wb.blockingError)}
        onOpenChange={(_, d) => {
          if (!d.open) wb.clearBlockingError();
        }}
      >
        <DialogSurface className="rb-dialog-surface" style={{ maxWidth: 480 }}>
          <DialogBody>
            <DialogTitle>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <ErrorCircleRegular
                  fontSize={20}
                  style={{ color: "var(--colorPaletteRedForeground1)", flexShrink: 0 }}
                />
                <span>{displayBlockingError?.title ?? "操作未能完成"}</span>
              </span>
            </DialogTitle>
            <DialogContent style={{ display: "flex", flexDirection: "column", gap: 10, paddingTop: 6 }}>
              <Body1 style={{ overflowWrap: "anywhere" }}>{displayBlockingError?.summary}</Body1>

              {displayBlockingError?.nextStep && (
                <div
                  className="rb-section-card"
                  style={{ padding: "8px 10px", background: "var(--colorNeutralBackground2)" }}
                >
                  <Caption1 style={{ color: "var(--colorNeutralForeground1)" }}>
                    <strong>建议处理：</strong>
                    {displayBlockingError.nextStep}
                  </Caption1>
                </div>
              )}

              {displayBlockingError?.rawDetail && displayBlockingError.rawDetail !== displayBlockingError.summary && (
                <details>
                  <summary
                    style={{
                      cursor: "pointer",
                      fontSize: 12,
                      color: "var(--colorNeutralForeground2)",
                      userSelect: "none",
                    }}
                  >
                    查看技术详情
                  </summary>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6 }}>
                    <pre
                      className="rb-mono"
                      style={{
                        margin: 0,
                        padding: 8,
                        borderRadius: "var(--borderRadiusMedium)",
                        background: "var(--colorNeutralBackground2)",
                        whiteSpace: "pre-wrap",
                        overflowWrap: "anywhere",
                        maxHeight: 140,
                        overflowY: "auto",
                        fontSize: 11.5,
                      }}
                    >
                      {displayBlockingError.rawDetail}
                    </pre>
                    <div style={{ display: "flex", justifyContent: "flex-end" }}>
                      <Button
                        size="small"
                        appearance="subtle"
                        icon={<CopyRegular />}
                        onClick={() => void copyText(displayBlockingError?.rawDetail ?? "", "技术详情")}
                      >
                        复制技术详情
                      </Button>
                    </div>
                  </div>
                </details>
              )}
            </DialogContent>
            <DialogActions fluid style={{ display: "flex", justifyContent: "flex-end" }}>
              <Button appearance="primary" onClick={() => wb.clearBlockingError()}>
                知道了
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </>
  );
}
