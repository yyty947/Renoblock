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

export const MAX_PACK_EXTRACTED_BYTES = 64 * 1024 * 1024; // 64 MiB anti-zip-bomb circuit breaker (D-20)
export const DEFAULT_TARGET_PACK_FORMAT: PackFormatTuple = [75, 0]; // MC 1.21.11

export type PackFormatTuple = readonly [number, number];

export interface PackFormatRange {
  readonly min: PackFormatTuple;
  readonly max: PackFormatTuple;
}

export interface PackOverlayEntry {
  readonly directory: string;
  readonly range: PackFormatRange;
}

export interface ParsedPackMetadata {
  readonly label?: string;
  readonly range?: PackFormatRange;
  readonly overlays: readonly PackOverlayEntry[];
}

/**
 * Cross-version render-only block ID aliases (never mutates IR block IDs; used solely for texture/tint/compare lookup).
 */
export const BLOCK_RENDER_ALIASES: Readonly<Record<string, string>> = {
  iron_chain: "chain",
  chain: "iron_chain",
  short_grass: "grass",
  grass: "short_grass",
  dirt_path: "grass_path",
  grass_path: "dirt_path",
};

export function getRenderBlockAlias(shortId: string): string | null {
  return BLOCK_RENDER_ALIASES[shortId] ?? null;
}

function normalizeAssetPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\/+/, "");
}

export function isSafePackEntryPath(entryName: string): boolean {
  if (!entryName || entryName.includes("\0") || entryName.startsWith("/") || entryName.startsWith("\\")) {
    return false;
  }
  if (/^[A-Za-z]:/.test(entryName)) return false;
  const norm = entryName.replace(/\\/g, "/");
  const parts = norm.split("/");
  return !parts.some((p) => p === ".." || p === ".");
}

function isOptiFineEmissiveOrJunk(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  if (lower.endsWith("_e.png") || lower.endsWith("_e.png.mcmeta")) return true; // OptiFine emissive overlay
  if (lower.includes("/optifine/") || lower.startsWith("assets/minecraft/optifine/")) return true;
  if (lower.endsWith(".ogg") || lower.endsWith(".wav")) return true;
  return false;
}

function toFormatTuple(val: unknown): PackFormatTuple | null {
  if (typeof val === "number" && Number.isFinite(val)) return [Math.trunc(val), 0];
  if (Array.isArray(val) && val.length >= 1 && typeof val[0] === "number" && Number.isFinite(val[0])) {
    const minor = typeof val[1] === "number" && Number.isFinite(val[1]) ? Math.trunc(val[1]) : 0;
    return [Math.trunc(val[0]), minor];
  }
  return null;
}

function compareFormatTuple(a: PackFormatTuple, b: PackFormatTuple): number {
  return a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1];
}

function parseFormatRangeSpec(spec: unknown): PackFormatRange | null {
  if (typeof spec === "number" && Number.isFinite(spec)) {
    const t: PackFormatTuple = [Math.trunc(spec), 0];
    return { min: t, max: t };
  }
  if (Array.isArray(spec) && spec.length >= 2) {
    const lo = toFormatTuple(spec[0]);
    const hi = toFormatTuple(spec[1]);
    if (lo && hi) return { min: lo, max: hi };
  }
  if (spec && typeof spec === "object") {
    const rec = spec as Record<string, unknown>;
    const lo = toFormatTuple(rec.min_inclusive ?? rec.min_format);
    const hi = toFormatTuple(rec.max_inclusive ?? rec.max_format);
    if (lo && hi) return { min: lo, max: hi };
    if (lo) return { min: lo, max: [9999, 0] };
    if (hi) return { min: [0, 0], max: hi };
  }
  return null;
}

export function isPackFormatInRange(target: number | PackFormatTuple, range: PackFormatRange): boolean {
  const t: PackFormatTuple = typeof target === "number" ? [Math.trunc(target), 0] : target;
  return compareFormatTuple(t, range.min) >= 0 && compareFormatTuple(t, range.max) <= 0;
}

