import { useEffect, useMemo, useState, type DragEvent, type KeyboardEvent } from "react";
import {
  Badge,
  Button,
  Caption1,
  Checkbox,
  Divider,
  Dropdown,
  Field,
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
  ChevronDownRegular,
  ChevronRightRegular,
  ClipboardTextLtrRegular,
  CommentNoteRegular,
  CopyRegular,
  DeleteRegular,
  DocumentTextRegular,
  EditRegular,
  EyedropperRegular,
  FlashlightRegular,
  FolderOpenRegular,
  HistoryRegular,
  LocationRegular,
  LockOpenRegular,
  ProhibitedRegular,
  SelectObjectRegular,
  SparkleRegular,
  SubtractRegular,
  WarningRegular,
} from "@fluentui/react-icons";
import type {
  BlueprintFormat,
  Bounds3,
  BuildProfile,
  CheckFinding,
  LandmarkProtectionLevel,
  ProjectEdgePolicy,
  SurvivalProgressPreset,
  WorldWriteBackTxPhase,
  ZoneAnnotation,
  ZoneIntentRule,
} from "@renoblock/contracts";
import {
  formatExportLossWarningLine,
  inferProjectSourceFormat,
  resolveProjectVersionContext,
} from "../client/api.js";
import { browserPlatform } from "../client/platform.js";
import type { BoxFace } from "../engine/voxelEngine.js";
import { t } from "../i18n/index.js";
import {
  clusterDarkSpots,
  extractAuditBlockHint,
  formatActorLabel,
  formatAuditMessage,
  formatAuditRuleTitle,
  formatGroupLabel,
  formatMcBlockName,
  formatRuleNote,
  formatShortBlockId,
  formatSpatialLocation,
  formatToolAction,
  isAiRegisteredRule,
} from "../i18n/mcLabels.js";
import type {
  InspectorTabId,
  PendingLossyExportState,
  WorkbenchController,
} from "../state/useWorkbench.js";
import { BOX_FACE_LABELS } from "./AxisGizmo.js";
import type { ViewportImperativeApi } from "./ViewportCanvas.js";

interface RightInspectorProps {
  wb: WorkbenchController;
  viewportApiRef: React.MutableRefObject<ViewportImperativeApi | null>;
}

const INTENSITY_LABELS: Record<ZoneIntentRule["intensity"], string> = {
  locked: "严格锁定（禁止改动）",
  reskin: "保留结构·仅换材质",
  light_remodel: "轻度改建（可加细节）",
  deep_rebuild: "深度翻新（可重塑轮廓）",
};

const INTENSITY_BADGE: Record<ZoneIntentRule["intensity"], string> = {
  locked: "严格锁定",
  reskin: "保留结构·换材",
  light_remodel: "轻度改建",
  deep_rebuild: "深度翻新",
};

const EDGE_POLICY_LABELS: Record<ProjectEdgePolicy, string> = {
  ask_if_cut: "遇到被切断道路或邻房时先询问（默认）",
  preserve_seamless: "无缝衔接外部环境（保护边缘接口）",
  standalone_framed: "独立成景（允许边缘自由收边）",
};

const SURVIVAL_PRESET_LABELS: Record<SurvivalProgressPreset, string> = {
  early: "前期生存（木头/圆石/常见石砖）",
  mid_nether: "中期生存（含下界/深板岩/铜）",
  late_end: "后期生存（含末地/全生存可获取）",
};

const SURVIVAL_PRESET_SUMMARY: Record<SurvivalProgressPreset, string> = {
  early: "硬拦基岩/命令方块等创造独占块；要求 AI 优先选用木头、圆石、砖石等前期易得建材，避开下界、铜矿与末地稀有材。",
  mid_nether: "硬拦创造独占块；允许下界石材、深板岩与铜块，要求 AI 避开末地紫珀、信标、下界合金等后期昂贵材。",
  late_end: "硬拦基岩/命令方块等创造独占块；放开全部生存可获取方块（含末地与下界高阶材），仍严格遵守下方禁用清单。",
};

const PROFILE_LABELS: Record<BuildProfile, string> = {
  survival_base: "生存基地（保动线 · 查刷怪 · 省材料）",
  creative_landmark: "创造地标（保红石外观 · 放开建材）",
};

const EXPORT_FORMAT_LABELS: Record<BlueprintFormat, string> = {
  litematic: ".litematic（完整无损推荐）",
  schem: ".schem（Sponge v3）",
  nbt: ".nbt（原版结构方块）",
};

const EXPORT_FORMAT_SHORT: Record<BlueprintFormat, string> = {
  litematic: ".litematic",
  schem: ".schem",
  nbt: ".nbt",
};

const EXPORT_BUTTON_LABELS: Record<BlueprintFormat, string> = {
  litematic: "导出 .litematic 投影",
  schem: "导出 .schem 蓝图",
  nbt: "导出 .nbt 结构文件",
};

function replacePathExtToLitematic(outputPath?: string): string | undefined {
  if (!outputPath) return undefined;
  const trimmed = outputPath.trim();
  if (!trimmed) return undefined;
  if (/\.(schem|nbt)$/i.test(trimmed)) {
    return trimmed.replace(/\.(schem|nbt)$/i, ".litematic");
  }
  return trimmed;
}

function describeLossyBlockedItems(pending: PendingLossyExportState): readonly string[] {
  if (pending.warnings.length > 0) {
    return pending.warnings.map(formatExportLossWarningLine);
  }
  const items: string[] = [];
  const raw = pending.rawMessage;
  const lower = raw.toLowerCase();
  if (
    lower.includes("pending_block_ticks") ||
    lower.includes("pendingblockticks") ||
    lower.includes("block tick") ||
    lower.includes("block_tick") ||
    raw.includes("红石刻") ||
    raw.includes("方块刻")
  ) {
    items.push("待执行红石/方块刻（该格式不支持保存）");
  }
  if (
    lower.includes("pending_fluid_ticks") ||
    lower.includes("pendingfluidticks") ||
    lower.includes("fluid tick") ||
    lower.includes("fluid_tick") ||
    raw.includes("流体刻")
  ) {
    items.push("待执行流体刻（该格式不支持保存）");
  }
  if (lower.includes("unset_voxels") || lower.includes("unset") || raw.includes("未采集")) {
    items.push("未采集空隙（将按空气格落盘，粘贴时可能覆盖原空隙）");
  }
  if (lower.includes("multi_palette") || raw.includes("多调色板")) {
    items.push("多调色板信息（将合并为单一调色板）");
  }
  if (lower.includes("biomes") || raw.includes("群系")) {
    items.push("生物群系数据（该格式不支持保存）");
  }
  if (lower.includes("schem_v2_entities")) {
    items.push("实体数据（Sponge v2 支持有限）");
  }
  if (items.length === 0) {
    items.push("待执行红石/流体刻或未采集空隙（目标格式规范不支持完整存储）");
  }
  return items;
}

const FACE_ORDER: readonly BoxFace[] = ["-x", "+x", "-y", "+y", "-z", "+z"];

const ANNOTATION_QUICK_TAGS: readonly string[] = [
  "收顺轮廓/去违章感",
  "增加立体层次",
  "保留原风格别大改",
  "补可用内饰",
  "别乱铺灯阵",
  "把活塞当装饰重做",
];

function onCardKey(e: KeyboardEvent<HTMLElement>, action: () => void) {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    action();
  }
}

function formatDimensionLabel(dim?: string | null): string {
  if (!dim) return "未指定维度";
  if (dim === "minecraft:overworld" || dim === "overworld") return "主世界 (minecraft:overworld)";
  if (dim === "minecraft:the_nether" || dim === "the_nether") return "下界 (minecraft:the_nether)";
  if (dim === "minecraft:the_end" || dim === "the_end") return "末地 (minecraft:the_end)";
  return dim;
}

function formatBoundsRange(bounds?: Bounds3 | null): string {
  if (!bounds) return "未指定范围";
  return `X ${bounds.min.x}..${bounds.max.x}, Y ${bounds.min.y}..${bounds.max.y}, Z ${bounds.min.z}..${bounds.max.z}`;
}

function formatTxPhase(phase: WorldWriteBackTxPhase): string {
  switch (phase) {
    case "prepared":
      return "已准备 (prepared)";
    case "staged":
      return "已暂存 (staged)";
    case "replacing":
      return "替换写入中 (replacing)";
    case "rolling_back":
      return "回滚还原中 (rolling_back)";
    case "committed":
      return "已写回 (committed)";
    case "aborted":
      return "已中止 (aborted)";
    case "rolled_back":
      return "已回滚 (rolled_back)";
    case "manual_intervention_required":
      return "需人工核对 (manual_intervention_required)";
  }
}

