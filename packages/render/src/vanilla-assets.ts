import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { unzipSync, zipSync } from "fflate";

const MOJANG_MANIFEST_URL = "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";
const BMCLAPI_MANIFEST_URL = "https://bmclapi2.bangbang93.com/mc/game/version_manifest_v2.json";
const USER_AGENT = "Renoblock/0.0.1 (+https://github.com/yyty947/Renoblock)";
const MAX_REDIRECTS = 5;
const MAX_EXTRACTED_BYTES = 64 * 1024 * 1024; // 64 MiB anti-zip-bomb hard cap

export type AssetMirrorMode = "auto" | "mojang" | "bmclapi";

export type VanillaAssetDownloadPhase =
  | "manifest"
  | "downloading"
  | "verifying"
  | "extracting"
  | "done";

export interface VanillaAssetDownloadProgress {
  readonly versionId: string;
  readonly phase: VanillaAssetDownloadPhase;
  readonly source: "cache" | "mojang" | "bmclapi";
  readonly percent?: number;
  readonly loadedBytes?: number;
  readonly totalBytes?: number;
  readonly message: string;
}

export interface EnsureVanillaAssetsOptions {
  readonly versionId: string; // e.g. "1.21.11"
  readonly acceptMojangEula: boolean;
  readonly mirror?: AssetMirrorMode;
  readonly cacheDir?: string;
  readonly log?: (msg: string) => void;
  readonly onProgress?: (progress: VanillaAssetDownloadProgress) => void;
}

export interface VanillaAssetsResult {
  readonly versionId: string;
  readonly cacheZipPath: string;
  readonly sha1: string;
  readonly fromCache: boolean;
  readonly mirrorUsed: "cache" | "mojang" | "bmclapi";
  readonly extractedEntries: number;
  readonly cacheSizeBytes: number;
}

/**
 * Windows-safe atomic file rename with exponential retry for transient Defender/indexer EPERM/EBUSY locks.
 */
export async function renameFileWithRetry(
  srcPath: string,
  dstPath: string,
  retries = 6,
  baseDelayMs = 40,
): Promise<void> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      fs.renameSync(srcPath, dstPath);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "EXDEV") {
        fs.copyFileSync(srcPath, dstPath);
        fs.rmSync(srcPath, { force: true });
        return;
      }
      if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") {
        throw err;
      }
      if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, baseDelayMs * (attempt + 1)));
      }
    }
  }
  // Final Windows fallback if rename remains transiently locked: copy over + clean up tmp
  try {
    fs.copyFileSync(srcPath, dstPath);
    fs.rmSync(srcPath, { force: true });
    return;
  } catch {
    throw lastErr;
  }
}

export function getDefaultVanillaCacheDir(): string {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "Renoblock", "vanilla-assets");
  }
  const xdg = process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache");
  return path.join(xdg, "renoblock", "vanilla-assets");
}

function isSafeZipPath(entryName: string): boolean {
  if (!entryName || entryName.includes("\0") || entryName.includes("\\") || entryName.startsWith("/")) {
    return false;
  }
  const parts = entryName.split("/");
  return !parts.some((p) => p === ".." || p === ".");
}

export function isWhitelistedVanillaAssetPath(entryName: string): boolean {
  if (!isSafeZipPath(entryName) || entryName.endsWith("/")) return false;
  if (entryName === "pack.mcmeta") return true;
  if (!entryName.startsWith("assets/minecraft/")) return false;
  const rel = entryName.slice("assets/minecraft/".length);
  if (rel.startsWith("blockstates/") && rel.endsWith(".json")) return true;
  if (rel.startsWith("models/block/") && rel.endsWith(".json")) return true;
  if (rel.startsWith("textures/block/") && (rel.endsWith(".png") || rel.endsWith(".png.mcmeta"))) return true;
  if (rel.startsWith("textures/colormap/") && rel.endsWith(".png")) return true;
  if (rel.startsWith("textures/painting/") && rel.endsWith(".png")) return true;
  if (
    rel.startsWith("textures/entity/") &&
    rel.endsWith(".png") &&
    (rel.startsWith("textures/entity/chest/") ||
      rel.startsWith("textures/entity/bed/") ||
      rel.startsWith("textures/entity/signs/") ||
      rel.startsWith("textures/entity/shulker/") ||
      rel.startsWith("textures/entity/banner"))
  ) {
    return true;
  }
  return false;
}

