import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  Badge,
  Body1,
  Button,
  Caption1,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Divider,
  Input,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Slider,
  Spinner,
  Switch,
  Tooltip,
} from "@fluentui/react-components";
import {
  ArrowMaximizeRegular,
  ArrowUndoRegular,
  CheckmarkRegular,
  ChevronDownRegular,
  ChevronUpRegular,
  CubeRegular,
  CursorRegular,
  DismissRegular,
  EditRegular,
  EraserRegular,
  MyLocationRegular,
  SelectObjectRegular,
  ShieldCheckmarkRegular,
  WeatherMoonRegular,
  WeatherSunnyRegular,
  ZoomInRegular,
  ZoomOutRegular,
} from "@fluentui/react-icons";
import {
  parseChunkKey,
  WORLD_MAP_ELIG_EMPTY,
  WORLD_MAP_ELIG_GREEN,
  WORLD_MAP_ELIG_RED,
  WORLD_MAP_ELIG_YELLOW,
  type ChunkCoord,
  type ChunkScopeIsland,
  type DimensionId,
  type WorldMapRenderMode,
} from "@renoblock/contracts";
import {
  WorldMapEngine,
  type WorldMapBoundsXZ,
  type WorldMapCameraState,
  type WorldMapDragSelection,
  type WorldMapToolMode,
} from "../engine/worldMapEngine.js";
import { formatActorLabel } from "../i18n/mcLabels.js";
import type { WorkbenchController } from "../state/useWorkbench.js";
import { dprScaleForQuality, type ThemeConfig } from "../theme/themeConfig.js";
import { HudPop } from "./motion.js";

interface WorldMapCanvasProps {
  wb: WorkbenchController;
  themeConfig: ThemeConfig;
  effectiveColorMode: "light" | "dark";
  reducedMotion: boolean;
}

interface PendingEraseConflict {
  readonly dimensionId: DimensionId;
  readonly chunks: readonly ChunkCoord[];
  readonly affectedChunks: readonly ChunkCoord[];
  readonly affectedVoxelCount: number;
  readonly affectedGroupIds: readonly string[];
  readonly message: string;
}

const MAX_CHUNKS_PER_DRAG = 2048;

const WORLD_3D_RADIUS_PRESETS = [
  { value: 4, label: "9×9 区块 (半径4)", shortLabel: "9×9" },
  { value: 6, label: "13×13 推荐 (半径6)", shortLabel: "13×13" },
  { value: 8, label: "17×17 大视距 (半径8)", shortLabel: "17×17" },
  { value: 12, label: "25×25 超大 (半径12)", shortLabel: "25×25" },
  { value: 16, label: "33×33 极限 (半径16)", shortLabel: "33×33" },
] as const;

interface Preview3dCenter {
  readonly x: number;
  readonly z: number;
}

function formatDimensionTabLabel(dim: DimensionId): string {
  if (dim === "minecraft:overworld") return "主世界";
  if (dim === "minecraft:the_nether") return "下界";
  if (dim === "minecraft:the_end") return "末地";
  const colon = dim.indexOf(":");
  return colon >= 0 ? dim.slice(colon + 1) : dim;
}

function defaultModeForDimension(dim: DimensionId): WorldMapRenderMode {
  return dim === "minecraft:the_nether" ? "cave" : "surface";
}

function defaultCutYForRange(dim: DimensionId, yRange: readonly [number, number]): number {
  const [minY, maxY] = yRange;
  const preferred = dim === "minecraft:the_nether" ? 64 : 64;
  return Math.max(minY, Math.min(maxY, preferred));
}

function buildChunkRectList(sel: WorldMapDragSelection): ChunkCoord[] {
  const out: ChunkCoord[] = [];
  for (let cz = sel.minCz; cz <= sel.maxCz; cz++) {
    for (let cx = sel.minCx; cx <= sel.maxCx; cx++) {
      out.push({ cx, cz });
    }
  }
  return out;
}

