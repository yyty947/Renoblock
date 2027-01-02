import {
  parseChunkKey,
  WORLD_MAP_ELIG_EMPTY,
  WORLD_MAP_ELIG_GREEN,
  WORLD_MAP_EMPTY_HEIGHT,
  WORLD_MAP_TILE_SIZE,
  type ChunkCoord,
  type ChunkScopeIsland,
  type DimensionChunkWorkScope,
  type DimensionId,
  type ProjectId,
  type WorldMapHeaderRegionEntry,
  type WorldMapOverviewSummary,
  type WorldMapRenderMode,
  type WorldMapTileData,
  type WorldMapZoomLevel,
  type WorldWindowSessionRef,
} from "@renoblock/contracts";
import {
  WORLD_MAP_HEADER_FRAGMENT_SHADER,
  WORLD_MAP_HEADER_UNIFORMS,
  WORLD_MAP_HEADER_VERTEX_SHADER,
  WORLD_MAP_TILE_FRAGMENT_SHADER,
  WORLD_MAP_TILE_UNIFORMS,
  WORLD_MAP_TILE_VERTEX_SHADER,
  type WorldMapTopAtlasData,
} from "@renoblock/render/browser";
import { renoblockApi } from "../client/api.js";
import { easeOutCubic, lerp, lerpRgb } from "./math.js";

export type WorldMapToolMode = "browse" | "add" | "erase";

export interface WorldMapCameraState {
  readonly centerX: number;
  readonly centerZ: number;
  readonly pxPerBlock: number;
}

export interface WorldMapDragSelection {
  readonly mode: "add" | "erase";
  readonly minCx: number;
  readonly maxCx: number;
  readonly minCz: number;
  readonly maxCz: number;
}

export interface WorldMapBoundsXZ {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly label?: string;
}

export interface WorldMapEngineSettings {
  readonly projectId: ProjectId;
  readonly dimensionId: DimensionId;
  readonly mode: WorldMapRenderMode;
  readonly cutY: number;
  readonly includeUncommitted: boolean;
  readonly showEligibility: boolean;
  readonly colorMode: "light" | "dark";
  readonly reducedMotion: boolean;
  readonly dprScale: number;
  readonly nightMixTarget: number;
  readonly nightTemp: number;
  readonly smoothDayLight: boolean;
  readonly toolMode: WorldMapToolMode;
  readonly tileRevisionTick: number;
  readonly packRevisionTick: number;
}

export interface WorldMapOverlayState {
  readonly overview: WorldMapOverviewSummary | null;
  readonly dimScope: DimensionChunkWorkScope | null;
  readonly islands: readonly ChunkScopeIsland[];
  readonly activeWindow: WorldWindowSessionRef | null;
  readonly dragSelection: WorldMapDragSelection | null;
  readonly hoverChunk: ChunkCoord | null;
}

export interface WorldMapEngineCallbacks {
  readonly onCameraChange?: (cam: WorldMapCameraState) => void;
  readonly onLoadingCountChange?: (inFlight: number) => void;
}

interface RegionGpuEntry {
  readonly rx: number;
  readonly rz: number;
  readonly populatedCount: number;
  readonly bitmap128: Uint8Array;
  readonly presenceTex: WebGLTexture;
}

interface TileGpuEntry {
  readonly key: string;
  readonly queryPrefix: string;
  readonly zoomLevel: WorldMapZoomLevel;
  readonly tileX: number;
  readonly tileZ: number;
  readonly tileSize: number;
  readonly eligibilityGridSize: number;
  readonly eligibilityGrid: Uint8Array;
  readonly surfaceHeight?: Int16Array;
  readonly colorTex: WebGLTexture;
  readonly heightTex: WebGLTexture;
  readonly lightTex: WebGLTexture;
  readonly topMetaTex: WebGLTexture | null;
  readonly eligTex: WebGLTexture;
}

interface ActiveTileStream {
  readonly controller: AbortController;
  readonly prefix: string;
  readonly zoom: WorldMapZoomLevel;
  readonly generation: number;
  readonly pendingKeys: Set<string>;
  readonly pendingCoords: Map<string, { readonly tileX: number; readonly tileZ: number }>;
}

interface FlyAnimState {
  readonly startMs: number;
  readonly durationMs: number;
  readonly fromX: number;
  readonly fromZ: number;
  readonly fromPx: number;
  readonly toX: number;
  readonly toZ: number;
  readonly toPx: number;
}

const MIN_PX_PER_BLOCK = 0.015;
const MAX_PX_PER_BLOCK = 32;
const HEADER_ONLY_MAX_PHYSICAL_PX = 0.02;
const MAX_CACHED_TILES = 528;
const ZOOM_BUCKET_SOFT_CAPS: Readonly<Record<WorldMapZoomLevel, number>> = {
  1: 256,
  2: 128,
  4: 64,
  8: 48,
  16: 32,
};
const MAX_POOLED_TEXTURES_PER_KIND = 64;
const MAX_CONCURRENT_STREAMS = 3;
const MAX_TILES_PER_STREAM = 128;
const STREAM_DEBOUNCE_MS = 100;
const LOADING_COUNT_THROTTLE_MS = 100;
const PROPOSAL_PULSE_INTERVAL_MS = 85;
const FAILED_TILE_RETRY_MS = 5000;

const LIGHT_DAY_BG: readonly [number, number, number] = [0.855, 0.89, 0.925];
const DARK_DAY_BG: readonly [number, number, number] = [0.106, 0.118, 0.137];
const NIGHT_BG: readonly [number, number, number] = [0.051, 0.075, 0.122];

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Aligns 2D LOD tier thresholds 1:1 with `Querz/mcaselector` using physical screen pixels per block
 * (`pxPerBlock * currentDpr`) so HiDPI displays (150%/200%) stay crisp instead of stretching coarse tiles.
 * Unlocks full-world `zoom = 16` (`4096x4096` blocks = `8x8` regions/tile) down to `0.02` physical px/block;
 * returns `null` at `<= 0.02` physical px/block (Header-Only mode: Pass-1 silhouettes + cached tiles, zero decode requests).
 */
function chooseZoomLevel(physicalPxPerBlock: number): WorldMapZoomLevel | null {
  if (physicalPxPerBlock > 0.5) return 1;
  if (physicalPxPerBlock > 0.25) return 2;
  if (physicalPxPerBlock > 0.125) return 4;
  if (physicalPxPerBlock > 0.0625) return 8;
  if (physicalPxPerBlock > HEADER_ONLY_MAX_PHYSICAL_PX) return 16;
  return null;
}

function decodeBase64To128(b64: string): Uint8Array {
  const out = new Uint8Array(128);
  if (!b64) return out;
  try {
    const raw = atob(b64);
    const len = Math.min(128, raw.length);
    for (let i = 0; i < len; i++) {
      out[i] = raw.charCodeAt(i) & 0xff;
    }
  } catch {
    // Ignore malformed base64
  }
  return out;
}

function isBitmapBitSet(bitmap128: Uint8Array, lx: number, lz: number): boolean {
  if (lx < 0 || lx > 31 || lz < 0 || lz > 31) return false;
  const slotIdx = lx + lz * 32;
  const byteIdx = slotIdx >>> 3;
  return ((bitmap128[byteIdx] ?? 0) & (1 << (slotIdx & 7))) !== 0;
}

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error("Failed to allocate WebGL2 shader");
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) ?? "unknown shader compile error";
    gl.deleteShader(sh);
    throw new Error(`WebGL2 2D shader compile error: ${log}`);
  }
  return sh;
}

function createProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    throw new Error("Failed to allocate WebGL2 program");
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) ?? "unknown link error";
    gl.deleteProgram(prog);
    throw new Error(`WebGL2 2D program link error: ${log}`);
  }
  return prog;
}

export class WorldMapEngine {
  private readonly glCanvas: HTMLCanvasElement;
  private readonly overlayCanvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext;
  private readonly ctx2d: CanvasRenderingContext2D;
  private readonly callbacks: WorldMapEngineCallbacks;

  private readonly headerProg: WebGLProgram;
  private readonly tileProg: WebGLProgram;
  private readonly quadVao: WebGLVertexArrayObject;
  private readonly quadVbo: WebGLBuffer;

  private readonly hdrLoc: {
    rectNdc: WebGLUniformLocation | null;
    presenceTex: WebGLUniformLocation | null;
    nightMix: WebGLUniformLocation | null;
    showGrid: WebGLUniformLocation | null;
    pxPerChunk: WebGLUniformLocation | null;
  };

  private readonly tileLoc: {
    rectNdc: WebGLUniformLocation | null;
    colorTex: WebGLUniformLocation | null;
    heightTex: WebGLUniformLocation | null;
    lightTex: WebGLUniformLocation | null;
    topTexMeta: WebGLUniformLocation | null;
    topTexArray: WebGLUniformLocation | null;
    eligTex: WebGLUniformLocation | null;
    tileSize: WebGLUniformLocation | null;
    zoomLevel: WebGLUniformLocation | null;
    pxPerBlock: WebGLUniformLocation | null;
    hasTopAtlas: WebGLUniformLocation | null;
    nightMix: WebGLUniformLocation | null;
    nightTemp: WebGLUniformLocation | null;
    dayLightMix: WebGLUniformLocation | null;
    dimensionHasSkyLight: WebGLUniformLocation | null;
    showEligibility: WebGLUniformLocation | null;
    overlayMode: WebGLUniformLocation | null;
  };

  private readonly dummyTopMetaTex: WebGLTexture;
  private readonly dummyTopAtlasTex: WebGLTexture;
  private topAtlasTex: WebGLTexture | null = null;
  private hasTopAtlas = false;
  private topAtlasFetchKey = "";
  private topAtlasAbort: AbortController | null = null;

  private readonly regionTextures = new Map<string, RegionGpuEntry>();
  private regionOverviewKey = "";

  private readonly tileCache = new Map<string, TileGpuEntry>();
  private readonly failedTileUntil = new Map<string, number>();

  // Reusable 256x256 height staging buffer & pooled WebGL textures (recycled via texSubImage2D)
  private readonly heightScratch256 = new Int16Array(WORLD_MAP_TILE_SIZE * WORLD_MAP_TILE_SIZE * 2);
  private readonly freeColorTex256: WebGLTexture[] = [];
  private readonly freeHeightTex256: WebGLTexture[] = [];
  private readonly freeLightTex256: WebGLTexture[] = [];
  private readonly freeTopMetaTex256: WebGLTexture[] = [];
  private readonly freeEligTex16: WebGLTexture[] = [];

  // Incremental multi-stream & viewport-generation debounce state (max 3 concurrent same-zoom streams)
  private viewportGeneration = 0;
  private readonly activeStreams = new Set<ActiveTileStream>();
  private activeStreamPrefix = "";
  private activeStreamZoom: WorldMapZoomLevel | null = null;
  private lastStreamPrefix = "";
  private lastStreamZoom: WorldMapZoomLevel | null = null;
  private deferredStreamPending = false;
  private streamDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private failedRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private failedRetryAtMs = Infinity;
  private pendingImmediateStream = true;

  // Throttled loading-count callback (avoids React re-render storm on rapid tile arrivals)
  private lastEmittedLoadingCount = 0;
  private lastLoadingEmitMs = 0;
  private pendingLoadingCount: number | null = null;
  private loadingEmitTimer: ReturnType<typeof setTimeout> | null = null;

  // Dirty-gated WebGL redraw + ~12fps overlay-only pulse timer (zero 60fps idle GPU burn)
  private webglDirty = true;
  private proposalAnimTimer: ReturnType<typeof setTimeout> | null = null;
  private preview3dBox: WorldMapBoundsXZ | null = null;

  private settings: WorldMapEngineSettings;
  private overlay: WorldMapOverlayState;
  private camera: WorldMapCameraState;

  private viewCssW = 1;
  private viewCssH = 1;
  private currentDpr = 1;

