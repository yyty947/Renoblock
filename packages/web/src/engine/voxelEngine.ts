import type { Bounds3, Vec3, ZoneIntentRule } from "@renoblock/contracts";
import {
  DEFAULT_DAY_BG,
  DEFAULT_LIGHT_STUDIO_BG,
  DEFAULT_NIGHT_BG,
  isOccupancyBitSet,
  OVERLAY_LINE_FRAGMENT_SHADER,
  OVERLAY_LINE_VERTEX_SHADER,
  pickVoxelDDA,
  VOXEL_FRAGMENT_SHADER,
  VOXEL_VERTEX_SHADER,
  type DecodedBinaryScene,
  type DecodedGpuLines,
  type DecodedGpuMesh,
  type PickHit,
} from "@renoblock/render/browser";
import { easeOutCubic, lerp, lerpRgb, mat4Invert, mat4LookAt, mat4Mul, mat4Perspective, unprojectRay } from "./math.js";

export type ViewportToolMode = "browse" | "box" | "eyedropper";

export interface ViewportRenderSettings {
  readonly colorMode: "light" | "dark";
  readonly reducedMotion: boolean;
  readonly toolMode: ViewportToolMode;
  readonly showBaseOnly: boolean;
  readonly curtainEnabled: boolean;
  readonly curtainRatio: number; // 0..1
  readonly diffEnabled: boolean;
  readonly nightMixTarget: number; // 0..1
  readonly showLocks: boolean;
  readonly showDarkSpots: boolean;
  readonly showEntities: boolean;
  readonly clipMin: Vec3;
  readonly clipMax: Vec3; // inclusive voxel max
  readonly zoneRules: readonly ZoneIntentRule[];
  readonly hoveredRuleId: string | null;
  readonly selectedRuleId: string | null;
  readonly boxCornerA: Vec3 | null;
  readonly boxDraft: Bounds3 | null;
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

function pushBoxWireframe(
  outPos: number[],
  outCol: number[],
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
  rgba: readonly [number, number, number, number],
): void {
  const edges: readonly [number, number, number, number, number, number][] = [
    [minX, minY, minZ, maxX, minY, minZ],
    [maxX, minY, minZ, maxX, minY, maxZ],
    [maxX, minY, maxZ, minX, minY, maxZ],
    [minX, minY, maxZ, minX, minY, minZ],
    [minX, maxY, minZ, maxX, maxY, minZ],
    [maxX, maxY, minZ, maxX, maxY, maxZ],
    [maxX, maxY, maxZ, minX, maxY, maxZ],
    [minX, maxY, maxZ, minX, maxY, minZ],
    [minX, minY, minZ, minX, maxY, minZ],
    [maxX, minY, minZ, maxX, maxY, minZ],
    [maxX, minY, maxZ, maxX, maxY, maxZ],
    [minX, minY, maxZ, minX, maxY, maxZ],
  ];
  for (const [x0, y0, z0, x1, y1, z1] of edges) {
    outPos.push(x0, y0, z0, x1, y1, z1);
    outCol.push(rgba[0], rgba[1], rgba[2], rgba[3], rgba[0], rgba[1], rgba[2], rgba[3]);
  }
}

function ruleWireColor(intensity: ZoneIntentRule["intensity"], emphasized: boolean): readonly [number, number, number, number] {
  const a = emphasized ? 1.0 : 0.85;
  switch (intensity) {
    case "locked":
      return [0.95, 0.24, 0.28, a];
    case "reskin":
      return [0.22, 0.56, 0.96, a];
    case "light_remodel":
      return [0.10, 0.72, 0.68, a];
    case "deep_rebuild":
      return [0.96, 0.64, 0.14, a];
  }
}

export class VoxelViewportEngine {
  private readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext;
  private readonly callbacks: VoxelViewportCallbacks;

  private readonly voxelProg: WebGLProgram;
  private readonly lineProg: WebGLProgram;
  private readonly uMvp: WebGLUniformLocation | null;
  private readonly uOffset: WebGLUniformLocation | null;
  private readonly uAtlas: WebGLUniformLocation | null;
  private readonly uAlphaCutoff: WebGLUniformLocation | null;
  private readonly uNightMix: WebGLUniformLocation | null;
  private readonly uDiffDim: WebGLUniformLocation | null;
  private readonly uClipMin: WebGLUniformLocation | null;
  private readonly uClipMax: WebGLUniformLocation | null;

