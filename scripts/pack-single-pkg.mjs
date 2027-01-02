#!/usr/bin/env node
/**
 * Builds and packs the single publishable ESM npm package `renoblock` into a parent output
 * directory (default `dist-pkg/`, overridable via `--stage-dir <dir>` or
 * `RENOBLOCK_PACK_STAGE_DIR`). All temporary staging occurs strictly inside an owned unique
 * `rb_pack_stage_*` subdirectory stamped with a `.renoblock_pack_stage` ownership marker so
 * caller directories and sibling files are NEVER wiped.
 *
 * Strictly excludes `packages/runner`, `@earendil-works/pi-ai`, test artifacts, vanilla `.png`
 * textures, API keys, and dev scratch files. Rewrites internal `@renoblock/*` workspace
 * specifiers to exact relative ESM paths and self-verifies the generated `.tgz` contents so
 * the tarball installs and runs cleanly in any out-of-tree directory (`npm pack` -> `npm install <tgz>`).
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const ROOT = path.resolve(import.meta.dirname, "..");
const INTERNAL_PKGS = ["contracts", "io", "core", "render", "daemon"];
const PKG_VERSION = "0.1.0-alpha.1";
const STAGE_SUBDIR_PREFIX = "rb_pack_stage_";
const STAGE_MARKER_FILE = ".renoblock_pack_stage";
const STAGE_OWNER_ID = "renoblock-pack-single-pkg";
const PROTECTED_REPO_SUBDIRS = [".git", "packages", "scripts", "docs", "data", "skills", "node_modules"];

const REQUIRED_DATA_FILES = [
  "data/mc-1.21.11/blocks-physics.json",
  "data/mc-1.21.11/blocks-whitelist.json",
  "data/mc-1.21.11/item-categories.json",
  "data/mc-26.2/blocks-physics.json",
  "data/mc-26.2/blocks-whitelist.json",
  "data/mc-26.2/item-categories.json",
];

const REQUIRED_SKILL_FILES = [
  "skills/renoblock/SKILL.md",
  "skills/renoblock/references/aesthetics.md",
  "skills/renoblock/references/anti_ai_slop.md",
  "skills/renoblock/references/palette_and_light.md",
  "skills/renoblock/references/roof_and_openings.md",
  "skills/renoblock/references/survival_rules.md",
];

const REQUIRED_DAEMON_FILES = [
  "packages/daemon/dist/index.js",
  "packages/daemon/dist/cli.js",
  "packages/daemon/dist/gametest.js",
  "packages/daemon/dist/script-worker.js",
  "packages/daemon/dist/world-tile-worker.js",
];

const REQUIRED_DOC_FILES = ["LICENSE", "README.md", "THIRD_PARTY_NOTICES.md"];

const FORBIDDEN_TAR_PATTERNS = [
  { label: "packages/runner", re: /^packages\/runner(\/|$)/i },
  { label: "pi-ai / pi-agent", re: /pi-ai|pi-agent/i },
  { label: "tests directory or *.test.js", re: /(^|\/)tests(\/|$)|\.test\.js$/i },
  { label: "temp directory", re: /(^|\/)temp(\/|$)/i },
  { label: "vanilla or stray .png texture", re: /\.png$/i },
  { label: "api-key file", re: /api[-_]?key/i },
  { label: "schematic / world / jar binary", re: /\.(litematic|schem|mca|jar)$/i },
  { label: "pack stage ownership marker", re: /(^|\/)\.renoblock_pack_stage$/i },
];

function normalizePathForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isSamePath(a, b) {
  return normalizePathForCompare(a) === normalizePathForCompare(b);
}

function isInsidePath(child, parent) {
  const c = normalizePathForCompare(child);
  const p = normalizePathForCompare(parent);
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

function tryLstat(p) {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return null;
    throw err;
  }
}

function assertNotSymlinkOrInvalidTarget(targetPath, sourceLabel) {
  const existingStat = tryLstat(targetPath);
  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      throw new Error(
        `INVALID_STAGE_DIR_ARG: ${sourceLabel} must not be a symlink or junction: ${targetPath}`,
      );
    }
    if (!existingStat.isDirectory()) {
      throw new Error(
        `INVALID_STAGE_DIR_ARG: ${sourceLabel} exists and is not a directory: ${targetPath}`,
      );
    }
    if (tryLstat(path.join(targetPath, STAGE_MARKER_FILE))) {
      throw new Error(
        `INVALID_STAGE_DIR_ARG: ${sourceLabel} already contains ${STAGE_MARKER_FILE}; pass a parent directory instead: ${targetPath}`,
      );
    }
  }

  // Verify every existing ancestor component is a real directory (not a symlink/junction),
  // catching both `<junction>/nonexistent` and `<junction>/existing_child` while allowing
  // macOS's standard top-level `/var` and `/tmp` OS symlinks.
  let cur = path.dirname(targetPath);
  while (true) {
    const parent = path.dirname(cur);
    if (parent === cur) break; // stop at filesystem root
    const isDarwinOsLink = process.platform === "darwin" && (cur === "/var" || cur === "/tmp");
    if (!isDarwinOsLink) {
      const st = tryLstat(cur);
      if (st) {
        if (st.isSymbolicLink()) {
          throw new Error(
            `INVALID_STAGE_DIR_ARG: ${sourceLabel} traverses a symlink or junction ancestor: ${cur}`,
          );
        }
        if (!st.isDirectory()) {
          throw new Error(
            `INVALID_STAGE_DIR_ARG: ${sourceLabel} ancestor is not a directory: ${cur}`,
          );
        }
      }
    }
    cur = parent;
  }
}

function validateStageParentDir(rawValue, sourceLabel) {
  if (typeof rawValue !== "string" || rawValue.includes("\0") || rawValue.trim().length === 0) {
    throw new Error(
      `INVALID_STAGE_DIR_ARG: ${sourceLabel} must be a non-empty directory path`,
    );
  }
  const trimmed = rawValue.trim();
  const resolved = path.resolve(trimmed);

  if (path.parse(resolved).root === resolved) {
    throw new Error(
      `INVALID_STAGE_DIR_ARG: ${sourceLabel} must not be a filesystem root: ${resolved}`,
    );
  }
  if (isSamePath(resolved, ROOT) || isInsidePath(ROOT, resolved)) {
    throw new Error(
      `INVALID_STAGE_DIR_ARG: ${sourceLabel} must not point to the repository root or its ancestor: ${resolved}`,
    );
  }
  if (isSamePath(resolved, os.homedir())) {
    throw new Error(
      `INVALID_STAGE_DIR_ARG: ${sourceLabel} must not point directly to the user home directory: ${resolved}`,
    );
  }
  for (const sub of PROTECTED_REPO_SUBDIRS) {
    if (isInsidePath(resolved, path.join(ROOT, sub))) {
      throw new Error(
        `INVALID_STAGE_DIR_ARG: ${sourceLabel} must not point inside protected repository path "${sub}": ${resolved}`,
      );
    }
  }

  assertNotSymlinkOrInvalidTarget(resolved, sourceLabel);
  return resolved;
}

function parseCliOptions(argv) {
  let cliStageDirRaw;
  let jsonOutput = false;
  let keepStage = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      jsonOutput = true;
    } else if (arg === "--keep-stage") {
      keepStage = true;
    } else if (arg === "--stage-dir") {
      if (i + 1 >= argv.length) {
        throw new Error("INVALID_STAGE_DIR_ARG: --stage-dir requires a non-empty directory path");
      }
      const nextVal = argv[++i];
      if (
        typeof nextVal !== "string" ||
        nextVal.trim().length === 0 ||
        nextVal === "--json" ||
        nextVal === "--keep-stage" ||
        nextVal === "--stage-dir"
      ) {
        throw new Error("INVALID_STAGE_DIR_ARG: --stage-dir requires a non-empty directory path");
      }
      cliStageDirRaw = nextVal;
    } else if (arg.startsWith("--stage-dir=")) {
      const val = arg.slice("--stage-dir=".length);
      if (val.trim().length === 0) {
        throw new Error("INVALID_STAGE_DIR_ARG: --stage-dir= requires a non-empty directory path");
      }
      cliStageDirRaw = val;
    }
  }

  let stageParentDir;
  if (cliStageDirRaw !== undefined) {
    stageParentDir = validateStageParentDir(cliStageDirRaw, "--stage-dir");
  } else if (process.env.RENOBLOCK_PACK_STAGE_DIR !== undefined) {
    stageParentDir = validateStageParentDir(process.env.RENOBLOCK_PACK_STAGE_DIR, "RENOBLOCK_PACK_STAGE_DIR");
  } else {
    stageParentDir = validateStageParentDir(path.join(ROOT, "dist-pkg"), "default dist-pkg");
  }

  return { stageParentDir, jsonOutput, keepStage };
}

function createOwnedBatchStageDir(stageParentDir) {
  fs.mkdirSync(stageParentDir, { recursive: true });
  const parentStat = fs.lstatSync(stageParentDir);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error(
      `INVALID_STAGE_DIR_ARG: Stage parent directory is not a real directory: ${stageParentDir}`,
    );
  }

  const batchStageDir = fs.mkdtempSync(path.join(stageParentDir, STAGE_SUBDIR_PREFIX));
  const batchId = crypto.randomBytes(6).toString("hex");
  const markerPath = path.join(batchStageDir, STAGE_MARKER_FILE);
  const markerPayload = {
    owner: STAGE_OWNER_ID,
    pid: process.pid,
    batchId,
    createdAtIso: new Date().toISOString(),
  };
  fs.writeFileSync(markerPath, JSON.stringify(markerPayload, null, 2) + "\n", {
    encoding: "utf8",
    flag: "wx",
  });
  return { batchStageDir, markerPath, batchId };
}

function safeCleanupOwnedStageDir(batchStageDir, expectedParentDir, expectedBatchId) {
  if (!batchStageDir) return false;
  const dirStat = tryLstat(batchStageDir);
  if (!dirStat) return false;

  if (!isSamePath(path.dirname(batchStageDir), expectedParentDir)) {
    throw new Error(
      `UNOWNED_STAGE_DIR_CLEANUP_REFUSED: Target ${batchStageDir} is not a direct child of ${expectedParentDir}`,
    );
  }
  const baseName = path.basename(batchStageDir);
  if (!baseName.startsWith(STAGE_SUBDIR_PREFIX)) {
    throw new Error(
      `UNOWNED_STAGE_DIR_CLEANUP_REFUSED: Target "${baseName}" lacks required prefix "${STAGE_SUBDIR_PREFIX}"`,
    );
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(
      `UNOWNED_STAGE_DIR_CLEANUP_REFUSED: Target ${batchStageDir} is a symlink or non-directory`,
    );
  }

  const markerPath = path.join(batchStageDir, STAGE_MARKER_FILE);
  const markerStat = tryLstat(markerPath);
  if (!markerStat) {
    throw new Error(
      `UNOWNED_STAGE_DIR_CLEANUP_REFUSED: Missing ownership marker ${markerPath}`,
    );
  }
  if (markerStat.isSymbolicLink() || !markerStat.isFile()) {
    throw new Error(
      `UNOWNED_STAGE_DIR_CLEANUP_REFUSED: Ownership marker ${markerPath} is invalid`,
    );
  }

  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  } catch (err) {
    throw new Error(
      `UNOWNED_STAGE_DIR_CLEANUP_REFUSED: Corrupt ownership marker ${markerPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (
    !marker ||
    marker.owner !== STAGE_OWNER_ID ||
    marker.pid !== process.pid ||
    marker.batchId !== expectedBatchId ||
    typeof marker.createdAtIso !== "string" ||
    marker.createdAtIso.length === 0
  ) {
    throw new Error(
      `UNOWNED_STAGE_DIR_CLEANUP_REFUSED: Ownership marker mismatch in ${markerPath}`,
    );
  }

  fs.rmSync(batchStageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  return true;
}

function publishVerifiedTarball(stagedTgzPath, stageParentDir, tgzName, batchId) {
  const finalTgzPath = path.join(stageParentDir, tgzName);
  const existingStat = tryLstat(finalTgzPath);
  if (existingStat) {
    if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
      throw new Error(
        `INVALID_STAGE_DIR_ARG: Refusing to overwrite symlink or non-file tarball destination: ${finalTgzPath}`,
      );
    }
  }
  const tempFinalPath = path.join(stageParentDir, `.${tgzName}.tmp_${batchId}`);
  try {
    fs.copyFileSync(stagedTgzPath, tempFinalPath);
    fs.renameSync(tempFinalPath, finalTgzPath);
  } catch (err) {
    try {
      if (fs.existsSync(tempFinalPath)) fs.rmSync(tempFinalPath, { force: true });
    } catch {
      // best-effort temp cleanup
    }
    throw err;
  }
  return finalTgzPath;
}

function copyDirFiltered(srcDir, dstDir, skipDirNames) {
  fs.mkdirSync(dstDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (skipDirNames.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirFiltered(srcPath, dstPath, skipDirNames);
    } else if (entry.isFile()) {
      if (
        entry.name.endsWith(".d.ts") ||
        entry.name.endsWith(".d.ts.map") ||
        entry.name.endsWith(".js.map") ||
        entry.name.endsWith(".test.js")
      ) {
        continue;
      }
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function rewriteInternalImportsInFile(filePath, stagePackagesDir) {
  const raw = fs.readFileSync(filePath, "utf8");
  let rewrites = 0;
  const fromDir = path.dirname(filePath);
  const replaced = raw.replace(
    /((?:from\s+|import\s+|import\s*\(\s*))(["'])@renoblock\/(contracts|io|core|render|daemon)(?:\/([a-zA-Z0-9_./-]+))?\2/g,
    (_m, prefix, quote, pkgName, subpath) => {
      const targetRel = subpath ? (subpath.endsWith(".js") ? subpath : `${subpath}.js`) : "index.js";
      const targetAbs = path.join(stagePackagesDir, pkgName, "dist", targetRel);
      if (!fs.existsSync(targetAbs)) {
        throw new Error(`Broken internal rewrite target: ${targetAbs} (referenced from ${filePath})`);
      }
      let rel = path.relative(fromDir, targetAbs).replace(/\\/g, "/");
      if (!rel.startsWith(".")) rel = `./${rel}`;
      rewrites++;
      return `${prefix}${quote}${rel}${quote}`;
    },
  );
  if (rewrites > 0) {
    fs.writeFileSync(filePath, replaced, "utf8");
  }
  return rewrites;
}

function walkJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith(".js")) out.push(full);
  }
  return out;
}

function collectRuntimeDeps() {
  const merged = {};
  for (const pkg of INTERNAL_PKGS) {
    const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT, "packages", pkg, "package.json"), "utf8"));
    for (const [dep, ver] of Object.entries(pkgJson.dependencies ?? {})) {
      if (dep.startsWith("@renoblock/")) continue;
      if (/pi-ai|pi-agent/i.test(dep)) {
        throw new Error(`Forbidden dev/harness dependency "${dep}" found in packages/${pkg}/package.json`);
      }
      merged[dep] = ver;
    }
  }
  return Object.fromEntries(Object.entries(merged).sort(([a], [b]) => a.localeCompare(b)));
}

function readCString(buf, start, end) {
  let stop = start;
  while (stop < end && buf[stop] !== 0) stop++;
  return buf.subarray(start, stop).toString("utf8");
}

function parsePaxPath(paxPayload) {
  const text = paxPayload.toString("utf8");
  let idx = 0;
  while (idx < text.length) {
    const sp = text.indexOf(" ", idx);
    if (sp < 0) break;
    const len = Number(text.slice(idx, sp));
    if (!Number.isInteger(len) || len <= 0) break;
    const record = text.slice(sp + 1, idx + len);
    if (record.startsWith("path=")) {
      return record.slice("path=".length).replace(/\n$/, "");
    }
    idx += len;
  }
  return null;
}

/**
 * Pure-Node POSIX/USTAR/PAX `.tgz` reader (no external `tar` binary dependency).
 * Returns a Map of normalized paths (without leading `package/`) -> Buffer content.
 */
