import { encode as encodePng } from "fast-png";
import type { Bounds3, CanonicalVoxelIR } from "@renoblock/contracts";
import { extractHardFactSkeleton } from "@renoblock/core";
import { drawBitmapText, drawRect, measureBitmapText } from "./bitmap-font.js";
import { renderCutSliceSheet, type CutSlicePanelSpec } from "./cut-slice.js";
import { buildSceneMeshes } from "./mesher.js";
import { renderBuildPackComparisonSheet, type PackComparisonSheetResult } from "./pack-compare-sheet.js";
import { formatAsciiPackLabel, type ResolvedResourceStack } from "./resource-pack.js";
import { PersistentWebGLRenderer, type CameraSpec, type RenderedView } from "./webgl-host.js";

export interface DiagnosticCardBundle {
  readonly diagnosticCardPng: Uint8Array;
  readonly cutSlicePng: Uint8Array;
  readonly cut3dPng: Uint8Array;
  readonly packComparison: PackComparisonSheetResult;
  readonly activeBounds: Bounds3;
}

export interface RenderDiagnosticOptions {
  readonly buildName: string;
  readonly cutY?: number;
  readonly permissionMask?: Uint8Array;
  readonly panelWidth?: number;
  readonly panelHeight?: number;
  readonly renderer?: PersistentWebGLRenderer;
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

  const pw = options.panelWidth ?? 600;
  const ph = options.panelHeight ?? 450;
  const ownedRenderer = !options.renderer;
  const renderer = options.renderer ?? new PersistentWebGLRenderer();

  try {
    // Determine primary entrance facing for 1.62m eye-level camera
    const primaryFacade = skel.facades.find((f) => f.prominence === "primary");
    const frontAzimuth =
      primaryFacade?.facing === "north" ? 180
        : primaryFacade?.facing === "east" ? 90
          : primaryFacade?.facing === "west" ? 270
            : 0;

    // 1. Real-Texture scene (SE, NW, 1.62m Eye-Level Front)
    const texScene = buildSceneMeshes(ir, stack, {
      mode: "textured",
      permissionMask: options.permissionMask,
      showEntityOverlays: true,
    });
    await renderer.loadScene(texScene);

    const camSE: CameraSpec = { label: "1. TEXTURED SE ORBIT", azimuthDeg: 40, elevationDeg: 28 };
    const camNE: CameraSpec = { label: "2. TEXTURED NE ORBIT", azimuthDeg: 130, elevationDeg: 28 };
    const camEye: CameraSpec = { label: "3. 1.62M EYE-LEVEL FRONT", azimuthDeg: frontAzimuth, elevationDeg: 6, eyeLevelMeters: 1.62 };

    const viewSE = await renderer.renderCamera(activeBounds, camSE, pw, ph, [0.11, 0.14, 0.20]);
    const viewNE = await renderer.renderCamera(activeBounds, camNE, pw, ph, [0.11, 0.14, 0.20]);
    const viewEye = await renderer.renderCamera(activeBounds, camEye, pw, ph, [0.11, 0.14, 0.20]);

    // 2. Semantic Clay + Lock/Entity Overlay scene (angled toward primary entrance so front chests/doors/entities show!)
    const clayScene = buildSceneMeshes(ir, stack, {
      mode: "semantic_clay",
      permissionMask: options.permissionMask,
      showEntityOverlays: true,
    });
    await renderer.loadScene(clayScene);
    const viewClay = await renderer.renderCamera(
      activeBounds,
      { label: "4. SEMANTIC CLAY + LOCKS/ENTITIES", azimuthDeg: (frontAzimuth + 35) % 360, elevationDeg: 32 },
      pw,
      ph,
      [0.09, 0.11, 0.16],
    );

    // 3. 3D cutY Interior Cutaway
    const defaultCutY = options.cutY ?? Math.floor(skel.activeBuiltBounds.min.y + (skel.activeBuiltBounds.max.y - skel.activeBuiltBounds.min.y) * 0.45);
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
    const cutView = await renderer.renderCamera(cutBounds, { label: `3D CUTAWAY Y<=${defaultCutY}`, azimuthDeg: 35, elevationDeg: 46 }, 800, 600, [0.11, 0.14, 0.20]);

    // Stamp non-overlapping header on 3D cutaway
    const cutW = cutView.width;
    const cutH = cutView.height + 44;
    const cutRgba = new Uint8Array(cutW * cutH * 4);
    drawRect(cutRgba, cutW, cutH, 0, 0, cutW, 44, [26, 32, 42, 255]);
    drawBitmapText(cutRgba, cutW, cutH, `${options.buildName.toUpperCase()} | 3D INTERIOR CUTAWAY (Y <= ${defaultCutY})`, 14, 14, 2, [244, 248, 255, 255]);
    blitOpaque(cutView.rgba, cutView.width, cutView.height, cutRgba, cutW, 0, 44);
    const cut3dPng = encodePng({ width: cutW, height: cutH, data: cutRgba, channels: 4, depth: 8 });

    // 4. Pure CPU 2D Nearest-Neighbor Vanilla vs Pack comparison sheet
    const packComparison = renderBuildPackComparisonSheet(ir, stack, {
      title: `${options.buildName.toUpperCase()} | VANILLA vs PACK (NEAREST-NEIGHBOR)`,
      maxBlocks: 20,
      columns: 4,
      tilePx: 64,
    });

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

    const packLabel = formatAsciiPackLabel(stack);
    const headerTitle = `${options.buildName.toUpperCase()} | ${ir.size.x}X${ir.size.y}X${ir.size.z} | DV=${ir.dataVersion}`;
    const headerSub = `BE=${ir.sidecar.blockEntities.length}  ENT=${ir.sidecar.entities.length}  CLUSTERS=${skel.clusters.length}  HIGH_DRIFT=${packComparison.highDriftBlocks.length}  PACK=${packLabel.slice(0, 38)}`;
    const diagnosticCardPng = compose2x2Card([viewSE, viewNE, viewEye, viewClay], headerTitle, headerSub);

    return {
      diagnosticCardPng,
      cutSlicePng: cutSliceRes.pngBytes,
      cut3dPng,
      packComparison,
      activeBounds,
    };
  } finally {
    if (ownedRenderer) await renderer.close();
  }
}
