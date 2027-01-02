import type { Bounds3, Vec3, ZoneAnnotation, ZoneIntentRule } from "@renoblock/contracts";
import {
  DEFAULT_DAY_BG,
  DEFAULT_LIGHT_STUDIO_BG,
  DEFAULT_NIGHT_BG,
  isOccupancyBitSet,
  OVERLAY_LINE_FRAGMENT_SHADER,
  OVERLAY_LINE_VERTEX_SHADER,
  pickVoxelDDA,
  SKY_FRAGMENT_SHADER,
  SKY_VERTEX_SHADER,
  VOXEL_FRAGMENT_SHADER,
  VOXEL_VERTEX_SHADER,
  type DecodedBinaryChunkMesh,
  type DecodedBinaryScene,
  type DecodedGpuLines,
  type DecodedGpuMesh,
  type PickHit,
} from "@renoblock/render/browser";
import { easeOutCubic, lerp, lerpRgb, mat4Invert, mat4LookAt, mat4Mul, mat4Perspective, unprojectRay } from "./math.js";

export type ViewportToolMode = "browse" | "box" | "eyedropper" | "annotate";
export type SelectionSubMode = "screen_box" | "lasso" | "smart_flood" | "two_point";
export type ViewportCameraMode = "orbit" | "fly";
export type BoxFace = "+x" | "-x" | "+y" | "-y" | "+z" | "-z";

export interface SurfaceSelectionResult {
  readonly bounds: Bounds3;
  readonly hitCount: number;
  readonly depthDirs: readonly BoxFace[];
}

export interface FloodSelectionResult {
  readonly bounds: Bounds3;
  readonly voxelCount: number;
  readonly depthDirs: readonly BoxFace[];
}

export interface ViewportRenderSettings {
  readonly colorMode: "light" | "dark";
  readonly reducedMotion: boolean;
  readonly toolMode: ViewportToolMode;
  readonly selectionSubMode?: SelectionSubMode;
  readonly draftPurpose?: "rule" | "annotation";
  readonly cameraMode?: ViewportCameraMode;
  readonly showBaseOnly: boolean;
  readonly curtainEnabled: boolean;
  readonly curtainRatio: number; // 0..1
  readonly diffEnabled: boolean;
  readonly nightMixTarget: number; // 0..1
  readonly nightTemp?: number; // -1 (cold) .. 0 (normal) .. +1 (warm)
  readonly skyGradient?: boolean;
  readonly smoothDayLight?: boolean;
  readonly dprScale?: number; // 1.0 | 1.5 | 2.0
  readonly mipmapAniso?: boolean; // true on balanced/high, false on low quality preset
  readonly showLocks: boolean;
  readonly showDarkSpots: boolean;
  readonly showEntities: boolean;
  readonly showZoneRules?: boolean;
  readonly showAnnotations?: boolean;
  readonly clipMin: Vec3;
  readonly clipMax: Vec3; // inclusive voxel max
  readonly zoneRules: readonly ZoneIntentRule[];
  readonly annotations?: readonly ZoneAnnotation[];
  readonly hoveredRuleId: string | null;
  readonly selectedRuleId: string | null;
  readonly hoveredAnnotationId?: string | null;
  readonly selectedAnnotationId?: string | null;
  readonly focusBounds?: Bounds3 | null;
  readonly highlightedGroupBounds?: Bounds3 | null;
  readonly boxCornerA: Vec3 | null;
  readonly boxDraft: Bounds3 | null;
  readonly lockedBoxFace: BoxFace | null;
  readonly pickedBlock: Vec3 | null;
}

interface GpuMeshHandles {
  vao: WebGLVertexArrayObject;
  buffers: WebGLBuffer[];
  indexCount: number;
}

interface GpuLineHandles {
  vao: WebGLVertexArrayObject;
  buffers: WebGLBuffer[];
  vertexCount: number;
}

interface SceneGpuSlot {
  scene: DecodedBinaryScene;
  atlasTex: WebGLTexture;
  opaque: GpuMeshHandles;
  transparent: GpuMeshHandles;
  locks?: GpuMeshHandles;
  entities?: GpuMeshHandles;
  darkQuads?: GpuMeshHandles;
  darkLines?: GpuLineHandles;
  diffRemoved?: GpuMeshHandles;
}

export interface WorldStreamingConfig {
  readonly worldOrigin: Vec3;
  readonly activeWindowMinCx: number;
  readonly activeWindowMaxCx: number;
  readonly activeWindowMinCz: number;
  readonly activeWindowMaxCz: number;
  readonly activeWindowOriginY: number;
  readonly activeWindowSizeY: number;
  readonly preferStreamingForCenter: boolean;
}

interface ChunkGpuSlot {
  key: string;
  cx: number;
  cz: number;
  minY: number;
  maxY: number;
  sizeY: number;
  empty: boolean;
  opaque: GpuMeshHandles | null;
  transparent: GpuMeshHandles | null;
  occBits: Uint8Array;
  occOccupiedCount: number;
}

interface CameraState {
  target: Vec3;
  yaw: number;
  pitch: number;
  distance: number;
}

interface CameraAnim {
  from: CameraState;
  to: CameraState;
  startMs: number;
  durationMs: number;
}

interface PulseHighlight {
  bounds: Bounds3;
  startMs: number;
  durationMs: number;
}

export interface VoxelViewportCallbacks {
  onVoxelClick?: (hit: PickHit, side: "base" | "current") => void;
  onVoxelHover?: (hit: PickHit | null) => void;
  onBoxFaceHover?: (face: BoxFace | null) => void;
  onBoxFaceClick?: (face: BoxFace) => void;
  onBoxFaceNudge?: (face: BoxFace, outwardDelta: number) => void;
  onBoxDraftChange?: (bounds: Bounds3) => void;
  onBoxFaceDragChange?: (dragging: boolean) => void;
  onRuleHover?: (ruleId: string | null, clientPos?: { x: number; y: number }) => void;
  onRuleClick?: (ruleId: string) => void;
  onAnnotationHover?: (annotationId: string | null, clientPos?: { x: number; y: number }) => void;
  onAnnotationClick?: (annotationId: string) => void;
  onCameraModeChange?: (mode: ViewportCameraMode) => void;
  onFlyPointerLockChange?: (locked: boolean) => void;
  onFlySpeedChange?: (speed: number) => void;
  onFlySprintChange?: (sprinting: boolean) => void;
  onCameraAnglesChange?: (yaw: number, pitch: number) => void;
  onWorldCameraChunkChange?: (cx: number, cz: number, worldPos: Vec3) => void;
}

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error("Failed to create WebGL2 shader");
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(sh) ?? "unknown shader error";
    gl.deleteShader(sh);
    throw new Error(info);
  }
  return sh;
}

function linkProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) throw new Error("Failed to create WebGL2 program");
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(prog) ?? "unknown link error";
    gl.deleteProgram(prog);
    throw new Error(info);
  }
  return prog;
}

function pushTriQuad(
  outPos: number[],
  outCol: number[],
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
  dx: number, dy: number, dz: number,
  rgba: readonly [number, number, number, number],
): void {
  outPos.push(
    ax, ay, az, bx, by, bz, cx, cy, cz,
    ax, ay, az, cx, cy, cz, dx, dy, dz,
  );
  for (let i = 0; i < 6; i++) {
    outCol.push(rgba[0], rgba[1], rgba[2], rgba[3]);
  }
}

function pushTriBox(
  outPos: number[],
  outCol: number[],
  x0: number, y0: number, z0: number,
  x1: number, y1: number, z1: number,
  rgba: readonly [number, number, number, number],
): void {
  // +Y
  pushTriQuad(outPos, outCol, x0, y1, z0, x0, y1, z1, x1, y1, z1, x1, y1, z0, rgba);
  // -Y
  pushTriQuad(outPos, outCol, x0, y0, z0, x1, y0, z0, x1, y0, z1, x0, y0, z1, rgba);
  // +Z
  pushTriQuad(outPos, outCol, x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1, rgba);
  // -Z
  pushTriQuad(outPos, outCol, x1, y0, z0, x0, y0, z0, x0, y1, z0, x1, y1, z0, rgba);
  // +X
  pushTriQuad(outPos, outCol, x1, y0, z1, x1, y0, z0, x1, y1, z0, x1, y1, z1, rgba);
  // -X
  pushTriQuad(outPos, outCol, x0, y0, z0, x0, y0, z1, x0, y1, z1, x0, y1, z0, rgba);
}

/**
 * Emits 12 real 3D prism beams + 8 miter corners (bypasses Windows WebGL2 1px `GL_LINES` clamp!).
 * Optionally highlights one active face with brighter, thicker perimeter beams and translucent blue tint.
 */
function pushThickBoxFrame(
  beamPos: number[],
  beamCol: number[],
  facePos: number[] | null,
  faceCol: number[] | null,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
  r: number,
  edgeColor: readonly [number, number, number, number],
  activeFace: BoxFace | null = null,
  fillAlpha = 0,
): void {
  const hiEdge: readonly [number, number, number, number] = [0.24, 0.72, 1.0, 1.0];
  const hiR = r * 1.45;
  const edgeOnFace = (axis: "x" | "y" | "z", a: 0 | 1, b: 0 | 1): boolean => {
    if (!activeFace) return false;
    if (axis === "x") {
      return (
        (activeFace === "-y" && a === 0) ||
        (activeFace === "+y" && a === 1) ||
        (activeFace === "-z" && b === 0) ||
        (activeFace === "+z" && b === 1)
      );
    }
    if (axis === "y") {
      return (
        (activeFace === "-x" && a === 0) ||
        (activeFace === "+x" && a === 1) ||
        (activeFace === "-z" && b === 0) ||
        (activeFace === "+z" && b === 1)
      );
    }
    return (
      (activeFace === "-x" && a === 0) ||
      (activeFace === "+x" && a === 1) ||
      (activeFace === "-y" && b === 0) ||
      (activeFace === "+y" && b === 1)
    );
  };

  // 4 X-aligned edges
  for (const yi of [0, 1] as const) {
    for (const zi of [0, 1] as const) {
      const y = yi === 0 ? minY : maxY;
      const z = zi === 0 ? minZ : maxZ;
      const hi = edgeOnFace("x", yi, zi);
      const rad = hi ? hiR : r;
      pushTriBox(beamPos, beamCol, minX - rad, y - rad, z - rad, maxX + rad, y + rad, z + rad, hi ? hiEdge : edgeColor);
    }
  }
  // 4 Y-aligned edges
  for (const xi of [0, 1] as const) {
    for (const zi of [0, 1] as const) {
      const x = xi === 0 ? minX : maxX;
      const z = zi === 0 ? minZ : maxZ;
      const hi = edgeOnFace("y", xi, zi);
      const rad = hi ? hiR : r;
      pushTriBox(beamPos, beamCol, x - rad, minY - rad, z - rad, x + rad, maxY + rad, z + rad, hi ? hiEdge : edgeColor);
    }
  }
  // 4 Z-aligned edges
  for (const xi of [0, 1] as const) {
    for (const yi of [0, 1] as const) {
      const x = xi === 0 ? minX : maxX;
      const y = yi === 0 ? minY : maxY;
      const hi = edgeOnFace("z", xi, yi);
      const rad = hi ? hiR : r;
      pushTriBox(beamPos, beamCol, x - rad, y - rad, minZ - rad, x + rad, y + rad, maxZ + rad, hi ? hiEdge : edgeColor);
    }
  }

  if (facePos && faceCol && (fillAlpha > 0 || activeFace !== null)) {
    const baseFill: readonly [number, number, number, number] = [edgeColor[0], edgeColor[1], edgeColor[2], fillAlpha];
    const hiFill: readonly [number, number, number, number] = [0.14, 0.56, 1.0, 0.34];
    const faces: readonly { id: BoxFace; draw: (col: readonly [number, number, number, number]) => void }[] = [
      { id: "+y", draw: (c) => pushTriQuad(facePos, faceCol, minX, maxY, minZ, minX, maxY, maxZ, maxX, maxY, maxZ, maxX, maxY, minZ, c) },
      { id: "-y", draw: (c) => pushTriQuad(facePos, faceCol, minX, minY, minZ, maxX, minY, minZ, maxX, minY, maxZ, minX, minY, maxZ, c) },
      { id: "+z", draw: (c) => pushTriQuad(facePos, faceCol, minX, minY, maxZ, maxX, minY, maxZ, maxX, maxY, maxZ, minX, maxY, maxZ, c) },
      { id: "-z", draw: (c) => pushTriQuad(facePos, faceCol, maxX, minY, minZ, minX, minY, minZ, minX, maxY, minZ, maxX, maxY, minZ, c) },
      { id: "+x", draw: (c) => pushTriQuad(facePos, faceCol, maxX, minY, maxZ, maxX, minY, minZ, maxX, maxY, minZ, maxX, maxY, maxZ, c) },
      { id: "-x", draw: (c) => pushTriQuad(facePos, faceCol, minX, minY, minZ, minX, minY, maxZ, minX, maxY, maxZ, minX, maxY, minZ, c) },
    ];
    for (const f of faces) {
      if (f.id === activeFace) f.draw(hiFill);
      else if (fillAlpha > 0) f.draw(baseFill);
    }
  }
}

/** Exact Slab Ray-AABB intersection returning hit face & ray entry distance `t` (supports outside entry & inside exit). */
function intersectRayBoxHit(origin: Vec3, dir: Vec3, box: Bounds3): { face: BoxFace; t: number } | null {
  const minX = box.min.x, minY = box.min.y, minZ = box.min.z;
  const maxX = box.max.x + 1, maxY = box.max.y + 1, maxZ = box.max.z + 1;

  let tMin = -Infinity;
  let tMax = Infinity;
  let enterFace: BoxFace | null = null;
  let exitFace: BoxFace | null = null;

  const axisTest = (
    o: number, d: number, mn: number, mx: number, negFace: BoxFace, posFace: BoxFace,
  ): boolean => {
    if (Math.abs(d) < 1e-8) return o >= mn && o <= mx;
    let t1 = (mn - o) / d;
    let t2 = (mx - o) / d;
    let f1 = negFace;
    let f2 = posFace;
    if (t1 > t2) {
      const tmp = t1; t1 = t2; t2 = tmp;
      const tf = f1; f1 = f2; f2 = tf;
    }
    if (t1 > tMin) {
      tMin = t1;
      enterFace = f1;
    }
    if (t2 < tMax) {
      tMax = t2;
      exitFace = f2;
    }
    return tMin <= tMax;
  };

  if (
    !axisTest(origin.x, dir.x, minX, maxX, "-x", "+x") ||
    !axisTest(origin.y, dir.y, minY, maxY, "-y", "+y") ||
    !axisTest(origin.z, dir.z, minZ, maxZ, "-z", "+z")
  ) {
    return null;
  }
  if (tMax < 0) return null;
  if (tMin >= 0 && enterFace) return { face: enterFace, t: tMin };
  if (exitFace) return { face: exitFace, t: 0 };
  return null;
}

function intersectRayBoxFace(origin: Vec3, dir: Vec3, box: Bounds3): BoxFace | null {
  return intersectRayBoxHit(origin, dir, box)?.face ?? null;
}

function ruleWireColor(intensity: ZoneIntentRule["intensity"], emphasized: boolean): readonly [number, number, number, number] {
  const a = emphasized ? 1.0 : 0.88;
  switch (intensity) {
    case "locked":
      return [0.95, 0.24, 0.28, a];
    case "reskin":
      return [0.22, 0.56, 0.96, a];
    case "light_remodel":
      return [0.10, 0.72, 0.68, a];
    case "deep_rebuild":
      return [0.92, 0.44, 0.16, a];
  }
}

function faceToNormal(face: BoxFace): Vec3 {
  switch (face) {
    case "+x": return { x: 1, y: 0, z: 0 };
    case "-x": return { x: -1, y: 0, z: 0 };
    case "+y": return { x: 0, y: 1, z: 0 };
    case "-y": return { x: 0, y: -1, z: 0 };
    case "+z": return { x: 0, y: 0, z: 1 };
    case "-z": return { x: 0, y: 0, z: -1 };
  }
}

function normalToInwardFace(n: Vec3): BoxFace | null {
  if (n.x > 0.5) return "-x";
  if (n.x < -0.5) return "+x";
  if (n.y > 0.5) return "-y";
  if (n.y < -0.5) return "+y";
  if (n.z > 0.5) return "-z";
  if (n.z < -0.5) return "+z";
  return null;
}

function applyFaceOffset(base: Bounds3, face: BoxFace, outwardDelta: number): Bounds3 {
  let minX = base.min.x, minY = base.min.y, minZ = base.min.z;
  let maxX = base.max.x, maxY = base.max.y, maxZ = base.max.z;
  if (face === "+x") maxX = Math.max(minX, maxX + outwardDelta);
  else if (face === "-x") minX = Math.min(maxX, minX - outwardDelta);
  else if (face === "+y") maxY = Math.max(minY, maxY + outwardDelta);
  else if (face === "-y") minY = Math.min(maxY, minY - outwardDelta);
  else if (face === "+z") maxZ = Math.max(minZ, maxZ + outwardDelta);
  else if (face === "-z") minZ = Math.min(maxZ, minZ - outwardDelta);
  return {
    min: { x: minX, y: minY, z: minZ },
    max: { x: maxX, y: maxY, z: maxZ },
  };
}

function projectWorldToScreen(
  p: Vec3,
  mvp: Float32Array,
  rect: DOMRect,
): { x: number; y: number } | null {
  const cx = mvp[0]! * p.x + mvp[4]! * p.y + mvp[8]! * p.z + mvp[12]!;
  const cy = mvp[1]! * p.x + mvp[5]! * p.y + mvp[9]! * p.z + mvp[13]!;
  const cw = mvp[3]! * p.x + mvp[7]! * p.y + mvp[11]! * p.z + mvp[15]!;
  if (cw <= 1e-4) return null;
  const ndcX = cx / cw;
  const ndcY = cy / cw;
  return {
    x: rect.left + (ndcX * 0.5 + 0.5) * rect.width,
    y: rect.top + (0.5 - ndcY * 0.5) * rect.height,
  };
}