function readTarballEntries(tgzPath) {
  const tarBuf = zlib.gunzipSync(fs.readFileSync(tgzPath));
  const files = new Map();
  let offset = 0;
  let nextPaxPath = null;
  let nextGnuLongName = null;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = readCString(header, 0, 100);
    const rawPrefix = readCString(header, 345, 500);
    const rawSize = readCString(header, 124, 136).trim();
    const size = rawSize ? parseInt(rawSize, 8) : 0;
    const typeflag = String.fromCharCode(header[156] || 0);
    offset += 512;

    const data = tarBuf.subarray(offset, offset + size);
    const padded = Math.ceil(size / 512) * 512;
    offset += padded;

    if (typeflag === "x") {
      nextPaxPath = parsePaxPath(data);
      continue;
    }
    if (typeflag === "L") {
      nextGnuLongName = data.toString("utf8").replace(/\0+$/, "");
      continue;
    }

    let fullName = nextPaxPath ?? nextGnuLongName ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    nextPaxPath = null;
    nextGnuLongName = null;

    if (typeflag === "5" || fullName.endsWith("/")) continue;
    fullName = fullName.replace(/^\.\//, "").replace(/^package\//, "");
    files.set(fullName, Buffer.from(data));
  }
  return files;
}

function verifyTarballHygiene(tgzPath) {
  const entries = readTarballEntries(tgzPath);
  const paths = [...entries.keys()].sort();

  const missingRequired = [];
  for (const rel of [
    "package.json",
    "packages/web/dist/index.html",
    ...REQUIRED_DAEMON_FILES,
    ...REQUIRED_DATA_FILES,
    ...REQUIRED_SKILL_FILES,
    ...REQUIRED_DOC_FILES,
  ]) {
    if (!entries.has(rel)) missingRequired.push(rel);
  }
  if (missingRequired.length > 0) {
    throw new Error(`Tarball missing required files:\n  - ${missingRequired.join("\n  - ")}`);
  }

  const webAssets = paths.filter((p) => p.startsWith("packages/web/dist/assets/"));
  const webJsAssets = webAssets.filter((p) => p.endsWith(".js"));
  if (webJsAssets.length === 0) {
    throw new Error("Tarball missing bundled WebUI JS assets under packages/web/dist/assets/*.js");
  }

  const indexHtml = entries.get("packages/web/dist/index.html").toString("utf8");
  if (!indexHtml.includes("/assets/") || indexHtml.includes("in Slice 3")) {
    throw new Error("Tarball packages/web/dist/index.html does not look like a valid Vite WebUI build");
  }

  const packedPkg = JSON.parse(entries.get("package.json").toString("utf8"));
  if (packedPkg.exports?.["."] !== "./packages/daemon/dist/index.js") {
    throw new Error(`Invalid package.json exports["."]: ${JSON.stringify(packedPkg.exports)}`);
  }
  if (packedPkg.exports?.["./gametest"] !== "./packages/daemon/dist/gametest.js") {
    throw new Error(`Invalid package.json exports["./gametest"]: ${JSON.stringify(packedPkg.exports)}`);
  }
  if (packedPkg.bin?.renoblock !== "./packages/daemon/dist/cli.js") {
    throw new Error(`Invalid package.json bin.renoblock: ${JSON.stringify(packedPkg.bin)}`);
  }
  for (const dep of Object.keys(packedPkg.dependencies ?? {})) {
    if (dep.startsWith("@renoblock/") || /pi-ai|pi-agent/i.test(dep)) {
      throw new Error(`Forbidden dependency "${dep}" present in packed package.json`);
    }
  }

  const forbiddenHits = [];
  for (const rel of paths) {
    for (const rule of FORBIDDEN_TAR_PATTERNS) {
      if (rule.re.test(rel)) {
        forbiddenHits.push(`${rel} (matched forbidden rule: ${rule.label})`);
      }
    }
  }
  if (forbiddenHits.length > 0) {
    throw new Error(`Tarball contains forbidden files:\n  - ${forbiddenHits.join("\n  - ")}`);
  }

  const unresolvedImports = [];
  for (const rel of paths) {
    if (!rel.endsWith(".js") || rel.startsWith("packages/web/dist/")) continue;
    const jsText = entries.get(rel).toString("utf8");
    if (/(?:from\s+|import\s+|import\s*\(\s*|require\s*\(\s*)["']@renoblock\//.test(jsText)) {
      unresolvedImports.push(`${rel} (unresolved @renoblock/* specifier)`);
    }
    if (/(?:from\s+|import\s+|import\s*\(\s*|require\s*\(\s*)["'][^"']*(?:pi-ai|pi-agent)/.test(jsText)) {
      unresolvedImports.push(`${rel} (forbidden pi-ai/pi-agent import)`);
    }
  }
  if (unresolvedImports.length > 0) {
    throw new Error(`Packed JS import hygiene check failed:\n  - ${unresolvedImports.join("\n  - ")}`);
  }

  return {
    fileCount: paths.length,
    webAssetCount: webAssets.length,
    webJsAssetCount: webJsAssets.length,
  };
}

function assertSourceArtifactsReady() {
  for (const pkg of INTERNAL_PKGS) {
    const idx = path.join(ROOT, "packages", pkg, "dist", "index.js");
    if (!fs.existsSync(idx)) {
      throw new Error(`Missing build output ${idx}. Run \`npm run build:web\` first.`);
    }
  }
  for (const rel of REQUIRED_DAEMON_FILES) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing daemon build artifact ${abs}. Run \`npm run build\` first.`);
    }
  }

  const webDistSrc = path.join(ROOT, "packages", "web", "dist");
  const webIndexHtml = path.join(webDistSrc, "index.html");
  if (!fs.existsSync(webIndexHtml)) {
    throw new Error(`Missing web build output ${webIndexHtml}. Run \`npm --workspace @renoblock/web run build\` first.`);
  }
  const indexText = fs.readFileSync(webIndexHtml, "utf8");
  if (!indexText.includes("/assets/")) {
    throw new Error(`Invalid web build output ${webIndexHtml} (missing /assets/ bundle references). Rebuild @renoblock/web.`);
  }
  const webAssetsDir = path.join(webDistSrc, "assets");
  if (!fs.existsSync(webAssetsDir)) {
    throw new Error(`Missing web assets directory ${webAssetsDir}. Run \`npm --workspace @renoblock/web run build\` first.`);
  }
  const assetJsFiles = fs.readdirSync(webAssetsDir).filter((f) => f.endsWith(".js"));
  if (assetJsFiles.length === 0) {
    throw new Error(`No JS bundles found in ${webAssetsDir}. Run \`npm --workspace @renoblock/web run build\` first.`);
  }

  for (const rel of [...REQUIRED_DATA_FILES, ...REQUIRED_SKILL_FILES, ...REQUIRED_DOC_FILES]) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing required package asset ${abs}`);
    }
  }
}

function main() {
  const { stageParentDir, jsonOutput, keepStage } = parseCliOptions(process.argv.slice(2));
  assertSourceArtifactsReady();

  const { batchStageDir, markerPath, batchId } = createOwnedBatchStageDir(stageParentDir);

  let finalTgzPath = "";
  let tgzName = "";
  let sizeBytes = 0;
  let totalRewrites = 0;
  let runtimeDepCount = 0;
  let audit;
  let stageCleaned = false;

  try {
    const stagePackagesDir = path.join(batchStageDir, "packages");
    const skipTestDirs = new Set(["tests"]);
    for (const pkg of INTERNAL_PKGS) {
      copyDirFiltered(
        path.join(ROOT, "packages", pkg, "dist"),
        path.join(stagePackagesDir, pkg, "dist"),
        skipTestDirs,
      );
    }
    copyDirFiltered(path.join(ROOT, "packages", "web", "dist"), path.join(stagePackagesDir, "web", "dist"), new Set());
    copyDirFiltered(path.join(ROOT, "data", "mc-1.21.11"), path.join(batchStageDir, "data", "mc-1.21.11"), new Set());
    copyDirFiltered(path.join(ROOT, "data", "mc-26.2"), path.join(batchStageDir, "data", "mc-26.2"), new Set());
    copyDirFiltered(path.join(ROOT, "skills", "renoblock"), path.join(batchStageDir, "skills", "renoblock"), new Set());

    for (const docFile of REQUIRED_DOC_FILES) {
      fs.copyFileSync(path.join(ROOT, docFile), path.join(batchStageDir, docFile));
    }

    for (const jsFile of walkJsFiles(stagePackagesDir)) {
      if (jsFile.includes(`${path.sep}web${path.sep}dist${path.sep}`)) continue;
      totalRewrites += rewriteInternalImportsInFile(jsFile, stagePackagesDir);
      const content = fs.readFileSync(jsFile, "utf8");
      if (/(?:from\s+|import\s+|import\s*\(\s*)["']@renoblock\//.test(content)) {
        throw new Error(`Unresolved @renoblock/ specifier remains in staged file: ${jsFile}`);
      }
      if (/(?:from\s+|import\s+|import\s*\(\s*)["'][^"']*(?:pi-ai|pi-agent)/.test(content)) {
        throw new Error(`Forbidden pi-ai/pi-agent import remains in staged file: ${jsFile}`);
      }
      // Verify EVERY relative import/export in staged JS resolves to an actual file on disk
      const fromDir = path.dirname(jsFile);
      for (const m of content.matchAll(/(?:from\s+|import\s+|import\s*\(\s*)(["'])(\.\.?\/[^"']+)\1/g)) {
        const target = path.resolve(fromDir, m[2]);
        if (!fs.existsSync(target)) {
          throw new Error(`Broken relative import "${m[2]}" in staged file ${jsFile} -> ${target}`);
        }
      }
    }

    const runtimeDeps = collectRuntimeDeps();
    runtimeDepCount = Object.keys(runtimeDeps).length;
    const stagedPkgJson = {
      name: "renoblock",
      version: PKG_VERSION,
      description: "Renoblock (GPL-3.0-only) — Lossless Minecraft Java build renovation workbench, local MCP daemon & 3D studio",
      license: "GPL-3.0-only",
      type: "module",
      engines: { node: ">=22.18.0" },
      bin: {
        renoblock: "./packages/daemon/dist/cli.js",
      },
      main: "./packages/daemon/dist/index.js",
      exports: {
        ".": "./packages/daemon/dist/index.js",
        "./gametest": "./packages/daemon/dist/gametest.js",
      },
      files: [
        "packages/",
        "data/",
        "skills/",
        "LICENSE",
        "README.md",
        "THIRD_PARTY_NOTICES.md",
      ],
      dependencies: runtimeDeps,
    };
    fs.writeFileSync(path.join(batchStageDir, "package.json"), JSON.stringify(stagedPkgJson, null, 2) + "\n", "utf8");

    tgzName = (
      process.platform === "win32"
        ? execFileSync("cmd.exe", ["/c", "npm", "pack", "--silent"], { cwd: batchStageDir, encoding: "utf8" })
        : execFileSync("npm", ["pack", "--silent"], { cwd: batchStageDir, encoding: "utf8" })
    )
      .trim()
      .split(/\r?\n/)
      .pop();

    if (!tgzName) throw new Error("npm pack did not output tarball filename");
    const stagedTgzPath = path.join(batchStageDir, tgzName);

    try {
      audit = verifyTarballHygiene(stagedTgzPath);
    } catch (err) {
      fs.rmSync(stagedTgzPath, { force: true });
      throw err;
    }

    finalTgzPath = publishVerifiedTarball(stagedTgzPath, stageParentDir, tgzName, batchId);
    sizeBytes = fs.statSync(finalTgzPath).size;
  } finally {
    if (!keepStage) {
      stageCleaned = safeCleanupOwnedStageDir(batchStageDir, stageParentDir, batchId);
    }
  }

  const sizeKb = (sizeBytes / 1024).toFixed(1);
  if (jsonOutput) {
    console.log(
      JSON.stringify({
        tgzPath: finalTgzPath,
        tgzName,
        stageDir: batchStageDir,
        stageParentDir,
        stageMarkerPath: markerPath,
        stageCleaned,
        sizeBytes,
        totalRewrites,
        runtimeDepCount,
        ...audit,
      }),
    );
  } else {
    console.log(
      `Packed single package: ${finalTgzPath} (${sizeKb} KB, ${audit.fileCount} files, ${audit.webJsAssetCount} web JS bundles, ${totalRewrites} internal ESM rewrites, ${runtimeDepCount} runtime deps, stageCleaned=${stageCleaned})`,
    );
  }
}

main();