  private animNightMix: number;
  private lastFrameMs = 0;
  private flyAnim: FlyAnimState | null = null;
  private rafId: number | null = null;
  private disposed = false;

  // Cached chunk sets rebuilt only when dimScope changes
  private lastScopeRef: DimensionChunkWorkScope | null = null;
  private playerChunkSet = new Set<string>();
  private playerChunkCoords: ChunkCoord[] = [];
  private aiChunkSet = new Set<string>();
  private aiChunkCoords: ChunkCoord[] = [];

  constructor(
    glCanvas: HTMLCanvasElement,
    overlayCanvas: HTMLCanvasElement,
    initialSettings: WorldMapEngineSettings,
    initialCamera: WorldMapCameraState,
    initialOverlay: WorldMapOverlayState,
    callbacks: WorldMapEngineCallbacks = {},
  ) {
    this.glCanvas = glCanvas;
    this.overlayCanvas = overlayCanvas;
    this.settings = initialSettings;
    this.camera = {
      centerX: initialCamera.centerX,
      centerZ: initialCamera.centerZ,
      pxPerBlock: clamp(initialCamera.pxPerBlock, MIN_PX_PER_BLOCK, MAX_PX_PER_BLOCK),
    };
    this.overlay = initialOverlay;
    this.callbacks = callbacks;
    this.animNightMix = initialSettings.nightMixTarget;

    const gl = glCanvas.getContext("webgl2", {
      antialias: false,
      alpha: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: "high-performance",
    });
    if (!gl) {
      throw new Error("浏览器未启用 WebGL2，无法渲染 2D 存档总览地图");
    }
    const ctx2d = overlayCanvas.getContext("2d");
    if (!ctx2d) {
      throw new Error("无法创建 2D 叠层画布上下文");
    }
    this.gl = gl;
    this.ctx2d = ctx2d;

    this.headerProg = createProgram(gl, WORLD_MAP_HEADER_VERTEX_SHADER, WORLD_MAP_HEADER_FRAGMENT_SHADER);
    this.tileProg = createProgram(gl, WORLD_MAP_TILE_VERTEX_SHADER, WORLD_MAP_TILE_FRAGMENT_SHADER);

    this.hdrLoc = {
      rectNdc: gl.getUniformLocation(this.headerProg, WORLD_MAP_HEADER_UNIFORMS.rectNdc),
      presenceTex: gl.getUniformLocation(this.headerProg, WORLD_MAP_HEADER_UNIFORMS.presenceTex),
      nightMix: gl.getUniformLocation(this.headerProg, WORLD_MAP_HEADER_UNIFORMS.nightMix),
      showGrid: gl.getUniformLocation(this.headerProg, WORLD_MAP_HEADER_UNIFORMS.showGrid),
      pxPerChunk: gl.getUniformLocation(this.headerProg, WORLD_MAP_HEADER_UNIFORMS.pxPerChunk),
    };

    this.tileLoc = {
      rectNdc: gl.getUniformLocation(this.tileProg, WORLD_MAP_TILE_UNIFORMS.rectNdc),
      colorTex: gl.getUniformLocation(this.tileProg, WORLD_MAP_TILE_UNIFORMS.colorTex),
      heightTex: gl.getUniformLocation(this.tileProg, WORLD_MAP_TILE_UNIFORMS.heightTex),
      lightTex: gl.getUniformLocation(this.tileProg, WORLD_MAP_TILE_UNIFORMS.lightTex),
      topTexMeta: gl.getUniformLocation(this.tileProg, WORLD_MAP_TILE_UNIFORMS.topTexMeta),
      topTexArray: gl.getUniformLocation(this.tileProg, WORLD_MAP_TILE_UNIFORMS.topTexArray),
      eligTex: gl.getUniformLocation(this.tileProg, WORLD_MAP_TILE_UNIFORMS.eligTex),
      tileSize: gl.getUniformLocation(this.tileProg, WORLD_MAP_TILE_UNIFORMS.tileSize),
      zoomLevel: gl.getUniformLocation(this.tileProg, WORLD_MAP_TILE_UNIFORMS.zoomLevel),
      pxPerBlock: gl.getUniformLocation(this.tileProg, WORLD_MAP_TILE_UNIFORMS.pxPerBlock),
      hasTopAtlas: gl.getUniformLocation(this.tileProg, WORLD_MAP_TILE_UNIFORMS.hasTopAtlas),
      nightMix: gl.getUniformLocation(this.tileProg, WORLD_MAP_TILE_UNIFORMS.nightMix),
      nightTemp: gl.getUniformLocation(this.tileProg, WORLD_MAP_TILE_UNIFORMS.nightTemp),
      dayLightMix: gl.getUniformLocation(this.tileProg, WORLD_MAP_TILE_UNIFORMS.dayLightMix),
      dimensionHasSkyLight: gl.getUniformLocation(this.tileProg, WORLD_MAP_TILE_UNIFORMS.dimensionHasSkyLight),
      showEligibility: gl.getUniformLocation(this.tileProg, WORLD_MAP_TILE_UNIFORMS.showEligibility),
      overlayMode: gl.getUniformLocation(this.tileProg, WORLD_MAP_TILE_UNIFORMS.overlayMode),
    };

    // Unit quad [0..1] x [0..1]
    const vao = gl.createVertexArray();
    const vbo = gl.createBuffer();
    if (!vao || !vbo) throw new Error("Failed to create 2D map quad buffers");
    this.quadVao = vao;
    this.quadVbo = vbo;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    // Dummy fallback textures so shader bindings are always complete
    this.dummyTopMetaTex = this.createR16UITexture(1, 1, new Uint16Array([0]));
    this.dummyTopAtlasTex = this.createDummy2DArrayTexture();

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    this.syncScopeCache(initialOverlay.dimScope);
    this.syncRegions(initialOverlay.overview);
    this.ensureTopAtlasLoaded();
    this.resize();
    this.requestRender();
  }

