import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  Badge,
  Button,
  Caption1,
  Divider,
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
  HistoryRegular,
  LayerRegular,
  LockClosedRegular,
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
import { VoxelViewportEngine, type ViewportRenderSettings } from "../engine/voxelEngine.js";
import { t } from "../i18n/index.js";
import type { WorkbenchController } from "../state/useWorkbench.js";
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
    pickedBlock: wb.pickedInfo?.pos ?? null,
  });

  // Mount & dispose native WebGL2 engine once per canvas lifecycle
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const engine = new VoxelViewportEngine(canvas, buildSettings(), {
      onVoxelClick: (hit: PickHit, side: "base" | "current") => {
        const cur = wbRef.current;
        if (!cur.activeProjectId) return;
        const pos = hit.baseCoord;
        if (cur.toolMode === "box") {
          if (!cur.boxCornerA) {
            cur.setBoxCornerA(pos);
            cur.setBoxDraft(null);
            cur.pushToast("info", "已设框选起点", `(${pos.x}, ${pos.y}, ${pos.z}) — 请再点对角方块完成 3D 区域框`);
          } else {
            const a = cur.boxCornerA;
            const draft: Bounds3 = {
              min: { x: Math.min(a.x, pos.x), y: Math.min(a.y, pos.y), z: Math.min(a.z, pos.z) },
              max: { x: Math.max(a.x, pos.x), y: Math.max(a.y, pos.y), z: Math.max(a.z, pos.z) },
            };
            cur.setBoxDraft(draft);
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
            cur.setPickedInfo(info);
            if (cur.toolMode === "eyedropper" && info.blockId && info.blockId !== "minecraft:air") {
              await cur.toggleBlockBan(info.blockId);
            }
          })
          .catch(() => {
            // Ignore transient abort during project switch
          });
      },
    });
    engineRef.current = engine;
    viewportApiRef.current = {
      flyToPoint: (pos) => engine.flyToPoint(pos),
      flyToBounds: (b) => engine.flyToBounds(b),
      resetCamera: () => engine.resetCameraView(),
    };
    return () => {
      viewportApiRef.current = null;
      engineRef.current = null;
      engine.dispose();
    };
  }, []);

  // Push reactive render settings to engine at 0ms cost (no re-fetch!)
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
    wb.pickedInfo,
  ]);

  // Fetch binary RBS3 scene(s) + content-addressed atlas whenever project / iter / mode / hideFluids / rev changes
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

  const lockColor = (level: string): "danger" | "warning" | "important" | "success" => {
    if (level === "RED") return "danger";
    if (level === "ORANGE_RESKIN") return "important";
    if (level === "YELLOW") return "warning";
    return "success";
  };

  return (
    <div ref={wrapRef} className="rb-viewport-wrap">
      <canvas
        ref={canvasRef}
        className="rb-canvas"
        style={{
          cursor: wb.toolMode === "box" ? "crosshair" : wb.toolMode === "eyedropper" ? "cell" : "grab",
        }}
      />

      {/* Historical read-only preview banner */}
      <HudPop visible={wb.previewIter !== null && wb.previewIter > 0} unmountOnExit>
        <div className="rb-hist-banner">
          <HistoryRegular fontSize={15} />
          <span>{t("hud.histPreview", { iter: wb.previewIter ?? 0 })}</span>
          <Button size="small" appearance="subtle" onClick={() => wb.setPreviewIter(null)}>
            {t("hud.backToActive")}
          </Button>
          <Button
            size="small"
            appearance="primary"
            onClick={() => {
              if (wb.previewIter !== null) void wb.rollbackToIteration(wb.previewIter);
            }}
          >
            {t("hud.rollbackHere")}
          </Button>
        </div>
      </HudPop>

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
            style={{ left: `min(calc(100% - 76px), calc(${(wb.curtainRatio * 100).toFixed(1)}% + 14px))` }}
          >
            {t("hud.after")}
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

      {/* TOP-LEFT HUD: [1/2/3] Tool Mode Capsule + Picked Block Card */}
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
          <Tooltip content="3D 框选模式（快捷键 2）：依次点击两个对角方块划定区域规则与批注" relationship="description">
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
          <div className="rb-hud" style={{ padding: "7px 10px", fontSize: 12 }}>
            <div className="rb-row-between">
              <span>
                起点已定：
                <span className="rb-mono">
                  ({wb.boxCornerA?.x}, {wb.boxCornerA?.y}, {wb.boxCornerA?.z})
                </span>
                ，请点击对角方块
              </span>
              <Button size="small" appearance="subtle" icon={<DismissRegular />} onClick={() => wb.setBoxCornerA(null)} />
            </div>
          </div>
        </HudPop>

        {/* Picked voxel quick card */}
        <HudPop visible={wb.pickedInfo !== null} unmountOnExit>
          <div className="rb-hud" style={{ padding: "8px 10px", display: "flex", flexDirection: "column", gap: 5 }}>
            {wb.pickedInfo && (
              <>
                <div className="rb-row-between">
                  <span className="rb-mono" style={{ fontWeight: 600 }}>
                    {wb.pickedInfo.blockId ?? "minecraft:air"}
                  </span>
                  <div className="rb-row">
                    <Badge size="small" appearance="tint" color={lockColor(wb.pickedInfo.lock.level)}>
                      {wb.pickedInfo.lock.level}
                    </Badge>
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<DismissRegular />}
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
                    锁原因：{wb.pickedInfo.lock.reason}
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

      {/* TOP-RIGHT HUD: Compare, Diff, HideFluids, Day/Night, Overlays, Render Mode */}
      <div className="rb-hud-top-right">
        {hasCurrent && (
          <div className="rb-hud rb-hud-bar">
            <Tooltip content="按 Space 也可快速切换原版与翻新成品" relationship="description">
              <Button
                size="small"
                appearance={!wb.curtainEnabled && wb.showBaseOnly ? "primary" : "subtle"}
                onClick={() => {
                  wb.setCurtainEnabled(false);
                  wb.setShowBaseOnly((v) => !v);
                }}
              >
                {wb.showBaseOnly ? t("hud.before") : t("hud.after")}
              </Button>
            </Tooltip>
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
            <Tooltip
              content={
                sceneStats
                  ? `未动方块灰化，高亮 ${sceneStats.changed} 格新增/替换块与 ${sceneStats.removed} 格拆除红框`
                  : "高亮本次翻新改动方块"
              }
              relationship="description"
            >
              <Button
                size="small"
                appearance={wb.diffEnabled ? "primary" : "subtle"}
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

        <div className="rb-hud rb-hud-bar">
          <Tooltip content="水下建筑专用：隐藏水/岩浆，保留玻璃穹顶与海底地形" relationship="description">
            <Button
              size="small"
              appearance={wb.hideFluids ? "primary" : "subtle"}
              icon={<DropRegular />}
              onClick={() => wb.setHideFluids((v) => !v)}
            >
              {t("hud.hideFluids")}
            </Button>
          </Tooltip>
          <Button
            size="small"
            appearance={wb.nightMixTarget > 0.5 ? "primary" : "subtle"}
            icon={wb.nightMixTarget > 0.5 ? <WeatherMoonRegular /> : <WeatherSunnyRegular />}
            onClick={() => wb.setNightMixTarget((v) => (v > 0.5 ? 0 : 1))}
          >
            {wb.nightMixTarget > 0.5 ? t("hud.night") : t("hud.day")}
          </Button>
          <Button
            size="small"
            appearance={wb.showLocks ? "primary" : "subtle"}
            icon={<LockClosedRegular />}
            onClick={() => wb.setShowLocks((v) => !v)}
          >
            {t("hud.locks")}
          </Button>
          <Button
            size="small"
            appearance={wb.showDarkSpots ? "primary" : "subtle"}
            icon={<FlashlightRegular />}
            onClick={() => wb.setShowDarkSpots((v) => !v)}
          >
            {t("hud.darkSpots")}
          </Button>
          <Tooltip content="显示/隐藏实体保护框（箱子/潜影盒/盔甲架/挂画）" relationship="description">
            <Button
              size="small"
              appearance={wb.showEntities ? "secondary" : "subtle"}
              icon={<PersonBoardRegular />}
              onClick={() => wb.setShowEntities((v) => !v)}
            />
          </Tooltip>
        </div>

        <div className="rb-hud rb-hud-bar">
          {(["textured", "manmade", "clay"] as const).map((m) => (
            <Button
              key={m}
              size="small"
              appearance={wb.renderMode === m ? "primary" : "subtle"}
              onClick={() => wb.setRenderMode(m)}
            >
              {m === "textured" ? t("hud.textured") : m === "manmade" ? t("hud.manmade") : t("hud.clay")}
            </Button>
          ))}
        </div>
      </div>

      {/* BOTTOM-LEFT HUD: Collapsible X/Y/Z aNorm Cutaway + Story Presets */}
      <div className="rb-hud-bottom-left">
        <HudPop visible={cutawayOpen} unmountOnExit>
          <div className="rb-hud" style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: 8 }}>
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
                  重置
                </Button>
              )}
            </div>

            {stories.length > 0 && (
              <div className="rb-row" style={{ flexWrap: "wrap" }}>
                <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>楼层快切：</Caption1>
                {stories.map((st) => (
                  <Button
                    key={st.storyId}
                    size="small"
                    appearance="outline"
                    onClick={() => {
                      wb.setClipMin({ ...lim.min, y: st.yFloor });
                      wb.setClipMax({ ...lim.max, y: Math.max(st.yFloor, st.ceilingY - 1) });
                      engineRef.current?.flyToBounds({
                        min: { x: st.bounds.min.x, y: st.yFloor, z: st.bounds.min.z },
                        max: { x: st.bounds.max.x, y: Math.max(st.yFloor, st.ceilingY - 1), z: st.bounds.max.z },
                      });
                    }}
                  >
                    {st.storyId} (Y={st.yFloor}..{Math.max(st.yFloor, st.ceilingY - 1)})
                  </Button>
                ))}
              </div>
            )}

            <Divider />

            <div style={{ display: "grid", gridTemplateColumns: "56px 1fr 44px", alignItems: "center", gap: 6 }}>
              <Caption1>Y 顶切</Caption1>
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

              <Caption1>Y 底切</Caption1>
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

              <Caption1>X 剖切</Caption1>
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

              <Caption1>Z 剖切</Caption1>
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
              <Caption1>昼夜光</Caption1>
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
          <Button
            size="small"
            appearance={cutawayOpen || isClipped ? "primary" : "subtle"}
            icon={<CutRegular />}
            iconPosition="before"
            onClick={() => setCutawayOpen((v) => !v)}
          >
            {t("hud.cutaway")}
            {isClipped ? ` (Y:${wb.clipMin.y}..${wb.clipMax.y})` : ""}
            {cutawayOpen ? <ChevronDownRegular style={{ marginLeft: 4 }} /> : <ChevronUpRegular style={{ marginLeft: 4 }} />}
          </Button>
          {hasCurrent && (
            <Caption1 style={{ padding: "0 6px", color: "var(--colorNeutralForeground2)" }}>
              {t("hud.spaceTip")}
            </Caption1>
          )}
        </div>
      </div>

      {/* BOTTOM-RIGHT HUD: Camera Presets & Loading Indicator */}
      <div className="rb-hud-bottom-right">
        {(sceneLoading || wb.detailLoading) && (
          <div className="rb-hud rb-row" style={{ padding: "4px 10px" }}>
            <Spinner size="tiny" />
            <Caption1>加载 3D 网格…</Caption1>
          </div>
        )}
        <div className="rb-hud rb-hud-bar">
          {(["isoSE", "isoSW", "isoNE", "isoNW", "top"] as const).map((preset) => (
            <Button
              key={preset}
              size="small"
              appearance="subtle"
              onClick={() => engineRef.current?.setCameraPreset(preset)}
            >
              {preset === "top" ? "顶视" : preset.replace("iso", "")}
            </Button>
          ))}
          <Tooltip content={t("hud.resetCam")} relationship="label">
            <Button
              size="small"
              appearance="subtle"
              icon={<ArrowCounterclockwiseRegular />}
              onClick={() => engineRef.current?.resetCameraView()}
            />
          </Tooltip>
          <Tooltip content="显示迭代时间轴与分组开关底栏" relationship="label">
            <Button
              size="small"
              appearance={wb.dockOpen ? "secondary" : "subtle"}
              icon={<LayerRegular />}
              onClick={() => wb.setDockOpen((v) => !v)}
            />
          </Tooltip>
        </div>
      </div>
    </div>
  );
}