export function parsePackMetadata(mcmetaBytes: Uint8Array | undefined): ParsedPackMetadata {
  if (!mcmetaBytes) return { overlays: [] };
  try {
    const obj = JSON.parse(new TextDecoder().decode(mcmetaBytes)) as {
      pack?: {
        pack_format?: number;
        supported_formats?: unknown;
        min_format?: unknown;
        max_format?: unknown;
      };
      overlays?: {
        entries?: Array<{
          directory?: string;
          formats?: unknown;
          min_format?: unknown;
          max_format?: unknown;
        }>;
      };
    };
    const p = obj.pack;
    let range: PackFormatRange | undefined;
    let label: string | undefined;

    if (p) {
      if (p.min_format !== undefined || p.max_format !== undefined) {
        const lo = toFormatTuple(p.min_format) ?? ([0, 0] as PackFormatTuple);
        const hi = toFormatTuple(p.max_format) ?? ([9999, 0] as PackFormatTuple);
        range = { min: lo, max: hi };
        label = `${JSON.stringify(p.min_format)}..${JSON.stringify(p.max_format)}`;
      } else if (p.supported_formats !== undefined) {
        range = parseFormatRangeSpec(p.supported_formats) ?? undefined;
        label = range ? `${range.min[0]}..${range.max[0]}` : (p.pack_format !== undefined ? String(p.pack_format) : undefined);
      } else if (p.pack_format !== undefined) {
        const t: PackFormatTuple = [Math.trunc(p.pack_format), 0];
        range = { min: t, max: t };
        label = String(p.pack_format);
      }
    }

    const overlays: PackOverlayEntry[] = [];
    if (Array.isArray(obj.overlays?.entries)) {
      for (const entry of obj.overlays.entries) {
        if (!entry || typeof entry.directory !== "string") continue;
        const dir = entry.directory.trim().replace(/^\/+|\/+$/g, "");
        if (!dir || !isSafePackEntryPath(dir)) continue;
        let ovRange: PackFormatRange | null = null;
        if (entry.min_format !== undefined || entry.max_format !== undefined) {
          const lo = toFormatTuple(entry.min_format) ?? ([0, 0] as PackFormatTuple);
          const hi = toFormatTuple(entry.max_format) ?? ([9999, 0] as PackFormatTuple);
          ovRange = { min: lo, max: hi };
        } else if (entry.formats !== undefined) {
          ovRange = parseFormatRangeSpec(entry.formats);
        }
        if (ovRange) overlays.push({ directory: dir, range: ovRange });
      }
    }
    return { ...(label ? { label } : {}), ...(range ? { range } : {}), overlays };
  } catch {
    return { overlays: [] };
  }
}

/**
 * Loads a resource pack from EITHER a `.zip` archive OR an unpacked folder directory.
 * - Enforces Zip-Slip (`..` / absolute path) rejection and 64 MiB uncompressed circuit breaker.
 * - Parses `pack_format`, `supported_formats` (1.20.2+), `min_format`/`max_format` (1.21.9+),
 *   and applies matching `overlays.entries[]` for `targetPackFormat` in spec order.
 * - Filters out OptiFine `*_e.png` emissive maps and audio files.
 */