  private createR16UITexture(w: number, h: number, data: Uint16Array): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture();
    if (!tex) throw new Error("Failed to allocate R16UI texture");
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16UI, w, h, 0, gl.RED_INTEGER, gl.UNSIGNED_SHORT, data);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return tex;
  }

  private createR8UITexture(w: number, h: number, data: Uint8Array): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture();
    if (!tex) throw new Error("Failed to allocate R8UI texture");
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8UI, w, h, 0, gl.RED_INTEGER, gl.UNSIGNED_BYTE, data);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return tex;
  }

  private createDummy2DArrayTexture(): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture();
    if (!tex) throw new Error("Failed to allocate dummy TEXTURE_2D_ARRAY");
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage3D(
      gl.TEXTURE_2D_ARRAY,
      0,
      gl.RGBA8,
      1,
      1,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array([0, 0, 0, 0]),
    );
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    return tex;
  }

  private uploadTopAtlas(atlas: WorldMapTopAtlasData | null): void {
    const gl = this.gl;
    if (this.topAtlasTex) {
      gl.deleteTexture(this.topAtlasTex);
      this.topAtlasTex = null;
    }
    this.hasTopAtlas = false;
    if (!atlas || atlas.tileRes <= 0 || atlas.layerCount <= 1) {
      this.webglDirty = true;
      this.requestRender();
      return;
    }
    const maxLayers = Number(gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS)) || 256;
    const clampedLayers = Math.min(atlas.layerCount, maxLayers);
    if (clampedLayers <= 1) {
      this.webglDirty = true;
      this.requestRender();
      return;
    }
    const byteLen = clampedLayers * atlas.tileRes * atlas.tileRes * 4;
    const bytes =
      atlas.rgbaBytes.byteLength >= byteLen
        ? atlas.rgbaBytes.subarray(0, byteLen)
        : atlas.rgbaBytes;
    const actualLayers = Math.floor(bytes.byteLength / (atlas.tileRes * atlas.tileRes * 4));
    if (actualLayers <= 1) {
      this.requestRender();
      return;
    }
    const tex = gl.createTexture();
    if (!tex) return;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage3D(
      gl.TEXTURE_2D_ARRAY,
      0,
      gl.RGBA8,
      atlas.tileRes,
      atlas.tileRes,
      actualLayers,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      bytes.subarray(0, actualLayers * atlas.tileRes * atlas.tileRes * 4),
    );
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    this.topAtlasTex = tex;
    this.hasTopAtlas = true;
    this.webglDirty = true;
    this.requestRender();
  }

  private ensureTopAtlasLoaded(): void {
    const key = `${this.settings.projectId}|${this.settings.packRevisionTick}`;
    if (key === this.topAtlasFetchKey) return;
    this.topAtlasFetchKey = key;
    this.topAtlasAbort?.abort();
    const ctrl = new AbortController();
    this.topAtlasAbort = ctrl;
    void renoblockApi
      .fetchWorldMapTopAtlas(this.settings.projectId, ctrl.signal)
      .then((atlas) => {
        if (this.disposed || ctrl.signal.aborted || key !== this.topAtlasFetchKey) return;
        this.uploadTopAtlas(atlas);
      })
      .catch(() => {
        // Gracefully stay on flat shading if top-atlas is unavailable
      });
  }

  private syncRegions(overview: WorldMapOverviewSummary | null): boolean {
    const key = overview
      ? `${overview.worldId}|${overview.dimensionId}|${overview.totalRegions}|${overview.totalPopulatedChunks}|${overview.regions.length}`
      : "";
    if (key === this.regionOverviewKey) return false;
    this.regionOverviewKey = key;

    for (const entry of this.regionTextures.values()) {
      this.gl.deleteTexture(entry.presenceTex);
    }
    this.regionTextures.clear();
    this.webglDirty = true;
    this.pendingImmediateStream = true;
    if (!overview) return true;

    const expanded = new Uint8Array(1024);
    for (const reg of overview.regions) {
      if (reg.populatedCount <= 0) continue;
      const bitmap128 = decodeBase64To128(reg.slotBitmapBase64);
      for (let lz = 0; lz < 32; lz++) {
        const rowOff = lz * 32;
        for (let lx = 0; lx < 32; lx++) {
          expanded[rowOff + lx] = isBitmapBitSet(bitmap128, lx, lz) ? 1 : 0;
        }
      }
      const presenceTex = this.createR8UITexture(32, 32, expanded);
      this.regionTextures.set(`${reg.rx},${reg.rz}`, {
        rx: reg.rx,
        rz: reg.rz,
        populatedCount: reg.populatedCount,
        bitmap128,
        presenceTex,
      });
    }
    return true;
  }

  private syncScopeCache(scope: DimensionChunkWorkScope | null): void {
    if (scope === this.lastScopeRef) return;
    this.lastScopeRef = scope;
    this.playerChunkSet = new Set<string>();
    this.playerChunkCoords = [];
    this.aiChunkSet = new Set<string>();
    this.aiChunkCoords = [];
    if (!scope) return;
    for (const k of scope.playerChunks) {
      const c = parseChunkKey(k);
      if (c) {
        this.playerChunkSet.add(k);
        this.playerChunkCoords.push(c);
      }
    }
    for (const k of scope.aiAddedChunks) {
      const c = parseChunkKey(k);
      if (c) {
        this.aiChunkSet.add(k);
        this.aiChunkCoords.push(c);
      }
    }
  }

  updateSettings(next: WorldMapEngineSettings): void {
    const prev = this.settings;
    const prevPrefix = this.currentQueryPrefix();
    this.settings = next;
    const nextPrefix = this.currentQueryPrefix();

    if (next.reducedMotion) {
      this.animNightMix = next.nightMixTarget;
    }
    if (prev.projectId !== next.projectId || prev.tileRevisionTick !== next.tileRevisionTick) {
      this.clearAllTiles();
      this.pendingImmediateStream = true;
    } else if (prevPrefix !== nextPrefix) {
      this.abortAllStreams();
      const onlyCutYChanged =
        prev.projectId === next.projectId &&
        prev.dimensionId === next.dimensionId &&
        prev.mode === next.mode &&
        prev.includeUncommitted === next.includeUncommitted &&
        prev.tileRevisionTick === next.tileRevisionTick &&
        prev.cutY !== next.cutY;
      if (onlyCutYChanged) {
        this.scheduleDebouncedStream(STREAM_DEBOUNCE_MS);
      } else {
        this.clearStreamDebounce();
        this.pendingImmediateStream = true;
      }
    }
    if (prev.projectId !== next.projectId || prev.packRevisionTick !== next.packRevisionTick) {
      this.ensureTopAtlasLoaded();
    }
    const visualWebglChanged =
      prevPrefix !== nextPrefix ||
      prev.showEligibility !== next.showEligibility ||
      prev.colorMode !== next.colorMode ||
      prev.nightMixTarget !== next.nightMixTarget ||
      prev.nightTemp !== next.nightTemp ||
      prev.smoothDayLight !== next.smoothDayLight ||
      prev.dprScale !== next.dprScale;
    if (visualWebglChanged) {
      this.webglDirty = true;
    }
    if (prev.dprScale !== next.dprScale) {
      this.resize();
    }
    this.requestRender();
  }

  updateOverlay(next: WorldMapOverlayState): void {
    this.overlay = next;
    this.syncScopeCache(next.dimScope);
    this.syncRegions(next.overview);
    this.requestRender();
  }

  setPreview3dBox(boundsXZ: WorldMapBoundsXZ | null): void {
    this.preview3dBox = boundsXZ;
    this.requestRender();
  }

  setCamera(next: WorldMapCameraState, emit = true): void {
    this.flyAnim = null;
    this.clearStreamDebounce();
    this.camera = {
      centerX: Number.isFinite(next.centerX) ? next.centerX : 0,
      centerZ: Number.isFinite(next.centerZ) ? next.centerZ : 0,
      pxPerBlock: clamp(Number.isFinite(next.pxPerBlock) ? next.pxPerBlock : 1.0, MIN_PX_PER_BLOCK, MAX_PX_PER_BLOCK),
    };
    this.webglDirty = true;
    this.pendingImmediateStream = true;
    if (emit) this.callbacks.onCameraChange?.(this.camera);
    this.requestRender();
  }

  getCamera(): WorldMapCameraState {
    return this.camera;
  }

  panByScreenPixels(dxCss: number, dyCss: number): void {
    if (dxCss === 0 && dyCss === 0) return;
    this.flyAnim = null;
    this.camera = {
      centerX: this.camera.centerX - dxCss / this.camera.pxPerBlock,
      centerZ: this.camera.centerZ - dyCss / this.camera.pxPerBlock,
      pxPerBlock: this.camera.pxPerBlock,
    };
    this.webglDirty = true;
    this.scheduleDebouncedStream(STREAM_DEBOUNCE_MS);
    this.callbacks.onCameraChange?.(this.camera);
    this.requestRender();
  }

  zoomAtScreenPoint(factor: number, sxCss: number, syCss: number): void {
    this.flyAnim = null;
    const oldPx = this.camera.pxPerBlock;
    const nextPx = clamp(oldPx * factor, MIN_PX_PER_BLOCK, MAX_PX_PER_BLOCK);
    if (Math.abs(nextPx - oldPx) < 1e-6) return;
    const worldX = this.camera.centerX + (sxCss - this.viewCssW * 0.5) / oldPx;
    const worldZ = this.camera.centerZ + (syCss - this.viewCssH * 0.5) / oldPx;
    this.camera = {
      centerX: worldX - (sxCss - this.viewCssW * 0.5) / nextPx,
      centerZ: worldZ - (syCss - this.viewCssH * 0.5) / nextPx,
      pxPerBlock: nextPx,
    };
    this.webglDirty = true;
    // Immediately abort active streams if we crossed a LOD tier or entered Header-Only mode
    const nextZoom = chooseZoomLevel(nextPx * this.currentDpr);
    if (this.activeStreams.size > 0 && (nextZoom === null || nextZoom !== this.activeStreamZoom)) {
      this.abortAllStreams();
    }
    this.scheduleDebouncedStream(STREAM_DEBOUNCE_MS);
    this.callbacks.onCameraChange?.(this.camera);
    this.requestRender();
  }

  flyTo(worldX: number, worldZ: number, targetPxPerBlock?: number): void {
    const toPx = clamp(
      targetPxPerBlock !== undefined ? targetPxPerBlock : this.camera.pxPerBlock,
      MIN_PX_PER_BLOCK,
      MAX_PX_PER_BLOCK,
    );
    if (this.settings.reducedMotion) {
      this.setCamera({ centerX: worldX, centerZ: worldZ, pxPerBlock: toPx }, true);
      return;
    }
    this.clearStreamDebounce();
    const targetZoom = chooseZoomLevel(toPx * this.currentDpr);
    if (this.activeStreams.size > 0 && (targetZoom === null || targetZoom !== this.activeStreamZoom)) {
      this.abortAllStreams();
    }
    this.flyAnim = {
      startMs: performance.now(),
      durationMs: 360,
      fromX: this.camera.centerX,
      fromZ: this.camera.centerZ,
      fromPx: this.camera.pxPerBlock,
      toX: worldX,
      toZ: worldZ,
      toPx,
    };
    this.webglDirty = true;
    this.requestRender();
  }

  fitRegions(regions: readonly WorldMapHeaderRegionEntry[], fallbackFocus?: { readonly x: number; readonly z: number }): void {
    const populated = regions.filter((r) => r.populatedCount > 0);
    if (populated.length === 0) {
      this.flyTo(fallbackFocus?.x ?? 0, fallbackFocus?.z ?? 0, 1.0);
      return;
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const r of populated) {
      minX = Math.min(minX, r.rx * 512);
      maxX = Math.max(maxX, (r.rx + 1) * 512);
      minZ = Math.min(minZ, r.rz * 512);
      maxZ = Math.max(maxZ, (r.rz + 1) * 512);
    }
    const spanX = Math.max(256, maxX - minX);
    const spanZ = Math.max(256, maxZ - minZ);
    const padW = Math.max(240, this.viewCssW * 0.72);
    const padH = Math.max(200, this.viewCssH * 0.72);
    // Keep full-world fit strictly above the `zoom = 16` threshold (`> 0.02` physical px/block) so
    // giant worlds (e.g. 181+ regions) land in crisp full-color zoom=8/16 rather than gray silhouettes.
    const minFullColorPx = Math.max(
      MIN_PX_PER_BLOCK,
      (HEADER_ONLY_MAX_PHYSICAL_PX + 0.002) / Math.max(0.1, this.currentDpr),
    );
    const fitPx = clamp(Math.min(padW / spanX, padH / spanZ), minFullColorPx, 2.5);
    this.flyTo((minX + maxX) * 0.5, (minZ + maxZ) * 0.5, fitPx);
  }

  screenToWorld(sxCss: number, syCss: number): { readonly x: number; readonly z: number } {
    return {
      x: this.camera.centerX + (sxCss - this.viewCssW * 0.5) / this.camera.pxPerBlock,
      z: this.camera.centerZ + (syCss - this.viewCssH * 0.5) / this.camera.pxPerBlock,
    };
  }

  screenToChunk(sxCss: number, syCss: number): ChunkCoord {
    const w = this.screenToWorld(sxCss, syCss);
    return {
      cx: Math.floor(Math.floor(w.x) / 16),
      cz: Math.floor(Math.floor(w.z) / 16),
    };
  }

  isChunkPopulated(cx: number, cz: number): boolean {
    const rx = Math.floor(cx / 32);
    const rz = Math.floor(cz / 32);
    const reg = this.regionTextures.get(`${rx},${rz}`);
    if (!reg) return false;
    const lx = ((cx % 32) + 32) % 32;
    const lz = ((cz % 32) + 32) % 32;
    return isBitmapBitSet(reg.bitmap128, lx, lz);
  }

  getChunkEligibility(cx: number, cz: number): number {
    const prefix = this.currentQueryPrefix();
    const wx = cx * 16 + 8;
    const wz = cz * 16 + 8;
    for (const zoom of [1, 2, 4, 8, 16] as const) {
      const span = WORLD_MAP_TILE_SIZE * zoom;
      const tx = Math.floor(wx / span);
      const tz = Math.floor(wz / span);
      const key = `${prefix}|${zoom}|${tx}|${tz}`;
      const tile = this.tileCache.get(key);
      if (!tile) continue;
      const u = (wx - tx * span) / span;
      const v = (wz - tz * span) / span;
      const gx = clamp(Math.floor(u * tile.eligibilityGridSize), 0, tile.eligibilityGridSize - 1);
      const gz = clamp(Math.floor(v * tile.eligibilityGridSize), 0, tile.eligibilityGridSize - 1);
      return tile.eligibilityGrid[gz * tile.eligibilityGridSize + gx] ?? WORLD_MAP_ELIG_EMPTY;
    }
    return this.isChunkPopulated(cx, cz) ? WORLD_MAP_ELIG_GREEN : WORLD_MAP_ELIG_EMPTY;
  }

  /**
   * Samples exact surface block Y at world coordinates `(wx, wz)` from the finest cached tile
   * matching the current query prefix. Returns `null` if uncached or empty/void.
   */
  sampleSurfaceHeightAt(wx: number, wz: number): number | null {
    if (!Number.isFinite(wx) || !Number.isFinite(wz)) return null;
    const prefix = this.currentQueryPrefix();
    const bx = Math.floor(wx);
    const bz = Math.floor(wz);

    let bestTile: TileGpuEntry | null = null;
    for (const entry of this.tileCache.values()) {
      if (entry.queryPrefix !== prefix || !entry.surfaceHeight) continue;
      if (bestTile && entry.zoomLevel >= bestTile.zoomLevel) continue;
      const span = entry.tileSize * entry.zoomLevel;
      const x0 = entry.tileX * span;
      const z0 = entry.tileZ * span;
      if (bx < x0 || bx >= x0 + span || bz < z0 || bz >= z0 + span) {
        continue;
      }
      bestTile = entry;
      if (entry.zoomLevel === 1) break;
    }

    if (!bestTile?.surfaceHeight) return null;
    const span = bestTile.tileSize * bestTile.zoomLevel;
    const x0 = bestTile.tileX * span;
    const z0 = bestTile.tileZ * span;
    const px = clamp(Math.floor((bx - x0) / bestTile.zoomLevel), 0, bestTile.tileSize - 1);
    const pz = clamp(Math.floor((bz - z0) / bestTile.zoomLevel), 0, bestTile.tileSize - 1);
    const h = bestTile.surfaceHeight[pz * bestTile.tileSize + px];
    return h !== undefined && h > WORLD_MAP_EMPTY_HEIGHT ? h : null;
  }

  resize(): void {
    if (this.disposed) return;
    const rect = this.glCanvas.getBoundingClientRect();
    const cssW = Math.max(1, Math.round(rect.width));
    const cssH = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, this.settings.dprScale);
    const pxW = Math.max(1, Math.round(cssW * dpr));
    const pxH = Math.max(1, Math.round(cssH * dpr));

    const dprChanged = Math.abs(this.currentDpr - dpr) > 1e-4;
    this.viewCssW = cssW;
    this.viewCssH = cssH;
    this.currentDpr = dpr;

    const sizeChanged = this.glCanvas.width !== pxW || this.glCanvas.height !== pxH;
    if (sizeChanged) {
      this.glCanvas.width = pxW;
      this.glCanvas.height = pxH;
    }
    if (this.overlayCanvas.width !== pxW || this.overlayCanvas.height !== pxH) {
      this.overlayCanvas.width = pxW;
      this.overlayCanvas.height = pxH;
    }
    if (dprChanged) {
      const nextZoom = chooseZoomLevel(this.camera.pxPerBlock * this.currentDpr);
      if (this.activeStreams.size > 0 && (nextZoom === null || nextZoom !== this.activeStreamZoom)) {
        this.abortAllStreams();
      }
    }
    this.webglDirty = true;
    if ((sizeChanged || dprChanged) && !this.pendingImmediateStream) {
      this.scheduleDebouncedStream(STREAM_DEBOUNCE_MS);
    }
    this.renderNow(performance.now());
  }

  requestRender(): void {
    if (this.disposed || this.rafId !== null) return;
    this.rafId = requestAnimationFrame((now) => {
      this.rafId = null;
      this.renderNow(now);
    });
  }

  private currentQueryPrefix(): string {
    const s = this.settings;
    const cutKey = s.mode === "slice_y" ? Math.trunc(s.cutY) : 0;
    return `${s.projectId}|${s.dimensionId}|${s.mode}|${cutKey}|${s.includeUncommitted ? 1 : 0}|${s.tileRevisionTick}`;
  }

  private hasPopulatedChunkInTile(tileX: number, tileZ: number, zoomLevel: WorldMapZoomLevel): boolean {
    if (this.regionTextures.size === 0) return false;
    const span = WORLD_MAP_TILE_SIZE * zoomLevel;
    const minBlockX = tileX * span;
    const minBlockZ = tileZ * span;
    const maxBlockX = minBlockX + span - 1;
    const maxBlockZ = minBlockZ + span - 1;

    const minRx = Math.floor(minBlockX / 512);
    const maxRx = Math.floor(maxBlockX / 512);
    const minRz = Math.floor(minBlockZ / 512);
    const maxRz = Math.floor(maxBlockZ / 512);

    const minCx = Math.floor(minBlockX / 16);
    const maxCx = Math.floor(maxBlockX / 16);
    const minCz = Math.floor(minBlockZ / 16);
    const maxCz = Math.floor(maxBlockZ / 16);

    for (let rz = minRz; rz <= maxRz; rz++) {
      for (let rx = minRx; rx <= maxRx; rx++) {
        const reg = this.regionTextures.get(`${rx},${rz}`);
        if (!reg || reg.populatedCount <= 0) continue;
        if (zoomLevel >= 2) return true; // Tile >= 512x512 covers whole region(s)
        // zoomLevel === 1 covers 16x16 chunks inside a 32x32 region: test exact quadrant bits!
        const lx0 = Math.max(0, minCx - rx * 32);
        const lx1 = Math.min(31, maxCx - rx * 32);
        const lz0 = Math.max(0, minCz - rz * 32);
        const lz1 = Math.min(31, maxCz - rz * 32);
        for (let lz = lz0; lz <= lz1; lz++) {
          for (let lx = lx0; lx <= lx1; lx++) {
            if (isBitmapBitSet(reg.bitmap128, lx, lz)) return true;
          }
        }
      }
    }
    return false;
  }

  private uploadTileToGpu(key: string, queryPrefix: string, tile: WorldMapTileData): TileGpuEntry {
    const gl = this.gl;
    const size = tile.tileSize;
    const n = size * size;
    const isStandard256 = size === WORLD_MAP_TILE_SIZE;

    // 1. Color RGBA8 with trilinear Mipmaps (anti-moiré downscaling + razor-sharp NEAREST zoom-in)
    let colorTex: WebGLTexture;
    const recycledColor = isStandard256 ? this.freeColorTex256.pop() : undefined;
    if (recycledColor) {
      colorTex = recycledColor;
      gl.bindTexture(gl.TEXTURE_2D, colorTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, size, size, gl.RGBA, gl.UNSIGNED_BYTE, tile.colorRgba);
      gl.generateMipmap(gl.TEXTURE_2D);
    } else {
      const freshColor = gl.createTexture();
      if (!freshColor) throw new Error("Failed to allocate tile color texture");
      colorTex = freshColor;
      gl.bindTexture(gl.TEXTURE_2D, colorTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, tile.colorRgba);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }

    // 2. Interleaved RG16I Height (r=surfaceY, g=seabedY) using reusable 256x256 staging scratch buffer
    const heightInterleaved = isStandard256 ? this.heightScratch256 : new Int16Array(n * 2);
    if (tile.surfaceHeight && tile.seabedHeight) {
      for (let i = 0; i < n; i++) {
        heightInterleaved[i * 2] = tile.surfaceHeight[i]!;
        heightInterleaved[i * 2 + 1] = tile.seabedHeight[i]!;
      }
    } else {
      for (let i = 0; i < n; i++) {
        const alpha = tile.colorRgba[i * 4 + 3] ?? 0;
        const h = alpha > 0 ? 64 : WORLD_MAP_EMPTY_HEIGHT;
        heightInterleaved[i * 2] = h;
        heightInterleaved[i * 2 + 1] = h;
      }
    }
    let heightTex: WebGLTexture;
    const recycledHeight = isStandard256 ? this.freeHeightTex256.pop() : undefined;
    if (recycledHeight) {
      heightTex = recycledHeight;
      gl.bindTexture(gl.TEXTURE_2D, heightTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, size, size, gl.RG_INTEGER, gl.SHORT, heightInterleaved);
    } else {
      const freshHeight = gl.createTexture();
      if (!freshHeight) throw new Error("Failed to allocate tile height texture");
      heightTex = freshHeight;
      gl.bindTexture(gl.TEXTURE_2D, heightTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG16I, size, size, 0, gl.RG_INTEGER, gl.SHORT, heightInterleaved);
    }

    // 3. Light RG8 (LINEAR filterable: r=blockLight/15, g=skyLight/15)
    let lightBytes = tile.lightRg;
    if (!lightBytes) {
      lightBytes = new Uint8Array(n * 2);
      for (let i = 0; i < n; i++) {
        lightBytes[i * 2] = 0;
        lightBytes[i * 2 + 1] = 255;
      }
    }
    let lightTex: WebGLTexture;
    const recycledLight = isStandard256 ? this.freeLightTex256.pop() : undefined;
    if (recycledLight) {
      lightTex = recycledLight;
      gl.bindTexture(gl.TEXTURE_2D, lightTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, size, size, gl.RG, gl.UNSIGNED_BYTE, lightBytes);
    } else {
      const freshLight = gl.createTexture();
      if (!freshLight) throw new Error("Failed to allocate tile light texture");
      lightTex = freshLight;
      gl.bindTexture(gl.TEXTURE_2D, lightTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, size, size, 0, gl.RG, gl.UNSIGNED_BYTE, lightBytes);
    }

    // 4. Optional topTexMeta R16UI
    let topMetaTex: WebGLTexture | null = null;
    if (tile.topTexMeta) {
      const recycledTopMeta = isStandard256 ? this.freeTopMetaTex256.pop() : undefined;
      if (recycledTopMeta) {
        topMetaTex = recycledTopMeta;
        gl.bindTexture(gl.TEXTURE_2D, topMetaTex);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, size, size, gl.RED_INTEGER, gl.UNSIGNED_SHORT, tile.topTexMeta);
      } else {
        topMetaTex = this.createR16UITexture(size, size, tile.topTexMeta);
      }
    }

    // 5. Eligibility R8UI (default 16x16)
    const eligSize = Math.max(1, tile.eligibilityGridSize);
    let eligTex: WebGLTexture;
    const recycledElig = eligSize === 16 ? this.freeEligTex16.pop() : undefined;
    if (recycledElig) {
      eligTex = recycledElig;
      gl.bindTexture(gl.TEXTURE_2D, eligTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, eligSize, eligSize, gl.RED_INTEGER, gl.UNSIGNED_BYTE, tile.eligibilityGrid);
    } else {
      eligTex = this.createR8UITexture(eligSize, eligSize, tile.eligibilityGrid);
    }

    gl.bindTexture(gl.TEXTURE_2D, null);

    return {
      key,
      queryPrefix,
      zoomLevel: tile.zoomLevel,
      tileX: tile.tileX,
      tileZ: tile.tileZ,
      tileSize: size,
      eligibilityGridSize: eligSize,
      eligibilityGrid: tile.eligibilityGrid,
      ...(tile.surfaceHeight ? { surfaceHeight: tile.surfaceHeight } : {}),
      colorTex,
      heightTex,
      lightTex,
      topMetaTex,
      eligTex,
    };
  }

  private releaseOrRecycleTex(tex: WebGLTexture, pool: WebGLTexture[], canRecycle: boolean): void {
    if (canRecycle && pool.length < MAX_POOLED_TEXTURES_PER_KIND) {
      pool.push(tex);
    } else {
      this.gl.deleteTexture(tex);
    }
  }

  private destroyTileGpu(entry: TileGpuEntry, recycle = true): void {
    const canRecycle256 = recycle && !this.disposed && entry.tileSize === WORLD_MAP_TILE_SIZE;
    this.releaseOrRecycleTex(entry.colorTex, this.freeColorTex256, canRecycle256);
    this.releaseOrRecycleTex(entry.heightTex, this.freeHeightTex256, canRecycle256);
    this.releaseOrRecycleTex(entry.lightTex, this.freeLightTex256, canRecycle256);
    if (entry.topMetaTex) {
      this.releaseOrRecycleTex(entry.topMetaTex, this.freeTopMetaTex256, canRecycle256);
    }
    const canRecycleElig16 = recycle && !this.disposed && entry.eligibilityGridSize === 16;
    this.releaseOrRecycleTex(entry.eligTex, this.freeEligTex16, canRecycleElig16);
  }

  private clearTexturePools(): void {
    const gl = this.gl;
    for (const pool of [
      this.freeColorTex256,
      this.freeHeightTex256,
      this.freeLightTex256,
      this.freeTopMetaTex256,
      this.freeEligTex16,
    ]) {
      for (const tex of pool) {
        gl.deleteTexture(tex);
      }
      pool.length = 0;
    }
  }

  private clearStreamDebounce(): void {
    if (this.streamDebounceTimer !== null) {
      clearTimeout(this.streamDebounceTimer);
      this.streamDebounceTimer = null;
    }
  }

  private scheduleDebouncedStream(delayMs: number): void {
    this.clearStreamDebounce();
    if (this.disposed) return;
    this.streamDebounceTimer = setTimeout(() => {
      this.streamDebounceTimer = null;
      if (this.disposed || this.flyAnim !== null) return;
      this.syncStreamingTiles(this.computeVisibleBounds(), true);
    }, delayMs);
  }

  private clearFailedRetryTimer(): void {
    if (this.failedRetryTimer !== null) {
      clearTimeout(this.failedRetryTimer);
      this.failedRetryTimer = null;
    }
    this.failedRetryAtMs = Infinity;
  }

  private scheduleFailedRetry(retryAtMs: number): void {
    if (this.disposed || !Number.isFinite(retryAtMs)) return;
    if (this.failedRetryTimer !== null && this.failedRetryAtMs <= retryAtMs) return;
    this.clearFailedRetryTimer();
    this.failedRetryAtMs = retryAtMs;
    const now = performance.now();
    const delayMs = Math.max(100, Math.ceil(retryAtMs - now + 60));
    this.failedRetryTimer = setTimeout(() => {
      this.failedRetryTimer = null;
      this.failedRetryAtMs = Infinity;
      if (this.disposed || this.flyAnim !== null) return;
      this.syncStreamingTiles(this.computeVisibleBounds(), true);
    }, delayMs);
  }

  private computeUniquePendingCount(): number {
    if (this.activeStreams.size === 0) return 0;
    if (this.activeStreams.size === 1) {
      for (const s of this.activeStreams) return s.pendingKeys.size;
    }
    const unique = new Set<string>();
    for (const s of this.activeStreams) {
      for (const k of s.pendingKeys) unique.add(k);
    }
    return unique.size;
  }

  private abortStream(stream: ActiveTileStream): void {
    stream.controller.abort();
    stream.pendingKeys.clear();
    stream.pendingCoords.clear();
    this.activeStreams.delete(stream);
    if (this.activeStreams.size === 0) {
      this.activeStreamPrefix = "";
      this.activeStreamZoom = null;
    }
  }

  private abortAllStreams(emitIdle = true): void {
    if (this.activeStreams.size > 0) {
      for (const stream of this.activeStreams) {
        stream.controller.abort();
        stream.pendingKeys.clear();
        stream.pendingCoords.clear();
      }
      this.activeStreams.clear();
    }
    this.activeStreamPrefix = "";
    this.activeStreamZoom = null;
    this.deferredStreamPending = false;
    if (emitIdle) {
      this.emitLoadingCount(0);
    }
  }

  private emitLoadingCount(count: number): void {
    const clean = Math.max(0, count);
    const cb = this.callbacks.onLoadingCountChange;
    if (!cb) {
      this.lastEmittedLoadingCount = clean;
      return;
    }
    // Transitions between idle (0) and active (>0) emit immediately for crisp UX
    const edgeTransition =
      (this.lastEmittedLoadingCount === 0 && clean > 0) ||
      (this.lastEmittedLoadingCount > 0 && clean === 0);
    const now = performance.now();
    if (edgeTransition || now - this.lastLoadingEmitMs >= LOADING_COUNT_THROTTLE_MS) {
      if (this.loadingEmitTimer !== null) {
        clearTimeout(this.loadingEmitTimer);
        this.loadingEmitTimer = null;
      }
      this.pendingLoadingCount = null;
      if (clean !== this.lastEmittedLoadingCount) {
        this.lastEmittedLoadingCount = clean;
        this.lastLoadingEmitMs = now;
        cb(clean);
      }
      return;
    }
    this.pendingLoadingCount = clean;
    if (this.loadingEmitTimer === null) {
      const waitMs = Math.max(10, LOADING_COUNT_THROTTLE_MS - (now - this.lastLoadingEmitMs));
      this.loadingEmitTimer = setTimeout(() => {
        this.loadingEmitTimer = null;
        if (this.disposed || this.pendingLoadingCount === null) return;
        const next = this.pendingLoadingCount;
        this.pendingLoadingCount = null;
        if (next !== this.lastEmittedLoadingCount) {
          this.lastEmittedLoadingCount = next;
          this.lastLoadingEmitMs = performance.now();
          this.callbacks.onLoadingCountChange?.(next);
        }
      }, waitMs);
    }
  }

  private clearAllTiles(): void {
    this.clearStreamDebounce();
    this.clearFailedRetryTimer();
    this.abortAllStreams();
    this.lastStreamPrefix = "";
    this.lastStreamZoom = null;
    for (const entry of this.tileCache.values()) {
      this.destroyTileGpu(entry, !this.disposed);
    }
    this.tileCache.clear();
    this.failedTileUntil.clear();
    this.webglDirty = true;
  }

  private evictOldTiles(protectedKeys: ReadonlySet<string>): void {
    // Fast path: cannot exceed any per-zoom cap or global cap
    if (this.tileCache.size <= 32) return;

    const counts: Record<WorldMapZoomLevel, number> = { 1: 0, 2: 0, 4: 0, 8: 0, 16: 0 };
    let anyBucketOverCap = false;
    for (const entry of this.tileCache.values()) {
      const z = entry.zoomLevel;
      const nextCount = counts[z] + 1;
      counts[z] = nextCount;
      if (nextCount > ZOOM_BUCKET_SOFT_CAPS[z]) {
        anyBucketOverCap = true;
      }
    }

    if (!anyBucketOverCap && this.tileCache.size <= MAX_CACHED_TILES) return;

    // Phase 1: evict oldest unprotected tiles from any zoom bucket exceeding its soft cap
    if (anyBucketOverCap) {
      for (const [key, entry] of this.tileCache) {
        const z = entry.zoomLevel;
        if (counts[z] <= ZOOM_BUCKET_SOFT_CAPS[z]) continue;
        if (protectedKeys.has(key)) continue;
        this.tileCache.delete(key);
        this.destroyTileGpu(entry);
        counts[z]--;
      }
    }

    // Phase 2: evict oldest unprotected tiles globally if total still exceeds MAX_CACHED_TILES
    if (this.tileCache.size > MAX_CACHED_TILES) {
      for (const [key, entry] of this.tileCache) {
        if (this.tileCache.size <= MAX_CACHED_TILES) break;
        if (protectedKeys.has(key)) continue;
        this.tileCache.delete(key);
        this.destroyTileGpu(entry);
      }
    }
  }

  private computeVisibleBounds(): { minX: number; maxX: number; minZ: number; maxZ: number } {
    const halfWBlocks = (this.viewCssW * 0.5) / this.camera.pxPerBlock;
    const halfHBlocks = (this.viewCssH * 0.5) / this.camera.pxPerBlock;
    return {
      minX: this.camera.centerX - halfWBlocks,
      maxX: this.camera.centerX + halfWBlocks,
      minZ: this.camera.centerZ - halfHBlocks,
      maxZ: this.camera.centerZ + halfHBlocks,
    };
  }

  private syncStreamingTiles(
    visibleBounds: { minX: number; maxX: number; minZ: number; maxZ: number },
    allowLaunchStream: boolean,
  ): Set<string> {
    const zoom = chooseZoomLevel(this.camera.pxPerBlock * this.currentDpr);
    const protectedKeys = new Set<string>();

    // Header-Only mode (<= 0.02 physical px/block): zero tile decode requests, keep Pass-1 + cached tiles
    if (zoom === null) {
      this.abortAllStreams();
      this.lastStreamZoom = null;
      return protectedKeys;
    }

    if (this.regionTextures.size === 0) {
      this.abortAllStreams();
      return protectedKeys;
    }

    const span = WORLD_MAP_TILE_SIZE * zoom;
    const visMinTx = Math.floor(visibleBounds.minX / span);
    const visMaxTx = Math.floor(visibleBounds.maxX / span);
    const visMinTz = Math.floor(visibleBounds.minZ / span);
    const visMaxTz = Math.floor(visibleBounds.maxZ / span);

    const visMinRx = Math.floor(visibleBounds.minX / 512);
    const visMaxRx = Math.floor(visibleBounds.maxX / 512);
    const visMinRz = Math.floor(visibleBounds.minZ / 512);
    const visMaxRz = Math.floor(visibleBounds.maxZ / 512);

    const prefix = this.currentQueryPrefix();
    const now = performance.now();
    const seenCoords = new Set<string>();
    const missing: { key: string; tileX: number; tileZ: number; distSq: number }[] = [];
    let earliestFailRetryAt = Infinity;

    // Intersect visible tile bounds with actual populated `.mca` regions (never silently rejects wide grids!)
    // Always fetch every missing populated tile at `targetZoom` so the viewport converges to 100% uniform sharpness.
    for (const reg of this.regionTextures.values()) {
      if (reg.populatedCount <= 0) continue;
      if (reg.rx < visMinRx || reg.rx > visMaxRx || reg.rz < visMinRz || reg.rz > visMaxRz) continue;

      const rMinTx = Math.max(visMinTx, Math.floor((reg.rx * 512) / span));
      const rMaxTx = Math.min(visMaxTx, Math.floor((reg.rx * 512 + 511) / span));
      const rMinTz = Math.max(visMinTz, Math.floor((reg.rz * 512) / span));
      const rMaxTz = Math.min(visMaxTz, Math.floor((reg.rz * 512 + 511) / span));

      for (let tz = rMinTz; tz <= rMaxTz; tz++) {
        for (let tx = rMinTx; tx <= rMaxTx; tx++) {
          const coordKey = `${tx},${tz}`;
          if (seenCoords.has(coordKey)) continue;
          seenCoords.add(coordKey);

          if (zoom === 1 && !this.hasPopulatedChunkInTile(tx, tz, 1)) continue;

          const key = `${prefix}|${zoom}|${tx}|${tz}`;
          protectedKeys.add(key);

          if (this.tileCache.has(key)) continue;

          const failUntil = this.failedTileUntil.get(key);
          if (failUntil !== undefined) {
            if (now < failUntil) {
              if (failUntil < earliestFailRetryAt) earliestFailRetryAt = failUntil;
              continue;
            }
            this.failedTileUntil.delete(key);
          }

          const cx = (tx + 0.5) * span;
          const cz = (tz + 0.5) * span;
          const dx = cx - this.camera.centerX;
          const dz = cz - this.camera.centerZ;
          missing.push({ key, tileX: tx, tileZ: tz, distSq: dx * dx + dz * dz });
        }
      }
    }

    if (earliestFailRetryAt < Infinity) {
      this.scheduleFailedRetry(earliestFailRetryAt);
    }

    if (!allowLaunchStream) {
      return protectedKeys;
    }

    const contextChanged =
      this.lastStreamPrefix !== prefix ||
      this.lastStreamZoom !== zoom ||
      (this.activeStreams.size > 0 && (this.activeStreamPrefix !== prefix || this.activeStreamZoom !== zoom));

    let freshMissing = missing;
    const survivingVisibleCoords: { readonly tileX: number; readonly tileZ: number }[] = [];
    let gen: number;

    if (contextChanged) {
      // Zoom tier switch or mode/cutY/dimension change: abort ALL streams immediately and bump generation
      this.abortAllStreams(missing.length === 0);
      gen = ++this.viewportGeneration;
      this.lastStreamPrefix = prefix;
      this.lastStreamZoom = zoom;
      if (missing.length === 0) {
        return protectedKeys;
      }
    } else {
      // Same (prefix, zoom) pan: abort ONLY streams whose pending tiles are 100% offscreen
      for (const stream of Array.from(this.activeStreams)) {
        let anyVisible = false;
        for (const k of stream.pendingKeys) {
          if (protectedKeys.has(k)) {
            anyVisible = true;
            break;
          }
        }
        if (!anyVisible) {
          this.abortStream(stream);
        }
      }

      // Collect in-flight keys and surviving visible pending tile coordinates to retain on daemon
      const inFlightKeys = new Set<string>();
      const retainSeen = new Set<string>();
      for (const stream of this.activeStreams) {
        for (const [k, coord] of stream.pendingCoords) {
          inFlightKeys.add(k);
          if (protectedKeys.has(k) && !retainSeen.has(k)) {
            retainSeen.add(k);
            survivingVisibleCoords.push(coord);
          }
        }
      }

      freshMissing = missing.filter((item) => !inFlightKeys.has(item.key));
      if (freshMissing.length === 0) {
        this.emitLoadingCount(this.computeUniquePendingCount());
        return protectedKeys;
      }

      if (this.activeStreams.size >= MAX_CONCURRENT_STREAMS) {
        this.deferredStreamPending = true;
        this.emitLoadingCount(this.computeUniquePendingCount());
        return protectedKeys;
      }

      if (this.viewportGeneration === 0) {
        this.viewportGeneration = 1;
      }
      gen = this.viewportGeneration;
    }

    // Prioritize nearest tiles around camera center first, capped at MAX_TILES_PER_STREAM
    freshMissing.sort((a, b) => a.distSq - b.distSq);
    const hasOverflow = freshMissing.length > MAX_TILES_PER_STREAM;
    const batch = hasOverflow ? freshMissing.slice(0, MAX_TILES_PER_STREAM) : freshMissing;
    const batchCoords = batch.map((item) => ({ tileX: item.tileX, tileZ: item.tileZ }));
    const retainTiles = [...survivingVisibleCoords, ...batchCoords];

    const controller = new AbortController();
    const pendingKeys = new Set<string>();
    const pendingCoords = new Map<string, { readonly tileX: number; readonly tileZ: number }>();
    for (const item of batch) {
      pendingKeys.add(item.key);
      pendingCoords.set(item.key, { tileX: item.tileX, tileZ: item.tileZ });
    }

    const reqPrefix = prefix;
    const reqZoom = zoom;
    const stream: ActiveTileStream = {
      controller,
      prefix: reqPrefix,
      zoom: reqZoom,
      generation: gen,
      pendingKeys,
      pendingCoords,
    };

    this.activeStreams.add(stream);
    this.activeStreamPrefix = reqPrefix;
    this.activeStreamZoom = reqZoom;
    this.emitLoadingCount(this.computeUniquePendingCount());

    const s = this.settings;

    void renoblockApi
      .streamWorldMapTiles(
        s.projectId,
        {
          dimensionId: s.dimensionId,
          mode: s.mode,
          cutY: Math.trunc(s.cutY),
          zoom: reqZoom,
          includeUncommitted: s.includeUncommitted,
          includeTopTex: reqZoom === 1,
          generation: gen,
          tiles: batch.map((item) => ({
            tileX: item.tileX,
            tileZ: item.tileZ,
            priority: Math.round(item.distSq),
          })),
          retainTiles,
        },
        {
          onTile: (tileX, tileZ, tileData) => {
            if (this.disposed || controller.signal.aborted || gen !== this.viewportGeneration) return;
            const reqKey = `${reqPrefix}|${reqZoom}|${tileX}|${tileZ}`;
            stream.pendingKeys.delete(reqKey);
            stream.pendingCoords.delete(reqKey);
            for (const other of this.activeStreams) {
              if (other !== stream) {
                other.pendingKeys.delete(reqKey);
                other.pendingCoords.delete(reqKey);
              }
            }
            this.emitLoadingCount(this.computeUniquePendingCount());

            const existing = this.tileCache.get(reqKey);
            if (existing) {
              this.destroyTileGpu(existing);
              this.tileCache.delete(reqKey);
            }
            const gpuEntry = this.uploadTileToGpu(reqKey, reqPrefix, tileData);
            this.tileCache.set(reqKey, gpuEntry);
            this.failedTileUntil.delete(reqKey);
            this.webglDirty = true;
            this.requestRender();
          },
          onTileError: (tileX, tileZ) => {
            if (this.disposed || controller.signal.aborted || gen !== this.viewportGeneration) return;
            const reqKey = `${reqPrefix}|${reqZoom}|${tileX}|${tileZ}`;
            stream.pendingKeys.delete(reqKey);
            stream.pendingCoords.delete(reqKey);
            const retryUntil = performance.now() + FAILED_TILE_RETRY_MS;
            this.failedTileUntil.set(reqKey, retryUntil);
            this.scheduleFailedRetry(retryUntil);
            this.emitLoadingCount(this.computeUniquePendingCount());
          },
        },
        controller.signal,
      )
      .then(() => {
        if (!this.activeStreams.has(stream)) return;
        const hadUnfulfilled = stream.pendingKeys.size > 0;
        this.activeStreams.delete(stream);
        stream.pendingKeys.clear();
        stream.pendingCoords.clear();
        if (this.activeStreams.size === 0) {
          this.activeStreamPrefix = "";
          this.activeStreamZoom = null;
        }
        this.emitLoadingCount(this.computeUniquePendingCount());
        if (!this.disposed && !controller.signal.aborted && this.flyAnim === null) {
          if (this.deferredStreamPending) {
            this.deferredStreamPending = false;
            this.scheduleDebouncedStream(30);
          } else if (hasOverflow || hadUnfulfilled) {
            this.scheduleDebouncedStream(30);
          }
        }
      })
      .catch(() => {
        if (!this.activeStreams.has(stream)) return;
        const wasAborted = controller.signal.aborted;
        if (!wasAborted && !this.disposed && stream.pendingKeys.size > 0) {
          const retryUntil = performance.now() + FAILED_TILE_RETRY_MS;
          for (const k of stream.pendingKeys) {
            this.failedTileUntil.set(k, retryUntil);
          }
          this.scheduleFailedRetry(retryUntil);
        }
        this.activeStreams.delete(stream);
        stream.pendingKeys.clear();
        stream.pendingCoords.clear();
        if (this.activeStreams.size === 0) {
          this.activeStreamPrefix = "";
          this.activeStreamZoom = null;
        }
        this.emitLoadingCount(this.computeUniquePendingCount());
        if (!this.disposed && !wasAborted && this.deferredStreamPending && this.flyAnim === null) {
          this.deferredStreamPending = false;
          this.scheduleDebouncedStream(30);
        }
      });

    return protectedKeys;
  }

  private scheduleOverlayPulse(): void {
    if (this.disposed || this.proposalAnimTimer !== null || this.rafId !== null) return;
    this.proposalAnimTimer = setTimeout(() => {
      this.proposalAnimTimer = null;
      if (!this.disposed) {
        // Note: intentionally leaves `webglDirty = false` so only the 2D overlay redraws!
        this.requestRender();
      }
    }, PROPOSAL_PULSE_INTERVAL_MS);
  }

  private worldRectToNdc(
    worldMinX: number,
    worldMinZ: number,
    worldSpanX: number,
    worldSpanZ: number,
  ): readonly [number, number, number, number] {
    const px = this.camera.pxPerBlock;
    const sx0 = this.viewCssW * 0.5 + (worldMinX - this.camera.centerX) * px;
    const sy0 = this.viewCssH * 0.5 + (worldMinZ - this.camera.centerZ) * px;
    const ndcX = (sx0 / this.viewCssW) * 2.0 - 1.0;
    const ndcY = 1.0 - (sy0 / this.viewCssH) * 2.0;
    const ndcSpanX = ((worldSpanX * px) / this.viewCssW) * 2.0;
    const ndcSpanY = -((worldSpanZ * px) / this.viewCssH) * 2.0;
    return [ndcX, ndcY, ndcSpanX, ndcSpanY];
  }

  private renderNow(nowMs: number): void {
    if (this.disposed) return;
    if (this.proposalAnimTimer !== null) {
      clearTimeout(this.proposalAnimTimer);
      this.proposalAnimTimer = null;
    }

    const dtMs = this.lastFrameMs > 0 ? Math.min(80, nowMs - this.lastFrameMs) : 16;
    this.lastFrameMs = nowMs;

    let needsMoreFrames = false;

    // 1. Smooth fly-to animation (360ms easeOutCubic)
    if (this.flyAnim) {
      const tNorm = clamp((nowMs - this.flyAnim.startMs) / this.flyAnim.durationMs, 0, 1);
      const finished = tNorm >= 1;
      const e = easeOutCubic(tNorm);
      this.camera = {
        centerX: finished ? this.flyAnim.toX : lerp(this.flyAnim.fromX, this.flyAnim.toX, e),
        centerZ: finished ? this.flyAnim.toZ : lerp(this.flyAnim.fromZ, this.flyAnim.toZ, e),
        pxPerBlock: finished
          ? this.flyAnim.toPx
          : Math.exp(lerp(Math.log(this.flyAnim.fromPx), Math.log(this.flyAnim.toPx), e)),
      };
      this.webglDirty = true;
      this.callbacks.onCameraChange?.(this.camera);
      if (finished) {
        this.flyAnim = null;
        this.scheduleDebouncedStream(STREAM_DEBOUNCE_MS);
      } else {
        needsMoreFrames = true;
      }
    }

    // 2. Smooth Day/Night lighting blend (200ms linear, synced 1:1 with 3D viewport)
    const nightDelta = this.settings.nightMixTarget - this.animNightMix;
    if (Math.abs(nightDelta) > 0.001) {
      this.webglDirty = true;
      if (this.settings.reducedMotion) {
        this.animNightMix = this.settings.nightMixTarget;
      } else {
        const step = (dtMs / 200) * Math.sign(nightDelta);
        if (Math.abs(step) >= Math.abs(nightDelta)) {
          this.animNightMix = this.settings.nightMixTarget;
        } else {
          this.animNightMix += step;
          needsMoreFrames = true;
        }
      }
    }

    const vis = this.computeVisibleBounds();

    // Immediate stream only on initial load / dimension / mode / region change (when not flying)
    let protectedKeys: Set<string> | null = null;
    if (this.pendingImmediateStream && this.flyAnim === null) {
      this.pendingImmediateStream = false;
      protectedKeys = this.syncStreamingTiles(vis, true);
    }

    if (this.webglDirty) {
      const visibleCachedKeys = this.renderWebGL(vis);
      this.webglDirty = false;
      if (protectedKeys) {
        for (const k of visibleCachedKeys) protectedKeys.add(k);
        this.evictOldTiles(protectedKeys);
      } else {
        this.evictOldTiles(visibleCachedKeys);
      }
    }

    const overlayAnimated = this.renderOverlay2D(vis, nowMs);

    if (needsMoreFrames) {
      this.requestRender();
    } else if (overlayAnimated) {
      this.scheduleOverlayPulse();
    }
  }

  private renderWebGL(vis: { minX: number; maxX: number; minZ: number; maxZ: number }): Set<string> {
    const gl = this.gl;
    gl.viewport(0, 0, this.glCanvas.width, this.glCanvas.height);

    const dayBg = this.settings.colorMode === "dark" ? DARK_DAY_BG : LIGHT_DAY_BG;
    const bg = lerpRgb(dayBg, NIGHT_BG, this.animNightMix);
    gl.clearColor(bg[0], bg[1], bg[2], 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.bindVertexArray(this.quadVao);

    // Pass 1: Instant 4KB region header presence bitmaps underneath everything
    if (this.regionTextures.size > 0) {
      gl.useProgram(this.headerProg);
      gl.uniform1f(this.hdrLoc.nightMix, this.animNightMix);
      gl.uniform1f(this.hdrLoc.showGrid, 0.85);
      gl.uniform1f(this.hdrLoc.pxPerChunk, this.camera.pxPerBlock * 16);
      gl.uniform1i(this.hdrLoc.presenceTex, 0);
      gl.activeTexture(gl.TEXTURE0);

      const minRx = Math.floor(vis.minX / 512);
      const maxRx = Math.floor(vis.maxX / 512);
      const minRz = Math.floor(vis.minZ / 512);
      const maxRz = Math.floor(vis.maxZ / 512);

      for (const reg of this.regionTextures.values()) {
        if (reg.rx < minRx || reg.rx > maxRx || reg.rz < minRz || reg.rz > maxRz) continue;
        const ndc = this.worldRectToNdc(reg.rx * 512, reg.rz * 512, 512, 512);
        gl.uniform4f(this.hdrLoc.rectNdc, ndc[0], ndc[1], ndc[2], ndc[3]);
        gl.bindTexture(gl.TEXTURE_2D, reg.presenceTex);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
    }

    // Pass 2: Clean 2-layer tile rendering — eliminates mixed-sharpness "sticker patchwork"
    const prefix = this.currentQueryPrefix();
    const targetZoom = chooseZoomLevel(this.camera.pxPerBlock * this.currentDpr);
    const visibleKeys = new Set<string>();
    const primaryTiles: TileGpuEntry[] = [];
    const fallbackTiles: TileGpuEntry[] = [];

    for (const entry of this.tileCache.values()) {
      if (entry.queryPrefix !== prefix) continue;
      const span = entry.tileSize * entry.zoomLevel;
      const x0 = entry.tileX * span;
      const z0 = entry.tileZ * span;
      if (x0 + span < vis.minX || x0 > vis.maxX || z0 + span < vis.minZ || z0 > vis.maxZ) {
        continue;
      }
      visibleKeys.add(entry.key);
      if (targetZoom !== null && entry.zoomLevel === targetZoom) {
        primaryTiles.push(entry);
      } else {
        fallbackTiles.push(entry);
      }
    }

    if (targetZoom === null) {
      // Header-Only mode: draw visible cached tiles strictly coarsest -> finest
      fallbackTiles.sort((a, b) => b.zoomLevel - a.zoomLevel);
    } else if (fallbackTiles.length > 1) {
      // Temporary placeholders: draw farthest/coarsest -> nearest-to-targetZoom
      const targetLog2 = Math.log2(targetZoom);
      fallbackTiles.sort((a, b) => {
        const da = Math.abs(Math.log2(a.zoomLevel) - targetLog2);
        const db = Math.abs(Math.log2(b.zoomLevel) - targetLog2);
        if (db !== da) return db - da;
        return b.zoomLevel - a.zoomLevel;
      });
    }

    // Refresh LRU recency (fallback tiles first, primary tiles last = hottest!)
    for (const tile of fallbackTiles) {
      this.tileCache.delete(tile.key);
      this.tileCache.set(tile.key, tile);
    }
    for (const tile of primaryTiles) {
      this.tileCache.delete(tile.key);
      this.tileCache.set(tile.key, tile);
    }

    if (fallbackTiles.length > 0 || primaryTiles.length > 0) {
      const halfW = this.viewCssW * 0.5;
      const halfH = this.viewCssH * 0.5;
      const scaleX = this.glCanvas.width / this.viewCssW;
      const scaleY = this.glCanvas.height / this.viewCssH;
      const px = this.camera.pxPerBlock;

      const scissorClearTiles = (tiles: readonly TileGpuEntry[]) => {
        gl.enable(gl.SCISSOR_TEST);
        for (const tile of tiles) {
          const span = tile.tileSize * tile.zoomLevel;
          const x0 = tile.tileX * span;
          const z0 = tile.tileZ * span;
          const sx0 = Math.max(0, Math.round((halfW + (x0 - this.camera.centerX) * px) * scaleX));
          const sx1 = Math.min(this.glCanvas.width, Math.round((halfW + (x0 + span - this.camera.centerX) * px) * scaleX));
          const syTop = Math.max(0, Math.round((halfH + (z0 - this.camera.centerZ) * px) * scaleY));
          const syBot = Math.min(this.glCanvas.height, Math.round((halfH + (z0 + span - this.camera.centerZ) * px) * scaleY));
          const sw = sx1 - sx0;
          const sh = syBot - syTop;
          if (sw > 0 && sh > 0) {
            gl.scissor(sx0, this.glCanvas.height - syBot, sw, sh);
            gl.clear(gl.COLOR_BUFFER_BIT);
          }
        }
        gl.disable(gl.SCISSOR_TEST);
      };

      let tileProgramBound = false;
      const ensureTileProgramBound = () => {
        if (tileProgramBound) return;
        tileProgramBound = true;
        gl.useProgram(this.tileProg);
        gl.uniform1i(this.tileLoc.colorTex, 0);
        gl.uniform1i(this.tileLoc.heightTex, 1);
        gl.uniform1i(this.tileLoc.lightTex, 2);
        gl.uniform1i(this.tileLoc.topTexMeta, 3);
        gl.uniform1i(this.tileLoc.topTexArray, 4);
        gl.uniform1i(this.tileLoc.eligTex, 5);

        gl.uniform1f(this.tileLoc.pxPerBlock, this.camera.pxPerBlock);
        gl.uniform1f(this.tileLoc.hasTopAtlas, this.hasTopAtlas ? 1.0 : 0.0);
        gl.uniform1f(this.tileLoc.nightMix, this.animNightMix);
        gl.uniform1f(this.tileLoc.nightTemp, this.settings.nightTemp);
        gl.uniform1f(this.tileLoc.dayLightMix, this.settings.smoothDayLight ? 0.16 : 0.0);
        const hasSky = this.settings.dimensionId === "minecraft:overworld" ? 1.0 : 0.0;
        gl.uniform1f(this.tileLoc.dimensionHasSkyLight, hasSky);
        gl.uniform1f(this.tileLoc.showEligibility, this.settings.showEligibility ? 1.0 : 0.0);
        gl.uniform1i(this.tileLoc.overlayMode, 0);

        gl.activeTexture(gl.TEXTURE4);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.hasTopAtlas && this.topAtlasTex ? this.topAtlasTex : this.dummyTopAtlasTex);
      };

      const drawTiles = (tiles: readonly TileGpuEntry[]) => {
        ensureTileProgramBound();
        for (const tile of tiles) {
          const span = tile.tileSize * tile.zoomLevel;
          const x0 = tile.tileX * span;
          const z0 = tile.tileZ * span;
          const ndc = this.worldRectToNdc(x0, z0, span, span);
          gl.uniform4f(this.tileLoc.rectNdc, ndc[0], ndc[1], ndc[2], ndc[3]);
          gl.uniform1f(this.tileLoc.tileSize, tile.tileSize);
          gl.uniform1f(this.tileLoc.zoomLevel, tile.zoomLevel);

          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, tile.colorTex);
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, tile.heightTex);
          gl.activeTexture(gl.TEXTURE2);
          gl.bindTexture(gl.TEXTURE_2D, tile.lightTex);
          gl.activeTexture(gl.TEXTURE3);
          gl.bindTexture(gl.TEXTURE_2D, tile.topMetaTex ?? this.dummyTopMetaTex);
          gl.activeTexture(gl.TEXTURE5);
          gl.bindTexture(gl.TEXTURE_2D, tile.eligTex);

          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        }
      };

      // Layer 1: Draw fallback placeholders first (clearing Pass-1 silhouettes underneath)
      if (fallbackTiles.length > 0) {
        scissorClearTiles(fallbackTiles);
        drawTiles(fallbackTiles);
      }

      // Layer 2: Scissor-clear bg under ALL primary targetZoom tiles (erasing Pass-1 AND any
      // leftover coarse/finer fallback stickers underneath), then draw primary tiles cleanly on top
      if (primaryTiles.length > 0) {
        scissorClearTiles(primaryTiles);
        drawTiles(primaryTiles);
      }
    }

    gl.bindVertexArray(null);
    return visibleKeys;
  }

  private renderOverlay2D(vis: { minX: number; maxX: number; minZ: number; maxZ: number }, nowMs: number): boolean {
    const ctx = this.ctx2d;
    const dpr = this.currentDpr;
    const w = this.viewCssW;
    const h = this.viewCssH;
    const px = this.camera.pxPerBlock;
    const halfW = w * 0.5;
    const halfH = h * 0.5;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const toSx = (wx: number) => halfW + (wx - this.camera.centerX) * px;
    const toSy = (wz: number) => halfH + (wz - this.camera.centerZ) * px;
    const isDarkVisual = this.settings.colorMode === "dark" || this.animNightMix > 0.45;
    const placedLabels: { x: number; y: number; w: number; h: number }[] = [];

    // 1. Crisp chunk grid when zoomed in + subtle region boundaries
    const pxPerChunk = px * 16;
    if (pxPerChunk >= 18) {
      const startCx = Math.floor(vis.minX / 16);
      const endCx = Math.ceil(vis.maxX / 16);
      const startCz = Math.floor(vis.minZ / 16);
      const endCz = Math.ceil(vis.maxZ / 16);
      const gridAlpha = isDarkVisual
        ? clamp((pxPerChunk - 18) / 72, 0.03, 0.075)
        : clamp((pxPerChunk - 18) / 48, 0.06, 0.16);
      ctx.strokeStyle = isDarkVisual
        ? `rgba(196, 214, 240, ${gridAlpha.toFixed(3)})`
        : `rgba(15, 28, 46, ${gridAlpha.toFixed(3)})`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let cx = startCx; cx <= endCx; cx++) {
        const sx = Math.round(toSx(cx * 16)) + 0.5;
        ctx.moveTo(sx, 0);
        ctx.lineTo(sx, h);
      }
      for (let cz = startCz; cz <= endCz; cz++) {
        const sy = Math.round(toSy(cz * 16)) + 0.5;
        ctx.moveTo(0, sy);
        ctx.lineTo(w, sy);
      }
      ctx.stroke();
    }

    // 2. Player-authorized ChunkWorkScope (translucent brand-blue fill + crisp perimeter)
    if (this.playerChunkCoords.length > 0) {
      this.drawChunkSet(ctx, this.playerChunkCoords, this.playerChunkSet, vis, toSx, toSy, pxPerChunk, {
        fill: isDarkVisual ? "rgba(56, 152, 255, 0.24)" : "rgba(37, 99, 235, 0.20)",
        stroke: isDarkVisual ? "#60A5FA" : "#2563EB",
        lineWidth: 2,
        dash: [],
      });
    }

    // 3. AI auto-added chunks (distinct dashed cyan/amber outline)
    if (this.aiChunkCoords.length > 0) {
      this.drawChunkSet(ctx, this.aiChunkCoords, this.aiChunkSet, vis, toSx, toSy, pxPerChunk, {
        fill: "rgba(245, 158, 11, 0.18)",
        stroke: "#F59E0B",
        lineWidth: 2,
        dash: [6, 4],
      });
    }

    // 4. Pending AI expansion proposals (pulsing amber highlight)
    let hasPendingAnimation = false;
    const pendingProposals =
      this.overlay.dimScope?.aiLedger.pendingProposals.filter((p) => p.status === "pending") ?? [];
    if (pendingProposals.length > 0) {
      const pulse = this.settings.reducedMotion ? 0.55 : 0.5 + 0.5 * Math.sin(nowMs * 0.0055);
      if (!this.settings.reducedMotion) hasPendingAnimation = true;
      const fillAlpha = 0.14 + pulse * 0.18;
      for (const prop of pendingProposals) {
        const propSet = new Set<string>();
        const propCoords: ChunkCoord[] = [];
        for (const c of prop.chunks) {
          propSet.add(`${c.cx},${c.cz}`);
          propCoords.push(c);
        }
        this.drawChunkSet(ctx, propCoords, propSet, vis, toSx, toSy, pxPerChunk, {
          fill: `rgba(245, 158, 11, ${fillAlpha.toFixed(3)})`,
          stroke: "#F59E0B",
          lineWidth: 2.25,
          dash: [5, 3],
        });
        if (propCoords.length > 0) {
          let sumX = 0;
          let maxZ = -Infinity;
          for (const c of propCoords) {
            sumX += c.cx * 16 + 8;
            if ((c.cz + 1) * 16 > maxZ) maxZ = (c.cz + 1) * 16;
          }
          const sx = toSx(sumX / propCoords.length);
          const sy = toSy(maxZ) + 12;
          if (sx > -80 && sx < w + 80 && sy > -30 && sy < h + 30) {
            this.drawPillLabel(ctx, sx, sy, `AI 申请扩框 +${propCoords.length}`, "#92400E", "#FEF3C7", "#F59E0B", placedLabels);
          }
        }
      }
    }

    // 5. Island labels
    if (this.overlay.islands.length > 0 && pxPerChunk >= 4) {
      for (let i = 0; i < this.overlay.islands.length; i++) {
        const isl = this.overlay.islands[i]!;
        if (isl.dimensionId !== this.settings.dimensionId) continue;
        const cxMid = (isl.boundsBlockXZ.minX + isl.boundsBlockXZ.maxX + 1) * 0.5;
        const topZ = isl.boundsBlockXZ.minZ;
        const sx = toSx(cxMid);
        const sy = toSy(topZ) - 10;
        if (sx < -120 || sx > w + 120 || sy < -30 || sy > h + 30) continue;
        const text = isl.label ? `${isl.label} (${isl.chunkCount})` : `围栏 #${i + 1} · ${isl.chunkCount} 区块`;
        this.drawPillLabel(
          ctx,
          sx,
          sy,
          text,
          isDarkVisual ? "#EFF6FF" : "#1E3A8A",
          isDarkVisual ? "rgba(30, 58, 138, 0.86)" : "rgba(255, 255, 255, 0.92)",
          isDarkVisual ? "#60A5FA" : "#3B82F6",
          placedLabels,
        );
      }
    }

    // 6. Active loaded 3D window outline (white/emerald frame)
    const activeWin = this.overlay.activeWindow;
    if (activeWin && activeWin.dimensionId === this.settings.dimensionId) {
      const b = activeWin.writableBounds;
      const x0 = toSx(b.min.x);
      const y0 = toSy(b.min.z);
      const bw = (b.max.x - b.min.x + 1) * px;
      const bh = (b.max.z - b.min.z + 1) * px;
      if (x0 + bw >= -4 && x0 <= w + 4 && y0 + bh >= -4 && y0 <= h + 4) {
        ctx.save();
        ctx.fillStyle = "rgba(16, 185, 129, 0.10)";
        ctx.fillRect(x0, y0, bw, bh);
        ctx.lineWidth = 4;
        ctx.strokeStyle = "rgba(255, 255, 255, 0.88)";
        ctx.strokeRect(x0, y0, bw, bh);
        ctx.lineWidth = 2;
        ctx.strokeStyle = "#10B981";
        ctx.strokeRect(x0, y0, bw, bh);
        ctx.restore();
        if (bw >= 26) {
          this.drawPillLabel(ctx, x0 + bw * 0.5, y0 + bh + 12, "3D 编辑核心窗", "#065F46", "rgba(236, 253, 245, 0.94)", "#10B981", placedLabels);
        }
      }
    }

    // 6b. Single-click 3D view-range preview box (crisp teal/emerald frame + corner brackets)
    const preview3d = this.preview3dBox;
    if (preview3d) {
      const x0 = toSx(preview3d.minX);
      const y0 = toSy(preview3d.minZ);
      const bw = (preview3d.maxX - preview3d.minX + 1) * px;
      const bh = (preview3d.maxZ - preview3d.minZ + 1) * px;
      if (x0 + bw >= -8 && x0 <= w + 8 && y0 + bh >= -8 && y0 <= h + 8) {
        const strokeAccent = isDarkVisual ? "#2DD4BF" : "#0D9488";
        ctx.save();
        ctx.fillStyle = isDarkVisual ? "rgba(20, 184, 166, 0.18)" : "rgba(13, 148, 136, 0.14)";
        ctx.fillRect(x0, y0, bw, bh);

        ctx.setLineDash([7, 4]);
        ctx.lineWidth = 3.5;
        ctx.strokeStyle = isDarkVisual ? "rgba(15, 23, 42, 0.80)" : "rgba(255, 255, 255, 0.90)";
        ctx.strokeRect(x0, y0, bw, bh);
        ctx.lineWidth = 2;
        ctx.strokeStyle = strokeAccent;
        ctx.strokeRect(x0, y0, bw, bh);
        ctx.setLineDash([]);

        // Crisp L-shaped corner accents
        const arm = Math.min(12, Math.max(4, Math.min(bw, bh) * 0.2));
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = strokeAccent;
        ctx.beginPath();
        // Top-left
        ctx.moveTo(x0, y0 + arm);
        ctx.lineTo(x0, y0);
        ctx.lineTo(x0 + arm, y0);
        // Top-right
        ctx.moveTo(x0 + bw - arm, y0);
        ctx.lineTo(x0 + bw, y0);
        ctx.lineTo(x0 + bw, y0 + arm);
        // Bottom-right
        ctx.moveTo(x0 + bw, y0 + bh - arm);
        ctx.lineTo(x0 + bw, y0 + bh);
        ctx.lineTo(x0 + bw - arm, y0 + bh);
        // Bottom-left
        ctx.moveTo(x0 + arm, y0 + bh);
        ctx.lineTo(x0, y0 + bh);
        ctx.lineTo(x0, y0 + bh - arm);
        ctx.stroke();

        // Center point marker
        const midX = x0 + bw * 0.5;
        const midY = y0 + bh * 0.5;
        ctx.beginPath();
        ctx.arc(midX, midY, 4, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(255, 255, 255, 0.94)";
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = strokeAccent;
        ctx.stroke();
        ctx.restore();

        if (bw >= 24) {
          this.drawPillLabel(
            ctx,
            x0 + bw * 0.5,
            Math.max(22, y0 - 14),
            preview3d.label ?? "3D 预览范围",
            isDarkVisual ? "#CCFBF1" : "#115E59",
            isDarkVisual ? "rgba(17, 94, 89, 0.90)" : "rgba(240, 253, 250, 0.96)",
            strokeAccent,
            placedLabels,
          );
        }
      }
    }

    // 7. Initial focus anchor pin
    const focus = this.overlay.overview?.initialFocus;
    if (focus) {
      const fx = toSx(focus.x + 0.5);
      const fy = toSy(focus.z + 0.5);
      if (fx >= -20 && fx <= w + 20 && fy >= -20 && fy <= h + 20) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(fx, fy, 6, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = "#0F6C74";
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(fx, fy, 2.2, 0, Math.PI * 2);
        ctx.fillStyle = "#0F6C74";
        ctx.fill();
        ctx.restore();
      }
    }

    // 8. Hover chunk guide (when in add/erase mode and not actively dragging)
    if (this.overlay.hoverChunk && !this.overlay.dragSelection && this.settings.toolMode !== "browse") {
      const hc = this.overlay.hoverChunk;
      const sx = toSx(hc.cx * 16);
      const sy = toSy(hc.cz * 16);
      const isErase = this.settings.toolMode === "erase";
      ctx.save();
      ctx.fillStyle = isErase ? "rgba(220, 38, 38, 0.14)" : "rgba(37, 99, 235, 0.14)";
      ctx.fillRect(sx, sy, pxPerChunk, pxPerChunk);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = isErase ? "rgba(220, 38, 38, 0.85)" : "rgba(37, 99, 235, 0.85)";
      ctx.strokeRect(sx + 0.5, sy + 0.5, Math.max(1, pxPerChunk - 1), Math.max(1, pxPerChunk - 1));
      ctx.restore();
    }

    // 9. Active drag-selection rectangle snapped to 16x16 chunk boundaries (blue for add, red for erase)
    const drag = this.overlay.dragSelection;
    if (drag) {
      const x0 = toSx(drag.minCx * 16);
      const y0 = toSy(drag.minCz * 16);
      const cols = drag.maxCx - drag.minCx + 1;
      const rows = drag.maxCz - drag.minCz + 1;
      const bw = cols * pxPerChunk;
      const bh = rows * pxPerChunk;
      const isErase = drag.mode === "erase";
      ctx.save();
      ctx.fillStyle = isErase ? "rgba(220, 38, 38, 0.24)" : "rgba(37, 99, 235, 0.24)";
      ctx.fillRect(x0, y0, bw, bh);
      ctx.lineWidth = 2.25;
      ctx.strokeStyle = isErase ? "#DC2626" : "#2563EB";
      ctx.strokeRect(x0, y0, bw, bh);
      ctx.restore();

      const total = cols * rows;
      const tagText = `${isErase ? "擦除" : "加选"} ${total} 区块 (${cols}×${rows})`;
      this.drawPillLabel(
        ctx,
        x0 + bw * 0.5,
        Math.max(24, y0 - 14),
        tagText,
        "#FFFFFF",
        isErase ? "#DC2626" : "#2563EB",
        isErase ? "#991B1B" : "#1D4ED8",
      );
    }

    return hasPendingAnimation;
  }

  private drawChunkSet(
    ctx: CanvasRenderingContext2D,
    coords: readonly ChunkCoord[],
    chunkSet: ReadonlySet<string>,
    vis: { minX: number; maxX: number; minZ: number; maxZ: number },
    toSx: (wx: number) => number,
    toSy: (wz: number) => number,
    pxPerChunk: number,
    style: {
      readonly fill: string;
      readonly stroke: string;
      readonly lineWidth: number;
      readonly dash: readonly number[];
    },
  ): void {
    const minCx = Math.floor(vis.minX / 16) - 1;
    const maxCx = Math.ceil(vis.maxX / 16) + 1;
    const minCz = Math.floor(vis.minZ / 16) - 1;
    const maxCz = Math.ceil(vis.maxZ / 16) + 1;

    ctx.save();
    ctx.fillStyle = style.fill;
    for (const c of coords) {
      if (c.cx < minCx || c.cx > maxCx || c.cz < minCz || c.cz > maxCz) continue;
      const sx = toSx(c.cx * 16);
      const sy = toSy(c.cz * 16);
      ctx.fillRect(sx, sy, Math.max(1.5, pxPerChunk), Math.max(1.5, pxPerChunk));
    }

    // Perimeter edges only so adjacent chunks merge cleanly into unified islands
    ctx.strokeStyle = style.stroke;
    ctx.lineWidth = style.lineWidth;
    ctx.setLineDash([...style.dash]);
    ctx.beginPath();
    for (const c of coords) {
      if (c.cx < minCx || c.cx > maxCx || c.cz < minCz || c.cz > maxCz) continue;
      const x0 = toSx(c.cx * 16);
      const y0 = toSy(c.cz * 16);
      const x1 = x0 + pxPerChunk;
      const y1 = y0 + pxPerChunk;
      if (!chunkSet.has(`${c.cx},${c.cz - 1}`)) {
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y0);
      }
      if (!chunkSet.has(`${c.cx},${c.cz + 1}`)) {
        ctx.moveTo(x0, y1);
        ctx.lineTo(x1, y1);
      }
      if (!chunkSet.has(`${c.cx - 1},${c.cz}`)) {
        ctx.moveTo(x0, y0);
        ctx.lineTo(x0, y1);
      }
      if (!chunkSet.has(`${c.cx + 1},${c.cz}`)) {
        ctx.moveTo(x1, y0);
        ctx.lineTo(x1, y1);
      }
    }
    ctx.stroke();
    ctx.restore();
  }

  private drawPillLabel(
    ctx: CanvasRenderingContext2D,
    centerX: number,
    centerY: number,
    text: string,
    fg: string,
    bg: string,
    border: string,
    placedLabels?: { x: number; y: number; w: number; h: number }[],
  ): void {
    ctx.save();
    ctx.font = '600 11.5px "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", sans-serif';
    const metrics = ctx.measureText(text);
    const padX = 7;
    const pillW = Math.ceil(metrics.width + padX * 2);
    const pillH = 20;
    const rx = Math.round(centerX - pillW * 0.5);
    let ry = Math.round(centerY - pillH * 0.5);
    if (placedLabels) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const hit = placedLabels.some(
          (p) => rx < p.x + p.w + 4 && rx + pillW + 4 > p.x && ry < p.y + p.h + 3 && ry + pillH + 3 > p.y,
        );
        if (!hit) break;
        ry += pillH + 4;
      }
      placedLabels.push({ x: rx, y: ry, w: pillW, h: pillH });
    }
    const r = 4;

    ctx.beginPath();
    ctx.moveTo(rx + r, ry);
    ctx.lineTo(rx + pillW - r, ry);
    ctx.quadraticCurveTo(rx + pillW, ry, rx + pillW, ry + r);
    ctx.lineTo(rx + pillW, ry + pillH - r);
    ctx.quadraticCurveTo(rx + pillW, ry + pillH, rx + pillW - r, ry + pillH);
    ctx.lineTo(rx + r, ry + pillH);
    ctx.quadraticCurveTo(rx, ry + pillH, rx, ry + pillH - r);
    ctx.lineTo(rx, ry + r);
    ctx.quadraticCurveTo(rx, ry, rx + r, ry);
    ctx.closePath();

    ctx.fillStyle = bg;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = border;
    ctx.stroke();

    ctx.fillStyle = fg;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, rx + pillW * 0.5, ry + pillH * 0.5 + 0.5);
    ctx.restore();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.clearStreamDebounce();
    this.clearFailedRetryTimer();
    if (this.loadingEmitTimer !== null) {
      clearTimeout(this.loadingEmitTimer);
      this.loadingEmitTimer = null;
    }
    if (this.proposalAnimTimer !== null) {
      clearTimeout(this.proposalAnimTimer);
      this.proposalAnimTimer = null;
    }
    this.topAtlasAbort?.abort();
    this.topAtlasAbort = null;
    this.clearAllTiles();
    this.clearTexturePools();
    for (const entry of this.regionTextures.values()) {
      this.gl.deleteTexture(entry.presenceTex);
    }
    this.regionTextures.clear();
    if (this.topAtlasTex) {
      this.gl.deleteTexture(this.topAtlasTex);
      this.topAtlasTex = null;
    }
    this.gl.deleteTexture(this.dummyTopMetaTex);
    this.gl.deleteTexture(this.dummyTopAtlasTex);
    this.gl.deleteBuffer(this.quadVbo);
    this.gl.deleteVertexArray(this.quadVao);
    this.gl.deleteProgram(this.headerProg);
    this.gl.deleteProgram(this.tileProg);
  }
}
