import { useState } from "react";
import {
  Badge,
  Button,
  Caption1,
  Checkbox,
  Divider,
  Dropdown,
  Input,
  Option,
  Switch,
  Tab,
  TabList,
  Textarea,
  Tooltip,
} from "@fluentui/react-components";
import {
  AddRegular,
  ArrowDownloadRegular,
  ArrowUploadRegular,
  CheckmarkCircleRegular,
  ClipboardTextLtrRegular,
  CopyRegular,
  DeleteRegular,
  DocumentTextRegular,
  EyedropperRegular,
  FlashlightRegular,
  LocationRegular,
  ProhibitedRegular,
  SelectObjectRegular,
  SparkleRegular,
  WarningRegular,
} from "@fluentui/react-icons";
import type {
  Bounds3,
  LandmarkProtectionLevel,
  ProjectEdgePolicy,
  SurvivalProgressPreset,
  ZoneIntentRule,
} from "@renoblock/contracts";
import { browserPlatform } from "../client/platform.js";
import { t } from "../i18n/index.js";
import type { InspectorTabId, WorkbenchController } from "../state/useWorkbench.js";
import { HudPop, PanelSlideRight } from "./motion.js";
import type { ViewportImperativeApi } from "./ViewportCanvas.js";

interface RightInspectorProps {
  wb: WorkbenchController;
  viewportApiRef: React.MutableRefObject<ViewportImperativeApi | null>;
}

const INTENSITY_LABELS: Record<ZoneIntentRule["intensity"], string> = {
  locked: "严格锁定（禁止改动）",
  reskin: "仅换皮（保结构）",
  light_remodel: "轻度改建",
  deep_rebuild: "深度翻新",
};

const EDGE_POLICY_LABELS: Record<ProjectEdgePolicy, string> = {
  ask_if_cut: "遇到被切断道路/邻房时先询问（默认）",
  preserve_seamless: "无缝衔接外部环境（保护边缘接口）",
  standalone_framed: "独立成景（允许边缘自由收边）",
};

const SURVIVAL_PRESET_LABELS: Record<SurvivalProgressPreset, string> = {
  early: "前期生存（木/圆石/常见建材）",
  mid_nether: "中期生存（含下界/深板岩/铜）",
  late_end: "后期生存（含末地/全生存可获取）",
};

