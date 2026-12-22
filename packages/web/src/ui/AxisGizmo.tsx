import { Button, Caption1, Tooltip } from "@fluentui/react-components";
import { AddRegular, DismissRegular, SubtractRegular } from "@fluentui/react-icons";
import type { BoxFace } from "../engine/voxelEngine.js";

interface AxisGizmoProps {
  readonly yaw: number;
  readonly pitch: number;
  readonly hasBoxDraft: boolean;
  readonly activeFace: BoxFace | null;
  readonly lockedFace: BoxFace | null;
  readonly onLookFromFace: (face: BoxFace) => void;
  readonly onToggleLockFace: (face: BoxFace) => void;
  readonly onNudgeFace: (face: BoxFace, outwardDelta: number) => void;
}

interface AxisDef {
  readonly face: BoxFace;
  readonly vec: readonly [number, number, number];
  readonly shortLabel: string;
  readonly faceName: string;
  readonly color: string;
  readonly negative: boolean;
}

const AXES: readonly AxisDef[] = [
  { face: "+x", vec: [1, 0, 0], shortLabel: "东", faceName: "东面 (+X)", color: "#e04f5f", negative: false },
  { face: "-x", vec: [-1, 0, 0], shortLabel: "西", faceName: "西面 (-X)", color: "#e04f5f", negative: true },
  { face: "+y", vec: [0, 1, 0], shortLabel: "顶", faceName: "顶面 (+Y)", color: "#2ea043", negative: false },
  { face: "-y", vec: [0, -1, 0], shortLabel: "底", faceName: "底面 (-Y)", color: "#2ea043", negative: true },
  { face: "+z", vec: [0, 0, 1], shortLabel: "南", faceName: "南面 (+Z)", color: "#2b82e6", negative: false },
  { face: "-z", vec: [0, 0, -1], shortLabel: "北", faceName: "北面 (-Z)", color: "#2b82e6", negative: true },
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
  onLookFromFace,
  onToggleLockFace,
  onNudgeFace,
}: AxisGizmoProps) {
  // Project unit vectors into camera space matching VoxelViewportEngine.computeEye():
  // forward from target to eye = [sin(yaw)*cos(pitch), sin(pitch), cos(yaw)*cos(pitch)]
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);

  // Camera basis: right = [cy, 0, -sy], forward(to eye) = [sy*cp, sp, cy*cp], up = cross(forward, right)
  const rx = cy, ry = 0, rz = -sy;
  const fx = sy * cp, fy = sp, fz = cy * cp;
  const ux = fy * rz - fz * ry;
  const uy = fz * rx - fx * rz;
  const uz = fx * ry - fy * rx;

  const cx = 44;
  const cySvg = 44;
  const radius = 29;

  const projected = AXES.map((a) => {
    const [vx, vy, vz] = a.vec;
    const px = vx * rx + vy * ry + vz * rz;
    const py = vx * ux + vy * uy + vz * uz;
    const pz = vx * fx + vy * fy + vz * fz; // positive = closer to camera
    return {
      ...a,
      x: cx + px * radius,
      y: cySvg - py * radius,
      depth: pz,
    };
  }).sort((a, b) => a.depth - b.depth);

  const selectedFace = lockedFace ?? activeFace;

  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6 }}>
      {hasBoxDraft && (
        <div
          className="rb-hud"
          style={{
            padding: "5px 8px",
            display: "flex",
            alignItems: "center",
            gap: 6,
            fontSize: 12,
          }}
        >
          {selectedFace ? (
            <>
              <span style={{ fontWeight: 600, color: "var(--colorBrandForeground1)" }}>
                {lockedFace ? `已锁定${BOX_FACE_LABELS[lockedFace]}` : `当前指向${BOX_FACE_LABELS[selectedFace]}`}
              </span>
              <Tooltip content="沿该面向内收缩 1 格" relationship="label">
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<SubtractRegular />}
                  aria-label="向内收缩 1 格"
                  onClick={() => onNudgeFace(selectedFace, -1)}
                />
              </Tooltip>
              <Tooltip content="沿该面向外扩大 1 格" relationship="label">
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<AddRegular />}
                  aria-label="向外扩大 1 格"
                  onClick={() => onNudgeFace(selectedFace, 1)}
                />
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
            <Caption1 style={{ color: "var(--colorNeutralForeground2)" }}>
              悬停选框面或点下方坐标轴选面，按 Alt+滚轮 推拉
            </Caption1>
          )}
        </div>
      )}

      <Tooltip
        positioning="before"
        content={
          hasBoxDraft
            ? "点击任意轴端（含底面 -Y）锁定要推拉的选区面，再用 Alt+滚轮 调整（Alt+Shift+滚轮 每次 5 格）"
            : "3D 方向罗盘：点击东/西/顶/底/南/北快速切换对应朝向视角"
        }
        relationship="description"
      >
        <div
          className="rb-hud"
          style={{
            width: 88,
            height: 88,
            borderRadius: 14,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            position: "relative",
          }}
        >
          <svg width={88} height={88} viewBox="0 0 88 88" aria-label={hasBoxDraft ? "3D 选区六面切换坐标轴" : "3D 方向罗盘"}>
            {/* Subtle circular guide */}
            <circle
              cx={cx}
              cy={cySvg}
              r={36}
              fill="none"
              stroke="currentColor"
              strokeOpacity={0.1}
              strokeWidth={1}
            />
            {projected.map((axis) => {
              const isLocked = hasBoxDraft && lockedFace === axis.face;
              const isActive = hasBoxDraft && selectedFace === axis.face;
              const frontAlpha = axis.depth >= -0.15 ? 1 : 0.62;
              const nodeR = isActive ? 11.5 : axis.negative ? 9 : 10;
              const fillColor = isActive ? "#1e88ff" : axis.negative ? "var(--colorNeutralBackground1)" : axis.color;
              const strokeColor = isActive ? "#ffffff" : axis.color;
              const textColor = isActive ? "#ffffff" : axis.negative ? axis.color : "#ffffff";
              return (
                <g
                  key={axis.face}
                  style={{ cursor: "pointer", opacity: isActive ? 1 : frontAlpha }}
                  onClick={() => {
                    if (hasBoxDraft) onToggleLockFace(axis.face);
                    else onLookFromFace(axis.face);
                  }}
                >
                  <line
                    x1={cx}
                    y1={cySvg}
                    x2={axis.x}
                    y2={axis.y}
                    stroke={isActive ? "#1e88ff" : axis.color}
                    strokeWidth={isActive ? 2.6 : axis.negative ? 1.2 : 2}
                    strokeDasharray={axis.negative && !isActive ? "2.5 2.5" : undefined}
                    strokeOpacity={isActive ? 1 : 0.78}
                  />
                  {isLocked && (
                    <circle
                      cx={axis.x}
                      cy={axis.y}
                      r={nodeR + 3}
                      fill="none"
                      stroke="#1e88ff"
                      strokeWidth={1.8}
                      strokeOpacity={0.85}
                    />
                  )}
                  <circle
                    cx={axis.x}
                    cy={axis.y}
                    r={nodeR}
                    fill={fillColor}
                    stroke={strokeColor}
                    strokeWidth={isActive ? 2 : 1.5}
                  />
                  <text
                    x={axis.x}
                    y={axis.y + 3.5}
                    textAnchor="middle"
                    fontSize={axis.negative ? 9.5 : 10}
                    fontWeight={700}
                    fill={textColor}
                    style={{ userSelect: "none", pointerEvents: "none" }}
                  >
                    {axis.shortLabel}
                  </text>
                  <title>{hasBoxDraft ? `点击锁定${axis.faceName}` : `切换到${axis.faceName}视角`}</title>
                </g>
              );
            })}
          </svg>
        </div>
      </Tooltip>
    </div>
  );
}
