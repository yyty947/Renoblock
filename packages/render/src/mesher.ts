import {
  BlockDefinition,
  BlockModel,
  Identifier,
  Mesh,
  Quad,
  Vector,
  type BlockModelProvider,
  type Cull,
  type TextureAtlasProvider,
  type UV,
} from "deepslate";
import { encode as encodePng } from "fast-png";
import potpack from "potpack";
import {
  PermissionCode,
  voxelIndex,
  VoxelPresence,
  type Bounds3,
  type CanonicalVoxelIR,
  type CardinalDir,
  type Vec3,
} from "@renoblock/contracts";
import {
  computeBlockLight3D,
  computeNaturalMasks,
  computeSkyColumnLight,
  type SpawnableDarkSpotSet,
} from "@renoblock/core";
import { getBlockPhysics, loadMc12111Snapshot, type McVersionSnapshot } from "@renoblock/io";
import { buildOccupancyBitmap, type OccupancyBitmap } from "./dda-pick.js";
import { decodeTextureRgbaFrame0, type ResolvedResourceStack, type RgbaImage } from "./resource-pack.js";

export interface PackedMeshBuffers {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly colors: Float32Array; // RGBA per vertex [0..1]
  readonly lights?: Uint8Array; // 2 bytes per vertex: [blockLight*17, skyLight*17] (normalized UNSIGNED_BYTE)
  readonly indices: Uint32Array;
  readonly quadCount: number;
}

export interface OverlayLineBuffers {
  readonly positions: Float32Array;
  readonly colors: Float32Array;
  readonly vertexCount: number;
}

export interface DarkSpotsOverlayBuffers {
  readonly quads: PackedMeshBuffers;
  readonly lines: OverlayLineBuffers;
  readonly spotCount: number;
}

export interface BuiltSceneMeshes {
  readonly atlasPng: Uint8Array;
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly whiteUv: UV;
  readonly opaque: PackedMeshBuffers;
  readonly transparent: PackedMeshBuffers;
  /** Index count belonging to unchanged voxels at the front of `opaque.indices` (for 0-VRAM 2-pass Diff Overlay). */
  readonly opaqueUnchangedIdxCount: number;
  /** Index count belonging to unchanged voxels at the front of `transparent.indices` (for 0-VRAM 2-pass Diff Overlay). */
  readonly transparentUnchangedIdxCount: number;
  /** Legacy merged overlay buffer (empty when `detachOverlays: true`, zero-copy alias when only one overlay exists). */
  readonly overlay: PackedMeshBuffers;
  /** Detached 4-tier RED/ORANGE/YELLOW lock boxes (0ms toggle, never re-packs atlas). */
  readonly locksOverlay: PackedMeshBuffers;
  /** Detached shulker clearance / painting anchor / armor stand / mob boxes (0ms toggle). */
  readonly entitiesOverlay: PackedMeshBuffers;
  /** Optional detached MiniHUD-style spawnable dark-spot red/amber floor quads + X lines (0ms toggle). */
  readonly darkSpotsOverlay?: DarkSpotsOverlayBuffers;
  /** 1-bit packed occupancy bitmap for <0.05ms Amanatides-Woo 3D Voxel DDA picking. */
  readonly occupancyBits: OccupancyBitmap;
  readonly boundsMin: Vec3;
  readonly boundsMax: Vec3;
}

export interface BuildSceneMeshOptions {
  readonly mode: "textured" | "semantic_clay";
  readonly cutYMin?: number;
  readonly cutYMax?: number;
  readonly clipBounds?: Bounds3;
  /** Strips natural terrain, persistent=false leaves, tree trunks, and sky-exposed grass torches (keeps building & underground torches!). */
  readonly stripNatural?: boolean;
  /** Hides water/lava/bubble_column voxels while keeping underwater terrain & glass intact (D-23). */
  readonly hideFluids?: boolean;
  readonly permissionMask?: Uint8Array;
  readonly showEntityOverlays?: boolean;
  /** Optional uncapped spawnable dark-spot set to build detached MiniHUD 3D overlay. */
  readonly darkSpots?: SpawnableDarkSpotSet;
  /** Optional precomputed 3D blockLight (0..15) to avoid redundant BFS when already computed. */
  readonly blockLight?: Uint8Array;
  /** Optional precomputed top-down skyLight (0..15) to avoid redundant column pass. */
  readonly skyLight?: Uint8Array;
  /** Optional per-voxel 1-byte mask (`1` = changed/added vs base) to partition unchanged/changed indices for 0-VRAM Diff Overlay. */
  readonly changedMask?: Uint8Array;
  /** Skip baking 2-byte `aLight` attribute (defaults to true = bake aLight for 0ms Day/Night toggle). */
  readonly includeLights?: boolean;
  /** When true, keeps `overlay` empty to avoid merging `locksOverlay` + `entitiesOverlay`. */
  readonly detachOverlays?: boolean;
  readonly snapshot?: McVersionSnapshot;
}

const CLAY_SWATCHES: Readonly<Record<string, readonly [number, number, number, number]>> = {
  wall: [226, 222, 214, 255],
  pillar: [96, 118, 152, 255],
  roof: [188, 102, 74, 255],
  glass: [96, 205, 232, 210],
  ground: [118, 158, 102, 255],
  functional: [236, 178, 56, 255],
  redstone: [226, 62, 62, 255],
  mod: [176, 84, 224, 255],
};

// Vanilla 1.21.11 painting variant block dimensions [width, height]
const PAINTING_DIMS: Readonly<Record<string, readonly [number, number]>> = {
  kebab: [1, 1], aztec: [1, 1], alban: [1, 1], aztec2: [1, 1], bomb: [1, 1], plant: [1, 1], wasteland: [1, 1],
  meditative: [1, 1], pool: [2, 1], courbet: [2, 1], sea: [2, 1], sunset: [2, 1], creebet: [2, 1],
  wanderer: [1, 2], graham: [1, 2], prairie_ride: [1, 2],
  match: [2, 2], bust: [2, 2], stage: [2, 2], void: [2, 2], skull_and_roses: [2, 2], wither: [2, 2],
  baroque: [2, 2], humble: [2, 2], earth: [2, 2], wind: [2, 2], water: [2, 2], fire: [2, 2],
  bouquet: [3, 3], cavebird: [3, 3], cotan: [3, 3], endboss: [3, 3], fern: [3, 3], owlemons: [3, 3],
  sunflowers: [3, 3], tides: [3, 3], backyard: [3, 4], pond: [3, 4],
  fighters: [4, 2], changing: [4, 2], finding: [4, 2], lowmist: [4, 2], passage: [4, 2],
  skeleton: [4, 3], donkey_kong: [4, 3], pointer: [4, 4], pigscene: [4, 4], burning_skull: [4, 4],
  orb: [4, 4], unpacked: [4, 4],
};

function stripNs(s: string): string {
  return s.startsWith("minecraft:") ? s.slice("minecraft:".length) : s;
}

/** 1-pixel alpha bleed so transparent fringes on leaves/bars/glass don't darken on edge sampling. */
function alphaBleed(img: RgbaImage): RgbaImage {
  const { width, height, data } = img;
  const out = new Uint8Array(data);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (data[i + 3]! > 10) continue;
      let r = 0, g = 0, b = 0, cnt = 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const ni = (ny * width + nx) * 4;
        if (data[ni + 3]! > 10) {
          r += data[ni]!; g += data[ni + 1]!; b += data[ni + 2]!; cnt++;
        }
      }
      if (cnt > 0) {
        out[i] = Math.round(r / cnt);
        out[i + 1] = Math.round(g / cnt);
        out[i + 2] = Math.round(b / cnt);
      }
    }
  }
  return { width, height, data: out };
}

function makeSolidTile(rgba: readonly [number, number, number, number], size = 16): RgbaImage {
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    data[i * 4] = rgba[0]; data[i * 4 + 1] = rgba[1]; data[i * 4 + 2] = rgba[2]; data[i * 4 + 3] = rgba[3];
  }
  return { width: size, height: size, data };
}

function makeMissingTile(size = 16): RgbaImage {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const m = ((x < size / 2) !== (y < size / 2));
      const i = (y * size + x) * 4;
      data[i] = m ? 220 : 32; data[i + 1] = m ? 50 : 32; data[i + 2] = m ? 220 : 32; data[i + 3] = 255;
    }
  }
  return { width: size, height: size, data };
}

class DynamicCpuAtlas implements TextureAtlasProvider {
  readonly width: number;
  readonly height: number;
  readonly pngBytes: Uint8Array;
  private readonly uvMap = new Map<string, UV>();
  private readonly translucentKeys: ReadonlySet<string>;
  private readonly fallbackUv: UV;

  constructor(tiles: ReadonlyMap<string, RgbaImage>, translucentKeys: ReadonlySet<string> = new Set()) {
    this.translucentKeys = translucentKeys;
    // 4px clamped border extrusion supports up to mip level 2 (4 -> 2 -> 1px) with zero tile bleeding!
    const PAD = 4;
    const boxes: Array<{ w: number; h: number; x?: number; y?: number; key: string; img: RgbaImage }> = [];
    for (const [key, img] of tiles.entries()) {
      boxes.push({ w: img.width + PAD * 2, h: img.height + PAD * 2, key, img });
    }
    const { w, h } = potpack(boxes);
    const atlasW = Math.min(4096, Math.max(64, w));
    const atlasH = Math.min(4096, Math.max(64, h));
    const rgba = new Uint8Array(atlasW * atlasH * 4);

    for (const b of boxes) {
      const bx = b.x ?? 0;
      const by = b.y ?? 0;
      const { width: tw, height: th, data: td } = b.img;
      if (bx + tw + PAD * 2 > atlasW || by + th + PAD * 2 > atlasH) continue;
      // Copy tile + 4px clamped border extrusion to prevent mipmap/anisotropic seam bleeding
      for (let py = -PAD; py < th + PAD; py++) {
        const sy = Math.max(0, Math.min(th - 1, py));
        const dy = by + PAD + py;
        for (let px = -PAD; px < tw + PAD; px++) {
          const sx = Math.max(0, Math.min(tw - 1, px));
          const dx = bx + PAD + px;
          const sOff = (sy * tw + sx) * 4;
          const dOff = (dy * atlasW + dx) * 4;
          rgba[dOff] = td[sOff]!;
          rgba[dOff + 1] = td[sOff + 1]!;
          rgba[dOff + 2] = td[sOff + 2]!;
          rgba[dOff + 3] = td[sOff + 3]!;
        }
      }
      this.uvMap.set(b.key, [
        (bx + PAD) / atlasW,
        (by + PAD) / atlasH,
        (bx + PAD + tw) / atlasW,
        (by + PAD + th) / atlasH,
      ]);
    }

    this.width = atlasW;
    this.height = atlasH;
    this.pngBytes = encodePng({ width: atlasW, height: atlasH, data: rgba, channels: 4, depth: 8 });
    this.fallbackUv = this.uvMap.get("__missing__") ?? [0, 0, 1, 1];
  }

  getTextureAtlas(): ReturnType<TextureAtlasProvider["getTextureAtlas"]> {
    throw new Error("Node DynamicCpuAtlas uses pngBytes directly");
  }

  getTextureUV(texture: Identifier): UV {
    const key = `${texture.namespace}:${texture.path}`;
    return this.uvMap.get(key) ?? this.uvMap.get(`minecraft:${texture.path}`) ?? this.fallbackUv;
  }

  getUvByKey(key: string): UV {
    return this.uvMap.get(key) ?? this.fallbackUv;
  }

  hasKey(key: string): boolean {
    return this.uvMap.has(key);
  }

  isTranslucentTexture(key: string): boolean {
    return this.translucentKeys.has(key);
  }

  getPixelSize(): number {
    return 1 / Math.max(this.width, this.height);
  }
}

/**
 * Growable TypedArray MeshAccumulator (D-20): eliminates boxed JS number[] GC churn on 100^3 (300K+ tris) builds
 * and packs 2-byte `aLight = [blockLight*17, skyLight*17]` per vertex for 0ms Day/Night switching.
 */
export class MeshAccumulator {
  private pos: Float32Array;
  private norm: Float32Array;
  private uv: Float32Array;
  private col: Float32Array;
  private light: Uint8Array;
  private idx: Uint32Array;
  private vertCap: number;
  private idxCap: number;
  private vertCount = 0;
  private idxCount = 0;

  constructor(initialQuads = 256) {
    this.vertCap = Math.max(16, initialQuads * 4);
    this.idxCap = Math.max(24, initialQuads * 6);
    this.pos = new Float32Array(this.vertCap * 3);
    this.norm = new Float32Array(this.vertCap * 3);
    this.uv = new Float32Array(this.vertCap * 2);
    this.col = new Float32Array(this.vertCap * 4);
    this.light = new Uint8Array(this.vertCap * 2);
    this.idx = new Uint32Array(this.idxCap);
  }

  private ensureCapacity(extraVerts: number, extraIndices: number): void {
    if (this.vertCount + extraVerts > this.vertCap) {
      let nextCap = this.vertCap;
      while (nextCap < this.vertCount + extraVerts) nextCap *= 2;
      const nextPos = new Float32Array(nextCap * 3);
      nextPos.set(this.pos.subarray(0, this.vertCount * 3));
      this.pos = nextPos;
      const nextNorm = new Float32Array(nextCap * 3);
      nextNorm.set(this.norm.subarray(0, this.vertCount * 3));
      this.norm = nextNorm;
      const nextUv = new Float32Array(nextCap * 2);
      nextUv.set(this.uv.subarray(0, this.vertCount * 2));
      this.uv = nextUv;
      const nextCol = new Float32Array(nextCap * 4);
      nextCol.set(this.col.subarray(0, this.vertCount * 4));
      this.col = nextCol;
      const nextLight = new Uint8Array(nextCap * 2);
      nextLight.set(this.light.subarray(0, this.vertCount * 2));
      this.light = nextLight;
      this.vertCap = nextCap;
    }
    if (this.idxCount + extraIndices > this.idxCap) {
      let nextCap = this.idxCap;
      while (nextCap < this.idxCount + extraIndices) nextCap *= 2;
      const nextIdx = new Uint32Array(nextCap);
      nextIdx.set(this.idx.subarray(0, this.idxCount));
      this.idx = nextIdx;
      this.idxCap = nextCap;
    }
  }

