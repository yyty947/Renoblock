import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import v8 from "node:v8";
import { atomicWriteBytes } from "./paths.js";
import type { WorkerCachePayload, WorkerExecutionOutput } from "./script-worker.js";

export const DEFAULT_SCRIPT_TIMEOUT_MS = 18_000; // Hard 18s abort (D-20: safely fits OpenCode 30s & Codex/DSH 60s)

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKER_ENTRY_PATH = path.join(THIS_DIR, "script-worker.js");

export async function writeWorkerCache(cachePath: string, payload: WorkerCachePayload): Promise<void> {
  const buf = v8.serialize(payload);
  await atomicWriteBytes(cachePath, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
}

export interface RunScriptWorkerOptions {
  readonly cachePath: string;
  readonly scriptPath: string;
  readonly seed?: number;
  readonly maxExpandBlocks?: number;
  readonly timeoutMs?: number;
}

/**
 * Isolated child-process script executor (D-20):
 * - Spawns a lightweight worker that loads the cached v8 base snapshot (~3ms) and executes `renovate(ctx)`.
 * - Emits ONLY sparse `IntentPatchGroup[]` (<200ms typical) so Daemon performs materialize/audit/render in RAM.
 * - Enforces a strict hard timeout (`18_000ms` default) with forced SIGKILL on infinite loops.
 */
export async function runScriptInWorker(opts: RunScriptWorkerOptions): Promise<WorkerExecutionOutput> {
  const timeoutMs = Math.max(1000, opts.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS);
  const seed = opts.seed ?? 42;
  const maxExpandArg = opts.maxExpandBlocks !== undefined ? String(opts.maxExpandBlocks) : "none";
  const tmpId = `${process.pid}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
  const resultPath = path.join(os.tmpdir(), `rb_worker_res_${tmpId}.v8`);
  const t0 = performance.now();

  return await new Promise<WorkerExecutionOutput>((resolve) => {
    const child = spawn(
      process.execPath,
      [WORKER_ENTRY_PATH, opts.cachePath, opts.scriptPath, resultPath, String(seed), maxExpandArg],
      {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: {
          ...process.env,
          NODE_OPTIONS: "",
        },
      },
    );

    let stderrText = "";
    let timedOut = false;
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrText.length < 4000) stderrText += chunk.toString("utf8");
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
    }, timeoutMs);

    const finalize = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      const elapsed = Math.round((performance.now() - t0) * 10) / 10;
      try {
        if (timedOut) {
          resolve({
            ok: false,
            error: `Script execution exceeded hard timeout (${timeoutMs}ms) and was killed. Check for runaway loops or oversized scans.`,
            scriptMs: elapsed,
            groups: [],
            blockedOpsCount: 0,
            preSkippedCount: 0,
            blockedByLockCount: 0,
            blockedByPolicyCount: 0,
            invalidBlockStateCount: 0,
            rejectedOpsSample: [],
            expandWarnings: [],
            logs: [],
          });
          return;
        }
        if (fs.existsSync(resultPath)) {
          const parsed = v8.deserialize(fs.readFileSync(resultPath)) as Partial<WorkerExecutionOutput>;
          resolve({
            ok: Boolean(parsed.ok),
            ...(parsed.error !== undefined ? { error: parsed.error } : {}),
            scriptMs: elapsed,
            groups: Array.isArray(parsed.groups) ? parsed.groups : [],
            blockedOpsCount: typeof parsed.blockedOpsCount === "number" ? parsed.blockedOpsCount : 0,
            preSkippedCount: typeof parsed.preSkippedCount === "number" ? parsed.preSkippedCount : 0,
            blockedByLockCount: typeof parsed.blockedByLockCount === "number" ? parsed.blockedByLockCount : 0,
            blockedByPolicyCount: typeof parsed.blockedByPolicyCount === "number" ? parsed.blockedByPolicyCount : 0,
            invalidBlockStateCount: typeof parsed.invalidBlockStateCount === "number" ? parsed.invalidBlockStateCount : 0,
            rejectedOpsSample: Array.isArray(parsed.rejectedOpsSample) ? parsed.rejectedOpsSample : [],
            expandWarnings: Array.isArray(parsed.expandWarnings) ? parsed.expandWarnings : [],
            ...(parsed.expandedBounds ? { expandedBounds: parsed.expandedBounds } : {}),
            ...(parsed.lastLightDiag ? { lastLightDiag: parsed.lastLightDiag } : {}),
            logs: Array.isArray(parsed.logs) ? parsed.logs : [],
          });
          return;
        }
        resolve({
          ok: false,
          error:
            stderrText.trim() ||
            `Script worker exited unexpectedly (code=${String(code)}, signal=${String(signal)}) without producing output.`,
          scriptMs: elapsed,
          groups: [],
          blockedOpsCount: 0,
          preSkippedCount: 0,
          blockedByLockCount: 0,
          blockedByPolicyCount: 0,
          invalidBlockStateCount: 0,
          rejectedOpsSample: [],
          expandWarnings: [],
          logs: [],
        });
      } catch (err) {
        resolve({
          ok: false,
          error: `Failed to read script worker output: ${err instanceof Error ? err.message : String(err)}`,
          scriptMs: elapsed,
          groups: [],
          blockedOpsCount: 0,
          preSkippedCount: 0,
          blockedByLockCount: 0,
          blockedByPolicyCount: 0,
          invalidBlockStateCount: 0,
          rejectedOpsSample: [],
          expandWarnings: [],
          logs: [],
        });
      } finally {
        fs.rmSync(resultPath, { force: true });
      }
    };

    child.once("error", (err) => {
      clearTimeout(timer);
      fs.rmSync(resultPath, { force: true });
      resolve({
        ok: false,
        error: `Failed to spawn script worker: ${err.message}`,
        scriptMs: Math.round((performance.now() - t0) * 10) / 10,
        groups: [],
        blockedOpsCount: 0,
        preSkippedCount: 0,
        blockedByLockCount: 0,
        blockedByPolicyCount: 0,
        invalidBlockStateCount: 0,
        rejectedOpsSample: [],
        expandWarnings: [],
        logs: [],
      });
    });

    child.once("close", finalize);
  });
}
