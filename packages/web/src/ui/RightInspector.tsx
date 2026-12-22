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
  EditRegular,
  EyedropperRegular,
  FlashlightRegular,
  LocationRegular,
  ProhibitedRegular,
  SelectObjectRegular,
  SparkleRegular,
  SubtractRegular,
  WarningRegular,
} from "@fluentui/react-icons";
import type {
  BuildProfile,
  LandmarkProtectionLevel,
  ProjectEdgePolicy,
  SurvivalProgressPreset,
  ZoneIntentRule,
} from "@renoblock/contracts";
import { browserPlatform } from "../client/platform.js";
import type { BoxFace } from "../engine/voxelEngine.js";
import { t } from "../i18n/index.js";
import {
  formatActorLabel,
  formatAuditMessage,
  formatAuditRuleTitle,
  formatRuleNote,
  formatShortBlockId,
  formatToolAction,
} from "../i18n/mcLabels.js";
import type { InspectorTabId, WorkbenchController } from "../state/useWorkbench.js";
import { BOX_FACE_LABELS } from "./AxisGizmo.js";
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
  ask_if_cut: "遇到被切断道路或邻房时先询问（默认）",
  preserve_seamless: "无缝衔接外部环境（保护边缘接口）",
  standalone_framed: "独立成景（允许边缘自由收边）",
};

const SURVIVAL_PRESET_LABELS: Record<SurvivalProgressPreset, string> = {
  early: "前期生存（木/圆石/常见建材）",
  mid_nether: "中期生存（含下界/深板岩/铜）",
  late_end: "后期生存（含末地/全生存可获取）",
};

const PROFILE_LABELS: Record<BuildProfile, string> = {
  survival_base: "生存基地（保护动线 + 回收省料）",
  creative_landmark: "创造地标（保红石外观，豁免通行）",
};

