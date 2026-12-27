import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import v8 from "node:v8";
import { makeBlockState, type BaseAnalysisSnapshot, type Bounds3, type BoundsPad, type CanonicalVoxelIR, type IntentPatchGroup } from "@renoblock/contracts";
import { assertSupportedRenovationVersion, loadMc12111Snapshot } from "@renoblock/io";
import { RenoblockScriptContext, type AutoLightDiagnostics, type LockComputationResult } from "@renoblock/core";

export interface WorkerCachePayload {
  readonly baseIr: CanonicalVoxelIR;
  readonly baseSnapshot: BaseAnalysisSnapshot;
  readonly lockResult: LockComputationResult;
}

export interface WorkerExecutionOutput {
  readonly ok: boolean;
  readonly error?: string;
  readonly scriptMs: number;
  readonly groups: readonly IntentPatchGroup[];
  readonly blockedOpsCount: number;
  readonly expandWarnings: readonly string[];
  readonly expandedBounds?: Bounds3;
  readonly lastLightDiag?: AutoLightDiagnostics;
  readonly logs: readonly string[];
}

const MAX_LOG_LINES = 50;
const MAX_LOG_LINE_CHARS = 240;

async function main(): Promise<void> {
  const [cachePath, scriptPath, resultPath, seedRaw, maxExpandRaw] = process.argv.slice(2);
  if (!cachePath || !scriptPath || !resultPath) {
    process.stderr.write("Usage: script-worker <cacheV8> <scriptPath> <resultV8> <seed> [maxExpandBlocks]\n");
    process.exit(2);
  }
  const seed = Number.isFinite(Number(seedRaw)) ? Number(seedRaw) : 42;
  const maxExpandBlocks =
    maxExpandRaw && maxExpandRaw !== "none" && Number.isFinite(Number(maxExpandRaw))
      ? Math.max(0, Math.trunc(Number(maxExpandRaw)))
      : undefined;

  const logs: string[] = [];
  const captureLog = (...args: unknown[]) => {
    if (logs.length >= MAX_LOG_LINES) return;
    const line = args
      .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
      .join(" ")
      .slice(0, MAX_LOG_LINE_CHARS);
    logs.push(line);
  };
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = captureLog;
  console.warn = captureLog;

  const t0 = performance.now();
  try {
    const payload = v8.deserialize(fs.readFileSync(cachePath)) as WorkerCachePayload;
    assertSupportedRenovationVersion(payload.baseIr.dataVersion, "script-worker");
    const mcSnapshot = loadMc12111Snapshot();
    const ctx = new RenoblockScriptContext(payload.baseIr, payload.baseSnapshot, seed, mcSnapshot, payload.lockResult);

    if (maxExpandBlocks !== undefined) {
      const origExpand = ctx.expandBounds.bind(ctx);
      ctx.expandBounds = (pad: BoundsPad, opts?: { readonly allowLargeExpand?: boolean }): Bounds3 => {
        const cap = maxExpandBlocks;
        const clamp = (name: string, val: number | undefined): number => {
          const req = Math.max(0, Math.trunc(val ?? 0));
          if (req > cap) {
            ctx.expandWarnings.push(`Project maxExpandBlocks=${cap} clamped ${name}=${req} -> ${cap}`);
            return cap;
          }
          return req;
        };
        return origExpand(
          {
            negX: clamp("negX", pad.negX),
            posX: clamp("posX", pad.posX),
            negY: clamp("negY", pad.negY),
            posY: clamp("posY", pad.posY),
            negZ: clamp("negZ", pad.negZ),
            posZ: clamp("posZ", pad.posZ),
          },
          opts,
        );
      };
    }

    const absScript = path.resolve(scriptPath);
    const modUrl = `${pathToFileURL(absScript).href}?t=${Date.now()}`;
    const mod = (await import(modUrl)) as { renovate?: unknown; default?: unknown };
    const fn =
      typeof mod.renovate === "function"
        ? (mod.renovate as (c: RenoblockScriptContext, helpers?: { makeBlockState: typeof makeBlockState }) => unknown)
        : typeof mod.default === "function"
          ? (mod.default as (c: RenoblockScriptContext, helpers?: { makeBlockState: typeof makeBlockState }) => unknown)
          : null;
    if (!fn) {
      throw new Error("Script must export `export function renovate(ctx) { ... }` (or default function)");
    }

    const ret = fn(ctx, { makeBlockState });
    if (ret && typeof (ret as Promise<unknown>).then === "function") {
      throw new Error("`renovate(ctx)` must be synchronous (async renovate is unsupported)");
    }

    const output: WorkerExecutionOutput = {
      ok: true,
      scriptMs: Math.round((performance.now() - t0) * 10) / 10,
      groups: ctx.getGroups(),
      blockedOpsCount: ctx.blockedOpsCount,
      expandWarnings: [...ctx.expandWarnings],
      expandedBounds: ctx.getBounds(),
      lastLightDiag: ctx.lastLightDiag,
      logs,
    };
    fs.writeFileSync(resultPath, v8.serialize(output));
  } catch (err) {
    const message = err instanceof Error ? err.stack ?? err.message : String(err);
    const output: WorkerExecutionOutput = {
      ok: false,
      error: message,
      scriptMs: Math.round((performance.now() - t0) * 10) / 10,
      groups: [],
      blockedOpsCount: 0,
      expandWarnings: [],
      logs,
    };
    fs.writeFileSync(resultPath, v8.serialize(output));
    process.exitCode = 1;
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }
}

const IS_MAIN = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (IS_MAIN) {
  void main();
}
