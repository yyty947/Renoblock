import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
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
  ArrowBidirectionalLeftRightRegular,
  ArrowCounterclockwiseRegular,
  BorderAllRegular,
  BoxMultipleRegular,
  ChevronDownRegular,
  ChevronUpRegular,
  CommentNoteRegular,
  CubeRegular,
  CursorRegular,
  CutRegular,
  DismissRegular,
  DropRegular,
  EyeRegular,
  EyedropperRegular,
  FlashlightRegular,
  LassoRegular,
  LockClosedRegular,
  NavigationRegular,
  OptionsRegular,
  PersonBoardRegular,
  ProhibitedRegular,
  SelectObjectRegular,
  SplitVerticalRegular,
  SquareHintRegular,
  WandRegular,
  WeatherMoonRegular,
  WeatherSunnyRegular,
  ZoomInRegular,
  ZoomOutRegular,
} from "@fluentui/react-icons";
import type { Bounds3, DimensionId, Vec3, ZoneIntentRule } from "@renoblock/contracts";
import type { PickHit } from "@renoblock/render/browser";
import { renoblockApi, type World3DAtlasMode } from "../client/api.js";
import {
  VoxelViewportEngine,
  type BoxFace,
  type SelectionSubMode,
  type ViewportRenderSettings,
  type WorldStreamingConfig,
} from "../engine/voxelEngine.js";
import { t } from "../i18n/index.js";
import {
  formatLockLevel,
  formatLockReason,
  formatMcBlockName,
  formatRuleNote,
  formatShortBlockId,
  formatStoryLabel,
  isAiRegisteredRule,
} from "../i18n/mcLabels.js";
import type { WorkbenchController } from "../state/useWorkbench.js";
import { dprScaleForQuality, type ThemeConfig } from "../theme/themeConfig.js";
import { AxisGizmo } from "./AxisGizmo.js";
import { HudPop, HudPopUp } from "./motion.js";

export interface ViewportImperativeApi {
  flyToPoint(pos: Vec3): void;
  flyToBounds(bounds: Bounds3): void;
  resetCamera(): void;
}

