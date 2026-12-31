import { encode as encodePng } from "fast-png";
import {
  voxelIndex,
  VoxelPresence,
  type Bounds3,
  type CanonicalVoxelIR,
  type HorizontalDir,
  type TopologySkeletonJSON,
  type Vec3,
} from "@renoblock/contracts";
import { extractHardFactSkeleton, type SpawnableDarkSpotSet } from "@renoblock/core";
import { drawBitmapText, drawRect, measureBitmapText } from "./bitmap-font.js";
import { renderCutSliceSheet, renderFullDepthXRay, type CutSlicePanelSpec } from "./cut-slice.js";
import { buildSceneMeshes, type BuiltSceneMeshes } from "./mesher.js";
import {
  selectBlocksForPackComparison,
  type PackComparisonSheetResult,
} from "./pack-compare-sheet.js";
import { analyzeTextureOklab } from "./oklab.js";
import {
  applyDefaultBiomeTint,
  decodeTextureRgbaFrame0,
  inspectBlockVisualDrift,
  resolvePrimaryBlockTexturePath,
  type ResolvedResourceStack,
} from "./resource-pack.js";
import { DEFAULT_DAY_BG, DEFAULT_NIGHT_BG } from "./shaders.js";
import {
  BrowserUnavailableError,
  PersistentWebGLRenderer,
  type CameraSpec,
  type FastCardPanelSpec,
  type FastSeparateImageItem,
  type FastSeparateImagesResult,
  type RenderedView,
} from "./webgl-host.js";

export interface DiagnosticCardBundle {
  readonly diagnosticCardPng: Uint8Array;
  readonly cutSlicePng: Uint8Array;
  readonly cut3dPng: Uint8Array;
  readonly xrayPng?: Uint8Array;
  readonly packComparison: PackComparisonSheetResult;
  readonly activeBounds: Bounds3;
  readonly primaryFrontFacing: HorizontalDir;
}

export interface RenderDiagnosticOptions {
  readonly buildName: string;
  readonly cutY?: number;
  /** Optional explicit ground plane Y (never guessed if omitted!). */
  readonly groundY?: number;
  /** Optional pinned front elevation facing (keeps before/after Panel 3 locked to the same front face!). */
  readonly forcedFrontFacing?: HorizontalDir;
  readonly permissionMask?: Uint8Array;
  readonly panelWidth?: number;
  readonly panelHeight?: number;
  readonly renderer?: PersistentWebGLRenderer;
}

export type SemanticViewAngle = "N" | "S" | "E" | "W" | "NE" | "NW" | "SE" | "SW" | "top";
export type SemanticViewPitch = "eye" | "iso" | "high" | number;
export type SemanticViewMode = "textured" | "locks" | "clay" | "manmade";
export type SemanticViewPreset = "floorplan_cutaway";

export interface CustomViewRequest {
  readonly label?: string;
  /** Legacy physical cutaway & framing box (kept for backwards-compatibility; `clipBounds` takes precedence). */
  readonly target?: "full" | Bounds3;
  /** Frames camera tightly onto this inclusive voxel box while keeping surrounding build geometry UNCLIPPED. */
  readonly focusBounds?: Bounds3;
  /** Explicit physical voxel cutaway box (decoupled from `focusBounds`; takes precedence over legacy `target`). */
  readonly clipBounds?: Bounds3;
  /** Built-in camera/cutaway preset ("floorplan_cutaway": top-down pitch=89 + clean ceiling cutaway). */
  readonly preset?: SemanticViewPreset;
  /** Camera compass direction (optional when `preset` or `eye`+`lookAt` is set; defaults to "top" for floorplan_cutaway, else "SE"). */
  readonly angle?: SemanticViewAngle;
  readonly pitch?: SemanticViewPitch;
  readonly cutY?: { readonly min?: number; readonly max?: number };
  readonly mode?: SemanticViewMode;
  readonly nightMix?: number;
  readonly showDarkSpots?: boolean;
  readonly hideFluids?: boolean;
  /** Optional MC Spectator-mode backface culling on cutaways (default false = solid cross-section cap). */
  readonly spectatorCut?: boolean;
  readonly eye?: Vec3;
  readonly lookAt?: Vec3;
  readonly fovDeg?: number;
}

const ANGLE_ALIAS_MAP: Readonly<Record<string, SemanticViewAngle>> = {
  n: "N", north: "N",
  s: "S", south: "S",
  e: "E", east: "E",
  w: "W", west: "W",
  ne: "NE", northeast: "NE",
  nw: "NW", northwest: "NW",
  se: "SE", southeast: "SE",
  sw: "SW", southwest: "SW",
  top: "top", up: "top", roof: "top",
};

const MODE_ALIAS_MAP: Readonly<Record<string, SemanticViewMode>> = {
  textured: "textured", tex: "textured", text: "textured",
  locks: "locks", lock: "locks",
  clay: "clay", semantic: "clay",
  manmade: "manmade", man: "manmade",
};

export function normalizeViewAngle(raw: string): SemanticViewAngle {
  const key = raw.trim().toLowerCase().replace(/[\s_-]+/g, "");
  const mapped = ANGLE_ALIAS_MAP[key];
  if (!mapped) {
    throw new Error(
      `Invalid view angle "${raw}". Valid angles: N, S, E, W, NE, NW, SE, SW, top (case-insensitive; full names like 'west' accepted).`,
    );
  }
  return mapped;
}

export function normalizeViewPitch(raw: string | number | undefined): SemanticViewPitch {
  if (raw === undefined || raw === "") return "iso";
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < -85 || raw > 89) {
      throw new Error(`Invalid numeric pitch ${raw}. Expected degrees in [-85, 89] or one of: eye, iso, high.`);
    }
    return raw;
  }
  const s = raw.trim().toLowerCase();
  if (s === "eye" || s === "iso" || s === "high") return s;
  const num = Number(s);
  if (Number.isFinite(num) && num >= -85 && num <= 89) return num;
  throw new Error(`Invalid view pitch "${raw}". Valid pitches: eye, iso, high, or degrees (-85..89).`);
}

export function normalizeViewMode(raw: string | undefined): SemanticViewMode {
  if (!raw || !raw.trim()) return "textured";
  const mapped = MODE_ALIAS_MAP[raw.trim().toLowerCase()];
  if (!mapped) {
    throw new Error(`Invalid view mode "${raw}". Valid modes: textured, locks, clay, manmade.`);
  }
  return mapped;
}

function blitOpaque(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  dst: Uint8Array,
  dstW: number,
  dstX: number,
  dstY: number,
): void {
  for (let y = 0; y < srcH; y++) {
    const sRow = y * srcW * 4;
    const dRow = ((dstY + y) * dstW + dstX) * 4;
    dst.set(src.subarray(sRow, sRow + srcW * 4), dRow);
  }
}

/**
 * Composes a 2x2 large-font, zero-overlap diagnostic card PNG from 4 rendered views.
 */
export function compose2x2Card(
  views: readonly [RenderedView, RenderedView, RenderedView, RenderedView],
  headerTitle: string,
  headerSub: string,
): Uint8Array {
  const pw = views[0].width;
  const ph = views[0].height;
  const pad = 16;
  const gap = 14;
  const headerH = 56;
  const panelTitleH = 30;
  const cellW = pw;
  const cellH = ph + panelTitleH;

  const imgW = pad * 2 + cellW * 2 + gap;
  const imgH = pad * 2 + headerH + cellH * 2 + gap;
  const rgba = new Uint8Array(imgW * imgH * 4);

  drawRect(rgba, imgW, imgH, 0, 0, imgW, imgH, [16, 20, 27, 255]);
  drawRect(rgba, imgW, imgH, 0, 0, imgW, headerH, [26, 32, 42, 255]);
  drawBitmapText(rgba, imgW, imgH, headerTitle.slice(0, Math.floor((imgW - pad * 2) / 12)), pad, 12, 2, [244, 248, 255, 255]);
  drawBitmapText(rgba, imgW, imgH, headerSub.slice(0, Math.floor((imgW - pad * 2) / 6)), pad, 38, 1, [160, 174, 192, 255]);

  for (let i = 0; i < 4; i++) {
    const v = views[i]!;
    const col = i % 2;
    const row = Math.floor(i / 2);
    const cx = pad + col * (cellW + gap);
    const cy = pad + headerH + row * (cellH + gap);

    drawRect(rgba, imgW, imgH, cx, cy, cellW, panelTitleH, [34, 41, 54, 255]);
    const labelText = v.label.slice(0, Math.floor((cellW - 20) / 12));
    const lw = measureBitmapText(labelText, 2).width;
    drawBitmapText(rgba, imgW, imgH, labelText, cx + Math.floor((cellW - lw) / 2), cy + 8, 2, [238, 244, 252, 255]);
    blitOpaque(v.rgba, v.width, v.height, rgba, imgW, cx, cy + panelTitleH);
  }

  return encodePng({ width: imgW, height: imgH, data: rgba, channels: 4, depth: 8 });
}

/**
 * Renders the full slimmed Step 2 visual verification bundle for a build:
 * 1. 2x2 Diagnostic Card (Real-Texture SE, Real-Texture NW, 1.62m Eye-Level Front, Semantic Clay + Entity/Lock Overlay)
 * 2. 3D cutY Interior Cutaway View (exposing indoor rooms/chests/redstone/paintings)
 * 3. Zero-Overlap 2D cutY Plans & Cross-Sections
 * 4. Pure CPU 2D Nearest-Neighbor "Vanilla vs Current Pack" Comparison Sheet
 */