export function RightInspector({ wb, viewportApiRef }: RightInspectorProps) {
  const detail = wb.detail;
  const [planFeedback, setPlanFeedback] = useState("");
  const [planFeedbackErr, setPlanFeedbackErr] = useState<string | null>(null);
  const [draftLabel, setDraftLabel] = useState("重点区域");
  const [draftIntensity, setDraftIntensity] = useState<ZoneIntentRule["intensity"]>("light_remodel");
  const [draftLandmark, setDraftLandmark] = useState<LandmarkProtectionLevel>("none");
  const [draftUnlockDecorativeRedstone, setDraftUnlockDecorativeRedstone] = useState(false);
  const [draftNote, setDraftNote] = useState("");
  const [editingAiOriginalNote, setEditingAiOriginalNote] = useState<string | null>(null);
  const [annLabel, setAnnLabel] = useState("");
  const [annQuickTags, setAnnQuickTags] = useState<readonly string[]>([]);
  const [annComment, setAnnComment] = useState("");
  const [annCommentErr, setAnnCommentErr] = useState<string | null>(null);
  const [banInput, setBanInput] = useState("");
  const [recycleFirst, setRecycleFirst] = useState(
    () => (detail?.project.record.buildProfile ?? "survival_base") === "survival_base",
  );
  const sourceFormat = useMemo<BlueprintFormat>(
    () => (detail ? inferProjectSourceFormat(detail.project.record) : "litematic"),
    [detail?.project.record.projectId, detail?.project.record.source],
  );
  const [exportFormat, setExportFormat] = useState<BlueprintFormat>(() => sourceFormat);
  const [exportPathInput, setExportPathInput] = useState("");
  const [confirmExternalBackup, setConfirmExternalBackup] = useState(false);
  const [showAllAudit, setShowAllAudit] = useState(false);
  const [showAllAdvisories, setShowAllAdvisories] = useState(false);
  const [showDarkCoords, setShowDarkCoords] = useState(false);
  const [creativeDarkOpen, setCreativeDarkOpen] = useState(false);
  const [showAllBom, setShowAllBom] = useState(false);

  // WinUI 3 Expander states in Tab 2
  const [expCollabOpen, setExpCollabOpen] = useState(false);
  const [expPaletteOpen, setExpPaletteOpen] = useState(true);
  const [expPacksOpen, setExpPacksOpen] = useState(true);
  const [packDragOver, setPackDragOver] = useState(false);
  const [expandedPlanGroupId, setExpandedPlanGroupId] = useState<string | null>(null);
  const [lastExpandedPlanGroup, setLastExpandedPlanGroup] = useState<{
    readonly groupId: string;
    readonly description: string;
  } | null>(null);

  const profile = detail?.project.record.buildProfile ?? "survival_base";
  const isCreative = profile === "creative_landmark";
  const isAiBusy = Boolean(wb.activeAiBusy?.active);

  useEffect(() => {
    setRecycleFirst(profile === "survival_base");
  }, [profile]);

  useEffect(() => {
    setExportFormat(sourceFormat);
  }, [detail?.project.record.projectId, sourceFormat]);

  // Automatically reset external-backup confirmation whenever project, revision, freshness, or preview changes!
  useEffect(() => {
    setConfirmExternalBackup(false);
  }, [
    wb.activeProjectId,
    detail?.project.record.revision,
    wb.worldFreshness,
    wb.worldWriteBackPreview?.previewDigest,
  ]);

  // Reset form fields cleanly whenever a fresh draft (not editing an existing item) is started or cleared
  useEffect(() => {
    if (wb.boxDraft === null) {
      setAnnCommentErr(null);
      return;
    }
    if (wb.draftPurpose === "annotation" && wb.editingAnnotationId === null) {
      setAnnLabel("");
      setAnnQuickTags([]);
      setAnnComment("");
      setAnnCommentErr(null);
    } else if (wb.draftPurpose === "rule" && wb.editingRuleId === null) {
      setDraftLabel("重点区域");
      setDraftIntensity("light_remodel");
      setDraftLandmark("none");
      setDraftUnlockDecorativeRedstone(false);
      setDraftNote("");
      setEditingAiOriginalNote(null);
    }
  }, [wb.boxDraft === null, wb.draftPurpose, wb.editingAnnotationId, wb.editingRuleId]);

  const advisories = detail?.detail.activeAudit?.advisories ?? [];
  const groupedAdvisories = useMemo(() => {
    const map = new Map<string, CheckFinding[]>();
    for (const a of advisories) {
      const list = map.get(a.ruleId) ?? [];
      list.push(a);
      map.set(a.ruleId, list);
    }
    return [...map.entries()];
  }, [advisories]);

  const stories = detail?.detail.stories ?? [];
  const builtBounds = detail?.detail.activeBuiltBounds;
  const darkSummary = detail?.detail.darkSpotsSummary;
  const darkClusters = useMemo(() => {
    if (!darkSummary) return [];
    const samples =
      darkSummary.samples ??
      darkSummary.coords.map(([x, y, z]) => ({ x, y, z, skyExposed: false, inBuiltArea: true }));
    return clusterDarkSpots(samples, stories, builtBounds);
  }, [darkSummary, stories, builtBounds]);

  const builtClusters = useMemo(() => darkClusters.filter((c) => c.inBuiltArea), [darkClusters]);

  if (!detail) return null;
  const record = detail.project.record;
  const versionContext = wb.versionContext ?? resolveProjectVersionContext(detail);
  const canWorldWriteBack = versionContext.capabilities.worldWriteBack !== false;
  const versionCapabilityLabel = canWorldWriteBack
    ? `MC ${record.versionId} · 全能力`
    : versionContext.capabilities.sameVersionEdit && versionContext.capabilities.blueprintExport
      ? `MC ${record.versionId} · 蓝图可改可导`
      : `MC ${record.versionId} · 只读识别`;
  const versionCapabilityTooltip = canWorldWriteBack
    ? `Java ${record.versionId}（DataVersion ${record.dataVersion}）：支持同版无损翻新、多格式蓝图导出、单区域原存档直写与真机检验`
    : versionContext.capabilities.sameVersionEdit && versionContext.capabilities.blueprintExport
      ? `Java ${record.versionId}（DataVersion ${record.dataVersion}）：支持同版无损翻新与 .litematic / .schem / .nbt 蓝图导出，暂不开放原存档直写`
      : `Java ${record.versionId}（DataVersion ${record.dataVersion}）：当前仅支持只读查看`;
  const activePlan = detail.activePlan;
  const audit = detail.detail.activeAudit;
  // Real-time BOM switching when toggling `recycleFirst`!
  const bom = recycleFirst
    ? (detail.detail.activeBom ?? wb.lastExport?.bom ?? null)
    : (detail.detail.activeBomFull ?? detail.detail.activeBom ?? null);
  const activeGroups = detail.detail.activeGroups;
  const enabledGroupsCount = activeGroups.filter((g) => g.enabled).length;
  const activeGroupIdSet = new Set(activeGroups.map((g) => g.groupId));
  const tempHiddenCount = wb.temporarilyHiddenGroupIds.filter((id) => activeGroupIdSet.has(id)).length;
  const rejectedCount = wb.rejectedGroupIds.filter((id) => activeGroupIdSet.has(id)).length;
  const deferredCount = wb.deferredGroupIds.filter((id) => activeGroupIdSet.has(id)).length;
  const excludedSummaryParts: string[] = [];
  if (tempHiddenCount > 0) excludedSummaryParts.push(`${tempHiddenCount} 组临时隐藏`);
  if (rejectedCount > 0) excludedSummaryParts.push(`${rejectedCount} 组永久否决`);
  if (deferredCount > 0) excludedSummaryParts.push(`${deferredCount} 组延后处理`);
  const needsDeliveryReapproval =
    Boolean(record.requireWebUiApproval) && wb.approvalBindingStatus?.valid === false;
  const isHistoricalPreview =
    wb.previewIter !== null && wb.previewIter > 0 && wb.previewIter !== detail.project.activeIteration;

  const focusPoint = (pos: { x: number; y: number; z: number }, label: string) => {
    const b: Bounds3 = { min: pos, max: pos };
    wb.enterXrayFocus(b, label);
    viewportApiRef.current?.flyToPoint(pos);
  };

  const focusBox = (bounds: Bounds3, label: string) => {
    wb.enterXrayFocus(bounds, label);
    viewportApiRef.current?.flyToBounds(bounds);
  };

  const startEditRule = (z: ZoneIntentRule) => {
    if (!z.bounds) return;
    wb.clearSelectionDraft(false);
    wb.setDraftPurpose("rule");
    wb.setEditingRuleId(z.id);
    wb.setBoxDraft(z.bounds);
    wb.setSelectedRuleId(z.id);
    wb.setLockedBoxFace(null);
    wb.setToolMode("box");
    setDraftLabel(z.label ?? "重点区域");
    setDraftIntensity(z.intensity);
    setDraftLandmark(z.landmarkProtection ?? "none");
    setDraftUnlockDecorativeRedstone(Boolean(z.unlockDecorativeRedstone));
    const isAi = isAiRegisteredRule(z.note);
    setEditingAiOriginalNote(isAi ? (z.note ?? null) : null);
    setDraftNote(isAi ? "" : formatRuleNote(z.note));
    viewportApiRef.current?.flyToBounds(z.bounds);
  };

  const startEditAnnotation = (ann: ZoneAnnotation) => {
    wb.clearSelectionDraft(false);
    wb.setDraftPurpose("annotation");
    wb.setEditingAnnotationId(ann.id);
    wb.setBoxDraft(ann.bounds);
    wb.setSelectedAnnotationId(ann.id);
    wb.setLockedBoxFace(null);
    wb.setToolMode("annotate");
    setAnnLabel(ann.label ?? "");
    setAnnQuickTags(ann.quickTags ? [...ann.quickTags] : []);
    setAnnComment(ann.comment);
    setAnnCommentErr(null);
    viewportApiRef.current?.flyToBounds(ann.bounds);
  };

  const cancelDraft = () => {
    wb.clearSelectionDraft(true);
    setDraftLabel("重点区域");
    setDraftUnlockDecorativeRedstone(false);
    setDraftNote("");
    setEditingAiOriginalNote(null);
    setAnnLabel("");
    setAnnQuickTags([]);
    setAnnComment("");
    setAnnCommentErr(null);
  };

  const toggleQuickTag = (tag: string) => {
    setAnnQuickTags((prev) => (prev.includes(tag) ? prev.filter((item) => item !== tag) : [...prev, tag]));
    if (annCommentErr) setAnnCommentErr(null);
  };

  const saveAnnotationDraft = async () => {
    if (!wb.boxDraft) return;
    const effectiveComment = annComment.trim() || annQuickTags.join("；");
    if (!effectiveComment) {
      setAnnCommentErr("请点选至少一个快捷标签，或输入批注说明后再保存。");
      return;
    }
    if (wb.editingAnnotationId) {
      const updated = await wb.updateAnnotation(wb.editingAnnotationId, {
        label: annLabel.trim() ? annLabel.trim() : null,
        bounds: wb.boxDraft,
        quickTags: annQuickTags.length > 0 ? annQuickTags : null,
        comment: effectiveComment,
      });
      if (updated) cancelDraft();
    } else {
      const created = await wb.createAnnotation({
        ...(annLabel.trim() ? { label: annLabel.trim() } : {}),
        bounds: wb.boxDraft,
        ...(annQuickTags.length > 0 ? { quickTags: annQuickTags } : {}),
        comment: effectiveComment,
      });
      if (created) cancelDraft();
    }
  };

  const saveBoxRule = async () => {
    if (!wb.boxDraft) return;
    const isEditing = wb.editingRuleId !== null;
    const prevRule = isEditing ? record.zoneRules.find((r) => r.id === wb.editingRuleId) : undefined;
    const finalNote = draftNote.trim() || editingAiOriginalNote || undefined;
    const unlockRedstone = draftIntensity !== "locked" && draftUnlockDecorativeRedstone;
    const rule: ZoneIntentRule = {
      id: wb.editingRuleId ?? `z_${Date.now().toString(36)}`,
      label: draftLabel.trim() || "未命名区域",
      bounds: wb.boxDraft,
      intensity: draftIntensity,
      ...(draftIntensity !== "locked" && draftLandmark !== "none" ? { landmarkProtection: draftLandmark } : {}),
      ...(unlockRedstone ? { unlockDecorativeRedstone: true } : {}),
      ...(finalNote ? { note: finalNote } : {}),
    };
    const nextRules = isEditing
      ? record.zoneRules.map((r) => (r.id === rule.id ? rule : r))
      : [...record.zoneRules, rule];
    const wasHardLocked = Boolean(prevRule && (prevRule.intensity === "locked" || prevRule.landmarkProtection === "strict"));
    const isHardLocked = rule.intensity === "locked" || rule.landmarkProtection === "strict";
    const wasDecoUnlock = Boolean(prevRule?.unlockDecorativeRedstone);
    const isDecoUnlock = Boolean(rule.unlockDecorativeRedstone);
    const ok = await wb.patchActiveProject(
      { zoneRules: nextRules },
      isEditing ? `已更新规则「${rule.label}」` : `已保存规则「${rule.label}」（锁定与解锁即时生效，改建要求下次施工生效）`,
      wasHardLocked || isHardLocked || wasDecoUnlock || isDecoUnlock,
    );
    if (ok) {
      cancelDraft();
    }
  };

  const removeRule = async (ruleId: string) => {
    const originPid = record.projectId;
    const prevRules = [...record.zoneRules];
    const removed = prevRules.find((r) => r.id === ruleId);
    const nextRules = prevRules.filter((r) => r.id !== ruleId);
    if (wb.editingRuleId === ruleId) cancelDraft();
    const ok = await wb.patchActiveProject({ zoneRules: nextRules }, undefined, true);
    if (ok && removed) {
      wb.pushToast("info", `已删除区域规则「${removed.label ?? removed.id}」`, undefined, {
        label: "撤销",
        onClick: () => {
          void wb.patchActiveProject({ zoneRules: prevRules }, "已恢复区域规则", true, originPid);
        },
      });
    }
  };

  const addBanManually = async () => {
    const raw = banInput.trim().toLowerCase();
    if (!raw) {
      wb.pushToast("info", "请先输入方块 ID（如 diamond_block）");
      return;
    }
    if (!/^[a-z0-9_:-]+$/.test(raw)) {
      wb.pushToast("warning", "方块 ID 格式不正确", "仅支持小写字母、数字、下划线与冒号");
      return;
    }
    const id = raw.includes(":") ? raw : `minecraft:${raw}`;
    if (!record.survivalFilter.bannedBlockIds.includes(id)) {
      await wb.toggleBlockBan(id);
    }
    setBanInput("");
  };

  const removeLegacyProjectPack = async (packPath: string) => {
    const originPid = record.projectId;
    const prevPacks = [...record.customPackPaths];
    const next = prevPacks.filter((p) => p !== packPath);
    const ok = await wb.patchActiveProject({ customPackPaths: next }, undefined, true);
    if (ok) {
      wb.pushToast("info", `已移除本工程旧资源包「${packPath.split(/[\\/]/).pop()}」`, undefined, {
        label: "撤销",
        onClick: () => {
          void wb.patchActiveProject({ customPackPaths: prevPacks }, "已恢复资源包", true, originPid);
        },
      });
    }
  };

  const handlePackDrop = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setPackDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    if (file.name.toLowerCase().endsWith(".zip")) {
      const buf = await file.arrayBuffer();
      await wb.uploadResourcePackZip(file.name, new Uint8Array(buf));
    } else {
      wb.pushToast("info", "拖入文件夹请点「导入文件夹」按钮选择", "浏览器安全策略不允许直接读取拖入文件夹的本机路径");
    }
  };

  const copyBom = async (format: "md" | "csv") => {
    if (!bom) return;
    const text =
      format === "csv"
        ? [
            "分类,中文名称,方块ID,数量",
            ...bom.netPlace.map((e) => `需新备,${formatMcBlockName(e.blockId)},${e.blockId},${e.count}`),
            ...bom.inPlaceToolConvert.map(
              (e) =>
                `原地加工(${formatToolAction(e.tool)}),${formatMcBlockName(e.fromBlockId)}->${formatMcBlockName(e.toBlockId)},${e.fromBlockId}->${e.toBlockId},${e.count}`,
            ),
            ...bom.demolish.map((e) => `拆除回收,${formatMcBlockName(e.blockId)},${e.blockId},${e.count}`),
          ].join("\n")
        : [
            `# ${record.displayName} ${isCreative ? "方块用量统计" : `生存净材料单（回收省料 ${bom.recycleSavingsCount} 格）`}`,
            "",
            "## 需新备方块",
            ...bom.netPlace.map((e) => `- ${formatMcBlockName(e.blockId)} (\`${e.blockId}\`): ${e.count}`),
            ...(bom.inPlaceToolConvert.length > 0
              ? [
                  "",
                  "## 原地工具加工（去皮/涂蜡/铺径）",
                  ...bom.inPlaceToolConvert.map(
                    (e) => `- ${formatMcBlockName(e.fromBlockId)} → ${formatMcBlockName(e.toBlockId)}（${formatToolAction(e.tool)}）：${e.count}`,
                  ),
                ]
              : []),
            ...(bom.demolish.length > 0
              ? ["", "## 拆除回收", ...bom.demolish.map((e) => `- ${formatMcBlockName(e.blockId)} (\`${e.blockId}\`): ${e.count}`)]
              : []),
          ].join("\n");
    const ok = await browserPlatform.copyText(text);
    wb.pushToast(ok ? "success" : "warning", ok ? `已复制${format === "csv" ? "表格 (CSV)" : "清单文本"}` : "复制失败");
  };

  const builtDarkEnclosed = darkSummary?.builtArea?.enclosed ?? darkSummary?.enclosed ?? 0;
  const builtDarkNight = darkSummary?.builtArea?.nightOnly ?? darkSummary?.nightOnly ?? 0;
  const undergroundDark = darkSummary?.inheritedUnderground ?? 0;

  const projectMatchesActive = Boolean(wb.activeProjectId && record.projectId === wb.activeProjectId);
  const highRiskWriteBackDisabled = isAiBusy || wb.detailLoading || wb.writeBackBusy || !projectMatchesActive;
  const matchedWorldStatus =
    projectMatchesActive && wb.worldWriteBackStatus?.projectId === record.projectId
      ? wb.worldWriteBackStatus
      : null;
  const matchedWorldPreview =
    projectMatchesActive && wb.worldWriteBackPreview?.projectId === record.projectId
      ? wb.worldWriteBackPreview
      : null;
  const matchedLastReceipt =
    projectMatchesActive && wb.lastWorldWriteBackReceipt?.projectId === record.projectId
      ? wb.lastWorldWriteBackReceipt
      : null;

  const freshnessSig = wb.worldFreshness
    ? `${wb.worldFreshness.status}:${wb.worldFreshness.changedChunks.map((c) => `${c.cx},${c.cz}:${c.currTs}`).join("|")}`
    : null;
  const showWorldFreshnessChangedBanner =
    projectMatchesActive &&
    wb.worldFreshness?.status === "changed" &&
    freshnessSig !== wb.dismissedFreshnessKey;
  const showWorldFreshnessUnknownBanner =
    projectMatchesActive &&
    (wb.worldFreshness?.status === "unknown" || wb.worldFreshness?.status === "missing_region") &&
    freshnessSig !== wb.dismissedFreshnessKey;
  const latestCommittedWriteBack =
    matchedWorldStatus?.journals.find((j) => j.phase === "committed") ?? null;
  const rollbackTarget = matchedLastReceipt ?? latestCommittedWriteBack;
  const reconcileHasHandEdits = Boolean(
    wb.worldReconcilePreview &&
      (wb.worldReconcilePreview.protectedHandEditPositions.length > 0 ||
        wb.worldReconcilePreview.summary.playerHandEditedCount > 0),
  );
  const reconcileHasCompletedProgress = Boolean(
    wb.worldReconcilePreview && wb.worldReconcilePreview.summary.builtAsPlannedCount > 0,
  );

  return (
    <aside className="rb-inspector" aria-label="右侧工程检查器">
      {showWorldFreshnessChangedBanner && (
        <div
          role="status"
          style={{
            margin: "8px 10px 0",
            padding: "8px 10px",
            borderRadius: "var(--borderRadiusMedium)",
            background: "var(--rb-lock-yellow-bg)",
            color: "var(--rb-lock-yellow-fg)",
            border: "1px solid var(--colorPaletteMarigoldBorderActive)",
            display: "flex",
            flexDirection: "column",
            gap: 6,
            fontSize: 12,
          }}
        >
          <div style={{ fontWeight: 600 }}>检测到你在游戏里更新过这片区域</div>
          <Caption1 style={{ color: "inherit", opacity: 0.92 }}>
            {wb.worldFreshness?.message}
          </Caption1>
          <div className="rb-row" style={{ gap: 6 }}>
            <Button
              size="small"
              appearance="primary"
              disabled={highRiskWriteBackDisabled}
              onClick={() => void wb.reconcileLiveWorldSite()}
            >
              查看变化并同步实景
            </Button>
            <Button
              size="small"
              appearance="subtle"
              onClick={() => wb.dismissWorldFreshnessBanner()}
            >
              忽略
            </Button>
          </div>
        </div>
      )}
      {showWorldFreshnessUnknownBanner && wb.worldFreshness && (
        <div
          role="status"
          style={{
            margin: "8px 10px 0",
            padding: "8px 10px",
            borderRadius: "var(--borderRadiusMedium)",
            background: "var(--colorNeutralBackground2)",
            color: "var(--colorNeutralForeground1)",
            border: "1px solid var(--colorNeutralStroke1)",
            display: "flex",
            flexDirection: "column",
            gap: 6,
            fontSize: 12,
          }}
        >
          <div style={{ fontWeight: 600 }}>
            {wb.worldFreshness.status === "missing_region"
              ? "存档区域文件缺失或尚未生成（保持上次快照）"
              : "暂无法确认存档区域是否发生变化"}
          </div>
          <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
            {wb.worldFreshness.message ||
              "当前读取时间戳失败或基线不完整，不会推定为无变化；可尝试读取最新实景核对。"}
          </Caption1>
          <div className="rb-row" style={{ gap: 6 }}>
            <Button
              size="small"
              appearance="secondary"
              disabled={highRiskWriteBackDisabled}
              onClick={() => void wb.reconcileLiveWorldSite()}
            >
              读取实景核对
            </Button>
            <Button
              size="small"
              appearance="subtle"
              onClick={() => wb.dismissWorldFreshnessBanner()}
            >
              暂不提示
            </Button>
          </div>
        </div>
      )}
      {projectMatchesActive && wb.worldReconcilePreview && (
        <div
          role="status"
          style={{
            margin: "8px 10px 0",
            padding: "8px 10px",
            borderRadius: "var(--borderRadiusMedium)",
            background: "var(--colorNeutralBackground2)",
            border: "1px solid var(--colorNeutralStroke1)",
            display: "flex",
            flexDirection: "column",
            gap: 6,
            fontSize: 12,
          }}
        >
          <div className="rb-row-between">
            <strong>存档最新实景对账结果</strong>
            <Button
              size="small"
              appearance="subtle"
              onClick={() => wb.setWorldReconcilePreview(null)}
            >
              关闭
            </Button>
          </div>
          <Caption1>
            已按方案落位 {wb.worldReconcilePreview.summary.builtAsPlannedCount} 格 · 亲手新改{" "}
            {wb.worldReconcilePreview.summary.playerHandEditedCount} 格 · 待建{" "}
            {wb.worldReconcilePreview.summary.unbuiltPendingCount} 格
            {(wb.worldReconcilePreview.summary.runtimeStateOnlyCount ?? 0) > 0
              ? ` · 已自动过滤日常变化 ${wb.worldReconcilePreview.summary.runtimeStateOnlyCount} 处`
              : ""}
            {wb.worldReconcilePreview.summary.ambiguousConflictCount > 0
              ? ` · 冲突 ${wb.worldReconcilePreview.summary.ambiguousConflictCount} 格`
              : ""}
          </Caption1>
          {wb.worldReconcilePreview.remainingBom && (
            <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
              按当前实景剩余施工估算：需新备{" "}
              {wb.worldReconcilePreview.remainingBom.netPlace.reduce((acc, item) => acc + item.count, 0)} 格
              {wb.worldReconcilePreview.remainingBom.demolish.length > 0
                ? ` · 待拆 ${wb.worldReconcilePreview.remainingBom.demolish.reduce((acc, item) => acc + item.count, 0)} 格`
                : ""}
            </Caption1>
          )}
          <div className="rb-row" style={{ gap: 6, flexWrap: "wrap" }}>
            {!reconcileHasHandEdits && reconcileHasCompletedProgress ? (
              <Button
                size="small"
                appearance="primary"
                disabled={highRiskWriteBackDisabled}
                onClick={() =>
                  void wb.acceptLiveWorldSite("advisory", { syncCompletedProgress: true })
                }
              >
                同步已完成施工进度
              </Button>
            ) : (
              <>
                <Button
                  size="small"
                  appearance="primary"
                  disabled={highRiskWriteBackDisabled || (!reconcileHasHandEdits && !reconcileHasCompletedProgress)}
                  onClick={() =>
                    void wb.acceptLiveWorldSite("advisory", {
                      syncCompletedProgress: reconcileHasCompletedProgress,
                    })
                  }
                >
                  {reconcileHasCompletedProgress
                    ? "同步已完成施工进度并并入实景"
                    : "并入最新实景（默认提醒 AI）"}
                </Button>
                <Button
                  size="small"
                  appearance="secondary"
                  disabled={highRiskWriteBackDisabled || !reconcileHasHandEdits}
                  onClick={() =>
                    void wb.acceptLiveWorldSite("lock", {
                      syncCompletedProgress: reconcileHasCompletedProgress,
                    })
                  }
                >
                  并入并给手改加红锁
                </Button>
              </>
            )}
          </div>
        </div>
      )}
      <div style={{ padding: "8px 10px 0", borderBottom: "1px solid var(--colorNeutralStroke2)" }}>
        <TabList
          size="small"
          selectedValue={wb.inspectorTab}
          onTabSelect={(_, d) => wb.setInspectorTab(d.value as InspectorTabId)}
        >
          <Tab value="review">
            {t("tab.review")}
            {activePlan?.status === "proposed" && (
              <Tooltip content="有 1 份待审批的 AI 改建方案" relationship="label">
                <Badge size="small" color="danger" appearance="filled" style={{ marginLeft: 5 }}>
                  1
                </Badge>
              </Tooltip>
            )}
          </Tab>
          <Tab value="rules">
            {t("tab.rules")}
            {wb.pendingSyncChangesCount > 0 && (
              <Tooltip content={`有 ${wb.pendingSyncChangesCount} 项最新修改待 AI 读取同步`} relationship="label">
                <Badge size="small" color="danger" appearance="filled" style={{ marginLeft: 5 }}>
                  {wb.pendingSyncChangesCount}
                </Badge>
              </Tooltip>
            )}
          </Tab>
          <Tab value="export">{t("tab.export")}</Tab>
        </TabList>
      </div>

      {/* In-panel notice when viewing a historical read-only version */}
      {isHistoricalPreview && (
        <div
          style={{
            padding: "6px 12px",
            background: "var(--colorPaletteMarigoldBackground2)",
            color: "var(--colorPaletteMarigoldForeground2)",
            borderBottom: "1px solid var(--colorPaletteMarigoldBorderActive)",
            display: "flex",
            alignItems: "center",
            gap: 6,
            fontSize: 12,
          }}
        >
          <HistoryRegular fontSize={14} style={{ flexShrink: 0 }} />
          <span>当前 3D 正在回看版本 #{wb.previewIter}（下方检查结果对应当前生效版）</span>
        </div>
      )}

      <div className="rb-inspector-scroll">
        {/* TAB 1: 审阅与体检 */}
        {wb.inspectorTab === "review" && (
          <div key="review" className="rb-tab-pane">
            {/* Compact Project Summary + Survival/Creative Mode Coupling */}
            <div className="rb-section-card">
              <div className="rb-row-between">
                <strong style={{ fontSize: 13.5, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {record.displayName}
                </strong>
                <div className="rb-row" style={{ gap: 4, flexShrink: 0 }}>
                  <Badge size="small" appearance="tint" color={isCreative ? "warning" : "success"}>
                    {isCreative ? "创造" : "生存"}
                  </Badge>
                  <Tooltip content={`当前改动版本：第 ${record.revision} 版`} relationship="label">
                    <Badge size="small" appearance="tint" color="informative">
                      MC {record.versionId}
                    </Badge>
                  </Tooltip>
                </div>
              </div>
              <Caption1 style={{ color: "var(--colorNeutralForeground2)", fontVariantNumeric: "tabular-nums" }}>
                尺寸 {detail.detail.baseSize.x}×{detail.detail.baseSize.y}×{detail.detail.baseSize.z} · 自然地形{" "}
                {(detail.detail.naturalRatio * 100).toFixed(0)}%
              </Caption1>
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <div className="rb-row-between">
                  <Caption1 style={{ fontWeight: 600 }}>建筑模式</Caption1>
                  <span className="rb-timing-tag now">即时切体检 · 指导下次施工</span>
                </div>
                <Dropdown
                  size="small"
                  disabled={isAiBusy}
                  aria-label="建筑模式"
                  value={PROFILE_LABELS[record.buildProfile]}
                  selectedOptions={[record.buildProfile]}
                  onOptionSelect={(_, d) => {
                    const nextP = d.optionValue as BuildProfile;
                    void wb.patchActiveProject(
                      {
                        buildProfile: nextP,
                        survivalFilter: { enabled: nextP === "survival_base" },
                      },
                      nextP === "survival_base"
                        ? "已切换为生存基地模式（启用刷怪检查、选材过滤与回收省料）"
                        : "已切换为创造地标模式（放开原版建材，仍严格保护红石与黑名单）",
                    );
                  }}
                >
                  {(Object.keys(PROFILE_LABELS) as BuildProfile[]).map((k) => (
                    <Option key={k} value={k}>
                      {PROFILE_LABELS[k]}
                    </Option>
                  ))}
                </Dropdown>
              </div>
              <div className="rb-row" style={{ flexWrap: "wrap", gap: 4 }}>
                <Tooltip content="红石核心、容器、挂画与实体区，禁止改动" relationship="description">
                  <span className="rb-lock-pill red">红锁 {detail.detail.lockStats.red}</span>
                </Tooltip>
                <Tooltip content="背墙与防水壳，只允许原地换同类实心方块" relationship="description">
                  <span className="rb-lock-pill orange">橙锁 {detail.detail.lockStats.orangeReskin}</span>
                </Tooltip>
                <Tooltip content="功能流体、生物围栏与缓冲格，仅限碰撞等价替换" relationship="description">
                  <span className="rb-lock-pill yellow">黄锁 {detail.detail.lockStats.yellow}</span>
                </Tooltip>
                <Tooltip content="无物理依赖，可自由塑形改造" relationship="description">
                  <span className="rb-lock-pill green">绿灯 {detail.detail.lockStats.green}</span>
                </Tooltip>
              </div>
            </div>

            {/* AI Plan Proposal Approval (clickable zone chips + folded approval gate toggle!) */}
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
                <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
                  提交方：{formatActorLabel(activePlan.proposedByClient)}
                </Caption1>
                <Caption1 style={{ color: "var(--colorNeutralForeground1)", whiteSpace: "pre-wrap", lineHeight: 1.5 }}>
                  {activePlan.summary}
                </Caption1>
                {activePlan.plannedGroups.length > 0 && (() => {
                  const hasAnyExecutedGroup = activePlan.plannedGroups.some((g) =>
                    Boolean(activeGroups.find((ag) => ag.groupId === g.groupId)?.bounds),
                  );
                  const activePlanCard = expandedPlanGroupId
                    ? activePlan.plannedGroups.find((item) => item.groupId === expandedPlanGroupId) ?? lastExpandedPlanGroup
                    : lastExpandedPlanGroup;
                  return (
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                        {hasAnyExecutedGroup
                          ? "计划改造区域（已施工组点按透视定位，未施工组点按展开说明）："
                          : "计划改造区域（点按查看改造说明，AI 施工后支持 3D 透视定位）："}
                      </Caption1>
                      <div className="rb-row" style={{ flexWrap: "wrap", gap: 4 }}>
                        {activePlan.plannedGroups.map((g) => {
                          const matched = activeGroups.find((ag) => ag.groupId === g.groupId);
                          const label = formatGroupLabel(g.groupId);
                          const hasExecutedBounds = Boolean(matched?.bounds);
                          const isExpanded = expandedPlanGroupId === g.groupId;
                          return (
                            <Tooltip
                              key={g.groupId}
                              content={`${label}：${g.description}${hasExecutedBounds ? "\n点击即可在 3D 中透视定位实际改动方块" : "\n点击平滑展开改造范围说明（施工后支持 3D 定位）"}`}
                              relationship="description"
                            >
                              <button
                                type="button"
                                className={`rb-plan-chip-btn ${isExpanded ? "selected" : ""}`}
                                onClick={() => {
                                  if (matched?.bounds) {
                                    setExpandedPlanGroupId(null);
                                    wb.setHighlightedGroupId(matched.groupId);
                                    wb.setHighlightedGroupBounds(matched.bounds);
                                    focusBox(matched.bounds, `方案区域：${label}`);
                                    return;
                                  }
                                  // Un-renovated / pending group: NEVER render guessed or inaccurate 3D selection boxes!
                                  // Smoothly expand/collapse only the inline Chinese plan description card.
                                  wb.clearXrayFocus();
                                  wb.setHighlightedGroupId(null);
                                  wb.setHighlightedGroupBounds(null);
                                  setLastExpandedPlanGroup({ groupId: g.groupId, description: g.description });
                                  setExpandedPlanGroupId((prev) => (prev === g.groupId ? null : g.groupId));
                                }}
                              >
                                {hasExecutedBounds && <LocationRegular fontSize={12} />}
                                <span>{label}</span>
                              </button>
                            </Tooltip>
                          );
                        })}
                      </div>
                      <div
                        className={`rb-strip-collapse ${expandedPlanGroupId ? "open" : ""}`}
                        aria-hidden={!expandedPlanGroupId}
                      >
                        <div>
                          {activePlanCard && (
                            <div className="rb-plan-detail-card">
                              <div className="rb-row-between">
                                <strong style={{ fontSize: 12.5 }}>{formatGroupLabel(activePlanCard.groupId)}</strong>
                                <Badge size="small" appearance="tint" color="informative">
                                  待施工说明
                                </Badge>
                              </div>
                              <Caption1 style={{ color: "var(--colorNeutralForeground1)", lineHeight: 1.45 }}>
                                {activePlanCard.description}
                              </Caption1>
                              <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                                AI 施工生成方块后，点此即可透视聚焦到实际改动区域。
                              </Caption1>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })()}
                {activePlan.status === "proposed" && (
                  <>
                    <Field
                      validationState={planFeedbackErr ? "error" : "none"}
                      validationMessage={planFeedbackErr ?? undefined}
                    >
                      <Textarea
                        size="small"
                        rows={2}
                        disabled={isAiBusy}
                        aria-label="审批补充意见"
                        value={planFeedback}
                        onChange={(_, d) => {
                          setPlanFeedback(d.value);
                          if (planFeedbackErr) setPlanFeedbackErr(null);
                        }}
                        placeholder="可选补充审批意见；点「要求修改」时请写明想调的部位"
                      />
                    </Field>
                    <div className="rb-row">
                      <Button
                        size="medium"
                        appearance="primary"
                        disabled={isAiBusy}
                        style={{ flex: 1 }}
                        onClick={() => void wb.decideActivePlan("approved", planFeedback.trim() || undefined)}
                      >
                        {t("review.approve")}
                      </Button>
                      <Button
                        size="medium"
                        appearance="secondary"
                        disabled={isAiBusy}
                        style={{ flex: 1 }}
                        onClick={() => {
                          if (!planFeedback.trim()) {
                            setPlanFeedbackErr("请先简要说明希望 AI 修改的内容，再退回方案。");
                            return;
                          }
                          void wb.decideActivePlan("changes_requested", planFeedback.trim());
                        }}
                      >
                        {t("review.requestChanges")}
                      </Button>
                    </div>
                  </>
                )}
                {needsDeliveryReapproval && (
                  <div
                    role="status"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      padding: "6px 8px",
                      borderRadius: "var(--borderRadiusMedium)",
                      background: "var(--rb-lock-yellow-bg)",
                      color: "var(--rb-lock-yellow-fg)",
                      border: "1px solid var(--colorPaletteMarigoldBorderActive)",
                      fontSize: 12,
                    }}
                  >
                    <span>当前成品或启用分组已变更，导出前请重新点击批准</span>
                    <Button
                      size="small"
                      appearance="primary"
                      disabled={highRiskWriteBackDisabled}
                      style={{ flexShrink: 0 }}
                      onClick={() => void wb.approveDelivery()}
                    >
                      批准成品
                    </Button>
                  </div>
                )}
              </div>
            )}

            {/* Offline Building & Survival Audit Findings (Human locations + X-Ray Focus on click!) */}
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
                {audit && <span className="rb-timing-tag now">点击透视聚焦</span>}
              </div>

              {audit && audit.newRegressions.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {(showAllAudit ? audit.newRegressions : audit.newRegressions.slice(0, 8)).map((f, idx) => {
                    const loc = formatSpatialLocation(f.pos, stories, builtBounds);
                    return (
                      <div
                        key={`${f.ruleId}-${idx}`}
                        style={{
                          padding: "7px 9px",
                          borderRadius: "var(--borderRadiusMedium)",
                          border: "1px solid var(--colorPaletteRedBorderActive)",
                          background: "var(--rb-lock-red-bg)",
                          display: "flex",
                          flexDirection: "column",
                          gap: 3,
                        }}
                      >
                        <div className="rb-row-between">
                          <span style={{ fontWeight: 600, fontSize: 12, color: "var(--rb-lock-red-fg)" }}>
                            {formatAuditRuleTitle(f.ruleId)}
                          </span>
                          <Tooltip content={`透视定位到此问题（坐标 ${f.pos.x}, ${f.pos.y}, ${f.pos.z}）`} relationship="label">
                            <Button
                              size="small"
                              appearance="subtle"
                              icon={<LocationRegular />}
                              onClick={() => focusPoint(f.pos, `${formatAuditRuleTitle(f.ruleId)} · ${loc}`)}
                            >
                              {loc}
                            </Button>
                          </Tooltip>
                        </div>
                        <Caption1>{formatAuditMessage(f.ruleId, f.message)}</Caption1>
                      </div>
                    );
                  })}
                  {audit.newRegressions.length > 8 && (
                    <Button size="small" appearance="subtle" onClick={() => setShowAllAudit((v) => !v)}>
                      {showAllAudit ? "收起问题列表" : `展开其余 ${audit.newRegressions.length - 8} 项问题`}
                    </Button>
                  )}
                </div>
              )}

              {groupedAdvisories.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {isCreative && (
                    <Caption1 style={{ color: "var(--colorBrandForeground1)" }}>
                      以下为参考建议（创造模式下已自动豁免，不阻塞导出）：
                    </Caption1>
                  )}
                  {groupedAdvisories.map(([ruleId, list]) => {
                    const visible = showAllAdvisories ? list : list.slice(0, 3);
                    return (
                      <div key={ruleId} style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                        <Caption1 style={{ color: "var(--colorNeutralForeground2)", fontWeight: 600 }}>
                          {formatAuditRuleTitle(ruleId)}（{list.length} 处）
                        </Caption1>
                        {visible.map((a, idx) => {
                          const blk = extractAuditBlockHint(a.message);
                          const loc = formatSpatialLocation(a.pos, stories, builtBounds);
                          return (
                            <div key={`${ruleId}-${idx}`} className="rb-row-between" style={{ fontSize: 12, paddingLeft: 4 }}>
                              <span
                                style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                                title={`${formatAuditMessage(a.ruleId, a.message)} (${a.pos.x}, ${a.pos.y}, ${a.pos.z})`}
                              >
                                {loc}
                                {blk ? ` · ${blk}` : ""}
                              </span>
                              <Tooltip content={`透视定位到 (${a.pos.x}, ${a.pos.y}, ${a.pos.z})`} relationship="label">
                                <Button
                                  size="small"
                                  appearance="subtle"
                                  icon={<LocationRegular />}
                                  aria-label={`透视定位到 ${loc}`}
                                  onClick={() => focusPoint(a.pos, `${loc}${blk ? ` · ${blk}` : ""}`)}
                                />
                              </Tooltip>
                            </div>
                          );
                        })}
                        {list.length > 3 && (
                          <Button size="small" appearance="subtle" onClick={() => setShowAllAdvisories((v) => !v)}>
                            {showAllAdvisories ? "收起提醒" : `展开其余 ${list.length - 3} 处`}
                          </Button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Spawnable Dark Spots: Spatial floor × quadrant clusters + Survival/Creative mode coupling! */}
            <div className="rb-section-card">
              <div className="rb-row-between">
                {isCreative ? (
                  <button
                    type="button"
                    className="rb-expander-header"
                    onClick={() => setCreativeDarkOpen((v) => !v)}
                  >
                    <div className="rb-row">
                      {creativeDarkOpen ? <ChevronDownRegular fontSize={14} /> : <ChevronRightRegular fontSize={14} />}
                      <FlashlightRegular fontSize={15} />
                      <strong style={{ fontSize: 13 }}>光影偏暗参考</strong>
                      <span className="rb-lock-pill neutral">创造已豁免</span>
                    </div>
                  </button>
                ) : (
                  <>
                    <div className="rb-row">
                      <FlashlightRegular fontSize={15} />
                      <strong style={{ fontSize: 13 }}>{t("review.darkSpots")}</strong>
                    </div>
                    <Button
                      size="small"
                      appearance={wb.showDarkSpots ? "primary" : "outline"}
                      onClick={() => wb.setShowDarkSpots((v) => !v)}
                    >
                      {wb.showDarkSpots ? "3D 已显示全部" : "3D 显示全部"}
                    </Button>
                  </>
                )}
              </div>

              {(!isCreative || creativeDarkOpen) && darkSummary && (
                <>
                  {isCreative && (
                    <div className="rb-row-between">
                      <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                        创造模式不强制防刷怪，以下仅作补光参考
                      </Caption1>
                      <Button
                        size="small"
                        appearance={wb.showDarkSpots ? "primary" : "outline"}
                        onClick={() => wb.setShowDarkSpots((v) => !v)}
                      >
                        {wb.showDarkSpots ? "隐藏 3D 标点" : "3D 显示全部"}
                      </Button>
                    </div>
                  )}
                  <div className="rb-row" style={{ flexWrap: "wrap" }}>
                    <span className={`rb-lock-pill ${isCreative ? "neutral" : builtDarkEnclosed > 0 ? "red" : "green"}`}>
                      建筑内常暗 {builtDarkEnclosed}
                    </span>
                    <span className={`rb-lock-pill ${isCreative ? "neutral" : builtDarkNight > 0 ? "yellow" : "green"}`}>
                      露天夜间 {builtDarkNight}
                    </span>
                  </div>

                  {builtClusters.length > 0 ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                      {builtClusters.slice(0, 6).map((c) => (
                        <div
                          key={c.key}
                          className="rb-row-between"
                          style={{
                            padding: "5px 8px",
                            borderRadius: "var(--borderRadiusMedium)",
                            background: "var(--colorNeutralBackground2)",
                            fontSize: 12,
                          }}
                        >
                          <div className="rb-row" style={{ minWidth: 0 }}>
                            <span
                              className={`rb-lock-pill ${isCreative ? "neutral" : c.skyExposed ? "yellow" : "red"}`}
                              style={{ padding: "1px 6px", fontSize: 11 }}
                            >
                              {c.skyExposed ? "夜间" : "常暗"}
                            </span>
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {c.locationLabel}（{c.count} 处）
                            </span>
                          </div>
                          <Button
                            size="small"
                            appearance="subtle"
                            icon={<LocationRegular />}
                            onClick={() => {
                              wb.setShowDarkSpots(true);
                              focusBox(c.bounds, `暗区：${c.locationLabel}`);
                            }}
                          >
                            定位
                          </Button>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <Caption1 style={{ color: "var(--rb-lock-green-fg)" }}>
                      建筑主体内未发现常暗刷怪死角
                    </Caption1>
                  )}

                  {undergroundDark > 0 && (
                    <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                      另有 {undergroundDark} 处位于地下原有自然空洞（非建筑室内，已自动折叠）
                    </Caption1>
                  )}

                  {darkSummary.coords.length > 0 && (
                    <div>
                      <Button size="small" appearance="subtle" onClick={() => setShowDarkCoords((v) => !v)}>
                        {showDarkCoords ? "收起具体坐标明细" : `显示具体坐标明细 (${darkSummary.coords.length})`}
                      </Button>
                      {showDarkCoords && (
                        <div className="rb-row" style={{ flexWrap: "wrap", maxHeight: 130, overflowY: "auto", marginTop: 4 }}>
                          {darkSummary.coords.map(([x, y, z], i) => (
                            <Button
                              key={`${x},${y},${z},${i}`}
                              size="small"
                              appearance="subtle"
                              className="rb-mono"
                              onClick={() => {
                                wb.setShowDarkSpots(true);
                                focusPoint({ x, y, z }, `暗点 (${x}, ${y}, ${z})`);
                              }}
                            >
                              ({x},{y},{z})
                            </Button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {/* TAB 2: 规则与配置 */}
        {wb.inspectorTab === "rules" && (
          <div key="rules" className="rb-tab-pane">
            {/* Smooth collapsible Lightweight Review Annotation Sticky-Note Editor */}
            <div className={`rb-strip-collapse ${wb.boxDraft !== null && wb.draftPurpose === "annotation" ? "open" : ""}`}>
              <div>
                {wb.boxDraft && wb.draftPurpose === "annotation" && (
                  <div className="rb-section-card rb-ann-draft-card" style={{ marginBottom: 2 }}>
                    <div className="rb-row-between">
                      <div className="rb-row" style={{ gap: 5 }}>
                        <CommentNoteRegular fontSize={15} style={{ color: "var(--colorPaletteMarigoldForeground2)" }} />
                        <strong style={{ fontSize: 13 }}>
                          {wb.editingAnnotationId ? "编辑审阅批注" : "新建审阅批注便签"}
                        </strong>
                      </div>
                      <Badge size="small" appearance="tint" color="warning" className="rb-mono">
                        {wb.boxDraft.max.x - wb.boxDraft.min.x + 1}×{wb.boxDraft.max.y - wb.boxDraft.min.y + 1}×
                        {wb.boxDraft.max.z - wb.boxDraft.min.z + 1} 格
                      </Badge>
                    </div>
                    <span className="rb-ann-tag-badge" style={{ alignSelf: "flex-start" }}>
                      轻量审阅便签 · 不改保护锁 · 下次施工给 AI 参考
                    </span>

                    {wb.surfaceBaseBounds !== null && (
                      <div className="rb-draft-depth-row">
                        <Caption1 style={{ fontWeight: 600, color: "var(--colorNeutralForeground2)" }}>穿透深度：</Caption1>
                        {(
                          [
                            [0, "表层"],
                            [2, "+2 格"],
                            [4, "+4 格"],
                          ] as const
                        ).map(([pad, lbl]) => (
                          <Button
                            key={pad}
                            size="small"
                            appearance={wb.surfaceDepthPad === pad ? "primary" : "outline"}
                            style={{ minWidth: 44, padding: "0 7px" }}
                            onClick={() => wb.applySurfaceDepth(pad)}
                          >
                            {lbl}
                          </Button>
                        ))}
                      </div>
                    )}

                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 4 }}>
                      {FACE_ORDER.map((face) => {
                        const isLocked = wb.lockedBoxFace === face;
                        const shortFace = BOX_FACE_LABELS[face].replace("面 ", "");
                        return (
                          <div
                            key={face}
                            className="rb-row-between"
                            style={{
                              fontSize: 12,
                              padding: "2px 4px",
                              borderRadius: "var(--borderRadiusMedium)",
                              minWidth: 0,
                              background: isLocked ? "var(--colorNeutralBackground1)" : "transparent",
                            }}
                            onMouseEnter={() => wb.setHoveredBoxFace(face)}
                            onMouseLeave={() => wb.setHoveredBoxFace(null)}
                          >
                            <button
                              type="button"
                              className="rb-focusable"
                              style={{
                                border: "none",
                                background: "transparent",
                                padding: "2px 4px",
                                fontFamily: "inherit",
                                fontSize: 12,
                                cursor: "pointer",
                                whiteSpace: "nowrap",
                                fontWeight: isLocked ? 700 : 500,
                                color: isLocked ? "var(--colorPaletteMarigoldForeground2)" : "var(--colorNeutralForeground1)",
                              }}
                              onClick={() => wb.setLockedBoxFace((prev) => (prev === face ? null : face))}
                              title={`点击锁定${BOX_FACE_LABELS[face]}，也可直接拖拉 3D 选框面`}
                            >
                              {shortFace}
                            </button>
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
                      aria-label="部位名称（选填）"
                      value={annLabel}
                      onChange={(_, d) => setAnnLabel(d.value)}
                      placeholder="部位名称（选填，如：正面山墙 / 东侧窗户）"
                    />

                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <Caption1 style={{ fontWeight: 600, color: "var(--colorNeutralForeground2)" }}>
                        一键快捷意见（可多选）：
                      </Caption1>
                      <div className="rb-row" style={{ flexWrap: "wrap", gap: 5 }}>
                        {ANNOTATION_QUICK_TAGS.map((tag) => {
                          const active = annQuickTags.includes(tag);
                          return (
                            <button
                              key={tag}
                              type="button"
                              className={`rb-quick-tag-pill ${active ? "active" : ""}`}
                              aria-pressed={active}
                              onClick={() => toggleQuickTag(tag)}
                            >
                              {tag}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <Field
                      validationState={annCommentErr ? "error" : "none"}
                      validationMessage={annCommentErr ?? undefined}
                    >
                      <Textarea
                        size="small"
                        rows={2}
                        aria-label="批注说明"
                        value={annComment}
                        onChange={(_, d) => {
                          setAnnComment(d.value);
                          if (annCommentErr) setAnnCommentErr(null);
                        }}
                        placeholder="写下想让 AI 调整或留意的地方（也可只点上方快捷意见直接保存）"
                      />
                    </Field>

                    <div className="rb-row">
                      <Button
                        size="small"
                        appearance="primary"
                        disabled={isAiBusy}
                        onClick={() => void saveAnnotationDraft()}
                      >
                        {wb.editingAnnotationId ? "保存修改" : "保存批注"}
                      </Button>
                      <Button size="small" appearance="secondary" onClick={cancelDraft}>
                        清除选区
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Smooth collapsible 3D Box Draft / In-Place Rule Editor (zero jump of list below!) */}
            <div className={`rb-strip-collapse ${wb.boxDraft !== null && wb.draftPurpose === "rule" ? "open" : ""}`}>
              <div>
                {wb.boxDraft && wb.draftPurpose === "rule" && (
                  <div
                    className="rb-section-card"
                    style={{ borderColor: "var(--colorBrandStroke1)", background: "var(--colorBrandBackground2)", marginBottom: 2 }}
                  >
                    <div className="rb-row-between">
                      <strong style={{ fontSize: 13 }}>
                        {wb.editingRuleId ? "编辑 3D 区域规则" : "新建 3D 区域规则"}
                      </strong>
                      <Badge size="small" appearance="tint" color="brand" className="rb-mono">
                        {wb.boxDraft.max.x - wb.boxDraft.min.x + 1}×{wb.boxDraft.max.y - wb.boxDraft.min.y + 1}×
                        {wb.boxDraft.max.z - wb.boxDraft.min.z + 1} 格
                      </Badge>
                    </div>
                    <div className="rb-row-between">
                      <Caption1 className="rb-mono" style={{ color: "var(--colorNeutralForeground2)" }}>
                        X {wb.boxDraft.min.x}..{wb.boxDraft.max.x} · Y {wb.boxDraft.min.y}..{wb.boxDraft.max.y} · Z{" "}
                        {wb.boxDraft.min.z}..{wb.boxDraft.max.z}
                      </Caption1>
                    </div>
                    <span className="rb-timing-tag ai" style={{ alignSelf: "flex-start" }}>
                      草稿未保存 · 点下方保存后 AI 才可见
                    </span>

                    {wb.surfaceBaseBounds !== null && (
                      <div className="rb-draft-depth-row">
                        <Caption1 style={{ fontWeight: 600, color: "var(--colorNeutralForeground2)" }}>穿透深度：</Caption1>
                        {(
                          [
                            [0, "表层"],
                            [2, "+2 格"],
                            [4, "+4 格"],
                          ] as const
                        ).map(([pad, lbl]) => (
                          <Button
                            key={pad}
                            size="small"
                            appearance={wb.surfaceDepthPad === pad ? "primary" : "outline"}
                            style={{ minWidth: 44, padding: "0 7px" }}
                            onClick={() => wb.applySurfaceDepth(pad)}
                          >
                            {lbl}
                          </Button>
                        ))}
                      </div>
                    )}

                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 4 }}>
                      {FACE_ORDER.map((face) => {
                        const isLocked = wb.lockedBoxFace === face;
                        const shortFace = BOX_FACE_LABELS[face].replace("面 ", "");
                        return (
                          <div
                            key={face}
                            className="rb-row-between"
                            style={{
                              fontSize: 12,
                              padding: "2px 4px",
                              borderRadius: "var(--borderRadiusMedium)",
                              minWidth: 0,
                              background: isLocked ? "var(--colorNeutralBackground1)" : "transparent",
                            }}
                            onMouseEnter={() => wb.setHoveredBoxFace(face)}
                            onMouseLeave={() => wb.setHoveredBoxFace(null)}
                          >
                            <button
                              type="button"
                              className="rb-focusable"
                              style={{
                                border: "none",
                                background: "transparent",
                                padding: "2px 4px",
                                fontFamily: "inherit",
                                fontSize: 12,
                                cursor: "pointer",
                                whiteSpace: "nowrap",
                                fontWeight: isLocked ? 700 : 500,
                                color: isLocked ? "var(--colorBrandForeground1)" : "var(--colorNeutralForeground1)",
                              }}
                              onClick={() => wb.setLockedBoxFace((prev) => (prev === face ? null : face))}
                              title={`点击锁定${BOX_FACE_LABELS[face]}，也可直接拖拉 3D 选框面`}
                            >
                              {shortFace}
                            </button>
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
                      aria-label="区域名称"
                      value={draftLabel}
                      onChange={(_, d) => setDraftLabel(d.value)}
                      placeholder="区域名称（如：东侧花园 / 主塔屋顶）"
                    />
                    <Dropdown
                      size="small"
                      aria-label="改造强度"
                      value={INTENSITY_LABELS[draftIntensity]}
                      selectedOptions={[draftIntensity]}
                      onOptionSelect={(_, d) => {
                        const nextInt = d.optionValue as ZoneIntentRule["intensity"];
                        setDraftIntensity(nextInt);
                        if (nextInt === "locked") setDraftUnlockDecorativeRedstone(false);
                      }}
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
                        aria-label="地标保护等级"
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
                    {draftIntensity !== "locked" && (
                      <div className={`rb-unlock-redstone-box ${draftUnlockDecorativeRedstone ? "active" : ""}`}>
                        <Checkbox
                          disabled={isAiBusy}
                          checked={draftUnlockDecorativeRedstone}
                          onChange={(_, d) => setDraftUnlockDecorativeRedstone(Boolean(d.checked))}
                          label="将此区红石/活塞视为装饰解锁"
                        />
                        <Caption1 style={{ color: "var(--colorNeutralForeground2)", paddingLeft: 28, lineHeight: 1.4 }}>
                          仅解锁此框内红石与活塞供 AI 改造，箱子、实体与功能块仍保持保护。
                        </Caption1>
                      </div>
                    )}
                    <Textarea
                      size="small"
                      rows={2}
                      aria-label="给 AI 的修改说明"
                      value={draftNote}
                      onChange={(_, d) => setDraftNote(d.value)}
                      placeholder="给 AI 的说明（如：此处外墙留有缺口，请补齐深板岩包边）"
                    />
                    <div className="rb-row">
                      <Button size="small" appearance="primary" disabled={isAiBusy} onClick={() => void saveBoxRule()}>
                        {wb.editingRuleId ? "保存修改" : "保存规则"}
                      </Button>
                      <Button size="small" appearance="secondary" onClick={cancelDraft}>
                        清除选框
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Dedicated Review Annotations Section (decoupled from hard lock ZoneIntentRules!) */}
            <div className="rb-section-card">
              <div className="rb-row-between">
                <div className="rb-row" style={{ gap: 5 }}>
                  <CommentNoteRegular fontSize={15} style={{ color: "var(--colorPaletteMarigoldForeground2)" }} />
                  <strong style={{ fontSize: 13 }}>
                    审阅批注便签
                    {wb.annotations.length > 0 ? `（${wb.annotations.length}）` : ""}
                  </strong>
                </div>
                <Button
                  size="small"
                  appearance={wb.toolMode === "annotate" ? "primary" : "outline"}
                  icon={<CommentNoteRegular />}
                  onClick={() => {
                    if (wb.toolMode === "annotate") {
                      cancelDraft();
                    } else {
                      wb.clearSelectionDraft(false);
                      wb.setDraftPurpose("annotation");
                      setAnnLabel("");
                      setAnnQuickTags([]);
                      setAnnComment("");
                      setAnnCommentErr(null);
                      wb.setToolMode("annotate");
                    }
                  }}
                >
                  {wb.toolMode === "annotate" ? "退出批注" : "新建批注 (4)"}
                </Button>
              </div>

              {wb.annotations.length === 0 ? (
                <Caption1 style={{ color: "var(--colorNeutralForeground3)", lineHeight: 1.45 }}>
                  按快捷键 4 或点上方按钮，用屏幕框选、套索或智能吸选圈出局部立面，贴上轻便修改意见（琥珀色框显示，不改动保护锁）。
                </Caption1>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {wb.annotations.map((ann) => {
                    const loc = formatSpatialLocation(ann.bounds.min, stories, builtBounds);
                    const focusAnn = () => {
                      wb.setSelectedAnnotationId(ann.id);
                      focusBox(ann.bounds, `批注：${ann.label ?? loc}`);
                    };
                    return (
                      <div
                        key={ann.id}
                        role="button"
                        tabIndex={0}
                        className={`rb-ann-card ${wb.selectedAnnotationId === ann.id || wb.editingAnnotationId === ann.id ? "selected" : ""}`}
                        onMouseEnter={() => wb.setHoveredAnnotationId(ann.id)}
                        onMouseLeave={() => wb.setHoveredAnnotationId(null)}
                        onClick={focusAnn}
                        onKeyDown={(e) => onCardKey(e, focusAnn)}
                      >
                        <div className="rb-row-between">
                          <strong
                            style={{
                              fontSize: 12.5,
                              minWidth: 0,
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                            title={ann.label ?? loc}
                          >
                            {ann.label ?? loc}
                          </strong>
                          <div className="rb-row" style={{ gap: 2, flexShrink: 0 }}>
                            <Tooltip content="编辑此批注选区与说明" relationship="label">
                              <Button
                                size="small"
                                appearance="subtle"
                                icon={<EditRegular />}
                                aria-label={`编辑批注 ${ann.label ?? loc}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  startEditAnnotation(ann);
                                }}
                              />
                            </Tooltip>
                            <Tooltip content="删除此批注（支持 7 秒内撤销）" relationship="label">
                              <Button
                                size="small"
                                appearance="subtle"
                                disabled={isAiBusy}
                                icon={<DeleteRegular />}
                                aria-label={`删除批注 ${ann.label ?? loc}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void wb.deleteAnnotation(ann.id);
                                }}
                              />
                            </Tooltip>
                          </div>
                        </div>
                        <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                          {loc} · {ann.bounds.max.x - ann.bounds.min.x + 1}×{ann.bounds.max.y - ann.bounds.min.y + 1}×
                          {ann.bounds.max.z - ann.bounds.min.z + 1} 格
                        </Caption1>
                        {ann.quickTags && ann.quickTags.length > 0 && (
                          <div className="rb-row" style={{ flexWrap: "wrap", gap: 4 }}>
                            {ann.quickTags.map((tag) => (
                              <span key={tag} className="rb-ann-tag-badge">
                                {tag}
                              </span>
                            ))}
                          </div>
                        )}
                        <Caption1 style={{ color: "var(--colorNeutralForeground1)", lineHeight: 1.45 }}>
                          {ann.comment}
                        </Caption1>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Zone rules list (unified naming with Top-Left [2 区域规则] + Clear All!) */}
            <div className="rb-section-card">
              <div className="rb-row-between" style={{ gap: 6 }}>
                <strong style={{ fontSize: 13, whiteSpace: "nowrap" }}>
                  3D 区域规则
                  {record.zoneRules.length > 0 ? `（${record.zoneRules.length}）` : ""}
                </strong>
                <div className="rb-row" style={{ gap: 4, flexShrink: 0 }}>
                  {record.zoneRules.length > 0 && (
                    <Tooltip content="清空全部已保存的 3D 区域规则（支持 7 秒内一键撤销）" relationship="label">
                      <Button
                        size="small"
                        appearance="subtle"
                        style={{ whiteSpace: "nowrap", minWidth: "auto" }}
                        disabled={isAiBusy}
                        onClick={() => void wb.clearAllZoneRules()}
                      >
                        清空
                      </Button>
                    </Tooltip>
                  )}
                  <Button
                    size="small"
                    appearance={wb.toolMode === "box" ? "primary" : "outline"}
                    style={{ whiteSpace: "nowrap" }}
                    icon={<SelectObjectRegular />}
                    onClick={() => {
                      if (wb.toolMode === "box") {
                        cancelDraft();
                      } else {
                        wb.clearSelectionDraft(false);
                        wb.setDraftPurpose("rule");
                        setDraftUnlockDecorativeRedstone(false);
                        wb.setToolMode("box");
                      }
                    }}
                  >
                    {wb.toolMode === "box" ? "退出框选" : "新建规则 (2)"}
                  </Button>
                </div>
              </div>

              {record.zoneRules.length === 0 ? (
                <Caption1 style={{ color: "var(--colorNeutralForeground3)", lineHeight: 1.45 }}>
                  按快捷键 2 或点上方按钮框选 3D 区域，即可设置保护锁定、改造强度或解锁此区装饰红石/活塞。
                </Caption1>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {record.zoneRules.map((z) => {
                    const isAi = isAiRegisteredRule(z.note);
                    const focusRule = () => {
                      wb.setSelectedRuleId(z.id);
                      if (z.bounds) focusBox(z.bounds, `规则区：${z.label ?? z.id}`);
                    };
                    return (
                      <div
                        key={z.id}
                        role="button"
                        tabIndex={0}
                        className={`rb-rule-card ${wb.selectedRuleId === z.id || wb.editingRuleId === z.id ? "selected" : ""}`}
                        onMouseEnter={() => wb.setHoveredRuleId(z.id)}
                        onMouseLeave={() => wb.setHoveredRuleId(null)}
                        onClick={focusRule}
                        onKeyDown={(e) => onCardKey(e, focusRule)}
                      >
                        <div className="rb-row-between">
                          <strong
                            style={{
                              fontSize: 12.5,
                              minWidth: 0,
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                            title={z.label ?? z.id}
                          >
                            {z.label ?? z.id}
                          </strong>
                          <div className="rb-row" style={{ gap: 2, flexShrink: 0 }}>
                            <Tooltip content={INTENSITY_LABELS[z.intensity]} relationship="label">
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
                                {INTENSITY_BADGE[z.intensity]}
                              </Badge>
                            </Tooltip>
                            {z.bounds && (
                              <Tooltip content="原地编辑此区域选框、强度与说明" relationship="label">
                                <Button
                                  size="small"
                                  appearance="subtle"
                                  icon={<EditRegular />}
                                  aria-label={`编辑规则 ${z.label ?? z.id}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    startEditRule(z);
                                  }}
                                />
                              </Tooltip>
                            )}
                            <Tooltip content="删除此区域规则（支持 7 秒内撤销）" relationship="label">
                              <Button
                                size="small"
                                appearance="subtle"
                                disabled={isAiBusy}
                                icon={<DeleteRegular />}
                                aria-label={`删除规则 ${z.label ?? z.id}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void removeRule(z.id);
                                }}
                              />
                            </Tooltip>
                          </div>
                        </div>
                        <div className="rb-row-between" style={{ flexWrap: "wrap", gap: 4 }}>
                          {z.bounds && (
                            <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                              {formatSpatialLocation(z.bounds.min, stories, builtBounds)} ·{" "}
                              {z.bounds.max.x - z.bounds.min.x + 1}×{z.bounds.max.y - z.bounds.min.y + 1}×
                              {z.bounds.max.z - z.bounds.min.z + 1} 格
                            </Caption1>
                          )}
                          <div className="rb-row" style={{ gap: 4 }}>
                            {z.unlockDecorativeRedstone && (
                              <Tooltip content="玩家已允许 AI 改造此框内红石与活塞（箱子/实体/功能块仍受保护）" relationship="description">
                                <span className="rb-ann-tag-badge" style={{ gap: 3 }}>
                                  <LockOpenRegular fontSize={11} />
                                  已解锁装饰红石/活塞
                                </span>
                              </Tooltip>
                            )}
                            {isAi && <span className="rb-timing-tag ai">AI 自动保护</span>}
                          </div>
                        </div>
                        {z.note && <Caption1>{formatRuleNote(z.note)}</Caption1>}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Expander 1: AI Collaboration Gate + Edge Policy (fixes oversized standalone approval card!) */}
            <div className="rb-section-card">
              <button
                type="button"
                className="rb-expander-header"
                onClick={() => setExpCollabOpen((v) => !v)}
              >
                <div className="rb-row">
                  {expCollabOpen ? <ChevronDownRegular fontSize={14} /> : <ChevronRightRegular fontSize={14} />}
                  <strong style={{ fontSize: 13 }}>AI 施工确认与边界策略</strong>
                </div>
                <span className="rb-timing-tag ai">下次施工生效</span>
              </button>
              <div className={`rb-expander-body ${expCollabOpen ? "open" : ""}`} aria-hidden={!expCollabOpen}>
                <div>
                  <div className="rb-row-between" style={{ paddingTop: 4 }}>
                    <div style={{ display: "flex", flexDirection: "column" }}>
                      <span style={{ fontSize: 12.5, fontWeight: 600 }}>施工前要求在工作台点确认</span>
                      <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                        开启后，AI 必须先提交方案等你批准才能动手改方块
                      </Caption1>
                    </div>
                    <Switch
                      aria-label="施工前要求在工作台点确认"
                      disabled={isAiBusy}
                      checked={Boolean(record.requireWebUiApproval)}
                      onChange={(_, d) =>
                        void wb.patchActiveProject(
                          { requireWebUiApproval: d.checked },
                          d.checked ? "已开启施工前审批确认" : "已切回 AI 直接施工",
                        )
                      }
                    />
                  </div>
                  <Divider />
                  <Field
                    label={t("rules.edgePolicy")}
                    hint="若蓝图边缘切到半截道路或邻房，提前告知 AI 如何收边"
                    size="small"
                  >
                    <Dropdown
                      size="small"
                      disabled={isAiBusy}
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
                  </Field>
                </div>
              </div>
            </div>

            {/* Expander 2: Survival / Creative Mode Coupled Palette Filter & Banned Blocks */}
            <div className="rb-section-card">
              <button
                type="button"
                className="rb-expander-header"
                onClick={() => setExpPaletteOpen((v) => !v)}
              >
                <div className="rb-row">
                  {expPaletteOpen ? <ChevronDownRegular fontSize={14} /> : <ChevronRightRegular fontSize={14} />}
                  <strong style={{ fontSize: 13 }}>{t("rules.survival")}</strong>
                </div>
                <span className="rb-timing-tag ai">体检标红 · 下次生效</span>
              </button>
              <div className={`rb-expander-body ${expPaletteOpen ? "open" : ""}`} aria-hidden={!expPaletteOpen}>
                <div style={{ paddingTop: 4 }}>
                  {isCreative ? (
                    <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
                      当前为<strong>创造地标模式</strong>：已放开全部原版建材，仅下方「禁用方块清单」对 AI 生效。
                    </Caption1>
                  ) : (
                    <>
                      <div className="rb-row-between">
                        <Caption1 style={{ fontWeight: 600 }}>按生存阶段限制 AI 选材</Caption1>
                        <Switch
                          aria-label="开启或关闭按生存阶段限制 AI 选材"
                          disabled={isAiBusy}
                          checked={record.survivalFilter.enabled}
                          onChange={(_, d) =>
                            void wb.patchActiveProject(
                              { survivalFilter: { enabled: d.checked } },
                              d.checked ? "已开启按生存阶段限制 AI 选材" : "已放开生存阶段选材限制",
                            )
                          }
                        />
                      </div>
                      <Dropdown
                        size="small"
                        aria-label="生存进度档位"
                        disabled={isAiBusy || !record.survivalFilter.enabled}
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
                      <Caption1 style={{ color: "var(--colorNeutralForeground3)", lineHeight: 1.45 }}>
                        {record.survivalFilter.enabled
                          ? SURVIVAL_PRESET_SUMMARY[record.survivalFilter.preset]
                          : "已关闭阶段限制：AI 可自由选用原版建材，仅严格遵守下方「禁用方块清单」。"}
                      </Caption1>
                    </>
                  )}

                  <div className="rb-row">
                    <Input
                      size="small"
                      disabled={isAiBusy}
                      style={{ flex: 1 }}
                      aria-label="输入方块 ID 加入禁用清单"
                      value={banInput}
                      onChange={(_, d) => setBanInput(d.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !isAiBusy) void addBanManually();
                      }}
                      placeholder="输入方块 ID 禁用（如 diamond_block）"
                    />
                    <Tooltip content="添加到禁用清单" relationship="label">
                      <Button size="small" appearance="outline" disabled={isAiBusy} icon={<AddRegular />} aria-label="添加禁用方块" onClick={() => void addBanManually()} />
                    </Tooltip>
                    <Tooltip content="切到吸管禁材模式（快捷键 3）：在 3D 画面上点方块直接禁用" relationship="description">
                      <Button
                        size="small"
                        appearance={wb.toolMode === "eyedropper" ? "primary" : "outline"}
                        icon={<EyedropperRegular />}
                        aria-label="吸管禁材模式"
                        onClick={() => wb.setToolMode((m) => (m === "eyedropper" ? "browse" : "eyedropper"))}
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
                          disabled={isAiBusy}
                          icon={<ProhibitedRegular />}
                          onClick={() => void wb.toggleBlockBan(bid)}
                          title={`点击将 ${formatMcBlockName(bid)} (${bid}) 移出禁用清单`}
                        >
                          {formatMcBlockName(bid)} ×
                        </Button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Expander 3: Global Custom Resource Packs (Dual Buttons Folder/.zip + Drag-drop + Enable/Disable Toggle, NO path input!) */}
            <div className="rb-section-card">
              <button
                type="button"
                className="rb-expander-header"
                onClick={() => setExpPacksOpen((v) => !v)}
              >
                <div className="rb-row">
                  {expPacksOpen ? <ChevronDownRegular fontSize={14} /> : <ChevronRightRegular fontSize={14} />}
                  <strong style={{ fontSize: 13 }}>{t("rules.packs")}</strong>
                </div>
                <span className="rb-timing-tag now">全局即时生效</span>
              </button>
              <div className={`rb-expander-body ${expPacksOpen ? "open" : ""}`} aria-hidden={!expPacksOpen}>
                <div style={{ paddingTop: 4 }}>
                  <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                    默认应用到全部工程（即时刷新 3D 质感并同步给 AI 配色），可按需开关无需重导
                  </Caption1>
                  <div className="rb-row">
                    <Button
                      size="small"
                      appearance="outline"
                      disabled={isAiBusy}
                      icon={<FolderOpenRegular />}
                      style={{ flex: 1 }}
                      onClick={() => void wb.importResourcePackFolder()}
                    >
                      导入文件夹
                    </Button>
                    <Button
                      size="small"
                      appearance="outline"
                      disabled={isAiBusy}
                      icon={<ArrowUploadRegular />}
                      style={{ flex: 1 }}
                      onClick={async () => {
                        const picked = await browserPlatform.pickResourcePackZip();
                        if (picked) await wb.uploadResourcePackZip(picked.fileName, picked.bytes);
                      }}
                    >
                      导入 .zip
                    </Button>
                  </div>

                  <div
                    className={`rb-pack-dropzone ${packDragOver ? "dragging" : ""}`}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setPackDragOver(true);
                    }}
                    onDragLeave={() => setPackDragOver(false)}
                    onDrop={(e) => void handlePackDrop(e)}
                  >
                    <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                      {packDragOver ? "松开鼠标导入资源包 (.zip)" : "也可直接将资源包 .zip 拖到这里"}
                    </Caption1>
                  </div>

                  {wb.globalPacks.length === 0 && record.customPackPaths.length === 0 ? (
                    <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                      当前使用 MC {record.versionId} 原版材质
                    </Caption1>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      {wb.globalPacks.map((pack) => (
                        <div key={pack.id} className="rb-row-between" style={{ gap: 6 }}>
                          <div className="rb-row" style={{ minWidth: 0, flex: 1 }}>
                            <Switch
                              aria-label={`启用或停用资源包 ${pack.name}`}
                              disabled={isAiBusy}
                              checked={pack.enabled}
                              onChange={(_, d) => void wb.toggleGlobalPack(pack.id, d.checked)}
                            />
                            <span
                              style={{
                                fontSize: 12.5,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                                opacity: pack.enabled ? 1 : 0.55,
                              }}
                              title={pack.sourcePath}
                            >
                              {pack.name}
                            </span>
                          </div>
                          <div className="rb-row" style={{ gap: 2, flexShrink: 0 }}>
                            <Badge size="small" appearance="tint" color="informative">
                              {pack.kind === "dir" ? "文件夹" : ".zip"}
                            </Badge>
                            <Tooltip content="移除此资源包" relationship="label">
                              <Button
                                size="small"
                                appearance="subtle"
                                disabled={isAiBusy}
                                icon={<DeleteRegular />}
                                aria-label={`移除资源包 ${pack.name}`}
                                onClick={() => void wb.removeGlobalPack(pack.id)}
                              />
                            </Tooltip>
                          </div>
                        </div>
                      ))}

                      {/* Legacy per-project packs backward compatibility */}
                      {record.customPackPaths.map((p) => (
                        <div key={p} className="rb-row-between" style={{ gap: 6 }}>
                          <span
                            className="rb-mono"
                            style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                            title={`仅本工程旧配置：${p}`}
                          >
                            {p.split(/[\\/]/).pop()}
                          </span>
                          <div className="rb-row" style={{ gap: 2, flexShrink: 0 }}>
                            <Badge size="small" appearance="outline">仅本工程</Badge>
                            <Button
                              size="small"
                              appearance="subtle"
                              icon={<DeleteRegular />}
                              aria-label="移除旧资源包"
                              onClick={() => void removeLegacyProjectPack(p)}
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* TAB 3: 导出 */}
        {wb.inspectorTab === "export" && (
          <div key="export" className="rb-tab-pane">
            <div className="rb-section-card">
              <div className="rb-row-between">
                <strong style={{ fontSize: 13 }}>{t("export.title")}</strong>
                <span className="rb-timing-tag export">仅导出生效</span>
              </div>
              <div className="rb-row-between" style={{ gap: 6, flexWrap: "wrap" }}>
                <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
                  生效版本：
                  {detail.project.activeIteration !== null
                    ? `#${detail.project.activeIteration}`
                    : "原版基准（尚未应用翻新版本）"}
                </Caption1>
                <Tooltip content={versionCapabilityTooltip} relationship="description">
                  <Badge
                    size="small"
                    appearance="tint"
                    color={canWorldWriteBack ? "success" : "informative"}
                  >
                    {versionCapabilityLabel}
                  </Badge>
                </Tooltip>
              </div>
              <Field label="导出格式" size="small">
                <Dropdown
                  size="small"
                  aria-label="导出蓝图格式"
                  disabled={highRiskWriteBackDisabled}
                  value={EXPORT_FORMAT_LABELS[exportFormat]}
                  selectedOptions={[exportFormat]}
                  onOptionSelect={(_, d) => {
                    const next = d.optionValue as BlueprintFormat;
                    setExportFormat(next);
                    wb.clearPendingLossyExport();
                  }}
                >
                  {(["litematic", "schem", "nbt"] as const).map((fmt) => (
                    <Option key={fmt} value={fmt}>
                      {EXPORT_FORMAT_LABELS[fmt]}
                    </Option>
                  ))}
                </Dropdown>
              </Field>
              <Checkbox
                checked={recycleFirst}
                onChange={(_, d) => setRecycleFirst(Boolean(d.checked))}
                label={
                  isCreative
                    ? "扣减拆下的原方块（创造模式下通常无需勾选）"
                    : t("export.recycleFirst")
                }
              />
              <Input
                size="small"
                aria-label="可选自定义导出路径"
                value={exportPathInput}
                onChange={(_, d) => setExportPathInput(d.value)}
                placeholder="可选自定义输出路径（留空导出到工程 exports 目录）"
              />
              <Caption1
                role="status"
                style={{
                  color:
                    excludedSummaryParts.length > 0
                      ? "var(--colorPaletteMarigoldForeground2)"
                      : "var(--colorNeutralForeground2)",
                  fontWeight: excludedSummaryParts.length > 0 ? 600 : 400,
                }}
              >
                {detail.project.activeIteration !== null
                  ? excludedSummaryParts.length > 0
                    ? `当前将导出 ${enabledGroupsCount}/${activeGroups.length} 组（${excludedSummaryParts.join("、")}不包含在内）`
                    : `当前将导出 ${enabledGroupsCount}/${activeGroups.length} 组（全部改造分组均包含在内）`
                  : "当前将导出原版基准（尚未应用翻新分组）"}
              </Caption1>
              {needsDeliveryReapproval && (
                <div
                  role="status"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    padding: "6px 8px",
                    borderRadius: "var(--borderRadiusMedium)",
                    background: "var(--rb-lock-yellow-bg)",
                    color: "var(--rb-lock-yellow-fg)",
                    border: "1px solid var(--colorPaletteMarigoldBorderActive)",
                    fontSize: 12,
                  }}
                >
                  <span>当前成品或启用分组已变更，导出前请重新点击批准</span>
                  <Button
                    size="small"
                    appearance="primary"
                    disabled={highRiskWriteBackDisabled}
                    style={{ flexShrink: 0 }}
                    onClick={() => void wb.approveDelivery()}
                  >
                    批准成品
                  </Button>
                </div>
              )}
              <Button
                appearance="primary"
                disabled={highRiskWriteBackDisabled}
                icon={<ArrowDownloadRegular />}
                onClick={() =>
                  void wb.exportDelivery(recycleFirst, exportPathInput.trim() || undefined, {
                    format: exportFormat,
                  })
                }
              >
                {EXPORT_BUTTON_LABELS[exportFormat]}
              </Button>
              {wb.pendingLossyExport && (
                <div
                  role="alert"
                  style={{
                    padding: "8px 10px",
                    borderRadius: "var(--borderRadiusMedium)",
                    background: "var(--rb-lock-yellow-bg)",
                    color: "var(--rb-lock-yellow-fg)",
                    border: "1px solid var(--colorPaletteMarigoldBorderActive)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                    fontSize: 12,
                  }}
                >
                  <div className="rb-row" style={{ gap: 5 }}>
                    <WarningRegular fontSize={15} style={{ flexShrink: 0 }} />
                    <strong>
                      {EXPORT_FORMAT_SHORT[wb.pendingLossyExport.format]} 格式无法完整保存以下字段
                    </strong>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                    {describeLossyBlockedItems(wb.pendingLossyExport).map((item, idx) => (
                      <Caption1 key={idx} style={{ color: "inherit", opacity: 0.94 }}>
                        • {item}
                      </Caption1>
                    ))}
                  </div>
                  <Caption1 style={{ color: "inherit", opacity: 0.88 }}>
                    如需完整保留待执行红石/流体刻与未采集空隙，建议改用 .litematic 无损导出；确认继续将按目标格式规范省略或展平上述字段。
                  </Caption1>
                  <div className="rb-row" style={{ gap: 6, flexWrap: "wrap" }}>
                    <Button
                      size="small"
                      appearance="primary"
                      disabled={highRiskWriteBackDisabled}
                      onClick={() => {
                        const pending = wb.pendingLossyExport!;
                        const rawPath = exportPathInput.trim() || pending.outputPath;
                        const nextPath = replacePathExtToLitematic(rawPath);
                        setExportFormat("litematic");
                        if (nextPath && nextPath !== exportPathInput) {
                          setExportPathInput(nextPath);
                        }
                        void wb.exportDelivery(recycleFirst, nextPath, {
                          format: "litematic",
                        });
                      }}
                    >
                      改用 .litematic 无损导出
                    </Button>
                    <Button
                      size="small"
                      appearance="secondary"
                      disabled={highRiskWriteBackDisabled}
                      onClick={() => {
                        const pending = wb.pendingLossyExport!;
                        void wb.exportDelivery(recycleFirst, exportPathInput.trim() || undefined, {
                          format: pending.format,
                          allowFormatLossyFields: true,
                        });
                      }}
                    >
                      我已知晓，仍按所选格式导出
                    </Button>
                  </div>
                </div>
              )}
              {wb.lastExport && (
                <div
                  style={{
                    padding: "8px 10px",
                    borderRadius: "var(--borderRadiusMedium)",
                    background: "var(--rb-lock-green-bg)",
                    color: "var(--rb-lock-green-fg)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                  }}
                >
                  <div className="rb-row-between">
                    <strong style={{ fontSize: 12.5 }}>
                      导出完成
                      {wb.lastExport.format ? ` · ${EXPORT_FORMAT_SHORT[wb.lastExport.format]}` : ""}（
                      {(wb.lastExport.byteLength / 1024).toFixed(1)} KB）
                    </strong>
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
                  <Caption1 className="rb-mono" style={{ overflowWrap: "anywhere", color: "inherit" }}>
                    {wb.lastExport.outputPath}
                  </Caption1>
                  {wb.lastExport.sourceRegionCount > 1 && (
                    <Caption1 style={{ color: "inherit", opacity: 0.9 }}>
                      单区子集提示：仅导出区域「{wb.lastExport.regionName}」（原蓝图共 {wb.lastExport.sourceRegionCount} 个区域，原文件未改动）。
                    </Caption1>
                  )}
                  {wb.lastExport.formatLossWarnings && wb.lastExport.formatLossWarnings.length > 0 && (
                    <div
                      role="status"
                      style={{
                        marginTop: 4,
                        padding: "6px 8px",
                        borderRadius: "var(--borderRadiusMedium)",
                        background: "var(--rb-lock-yellow-bg)",
                        color: "var(--rb-lock-yellow-fg)",
                        border: "1px solid var(--colorPaletteMarigoldBorderActive)",
                        display: "flex",
                        flexDirection: "column",
                        gap: 3,
                      }}
                    >
                      <strong style={{ fontSize: 11.5 }}>
                        格式取舍提示（{wb.lastExport.formatLossWarnings.length} 项）
                      </strong>
                      {wb.lastExport.formatLossWarnings.map((w, idx) => (
                        <Caption1 key={`${w.code}-${idx}`} style={{ color: "inherit", opacity: 0.94 }}>
                          • {formatExportLossWarningLine(w)}
                        </Caption1>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            {matchedWorldStatus?.worldSource && canWorldWriteBack && (
              <div className="rb-section-card">
                <div className="rb-row-between">
                  <strong style={{ fontSize: 13 }}>直接写回原存档（单区域 .mca）</strong>
                  <Badge size="small" appearance="tint" color="brand">
                    D1 离线直写
                  </Badge>
                </div>
                <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
                  写回前请先在 Minecraft 内点「保存并退回标题画面」（不用关闭游戏，也不用关 Renoblock）。写回约 1 秒并自动保留该区域局部备份；请确保你已自备完整存档总备份。
                </Caption1>
                <div
                  style={{
                    padding: "6px 8px",
                    borderRadius: "var(--borderRadiusMedium)",
                    background: "var(--colorNeutralBackground2)",
                    border: "1px solid var(--colorNeutralStroke2)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 2,
                  }}
                >
                  <Caption1 className="rb-mono" style={{ overflowWrap: "anywhere", fontSize: 11.5 }}>
                    存档路径：{matchedWorldStatus.worldSource.worldDir}
                  </Caption1>
                  <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
                    维度：{formatDimensionLabel(matchedWorldStatus.worldSource.dimensionId)} · 修订：第 {record.revision} 版
                  </Caption1>
                  <Caption1 className="rb-mono" style={{ color: "var(--colorNeutralForeground3)", fontSize: 11.5 }}>
                    窗口范围：{formatBoundsRange(matchedWorldStatus.worldSource.bounds)}
                  </Caption1>
                  {wb.worldFreshness?.status === "fresh" && (
                    <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                      轻检查：未发现时间戳变化（实际写回前仍会逐格完整核对）
                    </Caption1>
                  )}
                </div>
                {(matchedWorldStatus.hasPendingRecovery || matchedWorldStatus.pendingTransactions.length > 0) && (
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
                      gap: 8,
                      fontSize: 12,
                    }}
                  >
                    <strong>检测到未完成的存档直写事务，请核对目标存档与事务号后逐笔恢复：</strong>
                    {matchedWorldStatus.pendingTransactions.length > 0 ? (
                      matchedWorldStatus.pendingTransactions.map((tx) => (
                        <div
                          key={tx.txId}
                          style={{
                            padding: "7px 8px",
                            borderRadius: "var(--borderRadiusMedium)",
                            background: "color-mix(in srgb, var(--colorNeutralBackground1) 75%, transparent)",
                            border: "1px solid color-mix(in srgb, var(--rb-lock-red-fg) 26%, transparent)",
                            display: "flex",
                            flexDirection: "column",
                            gap: 4,
                          }}
                        >
                          <div className="rb-row-between" style={{ gap: 6 }}>
                            <span className="rb-mono" style={{ fontWeight: 600, fontSize: 11.5 }}>
                              事务号：{tx.txId}
                            </span>
                            <Badge size="small" appearance="filled" color="danger">
                              {tx.phase}
                            </Badge>
                          </div>
                          <Caption1 style={{ color: "inherit" }}>
                            当前阶段：{formatTxPhase(tx.phase)} · 区域：{tx.targetRegionFile}
                          </Caption1>
                          <Caption1 style={{ color: "inherit" }}>
                            维度：{formatDimensionLabel(tx.dimensionId)}
                          </Caption1>
                          <Caption1 className="rb-mono" style={{ color: "inherit", overflowWrap: "anywhere", fontSize: 11 }}>
                            存档目录：{tx.worldDir}
                          </Caption1>
                          {(tx.recoveryNote || tx.lastError) && (
                            <Caption1 style={{ color: "inherit", opacity: 0.9, overflowWrap: "anywhere" }}>
                              说明：{tx.recoveryNote ?? tx.lastError}
                            </Caption1>
                          )}
                          <div>
                            <Button
                              size="small"
                              appearance="primary"
                              disabled={highRiskWriteBackDisabled}
                              onClick={() => void wb.recoverWorldWriteBack(tx.txId)}
                            >
                              恢复此事务（{tx.txId}）
                            </Button>
                          </div>
                        </div>
                      ))
                    ) : (
                      <div className="rb-row-between" style={{ gap: 6 }}>
                        <Caption1 style={{ color: "inherit" }}>
                          状态标记存在待恢复事务但未返回具体事务号，请先重新核对。
                        </Caption1>
                        <Button
                          size="small"
                          appearance="secondary"
                          disabled={wb.writeBackBusy || wb.availabilityChecking}
                          onClick={() => void wb.recheckWorldAvailability()}
                        >
                          重新核对
                        </Button>
                      </div>
                    )}
                  </div>
                )}
                <div className="rb-row" style={{ gap: 6, flexWrap: "wrap" }}>
                  <Button
                    size="small"
                    appearance="secondary"
                    disabled={highRiskWriteBackDisabled}
                    onClick={() => {
                      setConfirmExternalBackup(false);
                      void wb.previewWorldWriteBack();
                    }}
                  >
                    预览写回检查
                  </Button>
                  <Button
                    size="small"
                    appearance="subtle"
                    disabled={highRiskWriteBackDisabled}
                    onClick={() => void wb.reconcileLiveWorldSite()}
                  >
                    检查游戏内手改
                  </Button>
                </div>

                {matchedWorldPreview && (
                  <div
                    style={{
                      padding: "8px 10px",
                      borderRadius: "var(--borderRadiusMedium)",
                      background: matchedWorldPreview.eligible
                        ? "var(--rb-lock-green-bg)"
                        : "var(--rb-lock-yellow-bg)",
                      color: matchedWorldPreview.eligible
                        ? "var(--rb-lock-green-fg)"
                        : "var(--rb-lock-yellow-fg)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                      fontSize: 12,
                    }}
                  >
                    <strong>
                      {matchedWorldPreview.eligible
                        ? `检查通过：将仅更新 ${matchedWorldPreview.targetRegionFile}（净改 ${matchedWorldPreview.netChangedVoxels} 格）`
                        : "当前不满足直接写回条件（可改用上方「导出原位投影」）"}
                    </strong>
                    <div
                      style={{
                        padding: "6px 8px",
                        borderRadius: "var(--borderRadiusMedium)",
                        background: "color-mix(in srgb, var(--colorNeutralBackground1) 70%, transparent)",
                        display: "flex",
                        flexDirection: "column",
                        gap: 2,
                      }}
                    >
                      {matchedWorldPreview.worldName && (
                        <Caption1 style={{ color: "inherit", fontWeight: 600 }}>
                          目标存档：{matchedWorldPreview.worldName}（第 {matchedWorldPreview.revision} 版）
                        </Caption1>
                      )}
                      <Caption1 className="rb-mono" style={{ color: "inherit", overflowWrap: "anywhere", fontSize: 11 }}>
                        存档路径：{matchedWorldPreview.worldDir}
                      </Caption1>
                      <Caption1 style={{ color: "inherit" }}>
                        维度：{formatDimensionLabel(matchedWorldPreview.dimensionId)} · 区域文件：
                        {matchedWorldPreview.targetRegionFile ?? "无（跨多区域或未命中）"}
                      </Caption1>
                      <Caption1 className="rb-mono" style={{ color: "inherit", fontSize: 11 }}>
                        窗口范围：{formatBoundsRange(matchedWorldPreview.bounds ?? matchedWorldStatus.worldSource.bounds)}
                      </Caption1>
                    </div>
                    {matchedWorldPreview.blockers.map((blk, i) => (
                      <div key={`${blk.code}-${i}`} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                        <Caption1 style={{ color: "inherit" }}>
                          • {blk.humanLabel}
                        </Caption1>
                        {blk.code.startsWith("APPROVAL_BINDING_INVALID") && (
                          <div>
                            <Button
                              size="small"
                              appearance="primary"
                              disabled={highRiskWriteBackDisabled}
                              onClick={async () => {
                                const approved = await wb.approveDelivery();
                                if (approved) {
                                  setConfirmExternalBackup(false);
                                  await wb.previewWorldWriteBack();
                                }
                              }}
                            >
                              批准当前版本
                            </Button>
                          </div>
                        )}
                      </div>
                    ))}
                    {matchedWorldPreview.crossChunkLightNotice && (
                      <Caption1 style={{ color: "inherit", opacity: 0.92 }}>
                        • {matchedWorldPreview.crossChunkLightNotice}
                      </Caption1>
                    )}
                    {matchedWorldPreview.staleModLodCaches.map((c, i) => (
                      <Caption1 key={`lod-${i}`} style={{ color: "inherit", opacity: 0.92 }}>
                        • {c.notice}
                      </Caption1>
                    ))}
                    {matchedWorldPreview.eligible && (
                      <>
                        <Checkbox
                          disabled={highRiskWriteBackDisabled}
                          checked={confirmExternalBackup}
                          onChange={(_, d) => setConfirmExternalBackup(Boolean(d.checked))}
                          label="我已自备完整存档总备份，且已在游戏内退回标题画面"
                        />
                        <Button
                          size="small"
                          appearance="primary"
                          disabled={highRiskWriteBackDisabled || !confirmExternalBackup}
                          onClick={() => void wb.commitWorldWriteBack()}
                        >
                          {wb.writeBackBusy ? "正在写回原存档…" : "确认写回原存档"}
                        </Button>
                      </>
                    )}
                  </div>
                )}

                {rollbackTarget && (
                  <div
                    style={{
                      padding: "8px 9px",
                      borderRadius: "var(--borderRadiusMedium)",
                      background: "var(--colorNeutralBackground2)",
                      border: "1px solid var(--colorNeutralStroke2)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 5,
                      fontSize: 12,
                    }}
                  >
                    <div className="rb-row-between" style={{ gap: 6 }}>
                      <strong style={{ fontSize: 12 }}>
                        最近已写回：{rollbackTarget.targetRegionFile}（净改 {rollbackTarget.netChangedVoxels} 格）
                      </strong>
                      <Button
                        size="small"
                        appearance="subtle"
                        disabled={highRiskWriteBackDisabled}
                        onClick={() => void wb.rollbackWorldWriteBack(rollbackTarget.txId)}
                      >
                        回滚此次写回
                      </Button>
                    </div>
                    <Caption1 className="rb-mono" style={{ color: "var(--colorNeutralForeground2)", fontSize: 11 }}>
                      事务号：{rollbackTarget.txId} · 维度：{formatDimensionLabel(rollbackTarget.dimensionId)}
                    </Caption1>
                    <Caption1 className="rb-mono" style={{ color: "var(--colorNeutralForeground3)", overflowWrap: "anywhere", fontSize: 11 }}>
                      存档路径：{rollbackTarget.worldDir}
                    </Caption1>
                    <Caption1 className="rb-mono" style={{ color: "var(--colorNeutralForeground3)", fontSize: 11 }}>
                      窗口范围：{formatBoundsRange(matchedWorldStatus.worldSource.bounds)}
                    </Caption1>
                  </div>
                )}
              </div>
            )}

            {!canWorldWriteBack && (
              <div
                role="status"
                style={{
                  padding: "8px 10px",
                  borderRadius: "var(--borderRadiusMedium)",
                  background: "var(--colorNeutralBackground2)",
                  border: "1px solid var(--colorNeutralStroke2)",
                  color: "var(--colorNeutralForeground3)",
                  fontSize: 12,
                }}
              >
                MC {record.versionId} 当前仅开放蓝图读写，暂不开放原存档直写
              </div>
            )}

            {bom && (
              <div className="rb-section-card">
                <div className="rb-row-between">
                  <strong style={{ fontSize: 13 }}>
                    {isCreative ? "方块用量统计（参考）" : "生存施工净材料单"}
                  </strong>
                  {recycleFirst && bom.recycleSavingsCount > 0 && (
                    <span className="rb-lock-pill green">回收省 {bom.recycleSavingsCount} 格</span>
                  )}
                </div>
                {recycleFirst && bom.conditionalSavingsNote && (
                  <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>{bom.conditionalSavingsNote}</Caption1>
                )}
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
                <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: showAllBom ? 360 : 210, overflowY: "auto" }}>
                  {(showAllBom ? bom.netPlace : bom.netPlace.slice(0, 30)).map((e) => (
                    <div key={e.blockId} className="rb-row-between">
                      <span style={{ fontSize: 12.5 }} title={e.blockId}>
                        {formatMcBlockName(e.blockId)}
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
                          <span style={{ fontSize: 12 }} title={`${e.fromBlockId} -> ${e.toBlockId}`}>
                            {formatMcBlockName(e.fromBlockId)} → {formatMcBlockName(e.toBlockId)}（{formatToolAction(e.tool)}）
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
          </div>
        )}
      </div>

      {/* Sticky Footer on Rules tab */}
      {wb.inspectorTab === "rules" && (
        <div className="rb-inspector-footer">
          {wb.pendingSyncChangesCount > 0 && (
            <Tooltip
              content={
                wb.pendingSyncSummaries.length > 0
                  ? `待 AI 读取的最新改动：\n${wb.pendingSyncSummaries.join("\n")}\n\n下次通知 AI 时会自动拉取，也可点下方按钮立即发单。`
                  : "下次通知 AI 时会自动同步这些最新改动"
              }
              relationship="description"
            >
              <div className="rb-sync-pending-bar" role="status">
                <span>有 {wb.pendingSyncChangesCount} 项新修改待 AI 同步</span>
                <span style={{ fontWeight: 500, opacity: 0.85 }}>通知 AI 即自动读取</span>
              </div>
            </Tooltip>
          )}
          <Tooltip content="将当前工程的全部 3D 区域规则、说明与禁用清单写入本地文件，并自动复制给 AI" relationship="description">
            <Button
              size="medium"
              appearance="primary"
              icon={<DocumentTextRegular />}
              onClick={() => void wb.exportAnnotationsMd(false)}
            >
              {t("rules.exportMd")}
            </Button>
          </Tooltip>
          <div className="rb-row">
            <Tooltip content="不写文件，仅复制一段简短提示让 AI 主动拉取最新约束" relationship="description">
              <Button
                size="small"
                appearance="outline"
                icon={<ClipboardTextLtrRegular />}
                style={{ flex: 1 }}
                onClick={() => void wb.copyChangePrompt()}
              >
                {t("rules.copyPrompt")}
              </Button>
            </Tooltip>
            <Tooltip content="汇总工作台里所有工程的规则说明到一份总文件" relationship="description">
              <Button
                size="small"
                appearance="outline"
                onClick={() => void wb.exportAnnotationsMd(true)}
              >
                全部工程
              </Button>
            </Tooltip>
          </div>
        </div>
      )}
    </aside>
  );
}