  private readonly uLineMvp: WebGLUniformLocation | null;
  private readonly uLineOffset: WebGLUniformLocation | null;
  private readonly uLineClipMin: WebGLUniformLocation | null;
  private readonly uLineClipMax: WebGLUniformLocation | null;

  private readonly dynLineVao: WebGLVertexArrayObject;
  private readonly dynLinePosBuf: WebGLBuffer;
  private readonly dynLineColBuf: WebGLBuffer;

  private baseSlot: SceneGpuSlot | null = null;
  private currentSlot: SceneGpuSlot | null = null;

  private settings: ViewportRenderSettings;
  private cam: CameraState = { target: { x: 8, y: 6, z: 8 }, yaw: Math.PI * 0.25, pitch: 0.52, distance: 42 };
  private camAnim: CameraAnim | null = null;
  private pulse: PulseHighlight | null = null;
  private hoverHit: PickHit | null = null;

  private animNightMix = 0;
  private animDiffMix = 0;
  private lastFrameMs = 0;
  private rafId: number | null = null;
  private dirty = true;
  private disposed = false;
  private hasFittedOnce = false;

  private dragMode: "none" | "orbit" | "pan" = "none";
  private dragStartX = 0;
  private dragStartY = 0;
  private dragLastX = 0;
  private dragLastY = 0;
  private dragMoved = false;

  private readonly resizeObserver: ResizeObserver;
  private lastMvp: Float32Array = new Float32Array(16);