export function WorldMapCanvas({
  wb,
  themeConfig,
  effectiveColorMode,
  reducedMotion,
}: WorldMapCanvasProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const glCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<WorldMapEngine | null>(null);

  const coordTextRef = useRef<HTMLSpanElement | null>(null);
  const zoomTextRef = useRef<HTMLSpanElement | null>(null);
  const loadingCountRef = useRef<number>(0);
  const loadingTextRef = useRef<HTMLSpanElement | null>(null);
  const spaceHeldRef = useRef(false);
  const [spaceCursor, setSpaceCursor] = useState(false);

  const [toolMode, setToolMode] = useState<WorldMapToolMode>("browse");
  const [renderMode, setRenderMode] = useState<WorldMapRenderMode>(() => {
    const saved = wb.activeProjectId
      ? wb.getSavedWorldMapMode(wb.activeProjectId, wb.worldMapDimension)
      : null;
    return saved?.mode ?? defaultModeForDimension(wb.worldMapDimension);
  });
  const [cutY, setCutY] = useState<number>(() => {
    const saved = wb.activeProjectId
      ? wb.getSavedWorldMapMode(wb.activeProjectId, wb.worldMapDimension)
      : null;
    return saved?.cutY ?? 64;
  });
  const [includeUncommitted, setIncludeUncommitted] = useState<boolean>(true);
  const [showEligibility, setShowEligibility] = useState<boolean>(false);
  const [scopeCardOpen, setScopeCardOpen] = useState<boolean>(true);
  const [isLoadingTiles, setIsLoadingTiles] = useState<boolean>(false);
  const [radiusPopoverOpen, setRadiusPopoverOpen] = useState<boolean>(false);
  const [preview3dCenter, setPreview3dCenter] = useState<Preview3dCenter | null>(null);
  const lastPreview3dCenterRef = useRef<Preview3dCenter | null>(null);
  if (preview3dCenter) lastPreview3dCenterRef.current = preview3dCenter;

  const [dragSelection, setDragSelection] = useState<WorldMapDragSelection | null>(null);
  const [hoverChunk, setHoverChunk] = useState<ChunkCoord | null>(null);
  const [editingIslandId, setEditingIslandId] = useState<string | null>(null);
  const [editingIslandLabel, setEditingIslandLabel] = useState<string>("");
  const [pendingEraseConflict, setPendingEraseConflict] = useState<PendingEraseConflict | null>(null);
  const lastEraseConflictRef = useRef<PendingEraseConflict | null>(null);
  if (pendingEraseConflict) lastEraseConflictRef.current = pendingEraseConflict;

  // Keep slice_y Y range alive for smooth HudPop exit animation
  const lastCutYRangeRef = useRef<readonly [number, number]>([-64, 319]);

  const wbRef = useRef(wb);
  wbRef.current = wb;
  const toolModeRef = useRef(toolMode);
  toolModeRef.current = toolMode;

  const projectId = wb.activeProjectId;
  const dimensionId = wb.worldMapDimension;
  const overviewResp = wb.worldMapOverview;
  const overview =
    overviewResp?.overview.dimensionId === dimensionId ? overviewResp.overview : null;
  const scope = overviewResp?.scope ?? wb.detail?.detail.worldScope ?? null;
  const dimScope = scope?.byDimension[dimensionId] ?? null;
  const islands = useMemo(
    () =>
      (overviewResp?.islands ?? wb.detail?.detail.worldIslands ?? []).filter(
        (isl) => isl.dimensionId === dimensionId,
      ),
    [dimensionId, overviewResp?.islands, wb.detail?.detail.worldIslands],
  );
  const activeWindow = overviewResp?.activeWindow ?? wb.detail?.detail.activeWindow ?? null;
  const deltaSummary =
    overviewResp?.deltaSummary?.dimensionId === dimensionId
      ? overviewResp.deltaSummary
      : wb.detail?.detail.worldDeltaSummary?.dimensionId === dimensionId
        ? wb.detail.detail.worldDeltaSummary
        : null;
  const hasUncommittedDeltas = Boolean(deltaSummary && deltaSummary.changedVoxelCount > 0);
  const yRange: readonly [number, number] =
    overview?.yRange ?? (dimensionId === "minecraft:overworld" ? [-64, 319] : [0, 255]);
  lastCutYRangeRef.current = yRange;

  const availableDimensions = useMemo<readonly DimensionId[]>(() => {
    if (overviewResp?.overview.availableDimensions && overviewResp.overview.availableDimensions.length > 0) {
      return overviewResp.overview.availableDimensions;
    }
    const src = wb.detail?.project.record.source;
    if (src?.mode === "whole_world_ref" && src.availableDimensions.length > 0) {
      return src.availableDimensions;
    }
    return [dimensionId];
  }, [dimensionId, overviewResp?.overview.availableDimensions, wb.detail?.project.record.source]);

  const pendingProposals = useMemo(
    () => dimScope?.aiLedger.pendingProposals.filter((p) => p.status === "pending") ?? [],
    [dimScope?.aiLedger.pendingProposals],
  );
  const playerChunkCount = dimScope?.playerChunks.length ?? 0;
  const aiChunkCount = dimScope?.aiAddedChunks.length ?? 0;
  const totalSelectedChunks = playerChunkCount + aiChunkCount;
  const scopeMode = scope?.mode ?? "strict";

  // Sync per-dimension render mode & cutY when dimension or project changes
  const lastModeSyncKeyRef = useRef<string>("");
  useEffect(() => {
    if (!projectId) return;
    const key = `${projectId}::${dimensionId}`;
    if (key === lastModeSyncKeyRef.current) return;
    lastModeSyncKeyRef.current = key;
    const saved = wb.getSavedWorldMapMode(projectId, dimensionId);
    if (saved) {
      setRenderMode(saved.mode);
      setCutY(Math.max(yRange[0], Math.min(yRange[1], saved.cutY)));
    } else {
      const defMode = defaultModeForDimension(dimensionId);
      const defY = defaultCutYForRange(dimensionId, yRange);
      setRenderMode(defMode);
      setCutY(defY);
      wb.saveWorldMapMode(projectId, dimensionId, defMode, defY);
    }
    setEditingIslandId(null);
  }, [dimensionId, projectId, wb, yRange]);

  const updateRenderMode = useCallback(
    (nextMode: WorldMapRenderMode) => {
      setRenderMode(nextMode);
      if (projectId) wb.saveWorldMapMode(projectId, dimensionId, nextMode, cutY);
    },
    [cutY, dimensionId, projectId, wb],
  );

  const updateCutY = useCallback(
    (nextY: number) => {
      const clamped = Math.max(yRange[0], Math.min(yRange[1], Math.trunc(nextY)));
      setCutY(clamped);
      if (projectId) wb.saveWorldMapMode(projectId, dimensionId, renderMode, clamped);
    },
    [dimensionId, projectId, renderMode, wb, yRange],
  );

  // Initialize WebGL2 2D WorldMapEngine once on mount
  const initializedCamKeyRef = useRef<string>("");
  useEffect(() => {
    const glCanvas = glCanvasRef.current;
    const overlayCanvas = overlayCanvasRef.current;
    if (!glCanvas || !overlayCanvas || !projectId) return;

    const savedCam = wbRef.current.getSavedWorldMapCamera(projectId, wbRef.current.worldMapDimension);
    const focus = wbRef.current.worldMapOverview?.overview.initialFocus;
    const initCam: WorldMapCameraState = savedCam ?? {
      centerX: focus?.x ?? 0,
      centerZ: focus?.z ?? 0,
      pxPerBlock: 1.5,
    };
    if (savedCam || focus) {
      initializedCamKeyRef.current = `${projectId}::${wbRef.current.worldMapDimension}`;
    }

    const engine = new WorldMapEngine(
      glCanvas,
      overlayCanvas,
      {
        projectId,
        dimensionId: wbRef.current.worldMapDimension,
        mode: renderMode,
        cutY,
        includeUncommitted,
        showEligibility,
        colorMode: effectiveColorMode,
        reducedMotion,
        dprScale: dprScaleForQuality(themeConfig.renderQuality),
        nightMixTarget: wbRef.current.nightMixTarget,
        nightTemp: wbRef.current.nightTemp,
        smoothDayLight: themeConfig.smoothDayLight,
        toolMode: toolModeRef.current,
        tileRevisionTick: wbRef.current.worldMapTileRevisionTick,
        packRevisionTick: wbRef.current.baseSceneRevisionTick,
      },
      initCam,
      {
        overview: wbRef.current.worldMapOverview?.overview ?? null,
        dimScope: wbRef.current.worldMapOverview?.scope.byDimension[wbRef.current.worldMapDimension] ?? null,
        islands: wbRef.current.worldMapOverview?.islands ?? [],
        activeWindow: wbRef.current.worldMapOverview?.activeWindow ?? null,
        dragSelection: null,
        hoverChunk: null,
      },
      {
        onCameraChange: (cam) => {
          const pid = wbRef.current.activeProjectId;
          const dim = wbRef.current.worldMapDimension;
          if (pid) wbRef.current.saveWorldMapCamera(pid, dim, cam);
          if (zoomTextRef.current) {
            zoomTextRef.current.textContent =
              cam.pxPerBlock >= 1 ? `${cam.pxPerBlock.toFixed(1)} px/格` : `${cam.pxPerBlock.toFixed(2)} px/格`;
          }
        },
        onLoadingCountChange: (count) => {
          loadingCountRef.current = count;
          if (count > 0 && loadingTextRef.current && !wbRef.current.worldMapOverviewLoading) {
            loadingTextRef.current.textContent = `正在解码地图瓦片 (${count})…`;
          }
          setIsLoadingTiles((prev) => (prev === (count > 0) ? prev : count > 0));
        },
      },
    );

    engineRef.current = engine;
    if (zoomTextRef.current) {
      zoomTextRef.current.textContent =
        initCam.pxPerBlock >= 1 ? `${initCam.pxPerBlock.toFixed(1)} px/格` : `${initCam.pxPerBlock.toFixed(2)} px/格`;
    }

    const ro = new ResizeObserver(() => engine.resize());
    ro.observe(glCanvas);

    return () => {
      ro.disconnect();
      engine.dispose();
      engineRef.current = null;
    };
    // Mount engine once per activeProjectId cleanly
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  // Restore saved camera or center on initialFocus whenever dimension / overview first loads
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine || !projectId) return;
    const key = `${projectId}::${dimensionId}`;
    if (initializedCamKeyRef.current === key) return;

    const savedCam = wb.getSavedWorldMapCamera(projectId, dimensionId);
    if (savedCam) {
      initializedCamKeyRef.current = key;
      engine.setCamera(savedCam, false);
      if (zoomTextRef.current) {
        zoomTextRef.current.textContent =
          savedCam.pxPerBlock >= 1
            ? `${savedCam.pxPerBlock.toFixed(1)} px/格`
            : `${savedCam.pxPerBlock.toFixed(2)} px/格`;
      }
      return;
    }

    if (overview && overview.dimensionId === dimensionId) {
      initializedCamKeyRef.current = key;
      const initCam: WorldMapCameraState = {
        centerX: overview.initialFocus.x,
        centerZ: overview.initialFocus.z,
        pxPerBlock: 1.5,
      };
      engine.setCamera(initCam, true);
    }
  }, [dimensionId, overview, projectId, wb]);

  // 3D -> 2D focus sync: when returning to 2D overview after flying in 3D, smoothly center 2D map there!
  const consumeLast3dWorldFocus = wb.consumeLast3dWorldFocus;
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine || !projectId || wb.worldViewMode !== "map2d") return;
    const focus3d = consumeLast3dWorldFocus(dimensionId);
    if (!focus3d) return;
    initializedCamKeyRef.current = `${projectId}::${dimensionId}`;
    const curPx = engine.getCamera().pxPerBlock;
    engine.flyTo(focus3d.x, focus3d.z, Math.max(1.0, curPx));
  }, [consumeLast3dWorldFocus, dimensionId, projectId, wb.worldViewMode]);

  // Push settings updates to engine
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine || !projectId) return;
    engine.updateSettings({
      projectId,
      dimensionId,
      mode: renderMode,
      cutY,
      includeUncommitted: hasUncommittedDeltas ? includeUncommitted : false,
      showEligibility,
      colorMode: effectiveColorMode,
      reducedMotion,
      dprScale: dprScaleForQuality(themeConfig.renderQuality),
      nightMixTarget: wb.nightMixTarget,
      nightTemp: wb.nightTemp,
      smoothDayLight: themeConfig.smoothDayLight,
      toolMode,
      tileRevisionTick: wb.worldMapTileRevisionTick,
      packRevisionTick: wb.baseSceneRevisionTick,
    });
  }, [
    cutY,
    dimensionId,
    effectiveColorMode,
    hasUncommittedDeltas,
    includeUncommitted,
    projectId,
    reducedMotion,
    renderMode,
    showEligibility,
    themeConfig.renderQuality,
    themeConfig.smoothDayLight,
    toolMode,
    wb.baseSceneRevisionTick,
    wb.nightMixTarget,
    wb.nightTemp,
    wb.worldMapTileRevisionTick,
  ]);

  // Push overlay updates to engine
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    engine.updateOverlay({
      overview,
      dimScope,
      islands,
      activeWindow,
      dragSelection,
      hoverChunk,
    });
  }, [activeWindow, dimScope, dragSelection, hoverChunk, islands, overview]);

  // Clear single-click 3D preview box when switching project or dimension
  useEffect(() => {
    setPreview3dCenter(null);
  }, [projectId, dimensionId]);

  // Compute and live-sync single-click 3D preview frame to the 2D overlay (updates immediately when world3dRadiusChunks changes!)
  const preview3dBounds = useMemo<WorldMapBoundsXZ | null>(() => {
    if (!preview3dCenter) return null;
    const r = wb.world3dRadiusChunks;
    const side = 2 * r + 1;
    const ccx = Math.floor(preview3dCenter.x / 16);
    const ccz = Math.floor(preview3dCenter.z / 16);
    return {
      minX: (ccx - r) * 16,
      maxX: (ccx + r + 1) * 16 - 1,
      minZ: (ccz - r) * 16,
      maxZ: (ccz + r + 1) * 16 - 1,
      label: `3D 范围 ${side}×${side} 区块`,
    };
  }, [preview3dCenter, wb.world3dRadiusChunks]);

  useEffect(() => {
    engineRef.current?.setPreview3dBox(preview3dBounds);
  }, [preview3dBounds, projectId]);

  // Non-passive cursor-anchored wheel zoom
  useEffect(() => {
    const canvas = glCanvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const engine = engineRef.current;
      if (!engine) return;
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const clampedDelta = Math.max(-240, Math.min(240, e.deltaY));
      const factor = Math.exp(-clampedDelta * 0.0018);
      engine.zoomAtScreenPoint(factor, sx, sy);
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [projectId]);

  // 2D-specific keyboard shortcuts (Space-pan, 1/2/3 modes, Escape)
  useEffect(() => {
    const isInputTarget = (target: EventTarget | null) => {
      const el = target as HTMLElement | null;
      return Boolean(
        el?.isContentEditable ||
          el?.closest('input, textarea, select, [role="combobox"], [role="menuitem"], [role="option"], [role="listbox"]'),
      );
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      if (isInputTarget(e.target)) return;
      if (e.code === "Space" && !e.repeat) {
        e.preventDefault();
        spaceHeldRef.current = true;
        setSpaceCursor(true);
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "1") {
        setToolMode("browse");
      } else if (e.key === "2") {
        setToolMode("add");
      } else if (e.key === "3") {
        setToolMode("erase");
      } else if (e.key === "Escape") {
        setDragSelection(null);
        setPreview3dCenter(null);
        setEditingIslandId(null);
        setToolMode("browse");
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        spaceHeldRef.current = false;
        setSpaceCursor(false);
      }
    };
    const onBlur = () => {
      spaceHeldRef.current = false;
      setSpaceCursor(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  // Commit add or erase chunks to daemon
  const commitChunkSelection = useCallback(
    async (sel: WorldMapDragSelection) => {
      const chunks = buildChunkRectList(sel);
      if (chunks.length === 0) return;
      if (chunks.length > MAX_CHUNKS_PER_DRAG) {
        wbRef.current.pushToast(
          "warning",
          "单次框选区块过多",
          `当前框选了 ${chunks.length.toLocaleString()} 个区块，请放大地图后局部框选（单次上限 ${MAX_CHUNKS_PER_DRAG} 区块）。`,
        );
        return;
      }
      const dim = wbRef.current.worldMapDimension;
      if (sel.mode === "add") {
        const out = await wbRef.current.mutateWorldScope({
          action: "add_chunks",
          dimensionId: dim,
          chunks,
        });
        if (out.ok) {
          wbRef.current.pushToast("success", `已加入施工围栏（+${chunks.length} 区块）`);
        }
      } else {
        const out = await wbRef.current.mutateWorldScope({
          action: "erase_chunks",
          dimensionId: dim,
          chunks,
        });
        if (out.eraseConflict) {
          setPendingEraseConflict({
            dimensionId: dim,
            chunks,
            affectedChunks: out.eraseConflict.affectedChunks,
            affectedVoxelCount: out.eraseConflict.affectedVoxelCount,
            affectedGroupIds: out.eraseConflict.affectedGroupIds,
            message: out.eraseConflict.message,
          });
        } else if (out.ok) {
          wbRef.current.pushToast("info", `已从施工围栏移出 ${chunks.length} 个区块`);
        }
      }
    },
    [],
  );

  // Pointer interaction state machine (Pan / Single-click 3D preview / Add-rect / Erase-rect)
  const pointerOpRef = useRef<
    | {
        readonly kind: "pan";
        readonly pointerId: number;
        readonly isBrowseClickCandidate: boolean;
        readonly startClientX: number;
        readonly startClientY: number;
        readonly startTimeMs: number;
        moved: boolean;
        lastX: number;
        lastY: number;
      }
    | {
        readonly kind: "select";
        readonly pointerId: number;
        readonly mode: "add" | "erase";
        readonly startChunk: ChunkCoord;
        curSel: WorldMapDragSelection;
      }
    | null
  >(null);

  const handlePointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const engine = engineRef.current;
    const canvas = glCanvasRef.current;
    if (!engine || !canvas) return;

    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;

    // Middle-drag or Space+Left-drag ALWAYS pans in any mode
    if (e.button === 1 || (e.button === 0 && (spaceHeldRef.current || toolMode === "browse"))) {
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      pointerOpRef.current = {
        kind: "pan",
        pointerId: e.pointerId,
        isBrowseClickCandidate: e.button === 0 && toolMode === "browse" && !spaceHeldRef.current,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startTimeMs: performance.now(),
        moved: false,
        lastX: e.clientX,
        lastY: e.clientY,
      };
      return;
    }

    // In add mode: Left-drag adds, Right-drag erases directly (Photoshop-like flow!)
    // In erase mode: Left-drag erases
    let selMode: "add" | "erase" | null = null;
    if (toolMode === "add") {
      if (e.button === 0) selMode = "add";
      else if (e.button === 2) selMode = "erase";
    } else if (toolMode === "erase") {
      if (e.button === 0) selMode = "erase";
    } else if (toolMode === "browse" && e.button === 2) {
      // Right-drag in browse mode also pans gently
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      pointerOpRef.current = {
        kind: "pan",
        pointerId: e.pointerId,
        isBrowseClickCandidate: false,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startTimeMs: performance.now(),
        moved: false,
        lastX: e.clientX,
        lastY: e.clientY,
      };
      return;
    }

    if (selMode) {
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      const startChunk = engine.screenToChunk(sx, sy);
      const initialSel: WorldMapDragSelection = {
        mode: selMode,
        minCx: startChunk.cx,
        maxCx: startChunk.cx,
        minCz: startChunk.cz,
        maxCz: startChunk.cz,
      };
      pointerOpRef.current = {
        kind: "select",
        pointerId: e.pointerId,
        mode: selMode,
        startChunk,
        curSel: initialSel,
      };
      setDragSelection(initialSel);
    }
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const engine = engineRef.current;
    const canvas = glCanvasRef.current;
    if (!engine || !canvas) return;
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;

    // Update coordinate HUD via direct DOM ref (zero React re-renders on mousemove!)
    const wPos = engine.screenToWorld(sx, sy);
    const bx = Math.floor(wPos.x);
    const bz = Math.floor(wPos.z);
    const cx = Math.floor(bx / 16);
    const cz = Math.floor(bz / 16);
    if (coordTextRef.current) {
      const elig = engine.getChunkEligibility(cx, cz);
      const eligTag =
        elig === WORLD_MAP_ELIG_GREEN
          ? " · 🟢"
          : elig === WORLD_MAP_ELIG_YELLOW
            ? " · 🟡"
            : elig === WORLD_MAP_ELIG_RED
              ? " · 🔴"
              : "";
      coordTextRef.current.textContent = `X ${bx}, Z ${bz} · 区块 (${cx}, ${cz})${eligTag}`;
    }

    const op = pointerOpRef.current;
    if (!op) {
      if (toolMode !== "browse") {
        setHoverChunk((prev) => (prev && prev.cx === cx && prev.cz === cz ? prev : { cx, cz }));
      } else if (hoverChunk !== null) {
        setHoverChunk(null);
      }
      return;
    }

    if (op.pointerId !== e.pointerId) return;
    if (op.kind === "pan") {
      let dx = e.clientX - op.lastX;
      let dy = e.clientY - op.lastY;
      if (!op.moved && Math.hypot(e.clientX - op.startClientX, e.clientY - op.startClientY) > 5) {
        op.moved = true;
        if (op.isBrowseClickCandidate) {
          dx = e.clientX - op.startClientX;
          dy = e.clientY - op.startClientY;
        }
      }
      op.lastX = e.clientX;
      op.lastY = e.clientY;
      if (op.moved || !op.isBrowseClickCandidate) {
        engine.panByScreenPixels(dx, dy);
      }
    } else if (op.kind === "select") {
      const nextSel: WorldMapDragSelection = {
        mode: op.mode,
        minCx: Math.min(op.startChunk.cx, cx),
        maxCx: Math.max(op.startChunk.cx, cx),
        minCz: Math.min(op.startChunk.cz, cz),
        maxCz: Math.max(op.startChunk.cz, cz),
      };
      if (
        nextSel.minCx !== op.curSel.minCx ||
        nextSel.maxCx !== op.curSel.maxCx ||
        nextSel.minCz !== op.curSel.minCz ||
        nextSel.maxCz !== op.curSel.maxCz
      ) {
        op.curSel = nextSel;
        setDragSelection(nextSel);
      }
    }
  };

  const finishPointerOp = (e: ReactPointerEvent<HTMLCanvasElement>, commit: boolean) => {
    const op = pointerOpRef.current;
    if (!op || op.pointerId !== e.pointerId) return;
    pointerOpRef.current = null;
    try {
      glCanvasRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      // ignore if already released
    }
    if (op.kind === "select") {
      const finalSel = op.curSel;
      setDragSelection(null);
      if (commit) {
        void commitChunkSelection(finalSel);
      }
      return;
    }
    // Short left-click (no drag) in Browse mode -> place/move 3D view-range preview box snapped to chunk center
    if (
      commit &&
      op.kind === "pan" &&
      op.isBrowseClickCandidate &&
      !op.moved &&
      performance.now() - op.startTimeMs < 400
    ) {
      const engine = engineRef.current;
      const canvas = glCanvasRef.current;
      if (!engine || !canvas) return;
      const rect = canvas.getBoundingClientRect();
      const wPos = engine.screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
      const bx = Math.floor(wPos.x);
      const bz = Math.floor(wPos.z);
      const cx = Math.floor(bx / 16);
      const cz = Math.floor(bz / 16);
      const elig = engine.getChunkEligibility(cx, cz);
      if (elig === WORLD_MAP_ELIG_RED) {
        wbRef.current.pushToast("warning", "该区块暂不可读或已损坏", "请单击绿色可编辑区域预览 3D 范围。");
        return;
      }
      const r = wbRef.current.world3dRadiusChunks;
      let anyPopulatedInBox = engine.isChunkPopulated(cx, cz);
      if (!anyPopulatedInBox) {
        outer: for (let dz = -r; dz <= r; dz++) {
          for (let dx = -r; dx <= r; dx++) {
            if (engine.isChunkPopulated(cx + dx, cz + dz)) {
              anyPopulatedInBox = true;
              break outer;
            }
          }
        }
      }
      if (!anyPopulatedInBox) {
        setPreview3dCenter((prev) => {
          if (prev !== null) return null;
          wbRef.current.pushToast("info", "此处周围暂无已生成区块", "请单击有地形的区域预览 3D 范围。");
          return null;
        });
        return;
      }
      setPreview3dCenter({ x: cx * 16 + 8, z: cz * 16 + 8 });
    }
  };

  const handleDoubleClick = async (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (toolMode !== "browse") return;
    const engine = engineRef.current;
    const canvas = glCanvasRef.current;
    if (!engine || !canvas) return;
    const rect = canvas.getBoundingClientRect();
    const wPos = engine.screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
    const bx = Math.floor(wPos.x);
    const bz = Math.floor(wPos.z);
    const cx = Math.floor(bx / 16);
    const cz = Math.floor(bz / 16);
    const elig = engine.getChunkEligibility(cx, cz);
    if (elig === WORLD_MAP_ELIG_EMPTY && !engine.isChunkPopulated(cx, cz)) {
      wb.pushToast("info", "此处暂无已生成区块", "请双击有地形的区域，或从右侧围栏列表点击「进 3D 查看」。");
      return;
    }
    if (elig === WORLD_MAP_ELIG_RED) {
      wb.pushToast("warning", "该区块暂不可读或已损坏", "请双击绿色可编辑区域进入 3D 视口。");
      return;
    }
    const targetX = cx * 16 + 8;
    const targetZ = cz * 16 + 8;
    const fallbackY = overview?.initialFocus.y ?? (dimensionId === "minecraft:the_nether" ? 64 : 72);
    const sampledY =
      engineRef.current?.sampleSurfaceHeightAt(targetX, targetZ) ??
      engineRef.current?.sampleSurfaceHeightAt(bx, bz) ??
      null;
    setPreview3dCenter(null);
    await wb.loadWorldWindow({
      dimensionId,
      center: { x: targetX, y: Math.round(sampledY ?? fallbackY), z: targetZ },
      radiusChunks: wb.world3dRadiusChunks,
      switchTo3D: true,
    });
  };

  const handleEnter3DAtPreview = async () => {
    const center = preview3dCenter;
    if (!center) return;
    const fallbackY = overview?.initialFocus.y ?? (dimensionId === "minecraft:the_nether" ? 64 : 72);
    const sampledY = engineRef.current?.sampleSurfaceHeightAt(center.x, center.z);
    const cy = Math.round(sampledY ?? fallbackY);
    setPreview3dCenter(null);
    await wb.loadWorldWindow({
      dimensionId,
      center: { x: center.x, y: cy, z: center.z },
      radiusChunks: wb.world3dRadiusChunks,
      switchTo3D: true,
    });
  };

  const handleEnter3DAtCurrentCenter = async () => {
    if (preview3dCenter) {
      await handleEnter3DAtPreview();
      return;
    }
    const engine = engineRef.current;
    const cam = engine?.getCamera();
    const targetX = Math.round(cam?.centerX ?? overview?.initialFocus.x ?? 0);
    const targetZ = Math.round(cam?.centerZ ?? overview?.initialFocus.z ?? 0);
    const fallbackY = overview?.initialFocus.y ?? (dimensionId === "minecraft:the_nether" ? 64 : 72);
    const sampledY = engineRef.current?.sampleSurfaceHeightAt(targetX, targetZ);
    const cy = Math.round(sampledY ?? fallbackY);
    await wb.loadWorldWindow({
      dimensionId,
      center: { x: targetX, y: cy, z: targetZ },
      radiusChunks: wb.world3dRadiusChunks,
      switchTo3D: true,
    });
  };

  const flyToFocus = () => {
    const engine = engineRef.current;
    if (!engine || !overview) return;
    engine.flyTo(overview.initialFocus.x, overview.initialFocus.z, Math.max(1.5, engine.getCamera().pxPerBlock));
  };

  const flyToIsland = (island: ChunkScopeIsland) => {
    const engine = engineRef.current;
    if (!engine) return;
    const midX = (island.boundsBlockXZ.minX + island.boundsBlockXZ.maxX + 1) * 0.5;
    const midZ = (island.boundsBlockXZ.minZ + island.boundsBlockXZ.maxZ + 1) * 0.5;
    const spanBlocks = Math.max(
      island.boundsBlockXZ.maxX - island.boundsBlockXZ.minX + 1,
      island.boundsBlockXZ.maxZ - island.boundsBlockXZ.minZ + 1,
    );
    const targetPx = Math.max(0.6, Math.min(4.0, 320 / Math.max(32, spanBlocks)));
    engine.flyTo(midX, midZ, targetPx);
  };

  const saveIslandLabel = async (island: ChunkScopeIsland) => {
    const trimmed = editingIslandLabel.trim();
    setEditingIslandId(null);
    const out = await wb.mutateWorldScope({
      action: "label_anchor",
      dimensionId: island.dimensionId,
      anchor: island.anchorChunk,
      label: trimmed,
    });
    if (out.ok) {
      wb.pushToast("success", trimmed ? `已标注为「${trimmed}」` : "已清除围栏标签");
    }
  };

  const handleRevokeAllAiChunks = async () => {
    if (!dimScope || dimScope.aiAddedChunks.length === 0) return;
    const chunks: ChunkCoord[] = [];
    for (const k of dimScope.aiAddedChunks) {
      const parsed = parseChunkKey(k);
      if (parsed) chunks.push(parsed);
    }
    if (chunks.length === 0) return;
    const out = await wb.mutateWorldScope({
      action: "revoke_ai_chunk",
      dimensionId,
      chunks,
    });
    if (out.ok) {
      wb.pushToast("info", `已撤销 AI 自动补充的 ${chunks.length} 个区块`);
    }
  };

  const resolveEraseConflict = async (policy: "keep_draft" | "revert_draft") => {
    const pending = pendingEraseConflict;
    setPendingEraseConflict(null);
    if (!pending) return;
    const out = await wb.mutateWorldScope({
      action: "erase_chunks",
      dimensionId: pending.dimensionId,
      chunks: pending.chunks,
      uncommittedPolicy: policy,
    });
    if (out.ok) {
      wb.pushToast(
        "success",
        policy === "revert_draft"
          ? "已移出围栏并撤销所选区块的未写回改动"
          : "已移出围栏（未写回改动记录已保留）",
      );
    }
  };

  const nightTempLabel = wb.nightTemp < -0.25 ? "冷白" : wb.nightTemp > 0.25 ? "暖黄" : "标准";
  const displayEraseConflict = pendingEraseConflict ?? lastEraseConflictRef.current;
  const previewSideChunks = 2 * wb.world3dRadiusChunks + 1;
  const displayPreviewCenter = preview3dCenter ?? lastPreview3dCenterRef.current;

  const canvasCursor = spaceCursor
    ? "grab"
    : toolMode === "browse"
      ? "grab"
      : "crosshair";

  return (
    <div ref={wrapRef} className="rb-viewport-wrap rb-worldmap-wrap">
      <canvas
        ref={glCanvasRef}
        className="rb-worldmap-gl"
        style={{ cursor: canvasCursor }}
        onContextMenu={(e) => e.preventDefault()}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(e) => finishPointerOp(e, true)}
        onPointerCancel={(e) => finishPointerOp(e, false)}
        onPointerLeave={() => {
          if (!pointerOpRef.current) setHoverChunk(null);
        }}
        onDoubleClick={(e) => void handleDoubleClick(e)}
      />
      <canvas ref={overlayCanvasRef} className="rb-worldmap-overlay" aria-hidden="true" />

      {/* Top-left floating HUD: Tools, Dimensions, View Mode & Shared Day/Night */}
      <div className="rb-hud-top-left" style={{ maxWidth: "min(760px, calc(100cqi - 336px))" }}>
        {/* Row 1: Mode Selector + Dimension Tabs */}
        <div className="rb-hud rb-hud-bar" role="toolbar" aria-label="2D 地图工具与维度">
          <Tooltip content="浏览平移（快捷键 1 · 单击预览 3D 范围 · 双击地形进 3D · 空格+拖拽可随时平移）" relationship="description">
            <Button
              size="small"
              appearance={toolMode === "browse" ? "primary" : "subtle"}
              icon={<CursorRegular />}
              onClick={() => setToolMode("browse")}
            >
              浏览平移
            </Button>
          </Tooltip>
          <Tooltip content="加选施工围栏（快捷键 2 · 左键拖框合并区块，右键拖拽可直接擦除）" relationship="description">
            <Button
              size="small"
              appearance={toolMode === "add" ? "primary" : "subtle"}
              icon={<SelectObjectRegular />}
              onClick={() => setToolMode("add")}
            >
              加选围栏
            </Button>
          </Tooltip>
          <Tooltip content="擦除施工围栏（快捷键 3 · 拖框移出区块）" relationship="description">
            <Button
              size="small"
              appearance={toolMode === "erase" ? "primary" : "subtle"}
              icon={<EraserRegular />}
              onClick={() => setToolMode("erase")}
            >
              擦除围栏
            </Button>
          </Tooltip>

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

          {availableDimensions.map((dim) => (
            <Button
              key={dim}
              size="small"
              appearance={dim === dimensionId ? "primary" : "subtle"}
              onClick={() => void wb.selectWorldMapDimension(dim)}
            >
              {formatDimensionTabLabel(dim)}
            </Button>
          ))}
        </div>

        {/* Row 2: View Mode Pills + Day/Night + Uncommitted Delta + Chunk Eligibility */}
        <div className="rb-hud rb-hud-bar" role="toolbar" aria-label="2D 视图模式与图层">
          <Tooltip content="地表视图：显示露天建筑、地形高度阴影与水深" relationship="description">
            <Button
              size="small"
              appearance={renderMode === "surface" ? "primary" : "subtle"}
              onClick={() => updateRenderMode("surface")}
            >
              地表
            </Button>
          </Tooltip>
          <Tooltip content="洞穴去顶：自动剥离顶部基岩/天花板，适合查看下界与地下基地" relationship="description">
            <Button
              size="small"
              appearance={renderMode === "cave" ? "primary" : "subtle"}
              onClick={() => updateRenderMode("cave")}
            >
              洞穴去顶
            </Button>
          </Tooltip>
          <Tooltip content="Y 切片：按指定高度横切查看地下红石层或室内楼层" relationship="description">
            <Button
              size="small"
              appearance={renderMode === "slice_y" ? "primary" : "subtle"}
              onClick={() => updateRenderMode("slice_y")}
            >
              Y 切片
            </Button>
          </Tooltip>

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

          {/* Shared Day / Night Split-Button & Popover (1:1 synced with 3D wb.nightMixTarget & wb.nightTemp!) */}
          <Popover trapFocus={false} positioning="below-start">
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                borderRadius: "var(--borderRadiusMedium)",
                overflow: "hidden",
                border:
                  wb.nightMixTarget > 0.5
                    ? "1px solid var(--colorBrandBackground)"
                    : "1px solid var(--colorNeutralStroke2)",
              }}
            >
              <Tooltip content="即时预览：切换日间自然光与夜景灯光（与 3D 视口同步 · 快捷键 N）" relationship="description">
                <Button
                  size="small"
                  appearance={wb.nightMixTarget > 0.5 ? "primary" : "subtle"}
                  icon={wb.nightMixTarget > 0.5 ? <WeatherMoonRegular /> : <WeatherSunnyRegular />}
                  style={{ borderRadius: 0, border: "none" }}
                  onClick={() => wb.setNightMixTarget((v) => (v > 0.5 ? 0 : 1))}
                >
                  {wb.nightMixTarget > 0.5 ? `夜景·${nightTempLabel}` : "日间"}
                </Button>
              </Tooltip>
              <PopoverTrigger disableButtonEnhancement>
                <Tooltip content="调节夜景强度与光源色温" relationship="label">
                  <Button
                    size="small"
                    appearance={wb.nightMixTarget > 0.5 ? "primary" : "subtle"}
                    icon={<ChevronDownRegular />}
                    aria-label="调节夜景强度与色温"
                    style={{
                      minWidth: 22,
                      padding: "0 3px",
                      borderRadius: 0,
                      border: "none",
                      borderLeft:
                        wb.nightMixTarget > 0.5
                          ? "1px solid rgba(255,255,255,0.28)"
                          : "1px solid var(--colorNeutralStroke2)",
                    }}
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

          {hasUncommittedDeltas && (
            <Tooltip
              content={
                includeUncommitted
                  ? `当前叠加显示 ${deltaSummary!.changedVoxelCount.toLocaleString()} 格未写回翻新改动；点击切回原版地形对照`
                  : "当前显示原版地形；点击叠加预览未写回的翻新改动"
              }
              relationship="description"
            >
              <Button
                size="small"
                appearance={includeUncommitted ? "primary" : "subtle"}
                onClick={() => setIncludeUncommitted((v) => !v)}
              >
                {includeUncommitted ? "翻新预览" : "原版地形"}
              </Button>
            </Tooltip>
          )}

          <Tooltip content="叠加三色区块可读/可编辑状态斜纹图例（绿可编辑 / 黄只读 / 红不可读）" relationship="description">
            <Button
              size="small"
              appearance={showEligibility ? "primary" : "subtle"}
              icon={<ShieldCheckmarkRegular />}
              onClick={() => setShowEligibility((v) => !v)}
            >
              区块状态
            </Button>
          </Tooltip>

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

          {/* Compact 3D View Distance Selector (synced with Modals.tsx & live-resizes 2D preview box!) */}
          <Popover
            open={radiusPopoverOpen}
            onOpenChange={(_, d) => setRadiusPopoverOpen(d.open)}
            trapFocus={false}
            positioning="below-start"
          >
            <PopoverTrigger disableButtonEnhancement>
              <Tooltip
                content={`3D 存档视距：当前 ${previewSideChunks}×${previewSideChunks} 区块（${previewSideChunks * 16}×${previewSideChunks * 16} 格），调整时即时更新 2D 预览框大小`}
                relationship="description"
              >
                <Button
                  size="small"
                  appearance={preview3dCenter ? "outline" : "subtle"}
                  icon={<CubeRegular />}
                  aria-label="选择 3D 存档视距"
                >
                  {`3D 视距 ${previewSideChunks}×${previewSideChunks}`}
                </Button>
              </Tooltip>
            </PopoverTrigger>
            <PopoverSurface style={{ padding: "8px 10px", width: 224, display: "flex", flexDirection: "column", gap: 4 }}>
              <Caption1 style={{ fontWeight: 600, padding: "2px 4px", color: "var(--colorNeutralForeground2)" }}>
                3D 存档视距（单击地图可预览范围）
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
        </div>

        {/* Row 3: Compact Y Slice Slider (animated smoothly with content preserved during exit) */}
        <HudPop visible={renderMode === "slice_y"} unmountOnExit>
          <div className="rb-hud rb-map-slice-pill">
            <Caption1 style={{ fontWeight: 600, whiteSpace: "nowrap" }}>切片高度</Caption1>
            <Slider
              size="small"
              min={lastCutYRangeRef.current[0]}
              max={lastCutYRangeRef.current[1]}
              value={cutY}
              aria-label="Y 切片高度"
              style={{ width: 170 }}
              onChange={(_, d) => updateCutY(d.value)}
            />
            <span className="rb-mono" style={{ minWidth: 46, textAlign: "right", fontWeight: 600 }}>
              Y={cutY}
            </span>
          </div>
        </HudPop>
      </div>

      {/* Top-right compact collapsible card: 施工围栏与区块岛列表 */}
      <div className="rb-hud-top-right" style={{ maxWidth: 320 }}>
        <div className="rb-hud rb-map-scope-card">
          <div className="rb-row-between" style={{ gap: 6 }}>
            <div className="rb-row" style={{ gap: 6, minWidth: 0 }}>
              <strong style={{ fontSize: 13, whiteSpace: "nowrap" }}>施工围栏</strong>
              <Badge size="small" appearance="tint" color={totalSelectedChunks > 0 ? "brand" : "informative"}>
                {totalSelectedChunks} 区块
              </Badge>
              {pendingProposals.length > 0 && (
                <Badge size="small" appearance="filled" color="danger">
                  {pendingProposals.length} 待审
                </Badge>
              )}
            </div>
            <div className="rb-row" style={{ gap: 2, flexShrink: 0 }}>
              <Tooltip content="回到初始定位点" relationship="label">
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<MyLocationRegular />}
                  aria-label="回到初始定位点"
                  onClick={flyToFocus}
                />
              </Tooltip>
              <Tooltip content="缩放适应全部已生成区域" relationship="label">
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<ArrowMaximizeRegular />}
                  aria-label="缩放适应全图"
                  onClick={() => overview && engineRef.current?.fitRegions(overview.regions, overview.initialFocus)}
                />
              </Tooltip>
              <Tooltip content={scopeCardOpen ? "收起围栏面板" : "展开围栏面板"} relationship="label">
                <Button
                  size="small"
                  appearance="subtle"
                  icon={scopeCardOpen ? <ChevronUpRegular /> : <ChevronDownRegular />}
                  aria-label={scopeCardOpen ? "收起围栏面板" : "展开围栏面板"}
                  onClick={() => setScopeCardOpen((v) => !v)}
                />
              </Tooltip>
            </div>
          </div>

          <div className={`rb-expander-body ${scopeCardOpen ? "open" : ""}`} aria-hidden={!scopeCardOpen}>
            <div style={{ paddingTop: 6 }}>
              <Divider />

              {/* Scope policy switch: strict vs allow_adjacent_2 */}
              <div className="rb-row-between" style={{ gap: 8 }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 12, fontWeight: 600 }}>允许 AI 紧邻补框（≤2 区块）</div>
                  <Caption1 style={{ color: "var(--colorNeutralForeground3)" }}>
                    {scopeMode === "allow_adjacent_2"
                      ? "仅限紧邻外扩 ≤2 区块，虚线标出可撤回"
                      : "当前为严格围栏，AI 只能在已选区块内操作"}
                  </Caption1>
                </div>
                <Switch
                  aria-label="允许 AI 紧邻补框"
                  checked={scopeMode === "allow_adjacent_2"}
                  onChange={(_, d) =>
                    void wb.mutateWorldScope({
                      action: "set_mode",
                      mode: d.checked ? "allow_adjacent_2" : "strict",
                    })
                  }
                />
              </div>

              {/* Pending AI expansion proposals */}
              {pendingProposals.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {pendingProposals.map((prop) => (
                    <div
                      key={prop.proposalId}
                      className="rb-map-proposal-card"
                      onClick={() => {
                        const first = prop.chunks[0];
                        if (first) engineRef.current?.flyTo(first.cx * 16 + 8, first.cz * 16 + 8, 2.0);
                      }}
                    >
                      <div className="rb-row-between">
                        <strong style={{ fontSize: 12 }}>
                          {formatActorLabel(prop.proposedByClient)} 申请扩框
                        </strong>
                        <Badge size="small" appearance="tint" color="warning">
                          +{prop.chunks.length} 区块
                        </Badge>
                      </div>
                      <Caption1 style={{ color: "var(--colorNeutralForeground1)", lineHeight: 1.4 }}>
                        {prop.reason || "申请扩展紧邻施工区块以完整衔接建筑结构"}
                      </Caption1>
                      <div className="rb-row" style={{ gap: 6, marginTop: 2 }}>
                        <Button
                          size="small"
                          appearance="primary"
                          icon={<CheckmarkRegular />}
                          onClick={(e) => {
                            e.stopPropagation();
                            void wb
                              .mutateWorldScope({
                                action: "decide_proposal",
                                dimensionId: prop.dimensionId,
                                proposalId: prop.proposalId,
                                decision: "approved",
                              })
                              .then((res) => {
                                if (res.ok) wb.pushToast("success", "已同意 AI 扩框申请");
                              });
                          }}
                        >
                          同意扩框
                        </Button>
                        <Button
                          size="small"
                          appearance="subtle"
                          icon={<DismissRegular />}
                          onClick={(e) => {
                            e.stopPropagation();
                            void wb
                              .mutateWorldScope({
                                action: "decide_proposal",
                                dimensionId: prop.dimensionId,
                                proposalId: prop.proposalId,
                                decision: "rejected",
                              })
                              .then((res) => {
                                if (res.ok) wb.pushToast("info", "已拒绝该扩框申请");
                              });
                          }}
                        >
                          拒绝
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* AI auto-added chunks revoke bar */}
              {aiChunkCount > 0 && (
                <div className="rb-row-between" style={{ fontSize: 12 }}>
                  <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
                    虚线区块：AI 已自动补框 <strong>{aiChunkCount}</strong> 处
                  </Caption1>
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<ArrowUndoRegular />}
                    onClick={() => void handleRevokeAllAiChunks()}
                  >
                    撤销补框
                  </Button>
                </div>
              )}

              {/* Connected Chunk Islands List */}
              {islands.length === 0 ? (
                <div className="rb-map-empty-hint">
                  <Caption1 style={{ color: "var(--colorNeutralForeground2)", lineHeight: 1.45 }}>
                    尚未划定施工围栏。可用左上角「加选围栏」拖框划区，或直接双击地图任意处进入 3D 查看。
                  </Caption1>
                </div>
              ) : (
                <div className="rb-map-islands-list" role="list" aria-label="施工区块岛列表">
                  {islands.map((island, idx) => {
                    const isEditing = editingIslandId === island.islandId;
                    const displayTitle = island.label || `围栏区域 #${idx + 1}`;
                    return (
                      <div
                        key={island.islandId}
                        role="listitem"
                        className="rb-map-island-row"
                        onClick={() => {
                          if (!isEditing) flyToIsland(island);
                        }}
                      >
                        {isEditing ? (
                          <div
                            className="rb-row"
                            style={{ gap: 4, width: "100%" }}
                            onClick={(e) => e.stopPropagation()}
                          >
                            <Input
                              size="small"
                              style={{ flex: 1, minWidth: 0 }}
                              value={editingIslandLabel}
                              placeholder="输入区域名称（如：主基地）"
                              autoFocus
                              onChange={(_, d) => setEditingIslandLabel(d.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") void saveIslandLabel(island);
                                else if (e.key === "Escape") setEditingIslandId(null);
                              }}
                            />
                            <Button
                              size="small"
                              appearance="primary"
                              icon={<CheckmarkRegular />}
                              aria-label="保存标签"
                              onClick={() => void saveIslandLabel(island)}
                            />
                            <Button
                              size="small"
                              appearance="subtle"
                              icon={<DismissRegular />}
                              aria-label="取消编辑"
                              onClick={() => setEditingIslandId(null)}
                            />
                          </div>
                        ) : (
                          <>
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <div className="rb-row" style={{ gap: 5 }}>
                                <strong
                                  style={{
                                    fontSize: 12.5,
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {displayTitle}
                                </strong>
                                <Badge size="small" appearance="tint" color="brand">
                                  {island.chunkCount} 区块
                                </Badge>
                                {island.aiChunkCount > 0 && (
                                  <Badge size="small" appearance="tint" color="warning">
                                    +{island.aiChunkCount} AI
                                  </Badge>
                                )}
                              </div>
                              <Caption1 className="rb-mono" style={{ color: "var(--colorNeutralForeground3)", fontSize: 11 }}>
                                X {island.boundsBlockXZ.minX}..{island.boundsBlockXZ.maxX} · Z {island.boundsBlockXZ.minZ}..{island.boundsBlockXZ.maxZ}
                              </Caption1>
                            </div>
                            <div className="rb-row" style={{ gap: 3, flexShrink: 0 }} onClick={(e) => e.stopPropagation()}>
                              <Tooltip content="命名该围栏区域" relationship="label">
                                <Button
                                  size="small"
                                  appearance="subtle"
                                  icon={<EditRegular />}
                                  aria-label="命名围栏区域"
                                  onClick={() => {
                                    setEditingIslandId(island.islandId);
                                    setEditingIslandLabel(island.label ?? "");
                                  }}
                                />
                              </Tooltip>
                              <Button
                                size="small"
                                appearance="secondary"
                                icon={<CubeRegular />}
                                onClick={() => void wb.loadWorldWindowForIsland(island)}
                              >
                                进 3D
                              </Button>
                            </div>
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              <Divider />
              <div className="rb-row-between" style={{ gap: 6 }}>
                <Button
                  size="small"
                  appearance="primary"
                  icon={<CubeRegular />}
                  style={{ flex: 1 }}
                  onClick={() => void handleEnter3DAtCurrentCenter()}
                >
                  在此处进入 3D
                </Button>
                <Button size="small" appearance="outline" icon={<MyLocationRegular />} onClick={flyToFocus}>
                  回到定位点
                </Button>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Bottom-left compact coordinate readout, zoom controls & eligibility legend */}
      <div className="rb-hud-bottom-left" style={{ maxWidth: "min(520px, calc(100cqi - 24px))" }}>
        <HudPop visible={showEligibility} unmountOnExit>
          <div className="rb-hud rb-map-legend-pill">
            <span className="rb-row" style={{ gap: 4 }}>
              <span className="rb-map-legend-dot green" />
              <Caption1>可编辑</Caption1>
            </span>
            <span className="rb-row" style={{ gap: 4 }}>
              <span className="rb-map-legend-dot yellow" />
              <Caption1>仅只读（部分兼容）</Caption1>
            </span>
            <span className="rb-row" style={{ gap: 4 }}>
              <span className="rb-map-legend-dot red" />
              <Caption1>不可读 / 损坏</Caption1>
            </span>
          </div>
        </HudPop>

        <div className="rb-hud rb-hud-bar rb-map-coord-bar">
          <span ref={coordTextRef} className="rb-mono" style={{ padding: "0 6px", fontSize: 11.5 }}>
            单击框选 3D 范围 · 双击地形进 3D
          </span>
          <Divider vertical style={{ height: 16 }} />
          <span
            ref={zoomTextRef}
            className="rb-mono"
            style={{ padding: "0 4px", fontSize: 11.5, color: "var(--colorNeutralForeground2)" }}
          >
            1.5 px/格
          </span>
          <Tooltip content="缩小" relationship="label">
            <Button
              size="small"
              appearance="subtle"
              icon={<ZoomOutRegular />}
              aria-label="缩小地图"
              onClick={() => {
                const c = glCanvasRef.current;
                if (c) engineRef.current?.zoomAtScreenPoint(0.7, c.clientWidth * 0.5, c.clientHeight * 0.5);
              }}
            />
          </Tooltip>
          <Tooltip content="放大" relationship="label">
            <Button
              size="small"
              appearance="subtle"
              icon={<ZoomInRegular />}
              aria-label="放大地图"
              onClick={() => {
                const c = glCanvasRef.current;
                if (c) engineRef.current?.zoomAtScreenPoint(1.45, c.clientWidth * 0.5, c.clientHeight * 0.5);
              }}
            />
          </Tooltip>
        </div>
      </div>

      {/* Bottom-center non-displacing slot: 3D preview action pill + subtle tile loading indicator */}
      <div
        className="rb-loading-pill-slot"
        style={{
          zIndex: 15,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 6,
          maxWidth: "min(620px, calc(100cqi - 24px))",
        }}
      >
        <HudPop visible={preview3dCenter !== null} unmountOnExit>
          <div
            className="rb-hud rb-hud-bar"
            role="region"
            aria-label="已选 3D 预览范围操作"
            style={{
              pointerEvents: "auto",
              padding: "4px 6px 4px 10px",
              gap: 6,
              borderColor: "var(--colorBrandStroke1)",
            }}
          >
            <span
              aria-hidden="true"
              style={{
                width: 8,
                height: 8,
                borderRadius: 999,
                background: "#0D9488",
                flexShrink: 0,
              }}
            />
            <Caption1 className="rb-mono" style={{ fontWeight: 600, whiteSpace: "nowrap" }}>
              {displayPreviewCenter
                ? `已选 3D 范围 (${previewSideChunks}×${previewSideChunks} 区块 · 中心 ${displayPreviewCenter.x}, ${displayPreviewCenter.z})`
                : ""}
            </Caption1>
            <Button
              size="small"
              appearance="primary"
              icon={<CubeRegular />}
              onClick={() => void handleEnter3DAtPreview()}
            >
              进入 3D 预览
            </Button>
            <Button
              size="small"
              appearance="subtle"
              icon={<DismissRegular />}
              onClick={() => setPreview3dCenter(null)}
            >
              取消
            </Button>
          </div>
        </HudPop>

        <HudPop visible={wb.worldMapOverviewLoading || isLoadingTiles} unmountOnExit>
          <div className="rb-hud rb-loading-pill">
            <Spinner size="extra-tiny" />
            <Caption1>
              <span ref={loadingTextRef}>
                {wb.worldMapOverviewLoading
                  ? "正在扫描存档区域…"
                  : loadingCountRef.current > 0
                    ? `正在解码地图瓦片 (${loadingCountRef.current})…`
                    : "地图瓦片加载完成"}
              </span>
            </Caption1>
          </div>
        </HudPop>
      </div>

      {/* 2-Choice Fluent Dialog for 409 SCOPE_ERASE_HAS_UNCOMMITTED */}
      <Dialog
        open={pendingEraseConflict !== null}
        onOpenChange={(_, d) => {
          if (!d.open) setPendingEraseConflict(null);
        }}
      >
        <DialogSurface className="rb-dialog-surface" style={{ maxWidth: 600 }}>
          <DialogBody>
            <DialogTitle>所擦除区块包含尚未写回的翻新改动</DialogTitle>
            <DialogContent style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <Body1>
                你正在移出围栏的区域中有{" "}
                <strong>{displayEraseConflict?.affectedChunks.length ?? 0}</strong> 个区块包含{" "}
                <strong>{(displayEraseConflict?.affectedVoxelCount ?? 0).toLocaleString()}</strong>{" "}
                格尚未写回存档的改动
                {displayEraseConflict && displayEraseConflict.affectedGroupIds.length > 0
                  ? `（涉及 ${displayEraseConflict.affectedGroupIds.length} 个改造分组）`
                  : ""}
                。请选择希望如何处理这些改动：
              </Body1>
              <Caption1 style={{ color: "var(--colorNeutralForeground2)", lineHeight: 1.45 }}>
                选择「仅移出围栏」会保留改动草稿，之后重新框选回来仍可见；选择「一并撤销」会立刻丢弃这些区块上的未写回修改，恢复原版状态。
              </Caption1>
            </DialogContent>
            <DialogActions
              fluid
              style={{ display: "flex", flexWrap: "nowrap", justifyContent: "flex-end", gap: 8 }}
            >
              <Button appearance="secondary" style={{ whiteSpace: "nowrap" }} onClick={() => setPendingEraseConflict(null)}>
                取消
              </Button>
              <Button
                appearance="primary"
                className="rb-btn-danger"
                style={{ whiteSpace: "nowrap" }}
                onClick={() => void resolveEraseConflict("revert_draft")}
              >
                一并撤销这些区块的未写回改动
              </Button>
              <Button
                appearance="primary"
                style={{ whiteSpace: "nowrap" }}
                onClick={() => void resolveEraseConflict("keep_draft")}
              >
                仅移出围栏（保留改动记录）
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </div>
  );
}
