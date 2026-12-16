import { encode as encodePng } from "fast-png";
import { voxelIndex, VoxelPresence, type CanonicalVoxelIR } from "@renoblock/contracts";
import { drawBitmapText, drawRect, measureBitmapText } from "./bitmap-font.js";
import { inspectBlockVisualDrift, type ResolvedResourceStack } from "./resource-pack.js";

export interface CutSlicePanelSpec {
  readonly kind: "plan_y" | "section_x" | "section_z";
  readonly coord: number;
  readonly label?: string;
}

export interface CutSliceSheetResult {
  readonly pngBytes: Uint8Array;
  readonly width: number;
  readonly height: number;
}

function getSliceBlockColor(
  blockId: string,
  colorCache: Map<string, readonly [number, number, number, number]>,
  stack: ResolvedResourceStack,
): readonly [number, number, number, number] {
  const cached = colorCache.get(blockId);
  if (cached) return cached;

  let color: readonly [number, number, number, number];
  if (/(redstone|repeater|comparator|piston|observer|hopper|rail|copper_bulb)/.test(blockId)) {
    color = [235, 62, 62, 255]; // High-contrast red for redstone/rails
  } else if (/(chest|furnace|enchanting_table|bed|barrel|anvil|shulker_box)/.test(blockId)) {
    color = [245, 178, 42, 255]; // High-contrast amber for containers/functional
  } else if (blockId.endsWith("_door")) {
    color = [52, 211, 153, 255]; // High-contrast emerald for doors
  } else if (blockId.endsWith("_stairs") || blockId === "minecraft:ladder") {
    color = [56, 189, 248, 255]; // High-contrast cyan for stairs/ladders
  } else {
    const comp = inspectBlockVisualDrift(stack, blockId);
    if (comp.packStats) {
      color = [comp.packStats.meanRgba[0], comp.packStats.meanRgba[1], comp.packStats.meanRgba[2], 255];
    } else {
      color = [156, 163, 175, 255];
    }
  }
  colorCache.set(blockId, color);
  return color;
}

/**
 * Pure CPU crisp nearest-neighbor 2D cutY floor plans & vertical cross-sections
 * with strict dynamic panel width so titles, axis ticks, and legend NEVER overlap (fixes Step 0 Gate 1 bug!).
 */