export async function renderDiagnosticBundle(
  ir: CanonicalVoxelIR,
  stack: ResolvedResourceStack,
  options: RenderDiagnosticOptions,
): Promise<DiagnosticCardBundle> {
  const skel = extractHardFactSkeleton(ir);
  const activeBounds: Bounds3 = {
    min: { x: skel.activeBuiltBounds.min.x, y: skel.activeBuiltBounds.min.y, z: skel.activeBuiltBounds.min.z },
    max: { x: skel.activeBuiltBounds.max.x + 1, y: skel.activeBuiltBounds.max.y + 1, z: skel.activeBuiltBounds.max.z + 1 },
  };

  const pw = options.panelWidth ?? 960;
  const ph = options.panelHeight ?? 720;
  const ownedRenderer = !options.renderer;
  const renderer = options.renderer ?? new PersistentWebGLRenderer();

  try {
    // Determine primary entrance facing sorted by door count DESC (or pinned to input front facing so after-cards never flip!)
    const autoPrimaryFacade = [...skel.facades]
      .filter((f) => f.prominence === "primary")
      .sort((a, b) => b.doorCoords.length - a.doorCoords.length)[0] ?? skel.facades[0];
    const chosenFrontFacing: HorizontalDir = options.forcedFrontFacing ?? autoPrimaryFacade?.facing ?? "south";
    const primaryFacade = skel.facades.find((f) => f.facing === chosenFrontFacing) ?? autoPrimaryFacade;
    const frontAzimuth =
      chosenFrontFacing === "north" ? 180
        : chosenFrontFacing === "east" ? 90
          : chosenFrontFacing === "west" ? 270
            : 0;
    const primaryDoorMinY = primaryFacade && primaryFacade.doorCoords.length > 0
      ? Math.min(...primaryFacade.doorCoords.map((d) => d.y))
      : undefined;
    // AGENTS.md §6: NEVER label "1.62m Eye-Level" without an explicit/verified groundY anchor!
    const hasReliableEyeAnchor = options.groundY !== undefined;
    const eyeAnchorY = options.groundY ?? primaryDoorMinY ?? activeBounds.min.y;
    const frontLabel = hasReliableEyeAnchor
      ? `3. 1.62m Eye-Level Front (${chosenFrontFacing.toUpperCase()})`
      : `3. Front Elevation (${chosenFrontFacing.toUpperCase()})`;

    // 1. Real-Texture scene: SE (35°) + NW (235°) = 200° apart -> covers ALL 4 SIDES at Turn 0 with ZERO 180° duplicate on B1!
    const texScene = buildSceneMeshes(ir, stack, {
      mode: "textured",
      permissionMask: options.permissionMask,
      showEntityOverlays: true,
    });
    await renderer.loadScene(texScene);

    const camSE: CameraSpec = { label: "1. Textured SE Orbit (S+E)", azimuthDeg: 35, elevationDeg: 28 };
    const camNW: CameraSpec = { label: "2. Textured NW Orbit (N+W)", azimuthDeg: 235, elevationDeg: 28 };
    const camEye: CameraSpec = { label: frontLabel, azimuthDeg: frontAzimuth, elevationDeg: 6, eyeLevelMeters: 1.62, eyeAnchorY };

    const viewSE = await renderer.renderCamera(activeBounds, camSE, pw, ph, [0.11, 0.14, 0.20]);
    const viewNW = await renderer.renderCamera(activeBounds, camNW, pw, ph, [0.11, 0.14, 0.20]);
    const viewEye = await renderer.renderCamera(activeBounds, camEye, pw, ph, [0.11, 0.14, 0.20]);

    // 2. Semantic Clay + Lock/Entity Overlay scene (or Man-Made Terrain-Stripped view when naturalRatio > 0.40!)
    const showManmadeInPanel4 = (skel.naturalRatio ?? 0) > 0.40 && !options.permissionMask;
    const panel4Scene = buildSceneMeshes(ir, stack, {
      mode: showManmadeInPanel4 ? "textured" : "semantic_clay",
      stripNatural: showManmadeInPanel4,
      permissionMask: options.permissionMask,
      showEntityOverlays: true,
    });
    await renderer.loadScene(panel4Scene);
    const viewClay = await renderer.renderCamera(
      activeBounds,
      {
        label: showManmadeInPanel4 ? "4. Man-Made Only (Terrain Stripped)" : "4. Semantic Clay + Locks & Entities",
        azimuthDeg: (frontAzimuth + 35) % 360,
        elevationDeg: 32,
      },
      pw,
      ph,
      [0.09, 0.11, 0.16],
    );

    // 3. Multi-Story 3D Interior Cutaway Card (when >=2 stories & no explicit cutY -> 1 PNG shows up to 4 representative stories, zero basement/F4 blind spots!)
    const defaultCutY = options.cutY ?? Math.floor(skel.activeBuiltBounds.min.y + (skel.activeBuiltBounds.max.y - skel.activeBuiltBounds.min.y) * 0.45);
    const stories = skel.stories ?? [];
    let cut3dPng: Uint8Array;

    if (options.cutY === undefined && stories.length >= 2) {
      // Select up to 4 representative stories: always keep lowest + highest, plus the 2 largest-area middle floors (prevents tiny balcony ledges from dropping main halls!)
      let picked = stories;
      if (stories.length > 4) {
        const first = stories[0]!;
        const last = stories[stories.length - 1]!;
        const middleByArea = stories
          .slice(1, -1)
          .sort((a, b) => b.area - a.area)
          .slice(0, 2)
          .sort((a, b) => a.yFloor - b.yFloor);
        picked = [first, ...middleByArea, last];
      }
      const storyViews: RenderedView[] = [];
      for (let si = 0; si < picked.length; si++) {
        const st = picked[si]!;
        const nextSt = picked[si + 1];
        const yLoCut = Math.max(0, st.yFloor - 1);
        const upperLimit = nextSt ? Math.min(nextSt.yFloor - 1, st.ceilingY - 1) : st.ceilingY - 1;
        // Cap at yFloor + 3 so floor + 3-tall walls/doors/furniture show crisply without capturing upper roof eaves!
        const yHiCut = Math.max(yLoCut + 1, Math.min(ir.size.y - 1, upperLimit, st.yFloor + 3));
        const stScene = buildSceneMeshes(ir, stack, {
          mode: "textured",
          cutYMin: yLoCut,
          cutYMax: yHiCut,
          permissionMask: options.permissionMask,
          showEntityOverlays: true,
        });
        await renderer.loadScene(stScene);
        const stBounds: Bounds3 = {
          min: { x: Math.min(activeBounds.min.x, st.bounds.min.x), y: yLoCut, z: Math.min(activeBounds.min.z, st.bounds.min.z) },
          max: { x: Math.max(activeBounds.max.x, st.bounds.max.x + 1), y: yHiCut + 1, z: Math.max(activeBounds.max.z, st.bounds.max.z + 1) },
        };
        const sv = await renderer.renderCamera(
          stBounds,
          { label: `${st.storyId.toUpperCase()} Interior Y=${yLoCut}..${yHiCut} (${st.enclosure}, floor=${st.yFloor})`, azimuthDeg: 35, elevationDeg: 48 },
          pw,
          ph,
          [0.11, 0.14, 0.20],
        );
        storyViews.push(sv);
      }
      // If 2 or 3 stories, fill slot 4 with Top-Down Roof overview (zero wasted blank slot!)
      while (storyViews.length < 4) {
        await renderer.loadScene(texScene);
        const topLabel = storyViews.length === 3 ? "Top-Down Roof Plan (North=Up, East=Right)" : "NW Rear Elevated Check";
        const topCam: CameraSpec = storyViews.length === 3
          ? { label: topLabel, azimuthDeg: 0, elevationDeg: 78 }
          : { label: topLabel, azimuthDeg: 315, elevationDeg: 32 };
        storyViews.push(await renderer.renderCamera(activeBounds, topCam, pw, ph, [0.11, 0.14, 0.20]));
      }
      cut3dPng = await renderer.compose2x2CardCrisp(
        [storyViews[0]!, storyViews[1]!, storyViews[2]!, storyViews[3]!],
        `${options.buildName} — Multi-Story Interior Cutaways (${stories.length} detected stories)`,
        `Active Bounds: [${skel.activeBuiltBounds.min.x}..${skel.activeBuiltBounds.max.x}, Y=${skel.activeBuiltBounds.min.y}..${skel.activeBuiltBounds.max.y}, ${skel.activeBuiltBounds.min.z}..${skel.activeBuiltBounds.max.z}]  |  BE=${ir.sidecar.blockEntities.length}  Entities=${ir.sidecar.entities.length}`,
      );
    } else {
      const cutScene = buildSceneMeshes(ir, stack, {
        mode: "textured",
        cutYMax: defaultCutY,
        permissionMask: options.permissionMask,
        showEntityOverlays: true,
      });
      await renderer.loadScene(cutScene);
      const cutBounds: Bounds3 = {
        min: activeBounds.min,
        max: { x: activeBounds.max.x, y: Math.min(activeBounds.max.y, defaultCutY + 1), z: activeBounds.max.z },
      };
      const cutView = await renderer.renderCamera(cutBounds, { label: `3D Cutaway Y <= ${defaultCutY}`, azimuthDeg: 35, elevationDeg: 46 }, 1280, 960, [0.11, 0.14, 0.20]);
      cut3dPng = await renderer.composeLabeledImageCrisp(
        cutView.pngBytes,
        `${options.buildName} — 3D Interior Cutaway (Y <= ${defaultCutY})`,
        `Active Bounds: [${skel.activeBuiltBounds.min.x}..${skel.activeBuiltBounds.max.x}, Y=${skel.activeBuiltBounds.min.y}..${skel.activeBuiltBounds.max.y}, ${skel.activeBuiltBounds.min.z}..${skel.activeBuiltBounds.max.z}]  |  BE=${ir.sidecar.blockEntities.length}  Entities=${ir.sidecar.entities.length}`,
      );
    }

    // 4. Crisp Sans-Serif + 96x96 Strict Nearest-Neighbor Vanilla vs Pack Comparison Sheet
    const packLabelFull = stack.customPacks.length > 0 ? stack.customPacks.map((p) => p.label).join(" + ") : "Vanilla 1.21.11";
    const selectedEntries = selectBlocksForPackComparison(ir, stack, 16);
    const packComparePng = await renderer.composePackCompareCrisp({
      title: `${options.buildName} — Vanilla vs Pack (Nearest-Neighbor, Functional/Building Priority)`,
      subtitle: `Left: Vanilla 1.21.11  |  Right: ${packLabelFull}  |  Excludes fluids & >35% transparent sprites`,
      tilePx: 96,
      cols: Math.min(4, Math.max(1, selectedEntries.length)),
      items: selectedEntries.map(({ blockId, count, comp }) => ({
        shortId: blockId.replace(/^minecraft:/, ""),
        drift: comp.drift.visualDrift,
        metaStr: `N=${count}  ${comp.drift.visualDrift === "HIGH" ? "HIGH DRIFT" : comp.drift.visualDrift === "LOW" ? "LOW DRIFT" : "SAME"}  ΔE=${comp.drift.deltaE.toFixed(2)}`,
        vanillaB64: comp.vanillaImg ? Buffer.from(encodePng({ width: comp.vanillaImg.width, height: comp.vanillaImg.height, data: comp.vanillaImg.data, channels: 4, depth: 8 })).toString("base64") : null,
        packB64: comp.packImg ? Buffer.from(encodePng({ width: comp.packImg.width, height: comp.packImg.height, data: comp.packImg.data, channels: 4, depth: 8 })).toString("base64") : null,
      })),
    });
    const drifts = selectedEntries.map((e) => e.comp.drift);
    const packComparison: PackComparisonSheetResult = {
      pngBytes: packComparePng,
      width: 0,
      height: 0,
      blocks: drifts,
      highDriftBlocks: drifts.filter((d) => d.visualDrift === "HIGH").map((d) => d.blockId),
    };

    // 5. Pure CPU 2D cutY Plans & Cross-Sections (strict zero overlap)
    const yLo = skel.activeBuiltBounds.min.y + 1;
    const yMid = defaultCutY;
    const yHi = Math.max(yMid + 1, skel.activeBuiltBounds.max.y - 2);
    const midX = Math.floor((skel.activeBuiltBounds.min.x + skel.activeBuiltBounds.max.x) / 2);
    const midZ = Math.floor((skel.activeBuiltBounds.min.z + skel.activeBuiltBounds.max.z) / 2);
    const slicePanels: CutSlicePanelSpec[] = [
      { kind: "plan_y", coord: Math.min(ir.size.y - 1, yLo), label: `PLAN Y=${Math.min(ir.size.y - 1, yLo)}` },
      { kind: "plan_y", coord: Math.min(ir.size.y - 1, yMid), label: `PLAN Y=${Math.min(ir.size.y - 1, yMid)}` },
      { kind: "plan_y", coord: Math.min(ir.size.y - 1, yHi), label: `PLAN Y=${Math.min(ir.size.y - 1, yHi)}` },
      { kind: "section_x", coord: midX, label: `SEC X=${midX}` },
      { kind: "section_z", coord: midZ, label: `SEC Z=${midZ}` },
    ];
    const cutSliceRes = renderCutSliceSheet(ir, stack, slicePanels, `${options.buildName.toUpperCase()} | CUT-Y PLANS & SECTIONS`);
    const xrayRes = (skel.naturalRatio ?? 0) > 0.30 || skel.undergroundVoids.length > 0
      ? renderFullDepthXRay(ir, `${options.buildName.toUpperCase()} | FULL-DEPTH X-RAY`)
      : undefined;

    const headerTitle = `${options.buildName}  |  ${ir.size.x}×${ir.size.y}×${ir.size.z}  |  DataVersion ${ir.dataVersion}`;
    const headerSub = `BlockEntities: ${ir.sidecar.blockEntities.length}   Entities: ${ir.sidecar.entities.length}   Clusters: ${skel.clusters.length}   Stories: ${stories.length}   High-Drift: ${packComparison.highDriftBlocks.length}   Pack: ${packLabelFull}`;
    const diagnosticCardPng = await renderer.compose2x2CardCrisp([viewSE, viewNW, viewEye, viewClay], headerTitle, headerSub);

    return {
      diagnosticCardPng,
      cutSlicePng: cutSliceRes.pngBytes,
      cut3dPng,
      ...(xrayRes ? { xrayPng: xrayRes.pngBytes } : {}),
      packComparison,
      activeBounds,
      primaryFrontFacing: chosenFrontFacing,
    };
  } finally {
    if (ownedRenderer) await renderer.close();
  }
}