interface ViewportCanvasProps {
  wb: WorkbenchController;
  themeConfig: ThemeConfig;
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

const RULE_INTENSITY_SHORT: Record<ZoneIntentRule["intensity"], string> = {
  locked: "严格锁定·禁止改动",
  reskin: "保留结构·仅换材质",
  light_remodel: "轻度改建·可加细节",
  deep_rebuild: "深度翻新·可重塑轮廓",
};

const SUB_MODE_HINTS: Record<SelectionSubMode, string> = {
  screen_box: "按住左键拖出矩形捕获表层方块（Alt+左键可旋转 · 按 Esc 退出）",
  lasso: "按住左键随手圈选建筑立面（Alt+左键可旋转 · 按 Esc 退出）",
  smart_flood: "点击同类相连方块（如整片窗玻璃/屋顶），或切换「整间舱室」一键框选封闭房间（按 Esc 退出）",
  two_point: "依次点击建筑两个对角方块拉出 3D 选框（按 Esc 退出）",
};

const WORLD_3D_RADIUS_PRESETS = [
  { value: 4, label: "9×9 区块 (半径4)", shortLabel: "9×9" },
  { value: 6, label: "13×13 推荐 (半径6)", shortLabel: "13×13" },
  { value: 8, label: "17×17 大视距 (半径8)", shortLabel: "17×17" },
  { value: 12, label: "25×25 超大 (半径12)", shortLabel: "25×25" },
  { value: 16, label: "33×33 极限 (半径16)", shortLabel: "33×33" },
] as const;

const MAX_CONCURRENT_CHUNK_STREAMS = 3;
const MAX_CHUNKS_PER_STREAM = 96;
const CHUNK_STREAM_DEBOUNCE_MS = 60;
const CHUNK_FAILED_RETRY_MS = 6000;
const CHUNK_PENDING_THROTTLE_MS = 120;

interface ActiveChunkStream {
  readonly controller: AbortController;
  readonly contextKey: string;
  readonly generation: number;
  readonly pendingKeys: Set<string>;
  readonly pendingCoords: Map<string, { readonly cx: number; readonly cz: number }>;
}

type Overlay2DStroke =
  | { readonly kind: "rect"; readonly x0: number; readonly y0: number; readonly x1: number; readonly y1: number }
  | { readonly kind: "lasso"; readonly points: readonly { readonly x: number; readonly y: number }[] };

export function ViewportCanvas({
  wb,
  themeConfig,
  effectiveColorMode,
  reducedMotion,
  viewportApiRef,
}: ViewportCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<VoxelViewportEngine | null>(null);
  const [baseLoading, setBaseLoading] = useState(false);
  const [currentLoading, setCurrentLoading] = useState(false);
  const baseReqSeqRef = useRef(0);
  const currentReqSeqRef = useRef(0);
  const lastFocusLabelRef = useRef<string>("目标区域");
  const lastPickedInfoRef = useRef(wb.pickedInfo);
  const lastBoxCornerARef = useRef(wb.boxCornerA);
  const lastBoxDraftRef = useRef(wb.boxDraft);
  const lastEditingRuleIdRef = useRef(wb.editingRuleId);
  const lastEditingAnnotationIdRef = useRef(wb.editingAnnotationId);
  const lastDraftPurposeRef = useRef(wb.draftPurpose);
  const lastHasSurfaceBaseRef = useRef(wb.surfaceBaseBounds !== null);
  if (wb.focusLabel) lastFocusLabelRef.current = wb.focusLabel;
  if (wb.pickedInfo) lastPickedInfoRef.current = wb.pickedInfo;
  if (wb.boxCornerA) lastBoxCornerARef.current = wb.boxCornerA;
  if (wb.boxDraft) {
    lastBoxDraftRef.current = wb.boxDraft;
    lastEditingRuleIdRef.current = wb.editingRuleId;
    lastEditingAnnotationIdRef.current = wb.editingAnnotationId;
    lastDraftPurposeRef.current = wb.draftPurpose;
    lastHasSurfaceBaseRef.current = wb.surfaceBaseBounds !== null;
  }
  const [sceneStats, setSceneStats] = useState<{ changed: number; removed: number } | null>(null);
  const [draggingCurtain, setDraggingCurtain] = useState(false);
  const [draggingBoxFace, setDraggingBoxFace] = useState(false);
  const [camAngles, setCamAngles] = useState<{ yaw: number; pitch: number }>({ yaw: Math.PI * 0.25, pitch: 0.48 });
  const [ruleHoverTip, setRuleHoverTip] = useState<{ ruleId: string; x: number; y: number } | null>(null);
  const [annHoverTip, setAnnHoverTip] = useState<{ annotationId: string; x: number; y: number } | null>(null);
  const [stroke2D, setStroke2D] = useState<Overlay2DStroke | null>(null);
  const stroke2DRef = useRef<Overlay2DStroke | null>(null);
  const stroke2DCleanupRef = useRef<(() => void) | null>(null);
  const [radiusPopoverOpen, setRadiusPopoverOpen] = useState(false);
  const [atlasReadyToken, setAtlasReadyToken] = useState<string>("");
  const [streamCenterChunk, setStreamCenterChunk] = useState<{ readonly cx: number; readonly cz: number } | null>(null);
  const [streamingChunksPending, setStreamingChunksPending] = useState(0);
  const lastNonZeroStreamingPendingRef = useRef(0);
  if (streamingChunksPending > 0) lastNonZeroStreamingPendingRef.current = streamingChunksPending;

  const wbRef = useRef(wb);
  wbRef.current = wb;
  const themeConfigRef = useRef(themeConfig);
  themeConfigRef.current = themeConfig;

  const detailMatchesProject = Boolean(wb.activeProjectId && wb.detail?.project.record.projectId === wb.activeProjectId);
  const hasCurrent =
    detailMatchesProject &&
    (Boolean(wb.detail?.detail.hasActiveIteration) || (wb.previewIter !== null && wb.previewIter > 0));
  const projectId = wb.activeProjectId;
  const isWholeWorld = Boolean(
    detailMatchesProject &&
      (wb.isWholeWorld || wb.detail?.project.record.source.mode === "whole_world_ref"),
  );
  const activeWindow = wb.worldMapOverview?.activeWindow ?? wb.detail?.detail.activeWindow ?? null;
  const worldStreamingActive = Boolean(projectId && isWholeWorld && activeWindow);
  const streamDimensionId: DimensionId | null = activeWindow?.dimensionId ?? (isWholeWorld ? wb.worldMapDimension : null);
  const streamAtlasMode: World3DAtlasMode = wb.renderMode === "clay" ? "semantic_clay" : "textured";
  const preferStreamingForCenter =
    !hasCurrent && !wb.curtainEnabled && !wb.diffEnabled && wb.renderMode !== "manmade";

  const streamDimRef = useRef<DimensionId | null>(streamDimensionId);
  streamDimRef.current = streamDimensionId;

  const activeWindowCenterChunk = useMemo<{ readonly cx: number; readonly cz: number } | null>(() => {
    if (!activeWindow) return null;
    const minCx = Math.floor(activeWindow.writableBounds.min.x / 16);
    const maxCx = Math.floor(activeWindow.writableBounds.max.x / 16);
    const minCz = Math.floor(activeWindow.writableBounds.min.z / 16);
    const maxCz = Math.floor(activeWindow.writableBounds.max.z / 16);
    return {
      cx: Math.floor((minCx + maxCx) / 2),
      cz: Math.floor((minCz + maxCz) / 2),
    };
  }, [activeWindow]);

  const worldStreamingConfig = useMemo<WorldStreamingConfig | null>(() => {
    if (!worldStreamingActive || !activeWindow) return null;
    const wbBounds = activeWindow.writableBounds;
    return {
      worldOrigin: wbBounds.min,
      activeWindowMinCx: Math.floor(wbBounds.min.x / 16),
      activeWindowMaxCx: Math.floor(wbBounds.max.x / 16),
      activeWindowMinCz: Math.floor(wbBounds.min.z / 16),
      activeWindowMaxCz: Math.floor(wbBounds.max.z / 16),
      activeWindowOriginY: wbBounds.min.y,
      activeWindowSizeY: wbBounds.max.y - wbBounds.min.y + 1,
      preferStreamingForCenter,
    };
  }, [activeWindow, preferStreamingForCenter, worldStreamingActive]);

  // Reset streaming camera chunk center whenever switching to a new loaded activeWindow
  const activeWindowId = activeWindow?.windowId ?? null;
  useEffect(() => {
    setStreamCenterChunk(activeWindowCenterChunk);
  }, [activeWindowId, activeWindowCenterChunk]);

  // Streaming controller internal refs (zero-abort-storm incremental chunk streaming!)
  const activeChunkStreamsRef = useRef<Set<ActiveChunkStream>>(new Set());
  const loadedChunksRef = useRef<Set<string>>(new Set());
  const failedChunksRef = useRef<Map<string, number>>(new Map());
  const streamGenRef = useRef<number>(0);
  const streamContextKeyRef = useRef<string>("");
  const streamDeferredRef = useRef<boolean>(false);
  const streamDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const streamRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const streamRetryAtMsRef = useRef<number>(Infinity);
  const pendingThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastPendingEmitMsRef = useRef<number>(0);
  const lastEmittedPendingRef = useRef<number>(0);
  const pendingTargetCountRef = useRef<number | null>(null);
  const viewportMountedRef = useRef<boolean>(true);
  const isCreative = wb.detail?.project.record.buildProfile === "creative_landmark";
  const zoneRules = wb.detail?.project.record.zoneRules ?? [];
  const annotations = wb.annotations;
  const hoveredRuleObj = useMemo(
    () => (ruleHoverTip ? zoneRules.find((r) => r.id === ruleHoverTip.ruleId) ?? null : null),
    [ruleHoverTip, zoneRules],
  );
  const hoveredAnnObj = useMemo(
    () => (annHoverTip ? annotations.find((a) => a.id === annHoverTip.annotationId) ?? null : null),
    [annHoverTip, annotations],
  );

  const isRegionTool = wb.toolMode === "box" || wb.toolMode === "annotate";
  const is2DSelectReady =
    wb.cameraMode === "orbit" &&
    wb.boxDraft === null &&
    isRegionTool &&
    (wb.selectionSubMode === "screen_box" || wb.selectionSubMode === "lasso");

  useEffect(() => {
    if (!is2DSelectReady) {
      stroke2DCleanupRef.current?.();
      stroke2DCleanupRef.current = null;
      stroke2DRef.current = null;
      setStroke2D(null);
    }
  }, [is2DSelectReady]);

  useEffect(() => {
    return () => {
      stroke2DCleanupRef.current?.();
    };
  }, []);

  const buildSettings = (): ViewportRenderSettings => ({
    colorMode: effectiveColorMode,
    reducedMotion,
    toolMode: wb.toolMode,
    selectionSubMode: wb.selectionSubMode,
    draftPurpose: wb.draftPurpose,
    cameraMode: wb.cameraMode,
    showBaseOnly: wb.showBaseOnly || !hasCurrent,
    curtainEnabled: wb.curtainEnabled && hasCurrent,
    curtainRatio: wb.curtainRatio,
    diffEnabled: wb.diffEnabled && hasCurrent,
    nightMixTarget: wb.nightMixTarget,
    nightTemp: wb.nightTemp,
    skyGradient: themeConfig.skyGradient,
    smoothDayLight: themeConfig.smoothDayLight,
    dprScale: dprScaleForQuality(themeConfig.renderQuality),
    mipmapAniso: themeConfig.renderQuality !== "low",
    showLocks: wb.showLocks,
    showDarkSpots: wb.showDarkSpots,
    showEntities: wb.showEntities,
    showZoneRules: wb.showZoneRules,
    showAnnotations: wb.showAnnotations,
    clipMin: wb.clipMin,
    clipMax: wb.clipMax,
    zoneRules,
    annotations,
    hoveredRuleId: wb.hoveredRuleId,
    selectedRuleId: wb.selectedRuleId,
    hoveredAnnotationId: wb.hoveredAnnotationId,
    selectedAnnotationId: wb.selectedAnnotationId,
    focusBounds: wb.focusBounds,
    highlightedGroupBounds: wb.highlightedGroupBounds,
    boxCornerA: wb.boxCornerA,
    boxDraft: wb.boxDraft,
    lockedBoxFace: wb.lockedBoxFace,
    pickedBlock: wb.pickedInfo?.pos ?? null,
  });

  // Keyboard `R` shortcut to reset camera (guarded against inputs, dialogs & pointer lock)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.key.toLowerCase() !== "r") return;
      if (wbRef.current.flyPointerLocked) return;
      const target = e.target as HTMLElement | null;
      if (
        target?.isContentEditable ||
        target?.closest(
          'input, textarea, select, button, a, [role="button"], [role="switch"], [role="checkbox"], [role="radio"], [role="tab"], [role="combobox"], [role="menuitem"], [role="slider"]',
        )
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      engineRef.current?.resetCameraView();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Mount & dispose native WebGL2 engine once per canvas lifecycle (remounts cleanly only when MSAA toggles)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const engine = new VoxelViewportEngine(
      canvas,
      buildSettings(),
      {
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
        onBoxDraftChange: (bounds) => {
          wbRef.current.setBoxDraftDirect(bounds);
        },
        onBoxFaceDragChange: (dragging) => {
          setDraggingBoxFace(dragging);
        },
        onRuleHover: (ruleId, clientPos) => {
          if (ruleId && clientPos) {
            setRuleHoverTip({ ruleId, x: clientPos.x, y: clientPos.y });
          } else {
            setRuleHoverTip(null);
          }
        },
        onRuleClick: (ruleId) => {
          const cur = wbRef.current;
          cur.setSelectedRuleId(ruleId);
          cur.setInspectorOpen(true);
          cur.setInspectorTab("rules");
          const rule = cur.detail?.project.record.zoneRules.find((r) => r.id === ruleId);
          if (rule?.bounds) {
            cur.ensureBoundsVisible(rule.bounds);
            engine.flyToBounds(rule.bounds);
          }
        },
        onAnnotationHover: (annotationId, clientPos) => {
          if (annotationId && clientPos) {
            setAnnHoverTip({ annotationId, x: clientPos.x, y: clientPos.y });
          } else {
            setAnnHoverTip(null);
          }
        },
        onAnnotationClick: (annotationId) => {
          const cur = wbRef.current;
          cur.setSelectedAnnotationId(annotationId);
          cur.setInspectorOpen(true);
          cur.setInspectorTab("rules");
          const ann = cur.annotations.find((a) => a.id === annotationId);
          if (ann) {
            cur.ensureBoundsVisible(ann.bounds);
            engine.flyToBounds(ann.bounds);
          }
        },
        onCameraModeChange: (mode) => {
          wbRef.current.setCameraMode(mode);
        },
        onFlyPointerLockChange: (locked) => {
          wbRef.current.handleFlyPointerLockChange(locked);
        },
        onFlySpeedChange: (speed) => {
          wbRef.current.setFlySpeed(speed);
        },
        onFlySprintChange: (sprinting) => {
          wbRef.current.setFlySprinting(sprinting);
        },
        onCameraAnglesChange: (yaw, pitch) => {
          setCamAngles({ yaw, pitch });
        },
        onWorldCameraChunkChange: (cx, cz, worldPos) => {
          const dim = streamDimRef.current;
          if (dim) {
            wbRef.current.setLast3dWorldFocus(dim, worldPos.x, worldPos.z);
          }
          setStreamCenterChunk((prev) => (prev && prev.cx === cx && prev.cz === cz ? prev : { cx, cz }));
        },
        onVoxelClick: (hit: PickHit, side: "base" | "current") => {
          const cur = wbRef.current;
          if (!cur.activeProjectId) return;
          const pos = hit.baseCoord;
          if (cur.toolMode === "box" || cur.toolMode === "annotate") {
            if (cur.boxDraft) return;
            const purpose = cur.toolMode === "annotate" ? "annotation" : "rule";
            if (cur.selectionSubMode === "smart_flood") {
              const kind = cur.smartSelectKind;
              const activeClipBounds: Bounds3 | undefined =
                cur.clipMin && cur.clipMax ? { min: cur.clipMin, max: cur.clipMax } : undefined;
              void renoblockApi
                .smartSelectRegion(cur.activeProjectId, {
                  x: pos.x,
                  y: pos.y,
                  z: pos.z,
                  normal: hit.normal,
                  mode: kind,
                  target: side,
                  iter: cur.previewIter ?? undefined,
                  clipBounds: activeClipBounds,
                })
                .then((res) => {
                  const latest = wbRef.current;
                  if (!res.matched || !res.bounds) {
                    if (kind === "room") {
                      latest.pushToast(
                        "info",
                        "此处未处于封闭室内",
                        "点击的是室外或未封顶区域，可切换「同类魔棒」或「屏幕框选」",
                      );
                    } else {
                      latest.pushToast("info", "未命中可吸选方块", "请点击建筑上的实心或玻璃方块");
                    }
                    return;
                  }
                  latest.applySurfaceSelection(res.bounds, res.depthDirs ?? [], purpose);
                  const sx = res.bounds.max.x - res.bounds.min.x + 1;
                  const sy = res.bounds.max.y - res.bounds.min.y + 1;
                  const sz = res.bounds.max.z - res.bounds.min.z + 1;
                  if (kind === "room") {
                    latest.pushToast(
                      "info",
                      `已框选整间舱室（${sx}×${sy}×${sz} 格）`,
                      `含室内空间 ${res.voxelCount ?? 0} 格及四壁地板天花板，可直接拖拉选框面微调`,
                    );
                  } else {
                    const bName = formatMcBlockName(res.blockId ?? null);
                    latest.pushToast(
                      "info",
                      `同类魔棒已选中「${bName}」（${sx}×${sy}×${sz} 格）`,
                      `连通同类 ${res.voxelCount ?? 0} 格${res.truncated ? "（已达局部上限，可拖拉面微调）" : ""}，可直接拖拉选框面微调`,
                    );
                  }
                })
                .catch((err) => {
                  wbRef.current.showBlockingError("智能吸选请求失败", err);
                });
              return;
            }
            if (cur.selectionSubMode === "two_point") {
              if (!cur.boxCornerA) {
                cur.setBoxCornerA(pos);
                cur.pushToast("info", "已设框选起点", `(${pos.x}, ${pos.y}, ${pos.z}) — 请再点击对角方块生成 3D 选框`);
              } else {
                const a = cur.boxCornerA;
                const draft: Bounds3 = {
                  min: { x: Math.min(a.x, pos.x), y: Math.min(a.y, pos.y), z: Math.min(a.z, pos.z) },
                  max: { x: Math.max(a.x, pos.x), y: Math.max(a.y, pos.y), z: Math.max(a.z, pos.z) },
                };
                cur.setDraftPurpose(purpose);
                cur.setBoxDraft(draft);
                cur.setEditingRuleId(null);
                cur.setEditingAnnotationId(null);
                cur.setLockedBoxFace(null);
                cur.setBoxCornerA(null);
                cur.setInspectorOpen(true);
                cur.setInspectorTab("rules");
              }
            }
            return;
          }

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
                if (cur.activeAiBusy?.active) {
                  cur.pushToast("info", "AI 正在施工中，暂不可修改禁用清单", "可等待施工完成或点击顶部「强制解除」");
                } else {
                  await cur.toggleBlockBan(normalized.blockId);
                }
              }
            })
            .catch(() => {
              // Ignore transient abort
            });
        },
      },
      { antialias: themeConfigRef.current.antialias },
    );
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
      // Save final 3D camera world focus before unmounting so switching back to 2D centers right where the player flew!
      const camInfo = engine.getWorldCameraInfo();
      if (camInfo && streamDimRef.current) {
        wbRef.current.setLast3dWorldFocus(streamDimRef.current, camInfo.worldPos.x, camInfo.worldPos.z);
      }
      viewportApiRef.current = null;
      engineRef.current = null;
      engine.dispose();
    };
  }, []);

  // Push whole-world streaming alignment & coexistence policy to engine
  useEffect(() => {
    engineRef.current?.setWorldStreamingConfig(worldStreamingConfig);
  }, [worldStreamingConfig]);

  // Load static 3D shared chunk atlas once per (project, atlasMode, packs/assets revision)
  const desiredAtlasToken =
    worldStreamingActive && projectId
      ? `${projectId}|${streamAtlasMode}|${wb.baseSceneRevisionTick}`
      : "";
  const isChunkAtlasReady = desiredAtlasToken !== "" && atlasReadyToken === desiredAtlasToken;

  useEffect(() => {
    if (!desiredAtlasToken || !projectId || !engineRef.current) {
      setAtlasReadyToken("");
      return;
    }
    const ac = new AbortController();
    void renoblockApi
      .fetchWorld3DAtlas(projectId, streamAtlasMode, ac.signal)
      .then((atlas) => {
        if (ac.signal.aborted) return;
        engineRef.current?.setSharedChunkAtlas(atlas.atlasBitmap, atlas.atlasKey);
        setAtlasReadyToken(desiredAtlasToken);
      })
      .catch(() => {
        // Keep RBS3 fallback cleanly if streaming atlas endpoint is unavailable or aborted
      });
    return () => {
      ac.abort();
    };
  }, [desiredAtlasToken, projectId, streamAtlasMode]);

  const effectiveStreamCenter = streamCenterChunk ?? activeWindowCenterChunk;
  const streamContextKey =
    worldStreamingActive && projectId && streamDimensionId
      ? `${projectId}|${streamDimensionId}|${streamAtlasMode}|${wb.hideFluids ? 1 : 0}|${wb.baseSceneRevisionTick}|${wb.worldMapTileRevisionTick}`
      : "";

  const streamParamsRef = useRef({
    projectId,
    dimensionId: streamDimensionId,
    mode: streamAtlasMode,
    hideFluids: wb.hideFluids,
    contextKey: streamContextKey,
    center: effectiveStreamCenter,
    radius: wb.world3dRadiusChunks,
  });
  streamParamsRef.current = {
    projectId,
    dimensionId: streamDimensionId,
    mode: streamAtlasMode,
    hideFluids: wb.hideFluids,
    contextKey: streamContextKey,
    center: effectiveStreamCenter,
    radius: wb.world3dRadiusChunks,
  };

  const emitStreamingPendingCount = useCallback((count: number) => {
    const clean = Math.max(0, count);
    if (!viewportMountedRef.current) return;
    const edgeTransition =
      (lastEmittedPendingRef.current === 0 && clean > 0) ||
      (lastEmittedPendingRef.current > 0 && clean === 0);
    const now = performance.now();
    if (edgeTransition || now - lastPendingEmitMsRef.current >= CHUNK_PENDING_THROTTLE_MS) {
      if (pendingThrottleTimerRef.current !== null) {
        clearTimeout(pendingThrottleTimerRef.current);
        pendingThrottleTimerRef.current = null;
      }
      pendingTargetCountRef.current = null;
      if (clean !== lastEmittedPendingRef.current) {
        lastEmittedPendingRef.current = clean;
        lastPendingEmitMsRef.current = now;
        setStreamingChunksPending(clean);
      }
      return;
    }
    pendingTargetCountRef.current = clean;
    if (pendingThrottleTimerRef.current === null) {
      const waitMs = Math.max(10, CHUNK_PENDING_THROTTLE_MS - (now - lastPendingEmitMsRef.current));
      pendingThrottleTimerRef.current = setTimeout(() => {
        pendingThrottleTimerRef.current = null;
        if (!viewportMountedRef.current || pendingTargetCountRef.current === null) return;
        const next = pendingTargetCountRef.current;
        pendingTargetCountRef.current = null;
        if (next !== lastEmittedPendingRef.current) {
          lastEmittedPendingRef.current = next;
          lastPendingEmitMsRef.current = performance.now();
          setStreamingChunksPending(next);
        }
      }, waitMs);
    }
  }, []);

  const computeUniquePendingChunks = useCallback((): number => {
    const streams = activeChunkStreamsRef.current;
    if (streams.size === 0) return 0;
    if (streams.size === 1) {
      for (const s of streams) return s.pendingKeys.size;
    }
    const unique = new Set<string>();
    for (const s of streams) {
      for (const k of s.pendingKeys) unique.add(k);
    }
    return unique.size;
  }, []);

  const abortAllChunkStreams = useCallback(
    (emitIdle = true) => {
      for (const s of activeChunkStreamsRef.current) {
        s.controller.abort();
        s.pendingKeys.clear();
        s.pendingCoords.clear();
      }
      activeChunkStreamsRef.current.clear();
      streamDeferredRef.current = false;
      if (emitIdle) emitStreamingPendingCount(0);
    },
    [emitStreamingPendingCount],
  );

  const syncStreamingChunksRef = useRef<(allowLaunch: boolean) => void>(() => {});

  const scheduleChunkStreamRetry = useCallback((retryAtMs: number) => {
    if (!viewportMountedRef.current || !Number.isFinite(retryAtMs)) return;
    if (streamRetryTimerRef.current !== null && streamRetryAtMsRef.current <= retryAtMs) return;
    if (streamRetryTimerRef.current !== null) {
      clearTimeout(streamRetryTimerRef.current);
      streamRetryTimerRef.current = null;
    }
    streamRetryAtMsRef.current = retryAtMs;
    const delayMs = Math.max(100, Math.ceil(retryAtMs - performance.now() + 60));
    streamRetryTimerRef.current = setTimeout(() => {
      streamRetryTimerRef.current = null;
      streamRetryAtMsRef.current = Infinity;
      if (!viewportMountedRef.current) return;
      syncStreamingChunksRef.current(true);
    }, delayMs);
  }, []);

  const scheduleDebouncedChunkSync = useCallback((delayMs: number) => {
    if (streamDebounceTimerRef.current !== null) {
      clearTimeout(streamDebounceTimerRef.current);
      streamDebounceTimerRef.current = null;
    }
    if (!viewportMountedRef.current) return;
    streamDebounceTimerRef.current = setTimeout(() => {
      streamDebounceTimerRef.current = null;
      if (!viewportMountedRef.current) return;
      syncStreamingChunksRef.current(true);
    }, delayMs);
  }, []);

  syncStreamingChunksRef.current = (allowLaunch: boolean) => {
    const p = streamParamsRef.current;
    const eng = engineRef.current;
    if (!viewportMountedRef.current || !eng || !p.contextKey || !p.projectId || !p.dimensionId || !p.center) {
      return;
    }

    const { cx: camCx, cz: camCz } = p.center;
    const radius = Math.max(4, Math.min(16, Math.round(p.radius)));
    const keepR = radius + 1;

    // 1. Build keepKeys (renderDistance + 1) and evict chunks outside it
    const keepKeys = new Set<string>();
    for (let dz = -keepR; dz <= keepR; dz++) {
      for (let dx = -keepR; dx <= keepR; dx++) {
        keepKeys.add(`${camCx + dx},${camCz + dz}`);
      }
    }
    for (const k of loadedChunksRef.current) {
      if (!keepKeys.has(k)) loadedChunksRef.current.delete(k);
    }
    eng.evictChunksOutside(keepKeys);

    // 2. Abort ONLY streams whose context changed or whose pending chunks are 100% evicted
    const activeStreams = activeChunkStreamsRef.current;
    for (const stream of Array.from(activeStreams)) {
      let keepStream = stream.contextKey === p.contextKey;
      if (keepStream) {
        let anyInRange = false;
        for (const k of stream.pendingKeys) {
          if (keepKeys.has(k)) {
            anyInRange = true;
            break;
          }
        }
        keepStream = anyInRange;
      }
      if (!keepStream) {
        stream.controller.abort();
        stream.pendingKeys.clear();
        stream.pendingCoords.clear();
        activeStreams.delete(stream);
      }
    }

    if (!allowLaunch) {
      emitStreamingPendingCount(computeUniquePendingChunks());
      return;
    }

    // 3. Collect surviving in-flight keys + retainChunks so daemon doesn't cancel them!
    const inFlightKeys = new Set<string>();
    const retainSeen = new Set<string>();
    const survivingRetain: { readonly cx: number; readonly cz: number }[] = [];
    for (const stream of activeStreams) {
      for (const [k, coord] of stream.pendingCoords) {
        inFlightKeys.add(k);
        if (keepKeys.has(k) && !retainSeen.has(k)) {
          retainSeen.add(k);
          survivingRetain.push(coord);
        }
      }
    }

    // 4. Collect missing chunks inside radius in spiral distance order (`dx*dx + dz*dz` ascending)
    const now = performance.now();
    const missing: { key: string; cx: number; cz: number; distSq: number }[] = [];
    let earliestRetryAt = Infinity;
    for (let dz = -radius; dz <= radius; dz++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const cx = camCx + dx;
        const cz = camCz + dz;
        const key = `${cx},${cz}`;
        if (loadedChunksRef.current.has(key) || inFlightKeys.has(key)) continue;
        const failUntil = failedChunksRef.current.get(key);
        if (failUntil !== undefined) {
          if (now < failUntil) {
            if (failUntil < earliestRetryAt) earliestRetryAt = failUntil;
            continue;
          }
          failedChunksRef.current.delete(key);
        }
        missing.push({ key, cx, cz, distSq: dx * dx + dz * dz });
      }
    }

    if (earliestRetryAt < Infinity) {
      scheduleChunkStreamRetry(earliestRetryAt);
    }

    if (missing.length === 0) {
      emitStreamingPendingCount(computeUniquePendingChunks());
      return;
    }

    if (activeStreams.size >= MAX_CONCURRENT_CHUNK_STREAMS) {
      streamDeferredRef.current = true;
      emitStreamingPendingCount(computeUniquePendingChunks());
      return;
    }

    missing.sort((a, b) => a.distSq - b.distSq);
    const hasOverflow = missing.length > MAX_CHUNKS_PER_STREAM;
    const batch = hasOverflow ? missing.slice(0, MAX_CHUNKS_PER_STREAM) : missing;
    const retainChunks = [
      ...survivingRetain,
      ...batch.map((item) => ({ cx: item.cx, cz: item.cz })),
    ];

    if (streamGenRef.current === 0) streamGenRef.current = 1;
    const reqGen = streamGenRef.current;
    const reqContextKey = p.contextKey;
    const controller = new AbortController();
    const pendingKeys = new Set<string>();
    const pendingCoords = new Map<string, { readonly cx: number; readonly cz: number }>();
    for (const item of batch) {
      pendingKeys.add(item.key);
      pendingCoords.set(item.key, { cx: item.cx, cz: item.cz });
    }

    const stream: ActiveChunkStream = {
      controller,
      contextKey: reqContextKey,
      generation: reqGen,
      pendingKeys,
      pendingCoords,
    };
    activeStreams.add(stream);
    emitStreamingPendingCount(computeUniquePendingChunks());

    void renoblockApi
      .streamWorldChunks3D(
        p.projectId,
        {
          dimensionId: p.dimensionId,
          mode: p.mode,
          hideFluids: p.hideFluids,
          includeUncommitted: true,
          generation: reqGen,
          retainChunks,
          chunks: batch.map((item) => ({
            cx: item.cx,
            cz: item.cz,
            priority: item.distSq,
          })),
        },
        {
          onChunk: (cx, cz, mesh) => {
            if (
              !viewportMountedRef.current ||
              controller.signal.aborted ||
              reqGen !== streamGenRef.current ||
              reqContextKey !== streamContextKeyRef.current
            ) {
              return;
            }
            const key = `${cx},${cz}`;
            stream.pendingKeys.delete(key);
            stream.pendingCoords.delete(key);
            for (const other of activeChunkStreamsRef.current) {
              if (other !== stream) {
                other.pendingKeys.delete(key);
                other.pendingCoords.delete(key);
              }
            }
            loadedChunksRef.current.add(key);
            failedChunksRef.current.delete(key);
            engineRef.current?.upsertChunkMesh(mesh);
            emitStreamingPendingCount(computeUniquePendingChunks());
          },
          onChunkError: (cx, cz) => {
            if (
              !viewportMountedRef.current ||
              controller.signal.aborted ||
              reqGen !== streamGenRef.current ||
              reqContextKey !== streamContextKeyRef.current
            ) {
              return;
            }
            const key = `${cx},${cz}`;
            stream.pendingKeys.delete(key);
            stream.pendingCoords.delete(key);
            const retryUntil = performance.now() + CHUNK_FAILED_RETRY_MS;
            failedChunksRef.current.set(key, retryUntil);
            scheduleChunkStreamRetry(retryUntil);
            emitStreamingPendingCount(computeUniquePendingChunks());
          },
        },
        controller.signal,
      )
      .then(() => {
        if (!activeChunkStreamsRef.current.has(stream)) return;
        const hadUnfulfilled = stream.pendingKeys.size > 0;
        activeChunkStreamsRef.current.delete(stream);
        stream.pendingKeys.clear();
        stream.pendingCoords.clear();
        emitStreamingPendingCount(computeUniquePendingChunks());
        if (
          viewportMountedRef.current &&
          !controller.signal.aborted &&
          reqContextKey === streamContextKeyRef.current &&
          (streamDeferredRef.current || hasOverflow || hadUnfulfilled)
        ) {
          streamDeferredRef.current = false;
          scheduleDebouncedChunkSync(20);
        }
      })
      .catch(() => {
        if (!activeChunkStreamsRef.current.has(stream)) return;
        const wasAborted = controller.signal.aborted;
        if (!wasAborted && viewportMountedRef.current && stream.pendingKeys.size > 0) {
          const retryUntil = performance.now() + CHUNK_FAILED_RETRY_MS;
          for (const k of stream.pendingKeys) {
            failedChunksRef.current.set(k, retryUntil);
          }
          scheduleChunkStreamRetry(retryUntil);
        }
        activeChunkStreamsRef.current.delete(stream);
        stream.pendingKeys.clear();
        stream.pendingCoords.clear();
        emitStreamingPendingCount(computeUniquePendingChunks());
        if (
          viewportMountedRef.current &&
          !wasAborted &&
          reqContextKey === streamContextKeyRef.current &&
          streamDeferredRef.current
        ) {
          streamDeferredRef.current = false;
          scheduleDebouncedChunkSync(20);
        }
      });
  };

  // Context reset effect: clears all streamed chunks cleanly whenever project/dimension/mode/hideFluids/packs change
  useEffect(() => {
    viewportMountedRef.current = true;
    if (streamDebounceTimerRef.current !== null) {
      clearTimeout(streamDebounceTimerRef.current);
      streamDebounceTimerRef.current = null;
    }
    if (streamRetryTimerRef.current !== null) {
      clearTimeout(streamRetryTimerRef.current);
      streamRetryTimerRef.current = null;
    }
    streamRetryAtMsRef.current = Infinity;
    abortAllChunkStreams(true);
    streamGenRef.current += 1;
    streamContextKeyRef.current = streamContextKey;
    loadedChunksRef.current.clear();
    failedChunksRef.current.clear();
    engineRef.current?.clearChunkMeshes();
  }, [abortAllChunkStreams, streamContextKey]);

  // Cleanup all chunk streaming timers & active requests on unmount
  useEffect(() => {
    viewportMountedRef.current = true;
    return () => {
      viewportMountedRef.current = false;
      if (streamDebounceTimerRef.current !== null) {
        clearTimeout(streamDebounceTimerRef.current);
        streamDebounceTimerRef.current = null;
      }
      if (streamRetryTimerRef.current !== null) {
        clearTimeout(streamRetryTimerRef.current);
        streamRetryTimerRef.current = null;
      }
      if (pendingThrottleTimerRef.current !== null) {
        clearTimeout(pendingThrottleTimerRef.current);
        pendingThrottleTimerRef.current = null;
      }
      abortAllChunkStreams(false);
    };
  }, [abortAllChunkStreams]);

  // Incremental spiral trigger whenever streaming center chunk, atlas readiness, or 3D view distance changes
  useEffect(() => {
    if (!streamContextKey || !effectiveStreamCenter || !isChunkAtlasReady) return;
    if (loadedChunksRef.current.size === 0) {
      syncStreamingChunksRef.current(true);
    } else {
      // Evict out-of-range chunks immediately, debounce new chunk stream launch to avoid fly-sprint storms
      syncStreamingChunksRef.current(false);
      scheduleDebouncedChunkSync(CHUNK_STREAM_DEBOUNCE_MS);
    }
  }, [
    effectiveStreamCenter?.cx,
    effectiveStreamCenter?.cz,
    isChunkAtlasReady,
    scheduleDebouncedChunkSync,
    streamContextKey,
    wb.world3dRadiusChunks,
  ]);

  // Push reactive render settings to engine at 0ms cost
  useEffect(() => {
    engineRef.current?.updateSettings(buildSettings());
  }, [
    effectiveColorMode,
    reducedMotion,
    themeConfig.renderQuality,
    themeConfig.skyGradient,
    themeConfig.smoothDayLight,
    wb.toolMode,
    wb.selectionSubMode,
    wb.draftPurpose,
    wb.cameraMode,
    wb.showBaseOnly,
    hasCurrent,
    wb.curtainEnabled,
    wb.curtainRatio,
    wb.diffEnabled,
    wb.nightMixTarget,
    wb.nightTemp,
    wb.showLocks,
    wb.showDarkSpots,
    wb.showEntities,
    wb.showZoneRules,
    wb.showAnnotations,
    wb.clipMin,
    wb.clipMax,
    zoneRules,
    annotations,
    wb.hoveredRuleId,
    wb.selectedRuleId,
    wb.hoveredAnnotationId,
    wb.selectedAnnotationId,
    wb.focusBounds,
    wb.highlightedGroupBounds,
    wb.boxCornerA,
    wb.boxDraft,
    wb.lockedBoxFace,
    wb.pickedInfo,
  ]);

  // Split Effect A: Fetch immutable `base` slot ONLY when project/renderMode/hideFluids/baseRevision changes!
  const prevLoadedProjectRef = useRef<string | null>(null);
  useEffect(() => {
    const seq = ++baseReqSeqRef.current;
    if (!projectId || !engineRef.current) {
      setBaseLoading(false);
      return;
    }
    const ac = new AbortController();
    const isNewProject = prevLoadedProjectRef.current !== projectId;
    prevLoadedProjectRef.current = projectId;
    setBaseLoading(true);

    (async () => {
      try {
        const eng = engineRef.current;
        if (!eng) return;
        const basePack = await renoblockApi.fetchBinaryScene(
          projectId,
          { target: "base", mode: wb.renderMode, hideFluids: wb.hideFluids },
          ac.signal,
        );
        if (ac.signal.aborted || seq !== baseReqSeqRef.current) return;
        eng.setSceneSlot("base", basePack.scene, basePack.atlasBitmap, isNewProject);
      } catch (err) {
        if (!ac.signal.aborted && seq === baseReqSeqRef.current) {
          wb.showBlockingError("原版 3D 场景加载失败", err);
        }
      } finally {
        if (seq === baseReqSeqRef.current) setBaseLoading(false);
      }
    })();

    return () => {
      ac.abort();
    };
  }, [projectId, wb.renderMode, wb.hideFluids, wb.baseSceneRevisionTick]);

  // Split Effect B: Fetch `current` / historical `iter` slot independently (monotonically guarded so loading NEVER gets stuck!)
  useEffect(() => {
    const seq = ++currentReqSeqRef.current;
    if (!projectId || !engineRef.current) {
      setCurrentLoading(false);
      return;
    }
    if (!hasCurrent) {
      engineRef.current.clearCurrentSlot();
      setSceneStats(null);
      setCurrentLoading(false);
      return;
    }
    const ac = new AbortController();
    setCurrentLoading(true);

    (async () => {
      try {
        const eng = engineRef.current;
        if (!eng) return;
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
        if (ac.signal.aborted || seq !== currentReqSeqRef.current) return;
        eng.setSceneSlot("current", curPack.scene, curPack.atlasBitmap, false);
        setSceneStats({
          changed: curPack.scene.header.diffChangedBlocks,
          removed: curPack.scene.header.diffRemovedBlocks,
        });
      } catch (err) {
        if (!ac.signal.aborted && seq === currentReqSeqRef.current) {
          wb.showBlockingError("翻新 3D 场景加载失败", err);
        }
      } finally {
        if (seq === currentReqSeqRef.current) setCurrentLoading(false);
      }
    })();

    return () => {
      ac.abort();
    };
  }, [projectId, hasCurrent, wb.renderMode, wb.hideFluids, wb.previewIter, wb.sceneRevisionTick]);

  // 2D Screen Box & Freehand Lasso pointer drag handlers (Mode A — zero camera rotations!)
  const onViewportPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!is2DSelectReady) return;
    if (e.button !== 0 || e.shiftKey || e.altKey) return;
    if (e.target !== canvasRef.current) return;
    const wrap = wrapRef.current;
    if (!wrap) return;
    const rect = wrap.getBoundingClientRect();
    const startX = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
    const startY = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
    const mode = wbRef.current.selectionSubMode;
    const initial: Overlay2DStroke =
      mode === "lasso"
        ? { kind: "lasso", points: [{ x: startX, y: startY }] }
        : { kind: "rect", x0: startX, y0: startY, x1: startX, y1: startY };

    stroke2DCleanupRef.current?.();
    stroke2DRef.current = initial;
    setStroke2D(initial);

    const onMove = (mv: PointerEvent) => {
      const r = wrap.getBoundingClientRect();
      const lx = Math.max(0, Math.min(r.width, mv.clientX - r.left));
      const ly = Math.max(0, Math.min(r.height, mv.clientY - r.top));
      const prev = stroke2DRef.current;
      if (!prev) return;
      if (prev.kind === "rect") {
        const next: Overlay2DStroke = { kind: "rect", x0: prev.x0, y0: prev.y0, x1: lx, y1: ly };
        stroke2DRef.current = next;
        setStroke2D(next);
      } else {
        const last = prev.points[prev.points.length - 1];
        if (!last || Math.hypot(lx - last.x, ly - last.y) >= 4) {
          const next: Overlay2DStroke = { kind: "lasso", points: [...prev.points, { x: lx, y: ly }] };
          stroke2DRef.current = next;
          setStroke2D(next);
        }
      }
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      stroke2DCleanupRef.current = null;
    };

    const onCancel = () => {
      cleanup();
      stroke2DRef.current = null;
      setStroke2D(null);
    };

    const onUp = (up: PointerEvent) => {
      cleanup();
      const finished = stroke2DRef.current;
      stroke2DRef.current = null;
      setStroke2D(null);
      const eng = engineRef.current;
      const cur = wbRef.current;
      if (!finished || !eng) return;
      const r = wrap.getBoundingClientRect();
      const purpose: "rule" | "annotation" = cur.toolMode === "annotate" ? "annotation" : "rule";

      if (finished.kind === "rect") {
        const spanW = Math.abs(finished.x1 - finished.x0);
        const spanH = Math.abs(finished.y1 - finished.y0);
        if (spanW < 6 && spanH < 6) {
          const single = eng.pickVoxelAtScreen(up.clientX, up.clientY);
          if (single) {
            const p = single.hit.baseCoord;
            const b: Bounds3 = { min: { ...p }, max: { ...p } };
            const dirs: BoxFace[] = [];
            if (single.hit.normal.x > 0.5) dirs.push("-x");
            else if (single.hit.normal.x < -0.5) dirs.push("+x");
            else if (single.hit.normal.y > 0.5) dirs.push("-y");
            else if (single.hit.normal.y < -0.5) dirs.push("+y");
            else if (single.hit.normal.z > 0.5) dirs.push("-z");
            else if (single.hit.normal.z < -0.5) dirs.push("+z");
            cur.applySurfaceSelection(b, dirs, purpose);
          } else {
            cur.pushToast("info", "按住左键在建筑表面拖出矩形即可快速选区");
          }
          return;
        }
        const sampled = eng.sampleScreenRectVoxels({
          x0: r.left + finished.x0,
          y0: r.top + finished.y0,
          x1: r.left + finished.x1,
          y1: r.top + finished.y1,
        });
        if (!sampled) {
          cur.pushToast("info", "框选范围内未命中建筑方块", "请拖动框选建筑表面重试（按住 Alt+左键 可旋转视角）");
          return;
        }
        cur.applySurfaceSelection(sampled.bounds, sampled.depthDirs, purpose);
        const sx = sampled.bounds.max.x - sampled.bounds.min.x + 1;
        const sy = sampled.bounds.max.y - sampled.bounds.min.y + 1;
        const sz = sampled.bounds.max.z - sampled.bounds.min.z + 1;
        cur.pushToast(
          "info",
          `已捕获 ${sx}×${sy}×${sz} 格区域`,
          `命中表层 ${sampled.hitCount} 处方块，可点「+2 格 / +4 格」加厚或直接拖拉选框面`,
        );
      } else {
        if (finished.points.length < 3) {
          cur.pushToast("info", "按住左键在建筑表面画圈即可套索选区");
          return;
        }
        const clientPts = finished.points.map((pt) => ({ x: r.left + pt.x, y: r.top + pt.y }));
        const sampled = eng.sampleScreenLassoVoxels(clientPts);
        if (!sampled) {
          cur.pushToast("info", "套索范围内未命中建筑方块", "请圈选建筑表面重试（按住 Alt+左键 可旋转视角）");
          return;
        }
        cur.applySurfaceSelection(sampled.bounds, sampled.depthDirs, purpose);
        const sx = sampled.bounds.max.x - sampled.bounds.min.x + 1;
        const sy = sampled.bounds.max.y - sampled.bounds.min.y + 1;
        const sz = sampled.bounds.max.z - sampled.bounds.min.z + 1;
        cur.pushToast(
          "info",
          `套索已捕获 ${sx}×${sy}×${sz} 格区域`,
          `命中表层 ${sampled.hitCount} 处方块，可点「+2 格 / +4 格」加厚或直接拖拉选框面`,
        );
      }
    };

    stroke2DCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };

  // Curtain drag + keyboard slider handler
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
  const onCurtainKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      wb.setCurtainRatio((r) => Math.max(0.05, r - 0.04));
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      wb.setCurtainRatio((r) => Math.min(0.95, r + 0.04));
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

  const afterLabel = wb.previewIter !== null && wb.previewIter > 0 ? `版本 #${wb.previewIter}` : t("hud.after");
  const isShowingAfter = hasCurrent && !wb.curtainEnabled && !wb.showBaseOnly;
  const isShowingBefore = hasCurrent && !wb.curtainEnabled && wb.showBaseOnly;
  const isSceneLoading = baseLoading || currentLoading || wb.detailLoading;
  const world3dSideChunks = 2 * wb.world3dRadiusChunks + 1;
  const showStreamingChunksPill = worldStreamingActive && !isSceneLoading && streamingChunksPending > 0;
  const displayStreamingPending =
    streamingChunksPending > 0 ? streamingChunksPending : lastNonZeroStreamingPendingRef.current;

  const nightTempLabel =
    wb.nightTemp < -0.25 ? "冷白" : wb.nightTemp > 0.25 ? "暖黄" : "标准";

  const overlayButtons = (
    <>
      <Tooltip content="即时预览：隐藏水与岩浆，清晰查看水下玻璃与结构（不影响蓝图）" relationship="description">
        <Button
          size="small"
          appearance={wb.hideFluids ? "primary" : "subtle"}
          icon={<DropRegular />}
          onClick={() => wb.setHideFluids((v) => !v)}
        >
          {t("hud.hideFluids")}
        </Button>
      </Tooltip>
      <Popover trapFocus={false} positioning="below-end">
        <div className="rb-row" style={{ gap: 1 }}>
          <Tooltip content="即时预览：切换日间自然光与夜景灯光（快捷键 N）" relationship="description">
            <Button
              size="small"
              appearance={wb.nightMixTarget > 0.5 ? "primary" : "subtle"}
              icon={wb.nightMixTarget > 0.5 ? <WeatherMoonRegular /> : <WeatherSunnyRegular />}
              onClick={() => wb.setNightMixTarget((v) => (v > 0.5 ? 0 : 1))}
            >
              {wb.nightMixTarget > 0.5 ? `夜景 · ${nightTempLabel}` : t("hud.day")}
            </Button>
          </Tooltip>
          <PopoverTrigger disableButtonEnhancement>
            <Tooltip content="调节夜景强度与光源色温（冷白 / 标准 / 暖黄）" relationship="label">
              <Button
                size="small"
                appearance="subtle"
                icon={<ChevronDownRegular />}
                aria-label="调节夜景强度与色温"
                style={{ minWidth: 22, padding: "0 2px" }}
              />
            </Tooltip>
          </PopoverTrigger>
        </div>
        <PopoverSurface style={{ padding: "10px 12px", width: 256, display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "grid", gridTemplateColumns: "56px 1fr 38px", alignItems: "center", gap: 6 }}>
            <Caption1 style={{ fontWeight: 600 }}>夜景强度</Caption1>
            <Slider
              size="small"
              min={0}
              max={100}
              aria-label="夜景混合强度"
              value={Math.round(wb.nightMixTarget * 100)}
              onChange={(_, d) => wb.setNightMixTarget(d.value / 100)}
            />
            <span className="rb-mono">{Math.round(wb.nightMixTarget * 100)}%</span>
          </div>
          <Divider />
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div className="rb-row-between">
              <Caption1 style={{ fontWeight: 600 }}>夜景光源色温</Caption1>
              <div className="rb-row" style={{ gap: 3 }}>
                {(
                  [
                    [-0.75, "冷"],
                    [0, "正常"],
                    [0.75, "暖"],
                  ] as const
                ).map(([val, lbl]) => {
                  const active =
                    val < 0 ? wb.nightTemp < -0.3 : val > 0 ? wb.nightTemp > 0.3 : Math.abs(wb.nightTemp) <= 0.3;
                  return (
                    <Button
                      key={lbl}
                      size="small"
                      appearance={active ? "primary" : "outline"}
                      style={{ minWidth: 38, padding: "0 6px" }}
                      onClick={() => {
                        wb.setNightTemp(val);
                        if (wb.nightMixTarget < 0.2) wb.setNightMixTarget(1);
                      }}
                    >
                      {lbl}
                    </Button>
                  );
                })}
              </div>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "24px 1fr 24px", alignItems: "center", gap: 6 }}>
              <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>冷</Caption1>
              <Slider
                size="small"
                min={-100}
                max={100}
                aria-label="夜景光源色温微调"
                value={Math.round(wb.nightTemp * 100)}
                onChange={(_, d) => {
                  wb.setNightTemp(d.value / 100);
                  if (wb.nightMixTarget < 0.2) wb.setNightMixTarget(1);
                }}
              />
              <Caption1 style={{ color: "var(--colorNeutralForeground3)", textAlign: "right" }}>暖</Caption1>
            </div>
          </div>
        </PopoverSurface>
      </Popover>
      <Tooltip content="只读查看：透视显示红/橙/黄物理保护锁（快捷键 L，不修改建筑）" relationship="description">
        <Button
          size="small"
          appearance={wb.showLocks ? "primary" : "subtle"}
          icon={<LockClosedRegular />}
          onClick={() => wb.setShowLocks((v) => !v)}
        >
          {t("hud.locks")}
        </Button>
      </Tooltip>
      <Tooltip
        content={
          isCreative
            ? "创造模式光影参考：标出光照不足的偏暗位置（快捷键 M，创造下不强制防刷怪）"
            : "只读查看：标出光照不足、生存模式可能刷怪的暗点（快捷键 M）"
        }
        relationship="description"
      >
        <Button
          size="small"
          appearance={wb.showDarkSpots ? "primary" : "subtle"}
          icon={<FlashlightRegular />}
          onClick={() => wb.setShowDarkSpots((v) => !v)}
        >
          {isCreative ? "暗区参考" : t("hud.darkSpots")}
        </Button>
      </Tooltip>
      <Tooltip content="只读查看：显示或隐藏挂画、展示框、潜影盒与生物保护框" relationship="description">
        <Button
          size="small"
          appearance={wb.showEntities ? "primary" : "subtle"}
          icon={<PersonBoardRegular />}
          onClick={() => wb.setShowEntities((v) => !v)}
        >
          {t("hud.entities")}
        </Button>
      </Tooltip>
      {zoneRules.length > 0 && (
        <Tooltip content="显示或隐藏 3D 区域规则框（点击画面里的框可直接查看/编辑规则）" relationship="description">
          <Button
            size="small"
            appearance={wb.showZoneRules ? "primary" : "subtle"}
            icon={<BorderAllRegular />}
            onClick={() => wb.setShowZoneRules((v) => !v)}
          >
            {t("hud.zones")} ({zoneRules.length})
          </Button>
        </Tooltip>
      )}
      {annotations.length > 0 && (
        <Tooltip content="显示或隐藏 3D 琥珀色审阅批注框（点击可直接查看或编辑批注）" relationship="description">
          <Button
            size="small"
            appearance={wb.showAnnotations ? "primary" : "subtle"}
            icon={<CommentNoteRegular />}
            onClick={() => wb.setShowAnnotations((v) => !v)}
          >
            批注 ({annotations.length})
          </Button>
        </Tooltip>
      )}
    </>
  );

  const renderModeButtons = (
    <>
      <Tooltip content="正常贴图材质视图（自动叠加已启用的全局资源包）" relationship="description">
        <Button
          size="small"
          appearance={wb.renderMode === "textured" ? "primary" : "subtle"}
          onClick={() => wb.setRenderMode("textured")}
        >
          {t("hud.textured")}
        </Button>
      </Tooltip>
      <Tooltip content="隐藏泥土、草地、树木与植被，专注查看建筑本体" relationship="description">
        <Button
          size="small"
          appearance={wb.renderMode === "manmade" ? "primary" : "subtle"}
          onClick={() => wb.setRenderMode("manmade")}
        >
          {t("hud.manmade")}
        </Button>
      </Tooltip>
      <Tooltip content="去贴图纯色结构视图，一眼审视屋顶轮廓与体块比例" relationship="description">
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

  const displayPickedInfo = wb.pickedInfo ?? lastPickedInfoRef.current;
  const displayBoxCornerA = wb.boxCornerA ?? lastBoxCornerARef.current;
  const displayBoxDraft = wb.boxDraft ?? lastBoxDraftRef.current;
  const displayEditingRuleId = wb.boxDraft ? wb.editingRuleId : lastEditingRuleIdRef.current;
  const displayEditingAnnotationId = wb.boxDraft ? wb.editingAnnotationId : lastEditingAnnotationIdRef.current;
  const displayDraftPurpose = wb.boxDraft ? wb.draftPurpose : lastDraftPurposeRef.current;
  const displayHasSurfaceBase = wb.boxDraft ? wb.surfaceBaseBounds !== null : lastHasSurfaceBaseRef.current;
  const pickedLockInfo = displayPickedInfo ? formatLockLevel(displayPickedInfo.lock.level) : null;
  const nonDefaultLayersCount =
    (wb.hideFluids ? 1 : 0) +
    (wb.showLocks ? 1 : 0) +
    (wb.showDarkSpots ? 1 : 0) +
    (wb.nightMixTarget > 0.5 ? 1 : 0) +
    (!wb.showEntities ? 1 : 0) +
    (zoneRules.length > 0 && !wb.showZoneRules ? 1 : 0) +
    (annotations.length > 0 && !wb.showAnnotations ? 1 : 0) +
    (wb.renderMode !== "textured" ? 1 : 0);

  const canvasCursor =
    wb.cameraMode === "fly"
      ? wb.flyPointerLocked
        ? "none"
        : "crosshair"
      : draggingBoxFace
        ? "grabbing"
        : wb.boxDraft && wb.hoveredBoxFace
          ? wb.hoveredBoxFace === "+y" || wb.hoveredBoxFace === "-y"
            ? "ns-resize"
            : "ew-resize"
          : hoveredRuleObj || hoveredAnnObj
            ? "pointer"
            : isRegionTool && !wb.boxDraft
              ? "crosshair"
              : wb.toolMode === "eyedropper"
                ? "cell"
                : "grab";

  const isAmberStroke = wb.toolMode === "annotate";
  const strokeColor = isAmberStroke ? "#d97706" : "#0f6cbd";
  const strokeFill = isAmberStroke ? "rgba(245, 158, 11, 0.16)" : "rgba(15, 108, 189, 0.14)";

  return (
    <div ref={wrapRef} className="rb-viewport-wrap" onPointerDown={onViewportPointerDown}>
      <canvas
        ref={canvasRef}
        className="rb-canvas"
        aria-label="3D 建筑交互画布：轨道态左键旋转右键平移；按 F 切换游戏内 WASD 自由漫游"
        style={{ cursor: canvasCursor }}
      />

      {/* Mode A: Translucent 2D SVG Screen-Box / Freehand Lasso Overlay */}
      {stroke2D && (
        <svg className="rb-select-overlay" aria-hidden="true">
          {stroke2D.kind === "rect" ? (
            <>
              <rect
                x={Math.min(stroke2D.x0, stroke2D.x1)}
                y={Math.min(stroke2D.y0, stroke2D.y1)}
                width={Math.abs(stroke2D.x1 - stroke2D.x0)}
                height={Math.abs(stroke2D.y1 - stroke2D.y0)}
                rx={3}
                fill={strokeFill}
                stroke={strokeColor}
                strokeWidth={2}
                strokeDasharray="6 3"
              />
            </>
          ) : (
            stroke2D.points.length >= 2 && (
              <polygon
                points={stroke2D.points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}
                fill={strokeFill}
                stroke={strokeColor}
                strokeWidth={2}
                strokeLinejoin="round"
                strokeDasharray="6 3"
              />
            )
          )}
        </svg>
      )}

      {/* Free-Fly center crosshair when Pointer Lock is active */}
      {wb.cameraMode === "fly" && wb.flyPointerLocked && <div className="rb-fly-crosshair" aria-hidden="true" />}

      {/* Top-center X-Ray Focus pill with smooth enter & exit motion (outer slot handles centering so HudPop transform never clashes!) */}
      <div className="rb-viewport-banner-slot">
        <HudPop visible={wb.focusBounds !== null} unmountOnExit>
          <div className="rb-hud rb-viewport-banner" role="status">
            <EyeRegular fontSize={15} style={{ color: "var(--colorBrandForeground1)", flexShrink: 0 }} />
            <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              <strong>透视聚焦</strong>：{wb.focusLabel ?? lastFocusLabelRef.current}（周边方块已淡化）
            </span>
            <Button
              size="small"
              appearance="primary"
              style={{ whiteSpace: "nowrap", flexShrink: 0 }}
              onClick={() => wb.clearXrayFocus()}
            >
              退出透视 (Esc)
            </Button>
          </div>
        </HudPop>
      </div>

      {/* Floating hover tag when pointing at any 3D ZoneIntentRule box in browse mode! */}
      {hoveredRuleObj && ruleHoverTip && !wb.boxDraft && (
        <div
          className="rb-hud rb-rule-float-tag"
          style={{
            left: Math.min(window.innerWidth - 275, ruleHoverTip.x + 14),
            top: Math.max(54, Math.min(window.innerHeight - 150, ruleHoverTip.y - 12)),
          }}
        >
          <div className="rb-row-between" style={{ gap: 6 }}>
            <strong style={{ fontSize: 12.5 }}>{hoveredRuleObj.label ?? hoveredRuleObj.id}</strong>
            <span className="rb-timing-tag ai">
              {isAiRegisteredRule(hoveredRuleObj.note) ? "AI 自动保护" : "手动框选"}
            </span>
          </div>
          <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
            权限：{RULE_INTENSITY_SHORT[hoveredRuleObj.intensity]}
          </Caption1>
          {hoveredRuleObj.note && (
            <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>{formatRuleNote(hoveredRuleObj.note)}</Caption1>
          )}
          <Caption1 style={{ color: "var(--colorBrandForeground1)", fontWeight: 600 }}>
            点击此框查看或编辑规则
          </Caption1>
        </div>
      )}

      {/* Floating hover tag when pointing at any 3D ZoneAnnotation sticky-note box in browse mode! */}
      {hoveredAnnObj && annHoverTip && !wb.boxDraft && !hoveredRuleObj && (
        <div
          className="rb-hud rb-rule-float-tag"
          style={{
            borderColor: "var(--colorPaletteMarigoldBorderActive)",
            left: Math.min(window.innerWidth - 275, annHoverTip.x + 14),
            top: Math.max(54, Math.min(window.innerHeight - 150, annHoverTip.y - 12)),
          }}
        >
          <div className="rb-row-between" style={{ gap: 6 }}>
            <strong style={{ fontSize: 12.5 }}>{hoveredAnnObj.label ?? "审阅批注"}</strong>
            <span className="rb-ann-tag-badge">批注便签</span>
          </div>
          {hoveredAnnObj.quickTags && hoveredAnnObj.quickTags.length > 0 && (
            <div className="rb-row" style={{ flexWrap: "wrap", gap: 3 }}>
              {hoveredAnnObj.quickTags.slice(0, 3).map((tag) => (
                <span key={tag} className="rb-ann-tag-badge">
                  {tag}
                </span>
              ))}
            </div>
          )}
          <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>{hoveredAnnObj.comment}</Caption1>
          <Caption1 style={{ color: "var(--colorPaletteMarigoldForeground2)", fontWeight: 600 }}>
            点击此框查看或编辑批注
          </Caption1>
        </div>
      )}

      {/* Split Curtain interactive divider (z-index 8/9: cleanly BELOW all corner HUDs at z-index 14!) */}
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
            <div
              className="rb-curtain-handle"
              role="slider"
              tabIndex={0}
              aria-label="原版与翻新同屏拉帘分隔线"
              aria-valuemin={5}
              aria-valuemax={95}
              aria-valuenow={Math.round(wb.curtainRatio * 100)}
              onKeyDown={onCurtainKeyDown}
              title="左右拖动或按方向键对比原版与翻新"
            >
              <ArrowBidirectionalLeftRightRegular fontSize={16} />
            </div>
          </div>
        </>
      )}

      {/* TOP-LEFT HUD: [1/2/3/4] Tool Mode Capsule + Sub-Mode Pills + Draft Card + Picked Block Card */}
      <div className="rb-hud-top-left">
        <div className="rb-hud rb-hud-bar" role="toolbar" aria-label="3D 交互工具模式">
          <Tooltip content="浏览模式（快捷键 1）：点击方块查名称与保护锁；点击 3D 框直接编辑" relationship="description">
            <Button
              size="small"
              appearance={wb.toolMode === "browse" ? "primary" : "subtle"}
              icon={<CursorRegular />}
              onClick={() => wb.setToolMode("browse")}
            >
              1 浏览
            </Button>
          </Tooltip>
          <Tooltip content="区域规则模式（快捷键 2）：框选 3D 区域添加锁定、改造强度或解锁装饰红石" relationship="description">
            <Button
              size="small"
              appearance={wb.toolMode === "box" ? "primary" : "subtle"}
              icon={<SelectObjectRegular />}
              onClick={() => wb.setToolMode("box")}
            >
              2 区域规则
            </Button>
          </Tooltip>
          <Tooltip content="吸管禁材模式（快捷键 3）：点击建筑上任意方块，禁止 AI 在翻新中使用它" relationship="description">
            <Button
              size="small"
              appearance={wb.toolMode === "eyedropper" ? "primary" : "subtle"}
              icon={<EyedropperRegular />}
              onClick={() => wb.setToolMode("eyedropper")}
            >
              3 吸管禁材
            </Button>
          </Tooltip>
          <Tooltip content="批注模式（快捷键 4）：一笔框选立面或构件，贴上轻便中文审阅意见（不影响保护锁）" relationship="description">
            <Button
              size="small"
              appearance={wb.toolMode === "annotate" ? "primary" : "subtle"}
              icon={<CommentNoteRegular />}
              onClick={() => wb.setToolMode("annotate")}
            >
              4 批注
            </Button>
          </Tooltip>
          {worldStreamingActive && (
            <>
              <span
                aria-hidden="true"
                style={{
                  width: 1,
                  height: 18,
                  background: "var(--colorNeutralStroke1)",
                  margin: "0 4px",
                  flexShrink: 0,
                  opacity: 0.7,
                }}
              />
              <Popover
                open={radiusPopoverOpen}
                onOpenChange={(_, d) => setRadiusPopoverOpen(d.open)}
                trapFocus={false}
                positioning="below-start"
              >
                <PopoverTrigger disableButtonEnhancement>
                  <Tooltip
                    content={`3D 存档视距：当前流式加载 ${world3dSideChunks}×${world3dSideChunks} 区块（${world3dSideChunks * 16}×${world3dSideChunks * 16} 格，全高度）`}
                    relationship="description"
                  >
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<CubeRegular />}
                      aria-label="选择 3D 存档视距"
                    >
                      {`3D 视距 ${world3dSideChunks}×${world3dSideChunks}`}
                    </Button>
                  </Tooltip>
                </PopoverTrigger>
                <PopoverSurface style={{ padding: "8px 10px", width: 224, display: "flex", flexDirection: "column", gap: 4 }}>
                  <Caption1 style={{ fontWeight: 600, padding: "2px 4px", color: "var(--colorNeutralForeground2)" }}>
                    3D 动态区块视距（随视角流式加载）
                  </Caption1>
                  {WORLD_3D_RADIUS_PRESETS.map((opt) => {
                    const side = 2 * opt.value + 1;
                    const active = wb.world3dRadiusChunks === opt.value;
                    return (
                      <Button
                        key={opt.value}
                        size="small"
                        appearance={active ? "primary" : "subtle"}
                        style={{ justifyContent: "space-between", width: "100%" }}
                        onClick={() => {
                          wb.setWorld3dRadiusChunks(opt.value);
                          setRadiusPopoverOpen(false);
                        }}
                      >
                        <span>{opt.label}</span>
                        <span
                          className="rb-mono"
                          style={{
                            fontSize: 11,
                            opacity: active ? 0.9 : 0.68,
                            marginLeft: 8,
                          }}
                        >
                          {`${side * 16}格`}
                        </span>
                      </Button>
                    );
                  })}
                </PopoverSurface>
              </Popover>
            </>
          )}
        </div>

        {/* Selection Sub-Mode Pills for BOTH 2 区域规则 and 4 批注 */}
        <HudPop visible={isRegionTool && wb.boxDraft === null} unmountOnExit>
          <div style={{ display: "flex", flexDirection: "column", gap: 5, maxWidth: "100%" }}>
            <div className="rb-hud rb-hud-bar" role="toolbar" aria-label="区域选区方式">
              <Tooltip content="屏幕框选：像 Photoshop 一样直接拖矩形抓取可见表层，无需转视角" relationship="description">
                <Button
                  size="small"
                  appearance={wb.selectionSubMode === "screen_box" ? "primary" : "subtle"}
                  icon={<SquareHintRegular />}
                  onClick={() => {
                    wb.setBoxCornerA(null);
                    wb.setSelectionSubMode("screen_box");
                  }}
                >
                  屏幕框选
                </Button>
              </Tooltip>
              <Tooltip content="自由套索：按住左键随手勾画轮廓，精准套取斜屋顶或不规则立面" relationship="description">
                <Button
                  size="small"
                  appearance={wb.selectionSubMode === "lasso" ? "primary" : "subtle"}
                  icon={<LassoRegular />}
                  onClick={() => {
                    wb.setBoxCornerA(null);
                    wb.setSelectionSubMode("lasso");
                  }}
                >
                  自由套索
                </Button>
              </Tooltip>
              <Tooltip content="智能吸选：按材质同类相连吸选（如整片玻璃窗/屋顶），或一键框选整间封闭舱室" relationship="description">
                <Button
                  size="small"
                  appearance={wb.selectionSubMode === "smart_flood" ? "primary" : "subtle"}
                  icon={<WandRegular />}
                  onClick={() => {
                    wb.setBoxCornerA(null);
                    wb.setSelectionSubMode("smart_flood");
                  }}
                >
                  智能吸选
                </Button>
              </Tooltip>
              <Tooltip content="两点盒选：依次点击两个对角方块精确定位 3D 立方体" relationship="description">
                <Button
                  size="small"
                  appearance={wb.selectionSubMode === "two_point" ? "primary" : "subtle"}
                  icon={<SelectObjectRegular />}
                  onClick={() => wb.setSelectionSubMode("two_point")}
                >
                  两点盒选
                </Button>
              </Tooltip>
            </div>
            {wb.selectionSubMode === "smart_flood" && (
              <div className="rb-hud rb-hud-bar" role="radiogroup" aria-label="智能吸选方式">
                <Button
                  size="small"
                  appearance={wb.smartSelectKind === "same_block" ? "primary" : "subtle"}
                  onClick={() => wb.setSmartSelectKind("same_block")}
                >
                  同类魔棒
                </Button>
                <Button
                  size="small"
                  appearance={wb.smartSelectKind === "room" ? "primary" : "subtle"}
                  onClick={() => wb.setSmartSelectKind("room")}
                >
                  整间舱室
                </Button>
              </div>
            )}
            {wb.boxCornerA === null && (
              <div className="rb-hud" style={{ padding: "5px 10px", fontSize: 12 }}>
                <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
                  {SUB_MODE_HINTS[wb.selectionSubMode]}
                </Caption1>
              </div>
            )}
          </div>
        </HudPop>

        <HudPop visible={wb.toolMode === "eyedropper" && wb.pickedInfo === null} unmountOnExit>
          <div className="rb-hud" style={{ padding: "5px 10px", fontSize: 12 }}>
            <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
              点击建筑上任意方块，即可一键加入或移出禁用材质清单
            </Caption1>
          </div>
        </HudPop>

        {/* Active box corner hint (retains last coord during 100ms exit animation -> zero empty white box!) */}
        <HudPop visible={wb.boxCornerA !== null} unmountOnExit>
          <div className="rb-hud" style={{ padding: "6px 10px", fontSize: 12 }}>
            <div className="rb-row-between">
              <span>
                起点已定：
                <span className="rb-mono">
                  ({displayBoxCornerA?.x}, {displayBoxCornerA?.y}, {displayBoxCornerA?.z})
                </span>
                ，请点对角方块
              </span>
              <Button
                size="small"
                appearance="subtle"
                icon={<DismissRegular />}
                aria-label="清除框选起点"
                onClick={() => {
                  wb.setBoxCornerA(null);
                  wb.setToolMode("browse");
                }}
              />
            </div>
          </div>
        </HudPop>

        {/* Active draft box bar: clean 2-row layout, NEVER clips or scrolls horizontally! */}
        <HudPop visible={wb.boxDraft !== null} unmountOnExit>
          <div className={`rb-hud rb-draft-card ${displayDraftPurpose === "annotation" ? "annotate" : ""}`}>
            <div className="rb-draft-header">
              <div className="rb-draft-title">
                <strong>
                  {displayDraftPurpose === "annotation"
                    ? displayEditingAnnotationId
                      ? "编辑批注选区"
                      : "批注选区草稿"
                    : displayEditingRuleId
                      ? "编辑区域选框"
                      : "规则选区草稿"}
                </strong>
                {displayBoxDraft && (
                  <Badge
                    size="small"
                    appearance="tint"
                    color={displayDraftPurpose === "annotation" ? "warning" : "brand"}
                    className="rb-mono"
                  >
                    {displayBoxDraft.max.x - displayBoxDraft.min.x + 1}×
                    {displayBoxDraft.max.y - displayBoxDraft.min.y + 1}×
                    {displayBoxDraft.max.z - displayBoxDraft.min.z + 1}
                  </Badge>
                )}
              </div>
              <div className="rb-draft-actions">
                <Button
                  size="small"
                  appearance="subtle"
                  onClick={() => {
                    const keepMode = displayDraftPurpose === "annotation" ? "annotate" : "box";
                    wb.clearSelectionDraft(false);
                    wb.setToolMode(keepMode);
                  }}
                >
                  重选
                </Button>
                <Button
                  size="small"
                  appearance="subtle"
                  onClick={() => wb.clearSelectionDraft(true)}
                >
                  清除
                </Button>
              </div>
            </div>
            <Caption1 style={{ color: "var(--colorNeutralForeground2)", lineHeight: 1.4 }}>
              点右侧保存后 AI 才可见 · 直接左键拖拉选框六面可推拉调大小
            </Caption1>
            {displayHasSurfaceBase && (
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
          </div>
        </HudPop>

        {/* Picked voxel quick card (retains content during 100ms HudPop exit so it NEVER collapses into an empty white pill!) */}
        <HudPop visible={wb.pickedInfo !== null} unmountOnExit>
          <div className="rb-hud" style={{ padding: "8px 10px", display: "flex", flexDirection: "column", gap: 4 }}>
            {displayPickedInfo && pickedLockInfo && (
              <>
                <div className="rb-row-between">
                  <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                    <strong style={{ fontSize: 13 }} title={displayPickedInfo.blockId ?? "minecraft:air"}>
                      {formatMcBlockName(displayPickedInfo.blockId)}
                    </strong>
                    <span className="rb-mono" style={{ fontSize: 11, color: "var(--colorNeutralForeground3)" }}>
                      {formatShortBlockId(displayPickedInfo.blockId)}
                    </span>
                  </div>
                  <div className="rb-row">
                    <Tooltip content={pickedLockInfo.hint} relationship="description">
                      <span className={`rb-lock-pill ${pickedLockInfo.tone}`}>{pickedLockInfo.label}</span>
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
                  坐标 ({displayPickedInfo.pos.x}, {displayPickedInfo.pos.y}, {displayPickedInfo.pos.z}) · 全图同类{" "}
                  {displayPickedInfo.sameBlockCount} 格
                  {!isCreative && displayPickedInfo.isInRecycleStock ? " · 原房可回收" : ""}
                </Caption1>
                {displayPickedInfo.lock.reason && (
                  <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                    保护原因：{formatLockReason(displayPickedInfo.lock.reason)}
                  </Caption1>
                )}
                {displayPickedInfo.blockId && displayPickedInfo.blockId !== "minecraft:air" && (
                  <div className="rb-row" style={{ marginTop: 2 }}>
                    <Tooltip content="加入禁用清单后，体检将立刻标红预警，并禁止下次 AI 使用" relationship="description">
                      <Button
                        size="small"
                        appearance={displayPickedInfo.isBanned ? "secondary" : "outline"}
                        icon={<ProhibitedRegular />}
                        onClick={() => {
                          if (!wb.pickedInfo?.blockId) return;
                          void wb.toggleBlockBan(wb.pickedInfo.blockId);
                        }}
                      >
                        {displayPickedInfo.isBanned ? "移出禁用清单" : "禁止 AI 使用此方块"}
                      </Button>
                    </Tooltip>
                  </div>
                )}
              </>
            )}
          </div>
        </HudPop>
      </div>

      {/* TOP-RIGHT HUD: Crisp 2-row wide layout + clean Popover on <=980px viewports */}
      <div className="rb-hud-top-right">
        <div className="rb-row" style={{ gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
          {hasCurrent && (
            <div className="rb-hud rb-hud-bar" role="toolbar" aria-label="版本对比控制">
              <Tooltip content="查看未修改的原版基准（轨道态按空格键切换）" relationship="label">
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
              </Tooltip>
              <Tooltip content={`查看${afterLabel}效果（轨道态按空格键切换）`} relationship="label">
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
              </Tooltip>
              <Tooltip content="同屏左右拉帘对比原版与翻新（快捷键 C）" relationship="label">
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
                    ? `未动方块灰化，高亮 ${sceneStats.changed} 格新增/替换块与 ${sceneStats.removed} 格拆除红框（快捷键 D）`
                    : "未动方块灰化，仅原色高亮本次改动方块（快捷键 D）"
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

          <div className="rb-hud rb-hud-bar rb-hud-wide-only" role="toolbar" aria-label="渲染视图模式">
            {renderModeButtons}
          </div>

          <div className="rb-hud rb-hud-bar rb-hud-narrow-only">
            <Popover trapFocus={false} positioning="below-end">
              <PopoverTrigger disableButtonEnhancement>
                <Button
                  size="small"
                  appearance={nonDefaultLayersCount > 0 ? "primary" : "subtle"}
                  icon={<OptionsRegular />}
                >
                  显示图层{nonDefaultLayersCount > 0 ? ` · ${nonDefaultLayersCount}` : ""}
                </Button>
              </PopoverTrigger>
              <PopoverSurface style={{ padding: 10, display: "flex", flexDirection: "column", gap: 8, maxWidth: 340 }}>
                <Caption1 style={{ fontWeight: 600 }}>叠加层与光影</Caption1>
                <div className="rb-row" style={{ flexWrap: "wrap" }}>{overlayButtons}</div>
                <Divider />
                <Caption1 style={{ fontWeight: 600 }}>渲染视图</Caption1>
                <div className="rb-row" style={{ flexWrap: "wrap" }}>{renderModeButtons}</div>
              </PopoverSurface>
            </Popover>
          </div>
        </div>

        <div className="rb-hud rb-hud-bar rb-hud-wide-only" role="toolbar" aria-label="叠加层与光影开关">
          {overlayButtons}
        </div>
      </div>

      {/* BOTTOM-LEFT HUD: Anchor-aware upward Cutaway drawer + tight-fit trigger button */}
      <div className="rb-hud-bottom-left">
        <HudPopUp visible={wb.cutawayOpen} unmountOnExit>
          <div
            className="rb-hud"
            style={{
              padding: "10px 12px",
              display: "flex",
              flexDirection: "column",
              gap: 8,
              maxHeight: "min(290px, 44cqh)",
              overflowY: "auto",
            }}
          >
            <div className="rb-row-between">
              <span style={{ fontSize: 12, fontWeight: 600 }}>楼层与剖切（切掉屋顶看室内，地板保持完整）</span>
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
                aria-label="高度顶切"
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
                aria-label="高度底切"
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
                aria-label="东西剖切"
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
                aria-label="南北剖切"
                min={lim.min.z}
                max={lim.max.z}
                value={wb.clipMax.z}
                onChange={(_, d) =>
                  wb.setClipMax({ ...wb.clipMax, z: Math.max(wb.clipMin.z, d.value) })
                }
              />
              <span className="rb-mono">{wb.clipMax.z}</span>
            </div>
          </div>
        </HudPopUp>

        <div className="rb-hud rb-hud-bar">
          <Tooltip
            content={wb.cutawayOpen ? "" : "即时预览：按楼层或三轴切开建筑查看室内结构与红石暗格（快捷键 X）"}
            relationship="description"
          >
            <Button
              size="small"
              appearance={wb.cutawayOpen || isClipped ? "primary" : "subtle"}
              icon={<CutRegular />}
              iconPosition="before"
              onClick={() => wb.setCutawayOpen((v) => !v)}
            >
              {t("hud.cutaway")}
              {isClipped ? ` (${wb.clipMin.y}~${wb.clipMax.y})` : ""}
              {wb.cutawayOpen ? <ChevronDownRegular style={{ marginLeft: 4 }} /> : <ChevronUpRegular style={{ marginLeft: 4 }} />}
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

      {/* Bottom-center non-displacing loading spinner with smooth fade-out */}
      <div className="rb-loading-pill-slot">
        <HudPop visible={isSceneLoading || showStreamingChunksPill} unmountOnExit>
          <div className="rb-hud rb-loading-pill" role="status">
            <Spinner size="tiny" />
            <Caption1>
              {isSceneLoading
                ? "正在更新 3D 场景…"
                : `流式加载 3D 区块 (${displayStreamingPending})…`}
            </Caption1>
          </div>
        </HudPop>
      </div>

      {/* BOTTOM-RIGHT HUD: Draggable 3D Axis Gizmo + Orbit/Free-Fly Switch + Camera Presets */}
      <div className="rb-hud-bottom-right">
        <AxisGizmo
          yaw={camAngles.yaw}
          pitch={camAngles.pitch}
          hasBoxDraft={wb.boxDraft !== null}
          activeFace={wb.hoveredBoxFace}
          lockedFace={wb.lockedBoxFace}
          onOrbitDrag={(dx, dy) => engineRef.current?.orbitByDelta(dx, dy)}
          onLookFromFace={(face: BoxFace) => {
            engineRef.current?.setCameraDirection(face);
          }}
          onToggleLockFace={(face: BoxFace) => wb.setLockedBoxFace((prev) => (prev === face ? null : face))}
          onHoverFace={(face: BoxFace | null) => wb.setHoveredBoxFace(face)}
          onNudgeFace={(face: BoxFace, delta: number) => wb.nudgeBoxDraftFace(face, delta)}
        />

        <div className="rb-hud rb-hud-bar" role="toolbar" aria-label="视角、漫游与缩放控制">
          <Tooltip
            content={
              wb.cameraMode === "fly"
                ? "当前为自由漫游（WASD 移动 · 双击 W 疾跑加速 · 空格/Shift 升降 · 滚轮调飞行速度），点击或按 F 切回轨道"
                : "切换到游戏内自由漫游（鼠标转视角 · WASD + 双击 W 加速 · 滚轮调速，快捷键 F）"
            }
            relationship="description"
          >
            <Button
              size="small"
              appearance={wb.cameraMode === "fly" ? "primary" : "subtle"}
              icon={<NavigationRegular />}
              style={{ whiteSpace: "nowrap" }}
              onClick={(e) => {
                (e.currentTarget as HTMLButtonElement).blur();
                wb.setCameraMode((m) => (m === "fly" ? "orbit" : "fly"));
              }}
            >
              {wb.cameraMode === "fly"
                ? wb.flySprinting
                  ? `疾跑中 · ${Math.round(wb.flySpeed * 1.85)}格/秒`
                  : `漫游中 · ${wb.flySpeed}格/秒`
                : "漫游"}
            </Button>
          </Tooltip>
          <Divider vertical style={{ height: 16, margin: "0 2px" }} />
          {(["isoSE", "isoSW", "isoNE", "isoNW", "top"] as const).map((preset) => (
            <Tooltip key={preset} content={`切换至${CAMERA_PRESET_LABELS[preset]}视角`} relationship="label">
              <Button
                size="small"
                appearance="subtle"
                onClick={() => {
                  engineRef.current?.setCameraPreset(preset);
                }}
              >
                {CAMERA_PRESET_LABELS[preset]}
              </Button>
            </Tooltip>
          ))}
          <Tooltip content="放大视角" relationship="label">
            <Button
              size="small"
              appearance="subtle"
              icon={<ZoomInRegular />}
              aria-label="放大视角"
              onClick={() => engineRef.current?.zoomByFactor(0.78)}
            />
          </Tooltip>
          <Tooltip content="缩小视角" relationship="label">
            <Button
              size="small"
              appearance="subtle"
              icon={<ZoomOutRegular />}
              aria-label="缩小视角"
              onClick={() => engineRef.current?.zoomByFactor(1.28)}
            />
          </Tooltip>
          <Tooltip content={`${t("hud.resetCam")}（快捷键 R）`} relationship="label">
            <Button
              size="small"
              appearance="subtle"
              icon={<ArrowCounterclockwiseRegular />}
              aria-label={t("hud.resetCam")}
              onClick={() => {
                engineRef.current?.resetCameraView();
              }}
            />
          </Tooltip>
        </div>
      </div>
    </div>
  );
}
