import { encode as encodePng } from "fast-png";
import type { Bounds3, CanonicalVoxelIR, HorizontalDir } from "@renoblock/contracts";
import { extractHardFactSkeleton } from "@renoblock/core";
import { drawBitmapText, drawRect, measureBitmapText } from "./bitmap-font.js";
import { renderCutSliceSheet, renderFullDepthXRay, type CutSlicePanelSpec } from "./cut-slice.js";
import { buildSceneMeshes } from "./mesher.js";
import {
  selectBlocksForPackComparison,
  type PackComparisonSheetResult,
} from "./pack-compare-sheet.js";
import { type ResolvedResourceStack } from "./resource-pack.js";
import { PersistentWebGLRenderer, type CameraSpec, type RenderedView } from "./webgl-host.js";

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

export interface CustomViewRequest {
  readonly label?: string;
  readonly target?: "full" | Bounds3;
  readonly angle: SemanticViewAngle;
  readonly pitch?: SemanticViewPitch;
  readonly cutY?: { readonly min?: number; readonly max?: number };
  readonly mode?: SemanticViewMode;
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

const ANGLE_AZIMUTH: Readonly<Record<SemanticViewAngle, number>> = {
  S: 0, SE: 40, E: 90, NE: 135, N: 180, NW: 225, W: 270, SW: 315, top: 90,
};

/**
 * On-demand batched semantic camera/slab-cutaway tool (`inspect_view`, D-16):
 * Accepts 1..4 semantic requests and composes them into ONE crisp PNG (zero raw 3D camera hallucination, zero image spam!).
 */
export async function renderCustomViews(
  ir: CanonicalVoxelIR,
  stack: ResolvedResourceStack,
  requests: readonly CustomViewRequest[],
  options: { readonly buildName: string; readonly permissionMask?: Uint8Array; readonly renderer?: PersistentWebGLRenderer },
): Promise<Uint8Array> {
  const capped = requests.slice(0, 4);
  if (capped.length === 0) throw new Error("renderCustomViews requires 1..4 view requests");
  const skel = extractHardFactSkeleton(ir);
  const fullBounds: Bounds3 = {
    min: skel.activeBuiltBounds.min,
    max: { x: skel.activeBuiltBounds.max.x + 1, y: skel.activeBuiltBounds.max.y + 1, z: skel.activeBuiltBounds.max.z + 1 },
  };
  const ownedRenderer = !options.renderer;
  const renderer = options.renderer ?? new PersistentWebGLRenderer();

  try {
    const rendered: RenderedView[] = [];
    const pw = capped.length === 1 ? 1280 : 960;
    const ph = capped.length === 1 ? 960 : 720;

    for (let i = 0; i < capped.length; i++) {
      const req = capped[i]!;
      const mode = req.mode ?? "textured";
      const targetBounds: Bounds3 =
        req.target && req.target !== "full"
          ? {
              min: { x: Math.max(0, req.target.min.x), y: Math.max(0, req.target.min.y), z: Math.max(0, req.target.min.z) },
              max: { x: Math.min(ir.size.x, req.target.max.x + 1), y: Math.min(ir.size.y, req.target.max.y + 1), z: Math.min(ir.size.z, req.target.max.z + 1) },
            }
          : fullBounds;

      const clipB: Bounds3 | undefined = req.target && req.target !== "full" ? req.target : undefined;
      const cutMin = req.cutY?.min;
      const cutMax = req.cutY?.max;
      const scene = buildSceneMeshes(ir, stack, {
        mode: mode === "clay" ? "semantic_clay" : "textured",
        stripNatural: mode === "manmade",
        ...(cutMin !== undefined ? { cutYMin: cutMin } : {}),
        ...(cutMax !== undefined ? { cutYMax: cutMax } : {}),
        ...(clipB ? { clipBounds: clipB } : {}),
        ...(mode === "locks" && options.permissionMask ? { permissionMask: options.permissionMask } : {}),
        showEntityOverlays: true,
      });
      await renderer.loadScene(scene);

      const frameBounds: Bounds3 = {
        min: { x: targetBounds.min.x, y: cutMin !== undefined ? Math.max(targetBounds.min.y, cutMin) : targetBounds.min.y, z: targetBounds.min.z },
        max: { x: targetBounds.max.x, y: cutMax !== undefined ? Math.min(targetBounds.max.y, cutMax + 1) : targetBounds.max.y, z: targetBounds.max.z },
      };
      const angle = normalizeViewAngle(String(req.angle));
      const pitch = normalizeViewPitch(req.pitch);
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
        `${i + 1}. ${angle} ${typeof pitch === "number" ? `${pitch}deg` : pitch} [${mode}]${cutMin !== undefined || cutMax !== undefined ? ` Y=${cutMin ?? 0}..${cutMax ?? ir.size.y - 1}` : ""}`;
      const view = await renderer.renderCamera(
        frameBounds,
        { label, azimuthDeg: az, elevationDeg: elev, ...(pitch === "eye" ? { eyeLevelMeters: 1.62 } : {}) },
        pw,
        ph,
        mode === "clay" ? [0.09, 0.11, 0.16] : [0.11, 0.14, 0.20],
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
  } finally {
    if (ownedRenderer) await renderer.close();
  }
}