export interface FastDiagnosticCardOptions {
  readonly buildName: string;
  readonly cutY?: number;
  readonly groundY?: number;
  readonly forcedFrontFacing?: HorizontalDir;
  readonly permissionMask?: Uint8Array;
  readonly darkSpots?: SpawnableDarkSpotSet;
  readonly blockLight?: Uint8Array;
  readonly skyLight?: Uint8Array;
  readonly skeleton?: TopologySkeletonJSON;
  /** Optional prebuilt scene meshes to skip meshing entirely (e.g. when daemon already cached it). */
  readonly prebuiltScene?: BuiltSceneMeshes;
  /** Optional inclusive voxel focus box (e.g. `diff.changedBounds` or a specific cluster) for GPU-clipped close-up panels. */
  readonly focusBounds?: Bounds3;
  /**
   * "grid" (default): 1 composite 2x2 JPEG (800x600 x 4 = 1624x1338 <= 350 KiB) for single-image hosts like dsh.
   * "separate": 4 standalone 1280x960 2x SSAA JPEGs (total <= 600 KiB -> <=800 KiB base64) so models inspect each angle at full resolution!
   */
  readonly layout?: "grid" | "separate";
  readonly panelWidth?: number; // default 800 for grid, 1280 for separate
  readonly panelHeight?: number; // default 600 for grid, 960 for separate
  readonly format?: "jpeg" | "png"; // default "jpeg"
  readonly maxBytes?: number; // default 350 KiB for grid, 600 KiB total for separate
  readonly maxBytesPerImage?: number; // optional per-image cap in separate mode
  readonly jpegQuality?: number; // default 0.90
  readonly supersample?: number | "auto"; // default "auto" (2x GPU SSAA, weak-device auto-clamped)
  readonly nightMix?: number; // optional night warm-light blend on Panel 4
  readonly nightPanel4?: boolean; // render Panel 4 as Night Warm-Light (+ optional dark spots) instead of Cutaway
  readonly showLocksOnPanel2?: boolean;
  readonly showDarkSpotsOnPanel4?: boolean;
  readonly hideFluids?: boolean;
  readonly forceCpuFallback?: boolean; // test/headless pure-CPU 2D fallback explicitly
  readonly renderer?: PersistentWebGLRenderer;
}

export interface FastDiagnosticCardResult {
  readonly layout: "grid" | "separate";
  readonly imageBytes: Uint8Array;
  /** Populated in both modes (1 item in "grid", 4 standalone images in "separate") for uniform MCP & disk handling. */
  readonly images: readonly FastSeparateImageItem[];
  readonly totalBytes: number;
  readonly mimeType: "image/jpeg" | "image/png";
  readonly width: number;
  readonly height: number;
  readonly activeBounds: Bounds3;
  readonly primaryFrontFacing: HorizontalDir;
  readonly is2dFallback: boolean;
  readonly fallbackNotice?: string;
  readonly qualityUsed?: number;
  readonly supersampleUsed?: number;
  readonly isSoftwareRenderer?: boolean;
  readonly timingsMs: {
    readonly meshMs: number;
    readonly uploadMs: number;
    readonly renderMs: number;
    readonly totalMs: number;
  };
}

/**
 * Pure-CPU 2D Fallback Renderer (zero Edge/Chrome/Playwright required!):
 * Renders 2 orthographic exterior elevations (South + East with depth shading) + 2D horizontal plan + cross-section
 * into a crisp PNG with a prominent banner explaining how to enable 3D rendering.
 */
export function renderCpu2dFallbackCard(
  ir: CanonicalVoxelIR,
  stack: ResolvedResourceStack,
  options: {
    readonly buildName: string;
    readonly cutY?: number;
    readonly skeleton?: TopologySkeletonJSON;
    readonly notice?: string;
  },
): { readonly pngBytes: Uint8Array; readonly width: number; readonly height: number; readonly activeBounds: Bounds3 } {
  const skel = options.skeleton ?? extractHardFactSkeleton(ir);
  const ab = skel.activeBuiltBounds;
  const activeBounds: Bounds3 = {
    min: ab.min,
    max: { x: ab.max.x + 1, y: ab.max.y + 1, z: ab.max.z + 1 },
  };
  const { size, presence, palette, paletteIndices } = ir;
  const primaryStory =
    skel.stories && skel.stories.length > 0
      ? [...skel.stories].sort((a, b) => b.area - a.area || a.yFloor - b.yFloor)[0]!
      : undefined;
  const primaryCluster = skel.clusters[0];
  const smartCutY = primaryStory
    ? Math.min(size.y - 1, primaryStory.yFloor + 2)
    : Math.floor((ab.min.y + ab.max.y) / 2);
  const cutY = Math.max(0, Math.min(size.y - 1, options.cutY ?? smartCutY));
  const secRefBounds = primaryStory?.bounds ?? primaryCluster?.bounds ?? ab;
  const midX = Math.max(0, Math.min(size.x - 1, Math.floor((secRefBounds.min.x + secRefBounds.max.x) / 2)));

  const colorCache = new Map<string, readonly [number, number, number]>();
  const colorOf = (blockId: string): readonly [number, number, number] => {
    const c = colorCache.get(blockId);
    if (c) return c;
    let rgb: readonly [number, number, number];
    if (blockId.includes("glass")) rgb = [110, 195, 225];
    else if (blockId.endsWith("_door")) rgb = [60, 200, 145];
    else if (/(chest|furnace|bed|barrel|anvil)/.test(blockId)) rgb = [235, 175, 50];
    else if (!blockId.endsWith("_ore") && /(redstone|repeater|comparator|piston|observer|hopper)/.test(blockId)) rgb = [225, 65, 65];
    else {
      const comp = inspectBlockVisualDrift(stack, blockId);
      rgb = comp.packStats
        ? [comp.packStats.meanRgba[0], comp.packStats.meanRgba[1], comp.packStats.meanRgba[2]]
        : [152, 162, 178];
    }
    colorCache.set(blockId, rgb);
    return rgb;
  };

  const spanX = Math.max(1, ab.max.x - ab.min.x + 1);
  const spanY = Math.max(1, ab.max.y - ab.min.y + 1);
  const spanZ = Math.max(1, ab.max.z - ab.min.z + 1);
  const pw = 420, ph = 300;
  const pad = 12, gap = 10, headerH = 54, titleH = 24;
  const cellW = pw, cellH = ph + titleH;
  const imgW = pad * 2 + cellW * 2 + gap;
  const imgH = pad * 2 + headerH + cellH * 2 + gap;
  const rgba = new Uint8Array(imgW * imgH * 4);

  drawRect(rgba, imgW, imgH, 0, 0, imgW, imgH, [16, 20, 27, 255]);
  drawRect(rgba, imgW, imgH, 0, 0, imgW, headerH, [42, 32, 22, 255]);
  drawBitmapText(rgba, imgW, imgH, `${options.buildName.toUpperCase()} | 2D CPU FALLBACK`, pad, 10, 2, [252, 211, 77, 255]);
  drawBitmapText(
    rgba, imgW, imgH,
    (options.notice ?? "NO LOCAL EDGE/CHROME FOUND - INSTALL EDGE/CHROME OR SET RENOBLOCK_BROWSER_PATH").slice(0, Math.floor((imgW - pad * 2) / 6)),
    pad, 36, 1, [226, 204, 168, 255],
  );

  const drawPanel = (
    idx: number,
    label: string,
    gridW: number,
    gridH: number,
    sample: (gx: number, gy: number) => readonly [number, number, number] | null,
  ) => {
    const col = idx % 2, row = Math.floor(idx / 2);
    const cx = pad + col * (cellW + gap);
    const cy = pad + headerH + row * (cellH + gap);
    drawRect(rgba, imgW, imgH, cx, cy, cellW, titleH, [34, 41, 54, 255]);
    const tw = measureBitmapText(label, 1).width;
    drawBitmapText(rgba, imgW, imgH, label, cx + Math.floor((cellW - tw) / 2), cy + 8, 1, [238, 244, 252, 255]);
    drawRect(rgba, imgW, imgH, cx, cy + titleH, pw, ph, [14, 18, 25, 255]);

    const scale = Math.max(1, Math.min(12, Math.floor(Math.min((pw - 16) / gridW, (ph - 16) / gridH))));
    const drawW = gridW * scale;
    const drawH = gridH * scale;
    const ox = cx + Math.floor((pw - drawW) / 2);
    const oy = cy + titleH + Math.floor((ph - drawH) / 2);
    for (let gy = 0; gy < gridH; gy++) {
      for (let gx = 0; gx < gridW; gx++) {
        const rgb = sample(gx, gy);
        if (!rgb) continue;
        drawRect(rgba, imgW, imgH, ox + gx * scale, oy + gy * scale, scale, scale, [rgb[0], rgb[1], rgb[2], 255]);
      }
    }
  };

  // Panel 1: South Orthographic Elevation (+Z looking -Z) with subtle depth shading
  drawPanel(0, `1. 2D ELEV SOUTH (Y=${ab.min.y}..${ab.max.y})`, spanX, spanY, (gx, gy) => {
    const x = ab.min.x + gx;
    const y = ab.max.y - gy;
    for (let z = ab.max.z; z >= ab.min.z; z--) {
      const vi = voxelIndex(x, y, z, size);
      if (presence[vi] !== VoxelPresence.BLOCK) continue;
      const base = colorOf(palette[paletteIndices[vi]!]!.blockId);
      const shade = Math.max(0.55, 1 - ((ab.max.z - z) / Math.max(1, spanZ)) * 0.42);
      return [Math.round(base[0] * shade), Math.round(base[1] * shade), Math.round(base[2] * shade)];
    }
    return null;
  });

  // Panel 2: East Orthographic Elevation (+X looking -X) with depth shading
  drawPanel(1, `2. 2D ELEV EAST (Y=${ab.min.y}..${ab.max.y})`, spanZ, spanY, (gx, gy) => {
    const z = ab.min.z + gx;
    const y = ab.max.y - gy;
    for (let x = ab.max.x; x >= ab.min.x; x--) {
      const vi = voxelIndex(x, y, z, size);
      if (presence[vi] !== VoxelPresence.BLOCK) continue;
      const base = colorOf(palette[paletteIndices[vi]!]!.blockId);
      const shade = Math.max(0.55, 1 - ((ab.max.x - x) / Math.max(1, spanX)) * 0.42);
      return [Math.round(base[0] * shade), Math.round(base[1] * shade), Math.round(base[2] * shade)];
    }
    return null;
  });

  // Panel 3: Horizontal Floor Plan at cutY
  drawPanel(2, `3. 2D PLAN Y=${cutY}`, spanX, spanZ, (gx, gy) => {
    const vi = voxelIndex(ab.min.x + gx, cutY, ab.min.z + gy, size);
    if (presence[vi] !== VoxelPresence.BLOCK) return null;
    return colorOf(palette[paletteIndices[vi]!]!.blockId);
  });

  // Panel 4: Vertical Cross-Section at midX
  drawPanel(3, `4. 2D SECTION X=${midX}`, spanZ, spanY, (gx, gy) => {
    const vi = voxelIndex(midX, ab.max.y - gy, ab.min.z + gx, size);
    if (presence[vi] !== VoxelPresence.BLOCK) return null;
    return colorOf(palette[paletteIndices[vi]!]!.blockId);
  });

  const pngBytes = encodePng({ width: imgW, height: imgH, data: rgba, channels: 4, depth: 8 });
  return { pngBytes, width: imgW, height: imgH, activeBounds };
}

