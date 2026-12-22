import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  Badge,
  Button,
  Caption1,
  Divider,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Slider,
  Spinner,
  Tooltip,
} from "@fluentui/react-components";
import {
  ArrowCounterclockwiseRegular,
  BoxMultipleRegular,
  ChevronDownRegular,
  ChevronUpRegular,
  CursorRegular,
  CutRegular,
  DismissRegular,
  DropRegular,
  EyedropperRegular,
  FlashlightRegular,
  LayerRegular,
  LockClosedRegular,
  OptionsRegular,
  PersonBoardRegular,
  ProhibitedRegular,
  SelectObjectRegular,
  SplitVerticalRegular,
  WeatherMoonRegular,
  WeatherSunnyRegular,
} from "@fluentui/react-icons";
import type { Bounds3, Vec3 } from "@renoblock/contracts";
import type { PickHit } from "@renoblock/render/browser";
import { renoblockApi } from "../client/api.js";
import { VoxelViewportEngine, type BoxFace, type ViewportRenderSettings } from "../engine/voxelEngine.js";
import { t } from "../i18n/index.js";
import { formatLockLevel, formatLockReason, formatShortBlockId, formatStoryLabel } from "../i18n/mcLabels.js";
import type { WorkbenchController } from "../state/useWorkbench.js";
import { AxisGizmo } from "./AxisGizmo.js";
import { HudPop } from "./motion.js";

export interface ViewportImperativeApi {
  flyToPoint(pos: Vec3): void;
  flyToBounds(bounds: Bounds3): void;
  resetCamera(): void;
}

interface ViewportCanvasProps {
  wb: WorkbenchController;
  effectiveColorMode: "light" | "dark";
  reducedMotion: boolean;
  viewportApiRef: React.MutableRefObject<ViewportImperativeApi | null>;
}

const CAMERA_PRESET_LABELS: Readonly<Record<"isoSE" | "isoSW" | "isoNE" | "isoNW" | "top", string>> = {
  isoSE: "东南",
  isoSW: "西南",
  isoNE: "东北",
  isoNW: "西北",
  top: "俯视",
};

