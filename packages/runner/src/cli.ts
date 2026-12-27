#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { readLitematic } from "@renoblock/io";
import { resolveModelProfile } from "./profiles.js";
import { runVisualPreflight } from "./pi-client.js";
import { replayRun, runRenovationPipeline } from "./pipeline.js";
import { runHeadlessGameTests } from "./gametest.js";

function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string | boolean> } {
  const cmd = argv[0] ?? "";
  const flags: Record<string, string | boolean> = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        flags[k] = true;
      } else {
        flags[k] = next;
        i++;
      }
    }
  }
  return { cmd, flags };
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  if (cmd === "preflight") {
    const profile = resolveModelProfile(String(flags.profile ?? "deepseek-flash"));
    const res = await runVisualPreflight(profile);
    console.log(JSON.stringify(res, null, 2));
    if (!res.passed) process.exit(1);
    return;
  }
  if (cmd === "run") {
    const profile = resolveModelProfile(String(flags.profile ?? "deepseek-flash"));
    const buildPath = path.resolve(String(flags.build ?? ""));
    const buildName = String(flags.name ?? path.basename(buildPath, ".litematic"));
    const runDir = path.resolve(
      String(flags.outdir ?? path.join("runs", `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}_${buildName.replace(/[^a-zA-Z0-9_-]/g, "_")}`)),
    );
    const res = await runRenovationPipeline({
      buildPath,
      buildName,
      runDir,
      profile,
      userRequest: String(flags.request ?? "Polish and renovate this survival build so it looks architecturally cohesive and finished while keeping its soul and working mechanisms intact."),
      buildProfile: flags["build-profile"] === "creative_landmark" ? "creative_landmark" : "survival_base",
      renovationMode: flags.mode === "retheme" ? "retheme" : "preserve_lineage",
      ...(flags["ground-y"] !== undefined ? { groundY: Number(flags["ground-y"]) } : {}),
      ...(typeof flags.pack === "string" && flags.pack ? { packPaths: flags.pack.split(",").filter(Boolean).map((p) => path.resolve(p)) } : {}),
      includeStyleDna: flags["no-style-dna"] ? false : true,
      includeDesignBrief: flags["no-design-brief"] ? false : true,
      skipVisualPreflight: Boolean(flags["skip-preflight"]),
      debrief: Boolean(flags.debrief),
      ...(flags["max-iters"] ? { maxScriptIterations: Number(flags["max-iters"]) } : {}),
      ...(flags["max-turns"] ? { maxTurns: Number(flags["max-turns"]) } : {}),
      ...(typeof flags["cache-dir"] === "string" ? { cacheDir: path.resolve(flags["cache-dir"]) } : {}),
      log: (m) => console.error(m),
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exit(1);
    return;
  }
  if (cmd === "replay") {
    const runDir = path.resolve(String(flags["run-dir"] ?? ""));
    const from = String(flags.from ?? "05") as "03" | "04" | "05";
    const profile = flags.profile ? resolveModelProfile(String(flags.profile)) : undefined;
    const res = await replayRun({ runDir, from, ...(profile ? { profile } : {}), log: (m) => console.error(m) });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (cmd === "gametest") {
    const litPath = path.resolve(String(flags.build ?? ""));
    const ir = await readLitematic(new Uint8Array(fs.readFileSync(litPath)), { requireSupportedDataVersion: true });
    const workDir = path.resolve(String(flags.workdir ?? path.join("temp", "gametest_work")));
    const res = await runHeadlessGameTests({
      builds: [{ testId: String(flags.id ?? path.basename(litPath, ".litematic")), ir, expectPass: !flags["expect-fail"] }],
      workDir,
      setupTicks: flags.ticks ? Number(flags.ticks) : 200,
      acceptMojangEula: Boolean(flags["accept-mojang-eula"]),
      log: (m) => console.error(m),
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.passed) process.exit(1);
    return;
  }
  throw new Error(`Unknown command "${cmd}". Use: preflight | run | replay | gametest`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