/**
 * Fast 640x480 2x2 JPEG diagnostic card renderer (D-20 Slice 1 target: <=6s on 100^3 B3 & <=280 KiB JPEG!):
 * - Single `buildSceneMeshes` + single `loadScene` + GPU `uClipMin`/`uClipMax` cutaway + 0ms `uNightMix` + detached overlays
 * - Gracefully degrades to pure-CPU 2D elevations & slices when no local Chromium/Edge exists.
 */
export async function renderFastDiagnosticCard(
  ir: CanonicalVoxelIR,
  stack: ResolvedResourceStack,
  options: FastDiagnosticCardOptions,
): Promise<FastDiagnosticCardResult> {
  const tStart = performance.now();
  const skel = options.skeleton ?? extractHardFactSkeleton(ir);
  const activeBounds: Bounds3 = {
    min: { x: skel.activeBuiltBounds.min.x, y: skel.activeBuiltBounds.min.y, z: skel.activeBuiltBounds.min.z },
    max: { x: skel.activeBuiltBounds.max.x + 1, y: skel.activeBuiltBounds.max.y + 1, z: skel.activeBuiltBounds.max.z + 1 },
  };
  const autoPrimaryFacade = [...skel.facades]
    .filter((f) => f.prominence === "primary")
    .sort((a, b) => b.doorCoords.length - a.doorCoords.length)[0] ?? skel.facades[0];
  const chosenFrontFacing: HorizontalDir = options.forcedFrontFacing ?? autoPrimaryFacade?.facing ?? "south";
  const primaryFacade = skel.facades.find((f) => f.facing === chosenFrontFacing) ?? autoPrimaryFacade;
  const frontAzimuth =
    chosenFrontFacing === "north" ? 180
      : chosenFrontFacing === "east" ? 90
        : chosenFrontFacing === "west" ? 270
          : 0;
  const primaryDoorMinY = primaryFacade && primaryFacade.doorCoords.length > 0
    ? Math.min(...primaryFacade.doorCoords.map((d) => d.y))
    : undefined;
  const hasExplicitGround = options.groundY !== undefined;
  const eyeAnchorY = options.groundY ?? primaryDoorMinY ?? activeBounds.min.y;
  const frontLabel = hasExplicitGround
    ? `3. 1.62m Eye-Level Front (${chosenFrontFacing.toUpperCase()})`
    : `3. Front Elevation (${chosenFrontFacing.toUpperCase()})`;

  // Prefer the largest habitable story (+2 headroom) so terrain-heavy survival bases slice through real rooms, not bedrock!
  const primaryStory =
    skel.stories && skel.stories.length > 0
      ? [...skel.stories].sort((a, b) => b.area - a.area || a.yFloor - b.yFloor)[0]!
      : undefined;
  const defaultCutY = options.cutY ?? (
    primaryStory
      ? Math.min(ir.size.y - 1, primaryStory.yFloor + 2)
      : Math.floor(skel.activeBuiltBounds.min.y + (skel.activeBuiltBounds.max.y - skel.activeBuiltBounds.min.y) * 0.48)
  );

  const layout = options.layout ?? "grid";

  if (options.forceCpuFallback) {
    const fb = renderCpu2dFallbackCard(ir, stack, { buildName: options.buildName, cutY: defaultCutY, skeleton: skel });
    const totalMs = Number((performance.now() - tStart).toFixed(1));
    const fbItem: FastSeparateImageItem = {
      label: `${options.buildName} (2D CPU Fallback)`,
      bytes: fb.pngBytes,
      mimeType: "image/png",
      width: fb.width,
      height: fb.height,
    };
    return {
      layout,
      imageBytes: fb.pngBytes,
      images: [fbItem],
      totalBytes: fb.pngBytes.byteLength,
      mimeType: "image/png",
      width: fb.width,
      height: fb.height,
      activeBounds: fb.activeBounds,
      primaryFrontFacing: chosenFrontFacing,
      is2dFallback: true,
      fallbackNotice: "3D headless render unavailable: rendered pure-CPU 2D elevations & slices (install Edge/Chrome or set RENOBLOCK_BROWSER_PATH).",
      timingsMs: { meshMs: 0, uploadMs: 0, renderMs: totalMs, totalMs },
    };
  }

  const ownedRenderer = !options.renderer;
  const renderer = options.renderer ?? new PersistentWebGLRenderer();

  try {
    const tMesh0 = performance.now();
    const scene = options.prebuiltScene ?? buildSceneMeshes(ir, stack, {
      mode: "textured",
      ...(options.hideFluids ? { hideFluids: true } : {}),
      permissionMask: options.permissionMask,
      darkSpots: options.darkSpots,
      blockLight: options.blockLight,
      skyLight: options.skyLight,
      showEntityOverlays: true,
      detachOverlays: true,
    });
    const meshMs = Number((performance.now() - tMesh0).toFixed(1));

    const tUp0 = performance.now();
    await renderer.loadScene(scene);
    const uploadMs = Number((performance.now() - tUp0).toFixed(1));

    const tRend0 = performance.now();
    // Use actual rendered mesh bounds for unclipped full-scene Panels 1 & 2 so overall terrain/silhouette context stays intact!
    const sceneBounds: Bounds3 = { min: scene.boundsMin, max: scene.boundsMax };

    // Option A+ (D-21): Smart local GPU focus on Panel 3 & 4 when `focusBounds` is supplied OR when natural terrain >40% buries houses!
    const clampBox = (b: Bounds3, pad = 2): Bounds3 => ({
      min: {
        x: Math.max(0, b.min.x - pad),
        y: Math.max(0, b.min.y - pad),
        z: Math.max(0, b.min.z - pad),
      },
      max: {
        x: Math.min(ir.size.x - 1, b.max.x + pad),
        y: Math.min(ir.size.y - 1, b.max.y + pad),
        z: Math.min(ir.size.z - 1, b.max.z + pad),
      },
    });
    const toWorldBounds = (inclusiveVox: Bounds3): Bounds3 => ({
      min: { x: inclusiveVox.min.x, y: inclusiveVox.min.y, z: inclusiveVox.min.z },
      max: { x: inclusiveVox.max.x + 1, y: inclusiveVox.max.y + 1, z: inclusiveVox.max.z + 1 },
    });

    // When terrain dominates (>40%) and no explicit focusBounds is passed, auto-focus Panels 3 & 4 vertically on the surface built band!
    const autoTerrainFocusY: Bounds3 | undefined =
      !options.focusBounds && (skel.naturalRatio ?? 0) > 0.40 && primaryStory
        ? {
            min: { x: 0, y: Math.max(0, primaryStory.yFloor - 4), z: 0 },
            max: { x: ir.size.x - 1, y: Math.min(ir.size.y - 1, skel.activeBuiltBounds.max.y + 2), z: ir.size.z - 1 },
          }
        : undefined;
    const explicitFocusClip: Bounds3 | undefined = options.focusBounds ? clampBox(options.focusBounds, 3) : undefined;
    const focusClip: Bounds3 | undefined = explicitFocusClip ?? autoTerrainFocusY;
    const focusFrameBounds: Bounds3 = focusClip ? toWorldBounds(focusClip) : sceneBounds;

    // Y-only GPU cutaway keeps X/Z unclipped across full volume (or matches explicit focusBounds when zooming into a sub-build!)
    const cutClipBounds: Bounds3 = focusClip
      ? {
          min: focusClip.min,
          max: { x: focusClip.max.x, y: Math.max(focusClip.min.y + 1, Math.min(focusClip.max.y, defaultCutY)), z: focusClip.max.z },
        }
      : {
          min: { x: 0, y: 0, z: 0 },
          max: { x: ir.size.x - 1, y: defaultCutY, z: ir.size.z - 1 },
        };
    const cutFrameBounds: Bounds3 = toWorldBounds(cutClipBounds);

    const focusTag = explicitFocusClip
      ? ` [Focus Y=${explicitFocusClip.min.y}..${explicitFocusClip.max.y}]`
      : autoTerrainFocusY
        ? ` [Surface Y=${autoTerrainFocusY.min.y}..${autoTerrainFocusY.max.y}]`
        : "";
    const panel3Label = `${frontLabel}${focusTag}`;

    const nightP4 = Boolean(options.nightPanel4 || (options.nightMix !== undefined && options.nightMix > 0.01));
    const panel4: FastCardPanelSpec = nightP4
      ? {
          label: `${options.showDarkSpotsOnPanel4 ? "4. Night Warm-Light + Dark Spots" : "4. Night Warm-Light Preview"}${focusTag}`,
          bounds: focusFrameBounds,
          camera: { label: "4. Night", azimuthDeg: (frontAzimuth + 35) % 360, elevationDeg: 28 },
          ...(focusClip ? { clipBounds: focusClip } : {}),
          bgColor: DEFAULT_NIGHT_BG,
          nightMix: options.nightMix ?? 1.0,
          showLocks: false,
          showEntities: false,
          showDarkSpots: Boolean(options.showDarkSpotsOnPanel4 && scene.darkSpotsOverlay),
        }
      : {
          label: `4. GPU Cutaway Interior (Y=${cutClipBounds.min.y}..${cutClipBounds.max.y})`,
          bounds: cutFrameBounds,
          camera: { label: "4. Cutaway", azimuthDeg: 35, elevationDeg: 46 },
          bgColor: DEFAULT_DAY_BG,
          clipBounds: cutClipBounds,
          nightMix: 0,
          showLocks: Boolean(options.permissionMask),
          showEntities: true,
          showDarkSpots: Boolean(options.showDarkSpotsOnPanel4 && scene.darkSpotsOverlay),
        };

    const panels: FastCardPanelSpec[] = [
      {
        label: "1. Textured SE Orbit (Full Context)",
        bounds: sceneBounds,
        camera: { label: "1. SE", azimuthDeg: 35, elevationDeg: 28 },
        bgColor: DEFAULT_DAY_BG,
        nightMix: 0,
        showLocks: false,
        showEntities: true,
        showDarkSpots: false,
      },
      {
        label: `${options.showLocksOnPanel2 && options.permissionMask ? "2. NW Orbit + 4-Tier Locks" : "2. Textured NW Orbit (N+W)"}${focusClip ? focusTag : ""}`,
        bounds: focusClip ? focusFrameBounds : sceneBounds,
        camera: { label: "2. NW", azimuthDeg: 235, elevationDeg: 28 },
        ...(focusClip ? { clipBounds: focusClip } : {}),
        bgColor: DEFAULT_DAY_BG,
        nightMix: 0,
        showLocks: Boolean(options.showLocksOnPanel2 && options.permissionMask),
        showEntities: true,
        showDarkSpots: false,
      },
      {
        label: panel3Label,
        bounds: focusFrameBounds,
        camera: hasExplicitGround
          ? { label: panel3Label, azimuthDeg: frontAzimuth, elevationDeg: 6, eyeLevelMeters: 1.62, eyeAnchorY }
          : { label: panel3Label, azimuthDeg: frontAzimuth, elevationDeg: 14 },
        ...(focusClip ? { clipBounds: focusClip } : {}),
        bgColor: DEFAULT_DAY_BG,
        nightMix: 0,
        showLocks: false,
        showEntities: true,
        showDarkSpots: false,
      },
      panel4,
    ];

    const packLabelFull = stack.customPacks.length > 0 ? stack.customPacks.map((p) => p.label).join(" + ") : "Vanilla 1.21.11";
    const headerTitle = `${options.buildName}  |  ${ir.size.x}×${ir.size.y}×${ir.size.z}  |  DV ${ir.dataVersion}`;
    const headerSub = `BE: ${ir.sidecar.blockEntities.length}   Entities: ${ir.sidecar.entities.length}   Clusters: ${skel.clusters.length}   Stories: ${(skel.stories ?? []).length}   Pack: ${packLabelFull}`;

    if (layout === "separate") {
      const sepRes = await renderer.renderFastSeparateJpegs(
        panels,
        `${options.buildName} (${ir.size.x}×${ir.size.y}×${ir.size.z})  |  ${headerSub}`,
        {
          panelWidth: options.panelWidth ?? 1280,
          panelHeight: options.panelHeight ?? 960,
          format: options.format ?? "jpeg",
          jpegQuality: options.jpegQuality ?? 0.90,
          totalMaxBytes: options.maxBytes ?? 600 * 1024,
          ...(options.maxBytesPerImage !== undefined ? { maxBytesPerImage: options.maxBytesPerImage } : {}),
          contourProbes: 6,
          supersample: options.supersample ?? "auto",
        },
      );
      const renderMs = Number((performance.now() - tRend0).toFixed(1));
      const totalMs = Number((performance.now() - tStart).toFixed(1));
      const first = sepRes.images[0]!;
      return {
        layout: "separate",
        imageBytes: first.bytes,
        images: sepRes.images,
        totalBytes: sepRes.totalBytes,
        mimeType: first.mimeType,
        width: first.width,
        height: first.height,
        activeBounds,
        primaryFrontFacing: chosenFrontFacing,
        is2dFallback: false,
        ...(first.qualityUsed !== undefined ? { qualityUsed: first.qualityUsed } : {}),
        ...(sepRes.supersampleUsed !== undefined ? { supersampleUsed: sepRes.supersampleUsed } : {}),
        ...(sepRes.isSoftwareRenderer !== undefined ? { isSoftwareRenderer: sepRes.isSoftwareRenderer } : {}),
        timingsMs: { meshMs, uploadMs, renderMs, totalMs },
      };
    }

    const res = await renderer.renderFastCardJpeg(panels, headerTitle, headerSub, {
      panelWidth: options.panelWidth ?? 800,
      panelHeight: options.panelHeight ?? 600,
      format: options.format ?? "jpeg",
      jpegQuality: options.jpegQuality ?? 0.90,
      maxBytes: options.maxBytes ?? 350 * 1024,
      contourProbes: 6,
      supersample: options.supersample ?? "auto",
    });
    const renderMs = Number((performance.now() - tRend0).toFixed(1));
    const totalMs = Number((performance.now() - tStart).toFixed(1));
    const gridItem: FastSeparateImageItem = {
      label: headerTitle,
      bytes: res.bytes,
      mimeType: res.mimeType,
      width: res.width,
      height: res.height,
      ...(res.qualityUsed !== undefined ? { qualityUsed: res.qualityUsed } : {}),
    };

    return {
      layout: "grid",
      imageBytes: res.bytes,
      images: [gridItem],
      totalBytes: res.bytes.byteLength,
      mimeType: res.mimeType,
      width: res.width,
      height: res.height,
      activeBounds,
      primaryFrontFacing: chosenFrontFacing,
      is2dFallback: false,
      ...(res.qualityUsed !== undefined ? { qualityUsed: res.qualityUsed } : {}),
      ...(res.supersampleUsed !== undefined ? { supersampleUsed: res.supersampleUsed } : {}),
      ...(res.isSoftwareRenderer !== undefined ? { isSoftwareRenderer: res.isSoftwareRenderer } : {}),
      timingsMs: { meshMs, uploadMs, renderMs, totalMs },
    };
  } catch (err) {
    if (err instanceof BrowserUnavailableError) {
      const fb = renderCpu2dFallbackCard(ir, stack, { buildName: options.buildName, cutY: defaultCutY, skeleton: skel });
      const totalMs = Number((performance.now() - tStart).toFixed(1));
      const fbItem: FastSeparateImageItem = {
        label: `${options.buildName} (2D CPU Fallback)`,
        bytes: fb.pngBytes,
        mimeType: "image/png",
        width: fb.width,
        height: fb.height,
      };
      return {
        layout,
        imageBytes: fb.pngBytes,
        images: [fbItem],
        totalBytes: fb.pngBytes.byteLength,
        mimeType: "image/png",
        width: fb.width,
        height: fb.height,
        activeBounds: fb.activeBounds,
        primaryFrontFacing: chosenFrontFacing,
        is2dFallback: true,
        fallbackNotice: `3D headless render unavailable (${err.message}). Degraded cleanly to pure-CPU 2D elevations & slices.`,
        timingsMs: { meshMs: 0, uploadMs: 0, renderMs: totalMs, totalMs },
      };
    }
    throw err;
  } finally {
    if (ownedRenderer) await renderer.close();
  }
}