export function ViewportCanvas({
  wb,
  effectiveColorMode,
  reducedMotion,
  viewportApiRef,
}: ViewportCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<VoxelViewportEngine | null>(null);
  const [sceneLoading, setSceneLoading] = useState(false);
  const [sceneStats, setSceneStats] = useState<{ changed: number; removed: number } | null>(null);
  const [cutawayOpen, setCutawayOpen] = useState(false);
  const [draggingCurtain, setDraggingCurtain] = useState(false);
  const [camAngles, setCamAngles] = useState<{ yaw: number; pitch: number }>({ yaw: Math.PI * 0.25, pitch: 0.48 });

  const wbRef = useRef(wb);
  wbRef.current = wb;

  const hasCurrent = Boolean(wb.detail?.detail.hasActiveIteration) || (wb.previewIter !== null && wb.previewIter > 0);
  const projectId = wb.activeProjectId;

  const buildSettings = (): ViewportRenderSettings => ({
    colorMode: effectiveColorMode,
    reducedMotion,
    toolMode: wb.toolMode,
    showBaseOnly: wb.showBaseOnly || !hasCurrent,
    curtainEnabled: wb.curtainEnabled && hasCurrent,
    curtainRatio: wb.curtainRatio,
    diffEnabled: wb.diffEnabled && hasCurrent,
    nightMixTarget: wb.nightMixTarget,
    showLocks: wb.showLocks,
    showDarkSpots: wb.showDarkSpots,
    showEntities: wb.showEntities,
    clipMin: wb.clipMin,
    clipMax: wb.clipMax,
    zoneRules: wb.detail?.project.record.zoneRules ?? [],
    hoveredRuleId: wb.hoveredRuleId,
    selectedRuleId: wb.selectedRuleId,
    boxCornerA: wb.boxCornerA,
    boxDraft: wb.boxDraft,
    lockedBoxFace: wb.lockedBoxFace,
    pickedBlock: wb.pickedInfo?.pos ?? null,
  });

  // Mount & dispose native WebGL2 engine once per canvas lifecycle
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const engine = new VoxelViewportEngine(canvas, buildSettings(), {
      onBoxFaceHover: (face) => {
        wbRef.current.setHoveredBoxFace(face);
      },
      onBoxFaceClick: (face) => {
        const cur = wbRef.current;
        cur.setLockedBoxFace((prev) => (prev === face ? null : face));
      },
      onBoxFaceNudge: (face, outwardDelta) => {
        wbRef.current.nudgeBoxDraftFace(face, outwardDelta);
      },
      onCameraAnglesChange: (yaw, pitch) => {
        setCamAngles({ yaw, pitch });
      },
      onVoxelClick: (hit: PickHit, side: "base" | "current") => {
        const cur = wbRef.current;
        if (!cur.activeProjectId) return;
        const pos = hit.baseCoord;
        if (cur.toolMode === "box") {
          if (cur.boxDraft) return; // Never wipe active draft on accidental click!
          if (!cur.boxCornerA) {
            cur.setBoxCornerA(pos);
            cur.pushToast("info", "已设框选起点", `(${pos.x}, ${pos.y}, ${pos.z}) — 请再点击对角方块生成 3D 区域框`);
          } else {
            const a = cur.boxCornerA;
            const draft: Bounds3 = {
              min: { x: Math.min(a.x, pos.x), y: Math.min(a.y, pos.y), z: Math.min(a.z, pos.z) },
              max: { x: Math.max(a.x, pos.x), y: Math.max(a.y, pos.y), z: Math.max(a.z, pos.z) },
            };
            cur.setBoxDraft(draft);
            cur.setEditingRuleId(null);
            cur.setLockedBoxFace(null);
            cur.setBoxCornerA(null);
            cur.setInspectorOpen(true);
            cur.setInspectorTab("rules");
          }
          return;
        }

        // Browse or Eyedropper -> fetch exact voxel metadata + lock info
        void renoblockApi
          .pickVoxelInfo(cur.activeProjectId, {
            x: pos.x,
            y: pos.y,
            z: pos.z,
            target: side,
            iter: side === "current" && cur.previewIter !== null ? cur.previewIter : undefined,
          })
          .then(async (info) => {
            const normalized = { ...info, pos: info.pos ?? pos };
            cur.setPickedInfo(normalized);
            if (cur.toolMode === "eyedropper" && normalized.blockId && normalized.blockId !== "minecraft:air") {
              await cur.toggleBlockBan(normalized.blockId);
            }
          })
          .catch(() => {
            // Ignore transient abort during project switch
          });
      },
    });
    engineRef.current = engine;
    viewportApiRef.current = {
      flyToPoint: (pos) => {
        wbRef.current.ensureBoundsVisible({ min: pos, max: pos });
        engine.flyToPoint(pos);
      },
      flyToBounds: (b) => {
        wbRef.current.ensureBoundsVisible(b);
        engine.flyToBounds(b);
      },
      resetCamera: () => engine.resetCameraView(),
    };
    return () => {
      viewportApiRef.current = null;
      engineRef.current = null;
      engine.dispose();
    };
  }, []);

  // Push reactive render settings to engine at 0ms cost
  useEffect(() => {
    engineRef.current?.updateSettings(buildSettings());
  }, [
    effectiveColorMode,
    reducedMotion,
    wb.toolMode,
    wb.showBaseOnly,
    hasCurrent,
    wb.curtainEnabled,
    wb.curtainRatio,
    wb.diffEnabled,
    wb.nightMixTarget,
    wb.showLocks,
    wb.showDarkSpots,
    wb.showEntities,
    wb.clipMin,
    wb.clipMax,
    wb.detail?.project.record.zoneRules,
    wb.hoveredRuleId,
    wb.selectedRuleId,
    wb.boxCornerA,
    wb.boxDraft,
    wb.lockedBoxFace,
    wb.pickedInfo,
  ]);

  // Fetch binary RBS3 scene(s) + content-addressed atlas
  const prevLoadedProjectRef = useRef<string | null>(null);
  useEffect(() => {
    if (!projectId || !engineRef.current) return;
    const ac = new AbortController();
    const isNewProject = prevLoadedProjectRef.current !== projectId;
    prevLoadedProjectRef.current = projectId;
    setSceneLoading(true);

    (async () => {
      try {
        const eng = engineRef.current;
        if (!eng) return;
        const basePack = await renoblockApi.fetchBinaryScene(
          projectId,
          { target: "base", mode: wb.renderMode, hideFluids: wb.hideFluids },
          ac.signal,
        );
        if (ac.signal.aborted) return;
        eng.setSceneSlot("base", basePack.scene, basePack.atlasBitmap, isNewProject);

        if (hasCurrent) {
          const curPack = await renoblockApi.fetchBinaryScene(
            projectId,
            {
              target: "current",
              iter: wb.previewIter !== null ? wb.previewIter : undefined,
              mode: wb.renderMode,
              hideFluids: wb.hideFluids,
            },
            ac.signal,
          );
          if (ac.signal.aborted) return;
          eng.setSceneSlot("current", curPack.scene, curPack.atlasBitmap, false);
          setSceneStats({
            changed: curPack.scene.header.diffChangedBlocks,
            removed: curPack.scene.header.diffRemovedBlocks,
          });
        } else {
          eng.clearCurrentSlot();
          setSceneStats(null);
        }
      } catch (err) {
        if (!ac.signal.aborted) {
          wb.pushToast("error", "3D 场景加载失败", err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!ac.signal.aborted) setSceneLoading(false);
      }
    })();

    return () => ac.abort();
  }, [projectId, wb.renderMode, wb.hideFluids, wb.previewIter, wb.sceneRevisionTick, hasCurrent]);

  // Curtain drag handler
  const onCurtainPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    setDraggingCurtain(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onCurtainPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingCurtain || !wrapRef.current) return;
    const rect = wrapRef.current.getBoundingClientRect();
    const ratio = Math.max(0.05, Math.min(0.95, (e.clientX - rect.left) / Math.max(1, rect.width)));
    wb.setCurtainRatio(ratio);
  };
  const onCurtainPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    setDraggingCurtain(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const stories = wb.detail?.detail.stories ?? [];
  const lim = wb.clipBoundsLimit;
  const isClipped =
    wb.clipMin.x > lim.min.x ||
    wb.clipMin.y > lim.min.y ||
    wb.clipMin.z > lim.min.z ||
    wb.clipMax.x < lim.max.x ||
    wb.clipMax.y < lim.max.y ||
    wb.clipMax.z < lim.max.z;

  const afterLabel = wb.previewIter !== null && wb.previewIter > 0 ? `迭代 #${wb.previewIter}` : t("hud.after");
  const isShowingAfter = hasCurrent && !wb.curtainEnabled && !wb.showBaseOnly;
  const isShowingBefore = hasCurrent && !wb.curtainEnabled && wb.showBaseOnly;

  const overlayButtons = (
    <>
      <Tooltip content="水下建筑专用：隐藏水与岩浆，清晰查看水下玻璃与结构" relationship="description">
        <Button
          size="small"
          appearance={wb.hideFluids ? "primary" : "subtle"}
          icon={<DropRegular />}
          onClick={() => wb.setHideFluids((v) => !v)}
        >
          {t("hud.hideFluids")}
        </Button>
      </Tooltip>
      <Tooltip content="在日间自然光与夜景暖光之间平滑切换，排查灯光氛围" relationship="description">
        <Button
          size="small"
          appearance={wb.nightMixTarget > 0.5 ? "primary" : "subtle"}
          icon={wb.nightMixTarget > 0.5 ? <WeatherMoonRegular /> : <WeatherSunnyRegular />}
          onClick={() => wb.setNightMixTarget((v) => (v > 0.5 ? 0 : 1))}
        >
          {wb.nightMixTarget > 0.5 ? t("hud.night") : t("hud.day")}
        </Button>
      </Tooltip>
      <Tooltip content="透视显示红/橙/黄保护锁，一眼看清哪些墙能换皮、哪些红石不能碰" relationship="description">
        <Button
          size="small"
          appearance={wb.showLocks ? "primary" : "subtle"}
          icon={<LockClosedRegular />}
          onClick={() => wb.setShowLocks((v) => !v)}
        >
          {t("hud.locks")}
        </Button>
      </Tooltip>
      <Tooltip content="标出光照不足的刷怪暗点（红=室内常暗，黄=露天夜间）" relationship="description">
        <Button
          size="small"
          appearance={wb.showDarkSpots ? "primary" : "subtle"}
          icon={<FlashlightRegular />}
          onClick={() => wb.setShowDarkSpots((v) => !v)}
        >
          {t("hud.darkSpots")}
        </Button>
      </Tooltip>
      <Tooltip content="显示或隐藏实体保护框（挂画、展示框、潜影盒开启空间与生物区）" relationship="description">
        <Button
          size="small"
          appearance={wb.showEntities ? "secondary" : "subtle"}
          icon={<PersonBoardRegular />}
          aria-label="显示或隐藏实体保护框"
          onClick={() => wb.setShowEntities((v) => !v)}
        />
      </Tooltip>
    </>
  );

  const renderModeButtons = (
    <>
      <Tooltip content="正常贴图材质视图（包含已挂载的自定义资源包）" relationship="description">
        <Button
          size="small"
          appearance={wb.renderMode === "textured" ? "primary" : "subtle"}
          onClick={() => wb.setRenderMode("textured")}
        >
          {t("hud.textured")}
        </Button>
      </Tooltip>
      <Tooltip content="隐藏泥土、草地、树木与植被，专注查看人工建筑主体" relationship="description">
        <Button
          size="small"
          appearance={wb.renderMode === "manmade" ? "primary" : "subtle"}
          onClick={() => wb.setRenderMode("manmade")}
        >
          {t("hud.manmade")}
        </Button>
      </Tooltip>
      <Tooltip content="去贴图纯色语义视图，方便一眼审视屋顶轮廓与体块比例" relationship="description">
        <Button
          size="small"
          appearance={wb.renderMode === "clay" ? "primary" : "subtle"}
          onClick={() => wb.setRenderMode("clay")}
        >
          {t("hud.clay")}
        </Button>
      </Tooltip>
    </>
  );

  const pickedLockInfo = wb.pickedInfo ? formatLockLevel(wb.pickedInfo.lock.level) : null;

  return (
    <div ref={wrapRef} className="rb-viewport-wrap">
      <canvas
        ref={canvasRef}
        className="rb-canvas"
        style={{
          cursor:
            wb.boxDraft && (wb.hoveredBoxFace || wb.lockedBoxFace)
              ? "ns-resize"
              : wb.toolMode === "box"
                ? "crosshair"
                : wb.toolMode === "eyedropper"
                  ? "cell"
                  : "grab",
        }}
      />

      {/* Split Curtain interactive divider */}
      {wb.curtainEnabled && hasCurrent && (
        <>
          <div
            className="rb-curtain-badge rb-hud"
            style={{ left: `max(14px, calc(${(wb.curtainRatio * 100).toFixed(1)}% - 72px))` }}
          >
            {t("hud.before")}
          </div>
          <div
            className="rb-curtain-badge rb-hud"
            style={{ left: `min(calc(100% - 88px), calc(${(wb.curtainRatio * 100).toFixed(1)}% + 14px))` }}
          >
            {afterLabel}
          </div>
          <div
            className="rb-curtain-line"
            style={{ left: `${(wb.curtainRatio * 100).toFixed(2)}%` }}
            onPointerDown={onCurtainPointerDown}
            onPointerMove={onCurtainPointerMove}
            onPointerUp={onCurtainPointerUp}
          >
            <div className="rb-curtain-handle" title="左右拖动对比原版与翻新">
              ⇆
            </div>
          </div>
        </>
      )}

      {/* TOP-LEFT HUD: [1/2/3] Tool Mode Capsule + Draft Hint + Picked Block Card */}
      <div className="rb-hud-top-left">
        <div className="rb-hud rb-hud-bar" role="toolbar" aria-label="3D 交互工具模式">
          <Tooltip content="浏览模式（快捷键 1）：左键旋转、右键平移、点击方块查属性与红石锁" relationship="description">
            <Button
              size="small"
              appearance={wb.toolMode === "browse" ? "primary" : "subtle"}
              icon={<CursorRegular />}
              onClick={() => wb.setToolMode("browse")}
            >
              1 {t("mode.browse")}
            </Button>
          </Tooltip>
          <Tooltip content="3D 框选模式（快捷键 2）：依次点两角生成粗棱柱选框，悬停选框面或点右下角坐标轴后按 Alt+滚轮 推拉" relationship="description">
            <Button
              size="small"
              appearance={wb.toolMode === "box" ? "primary" : "subtle"}
              icon={<SelectObjectRegular />}
              onClick={() => wb.setToolMode("box")}
            >
              2 {t("mode.box")}
            </Button>
          </Tooltip>
          <Tooltip content="吸管拉黑模式（快捷键 3）：点击任意方块立刻加入或移出禁用黑名单" relationship="description">
            <Button
              size="small"
              appearance={wb.toolMode === "eyedropper" ? "primary" : "subtle"}
              icon={<EyedropperRegular />}
              onClick={() => wb.setToolMode("eyedropper")}
            >
              3 {t("mode.eyedropper")}
            </Button>
          </Tooltip>
        </div>

        {/* Active box corner hint */}
        <HudPop visible={wb.boxCornerA !== null} unmountOnExit>
          <div className="rb-hud" style={{ padding: "6px 10px", fontSize: 12 }}>
            <div className="rb-row-between">
              <span>
                起点已定：
                <span className="rb-mono">
                  ({wb.boxCornerA?.x}, {wb.boxCornerA?.y}, {wb.boxCornerA?.z})
                </span>
                ，请点击对角方块
              </span>
              <Button
                size="small"
                appearance="subtle"
                icon={<DismissRegular />}
                aria-label="取消起点"
                onClick={() => wb.setBoxCornerA(null)}
              />
            </div>
          </div>
        </HudPop>

        {/* Active box draft quick bar (prevents accidental clicks wiping draft!) */}
        <HudPop visible={wb.boxDraft !== null} unmountOnExit>
          <div className="rb-hud" style={{ padding: "6px 10px", fontSize: 12, display: "flex", flexDirection: "column", gap: 4 }}>
            <div className="rb-row-between">
              <strong>
                {wb.editingRuleId ? "正在调整区域规则选框" : "3D 选区框已就绪"}
                {wb.boxDraft
                  ? ` (${wb.boxDraft.max.x - wb.boxDraft.min.x + 1}×${wb.boxDraft.max.y - wb.boxDraft.min.y + 1}×${wb.boxDraft.max.z - wb.boxDraft.min.z + 1})`
                  : ""}
              </strong>
              <Button
                size="small"
                appearance="subtle"
                onClick={() => {
                  wb.setBoxDraft(null);
                  wb.setEditingRuleId(null);
                  wb.setLockedBoxFace(null);
                  wb.setToolMode("box");
                }}
              >
                重新框选
              </Button>
            </div>
            <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
              鼠标指着任意面按 <strong>Alt+滚轮</strong> 推拉（+Shift 每次 5 格），底面可点右下角坐标轴切换
            </Caption1>
          </div>
        </HudPop>

        {/* Picked voxel quick card */}
        <HudPop visible={wb.pickedInfo !== null} unmountOnExit>
          <div className="rb-hud" style={{ padding: "8px 10px", display: "flex", flexDirection: "column", gap: 5 }}>
            {wb.pickedInfo && pickedLockInfo && (
              <>
                <div className="rb-row-between">
                  <span className="rb-mono" style={{ fontWeight: 600 }} title={wb.pickedInfo.blockId ?? "minecraft:air"}>
                    {formatShortBlockId(wb.pickedInfo.blockId)}
                  </span>
                  <div className="rb-row">
                    <Tooltip content={pickedLockInfo.hint} relationship="description">
                      <Badge size="small" appearance="tint" color={pickedLockInfo.color}>
                        {pickedLockInfo.label}
                      </Badge>
                    </Tooltip>
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<DismissRegular />}
                      aria-label="关闭方块详情"
                      onClick={() => wb.setPickedInfo(null)}
                    />
                  </div>
                </div>
                <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
                  坐标 ({wb.pickedInfo.pos.x}, {wb.pickedInfo.pos.y}, {wb.pickedInfo.pos.z}) · 同类 {wb.pickedInfo.sameBlockCount} 格
                  {wb.pickedInfo.isInRecycleStock ? " · 原房可回收库存" : ""}
                </Caption1>
                {wb.pickedInfo.lock.reason && (
                  <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                    保护原因：{formatLockReason(wb.pickedInfo.lock.reason)}
                  </Caption1>
                )}
                {wb.pickedInfo.blockId && wb.pickedInfo.blockId !== "minecraft:air" && (
                  <div className="rb-row" style={{ marginTop: 2 }}>
                    <Button
                      size="small"
                      appearance={wb.pickedInfo.isBanned ? "secondary" : "outline"}
                      icon={<ProhibitedRegular />}
                      onClick={() => void wb.toggleBlockBan(wb.pickedInfo!.blockId!)}
                    >
                      {wb.pickedInfo.isBanned ? "移出黑名单" : "拉黑此方块"}
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        </HudPop>
      </div>

      {/* TOP-RIGHT HUD: Unambiguous [原版|翻新] + Curtain + Diff + Responsive Overlays */}
      <div className="rb-hud-top-right">
        {hasCurrent && (
          <div className="rb-hud rb-hud-bar">
            <Tooltip content={t("hud.spaceTip")} relationship="description">
              <div className="rb-row" style={{ gap: 2 }}>
                <Button
                  size="small"
                  appearance={isShowingBefore ? "primary" : "subtle"}
                  onClick={() => {
                    wb.setCurtainEnabled(false);
                    wb.setShowBaseOnly(true);
                  }}
                >
                  {t("hud.before")}
                </Button>
                <Button
                  size="small"
                  appearance={isShowingAfter ? "primary" : "subtle"}
                  onClick={() => {
                    wb.setCurtainEnabled(false);
                    wb.setShowBaseOnly(false);
                  }}
                >
                  {afterLabel}
                </Button>
              </div>
            </Tooltip>
            <Tooltip content="同屏左右拉帘对比原版与翻新效果" relationship="description">
              <Button
                size="small"
                appearance={wb.curtainEnabled ? "primary" : "subtle"}
                icon={<SplitVerticalRegular />}
                onClick={() => {
                  wb.setShowBaseOnly(false);
                  wb.setCurtainEnabled((v) => !v);
                }}
              >
                {t("hud.curtain")}
              </Button>
            </Tooltip>
            <Tooltip
              content={
                sceneStats
                  ? `未动方块灰化，高亮 ${sceneStats.changed} 格新增/替换块与 ${sceneStats.removed} 格拆除红框`
                  : "未动方块灰化，仅原色高亮本次改动方块"
              }
              relationship="description"
            >
              <Button
                size="small"
                appearance={wb.diffEnabled && !isShowingBefore ? "primary" : "subtle"}
                icon={<BoxMultipleRegular />}
                onClick={() => {
                  wb.setShowBaseOnly(false);
                  wb.setDiffEnabled((v) => !v);
                }}
              >
                {t("hud.diff")}
              </Button>
            </Tooltip>
          </div>
        )}

        {/* Wide viewport: expanded overlay & render mode pills */}
        <div className="rb-hud rb-hud-bar rb-hud-wide-only">{overlayButtons}</div>
        <div className="rb-hud rb-hud-bar rb-hud-wide-only">{renderModeButtons}</div>

        {/* Narrow viewport (<860px 3D width): clean Popover prevents occluding top-left 1/2/3 capsule! */}
        <div className="rb-hud rb-hud-bar rb-hud-narrow-only">
          <Popover trapFocus={false} positioning="below-end">
            <PopoverTrigger disableButtonEnhancement>
              <Button
                size="small"
                appearance={wb.hideFluids || wb.showLocks || wb.showDarkSpots || wb.nightMixTarget > 0.5 || wb.renderMode !== "textured" ? "primary" : "subtle"}
                icon={<OptionsRegular />}
              >
                显示图层
              </Button>
            </PopoverTrigger>
            <PopoverSurface style={{ padding: 10, display: "flex", flexDirection: "column", gap: 8, maxWidth: 320 }}>
              <Caption1 style={{ fontWeight: 600 }}>叠加层与光影</Caption1>
              <div className="rb-row" style={{ flexWrap: "wrap" }}>{overlayButtons}</div>
              <Divider />
              <Caption1 style={{ fontWeight: 600 }}>渲染视图</Caption1>
              <div className="rb-row" style={{ flexWrap: "wrap" }}>{renderModeButtons}</div>
            </PopoverSurface>
          </Popover>
        </div>
      </div>

      {/* BOTTOM-LEFT HUD: Collapsible X/Y/Z aNorm Cutaway + Story Presets */}
      <div className="rb-hud-bottom-left">
        <HudPop visible={cutawayOpen} unmountOnExit>
          <div
            className="rb-hud"
            style={{
              padding: "10px 12px",
              display: "flex",
              flexDirection: "column",
              gap: 8,
              maxHeight: "min(330px, 50vh)",
              overflowY: "auto",
            }}
          >
            <div className="rb-row-between">
              <span style={{ fontSize: 12, fontWeight: 600 }}>精准三轴剖切（保留顶面、净切天花板）</span>
              {isClipped && (
                <Button
                  size="small"
                  appearance="subtle"
                  onClick={() => {
                    wb.setClipMin(lim.min);
                    wb.setClipMax(lim.max);
                  }}
                >
                  全部重置
                </Button>
              )}
            </div>

            {stories.length > 0 && (
              <div className="rb-row" style={{ flexWrap: "wrap" }}>
                <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>楼层快切：</Caption1>
                {stories.map((st, idx) => (
                  <Button
                    key={st.storyId}
                    size="small"
                    appearance="outline"
                    onClick={() => {
                      const topY = Math.max(st.yFloor, st.ceilingY - 1);
                      wb.setClipMin({ ...lim.min, y: st.yFloor });
                      wb.setClipMax({ ...lim.max, y: topY });
                      engineRef.current?.flyToBounds({
                        min: { x: st.bounds.min.x, y: st.yFloor, z: st.bounds.min.z },
                        max: { x: st.bounds.max.x, y: topY, z: st.bounds.max.z },
                      });
                    }}
                  >
                    {formatStoryLabel(st, idx)}
                  </Button>
                ))}
              </div>
            )}

            <Divider />

            <div style={{ display: "grid", gridTemplateColumns: "56px 1fr 44px", alignItems: "center", gap: 6 }}>
              <Caption1>高度顶切</Caption1>
              <Slider
                size="small"
                min={lim.min.y}
                max={lim.max.y}
                value={wb.clipMax.y}
                onChange={(_, d) =>
                  wb.setClipMax({ ...wb.clipMax, y: Math.max(wb.clipMin.y, d.value) })
                }
              />
              <span className="rb-mono">{wb.clipMax.y}</span>

              <Caption1>高度底切</Caption1>
              <Slider
                size="small"
                min={lim.min.y}
                max={lim.max.y}
                value={wb.clipMin.y}
                onChange={(_, d) =>
                  wb.setClipMin({ ...wb.clipMin, y: Math.min(wb.clipMax.y, d.value) })
                }
              />
              <span className="rb-mono">{wb.clipMin.y}</span>

              <Caption1>东西剖切</Caption1>
              <Slider
                size="small"
                min={lim.min.x}
                max={lim.max.x}
                value={wb.clipMax.x}
                onChange={(_, d) =>
                  wb.setClipMax({ ...wb.clipMax, x: Math.max(wb.clipMin.x, d.value) })
                }
              />
              <span className="rb-mono">{wb.clipMax.x}</span>

              <Caption1>南北剖切</Caption1>
              <Slider
                size="small"
                min={lim.min.z}
                max={lim.max.z}
                value={wb.clipMax.z}
                onChange={(_, d) =>
                  wb.setClipMax({ ...wb.clipMax, z: Math.max(wb.clipMin.z, d.value) })
                }
              />
              <span className="rb-mono">{wb.clipMax.z}</span>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "56px 1fr 44px", alignItems: "center", gap: 6 }}>
              <Caption1>夜景强度</Caption1>
              <Slider
                size="small"
                min={0}
                max={100}
                value={Math.round(wb.nightMixTarget * 100)}
                onChange={(_, d) => wb.setNightMixTarget(d.value / 100)}
              />
              <span className="rb-mono">{Math.round(wb.nightMixTarget * 100)}%</span>
            </div>
          </div>
        </HudPop>

        <div className="rb-hud rb-hud-bar">
          <Tooltip content="按楼层或三轴切开建筑查看室内结构与红石暗格" relationship="description">
            <Button
              size="small"
              appearance={cutawayOpen || isClipped ? "primary" : "subtle"}
              icon={<CutRegular />}
              iconPosition="before"
              onClick={() => setCutawayOpen((v) => !v)}
            >
              {t("hud.cutaway")}
              {isClipped ? ` (${wb.clipMin.y}~${wb.clipMax.y})` : ""}
              {cutawayOpen ? <ChevronDownRegular style={{ marginLeft: 4 }} /> : <ChevronUpRegular style={{ marginLeft: 4 }} />}
            </Button>
          </Tooltip>
          {isClipped && (
            <Button
              size="small"
              appearance="subtle"
              onClick={() => {
                wb.setClipMin(lim.min);
                wb.setClipMax(lim.max);
              }}
            >
              取消剖切
            </Button>
          )}
        </div>
      </div>

      {/* BOTTOM-RIGHT HUD: Interactive 3D Axis / 6-Face Gizmo + Camera Presets */}
      <div className="rb-hud-bottom-right">
        {(sceneLoading || wb.detailLoading) && (
          <div className="rb-hud rb-row" style={{ padding: "4px 10px" }}>
            <Spinner size="tiny" />
            <Caption1>加载 3D 网格…</Caption1>
          </div>
        )}

        <AxisGizmo
          yaw={camAngles.yaw}
          pitch={camAngles.pitch}
          hasBoxDraft={wb.boxDraft !== null}
          activeFace={wb.hoveredBoxFace}
          lockedFace={wb.lockedBoxFace}
          onLookFromFace={(face: BoxFace) => engineRef.current?.setCameraDirection(face)}
          onToggleLockFace={(face: BoxFace) => wb.setLockedBoxFace((prev) => (prev === face ? null : face))}
          onNudgeFace={(face: BoxFace, delta: number) => wb.nudgeBoxDraftFace(face, delta)}
        />

        <div className="rb-hud rb-hud-bar">
          {(["isoSE", "isoSW", "isoNE", "isoNW", "top"] as const).map((preset) => (
            <Tooltip key={preset} content={`切换至${CAMERA_PRESET_LABELS[preset]}视角`} relationship="label">
              <Button
                size="small"
                appearance="subtle"
                onClick={() => engineRef.current?.setCameraPreset(preset)}
              >
                {CAMERA_PRESET_LABELS[preset]}
              </Button>
            </Tooltip>
          ))}
          <Tooltip content={t("hud.resetCam")} relationship="label">
            <Button
              size="small"
              appearance="subtle"
              icon={<ArrowCounterclockwiseRegular />}
              aria-label={t("hud.resetCam")}
              onClick={() => engineRef.current?.resetCameraView()}
            />
          </Tooltip>
          <Tooltip content={t("topbar.dockToggle")} relationship="label">
            <Button
              size="small"
              appearance={wb.dockOpen ? "secondary" : "subtle"}
              icon={<LayerRegular />}
              aria-label={t("topbar.dockToggle")}
              onClick={() => wb.setDockOpen((v) => !v)}
            />
          </Tooltip>
        </div>
      </div>
    </div>
  );
}