const FACE_ORDER: readonly BoxFace[] = ["-x", "+x", "-y", "+y", "-z", "+z"];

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
  const [showAllAudit, setShowAllAudit] = useState(false);
  const [showAllDarkSpots, setShowAllDarkSpots] = useState(false);
  const [showAllBom, setShowAllBom] = useState(false);

  if (!detail) return null;
  const record = detail.project.record;
  const activePlan = detail.activePlan;
  const audit = detail.detail.activeAudit;
  const darkSummary = detail.detail.darkSpotsSummary;
  const bom = wb.lastExport?.bom ?? detail.detail.activeBom;
  const activeGroups = detail.detail.activeGroups;
  const enabledGroupsCount = activeGroups.filter((g) => g.enabled).length;
  const isHistoricalPreview = wb.previewIter !== null && wb.previewIter > 0 && wb.previewIter !== detail.project.activeIteration;

  const startEditRule = (z: ZoneIntentRule) => {
    if (!z.bounds) return;
    wb.setEditingRuleId(z.id);
    wb.setBoxDraft(z.bounds);
    wb.setSelectedRuleId(z.id);
    wb.setLockedBoxFace(null);
    wb.setToolMode("box");
    setDraftLabel(z.label ?? "重点区域");
    setDraftIntensity(z.intensity);
    setDraftLandmark(z.landmarkProtection ?? "none");
    setDraftNote(z.note ?? "");
    viewportApiRef.current?.flyToBounds(z.bounds);
  };

  const cancelDraft = () => {
    wb.setBoxDraft(null);
    wb.setEditingRuleId(null);
    wb.setLockedBoxFace(null);
    setDraftLabel("重点区域");
    setDraftNote("");
  };

  const saveBoxRule = async () => {
    if (!wb.boxDraft) return;
    const isEditing = wb.editingRuleId !== null;
    const rule: ZoneIntentRule = {
      id: wb.editingRuleId ?? `z_${Date.now().toString(36)}`,
      label: draftLabel.trim() || "未命名区域",
      bounds: wb.boxDraft,
      intensity: draftIntensity,
      ...(draftIntensity !== "locked" && draftLandmark !== "none" ? { landmarkProtection: draftLandmark } : {}),
      ...(draftNote.trim() ? { note: draftNote.trim() } : {}),
    };
    const nextRules = isEditing
      ? record.zoneRules.map((r) => (r.id === rule.id ? rule : r))
      : [...record.zoneRules, rule];
    const ok = await wb.patchActiveProject(
      { zoneRules: nextRules },
      isEditing ? `已更新区域规则「${rule.label}」` : `已新增区域规则「${rule.label}」`,
    );
    if (ok) {
      cancelDraft();
    }
  };

  const removeRule = async (ruleId: string) => {
    const nextRules = record.zoneRules.filter((r) => r.id !== ruleId);
    if (wb.editingRuleId === ruleId) cancelDraft();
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
            "分类,方块ID,数量",
            ...bom.netPlace.map((e) => `需新备,${e.blockId},${e.count}`),
            ...bom.inPlaceToolConvert.map((e) => `原地加工(${formatToolAction(e.tool)}),${e.fromBlockId}->${e.toBlockId},${e.count}`),
            ...bom.demolish.map((e) => `拆除回收,${e.blockId},${e.count}`),
          ].join("\n")
        : [
            `# ${record.displayName} 生存材料单（优先回收省料 ${bom.recycleSavingsCount} 格）`,
            "",
            "## 需新备方块",
            ...bom.netPlace.map((e) => `- \`${e.blockId}\`: ${e.count}`),
            ...(bom.inPlaceToolConvert.length > 0
              ? [
                  "",
                  "## 原地工具加工（去皮/涂蜡/铺径）",
                  ...bom.inPlaceToolConvert.map(
                    (e) => `- \`${e.fromBlockId}\` → \`${e.toBlockId}\`（${formatToolAction(e.tool)}）：${e.count}`,
                  ),
                ]
              : []),
            ...(bom.demolish.length > 0
              ? ["", "## 拆除回收", ...bom.demolish.map((e) => `- \`${e.blockId}\`: ${e.count}`)]
              : []),
          ].join("\n");
    const ok = await browserPlatform.copyText(text);
    wb.pushToast(ok ? "success" : "warning", ok ? `已复制${format === "csv" ? "表格 (CSV)" : "清单文本"}` : "复制失败");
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
              {/* Project summary & buildProfile switcher */}
              <div className="rb-section-card">
                <div className="rb-row-between">
                  <strong style={{ fontSize: 13 }}>{record.displayName}</strong>
                  <Badge size="small" appearance="tint" color="informative">
                    第 {record.revision} 版 · MC {record.versionId}
                  </Badge>
                </div>
                <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
                  尺寸 {detail.detail.baseSize.x}×{detail.detail.baseSize.y}×{detail.detail.baseSize.z} ·
                  自然地形占比 {(detail.detail.naturalRatio * 100).toFixed(0)}%
                </Caption1>
                <Dropdown
                  size="small"
                  value={PROFILE_LABELS[record.buildProfile]}
                  selectedOptions={[record.buildProfile]}
                  onOptionSelect={(_, d) =>
                    void wb.patchActiveProject(
                      { buildProfile: d.optionValue as BuildProfile },
                      d.optionValue === "survival_base" ? "已切换为生存基地模式" : "已切换为创造地标模式",
                    )
                  }
                >
                  {(Object.keys(PROFILE_LABELS) as BuildProfile[]).map((k) => (
                    <Option key={k} value={k}>
                      {PROFILE_LABELS[k]}
                    </Option>
                  ))}
                </Dropdown>
                <div className="rb-row" style={{ flexWrap: "wrap" }}>
                  <Tooltip content="红石元件、容器、挂画与实体直接依赖区，绝对禁改" relationship="description">
                    <Badge size="small" appearance="tint" color="danger">
                      红锁 {detail.detail.lockStats.red}
                    </Badge>
                  </Tooltip>
                  <Tooltip content="红石/防水/挂画背墙，允许原地换同类实心方块，禁止挖空" relationship="description">
                    <Badge size="small" appearance="tint" color="important">
                      橙换皮 {detail.detail.lockStats.orangeReskin}
                    </Badge>
                  </Tooltip>
                  <Tooltip content="功能流体、生物围栏与活塞缓冲格，仅限碰撞等价替换" relationship="description">
                    <Badge size="small" appearance="tint" color="warning">
                      黄锁 {detail.detail.lockStats.yellow}
                    </Badge>
                  </Tooltip>
                  <Tooltip content="无物理依赖约束，可自由翻新塑形" relationship="description">
                    <Badge size="small" appearance="tint" color="success">
                      绿自由 {detail.detail.lockStats.green}
                    </Badge>
                  </Tooltip>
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
                  <Caption1 style={{ fontWeight: 600 }}>提交方：{formatActorLabel(activePlan.proposedByClient)}</Caption1>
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
                      开启后 AI 提交方案需你批准才能动方块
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

              {/* Offline Audit Findings (localized Chinese titles + click to fly!) */}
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
                    {(showAllAudit ? audit.newRegressions : audit.newRegressions.slice(0, 10)).map((f, idx) => (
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
                          <span style={{ fontWeight: 600, fontSize: 12 }}>{formatAuditRuleTitle(f.ruleId)}</span>
                          <Tooltip content="平滑飞镜定位到此问题坐标（如被剖切遮挡将自动展开）" relationship="label">
                            <Button
                              size="small"
                              appearance="subtle"
                              icon={<LocationRegular />}
                              onClick={() => viewportApiRef.current?.flyToPoint(f.pos)}
                            >
                              ({f.pos.x},{f.pos.y},{f.pos.z})
                            </Button>
                          </Tooltip>
                        </div>
                        <Caption1>{formatAuditMessage(f.ruleId, f.message)}</Caption1>
                      </div>
                    ))}
                    {audit.newRegressions.length > 10 && (
                      <Button size="small" appearance="subtle" onClick={() => setShowAllAudit((v) => !v)}>
                        {showAllAudit ? "收起问题列表" : `展开其余 ${audit.newRegressions.length - 10} 项问题`}
                      </Button>
                    )}
                  </div>
                )}

                {audit && audit.advisories.length > 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <Caption1 style={{ color: "var(--colorNeutralForeground2)", fontWeight: 600 }}>
                      温和提醒（{audit.advisories.length}）
                    </Caption1>
                    {(showAllAudit ? audit.advisories : audit.advisories.slice(0, 6)).map((a, idx) => (
                      <div key={`adv-${idx}`} className="rb-row-between" style={{ fontSize: 12 }}>
                        <span
                          style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                          title={a.message}
                        >
                          {formatAuditMessage(a.ruleId, a.message)}
                        </span>
                        <Tooltip content={`飞镜定位到 (${a.pos.x}, ${a.pos.y}, ${a.pos.z})`} relationship="label">
                          <Button
                            size="small"
                            appearance="subtle"
                            icon={<LocationRegular />}
                            aria-label="飞镜定位"
                            onClick={() => viewportApiRef.current?.flyToPoint(a.pos)}
                          />
                        </Tooltip>
                      </div>
                    ))}
                    {audit.advisories.length > 6 && (
                      <Button size="small" appearance="subtle" onClick={() => setShowAllAudit((v) => !v)}>
                        {showAllAudit ? "收起提醒" : `展开全部 ${audit.advisories.length} 条提醒`}
                      </Button>
                    )}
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
                  <>
                    <div className="rb-row" style={{ flexWrap: "wrap", maxHeight: showAllDarkSpots ? 220 : 96, overflowY: "auto" }}>
                      {(showAllDarkSpots ? darkSummary.coords : darkSummary.coords.slice(0, 15)).map(([x, y, z], i) => (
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
                    {darkSummary.coords.length > 15 && (
                      <Button size="small" appearance="subtle" onClick={() => setShowAllDarkSpots((v) => !v)}>
                        {showAllDarkSpots ? "收起暗点坐标" : `展开其余 ${darkSummary.coords.length - 15} 个暗点`}
                      </Button>
                    )}
                  </>
                )}
              </div>
            </>
          )}

          {/* TAB 2: 规则与选材 */}
          {wb.inspectorTab === "rules" && (
            <>
              {/* Active 3D Box Draft / In-Place Rule Editor */}
              <HudPop visible={wb.boxDraft !== null} unmountOnExit>
                <div
                  className="rb-section-card"
                  style={{ borderColor: "var(--colorBrandStroke1)", background: "var(--colorBrandBackground2)" }}
                >
                  {wb.boxDraft && (
                    <>
                      <div className="rb-row-between">
                        <strong style={{ fontSize: 13 }}>
                          {wb.editingRuleId ? "编辑已有区域规则" : "新建 3D 区域规则"}
                        </strong>
                        <Badge size="small" appearance="tint" color="brand" className="rb-mono">
                          {wb.boxDraft.max.x - wb.boxDraft.min.x + 1}×{wb.boxDraft.max.y - wb.boxDraft.min.y + 1}×
                          {wb.boxDraft.max.z - wb.boxDraft.min.z + 1} 格
                        </Badge>
                      </div>
                      <Caption1 className="rb-mono" style={{ color: "var(--colorNeutralForeground2)" }}>
                        [{wb.boxDraft.min.x}..{wb.boxDraft.max.x}, 高度={wb.boxDraft.min.y}..{wb.boxDraft.max.y},{" "}
                        {wb.boxDraft.min.z}..{wb.boxDraft.max.z}]
                      </Caption1>

                      {/* Compact 6-face outward/inward push-pull (fits narrow inspector with zero wrapping!) */}
                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 4 }}>
                        {FACE_ORDER.map((face) => {
                          const isLocked = wb.lockedBoxFace === face;
                          const shortFace = BOX_FACE_LABELS[face].replace("面 ", "");
                          return (
                            <div
                              key={face}
                              className="rb-row-between"
                              style={{
                                fontSize: 11.5,
                                padding: "2px 4px",
                                borderRadius: 5,
                                minWidth: 0,
                                background: isLocked ? "var(--colorNeutralBackground1)" : "transparent",
                              }}
                              onMouseEnter={() => wb.setHoveredBoxFace(face)}
                              onMouseLeave={() => wb.setHoveredBoxFace(null)}
                            >
                              <span
                                style={{
                                  cursor: "pointer",
                                  whiteSpace: "nowrap",
                                  fontWeight: isLocked ? 700 : 500,
                                  color: isLocked ? "var(--colorBrandForeground1)" : undefined,
                                }}
                                onClick={() => wb.setLockedBoxFace((prev) => (prev === face ? null : face))}
                                title={`点击锁定${BOX_FACE_LABELS[face]}，用 Alt+滚轮 快捷推拉`}
                              >
                                {shortFace}
                              </span>
                              <div className="rb-row" style={{ gap: 2, flexShrink: 0 }}>
                                <Tooltip content="向内收 1 格" relationship="label">
                                  <Button
                                    size="small"
                                    appearance="subtle"
                                    icon={<SubtractRegular />}
                                    aria-label={`${BOX_FACE_LABELS[face]}向内收 1 格`}
                                    onClick={() => wb.nudgeBoxDraftFace(face, -1)}
                                  />
                                </Tooltip>
                                <Tooltip content="向外扩 1 格" relationship="label">
                                  <Button
                                    size="small"
                                    appearance="subtle"
                                    icon={<AddRegular />}
                                    aria-label={`${BOX_FACE_LABELS[face]}向外扩 1 格`}
                                    onClick={() => wb.nudgeBoxDraftFace(face, 1)}
                                  />
                                </Tooltip>
                              </div>
                            </div>
                          );
                        })}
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
                      {draftIntensity !== "locked" && (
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
                      )}
                      <Textarea
                        size="small"
                        rows={2}
                        value={draftNote}
                        onChange={(_, d) => setDraftNote(d.value)}
                        placeholder="批注给 AI（如：此处外墙未覆盖，请补齐深板岩包边）"
                      />
                      <div className="rb-row">
                        <Button size="small" appearance="primary" onClick={() => void saveBoxRule()}>
                          {wb.editingRuleId ? "保存修改" : "保存规则"}
                        </Button>
                        <Button size="small" appearance="secondary" onClick={cancelDraft}>
                          取消
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              </HudPop>

              {/* Zone rules list (with in-place Edit button!) */}
              <div className="rb-section-card">
                <div className="rb-row-between">
                  <strong style={{ fontSize: 13 }}>{t("rules.zones")}</strong>
                  <Button
                    size="small"
                    appearance={wb.toolMode === "box" ? "primary" : "outline"}
                    icon={<SelectObjectRegular />}
                    onClick={() => {
                      wb.setBoxDraft(null);
                      wb.setEditingRuleId(null);
                      wb.setToolMode("box");
                    }}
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
                            wb.selectedRuleId === z.id || wb.editingRuleId === z.id
                              ? "1px solid var(--colorBrandStroke1)"
                              : "1px solid var(--colorNeutralStroke2)",
                          background: "var(--colorNeutralBackground2)",
                          cursor: "pointer",
                          display: "flex",
                          flexDirection: "column",
                          gap: 3,
                        }}
                      >
                        <div className="rb-row-between">
                          <strong style={{ fontSize: 12.5, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {z.label ?? z.id}
                          </strong>
                          <div className="rb-row" style={{ gap: 2, flexShrink: 0 }}>
                            <Badge
                              size="small"
                              appearance="tint"
                              style={{ whiteSpace: "nowrap", flexShrink: 0 }}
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
                            {z.bounds && (
                              <Tooltip content="原地编辑此区域选框、强度与批注" relationship="label">
                                <Button
                                  size="small"
                                  appearance="subtle"
                                  icon={<EditRegular />}
                                  aria-label="编辑区域规则"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    startEditRule(z);
                                  }}
                                />
                              </Tooltip>
                            )}
                            <Tooltip content="删除此区域规则" relationship="label">
                              <Button
                                size="small"
                                appearance="subtle"
                                icon={<DeleteRegular />}
                                aria-label="删除区域规则"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void removeRule(z.id);
                                }}
                              />
                            </Tooltip>
                          </div>
                        </div>
                        {z.bounds && (
                          <span className="rb-mono" style={{ color: "var(--colorNeutralForeground3)" }}>
                            [{z.bounds.min.x}..{z.bounds.max.x}, 高度={z.bounds.min.y}..{z.bounds.max.y},{" "}
                            {z.bounds.min.z}..{z.bounds.max.z}]
                          </span>
                        )}
                        {z.note && <Caption1>{formatRuleNote(z.note)}</Caption1>}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Edge policy */}
              <div className="rb-section-card">
                <strong style={{ fontSize: 13 }}>{t("rules.edgePolicy")}</strong>
                <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                  如果蓝图边缘切到了半截道路或邻房，告诉 AI 怎么处理边界
                </Caption1>
                <Dropdown
                  size="small"
                  value={EDGE_POLICY_LABELS[record.edgePolicy ?? "ask_if_cut"]}
                  selectedOptions={[record.edgePolicy ?? "ask_if_cut"]}
                  onOptionSelect={(_, d) =>
                    void wb.patchActiveProject(
                      { edgePolicy: d.optionValue as ProjectEdgePolicy },
                      "已更新建筑边缘衔接方式",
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
                {!record.survivalFilter.enabled && record.survivalFilter.bannedBlockIds.length > 0 && (
                  <Caption1 style={{ color: "var(--colorPaletteMarigoldForeground2)" }}>
                    提示：拉黑黑名单在任意模式下均会生效，开启上方总开关可额外限制昂贵/后期方块。
                  </Caption1>
                )}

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
                  <Tooltip content="添加到禁用黑名单" relationship="label">
                    <Button size="small" appearance="outline" icon={<AddRegular />} aria-label="添加禁用方块" onClick={() => void addBanManually()} />
                  </Tooltip>
                  <Tooltip content="切到 3D 吸管模式点方块拉黑（快捷键 3）" relationship="description">
                    <Button
                      size="small"
                      appearance={wb.toolMode === "eyedropper" ? "primary" : "outline"}
                      icon={<EyedropperRegular />}
                      aria-label="吸管拉黑模式"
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
                        title={`点击将 ${bid} 移出禁用黑名单`}
                      >
                        {formatShortBlockId(bid)} ×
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
                          aria-label="移除资源包"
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
                <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
                  导出范围：
                  {detail.project.activeIteration !== null
                    ? `当前生效迭代 #${detail.project.activeIteration}（已启用 ${enabledGroupsCount}/${activeGroups.length} 组）`
                    : "原版基准（尚未应用翻新迭代）"}
                </Caption1>
                {isHistoricalPreview && (
                  <Caption1 style={{ color: "var(--colorPaletteMarigoldForeground2)" }}>
                    注意：你目前在只读回看历史迭代 #{wb.previewIter}，导出按钮导出的是「当前生效版」；若要导出 #{wb.previewIter}，请先点顶部「回滚到此版」。
                  </Caption1>
                )}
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
                  <div className="rb-row-between" style={{ alignItems: "flex-start" }}>
                    <Caption1 className="rb-mono" style={{ wordBreak: "break-all", color: "var(--colorPaletteGreenForeground1)" }}>
                      已导出：{wb.lastExport.outputPath}（{(wb.lastExport.byteLength / 1024).toFixed(1)} KB）
                    </Caption1>
                    <Tooltip content="复制导出文件路径" relationship="label">
                      <Button
                        size="small"
                        appearance="subtle"
                        icon={<CopyRegular />}
                        aria-label="复制导出路径"
                        onClick={async () => {
                          await browserPlatform.copyText(wb.lastExport!.outputPath);
                          wb.pushToast("success", "已复制导出文件路径");
                        }}
                      />
                    </Tooltip>
                  </div>
                )}
              </div>

              {bom && (
                <div className="rb-section-card">
                  <div className="rb-row-between">
                    <strong style={{ fontSize: 13 }}>生存净材料单</strong>
                    <Badge size="small" appearance="tint" color="success">
                      回收省 {bom.recycleSavingsCount} 格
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
                  <div style={{ display: "flex", flexDirection: "column", gap: 3, maxHeight: showAllBom ? 360 : 210, overflowY: "auto" }}>
                    {(showAllBom ? bom.netPlace : bom.netPlace.slice(0, 30)).map((e) => (
                      <div key={e.blockId} className="rb-row-between">
                        <span className="rb-mono" title={e.blockId}>
                          {formatShortBlockId(e.blockId)}
                        </span>
                        <Badge size="small" appearance="outline">
                          ×{e.count}
                        </Badge>
                      </div>
                    ))}
                  </div>
                  {bom.netPlace.length > 30 && (
                    <Button size="small" appearance="subtle" onClick={() => setShowAllBom((v) => !v)}>
                      {showAllBom ? "收起材料单" : `展开其余 ${bom.netPlace.length - 30} 种方块`}
                    </Button>
                  )}
                  {bom.inPlaceToolConvert.length > 0 && (
                    <>
                      <Divider />
                      <Caption1 style={{ fontWeight: 600 }}>
                        原地工具加工（共 {bom.inPlaceToolConvert.reduce((s, e) => s + e.count, 0)} 格）
                      </Caption1>
                      <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                        {bom.inPlaceToolConvert.map((e, i) => (
                          <div key={`${e.fromBlockId}-${e.toBlockId}-${i}`} className="rb-row-between">
                            <span className="rb-mono" style={{ fontSize: 11 }}>
                              {formatShortBlockId(e.fromBlockId)} → {formatShortBlockId(e.toBlockId)}（{formatToolAction(e.tool)}）
                            </span>
                            <Badge size="small" appearance="outline">
                              ×{e.count}
                            </Badge>
                          </div>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {/* Sticky Footer: AI Handoff Actions with clear Tooltips */}
        {wb.inspectorTab === "rules" && (
          <div className="rb-inspector-footer">
            <Tooltip content="把当前工程的全部 3D 区域规则、批注与拉黑清单写入本地 Markdown 文件，并自动复制文件路径和全文，直接粘贴发给 AI 即可" relationship="description">
              <Button
                size="small"
                appearance="primary"
                icon={<DocumentTextRegular />}
                onClick={() => void wb.exportAnnotationsMd(false)}
              >
                {t("rules.exportMd")}
              </Button>
            </Tooltip>
            <div className="rb-row">
              <Tooltip content="不写本地文件，仅复制一段精简文字提示让 AI 主动拉取最新约束" relationship="description">
                <Button
                  size="small"
                  appearance="secondary"
                  icon={<ClipboardTextLtrRegular />}
                  style={{ flex: 1 }}
                  onClick={() => void wb.copyChangePrompt()}
                >
                  {t("rules.copyPrompt")}
                </Button>
              </Tooltip>
              <Tooltip content="汇总工作台里所有工程的批注和黑名单到一份总文件" relationship="description">
                <Button
                  size="small"
                  appearance="subtle"
                  onClick={() => void wb.exportAnnotationsMd(true)}
                >
                  {t("rules.exportAllMd")}
                </Button>
              </Tooltip>
            </div>
          </div>
        )}
      </aside>
    </PanelSlideRight>
  );
}