const ANGLE_AZIMUTH: Readonly<Record<SemanticViewAngle, number>> = {
  S: 0, SE: 40, E: 90, NE: 135, N: 180, NW: 225, W: 270, SW: 315, top: 90,
};

export interface PackOklabLookupResult {
  readonly lookup: (blockId: string) => readonly [number, number, number] | undefined;
  readonly overriddenRatio: number;
}

const packOklabCacheByStack = new WeakMap<
  ResolvedResourceStack,
  Map<string, readonly [number, number, number] | undefined>
>();

function isBlockTexturePngPath(relPath: string): boolean {
  return relPath.startsWith("assets/minecraft/textures/block/") && relPath.endsWith(".png");
}

/**
 * Builds a cached real-texture OKLab color lookup for a `ResolvedResourceStack`
 * plus the share (0..1) of block textures overridden by custom resource packs.
 * Intended to feed `extractHardFactSkeleton(..., { packOklabLookup, packOverriddenRatio })`
 * with real custom-pack colors instead of vanilla approximations.
 */
export function buildPackOklabLookup(stack: ResolvedResourceStack): PackOklabLookupResult {
  let cache = packOklabCacheByStack.get(stack);
  if (!cache) {
    cache = new Map<string, readonly [number, number, number] | undefined>();
    packOklabCacheByStack.set(stack, cache);
  }

  let totalBlockTex = 0;
  for (const relPath of stack.mergedFiles.keys()) {
    if (isBlockTexturePngPath(relPath)) totalBlockTex++;
  }
  let overriddenBlockTex = 0;
  for (const relPath of stack.overriddenPaths) {
    if (isBlockTexturePngPath(relPath)) overriddenBlockTex++;
  }
  const overriddenRatio =
    totalBlockTex > 0 ? Math.max(0, Math.min(1, overriddenBlockTex / totalBlockTex)) : 0;

  const lookup = (blockId: string): readonly [number, number, number] | undefined => {
    const fullId = blockId.includes(":") ? blockId : `minecraft:${blockId}`;
    if (cache!.has(fullId)) return cache!.get(fullId);

    const texPath = resolvePrimaryBlockTexturePath(stack.mergedFiles, fullId);
    if (!texPath) {
      cache!.set(fullId, undefined);
      return undefined;
    }
    const raw = stack.mergedFiles.get(texPath);
    if (!raw) {
      cache!.set(fullId, undefined);
      return undefined;
    }
    try {
      const decoded = decodeTextureRgbaFrame0(raw, stack.mergedFiles.get(`${texPath}.mcmeta`) ?? false);
      const tinted = applyDefaultBiomeTint(fullId, texPath, decoded, stack.mergedFiles);
      const stats = analyzeTextureOklab(tinted.data, tinted.width, tinted.height);
      const val: readonly [number, number, number] | undefined =
        stats.meanRgba[3] > 0 ? stats.oklab : undefined;
      cache!.set(fullId, val);
      return val;
    } catch {
      cache!.set(fullId, undefined);
      return undefined;
    }
  };

  return { lookup, overriddenRatio };
}

