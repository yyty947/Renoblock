import fs from "node:fs";
import path from "node:path";
import { decode as decodePng } from "fast-png";
import { unzipSync } from "fflate";
import type { PackBlockVisualDrift } from "@renoblock/contracts";
import { analyzeTextureOklab, classifyVisualDrift, computePixelwiseOklabDrift, type TextureColorStats } from "./oklab.js";

export interface RgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export interface PackAssetLayer {
  readonly label: string;
  readonly files: ReadonlyMap<string, Uint8Array>; // normalized posix paths e.g. "assets/minecraft/textures/block/stone.png"
  readonly packFormat?: string;
}

export interface ResolvedResourceStack {
  readonly vanilla: PackAssetLayer;
  readonly customPacks: readonly PackAssetLayer[];
  readonly mergedFiles: ReadonlyMap<string, Uint8Array>;
  readonly overriddenPaths: ReadonlySet<string>;
}

function normalizeAssetPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\/+/, "");
}

function isOptiFineEmissiveOrJunk(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  if (lower.endsWith("_e.png") || lower.endsWith("_e.png.mcmeta")) return true; // OptiFine emissive overlay
  if (lower.startsWith("assets/minecraft/optifine/")) return true;
  if (lower.endsWith(".ogg") || lower.endsWith(".wav")) return true;
  return false;
}

function parsePackFormat(mcmetaBytes: Uint8Array | undefined): string | undefined {
  if (!mcmetaBytes) return undefined;
  try {
    const obj = JSON.parse(new TextDecoder().decode(mcmetaBytes)) as {
      pack?: { pack_format?: number; min_format?: number | number[]; max_format?: number | number[] };
    };
    const p = obj.pack;
    if (!p) return undefined;
    if (p.min_format !== undefined || p.max_format !== undefined) {
      return `${JSON.stringify(p.min_format)}..${JSON.stringify(p.max_format)}`;
    }
    if (p.pack_format !== undefined) return String(p.pack_format);
  } catch {
    // Ignore malformed mcmeta
  }
  return undefined;
}

/**
 * Loads a resource pack from EITHER a `.zip` archive OR an unpacked folder directory.
 * Filters out OptiFine `*_e.png` emissive maps and audio files.
 */
export function loadPackLayer(packPath: string): PackAssetLayer {
  const stat = fs.statSync(packPath);
  const files = new Map<string, Uint8Array>();

  if (stat.isFile()) {
    const raw = new Uint8Array(fs.readFileSync(packPath));
    const entries = unzipSync(raw);
    for (const [k, data] of Object.entries(entries)) {
      const norm = normalizeAssetPath(k);
      if (norm.endsWith("/") || isOptiFineEmissiveOrJunk(norm)) continue;
      if (norm === "pack.mcmeta" || norm.startsWith("assets/minecraft/")) {
        files.set(norm, data);
      }
    }
  } else if (stat.isDirectory()) {
    const walk = (dir: string, relBase: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (rel === "assets" || rel === "assets/minecraft" || rel.startsWith("assets/minecraft/")) {
            if (!rel.toLowerCase().startsWith("assets/minecraft/optifine")) {
              walk(full, rel);
            }
          }
        } else if (entry.isFile()) {
          const norm = normalizeAssetPath(rel);
          if (isOptiFineEmissiveOrJunk(norm)) continue;
          if (norm === "pack.mcmeta" || norm.startsWith("assets/minecraft/")) {
            files.set(norm, new Uint8Array(fs.readFileSync(full)));
          }
        }
      }
    };
    walk(packPath, "");
  } else {
    throw new Error(`Unsupported resource pack path: ${packPath}`);
  }

  return {
    label: path.basename(packPath),
    files,
    packFormat: parsePackFormat(files.get("pack.mcmeta")),
  };
}

/**
 * Overlays custom packs (lowest to highest priority) on top of the cached vanilla asset zip.
 * Missing textures/models in older custom packs (e.g. pack_format 32 missing 1.21.9+ iron_chain)
 * automatically fall back to the same-version vanilla layer.
 */
export function createResourceStack(vanillaZipPath: string, customPackPaths: readonly string[] = []): ResolvedResourceStack {
  const vanilla = loadPackLayer(vanillaZipPath);
  const customPacks = customPackPaths.map((p) => loadPackLayer(p));
  const mergedFiles = new Map<string, Uint8Array>(vanilla.files);
  const overriddenPaths = new Set<string>();

  for (const pack of customPacks) {
    for (const [k, v] of pack.files.entries()) {
      mergedFiles.set(k, v);
      overriddenPaths.add(k);
    }
  }

  return { vanilla, customPacks, mergedFiles, overriddenPaths };
}