  pushQuad(
    p: readonly [Vec3, Vec3, Vec3, Vec3],
    n: Vec3,
    uvs: readonly [readonly [number, number], readonly [number, number], readonly [number, number], readonly [number, number]],
    cols: readonly [readonly [number, number, number, number], readonly [number, number, number, number], readonly [number, number, number, number], readonly [number, number, number, number]],
    flipDiagonal = false,
    lightPair:
      | readonly [number, number]
      | readonly [readonly [number, number], readonly [number, number], readonly [number, number], readonly [number, number]] = [0, 255],
  ): void {
    this.ensureCapacity(4, 6);
    const base = this.vertCount;
    const isPerVert = typeof lightPair[0] !== "number";
    const sharedBl = isPerVert ? 0 : (lightPair[0] as number);
    const sharedSl = isPerVert ? 255 : (lightPair[1] as number);
    for (let i = 0; i < 4; i++) {
      const vi = base + i;
      const pt = p[i]!;
      const t = uvs[i]!;
      const c = cols[i]!;
      const pOff = vi * 3;
      this.pos[pOff] = pt.x; this.pos[pOff + 1] = pt.y; this.pos[pOff + 2] = pt.z;
      this.norm[pOff] = n.x; this.norm[pOff + 1] = n.y; this.norm[pOff + 2] = n.z;
      const uOff = vi * 2;
      this.uv[uOff] = t[0]; this.uv[uOff + 1] = t[1];
      if (isPerVert) {
        const lp = (lightPair as readonly (readonly [number, number])[])[i]!;
        this.light[uOff] = lp[0];
        this.light[uOff + 1] = lp[1];
      } else {
        this.light[uOff] = sharedBl;
        this.light[uOff + 1] = sharedSl;
      }
      const cOff = vi * 4;
      this.col[cOff] = c[0]; this.col[cOff + 1] = c[1]; this.col[cOff + 2] = c[2]; this.col[cOff + 3] = c[3];
    }
    const iOff = this.idxCount;
    if (flipDiagonal) {
      this.idx[iOff] = base + 1; this.idx[iOff + 1] = base + 2; this.idx[iOff + 2] = base + 3;
      this.idx[iOff + 3] = base + 1; this.idx[iOff + 4] = base + 3; this.idx[iOff + 5] = base + 0;
    } else {
      this.idx[iOff] = base + 0; this.idx[iOff + 1] = base + 1; this.idx[iOff + 2] = base + 2;
      this.idx[iOff + 3] = base + 0; this.idx[iOff + 4] = base + 2; this.idx[iOff + 5] = base + 3;
    }
    this.vertCount += 4;
    this.idxCount += 6;
  }

  pushBox(
    x0: number, y0: number, z0: number,
    x1: number, y1: number, z1: number,
    uvRect: UV,
    color: readonly [number, number, number, number],
    lightPair: readonly [number, number] = [0, 255],
    faceMask = 0b111111,
  ): void {
    if (faceMask === 0) return;
    const [u0, v0, u1, v1] = uvRect;
    const uvQuad: readonly [readonly [number, number], readonly [number, number], readonly [number, number], readonly [number, number]] = [
      [u0, v1], [u1, v1], [u1, v0], [u0, v0],
    ];
    const faces: Array<{ bit: number; pts: [Vec3, Vec3, Vec3, Vec3]; n: Vec3; shade: number }> = [
      { bit: 1, pts: [{ x: x0, y: y1, z: z1 }, { x: x1, y: y1, z: z1 }, { x: x1, y: y1, z: z0 }, { x: x0, y: y1, z: z0 }], n: { x: 0, y: 1, z: 0 }, shade: 1.0 },
      { bit: 2, pts: [{ x: x0, y: y0, z: z0 }, { x: x1, y: y0, z: z0 }, { x: x1, y: y0, z: z1 }, { x: x0, y: y0, z: z1 }], n: { x: 0, y: -1, z: 0 }, shade: 0.58 },
      { bit: 4, pts: [{ x: x0, y: y0, z: z1 }, { x: x1, y: y0, z: z1 }, { x: x1, y: y1, z: z1 }, { x: x0, y: y1, z: z1 }], n: { x: 0, y: 0, z: 1 }, shade: 0.86 },
      { bit: 8, pts: [{ x: x1, y: y0, z: z0 }, { x: x0, y: y0, z: z0 }, { x: x0, y: y1, z: z0 }, { x: x1, y: y1, z: z0 }], n: { x: 0, y: 0, z: -1 }, shade: 0.86 },
      { bit: 16, pts: [{ x: x1, y: y0, z: z1 }, { x: x1, y: y0, z: z0 }, { x: x1, y: y1, z: z0 }, { x: x1, y: y1, z: z1 }], n: { x: 1, y: 0, z: 0 }, shade: 0.76 },
      { bit: 32, pts: [{ x: x0, y: y0, z: z0 }, { x: x0, y: y0, z: z1 }, { x: x0, y: y1, z: z1 }, { x: x0, y: y1, z: z0 }], n: { x: -1, y: 0, z: 0 }, shade: 0.76 },
    ];
    for (const f of faces) {
      if ((faceMask & f.bit) === 0) continue;
      const c: readonly [number, number, number, number] = [
        color[0] * f.shade, color[1] * f.shade, color[2] * f.shade, color[3],
      ];
      this.pushQuad(f.pts, f.n, uvQuad, [c, c, c, c], false, lightPair);
    }
  }

  toBuffers(): PackedMeshBuffers {
    return {
      positions: this.pos.slice(0, this.vertCount * 3),
      normals: this.norm.slice(0, this.vertCount * 3),
      uvs: this.uv.slice(0, this.vertCount * 2),
      colors: this.col.slice(0, this.vertCount * 4),
      lights: this.light.slice(0, this.vertCount * 2),
      indices: this.idx.slice(0, this.idxCount),
      quadCount: this.vertCount / 4,
    };
  }
}

function emptyPackedMesh(): PackedMeshBuffers {
  return {
    positions: new Float32Array(0),
    normals: new Float32Array(0),
    uvs: new Float32Array(0),
    colors: new Float32Array(0),
    lights: new Uint8Array(0),
    indices: new Uint32Array(0),
    quadCount: 0,
  };
}

function mergePackedMeshes(a: PackedMeshBuffers, b: PackedMeshBuffers): PackedMeshBuffers {
  if (a.quadCount === 0) return b;
  if (b.quadCount === 0) return a;
  const aVerts = a.positions.length / 3;
  const bVerts = b.positions.length / 3;
  const positions = new Float32Array((aVerts + bVerts) * 3);
  positions.set(a.positions, 0);
  positions.set(b.positions, a.positions.length);
  const normals = new Float32Array((aVerts + bVerts) * 3);
  normals.set(a.normals, 0);
  normals.set(b.normals, a.normals.length);
  const uvs = new Float32Array((aVerts + bVerts) * 2);
  uvs.set(a.uvs, 0);
  uvs.set(b.uvs, a.uvs.length);
  const colors = new Float32Array((aVerts + bVerts) * 4);
  colors.set(a.colors, 0);
  colors.set(b.colors, a.colors.length);
  const lights = new Uint8Array((aVerts + bVerts) * 2);
  if (a.lights) lights.set(a.lights, 0);
  if (b.lights) lights.set(b.lights, aVerts * 2);
  const indices = new Uint32Array(a.indices.length + b.indices.length);
  indices.set(a.indices, 0);
  for (let i = 0; i < b.indices.length; i++) indices[a.indices.length + i] = b.indices[i]! + aVerts;
  return { positions, normals, uvs, colors, lights, indices, quadCount: a.quadCount + b.quadCount };
}

function classifyClayColorKey(blockId: string): keyof typeof CLAY_SWATCHES {
  if (!blockId.startsWith("minecraft:")) return "mod";
  if (/(redstone|repeater|comparator|piston|observer|hopper|dispenser|dropper|crafter|rail|slime_block|honey_block|copper_bulb|lever|button|pressure_plate)/.test(blockId)) return "redstone";
  if (/(chest|furnace|enchanting_table|bed|crafting_table|barrel|anvil|shulker_box|sign|lectern|brewing_stand|smoker)/.test(blockId)) return "functional";
  if (/(glass|door|trapdoor|pane|iron_bars|grate|water)/.test(blockId)) return "glass";
  if (/(grass_block|dirt_path|grass_path|dirt|stone$|deepslate$|granite|diorite|andesite|sand$|gravel|leaves|short_grass|tall_grass|^minecraft:grass$|fern|flower|tulip|poppy|dandelion|farmland|wheat|carrot|potato|beetroot|moss|water|lava)/.test(blockId)) return "ground";
  if (/(stairs|slab|roof|terracotta|brick)/.test(blockId)) return "roof";
  if (/(log|wood|pillar|fence|wall$|post)/.test(blockId)) return "pillar";
  return "wall";
}

function isSemiTransparentBlock(blockId: string): boolean {
  return (
    blockId.includes("stained_glass") ||
    blockId === "minecraft:water" ||
    blockId === "minecraft:ice" ||
    blockId === "minecraft:slime_block" ||
    blockId === "minecraft:honey_block" ||
    blockId === "minecraft:tinted_glass"
  );
}

function hasPartialAlpha(img: RgbaImage): boolean {
  const { data } = img;
  for (let i = 3; i < data.length; i += 4) {
    const a = data[i]!;
    if (a > 8 && a < 248) return true;
  }
  return false;
}

function resolveChestTextureBase(blockId: string): string | null {
  if (blockId === "minecraft:chest") return "normal";
  if (blockId === "minecraft:trapped_chest") return "trapped";
  if (blockId === "minecraft:ender_chest") return "ender";
  const short = stripNs(blockId).replace(/^waxed_/, "");
  if (short === "copper_chest") return "copper";
  if (short === "exposed_copper_chest") return "copper_exposed";
  if (short === "weathered_copper_chest") return "copper_weathered";
  if (short === "oxidized_copper_chest") return "copper_oxidized";
  return null;
}

/**
 * Emits a real MC 1.15–1.21.11 entity-textured Chest / Double Chest (`single` / `left` / `right`)
 * with proper Y-flipped entity UVs, seamless connected double-chest halves, and centered 2px latch.
 */