function normalizeBounds3(b: Bounds3): Bounds3 {
  return {
    min: {
      x: Math.floor(Math.min(b.min.x, b.max.x)),
      y: Math.floor(Math.min(b.min.y, b.max.y)),
      z: Math.floor(Math.min(b.min.z, b.max.z)),
    },
    max: {
      x: Math.floor(Math.max(b.min.x, b.max.x)),
      y: Math.floor(Math.max(b.min.y, b.max.y)),
      z: Math.floor(Math.max(b.min.z, b.max.z)),
    },
  };
}

/**
 * Resolves the exact inclusive voxel cutaway box (`clipBounds` / legacy `target`) intersected with `cutY`
 * (or auto ceiling cutaway for `preset: "floorplan_cutaway"`), clamped to `0..irSize-1` (P1-10 / Wave 4B).
 * `focusBounds` NEVER shrinks physical `clipBounds` — if only `focusBounds` is provided (without `clipBounds`,
 * legacy `target` Bounds3, `cutY`, or `preset: "floorplan_cutaway"`), returns `undefined` so surrounding geometry
 * stays completely unclipped. Throws cleanly if the resolved intersection is empty.
 */
export function resolveClipBoundsIntersection(
  irSize: { readonly x: number; readonly y: number; readonly z: number },
  req: Pick<CustomViewRequest, "target" | "clipBounds" | "focusBounds" | "cutY" | "preset">,
  fallbackFloorY?: number,
): Bounds3 | undefined {
  const effectiveClipBox: Bounds3 | undefined =
    req.clipBounds ?? (req.target && req.target !== "full" ? req.target : undefined);
  const hasExplicitClipBox = effectiveClipBox !== undefined;
  let cutMinRaw = req.cutY?.min;
  let cutMaxRaw = req.cutY?.max;

  if (req.preset === "floorplan_cutaway" && cutMinRaw === undefined && cutMaxRaw === undefined) {
    const refBox = req.focusBounds ?? effectiveClipBox;
    let floorY = refBox
      ? Math.floor(Math.min(refBox.min.y, refBox.max.y))
      : fallbackFloorY !== undefined
        ? Math.floor(fallbackFloorY)
        : 0;
    floorY = Math.max(0, Math.min(irSize.y - 1, floorY));
    if (effectiveClipBox) {
      const clipMinY = Math.max(0, Math.floor(effectiveClipBox.min.y));
      const clipMaxY = Math.min(irSize.y - 1, Math.floor(effectiveClipBox.max.y));
      if (clipMinY <= clipMaxY) {
        floorY = Math.max(clipMinY, Math.min(clipMaxY, floorY));
      }
    }
    cutMinRaw = floorY;
    cutMaxRaw = Math.min(irSize.y - 1, floorY + 1);
  }

  if (!hasExplicitClipBox && cutMinRaw === undefined && cutMaxRaw === undefined) return undefined;

  const t = effectiveClipBox ?? null;
  const minX = Math.max(0, t ? Math.floor(t.min.x) : 0);
  const maxX = Math.min(irSize.x - 1, t ? Math.floor(t.max.x) : irSize.x - 1);
  const minZ = Math.max(0, t ? Math.floor(t.min.z) : 0);
  const maxZ = Math.min(irSize.z - 1, t ? Math.floor(t.max.z) : irSize.z - 1);

  const tMinY = t ? Math.floor(t.min.y) : 0;
  const tMaxY = t ? Math.floor(t.max.y) : irSize.y - 1;
  const cMinY = cutMinRaw !== undefined ? Math.floor(cutMinRaw) : 0;
  const cMaxY = cutMaxRaw !== undefined ? Math.floor(cutMaxRaw) : irSize.y - 1;

  const minY = Math.max(0, tMinY, cMinY);
  const maxY = Math.min(irSize.y - 1, tMaxY, cMaxY);

  if (minX > maxX || minY > maxY || minZ > maxZ) {
    throw new Error(
      `Empty clip bounds intersection (cutY ∩ target): resolved X=[${minX}..${maxX}], Y=[${minY}..${maxY}], Z=[${minZ}..${maxZ}]`,
    );
  }

  return {
    min: { x: minX, y: minY, z: minZ },
    max: { x: maxX, y: maxY, z: maxZ },
  };
}

function resolveRequestClipBounds(
  ir: CanonicalVoxelIR,
  req: CustomViewRequest,
  getFloorplanDefaultFloorY?: () => number,
): Bounds3 | undefined {
  const needsFallbackFloorY =
    req.preset === "floorplan_cutaway" &&
    req.cutY?.min === undefined &&
    req.cutY?.max === undefined &&
    !req.focusBounds &&
    !req.clipBounds &&
    !(req.target && req.target !== "full");
  const fallbackFloorY = needsFallbackFloorY && getFloorplanDefaultFloorY ? getFloorplanDefaultFloorY() : undefined;
  return resolveClipBoundsIntersection(ir.size, req, fallbackFloorY);
}

export function buildCustomViewPanelSpec(
  ir: CanonicalVoxelIR,
  req: CustomViewRequest,
  index: number,
  getFullBounds: () => Bounds3,
  options: Pick<RenderCustomViewsOptions, "nightMix" | "showDarkSpots" | "spectatorCut" | "skeleton"> = {},
  hasDarkOverlay = false,
  getFloorplanDefaultFloorY?: () => number,
): FastCardPanelSpec {
  const mode = req.mode ?? "textured";
  const isFloorplan = req.preset === "floorplan_cutaway";
  const resolvedFallbackFloorY =
    getFloorplanDefaultFloorY ??
    (() => options.skeleton?.stories?.[0]?.yFloor ?? Math.floor(getFullBounds().min.y));
  const clipBounds = resolveRequestClipBounds(ir, req, resolvedFallbackFloorY);
  const hasFocusBounds = Boolean(req.focusBounds);
  const hasExplicitClipBox = Boolean(req.clipBounds || (req.target && req.target !== "full"));
  let frameBounds: Bounds3;
  if (req.focusBounds) {
    const fb = normalizeBounds3(req.focusBounds);
    let yMin = fb.min.y;
    let yMax = fb.max.y;
    if (clipBounds) {
      const clampedMin = Math.max(fb.min.y, clipBounds.min.y);
      const clampedMax = Math.min(fb.max.y, clipBounds.max.y);
      if (clampedMin <= clampedMax) {
        yMin = clampedMin;
        yMax = clampedMax;
      }
    }
    frameBounds = {
      min: { x: fb.min.x, y: yMin, z: fb.min.z },
      max: { x: fb.max.x + 1, y: yMax + 1, z: fb.max.z + 1 },
    };
  } else if (hasExplicitClipBox && clipBounds) {
    frameBounds = {
      min: { x: clipBounds.min.x, y: clipBounds.min.y, z: clipBounds.min.z },
      max: { x: clipBounds.max.x + 1, y: clipBounds.max.y + 1, z: clipBounds.max.z + 1 },
    };
  } else {
    const fullBounds = getFullBounds();
    if (clipBounds) {
      const yMin = Math.max(fullBounds.min.y, clipBounds.min.y);
      const yMax = Math.min(fullBounds.max.y, clipBounds.max.y + 1);
      frameBounds = {
        min: { x: fullBounds.min.x, y: yMin < yMax ? yMin : clipBounds.min.y, z: fullBounds.min.z },
        max: { x: fullBounds.max.x, y: yMin < yMax ? yMax : clipBounds.max.y + 1, z: fullBounds.max.z },
      };
    } else {
      frameBounds = fullBounds;
    }
  }
  const hasCutY = isFloorplan || req.cutY?.min !== undefined || req.cutY?.max !== undefined;
  const yTag =
    hasCutY && clipBounds ? ` Y=${clipBounds.min.y}..${clipBounds.max.y}` : "";
  const angle: SemanticViewAngle = isFloorplan
    ? "top"
    : req.angle
      ? normalizeViewAngle(String(req.angle))
      : "SE";
  const pitch: SemanticViewPitch = isFloorplan ? 89 : normalizeViewPitch(req.pitch);
  const az = ANGLE_AZIMUTH[angle];
  const elev =
    typeof pitch === "number"
      ? pitch
      : angle === "top"
        ? 80
        : pitch === "eye"
          ? 7
          : pitch === "high"
            ? 50
            : 28;
  const label =
    req.label ??
    (req.eye && req.lookAt
      ? `${index + 1}. FreeCam [${mode}]${yTag}`
      : isFloorplan
        ? `${index + 1}. Floorplan Cutaway [${mode}]${yTag}`
        : hasFocusBounds
          ? `${index + 1}. Focus ${angle} ${typeof pitch === "number" ? `${pitch}deg` : pitch} [${mode}]${yTag}`
          : `${index + 1}. ${angle} ${typeof pitch === "number" ? `${pitch}deg` : pitch} [${mode}]${yTag}`);
  const nm = req.nightMix ?? options.nightMix ?? 0;
  const isSpec = Boolean(req.spectatorCut ?? options.spectatorCut);
  return {
    label,
    bounds: frameBounds,
    camera: {
      label,
      azimuthDeg: az,
      elevationDeg: elev,
      ...(pitch === "eye" ? { eyeLevelMeters: 1.62 } : {}),
      ...(req.eye && req.lookAt ? { eye: req.eye, lookAt: req.lookAt } : {}),
      ...(req.fovDeg !== undefined ? { fovDeg: req.fovDeg } : {}),
    },
    ...(clipBounds ? { clipBounds } : {}),
    bgColor: nm > 0.5 ? DEFAULT_NIGHT_BG : mode === "clay" ? [0.09, 0.11, 0.16] : DEFAULT_DAY_BG,
    nightMix: nm,
    showLocks: mode === "locks",
    showEntities: true,
    showDarkSpots: Boolean((req.showDarkSpots ?? options.showDarkSpots) && hasDarkOverlay),
    ...(isSpec ? { spectatorCull: true } : {}),
    ...(hasFocusBounds ? { skipContourProbes: true } : {}),
  };
}