export function loadPackLayer(
  packPath: string,
  targetPackFormat: number | PackFormatTuple = DEFAULT_TARGET_PACK_FORMAT,
  maxExtractedBytes = MAX_PACK_EXTRACTED_BYTES,
): PackAssetLayer {
  const stat = fs.statSync(packPath);
  const files = new Map<string, Uint8Array>();
  let meta: ParsedPackMetadata = { overlays: [] };

  if (stat.isFile()) {
    const raw = new Uint8Array(fs.readFileSync(packPath));
    // Pre-pass: check every entry for Zip-Slip and grab pack.mcmeta first so matching overlays can be extracted cleanly
    let mcmetaBytes: Uint8Array | undefined;
    const mcmetaOnly = unzipSync(raw, {
      filter: (file) => {
        if (!isSafePackEntryPath(file.name)) {
          throw new Error(`Unsafe Zip-Slip path rejected in resource pack "${path.basename(packPath)}": ${file.name}`);
        }
        return normalizeAssetPath(file.name) === "pack.mcmeta";
      },
    });
    for (const [k, v] of Object.entries(mcmetaOnly)) {
      if (normalizeAssetPath(k) === "pack.mcmeta") mcmetaBytes = v;
    }
    if (mcmetaBytes) files.set("pack.mcmeta", mcmetaBytes);
    meta = parsePackMetadata(mcmetaBytes);

    const activeOverlayDirs = meta.overlays
      .filter((ov) => isPackFormatInRange(targetPackFormat, ov.range))
      .map((ov) => ov.directory);
    const activeOverlayPrefixes = activeOverlayDirs.map((d) => `${d}/assets/minecraft/`);

    let totalDeclared = 0;
    const entries = unzipSync(raw, {
      filter: (file) => {
        if (!isSafePackEntryPath(file.name)) {
          throw new Error(`Unsafe Zip-Slip path rejected in resource pack "${path.basename(packPath)}": ${file.name}`);
        }
        const norm = normalizeAssetPath(file.name);
        if (norm.endsWith("/") || isOptiFineEmissiveOrJunk(norm)) return false;
        const wanted =
          norm === "pack.mcmeta" ||
          norm.startsWith("assets/minecraft/") ||
          activeOverlayPrefixes.some((pref) => norm.startsWith(pref));
        if (!wanted) return false;
        totalDeclared += file.originalSize;
        if (totalDeclared > maxExtractedBytes) {
          throw new Error(`Resource pack "${path.basename(packPath)}" exceeded ${maxExtractedBytes} byte safety limit`);
        }
        return true;
      },
    });

    let actualBytes = 0;
    const overlayBuckets = new Map<string, Array<[string, Uint8Array]>>();
    for (const d of activeOverlayDirs) overlayBuckets.set(d, []);

    for (const [k, data] of Object.entries(entries)) {
      if (!isSafePackEntryPath(k)) {
        throw new Error(`Unsafe Zip-Slip path rejected in resource pack "${path.basename(packPath)}": ${k}`);
      }
      const norm = normalizeAssetPath(k);
      if (norm.endsWith("/") || isOptiFineEmissiveOrJunk(norm)) continue;
      actualBytes += data.byteLength;
      if (actualBytes > maxExtractedBytes) {
        throw new Error(`Resource pack "${path.basename(packPath)}" exceeded ${maxExtractedBytes} byte safety limit`);
      }
      if (norm === "pack.mcmeta" || norm.startsWith("assets/minecraft/")) {
        files.set(norm, data);
      } else {
        for (const d of activeOverlayDirs) {
          const pref = `${d}/`;
          if (norm.startsWith(pref)) {
            overlayBuckets.get(d)!.push([norm.slice(pref.length), data]);
            break;
          }
        }
      }
    }
    // Apply matching overlays in declared order on top of base pack files
    for (const d of activeOverlayDirs) {
      for (const [mappedPath, data] of overlayBuckets.get(d)!) {
        files.set(mappedPath, data);
      }
    }
  } else if (stat.isDirectory()) {
    const resolvedRealRoot = fs.realpathSync(packPath);
    const mcmetaPath = path.join(packPath, "pack.mcmeta");
    if (fs.existsSync(mcmetaPath)) {
      const mStat = fs.lstatSync(mcmetaPath);
      if (mStat.isFile() && !mStat.isSymbolicLink() && mStat.size <= maxExtractedBytes) {
        const mcBytes = new Uint8Array(fs.readFileSync(mcmetaPath));
        files.set("pack.mcmeta", mcBytes);
        meta = parsePackMetadata(mcBytes);
      }
    }

    let totalFolderBytes = files.get("pack.mcmeta")?.byteLength ?? 0;
    const walkAssetsRoot = (rootDir: string) => {
      const walk = (dir: string, relBase: string) => {
        if (!fs.existsSync(dir)) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.isSymbolicLink()) continue;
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
            if (norm.startsWith("assets/minecraft/")) {
              const fStat = fs.lstatSync(full);
              if (fStat.isSymbolicLink()) continue;
              if (totalFolderBytes + fStat.size > maxExtractedBytes) {
                throw new Error(`Resource pack folder "${path.basename(packPath)}" exceeded ${maxExtractedBytes} byte safety limit`);
              }
              const bytes = new Uint8Array(fs.readFileSync(full));
              totalFolderBytes += bytes.byteLength;
              if (totalFolderBytes > maxExtractedBytes) {
                throw new Error(`Resource pack folder "${path.basename(packPath)}" exceeded ${maxExtractedBytes} byte safety limit`);
              }
              files.set(norm, bytes);
            }
          }
        }
      };
      walk(rootDir, "");
    };

    walkAssetsRoot(packPath);
    const resolvedRoot = path.resolve(packPath);
    for (const ov of meta.overlays) {
      if (!isPackFormatInRange(targetPackFormat, ov.range)) continue;
      const ovDir = path.resolve(packPath, ov.directory);
      if (!ovDir.startsWith(resolvedRoot + path.sep)) {
        throw new Error(`Unsafe overlay directory outside pack root: ${ov.directory}`);
      }
      if (fs.existsSync(ovDir)) {
        const ovLstat = fs.lstatSync(ovDir);
        if (ovLstat.isSymbolicLink() || !ovLstat.isDirectory()) continue;
        const ovReal = fs.realpathSync(ovDir);
        if (ovReal !== resolvedRealRoot && !ovReal.startsWith(resolvedRealRoot + path.sep)) {
          throw new Error(`Unsafe symlinked overlay directory outside pack root: ${ov.directory}`);
        }
        walkAssetsRoot(ovDir);
      }
    }
  } else {
    throw new Error(`Unsupported resource pack path: ${packPath}`);
  }

  return {
    label: path.basename(packPath),
    files,
    packFormat: meta.label,
  };
}