export function renderCutSliceSheet(
  ir: CanonicalVoxelIR,
  stack: ResolvedResourceStack,
  panels: readonly CutSlicePanelSpec[],
  title = "CUT-Y PLANS & SECTIONS",
): CutSliceSheetResult {
  const { size, presence, palette, paletteIndices } = ir;
  const colorCache = new Map<string, readonly [number, number, number, number]>();

  // Precompute panel geometry and enforce minimum pixel width from title text width (ZERO overlap guarantee!)
  const prepared = panels.map((p) => {
    const gridW = p.kind === "plan_y" ? size.x : p.kind === "section_z" ? size.x : size.z;
    const gridH = p.kind === "plan_y" ? size.z : size.y;
    const label = p.label ?? (p.kind === "plan_y" ? `PLAN Y=${p.coord}` : p.kind === "section_x" ? `SEC X=${p.coord}` : `SEC Z=${p.coord}`);
    const maxCanvas = 320;
    const cellPx = Math.max(3, Math.min(14, Math.floor(maxCanvas / Math.max(gridW, gridH, 1))));
    const drawW = gridW * cellPx;
    const drawH = gridH * cellPx;
    const titleW = measureBitmapText(label, 2).width;
    const boxW = Math.max(drawW + 40, titleW + 24, 210);
    const boxH = drawH + 58;
    return { p, gridW, gridH, cellPx, drawW, drawH, label, boxW, boxH };
  });

  const pad = 18;
  const gap = 16;
  const headerH = 54;
  const legendH = 34;

  // Arrange panels in up to 3 columns cleanly
  const cols = Math.min(3, Math.max(1, prepared.length));
  const rows = Math.ceil(prepared.length / cols);
  const colWidths = new Array<number>(cols).fill(0);
  const rowHeights = new Array<number>(rows).fill(0);
  prepared.forEach((item, idx) => {
    const c = idx % cols;
    const r = Math.floor(idx / cols);
    colWidths[c] = Math.max(colWidths[c]!, item.boxW);
    rowHeights[r] = Math.max(rowHeights[r]!, item.boxH);
  });

  const contentW = colWidths.reduce((a, b) => a + b, 0) + (cols - 1) * gap;
  const contentH = rowHeights.reduce((a, b) => a + b, 0) + (rows - 1) * gap;
  const imgW = Math.max(contentW + pad * 2, measureBitmapText(title, 2).width + pad * 2, 640);
  const imgH = headerH + contentH + legendH + pad * 2;
  const rgba = new Uint8Array(imgW * imgH * 4);

  drawRect(rgba, imgW, imgH, 0, 0, imgW, imgH, [18, 22, 29, 255]);
  drawRect(rgba, imgW, imgH, 0, 0, imgW, headerH, [28, 34, 45, 255]);
  drawBitmapText(rgba, imgW, imgH, title, pad, 12, 2, [242, 246, 252, 255]);
  drawBitmapText(rgba, imgW, imgH, `SIZE=${size.x}X${size.y}X${size.z}  (+X=EAST, +Y=UP, +Z=SOUTH)`, pad, 36, 1, [156, 170, 190, 255]);

  let curY = headerH + pad;
  for (let r = 0; r < rows; r++) {
    let curX = pad;
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      const item = prepared[idx];
      const cw = colWidths[c]!;
      const rh = rowHeights[r]!;
      if (!item) continue;

      drawRect(rgba, imgW, imgH, curX, curY, cw, rh, [28, 33, 43, 255]);
      // Non-overlapping centered title bar
      const tw = measureBitmapText(item.label, 2).width;
      drawBitmapText(rgba, imgW, imgH, item.label, curX + Math.floor((cw - tw) / 2), curY + 10, 2, [240, 245, 252, 255]);

      const ox = curX + Math.floor((cw - item.drawW) / 2);
      const oy = curY + 34;
      drawRect(rgba, imgW, imgH, ox - 1, oy - 1, item.drawW + 2, item.drawH + 2, [64, 74, 92, 255]);
      drawRect(rgba, imgW, imgH, ox, oy, item.drawW, item.drawH, [12, 15, 20, 255]);

      const { p, gridW, gridH, cellPx } = item;
      for (let gy = 0; gy < gridH; gy++) {
        for (let gx = 0; gx < gridW; gx++) {
          let x: number, y: number, z: number;
          if (p.kind === "plan_y") {
            x = gx; y = Math.max(0, Math.min(size.y - 1, p.coord)); z = gy;
          } else if (p.kind === "section_z") {
            x = gx; y = size.y - 1 - gy; z = Math.max(0, Math.min(size.z - 1, p.coord));
          } else {
            x = Math.max(0, Math.min(size.x - 1, p.coord)); y = size.y - 1 - gy; z = gx;
          }
          const vi = voxelIndex(x, y, z, size);
          if (presence[vi] !== VoxelPresence.BLOCK) {
            // Subtle 8-block reference grid on air
            if ((gx % 8 === 0 || gy % 8 === 0) && cellPx >= 4) {
              drawRect(rgba, imgW, imgH, ox + gx * cellPx, oy + gy * cellPx, 1, 1, [34, 40, 52, 255]);
            }
            continue;
          }
          const spec = palette[paletteIndices[vi]!]!;
          const col = getSliceBlockColor(spec.blockId, colorCache, stack);
          drawRect(rgba, imgW, imgH, ox + gx * cellPx, oy + gy * cellPx, cellPx, cellPx, col);
        }
      }

      // Overlay entity dots inside this slice (±1 block thickness)
      for (const ent of ir.sidecar.entities) {
        const ep = ent.meta.anchor.pos;
        let gx = -1, gy = -1;
        if (p.kind === "plan_y" && Math.abs(ep.y - p.coord) <= 1) { gx = ep.x; gy = ep.z; }
        else if (p.kind === "section_z" && Math.abs(ep.z - p.coord) <= 1) { gx = ep.x; gy = size.y - 1 - ep.y; }
        else if (p.kind === "section_x" && Math.abs(ep.x - p.coord) <= 1) { gx = ep.z; gy = size.y - 1 - ep.y; }
        if (gx >= 0 && gx < gridW && gy >= 0 && gy < gridH) {
          drawRect(rgba, imgW, imgH, ox + gx * cellPx, oy + gy * cellPx, Math.max(3, cellPx), Math.max(3, cellPx), [232, 121, 249, 255]);
        }
      }

      // Axis footer label inside panel (zero overlap)
      const axisHint = p.kind === "plan_y" ? `X:0..${size.x - 1}  Z:0..${size.z - 1}` : p.kind === "section_z" ? `X:0..${size.x - 1}  Y:0..${size.y - 1}` : `Z:0..${size.z - 1}  Y:0..${size.y - 1}`;
      drawBitmapText(rgba, imgW, imgH, axisHint, ox, oy + item.drawH + 6, 1, [148, 163, 184, 255]);

      curX += cw + gap;
    }
    curY += rowHeights[r]! + gap;
  }

  // Bottom color legend (strictly spaced so labels never collide)
  const legY = imgH - legendH + 8;
  const legendItems: Array<{ label: string; color: readonly [number, number, number, number] }> = [
    { label: "REDSTONE/RAIL", color: [235, 62, 62, 255] },
    { label: "CHEST/FURNACE/BED", color: [245, 178, 42, 255] },
    { label: "DOOR", color: [52, 211, 153, 255] },
    { label: "STAIR/LADDER", color: [56, 189, 248, 255] },
    { label: "ENTITY", color: [232, 121, 249, 255] },
  ];
  let lx = pad;
  for (const li of legendItems) {
    drawRect(rgba, imgW, imgH, lx, legY, 12, 12, li.color);
    drawBitmapText(rgba, imgW, imgH, li.label, lx + 16, legY + 3, 1, [215, 224, 238, 255]);
    lx += 16 + measureBitmapText(li.label, 1).width + 18;
  }

  return {
    pngBytes: encodePng({ width: imgW, height: imgH, data: rgba, channels: 4, depth: 8 }),
    width: imgW,
    height: imgH,
  };
}
