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
import { computeNaturalMasks } from "@renoblock/core";
import { getBlockPhysics, loadMc12111Snapshot, type McVersionSnapshot } from "@renoblock/io";
import { decodeTextureRgbaFrame0, type ResolvedResourceStack, type RgbaImage } from "./resource-pack.js";

export interface PackedMeshBuffers {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly colors: Float32Array; // RGBA per vertex [0..1]
  readonly indices: Uint32Array;
  readonly quadCount: number;
}

export interface BuiltSceneMeshes {
  readonly atlasPng: Uint8Array;
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly opaque: PackedMeshBuffers;
  readonly transparent: PackedMeshBuffers;
  readonly overlay: PackedMeshBuffers; // depthMask(false) locks & entity bounding boxes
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
  readonly permissionMask?: Uint8Array;
  readonly showEntityOverlays?: boolean;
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
  private readonly fallbackUv: UV;

  constructor(tiles: ReadonlyMap<string, RgbaImage>) {
    const PAD = 1;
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
      // Copy tile + 1px clamped border extrusion to prevent seam bleeding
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

  getPixelSize(): number {
    return 1 / Math.max(this.width, this.height);
  }
}

class MeshAccumulator {
  private readonly pos: number[] = [];
  private readonly norm: number[] = [];
  private readonly uv: number[] = [];
  private readonly col: number[] = [];
  private readonly idx: number[] = [];
  private vertCount = 0;

  pushQuad(
    p: readonly [Vec3, Vec3, Vec3, Vec3],
    n: Vec3,
    uvs: readonly [readonly [number, number], readonly [number, number], readonly [number, number], readonly [number, number]],
    cols: readonly [readonly [number, number, number, number], readonly [number, number, number, number], readonly [number, number, number, number], readonly [number, number, number, number]],
    flipDiagonal = false,
  ): void {
    const base = this.vertCount;
    for (let i = 0; i < 4; i++) {
      const pt = p[i]!;
      const t = uvs[i]!;
      const c = cols[i]!;
      this.pos.push(pt.x, pt.y, pt.z);
      this.norm.push(n.x, n.y, n.z);
      this.uv.push(t[0], t[1]);
      this.col.push(c[0], c[1], c[2], c[3]);
    }
    if (flipDiagonal) {
      this.idx.push(base + 1, base + 2, base + 3, base + 1, base + 3, base + 0);
    } else {
      this.idx.push(base + 0, base + 1, base + 2, base + 0, base + 2, base + 3);
    }
    this.vertCount += 4;
  }

  pushBox(
    x0: number, y0: number, z0: number,
    x1: number, y1: number, z1: number,
    uvRect: UV,
    color: readonly [number, number, number, number],
  ): void {
    const [u0, v0, u1, v1] = uvRect;
    const uvQuad: readonly [readonly [number, number], readonly [number, number], readonly [number, number], readonly [number, number]] = [
      [u0, v1], [u1, v1], [u1, v0], [u0, v0],
    ];
    const faces: Array<{ pts: [Vec3, Vec3, Vec3, Vec3]; n: Vec3; shade: number }> = [
      { pts: [{ x: x0, y: y1, z: z1 }, { x: x1, y: y1, z: z1 }, { x: x1, y: y1, z: z0 }, { x: x0, y: y1, z: z0 }], n: { x: 0, y: 1, z: 0 }, shade: 1.0 },
      { pts: [{ x: x0, y: y0, z: z0 }, { x: x1, y: y0, z: z0 }, { x: x1, y: y0, z: z1 }, { x: x0, y: y0, z: z1 }], n: { x: 0, y: -1, z: 0 }, shade: 0.58 },
      { pts: [{ x: x0, y: y0, z: z1 }, { x: x1, y: y0, z: z1 }, { x: x1, y: y1, z: z1 }, { x: x0, y: y1, z: z1 }], n: { x: 0, y: 0, z: 1 }, shade: 0.86 },
      { pts: [{ x: x1, y: y0, z: z0 }, { x: x0, y: y0, z: z0 }, { x: x0, y: y1, z: z0 }, { x: x1, y: y1, z: z0 }], n: { x: 0, y: 0, z: -1 }, shade: 0.86 },
      { pts: [{ x: x1, y: y0, z: z1 }, { x: x1, y: y0, z: z0 }, { x: x1, y: y1, z: z0 }, { x: x1, y: y1, z: z1 }], n: { x: 1, y: 0, z: 0 }, shade: 0.76 },
      { pts: [{ x: x0, y: y0, z: z0 }, { x: x0, y: y0, z: z1 }, { x: x0, y: y1, z: z1 }, { x: x0, y: y1, z: z0 }], n: { x: -1, y: 0, z: 0 }, shade: 0.76 },
    ];
    for (const f of faces) {
      const c: readonly [number, number, number, number] = [
        color[0] * f.shade, color[1] * f.shade, color[2] * f.shade, color[3],
      ];
      this.pushQuad(f.pts, f.n, uvQuad, [c, c, c, c], false);
    }
  }