function pointInPolygon(px: number, py: number, poly: readonly { x: number; y: number }[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i]!.x, yi = poly[i]!.y;
    const xj = poly[j]!.x, yj = poly[j]!.y;
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Extracts 6 normalized Gribb-Hartmann frustum planes (Left, Right, Bottom, Top, Near, Far)
 * from a column-major WebGL MVP matrix into a flat 24-float array `[a, b, c, d, ...]`.
 */
function extractFrustumPlanes(mvp: Float32Array): Float32Array {
  const out = new Float32Array(24);
  const m0 = mvp[0]!, m1 = mvp[1]!, m2 = mvp[2]!, m3 = mvp[3]!;
  const m4 = mvp[4]!, m5 = mvp[5]!, m6 = mvp[6]!, m7 = mvp[7]!;
  const m8 = mvp[8]!, m9 = mvp[9]!, m10 = mvp[10]!, m11 = mvp[11]!;
  const m12 = mvp[12]!, m13 = mvp[13]!, m14 = mvp[14]!, m15 = mvp[15]!;

  const setPlane = (idx: number, a: number, b: number, c: number, d: number) => {
    const len = Math.hypot(a, b, c);
    const inv = len > 1e-8 ? 1 / len : 1;
    const o = idx * 4;
    out[o] = a * inv;
    out[o + 1] = b * inv;
    out[o + 2] = c * inv;
    out[o + 3] = d * inv;
  };

  setPlane(0, m3 + m0, m7 + m4, m11 + m8, m15 + m12); // Left
  setPlane(1, m3 - m0, m7 - m4, m11 - m8, m15 - m12); // Right
  setPlane(2, m3 + m1, m7 + m5, m11 + m9, m15 + m13); // Bottom
  setPlane(3, m3 - m1, m7 - m5, m11 - m9, m15 - m13); // Top
  setPlane(4, m3 + m2, m7 + m6, m11 + m10, m15 + m14); // Near
  setPlane(5, m3 - m2, m7 - m6, m11 - m10, m15 - m14); // Far
  return out;
}

/** Tests whether an axis-aligned box `[x0..x1, y0..y1, z0..z1]` intersects the 6-plane frustum. */
function isAabbInFrustum(
  planes: Float32Array,
  x0: number, y0: number, z0: number,
  x1: number, y1: number, z1: number,
): boolean {
  for (let i = 0; i < 6; i++) {
    const o = i * 4;
    const a = planes[o]!;
    const b = planes[o + 1]!;
    const c = planes[o + 2]!;
    const d = planes[o + 3]!;
    const px = a >= 0 ? x1 : x0;
    const py = b >= 0 ? y1 : y0;
    const pz = c >= 0 ? z1 : z0;
    if (a * px + b * py + c * pz + d < 0) return false;
  }
  return true;
}

/** Exact continuous ray-AABB slab intersection returning entry distance `t >= 0` or `null`. */
function intersectRayAabbT(
  origin: Vec3,
  dir: Vec3,
  x0: number, y0: number, z0: number,
  x1: number, y1: number, z1: number,
): number | null {
  let tMin = -Infinity;
  let tMax = Infinity;

  const slab = (o: number, d: number, mn: number, mx: number): boolean => {
    if (Math.abs(d) < 1e-8) return o >= mn && o <= mx;
    let t1 = (mn - o) / d;
    let t2 = (mx - o) / d;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    return tMin <= tMax;
  };

  if (
    !slab(origin.x, dir.x, x0, x1) ||
    !slab(origin.y, dir.y, y0, y1) ||
    !slab(origin.z, dir.z, z0, z1)
  ) {
    return null;
  }
  if (tMax < 0) return null;
  return tMin >= 0 ? tMin : 0;
}

export class VoxelViewportEngine {
  private readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext;
  private readonly callbacks: VoxelViewportCallbacks;

  private readonly voxelProg: WebGLProgram;
  private readonly lineProg: WebGLProgram;
  private readonly skyProg: WebGLProgram;
  private readonly skyVao: WebGLVertexArrayObject;
  private readonly uMvp: WebGLUniformLocation | null;
  private readonly uOffset: WebGLUniformLocation | null;
  private readonly uAtlas: WebGLUniformLocation | null;
  private readonly uAlphaCutoff: WebGLUniformLocation | null;
  private readonly uNightMix: WebGLUniformLocation | null;
  private readonly uNightTemp: WebGLUniformLocation | null;
  private readonly uDayLightMix: WebGLUniformLocation | null;
  private readonly uDiffDim: WebGLUniformLocation | null;
  private readonly uClipMin: WebGLUniformLocation | null;
  private readonly uClipMax: WebGLUniformLocation | null;
  private readonly uFocusMode: WebGLUniformLocation | null;
  private readonly uFocusMin: WebGLUniformLocation | null;
  private readonly uFocusMax: WebGLUniformLocation | null;
  private readonly uFocusGhostAlpha: WebGLUniformLocation | null;

  private readonly uSkyZenith: WebGLUniformLocation | null;
  private readonly uSkyHorizon: WebGLUniformLocation | null;
  private readonly uSkyNadir: WebGLUniformLocation | null;
  private readonly uSkyFwd: WebGLUniformLocation | null;
  private readonly uSkyRight: WebGLUniformLocation | null;
  private readonly uSkyUp: WebGLUniformLocation | null;
  private readonly uSkyTanHalfFov: WebGLUniformLocation | null;
  private readonly uSkyAspect: WebGLUniformLocation | null;

  private readonly uLineMvp: WebGLUniformLocation | null;
  private readonly uLineOffset: WebGLUniformLocation | null;
  private readonly uLineClipMin: WebGLUniformLocation | null;
  private readonly uLineClipMax: WebGLUniformLocation | null;

  private readonly dynLineVao: WebGLVertexArrayObject;
  private readonly dynLinePosBuf: WebGLBuffer;
  private readonly dynLineColBuf: WebGLBuffer;

  private baseSlot: SceneGpuSlot | null = null;
  private currentSlot: SceneGpuSlot | null = null;

  private readonly chunkSlots = new Map<string, ChunkGpuSlot>();
  private sharedChunkAtlasTex: WebGLTexture | null = null;
  private sharedChunkAtlasKey = "";
  private worldStreamingConfig: WorldStreamingConfig | null = null;
  private lastWorldCamCx = Number.NaN;
  private lastWorldCamCz = Number.NaN;

  private settings: ViewportRenderSettings;
  private cam: CameraState = { target: { x: 8, y: 6, z: 8 }, yaw: Math.PI * 0.25, pitch: 0.52, distance: 42 };
  private cameraMode: ViewportCameraMode = "orbit";
  private flyPos: Vec3 = { x: 24, y: 20, z: 24 };
  private flyYaw = Math.PI * 0.25;
  private flyPitch = 0.52;
  private flySpeed = 16;
  private flySprinting = false;
  private lastWPressMs = 0;
  private animSprintMix = 0;
  private savedOrbitDist = 42;
  private readonly heldFlyKeys = new Set<string>();
  private pointerLocked = false;
  private camAnim: CameraAnim | null = null;
  private pulse: PulseHighlight | null = null;
  private hoverHit: PickHit | null = null;
  private hoveredBoxFace: BoxFace | null = null;
  private hoveredRuleIdInternal: string | null = null;
  private hoveredAnnotationIdInternal: string | null = null;
  private altWheelAccum = 0;
  private lastReportedYaw = Number.NaN;
  private lastReportedPitch = Number.NaN;

  private animNightMix = 0;
  private animDiffMix = 0;
  private animFocusMix = 0;
  private activeFocusBounds: Bounds3 | null = null;
  private lastFrameMs = 0;
  private rafId: number | null = null;
  private dirty = true;
  private disposed = false;
  private hasFittedOnce = false;

  private dragMode: "none" | "orbit" | "pan" | "fly_look" | "face_drag" = "none";
  private dragStartX = 0;
  private dragStartY = 0;
  private dragLastX = 0;
  private dragLastY = 0;
  private dragMoved = false;
  private faceDragFace: BoxFace | null = null;
  private faceDragInitialBounds: Bounds3 | null = null;
  private faceDragAnchorWorld: Vec3 | null = null;
  private faceDragLastDelta = 0;

  private readonly resizeObserver: ResizeObserver;
  private lastMvp: Float32Array = new Float32Array(16);

  constructor(
    canvas: HTMLCanvasElement,
    initialSettings: ViewportRenderSettings,
    callbacks: VoxelViewportCallbacks = {},
    opts: { readonly antialias?: boolean } = {},
  ) {
    this.canvas = canvas;
    this.settings = initialSettings;
    this.callbacks = callbacks;
    this.cameraMode = initialSettings.cameraMode ?? "orbit";
    this.animNightMix = initialSettings.nightMixTarget;
    this.animDiffMix = initialSettings.diffEnabled ? 1 : 0;

    const gl = canvas.getContext("webgl2", {
      antialias: opts.antialias !== false,
      alpha: false,
      depth: true,
      preserveDrawingBuffer: true,
      powerPreference: "high-performance",
    });
    if (!gl) throw new Error("浏览器不支持 WebGL2，无法初始化 3D 视口。");
    this.gl = gl;

    this.voxelProg = linkProgram(gl, VOXEL_VERTEX_SHADER, VOXEL_FRAGMENT_SHADER);
    this.lineProg = linkProgram(gl, OVERLAY_LINE_VERTEX_SHADER, OVERLAY_LINE_FRAGMENT_SHADER);
    this.skyProg = linkProgram(gl, SKY_VERTEX_SHADER, SKY_FRAGMENT_SHADER);
    const skyVao = gl.createVertexArray();
    if (!skyVao) throw new Error("Failed to allocate sky VAO");
    this.skyVao = skyVao;

    this.uMvp = gl.getUniformLocation(this.voxelProg, "uMvp");
    this.uOffset = gl.getUniformLocation(this.voxelProg, "uOffset");
    this.uAtlas = gl.getUniformLocation(this.voxelProg, "uAtlas");
    this.uAlphaCutoff = gl.getUniformLocation(this.voxelProg, "uAlphaCutoff");
    this.uNightMix = gl.getUniformLocation(this.voxelProg, "uNightMix");
    this.uNightTemp = gl.getUniformLocation(this.voxelProg, "uNightTemp");
    this.uDayLightMix = gl.getUniformLocation(this.voxelProg, "uDayLightMix");
    this.uDiffDim = gl.getUniformLocation(this.voxelProg, "uDiffDim");
    this.uClipMin = gl.getUniformLocation(this.voxelProg, "uClipMin");
    this.uClipMax = gl.getUniformLocation(this.voxelProg, "uClipMax");
    this.uFocusMode = gl.getUniformLocation(this.voxelProg, "uFocusMode");
    this.uFocusMin = gl.getUniformLocation(this.voxelProg, "uFocusMin");
    this.uFocusMax = gl.getUniformLocation(this.voxelProg, "uFocusMax");
    this.uFocusGhostAlpha = gl.getUniformLocation(this.voxelProg, "uFocusGhostAlpha");

    this.uSkyZenith = gl.getUniformLocation(this.skyProg, "uZenithCol");
    this.uSkyHorizon = gl.getUniformLocation(this.skyProg, "uHorizonCol");
    this.uSkyNadir = gl.getUniformLocation(this.skyProg, "uNadirCol");
    this.uSkyFwd = gl.getUniformLocation(this.skyProg, "uCamFwd");
    this.uSkyRight = gl.getUniformLocation(this.skyProg, "uCamRight");
    this.uSkyUp = gl.getUniformLocation(this.skyProg, "uCamUp");
    this.uSkyTanHalfFov = gl.getUniformLocation(this.skyProg, "uTanHalfFov");
    this.uSkyAspect = gl.getUniformLocation(this.skyProg, "uAspect");

    this.uLineMvp = gl.getUniformLocation(this.lineProg, "uMvp");
    this.uLineOffset = gl.getUniformLocation(this.lineProg, "uOffset");
    this.uLineClipMin = gl.getUniformLocation(this.lineProg, "uClipMin");
    this.uLineClipMax = gl.getUniformLocation(this.lineProg, "uClipMax");

    const dynVao = gl.createVertexArray();
    const posBuf = gl.createBuffer();
    const colBuf = gl.createBuffer();
    if (!dynVao || !posBuf || !colBuf) throw new Error("Failed to allocate dynamic overlay buffers");
    this.dynLineVao = dynVao;
    this.dynLinePosBuf = posBuf;
    this.dynLineColBuf = colBuf;

    gl.bindVertexArray(dynVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, colBuf);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    this.bindInputEvents();
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas);
    this.resize();
    this.requestRender();
  }

  updateSettings(next: ViewportRenderSettings): void {
    const prevDpr = this.settings.dprScale ?? 2;
    const nextDpr = next.dprScale ?? 2;
    const prevMip = this.settings.mipmapAniso !== false;
    const nextMip = next.mipmapAniso !== false;
    const nextCamMode = next.cameraMode ?? "orbit";
    this.settings = next;
    if (nextCamMode !== this.cameraMode) {
      this.setCameraMode(nextCamMode);
    }
    if (!next.boxDraft && this.hoveredBoxFace !== null) {
      this.hoveredBoxFace = null;
      this.callbacks.onBoxFaceHover?.(null);
    }
    if (next.focusBounds) {
      this.activeFocusBounds = next.focusBounds;
    }
    if (next.reducedMotion) {
      this.animNightMix = next.nightMixTarget;
      this.animDiffMix = next.diffEnabled ? 1 : 0;
      this.animFocusMix = next.focusBounds ? 1 : 0;
      if (!next.focusBounds) this.activeFocusBounds = null;
    }
    if (prevMip !== nextMip) {
      if (this.baseSlot) this.applyAtlasFiltering(this.baseSlot.atlasTex, nextMip);
      if (this.currentSlot) this.applyAtlasFiltering(this.currentSlot.atlasTex, nextMip);
      if (this.sharedChunkAtlasTex) this.applyAtlasFiltering(this.sharedChunkAtlasTex, nextMip);
    }
    if (prevDpr !== nextDpr) {
      this.resize();
    }
    this.requestRender();
  }

  /** Seamlessly switches between Orbit and MC-style Free-Fly (`WASD` + `Space`/`Shift` + Pointer Lock) with 0 camera jump! */
  setCameraMode(mode: ViewportCameraMode, notify = false): void {
    if (mode === this.cameraMode) return;
    this.camAnim = null;
    this.heldFlyKeys.clear();
    this.setFlySprinting(false);
    this.lastWPressMs = 0;
    if (mode === "fly") {
      this.flyPos = this.computeEye();
      this.flyYaw = this.cam.yaw;
      this.flyPitch = this.cam.pitch;
      this.savedOrbitDist = this.cam.distance;
      this.cameraMode = "fly";
    } else {
      if (document.pointerLockElement === this.canvas) {
        document.exitPointerLock?.();
      }
      const cp = Math.cos(this.flyPitch);
      const fwd: Vec3 = {
        x: -Math.sin(this.flyYaw) * cp,
        y: -Math.sin(this.flyPitch),
        z: -Math.cos(this.flyYaw) * cp,
      };
      // Pick natural orbit target distance along current look ray so switching back never jumps!
      let dist = Math.max(8, Math.min(36, this.savedOrbitDist));
      const slot = this.settings.showBaseOnly ? (this.baseSlot ?? this.currentSlot) : (this.currentSlot ?? this.baseSlot);
      let bestHitT: number | null = null;
      if (slot) {
        const hdr = slot.scene.header;
        const hit = pickVoxelDDA(
          this.flyPos,
          fwd,
          {
            size: hdr.size,
            baseOffset: hdr.baseOffset,
            meshOffset: { x: -hdr.baseOffset.x, y: -hdr.baseOffset.y, z: -hdr.baseOffset.z },
            occBits: slot.scene.occBits,
          },
          {
            min: this.settings.clipMin,
            max: { x: this.settings.clipMax.x + 1, y: this.settings.clipMax.y + 1, z: this.settings.clipMax.z + 1 },
          },
        );
        if (hit) bestHitT = hit.t;
      }
      const chunkHit = this.pickRayChunkSlots(this.flyPos, fwd, bestHitT);
      if (chunkHit && (bestHitT === null || chunkHit.t < bestHitT)) {
        bestHitT = chunkHit.t;
      }
      if (bestHitT !== null && bestHitT >= 3 && bestHitT <= 80) {
        dist = bestHitT;
      }
      this.cam = {
        target: {
          x: this.flyPos.x + fwd.x * dist,
          y: this.flyPos.y + fwd.y * dist,
          z: this.flyPos.z + fwd.z * dist,
        },
        yaw: this.flyYaw,
        pitch: this.flyPitch,
        distance: dist,
      };
      this.cameraMode = "orbit";
    }
    if (notify) {
      this.callbacks.onCameraModeChange?.(this.cameraMode);
    }
    this.requestRender();
  }

  requestFlyPointerLock(): void {
    if (this.cameraMode === "fly" && document.pointerLockElement !== this.canvas) {
      try {
        this.canvas.requestPointerLock?.();
      } catch {
        // Ignore browser pointer lock rejection
      }
    }
  }

  exitPointerLock(): void {
    if (document.pointerLockElement === this.canvas) {
      document.exitPointerLock?.();
    }
  }

  private setFlySprinting(active: boolean): void {
    if (this.flySprinting !== active) {
      this.flySprinting = active;
      this.callbacks.onFlySprintChange?.(active);
      this.requestRender();
    }
  }

  getFlySpeed(): number {
    return this.flySpeed;
  }

  isPointerLocked(): boolean {
    return this.pointerLocked;
  }

  setSceneSlot(slotKind: "base" | "current", scene: DecodedBinaryScene, atlasBitmap: ImageBitmap, autoFit = false): void {
    const prev = slotKind === "base" ? this.baseSlot : this.currentSlot;
    if (prev) this.disposeSlot(prev);
    const gpuSlot = this.uploadSlot(scene, atlasBitmap);
    if (slotKind === "base") this.baseSlot = gpuSlot;
    else this.currentSlot = gpuSlot;

    if (autoFit || !this.hasFittedOnce) {
      this.hasFittedOnce = true;
      this.fitCameraToBase(false);
    }
    this.requestRender();
  }

  clearCurrentSlot(): void {
    if (this.currentSlot) {
      this.disposeSlot(this.currentSlot);
      this.currentSlot = null;
      this.requestRender();
    }
  }

  /** Uploads the shared 3D chunk atlas texture once (skips re-upload when `atlasKey` is unchanged). */
  setSharedChunkAtlas(bitmap: ImageBitmap, atlasKey: string): void {
    if (this.sharedChunkAtlasTex && this.sharedChunkAtlasKey === atlasKey) {
      return;
    }
    const gl = this.gl;
    if (this.sharedChunkAtlasTex) {
      gl.deleteTexture(this.sharedChunkAtlasTex);
      this.sharedChunkAtlasTex = null;
    }
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 2);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.applyAtlasFiltering(tex, this.settings.mipmapAniso !== false);
    this.sharedChunkAtlasTex = tex;
    this.sharedChunkAtlasKey = atlasKey;
    this.requestRender();
  }

  /** Configures whole-world streaming alignment & coexistence policy alongside `activeWindow` (`RBS3`). */
  setWorldStreamingConfig(cfg: WorldStreamingConfig | null): void {
    const prev = this.worldStreamingConfig;
    const originChanged =
      !prev ||
      !cfg ||
      prev.worldOrigin.x !== cfg.worldOrigin.x ||
      prev.worldOrigin.y !== cfg.worldOrigin.y ||
      prev.worldOrigin.z !== cfg.worldOrigin.z;
    this.worldStreamingConfig = cfg;
    if (originChanged) {
      this.lastWorldCamCx = Number.NaN;
      this.lastWorldCamCz = Number.NaN;
    }
    this.requestRender();
  }

  /** Uploads or replaces one full-height `RBM3` chunk slot, preserving empty markers without allocating empty VBOs. */
  upsertChunkMesh(mesh: DecodedBinaryChunkMesh): void {
    const h = mesh.header;
    const key = `${h.chunkX},${h.chunkZ}`;
    const existing = this.chunkSlots.get(key);
    if (existing) {
      if (existing.opaque) this.disposeMesh(existing.opaque);
      if (existing.transparent) this.disposeMesh(existing.transparent);
    }

    if (h.empty || h.sizeY <= 0) {
      this.chunkSlots.set(key, {
        key,
        cx: h.chunkX,
        cz: h.chunkZ,
        minY: h.minY,
        maxY: h.maxY,
        sizeY: 0,
        empty: true,
        opaque: null,
        transparent: null,
        occBits: new Uint8Array(0),
        occOccupiedCount: 0,
      });
      this.requestRender();
      return;
    }

    const opaque = mesh.opaque.indexCount > 0 ? this.uploadMesh(mesh.opaque) : null;
    const transparent = mesh.transparent.indexCount > 0 ? this.uploadMesh(mesh.transparent) : null;
    // Clone occBits into its own compact Uint8Array so GC can immediately reclaim the large RBM3 vertex ArrayBuffer!
    const occBits = mesh.occBits.byteLength > 0 ? new Uint8Array(mesh.occBits) : new Uint8Array(0);
    this.chunkSlots.set(key, {
      key,
      cx: h.chunkX,
      cz: h.chunkZ,
      minY: h.minY,
      maxY: h.maxY,
      sizeY: h.sizeY,
      empty: false,
      opaque,
      transparent,
      occBits,
      occOccupiedCount: h.occOccupiedCount,
    });
    this.requestRender();
  }

  /** Frees GPU buffers for any streamed chunk outside the active `renderDistance + 1` keep set. */
  evictChunksOutside(keepKeys: ReadonlySet<string>): void {
    let evicted = 0;
    for (const [key, slot] of this.chunkSlots) {
      if (keepKeys.has(key)) continue;
      if (slot.opaque) this.disposeMesh(slot.opaque);
      if (slot.transparent) this.disposeMesh(slot.transparent);
      this.chunkSlots.delete(key);
      evicted++;
    }
    if (evicted > 0) {
      this.requestRender();
    }
  }

  /** Clears all streamed 3D chunk GPU slots cleanly (on project/dimension/mode/hideFluids change & dispose). */
  clearChunkMeshes(): void {
    if (this.chunkSlots.size === 0) return;
    for (const slot of this.chunkSlots.values()) {
      if (slot.opaque) this.disposeMesh(slot.opaque);
      if (slot.transparent) this.disposeMesh(slot.transparent);
    }
    this.chunkSlots.clear();
    this.requestRender();
  }

  /** Returns the current camera chunk & world-space position when whole-world streaming is configured and camera has fitted. */
  getWorldCameraInfo(): { cx: number; cz: number; worldPos: Vec3 } | null {
    const cfg = this.worldStreamingConfig;
    if (!cfg || !this.hasFittedOnce) return null;
    const refPos = this.cameraMode === "fly" ? this.flyPos : this.cam.target;
    const worldPos: Vec3 = {
      x: refPos.x + cfg.worldOrigin.x,
      y: refPos.y + cfg.worldOrigin.y,
      z: refPos.z + cfg.worldOrigin.z,
    };
    return {
      cx: Math.floor(worldPos.x / 16),
      cz: Math.floor(worldPos.z / 16),
      worldPos,
    };
  }

  resetCameraView(): void {
    if (this.cameraMode === "fly") this.setCameraMode("orbit", true);
    this.fitCameraToBase(true);
  }

  setCameraPreset(preset: "isoSE" | "isoNW" | "isoNE" | "isoSW" | "top"): void {
    if (this.cameraMode === "fly") this.setCameraMode("orbit", true);
    const slot = this.baseSlot ?? this.currentSlot;
    if (!slot) return;
    const bs = slot.scene.header.baseSize;
    const cx = bs.x * 0.5;
    const cy = bs.y * 0.45;
    const cz = bs.z * 0.5;
    const diag = Math.hypot(bs.x, bs.y, bs.z) || 16;
    const dist = Math.max(12, diag * 1.18);
    const map: Record<typeof preset, { yaw: number; pitch: number }> = {
      isoSE: { yaw: Math.PI * 0.25, pitch: 0.48 },
      isoSW: { yaw: -Math.PI * 0.25, pitch: 0.48 },
      isoNE: { yaw: Math.PI * 0.75, pitch: 0.48 },
      isoNW: { yaw: -Math.PI * 0.75, pitch: 0.48 },
      top: { yaw: 0, pitch: 1.48 },
    };
    this.animateCameraTo({
      target: { x: cx, y: cy, z: cz },
      yaw: map[preset].yaw,
      pitch: map[preset].pitch,
      distance: dist,
    });
  }

  setCameraDirection(face: BoxFace): void {
    if (this.cameraMode === "fly") this.setCameraMode("orbit", true);
    const map: Record<BoxFace, { yaw: number; pitch: number }> = {
      "+x": { yaw: Math.PI * 0.5, pitch: 0.24 },
      "-x": { yaw: -Math.PI * 0.5, pitch: 0.24 },
      "+z": { yaw: 0, pitch: 0.24 },
      "-z": { yaw: Math.PI, pitch: 0.24 },
      "+y": { yaw: this.cam.yaw, pitch: 1.46 },
      "-y": { yaw: this.cam.yaw, pitch: -1.35 },
    };
    this.animateCameraTo({
      target: { ...this.cam.target },
      yaw: map[face].yaw,
      pitch: map[face].pitch,
      distance: this.cam.distance,
    });
  }

  /** Smoothly orbits camera by pointer delta (used by draggable 3D Axis Gizmo!). */
  orbitByDelta(dx: number, dy: number): void {
    this.camAnim = null;
    if (this.cameraMode === "fly") {
      this.flyYaw -= dx * 0.011;
      this.flyPitch = Math.max(-1.48, Math.min(1.50, this.flyPitch + dy * 0.011));
    } else {
      this.cam.yaw -= dx * 0.011;
      this.cam.pitch = Math.max(-1.48, Math.min(1.50, this.cam.pitch + dy * 0.011));
    }
    this.requestRender();
  }

  /** Zooms camera smoothly by a multiplicative factor (<1 zooms in, >1 zooms out). */
  zoomByFactor(factor: number): void {
    if (this.cameraMode === "fly") this.setCameraMode("orbit", true);
    const nextDist = Math.max(3, Math.min(520, this.cam.distance * factor));
    this.animateCameraTo({
      target: { ...this.cam.target },
      yaw: this.cam.yaw,
      pitch: this.cam.pitch,
      distance: nextDist,
    });
  }

  flyToPoint(pos: Vec3, highlightRadius = 1): void {
    const bounds: Bounds3 = {
      min: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
      max: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
    };
    this.flyToBounds(bounds, Math.max(10, highlightRadius * 12));
  }

  flyToBounds(bounds: Bounds3, overrideDist?: number): void {
    if (this.cameraMode === "fly") {
      this.setCameraMode("orbit", true);
    }
    const cx = (bounds.min.x + bounds.max.x + 1) * 0.5;
    const cy = (bounds.min.y + bounds.max.y + 1) * 0.5;
    const cz = (bounds.min.z + bounds.max.z + 1) * 0.5;
    const dx = bounds.max.x - bounds.min.x + 1;
    const dy = bounds.max.y - bounds.min.y + 1;
    const dz = bounds.max.z - bounds.min.z + 1;
    const dist = overrideDist ?? Math.max(10, Math.hypot(dx, dy, dz) * 1.55);
    this.pulse = { bounds, startMs: performance.now(), durationMs: this.settings.reducedMotion ? 1600 : 2400 };
    this.animateCameraTo({
      target: { x: cx, y: cy, z: cz },
      yaw: this.cam.yaw,
      pitch: Math.max(0.28, Math.min(1.05, this.cam.pitch)),
      distance: dist,
    });
  }

  private fitCameraToBase(animate: boolean): void {
    const slot = this.baseSlot ?? this.currentSlot;
    if (!slot) return;
    const bs = slot.scene.header.baseSize;
    const diag = Math.hypot(bs.x, bs.y, bs.z) || 16;
    const next: CameraState = {
      target: { x: bs.x * 0.5, y: bs.y * 0.42, z: bs.z * 0.5 },
      yaw: Math.PI * 0.25,
      pitch: 0.48,
      distance: Math.max(12, diag * 1.18),
    };
    if (animate) this.animateCameraTo(next);
    else {
      this.cam = next;
      this.camAnim = null;
      this.requestRender();
    }
  }

  private animateCameraTo(to: CameraState): void {
    if (this.settings.reducedMotion) {
      this.cam = { target: { ...to.target }, yaw: to.yaw, pitch: to.pitch, distance: to.distance };
      this.camAnim = null;
      this.requestRender();
      return;
    }
    this.camAnim = {
      from: { target: { ...this.cam.target }, yaw: this.cam.yaw, pitch: this.cam.pitch, distance: this.cam.distance },
      to,
      startMs: performance.now(),
      durationMs: 360,
    };
    this.requestRender();
  }

  private uploadMesh(m: DecodedGpuMesh): GpuMeshHandles {
    const gl = this.gl;
    const vao = gl.createVertexArray()!;
    const buffers: WebGLBuffer[] = [];
    gl.bindVertexArray(vao);

    const bindAttr = (loc: number, data: ArrayBufferView, size: number, type: number, normalized: boolean) => {
      const b = gl.createBuffer()!;
      buffers.push(b);
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, type, normalized, 0, 0);
    };

    bindAttr(0, m.positions, 3, gl.FLOAT, false);
    bindAttr(1, m.uvs, 2, gl.FLOAT, false);
    bindAttr(2, m.colors, 4, gl.UNSIGNED_BYTE, true);
    if (m.lights && m.lights.length > 0) {
      bindAttr(3, m.lights, 2, gl.UNSIGNED_BYTE, true);
    } else {
      gl.disableVertexAttribArray(3);
      gl.vertexAttrib2f(3, 0, 1);
    }
    bindAttr(4, m.normals, 3, gl.BYTE, true);

    const ibo = gl.createBuffer()!;
    buffers.push(ibo);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, m.indices, gl.STATIC_DRAW);

    gl.bindVertexArray(null);
    return { vao, buffers, indexCount: m.indexCount };
  }

  private uploadLines(l: DecodedGpuLines): GpuLineHandles {
    const gl = this.gl;
    const vao = gl.createVertexArray()!;
    const buffers: WebGLBuffer[] = [];
    gl.bindVertexArray(vao);

    const pb = gl.createBuffer()!;
    buffers.push(pb);
    gl.bindBuffer(gl.ARRAY_BUFFER, pb);
    gl.bufferData(gl.ARRAY_BUFFER, l.positions, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);

    const cb = gl.createBuffer()!;
    buffers.push(cb);
    gl.bindBuffer(gl.ARRAY_BUFFER, cb);
    gl.bufferData(gl.ARRAY_BUFFER, l.colors, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.UNSIGNED_BYTE, true, 0, 0);

    gl.bindVertexArray(null);
    return { vao, buffers, vertexCount: l.vertexCount };
  }

  private applyAtlasFiltering(tex: WebGLTexture, highQuality: boolean): void {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    if (highQuality) {
      // IMPORTANT: NEVER enable EXT_texture_filter_anisotropic on pixel-art atlases!
      // On Windows Chrome/Edge ANGLE (D3D11), D3D11_FILTER_ANISOTROPIC forces bilinear filtering even on MAG_FILTER,
      // blurring close-up 16x16 Minecraft pixels! Pure NEAREST_MIPMAP_NEAREST + MAG NEAREST maps to
      // D3D11_FILTER_MIN_MAG_MIP_POINT: 100% razor-sharp pixel edges up close AND mip level 1-2 anti-moire at distance!
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 2);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST_MIPMAP_NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    } else {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 0);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  private uploadSlot(scene: DecodedBinaryScene, atlasBitmap: ImageBitmap): SceneGpuSlot {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 2);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlasBitmap);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.applyAtlasFiltering(tex, this.settings.mipmapAniso !== false);

    return {
      scene,
      atlasTex: tex,
      opaque: this.uploadMesh(scene.opaque),
      transparent: this.uploadMesh(scene.transparent),
      ...(scene.locks ? { locks: this.uploadMesh(scene.locks) } : {}),
      ...(scene.entities ? { entities: this.uploadMesh(scene.entities) } : {}),
      ...(scene.darkQuads ? { darkQuads: this.uploadMesh(scene.darkQuads) } : {}),
      ...(scene.darkLines ? { darkLines: this.uploadLines(scene.darkLines) } : {}),
      ...(scene.diffRemoved ? { diffRemoved: this.uploadMesh(scene.diffRemoved) } : {}),
    };
  }

  private disposeMesh(m?: GpuMeshHandles): void {
    if (!m) return;
    const gl = this.gl;
    gl.deleteVertexArray(m.vao);
    for (const b of m.buffers) gl.deleteBuffer(b);
  }

  private disposeLines(l?: GpuLineHandles): void {
    if (!l) return;
    const gl = this.gl;
    gl.deleteVertexArray(l.vao);
    for (const b of l.buffers) gl.deleteBuffer(b);
  }

  private disposeSlot(slot: SceneGpuSlot): void {
    this.disposeMesh(slot.opaque);
    this.disposeMesh(slot.transparent);
    this.disposeMesh(slot.locks);
    this.disposeMesh(slot.entities);
    this.disposeMesh(slot.darkQuads);
    this.disposeLines(slot.darkLines);
    this.disposeMesh(slot.diffRemoved);
    this.gl.deleteTexture(slot.atlasTex);
  }

  private resize(): void {
    const maxDpr = Math.max(0.75, Math.min(2.0, this.settings.dprScale ?? 2.0));
    const dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
    const w = Math.max(1, Math.floor(this.canvas.clientWidth * dpr));
    const h = Math.max(1, Math.floor(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      // Redraw synchronously right after resizing the WebGL drawing buffer so sidebar/dock
      // animations NEVER flash a 1-frame cleared black canvas!
      if (!this.disposed) {
        this.renderFrame(performance.now());
        this.dirty = false;
      }
    }
  }

  private requestRender(): void {
    this.dirty = true;
    if (this.rafId === null && !this.disposed) {
      this.rafId = requestAnimationFrame(this.tick);
    }
  }

  private readonly tick = (nowMs: number): void => {
    this.rafId = null;
    if (this.disposed) return;

    const dt = this.lastFrameMs > 0 ? Math.min(0.05, (nowMs - this.lastFrameMs) / 1000) : 0.016;
    this.lastFrameMs = nowMs;
    let keepAnimating = false;

    if (this.camAnim) {
      const t = (nowMs - this.camAnim.startMs) / this.camAnim.durationMs;
      if (t >= 1) {
        this.cam = {
          target: { ...this.camAnim.to.target },
          yaw: this.camAnim.to.yaw,
          pitch: this.camAnim.to.pitch,
          distance: this.camAnim.to.distance,
        };
        this.camAnim = null;
      } else {
        const e = easeOutCubic(t);
        this.cam = {
          target: {
            x: lerp(this.camAnim.from.target.x, this.camAnim.to.target.x, e),
            y: lerp(this.camAnim.from.target.y, this.camAnim.to.target.y, e),
            z: lerp(this.camAnim.from.target.z, this.camAnim.to.target.z, e),
          },
          yaw: lerp(this.camAnim.from.yaw, this.camAnim.to.yaw, e),
          pitch: lerp(this.camAnim.from.pitch, this.camAnim.to.pitch, e),
          distance: lerp(this.camAnim.from.distance, this.camAnim.to.distance, e),
        };
        keepAnimating = true;
      }
      this.dirty = true;
    }

    // Free-Fly continuous WASD (strictly horizontal XZ like Minecraft, independent of pitch) / Space / Shift (vertical Y)
    if (this.cameraMode === "fly" && this.heldFlyKeys.size > 0) {
      const fwdX = -Math.sin(this.flyYaw);
      const fwdZ = -Math.cos(this.flyYaw);
      const rightX = Math.cos(this.flyYaw);
      const rightZ = -Math.sin(this.flyYaw);
      let hmx = 0, hmz = 0, my = 0;
      if (this.heldFlyKeys.has("KeyW")) { hmx += fwdX; hmz += fwdZ; }
      if (this.heldFlyKeys.has("KeyS")) { hmx -= fwdX; hmz -= fwdZ; }
      if (this.heldFlyKeys.has("KeyD")) { hmx += rightX; hmz += rightZ; }
      if (this.heldFlyKeys.has("KeyA")) { hmx -= rightX; hmz -= rightZ; }
      if (this.heldFlyKeys.has("Space")) { my += 1; }
      if (this.heldFlyKeys.has("ShiftLeft") || this.heldFlyKeys.has("ShiftRight")) { my -= 1; }
      const hLen = Math.hypot(hmx, hmz);
      if (hLen > 1e-4 || my !== 0) {
        const sprintMult = this.flySprinting && this.heldFlyKeys.has("KeyW") ? 1.85 : 1.0;
        const hStep = this.flySpeed * sprintMult * dt;
        const vStep = this.flySpeed * dt;
        this.flyPos = {
          x: this.flyPos.x + (hLen > 1e-4 ? (hmx / hLen) * hStep : 0),
          y: this.flyPos.y + my * vStep,
          z: this.flyPos.z + (hLen > 1e-4 ? (hmz / hLen) * hStep : 0),
        };
        this.dirty = true;
      }
      keepAnimating = true;
    }

    // Symmetric Minecraft-style FOV zoom-in AND zoom-out (+7.5 deg over 200ms) during double-tap W sprint!
    const sprintTarget =
      this.cameraMode === "fly" && this.flySprinting && this.heldFlyKeys.has("KeyW") && !this.settings.reducedMotion
        ? 1
        : 0;
    const sprintDelta = sprintTarget - this.animSprintMix;
    if (Math.abs(sprintDelta) > 0.002) {
      this.animSprintMix += Math.sign(sprintDelta) * Math.min(Math.abs(sprintDelta), dt * 5.0);
      this.dirty = true;
      keepAnimating = true;
    } else if (this.animSprintMix !== sprintTarget) {
      this.animSprintMix = sprintTarget;
      this.dirty = true;
    }

    // Smooth symmetric X-Ray Focus enter & exit fade (~215ms) so exiting focus never snaps harshly!
    const focusTarget = this.settings.focusBounds ? 1 : 0;
    const focusDelta = focusTarget - this.animFocusMix;
    if (Math.abs(focusDelta) > 0.002 && !this.settings.reducedMotion) {
      this.animFocusMix += Math.sign(focusDelta) * Math.min(Math.abs(focusDelta), dt * 4.6);
      this.dirty = true;
      keepAnimating = true;
    } else if (this.animFocusMix !== focusTarget) {
      this.animFocusMix = focusTarget;
      if (focusTarget === 0) this.activeFocusBounds = null;
      this.dirty = true;
    } else if (focusTarget === 0 && this.activeFocusBounds !== null) {
      this.activeFocusBounds = null;
    }

    // L4 Unified 200ms deterministic shader transitions
    const nightDelta = this.settings.nightMixTarget - this.animNightMix;
    if (Math.abs(nightDelta) > 0.002 && !this.settings.reducedMotion) {
      const step = Math.sign(nightDelta) * Math.min(Math.abs(nightDelta), dt * 5.0);
      this.animNightMix += step;
      keepAnimating = true;
      this.dirty = true;
    } else {
      this.animNightMix = this.settings.nightMixTarget;
    }

    const diffTarget = this.settings.diffEnabled ? 1 : 0;
    const diffDelta = diffTarget - this.animDiffMix;
    if (Math.abs(diffDelta) > 0.002 && !this.settings.reducedMotion) {
      const step = Math.sign(diffDelta) * Math.min(Math.abs(diffDelta), dt * 5.0);
      this.animDiffMix += step;
      keepAnimating = true;
      this.dirty = true;
    } else {
      this.animDiffMix = diffTarget;
    }

    if (this.pulse) {
      if (nowMs - this.pulse.startMs >= this.pulse.durationMs) {
        this.pulse = null;
        this.dirty = true;
      } else {
        keepAnimating = true;
        // Under reducedMotion, keep a static highlight (only redraw on start & clear — zero flicker!)
        if (!this.settings.reducedMotion) this.dirty = true;
      }
    }

    if (this.dirty) {
      this.dirty = false;
      this.renderFrame(nowMs);
    }

    if (keepAnimating && !this.disposed) {
      this.rafId = requestAnimationFrame(this.tick);
    } else {
      // Reset lastFrameMs when rAF goes idle so the next animation waking from rest never gets a huge 50ms first-frame dt jump!
      this.lastFrameMs = 0;
    }
  };

  private computeEye(): Vec3 {
    if (this.cameraMode === "fly") return this.flyPos;
    const cp = Math.cos(this.cam.pitch);
    return {
      x: this.cam.target.x + Math.sin(this.cam.yaw) * cp * this.cam.distance,
      y: this.cam.target.y + Math.sin(this.cam.pitch) * this.cam.distance,
      z: this.cam.target.z + Math.cos(this.cam.yaw) * cp * this.cam.distance,
    };
  }

  private computeActiveYawPitch(): { yaw: number; pitch: number } {
    return this.cameraMode === "fly"
      ? { yaw: this.flyYaw, pitch: this.flyPitch }
      : { yaw: this.cam.yaw, pitch: this.cam.pitch };
  }

  private computeLookTarget(eye: Vec3): Vec3 {
    if (this.cameraMode !== "fly") return this.cam.target;
    const cp = Math.cos(this.flyPitch);
    return {
      x: eye.x - Math.sin(this.flyYaw) * cp,
      y: eye.y - Math.sin(this.flyPitch),
      z: eye.z - Math.cos(this.flyYaw) * cp,
    };
  }

  private renderSkyGradient(eye: Vec3, target: Vec3, aspect: number, fovRad: number): void {
    const gl = this.gl;
    let fx = target.x - eye.x, fy = target.y - eye.y, fz = target.z - eye.z;
    const fl = Math.hypot(fx, fy, fz) || 1;
    fx /= fl; fy /= fl; fz /= fl;
    let upX = 0, upY = 1, upZ = 0;
    if (Math.abs(fy) > 0.998) { upX = 0; upY = 0; upZ = fy > 0 ? -1 : 1; }
    let rx = fy * upZ - fz * upY;
    let ry = fz * upX - fx * upZ;
    let rz = fx * upY - fy * upX;
    const rl = Math.hypot(rx, ry, rz) || 1;
    rx /= rl; ry /= rl; rz /= rl;
    const ux = ry * fz - rz * fy;
    const uy = rz * fx - rx * fz;
    const uz = rx * fy - ry * fx;

    const isLight = this.settings.colorMode === "light";
    const dayZenith: readonly [number, number, number] = isLight ? [0.57, 0.76, 0.94] : [0.075, 0.095, 0.135];
    const dayHorizon: readonly [number, number, number] = isLight ? [0.87, 0.92, 0.96] : [0.135, 0.165, 0.220];
    const dayNadir: readonly [number, number, number] = isLight ? [0.76, 0.82, 0.88] : [0.085, 0.098, 0.125];
    const nightZenith: readonly [number, number, number] = [0.020, 0.032, 0.080];
    const nightHorizon: readonly [number, number, number] = [0.075, 0.118, 0.225];
    const nightNadir: readonly [number, number, number] = [0.028, 0.038, 0.072];

    const zCol = lerpRgb(dayZenith, nightZenith, this.animNightMix);
    const hCol = lerpRgb(dayHorizon, nightHorizon, this.animNightMix);
    const nCol = lerpRgb(dayNadir, nightNadir, this.animNightMix);

    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    gl.useProgram(this.skyProg);
    gl.uniform3f(this.uSkyZenith, zCol[0], zCol[1], zCol[2]);
    gl.uniform3f(this.uSkyHorizon, hCol[0], hCol[1], hCol[2]);
    gl.uniform3f(this.uSkyNadir, nCol[0], nCol[1], nCol[2]);
    gl.uniform3f(this.uSkyFwd, fx, fy, fz);
    gl.uniform3f(this.uSkyRight, rx, ry, rz);
    gl.uniform3f(this.uSkyUp, ux, uy, uz);
    gl.uniform1f(this.uSkyTanHalfFov, Math.tan(fovRad * 0.5));
    gl.uniform1f(this.uSkyAspect, aspect);
    gl.bindVertexArray(this.skyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
  }

  private getChunkYCutState(): {
    readonly isYMinCut: boolean;
    readonly isYMaxCut: boolean;
    readonly isYCutActive: boolean;
    readonly clipMinY: number;
    readonly clipMaxY: number;
  } {
    const refSlot = this.currentSlot ?? this.baseSlot;
    let isYMinCut = false;
    let isYMaxCut = false;
    if (refSlot) {
      const h = refSlot.scene.header;
      const offY = -h.baseOffset.y;
      const sceneMinY = Math.min(0, offY);
      const sceneMaxY = Math.max(h.baseSize.y - 1, h.size.y - 1 + offY);
      isYMinCut = this.settings.clipMin.y > sceneMinY;
      isYMaxCut = this.settings.clipMax.y < sceneMaxY;
    }
    return {
      isYMinCut,
      isYMaxCut,
      isYCutActive: isYMinCut || isYMaxCut,
      clipMinY: isYMinCut ? this.settings.clipMin.y : -1e6,
      clipMaxY: isYMaxCut ? this.settings.clipMax.y + 1 : 1e6,
    };
  }

  private isStreamingCenterOwned(canCurtain: boolean): boolean {
    const cfg = this.worldStreamingConfig;
    if (!cfg || !this.sharedChunkAtlasTex || this.chunkSlots.size === 0) return false;
    if (canCurtain || !cfg.preferStreamingForCenter) return false;
    const centerCx = Math.floor((cfg.activeWindowMinCx + cfg.activeWindowMaxCx) / 2);
    const centerCz = Math.floor((cfg.activeWindowMinCz + cfg.activeWindowMaxCz) / 2);
    return this.chunkSlots.has(`${centerCx},${centerCz}`);
  }

  private renderSlot(
    slot: SceneGpuSlot,
    mvp: Float32Array,
    allowDiff: boolean,
    passes?: { readonly skipOpaque?: boolean; readonly skipTransparent?: boolean; readonly skipOverlays?: boolean },
  ): void {
    const gl = this.gl;
    const h = slot.scene.header;
    const offX = -h.baseOffset.x;
    const offY = -h.baseOffset.y;
    const offZ = -h.baseOffset.z;
    const cMin = this.settings.clipMin;
    const cMax = this.settings.clipMax;
    const clipMaxX = cMax.x + 1;
    const clipMaxY = cMax.y + 1;
    const clipMaxZ = cMax.z + 1;

    // Auto-detect active GPU clipping: when unclipped, enable Spectator-mode backface culling (`CULL_FACE`) so underground caves look clean;
    // when clipped via Cutaway sliders, disable `CULL_FACE` so sliced wall interiors remain solid-darkened instead of hollow slits!
    const sceneMinX = Math.min(0, offX);
    const sceneMinY = Math.min(0, offY);
    const sceneMinZ = Math.min(0, offZ);
    const sceneMaxX = Math.max(h.baseSize.x - 1, h.size.x - 1 + offX);
    const sceneMaxY = Math.max(h.baseSize.y - 1, h.size.y - 1 + offY);
    const sceneMaxZ = Math.max(h.baseSize.z - 1, h.size.z - 1 + offZ);
    const isClipped =
      cMin.x > sceneMinX || cMin.y > sceneMinY || cMin.z > sceneMinZ ||
      cMax.x < sceneMaxX || cMax.y < sceneMaxY || cMax.z < sceneMaxZ;

    gl.useProgram(this.voxelProg);
    gl.uniformMatrix4fv(this.uMvp, false, mvp);
    gl.uniform1i(this.uAtlas, 0);
    gl.uniform1f(this.uNightMix, this.animNightMix);
    gl.uniform1f(this.uNightTemp, this.settings.nightTemp ?? 0);
    gl.uniform1f(this.uDayLightMix, this.settings.smoothDayLight === false ? 0 : 0.16);
    gl.uniform3f(this.uClipMin, cMin.x, cMin.y, cMin.z);
    gl.uniform3f(this.uClipMax, clipMaxX, clipMaxY, clipMaxZ);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, slot.atlasTex);

    const drawMeshTwoPass = (mesh: GpuMeshHandles, unchangedCount: number) => {
      if (mesh.indexCount === 0) return;
      gl.bindVertexArray(mesh.vao);
      const useDiff = allowDiff && this.animDiffMix > 0.005 && h.target === "current";
      if (!useDiff) {
        gl.uniform2f(this.uDiffDim, 0, 0);
        gl.drawElements(gl.TRIANGLES, mesh.indexCount, gl.UNSIGNED_INT, 0);
      } else {
        if (unchangedCount > 0) {
          gl.uniform2f(this.uDiffDim, 0.84 * this.animDiffMix, 0.50 * this.animDiffMix);
          gl.drawElements(gl.TRIANGLES, unchangedCount, gl.UNSIGNED_INT, 0);
        }
        const changedCount = mesh.indexCount - unchangedCount;
        if (changedCount > 0) {
          gl.uniform2f(this.uDiffDim, 0, 0);
          gl.drawElements(gl.TRIANGLES, changedCount, gl.UNSIGNED_INT, unchangedCount * 4);
        }
      }
    };

    const focus = this.settings.focusBounds ?? this.activeFocusBounds;
    const focusEased = easeOutCubic(this.animFocusMix);
    const drawOpaque = !passes?.skipOpaque;
    const drawTransparent = !passes?.skipTransparent;
    const drawOverlays = !passes?.skipOverlays;

    if (drawOpaque || drawTransparent) {
      if (focus && focusEased > 0.005) {
        const spanX = focus.max.x - focus.min.x + 1;
        const spanY = focus.max.y - focus.min.y + 1;
        const spanZ = focus.max.z - focus.min.z + 1;
        const pad = spanX <= 2 && spanY <= 2 && spanZ <= 2 ? 1.5 : 0.5;
        gl.uniform3f(this.uFocusMin, focus.min.x - pad, focus.min.y - pad, focus.min.z - pad);
        gl.uniform3f(this.uFocusMax, focus.max.x + 1 + pad, focus.max.y + 1 + pad, focus.max.z + 1 + pad);
        gl.uniform3f(this.uOffset, offX, offY, offZ);

        if (drawOpaque) {
          // Sub-pass 1A: Crisp solid target core (full depth write!)
          gl.uniform1i(this.uFocusMode, 1);
          gl.uniform1f(this.uAlphaCutoff, 0.5);
          if (isClipped) gl.disable(gl.CULL_FACE);
          else { gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK); gl.frontFace(gl.CCW); }
          gl.disable(gl.BLEND);
          gl.depthMask(true);
          drawMeshTwoPass(slot.opaque, h.opaqueUnchangedIdxCount);

          // Sub-pass 1B: Translucent ghosted surrounding structure (smoothly fades 1.0 <-> 0.15 on enter & exit!)
          gl.uniform1i(this.uFocusMode, 2);
          gl.uniform1f(this.uFocusGhostAlpha, lerp(0.95, 0.15, focusEased));
          gl.enable(gl.CULL_FACE);
          gl.cullFace(gl.BACK);
          gl.frontFace(gl.CCW);
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
          gl.depthMask(false);
          drawMeshTwoPass(slot.opaque, h.opaqueUnchangedIdxCount);
        }

        if (drawTransparent) {
          // Pass 2: Transparent geometry inside focus core, then faint ghost outside
          gl.disable(gl.CULL_FACE);
          gl.uniform1f(this.uAlphaCutoff, 0.01);
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
          gl.depthMask(false);
          gl.enable(gl.POLYGON_OFFSET_FILL);
          gl.polygonOffset(1.0, 1.0);
          gl.uniform1i(this.uFocusMode, 1);
          drawMeshTwoPass(slot.transparent, h.transparentUnchangedIdxCount);
          gl.uniform1i(this.uFocusMode, 2);
          gl.uniform1f(this.uFocusGhostAlpha, lerp(0.92, 0.12, focusEased));
          drawMeshTwoPass(slot.transparent, h.transparentUnchangedIdxCount);
          gl.disable(gl.POLYGON_OFFSET_FILL);
        }
        gl.uniform1i(this.uFocusMode, 0);
      } else {
        gl.uniform1i(this.uFocusMode, 0);
        gl.uniform3f(this.uOffset, offX, offY, offZ);
        if (drawOpaque) {
          // Pass 1: Opaque geometry (Spectator backface culling when unclipped!)
          gl.uniform1f(this.uAlphaCutoff, 0.5);
          if (isClipped) gl.disable(gl.CULL_FACE);
          else { gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK); gl.frontFace(gl.CCW); }
          gl.disable(gl.BLEND);
          gl.depthMask(true);
          drawMeshTwoPass(slot.opaque, h.opaqueUnchangedIdxCount);
        }

        if (drawTransparent) {
          // Pass 2: Transparent geometry (water first, then glass/custom translucent pack blocks)
          gl.disable(gl.CULL_FACE);
          gl.uniform1f(this.uAlphaCutoff, 0.01);
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
          gl.depthMask(false);
          gl.enable(gl.POLYGON_OFFSET_FILL);
          gl.polygonOffset(1.0, 1.0);
          drawMeshTwoPass(slot.transparent, h.transparentUnchangedIdxCount);
          gl.disable(gl.POLYGON_OFFSET_FILL);
        }
      }
    }

    if (drawOverlays) {
      // Pass 3: Detached overlays (0ms toggles; CULL_FACE on solid lock/entity shells prevents double-blended backfaces)
      gl.uniform1f(this.uAlphaCutoff, 0.01);
      gl.uniform2f(this.uDiffDim, 0, 0);
      gl.uniform1i(this.uFocusMode, 0);
      gl.uniform1f(this.uNightMix, 0.0);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);
      gl.frontFace(gl.CCW);
      if (this.settings.showLocks && slot.locks && slot.locks.indexCount > 0) {
        gl.uniform3f(this.uOffset, 0, 0, 0);
        gl.bindVertexArray(slot.locks.vao);
        gl.drawElements(gl.TRIANGLES, slot.locks.indexCount, gl.UNSIGNED_INT, 0);
      }
      if (this.settings.showEntities && slot.entities && slot.entities.indexCount > 0) {
        gl.uniform3f(this.uOffset, offX, offY, offZ);
        gl.bindVertexArray(slot.entities.vao);
        gl.drawElements(gl.TRIANGLES, slot.entities.indexCount, gl.UNSIGNED_INT, 0);
      }
      if (allowDiff && this.animDiffMix > 0.05 && slot.diffRemoved && slot.diffRemoved.indexCount > 0) {
        gl.uniform3f(this.uOffset, 0, 0, 0);
        gl.bindVertexArray(slot.diffRemoved.vao);
        gl.drawElements(gl.TRIANGLES, slot.diffRemoved.indexCount, gl.UNSIGNED_INT, 0);
      }
      gl.disable(gl.CULL_FACE);
      if (this.settings.showDarkSpots && slot.darkQuads && slot.darkQuads.indexCount > 0) {
        gl.uniform3f(this.uOffset, offX, offY, offZ);
        gl.bindVertexArray(slot.darkQuads.vao);
        gl.drawElements(gl.TRIANGLES, slot.darkQuads.indexCount, gl.UNSIGNED_INT, 0);
      }

      if (this.settings.showDarkSpots && slot.darkLines && slot.darkLines.vertexCount > 0) {
        gl.useProgram(this.lineProg);
        gl.uniformMatrix4fv(this.uLineMvp, false, mvp);
        gl.uniform3f(this.uLineOffset, offX, offY, offZ);
        gl.uniform3f(this.uLineClipMin, cMin.x - 0.1, cMin.y - 0.1, cMin.z - 0.1);
        gl.uniform3f(this.uLineClipMax, clipMaxX + 0.1, clipMaxY + 0.1, clipMaxZ + 0.1);
        gl.bindVertexArray(slot.darkLines.vao);
        gl.drawArrays(gl.LINES, 0, slot.darkLines.vertexCount);
      }
    }

    gl.depthMask(true);
    gl.bindVertexArray(null);
  }

  private renderStreamedChunksPass(
    mvp: Float32Array,
    frustumPlanes: Float32Array,
    pass: "opaque" | "transparent",
    includeCenter: boolean,
    dimUnchangedDiff: boolean,
  ): void {
    const cfg = this.worldStreamingConfig;
    const atlasTex = this.sharedChunkAtlasTex;
    if (!cfg || !atlasTex || this.chunkSlots.size === 0) return;

    const gl = this.gl;
    const o = cfg.worldOrigin;
    const yCut = this.getChunkYCutState();

    // Collect frustum-visible chunks for this pass
    const visible: { slot: ChunkGpuSlot; offX: number; offY: number; offZ: number; mesh: GpuMeshHandles }[] = [];
    for (const slot of this.chunkSlots.values()) {
      if (slot.empty || slot.sizeY <= 0) continue;
      if (
        !includeCenter &&
        slot.cx >= cfg.activeWindowMinCx &&
        slot.cx <= cfg.activeWindowMaxCx &&
        slot.cz >= cfg.activeWindowMinCz &&
        slot.cz <= cfg.activeWindowMaxCz
      ) {
        continue;
      }
      const mesh = pass === "opaque" ? slot.opaque : slot.transparent;
      if (!mesh || mesh.indexCount === 0) continue;

      const x0 = slot.cx * 16 - o.x;
      const y0 = slot.minY - o.y;
      const z0 = slot.cz * 16 - o.z;
      if (!isAabbInFrustum(frustumPlanes, x0, y0, z0, x0 + 16, y0 + slot.sizeY, z0 + 16)) {
        continue;
      }
      visible.push({ slot, offX: x0, offY: y0, offZ: z0, mesh });
    }
    if (visible.length === 0) return;

    gl.useProgram(this.voxelProg);
    gl.uniformMatrix4fv(this.uMvp, false, mvp);
    gl.uniform1i(this.uAtlas, 0);
    gl.uniform1f(this.uNightMix, this.animNightMix);
    gl.uniform1f(this.uNightTemp, this.settings.nightTemp ?? 0);
    gl.uniform1f(this.uDayLightMix, this.settings.smoothDayLight === false ? 0 : 0.16);
    // CRITICAL Clip Uniform Rule: NEVER clip streamed chunks to activeWindow X/Z/Y bounds!
    // Only apply Y cutaway when user actively dragged Y slider inside scene bounds.
    gl.uniform3f(this.uClipMin, -1e6, yCut.clipMinY, -1e6);
    gl.uniform3f(this.uClipMax, 1e6, yCut.clipMaxY, 1e6);
    if (dimUnchangedDiff && this.animDiffMix > 0.005) {
      gl.uniform2f(this.uDiffDim, 0.84 * this.animDiffMix, 0.50 * this.animDiffMix);
    } else {
      gl.uniform2f(this.uDiffDim, 0, 0);
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, atlasTex);

    const drawList = (
      list: readonly { slot: ChunkGpuSlot; offX: number; offY: number; offZ: number; mesh: GpuMeshHandles }[],
    ) => {
      for (let i = 0; i < list.length; i++) {
        const item = list[i]!;
        gl.uniform3f(this.uOffset, item.offX, item.offY, item.offZ);
        gl.bindVertexArray(item.mesh.vao);
        gl.drawElements(gl.TRIANGLES, item.mesh.indexCount, gl.UNSIGNED_INT, 0);
      }
    };

    const focus = this.settings.focusBounds ?? this.activeFocusBounds;
    const focusEased = easeOutCubic(this.animFocusMix);
    if (focus && focusEased > 0.005) {
      const spanX = focus.max.x - focus.min.x + 1;
      const spanY = focus.max.y - focus.min.y + 1;
      const spanZ = focus.max.z - focus.min.z + 1;
      const pad = spanX <= 2 && spanY <= 2 && spanZ <= 2 ? 1.5 : 0.5;
      const fMinX = focus.min.x - pad;
      const fMinY = focus.min.y - pad;
      const fMinZ = focus.min.z - pad;
      const fMaxX = focus.max.x + 1 + pad;
      const fMaxY = focus.max.y + 1 + pad;
      const fMaxZ = focus.max.z + 1 + pad;
      gl.uniform3f(this.uFocusMin, fMinX, fMinY, fMinZ);
      gl.uniform3f(this.uFocusMax, fMaxX, fMaxY, fMaxZ);

      const coreChunks = visible.filter(
        (v) =>
          v.offX + 16 >= fMinX && v.offX <= fMaxX &&
          v.offY + v.slot.sizeY >= fMinY && v.offY <= fMaxY &&
          v.offZ + 16 >= fMinZ && v.offZ <= fMaxZ,
      );

      if (pass === "opaque") {
        if (coreChunks.length > 0) {
          gl.uniform1i(this.uFocusMode, 1);
          gl.uniform1f(this.uAlphaCutoff, 0.5);
          if (yCut.isYCutActive) gl.disable(gl.CULL_FACE);
          else { gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK); gl.frontFace(gl.CCW); }
          gl.disable(gl.BLEND);
          gl.depthMask(true);
          drawList(coreChunks);
        }
        gl.uniform1i(this.uFocusMode, 2);
        gl.uniform1f(this.uAlphaCutoff, 0.5);
        gl.uniform1f(this.uFocusGhostAlpha, lerp(0.95, 0.15, focusEased));
        gl.enable(gl.CULL_FACE);
        gl.cullFace(gl.BACK);
        gl.frontFace(gl.CCW);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.depthMask(false);
        drawList(visible);
      } else {
        gl.disable(gl.CULL_FACE);
        gl.uniform1f(this.uAlphaCutoff, 0.01);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.depthMask(false);
        gl.enable(gl.POLYGON_OFFSET_FILL);
        gl.polygonOffset(1.0, 1.0);
        if (coreChunks.length > 0) {
          gl.uniform1i(this.uFocusMode, 1);
          drawList(coreChunks);
        }
        gl.uniform1i(this.uFocusMode, 2);
        gl.uniform1f(this.uFocusGhostAlpha, lerp(0.92, 0.12, focusEased));
        drawList(visible);
        gl.disable(gl.POLYGON_OFFSET_FILL);
      }
      gl.uniform1i(this.uFocusMode, 0);
    } else {
      gl.uniform1i(this.uFocusMode, 0);
      if (pass === "opaque") {
        gl.uniform1f(this.uAlphaCutoff, 0.5);
        if (yCut.isYCutActive) gl.disable(gl.CULL_FACE);
        else { gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK); gl.frontFace(gl.CCW); }
        gl.disable(gl.BLEND);
        gl.depthMask(true);
        drawList(visible);
      } else {
        gl.disable(gl.CULL_FACE);
        gl.uniform1f(this.uAlphaCutoff, 0.01);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.depthMask(false);
        gl.enable(gl.POLYGON_OFFSET_FILL);
        gl.polygonOffset(1.0, 1.0);
        drawList(visible);
        gl.disable(gl.POLYGON_OFFSET_FILL);
      }
    }

    gl.depthMask(true);
    gl.bindVertexArray(null);
  }

  private drawDynamicPrimitives(mode: number, pos: number[], col: number[]): void {
    if (pos.length === 0) return;
    const gl = this.gl;
    gl.bindVertexArray(this.dynLineVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dynLinePosBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(pos), gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dynLineColBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(col), gl.DYNAMIC_DRAW);
    gl.drawArrays(mode, 0, pos.length / 3);
  }

  private renderDynamicOverlays(mvp: Float32Array, nowMs: number): void {
    const linePos: number[] = [];
    const lineCol: number[] = [];
    const beamPos: number[] = [];
    const beamCol: number[] = [];
    const xrayBeamPos: number[] = [];
    const xrayBeamCol: number[] = [];
    const facePos: number[] = [];
    const faceCol: number[] = [];

    // Distance-adaptive beam half-thickness (~3px visual width on screen across zoom levels)
    const beamR = Math.max(0.028, Math.min(0.13, this.cam.distance * 0.0028));

    // Subtle ground footprint border for spatial orientation (standalone blueprints only; skipped when streaming whole-world chunks)
    const refSlot = this.baseSlot ?? this.currentSlot;
    if (refSlot && !(this.worldStreamingConfig && this.chunkSlots.size > 0)) {
      const bs = refSlot.scene.header.baseSize;
      const isLightDay = this.settings.colorMode === "light" && this.animNightMix < 0.5;
      const gCol: readonly [number, number, number, number] = isLightDay
        ? [0.16, 0.28, 0.38, 0.28]
        : [0.60, 0.78, 0.92, 0.22];
      linePos.push(
        0, 0.01, 0, bs.x, 0.01, 0,
        bs.x, 0.01, 0, bs.x, 0.01, bs.z,
        bs.x, 0.01, bs.z, 0, 0.01, bs.z,
        0, 0.01, bs.z, 0, 0.01, 0,
      );
      for (let k = 0; k < 8; k++) lineCol.push(gCol[0], gCol[1], gCol[2], gCol[3]);
    }

    // Registered ZoneIntentRule boxes (thick 3D beams + subtle translucent tint; toggleable via HUD!)
    if (this.settings.showZoneRules !== false) {
      for (const r of this.settings.zoneRules) {
        if (!r.bounds) continue;
        const emph =
          r.id === this.settings.hoveredRuleId ||
          r.id === this.settings.selectedRuleId ||
          r.id === this.hoveredRuleIdInternal;
        const pad = emph ? 0.055 : 0.025;
        const col = ruleWireColor(r.intensity, emph);
        pushThickBoxFrame(
          beamPos,
          beamCol,
          facePos,
          faceCol,
          r.bounds.min.x - pad,
          r.bounds.min.y - pad,
          r.bounds.min.z - pad,
          r.bounds.max.x + 1 + pad,
          r.bounds.max.y + 1 + pad,
          r.bounds.max.z + 1 + pad,
          emph ? beamR * 1.15 : beamR * 0.72,
          col,
          null,
          emph ? 0.14 : 0.05,
        );
      }
    }

    // BottomDock right-click / hover highlighted renovation group bounds
    if (this.settings.highlightedGroupBounds) {
      const gb = this.settings.highlightedGroupBounds;
      const gEdge: readonly [number, number, number, number] = [0.10, 0.78, 0.62, 0.96];
      const gXray: readonly [number, number, number, number] = [0.10, 0.78, 0.62, 0.34];
      pushThickBoxFrame(
        beamPos, beamCol, facePos, faceCol,
        gb.min.x - 0.04, gb.min.y - 0.04, gb.min.z - 0.04,
        gb.max.x + 1.04, gb.max.y + 1.04, gb.max.z + 1.04,
        beamR * 1.1, gEdge, null, 0.11,
      );
      pushThickBoxFrame(
        xrayBeamPos, xrayBeamCol, null, null,
        gb.min.x - 0.04, gb.min.y - 0.04, gb.min.z - 0.04,
        gb.max.x + 1.04, gb.max.y + 1.04, gb.max.z + 1.04,
        beamR * 0.85, gXray, null, 0,
      );
    }

    // X-Ray Focus persistent target highlight box (smooth alpha fade in & out!)
    const focusBoxToDraw = this.settings.focusBounds ?? this.activeFocusBounds;
    const focusAlpha = easeOutCubic(this.animFocusMix);
    if (focusBoxToDraw && focusAlpha > 0.01) {
      const fb = focusBoxToDraw;
      const fEdge: readonly [number, number, number, number] = [0.98, 0.56, 0.14, 0.98 * focusAlpha];
      pushThickBoxFrame(
        beamPos, beamCol, facePos, faceCol,
        fb.min.x - 0.035, fb.min.y - 0.035, fb.min.z - 0.035,
        fb.max.x + 1.035, fb.max.y + 1.035, fb.max.z + 1.035,
        beamR * 1.05, fEdge, null, 0.08 * focusAlpha,
      );
    }

    // Saved player review ZoneAnnotation boxes (distinct warm golden amber wireframe + subtle tint!)
    if (this.settings.showAnnotations !== false && this.settings.annotations && this.settings.annotations.length > 0) {
      for (const ann of this.settings.annotations) {
        if (!ann.bounds) continue;
        const emph =
          ann.id === this.settings.hoveredAnnotationId ||
          ann.id === this.settings.selectedAnnotationId ||
          ann.id === this.hoveredAnnotationIdInternal;
        const pad = emph ? 0.065 : 0.032;
        const amberEdge: readonly [number, number, number, number] = emph
          ? [1.0, 0.84, 0.22, 1.0]
          : [0.98, 0.76, 0.14, 0.92];
        const minX = ann.bounds.min.x - pad;
        const minY = ann.bounds.min.y - pad;
        const minZ = ann.bounds.min.z - pad;
        const maxX = ann.bounds.max.x + 1 + pad;
        const maxY = ann.bounds.max.y + 1 + pad;
        const maxZ = ann.bounds.max.z + 1 + pad;
        pushThickBoxFrame(
          beamPos,
          beamCol,
          facePos,
          faceCol,
          minX, minY, minZ,
          maxX, maxY, maxZ,
          emph ? beamR * 1.16 : beamR * 0.76,
          amberEdge,
          null,
          emph ? 0.16 : 0.075,
        );
        // Subtle golden corner pins on top 4 corners so review sticky-notes read distinctly from hard rule cages
        const pinR = (emph ? beamR * 2.2 : beamR * 1.65);
        const pinCol: readonly [number, number, number, number] = [1.0, 0.88, 0.34, emph ? 1.0 : 0.95];
        for (const cx of [minX, maxX]) {
          for (const cz of [minZ, maxZ]) {
            pushTriBox(beamPos, beamCol, cx - pinR, maxY - pinR, cz - pinR, cx + pinR, maxY + pinR, cz + pinR, pinCol);
          }
        }
        if (emph) {
          pushThickBoxFrame(
            xrayBeamPos,
            xrayBeamCol,
            null,
            null,
            minX, minY, minZ,
            maxX, maxY, maxZ,
            beamR * 0.85,
            [0.98, 0.76, 0.16, 0.34],
            null,
            0,
          );
        }
      }
    }

    // Active 3D box selection draft or live 2-corner preview (with vivid highlighted active face & through-wall x-ray!)
    const activeBoxFace = this.settings.lockedBoxFace ?? this.hoveredBoxFace;
    const isAnnotateDraft =
      this.settings.draftPurpose === "annotation" ||
      (this.settings.draftPurpose === undefined && this.settings.toolMode === "annotate");
    if (this.settings.boxDraft) {
      const b = this.settings.boxDraft;
      const pad = 0.03;
      const mainEdge: readonly [number, number, number, number] = isAnnotateDraft
        ? [0.98, 0.74, 0.14, 0.98]
        : [0.06, 0.56, 0.96, 0.98];
      const xrayEdge: readonly [number, number, number, number] = isAnnotateDraft
        ? [0.98, 0.76, 0.18, 0.30]
        : [0.08, 0.62, 0.98, 0.28];
      pushThickBoxFrame(
        beamPos,
        beamCol,
        facePos,
        faceCol,
        b.min.x - pad, b.min.y - pad, b.min.z - pad,
        b.max.x + 1 + pad, b.max.y + 1 + pad, b.max.z + 1 + pad,
        beamR * 1.12,
        mainEdge,
        activeBoxFace,
        0.10,
      );
      pushThickBoxFrame(
        xrayBeamPos,
        xrayBeamCol,
        null,
        null,
        b.min.x - pad, b.min.y - pad, b.min.z - pad,
        b.max.x + 1 + pad, b.max.y + 1 + pad, b.max.z + 1 + pad,
        beamR * 0.85,
        xrayEdge,
        null,
        0,
      );
    } else if (this.settings.boxCornerA) {
      const a = this.settings.boxCornerA;
      const b = this.hoverHit?.baseCoord ?? a;
      const pad = 0.03;
      const col: readonly [number, number, number, number] = isAnnotateDraft
        ? [0.98, 0.78, 0.16, 0.96]
        : [0.08, 0.76, 0.88, 0.96];
      pushThickBoxFrame(
        beamPos,
        beamCol,
        facePos,
        faceCol,
        Math.min(a.x, b.x) - pad, Math.min(a.y, b.y) - pad, Math.min(a.z, b.z) - pad,
        Math.max(a.x, b.x) + 1 + pad, Math.max(a.y, b.y) + 1 + pad, Math.max(a.z, b.z) + 1 + pad,
        beamR * 1.05,
        col,
        null,
        0.11,
      );
    }

    // Picked voxel outline (bold cyan frame!)
    if (this.settings.pickedBlock) {
      const p = this.settings.pickedBlock;
      pushThickBoxFrame(
        beamPos,
        beamCol,
        facePos,
        faceCol,
        p.x - 0.025, p.y - 0.025, p.z - 0.025,
        p.x + 1.025, p.y + 1.025, p.z + 1.025,
        beamR * 0.85,
        [0.08, 0.78, 0.98, 1.0],
        null,
        0.12,
      );
    }

    // Hover outline in box / annotate (picking corners or smart-flood seed) / eyedropper mode
    if (this.hoverHit && this.settings.toolMode !== "browse" && !this.settings.boxDraft) {
      const h = this.hoverHit.baseCoord;
      const hCol: readonly [number, number, number, number] =
        this.settings.toolMode === "eyedropper"
          ? [0.98, 0.36, 0.22, 0.96]
          : this.settings.toolMode === "annotate"
            ? [0.98, 0.78, 0.16, 0.96]
            : [0.10, 0.82, 0.86, 0.95];
      pushThickBoxFrame(
        beamPos,
        beamCol,
        facePos,
        faceCol,
        h.x - 0.02, h.y - 0.02, h.z - 0.02,
        h.x + 1.02, h.y + 1.02, h.z + 1.02,
        beamR * 0.8,
        hCol,
        null,
        0.10,
      );
    }

    // Highlight when flying to audit issue / dark spot (static non-flashing frame under reducedMotion!)
    if (this.pulse) {
      const t = (nowMs - this.pulse.startMs) / this.pulse.durationMs;
      const wave = this.settings.reducedMotion ? 0.35 : 0.5 + 0.5 * Math.sin(t * Math.PI * 6);
      const pad = this.settings.reducedMotion ? 0.06 : 0.05 + wave * 0.14;
      const fade = this.settings.reducedMotion ? 0.92 : Math.max(0, 1 - t * 0.65);
      const b = this.pulse.bounds;
      const pCol: readonly [number, number, number, number] = [1.0, 0.34, 0.18, fade];
      const pXray: readonly [number, number, number, number] = [1.0, 0.42, 0.24, fade * 0.55];
      pushThickBoxFrame(
        beamPos,
        beamCol,
        facePos,
        faceCol,
        b.min.x - pad, b.min.y - pad, b.min.z - pad,
        b.max.x + 1 + pad, b.max.y + 1 + pad, b.max.z + 1 + pad,
        beamR * 1.15,
        pCol,
        null,
        0.16 * fade,
      );
      pushThickBoxFrame(
        xrayBeamPos,
        xrayBeamCol,
        null,
        null,
        b.min.x - pad, b.min.y - pad, b.min.z - pad,
        b.max.x + 1 + pad, b.max.y + 1 + pad, b.max.z + 1 + pad,
        beamR * 0.95,
        pXray,
        null,
        0,
      );
    }

    const gl = this.gl;
    gl.useProgram(this.lineProg);
    gl.uniformMatrix4fv(this.uLineMvp, false, mvp);
    gl.uniform3f(this.uLineOffset, 0, 0, 0);
    gl.uniform3f(this.uLineClipMin, -1e6, -1e6, -1e6);
    gl.uniform3f(this.uLineClipMax, 1e6, 1e6, 1e6);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);

    // 1. Subtle ground lines
    gl.depthFunc(gl.LEQUAL);
    this.drawDynamicPrimitives(gl.LINES, linePos, lineCol);

    // 2. Through-wall faint beams for occluded selection edges & fly-to pulses
    if (xrayBeamPos.length > 0) {
      gl.depthFunc(gl.GREATER);
      this.drawDynamicPrimitives(gl.TRIANGLES, xrayBeamPos, xrayBeamCol);
    }

    // 3. Visible translucent faces + bold 3D prism beams
    gl.depthFunc(gl.LEQUAL);
    this.drawDynamicPrimitives(gl.TRIANGLES, facePos, faceCol);
    this.drawDynamicPrimitives(gl.TRIANGLES, beamPos, beamCol);

    gl.depthMask(true);
    gl.bindVertexArray(null);
  }

  private renderFrame(nowMs: number): void {
    const gl = this.gl;
    const w = this.canvas.width;
    const h = this.canvas.height;
    gl.viewport(0, 0, w, h);
    gl.disable(gl.SCISSOR_TEST);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.CULL_FACE);

    const dayBg: readonly [number, number, number] =
      this.settings.colorMode === "light" ? [0.867, 0.898, 0.933] : [0.106, 0.118, 0.137];
    const bg = lerpRgb(dayBg, DEFAULT_NIGHT_BG, this.animNightMix);
    gl.clearColor(bg[0], bg[1], bg[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    const eye = this.computeEye();
    const lookTarget = this.computeLookTarget(eye);
    const fovRad = ((68 + easeOutCubic(this.animSprintMix) * 7.5) * Math.PI) / 180;
    const aspect = w / Math.max(1, h);
    // Dynamically tighten near/far planes from camera distance & scene radius to maximize Z-buffer precision!
    const refSlot = this.currentSlot ?? this.baseSlot;
    let nearPlane = 0.2;
    let farPlane = 1200;
    if (refSlot) {
      const hdr = refSlot.scene.header;
      const cx = hdr.size.x * 0.5 - hdr.baseOffset.x;
      const cy = hdr.size.y * 0.5 - hdr.baseOffset.y;
      const cz = hdr.size.z * 0.5 - hdr.baseOffset.z;
      const radius = Math.max(12, Math.hypot(hdr.size.x, hdr.size.y, hdr.size.z) * 0.55);
      const distToCenter = Math.hypot(eye.x - cx, eye.y - cy, eye.z - cz);
      const distOutside = Math.max(0, distToCenter - radius);
      nearPlane = Math.max(0.18, Math.min(2.5, distOutside * 0.15 + 0.18));
      farPlane = Math.max(nearPlane + 120, distToCenter + radius * 1.8 + 80);
    }
    if (this.chunkSlots.size > 0) {
      nearPlane = Math.min(nearPlane, 0.35);
      farPlane = Math.max(farPlane, 1800);
    }
    const proj = mat4Perspective(fovRad, aspect, nearPlane, farPlane);
    const view = mat4LookAt(eye, lookTarget);
    const mvp = mat4Mul(proj, view);
    this.lastMvp = mvp;

    if (this.settings.skyGradient !== false) {
      this.renderSkyGradient(eye, lookTarget, aspect, fovRad);
    }

    const { yaw: repYaw, pitch: repPitch } = this.computeActiveYawPitch();
    if (
      Math.abs(repYaw - this.lastReportedYaw) > 0.002 ||
      Math.abs(repPitch - this.lastReportedPitch) > 0.002 ||
      Number.isNaN(this.lastReportedYaw)
    ) {
      this.lastReportedYaw = repYaw;
      this.lastReportedPitch = repPitch;
      this.callbacks.onCameraAnglesChange?.(repYaw, repPitch);
    }

    if (this.worldStreamingConfig) {
      const worldCam = this.getWorldCameraInfo();
      if (worldCam && (worldCam.cx !== this.lastWorldCamCx || worldCam.cz !== this.lastWorldCamCz)) {
        this.lastWorldCamCx = worldCam.cx;
        this.lastWorldCamCz = worldCam.cz;
        this.callbacks.onWorldCameraChunkChange?.(worldCam.cx, worldCam.cz, worldCam.worldPos);
      }
    }

    const canCurtain = this.settings.curtainEnabled && this.baseSlot !== null && this.currentSlot !== null;
    const hasStreamedWorld =
      this.worldStreamingConfig !== null && this.chunkSlots.size > 0 && this.sharedChunkAtlasTex !== null;

    if (!hasStreamedWorld) {
      if (canCurtain) {
        const splitPx = Math.max(0, Math.min(w, Math.round(w * this.settings.curtainRatio)));
        gl.enable(gl.SCISSOR_TEST);
        if (splitPx > 0) {
          gl.scissor(0, 0, splitPx, h);
          this.renderSlot(this.baseSlot!, mvp, false);
        }
        if (splitPx < w) {
          gl.scissor(splitPx, 0, w - splitPx, h);
          this.renderSlot(this.currentSlot!, mvp, true);
        }
        gl.disable(gl.SCISSOR_TEST);
      } else {
        const activeSlot = this.settings.showBaseOnly
          ? (this.baseSlot ?? this.currentSlot)
          : (this.currentSlot ?? this.baseSlot);
        if (activeSlot) {
          this.renderSlot(activeSlot, mvp, activeSlot === this.currentSlot);
        }
      }
    } else {
      const frustumPlanes = extractFrustumPlanes(mvp);
      if (canCurtain) {
        const splitPx = Math.max(0, Math.min(w, Math.round(w * this.settings.curtainRatio)));
        // Pass 1: All opaque (outer streamed world unscissored + scissored RBS3 base/current)
        this.renderStreamedChunksPass(mvp, frustumPlanes, "opaque", false, false);
        gl.enable(gl.SCISSOR_TEST);
        if (splitPx > 0) {
          gl.scissor(0, 0, splitPx, h);
          this.renderSlot(this.baseSlot!, mvp, false, { skipTransparent: true, skipOverlays: true });
        }
        if (splitPx < w) {
          gl.scissor(splitPx, 0, w - splitPx, h);
          this.renderSlot(this.currentSlot!, mvp, true, { skipTransparent: true, skipOverlays: true });
        }
        gl.disable(gl.SCISSOR_TEST);

        // Pass 2: All transparent (outer streamed world + scissored RBS3 base/current)
        this.renderStreamedChunksPass(mvp, frustumPlanes, "transparent", false, false);
        gl.enable(gl.SCISSOR_TEST);
        if (splitPx > 0) {
          gl.scissor(0, 0, splitPx, h);
          this.renderSlot(this.baseSlot!, mvp, false, { skipOpaque: true });
        }
        if (splitPx < w) {
          gl.scissor(splitPx, 0, w - splitPx, h);
          this.renderSlot(this.currentSlot!, mvp, true, { skipOpaque: true });
        }
        gl.disable(gl.SCISSOR_TEST);
      } else {
        const activeSlot = this.settings.showBaseOnly
          ? (this.baseSlot ?? this.currentSlot)
          : (this.currentSlot ?? this.baseSlot);
        const allowDiff = activeSlot !== null && activeSlot === this.currentSlot;
        const streamingOwnsCenter = this.isStreamingCenterOwned(false);
        const dimOuterForDiff = allowDiff && !streamingOwnsCenter;

        // Pass 1: All opaque
        if (activeSlot && !streamingOwnsCenter) {
          this.renderSlot(activeSlot, mvp, allowDiff, { skipTransparent: true, skipOverlays: true });
        }
        this.renderStreamedChunksPass(mvp, frustumPlanes, "opaque", streamingOwnsCenter, dimOuterForDiff);

        // Pass 2: All transparent
        if (activeSlot && !streamingOwnsCenter) {
          this.renderSlot(activeSlot, mvp, allowDiff, { skipOpaque: true, skipOverlays: true });
        }
        this.renderStreamedChunksPass(mvp, frustumPlanes, "transparent", streamingOwnsCenter, dimOuterForDiff);

        // Pass 3: RBS3 detached overlays (locks, entities, diffRemoved, dark spots) ALWAYS stay on top
        if (activeSlot) {
          this.renderSlot(activeSlot, mvp, allowDiff, { skipOpaque: true, skipTransparent: true });
        }
      }
    }

    this.renderDynamicOverlays(mvp, nowMs);
  }

  private rayAtClientPos(clientX: number, clientY: number): { origin: Vec3; dir: Vec3; relX: number } | null {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const relX = (clientX - rect.left) / rect.width;
    const relY = (clientY - rect.top) / rect.height;
    const ndcX = relX * 2 - 1;
    const ndcY = 1 - relY * 2;
    const invMvp = mat4Invert(this.lastMvp);
    if (!invMvp) return null;
    const ray = unprojectRay(invMvp, ndcX, ndcY);
    return { origin: ray.origin, dir: ray.dir, relX };
  }

  private pickRayChunkSlots(
    origin: Vec3,
    dir: Vec3,
    maxT: number | null,
    includeCenter?: boolean,
  ): PickHit | null {
    const cfg = this.worldStreamingConfig;
    if (!cfg || this.chunkSlots.size === 0) return null;

    const o = cfg.worldOrigin;
    const allowCenter = includeCenter ?? this.isStreamingCenterOwned(false);
    const yCut = this.getChunkYCutState();
    const chunkClipWorld = {
      min: { x: -1e6, y: yCut.clipMinY, z: -1e6 },
      max: { x: 1e6, y: yCut.clipMaxY, z: 1e6 },
    };

    const candidates: {
      slot: ChunkGpuSlot;
      entryT: number;
      x0: number;
      y0: number;
      z0: number;
    }[] = [];

    for (const slot of this.chunkSlots.values()) {
      if (slot.empty || slot.sizeY <= 0 || slot.occOccupiedCount <= 0 || slot.occBits.byteLength === 0) {
        continue;
      }
      if (
        !allowCenter &&
        slot.cx >= cfg.activeWindowMinCx &&
        slot.cx <= cfg.activeWindowMaxCx &&
        slot.cz >= cfg.activeWindowMinCz &&
        slot.cz <= cfg.activeWindowMaxCz
      ) {
        continue;
      }
      const x0 = slot.cx * 16 - o.x;
      const y0 = slot.minY - o.y;
      const z0 = slot.cz * 16 - o.z;
      const entryT = intersectRayAabbT(origin, dir, x0, y0, z0, x0 + 16, y0 + slot.sizeY, z0 + 16);
      if (entryT === null) continue;
      if (maxT !== null && entryT >= maxT) continue;
      candidates.push({ slot, entryT, x0, y0, z0 });
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => a.entryT - b.entryT);

    let best: PickHit | null = null;
    let bestT = maxT ?? Infinity;
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i]!;
      if (cand.entryT >= bestT) break;
      const hit = pickVoxelDDA(
        origin,
        dir,
        {
          size: { x: 16, y: cand.slot.sizeY, z: 16 },
          meshOffset: { x: cand.x0, y: cand.y0, z: cand.z0 },
          baseOffset: { x: -cand.x0, y: -cand.y0, z: -cand.z0 },
          occBits: cand.slot.occBits,
        },
        chunkClipWorld,
      );
      if (hit && hit.t < bestT) {
        best = hit;
        bestT = hit.t;
      }
    }
    return best;
  }

  private pickAtClientPos(clientX: number, clientY: number): { hit: PickHit; side: "base" | "current" } | null {
    const ray = this.rayAtClientPos(clientX, clientY);
    if (!ray) return null;

    const canCurtain = this.settings.curtainEnabled && this.baseSlot !== null && this.currentSlot !== null;
    const useBase = canCurtain
      ? ray.relX < this.settings.curtainRatio
      : this.settings.showBaseOnly || this.currentSlot === null;
    const slot = useBase ? (this.baseSlot ?? this.currentSlot) : (this.currentSlot ?? this.baseSlot);
    const streamingOwnsCenter = this.isStreamingCenterOwned(canCurtain);

    let best: { hit: PickHit; side: "base" | "current" } | null = null;
    if (slot && !streamingOwnsCenter) {
      const hdr = slot.scene.header;
      const skipNat = hdr.mode === "manmade" && slot.scene.occNaturalBits
        ? (idx: number) => isOccupancyBitSet(slot.scene.occNaturalBits!, idx)
        : undefined;

      const hit = pickVoxelDDA(
        ray.origin,
        ray.dir,
        {
          size: hdr.size,
          baseOffset: hdr.baseOffset,
          meshOffset: { x: -hdr.baseOffset.x, y: -hdr.baseOffset.y, z: -hdr.baseOffset.z },
          occBits: slot.scene.occBits,
        },
        {
          min: this.settings.clipMin,
          max: { x: this.settings.clipMax.x + 1, y: this.settings.clipMax.y + 1, z: this.settings.clipMax.z + 1 },
        },
        skipNat,
      );
      if (hit) {
        best = { hit, side: useBase ? "base" : "current" };
      }
    }

    if (this.worldStreamingConfig && this.chunkSlots.size > 0) {
      const chunkHit = this.pickRayChunkSlots(
        ray.origin,
        ray.dir,
        best ? best.hit.t : null,
        streamingOwnsCenter,
      );
      if (chunkHit && (!best || chunkHit.t < best.hit.t)) {
        best = { hit: chunkHit, side: "base" };
      }
    }

    return best;
  }

  /**
   * Depth-aware, clip-aware & edge-aware 3D rule box picking:
   * - Skips boxes fully clipped away by Cutaway sliders.
   * - Ignores boxes hidden behind closer opaque walls (`ruleT > voxelT + 0.08`).
   * - Requires hitting near the box wireframe perimeter when clicking inside/across a box so
   *   whole-building rule boxes NEVER swallow normal block inspection clicks!
   */
  private pickRuleAtClientPos(clientX: number, clientY: number): { ruleId: string; t: number } | null {
    if (this.settings.showZoneRules === false || this.settings.zoneRules.length === 0) return null;
    const ray = this.rayAtClientPos(clientX, clientY);
    if (!ray) return null;
    const voxelPicked = this.pickAtClientPos(clientX, clientY);
    const maxAllowedT = voxelPicked ? voxelPicked.hit.t + 0.08 : Infinity;
    const cMin = this.settings.clipMin;
    const cMax = this.settings.clipMax;
    const edgeTol = Math.max(0.45, Math.min(1.6, this.cam.distance * 0.022));

    let best: { ruleId: string; t: number } | null = null;
    for (const r of this.settings.zoneRules) {
      if (!r.bounds) continue;
      // Clip rule bounds against active cutaway planes
      const bMinX = Math.max(r.bounds.min.x, cMin.x);
      const bMinY = Math.max(r.bounds.min.y, cMin.y);
      const bMinZ = Math.max(r.bounds.min.z, cMin.z);
      const bMaxX = Math.min(r.bounds.max.x, cMax.x);
      const bMaxY = Math.min(r.bounds.max.y, cMax.y);
      const bMaxZ = Math.min(r.bounds.max.z, cMax.z);
      if (bMinX > bMaxX || bMinY > bMaxY || bMinZ > bMaxZ) continue;

      const clippedBox: Bounds3 = {
        min: { x: bMinX, y: bMinY, z: bMinZ },
        max: { x: bMaxX, y: bMaxY, z: bMaxZ },
      };
      const hit = intersectRayBoxHit(ray.origin, ray.dir, clippedBox);
      if (!hit || hit.t <= 0.01 || hit.t > maxAllowedT) continue;

      // Test whether the hit point lies near one of the 12 visible edges of the box
      const hx = ray.origin.x + ray.dir.x * hit.t;
      const hy = ray.origin.y + ray.dir.y * hit.t;
      const hz = ray.origin.z + ray.dir.z * hit.t;
      const dxEdge = Math.min(Math.abs(hx - bMinX), Math.abs(hx - (bMaxX + 1)));
      const dyEdge = Math.min(Math.abs(hy - bMinY), Math.abs(hy - (bMaxY + 1)));
      const dzEdge = Math.min(Math.abs(hz - bMinZ), Math.abs(hz - (bMaxZ + 1)));
      // On a box face one axis distance is ~0; an edge means at least TWO axes are within `edgeTol`!
      const nearCount = (dxEdge <= edgeTol ? 1 : 0) + (dyEdge <= edgeTol ? 1 : 0) + (dzEdge <= edgeTol ? 1 : 0);
      if (nearCount < 2) continue;

      if (!best || hit.t < best.t) {
        best = { ruleId: r.id, t: hit.t };
      }
    }
    return best;
  }

  /** Public screen-space DDA voxel picker (client pixel coordinates). */
  pickVoxelAtScreen(clientX: number, clientY: number): { hit: PickHit; side: "base" | "current" } | null {
    return this.pickAtClientPos(clientX, clientY);
  }

  /** Normalized camera forward look direction in world space. */
  getCameraForwardDir(): Vec3 {
    const eye = this.computeEye();
    const target = this.computeLookTarget(eye);
    const dx = target.x - eye.x;
    const dy = target.y - eye.y;
    const dz = target.z - eye.z;
    const len = Math.hypot(dx, dy, dz) || 1;
    return { x: dx / len, y: dy / len, z: dz / len };
  }

  private computeDepthDirsFromHits(hits: readonly PickHit[]): readonly BoxFace[] {
    const fwd = this.getCameraForwardDir();
    const counts: Record<BoxFace, number> = { "+x": 0, "-x": 0, "+y": 0, "-y": 0, "+z": 0, "-z": 0 };
    for (const h of hits) {
      const inward = normalToInwardFace(h.normal);
      if (!inward) continue;
      const nv = faceToNormal(inward);
      // Only accept inward directions broadly aligned with camera view direction
      if (nv.x * fwd.x + nv.y * fwd.y + nv.z * fwd.z > 0.08) {
        counts[inward]++;
      }
    }
    const entries = (Object.entries(counts) as [BoxFace, number][])
      .filter(([, c]) => c > 0)
      .sort((a, b) => b[1] - a[1]);
    if (entries.length > 0) {
      const top = entries[0]!;
      const chosen: BoxFace[] = [top[0]];
      // Include a second orthogonal horizontal wall if user dragged across a corner bay (>=30% of top count)
      for (let i = 1; i < entries.length && chosen.length < 2; i++) {
        const cur = entries[i]!;
        if (cur[1] >= top[1] * 0.32 && cur[0] !== "+y" && cur[0] !== "-y") {
          chosen.push(cur[0]);
        }
      }
      return chosen;
    }
    // Fallback to dominant camera forward axis
    const ax = Math.abs(fwd.x), ay = Math.abs(fwd.y), az = Math.abs(fwd.z);
    if (ay >= ax && ay >= az) return [fwd.y >= 0 ? "+y" : "-y"];
    if (ax >= az) return [fwd.x >= 0 ? "+x" : "-x"];
    return [fwd.z >= 0 ? "+z" : "-z"];
  }

  /**
   * Deterministic 2D screen-space rectangle surface pick (Photoshop-style, zero camera rotation).
   * Samples a uniform deterministic ray grid via CPU DDA and returns tight 3D Bounds3 + inward depth directions.
   */
  sampleScreenRectVoxels(rect: { x0: number; y0: number; x1: number; y1: number }): SurfaceSelectionResult | null {
    const minX = Math.min(rect.x0, rect.x1);
    const maxX = Math.max(rect.x0, rect.x1);
    const minY = Math.min(rect.y0, rect.y1);
    const maxY = Math.max(rect.y0, rect.y1);
    const spanW = Math.max(1, maxX - minX);
    const spanH = Math.max(1, maxY - minY);
    const step = Math.max(4, Math.ceil(Math.sqrt((spanW * spanH) / 1400)));

    const hits: PickHit[] = [];
    const seen = new Set<string>();
    const sample = (cx: number, cy: number) => {
      const picked = this.pickAtClientPos(cx, cy);
      if (!picked) return;
      const p = picked.hit.baseCoord;
      const key = `${p.x},${p.y},${p.z}`;
      if (!seen.has(key)) {
        seen.add(key);
        hits.push(picked.hit);
      }
    };

    for (let y = minY + step * 0.5; y <= maxY; y += step) {
      for (let x = minX + step * 0.5; x <= maxX; x += step) {
        sample(x, y);
      }
    }
    sample((minX + maxX) * 0.5, (minY + maxY) * 0.5);
    sample(minX + 1, minY + 1);
    sample(maxX - 1, minY + 1);
    sample(minX + 1, maxY - 1);
    sample(maxX - 1, maxY - 1);

    if (hits.length === 0) return null;
    let bx0 = Infinity, by0 = Infinity, bz0 = Infinity;
    let bx1 = -Infinity, by1 = -Infinity, bz1 = -Infinity;
    for (const h of hits) {
      const p = h.baseCoord;
      if (p.x < bx0) bx0 = p.x;
      if (p.y < by0) by0 = p.y;
      if (p.z < bz0) bz0 = p.z;
      if (p.x > bx1) bx1 = p.x;
      if (p.y > by1) by1 = p.y;
      if (p.z > bz1) bz1 = p.z;
    }
    return {
      bounds: { min: { x: bx0, y: by0, z: bz0 }, max: { x: bx1, y: by1, z: bz1 } },
      hitCount: hits.length,
      depthDirs: this.computeDepthDirsFromHits(hits),
    };
  }

  /**
   * Deterministic 2D freehand polygon lasso surface pick.
   * Tests a uniform ray grid against the closed 2D polygon and returns tight 3D Bounds3 + inward depth directions.
   */
  sampleScreenLassoVoxels(points: readonly { x: number; y: number }[]): SurfaceSelectionResult | null {
    if (points.length < 3) return null;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const pt of points) {
      if (pt.x < minX) minX = pt.x;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.y > maxY) maxY = pt.y;
    }
    const spanW = Math.max(1, maxX - minX);
    const spanH = Math.max(1, maxY - minY);
    const step = Math.max(4, Math.ceil(Math.sqrt((spanW * spanH) / 1400)));

    const hits: PickHit[] = [];
    const seen = new Set<string>();
    const sample = (cx: number, cy: number) => {
      const picked = this.pickAtClientPos(cx, cy);
      if (!picked) return;
      const p = picked.hit.baseCoord;
      const key = `${p.x},${p.y},${p.z}`;
      if (!seen.has(key)) {
        seen.add(key);
        hits.push(picked.hit);
      }
    };

    for (let y = minY + step * 0.5; y <= maxY; y += step) {
      for (let x = minX + step * 0.5; x <= maxX; x += step) {
        if (pointInPolygon(x, y, points)) {
          sample(x, y);
        }
      }
    }
    // Also sample polygon perimeter vertices sparsely so thin strokes never miss
    const vStride = Math.max(1, Math.floor(points.length / 40));
    for (let i = 0; i < points.length; i += vStride) {
      sample(points[i]!.x, points[i]!.y);
    }

    if (hits.length === 0) return null;
    let bx0 = Infinity, by0 = Infinity, bz0 = Infinity;
    let bx1 = -Infinity, by1 = -Infinity, bz1 = -Infinity;
    for (const h of hits) {
      const p = h.baseCoord;
      if (p.x < bx0) bx0 = p.x;
      if (p.y < by0) by0 = p.y;
      if (p.z < bz0) bz0 = p.z;
      if (p.x > bx1) bx1 = p.x;
      if (p.y > by1) by1 = p.y;
      if (p.z > bz1) bz1 = p.z;
    }
    return {
      bounds: { min: { x: bx0, y: by0, z: bz0 }, max: { x: bx1, y: by1, z: bz1 } },
      hitCount: hits.length,
      depthDirs: this.computeDepthDirsFromHits(hits),
    };
  }

  /**
   * Client-side bounded surface-plane flood fill over the loaded RBS3 1-bit occupancy grid.
   * Selects a contiguous exposed wall / window / floor plane cleanly in 1 click without server round-trips,
   * preserving manmade vs natural separation (using `occNaturalBits`) and active cutaway clip bounds.
   */
  floodSelectConnected(
    seedPos: Vec3,
    hitNormal?: Vec3,
    maxVoxels = 2048,
    side?: "base" | "current",
  ): FloodSelectionResult | null {
    const slot =
      side === "base"
        ? (this.baseSlot ?? this.currentSlot)
        : side === "current"
          ? (this.currentSlot ?? this.baseSlot)
          : this.settings.showBaseOnly
            ? (this.baseSlot ?? this.currentSlot)
            : (this.currentSlot ?? this.baseSlot);
    if (!slot) return null;

    const hdr = slot.scene.header;
    const { x: sxSize, y: sySize, z: szSize } = hdr.size;
    const layer = sxSize * szSize;
    const occBits = slot.scene.occBits;
    const natBits = slot.scene.occNaturalBits;
    const skipNatInManmade = hdr.mode === "manmade" && Boolean(natBits);

    const seedX = Math.floor(seedPos.x + hdr.baseOffset.x);
    const seedY = Math.floor(seedPos.y + hdr.baseOffset.y);
    const seedZ = Math.floor(seedPos.z + hdr.baseOffset.z);
    if (seedX < 0 || seedY < 0 || seedZ < 0 || seedX >= sxSize || seedY >= sySize || seedZ >= szSize) {
      return null;
    }

    const cMinX = Math.max(0, Math.floor(this.settings.clipMin.x + hdr.baseOffset.x));
    const cMinY = Math.max(0, Math.floor(this.settings.clipMin.y + hdr.baseOffset.y));
    const cMinZ = Math.max(0, Math.floor(this.settings.clipMin.z + hdr.baseOffset.z));
    const cMaxX = Math.min(sxSize - 1, Math.floor(this.settings.clipMax.x + hdr.baseOffset.x));
    const cMaxY = Math.min(sySize - 1, Math.floor(this.settings.clipMax.y + hdr.baseOffset.y));
    const cMaxZ = Math.min(szSize - 1, Math.floor(this.settings.clipMax.z + hdr.baseOffset.z));

    const toIdx = (x: number, y: number, z: number) => (y * szSize + z) * sxSize + x;
    const isSolid = (x: number, y: number, z: number): boolean => {
      if (x < cMinX || y < cMinY || z < cMinZ || x > cMaxX || y > cMaxY || z > cMaxZ) return false;
      const idx = toIdx(x, y, z);
      if (!isOccupancyBitSet(occBits, idx)) return false;
      if (skipNatInManmade && natBits && isOccupancyBitSet(natBits, idx)) return false;
      return true;
    };

    if (!isSolid(seedX, seedY, seedZ)) return null;
    const seedIsNat = natBits ? isOccupancyBitSet(natBits, toIdx(seedX, seedY, seedZ)) : false;
    const matchesSeedClass = (x: number, y: number, z: number): boolean => {
      if (!isSolid(x, y, z)) return false;
      if (natBits && !skipNatInManmade) {
        return isOccupancyBitSet(natBits, toIdx(x, y, z)) === seedIsNat;
      }
      return true;
    };

    const nx = hitNormal ? Math.round(hitNormal.x) : 0;
    const ny = hitNormal ? Math.round(hitNormal.y) : 0;
    const nz = hitNormal ? Math.round(hitNormal.z) : 0;
    const hasCardinalNormal = Math.abs(nx) + Math.abs(ny) + Math.abs(nz) === 1;

    const runPlaneBfs = (radiusLimit: number, cap: number): { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number; count: number } => {
      const dirs: readonly [number, number, number][] =
        nx !== 0
          ? [[0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
          : ny !== 0
            ? [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
            : [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]];
      const visited = new Set<number>();
      const queueX: number[] = [seedX];
      const queueY: number[] = [seedY];
      const queueZ: number[] = [seedZ];
      visited.add(toIdx(seedX, seedY, seedZ));
      let head = 0;
      let minX = seedX, minY = seedY, minZ = seedZ;
      let maxX = seedX, maxY = seedY, maxZ = seedZ;

      while (head < queueX.length && visited.size < cap) {
        const cx = queueX[head]!, cy = queueY[head]!, cz = queueZ[head]!;
        head++;
        if (cx < minX) minX = cx;
        if (cy < minY) minY = cy;
        if (cz < minZ) minZ = cz;
        if (cx > maxX) maxX = cx;
        if (cy > maxY) maxY = cy;
        if (cz > maxZ) maxZ = cz;

        for (const [dx, dy, dz] of dirs) {
          const tx = cx + dx, ty = cy + dy, tz = cz + dz;
          if (
            Math.abs(tx - seedX) > radiusLimit ||
            Math.abs(ty - seedY) > radiusLimit ||
            Math.abs(tz - seedZ) > radiusLimit
          ) continue;
          if (!matchesSeedClass(tx, ty, tz)) continue;
          // Must remain exposed on the same surface face `N` (prevents leaking deep behind interior walls!)
          if (isSolid(tx + nx, ty + ny, tz + nz)) continue;
          const idx = tx + tz * sxSize + ty * layer;
          if (visited.has(idx)) continue;
          visited.add(idx);
          queueX.push(tx);
          queueY.push(ty);
          queueZ.push(tz);
          if (visited.size >= cap) break;
        }
      }
      return { minX, minY, minZ, maxX, maxY, maxZ, count: visited.size };
    };

    const runExposed3dBfs = (radiusLimit: number, cap: number): { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number; count: number } => {
      const dirs: readonly [number, number, number][] = [
        [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
      ];
      const isExposedAny = (x: number, y: number, z: number): boolean =>
        !isSolid(x + 1, y, z) || !isSolid(x - 1, y, z) ||
        !isSolid(x, y + 1, z) || !isSolid(x, y - 1, z) ||
        !isSolid(x, y, z + 1) || !isSolid(x, y, z - 1);

      const visited = new Set<number>();
      const queueX: number[] = [seedX];
      const queueY: number[] = [seedY];
      const queueZ: number[] = [seedZ];
      visited.add(toIdx(seedX, seedY, seedZ));
      let head = 0;
      let minX = seedX, minY = seedY, minZ = seedZ;
      let maxX = seedX, maxY = seedY, maxZ = seedZ;

      while (head < queueX.length && visited.size < cap) {
        const cx = queueX[head]!, cy = queueY[head]!, cz = queueZ[head]!;
        head++;
        if (cx < minX) minX = cx;
        if (cy < minY) minY = cy;
        if (cz < minZ) minZ = cz;
        if (cx > maxX) maxX = cx;
        if (cy > maxY) maxY = cy;
        if (cz > maxZ) maxZ = cz;

        for (const [dx, dy, dz] of dirs) {
          const tx = cx + dx, ty = cy + dy, tz = cz + dz;
          if (
            Math.abs(tx - seedX) > radiusLimit ||
            Math.abs(ty - seedY) > radiusLimit ||
            Math.abs(tz - seedZ) > radiusLimit
          ) continue;
          if (!matchesSeedClass(tx, ty, tz) || !isExposedAny(tx, ty, tz)) continue;
          const idx = tx + tz * sxSize + ty * layer;
          if (visited.has(idx)) continue;
          visited.add(idx);
          queueX.push(tx);
          queueY.push(ty);
          queueZ.push(tz);
          if (visited.size >= cap) break;
        }
      }
      return { minX, minY, minZ, maxX, maxY, maxZ, count: visited.size };
    };

    const res = hasCardinalNormal
      ? (() => {
          const planeRes = runPlaneBfs(28, maxVoxels);
          // For thin pillars / detached chimneys / single-block ornaments (<=1 coplanar block), grow a tight 3D feature cluster
          if (planeRes.count <= 1) {
            return runExposed3dBfs(6, Math.min(256, maxVoxels));
          }
          return planeRes;
        })()
      : runExposed3dBfs(12, maxVoxels);

    const inwardFace = hasCardinalNormal ? normalToInwardFace({ x: nx, y: ny, z: nz }) : null;
    return {
      bounds: {
        min: {
          x: res.minX - hdr.baseOffset.x,
          y: res.minY - hdr.baseOffset.y,
          z: res.minZ - hdr.baseOffset.z,
        },
        max: {
          x: res.maxX - hdr.baseOffset.x,
          y: res.maxY - hdr.baseOffset.y,
          z: res.maxZ - hdr.baseOffset.z,
        },
      },
      voxelCount: res.count,
      depthDirs: inwardFace ? [inwardFace] : this.computeDepthDirsFromHits([]),
    };
  }

  private pickAnnotationAtClientPos(clientX: number, clientY: number): { annotationId: string; t: number } | null {
    if (this.settings.showAnnotations === false || !this.settings.annotations || this.settings.annotations.length === 0) {
      return null;
    }
    const ray = this.rayAtClientPos(clientX, clientY);
    if (!ray) return null;
    const voxelPicked = this.pickAtClientPos(clientX, clientY);
    const maxAllowedT = voxelPicked ? voxelPicked.hit.t + 0.08 : Infinity;
    const cMin = this.settings.clipMin;
    const cMax = this.settings.clipMax;
    const edgeTol = Math.max(0.45, Math.min(1.6, this.cam.distance * 0.022));

    let best: { annotationId: string; t: number } | null = null;
    for (const ann of this.settings.annotations) {
      if (!ann.bounds) continue;
      const bMinX = Math.max(ann.bounds.min.x, cMin.x);
      const bMinY = Math.max(ann.bounds.min.y, cMin.y);
      const bMinZ = Math.max(ann.bounds.min.z, cMin.z);
      const bMaxX = Math.min(ann.bounds.max.x, cMax.x);
      const bMaxY = Math.min(ann.bounds.max.y, cMax.y);
      const bMaxZ = Math.min(ann.bounds.max.z, cMax.z);
      if (bMinX > bMaxX || bMinY > bMaxY || bMinZ > bMaxZ) continue;

      const clippedBox: Bounds3 = {
        min: { x: bMinX, y: bMinY, z: bMinZ },
        max: { x: bMaxX, y: bMaxY, z: bMaxZ },
      };
      const hit = intersectRayBoxHit(ray.origin, ray.dir, clippedBox);
      if (!hit || hit.t <= 0.01 || hit.t > maxAllowedT) continue;

      const hx = ray.origin.x + ray.dir.x * hit.t;
      const hy = ray.origin.y + ray.dir.y * hit.t;
      const hz = ray.origin.z + ray.dir.z * hit.t;
      const dxEdge = Math.min(Math.abs(hx - bMinX), Math.abs(hx - (bMaxX + 1)));
      const dyEdge = Math.min(Math.abs(hy - bMinY), Math.abs(hy - (bMaxY + 1)));
      const dzEdge = Math.min(Math.abs(hz - bMinZ), Math.abs(hz - (bMaxZ + 1)));
      const nearCount = (dxEdge <= edgeTol ? 1 : 0) + (dyEdge <= edgeTol ? 1 : 0) + (dzEdge <= edgeTol ? 1 : 0);
      if (nearCount < 2) continue;

      if (!best || hit.t < best.t) {
        best = { annotationId: ann.id, t: hit.t };
      }
    }
    return best;
  }

  private is2DSelectOverlayActive(): boolean {
    return (
      this.cameraMode === "orbit" &&
      !this.settings.boxDraft &&
      (this.settings.toolMode === "box" || this.settings.toolMode === "annotate") &&
      (this.settings.selectionSubMode === "screen_box" || this.settings.selectionSubMode === "lasso")
    );
  }

  private readonly onPointerDown = (e: PointerEvent): void => {
    this.camAnim = null;
    if (this.cameraMode === "fly") {
      if (e.button === 0 && !this.pointerLocked) {
        this.requestFlyPointerLock();
        return;
      }
      if (e.button === 2 || e.button === 0) {
        this.dragMode = "fly_look";
        this.dragStartX = this.dragLastX = e.clientX;
        this.dragStartY = this.dragLastY = e.clientY;
        this.dragMoved = false;
        this.canvas.setPointerCapture(e.pointerId);
      }
      return;
    }

    // Mode A (2D Screen Box / Lasso): plain left-drag belongs to the 2D selection overlay; Alt+left-drag still orbits!
    if (e.button === 0 && !e.shiftKey && !e.altKey && this.is2DSelectOverlayActive()) {
      return;
    }

    this.dragStartX = this.dragLastX = e.clientX;
    this.dragStartY = this.dragLastY = e.clientY;
    this.dragMoved = false;

    // Mode C (SketchUp / Axiom style): direct left-drag on any highlighted face of `boxDraft` pushes/pulls it!
    if (e.button === 0 && !e.shiftKey && !e.altKey && this.settings.boxDraft) {
      const ray = this.rayAtClientPos(e.clientX, e.clientY);
      const faceHit = ray ? intersectRayBoxHit(ray.origin, ray.dir, this.settings.boxDraft) : null;
      if (ray && faceHit) {
        const b = this.settings.boxDraft;
        this.dragMode = "face_drag";
        this.faceDragFace = faceHit.face;
        this.faceDragInitialBounds = {
          min: { ...b.min },
          max: { ...b.max },
        };
        if (faceHit.t > 0.25) {
          this.faceDragAnchorWorld = {
            x: ray.origin.x + ray.dir.x * faceHit.t,
            y: ray.origin.y + ray.dir.y * faceHit.t,
            z: ray.origin.z + ray.dir.z * faceHit.t,
          };
        } else {
          // Camera is inside the box: anchor on the center of the grabbed face
          const cx = (b.min.x + b.max.x + 1) * 0.5;
          const cy = (b.min.y + b.max.y + 1) * 0.5;
          const cz = (b.min.z + b.max.z + 1) * 0.5;
          this.faceDragAnchorWorld = {
            x: faceHit.face === "+x" ? b.max.x + 1 : faceHit.face === "-x" ? b.min.x : cx,
            y: faceHit.face === "+y" ? b.max.y + 1 : faceHit.face === "-y" ? b.min.y : cy,
            z: faceHit.face === "+z" ? b.max.z + 1 : faceHit.face === "-z" ? b.min.z : cz,
          };
        }
        this.faceDragLastDelta = 0;
        if (this.hoveredBoxFace !== faceHit.face) {
          this.hoveredBoxFace = faceHit.face;
          this.callbacks.onBoxFaceHover?.(faceHit.face);
          this.requestRender();
        }
        this.canvas.setPointerCapture(e.pointerId);
        return;
      }
    }

    if (e.button === 2 || e.button === 1 || (e.button === 0 && e.shiftKey)) {
      this.dragMode = "pan";
    } else if (e.button === 0) {
      this.dragMode = "orbit";
    }
    this.canvas.setPointerCapture(e.pointerId);
  };

  private readonly onPointerMove = (e: PointerEvent): void => {
    if (this.cameraMode === "fly" && this.pointerLocked) {
      this.flyYaw -= e.movementX * 0.0024;
      this.flyPitch = Math.max(-1.50, Math.min(1.50, this.flyPitch + e.movementY * 0.0024));
      this.requestRender();
      return;
    }
    if (this.dragMode === "face_drag" && this.faceDragFace && this.faceDragInitialBounds && this.faceDragAnchorWorld) {
      const distMoved = Math.hypot(e.clientX - this.dragStartX, e.clientY - this.dragStartY);
      if (!this.dragMoved && distMoved > 4) {
        this.dragMoved = true;
        this.callbacks.onBoxFaceDragChange?.(true);
      }
      if (this.dragMoved) {
        const rect = this.canvas.getBoundingClientRect();
        const normal = faceToNormal(this.faceDragFace);
        const p0 = this.faceDragAnchorWorld;
        const p1: Vec3 = { x: p0.x + normal.x, y: p0.y + normal.y, z: p0.z + normal.z };
        const s0 = projectWorldToScreen(p0, this.lastMvp, rect);
        const s1 = projectWorldToScreen(p1, this.lastMvp, rect);
        const mouseDx = e.clientX - this.dragStartX;
        const mouseDy = e.clientY - this.dragStartY;
        let voxelsFloat = 0;
        if (s0 && s1) {
          const ax = s1.x - s0.x;
          const ay = s1.y - s0.y;
          const axisLenSq = ax * ax + ay * ay;
          if (axisLenSq >= 16) {
            voxelsFloat = (mouseDx * ax + mouseDy * ay) / axisLenSq;
          } else {
            // Camera looking nearly dead-on at the face: vertical drag smoothly pushes/pulls
            voxelsFloat = -mouseDy / 14;
          }
        } else {
          voxelsFloat = -mouseDy / 14;
        }
        const nextDelta = Math.round(voxelsFloat);
        if (nextDelta !== this.faceDragLastDelta) {
          const deltaStep = nextDelta - this.faceDragLastDelta;
          this.faceDragLastDelta = nextDelta;
          const nextBounds = applyFaceOffset(this.faceDragInitialBounds, this.faceDragFace, nextDelta);
          if (this.callbacks.onBoxDraftChange) {
            this.callbacks.onBoxDraftChange(nextBounds);
          } else {
            this.callbacks.onBoxFaceNudge?.(this.faceDragFace, deltaStep);
          }
        }
      }
      return;
    }
    if (this.dragMode !== "none") {
      const dx = e.clientX - this.dragLastX;
      const dy = e.clientY - this.dragLastY;
      this.dragLastX = e.clientX;
      this.dragLastY = e.clientY;
      if (Math.hypot(e.clientX - this.dragStartX, e.clientY - this.dragStartY) > 4) {
        this.dragMoved = true;
      }
      if (this.dragMode === "fly_look") {
        this.flyYaw -= dx * 0.0045;
        this.flyPitch = Math.max(-1.50, Math.min(1.50, this.flyPitch + dy * 0.0045));
      } else if (this.dragMode === "orbit") {
        this.cam.yaw -= dx * 0.0065;
        this.cam.pitch = Math.max(-1.48, Math.min(1.50, this.cam.pitch + dy * 0.0065));
      } else if (this.dragMode === "pan") {
        const scale = this.cam.distance * 0.0014;
        const rightX = Math.cos(this.cam.yaw);
        const rightZ = -Math.sin(this.cam.yaw);
        this.cam.target = {
          x: this.cam.target.x - rightX * dx * scale,
          y: this.cam.target.y + dy * scale,
          z: this.cam.target.z - rightZ * dx * scale,
        };
      }
      this.requestRender();
      return;
    }

    // Ray-AABB 6-face hover detection when an active selection box exists!
    if (this.settings.boxDraft) {
      const ray = this.rayAtClientPos(e.clientX, e.clientY);
      const face = ray ? intersectRayBoxFace(ray.origin, ray.dir, this.settings.boxDraft) : null;
      if (face !== this.hoveredBoxFace) {
        this.hoveredBoxFace = face;
        this.callbacks.onBoxFaceHover?.(face);
        this.requestRender();
      }
    } else if (this.hoveredBoxFace !== null) {
      this.hoveredBoxFace = null;
      this.callbacks.onBoxFaceHover?.(null);
      this.requestRender();
    }

    // Direct 3D Rule & Annotation Box edge hover in browse mode (depth-occluded & clip-aware!)
    if (this.settings.toolMode === "browse" && !this.settings.boxDraft) {
      const ruleHit = this.pickRuleAtClientPos(e.clientX, e.clientY);
      const annHit = this.pickAnnotationAtClientPos(e.clientX, e.clientY);
      const preferAnn = Boolean(annHit && (!ruleHit || annHit.t < ruleHit.t));
      const nextRuleId = !preferAnn ? (ruleHit?.ruleId ?? null) : null;
      const nextAnnId = preferAnn ? (annHit?.annotationId ?? null) : null;

      if (nextRuleId !== this.hoveredRuleIdInternal) {
        this.hoveredRuleIdInternal = nextRuleId;
        this.callbacks.onRuleHover?.(nextRuleId, nextRuleId ? { x: e.clientX, y: e.clientY } : undefined);
        this.requestRender();
      } else if (nextRuleId) {
        this.callbacks.onRuleHover?.(nextRuleId, { x: e.clientX, y: e.clientY });
      }

      if (nextAnnId !== this.hoveredAnnotationIdInternal) {
        this.hoveredAnnotationIdInternal = nextAnnId;
        this.callbacks.onAnnotationHover?.(nextAnnId, nextAnnId ? { x: e.clientX, y: e.clientY } : undefined);
        this.requestRender();
      } else if (nextAnnId) {
        this.callbacks.onAnnotationHover?.(nextAnnId, { x: e.clientX, y: e.clientY });
      }
    } else {
      if (this.hoveredRuleIdInternal !== null) {
        this.hoveredRuleIdInternal = null;
        this.callbacks.onRuleHover?.(null);
        this.requestRender();
      }
      if (this.hoveredAnnotationIdInternal !== null) {
        this.hoveredAnnotationIdInternal = null;
        this.callbacks.onAnnotationHover?.(null);
        this.requestRender();
      }
    }

    if (this.settings.toolMode !== "browse" && !this.settings.boxDraft && !this.is2DSelectOverlayActive()) {
      const picked = this.pickAtClientPos(e.clientX, e.clientY);
      const next = picked?.hit ?? null;
      const prev = this.hoverHit;
      if (
        prev?.baseCoord.x !== next?.baseCoord.x ||
        prev?.baseCoord.y !== next?.baseCoord.y ||
        prev?.baseCoord.z !== next?.baseCoord.z
      ) {
        this.hoverHit = next;
        this.callbacks.onVoxelHover?.(next);
        this.requestRender();
      }
    } else if (this.hoverHit) {
      this.hoverHit = null;
      this.requestRender();
    }
  };

  private readonly onPointerUp = (e: PointerEvent): void => {
    const wasMoved = this.dragMoved;
    const wasLeft = e.button === 0 && !e.shiftKey && !e.altKey;
    const prevMode = this.dragMode;
    const draggedFace = this.faceDragFace;
    this.dragMode = "none";
    this.faceDragFace = null;
    this.faceDragInitialBounds = null;
    this.faceDragAnchorWorld = null;
    this.faceDragLastDelta = 0;
    if (prevMode === "face_drag" && wasMoved) {
      this.callbacks.onBoxFaceDragChange?.(false);
    }
    if (this.canvas.hasPointerCapture(e.pointerId)) {
      this.canvas.releasePointerCapture(e.pointerId);
    }
    if (prevMode === "none" && this.is2DSelectOverlayActive()) return;
    if (prevMode === "fly_look" || (this.cameraMode === "fly" && this.pointerLocked)) return;
    if (prevMode === "face_drag") {
      // Short click without drag toggles face lock cleanly; drag already updated boxDraft!
      if (!wasMoved && draggedFace) {
        this.callbacks.onBoxFaceClick?.(draggedFace);
      }
      return;
    }
    if (!wasMoved && wasLeft) {
      // If a boxDraft is open, clicking a box face locks/toggles that face (NEVER wipes boxDraft on stray clicks!)
      if (this.settings.boxDraft) {
        const ray = this.rayAtClientPos(e.clientX, e.clientY);
        const face = ray ? intersectRayBoxFace(ray.origin, ray.dir, this.settings.boxDraft) : null;
        if (face) {
          this.callbacks.onBoxFaceClick?.(face);
          return;
        }
        if (this.settings.toolMode === "box" || this.settings.toolMode === "annotate") return;
      }
      // In browse mode, clicking a visible 3D ZoneIntentRule or ZoneAnnotation box edge selects & inspects it directly!
      if (this.settings.toolMode === "browse" && !this.settings.boxDraft) {
        const ruleHit = this.pickRuleAtClientPos(e.clientX, e.clientY);
        const annHit = this.pickAnnotationAtClientPos(e.clientX, e.clientY);
        if (annHit && (!ruleHit || annHit.t < ruleHit.t)) {
          this.callbacks.onAnnotationClick?.(annHit.annotationId);
          return;
        }
        if (ruleHit) {
          this.callbacks.onRuleClick?.(ruleHit.ruleId);
          return;
        }
      }
      const picked = this.pickAtClientPos(e.clientX, e.clientY);
      if (picked) {
        this.callbacks.onVoxelClick?.(picked.hit, picked.side);
      }
    }
  };

  private readonly onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    if (this.cameraMode === "fly") {
      // Smooth Minecraft Spectator-style scroll wheel speed control (2..64 blocks/s, never stalls at low speeds!)
      const dir = e.deltaY < 0 ? 1 : e.deltaY > 0 ? -1 : 0;
      if (dir !== 0) {
        const step = Math.max(1, Math.round(this.flySpeed * 0.14));
        const next = Math.max(2, Math.min(64, this.flySpeed + dir * step));
        if (next !== this.flySpeed) {
          this.flySpeed = next;
          this.callbacks.onFlySpeedChange?.(next);
        }
      }
      return;
    }
    // Alt + Wheel resizes the highlighted/locked box face cleanly without zooming the camera!
    if (e.altKey && this.settings.boxDraft) {
      const targetFace = this.settings.lockedBoxFace ?? this.hoveredBoxFace;
      if (targetFace) {
        this.altWheelAccum += e.deltaY;
        const threshold = 75;
        if (Math.abs(this.altWheelAccum) >= threshold) {
          const steps = Math.trunc(this.altWheelAccum / threshold);
          this.altWheelAccum -= steps * threshold;
          // Scroll up (negative deltaY) => push face outward (+1); scroll down => pull inward (-1); Shift = 5x
          const mult = e.shiftKey ? 5 : 1;
          const outwardDelta = -Math.sign(steps) * Math.max(1, Math.abs(steps)) * mult;
          this.callbacks.onBoxFaceNudge?.(targetFace, outwardDelta);
        }
        return;
      }
    }
    this.altWheelAccum = 0;
    this.camAnim = null;
    const factor = Math.exp(e.deltaY * 0.0011);
    this.cam.distance = Math.max(3, Math.min(520, this.cam.distance * factor));
    this.requestRender();
  };

  private readonly onFlyKeyDown = (e: KeyboardEvent): void => {
    if (this.cameraMode !== "fly") return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const target = e.target as HTMLElement | null;
    if (target) {
      if (target.isContentEditable) return;
      if (
        target.closest(
          'input, textarea, select, [role="combobox"], [role="menuitem"], [role="option"], [role="listbox"]',
        )
      ) {
        return;
      }
      // If a non-text button is focused when Space is pressed outside pointer lock, let Space fly upward instead of re-clicking the button
      if (e.code === "Space" && target.closest("button")) {
        (target as HTMLElement).blur?.();
      }
    }
    if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
    if (
      e.code === "KeyW" || e.code === "KeyA" || e.code === "KeyS" || e.code === "KeyD" ||
      e.code === "Space" || e.code === "ShiftLeft" || e.code === "ShiftRight"
    ) {
      if (e.code === "Space") e.preventDefault();
      // Native Minecraft double-tap W sprint detection (within 300ms, ignores key auto-repeat!)
      if (e.code === "KeyW" && !e.repeat && !this.heldFlyKeys.has("KeyW")) {
        const now = performance.now();
        if (now - this.lastWPressMs <= 300) {
          this.setFlySprinting(true);
          this.lastWPressMs = 0;
        } else {
          this.lastWPressMs = now;
        }
      }
      this.heldFlyKeys.add(e.code);
      this.requestRender();
    }
  };

  private readonly onFlyKeyUp = (e: KeyboardEvent): void => {
    if (e.code === "KeyW") {
      this.setFlySprinting(false);
    }
    if (this.heldFlyKeys.delete(e.code)) {
      this.requestRender();
    }
  };

  private readonly onWindowBlur = (): void => {
    this.setFlySprinting(false);
    this.lastWPressMs = 0;
    if (this.heldFlyKeys.size > 0) {
      this.heldFlyKeys.clear();
    }
  };

  private readonly onPointerLockChange = (): void => {
    const locked = document.pointerLockElement === this.canvas;
    if (locked !== this.pointerLocked) {
      this.pointerLocked = locked;
      if (!locked) {
        this.heldFlyKeys.clear();
        this.setFlySprinting(false);
        this.lastWPressMs = 0;
      }
      this.callbacks.onFlyPointerLockChange?.(locked);
      this.requestRender();
    }
  };

  private readonly onContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
  };

  private bindInputEvents(): void {
    this.canvas.addEventListener("pointerdown", this.onPointerDown);
    this.canvas.addEventListener("pointermove", this.onPointerMove);
    this.canvas.addEventListener("pointerup", this.onPointerUp);
    this.canvas.addEventListener("wheel", this.onWheel, { passive: false });
    this.canvas.addEventListener("contextmenu", this.onContextMenu);
    window.addEventListener("keydown", this.onFlyKeyDown);
    window.addEventListener("keyup", this.onFlyKeyUp);
    window.addEventListener("blur", this.onWindowBlur);
    document.addEventListener("pointerlockchange", this.onPointerLockChange);
  }

  dispose(): void {
    this.disposed = true;
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    this.canvas.removeEventListener("pointerdown", this.onPointerDown);
    this.canvas.removeEventListener("pointermove", this.onPointerMove);
    this.canvas.removeEventListener("pointerup", this.onPointerUp);
    this.canvas.removeEventListener("wheel", this.onWheel);
    this.canvas.removeEventListener("contextmenu", this.onContextMenu);
    window.removeEventListener("keydown", this.onFlyKeyDown);
    window.removeEventListener("keyup", this.onFlyKeyUp);
    window.removeEventListener("blur", this.onWindowBlur);
    document.removeEventListener("pointerlockchange", this.onPointerLockChange);
    if (document.pointerLockElement === this.canvas) {
      document.exitPointerLock?.();
    }
    if (this.baseSlot) this.disposeSlot(this.baseSlot);
    if (this.currentSlot) this.disposeSlot(this.currentSlot);
    this.clearChunkMeshes();
    if (this.sharedChunkAtlasTex) {
      this.gl.deleteTexture(this.sharedChunkAtlasTex);
      this.sharedChunkAtlasTex = null;
      this.sharedChunkAtlasKey = "";
    }
    this.gl.deleteVertexArray(this.dynLineVao);
    this.gl.deleteVertexArray(this.skyVao);
    this.gl.deleteBuffer(this.dynLinePosBuf);
    this.gl.deleteBuffer(this.dynLineColBuf);
    this.gl.deleteProgram(this.voxelProg);
    this.gl.deleteProgram(this.lineProg);
    this.gl.deleteProgram(this.skyProg);
  }
}