function emitTexturedChest(
  acc: MeshAccumulator,
  x: number,
  y: number,
  z: number,
  facing: string | undefined,
  chestType: "single" | "left" | "right",
  atlasUv: UV,
  lightPair: readonly [number, number],
): void {
  const [au0, av0, au1, av1] = atlasUv;
  const aw = au1 - au0;
  const ah = av1 - av0;
  const rotFacing = facing === "west" || facing === "north" || facing === "east" ? facing : "south";

  const rotPt = (lx: number, ly: number, lz: number): Vec3 => {
    const cx = lx - 0.5;
    const cz = lz - 0.5;
    if (rotFacing === "west") return { x: x + 0.5 - cz, y: y + ly, z: z + 0.5 + cx };
    if (rotFacing === "north") return { x: x + 0.5 - cx, y: y + ly, z: z + 0.5 - cz };
    if (rotFacing === "east") return { x: x + 0.5 + cz, y: y + ly, z: z + 0.5 - cx };
    return { x: x + lx, y: y + ly, z: z + lz };
  };
  const rotNorm = (nx: number, ny: number, nz: number): Vec3 => {
    if (rotFacing === "west") return { x: -nz, y: ny, z: nx };
    if (rotFacing === "north") return { x: -nx, y: ny, z: -nz };
    if (rotFacing === "east") return { x: nz, y: ny, z: -nx };
    return { x: nx, y: ny, z: nz };
  };

  // MC 1.15+ chest entity texture is 64x64 with Y-flipped side strips (vBottom < vTop in PNG coords!).
  const uvRect = (px0: number, py0: number, px1: number, py1: number, flipV: boolean): readonly [readonly [number, number], readonly [number, number], readonly [number, number], readonly [number, number]] => {
    const u0 = au0 + (px0 / 64) * aw;
    const u1 = au0 + (px1 / 64) * aw;
    const v0 = av0 + (py0 / 64) * ah;
    const v1 = av0 + (py1 / 64) * ah;
    if (flipV) {
      // Bottom of quad -> v0 (smaller py), Top of quad -> v1 (larger py)
      return [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
    }
    return [[u0, v1], [u1, v1], [u1, v0], [u0, v0]];
  };

  const pushPart = (
    x0: number, y0: number, z0: number,
    x1: number, y1: number, z1: number,
    faceUvs: Partial<Record<"up" | "down" | "front" | "back" | "left" | "right", readonly [readonly [number, number], readonly [number, number], readonly [number, number], readonly [number, number]]>>,
  ) => {
    const emit = (pts: [Vec3, Vec3, Vec3, Vec3], n: Vec3, uvs: readonly [readonly [number, number], readonly [number, number], readonly [number, number], readonly [number, number]] | undefined) => {
      if (!uvs) return;
      const sh = directionalShade(n);
      const c: readonly [number, number, number, number] = [sh, sh, sh, 1];
      acc.pushQuad(pts, n, uvs, [c, c, c, c], false, lightPair);
    };
    emit([rotPt(x0, y1, z1), rotPt(x1, y1, z1), rotPt(x1, y1, z0), rotPt(x0, y1, z0)], rotNorm(0, 1, 0), faceUvs.up);
    emit([rotPt(x0, y0, z0), rotPt(x1, y0, z0), rotPt(x1, y0, z1), rotPt(x0, y0, z1)], rotNorm(0, -1, 0), faceUvs.down);
    emit([rotPt(x0, y0, z1), rotPt(x1, y0, z1), rotPt(x1, y1, z1), rotPt(x0, y1, z1)], rotNorm(0, 0, 1), faceUvs.front);
    emit([rotPt(x1, y0, z0), rotPt(x0, y0, z0), rotPt(x0, y1, z0), rotPt(x1, y1, z0)], rotNorm(0, 0, -1), faceUvs.back);
    emit([rotPt(x1, y0, z1), rotPt(x1, y0, z0), rotPt(x1, y1, z0), rotPt(x1, y1, z1)], rotNorm(1, 0, 0), faceUvs.left);
    emit([rotPt(x0, y0, z0), rotPt(x0, y0, z1), rotPt(x0, y1, z1), rotPt(x0, y1, z0)], rotNorm(-1, 0, 0), faceUvs.right);
  };

  // Horizontal bounds in canonical south-facing local space:
  // single: [1/16 .. 15/16]; left (connects -X): [0 .. 15/16]; right (connects +X): [1/16 .. 1]
  const bx0 = chestType === "left" ? 0 : 1 / 16;
  const bx1 = chestType === "right" ? 1 : 15 / 16;
  const bz0 = 1 / 16;
  const bz1 = 15 / 16;

  if (chestType === "single") {
    // Base [0..9/16] (full 10px strip 33..43 so top dark border rim is preserved; `down` at px 14..28!)
    pushPart(bx0, 0, bz0, bx1, 9 / 16, bz1, {
      down: uvRect(14, 19, 28, 33, false),
      front: uvRect(42, 33, 56, 43, true),
      back: uvRect(14, 33, 28, 43, true),
      left: uvRect(28, 33, 42, 43, true),
      right: uvRect(0, 33, 14, 43, true),
    });
    // Lid [9/16..14/16]
    pushPart(bx0, 9 / 16, bz0, bx1, 14 / 16, bz1, {
      up: uvRect(28, 0, 42, 14, false),
      front: uvRect(42, 14, 56, 19, true),
      back: uvRect(14, 14, 28, 19, true),
      left: uvRect(28, 14, 42, 19, true),
      right: uvRect(0, 14, 14, 19, true),
    });
    // Protruding Latch (2x4x1 px centered at front)
    pushPart(7 / 16, 7 / 16, 15 / 16, 9 / 16, 11 / 16, 1, {
      up: uvRect(1, 0, 3, 1, false),
      down: uvRect(3, 0, 5, 1, false),
      front: uvRect(1, 1, 3, 5, true),
      left: uvRect(3, 1, 4, 5, true),
      right: uvRect(0, 1, 1, 5, true),
    });
  } else if (chestType === "left") {
    // Connects flush on -X (omit right/-X internal seam face!).
    // Front & Back horizontal U reversed (58->43 / 29->14) so open wood meets center seam and dark border sits at outer corner!
    pushPart(bx0, 0, bz0, bx1, 9 / 16, bz1, {
      down: uvRect(14, 19, 29, 33, false),
      front: uvRect(58, 33, 43, 43, true),
      back: uvRect(29, 33, 14, 43, true),
      left: uvRect(29, 33, 43, 43, true),
    });
    pushPart(bx0, 9 / 16, bz0, bx1, 14 / 16, bz1, {
      up: uvRect(29, 0, 44, 14, false),
      front: uvRect(58, 14, 43, 19, true),
      back: uvRect(29, 14, 14, 19, true),
      left: uvRect(29, 14, 43, 19, true),
    });
    // Left half-latch flush at seam edge x=[0..1/16]
    pushPart(0, 7 / 16, 15 / 16, 1 / 16, 11 / 16, 1, {
      up: uvRect(1, 0, 2, 1, false),
      down: uvRect(2, 0, 3, 1, false),
      front: uvRect(1, 1, 2, 5, true),
      left: uvRect(2, 1, 3, 5, true),
    });
  } else {
    // type === "right": connects flush on +X (omit left/+X internal seam face!)
    pushPart(bx0, 0, bz0, bx1, 9 / 16, bz1, {
      down: uvRect(14, 19, 29, 33, false),
      front: uvRect(58, 33, 43, 43, true),
      back: uvRect(29, 33, 14, 43, true),
      right: uvRect(0, 33, 14, 43, true),
    });
    pushPart(bx0, 9 / 16, bz0, bx1, 14 / 16, bz1, {
      up: uvRect(29, 0, 44, 14, false),
      front: uvRect(58, 14, 43, 19, true),
      back: uvRect(29, 14, 14, 19, true),
      right: uvRect(0, 14, 14, 19, true),
    });
    // Right half-latch flush at seam edge x=[15/16..1]
    pushPart(15 / 16, 7 / 16, 15 / 16, 1, 11 / 16, 1, {
      up: uvRect(1, 0, 2, 1, false),
      down: uvRect(2, 0, 3, 1, false),
      front: uvRect(1, 1, 2, 5, true),
      right: uvRect(0, 1, 1, 5, true),
    });
  }
}

/**
 * Classic Minecraft 4-neighbor vertex Ambient Occlusion + Smooth Lighting (interpolated blockLight & skyLight)
 * for axis-aligned face quads. Uses zero heap allocations per vertex by returning a compact tuple.
 */
function computeVertexAoAndLight(
  isOpaqueAt: (x: number, y: number, z: number) => boolean,
  sampleLightCell: (x: number, y: number, z: number, fallbackBl: number, fallbackSl: number) => readonly [number, number],
  bx: number, by: number, bz: number,
  selfBl: number, selfSl: number,
  vPos: Vec3,
  normal: Vec3,
): { readonly ao: number; readonly blByte: number; readonly slByte: number } {
  const ax = Math.abs(normal.x), ay = Math.abs(normal.y), az = Math.abs(normal.z);
  const lx = vPos.x - bx;
  const ly = vPos.y - by;
  const lz = vPos.z - bz;
  let nx = 0, ny = 0, nz = 0;
  let u1x = 0, u1y = 0, u1z = 0;
  let u2x = 0, u2y = 0, u2z = 0;

  if (ay >= ax && ay >= az) {
    ny = normal.y > 0 ? 1 : -1;
    u1x = lx >= 0.5 ? 1 : -1;
    u2z = lz >= 0.5 ? 1 : -1;
  } else if (ax >= ay && ax >= az) {
    nx = normal.x > 0 ? 1 : -1;
    u1y = ly >= 0.5 ? 1 : -1;
    u2z = lz >= 0.5 ? 1 : -1;
  } else {
    nz = normal.z > 0 ? 1 : -1;
    u1x = lx >= 0.5 ? 1 : -1;
    u2y = ly >= 0.5 ? 1 : -1;
  }

  const px = bx + nx, py = by + ny, pz = bz + nz;
  const s1x = px + u1x, s1y = py + u1y, s1z = pz + u1z;
  const s2x = px + u2x, s2y = py + u2y, s2z = pz + u2z;
  const cx = px + u1x + u2x, cy = py + u1y + u2y, cz = pz + u1z + u2z;

  const s1 = isOpaqueAt(s1x, s1y, s1z) ? 1 : 0;
  const s2 = isOpaqueAt(s2x, s2y, s2z) ? 1 : 0;
  const c = isOpaqueAt(cx, cy, cz) ? 1 : 0;
  const aoLevel = s1 && s2 ? 0 : 3 - (s1 + s2 + c);
  const ao = aoLevel === 0 ? 0.52 : aoLevel === 1 ? 0.70 : aoLevel === 2 ? 0.85 : 1.0;

  // MC 4-corner smooth lighting: average non-opaque face neighbors (never bleed diagonally through s1 && s2!)
  const l0 = sampleLightCell(px, py, pz, selfBl, selfSl);
  let sumBl = selfBl > l0[0] ? selfBl : l0[0];
  let sumSl = selfSl > l0[1] ? selfSl : l0[1];
  let cnt = 1;
  if (!s1) {
    const l1 = sampleLightCell(s1x, s1y, s1z, sumBl, sumSl);
    sumBl += l1[0];
    sumSl += l1[1];
    cnt++;
  }
  if (!s2) {
    const l2 = sampleLightCell(s2x, s2y, s2z, sumBl / cnt, sumSl / cnt);
    sumBl += l2[0];
    sumSl += l2[1];
    cnt++;
  }
  if (!(s1 && s2) && !c) {
    const lc = sampleLightCell(cx, cy, cz, sumBl / cnt, sumSl / cnt);
    sumBl += lc[0];
    sumSl += lc[1];
    cnt++;
  }

  const avgBl = sumBl / cnt;
  const finalBl = selfBl > avgBl ? selfBl : avgBl;
  return {
    ao,
    blByte: Math.max(0, Math.min(255, Math.round(finalBl * 17))),
    slByte: Math.max(0, Math.min(255, Math.round((sumSl / cnt) * 17))),
  };
}

function directionalShade(n: Vec3): number {
  const ax = Math.abs(n.x), ay = Math.abs(n.y), az = Math.abs(n.z);
  if (ay >= ax && ay >= az) return n.y >= 0 ? 1.0 : 0.56;
  if (az >= ax) return 0.86;
  return 0.74;
}

type ResourceProviderBundle = {
  definitions: Map<string, BlockDefinition>;
  models: Map<string, BlockModel>;
  modelProvider: BlockModelProvider;
  collectTextureIds: (modelId: string, out: Set<string>) => void;
};

const resourceProviderCache = new WeakMap<ResolvedResourceStack, ResourceProviderBundle>();

function createResourceProviders(stack: ResolvedResourceStack): ResourceProviderBundle {
  const cached = resourceProviderCache.get(stack);
  if (cached) return cached;
  const definitions = new Map<string, BlockDefinition>();
  const models = new Map<string, BlockModel>();
  const rawModelJson = new Map<string, Record<string, unknown>>();

  for (const [filePath, bytes] of stack.mergedFiles.entries()) {
    if (filePath.startsWith("assets/minecraft/blockstates/") && filePath.endsWith(".json")) {
      const name = filePath.slice("assets/minecraft/blockstates/".length, -".json".length);
      try {
        const json = JSON.parse(new TextDecoder().decode(bytes));
        definitions.set(`minecraft:${name}`, BlockDefinition.fromJson(json));
      } catch {
        // Skip malformed custom pack JSON gracefully
      }
    } else if (filePath.startsWith("assets/minecraft/models/block/") && filePath.endsWith(".json")) {
      const rel = filePath.slice("assets/minecraft/models/".length, -".json".length);
      try {
        const json = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
        rawModelJson.set(`minecraft:${rel}`, json);
        models.set(`minecraft:${rel}`, BlockModel.fromJson(json));
      } catch {
        // Skip malformed custom pack JSON gracefully
      }
    }
  }

  const modelProvider: BlockModelProvider = {
    getBlockModel(id: Identifier): BlockModel | null {
      return models.get(`${id.namespace}:${id.path}`) ?? models.get(`minecraft:${id.path}`) ?? null;
    },
  };
  for (const m of models.values()) {
    try { m.flatten(modelProvider); } catch { /* ignore broken custom parent */ }
  }

  const collectTextureIds = (modelId: string, out: Set<string>, depth = 0): void => {
    if (depth > 8) return;
    const key = modelId.includes(":") ? modelId : `minecraft:${modelId}`;
    const json = rawModelJson.get(key);
    if (!json) return;
    if (json.textures && typeof json.textures === "object") {
      for (const val of Object.values(json.textures as Record<string, unknown>)) {
        const str = typeof val === "string" ? val : (val && typeof val === "object" && typeof (val as { sprite?: string }).sprite === "string" ? (val as { sprite: string }).sprite : null);
        if (str && !str.startsWith("#")) {
          out.add(str.includes(":") ? str : `minecraft:${str}`);
        }
      }
    }
    if (typeof json.parent === "string") collectTextureIds(json.parent, out, depth + 1);
  };

  const result = { definitions, models, modelProvider, collectTextureIds };
  resourceProviderCache.set(stack, result);
  return result;
}

function resolveFacingOffsets(facing: CardinalDir | undefined): { dx: number; dz: number } {
  if (facing === "north") return { dx: 0, dz: -1 };
  if (facing === "south") return { dx: 0, dz: 1 };
  if (facing === "east") return { dx: 1, dz: 0 };
  if (facing === "west") return { dx: -1, dz: 0 };
  return { dx: 0, dz: 1 };
}

const atlasByStackCache = new WeakMap<ResolvedResourceStack, Map<string, DynamicCpuAtlas>>();

/**
 * Computes exact per-voxel change mask comparing `baseIr` vs `curIr` (anchored via `baseOffset`).
 * Captures both explicit script edits AND `postEditSnap2Hop` neighbor updates while excluding no-op writes!
 */
export function computeChangedVoxelMask(
  baseIr: CanonicalVoxelIR,
  curIr: CanonicalVoxelIR,
  baseOffset: Vec3,
): {
  readonly changedMask: Uint8Array;
  readonly changedCount: number;
  readonly removedCount: number;
} {
  const sx = curIr.size.x, sy = curIr.size.y, sz = curIr.size.z;
  const vol = sx * sy * sz;
  const changedMask = new Uint8Array(vol);
  const bsx = baseIr.size.x, bsy = baseIr.size.y, bsz = baseIr.size.z;
  const isAir = (id: string) => id === "minecraft:air" || id === "minecraft:cave_air" || id === "minecraft:void_air";

  const baseStateAt = (bx: number, by: number, bz: number): string | null => {
    if (bx < 0 || by < 0 || bz < 0 || bx >= bsx || by >= bsy || bz >= bsz) return null;
    const bi = voxelIndex(bx, by, bz, baseIr.size);
    if (baseIr.presence[bi] !== VoxelPresence.BLOCK) return null;
    const spec = baseIr.palette[baseIr.paletteIndices[bi]!]!;
    return isAir(spec.blockId) ? null : spec.stateStr;
  };

  let changedCount = 0;
  for (let y = 0; y < sy; y++) {
    const by = y - baseOffset.y;
    for (let z = 0; z < sz; z++) {
      const bz = z - baseOffset.z;
      for (let x = 0; x < sx; x++) {
        const ci = voxelIndex(x, y, z, curIr.size);
        const curSpec = curIr.presence[ci] === VoxelPresence.BLOCK ? curIr.palette[curIr.paletteIndices[ci]!]! : null;
        const curStr = curSpec && !isAir(curSpec.blockId) ? curSpec.stateStr : null;
        const baseStr = baseStateAt(x - baseOffset.x, by, bz);
        if (curStr !== null && curStr !== baseStr) {
          changedMask[ci] = 1;
          changedCount++;
        }
      }
    }
  }

  let removedCount = 0;
  for (let by = 0; by < bsy; by++) {
    const cy = by + baseOffset.y;
    for (let bz = 0; bz < bsz; bz++) {
      const cz = bz + baseOffset.z;
      for (let bx = 0; bx < bsx; bx++) {
        const bi = voxelIndex(bx, by, bz, baseIr.size);
        if (baseIr.presence[bi] !== VoxelPresence.BLOCK) continue;
        const bSpec = baseIr.palette[baseIr.paletteIndices[bi]!]!;
        if (isAir(bSpec.blockId)) continue;
        const cx = bx + baseOffset.x;
        let curIsAir = true;
        if (cx >= 0 && cy >= 0 && cz >= 0 && cx < sx && cy < sy && cz < sz) {
          const ci = voxelIndex(cx, cy, cz, curIr.size);
          if (curIr.presence[ci] === VoxelPresence.BLOCK) {
            const cSpec = curIr.palette[curIr.paletteIndices[ci]!]!;
            curIsAir = isAir(cSpec.blockId);
          }
        }
        if (curIsAir) removedCount++;
      }
    }
  }

  return { changedMask, changedCount, removedCount };
}

/**
 * Builds translucent red ghost boxes (in base-anchored coordinates, `uOffset=[0,0,0]`) for base voxels removed to air.
 */
export function buildRemovedDiffOverlayMesh(
  baseIr: CanonicalVoxelIR,
  curIr: CanonicalVoxelIR,
  baseOffset: Vec3,
  whiteUv: UV = [0, 0, 1, 1],
): PackedMeshBuffers {
  const bsx = baseIr.size.x, bsy = baseIr.size.y, bsz = baseIr.size.z;
  const sx = curIr.size.x, sy = curIr.size.y, sz = curIr.size.z;
  const isAir = (id: string) => id === "minecraft:air" || id === "minecraft:cave_air" || id === "minecraft:void_air";
  const removedGrid = new Uint8Array(bsx * bsy * bsz);
  let count = 0;

  for (let by = 0; by < bsy; by++) {
    const cy = by + baseOffset.y;
    for (let bz = 0; bz < bsz; bz++) {
      const cz = bz + baseOffset.z;
      for (let bx = 0; bx < bsx; bx++) {
        const bi = voxelIndex(bx, by, bz, baseIr.size);
        if (baseIr.presence[bi] !== VoxelPresence.BLOCK) continue;
        if (isAir(baseIr.palette[baseIr.paletteIndices[bi]!]!.blockId)) continue;
        const cx = bx + baseOffset.x;
        let curIsAir = true;
        if (cx >= 0 && cy >= 0 && cz >= 0 && cx < sx && cy < sy && cz < sz) {
          const ci = voxelIndex(cx, cy, cz, curIr.size);
          if (curIr.presence[ci] === VoxelPresence.BLOCK) {
            curIsAir = isAir(curIr.palette[curIr.paletteIndices[ci]!]!.blockId);
          }
        }
        if (curIsAir) {
          removedGrid[bi] = 1;
          count++;
        }
      }
    }
  }
  if (count === 0) return emptyPackedMesh();

  const acc = new MeshAccumulator(Math.min(4096, count * 2));
  const isRem = (x: number, y: number, z: number): boolean =>
    x >= 0 && y >= 0 && z >= 0 && x < bsx && y < bsy && z < bsz && removedGrid[voxelIndex(x, y, z, baseIr.size)] === 1;
  const col: readonly [number, number, number, number] = [0.96, 0.24, 0.28, 0.40];
  for (let by = 0; by < bsy; by++) {
    for (let bz = 0; bz < bsz; bz++) {
      for (let bx = 0; bx < bsx; bx++) {
        if (!isRem(bx, by, bz)) continue;
        let mask = 0;
        if (!isRem(bx, by + 1, bz)) mask |= 1;
        if (!isRem(bx, by - 1, bz)) mask |= 2;
        if (!isRem(bx, by, bz + 1)) mask |= 4;
        if (!isRem(bx, by, bz - 1)) mask |= 8;
        if (!isRem(bx + 1, by, bz)) mask |= 16;
        if (!isRem(bx - 1, by, bz)) mask |= 32;
        if (mask !== 0) {
          acc.pushBox(bx + 0.04, by + 0.04, bz + 0.04, bx + 0.96, by + 0.96, bz + 0.96, whiteUv, col, [255, 255], mask);
        }
      }
    }
  }
  return acc.toBuffers();
}

/**
 * Standalone detached 4-tier Locks overlay builder (RED / ORANGE_RESKIN / YELLOW translucent boxes).
 * Zero atlas re-pack; toggleable in 0ms on the GPU.
 */
export function buildLocksOverlayMesh(
  ir: CanonicalVoxelIR,
  permissionMask: Uint8Array,
  whiteUv: UV = [0, 0, 1, 1],
  opts?: {
    readonly cutYMin?: number;
    readonly cutYMax?: number;
    readonly clipBounds?: Bounds3;
    readonly isSkippedNatural?: (idx: number) => boolean;
  },
): PackedMeshBuffers {
  const { size, presence, palette, paletteIndices } = ir;
  const clip = opts?.clipBounds;
  const minXClip = clip ? Math.max(0, clip.min.x) : 0;
  const maxXClip = clip ? Math.min(size.x - 1, clip.max.x) : size.x - 1;
  const minZClip = clip ? Math.max(0, clip.min.z) : 0;
  const maxZClip = clip ? Math.min(size.z - 1, clip.max.z) : size.z - 1;
  const minYClip = Math.max(0, opts?.cutYMin ?? 0, clip ? clip.min.y : 0);
  const maxYClip = Math.min(size.y - 1, opts?.cutYMax ?? size.y - 1, clip ? clip.max.y : size.y - 1);
  const skipNat = opts?.isSkippedNatural;
  const acc = new MeshAccumulator(256);

  const isAirId = (bid: string) =>
    bid === "minecraft:air" || bid === "minecraft:cave_air" || bid === "minecraft:void_air";
  const sameLockAt = (nx: number, ny: number, nz: number, perm: number): boolean => {
    if (nx < minXClip || nx > maxXClip || ny < minYClip || ny > maxYClip || nz < minZClip || nz > maxZClip) {
      return false;
    }
    const ni = voxelIndex(nx, ny, nz, size);
    if (presence[ni] !== VoxelPresence.BLOCK || (skipNat && skipNat(ni))) return false;
    if (permissionMask[ni]! !== perm) return false;
    return !isAirId(palette[paletteIndices[ni]!]!.blockId);
  };

  for (let y = minYClip; y <= maxYClip; y++) {
    for (let z = minZClip; z <= maxZClip; z++) {
      for (let x = minXClip; x <= maxXClip; x++) {
        const i = voxelIndex(x, y, z, size);
        if (presence[i] !== VoxelPresence.BLOCK || (skipNat && skipNat(i))) continue;
        const bid = palette[paletteIndices[i]!]!.blockId;
        if (isAirId(bid)) continue;
        const perm = permissionMask[i]!;
        let color: readonly [number, number, number, number] | null = null;
        if (perm === PermissionCode.RED) color = [0.95, 0.2, 0.2, 0.34];
        else if (perm === PermissionCode.ORANGE_RESKIN) color = [1.0, 0.44, 0.04, 0.44];
        else if (perm === PermissionCode.YELLOW) color = [0.96, 0.78, 0.14, 0.28];
        if (!color) continue;

        // 6-neighbor same-level culling: eliminates ~95% interior lock quads on oceans / massive redstone volumes
        let mask = 0;
        if (!sameLockAt(x, y + 1, z, perm)) mask |= 1;
        if (!sameLockAt(x, y - 1, z, perm)) mask |= 2;
        if (!sameLockAt(x, y, z + 1, perm)) mask |= 4;
        if (!sameLockAt(x, y, z - 1, perm)) mask |= 8;
        if (!sameLockAt(x + 1, y, z, perm)) mask |= 16;
        if (!sameLockAt(x - 1, y, z, perm)) mask |= 32;
        if (mask === 0) continue;

        acc.pushBox(x - 0.015, y - 0.015, z - 0.015, x + 1.015, y + 1.015, z + 1.015, whiteUv, color, [0, 255], mask);
      }
    }
  }
  return acc.toBuffers();
}

/**
 * Standalone detached MiniHUD-style 3D spawnable dark-spot overlay builder (zero atlas re-pack; 0ms GPU toggle):
 * - Red (`skyExposed === 0`): enclosed room/basement/cave (always spawnable)
 * - Amber (`skyExposed === 1`): outdoor roof/yard (night-only spawnable)
 */
export function buildDarkSpotsOverlayMesh(
  darkSpots: SpawnableDarkSpotSet,
  whiteUv: UV = [0, 0, 1, 1],
): DarkSpotsOverlayBuffers {
  const n = darkSpots.count;
  const quadAcc = new MeshAccumulator(Math.max(16, n));
  const linePositions = new Float32Array(n * 4 * 3); // 2 diagonal segments = 4 vertices per dark spot
  const lineColors = new Float32Array(n * 4 * 4);
  const [u0, v0, u1, v1] = whiteUv;
  const uvQuad: readonly [readonly [number, number], readonly [number, number], readonly [number, number], readonly [number, number]] = [
    [u0, v1], [u1, v1], [u1, v0], [u0, v0],
  ];
  const upN: Vec3 = { x: 0, y: 1, z: 0 };

  for (let i = 0; i < n; i++) {
    const fx = darkSpots.coords[i * 3]!;
    const fy = darkSpots.coords[i * 3 + 1]!;
    const fz = darkSpots.coords[i * 3 + 2]!;
    const isNightOnly = darkSpots.skyExposed[i] === 1;
    const fill: readonly [number, number, number, number] = isNightOnly
      ? [1.0, 0.58, 0.12, 0.26]
      : [0.95, 0.16, 0.16, 0.34];
    const lineCol: readonly [number, number, number, number] = isNightOnly
      ? [1.0, 0.65, 0.18, 0.88]
      : [1.0, 0.25, 0.25, 0.94];

    const yQ = fy + 1.02;
    const x0 = fx + 0.08, x1 = fx + 0.92;
    const z0 = fz + 0.08, z1 = fz + 0.92;
    quadAcc.pushQuad(
      [{ x: x0, y: yQ, z: z1 }, { x: x1, y: yQ, z: z1 }, { x: x1, y: yQ, z: z0 }, { x: x0, y: yQ, z: z0 }],
      upN,
      uvQuad,
      [fill, fill, fill, fill],
      false,
      [255, 255],
    );

    const yL = fy + 1.025;
    const pBase = i * 12;
    // Diagonal 1: (x0, z0) -> (x1, z1)
    linePositions[pBase] = x0; linePositions[pBase + 1] = yL; linePositions[pBase + 2] = z0;
    linePositions[pBase + 3] = x1; linePositions[pBase + 4] = yL; linePositions[pBase + 5] = z1;
    // Diagonal 2: (x1, z0) -> (x0, z1)
    linePositions[pBase + 6] = x1; linePositions[pBase + 7] = yL; linePositions[pBase + 8] = z0;
    linePositions[pBase + 9] = x0; linePositions[pBase + 10] = yL; linePositions[pBase + 11] = z1;

    const cBase = i * 16;
    for (let k = 0; k < 4; k++) {
      lineColors[cBase + k * 4] = lineCol[0];
      lineColors[cBase + k * 4 + 1] = lineCol[1];
      lineColors[cBase + k * 4 + 2] = lineCol[2];
      lineColors[cBase + k * 4 + 3] = lineCol[3];
    }
  }

  return {
    quads: quadAcc.toBuffers(),
    lines: { positions: linePositions, colors: lineColors, vertexCount: n * 4 },
    spotCount: n,
  };
}

/**
 * Standalone detached Entities & Shulker Clearance overlay builder (zero atlas re-pack; 0ms GPU toggle).
 */
export function buildEntitiesOverlayMesh(
  ir: CanonicalVoxelIR,
  whiteUv: UV = [0, 0, 1, 1],
  opts?: {
    readonly cutYMin?: number;
    readonly cutYMax?: number;
    readonly clipBounds?: Bounds3;
  },
): PackedMeshBuffers {
  const { size, presence, palette, paletteIndices } = ir;
  const clip = opts?.clipBounds;
  const minXClip = clip ? Math.max(0, clip.min.x) : 0;
  const maxXClip = clip ? Math.min(size.x - 1, clip.max.x) : size.x - 1;
  const minZClip = clip ? Math.max(0, clip.min.z) : 0;
  const maxZClip = clip ? Math.min(size.z - 1, clip.max.z) : size.z - 1;
  const minYClip = Math.max(0, opts?.cutYMin ?? 0, clip ? clip.min.y : 0);
  const maxYClip = Math.min(size.y - 1, opts?.cutYMax ?? size.y - 1, clip ? clip.max.y : size.y - 1);
  const acc = new MeshAccumulator(64);

  // Shulker open-clearance proxies
  for (let y = minYClip; y <= maxYClip; y++) {
    for (let z = minZClip; z <= maxZClip; z++) {
      for (let x = minXClip; x <= maxXClip; x++) {
        const i = voxelIndex(x, y, z, size);
        if (presence[i] !== VoxelPresence.BLOCK) continue;
        const spec = palette[paletteIndices[i]!]!;
        if (!spec.blockId.endsWith("shulker_box")) continue;
        const facingProp = spec.properties.facing;
        const isVert = facingProp === "up" || facingProp === "down";
        const f = isVert ? { dx: 0, dz: 0 } : resolveFacingOffsets(facingProp as CardinalDir | undefined);
        const dy = facingProp === "up" ? 1 : facingProp === "down" ? -1 : 0;
        acc.pushBox(
          x + (f.dx > 0 ? 1 : f.dx < 0 ? -0.5 : 0.1),
          y + (dy > 0 ? 1 : dy < 0 ? -0.5 : 0.1),
          z + (f.dz > 0 ? 1 : f.dz < 0 ? -0.5 : 0.1),
          x + (f.dx > 0 ? 1.5 : f.dx < 0 ? 0 : 0.9),
          y + (dy > 0 ? 1.5 : dy < 0 ? 0 : 0.9),
          z + (f.dz > 0 ? 1.5 : f.dz < 0 ? 0 : 0.9),
          whiteUv,
          [0.82, 0.45, 0.98, 0.35],
        );
      }
    }
  }

  for (const ent of ir.sidecar.entities) {
    const id = ent.meta.id;
    const p = ent.meta.pos;
    if (p.y < minYClip - 1 || p.y > maxYClip + 1 || p.x < minXClip - 1 || p.x > maxXClip + 1 || p.z < minZClip - 1 || p.z > maxZClip + 1) continue;
    if (id === "minecraft:painting") {
      acc.pushBox(p.x - 0.15, p.y - 0.15, p.z - 0.15, p.x + 0.15, p.y + 0.15, p.z + 0.15, whiteUv, [1.0, 0.85, 0.15, 0.5]);
    } else if (id === "minecraft:armor_stand") {
      acc.pushBox(p.x - 0.25, p.y, p.z - 0.25, p.x + 0.25, p.y + 1.975, p.z + 0.25, whiteUv, [0.22, 0.85, 0.96, 0.55]);
    } else if (id !== "minecraft:item_frame" && id !== "minecraft:glow_item_frame") {
      acc.pushBox(p.x - 0.45, p.y, p.z - 0.45, p.x + 0.45, p.y + 1.4, p.z + 0.45, whiteUv, [0.98, 0.56, 0.16, 0.52]);
    }
  }
  return acc.toBuffers();
}

/**
 * Builds complete 3-layer zero-shader meshes + single potpack <=4096^2 CPU atlas + 2-byte `aLight` +
 * detached dynamic overlays (`locks`, `entities`, `darkspots`) + 1-bit occupancy bitmap for DDA picking.
 */
export function buildSceneMeshes(
  ir: CanonicalVoxelIR,
  stack: ResolvedResourceStack,
  options: BuildSceneMeshOptions,
): BuiltSceneMeshes {
  const snapshot = options.snapshot ?? loadMc12111Snapshot();
  const { size, presence, palette, paletteIndices } = ir;
  const clip = options.clipBounds;
  const minXClip = clip ? Math.max(0, clip.min.x) : 0;
  const maxXClip = clip ? Math.min(size.x - 1, clip.max.x) : size.x - 1;
  const minZClip = clip ? Math.max(0, clip.min.z) : 0;
  const maxZClip = clip ? Math.min(size.z - 1, clip.max.z) : size.z - 1;
  const minYClip = Math.max(0, options.cutYMin ?? 0, clip ? clip.min.y : 0);
  const maxY = Math.min(size.y - 1, options.cutYMax ?? size.y - 1, clip ? clip.max.y : size.y - 1);
  const natMasks = options.stripNatural ? computeNaturalMasks(ir) : null;
  const isSkippedNatural = (idx: number): boolean =>
    natMasks !== null &&
    (natMasks.isTerrainMask[idx] === 1 ||
      natMasks.isNatLeafMask[idx] === 1 ||
      natMasks.isNaturalTreeTrunk[idx] === 1 ||
      natMasks.isFloraMask[idx] === 1 ||
      natMasks.isSurfaceGroundTorch[idx] === 1);
  const { definitions, modelProvider, collectTextureIds } = createResourceProviders(stack);

  // Precompute per-palette physics, deepslate definitions, merged props, and clay colors ONCE (50-300 entries vs 1M voxels!)
  const palCache = palette.map((spec) => {
    const blockId = spec.blockId;
    const isAir = blockId === "minecraft:air" || blockId === "minecraft:cave_air" || blockId === "minecraft:void_air";
    const phys = getBlockPhysics(snapshot, spec);
    const isSemi = isSemiTransparentBlock(blockId);
    const isFullCubeOpaque =
      !isAir &&
      phys.occludes &&
      phys.lightBlock === 15 &&
      phys.isFaceSturdyUp &&
      phys.isFaceSturdyDown &&
      phys.isFaceSturdySide &&
      !isSemi;
    const def = isAir ? undefined : definitions.get(blockId);
    const wlDefaults = snapshot.blocks[blockId]?.defaultProperties ?? {};
    const mergedProps = { ...wlDefaults, ...spec.properties };
    let identifier: Identifier | null = null;
    if (def) {
      try { identifier = Identifier.parse(blockId); } catch { identifier = null; }
    }
    const claySw = CLAY_SWATCHES[classifyClayColorKey(blockId)]!;
    const clayColor: readonly [number, number, number, number] = [
      claySw[0] / 255, claySw[1] / 255, claySw[2] / 255, claySw[3] / 255,
    ];
    const texIds: string[] = [];
    return { spec, blockId, isAir, phys, isSemi, isFullCubeOpaque, def, mergedProps, identifier, clayColor, texIds };
  });

  // Collect ONLY textures actually needed for this build (keeps single potpack atlas tiny & crisp!)
  const neededTextures = new Set<string>([
    "minecraft:block/oak_planks",
    "minecraft:block/spruce_planks",
    "minecraft:block/red_wool",
    "minecraft:block/white_wool",
    "minecraft:block/obsidian",
    "minecraft:block/gold_block",
    "minecraft:block/birch_planks",
  ]);

  if (options.mode === "textured") {
    for (const entry of palCache) {
      if (entry.isAir) continue;
      // Collect entity chest textures on demand
      const chestBase = resolveChestTextureBase(entry.blockId);
      if (chestBase) {
        const cType = entry.spec.properties.type;
        const suffix = cType === "left" ? "_left" : cType === "right" ? "_right" : "";
        neededTextures.add(`minecraft:entity/chest/${chestBase}${suffix}`);
        if (suffix) neededTextures.add(`minecraft:entity/chest/${chestBase}`);
        continue;
      }
      if (!entry.def) continue;
      const entrySet = new Set<string>();
      for (const variant of entry.def.getModelVariants(entry.mergedProps)) {
        if (variant?.model) collectTextureIds(variant.model, entrySet);
      }
      for (const tid of entrySet) {
        entry.texIds.push(tid);
        neededTextures.add(tid);
      }
    }
    // Add painting textures present in entities
    for (const ent of ir.sidecar.entities) {
      if (ent.meta.id === "minecraft:painting") {
        const variant = stripNs(String((ent.rawNbt as Record<string, unknown>).variant ?? "kebab"));
        neededTextures.add(`minecraft:painting/${variant}`);
      }
    }
  }

  // Reuse packed CPU atlas when (stack, mode, neededTextures) match (eliminates redundant PNG re-encoding!)
  let stackAtlasCache = atlasByStackCache.get(stack);
  if (!stackAtlasCache) {
    stackAtlasCache = new Map<string, DynamicCpuAtlas>();
    atlasByStackCache.set(stack, stackAtlasCache);
  }
  const atlasCacheKey = `${options.mode}|${[...neededTextures].sort().join(",")}`;
  let atlas = stackAtlasCache.get(atlasCacheKey);
  if (!atlas) {
    const tiles = new Map<string, RgbaImage>();
    const translucentKeys = new Set<string>();
    tiles.set("__missing__", makeMissingTile(16));
    tiles.set("__white__", makeSolidTile([255, 255, 255, 255], 8));
    for (const [k, rgba] of Object.entries(CLAY_SWATCHES)) {
      tiles.set(`__clay_${k}__`, makeSolidTile(rgba, 8));
    }

    if (options.mode === "textured") {
      for (const texKey of neededTextures) {
        const relPath = `assets/minecraft/textures/${stripNs(texKey)}.png`;
        const raw = stack.mergedFiles.get(relPath);
        if (!raw) continue;
        try {
          const decoded = decodeTextureRgbaFrame0(raw, stack.mergedFiles.get(`${relPath}.mcmeta`) ?? false);
          if (hasPartialAlpha(decoded)) {
            translucentKeys.add(texKey);
          }
          tiles.set(texKey, alphaBleed(decoded));
        } catch {
          // Fall back to missing tile
        }
      }
    }
    atlas = new DynamicCpuAtlas(tiles, translucentKeys);
    if (stackAtlasCache.size >= 16) {
      const oldest = stackAtlasCache.keys().next().value;
      if (oldest !== undefined) stackAtlasCache.delete(oldest);
    }
    stackAtlasCache.set(atlasCacheKey, atlas);
  }

  // Auto-promote any custom resource pack block with partial-alpha textures (e.g. tech_pack glass.png & glass_pane!)
  // into the blended translucent pass so soft tinted interiors are never discarded by cutout alpha-test!
  if (options.mode === "textured") {
    for (const entry of palCache) {
      if (entry.isAir || entry.isSemi) continue;
      if (entry.texIds.some((tid) => atlas!.isTranslucentTexture(tid))) {
        entry.isSemi = true;
        entry.isFullCubeOpaque = false;
      }
    }
  }

  const bakeLights = options.includeLights !== false;
  const blockLight = bakeLights ? (options.blockLight ?? computeBlockLight3D(ir, snapshot)) : null;
  const skyLight = bakeLights ? (options.skyLight ?? computeSkyColumnLight(ir, snapshot)) : null;
  const occupancyBits = buildOccupancyBitmap(ir, {
    ...(natMasks ? { naturalMasks: natMasks } : {}),
    ...(options.hideFluids ? { hideFluids: true } : {}),
  });

  const changedMask = options.changedMask;
  const opaqueAcc = new MeshAccumulator(2048);
  const transWaterAcc = new MeshAccumulator(192);
  const transGlassAcc = new MeshAccumulator(192);
  const opaqueChangedAcc = changedMask ? new MeshAccumulator(512) : undefined;
  const transWaterChangedAcc = changedMask ? new MeshAccumulator(96) : undefined;
  const transGlassChangedAcc = changedMask ? new MeshAccumulator(96) : undefined;

  // Fast FULL-CUBE opaque lookup array + column roof height for smooth lighting & perimeter light continuity
  const sx = size.x, sy = size.y, sz = size.z;
  const layer = sx * sz;
  const opaqueGrid = new Uint8Array(sx * sy * sz);
  const colOpaqueTopY = new Int16Array(sx * sz).fill(-1);
  for (let y = minYClip; y <= maxY; y++) {
    const yOff = y * layer;
    for (let z = minZClip; z <= maxZClip; z++) {
      const yzOff = yOff + z * sx;
      const xzOff = z * sx;
      for (let x = minXClip; x <= maxXClip; x++) {
        const i = yzOff + x;
        if (presence[i] !== VoxelPresence.BLOCK || isSkippedNatural(i)) continue;
        if (palCache[paletteIndices[i]!]!.isFullCubeOpaque) {
          opaqueGrid[i] = 1;
          colOpaqueTopY[xzOff + x] = y;
        }
      }
    }
  }
  const isOpaqueAt = (x: number, y: number, z: number): boolean => {
    if (x < minXClip || y < minYClip || z < minZClip || x > maxXClip || y > maxY || z > maxZClip) return false;
    return opaqueGrid[y * layer + z * sx + x] === 1;
  };
  const sameSelfCull = (x: number, y: number, z: number, blockId: string): boolean => {
    if (x < minXClip || y < minYClip || z < minZClip || x > maxXClip || y > maxY || z > maxZClip) return false;
    const i = y * layer + z * sx + x;
    if (isSkippedNatural(i)) return false;
    return presence[i] === VoxelPresence.BLOCK && palette[paletteIndices[i]!]!.blockId === blockId;
  };

  // Precompute a 1-voxel-thick virtual exterior air shell around the 4 horizontal perimeter faces & corners
  // via exact 2D separable Manhattan propagation (`O(sy * (sx + sz))`, <0.2ms on 100^3!).
  // Ensures outer schematic facades receive the exact same warm window/lantern blockLight spill as inner courtyards!
  const ringPerim = 2 * sx + 2 * sz + 4;
  let exteriorBlRing: Uint8Array | null = null;
  const ringIndexOf = (ax: number, az: number): number => {
    if (az === -1 && ax >= -1 && ax <= sx) return ax + 1;
    if (ax === sx && az >= 0 && az <= sz) return sx + 2 + az;
    if (az === sz && ax >= -1 && ax <= sx - 1) return sx + sz + 3 + (sx - 1 - ax);
    if (ax === -1 && az >= 0 && az <= sz - 1) return 2 * sx + sz + 4 + (sz - 1 - az);
    return -1;
  };
  if (blockLight && sx > 0 && sy > 0 && sz > 0) {
    const ring = new Uint8Array(sy * ringPerim);
    for (let y = 0; y < sy; y++) {
      const yLayer = y * layer;
      const row = y * ringPerim;
      // North exterior (z = -1, x = 0..sx-1) seeded from (x, y, 0)
      for (let x = 0; x < sx; x++) {
        const bl = blockLight[yLayer + x]!;
        if (bl > 1) ring[row + x + 1] = bl - 1;
      }
      // East exterior (x = sx, z = 0..sz-1) seeded from (sx-1, y, z)
      const eastBase = row + sx + 2;
      for (let z = 0; z < sz; z++) {
        const bl = blockLight[yLayer + z * sx + (sx - 1)]!;
        if (bl > 1) ring[eastBase + z] = bl - 1;
      }
      // South exterior (z = sz, x = sx-1..0) seeded from (x, y, sz-1)
      const southBase = row + sx + sz + 3;
      const southZOff = (sz - 1) * sx;
      for (let x = 0; x < sx; x++) {
        const bl = blockLight[yLayer + southZOff + x]!;
        if (bl > 1) ring[southBase + (sx - 1 - x)] = bl - 1;
      }
      // West exterior (x = -1, z = sz-1..0) seeded from (0, y, z)
      const westBase = row + 2 * sx + sz + 4;
      for (let z = 0; z < sz; z++) {
        const bl = blockLight[yLayer + z * sx]!;
        if (bl > 1) ring[westBase + (sz - 1 - z)] = bl - 1;
      }

      // Circular horizontal Manhattan propagation (wraps cleanly around all 4 outer corners!)
      for (let p = 1; p < ringPerim; p++) {
        const prev = ring[row + p - 1]!;
        if (prev - 1 > ring[row + p]!) ring[row + p] = prev - 1;
      }
      const wrapFwdMax = Math.min(15, ringPerim - 1);
      if (ring[row + ringPerim - 1]! > 1) {
        let cur = ring[row + ringPerim - 1]! - 1;
        for (let p = 0; p <= wrapFwdMax && cur > 0; p++, cur--) {
          if (cur > ring[row + p]!) ring[row + p] = cur;
        }
      }
      for (let p = ringPerim - 2; p >= 0; p--) {
        const next = ring[row + p + 1]!;
        if (next - 1 > ring[row + p]!) ring[row + p] = next - 1;
      }
      if (ring[row]! > 1) {
        let cur = ring[row]! - 1;
        for (let p = ringPerim - 1; p >= Math.max(0, ringPerim - 16) && cur > 0; p--, cur--) {
          if (cur > ring[row + p]!) ring[row + p] = cur;
        }
      }
    }
    // Vertical separable pass (exact 2D Manhattan light spill along exterior air!)
    for (let y = 1; y < sy; y++) {
      const prevRow = (y - 1) * ringPerim;
      const curRow = y * ringPerim;
      for (let p = 0; p < ringPerim; p++) {
        const v = ring[prevRow + p]! - 1;
        if (v > ring[curRow + p]!) ring[curRow + p] = v;
      }
    }
    for (let y = sy - 2; y >= 0; y--) {
      const nextRow = (y + 1) * ringPerim;
      const curRow = y * ringPerim;
      for (let p = 0; p < ringPerim; p++) {
        const v = ring[nextRow + p]! - 1;
        if (v > ring[curRow + p]!) ring[curRow + p] = v;
      }
    }
    exteriorBlRing = ring;
  }

  // Perimeter-aware light sampler: eliminates harsh night-mode "yin-yang cut" and cold-blue outer facade pillars!
  const sampleLightCell = (ax: number, ay: number, az: number, fallbackBl: number, fallbackSl: number): readonly [number, number] => {
    if (!blockLight || !skyLight) return [0, 15];
    if (ax >= 0 && ay >= 0 && az >= 0 && ax < sx && ay < sy && az < sz) {
      const nIdx = ay * layer + az * sx + ax;
      return [blockLight[nIdx]!, skyLight[nIdx]!];
    }
    if (ay >= sy) {
      let topBl = Math.max(0, fallbackBl - 1);
      if (exteriorBlRing && sy > 0) {
        const rp = ringIndexOf(ax, az);
        if (rp >= 0) topBl = Math.max(topBl, exteriorBlRing[(sy - 1) * ringPerim + rp]! - 1);
      }
      return [topBl, 15];
    }
    if (ay < 0) {
      let botBl = Math.max(0, fallbackBl - 1);
      if (exteriorBlRing && sy > 0) {
        const rp = ringIndexOf(ax, az);
        if (rp >= 0) botBl = Math.max(botBl, exteriorBlRing[rp]! - 1);
      }
      return [botBl, fallbackSl];
    }
    // Horizontal boundary: only suppress sky on true cut-open roofed/underground air cavities
    // (where clamped boundary cell is non-solid AIR strictly beneath an opaque roof), NOT on exposed solid exterior walls!
    const cx = ax < 0 ? 0 : ax >= sx ? sx - 1 : ax;
    const cz = az < 0 ? 0 : az >= sz ? sz - 1 : az;
    const clampedIdx = ay * layer + cz * sx + cx;
    const isCutCavityUnderRoof =
      presence[clampedIdx] !== VoxelPresence.BLOCK && colOpaqueTopY[cz * sx + cx]! > ay;
    const slFallback = isCutCavityUnderRoof ? fallbackSl : 15;
    let blFallback = Math.max(0, fallbackBl - 1);
    if (exteriorBlRing) {
      const rp = ringIndexOf(ax, az);
      if (rp >= 0) {
        const extBl = exteriorBlRing[ay * ringPerim + rp]!;
        if (extBl > blFallback) blFallback = extBl;
      }
    }
    return [blFallback, slFallback];
  };

  const sampleCellLight = (sIdx: number): readonly [number, number] => {
    if (!blockLight || !skyLight) return [0, 255];
    return [blockLight[sIdx]! * 17, skyLight[sIdx]! * 17];
  };

  let minX = 1e9, minY = 1e9, minZ = 1e9, maxX = -1e9, maxYSeen = -1e9, maxZ = -1e9;
  const trackBounds = (x: number, y: number, z: number) => {
    if (x < minX) minX = x; if (y < minY) minY = y; if (z < minZ) minZ = z;
    if (x + 1 > maxX) maxX = x + 1; if (y + 1 > maxYSeen) maxYSeen = y + 1; if (z + 1 > maxZ) maxZ = z + 1;
  };

  const whiteUv = atlas.getUvByKey("__white__");
  const whiteMidU = (whiteUv[0] + whiteUv[2]) * 0.5;
  const whiteMidV = (whiteUv[1] + whiteUv[3]) * 0.5;

  // Reusable scratch arrays for coplanar opposite-normal Z-fighting detection (zero per-block allocation GC!)
  let scratchCap = 32;
  let centroidsX = new Float32Array(scratchCap);
  let centroidsY = new Float32Array(scratchCap);
  let centroidsZ = new Float32Array(scratchCap);
  let normalsX = new Float32Array(scratchCap);
  let normalsY = new Float32Array(scratchCap);
  let normalsZ = new Float32Array(scratchCap);
  let needsNudge = new Uint8Array(scratchCap);

  const emitDeepslateQuads = (
    mesh: Mesh,
    bx: number, by: number, bz: number, sIdx: number,
    target: MeshAccumulator,
    overrideColor?: readonly [number, number, number, number],
  ) => {
    // Detect zero-thickness / ultra-thin coplanar opposite-normal quad pairs (e.g. template_azalea top, cross grass, vines)
    // and nudge each outward along its own normal by 0.0012 blocks to eliminate double-sided Z-fighting completely!
    const quads = mesh.quads;
    const qCount = quads.length;
    if (qCount > scratchCap) {
      scratchCap = Math.max(qCount, scratchCap * 2);
      centroidsX = new Float32Array(scratchCap);
      centroidsY = new Float32Array(scratchCap);
      centroidsZ = new Float32Array(scratchCap);
      normalsX = new Float32Array(scratchCap);
      normalsY = new Float32Array(scratchCap);
      normalsZ = new Float32Array(scratchCap);
      needsNudge = new Uint8Array(scratchCap);
    }
    if (qCount >= 2) {
      needsNudge.fill(0, 0, qCount);
      for (let qi = 0; qi < qCount; qi++) {
        const q = quads[qi]!;
        const vs = q.vertices();
        const nv = q.normal();
        centroidsX[qi] = (vs[0]!.pos.x + vs[1]!.pos.x + vs[2]!.pos.x + vs[3]!.pos.x) * 0.25;
        centroidsY[qi] = (vs[0]!.pos.y + vs[1]!.pos.y + vs[2]!.pos.y + vs[3]!.pos.y) * 0.25;
        centroidsZ[qi] = (vs[0]!.pos.z + vs[1]!.pos.z + vs[2]!.pos.z + vs[3]!.pos.z) * 0.25;
        normalsX[qi] = nv.x;
        normalsY[qi] = nv.y;
        normalsZ[qi] = nv.z;
      }
      for (let a = 0; a < qCount; a++) {
        for (let b = a + 1; b < qCount; b++) {
          const dot = normalsX[a]! * normalsX[b]! + normalsY[a]! * normalsY[b]! + normalsZ[a]! * normalsZ[b]!;
          if (dot > -0.95) continue;
          if (
            Math.abs(centroidsX[a]! - centroidsX[b]!) < 0.004 &&
            Math.abs(centroidsY[a]! - centroidsY[b]!) < 0.004 &&
            Math.abs(centroidsZ[a]! - centroidsZ[b]!) < 0.004
          ) {
            needsNudge[a] = 1;
            needsNudge[b] = 1;
          }
        }
      }
    } else if (qCount === 1) {
      needsNudge[0] = 0;
    }

    for (let qi = 0; qi < qCount; qi++) {
      const q = quads[qi]!;
      const verts = q.vertices();
      const nVec = q.normal();
      const n: Vec3 = { x: nVec.x, y: nVec.y, z: nVec.z };
      const nudge = needsNudge[qi] === 1 ? 0.0012 : 0;
      const shade = directionalShade(n);
      const selfBl = blockLight ? blockLight[sIdx]! : 0;
      const selfSl = skyLight ? skyLight[sIdx]! : 15;
      const pts: Vec3[] = [];
      const uvs: Array<[number, number]> = [];
      const aos: number[] = [];
      const lightPairs: Array<[number, number]> = [];
      const cols: Array<[number, number, number, number]> = [];

      for (let vi = 0; vi < 4; vi++) {
        const v = verts[vi]!;
        const p: Vec3 = {
          x: v.pos.x + bx + n.x * nudge,
          y: v.pos.y + by + n.y * nudge,
          z: v.pos.z + bz + n.z * nudge,
        };
        pts.push(p);
        const { ao, blByte, slByte } = computeVertexAoAndLight(
          isOpaqueAt,
          sampleLightCell,
          bx, by, bz,
          selfBl, selfSl,
          p,
          n,
        );
        aos.push(ao);
        lightPairs.push([blByte, slByte]);
        if (overrideColor) {
          uvs.push([whiteMidU, whiteMidV]);
          cols.push([overrideColor[0] * shade * ao, overrideColor[1] * shade * ao, overrideColor[2] * shade * ao, overrideColor[3]]);
        } else {
          const tc = v.color ?? [1, 1, 1];
          uvs.push(v.texture ? [v.texture[0], v.texture[1]] : [0, 0]);
          cols.push([tc[0] * shade * ao, tc[1] * shade * ao, tc[2] * shade * ao, 1]);
        }
      }
      const lScore0 = aos[0]! + lightPairs[0]![0]! * 0.0005 + lightPairs[0]![1]! * 0.0003;
      const lScore1 = aos[1]! + lightPairs[1]![0]! * 0.0005 + lightPairs[1]![1]! * 0.0003;
      const lScore2 = aos[2]! + lightPairs[2]![0]! * 0.0005 + lightPairs[2]![1]! * 0.0003;
      const lScore3 = aos[3]! + lightPairs[3]![0]! * 0.0005 + lightPairs[3]![1]! * 0.0003;
      const flip = lScore0 + lScore2 < lScore1 + lScore3;
      target.pushQuad(
        pts as [Vec3, Vec3, Vec3, Vec3],
        n,
        uvs as [[number, number], [number, number], [number, number], [number, number]],
        cols as [[number, number, number, number], [number, number, number, number], [number, number, number, number], [number, number, number, number]],
        flip,
        lightPairs as [[number, number], [number, number], [number, number], [number, number]],
      );
    }
  };

  const movingPistonStateByPos = new Map<string, { blockId: string; properties: Record<string, string> }>();
  for (const be of ir.sidecar.blockEntities) {
    if (be.meta.id === "minecraft:piston") {
      const bs = (be.rawNbt as Record<string, unknown>).blockState as { Name?: string; Properties?: Record<string, unknown> } | undefined;
      if (bs?.Name) {
        const props: Record<string, string> = {};
        for (const [k, v] of Object.entries(bs.Properties ?? {})) props[k] = String(v);
        movingPistonStateByPos.set(`${be.pos.x},${be.pos.y},${be.pos.z}`, { blockId: bs.Name, properties: props });
      }
    }
  }

  const hideFluids = Boolean(options.hideFluids);
  const isFluidId = (bid: string): boolean =>
    bid === "minecraft:water" || bid === "minecraft:lava" || bid === "minecraft:bubble_column";
  const sameFluidAt = (x: number, y: number, z: number, blockId: string): boolean => {
    if (x < minXClip || y < minYClip || z < minZClip || x > maxXClip || y > maxY || z > maxZClip) return false;
    const ni = y * layer + z * sx + x;
    if (presence[ni] !== VoxelPresence.BLOCK || isSkippedNatural(ni)) return false;
    const nSpec = palette[paletteIndices[ni]!]!;
    const nb = nSpec.blockId;
    if (blockId === "minecraft:water" || blockId === "minecraft:bubble_column") {
      return nb === "minecraft:water" || nb === "minecraft:bubble_column" || nSpec.properties.waterlogged === "true";
    }
    return nb === blockId;
  };
  const fluidOwnHeight = (x: number, y: number, z: number, blockId: string): number => {
    if (x < minXClip || y < minYClip || z < minZClip || x > maxXClip || y > maxY || z > maxZClip) return -1;
    const ni = y * layer + z * sx + x;
    if (presence[ni] !== VoxelPresence.BLOCK || isSkippedNatural(ni)) return -1;
    const nSpec = palette[paletteIndices[ni]!]!;
    const nb = nSpec.blockId;
    const isWaterFamily = blockId === "minecraft:water" || blockId === "minecraft:bubble_column";
    if (isWaterFamily) {
      if (nb === "minecraft:bubble_column" || nSpec.properties.waterlogged === "true") return 8 / 9;
      if (nb !== "minecraft:water") return -1;
    } else if (nb !== blockId) {
      return -1;
    }
    const rawLvl = Number(nSpec.properties.level ?? "0");
    const lvl = Number.isFinite(rawLvl) ? Math.max(0, Math.min(15, Math.trunc(rawLvl))) : 0;
    if (lvl >= 8) return 1.0; // Falling fluid fills the full block height
    return (8 - lvl) / 9;
  };
  // Vanilla MC LiquidBlockRenderer corner-height average across the 4 cells sharing corner (cx, y, cz)
  const fluidCornerHeight = (cx: number, y: number, cz: number, blockId: string, fallbackH: number): number => {
    let sum = 0;
    let weight = 0;
    for (let dz = -1; dz <= 0; dz++) {
      for (let dx = -1; dx <= 0; dx++) {
        const qx = cx + dx;
        const qz = cz + dz;
        if (sameFluidAt(qx, y + 1, qz, blockId)) return 1.0;
        const fh = fluidOwnHeight(qx, y, qz, blockId);
        if (fh >= 0) {
          if (fh >= 0.8) {
            sum += fh * 10;
            weight += 10;
          } else {
            sum += fh;
            weight += 1;
          }
        } else if (!isOpaqueAt(qx, y, qz)) {
          weight += 1;
        }
      }
    }
    return weight > 0 ? Math.max(0.05, Math.min(1.0, sum / weight)) : fallbackH;
  };

  // Main block meshing loop (static geometry only; dynamic locks/entities/darkspots built detached!)
  for (let y = minYClip; y <= maxY; y++) {
    const yOff = y * layer;
    for (let z = minZClip; z <= maxZClip; z++) {
      const yzOff = yOff + z * sx;
      for (let x = minXClip; x <= maxXClip; x++) {
        const i = yzOff + x;
        if (presence[i] !== VoxelPresence.BLOCK || isSkippedNatural(i)) continue;
        const pEntry = palCache[paletteIndices[i]!]!;
        if (pEntry.isAir) continue;
        const { spec, blockId, isSemi } = pEntry;
        if (hideFluids && isFluidId(blockId)) continue;
        trackBounds(x, y, z);

        const isChanged = changedMask !== undefined && changedMask[i] === 1;
        const oAcc = isChanged ? opaqueChangedAcc! : opaqueAcc;
        const tWaterAcc = isChanged ? transWaterChangedAcc! : transWaterAcc;
        const tGlassAcc = isChanged ? transGlassChangedAcc! : transGlassAcc;
        const target = isSemi ? tGlassAcc : oAcc;

        // Mod block placeholder (D-13)
        if (!blockId.startsWith("minecraft:")) {
          oAcc.pushBox(x, y, z, x + 1, y + 1, z + 1, whiteUv, [0.69, 0.33, 0.88, 1.0], sampleCellLight(i));
          continue;
        }

        // High-frequency proxy #1: Real entity-textured Single & Double Chests (normal, trapped, ender, 1.21.11 copper*)
        const chestBase = resolveChestTextureBase(blockId);
        if (chestBase) {
          const lp = sampleCellLight(i);
          const rawType = spec.properties.type;
          const chestType: "single" | "left" | "right" =
            chestBase !== "ender" && (rawType === "left" || rawType === "right") ? rawType : "single";
          const suffix = chestType === "left" ? "_left" : chestType === "right" ? "_right" : "";
          const exactKey = `minecraft:entity/chest/${chestBase}${suffix}`;
          const singleKey = `minecraft:entity/chest/${chestBase}`;
          if (options.mode === "textured" && (atlas.hasKey(exactKey) || atlas.hasKey(singleKey))) {
            const useKey = atlas.hasKey(exactKey) ? exactKey : singleKey;
            const effectiveType = useKey === exactKey ? chestType : "single";
            emitTexturedChest(oAcc, x, y, z, spec.properties.facing, effectiveType, atlas.getUvByKey(useKey), lp);
          } else {
            const uv = options.mode === "semantic_clay"
              ? atlas.getUvByKey("__clay_functional__")
              : atlas.getUvByKey(blockId === "minecraft:ender_chest" ? "minecraft:block/obsidian" : "minecraft:block/oak_planks");
            const tint: readonly [number, number, number, number] =
              options.mode === "semantic_clay" ? [1, 1, 1, 1] : blockId === "minecraft:ender_chest" ? [0.45, 0.35, 0.6, 1] : [0.85, 0.68, 0.42, 1];
            oAcc.pushBox(x + 0.0625, y, z + 0.0625, x + 0.9375, y + 0.875, z + 0.9375, uv, tint, lp);
            const f = resolveFacingOffsets(spec.properties.facing as CardinalDir | undefined);
            oAcc.pushBox(
              x + 0.4375 + f.dx * 0.44, y + 0.4375, z + 0.4375 + f.dz * 0.44,
              x + 0.5625 + f.dx * 0.48, y + 0.6875, z + 0.5625 + f.dz * 0.48,
              atlas.getUvByKey("minecraft:block/gold_block"), [1, 0.9, 0.4, 1], lp,
            );
          }
          continue;
        }

        // High-frequency proxy #2: Beds
        if (blockId.endsWith("_bed")) {
          const isHead = spec.properties.part === "head";
          const uv = options.mode === "semantic_clay"
            ? atlas.getUvByKey("__clay_functional__")
            : atlas.getUvByKey(isHead ? "minecraft:block/white_wool" : "minecraft:block/red_wool");
          const lp = sampleCellLight(i);
          oAcc.pushBox(x, y + 0.1875, z, x + 1, y + 0.5625, z + 1, uv, [1, 1, 1, 1], lp);
          oAcc.pushBox(x + 0.05, y, z + 0.05, x + 0.25, y + 0.1875, z + 0.25, atlas.getUvByKey("minecraft:block/oak_planks"), [0.8, 0.7, 0.55, 1], lp);
          oAcc.pushBox(x + 0.75, y, z + 0.75, x + 0.95, y + 0.1875, z + 0.95, atlas.getUvByKey("minecraft:block/oak_planks"), [0.8, 0.7, 0.55, 1], lp);
          continue;
        }

        // High-frequency proxy #3: Signs & Wall Signs
        if (blockId.endsWith("_sign")) {
          const isWall = blockId.includes("_wall_");
          const uv = options.mode === "semantic_clay" ? atlas.getUvByKey("__clay_functional__") : atlas.getUvByKey("minecraft:block/oak_planks");
          const lp = sampleCellLight(i);
          if (isWall) {
            const f = spec.properties.facing;
            if (f === "north") oAcc.pushBox(x + 0.05, y + 0.25, z + 0.88, x + 0.95, y + 0.78, z + 1.0, uv, [0.95, 0.88, 0.72, 1], lp);
            else if (f === "south") oAcc.pushBox(x + 0.05, y + 0.25, z, x + 0.95, y + 0.78, z + 0.12, uv, [0.95, 0.88, 0.72, 1], lp);
            else if (f === "west") oAcc.pushBox(x + 0.88, y + 0.25, z + 0.05, x + 1.0, y + 0.78, z + 0.95, uv, [0.95, 0.88, 0.72, 1], lp);
            else oAcc.pushBox(x, y + 0.25, z + 0.05, x + 0.12, y + 0.78, z + 0.95, uv, [0.95, 0.88, 0.72, 1], lp);
          } else {
            oAcc.pushBox(x + 0.44, y, z + 0.44, x + 0.56, y + 0.55, z + 0.56, uv, [0.85, 0.75, 0.6, 1], lp);
            oAcc.pushBox(x + 0.06, y + 0.52, z + 0.44, x + 0.94, y + 1.02, z + 0.56, uv, [0.95, 0.88, 0.72, 1], lp);
          }
          continue;
        }

        // High-frequency proxy #3b: Banners & Wall Banners (16 dye colors, lightweight non-cluttering BE proxy!)
        if (blockId.endsWith("_banner")) {
          const BANNER_RGB: Readonly<Record<string, readonly [number, number, number, number]>> = {
            white: [0.95, 0.95, 0.95, 1], orange: [0.92, 0.50, 0.14, 1], magenta: [0.78, 0.30, 0.74, 1],
            light_blue: [0.28, 0.68, 0.88, 1], yellow: [0.96, 0.84, 0.20, 1], lime: [0.48, 0.80, 0.18, 1],
            pink: [0.94, 0.55, 0.68, 1], gray: [0.30, 0.32, 0.34, 1], light_gray: [0.64, 0.64, 0.62, 1],
            cyan: [0.14, 0.56, 0.62, 1], purple: [0.52, 0.20, 0.72, 1], blue: [0.22, 0.32, 0.68, 1],
            brown: [0.48, 0.32, 0.20, 1], green: [0.34, 0.48, 0.16, 1], red: [0.72, 0.18, 0.18, 1],
            black: [0.14, 0.15, 0.18, 1],
          };
          const shortB = stripNs(blockId);
          const isWall = shortB.endsWith("_wall_banner");
          const colorKey = shortB.replace(/_wall_banner$/, "").replace(/_banner$/, "");
          const clothTint = options.mode === "semantic_clay" ? ([1, 1, 1, 1] as const) : (BANNER_RGB[colorKey] ?? ([0.85, 0.85, 0.85, 1] as const));
          const clothUv = options.mode === "semantic_clay" ? atlas.getUvByKey("__clay_functional__") : atlas.getUvByKey("minecraft:block/white_wool");
          const barUv = atlas.getUvByKey("minecraft:block/oak_planks");
          const lp = sampleCellLight(i);
          if (isWall) {
            const f = spec.properties.facing;
            if (f === "north") {
              oAcc.pushBox(x + 0.08, y + 0.74, z + 0.86, x + 0.92, y + 0.84, z + 0.98, barUv, [0.85, 0.72, 0.52, 1], lp);
              oAcc.pushBox(x + 0.10, y - 0.65, z + 0.89, x + 0.90, y + 0.76, z + 0.95, clothUv, clothTint, lp);
            } else if (f === "south") {
              oAcc.pushBox(x + 0.08, y + 0.74, z + 0.02, x + 0.92, y + 0.84, z + 0.14, barUv, [0.85, 0.72, 0.52, 1], lp);
              oAcc.pushBox(x + 0.10, y - 0.65, z + 0.05, x + 0.90, y + 0.76, z + 0.11, clothUv, clothTint, lp);
            } else if (f === "west") {
              oAcc.pushBox(x + 0.86, y + 0.74, z + 0.08, x + 0.98, y + 0.84, z + 0.92, barUv, [0.85, 0.72, 0.52, 1], lp);
              oAcc.pushBox(x + 0.89, y - 0.65, z + 0.10, x + 0.95, y + 0.76, z + 0.90, clothUv, clothTint, lp);
            } else {
              oAcc.pushBox(x + 0.02, y + 0.74, z + 0.08, x + 0.14, y + 0.84, z + 0.92, barUv, [0.85, 0.72, 0.52, 1], lp);
              oAcc.pushBox(x + 0.05, y - 0.65, z + 0.10, x + 0.11, y + 0.76, z + 0.90, clothUv, clothTint, lp);
            }
          } else {
            oAcc.pushBox(x + 0.45, y, z + 0.45, x + 0.55, y + 1.85, z + 0.55, barUv, [0.82, 0.70, 0.50, 1], lp);
            oAcc.pushBox(x + 0.10, y + 0.35, z + 0.42, x + 0.90, y + 1.80, z + 0.50, clothUv, clothTint, lp);
          }
          continue;
        }

        // Shulker box solid body (translucent open-clearance proxy lives in detached entitiesOverlay!)
        if (blockId.endsWith("shulker_box")) {
          oAcc.pushBox(x, y, z, x + 1, y + 1, z + 1, whiteUv, [0.62, 0.42, 0.78, 1], sampleCellLight(i));
          continue;
        }

        // Standard deepslate BlockDefinition + BlockModel mesh (with moving_piston TileEntity blockState fallback)
        const resolvedMoving = blockId === "minecraft:moving_piston" ? movingPistonStateByPos.get(`${x},${y},${z}`) : undefined;
        const effBlockId = resolvedMoving?.blockId ?? blockId;
        const def = resolvedMoving ? definitions.get(effBlockId) : pEntry.def;
        const selfCull = isSemi || effBlockId === "minecraft:glass";
        const cull: Cull = {
          up: isOpaqueAt(x, y + 1, z) || (selfCull && sameSelfCull(x, y + 1, z, effBlockId)),
          down: isOpaqueAt(x, y - 1, z) || (selfCull && sameSelfCull(x, y - 1, z, effBlockId)),
          north: isOpaqueAt(x, y, z - 1) || (selfCull && sameSelfCull(x, y, z - 1, effBlockId)),
          south: isOpaqueAt(x, y, z + 1) || (selfCull && sameSelfCull(x, y, z + 1, effBlockId)),
          west: isOpaqueAt(x - 1, y, z) || (selfCull && sameSelfCull(x - 1, y, z, effBlockId)),
          east: isOpaqueAt(x + 1, y, z) || (selfCull && sameSelfCull(x + 1, y, z, effBlockId)),
        };

        if (cull.up && cull.down && cull.north && cull.south && cull.west && cull.east) continue;

        if (def) {
          try {
            const effIdObj = resolvedMoving ? Identifier.parse(effBlockId) : pEntry.identifier;
            const mergedProps = resolvedMoving
              ? { ...(snapshot.blocks[effBlockId]?.defaultProperties ?? {}), ...resolvedMoving.properties }
              : pEntry.mergedProps;
            if (effIdObj) {
              const blockMesh = def.getMesh(effIdObj, mergedProps, atlas, modelProvider, cull);
              if (!blockMesh.isEmpty()) {
                if (options.mode === "semantic_clay") {
                  const clayCol = resolvedMoving
                    ? (() => {
                        const sw = CLAY_SWATCHES[classifyClayColorKey(effBlockId)]!;
                        return [sw[0] / 255, sw[1] / 255, sw[2] / 255, sw[3] / 255] as const;
                      })()
                    : pEntry.clayColor;
                  emitDeepslateQuads(blockMesh, x, y, z, i, target, clayCol);
                } else {
                  emitDeepslateQuads(blockMesh, x, y, z, i, target);
                }
                continue;
              }
            }
          } catch {
            // Fall through to simple box fallback if model missing
          }
        }

        // Minecraft-accurate sloped flowing fluid mesh (water/lava/bubble_column: 4-corner averaged top + trapezoidal sides!)
        if (blockId === "minecraft:water" || blockId === "minecraft:bubble_column" || blockId === "minecraft:lava") {
          const hasAboveSame = sameFluidAt(x, y + 1, z, blockId);
          const ownH = fluidOwnHeight(x, y, z, blockId);
          const hNW = hasAboveSame ? 1.0 : fluidCornerHeight(x, y, z, blockId, ownH);
          const hNE = hasAboveSame ? 1.0 : fluidCornerHeight(x + 1, y, z, blockId, ownH);
          const hSE = hasAboveSame ? 1.0 : fluidCornerHeight(x + 1, y, z + 1, blockId, ownH);
          const hSW = hasAboveSame ? 1.0 : fluidCornerHeight(x, y, z + 1, blockId, ownH);
          const maxCornerH = Math.max(hNW, hNE, hSE, hSW);

          const drawTop = !hasAboveSame && (maxCornerH < 0.999 || !isOpaqueAt(x, y + 1, z));
          const drawBot = !sameFluidAt(x, y - 1, z, blockId) && !isOpaqueAt(x, y - 1, z);
          const drawS = !sameFluidAt(x, y, z + 1, blockId) && !isOpaqueAt(x, y, z + 1);
          const drawN = !sameFluidAt(x, y, z - 1, blockId) && !isOpaqueAt(x, y, z - 1);
          const drawE = !sameFluidAt(x + 1, y, z, blockId) && !isOpaqueAt(x + 1, y, z);
          const drawW = !sameFluidAt(x - 1, y, z, blockId) && !isOpaqueAt(x - 1, y, z);

          if (drawTop || drawBot || drawS || drawN || drawE || drawW) {
            const acc = blockId === "minecraft:lava" ? oAcc : tWaterAcc;
            const baseCol: readonly [number, number, number, number] =
              blockId === "minecraft:lava" ? [0.96, 0.44, 0.12, 1.0] : [0.22, 0.48, 0.86, 0.52];
            const lp: readonly [number, number] =
              blockId === "minecraft:lava" ? [255, 255] : sampleCellLight(i);
            const [u0, v0, u1, v1] = whiteUv;
            const uvQ: readonly [readonly [number, number], readonly [number, number], readonly [number, number], readonly [number, number]] = [
              [u0, v1], [u1, v1], [u1, v0], [u0, v0],
            ];
            const shadeCol = (s: number): readonly [number, number, number, number] => [
              baseCol[0] * s, baseCol[1] * s, baseCol[2] * s, baseCol[3],
            ];

            if (drawTop) {
              const p0: Vec3 = { x, y: y + hSW, z: z + 1 };
              const p1: Vec3 = { x: x + 1, y: y + hSE, z: z + 1 };
              const p2: Vec3 = { x: x + 1, y: y + hNE, z };
              const p3: Vec3 = { x, y: y + hNW, z };
              // Compute true sloped surface normal (pointing +Y)
              const e1x = p1.x - p0.x, e1y = p1.y - p0.y, e1z = p1.z - p0.z;
              const e2x = p3.x - p0.x, e2y = p3.y - p0.y, e2z = p3.z - p0.z;
              let nx = e1y * e2z - e1z * e2y;
              let ny = e1z * e2x - e1x * e2z;
              let nz = e1x * e2y - e1y * e2x;
              if (ny < 0) { nx = -nx; ny = -ny; nz = -nz; }
              const nLen = Math.hypot(nx, ny, nz) || 1;
              const topN: Vec3 = { x: nx / nLen, y: ny / nLen, z: nz / nLen };
              const topC = shadeCol(0.92 + 0.08 * topN.y);
              const flipDiag = Math.abs(hNW - hSE) < Math.abs(hNE - hSW);
              acc.pushQuad([p0, p1, p2, p3], topN, uvQ, [topC, topC, topC, topC], flipDiag, lp);
            }
            if (drawBot) {
              const botC = shadeCol(0.58);
              acc.pushQuad(
                [{ x, y, z }, { x: x + 1, y, z }, { x: x + 1, y, z: z + 1 }, { x, y, z: z + 1 }],
                { x: 0, y: -1, z: 0 }, uvQ, [botC, botC, botC, botC], false, lp,
              );
            }
            if (drawS) {
              const c = shadeCol(0.86);
              acc.pushQuad(
                [{ x, y, z: z + 1 }, { x: x + 1, y, z: z + 1 }, { x: x + 1, y: y + hSE, z: z + 1 }, { x, y: y + hSW, z: z + 1 }],
                { x: 0, y: 0, z: 1 }, uvQ, [c, c, c, c], false, lp,
              );
            }
            if (drawN) {
              const c = shadeCol(0.86);
              acc.pushQuad(
                [{ x: x + 1, y, z }, { x, y, z }, { x, y: y + hNW, z }, { x: x + 1, y: y + hNE, z }],
                { x: 0, y: 0, z: -1 }, uvQ, [c, c, c, c], false, lp,
              );
            }
            if (drawE) {
              const c = shadeCol(0.76);
              acc.pushQuad(
                [{ x: x + 1, y, z: z + 1 }, { x: x + 1, y, z }, { x: x + 1, y: y + hNE, z }, { x: x + 1, y: y + hSE, z: z + 1 }],
                { x: 1, y: 0, z: 0 }, uvQ, [c, c, c, c], false, lp,
              );
            }
            if (drawW) {
              const c = shadeCol(0.76);
              acc.pushQuad(
                [{ x, y, z }, { x, y, z: z + 1 }, { x, y: y + hSW, z: z + 1 }, { x, y: y + hNW, z }],
                { x: -1, y: 0, z: 0 }, uvQ, [c, c, c, c], false, lp,
              );
            }
          }
        }
      }
    }
  }

  // Opaque visual proxies for Paintings & Item Frames (part of static opaque scene)
  const showEnts = options.showEntityOverlays ?? true;
  if (showEnts) {
    for (const ent of ir.sidecar.entities) {
      const id = ent.meta.id;
      const p = ent.meta.pos;
      if (p.y < minYClip - 1 || p.y > maxY + 1 || p.x < minXClip - 1 || p.x > maxXClip + 1 || p.z < minZClip - 1 || p.z > maxZClip + 1) continue;
      const ex = Math.max(0, Math.min(sx - 1, Math.floor(p.x)));
      const ey = Math.max(0, Math.min(sy - 1, Math.floor(p.y)));
      const ez = Math.max(0, Math.min(sz - 1, Math.floor(p.z)));
      const lp = sampleCellLight(ey * layer + ez * sx + ex);

      if (id === "minecraft:painting") {
        const variant = stripNs(String((ent.rawNbt as Record<string, unknown>).variant ?? "kebab"));
        const [pw, ph] = PAINTING_DIMS[variant] ?? [1, 1];
        const facing = ent.meta.facing ?? "south";
        const uv = options.mode === "semantic_clay"
          ? atlas.getUvByKey("__clay_functional__")
          : atlas.getUvByKey(`minecraft:painting/${variant}`);
        const halfW = pw / 2;
        const halfH = ph / 2;
        const thick = 0.0625;
        if (facing === "north" || facing === "south") {
          opaqueAcc.pushBox(p.x - halfW, p.y - halfH, p.z - thick, p.x + halfW, p.y + halfH, p.z + thick, uv, [1, 1, 1, 1], lp);
        } else {
          opaqueAcc.pushBox(p.x - thick, p.y - halfH, p.z - halfW, p.x + thick, p.y + halfH, p.z + halfW, uv, [1, 1, 1, 1], lp);
        }
      } else if (id === "minecraft:item_frame" || id === "minecraft:glow_item_frame") {
        const uv = atlas.getUvByKey("minecraft:block/birch_planks");
        const facing = ent.meta.facing ?? "south";
        const frameLp: readonly [number, number] = id === "minecraft:glow_item_frame" ? [255, 255] : lp;
        if (facing === "north" || facing === "south") {
          opaqueAcc.pushBox(p.x - 0.375, p.y - 0.375, p.z - 0.05, p.x + 0.375, p.y + 0.375, p.z + 0.05, uv, [0.95, 0.82, 0.55, 1], frameLp);
        } else if (facing === "east" || facing === "west") {
          opaqueAcc.pushBox(p.x - 0.05, p.y - 0.375, p.z - 0.375, p.x + 0.05, p.y + 0.375, p.z + 0.375, uv, [0.95, 0.82, 0.55, 1], frameLp);
        } else {
          opaqueAcc.pushBox(p.x - 0.375, p.y - 0.05, p.z - 0.375, p.x + 0.375, p.y + 0.05, p.z + 0.375, uv, [0.95, 0.82, 0.55, 1], frameLp);
        }
      }
    }
  }

  // Build detached dynamic overlays cleanly (0ms GPU toggles, never re-packs atlas!)
  const locksOverlay = options.permissionMask
    ? buildLocksOverlayMesh(ir, options.permissionMask, whiteUv, {
        cutYMin: minYClip,
        cutYMax: maxY,
        clipBounds: clip,
        isSkippedNatural,
      })
    : emptyPackedMesh();

  const entitiesOverlay = showEnts
    ? buildEntitiesOverlayMesh(ir, whiteUv, { cutYMin: minYClip, cutYMax: maxY, clipBounds: clip })
    : emptyPackedMesh();

  const darkSpotsOverlay = options.darkSpots
    ? buildDarkSpotsOverlayMesh(options.darkSpots, whiteUv)
    : undefined;

  const overlay = options.detachOverlays
    ? emptyPackedMesh()
    : mergePackedMeshes(locksOverlay, entitiesOverlay);

  if (minX > maxX) {
    minX = 0; minY = 0; minZ = 0; maxX = size.x; maxYSeen = size.y; maxZ = size.z;
  }

  const opaqueUnchanged = opaqueAcc.toBuffers();
  const opaqueFinal = opaqueChangedAcc ? mergePackedMeshes(opaqueUnchanged, opaqueChangedAcc.toBuffers()) : opaqueUnchanged;
  // Emit water BEFORE translucent glass/ice so glass over water composites cleanly at 0 runtime cost!
  const transUnchanged = mergePackedMeshes(transWaterAcc.toBuffers(), transGlassAcc.toBuffers());
  const transChanged =
    transWaterChangedAcc && transGlassChangedAcc
      ? mergePackedMeshes(transWaterChangedAcc.toBuffers(), transGlassChangedAcc.toBuffers())
      : undefined;
  const transFinal = transChanged ? mergePackedMeshes(transUnchanged, transChanged) : transUnchanged;

  return {
    atlasPng: atlas.pngBytes,
    atlasWidth: atlas.width,
    atlasHeight: atlas.height,
    whiteUv,
    opaque: opaqueFinal,
    transparent: transFinal,
    opaqueUnchangedIdxCount: opaqueUnchanged.indices.length,
    transparentUnchangedIdxCount: transUnchanged.indices.length,
    overlay,
    locksOverlay,
    entitiesOverlay,
    ...(darkSpotsOverlay ? { darkSpotsOverlay } : {}),
    occupancyBits,
    boundsMin: { x: minX, y: minY, z: minZ },
    boundsMax: { x: maxX, y: maxYSeen, z: maxZ },
  };
}