export function formatAsciiPackLabel(stack: ResolvedResourceStack): string {
  if (stack.customPacks.length === 0) return "VANILLA";
  const parts = stack.customPacks.map((p) => {
    const ascii = p.label.replace(/[^\x20-\x7E]/g, "").replace(/\s+/g, " ").trim();
    const fmt = p.packFormat ? `FMT=${p.packFormat}` : "";
    const ov = `${p.files.size}F`;
    return ascii.length >= 4 ? `${ascii.slice(0, 22)}(${fmt || ov})` : `CUSTOM_PACK(${fmt || ov})`;
  });
  return parts.join("+");
}

/**
 * Unpacks sub-byte PNG scanlines (depth 1, 2, or 4 bits per pixel, MSB-first per PNG spec)
 * into 1 sample per pixel. Fixes 4-bit palette-indexed Mojang textures (dirt, oak_leaves, oak_log, glowstone, cobblestone)!
 */
function unpackSubByteSamples(data: ArrayLike<number>, width: number, height: number, depth: number): Uint8Array {
  const out = new Uint8Array(width * height);
  const bytesPerRow = Math.ceil((width * depth) / 8);
  const mask = (1 << depth) - 1;
  for (let y = 0; y < height; y++) {
    const rowBase = y * bytesPerRow;
    for (let x = 0; x < width; x++) {
      const bitPos = x * depth;
      const byteVal = data[rowBase + (bitPos >>> 3)] ?? 0;
      const shift = 8 - depth - (bitPos & 7);
      out[y * width + x] = (byteVal >>> shift) & mask;
    }
  }
  return out;
}

/**
 * Decodes any PNG (RGB, RGBA, Grayscale, Grayscale+Alpha, 1/2/4/8/16-bit, or Palette-Indexed) into 8-bit RGBA,
 * and crops vertical animated strips (`.png.mcmeta` or `height > width && height % width === 0`) to frame 0!
 */
export function decodeTextureRgbaFrame0(pngBytes: Uint8Array, hasMcmeta = false): RgbaImage {
  const decoded = decodePng(pngBytes);
  const { width, height, channels, depth, data, palette, transparency } = decoded;
  const rgba = new Uint8Array(width * height * 4);
  const scale = depth === 16 ? 1 / 257 : 1;

  if (palette && palette.length > 0 && channels === 1) {
    const indices = depth < 8 ? unpackSubByteSamples(data, width, height, depth) : data;
    for (let i = 0; i < width * height; i++) {
      const idx = indices[i]!;
      const c = palette[idx] ?? [255, 0, 255, 255];
      const off = i * 4;
      rgba[off] = c[0] ?? 0;
      rgba[off + 1] = c[1] ?? 0;
      rgba[off + 2] = c[2] ?? 0;
      rgba[off + 3] = c.length >= 4 ? (c[3] ?? 255) : 255;
    }
  } else if (channels === 4) {
    if (depth === 8) {
      rgba.set(data as Uint8Array);
    } else {
      for (let i = 0; i < width * height * 4; i++) rgba[i] = Math.round((data[i] ?? 0) * scale);
    }
  } else if (channels === 3) {
    const hasTrns = transparency && transparency.length >= 3;
    for (let i = 0; i < width * height; i++) {
      const s = i * 3;
      const d = i * 4;
      const rv = data[s] ?? 0, gv = data[s + 1] ?? 0, bv = data[s + 2] ?? 0;
      const isTrans = hasTrns && rv === transparency[0] && gv === transparency[1] && bv === transparency[2];
      rgba[d] = Math.round(rv * scale);
      rgba[d + 1] = Math.round(gv * scale);
      rgba[d + 2] = Math.round(bv * scale);
      rgba[d + 3] = isTrans ? 0 : 255;
    }
  } else if (channels === 2) {
    for (let i = 0; i < width * height; i++) {
      const g = Math.round((data[i * 2] ?? 0) * scale);
      const a = Math.round((data[i * 2 + 1] ?? 255) * scale);
      const d = i * 4;
      rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = a;
    }
  } else {
    const samples = depth < 8 ? unpackSubByteSamples(data, width, height, depth) : data;
    const maxVal = (1 << depth) - 1;
    const hasTrns = transparency && transparency.length >= 1;
    for (let i = 0; i < width * height; i++) {
      const raw = samples[i] ?? 0;
      const isTrans = hasTrns && raw === transparency[0];
      const g = depth < 8 ? Math.round((raw * 255) / maxVal) : Math.round(raw * scale);
      const d = i * 4;
      rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g; rgba[d + 3] = isTrans ? 0 : 255;
    }
  }

  // Crop animated vertical strips to square frame 0 (e.g. 未来概念2 66 animated strips, water, sea_lantern)
  if ((hasMcmeta || (height > width && height % width === 0)) && height > width) {
    const frameH = width;
    return { width, height: frameH, data: rgba.slice(0, width * frameH * 4) };
  }
  return { width, height, data: rgba };
}