  constructor(canvas: HTMLCanvasElement, initialSettings: ViewportRenderSettings, callbacks: VoxelViewportCallbacks = {}) {
    this.canvas = canvas;
    this.settings = initialSettings;
    this.callbacks = callbacks;
    this.animNightMix = initialSettings.nightMixTarget;
    this.animDiffMix = initialSettings.diffEnabled ? 1 : 0;

    const gl = canvas.getContext("webgl2", {
      antialias: true,
      alpha: false,
      depth: true,
      preserveDrawingBuffer: true,
      powerPreference: "high-performance",
    });
    if (!gl) throw new Error("浏览器不支持 WebGL2，无法初始化 3D 视口。");
    this.gl = gl;

    this.voxelProg = linkProgram(gl, VOXEL_VERTEX_SHADER, VOXEL_FRAGMENT_SHADER);
    this.lineProg = linkProgram(gl, OVERLAY_LINE_VERTEX_SHADER, OVERLAY_LINE_FRAGMENT_SHADER);

    this.uMvp = gl.getUniformLocation(this.voxelProg, "uMvp");
    this.uOffset = gl.getUniformLocation(this.voxelProg, "uOffset");
    this.uAtlas = gl.getUniformLocation(this.voxelProg, "uAtlas");
    this.uAlphaCutoff = gl.getUniformLocation(this.voxelProg, "uAlphaCutoff");
    this.uNightMix = gl.getUniformLocation(this.voxelProg, "uNightMix");
    this.uDiffDim = gl.getUniformLocation(this.voxelProg, "uDiffDim");
    this.uClipMin = gl.getUniformLocation(this.voxelProg, "uClipMin");
    this.uClipMax = gl.getUniformLocation(this.voxelProg, "uClipMax");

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
    this.settings = next;
    if (next.reducedMotion) {
      this.animNightMix = next.nightMixTarget;
      this.animDiffMix = next.diffEnabled ? 1 : 0;
    }
    this.requestRender();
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

  resetCameraView(): void {
    this.fitCameraToBase(true);
  }

  setCameraPreset(preset: "isoSE" | "isoNW" | "isoNE" | "isoSW" | "top"): void {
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

  flyToPoint(pos: Vec3, highlightRadius = 1): void {
    const bounds: Bounds3 = {
      min: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
      max: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
    };
    this.flyToBounds(bounds, Math.max(10, highlightRadius * 12));
  }

  flyToBounds(bounds: Bounds3, overrideDist?: number): void {
    const cx = (bounds.min.x + bounds.max.x + 1) * 0.5;
    const cy = (bounds.min.y + bounds.max.y + 1) * 0.5;
    const cz = (bounds.min.z + bounds.max.z + 1) * 0.5;
    const dx = bounds.max.x - bounds.min.x + 1;
    const dy = bounds.max.y - bounds.min.y + 1;
    const dz = bounds.max.z - bounds.min.z + 1;
    const dist = overrideDist ?? Math.max(10, Math.hypot(dx, dy, dz) * 1.55);
    this.pulse = { bounds, startMs: performance.now(), durationMs: 2200 };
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
      durationMs: 420,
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

  private uploadSlot(scene: DecodedBinaryScene, atlasBitmap: ImageBitmap): SceneGpuSlot {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlasBitmap);
    gl.bindTexture(gl.TEXTURE_2D, null);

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
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.floor(this.canvas.clientWidth * dpr));
    const h = Math.max(1, Math.floor(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.requestRender();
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

    const nightDelta = this.settings.nightMixTarget - this.animNightMix;
    if (Math.abs(nightDelta) > 0.002) {
      this.animNightMix += nightDelta * Math.min(1, dt * 8.5);
      keepAnimating = true;
      this.dirty = true;
    } else {
      this.animNightMix = this.settings.nightMixTarget;
    }

    const diffTarget = this.settings.diffEnabled ? 1 : 0;
    const diffDelta = diffTarget - this.animDiffMix;
    if (Math.abs(diffDelta) > 0.002) {
      this.animDiffMix += diffDelta * Math.min(1, dt * 10);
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
        this.dirty = true;
      }
    }

    if (this.dirty) {
      this.dirty = false;
      this.renderFrame(nowMs);
    }

    if (keepAnimating && !this.disposed) {
      this.rafId = requestAnimationFrame(this.tick);
    }
  };

  private computeEye(): Vec3 {
    const cp = Math.cos(this.cam.pitch);
    return {
      x: this.cam.target.x + Math.sin(this.cam.yaw) * cp * this.cam.distance,
      y: this.cam.target.y + Math.sin(this.cam.pitch) * this.cam.distance,
      z: this.cam.target.z + Math.cos(this.cam.yaw) * cp * this.cam.distance,
    };
  }

  private renderSlot(slot: SceneGpuSlot, mvp: Float32Array, allowDiff: boolean): void {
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

    gl.useProgram(this.voxelProg);
    gl.uniformMatrix4fv(this.uMvp, false, mvp);
    gl.uniform1i(this.uAtlas, 0);
    gl.uniform1f(this.uNightMix, this.animNightMix);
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

    // Pass 1: Opaque geometry
    gl.uniform3f(this.uOffset, offX, offY, offZ);
    gl.uniform1f(this.uAlphaCutoff, 0.5);
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    drawMeshTwoPass(slot.opaque, h.opaqueUnchangedIdxCount);

    // Pass 2: Transparent geometry (water/glass)
    gl.uniform1f(this.uAlphaCutoff, 0.01);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    drawMeshTwoPass(slot.transparent, h.transparentUnchangedIdxCount);

    // Pass 3: Detached overlays (zero re-mesh 0ms toggles!)
    gl.uniform2f(this.uDiffDim, 0, 0);
    if (this.settings.showLocks && slot.locks && slot.locks.indexCount > 0) {
      // Locks ALWAYS anchored in baseIr space (uOffset = [0,0,0])!
      gl.uniform3f(this.uOffset, 0, 0, 0);
      gl.bindVertexArray(slot.locks.vao);
      gl.drawElements(gl.TRIANGLES, slot.locks.indexCount, gl.UNSIGNED_INT, 0);
    }
    if (this.settings.showEntities && slot.entities && slot.entities.indexCount > 0) {
      gl.uniform3f(this.uOffset, offX, offY, offZ);
      gl.bindVertexArray(slot.entities.vao);
      gl.drawElements(gl.TRIANGLES, slot.entities.indexCount, gl.UNSIGNED_INT, 0);
    }
    if (this.settings.showDarkSpots && slot.darkQuads && slot.darkQuads.indexCount > 0) {
      gl.uniform3f(this.uOffset, offX, offY, offZ);
      gl.bindVertexArray(slot.darkQuads.vao);
      gl.drawElements(gl.TRIANGLES, slot.darkQuads.indexCount, gl.UNSIGNED_INT, 0);
    }
    if (allowDiff && this.animDiffMix > 0.05 && slot.diffRemoved && slot.diffRemoved.indexCount > 0) {
      gl.uniform3f(this.uOffset, 0, 0, 0);
      gl.bindVertexArray(slot.diffRemoved.vao);
      gl.drawElements(gl.TRIANGLES, slot.diffRemoved.indexCount, gl.UNSIGNED_INT, 0);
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

    gl.depthMask(true);
    gl.bindVertexArray(null);
  }

  private renderDynamicWireframes(mvp: Float32Array, nowMs: number): void {
    const pos: number[] = [];
    const col: number[] = [];

    // Subtle ground footprint border for spatial orientation
    const refSlot = this.baseSlot ?? this.currentSlot;
    if (refSlot) {
      const bs = refSlot.scene.header.baseSize;
      const gridAlpha = this.settings.colorMode === "light" && this.animNightMix < 0.5 ? 0.25 : 0.18;
      const gCol: readonly [number, number, number, number] =
        this.settings.colorMode === "light" && this.animNightMix < 0.5
          ? [0.16, 0.28, 0.38, gridAlpha]
          : [0.60, 0.78, 0.92, gridAlpha];
      // Base footprint rectangle at y=0
      pos.push(
        0, 0.01, 0, bs.x, 0.01, 0,
        bs.x, 0.01, 0, bs.x, 0.01, bs.z,
        bs.x, 0.01, bs.z, 0, 0.01, bs.z,
        0, 0.01, bs.z, 0, 0.01, 0,
      );
      for (let k = 0; k < 8; k++) col.push(gCol[0], gCol[1], gCol[2], gCol[3]);
    }

    // Registered ZoneIntentRule boxes
    for (const r of this.settings.zoneRules) {
      if (!r.bounds) continue;
      const emph = r.id === this.settings.hoveredRuleId || r.id === this.settings.selectedRuleId;
      const pad = emph ? 0.07 : 0.03;
      pushBoxWireframe(
        pos,
        col,
        r.bounds.min.x - pad,
        r.bounds.min.y - pad,
        r.bounds.min.z - pad,
        r.bounds.max.x + 1 + pad,
        r.bounds.max.y + 1 + pad,
        r.bounds.max.z + 1 + pad,
        ruleWireColor(r.intensity, emph),
      );
    }

    // Active 3D box selection draft or live 2-corner preview
    if (this.settings.boxDraft) {
      const b = this.settings.boxDraft;
      pushBoxWireframe(pos, col, b.min.x - 0.05, b.min.y - 0.05, b.min.z - 0.05, b.max.x + 1.05, b.max.y + 1.05, b.max.z + 1.05, [0.08, 0.88, 0.82, 1]);
    } else if (this.settings.boxCornerA) {
      const a = this.settings.boxCornerA;
      const b = this.hoverHit?.baseCoord ?? a;
      pushBoxWireframe(
        pos,
        col,
        Math.min(a.x, b.x) - 0.05,
        Math.min(a.y, b.y) - 0.05,
        Math.min(a.z, b.z) - 0.05,
        Math.max(a.x, b.x) + 1.05,
        Math.max(a.y, b.y) + 1.05,
        Math.max(a.z, b.z) + 1.05,
        [0.08, 0.88, 0.82, 0.95],
      );
    }

    // Picked voxel outline
    if (this.settings.pickedBlock) {
      const p = this.settings.pickedBlock;
      pushBoxWireframe(pos, col, p.x - 0.03, p.y - 0.03, p.z - 0.03, p.x + 1.03, p.y + 1.03, p.z + 1.03, [0.15, 0.82, 0.98, 1]);
    }

    // Hover outline in box / eyedropper mode
    if (this.hoverHit && this.settings.toolMode !== "browse") {
      const h = this.hoverHit.baseCoord;
      const hCol: readonly [number, number, number, number] =
        this.settings.toolMode === "eyedropper" ? [0.98, 0.42, 0.24, 0.95] : [0.22, 0.94, 0.84, 0.9];
      pushBoxWireframe(pos, col, h.x - 0.02, h.y - 0.02, h.z - 0.02, h.x + 1.02, h.y + 1.02, h.z + 1.02, hCol);
    }

    // Animated pulse highlight when flying to audit issue / dark spot
    if (this.pulse) {
      const t = (nowMs - this.pulse.startMs) / this.pulse.durationMs;
      const wave = 0.5 + 0.5 * Math.sin(t * Math.PI * 6);
      const pad = 0.06 + wave * 0.14;
      const fade = Math.max(0, 1 - t * 0.65);
      const b = this.pulse.bounds;
      pushBoxWireframe(
        pos,
        col,
        b.min.x - pad,
        b.min.y - pad,
        b.min.z - pad,
        b.max.x + 1 + pad,
        b.max.y + 1 + pad,
        b.max.z + 1 + pad,
        [1.0, 0.36, 0.20, fade],
      );
    }

    if (pos.length === 0) return;
    const gl = this.gl;
    gl.useProgram(this.lineProg);
    gl.uniformMatrix4fv(this.uLineMvp, false, mvp);
    gl.uniform3f(this.uLineOffset, 0, 0, 0);
    gl.uniform3f(this.uLineClipMin, -1e6, -1e6, -1e6);
    gl.uniform3f(this.uLineClipMax, 1e6, 1e6, 1e6);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);

    gl.bindVertexArray(this.dynLineVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dynLinePosBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(pos), gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dynLineColBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(col), gl.DYNAMIC_DRAW);
    gl.drawArrays(gl.LINES, 0, pos.length / 3);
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

    const dayBg = this.settings.colorMode === "light" ? DEFAULT_LIGHT_STUDIO_BG : DEFAULT_DAY_BG;
    const bg = lerpRgb(dayBg, DEFAULT_NIGHT_BG, this.animNightMix);
    gl.clearColor(bg[0], bg[1], bg[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    const eye = this.computeEye();
    const proj = mat4Perspective((46 * Math.PI) / 180, w / Math.max(1, h), 0.25, 2500);
    const view = mat4LookAt(eye, this.cam.target);
    const mvp = mat4Mul(proj, view);
    this.lastMvp = mvp;

    const canCurtain = this.settings.curtainEnabled && this.baseSlot !== null && this.currentSlot !== null;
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

    this.renderDynamicWireframes(mvp, nowMs);
  }

  private pickAtClientPos(clientX: number, clientY: number): { hit: PickHit; side: "base" | "current" } | null {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const relX = (clientX - rect.left) / rect.width;
    const relY = (clientY - rect.top) / rect.height;
    const ndcX = relX * 2 - 1;
    const ndcY = 1 - relY * 2;
    const invMvp = mat4Invert(this.lastMvp);
    if (!invMvp) return null;

    const canCurtain = this.settings.curtainEnabled && this.baseSlot !== null && this.currentSlot !== null;
    const useBase = canCurtain
      ? relX < this.settings.curtainRatio
      : this.settings.showBaseOnly || this.currentSlot === null;
    const slot = useBase ? (this.baseSlot ?? this.currentSlot) : (this.currentSlot ?? this.baseSlot);
    if (!slot) return null;

    const ray = unprojectRay(invMvp, ndcX, ndcY);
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
    if (!hit) return null;
    return { hit, side: useBase ? "base" : "current" };
  }

  private readonly onPointerDown = (e: PointerEvent): void => {
    this.camAnim = null;
    this.dragStartX = this.dragLastX = e.clientX;
    this.dragStartY = this.dragLastY = e.clientY;
    this.dragMoved = false;
    if (e.button === 2 || e.button === 1 || (e.button === 0 && e.shiftKey)) {
      this.dragMode = "pan";
    } else if (e.button === 0) {
      this.dragMode = "orbit";
    }
    this.canvas.setPointerCapture(e.pointerId);
  };

  private readonly onPointerMove = (e: PointerEvent): void => {
    if (this.dragMode !== "none") {
      const dx = e.clientX - this.dragLastX;
      const dy = e.clientY - this.dragLastY;
      this.dragLastX = e.clientX;
      this.dragLastY = e.clientY;
      if (Math.hypot(e.clientX - this.dragStartX, e.clientY - this.dragStartY) > 4) {
        this.dragMoved = true;
      }
      if (this.dragMode === "orbit") {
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

    if (this.settings.toolMode !== "browse") {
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
    const wasLeft = e.button === 0 && !e.shiftKey;
    this.dragMode = "none";
    if (this.canvas.hasPointerCapture(e.pointerId)) {
      this.canvas.releasePointerCapture(e.pointerId);
    }
    if (!wasMoved && wasLeft) {
      const picked = this.pickAtClientPos(e.clientX, e.clientY);
      if (picked) {
        this.callbacks.onVoxelClick?.(picked.hit, picked.side);
      }
    }
  };

  private readonly onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    this.camAnim = null;
    const factor = Math.exp(e.deltaY * 0.0011);
    this.cam.distance = Math.max(3, Math.min(520, this.cam.distance * factor));
    this.requestRender();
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
    if (this.baseSlot) this.disposeSlot(this.baseSlot);
    if (this.currentSlot) this.disposeSlot(this.currentSlot);
    this.gl.deleteVertexArray(this.dynLineVao);
    this.gl.deleteBuffer(this.dynLinePosBuf);
    this.gl.deleteBuffer(this.dynLineColBuf);
    this.gl.deleteProgram(this.voxelProg);
    this.gl.deleteProgram(this.lineProg);
  }
}