function computeUnionMeshBounds(
  ir: CanonicalVoxelIR,
  reqs: readonly CustomViewRequest[],
  getFloorplanDefaultFloorY?: () => number,
): Bounds3 | undefined {
  let minX = ir.size.x, minY = ir.size.y, minZ = ir.size.z;
  let maxX = -1, maxY = -1, maxZ = -1;
  for (const req of reqs) {
    const b = resolveRequestClipBounds(ir, req, getFloorplanDefaultFloorY);
    if (!b) return undefined; // At least one view needs the full volume
    if (b.min.x < minX) minX = b.min.x;
    if (b.min.y < minY) minY = b.min.y;
    if (b.min.z < minZ) minZ = b.min.z;
    if (b.max.x > maxX) maxX = b.max.x;
    if (b.max.y > maxY) maxY = b.max.y;
    if (b.max.z > maxZ) maxZ = b.max.z;
  }
  if (minX > maxX || minY > maxY || minZ > maxZ) return undefined;
  if (
    minX <= 0 && maxX >= ir.size.x - 1 &&
    minY <= 0 && maxY >= ir.size.y - 1 &&
    minZ <= 0 && maxZ >= ir.size.z - 1
  ) {
    return undefined;
  }
  return { min: { x: minX, y: minY, z: minZ }, max: { x: maxX, y: maxY, z: maxZ } };
}

export interface RenderCustomViewsOptions {
  readonly buildName: string;
  readonly permissionMask?: Uint8Array;
  readonly blockLight?: Uint8Array;
  readonly skyLight?: Uint8Array;
  readonly darkSpots?: SpawnableDarkSpotSet;
  readonly skeleton?: TopologySkeletonJSON;
  readonly renderer?: PersistentWebGLRenderer;
  readonly layout?: "grid" | "separate";
  readonly format?: "png" | "jpeg";
  readonly panelWidth?: number;
  readonly panelHeight?: number;
  readonly maxBytes?: number;
  readonly maxBytesPerImage?: number;
  readonly jpegQuality?: number;
  readonly supersample?: number | "auto";
  readonly nightMix?: number;
  readonly showDarkSpots?: boolean;
  readonly hideFluids?: boolean;
  /** Optional MC Spectator-mode backface culling on cutaways (default false = solid cross-section cap). */
  readonly spectatorCut?: boolean;
  readonly forceCpuFallback?: boolean;
}

/**
 * Multi-image batch variant of `renderCustomViews` (`layout: "separate" | "grid"`, D-21):
 * Returns 1..4 standalone 1280x960 2x SSAA JPEGs (total <= 600 KiB) in `"separate"` mode,
 * or 1 composite 2x2 JPEG/PNG in `"grid"` mode.
 */
export async function renderCustomViewBatch(
  ir: CanonicalVoxelIR,
  stack: ResolvedResourceStack,
  requests: readonly CustomViewRequest[],
  options: RenderCustomViewsOptions,
): Promise<FastSeparateImagesResult> {
  const layout = options.layout ?? "separate";
  if (layout === "grid") {
    const bytes = await renderCustomViews(ir, stack, requests, { ...options, layout: "grid" });
    const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
    return {
      images: [{ label: options.buildName, bytes, mimeType: isJpeg ? "image/jpeg" : "image/png", width: 0, height: 0 }],
      totalBytes: bytes.byteLength,
    };
  }
  const capped = requests.slice(0, 4);
  if (capped.length === 0) throw new Error("renderCustomViewBatch requires 1..4 view requests");

  let cachedSkel: TopologySkeletonJSON | undefined = options.skeleton;
  const getSkel = (): TopologySkeletonJSON => {
    if (!cachedSkel) cachedSkel = extractHardFactSkeleton(ir);
    return cachedSkel;
  };
  let cachedFullBounds: Bounds3 | undefined;
  const getFullBounds = (): Bounds3 => {
    if (!cachedFullBounds) {
      const skel = getSkel();
      cachedFullBounds = {
        min: skel.activeBuiltBounds.min,
        max: { x: skel.activeBuiltBounds.max.x + 1, y: skel.activeBuiltBounds.max.y + 1, z: skel.activeBuiltBounds.max.z + 1 },
      };
    }
    return cachedFullBounds;
  };
  const getFloorplanDefaultFloorY = (): number => {
    const skel = getSkel();
    return skel.stories?.[0]?.yFloor ?? skel.activeBuiltBounds.min.y;
  };

  // Validate cutY ∩ clipBounds/target intersections upfront before launching browser or fallback
  for (const req of capped) resolveRequestClipBounds(ir, req, getFloorplanDefaultFloorY);

  if (options.forceCpuFallback) {
    const fb = renderCpu2dFallbackCard(ir, stack, { buildName: options.buildName, skeleton: getSkel() });
    return {
      images: [{ label: `${options.buildName} (2D Fallback)`, bytes: fb.pngBytes, mimeType: "image/png", width: fb.width, height: fb.height }],
      totalBytes: fb.pngBytes.byteLength,
    };
  }
  const ownedRenderer = !options.renderer;
  const renderer = options.renderer ?? new PersistentWebGLRenderer();
  try {
    const clipKeyOf = (r: CustomViewRequest): string => {
      const b = resolveRequestClipBounds(ir, r, getFloorplanDefaultFloorY);
      return b ? `${b.min.x},${b.min.y},${b.min.z}:${b.max.x},${b.max.y},${b.max.z}` : "full";
    };
    const isSpecOf = (r: CustomViewRequest): boolean => Boolean(r.spectatorCut ?? options.spectatorCut);
    const baseKeyOf = (r: CustomViewRequest) => {
      const isSpec = isSpecOf(r);
      const cKey = isSpec ? "spec" : `cap:${clipKeyOf(r)}`;
      return `${(r.mode ?? "textured") === "clay" ? "clay" : (r.mode ?? "textured") === "manmade" ? "manmade" : "textured"}|${Boolean(options.hideFluids || r.hideFluids) ? "nf" : "f"}|${cKey}`;
    };
    const uniqueBaseModes = new Set(capped.map((r) => baseKeyOf(r)));
    const pw = options.panelWidth ?? 1280;
    const ph = options.panelHeight ?? 960;

    const toFastPanel = (req: CustomViewRequest, i: number, hasDarkOverlay: boolean): FastCardPanelSpec =>
      buildCustomViewPanelSpec(ir, req, i, getFullBounds, options, hasDarkOverlay, getFloorplanDefaultFloorY);

    const sub = `${options.buildName} (${ir.size.x}×${ir.size.y}×${ir.size.z})`;
    if (uniqueBaseModes.size === 1) {
      const [onlyBase, fluidTag] = [...uniqueBaseModes][0]!.split("|") as [string, string];
      const anyLocks = capped.some((r) => (r.mode ?? "textured") === "locks");
      const anyHideFluids = fluidTag === "nf";
      const isBatchSpec = isSpecOf(capped[0]!);
      const batchMeshBounds = computeUnionMeshBounds(ir, capped, getFloorplanDefaultFloorY);
      const scene = buildSceneMeshes(ir, stack, {
        mode: onlyBase === "clay" ? "semantic_clay" : "textured",
        stripNatural: onlyBase === "manmade",
        ...(batchMeshBounds ? { meshBounds: batchMeshBounds, capCutFaces: !isBatchSpec } : {}),
        ...(anyHideFluids ? { hideFluids: true } : {}),
        ...(anyLocks && options.permissionMask ? { permissionMask: options.permissionMask } : {}),
        ...(options.blockLight ? { blockLight: options.blockLight } : {}),
        ...(options.skyLight ? { skyLight: options.skyLight } : {}),
        ...(options.darkSpots ? { darkSpots: options.darkSpots } : {}),
        showEntityOverlays: true,
        detachOverlays: true,
      });
      await renderer.loadScene(scene);
      return await renderer.renderFastSeparateJpegs(
        capped.map((req, i) => toFastPanel(req, i, Boolean(scene.darkSpotsOverlay))),
        sub,
        {
          panelWidth: pw,
          panelHeight: ph,
          format: options.format ?? "jpeg",
          jpegQuality: options.jpegQuality ?? 0.90,
          totalMaxBytes: options.maxBytes ?? 600 * 1024,
          ...(options.maxBytesPerImage !== undefined ? { maxBytesPerImage: options.maxBytesPerImage } : {}),
          contourProbes: 6,
          supersample: options.supersample ?? "auto",
        },
      );
    }

    // Mixed base modes: render each group sequentially sharing the total byte budget
    const allImages: FastSeparateImageItem[] = [];
    let remBudget = options.maxBytes ?? 600 * 1024;
    let ssUsed: number | undefined;
    let isSw: boolean | undefined;
    for (let i = 0; i < capped.length; i++) {
      const req = capped[i]!;
      const mode = req.mode ?? "textured";
      const reqMeshBounds = resolveRequestClipBounds(ir, req, getFloorplanDefaultFloorY);
      const reqSpec = isSpecOf(req);
      const scene = buildSceneMeshes(ir, stack, {
        mode: mode === "clay" ? "semantic_clay" : "textured",
        stripNatural: mode === "manmade",
        ...(reqMeshBounds ? { meshBounds: reqMeshBounds, capCutFaces: !reqSpec } : {}),
        ...(options.hideFluids || req.hideFluids ? { hideFluids: true } : {}),
        ...(mode === "locks" && options.permissionMask ? { permissionMask: options.permissionMask } : {}),
        ...(options.blockLight ? { blockLight: options.blockLight } : {}),
        ...(options.skyLight ? { skyLight: options.skyLight } : {}),
        ...(options.darkSpots ? { darkSpots: options.darkSpots } : {}),
        showEntityOverlays: true,
        detachOverlays: true,
      });
      await renderer.loadScene(scene);
      const perCap = Math.floor(remBudget / (capped.length - i));
      const one = await renderer.renderFastSeparateJpegs(
        [toFastPanel(req, i, Boolean(scene.darkSpotsOverlay))],
        sub,
        {
          panelWidth: pw,
          panelHeight: ph,
          format: options.format ?? "jpeg",
          jpegQuality: options.jpegQuality ?? 0.90,
          totalMaxBytes: perCap,
          ...(options.maxBytesPerImage !== undefined ? { maxBytesPerImage: options.maxBytesPerImage } : {}),
          contourProbes: 6,
          supersample: options.supersample ?? "auto",
        },
      );
      allImages.push(...one.images);
      remBudget = Math.max(32768, remBudget - one.totalBytes);
      ssUsed = one.supersampleUsed;
      isSw = one.isSoftwareRenderer;
    }
    return {
      images: allImages,
      totalBytes: allImages.reduce((a, b) => a + b.bytes.byteLength, 0),
      ...(ssUsed !== undefined ? { supersampleUsed: ssUsed } : {}),
      ...(isSw !== undefined ? { isSoftwareRenderer: isSw } : {}),
    };
  } catch (err) {
    if (err instanceof BrowserUnavailableError) {
      const fb = renderCpu2dFallbackCard(ir, stack, { buildName: options.buildName, skeleton: getSkel() });
      return {
        images: [{ label: `${options.buildName} (2D Fallback)`, bytes: fb.pngBytes, mimeType: "image/png", width: fb.width, height: fb.height }],
        totalBytes: fb.pngBytes.byteLength,
      };
    }
    throw err;
  } finally {
    if (ownedRenderer) await renderer.close();
  }
}

