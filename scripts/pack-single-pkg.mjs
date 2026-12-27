#!/usr/bin/env node
/**
 * Builds and packs the single publishable ESM npm package `renoblock` (`dist-pkg/`)
 * strictly excluding `packages/runner`, `@earendil-works/pi-ai`, test artifacts, and dev scratch files.
 * Rewrites internal `@renoblock/*` workspace specifiers to exact relative ESM paths so the tarball
 * installs and runs cleanly in any out-of-tree directory (`npm pack` -> `npm install <tgz>`).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const STAGE_DIR = path.join(ROOT, "dist-pkg");
const INTERNAL_PKGS = ["contracts", "io", "core", "render", "daemon"];
const PKG_VERSION = "0.1.0-alpha.1";

function copyDirFiltered(srcDir, dstDir, skipDirNames) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (skipDirNames.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirFiltered(srcPath, dstPath, skipDirNames);
    } else if (entry.isFile()) {
      if (entry.name.endsWith(".d.ts") || entry.name.endsWith(".d.ts.map") || entry.name.endsWith(".js.map")) continue;
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function rewriteInternalImportsInFile(filePath, stagePackagesDir) {
  const raw = fs.readFileSync(filePath, "utf8");
  let rewrites = 0;
  const fromDir = path.dirname(filePath);
  const replaced = raw.replace(
    /((?:from\s+|import\s*\(\s*))(["'])@renoblock\/(contracts|io|core|render|daemon)(?:\/([a-zA-Z0-9_/-]+))?\2/g,
    (_m, prefix, quote, pkgName, subpath) => {
      const targetRel = subpath ? `${subpath}.js` : "index.js";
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
      if (dep.includes("pi-ai") || dep.includes("pi-agent")) {
        throw new Error(`Forbidden dev/harness dependency "${dep}" found in packages/${pkg}/package.json`);
      }
      merged[dep] = ver;
    }
  }
  return Object.fromEntries(Object.entries(merged).sort(([a], [b]) => a.localeCompare(b)));
}

function main() {
  for (const pkg of INTERNAL_PKGS) {
    const idx = path.join(ROOT, "packages", pkg, "dist", "index.js");
    if (!fs.existsSync(idx)) {
      throw new Error(`Missing build output ${idx}. Run \`npm run build:web\` first.`);
    }
  }
  const webDistSrc = path.join(ROOT, "packages", "web", "dist");
  if (!fs.existsSync(path.join(webDistSrc, "index.html"))) {
    throw new Error(`Missing web build output ${webDistSrc}/index.html. Run \`npm run build:web\` first.`);
  }

  fs.rmSync(STAGE_DIR, { recursive: true, force: true });
  fs.mkdirSync(STAGE_DIR, { recursive: true });

  const stagePackagesDir = path.join(STAGE_DIR, "packages");
  const skipTestDirs = new Set(["tests"]);
  for (const pkg of INTERNAL_PKGS) {
    copyDirFiltered(
      path.join(ROOT, "packages", pkg, "dist"),
      path.join(stagePackagesDir, pkg, "dist"),
      skipTestDirs,
    );
  }
  copyDirFiltered(webDistSrc, path.join(stagePackagesDir, "web", "dist"), new Set());
  copyDirFiltered(path.join(ROOT, "data", "mc-1.21.11"), path.join(STAGE_DIR, "data", "mc-1.21.11"), new Set());
  copyDirFiltered(path.join(ROOT, "skills", "renoblock"), path.join(STAGE_DIR, "skills", "renoblock"), new Set());

  for (const docFile of ["LICENSE", "README.md", "THIRD_PARTY_NOTICES.md"]) {
    fs.copyFileSync(path.join(ROOT, docFile), path.join(STAGE_DIR, docFile));
  }

  let totalRewrites = 0;
  for (const jsFile of walkJsFiles(stagePackagesDir)) {
    if (jsFile.includes(`${path.sep}web${path.sep}dist${path.sep}`)) continue;
    totalRewrites += rewriteInternalImportsInFile(jsFile, stagePackagesDir);
    const content = fs.readFileSync(jsFile, "utf8");
    if (/(?:from\s+|import\s*\(\s*)["']@renoblock\//.test(content)) {
      throw new Error(`Unresolved @renoblock/ specifier remains in staged file: ${jsFile}`);
    }
    // Verify EVERY relative import/export in staged JS resolves to an actual file on disk
    const fromDir = path.dirname(jsFile);
    for (const m of content.matchAll(/(?:from\s+|import\s*\(\s*)(["'])(\.\.?\/[^"']+)\1/g)) {
      const target = path.resolve(fromDir, m[2]);
      if (!fs.existsSync(target)) {
        throw new Error(`Broken relative import "${m[2]}" in staged file ${jsFile} -> ${target}`);
      }
    }
  }

  const runtimeDeps = collectRuntimeDeps();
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
  fs.writeFileSync(path.join(STAGE_DIR, "package.json"), JSON.stringify(stagedPkgJson, null, 2) + "\n", "utf8");

  const tgzName = (
    process.platform === "win32"
      ? execFileSync("cmd.exe", ["/c", "npm", "pack", "--silent"], { cwd: STAGE_DIR, encoding: "utf8" })
      : execFileSync("npm", ["pack", "--silent"], { cwd: STAGE_DIR, encoding: "utf8" })
  )
    .trim()
    .split(/\r?\n/)
    .pop();

  if (!tgzName) throw new Error("npm pack did not output tarball filename");
  const tgzPath = path.join(STAGE_DIR, tgzName);
  const sizeKb = (fs.statSync(tgzPath).size / 1024).toFixed(1);
  console.log(`Packed single package: ${tgzPath} (${sizeKb} KB, ${totalRewrites} internal ESM rewrites, ${Object.keys(runtimeDeps).length} runtime deps)`);
}

main();
