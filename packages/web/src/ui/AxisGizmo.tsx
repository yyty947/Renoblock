import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Button, Caption1, Tooltip } from "@fluentui/react-components";
import { AddRegular, DismissRegular, SubtractRegular } from "@fluentui/react-icons";
import type { BoxFace } from "../engine/voxelEngine.js";

interface AxisGizmoProps {
  readonly yaw: number;
  readonly pitch: number;
  readonly hasBoxDraft: boolean;
  readonly activeFace: BoxFace | null;
  readonly lockedFace: BoxFace | null;
  readonly onOrbitDrag: (dx: number, dy: number) => void;
  readonly onLookFromFace: (face: BoxFace) => void;
  readonly onToggleLockFace: (face: BoxFace) => void;
  readonly onHoverFace: (face: BoxFace | null) => void;
  readonly onNudgeFace: (face: BoxFace, outwardDelta: number) => void;
}

interface AxisDef {
  readonly face: BoxFace;
  readonly vec: readonly [number, number, number];
  readonly shortLabel: string;
  readonly faceName: string;
  /** High-contrast solid fill (>= 4.5:1 with white text in BOTH Light and Dark themes!) */
  readonly fill: string;
  readonly stem: string;
  readonly negative: boolean;
}

const AXES: readonly AxisDef[] = [
  { face: "+x", vec: [1, 0, 0], shortLabel: "东", faceName: "东面 (+X)", fill: "#C43140", stem: "#D94452", negative: false },
  { face: "-x", vec: [-1, 0, 0], shortLabel: "西", faceName: "西面 (-X)", fill: "#862632", stem: "#A84A55", negative: true },
  { face: "+y", vec: [0, 1, 0], shortLabel: "顶", faceName: "顶面 (+Y)", fill: "#1B7A37", stem: "#2B9449", negative: false },
  { face: "-y", vec: [0, -1, 0], shortLabel: "底", faceName: "底面 (-Y)", fill: "#145929", stem: "#377B4A", negative: true },
  { face: "+z", vec: [0, 0, 1], shortLabel: "南", faceName: "南面 (+Z)", fill: "#1662BE", stem: "#2979DB", negative: false },
  { face: "-z", vec: [0, 0, -1], shortLabel: "北", faceName: "北面 (-Z)", fill: "#14498B", stem: "#3A6CAB", negative: true },
];

export const BOX_FACE_LABELS: Readonly<Record<BoxFace, string>> = {
  "+x": "东面 (+X)",
  "-x": "西面 (-X)",
  "+y": "顶面 (+Y)",
  "-y": "底面 (-Y)",
  "+z": "南面 (+Z)",
  "-z": "北面 (-Z)",
};