/**
 * On-demand batched semantic camera/slab-cutaway tool (`inspect_view` / `render_view`, D-16 / D-20):
 * Accepts 1..4 semantic requests and composes them into ONE crisp PNG/JPEG.
 * Reuses a single loaded scene + GPU `uClipMin`/`uClipMax` when all requests share the same base mesh mode!
 */
export async function renderCustomViews(
  ir: CanonicalVoxelIR,
  stack: ResolvedResourceStack,
  requests: readonly CustomViewRequest[],
  options: RenderCustomViewsOptions,
): Promise<Uint8Array> {
  const capped = requests.slice(0, 4);
  if (capped.length === 0) throw new Error("renderCustomViews requires 1..4 view requests");

  let cachedSkel: TopologySkeletonJSON | undefined = options.skeleton;
  const getSkel = (): TopologySkeletonJSON => {
    if (!cachedSkel) cachedSkel = extractHardFactSkeleton(ir);
    return cachedSkel;
  };
  let cachedFullBounds: Bounds3 | undefined;
  const getFullBounds = (): Bounds3 => {
    if (!cachedFullBounds) {
      const skel = getSkel();
      cachedFullBounds = {
        min: skel.activeBuiltBounds.min,
        max: { x: skel.activeBuiltBounds.max.x + 1, y: skel.activeBuiltBounds.max.y + 1, z: skel.activeBuiltBounds.max.z + 1 },
      };
    }
    return cachedFullBounds;
  };
  const getFloorplanDefaultFloorY = (): number => {
    const skel = getSkel();
    return skel.stories?.[0]?.yFloor ?? skel.activeBuiltBounds.min.y;
  };

  // Validate cutY ∩ clipBounds/target intersections upfront before launching browser or fallback
  for (const req of capped) resolveRequestClipBounds(ir, req, getFloorplanDefaultFloorY);

  if (options.forceCpuFallback) {
    return renderCpu2dFallbackCard(ir, stack, { buildName: options.buildName, skeleton: getSkel() }).pngBytes;
  }
  const ownedRenderer = !options.renderer;
  const renderer = options.renderer ?? new PersistentWebGLRenderer();

  try {
    const clipKeyOf = (r: CustomViewRequest): string => {
      const b = resolveRequestClipBounds(ir, r, getFloorplanDefaultFloorY);
      return b ? `${b.min.x},${b.min.y},${b.min.z}:${b.max.x},${b.max.y},${b.max.z}` : "full";
    };
    const isSpecOf = (r: CustomViewRequest): boolean => Boolean(r.spectatorCut ?? options.spectatorCut);
    const baseKeyOf = (r: CustomViewRequest) => {
      const isSpec = isSpecOf(r);
      const cKey = isSpec ? "spec" : `cap:${clipKeyOf(r)}`;
      return `${(r.mode ?? "textured") === "clay" ? "clay" : (r.mode ?? "textured") === "manmade" ? "manmade" : "textured"}|${Boolean(options.hideFluids || r.hideFluids) ? "nf" : "f"}|${cKey}`;
    };
    const uniqueBaseModes = new Set(capped.map((r) => baseKeyOf(r)));
    const wantsFastJpeg = options.format === "jpeg";

    // Fast single-load GPU-clipped path whenever all requested panels share 1 base mesh mode!
    if (uniqueBaseModes.size === 1) {
      const [onlyBase, fluidTag] = [...uniqueBaseModes][0]!.split("|") as [string, string];
      const anyLocks = capped.some((r) => (r.mode ?? "textured") === "locks");
      const anyHideFluids = fluidTag === "nf";
      const isBatchSpec = isSpecOf(capped[0]!);
      const batchMeshBounds = computeUnionMeshBounds(ir, capped, getFloorplanDefaultFloorY);
      const scene = buildSceneMeshes(ir, stack, {
        mode: onlyBase === "clay" ? "semantic_clay" : "textured",
        stripNatural: onlyBase === "manmade",
        ...(batchMeshBounds ? { meshBounds: batchMeshBounds, capCutFaces: !isBatchSpec } : {}),
        ...(anyHideFluids ? { hideFluids: true } : {}),
        ...(anyLocks && options.permissionMask ? { permissionMask: options.permissionMask } : {}),
        ...(options.blockLight ? { blockLight: options.blockLight } : {}),
        ...(options.skyLight ? { skyLight: options.skyLight } : {}),
        ...(options.darkSpots ? { darkSpots: options.darkSpots } : {}),
        showEntityOverlays: true,
        detachOverlays: true,
      });
      await renderer.loadScene(scene);

      const pw = options.panelWidth ?? (capped.length === 1 ? 1280 : wantsFastJpeg ? 800 : 960);
      const ph = options.panelHeight ?? (capped.length === 1 ? 960 : wantsFastJpeg ? 600 : 720);
      const fastPanels: FastCardPanelSpec[] = capped.map((req, i) =>
        buildCustomViewPanelSpec(ir, req, i, getFullBounds, options, Boolean(scene.darkSpotsOverlay), getFloorplanDefaultFloorY),
      );

      const out = await renderer.renderFastCardJpeg(
        fastPanels,
        `${options.buildName} — On-Demand Multi-View (${capped.length} requested)`,
        `Size: ${ir.size.x}×${ir.size.y}×${ir.size.z}  |  GPU-Clipped Semantic Batch`,
        {
          panelWidth: pw,
          panelHeight: ph,
          format: wantsFastJpeg ? "jpeg" : "png",
          jpegQuality: options.jpegQuality ?? 0.90,
          maxBytes: options.maxBytes ?? 350 * 1024,
          contourProbes: 6,
          supersample: options.supersample ?? "auto",
        },
      );
      return out.bytes;
    }

    const rendered: RenderedView[] = [];
    const pw = options.panelWidth ?? (capped.length === 1 ? 1280 : 960);
    const ph = options.panelHeight ?? (capped.length === 1 ? 960 : 720);

    for (let i = 0; i < capped.length; i++) {
      const req = capped[i]!;
      const mode = req.mode ?? "textured";
      const reqMeshBounds = resolveRequestClipBounds(ir, req, getFloorplanDefaultFloorY);
      const reqSpec = isSpecOf(req);
      const scene = buildSceneMeshes(ir, stack, {
        mode: mode === "clay" ? "semantic_clay" : "textured",
        stripNatural: mode === "manmade",
        ...(options.hideFluids || req.hideFluids ? { hideFluids: true } : {}),
        ...(reqMeshBounds ? { meshBounds: reqMeshBounds, capCutFaces: !reqSpec } : {}),
        ...(mode === "locks" && options.permissionMask ? { permissionMask: options.permissionMask } : {}),
        ...(options.blockLight ? { blockLight: options.blockLight } : {}),
        ...(options.skyLight ? { skyLight: options.skyLight } : {}),
        ...(options.darkSpots ? { darkSpots: options.darkSpots } : {}),
        showEntityOverlays: true,
        detachOverlays: true,
      });
      await renderer.loadScene(scene);

      const panel = buildCustomViewPanelSpec(ir, req, i, getFullBounds, options, Boolean(scene.darkSpotsOverlay), getFloorplanDefaultFloorY);
      const view = await renderer.renderCamera(
        panel.bounds,
        panel.camera,
        pw,
        ph,
        panel.bgColor ?? [0.11, 0.14, 0.20],
        {
          nightMix: panel.nightMix,
          showLocks: panel.showLocks,
          showEntities: panel.showEntities,
          showDarkSpots: panel.showDarkSpots,
          ...(panel.clipBounds ? { clipBounds: panel.clipBounds } : {}),
          ...(panel.spectatorCull ? { spectatorCull: true } : {}),
          ...(panel.skipContourProbes ? { skipContourProbes: true } : {}),
        },
      );
      rendered.push(view);
    }

    if (rendered.length === 1) {
      return await renderer.composeLabeledImageCrisp(
        rendered[0]!.pngBytes,
        `${options.buildName} — ${rendered[0]!.label}`,
        `Size: ${ir.size.x}×${ir.size.y}×${ir.size.z}  |  On-Demand Inspect View`,
      );
    }
    return await renderer.compose2x2CardCrisp(
      rendered,
      `${options.buildName} — On-Demand Multi-View (${capped.length} requested)`,
      `Size: ${ir.size.x}×${ir.size.y}×${ir.size.z}  |  Semantic Preset Camera Batch`,
    );
  } catch (err) {
    if (err instanceof BrowserUnavailableError) {
      return renderCpu2dFallbackCard(ir, stack, { buildName: options.buildName, skeleton: getSkel() }).pngBytes;
    }
    throw err;
  } finally {
    if (ownedRenderer) await renderer.close();
  }
}