function rewriteToBmclapi(url: string): string {
  return url
    .replace("https://piston-meta.mojang.com/", "https://bmclapi2.bangbang93.com/")
    .replace("https://piston-data.mojang.com/", "https://bmclapi2.bangbang93.com/")
    .replace("https://launchermeta.mojang.com/", "https://bmclapi2.bangbang93.com/")
    .replace("https://launcher.mojang.com/", "https://bmclapi2.bangbang93.com/");
}

async function fetchWithRedirects(url: string, timeoutMs = 60_000): Promise<Response> {
  let currentUrl = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(currentUrl, {
        headers: { "User-Agent": USER_AGENT },
        redirect: "manual",
        signal: controller.signal,
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) throw new Error(`HTTP ${res.status} redirect without Location header from ${currentUrl}`);
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${currentUrl}`);
      return res;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`Exceeded max ${MAX_REDIRECTS} redirects fetching ${url}`);
}

interface VersionManifest {
  versions: Array<{ id: string; url: string; sha1?: string }>;
}

interface VersionDetail {
  id: string;
  downloads: { client: { sha1: string; size: number; url: string } };
}

function findValidCachedZip(cacheDir: string, versionId: string): { path: string; sha1Prefix: string } | null {
  if (!fs.existsSync(cacheDir)) return null;
  const prefix = `${versionId}_`;
  const candidates = fs.readdirSync(cacheDir).filter((f) => f.startsWith(prefix) && f.endsWith(".zip")).sort();
  for (const file of candidates) {
    const fullPath = path.join(cacheDir, file);
    try {
      const raw = new Uint8Array(fs.readFileSync(fullPath));
      const entries = unzipSync(raw, { filter: (f) => f.name === "assets/minecraft/textures/block/stone.png" });
      if (entries["assets/minecraft/textures/block/stone.png"]?.length) {
        return { path: fullPath, sha1Prefix: file.slice(prefix.length, -4) };
      }
    } catch {
      // Ignore corrupt cache candidate
    }
  }
  return null;
}

/**
 * Extracts whitelisted vanilla assets from a raw client.jar buffer into a compact zip buffer.
 * Pure helper exposed for unit testing Zip-Slip / Zip-Bomb protection without network access.
 */
export function extractVanillaAssetsZipFromJar(jarBytes: Uint8Array): { zipBytes: Uint8Array; entryCount: number } {
  let totalUncompressed = 0;
  const kept: Record<string, Uint8Array> = {};
  const entries = unzipSync(jarBytes, {
    filter: (file) => {
      if (!isWhitelistedVanillaAssetPath(file.name)) return false;
      totalUncompressed += file.originalSize;
      if (totalUncompressed > MAX_EXTRACTED_BYTES) {
        throw new Error(`Vanilla asset extraction exceeded ${MAX_EXTRACTED_BYTES} byte safety limit`);
      }
      return true;
    },
  });

  let actualBytes = 0;
  for (const [name, data] of Object.entries(entries)) {
    if (!isWhitelistedVanillaAssetPath(name)) continue;
    actualBytes += data.byteLength;
    if (actualBytes > MAX_EXTRACTED_BYTES) {
      throw new Error(`Vanilla asset extraction exceeded ${MAX_EXTRACTED_BYTES} byte safety limit`);
    }
    kept[name] = data;
  }

  if (!kept["assets/minecraft/textures/block/stone.png"]) {
    throw new Error("Extracted jar is missing assets/minecraft/textures/block/stone.png (invalid vanilla client.jar)");
  }

  const zipBytes = zipSync(kept, { level: 6 });
  return { zipBytes, entryCount: Object.keys(kept).length };
}

/**
 * Ensures cached vanilla Minecraft assets (`assets/minecraft/` + `pack.mcmeta`) exist locally.
 * - Requires explicit EULA opt-in (`acceptMojangEula: true`) before downloading.
 * - Supports Mojang official and BMCLAPI (with attribution, User-Agent, SHA-1 anchoring, <=5 redirects).
 * - Downloads `client.jar` to temp, verifies SHA-1, extracts whitelisted assets ONLY, and deletes `client.jar` immediately.
 */
export async function ensureVanillaAssets(options: EnsureVanillaAssetsOptions): Promise<VanillaAssetsResult> {
  const { versionId, acceptMojangEula, mirror = "auto", log = () => {}, onProgress } = options;
  const cacheDir = options.cacheDir ?? getDefaultVanillaCacheDir();

  const cached = findValidCachedZip(cacheDir, versionId);
  if (cached) {
    const stat = fs.statSync(cached.path);
    const entries = unzipSync(new Uint8Array(fs.readFileSync(cached.path)));
    onProgress?.({
      versionId,
      phase: "done",
      source: "cache",
      percent: 100,
      message: "已命中本地原版贴图缓存",
    });
    return {
      versionId,
      cacheZipPath: cached.path,
      sha1: cached.sha1Prefix,
      fromCache: true,
      mirrorUsed: "cache",
      extractedEntries: Object.keys(entries).length,
      cacheSizeBytes: stat.size,
    };
  }

  if (!acceptMojangEula) {
    throw new Error(
      `Vanilla assets for ${versionId} are not cached locally. Pass --accept-mojang-eula (acceptMojangEula: true) to download official client.jar, extract assets/minecraft/ only, and immediately delete the jar.`,
    );
  }

  fs.mkdirSync(cacheDir, { recursive: true });
  const order: Array<"mojang" | "bmclapi"> =
    mirror === "mojang" ? ["mojang"] : mirror === "bmclapi" ? ["bmclapi"] : ["mojang", "bmclapi"];

  let lastErr: unknown = null;
  for (const source of order) {
    const tmpJarPath = path.join(cacheDir, `.tmp_${versionId}_${process.pid}_${Date.now()}.jar`);
    try {
      const manifestUrl = source === "bmclapi" ? BMCLAPI_MANIFEST_URL : MOJANG_MANIFEST_URL;
      const sourceLabel = source === "bmclapi" ? "BMCLAPI 国内加速源" : "Mojang 官方源";
      onProgress?.({
        versionId,
        phase: "manifest",
        source,
        message: `正在连接 ${sourceLabel} 并获取 MC ${versionId} 版本清单…`,
      });
      if (source === "bmclapi") {
        log("Downloading via BMCLAPI mirror (https://bmclapidoc.bangbang93.com/, SHA-1 verified against manifest)...");
      } else {
        log(`Fetching Mojang official version manifest for ${versionId}...`);
      }

      const manifestRes = await fetchWithRedirects(manifestUrl, 25_000);
      const manifest = (await manifestRes.json()) as VersionManifest;
      const versionEntry = manifest.versions.find((v) => v.id === versionId);
      if (!versionEntry) throw new Error(`Version "${versionId}" not found in ${source} manifest`);

      const detailUrl = source === "bmclapi" ? rewriteToBmclapi(versionEntry.url) : versionEntry.url;
      const detailRes = await fetchWithRedirects(detailUrl, 25_000);
      const detail = (await detailRes.json()) as VersionDetail;
      const expectedSha1 = detail.downloads.client.sha1.toLowerCase();
      const jarUrl = source === "bmclapi" ? rewriteToBmclapi(detail.downloads.client.url) : detail.downloads.client.url;
      const declaredSize = detail.downloads.client.size || 0;

      log(`Downloading ${versionId} client.jar (${(declaredSize / (1024 * 1024)).toFixed(1)} MB) from ${source}...`);
      onProgress?.({
        versionId,
        phase: "downloading",
        source,
        percent: 0,
        loadedBytes: 0,
        ...(declaredSize > 0 ? { totalBytes: declaredSize } : {}),
        message:
          declaredSize > 0
            ? `正在下载原版客户端（0% · 0.0 / ${(declaredSize / (1024 * 1024)).toFixed(1)} MB）…`
            : "正在下载原版客户端…",
      });

      const jarRes = await fetchWithRedirects(jarUrl, 180_000);
      const headerLen = Number(jarRes.headers.get("content-length") ?? 0);
      const totalBytes = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : declaredSize;
      let jarBytes: Uint8Array;
      if (jarRes.body) {
        const reader = jarRes.body.getReader();
        const chunks: Uint8Array[] = [];
        let loadedBytes = 0;
        let lastEmitMs = Date.now();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            chunks.push(value);
            loadedBytes += value.byteLength;
            const now = Date.now();
            if (now - lastEmitMs >= 200) {
              lastEmitMs = now;
              const pct = totalBytes > 0 ? Math.min(100, Math.round((loadedBytes / totalBytes) * 100)) : undefined;
              const loadedMb = (loadedBytes / (1024 * 1024)).toFixed(1);
              const totalMb = totalBytes > 0 ? (totalBytes / (1024 * 1024)).toFixed(1) : null;
              onProgress?.({
                versionId,
                phase: "downloading",
                source,
                ...(pct !== undefined ? { percent: pct } : {}),
                loadedBytes,
                ...(totalBytes > 0 ? { totalBytes } : {}),
                message:
                  pct !== undefined && totalMb
                    ? `正在下载原版客户端（${pct}% · ${loadedMb} / ${totalMb} MB）…`
                    : `正在下载原版客户端（已下载 ${loadedMb} MB）…`,
              });
            }
          }
        }
        jarBytes = new Uint8Array(loadedBytes);
        let offset = 0;
        for (const c of chunks) {
          jarBytes.set(c, offset);
          offset += c.byteLength;
        }
      } else {
        jarBytes = new Uint8Array(await jarRes.arrayBuffer());
      }
      fs.writeFileSync(tmpJarPath, jarBytes);

      onProgress?.({
        versionId,
        phase: "verifying",
        source,
        percent: 100,
        loadedBytes: jarBytes.byteLength,
        totalBytes: totalBytes > 0 ? totalBytes : jarBytes.byteLength,
        message: "下载完成，正在校验文件完整性 (SHA-1)…",
      });
      const actualSha1 = crypto.createHash("sha1").update(jarBytes).digest("hex").toLowerCase();
      if (actualSha1 !== expectedSha1) {
        throw new Error(`SHA-1 mismatch for ${versionId} client.jar: expected ${expectedSha1}, got ${actualSha1}`);
      }

      onProgress?.({
        versionId,
        phase: "extracting",
        source,
        message: "正在提取方块贴图与模型缓存并清理临时文件…",
      });
      const { zipBytes, entryCount } = extractVanillaAssetsZipFromJar(jarBytes);
      const finalName = `${versionId}_${expectedSha1.slice(0, 8)}.zip`;
      const finalPath = path.join(cacheDir, finalName);
      const tmpZipPath = `${finalPath}.tmp_${process.pid}`;
      fs.writeFileSync(tmpZipPath, zipBytes);
      await renameFileWithRetry(tmpZipPath, finalPath);

      log(`Cached ${entryCount} vanilla assets (${(zipBytes.byteLength / (1024 * 1024)).toFixed(2)} MB) at ${finalPath} and deleted client.jar.`);
      onProgress?.({
        versionId,
        phase: "done",
        source,
        percent: 100,
        message: `原版贴图就绪（已提取 ${entryCount} 项纹理与模型）`,
      });
      return {
        versionId,
        cacheZipPath: finalPath,
        sha1: expectedSha1,
        fromCache: false,
        mirrorUsed: source,
        extractedEntries: entryCount,
        cacheSizeBytes: zipBytes.byteLength,
      };
    } catch (err) {
      lastErr = err;
      log(`Source ${source} failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      // Iron compliance rule: NEVER leave client.jar behind!
      fs.rmSync(tmpJarPath, { force: true });
    }
  }

  throw new Error(
    `Failed to obtain vanilla assets for ${versionId} from [${order.join(", ")}]: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
  );
}