export function RightInspector({ wb, viewportApiRef }: RightInspectorProps) {
  const detail = wb.detail;
  const [planFeedback, setPlanFeedback] = useState("");
  const [draftLabel, setDraftLabel] = useState("重点区域");
  const [draftIntensity, setDraftIntensity] = useState<ZoneIntentRule["intensity"]>("light_remodel");
  const [draftLandmark, setDraftLandmark] = useState<LandmarkProtectionLevel>("none");
  const [draftNote, setDraftNote] = useState("");
  const [banInput, setBanInput] = useState("");
  const [packPathInput, setPackPathInput] = useState("");
  const [recycleFirst, setRecycleFirst] = useState(true);
  const [exportPathInput, setExportPathInput] = useState("");

  if (!detail) return null;
  const record = detail.project.record;
  const activePlan = detail.activePlan;
  const audit = detail.detail.activeAudit;
  const darkSummary = detail.detail.darkSpotsSummary;
  const bom = wb.lastExport?.bom ?? detail.detail.activeBom;

  const nudgeDraft = (face: "minX" | "maxX" | "minY" | "maxY" | "minZ" | "maxZ", delta: number) => {
    if (!wb.boxDraft) return;
    let { x: minX, y: minY, z: minZ } = wb.boxDraft.min;
    let { x: maxX, y: maxY, z: maxZ } = wb.boxDraft.max;
    if (face === "minX") minX = Math.min(maxX, minX + delta);
    if (face === "maxX") maxX = Math.max(minX, maxX + delta);
    if (face === "minY") minY = Math.min(maxY, minY + delta);
    if (face === "maxY") maxY = Math.max(minY, maxY + delta);
    if (face === "minZ") minZ = Math.min(maxZ, minZ + delta);
    if (face === "maxZ") maxZ = Math.max(minZ, maxZ + delta);
    const b: Bounds3 = {
      min: { x: minX, y: minY, z: minZ },
      max: { x: maxX, y: maxY, z: maxZ },
    };
    wb.setBoxDraft(b);
  };

  const saveBoxRule = async () => {
    if (!wb.boxDraft) return;
    const rule: ZoneIntentRule = {
      id: `z_${Date.now().toString(36)}`,
      label: draftLabel.trim() || "未命名区域",
      bounds: wb.boxDraft,
      intensity: draftIntensity,
      ...(draftLandmark !== "none" ? { landmarkProtection: draftLandmark } : {}),
      ...(draftNote.trim() ? { note: draftNote.trim() } : {}),
    };
    const nextRules = [...record.zoneRules, rule];
    const ok = await wb.patchActiveProject({ zoneRules: nextRules }, `已新增区域规则「${rule.label}」`);
    if (ok) {
      wb.setBoxDraft(null);
      setDraftNote("");
    }
  };

  const removeRule = async (ruleId: string) => {
    const nextRules = record.zoneRules.filter((r) => r.id !== ruleId);
    await wb.patchActiveProject({ zoneRules: nextRules }, "已删除区域规则");
  };

  const addBanManually = async () => {
    const raw = banInput.trim().toLowerCase();
    if (!raw) return;
    const id = raw.includes(":") ? raw : `minecraft:${raw}`;
    if (!record.survivalFilter.bannedBlockIds.includes(id)) {
      await wb.toggleBlockBan(id);
    }
    setBanInput("");
  };

  const addPackByPath = async () => {
    const p = packPathInput.trim().replace(/^["']|["']$/g, "");
    if (!p) return;
    const next = record.customPackPaths.includes(p) ? record.customPackPaths : [...record.customPackPaths, p];
    const ok = await wb.patchActiveProject({ customPackPaths: next }, "已挂载自定义资源包", true);
    if (ok) setPackPathInput("");
  };

  const removePack = async (packPath: string) => {
    const next = record.customPackPaths.filter((p) => p !== packPath);
    await wb.patchActiveProject({ customPackPaths: next }, "已移除自定义资源包", true);
  };

  const copyBom = async (format: "md" | "csv") => {
    if (!bom) return;
    const text =
      format === "csv"
        ? [
            "category,blockId,count",
            ...bom.netPlace.map((e) => `net_place,${e.blockId},${e.count}`),
            ...bom.inPlaceToolConvert.map((e) => `tool_convert,${e.fromBlockId}->${e.toBlockId},${e.count}`),
            ...bom.demolish.map((e) => `demolish,${e.blockId},${e.count}`),
          ].join("\n")
        : [
            `# ${record.displayName} 生存材料单（就地回收省料 ${bom.recycleSavingsCount} 格）`,
            "",
            "## 需新备方块",
            ...bom.netPlace.map((e) => `- \`${e.blockId}\`: ${e.count}`),
            ...(bom.inPlaceToolConvert.length > 0
              ? ["", "## 原地工具加工（去皮/涂蜡等）", ...bom.inPlaceToolConvert.map((e) => `- \`${e.fromBlockId}\` → \`${e.toBlockId}\` (${e.tool}): ${e.count}`)]
              : []),
            ...(bom.demolish.length > 0
              ? ["", "## 拆除回收", ...bom.demolish.map((e) => `- \`${e.blockId}\`: ${e.count}`)]
              : []),
          ].join("\n");
    const ok = await browserPlatform.copyText(text);
    wb.pushToast(ok ? "success" : "warning", ok ? `已复制 ${format.toUpperCase()} 材料单` : "复制失败");
  };

  return (
    <PanelSlideRight visible={wb.inspectorOpen} unmountOnExit>
      <aside className="rb-inspector" aria-label="右侧工程检查器">
        <div style={{ padding: "8px 10px 0", borderBottom: "1px solid var(--colorNeutralStroke2)" }}>
          <TabList
            size="small"
            selectedValue={wb.inspectorTab}
            onTabSelect={(_, d) => wb.setInspectorTab(d.value as InspectorTabId)}
          >
            <Tab value="review">
              {t("tab.review")}
              {activePlan?.status === "proposed" && (
                <Badge size="extra-small" color="important" style={{ marginLeft: 5 }}>
                  1
                </Badge>
              )}
            </Tab>
            <Tab value="rules">
              {t("tab.rules")}
              {record.zoneRules.length > 0 && (
                <Badge size="extra-small" appearance="tint" color="brand" style={{ marginLeft: 5 }}>
                  {record.zoneRules.length}
                </Badge>
              )}
            </Tab>
            <Tab value="export">{t("tab.export")}</Tab>
          </TabList>
        </div>

        <div className="rb-inspector-scroll">
          {/* TAB 1: 审阅与方案 */}
          {wb.inspectorTab === "review" && (
            <>
              {/* Project summary metrics */}
              <div className="rb-section-card">
                <div className="rb-row-between">
                  <strong style={{ fontSize: 13 }}>{record.displayName}</strong>
                  <Badge size="small" appearance="tint" color="informative">
                    Rev {record.revision} · MC {record.versionId}
                  </Badge>
                </div>
                <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
                  尺寸 {detail.detail.baseSize.x}×{detail.detail.baseSize.y}×{detail.detail.baseSize.z} ·
                  自然地形占比 {(detail.detail.naturalRatio * 100).toFixed(0)}%
                </Caption1>
                <div className="rb-row" style={{ flexWrap: "wrap" }}>
                  <Badge size="small" appearance="tint" color="danger">
                    红锁 {detail.detail.lockStats.red}
                  </Badge>
                  <Badge size="small" appearance="tint" color="important">
                    橙换皮 {detail.detail.lockStats.orangeReskin}
                  </Badge>
                  <Badge size="small" appearance="tint" color="warning">
                    黄锁 {detail.detail.lockStats.yellow}
                  </Badge>
                  <Badge size="small" appearance="tint" color="success">
                    绿自由 {detail.detail.lockStats.green}
                  </Badge>
                </div>
              </div>

              {/* AI Plan Proposal approval card */}
              {activePlan && (
                <div
                  className="rb-section-card"
                  style={{
                    borderColor:
                      activePlan.status === "proposed"
                        ? "var(--colorBrandStroke1)"
                        : "var(--colorNeutralStroke2)",
                  }}
                >
                  <div className="rb-row-between">
                    <div className="rb-row">
                      <SparkleRegular fontSize={16} style={{ color: "var(--colorBrandForeground1)" }} />
                      <strong style={{ fontSize: 13 }}>{t("review.planTitle")}</strong>
                    </div>
                    <Badge
                      size="small"
                      appearance="tint"
                      color={
                        activePlan.status === "approved"
                          ? "success"
                          : activePlan.status === "changes_requested"
                            ? "danger"
                            : "warning"
                      }
                    >
                      {activePlan.status === "approved"
                        ? "已批准"
                        : activePlan.status === "changes_requested"
                          ? "需修改"
                          : "待审批"}
                    </Badge>
                  </div>
                  <Caption1 style={{ fontWeight: 600 }}>提交方：{activePlan.proposedByClient}</Caption1>
                  <Caption1 style={{ color: "var(--colorNeutralForeground2)", whiteSpace: "pre-wrap" }}>
                    {activePlan.summary}
                  </Caption1>
                  {activePlan.plannedGroups.length > 0 && (
                    <div className="rb-row" style={{ flexWrap: "wrap" }}>
                      {activePlan.plannedGroups.map((g) => (
                        <Tooltip key={g.groupId} content={g.description} relationship="description">
                          <Badge size="small" appearance="outline" className="rb-mono">
                            {g.groupId}
                          </Badge>
                        </Tooltip>
                      ))}
                    </div>
                  )}
                  {activePlan.status === "proposed" && (
                    <>
                      <Textarea
                        size="small"
                        rows={2}
                        value={planFeedback}
                        onChange={(_, d) => setPlanFeedback(d.value)}
                        placeholder="可选补充审批意见（如屋顶改深色橡木、保留东侧走廊）"
                      />
                      <div className="rb-row">
                        <Button
                          size="small"
                          appearance="primary"
                          onClick={() => void wb.decideActivePlan("approved", planFeedback.trim() || undefined)}
                        >
                          {t("review.approve")}
                        </Button>
                        <Button
                          size="small"
                          appearance="secondary"
                          onClick={() =>
                            void wb.decideActivePlan("changes_requested", planFeedback.trim() || "请根据意见微调方案")
                          }
                        >
                          {t("review.requestChanges")}
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              )}

              {/* Strict approval toggle */}
              <div className="rb-section-card">
                <div className="rb-row-between">
                  <div>
                    <div style={{ fontSize: 12, fontWeight: 600 }}>施工前要求在工作台点确认</div>
                    <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                      开启后 AI 提交方案需你批准才能改方块
                    </Caption1>
                  </div>
                  <Switch
                    checked={Boolean(record.requireWebUiApproval)}
                    onChange={(_, d) =>
                      void wb.patchActiveProject(
                        { requireWebUiApproval: d.checked },
                        d.checked ? "已开启严格审批门禁" : "已切回自由施工模式",
                      )
                    }
                  />
                </div>
              </div>

              {/* Offline Audit Findings (click to fly camera!) */}
              <div className="rb-section-card">
                <div className="rb-row-between">
                  <div className="rb-row">
                    {!audit ? (
                      <Caption1 style={{ fontWeight: 600 }}>{t("review.auditNone")}</Caption1>
                    ) : audit.passed ? (
                      <>
                        <CheckmarkCircleRegular style={{ color: "var(--colorPaletteGreenForeground1)" }} />
                        <strong style={{ fontSize: 13 }}>{t("review.auditPass")}</strong>
                      </>
                    ) : (
                      <>
                        <WarningRegular style={{ color: "var(--colorPaletteRedForeground1)" }} />
                        <strong style={{ fontSize: 13 }}>
                          {t("review.auditFail")}（{audit.newRegressions.length}）
                        </strong>
                      </>
                    )}
                  </div>
                </div>

                {audit && audit.newRegressions.length > 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    {audit.newRegressions.slice(0, 16).map((f, idx) => (
                      <div
                        key={`${f.ruleId}-${idx}`}
                        style={{
                          padding: "6px 8px",
                          borderRadius: 7,
                          border: "1px solid var(--colorPaletteRedBorderActive)",
                          background: "var(--colorPaletteRedBackground1)",
                          display: "flex",
                          flexDirection: "column",
                          gap: 3,
                        }}
                      >
                        <div className="rb-row-between">
                          <span className="rb-mono" style={{ fontWeight: 600 }}>
                            {f.ruleId}
                          </span>
                          <Button
                            size="small"
                            appearance="subtle"
                            icon={<LocationRegular />}
                            onClick={() => viewportApiRef.current?.flyToPoint(f.pos)}
                          >
                            ({f.pos.x},{f.pos.y},{f.pos.z})
                          </Button>
                        </div>
                        <Caption1>{f.message}</Caption1>
                      </div>
                    ))}
                  </div>
                )}

                {audit && audit.advisories.length > 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <Caption1 style={{ color: "var(--colorNeutralForeground2)", fontWeight: 600 }}>
                      温和提示（{audit.advisories.length}）
                    </Caption1>
                    {audit.advisories.slice(0, 8).map((a, idx) => (
                      <div key={`adv-${idx}`} className="rb-row-between" style={{ fontSize: 12 }}>
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {a.message}
                        </span>
                        <Button
                          size="small"
                          appearance="subtle"
                          icon={<LocationRegular />}
                          onClick={() => viewportApiRef.current?.flyToPoint(a.pos)}
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Spawnable Dark Spots quick fly-to */}
              <div className="rb-section-card">
                <div className="rb-row-between">
                  <div className="rb-row">
                    <FlashlightRegular fontSize={15} />
                    <strong style={{ fontSize: 13 }}>{t("review.darkSpots")}</strong>
                  </div>
                  <Button
                    size="small"
                    appearance={wb.showDarkSpots ? "primary" : "outline"}
                    onClick={() => wb.setShowDarkSpots((v) => !v)}
                  >
                    {wb.showDarkSpots ? "已显红框" : "3D 标出"}
                  </Button>
                </div>
                <div className="rb-row">
                  <Badge size="small" appearance="tint" color={darkSummary.enclosed > 0 ? "danger" : "success"}>
                    {t("review.enclosed")} {darkSummary.enclosed}
                  </Badge>
                  <Badge size="small" appearance="tint" color={darkSummary.nightOnly > 0 ? "warning" : "success"}>
                    {t("review.nightOnly")} {darkSummary.nightOnly}
                  </Badge>
                </div>
                {darkSummary.coords.length > 0 && (
                  <div className="rb-row" style={{ flexWrap: "wrap", maxHeight: 92, overflowY: "auto" }}>
                    {darkSummary.coords.slice(0, 18).map(([x, y, z], i) => (
                      <Button
                        key={`${x},${y},${z},${i}`}
                        size="small"
                        appearance="subtle"
                        className="rb-mono"
                        onClick={() => {
                          wb.setShowDarkSpots(true);
                          viewportApiRef.current?.flyToPoint({ x, y, z });
                        }}
                      >
                        ({x},{y},{z})
                      </Button>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}

          {/* TAB 2: 规则与选材 */}
          {wb.inspectorTab === "rules" && (
            <>
              {/* Active 3D Box Draft Editor */}
              <HudPop visible={wb.boxDraft !== null} unmountOnExit>
                <div
                  className="rb-section-card"
                  style={{ borderColor: "var(--colorBrandStroke1)", background: "var(--colorBrandBackground2)" }}
                >
                  {wb.boxDraft && (
                    <>
                      <div className="rb-row-between">
                        <strong style={{ fontSize: 13 }}>新建 3D 区域规则</strong>
                        <span className="rb-mono">
                          [{wb.boxDraft.min.x}..{wb.boxDraft.max.x}, Y={wb.boxDraft.min.y}..{wb.boxDraft.max.y},{" "}
                          {wb.boxDraft.min.z}..{wb.boxDraft.max.z}]
                        </span>
                      </div>

                      {/* 6-face +/-1 nudge */}
                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 4 }}>
                        {(
                          [
                            ["minX", "X-"],
                            ["maxX", "X+"],
                            ["minY", "Y-"],
                            ["maxY", "Y+"],
                            ["minZ", "Z-"],
                            ["maxZ", "Z+"],
                          ] as const
                        ).map(([k, lbl]) => (
                          <div key={k} className="rb-row-between" style={{ fontSize: 11.5 }}>
                            <span>{lbl}</span>
                            <div className="rb-row">
                              <Button size="small" appearance="subtle" onClick={() => nudgeDraft(k, -1)}>
                                -1
                              </Button>
                              <Button size="small" appearance="subtle" onClick={() => nudgeDraft(k, 1)}>
                                +1
                              </Button>
                            </div>
                          </div>
                        ))}
                      </div>

                      <Input
                        size="small"
                        value={draftLabel}
                        onChange={(_, d) => setDraftLabel(d.value)}
                        placeholder="区域名称（如：东侧花园 / 主塔屋顶）"
                      />
                      <Dropdown
                        size="small"
                        value={INTENSITY_LABELS[draftIntensity]}
                        selectedOptions={[draftIntensity]}
                        onOptionSelect={(_, d) => setDraftIntensity(d.optionValue as ZoneIntentRule["intensity"])}
                      >
                        {(Object.keys(INTENSITY_LABELS) as ZoneIntentRule["intensity"][]).map((k) => (
                          <Option key={k} value={k}>
                            {INTENSITY_LABELS[k]}
                          </Option>
                        ))}
                      </Dropdown>
                      <Dropdown
                        size="small"
                        value={
                          draftLandmark === "none"
                            ? "地标保护：无"
                            : draftLandmark === "strict"
                              ? "地标保护：严格原样"
                              : "地标保护：可微调质感"
                        }
                        selectedOptions={[draftLandmark]}
                        onOptionSelect={(_, d) => setDraftLandmark(d.optionValue as LandmarkProtectionLevel)}
                      >
                        <Option value="none">地标保护：无</Option>
                        <Option value="tweakable">地标保护：可微调质感</Option>
                        <Option value="strict">地标保护：严格原样</Option>
                      </Dropdown>
                      <Textarea
                        size="small"
                        rows={2}
                        value={draftNote}
                        onChange={(_, d) => setDraftNote(d.value)}
                        placeholder="批注给 AI（如：此处外墙未覆盖，请补齐深板岩包边）"
                      />
                      <div className="rb-row">
                        <Button size="small" appearance="primary" onClick={() => void saveBoxRule()}>
                          保存规则
                        </Button>
                        <Button size="small" appearance="secondary" onClick={() => wb.setBoxDraft(null)}>
                          取消
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              </HudPop>

              {/* Zone rules list */}
              <div className="rb-section-card">
                <div className="rb-row-between">
                  <strong style={{ fontSize: 13 }}>{t("rules.zones")}</strong>
                  <Button
                    size="small"
                    appearance={wb.toolMode === "box" ? "primary" : "outline"}
                    icon={<SelectObjectRegular />}
                    onClick={() => wb.setToolMode("box")}
                  >
                    3D 框选新增
                  </Button>
                </div>

                {record.zoneRules.length === 0 ? (
                  <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                    切到「2 3D 框选」模式在建筑上点两个对角方块，即可添加锁定区、改造强度或挑刺批注。
                  </Caption1>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    {record.zoneRules.map((z) => (
                      <div
                        key={z.id}
                        onMouseEnter={() => wb.setHoveredRuleId(z.id)}
                        onMouseLeave={() => wb.setHoveredRuleId(null)}
                        onClick={() => {
                          wb.setSelectedRuleId(z.id);
                          if (z.bounds) viewportApiRef.current?.flyToBounds(z.bounds);
                        }}
                        style={{
                          padding: "7px 9px",
                          borderRadius: 8,
                          border:
                            wb.selectedRuleId === z.id
                              ? "1px solid var(--colorBrandStroke1)"
                              : "1px solid var(--colorNeutralStroke2)",
                          background: "var(--colorNeutralBackground1)",
                          cursor: "pointer",
                          display: "flex",
                          flexDirection: "column",
                          gap: 3,
                        }}
                      >
                        <div className="rb-row-between">
                          <strong style={{ fontSize: 12.5 }}>{z.label ?? z.id}</strong>
                          <div className="rb-row">
                            <Badge
                              size="small"
                              appearance="tint"
                              color={
                                z.intensity === "locked"
                                  ? "danger"
                                  : z.intensity === "deep_rebuild"
                                    ? "warning"
                                    : "brand"
                              }
                            >
                              {INTENSITY_LABELS[z.intensity].split("（")[0]}
                            </Badge>
                            <Button
                              size="small"
                              appearance="subtle"
                              icon={<DeleteRegular />}
                              onClick={(e) => {
                                e.stopPropagation();
                                void removeRule(z.id);
                              }}
                            />
                          </div>
                        </div>
                        {z.bounds && (
                          <span className="rb-mono" style={{ color: "var(--colorNeutralForeground3)" }}>
                            [{z.bounds.min.x}..{z.bounds.max.x}, Y={z.bounds.min.y}..{z.bounds.max.y},{" "}
                            {z.bounds.min.z}..{z.bounds.max.z}]
                          </span>
                        )}
                        {z.note && <Caption1>{z.note}</Caption1>}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Edge policy */}
              <div className="rb-section-card">
                <strong style={{ fontSize: 13 }}>{t("rules.edgePolicy")}</strong>
                <Dropdown
                  size="small"
                  value={EDGE_POLICY_LABELS[record.edgePolicy ?? "ask_if_cut"]}
                  selectedOptions={[record.edgePolicy ?? "ask_if_cut"]}
                  onOptionSelect={(_, d) =>
                    void wb.patchActiveProject(
                      { edgePolicy: d.optionValue as ProjectEdgePolicy },
                      "已更新选区边界策略",
                    )
                  }
                >
                  {(Object.keys(EDGE_POLICY_LABELS) as ProjectEdgePolicy[]).map((k) => (
                    <Option key={k} value={k}>
                      {EDGE_POLICY_LABELS[k]}
                    </Option>
                  ))}
                </Dropdown>
              </div>

              {/* Survival Palette & Banned Blocks */}
              <div className="rb-section-card">
                <div className="rb-row-between">
                  <strong style={{ fontSize: 13 }}>{t("rules.survival")}</strong>
                  <Switch
                    checked={record.survivalFilter.enabled}
                    onChange={(_, d) =>
                      void wb.patchActiveProject(
                        { survivalFilter: { enabled: d.checked } },
                        d.checked ? "已开启生存选材过滤" : "已关闭生存选材过滤",
                      )
                    }
                  />
                </div>
                <Dropdown
                  size="small"
                  disabled={!record.survivalFilter.enabled}
                  value={SURVIVAL_PRESET_LABELS[record.survivalFilter.preset]}
                  selectedOptions={[record.survivalFilter.preset]}
                  onOptionSelect={(_, d) =>
                    void wb.patchActiveProject(
                      { survivalFilter: { preset: d.optionValue as SurvivalProgressPreset } },
                      "已切换生存进度档位",
                    )
                  }
                >
                  {(Object.keys(SURVIVAL_PRESET_LABELS) as SurvivalProgressPreset[]).map((k) => (
                    <Option key={k} value={k}>
                      {SURVIVAL_PRESET_LABELS[k]}
                    </Option>
                  ))}
                </Dropdown>

                <div className="rb-row">
                  <Input
                    size="small"
                    style={{ flex: 1 }}
                    value={banInput}
                    onChange={(_, d) => setBanInput(d.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void addBanManually();
                    }}
                    placeholder="输入方块 ID 拉黑（如 diamond_block）"
                  />
                  <Button size="small" appearance="outline" icon={<AddRegular />} onClick={() => void addBanManually()} />
                  <Tooltip content="切到 3D 吸管模式点方块拉黑（快捷键 3）" relationship="description">
                    <Button
                      size="small"
                      appearance={wb.toolMode === "eyedropper" ? "primary" : "outline"}
                      icon={<EyedropperRegular />}
                      onClick={() => wb.setToolMode("eyedropper")}
                    />
                  </Tooltip>
                </div>

                {record.survivalFilter.bannedBlockIds.length > 0 && (
                  <div className="rb-row" style={{ flexWrap: "wrap" }}>
                    {record.survivalFilter.bannedBlockIds.map((bid) => (
                      <Button
                        key={bid}
                        size="small"
                        appearance="subtle"
                        icon={<ProhibitedRegular />}
                        className="rb-mono"
                        onClick={() => void wb.toggleBlockBan(bid)}
                        title="点击移出禁用黑名单"
                      >
                        {bid.replace("minecraft:", "")} ×
                      </Button>
                    ))}
                  </div>
                )}
              </div>

              {/* Custom Resource Packs */}
              <div className="rb-section-card">
                <div className="rb-row-between">
                  <strong style={{ fontSize: 13 }}>{t("rules.packs")}</strong>
                  <Button
                    size="small"
                    appearance="outline"
                    icon={<ArrowUploadRegular />}
                    onClick={async () => {
                      const picked = await browserPlatform.pickResourcePackZip();
                      if (picked) await wb.uploadResourcePackZip(picked.fileName, picked.bytes);
                    }}
                  >
                    上传 .zip
                  </Button>
                </div>
                <div className="rb-row">
                  <Input
                    size="small"
                    style={{ flex: 1 }}
                    value={packPathInput}
                    onChange={(_, d) => setPackPathInput(d.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void addPackByPath();
                    }}
                    placeholder="或粘贴本机资源包文件夹/.zip 路径"
                  />
                  <Button size="small" appearance="outline" onClick={() => void addPackByPath()}>
                    挂载
                  </Button>
                </div>
                {record.customPackPaths.length === 0 ? (
                  <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                    当前使用原版 {record.versionId} 材质
                  </Caption1>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    {record.customPackPaths.map((p) => (
                      <div key={p} className="rb-row-between">
                        <span
                          className="rb-mono"
                          style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                          title={p}
                        >
                          {p.split(/[\\/]/).pop()}
                        </span>
                        <Button
                          size="small"
                          appearance="subtle"
                          icon={<DeleteRegular />}
                          onClick={() => void removePack(p)}
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}

          {/* TAB 3: 导出 */}
          {wb.inspectorTab === "export" && (
            <>
              <div className="rb-section-card">
                <strong style={{ fontSize: 13 }}>{t("export.title")}</strong>
                <Checkbox
                  checked={recycleFirst}
                  onChange={(_, d) => setRecycleFirst(Boolean(d.checked))}
                  label={t("export.recycleFirst")}
                />
                <Input
                  size="small"
                  value={exportPathInput}
                  onChange={(_, d) => setExportPathInput(d.value)}
                  placeholder="可选自定义输出路径（留空导出到工程 exports 目录）"
                />
                <Button
                  appearance="primary"
                  icon={<ArrowDownloadRegular />}
                  onClick={() => void wb.exportDelivery(recycleFirst, exportPathInput.trim() || undefined)}
                >
                  {t("export.run")}
                </Button>
                {wb.lastExport && (
                  <Caption1 className="rb-mono" style={{ wordBreak: "break-all", color: "var(--colorPaletteGreenForeground1)" }}>
                    已导出：{wb.lastExport.outputPath}（{(wb.lastExport.byteLength / 1024).toFixed(1)} KiB）
                  </Caption1>
                )}
              </div>

              {bom && (
                <div className="rb-section-card">
                  <div className="rb-row-between">
                    <strong style={{ fontSize: 13 }}>生存净材料单</strong>
                    <Badge size="small" appearance="tint" color="success">
                      就地回收省 {bom.recycleSavingsCount} 格
                    </Badge>
                  </div>
                  <div className="rb-row">
                    <Button size="small" appearance="outline" icon={<CopyRegular />} onClick={() => void copyBom("md")}>
                      {t("export.copyBomMd")}
                    </Button>
                    <Button size="small" appearance="outline" icon={<CopyRegular />} onClick={() => void copyBom("csv")}>
                      {t("export.copyBomCsv")}
                    </Button>
                  </div>
                  <Divider />
                  <Caption1 style={{ fontWeight: 600 }}>需新备方块（{bom.netPlace.length} 种）</Caption1>
                  <div style={{ display: "flex", flexDirection: "column", gap: 3, maxHeight: 220, overflowY: "auto" }}>
                    {bom.netPlace.slice(0, 40).map((e) => (
                      <div key={e.blockId} className="rb-row-between">
                        <span className="rb-mono">{e.blockId.replace("minecraft:", "")}</span>
                        <Badge size="small" appearance="outline">
                          ×{e.count}
                        </Badge>
                      </div>
                    ))}
                  </div>
                  {bom.inPlaceToolConvert.length > 0 && (
                    <>
                      <Divider />
                      <Caption1 style={{ fontWeight: 600 }}>
                        原地工具加工（去皮/涂蜡等：{bom.inPlaceToolConvert.reduce((s, e) => s + e.count, 0)} 格）
                      </Caption1>
                    </>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {/* Sticky Footer: AI Handoff Dual Buttons */}
        {wb.inspectorTab === "rules" && (
          <div className="rb-inspector-footer">
            <div className="rb-row">
              <Button
                size="small"
                appearance="secondary"
                icon={<ClipboardTextLtrRegular />}
                style={{ flex: 1 }}
                onClick={() => void wb.copyChangePrompt()}
              >
                {t("rules.copyPrompt")}
              </Button>
              <Button
                size="small"
                appearance="primary"
                icon={<DocumentTextRegular />}
                style={{ flex: 1 }}
                onClick={() => void wb.exportAnnotationsMd(false)}
              >
                {t("rules.exportMd")}
              </Button>
            </div>
            <Button
              size="small"
              appearance="subtle"
              onClick={() => void wb.exportAnnotationsMd(true)}
            >
              {t("rules.exportAllMd")}
            </Button>
          </div>
        )}
      </aside>
    </PanelSlideRight>
  );
}