function stripMcNs(ref: string): string {
  return ref.startsWith("minecraft:") ? ref.slice("minecraft:".length) : ref;
}

function readJsonFile(files: ReadonlyMap<string, Uint8Array>, p: string): Record<string, unknown> | null {
  const bytes = files.get(p);
  if (!bytes) return null;
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Resolves the primary visual texture path (e.g. "assets/minecraft/textures/block/furnace_front.png")
 * for a block ID by following blockstates -> model -> parent chain.
 */
export function resolvePrimaryBlockTexturePath(
  files: ReadonlyMap<string, Uint8Array>,
  blockId: string,
): string | null {
  const short = stripMcNs(blockId);

  // Special common block-entity / iconic overrides when vanilla blockstate only points to particle
  const specialMap: Readonly<Record<string, string>> = {
    chest: "assets/minecraft/textures/block/oak_planks.png",
    trapped_chest: "assets/minecraft/textures/block/oak_planks.png",
    ender_chest: "assets/minecraft/textures/block/obsidian.png",
    water: "assets/minecraft/textures/block/water_still.png",
    lava: "assets/minecraft/textures/block/lava_still.png",
  };

  // Walk blockstate -> first model reference
  const bs = readJsonFile(files, `assets/minecraft/blockstates/${short}.json`);
  let modelRef: string | null = null;
  if (bs) {
    if (bs.variants && typeof bs.variants === "object") {
      const variants = bs.variants as Record<string, unknown>;
      const first = variants[""] ?? Object.values(variants)[0];
      const item = Array.isArray(first) ? first[0] : first;
      if (item && typeof item === "object" && typeof (item as Record<string, unknown>).model === "string") {
        modelRef = (item as Record<string, unknown>).model as string;
      }
    } else if (Array.isArray(bs.multipart) && bs.multipart.length > 0) {
      const firstApply = (bs.multipart[0] as Record<string, unknown>).apply;
      const item = Array.isArray(firstApply) ? firstApply[0] : firstApply;
      if (item && typeof item === "object" && typeof (item as Record<string, unknown>).model === "string") {
        modelRef = (item as Record<string, unknown>).model as string;
      }
    }
  }
  if (!modelRef) modelRef = `minecraft:block/${short}`;

  // Collect textures up the parent chain
  const mergedTextures: Record<string, string> = {};
  let curModel: string | null = modelRef;
  for (let depth = 0; depth < 8 && curModel; depth++) {
    const mPath = `assets/minecraft/models/${stripMcNs(curModel)}.json`;
    const mJson = readJsonFile(files, mPath);
    if (!mJson) break;
    if (mJson.textures && typeof mJson.textures === "object") {
      for (const [k, v] of Object.entries(mJson.textures as Record<string, unknown>)) {
        if (typeof v === "string" && mergedTextures[k] === undefined) {
          mergedTextures[k] = v;
        }
      }
    }
    curModel = typeof mJson.parent === "string" ? mJson.parent : null;
  }

  const deref = (key: string): string | null => {
    let val: string | undefined = mergedTextures[key];
    for (let i = 0; i < 6 && val && val.startsWith("#"); i++) {
      val = mergedTextures[val.slice(1)];
    }
    if (!val || val.startsWith("#")) return null;
    const texPath = `assets/minecraft/textures/${stripMcNs(val)}.png`;
    return files.has(texPath) ? texPath : null;
  };

  // Priority order emphasizes most visually distinctive side (front for furnace/observer, side for grass/enchanting/bookshelf)
  const priorityKeys = ["front", "side", "all", "texture", "wall", "wool", "planks", "top", "end", "cross", "plant", "pane", "rail", "torch", "lantern", "particle"];
  for (const key of priorityKeys) {
    const resolved = deref(key);
    if (resolved) return resolved;
  }
  for (const key of Object.keys(mergedTextures)) {
    const resolved = deref(key);
    if (resolved) return resolved;
  }

  const direct = `assets/minecraft/textures/block/${short}.png`;
  if (files.has(direct)) return direct;
  return specialMap[short] && files.has(specialMap[short]!) ? specialMap[short]! : null;
}

/**
 * Applies standard grass/foliage biome tint multiplication (plains green) to grayscale-tinted vanilla/pack textures.
 */
export function applyDefaultBiomeTint(blockId: string, texPath: string, img: RgbaImage): RgbaImage {
  const short = stripMcNs(blockId);
  const needsFoliage =
    short.endsWith("_leaves") && !short.includes("cherry") && !short.includes("azalea") && !short.includes("pale_oak");
  const needsGrass =
    (short === "grass_block" && texPath.includes("grass_block_top")) ||
    short === "short_grass" || short === "tall_grass" || short === "fern" || short === "large_fern" || short === "vine";

  if (!needsFoliage && !needsGrass) return img;
  const tint: readonly [number, number, number] = needsGrass ? [124, 189, 107] : [119, 171, 47];
  const out = new Uint8Array(img.data.length);
  for (let i = 0; i < img.data.length; i += 4) {
    out[i] = Math.round((img.data[i]! * tint[0]) / 255);
    out[i + 1] = Math.round((img.data[i + 1]! * tint[1]) / 255);
    out[i + 2] = Math.round((img.data[i + 2]! * tint[2]) / 255);
    out[i + 3] = img.data[i + 3]!;
  }
  return { width: img.width, height: img.height, data: out };
}

export interface BlockTextureComparison {
  readonly blockId: string;
  readonly vanillaTexPath: string | null;
  readonly packTexPath: string | null;
  readonly vanillaImg: RgbaImage | null;
  readonly packImg: RgbaImage | null;
  readonly vanillaStats: TextureColorStats | null;
  readonly packStats: TextureColorStats | null;
  readonly drift: PackBlockVisualDrift;
}

/**
 * Evaluates a block ID's visual appearance in Vanilla vs Custom Resource Stack,
 * returning both decoded RGBA frame-0 images and OKLab visualDrift telemetry.
 */
export function inspectBlockVisualDrift(stack: ResolvedResourceStack, blockId: string): BlockTextureComparison {
  const fullId = blockId.includes(":") ? blockId : `minecraft:${blockId}`;
  const vanillaTexPath = resolvePrimaryBlockTexturePath(stack.vanilla.files, fullId);
  const packTexPath = resolvePrimaryBlockTexturePath(stack.mergedFiles, fullId);

  const loadTex = (files: ReadonlyMap<string, Uint8Array>, texPath: string | null): RgbaImage | null => {
    if (!texPath) return null;
    const raw = files.get(texPath);
    if (!raw) return null;
    const decoded = decodeTextureRgbaFrame0(raw, files.has(`${texPath}.mcmeta`));
    return applyDefaultBiomeTint(fullId, texPath, decoded);
  };

  const vanillaImg = loadTex(stack.vanilla.files, vanillaTexPath);
  const packImg = loadTex(stack.mergedFiles, packTexPath);
  const packOverridden = Boolean(
    packTexPath && (stack.overriddenPaths.has(packTexPath) || packTexPath !== vanillaTexPath),
  );

  const vanillaStats = vanillaImg ? analyzeTextureOklab(vanillaImg.data, vanillaImg.width, vanillaImg.height) : null;
  const packStats = packImg ? analyzeTextureOklab(packImg.data, packImg.width, packImg.height) : null;

  const pixelwise =
    packOverridden && vanillaImg && packImg
      ? computePixelwiseOklabDrift(vanillaImg.data, vanillaImg.width, vanillaImg.height, packImg.data, packImg.width, packImg.height)
      : undefined;

  const { deltaE, visualDrift } =
    vanillaStats && packStats
      ? classifyVisualDrift(packOverridden, vanillaStats, packStats, pixelwise)
      : { deltaE: 0, visualDrift: "NONE" as const };

  return {
    blockId: fullId,
    vanillaTexPath,
    packTexPath,
    vanillaImg,
    packImg,
    vanillaStats,
    packStats,
    drift: {
      blockId: fullId,
      packOverridden,
      deltaE: Number(deltaE.toFixed(4)),
      visualDrift,
      ...(packStats ? { packOklab: [Number(packStats.oklab[0].toFixed(3)), Number(packStats.oklab[1].toFixed(3)), Number(packStats.oklab[2].toFixed(3))] as const, roughness: Number(packStats.roughness.toFixed(4)) } : {}),
    },
  };
}