/**
 * Overlays custom packs (lowest to highest priority) on top of the cached vanilla asset zip.
 * Missing textures/models in older custom packs (e.g. pack_format 32 missing 1.21.9+ iron_chain)
 * automatically fall back to the same-version vanilla layer.
 */
export function createResourceStack(
  vanillaZipPath: string,
  customPackPaths: readonly string[] = [],
  targetPackFormat: number | PackFormatTuple = DEFAULT_TARGET_PACK_FORMAT,
): ResolvedResourceStack {
  const vanilla = loadPackLayer(vanillaZipPath, targetPackFormat);
  const customPacks = customPackPaths.map((p) => loadPackLayer(p, targetPackFormat));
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

interface ParsedAnimationMeta {
  readonly width?: number;
  readonly height?: number;
  readonly firstFrameIndex: number;
}

function parseAnimationMcmeta(mcmeta: boolean | Uint8Array | string | undefined): ParsedAnimationMeta | null {
  if (!mcmeta) return null;
  if (mcmeta === true) return { firstFrameIndex: 0 };
  try {
    const text = typeof mcmeta === "string" ? mcmeta : new TextDecoder().decode(mcmeta);
    const obj = JSON.parse(text) as {
      animation?: {
        width?: number;
        height?: number;
        frames?: Array<number | { index?: number }>;
      };
    };
    const anim = obj.animation;
    if (!anim || typeof anim !== "object") return { firstFrameIndex: 0 };
    let firstFrameIndex = 0;
    if (Array.isArray(anim.frames) && anim.frames.length > 0) {
      const f0 = anim.frames[0];
      if (typeof f0 === "number" && Number.isFinite(f0) && f0 >= 0) firstFrameIndex = Math.trunc(f0);
      else if (f0 && typeof f0 === "object" && typeof f0.index === "number" && f0.index >= 0) {
        firstFrameIndex = Math.trunc(f0.index);
      }
    }
    return {
      ...(typeof anim.width === "number" && anim.width > 0 ? { width: Math.trunc(anim.width) } : {}),
      ...(typeof anim.height === "number" && anim.height > 0 ? { height: Math.trunc(anim.height) } : {}),
      firstFrameIndex,
    };
  } catch {
    return { firstFrameIndex: 0 };
  }
}

/**
 * Decodes any PNG (RGB, RGBA, Grayscale, Grayscale+Alpha, 1/2/4/8/16-bit, or Palette-Indexed) into 8-bit RGBA,
 * and crops animated strips using `.png.mcmeta` (`animation.width`, `animation.height`, `animation.frames[0]`)
 * or fallback square vertical strip cropping (`height > width && height % width === 0`).
 */
export function decodeTextureRgbaFrame0(
  pngBytes: Uint8Array,
  mcmetaOrHasMcmeta: boolean | Uint8Array | string = false,
): RgbaImage {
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

  // Crop animated strips honoring .png.mcmeta width/height/frames[0] (or fallback square vertical strip)
  const anim = parseAnimationMcmeta(mcmetaOrHasMcmeta);
  const autoStrip = !anim && height > width && height % width === 0;
  if (anim || autoStrip) {
    let frameW = width;
    let frameH = height > width ? width : height;
    if (anim?.width && anim?.height) {
      // MC spec: if width/height are exact pixel dimensions <= image size, use them; if ratio (e.g. 1:2), compute proportional frameH
      if (anim.width <= width && anim.height <= height) {
        if (width % anim.width === 0 && height % anim.height === 0 && anim.width >= 8 && anim.height >= 8) {
          frameW = anim.width;
          frameH = anim.height;
        } else {
          frameH = Math.max(1, Math.min(height, Math.round((width * anim.height) / anim.width)));
        }
      }
    } else if (anim?.height && anim.height > 0 && anim.height <= height) {
      frameH = anim.height;
    } else if (anim?.width && anim.width > 0 && anim.width <= width) {
      frameW = anim.width;
      frameH = Math.min(height, anim.width);
    }

    if (frameW < width || frameH < height) {
      const cols = Math.max(1, Math.floor(width / frameW));
      const rows = Math.max(1, Math.floor(height / frameH));
      const totalFrames = cols * rows;
      const frameIdx = anim && anim.firstFrameIndex < totalFrames ? anim.firstFrameIndex : 0;
      const fx = (frameIdx % cols) * frameW;
      const fy = Math.floor(frameIdx / cols) * frameH;
      const cropped = new Uint8Array(frameW * frameH * 4);
      for (let row = 0; row < frameH; row++) {
        const sOff = ((fy + row) * width + fx) * 4;
        const dOff = row * frameW * 4;
        cropped.set(rgba.subarray(sOff, sOff + frameW * 4), dOff);
      }
      return { width: frameW, height: frameH, data: cropped };
    }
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

  // Walk blockstate -> first model reference (with cross-version alias fallback e.g. iron_chain <-> chain)
  const alias = getRenderBlockAlias(short);
  const bs =
    readJsonFile(files, `assets/minecraft/blockstates/${short}.json`) ??
    (alias ? readJsonFile(files, `assets/minecraft/blockstates/${alias}.json`) : null);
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

  // Collect textures up the parent chain (unwrapping both string and 1.21.11/26.1 `{ sprite }` objects!)
  const mergedTextures: Record<string, string> = {};
  let curModel: string | null = modelRef;
  for (let depth = 0; depth < 8 && curModel; depth++) {
    const mPath = `assets/minecraft/models/${stripMcNs(curModel)}.json`;
    const mJson = readJsonFile(files, mPath);
    if (!mJson) break;
    if (mJson.textures && typeof mJson.textures === "object") {
      for (const [k, v] of Object.entries(mJson.textures as Record<string, unknown>)) {
        if (mergedTextures[k] !== undefined) continue;
        const resolvedStr =
          typeof v === "string"
            ? v
            : v && typeof v === "object" && typeof (v as { sprite?: unknown }).sprite === "string"
              ? (v as { sprite: string }).sprite
              : null;
        if (resolvedStr !== null) {
          mergedTextures[k] = resolvedStr;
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
  if (alias) {
    const aliasDirect = `assets/minecraft/textures/block/${alias}.png`;
    if (files.has(aliasDirect)) return aliasDirect;
  }
  return specialMap[short] && files.has(specialMap[short]!) ? specialMap[short]! : null;
}

function samplePlainsColormap(
  files: ReadonlyMap<string, Uint8Array> | undefined,
  colormapName: "grass" | "foliage" | "dry_foliage",
  fallback: readonly [number, number, number],
): readonly [number, number, number] {
  const bytes = files?.get(`assets/minecraft/textures/colormap/${colormapName}.png`);
  if (!bytes) return fallback;
  try {
    const img = decodeTextureRgbaFrame0(bytes, false);
    // Plains biome (temp=0.8, humidity=0.4) -> u = 1 - 0.8 = 0.2, v = 1 - 0.8 * 0.4 = 0.68
    const px = Math.min(img.width - 1, Math.max(0, Math.round(0.20 * (img.width - 1))));
    const py = Math.min(img.height - 1, Math.max(0, Math.round(0.68 * (img.height - 1))));
    const off = (py * img.width + px) * 4;
    if ((img.data[off + 3] ?? 0) > 0) {
      return [img.data[off]!, img.data[off + 1]!, img.data[off + 2]!];
    }
  } catch {
    // Fall back to canonical vanilla plains constant
  }
  return fallback;
}

/**
 * Applies vanilla/pack biome tint multiplication to grayscale-tinted textures:
 * - Fixed vanilla constants for spruce_leaves (#619961), birch_leaves (#80a755), lily_pad (#208030)
 * - 1.21.5 dry_foliage.png tint for leaf_litter
 * - Plains grass/foliage tint (reading custom pack colormaps when provided), including pre-1.20.3 `grass` alias
 */
export function applyDefaultBiomeTint(
  blockId: string,
  texPath: string,
  img: RgbaImage,
  files?: ReadonlyMap<string, Uint8Array>,
): RgbaImage {
  const short = stripMcNs(blockId);
  let tint: readonly [number, number, number] | null = null;

  if (short === "spruce_leaves") {
    tint = [97, 153, 97]; // Fixed vanilla constant #619961
  } else if (short === "birch_leaves") {
    tint = [128, 167, 85]; // Fixed vanilla constant #80a755
  } else if (short === "lily_pad") {
    tint = [32, 128, 48]; // Fixed vanilla constant #208030
  } else if (short === "leaf_litter") {
    tint = samplePlainsColormap(files, "dry_foliage", [163, 128, 70]);
  } else if (
    (short.endsWith("_leaves") && !short.includes("cherry") && !short.includes("azalea") && !short.includes("pale_oak")) ||
    short === "vine"
  ) {
    tint = samplePlainsColormap(files, "foliage", [119, 171, 47]);
  } else if (
    (short === "grass_block" && texPath.includes("grass_block_top")) ||
    short === "short_grass" || short === "grass" || short === "tall_grass" || short === "fern" || short === "large_fern" || short === "bush"
  ) {
    tint = samplePlainsColormap(files, "grass", [124, 189, 107]);
  }

  if (!tint) return img;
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
    const decoded = decodeTextureRgbaFrame0(raw, files.get(`${texPath}.mcmeta`) ?? false);
    return applyDefaultBiomeTint(fullId, texPath, decoded, files);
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