export function AxisGizmo({
  yaw,
  pitch,
  hasBoxDraft,
  activeFace,
  lockedFace,
  onOrbitDrag,
  onLookFromFace,
  onToggleLockFace,
  onHoverFace,
  onNudgeFace,
}: AxisGizmoProps) {
  const [dragging, setDragging] = useState(false);
  const [stepSize, setStepSize] = useState<1 | 5>(1);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragRef = useRef<{
    active: boolean;
    moved: boolean;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    pressedFace: BoxFace | null;
  }>({ active: false, moved: false, startX: 0, startY: 0, lastX: 0, lastY: 0, pressedFace: null });

  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);

  const rx = cy, ry = 0, rz = -sy;
  const fx = sy * cp, fy = sp, fz = cy * cp;
  const ux = fy * rz - fz * ry;
  const uy = fz * rx - fx * rz;
  const uz = fx * ry - fy * rx;

  const cx = 46;
  const cySvg = 46;
  const radius = 30;

  const projected = AXES.map((a) => {
    const [vx, vy, vz] = a.vec;
    const px = vx * rx + vy * ry + vz * rz;
    const py = vx * ux + vy * uy + vz * uz;
    const pz = vx * fx + vy * fy + vz * fz;
    return {
      ...a,
      x: cx + px * radius,
      y: cySvg - py * radius,
      depth: pz,
    };
  }).sort((a, b) => a.depth - b.depth);

  const selectedFace = lockedFace ?? activeFace;

  const beginPointer = (e: ReactPointerEvent<SVGElement>, face: BoxFace | null) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    dragRef.current = {
      active: true,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      pressedFace: face,
    };
    svgRef.current?.setPointerCapture(e.pointerId);
  };

  const movePointer = (e: ReactPointerEvent<SVGSVGElement>) => {
    const d = dragRef.current;
    if (!d.active) return;
    const dx = e.clientX - d.lastX;
    const dy = e.clientY - d.lastY;
    d.lastX = e.clientX;
    d.lastY = e.clientY;
    if (!d.moved && Math.hypot(e.clientX - d.startX, e.clientY - d.startY) >= 5) {
      d.moved = true;
      setDragging(true);
    }
    if (d.moved) {
      onOrbitDrag(dx, dy);
    }
  };

  const endPointer = (e: ReactPointerEvent<SVGSVGElement>) => {
    const d = dragRef.current;
    if (!d.active) return;
    const wasDragged = d.moved;
    const face = d.pressedFace;
    d.active = false;
    d.moved = false;
    d.pressedFace = null;
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (!wasDragged && face) {
      if (hasBoxDraft) onToggleLockFace(face);
      else onLookFromFace(face);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6 }}>
      {hasBoxDraft && (
        <div
          className="rb-hud"
          style={{
            padding: "4px 8px",
            display: "flex",
            alignItems: "center",
            gap: 5,
            fontSize: 12,
          }}
        >
          {selectedFace ? (
            <>
              <span style={{ fontWeight: 600, color: "var(--colorBrandForeground1)", whiteSpace: "nowrap" }}>
                {lockedFace ? `锁定${BOX_FACE_LABELS[lockedFace]}` : `指向${BOX_FACE_LABELS[selectedFace]}`}
              </span>
              <Tooltip content={`向内收缩 ${stepSize} 格`} relationship="label">
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<SubtractRegular />}
                  aria-label={`向内收缩 ${stepSize} 格`}
                  onClick={() => onNudgeFace(selectedFace, -stepSize)}
                />
              </Tooltip>
              <Tooltip content={`向外扩大 ${stepSize} 格`} relationship="label">
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<AddRegular />}
                  aria-label={`向外扩大 ${stepSize} 格`}
                  onClick={() => onNudgeFace(selectedFace, stepSize)}
                />
              </Tooltip>
              <Tooltip content="切换按钮单次推拉步进（1 格 / 5 格）" relationship="label">
                <Button
                  size="small"
                  appearance="outline"
                  onClick={() => setStepSize((s) => (s === 1 ? 5 : 1))}
                  style={{ minWidth: 36, padding: "0 6px" }}
                >
                  ±{stepSize}
                </Button>
              </Tooltip>
              {lockedFace && (
                <Tooltip content="取消面锁定（恢复鼠标悬停自动选面）" relationship="label">
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<DismissRegular />}
                    aria-label="取消面锁定"
                    onClick={() => onToggleLockFace(lockedFace)}
                  />
                </Tooltip>
              )}
            </>
          ) : (
            <Caption1 style={{ color: "var(--colorNeutralForeground2)", whiteSpace: "nowrap" }}>
              悬停选框面或点罗盘锁面 · Alt+滚轮推拉
            </Caption1>
          )}
        </div>
      )}

      <Tooltip
        positioning="before"
        content={
          hasBoxDraft
            ? "拖住罗盘旋转视角；点击任意轴端（含底面 -Y）锁定推拉面，再按 Alt+滚轮 调整（+Shift 每次 5 格）"
            : "3D 方向罗盘：拖住直接旋转视角；轻点东/西/顶/底/南/北快速吸附对应朝向"
        }
        relationship="description"
      >
        <div
          className={`rb-gizmo-disc ${dragging ? "dragging" : ""} ${hasBoxDraft ? "box-mode" : ""}`}
          style={{ cursor: dragging ? "grabbing" : "grab" }}
        >
          <svg
            ref={svgRef}
            width={92}
            height={92}
            viewBox="0 0 92 92"
            role="group"
            aria-label={hasBoxDraft ? "可拖拽 3D 选区六面切换罗盘" : "可拖拽 3D 方向罗盘"}
            onPointerDown={(e) => beginPointer(e, null)}
            onPointerMove={movePointer}
            onPointerUp={endPointer}
            onPointerCancel={endPointer}
          >
            {/* Orbit guide circle */}
            <circle
              cx={cx}
              cy={cySvg}
              r={39}
              fill="none"
              stroke="currentColor"
              strokeOpacity={dragging ? 0.28 : 0.12}
              strokeWidth={dragging ? 1.5 : 1}
            />
            {/* Center pivot anchor (turns into brand square when box selection is active) */}
            {hasBoxDraft ? (
              <rect
                x={cx - 3.5}
                y={cySvg - 3.5}
                width={7}
                height={7}
                rx={1.5}
                fill="var(--colorBrandBackground)"
                fillOpacity={0.85}
              />
            ) : (
              <circle cx={cx} cy={cySvg} r={3} fill="currentColor" fillOpacity={0.35} />
            )}

            {projected.map((axis) => {
              const isLocked = hasBoxDraft && lockedFace === axis.face;
              const isActive = hasBoxDraft && selectedFace === axis.face;
              const depthScale = 0.88 + 0.15 * axis.depth;
              const baseR = axis.negative ? 9.8 : 11.2;
              const nodeR = (isActive ? 12.2 : baseR) * depthScale;
              const nodeOpacity = isActive ? 1 : axis.depth >= -0.15 ? 1 : 0.78;
              return (
                <g
                  key={axis.face}
                  className="rb-gizmo-node"
                  style={{ cursor: dragging ? "grabbing" : "pointer", opacity: nodeOpacity }}
                  onPointerDown={(e) => beginPointer(e, axis.face)}
                  onPointerEnter={() => {
                    if (hasBoxDraft && !dragging) onHoverFace(axis.face);
                  }}
                  onPointerLeave={() => {
                    if (hasBoxDraft && !dragging) onHoverFace(null);
                  }}
                >
                  <line
                    x1={cx}
                    y1={cySvg}
                    x2={axis.x}
                    y2={axis.y}
                    stroke={isActive ? "var(--colorBrandBackground)" : axis.stem}
                    strokeWidth={isActive ? 2.6 : axis.negative ? 1.5 : 2.2}
                    strokeOpacity={isActive ? 1 : axis.negative ? 0.55 : 0.88}
                  />
                  {isLocked && (
                    <circle
                      cx={axis.x}
                      cy={axis.y}
                      r={nodeR + 3.2}
                      fill="none"
                      stroke="var(--colorBrandBackground)"
                      strokeWidth={2}
                    />
                  )}
                  <circle
                    cx={axis.x}
                    cy={axis.y}
                    r={nodeR}
                    fill={isActive ? "var(--colorBrandBackground)" : axis.fill}
                    stroke="#ffffff"
                    strokeOpacity={isActive ? 0.95 : 0.75}
                    strokeWidth={isActive ? 1.8 : 1.2}
                  />
                  <text
                    x={axis.x}
                    y={axis.y + 3.6}
                    textAnchor="middle"
                    fontSize={axis.negative ? 10 : 10.8}
                    fontWeight={700}
                    fill="#ffffff"
                    style={{ userSelect: "none", pointerEvents: "none" }}
                  >
                    {axis.shortLabel}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      </Tooltip>
    </div>
  );
}