  toBuffers(): PackedMeshBuffers {
    return {
      positions: new Float32Array(this.pos),
      normals: new Float32Array(this.norm),
      uvs: new Float32Array(this.uv),
      colors: new Float32Array(this.col),
      indices: new Uint32Array(this.idx),
      quadCount: this.vertCount / 4,
    };
  }
}

function classifyClayColorKey(blockId: string): keyof typeof CLAY_SWATCHES {
  if (!blockId.startsWith("minecraft:")) return "mod";
  if (/(redstone|repeater|comparator|piston|observer|hopper|dispenser|dropper|crafter|rail|slime_block|honey_block|copper_bulb|lever|button|pressure_plate)/.test(blockId)) return "redstone";
  if (/(chest|furnace|enchanting_table|bed|crafting_table|barrel|anvil|shulker_box|sign|lectern|brewing_stand|smoker)/.test(blockId)) return "functional";
  if (/(glass|door|trapdoor|pane|iron_bars|grate|water)/.test(blockId)) return "glass";
  if (/(grass_block|dirt|stone$|deepslate$|granite|diorite|andesite|sand$|gravel|leaves|short_grass|tall_grass|fern|flower|tulip|poppy|dandelion|farmland|wheat|carrot|potato|beetroot|moss|water|lava)/.test(blockId)) return "ground";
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

/**
 * 45-line classic Minecraft 4-neighbor vertex Ambient Occlusion + diagonal flip for axis-aligned face quads.
 */
function computeVertexAo4(
  isOpaqueAt: (x: number, y: number, z: number) => boolean,
  bx: number, by: number, bz: number,
  vPos: Vec3,
  normal: Vec3,
): number {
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

  const s1 = isOpaqueAt(bx + nx + u1x, by + ny + u1y, bz + nz + u1z) ? 1 : 0;
  const s2 = isOpaqueAt(bx + nx + u2x, by + ny + u2y, bz + nz + u2z) ? 1 : 0;
  const c = isOpaqueAt(bx + nx + u1x + u2x, by + ny + u1y + u2y, bz + nz + u1z + u2z) ? 1 : 0;
  const aoLevel = s1 && s2 ? 0 : 3 - (s1 + s2 + c);
  return aoLevel === 0 ? 0.52 : aoLevel === 1 ? 0.70 : aoLevel === 2 ? 0.85 : 1.0;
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

/**
 * Builds complete 3-layer zero-shader meshes + single potpack <=4096^2 CPU atlas for a CanonicalVoxelIR.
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
    for (const spec of palette) {
      if (spec.blockId === "minecraft:air" || spec.blockId === "minecraft:cave_air" || spec.blockId === "minecraft:void_air") continue;
      const def = definitions.get(spec.blockId);
      if (def) {
        const wlDefaults = snapshot.blocks[spec.blockId]?.defaultProperties ?? {};
        const mergedProps = { ...wlDefaults, ...spec.properties };
        for (const variant of def.getModelVariants(mergedProps)) {
          if (variant?.model) collectTextureIds(variant.model, neededTextures);
        }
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

  // Decode tiles & pack dynamic CPU atlas
  const tiles = new Map<string, RgbaImage>();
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
        const decoded = decodeTextureRgbaFrame0(raw, stack.mergedFiles.has(`${relPath}.mcmeta`));
        tiles.set(texKey, alphaBleed(decoded));
      } catch {
        // Fall back to missing tile
      }
    }
  }

  const atlas = new DynamicCpuAtlas(tiles);
  const opaqueAcc = new MeshAccumulator();
  const transAcc = new MeshAccumulator();
  const overlayAcc = new MeshAccumulator();

  // Fast FULL-CUBE opaque lookup array for face culling & 4-neighbor AO (fixes slab/stair/wall neighbor face-culling bug!)
  const opaqueGrid = new Uint8Array(size.x * size.y * size.z);
  for (let y = minYClip; y <= maxY; y++) {
    for (let z = minZClip; z <= maxZClip; z++) {
      for (let x = minXClip; x <= maxXClip; x++) {
        const i = voxelIndex(x, y, z, size);
        if (presence[i] !== VoxelPresence.BLOCK || isSkippedNatural(i)) continue;
        const spec = palette[paletteIndices[i]!]!;
        const phys = getBlockPhysics(snapshot, spec);
        // Strictly require full 1x1x1 solid opaque cube (lightBlock === 15 + sturdy all faces) — NEVER let slabs/stairs/fences/walls cull adjacent full faces!
        if (
          phys.occludes &&
          phys.lightBlock === 15 &&
          phys.isFaceSturdyUp &&
          phys.isFaceSturdyDown &&
          phys.isFaceSturdySide &&
          !isSemiTransparentBlock(spec.blockId)
        ) {
          opaqueGrid[i] = 1;
        }
      }
    }
  }
  const isOpaqueAt = (x: number, y: number, z: number): boolean => {
    if (x < minXClip || y < minYClip || z < minZClip || x > maxXClip || y > maxY || z > maxZClip) return false;
    return opaqueGrid[voxelIndex(x, y, z, size)] === 1;
  };
  const sameSelfCull = (x: number, y: number, z: number, blockId: string): boolean => {
    if (x < minXClip || y < minYClip || z < minZClip || x > maxXClip || y > maxY || z > maxZClip) return false;
    const i = voxelIndex(x, y, z, size);
    if (isSkippedNatural(i)) return false;
    return presence[i] === VoxelPresence.BLOCK && palette[paletteIndices[i]!]!.blockId === blockId;
  };

  let minX = 1e9, minY = 1e9, minZ = 1e9, maxX = -1e9, maxYSeen = -1e9, maxZ = -1e9;
  const trackBounds = (x: number, y: number, z: number) => {
    if (x < minX) minX = x; if (y < minY) minY = y; if (z < minZ) minZ = z;
    if (x + 1 > maxX) maxX = x + 1; if (y + 1 > maxYSeen) maxYSeen = y + 1; if (z + 1 > maxZ) maxZ = z + 1;
  };

  const emitDeepslateQuads = (mesh: Mesh, bx: number, by: number, bz: number, target: MeshAccumulator, overrideColor?: readonly [number, number, number, number]) => {
    for (const q of mesh.quads) {
      const verts = q.vertices();
      const nVec = q.normal();
      const n: Vec3 = { x: nVec.x, y: nVec.y, z: nVec.z };
      const shade = directionalShade(n);
      const pts: Vec3[] = [];
      const uvs: Array<[number, number]> = [];
      const aos: number[] = [];
      const cols: Array<[number, number, number, number]> = [];

      for (let vi = 0; vi < 4; vi++) {
        const v = verts[vi]!;
        const p: Vec3 = { x: v.pos.x + bx, y: v.pos.y + by, z: v.pos.z + bz };
        pts.push(p);
        const ao = computeVertexAo4(isOpaqueAt, bx, by, bz, p, n);
        aos.push(ao);
        if (overrideColor) {
          uvs.push([0, 0]); // will be remapped to __white__ UV below
          cols.push([overrideColor[0] * shade * ao, overrideColor[1] * shade * ao, overrideColor[2] * shade * ao, overrideColor[3]]);
        } else {
          const tc = v.color ?? [1, 1, 1];
          uvs.push(v.texture ? [v.texture[0], v.texture[1]] : [0, 0]);
          cols.push([tc[0] * shade * ao, tc[1] * shade * ao, tc[2] * shade * ao, 1]);
        }
      }
      if (overrideColor) {
        const wUv = atlas.getUvByKey("__white__");
        const mu = (wUv[0] + wUv[2]) * 0.5;
        const mv = (wUv[1] + wUv[3]) * 0.5;
        for (let vi = 0; vi < 4; vi++) uvs[vi] = [mu, mv];
      }
      const flip = aos[0]! + aos[2]! < aos[1]! + aos[3]!;
      target.pushQuad(
        pts as [Vec3, Vec3, Vec3, Vec3],
        n,
        uvs as [[number, number], [number, number], [number, number], [number, number]],
        cols as [[number, number, number, number], [number, number, number, number], [number, number, number, number], [number, number, number, number]],
        flip,
      );
    }
  };

  const whiteUv = atlas.getUvByKey("__white__");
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

  // Main block meshing loop
  for (let y = minYClip; y <= maxY; y++) {
    for (let z = minZClip; z <= maxZClip; z++) {
      for (let x = minXClip; x <= maxXClip; x++) {
        const i = voxelIndex(x, y, z, size);
        if (presence[i] !== VoxelPresence.BLOCK || isSkippedNatural(i)) continue;
        const spec = palette[paletteIndices[i]!]!;
        const blockId = spec.blockId;
        if (blockId === "minecraft:air" || blockId === "minecraft:cave_air" || blockId === "minecraft:void_air") continue;
        trackBounds(x, y, z);

        const isSemi = isSemiTransparentBlock(blockId);
        const target = isSemi ? transAcc : opaqueAcc;

        // Permission lock overlay (depthMask(false) pass — 4-tier: RED / ORANGE_RESKIN / YELLOW)
        if (options.permissionMask) {
          const perm = options.permissionMask[i]!;
          if (perm === PermissionCode.RED) {
            overlayAcc.pushBox(x - 0.015, y - 0.015, z - 0.015, x + 1.015, y + 1.015, z + 1.015, whiteUv, [0.95, 0.2, 0.2, 0.34]);
          } else if (perm === PermissionCode.ORANGE_RESKIN) {
            overlayAcc.pushBox(x - 0.015, y - 0.015, z - 0.015, x + 1.015, y + 1.015, z + 1.015, whiteUv, [1.0, 0.44, 0.04, 0.44]);
          } else if (perm === PermissionCode.YELLOW) {
            overlayAcc.pushBox(x - 0.015, y - 0.015, z - 0.015, x + 1.015, y + 1.015, z + 1.015, whiteUv, [0.96, 0.78, 0.14, 0.28]);
          }
        }

        // Mod block placeholder (D-13)
        if (!blockId.startsWith("minecraft:")) {
          opaqueAcc.pushBox(x, y, z, x + 1, y + 1, z + 1, whiteUv, [0.69, 0.33, 0.88, 1.0]);
          continue;
        }

        // High-frequency proxy #1: Chests & Trapped Chests & Ender Chest
        if (blockId === "minecraft:chest" || blockId === "minecraft:trapped_chest" || blockId === "minecraft:ender_chest") {
          const uv = options.mode === "semantic_clay"
            ? atlas.getUvByKey("__clay_functional__")
            : atlas.getUvByKey(blockId === "minecraft:ender_chest" ? "minecraft:block/obsidian" : "minecraft:block/oak_planks");
          const tint: readonly [number, number, number, number] =
            options.mode === "semantic_clay" ? [1, 1, 1, 1] : blockId === "minecraft:ender_chest" ? [0.45, 0.35, 0.6, 1] : [0.85, 0.68, 0.42, 1];
          opaqueAcc.pushBox(x + 0.0625, y, z + 0.0625, x + 0.9375, y + 0.875, z + 0.9375, uv, tint);
          const f = resolveFacingOffsets(spec.properties.facing as CardinalDir | undefined);
          opaqueAcc.pushBox(
            x + 0.4375 + f.dx * 0.44, y + 0.4375, z + 0.4375 + f.dz * 0.44,
            x + 0.5625 + f.dx * 0.48, y + 0.6875, z + 0.5625 + f.dz * 0.48,
            atlas.getUvByKey("minecraft:block/gold_block"), [1, 0.9, 0.4, 1],
          );
          continue;
        }

        // High-frequency proxy #2: Beds
        if (blockId.endsWith("_bed")) {
          const isHead = spec.properties.part === "head";
          const uv = options.mode === "semantic_clay"
            ? atlas.getUvByKey("__clay_functional__")
            : atlas.getUvByKey(isHead ? "minecraft:block/white_wool" : "minecraft:block/red_wool");
          opaqueAcc.pushBox(x, y + 0.1875, z, x + 1, y + 0.5625, z + 1, uv, [1, 1, 1, 1]);
          opaqueAcc.pushBox(x + 0.05, y, z + 0.05, x + 0.25, y + 0.1875, z + 0.25, atlas.getUvByKey("minecraft:block/oak_planks"), [0.8, 0.7, 0.55, 1]);
          opaqueAcc.pushBox(x + 0.75, y, z + 0.75, x + 0.95, y + 0.1875, z + 0.95, atlas.getUvByKey("minecraft:block/oak_planks"), [0.8, 0.7, 0.55, 1]);
          continue;
        }

        // High-frequency proxy #3: Signs & Wall Signs
        if (blockId.endsWith("_sign")) {
          const isWall = blockId.includes("_wall_");
          const uv = options.mode === "semantic_clay" ? atlas.getUvByKey("__clay_functional__") : atlas.getUvByKey("minecraft:block/oak_planks");
          if (isWall) {
            const f = spec.properties.facing;
            if (f === "north") opaqueAcc.pushBox(x + 0.05, y + 0.25, z + 0.88, x + 0.95, y + 0.78, z + 1.0, uv, [0.95, 0.88, 0.72, 1]);
            else if (f === "south") opaqueAcc.pushBox(x + 0.05, y + 0.25, z, x + 0.95, y + 0.78, z + 0.12, uv, [0.95, 0.88, 0.72, 1]);
            else if (f === "west") opaqueAcc.pushBox(x + 0.88, y + 0.25, z + 0.05, x + 1.0, y + 0.78, z + 0.95, uv, [0.95, 0.88, 0.72, 1]);
            else opaqueAcc.pushBox(x, y + 0.25, z + 0.05, x + 0.12, y + 0.78, z + 0.95, uv, [0.95, 0.88, 0.72, 1]);
          } else {
            opaqueAcc.pushBox(x + 0.44, y, z + 0.44, x + 0.56, y + 0.55, z + 0.56, uv, [0.85, 0.75, 0.6, 1]);
            opaqueAcc.pushBox(x + 0.06, y + 0.52, z + 0.44, x + 0.94, y + 1.02, z + 0.56, uv, [0.95, 0.88, 0.72, 1]);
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
          if (isWall) {
            const f = spec.properties.facing;
            // Wall banner hangs downward from upper bar at y+0.78 down to y-0.95 (clamped nicely inside its voxel & below)
            if (f === "north") {
              opaqueAcc.pushBox(x + 0.08, y + 0.74, z + 0.86, x + 0.92, y + 0.84, z + 0.98, barUv, [0.85, 0.72, 0.52, 1]);
              opaqueAcc.pushBox(x + 0.10, y - 0.65, z + 0.89, x + 0.90, y + 0.76, z + 0.95, clothUv, clothTint);
            } else if (f === "south") {
              opaqueAcc.pushBox(x + 0.08, y + 0.74, z + 0.02, x + 0.92, y + 0.84, z + 0.14, barUv, [0.85, 0.72, 0.52, 1]);
              opaqueAcc.pushBox(x + 0.10, y - 0.65, z + 0.05, x + 0.90, y + 0.76, z + 0.11, clothUv, clothTint);
            } else if (f === "west") {
              opaqueAcc.pushBox(x + 0.86, y + 0.74, z + 0.08, x + 0.98, y + 0.84, z + 0.92, barUv, [0.85, 0.72, 0.52, 1]);
              opaqueAcc.pushBox(x + 0.89, y - 0.65, z + 0.10, x + 0.95, y + 0.76, z + 0.90, clothUv, clothTint);
            } else {
              opaqueAcc.pushBox(x + 0.02, y + 0.74, z + 0.08, x + 0.14, y + 0.84, z + 0.92, barUv, [0.85, 0.72, 0.52, 1]);
              opaqueAcc.pushBox(x + 0.05, y - 0.65, z + 0.10, x + 0.11, y + 0.76, z + 0.90, clothUv, clothTint);
            }
          } else {
            opaqueAcc.pushBox(x + 0.45, y, z + 0.45, x + 0.55, y + 1.85, z + 0.55, barUv, [0.82, 0.70, 0.50, 1]);
            opaqueAcc.pushBox(x + 0.10, y + 0.35, z + 0.42, x + 0.90, y + 1.80, z + 0.50, clothUv, clothTint);
          }
          continue;
        }

        // Shulker box translucent open-clearance proxy (D-15)
        if (blockId.endsWith("shulker_box")) {
          opaqueAcc.pushBox(x, y, z, x + 1, y + 1, z + 1, whiteUv, [0.62, 0.42, 0.78, 1]);
          const f = resolveFacingOffsets(spec.properties.facing as CardinalDir | undefined);
          const dy = spec.properties.facing === "up" ? 1 : spec.properties.facing === "down" ? -1 : 0;
          overlayAcc.pushBox(
            x + (f.dx > 0 ? 1 : f.dx < 0 ? -0.5 : 0.1),
            y + (dy > 0 ? 1 : dy < 0 ? -0.5 : 0.1),
            z + (f.dz > 0 ? 1 : f.dz < 0 ? -0.5 : 0.1),
            x + (f.dx > 0 ? 1.5 : f.dx < 0 ? 0 : 0.9),
            y + (dy > 0 ? 1.5 : dy < 0 ? 0 : 0.9),
            z + (f.dz > 0 ? 1.5 : f.dz < 0 ? 0 : 0.9),
            whiteUv,
            [0.82, 0.45, 0.98, 0.35],
          );
          continue;
        }

        // Standard deepslate BlockDefinition + BlockModel mesh (with moving_piston TileEntity blockState fallback)
        const resolvedMoving = blockId === "minecraft:moving_piston" ? movingPistonStateByPos.get(`${x},${y},${z}`) : undefined;
        const effBlockId = resolvedMoving?.blockId ?? blockId;
        const effProps = resolvedMoving?.properties ?? spec.properties;
        const def = definitions.get(effBlockId);
        const cull: Cull = {
          up: isOpaqueAt(x, y + 1, z) || (isSemi && sameSelfCull(x, y + 1, z, effBlockId)),
          down: isOpaqueAt(x, y - 1, z) || (isSemi && sameSelfCull(x, y - 1, z, effBlockId)),
          north: isOpaqueAt(x, y, z - 1) || (isSemi && sameSelfCull(x, y, z - 1, effBlockId)),
          south: isOpaqueAt(x, y, z + 1) || (isSemi && sameSelfCull(x, y, z + 1, effBlockId)),
          west: isOpaqueAt(x - 1, y, z) || (isSemi && sameSelfCull(x - 1, y, z, effBlockId)),
          east: isOpaqueAt(x + 1, y, z) || (isSemi && sameSelfCull(x + 1, y, z, effBlockId)),
        };

        if (cull.up && cull.down && cull.north && cull.south && cull.west && cull.east) continue;

        if (def) {
          try {
            const wlDefaults = snapshot.blocks[effBlockId]?.defaultProperties ?? {};
            const mergedProps = { ...wlDefaults, ...effProps };
            const blockMesh = def.getMesh(Identifier.parse(effBlockId), mergedProps, atlas, modelProvider, cull);
            if (!blockMesh.isEmpty()) {
              if (options.mode === "semantic_clay") {
                const sw = CLAY_SWATCHES[classifyClayColorKey(effBlockId)]!;
                emitDeepslateQuads(blockMesh, x, y, z, target, [sw[0] / 255, sw[1] / 255, sw[2] / 255, sw[3] / 255]);
              } else {
                emitDeepslateQuads(blockMesh, x, y, z, target);
              }
              continue;
            }
          } catch {
            // Fall through to simple box fallback if model missing
          }
        }

        // Fallback box (water/lava/rare blocks with empty JSON model)
        if (blockId === "minecraft:water") {
          transAcc.pushBox(x, y, z, x + 1, y + 0.875, z + 1, whiteUv, [0.22, 0.48, 0.86, 0.55]);
        } else if (blockId === "minecraft:lava") {
          opaqueAcc.pushBox(x, y, z, x + 1, y + 0.875, z + 1, whiteUv, [0.96, 0.44, 0.12, 1.0]);
        }
      }
    }
  }

  // High-frequency proxy #4 (Paintings), #5 (Item Frames) & Translucent Entity Boxes (Armor Stands / Mobs)
  const showEnts = options.showEntityOverlays ?? true;
  if (showEnts) {
    for (const ent of ir.sidecar.entities) {
      const id = ent.meta.id;
      const p = ent.meta.pos;
      if (p.y < minYClip - 1 || p.y > maxY + 1 || p.x < minXClip - 1 || p.x > maxXClip + 1 || p.z < minZClip - 1 || p.z > maxZClip + 1) continue;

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
          opaqueAcc.pushBox(p.x - halfW, p.y - halfH, p.z - thick, p.x + halfW, p.y + halfH, p.z + thick, uv, [1, 1, 1, 1]);
        } else {
          opaqueAcc.pushBox(p.x - thick, p.y - halfH, p.z - halfW, p.x + thick, p.y + halfH, p.z + halfW, uv, [1, 1, 1, 1]);
        }
        overlayAcc.pushBox(p.x - 0.15, p.y - 0.15, p.z - 0.15, p.x + 0.15, p.y + 0.15, p.z + 0.15, whiteUv, [1.0, 0.85, 0.15, 0.5]);
      } else if (id === "minecraft:item_frame" || id === "minecraft:glow_item_frame") {
        const uv = atlas.getUvByKey("minecraft:block/birch_planks");
        const facing = ent.meta.facing ?? "south";
        if (facing === "north" || facing === "south") {
          opaqueAcc.pushBox(p.x - 0.375, p.y - 0.375, p.z - 0.05, p.x + 0.375, p.y + 0.375, p.z + 0.05, uv, [0.95, 0.82, 0.55, 1]);
        } else if (facing === "east" || facing === "west") {
          opaqueAcc.pushBox(p.x - 0.05, p.y - 0.375, p.z - 0.375, p.x + 0.05, p.y + 0.375, p.z + 0.375, uv, [0.95, 0.82, 0.55, 1]);
        } else {
          opaqueAcc.pushBox(p.x - 0.375, p.y - 0.05, p.z - 0.375, p.x + 0.375, p.y + 0.05, p.z + 0.375, uv, [0.95, 0.82, 0.55, 1]);
        }
      } else if (id === "minecraft:armor_stand") {
        // Translucent oriented bounding box + torso hint (D-15)
        overlayAcc.pushBox(p.x - 0.25, p.y, p.z - 0.25, p.x + 0.25, p.y + 1.975, p.z + 0.25, whiteUv, [0.22, 0.85, 0.96, 0.55]);
      } else {
        // Live mobs (cow, panda, llama, villager, etc.)
        overlayAcc.pushBox(p.x - 0.45, p.y, p.z - 0.45, p.x + 0.45, p.y + 1.4, p.z + 0.45, whiteUv, [0.98, 0.56, 0.16, 0.52]);
      }
    }
  }

  if (minX > maxX) {
    minX = 0; minY = 0; minZ = 0; maxX = size.x; maxYSeen = size.y; maxZ = size.z;
  }

  return {
    atlasPng: atlas.pngBytes,
    atlasWidth: atlas.width,
    atlasHeight: atlas.height,
    opaque: opaqueAcc.toBuffers(),
    transparent: transAcc.toBuffers(),
    overlay: overlayAcc.toBuffers(),
    boundsMin: { x: minX, y: minY, z: minZ },
    boundsMax: { x: maxX, y: maxYSeen, z: maxZ },
  };
}
