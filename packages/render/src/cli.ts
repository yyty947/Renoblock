#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { readLitematic } from "@renoblock/io";
import { renderDiagnosticBundle } from "./card-composer.js";
import { inspectPackBlocks } from "./pack-compare-sheet.js";
import { createResourceStack } from "./resource-pack.js";
import { ensureVanillaAssets, type AssetMirrorMode } from "./vanilla-assets.js";

function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string | boolean> } {
  const cmd = argv[0] ?? "";
  const flags: Record<string, string | boolean> = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) flags[key] = true;
      else { flags[key] = next; i++; }
    }
  }
  return { cmd, flags };
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  const versionId = String(flags.version ?? "1.21.11");
  const acceptMojangEula = Boolean(flags["accept-mojang-eula"]);
  const mirror = String(flags.mirror ?? "auto") as AssetMirrorMode;
  const packPaths = typeof flags.pack === "string" ? flags.pack.split(",").filter(Boolean) : [];

  const vanilla = await ensureVanillaAssets({
    versionId,
    acceptMojangEula,
    mirror,
    log: (m) => console.log(`[vanilla-assets] ${m}`),
  });
  const stack = createResourceStack(vanilla.cacheZipPath, packPaths);

  if (cmd === "render-card") {
    const input = String(flags.input ?? "");
    const outDir = String(flags.out ?? "");
    if (!input || !outDir) throw new Error("Usage: render-card --input <file.litematic> --out <dir> [--pack <path>] [--accept-mojang-eula]");
    fs.mkdirSync(outDir, { recursive: true });
    const ir = await readLitematic(new Uint8Array(fs.readFileSync(input)));
    const baseName = path.basename(input, ".litematic");
    const bundle = await renderDiagnosticBundle(ir, stack, {
      buildName: String(flags.name ?? baseName),
      ...(flags["cut-y"] !== undefined ? { cutY: Number(flags["cut-y"]) } : {}),
    });
    fs.writeFileSync(path.join(outDir, `${baseName}_card.png`), bundle.diagnosticCardPng);
    fs.writeFileSync(path.join(outDir, `${baseName}_cut3d.png`), bundle.cut3dPng);
    fs.writeFileSync(path.join(outDir, `${baseName}_slices.png`), bundle.cutSlicePng);
    fs.writeFileSync(path.join(outDir, `${baseName}_pack_compare.png`), bundle.packComparison.pngBytes);
    fs.writeFileSync(path.join(outDir, `${baseName}_pack_drift.json`), JSON.stringify(bundle.packComparison.blocks, null, 2));
    console.log(`Rendered diagnostic bundle for ${baseName} -> ${outDir} (HIGH drift blocks: ${bundle.packComparison.highDriftBlocks.length})`);
    return;
  }

  if (cmd === "inspect-pack-blocks") {
    const blocksArg = String(flags.blocks ?? "");
    const outFile = String(flags.out ?? "");
    if (!blocksArg || !outFile) throw new Error("Usage: inspect-pack-blocks --blocks id1,id2 --out <file.png> [--pack <path>] [--accept-mojang-eula]");
    const blockIds = blocksArg.split(",").map((s) => s.trim()).filter(Boolean);
    const res = inspectPackBlocks(stack, blockIds);
    fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
    fs.writeFileSync(outFile, res.pngBytes);
    console.log(JSON.stringify({ outFile, width: res.width, height: res.height, highDriftBlocks: res.highDriftBlocks, blocks: res.blocks }, null, 2));
    return;
  }

  throw new Error(`Unknown command "${cmd}". Supported: render-card, inspect-pack-blocks`);
}

main().catch((err) => { console.error(err); process.exit(1); });
