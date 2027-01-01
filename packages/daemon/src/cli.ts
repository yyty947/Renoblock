#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Bounds3, BuildProfile, ProjectId, TransformD4, Vec3 } from "@renoblock/contracts";
import {
  extractWorldWindowToIr,
  readBlueprint,
  scanWorldRegionsProgressive,
  traceOutOfBoxBoundaryDeps,
  writeLitematic,
} from "@renoblock/io";
import type { AssetMirrorMode } from "@renoblock/render";
import { runHeadlessGameTests, type RedstoneActionContract } from "./gametest.js";
import { DAEMON_VERSION, RenoblockDaemonServer } from "./http-server.js";
import { DEFAULT_DAEMON_PORT, getDaemonInfoPath, getRenoblockHome, readDaemonInfo } from "./paths.js";
import {
  analyzeWorldWindowUnsetCoverage,
  buildOutOfBoxBoundaryLockRules,
  checkWorldWindowBudget,
  compareSchematicsReadOnly,
  countUnverifiedBoundaryDeps,
  ProjectStore,
  type HandEditProtectMode,
} from "./project-store.js";
import {
  applyHostSetup,
  buildCopyPasteAiPrompt,
  getHostSetupPlan,
  SUPPORTED_HOSTS,
  type SupportedHostId,
} from "./setup.js";

function parseArgs(argv: readonly string[]): {
  readonly cmd: string;
  readonly positionals: readonly string[];
  readonly flags: Readonly<Record<string, string | boolean>>;
} {
  const cmd = argv[0] ?? "help";
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq >= 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { cmd, positionals, flags };
}

async function probeHealth(port: number): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return null;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function printHelp(): void {
  console.log(`Renoblock CLI v${DAEMON_VERSION} (GPL-3.0-only)

Usage:
  renoblock start [--port 19417] [--home <dir>] [--accept-mojang-eula] [--mirror auto|mojang|bmclapi]
  renoblock stop [--home <dir>]
  renoblock status [--home <dir>] [--json]
  renoblock setup --host <agy|claude-code|codex|opencode|pi|dsh|all> [--print|--apply] [--port 19417] [--config-root <dir>]
  renoblock call <toolName> [--json '<json>' | --file <path>] [--client cli] [--images inline|path] [--layout separate|grid] [--port 19417]
  renoblock player <group-decide|approve|configure|global-settings|exemplar-confirm> [--project <proj_id>] [--home <dir>] [--port 19417]
  renoblock world <scan|extract|trace> --world <worldDir> [--dimension <dim>] [--bounds <x0,y0,z0,x1,y1,z1>] [--out <file.litematic>] [--create-project] [--max-trace-depth <n>] [--sample-regions <n>]
  renoblock world <writeback|status|recover|rollback> --project <proj_id> [--dry-run | --commit --confirm-backup --preview-digest <sha> --expected-revision <n>] [--tx <txId>] [--home <dir>] [--port 19417]
  renoblock compare <base.litematic|.schem|.nbt> <candidate.litematic|.schem|.nbt> [--profile survival_base|creative_landmark] [--boundary-truncated]
  renoblock ledger <reconcile|accept-live> --project <proj_id> [--live <live.litematic|.schem|.nbt>] [--accept-live] [--lock-hand-edits] [--lock] [--protect-mode advisory|lock] [--home <dir>] [--port 19417]
  renoblock exemplar <preview|confirm> --project <proj_id> [--exemplar-bounds <x0,y0,z0,x1,y1,z1> --target-anchor <x,y,z> | --patch <patchPath>] [--before <path>] [--after <path>] [--rot-y <0|90|180|270>] [--mirror-x] [--home <dir>] [--port 19417]
  renoblock gametest (--project <proj_id> [--target current|base] | --schematic <file.litematic|.schem|.nbt> [--region <name>]) [--contract <jsonOrFile>] [--test-id <id>] [--accept-mojang-eula] [--mirror auto|mojang|bmclapi] [--workdir <dir>]
`);
}

async function cmdStart(flags: Readonly<Record<string, string | boolean>>): Promise<void> {
  const home = getRenoblockHome(typeof flags.home === "string" ? flags.home : undefined);
  const requestedPort = typeof flags.port === "string" ? Number(flags.port) : DEFAULT_DAEMON_PORT;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`Invalid --port value: ${String(flags.port)}`);
  }

  // Single-instance guard via daemon.json + live /health probe (D-20)
  const existing = readDaemonInfo(home);
  if (existing) {
    const health = await probeHealth(existing.port);
    if (health && health.ok === true && health.name === "renoblock-daemon") {
      console.log(
        `Renoblock daemon is already running (PID ${String(health.pid)}, http://127.0.0.1:${existing.port}).`,
      );
      console.log(`MCP URL: http://127.0.0.1:${existing.port}/mcp`);
      return;
    }
  }

  let webDistDir = typeof flags["web-dist"] === "string" ? flags["web-dist"] : undefined;
  if (!webDistDir) {
    const candidates = [
      path.resolve(import.meta.dirname, "..", "..", "web", "dist"),
      path.resolve(import.meta.dirname, "..", "web-dist"),
    ];
    for (const c of candidates) {
      if (fs.existsSync(path.join(c, "index.html"))) {
        webDistDir = c;
        break;
      }
    }
  }
  let exitResolve!: () => void;
  const stoppedPromise = new Promise<void>((resolve) => {
    exitResolve = resolve;
  });

  const daemon = new RenoblockDaemonServer({
    homeDir: home,
    port: requestedPort,
    webDistDir,
    onShutdownRequested: () => exitResolve(),
  });

  const info = await daemon.start();
  if (flags["accept-mojang-eula"] === true) {
    const mirror = (typeof flags.mirror === "string" ? flags.mirror : "auto") as AssetMirrorMode;
    console.log("Ensuring cached Minecraft 1.21.11 vanilla assets (Mojang EULA accepted)...");
    const res = await daemon.store.downloadVanillaAssets({ acceptMojangEula: true, mirror });
    console.log(`Vanilla assets ready (${res.extractedEntries} entries, source=${res.mirrorUsed}).`);
  }

  console.log(`Renoblock daemon v${info.version} listening on http://127.0.0.1:${info.port} (PID ${info.pid})`);
  console.log(`Home directory : ${home}`);
  console.log(`MCP endpoint   : http://127.0.0.1:${info.port}/mcp?client=agy`);
  console.log(`Host setup     : renoblock setup --host agy --print`);
  console.log(`Stop daemon    : renoblock stop`);

  const shutdown = async () => {
    await daemon.stop();
    exitResolve();
  };
  process.once("SIGINT", () => {
    void shutdown();
  });
  process.once("SIGTERM", () => {
    void shutdown();
  });

  await stoppedPromise;
}

async function cmdStop(flags: Readonly<Record<string, string | boolean>>): Promise<void> {
  const home = getRenoblockHome(typeof flags.home === "string" ? flags.home : undefined);
  const info = readDaemonInfo(home);
  if (!info) {
    console.log("Renoblock daemon is not running (no daemon.json found).");
    return;
  }
  const health = await probeHealth(info.port);
  if (!health) {
    console.log(`Renoblock daemon at port ${info.port} is not responding (stale daemon.json).`);
    return;
  }
  const res = await fetch(`http://127.0.0.1:${info.port}/api/shutdown`, {
    method: "POST",
    headers: { "X-Renoblock-Shutdown": info.shutdownSecret },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(`Failed to stop daemon: HTTP ${res.status} ${await res.text()}`);
  }
  console.log(`Stopped Renoblock daemon (PID ${info.pid}, port ${info.port}).`);
}

async function cmdStatus(flags: Readonly<Record<string, string | boolean>>): Promise<void> {
  const home = getRenoblockHome(typeof flags.home === "string" ? flags.home : undefined);
  const info = readDaemonInfo(home);
  const port = typeof flags.port === "string" ? Number(flags.port) : info?.port ?? DEFAULT_DAEMON_PORT;
  const health = await probeHealth(port);
  const statusObj = {
    running: Boolean(health && health.ok === true),
    homeDir: home,
    port,
    ...(health ? { health } : {}),
  };
  if (flags.json === true) {
    console.log(JSON.stringify(statusObj, null, 2));
    return;
  }
  if (statusObj.running) {
    console.log(`Renoblock daemon: RUNNING at http://127.0.0.1:${port} (PID ${String(health?.pid)})`);
    console.log(`Projects: ${String(health?.projectCount ?? 0)} | Vanilla assets cached: ${String(health?.vanillaAssetsCached)}`);
  } else {
    console.log(`Renoblock daemon: STOPPED (checked http://127.0.0.1:${port}/health)`);
  }
}

async function cmdSetup(flags: Readonly<Record<string, string | boolean>>): Promise<void> {
  const rawHost = typeof flags.host === "string" ? flags.host.trim().toLowerCase() : "";
  const port = typeof flags.port === "string" ? Number(flags.port) : DEFAULT_DAEMON_PORT;
  const configRoot = typeof flags["config-root"] === "string" ? flags["config-root"] : undefined;
  const apply = flags.apply === true;

  if (flags.prompt === true) {
    console.log(buildCopyPasteAiPrompt(port));
    return;
  }

  const hosts: SupportedHostId[] =
    rawHost === "all"
      ? [...SUPPORTED_HOSTS]
      : SUPPORTED_HOSTS.includes(rawHost as SupportedHostId)
        ? [rawHost as SupportedHostId]
        : [];

  if (hosts.length === 0) {
    throw new Error(`Specify --host <${SUPPORTED_HOSTS.join("|")}|all> (optional --print or --apply)`);
  }

  for (const host of hosts) {
    if (!apply) {
      const plan = getHostSetupPlan(host, { port, configRoot });
      console.log(`=== ${host} (${plan.configFormat.toUpperCase()}) ===`);
      console.log(`MCP URL     : ${plan.mcpUrl}`);
      console.log(`Config path : ${plan.configPath}`);
      console.log(`Skill dir   : ${plan.skillTargetDir}`);
      console.log(`Notes       : ${plan.notes}`);
      console.log(plan.snippet);
      console.log("");
    } else {
      const res = await applyHostSetup(host, { port, configRoot });
      console.log(`[APPLIED] ${host}`);
      console.log(`  MCP URL     : ${res.mcpUrl}`);
      console.log(`  Config file : ${res.configPath}${res.backupPath ? ` (backup: ${res.backupPath})` : ""}`);
      console.log(`  Skill files : ${res.copiedSkillFiles.length} copied to ${res.skillTargetDir}`);
    }
  }
}

/** ~35-line universal HTTP MCP CLI escape hatch (`renoblock call <tool> --json`, D-20). */
async function cmdCall(
  positionals: readonly string[],
  flags: Readonly<Record<string, string | boolean>>,
): Promise<void> {
  const toolName = positionals[0];
  if (!toolName) {
    throw new Error('Usage: renoblock call <toolName> [--json \'{"action":"list"}\' | --file args.json]');
  }
  const home = getRenoblockHome(typeof flags.home === "string" ? flags.home : undefined);
  const info = readDaemonInfo(home);
  const port = typeof flags.port === "string" ? Number(flags.port) : info?.port ?? DEFAULT_DAEMON_PORT;
  const clientName = typeof flags.client === "string" ? flags.client : "cli";
  const images = typeof flags.images === "string" ? flags.images : "path";
  const layout = typeof flags.layout === "string" ? flags.layout : "separate";

  let toolArgs: Record<string, unknown> = {};
  if (typeof flags.file === "string") {
    toolArgs = JSON.parse(fs.readFileSync(path.resolve(flags.file), "utf8")) as Record<string, unknown>;
  } else if (typeof flags.json === "string") {
    toolArgs = JSON.parse(flags.json) as Record<string, unknown>;
  }

  const endpoint = new URL(`http://127.0.0.1:${port}/mcp`);
  endpoint.searchParams.set("client", clientName);
  endpoint.searchParams.set("images", images);
  endpoint.searchParams.set("layout", layout);

  const transport = new StreamableHTTPClientTransport(endpoint);
  const client = new Client({ name: "renoblock-cli", version: DAEMON_VERSION });
  await client.connect(transport);
  try {
    const result = await client.callTool({ name: toolName, arguments: toolArgs });
    const raw = flags.raw === true;
    const sanitized = raw
      ? result
      : {
          ...result,
          content: Array.isArray(result.content)
            ? result.content.map((item) =>
                item && typeof item === "object" && (item as { type?: string }).type === "image"
                  ? {
                      type: "image",
                      mimeType: (item as { mimeType?: string }).mimeType,
                      data: `<base64 omitted (${String((item as { data?: string }).data?.length ?? 0)} chars); pass --raw to include>`,
                    }
                  : item,
              )
            : result.content,
        };
    console.log(JSON.stringify(sanitized, null, 2));
    if (result.isError) process.exitCode = 1;
  } finally {
    await client.close();
  }
}

function parseVec3Arg(raw: string, flagName: string): Vec3 {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as { x?: unknown; y?: unknown; z?: unknown };
    if (
      typeof parsed.x === "number" &&
      Number.isInteger(parsed.x) &&
      typeof parsed.y === "number" &&
      Number.isInteger(parsed.y) &&
      typeof parsed.z === "number" &&
      Number.isInteger(parsed.z)
    ) {
      return { x: parsed.x, y: parsed.y, z: parsed.z };
    }
    throw new Error(`Invalid JSON Vec3 for --${flagName}`);
  }
  const parts = trimmed.split(",").map((s) => Number(s.trim()));
  if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n))) {
    throw new Error(`Invalid --${flagName} "${raw}": expected x,y,z integers`);
  }
  return { x: parts[0]!, y: parts[1]!, z: parts[2]! };
}

function parseBoundsArg(
  flags: Readonly<Record<string, string | boolean>>,
  primaryFlag: string,
): Bounds3 {
  const raw = flags[primaryFlag];
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) {
      const parsed = JSON.parse(trimmed) as { min?: Vec3; max?: Vec3 };
      if (!parsed.min || !parsed.max) {
        throw new Error(`Invalid JSON Bounds3 for --${primaryFlag}: expected { min, max }`);
      }
      return { min: parsed.min, max: parsed.max };
    }
    const parts = trimmed.split(",").map((s) => Number(s.trim()));
    if (parts.length !== 6 || parts.some((n) => !Number.isInteger(n))) {
      throw new Error(`Invalid --${primaryFlag} "${raw}": expected x0,y0,z0,x1,y1,z1 or JSON {min,max}`);
    }
    return {
      min: { x: parts[0]!, y: parts[1]!, z: parts[2]! },
      max: { x: parts[3]!, y: parts[4]!, z: parts[5]! },
    };
  }
  if (typeof flags.min === "string" && typeof flags.max === "string") {
    return {
      min: parseVec3Arg(flags.min, "min"),
      max: parseVec3Arg(flags.max, "max"),
    };
  }
  throw new Error(`Missing --${primaryFlag} <x0,y0,z0,x1,y1,z1> (or --min x,y,z --max x,y,z)`);
}

function parseBoundsListArg(raw: string | boolean | undefined, flagName: string): Bounds3[] | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    return JSON.parse(trimmed) as Bounds3[];
  }
  return trimmed
    .split(";")
    .map((seg) => seg.trim())
    .filter(Boolean)
    .map((seg) => parseBoundsArg({ [flagName]: seg }, flagName));
}

function parseContractArg(raw: string | boolean | undefined): RedstoneActionContract | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed) as RedstoneActionContract;
  }
  const abs = path.resolve(trimmed);
  if (!fs.existsSync(abs)) {
    throw new Error(`Contract JSON file not found: ${abs}`);
  }
  return JSON.parse(fs.readFileSync(abs, "utf8")) as RedstoneActionContract;
}

async function tryReadLiveCliPlayerAuth(
  home: string,
  portOverride?: number,
): Promise<{ readonly port: number; readonly cliPlayerSecret: string } | null> {
  const infoPath = getDaemonInfoPath(home);
  if (!fs.existsSync(infoPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(infoPath, "utf8")) as {
      port?: unknown;
      cliPlayerSecret?: unknown;
    };
    const port = portOverride ?? (typeof raw.port === "number" ? raw.port : DEFAULT_DAEMON_PORT);
    if (typeof raw.cliPlayerSecret !== "string" || raw.cliPlayerSecret.length === 0) return null;
    const health = await probeHealth(port);
    if (!health || health.ok !== true) return null;
    return { port, cliPlayerSecret: raw.cliPlayerSecret };
  } catch {
    return null;
  }
}

async function cmdWorld(
  positionals: readonly string[],
  flags: Readonly<Record<string, string | boolean>>,
): Promise<void> {
  const sub = positionals[0] ?? "";

  // Player-only D1 surgical single-`.mca` write-back lifecycle subcommands (`writeback`, `status`, `recover`, `rollback`)
  if (sub === "writeback" || sub === "status" || sub === "recover" || sub === "rollback") {
    const projectId = (typeof flags.project === "string" ? flags.project.trim() : "") as ProjectId;
    if (!projectId) {
      throw new Error(
        `Usage: renoblock world ${sub} --project <proj_id> [--dry-run | --commit --confirm-backup --preview-digest <sha> --expected-revision <n>] [--tx <txId>] [--home <dir>] [--port <port>]`,
      );
    }
    const home = getRenoblockHome(typeof flags.home === "string" ? flags.home : undefined);
    const portOverride = typeof flags.port === "string" ? Number(flags.port) : undefined;
    const liveAuth = await tryReadLiveCliPlayerAuth(home, portOverride);

    if (sub === "status") {
      if (liveAuth) {
        const res = await fetch(
          `http://127.0.0.1:${liveAuth.port}/api/projects/${encodeURIComponent(projectId)}/world/writeback/status`,
          { headers: { "X-Renoblock-Player-Secret": liveAuth.cliPlayerSecret } },
        );
        console.log(await res.text());
        if (!res.ok) process.exitCode = 1;
        return;
      }
      const store = new ProjectStore({ homeDir: home, disableBrowserRender: true });
      try {
        console.log(JSON.stringify(store.getWorldWriteBackStatus(projectId), null, 2));
      } finally {
        await store.close();
      }
      return;
    }

    if (sub === "recover") {
      if (typeof flags.tx !== "string" || !flags.tx.trim()) {
        throw new Error(
          "WRITEBACK_TX_ID_REQUIRED: renoblock world recover requires explicit non-empty --tx <txId>.",
        );
      }
      const txId = flags.tx.trim();
      if (liveAuth) {
        const res = await fetch(
          `http://127.0.0.1:${liveAuth.port}/api/projects/${encodeURIComponent(projectId)}/world/writeback/recover`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Renoblock-Player-Secret": liveAuth.cliPlayerSecret,
            },
            body: JSON.stringify({ txId }),
          },
        );
        console.log(await res.text());
        if (!res.ok) process.exitCode = 1;
        return;
      }
      const store = new ProjectStore({ homeDir: home, disableBrowserRender: true });
      try {
        const res = await store.recoverWorldWriteBack({ projectId, txId, actor: "cli_player" });
        console.log(JSON.stringify(res, null, 2));
      } finally {
        await store.close();
      }
      return;
    }

    if (sub === "rollback") {
      if (typeof flags.tx !== "string" || !flags.tx.trim()) {
        throw new Error(
          "WRITEBACK_TX_ID_REQUIRED: renoblock world rollback requires explicit non-empty --tx <txId>.",
        );
      }
      const txId = flags.tx.trim();
      if (liveAuth) {
        const res = await fetch(
          `http://127.0.0.1:${liveAuth.port}/api/projects/${encodeURIComponent(projectId)}/world/writeback/rollback`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Renoblock-Player-Secret": liveAuth.cliPlayerSecret,
            },
            body: JSON.stringify({ txId }),
          },
        );
        console.log(await res.text());
        if (!res.ok) process.exitCode = 1;
        return;
      }
      const store = new ProjectStore({ homeDir: home, disableBrowserRender: true });
      try {
        const res = await store.rollbackWorldWriteBack({ projectId, txId, actor: "cli_player" });
        console.log(JSON.stringify(res, null, 2));
      } finally {
        await store.close();
      }
      return;
    }

    // sub === "writeback" (P1-11: strictly reject conflicting --dry-run=true --commit & non-integer --expected-revision!)
    const dryRunFlag =
      flags["dry-run"] !== undefined ? parseBoolFlag(flags["dry-run"], "dry-run") : false;
    const commitFlag =
      flags.commit !== undefined ? parseBoolFlag(flags.commit, "commit") : false;
    if (dryRunFlag && commitFlag) {
      throw new Error(
        "CLI_CONFLICTING_FLAGS: Cannot pass both --dry-run and --commit together. Choose either dry-run preview or explicit --commit.",
      );
    }
    const isCommit = commitFlag;
    const expectedRevision = parsePositiveIntFlag(flags["expected-revision"], "expected-revision");

    if (!isCommit) {
      if (liveAuth) {
        const res = await fetch(
          `http://127.0.0.1:${liveAuth.port}/api/projects/${encodeURIComponent(projectId)}/world/writeback/preview`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Renoblock-Player-Secret": liveAuth.cliPlayerSecret,
            },
            body: JSON.stringify(expectedRevision !== undefined ? { expectedRevision } : {}),
          },
        );
        console.log(await res.text());
        if (!res.ok) process.exitCode = 1;
        return;
      }
      const store = new ProjectStore({ homeDir: home, disableBrowserRender: true });
      try {
        const preview = await store.previewWorldWriteBack({
          projectId,
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          actor: "cli_player",
        });
        console.log(JSON.stringify(preview, null, 2));
      } finally {
        await store.close();
      }
      return;
    }

    const previewDigest = typeof flags["preview-digest"] === "string" ? flags["preview-digest"].trim() : "";
    const confirmBackup =
      flags["confirm-backup"] !== undefined ? parseBoolFlag(flags["confirm-backup"], "confirm-backup") : false;
    const confirmationNonceRaw = flags["confirmation-nonce"];
    if (
      confirmationNonceRaw !== undefined &&
      (typeof confirmationNonceRaw !== "string" || !confirmationNonceRaw.trim())
    ) {
      throw new Error("WRITEBACK_CONFIRMATION_NONCE_INVALID: --confirmation-nonce must be a non-empty string.");
    }
    const confirmationNonce =
      typeof confirmationNonceRaw === "string" ? confirmationNonceRaw.trim() : undefined;
    if (!confirmBackup) {
      throw new Error(
        "EXTERNAL_BACKUP_CONFIRMATION_REQUIRED: Pass --confirm-backup to acknowledge you keep your own full world backup before committing D1 write-back.",
      );
    }
    if (!previewDigest) {
      throw new Error("WRITEBACK_PREVIEW_DIGEST_REQUIRED: Pass --preview-digest <sha256> from `renoblock world writeback --dry-run`.");
    }
    if (expectedRevision === undefined) {
      throw new Error("WRITEBACK_REVISION_REQUIRED: Pass --expected-revision <n> matching the previewed revision.");
    }
    if (liveAuth) {
      const res = await fetch(
        `http://127.0.0.1:${liveAuth.port}/api/projects/${encodeURIComponent(projectId)}/world/writeback/commit`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Renoblock-Player-Secret": liveAuth.cliPlayerSecret,
          },
          body: JSON.stringify({
            expectedRevision,
            expectedPreviewDigest: previewDigest,
            ...(confirmationNonce ? { confirmationNonce } : {}),
            playerConfirmedExternalBackup: true,
          }),
        },
      );
      console.log(await res.text());
      if (!res.ok) process.exitCode = 1;
      return;
    }
    const store = new ProjectStore({ homeDir: home, disableBrowserRender: true });
    try {
      const receipt = await store.commitWorldWriteBack({
        projectId,
        expectedRevision,
        expectedPreviewDigest: previewDigest,
        ...(confirmationNonce ? { confirmationNonce } : {}),
        playerConfirmedExternalBackup: true,
        actor: "cli_player",
      });
      console.log(JSON.stringify(receipt, null, 2));
    } finally {
      await store.close();
    }
    return;
  }

  const worldDir =
    typeof flags.world === "string"
      ? flags.world
      : typeof flags["world-dir"] === "string"
        ? flags["world-dir"]
        : positionals[1] ?? "";
  if (!worldDir) {
    throw new Error(
      "Usage: renoblock world <scan|extract|trace> --world <worldDir> [--dimension <dim>] [--bounds x0,y0,z0,x1,y1,z1]",
    );
  }
  const dimensionId = typeof flags.dimension === "string" ? flags.dimension : undefined;

  if (sub === "scan") {
    const sampleRegions =
      typeof flags["sample-regions"] === "string" ? Number(flags["sample-regions"]) : undefined;
    const maxChunksPerRegion =
      typeof flags["max-chunks-per-region"] === "string" ? Number(flags["max-chunks-per-region"]) : undefined;
    const scan = await scanWorldRegionsProgressive(worldDir, {
      dimensionId,
      ...(sampleRegions !== undefined && Number.isInteger(sampleRegions) ? { maxRegionsToSample: sampleRegions } : {}),
      ...(maxChunksPerRegion !== undefined && Number.isInteger(maxChunksPerRegion)
        ? { maxChunksPerRegion }
        : {}),
    });
    const sampledRegions = scan.regionSummaries.filter((r) => r.sample !== undefined);
    console.log(
      JSON.stringify(
        {
          readOnly: true,
          candidateHintsOnly: true,
          worldDir: scan.worldDir,
          dimensionId: scan.dimensionId,
          levelName: scan.levelName,
          dataVersion: scan.dataVersion,
          versionName: scan.versionName,
          regionCount: scan.regionCount,
          validRegionCount: scan.validRegionCount,
          populatedChunkSlots: scan.populatedChunkSlots,
          emptyChunkSlots: scan.emptyChunkSlots,
          corruptRegionCount: scan.corruptRegions.length,
          sampledRegionCount: sampledRegions.length,
          elapsedMs: scan.elapsedMs,
          regionSummaries: scan.regionSummaries.slice(0, 64),
          warnings: scan.warnings,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (sub === "trace") {
    const bounds = parseBoundsArg(flags, "bounds");
    const budget = checkWorldWindowBudget(worldDir, bounds, dimensionId);
    const maxTraceDepth =
      typeof flags["max-trace-depth"] === "string" ? Number(flags["max-trace-depth"]) : 64;
    const traced = await traceOutOfBoxBoundaryDeps(worldDir, bounds, {
      dimensionId,
      maxTraceDepth,
    });
    console.log(JSON.stringify({ readOnly: true, budget, ...traced }, null, 2));
    return;
  }

  if (sub === "extract") {
    const bounds = parseBoundsArg(flags, "bounds");
    const maxTraceDepth =
      typeof flags["max-trace-depth"] === "string" ? Number(flags["max-trace-depth"]) : 64;
    const allowUnsetPreview = flags["allow-unset-preview"] === true;

    if (flags["create-project"] === true) {
      const home = getRenoblockHome(typeof flags.home === "string" ? flags.home : undefined);
      const portOverride = typeof flags.port === "string" ? Number(flags.port) : undefined;
      const liveAuth = await tryReadLiveCliPlayerAuth(home, portOverride);
      const displayName = typeof flags["display-name"] === "string" ? flags["display-name"] : undefined;
      const buildProfile = (typeof flags.profile === "string" ? flags.profile : undefined) as BuildProfile | undefined;
      if (liveAuth) {
        const res = await fetch(`http://127.0.0.1:${liveAuth.port}/api/projects/from-world`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Renoblock-Player-Secret": liveAuth.cliPlayerSecret,
          },
          body: JSON.stringify({
            worldDir: path.resolve(worldDir),
            dimensionId,
            bounds,
            displayName,
            buildProfile,
            maxTraceDepth,
            skipRender: true,
            allowUnsetPreview,
          }),
        });
        console.log(await res.text());
        if (!res.ok) process.exitCode = 1;
        return;
      }
      const store = new ProjectStore({ homeDir: home, disableBrowserRender: true });
      try {
        const created = await store.createProjectFromWorld({
          worldDir,
          dimensionId,
          bounds,
          displayName,
          buildProfile,
          maxTraceDepth,
          skipRender: true,
          allowUnsetPreview,
          actor: "cli_player",
        });
        console.log(JSON.stringify(created, null, 2));
      } finally {
        await store.close();
      }
      return;
    }

    const budget = checkWorldWindowBudget(worldDir, bounds, dimensionId);
    const extracted = await extractWorldWindowToIr(worldDir, bounds, {
      dimensionId,
      maxVoxels: budget.limits.maxVoxels,
    });
    const boundaryDeps = await traceOutOfBoxBoundaryDeps(worldDir, bounds, {
      dimensionId,
      maxTraceDepth,
    });
    const unsetCheck = analyzeWorldWindowUnsetCoverage(extracted, bounds);
    if (unsetCheck.hasUnsetOrIncomplete && !allowUnsetPreview) {
      throw new Error(
        `WORLD_WINDOW_CONTAINS_UNSET_CHUNKS: ${unsetCheck.unsetVoxelCount} UNSET, ${unsetCheck.skipVoxelCount} SKIP, ${unsetCheck.incompleteChunkCount} incomplete chunk(s). Suggested shrinkable bounds: ${JSON.stringify(unsetCheck.suggestedShrinkableBounds)}`,
      );
    }
    const injectedBoundaryRules = buildOutOfBoxBoundaryLockRules(extracted.ir, boundaryDeps, { maxTraceDepth });
    const unverifiedBoundaryDepsCount = countUnverifiedBoundaryDeps(boundaryDeps, maxTraceDepth);
    let outPath: string | undefined;
    if (typeof flags.out === "string" && flags.out.trim()) {
      if (unsetCheck.hasUnsetOrIncomplete) {
        throw new Error(
          `WORLD_WINDOW_CONTAINS_UNSET_CHUNKS: Refusing to write .litematic with ${unsetCheck.unsetVoxelCount} UNSET voxels.`,
        );
      }
      const bytes = await writeLitematic(extracted.ir);
      outPath = path.resolve(flags.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, bytes);
    }
    console.log(
      JSON.stringify(
        {
          readOnlyOnWorld: true,
          budget,
          origin: extracted.origin,
          dimensionId: extracted.dimensionId,
          size: extracted.ir.size,
          ...unsetCheck,
          preservedEntityCount: extracted.preservedEntityCount,
          preservedBlockEntityCount: extracted.preservedBlockEntityCount,
          boundaryDeps,
          unverifiedBoundaryDepsCount,
          injectedBoundaryLockCount: injectedBoundaryRules.length,
          injectedBoundaryRules,
          ...(outPath ? { outputPath: outPath } : {}),
          warnings: extracted.warnings,
        },
        null,
        2,
      ),
    );
    return;
  }

  throw new Error(
    `Unknown world subcommand "${sub}". Expected one of: scan | extract | trace | writeback | status | recover | rollback`,
  );
}

async function cmdCompare(
  positionals: readonly string[],
  flags: Readonly<Record<string, string | boolean>>,
): Promise<void> {
  const basePath = typeof flags.base === "string" ? flags.base : positionals[0] ?? "";
  const candPath = typeof flags.candidate === "string" ? flags.candidate : positionals[1] ?? "";
  if (!basePath || !candPath) {
    throw new Error(
      "Usage: renoblock compare <base.litematic|.schem|.nbt> <candidate.litematic|.schem|.nbt> [--profile survival_base|creative_landmark] [--boundary-truncated]",
    );
  }
  const baseAbs = path.resolve(basePath);
  const candAbs = path.resolve(candPath);
  const buildProfile = (typeof flags.profile === "string" ? flags.profile : "survival_base") as BuildProfile;
  const result = await compareSchematicsReadOnly(baseAbs, candAbs, {
    baseRegionName: typeof flags["base-region"] === "string" ? flags["base-region"] : undefined,
    candidateRegionName: typeof flags["candidate-region"] === "string" ? flags["candidate-region"] : undefined,
    buildProfile,
    boundaryTruncated: flags["boundary-truncated"] === true,
  });
  console.log(
    JSON.stringify(
      {
        readOnly: true,
        basePath: baseAbs,
        candidatePath: candAbs,
        passed: result.passed,
        baseSiteIdentity: result.baseSiteIdentity,
        candidateSiteIdentity: result.candidateSiteIdentity,
        impact: result.impact,
        diff: result.diff,
        auditSummary: {
          passed: result.audit.offline_checks.passed,
          newRegressions: result.audit.offline_checks.new_regressions.slice(0, 20),
          inheritedWarningsCount: result.audit.offline_checks.inherited_warnings.length,
          advisories: result.audit.offline_checks.advisories.slice(0, 12),
        },
        bomSummary: {
          recycleSavingsCount: result.bom.recycleSavingsCount,
          netPlaceTop: result.bom.netPlace.slice(0, 12),
          demolishCount: result.bom.demolish.reduce((s, e) => s + e.count, 0),
        },
      },
      null,
      2,
    ),
  );
  if (!result.passed) process.exitCode = 1;
}

async function cmdLedger(
  positionals: readonly string[],
  flags: Readonly<Record<string, string | boolean>>,
): Promise<void> {
  const sub = positionals[0] ?? "";
  if (sub !== "reconcile" && sub !== "accept-live") {
    throw new Error(
      "Usage: renoblock ledger <reconcile|accept-live> --project <proj_id> --live <live.litematic> [--accept-live] [--lock-hand-edits] [--lock] [--protect-mode advisory|lock] [--home <dir>] [--port <port>]",
    );
  }
  const projectId = (typeof flags.project === "string" ? flags.project.trim() : "") as ProjectId;
  const livePath = typeof flags.live === "string" ? flags.live : positionals[1] ?? "";
  if (!projectId) {
    throw new Error(
      "Usage: renoblock ledger <reconcile|accept-live> --project <proj_id> [--live <live.litematic>] [--accept-live] [--lock-hand-edits] [--lock] [--protect-mode advisory|lock] [--home <dir>] [--port <port>]",
    );
  }
  const absLive = livePath.trim() ? path.resolve(livePath) : undefined;
  const liveRegionName = typeof flags["live-region"] === "string" ? flags["live-region"] : undefined;
  const lockHandEdits = flags["lock-hand-edits"] === true || flags.lock === true;
  const acceptLiveFlag = sub === "accept-live" || flags["accept-live"] === true || lockHandEdits;
  const explicitProtectMode = typeof flags["protect-mode"] === "string" ? flags["protect-mode"].trim() : undefined;
  if (explicitProtectMode !== undefined && explicitProtectMode !== "advisory" && explicitProtectMode !== "lock") {
    throw new Error(`Invalid --protect-mode "${explicitProtectMode}": expected advisory | lock`);
  }
  const protectMode: HandEditProtectMode =
    (explicitProtectMode as HandEditProtectMode | undefined) ?? (lockHandEdits ? "lock" : "advisory");
  const expectedRevision =
    typeof flags["expected-revision"] === "string" ? Number(flags["expected-revision"]) : undefined;
  const expectedLiveSiteDigest =
    typeof flags["expected-live-digest"] === "string" ? flags["expected-live-digest"].trim() : undefined;
  const reason = typeof flags.reason === "string" ? flags.reason : undefined;
  const home = getRenoblockHome(typeof flags.home === "string" ? flags.home : undefined);
  const portOverride = typeof flags.port === "string" ? Number(flags.port) : undefined;
  const liveAuth = await tryReadLiveCliPlayerAuth(home, portOverride);

  if (sub === "accept-live") {
    if (liveAuth) {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "X-Renoblock-Player-Secret": liveAuth.cliPlayerSecret,
      };
      const res = await fetch(
        `http://127.0.0.1:${liveAuth.port}/api/projects/${encodeURIComponent(projectId)}/ledger/accept-live`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            ...(absLive ? { liveSchematicPath: absLive } : {}),
            ...(liveRegionName ? { liveRegionName } : {}),
            ...(expectedRevision !== undefined && Number.isInteger(expectedRevision) ? { expectedRevision } : {}),
            ...(expectedLiveSiteDigest ? { expectedLiveSiteDigest } : {}),
            protectMode,
            ...(reason ? { reason } : {}),
          }),
        },
      );
      console.log(await res.text());
      if (!res.ok) process.exitCode = 1;
      return;
    }
    const store = new ProjectStore({ homeDir: home, disableBrowserRender: true });
    try {
      const accepted = await store.acceptLiveHandEdits({
        projectId,
        ...(absLive ? { liveSchematicPath: absLive } : {}),
        liveRegionName,
        ...(expectedRevision !== undefined && Number.isInteger(expectedRevision) ? { expectedRevision } : {}),
        ...(expectedLiveSiteDigest ? { expectedLiveSiteDigest } : {}),
        protectMode,
        reason,
        actor: "cli_player",
      });
      console.log(JSON.stringify(accepted, null, 2));
    } finally {
      await store.close();
    }
    return;
  }

  if (liveAuth) {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Renoblock-Player-Secret": liveAuth.cliPlayerSecret,
    };
    const res = await fetch(
      `http://127.0.0.1:${liveAuth.port}/api/projects/${encodeURIComponent(projectId)}/ledger/reconcile`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          ...(absLive ? { liveSchematicPath: absLive } : {}),
          ...(liveRegionName ? { liveRegionName } : {}),
        }),
      },
    );
    const text = await res.text();
    if (!res.ok) {
      console.log(text);
      process.exitCode = 1;
      return;
    }
    const parsed = JSON.parse(text) as {
      protectedHandEditPositions?: Vec3[];
      liveSiteDigest?: string;
      syncHeader?: { currentRevision?: number };
    };
    if (acceptLiveFlag && (parsed.protectedHandEditPositions?.length ?? 0) > 0) {
      const route = lockHandEdits ? "ledger/lock-hand-edits" : "ledger/accept-live";
      const lockRes = await fetch(
        `http://127.0.0.1:${liveAuth.port}/api/projects/${encodeURIComponent(projectId)}/${route}`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            ...(absLive ? { liveSchematicPath: absLive } : {}),
            ...(liveRegionName ? { liveRegionName } : {}),
            ...(parsed.syncHeader?.currentRevision !== undefined
              ? { expectedRevision: parsed.syncHeader.currentRevision }
              : {}),
            ...(parsed.liveSiteDigest ? { expectedLiveSiteDigest: parsed.liveSiteDigest } : {}),
            positions: parsed.protectedHandEditPositions,
            protectMode,
            ...(reason ? { reason } : {}),
          }),
        },
      );
      const lockJson = JSON.parse(await lockRes.text()) as unknown;
      console.log(JSON.stringify({ reconcile: parsed, handEditLocks: lockJson }, null, 2));
      if (!lockRes.ok) process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(parsed, null, 2));
    return;
  }

  const store = new ProjectStore({ homeDir: home, disableBrowserRender: true });
  try {
    const rec = await store.reconcileLiveSite({
      projectId,
      ...(absLive ? { liveSchematicPath: absLive } : {}),
      liveRegionName,
    });
    if (acceptLiveFlag && rec.protectedHandEditPositions.length > 0) {
      const accepted = await store.acceptLiveHandEdits({
        projectId,
        ...(absLive ? { liveSchematicPath: absLive } : {}),
        liveRegionName,
        expectedRevision: rec.syncHeader.currentRevision,
        expectedLiveSiteDigest: rec.liveSiteDigest,
        positions: rec.protectedHandEditPositions,
        protectMode,
        reason,
        actor: "cli_player",
      });
      console.log(JSON.stringify({ reconcile: rec, handEditLocks: accepted }, null, 2));
    } else {
      console.log(JSON.stringify(rec, null, 2));
    }
  } finally {
    await store.close();
  }
}

async function cmdExemplar(
  positionals: readonly string[],
  flags: Readonly<Record<string, string | boolean>>,
): Promise<void> {
  const sub = positionals[0] ?? "";
  if (sub === "confirm") {
    const projectId = (typeof flags.project === "string" ? flags.project.trim() : "") as ProjectId;
    const patchPath = typeof flags.patch === "string" ? path.resolve(flags.patch) : undefined;
    const patchSha256 = typeof flags["patch-sha256"] === "string" ? flags["patch-sha256"].trim() : undefined;
    if (!projectId || (!patchPath && !patchSha256)) {
      throw new Error(
        "Usage: renoblock exemplar confirm --project <proj_id> (--patch <patchPath> | --patch-sha256 <sha>) [--expected-revision <n>] [--exception-digest <sha>] [--note <text>] [--home <dir>] [--port <port>]",
      );
    }
    const expectedRevision =
      typeof flags["expected-revision"] === "string" ? Number(flags["expected-revision"]) : undefined;
    const expectedExceptionDigest =
      typeof flags["exception-digest"] === "string" ? flags["exception-digest"].trim() : undefined;
    const note = typeof flags.note === "string" ? flags.note : undefined;
    const home = getRenoblockHome(typeof flags.home === "string" ? flags.home : undefined);
    const portOverride = typeof flags.port === "string" ? Number(flags.port) : undefined;
    const liveAuth = await tryReadLiveCliPlayerAuth(home, portOverride);
    if (liveAuth) {
      const res = await fetch(
        `http://127.0.0.1:${liveAuth.port}/api/projects/${encodeURIComponent(projectId)}/exemplar/confirm`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Renoblock-Player-Secret": liveAuth.cliPlayerSecret,
          },
          body: JSON.stringify({
            ...(patchPath ? { patchPath } : {}),
            ...(patchSha256 ? { patchSha256 } : {}),
            ...(expectedRevision !== undefined && Number.isInteger(expectedRevision) ? { expectedRevision } : {}),
            ...(expectedExceptionDigest ? { expectedExceptionDigest } : {}),
            ...(note ? { note } : {}),
          }),
        },
      );
      console.log(await res.text());
      if (!res.ok) process.exitCode = 1;
      return;
    }
    const store = new ProjectStore({ homeDir: home, disableBrowserRender: true });
    try {
      const confirmed = await store.confirmExemplarPreview({
        projectId,
        patchPath,
        patchSha256,
        ...(expectedRevision !== undefined && Number.isInteger(expectedRevision) ? { expectedRevision } : {}),
        expectedExceptionDigest,
        note,
        actor: "cli_player",
      });
      console.log(JSON.stringify(confirmed, null, 2));
    } finally {
      await store.close();
    }
    return;
  }
  if (sub !== "preview") {
    throw new Error(
      "Usage: renoblock exemplar <preview|confirm> --project <proj_id> [--exemplar-bounds <x0,y0,z0,x1,y1,z1> --target-anchor <x,y,z> | --patch <patchPath>]",
    );
  }
  let body: Record<string, unknown> = {};
  if (typeof flags.file === "string") {
    body = JSON.parse(fs.readFileSync(path.resolve(flags.file), "utf8")) as Record<string, unknown>;
  } else if (typeof flags.json === "string") {
    body = JSON.parse(flags.json) as Record<string, unknown>;
  }
  const projectId = (
    typeof flags.project === "string" ? flags.project.trim() : String(body.projectId ?? "")
  ) as ProjectId;
  if (!projectId) {
    throw new Error("renoblock exemplar preview requires --project <proj_id>");
  }

  const exemplarBounds =
    flags["exemplar-bounds"] !== undefined
      ? parseBoundsArg(flags, "exemplar-bounds")
      : flags.bounds !== undefined
        ? parseBoundsArg(flags, "bounds")
        : (body.exemplarBounds as Bounds3 | undefined);
  const targetAnchor =
    typeof flags["target-anchor"] === "string"
      ? parseVec3Arg(flags["target-anchor"], "target-anchor")
      : typeof flags.anchor === "string"
        ? parseVec3Arg(flags.anchor, "anchor")
        : (body.targetAnchor as Vec3 | undefined);

  if (!exemplarBounds || !targetAnchor) {
    throw new Error("renoblock exemplar preview requires --exemplar-bounds and --target-anchor");
  }

  let transformD4 = body.transformD4 as TransformD4 | undefined;
  if (flags["rot-y"] !== undefined || flags["mirror-x"] !== undefined) {
    const rotY = typeof flags["rot-y"] === "string" ? Number(flags["rot-y"]) : 0;
    if (rotY !== 0 && rotY !== 90 && rotY !== 180 && rotY !== 270) {
      throw new Error(`Invalid --rot-y "${String(flags["rot-y"])}": expected 0|90|180|270`);
    }
    transformD4 = { rotY, mirrorX: flags["mirror-x"] === true };
  }

  const payload = {
    beforeSchematicPath:
      typeof flags.before === "string" ? path.resolve(flags.before) : (body.beforeSchematicPath as string | undefined),
    afterSchematicPath:
      typeof flags.after === "string" ? path.resolve(flags.after) : (body.afterSchematicPath as string | undefined),
    exemplarBounds,
    targetAnchor,
    doNotCopyBounds: parseBoundsListArg(flags["do-not-copy"], "do-not-copy") ?? (body.doNotCopyBounds as Bounds3[] | undefined),
    targetDoNotCopyBounds:
      parseBoundsListArg(flags["target-do-not-copy"], "target-do-not-copy") ??
      (body.targetDoNotCopyBounds as Bounds3[] | undefined),
    transformD4,
    keepNotes: body.keepNotes as string[] | undefined,
    changeNotes: body.changeNotes as string[] | undefined,
    avoidNotes: body.avoidNotes as string[] | undefined,
    groupId: typeof flags["group-id"] === "string" ? flags["group-id"] : (body.groupId as string | undefined),
  };

  const home = getRenoblockHome(typeof flags.home === "string" ? flags.home : undefined);
  const portOverride = typeof flags.port === "string" ? Number(flags.port) : undefined;
  const liveAuth = await tryReadLiveCliPlayerAuth(home, portOverride);
  if (liveAuth) {
    const res = await fetch(
      `http://127.0.0.1:${liveAuth.port}/api/projects/${encodeURIComponent(projectId)}/exemplar/preview`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Renoblock-Player-Secret": liveAuth.cliPlayerSecret,
        },
        body: JSON.stringify(payload),
      },
    );
    console.log(await res.text());
    if (!res.ok) process.exitCode = 1;
    return;
  }

  const store = new ProjectStore({ homeDir: home, disableBrowserRender: true });
  try {
    const preview = await store.previewExemplarTransfer({
      projectId,
      ...payload,
    });
    console.log(JSON.stringify(preview, null, 2));
  } finally {
    await store.close();
  }
}

async function cmdGametest(flags: Readonly<Record<string, string | boolean>>): Promise<void> {
  const projectId = (typeof flags.project === "string" ? flags.project.trim() : "") as ProjectId;
  const schematicPath = typeof flags.schematic === "string" ? flags.schematic : "";
  if (!projectId && !schematicPath) {
    throw new Error(
      "Usage: renoblock gametest (--project <proj_id> [--target current|base] | --schematic <file.litematic|.schem|.nbt> [--region <name>]) [--contract <jsonOrFile>] [--accept-mojang-eula] [--mirror auto|mojang|bmclapi]",
    );
  }
  const actionContract = parseContractArg(flags.contract);
  const expectPass =
    flags["expect-pass"] !== undefined ? parseBoolFlag(flags["expect-pass"], "expect-pass") : true;
  const expectedFailureMatch =
    typeof flags["expected-failure-match"] === "string" ? flags["expected-failure-match"] : undefined;
  const setupTicks = typeof flags["setup-ticks"] === "string" ? Number(flags["setup-ticks"]) : undefined;
  const maxTicks = typeof flags["max-ticks"] === "string" ? Number(flags["max-ticks"]) : undefined;
  const mirror = (typeof flags.mirror === "string" ? flags.mirror : "auto") as "auto" | "mojang" | "bmclapi";
  const acceptMojangEula = flags["accept-mojang-eula"] === true;
  const cleanupBatchDir = flags.cleanup === true;

  if (projectId) {
    const home = getRenoblockHome(typeof flags.home === "string" ? flags.home : undefined);
    const portOverride = typeof flags.port === "string" ? Number(flags.port) : undefined;
    const target = flags.target === "base" ? "base" : "current";
    const testId = typeof flags["test-id"] === "string" ? flags["test-id"] : undefined;
    const liveAuth = await tryReadLiveCliPlayerAuth(home, portOverride);
    if (liveAuth) {
      const res = await fetch(
        `http://127.0.0.1:${liveAuth.port}/api/projects/${encodeURIComponent(projectId)}/gametest`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Renoblock-Player-Secret": liveAuth.cliPlayerSecret,
          },
          body: JSON.stringify({
            target,
            ...(testId ? { testId } : {}),
            ...(actionContract ? { actionContract } : {}),
            expectPass,
            ...(expectedFailureMatch ? { expectedFailureMatch } : {}),
            ...(setupTicks !== undefined ? { setupTicks } : {}),
            ...(maxTicks !== undefined ? { maxTicks } : {}),
            acceptMojangEula,
            mirror,
            cleanupBatchDir,
          }),
        },
      );
      const text = await res.text();
      console.log(text);
      if (!res.ok) {
        process.exitCode = 1;
        return;
      }
      const parsed = JSON.parse(text) as { passed?: boolean };
      if (!parsed.passed) process.exitCode = 1;
      return;
    }

    const store = new ProjectStore({ homeDir: home, disableBrowserRender: true });
    try {
      const summary = await store.runProjectGameTest({
        projectId,
        actor: "cli_player",
        target,
        testId,
        actionContract,
        expectPass,
        expectedFailureMatch,
        setupTicks,
        maxTicks,
        acceptMojangEula,
        mirror,
        cleanupBatchDir,
        log: (m: string) => console.error(`[gametest] ${m}`),
      });
      console.log(JSON.stringify(summary, null, 2));
      if (!summary.passed) process.exitCode = 1;
    } finally {
      await store.close();
    }
    return;
  }

  const abs = path.resolve(schematicPath);
  const ir = await readBlueprint(new Uint8Array(fs.readFileSync(abs)), {
    fileName: path.basename(abs),
    regionName: typeof flags.region === "string" ? flags.region : undefined,
    requireSupportedDataVersion: true,
  });
  const testId =
    typeof flags["test-id"] === "string"
      ? flags["test-id"]
      : path.basename(abs, path.extname(abs)).toLowerCase().replace(/[^a-z0-9_]/g, "_") || "build";
  const workDir = path.resolve(
    typeof flags.workdir === "string" ? flags.workdir : path.join(getRenoblockHome(), "gametest_work"),
  );
  const summary = await runHeadlessGameTests({
    builds: [
      {
        testId,
        ir,
        expectPass,
        ...(expectedFailureMatch ? { expectedFailureMatch } : {}),
        ...(actionContract ? { actionContract } : {}),
      },
    ],
    workDir,
    setupTicks,
    maxTicks,
    acceptMojangEula,
    mirror,
    cleanupBatchDir,
    log: (m: string) => console.error(`[gametest] ${m}`),
  });
  console.log(JSON.stringify(summary, null, 2));
  if (!summary.passed) process.exitCode = 1;
}

function readCliPlayerAuth(
  home: string,
  portOverride?: number,
): { readonly port: number; readonly cliPlayerSecret: string } {
  const infoPath = getDaemonInfoPath(home);
  if (!fs.existsSync(infoPath)) {
    throw new Error(`Renoblock daemon is not running (missing ${infoPath}). Start it with \`renoblock start\`.`);
  }
  const raw = JSON.parse(fs.readFileSync(infoPath, "utf8")) as {
    port?: unknown;
    cliPlayerSecret?: unknown;
  };
  const port = portOverride ?? (typeof raw.port === "number" ? raw.port : DEFAULT_DAEMON_PORT);
  if (typeof raw.cliPlayerSecret !== "string" || raw.cliPlayerSecret.length === 0) {
    throw new Error(
      `daemon.json at ${infoPath} has no cliPlayerSecret. Restart the Renoblock daemon to generate a fresh player secret.`,
    );
  }
  return { port, cliPlayerSecret: raw.cliPlayerSecret };
}

function parseBoolFlag(raw: string | boolean | undefined, flagName: string): boolean {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const lc = raw.trim().toLowerCase();
    if (lc === "true" || lc === "1" || lc === "yes") return true;
    if (lc === "false" || lc === "0" || lc === "no") return false;
  }
  throw new Error(`Invalid boolean for --${flagName}: expected true|false`);
}

function parsePositiveIntFlag(raw: string | boolean | undefined, flagName: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) {
    throw new Error(`CLI_INVALID_INTEGER: --${flagName} must be a positive integer, got "${String(raw)}"`);
  }
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`CLI_INVALID_INTEGER: --${flagName} must be a positive integer >= 1, got "${raw}"`);
  }
  return parsed;
}

/** Authenticated player-only CLI command (`renoblock player <group-decide|approve|configure|global-settings>`, P0-08 / P1-05). */
async function cmdPlayer(
  positionals: readonly string[],
  flags: Readonly<Record<string, string | boolean>>,
): Promise<void> {
  const sub = positionals[0] ?? "";
  const home = getRenoblockHome(typeof flags.home === "string" ? flags.home : undefined);
  const portOverride = typeof flags.port === "string" ? Number(flags.port) : undefined;
  const { port, cliPlayerSecret } = readCliPlayerAuth(home, portOverride);
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Renoblock-Player-Secret": cliPlayerSecret,
  };

  if (sub === "global-settings") {
    if (flags["allow-ai-blueprint-text-read"] !== undefined) {
      const allow = parseBoolFlag(flags["allow-ai-blueprint-text-read"], "allow-ai-blueprint-text-read");
      const res = await fetch(`${baseUrl}/api/settings/global`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ allowAiBlueprintTextRead: allow }),
      });
      const text = await res.text();
      console.log(text);
      if (!res.ok) process.exitCode = 1;
      return;
    }
    const res = await fetch(`${baseUrl}/api/settings/global`, { method: "GET" });
    const text = await res.text();
    console.log(text);
    if (!res.ok) process.exitCode = 1;
    return;
  }

  const projectId = typeof flags.project === "string" ? flags.project.trim() : "";
  if (!projectId) {
    throw new Error(
      `Usage: renoblock player <group-decide|approve|configure|global-settings> --project <proj_id> ...`,
    );
  }
  const expectedRevision =
    typeof flags["expected-revision"] === "string" ? Number(flags["expected-revision"]) : undefined;

  if (sub === "group-decide") {
    const groupId = typeof flags.group === "string" ? flags.group : undefined;
    const enabledGroups =
      typeof flags["enabled-groups"] === "string"
        ? flags["enabled-groups"]
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
    const decision = typeof flags.decision === "string" ? flags.decision : undefined;
    const permanentReject =
      flags["permanent-reject"] === true || decision === "permanently_rejected";
    const restoreRejected = flags.restore === true || flags["restore-rejected"] === true;
    const reason = typeof flags.reason === "string" ? flags.reason : undefined;
    const payload: Record<string, unknown> = {
      ...(groupId ? { groupId } : {}),
      ...(enabledGroups ? { enabledGroupIds: enabledGroups } : {}),
      ...(decision ? { decision } : {}),
      ...(permanentReject ? { permanentReject: true } : {}),
      ...(restoreRejected ? { restoreRejected: true } : {}),
      ...(reason ? { reason } : {}),
      ...(expectedRevision !== undefined && Number.isInteger(expectedRevision) ? { expectedRevision } : {}),
    };
    const res = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(projectId)}/groups/toggle`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    console.log(await res.text());
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (sub === "approve") {
    const planId = typeof flags.plan === "string" ? flags.plan.trim() : "";
    const note =
      typeof flags.note === "string"
        ? flags.note
        : typeof flags.feedback === "string"
          ? flags.feedback
          : undefined;
    if (planId) {
      const res = await fetch(
        `${baseUrl}/api/projects/${encodeURIComponent(projectId)}/plans/${encodeURIComponent(planId)}/decide`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ decision: "approved", ...(note ? { feedback: note } : {}) }),
        },
      );
      console.log(await res.text());
      if (!res.ok) process.exitCode = 1;
      return;
    }
    const res = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(projectId)}/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        ...(expectedRevision !== undefined && Number.isInteger(expectedRevision) ? { expectedRevision } : {}),
        ...(note ? { note } : {}),
      }),
    });
    console.log(await res.text());
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (sub === "configure") {
    let patch: Record<string, unknown> = {};
    if (typeof flags.file === "string") {
      patch = JSON.parse(fs.readFileSync(path.resolve(flags.file), "utf8")) as Record<string, unknown>;
    } else if (typeof flags.json === "string") {
      patch = JSON.parse(flags.json) as Record<string, unknown>;
    }
    if (flags["require-approval"] !== undefined) {
      patch.requireWebUiApproval = parseBoolFlag(flags["require-approval"], "require-approval");
    }
    if (typeof flags.profile === "string") {
      patch.buildProfile = flags.profile;
    }
    if (typeof flags["max-expand"] === "string") {
      patch.maxExpandBlocks = flags["max-expand"] === "null" ? null : Number(flags["max-expand"]);
    }
    if (typeof flags["edge-policy"] === "string") {
      patch.edgePolicy = flags["edge-policy"];
    }
    if (expectedRevision !== undefined && Number.isInteger(expectedRevision)) {
      patch.expectedRevision = expectedRevision;
    }
    const res = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(projectId)}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify(patch),
    });
    console.log(await res.text());
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (sub === "exemplar-confirm") {
    const patchPath = typeof flags.patch === "string" ? path.resolve(flags.patch) : undefined;
    const patchSha256 = typeof flags["patch-sha256"] === "string" ? flags["patch-sha256"].trim() : undefined;
    if (!patchPath && !patchSha256) {
      throw new Error(
        "Usage: renoblock player exemplar-confirm --project <proj_id> (--patch <patchPath> | --patch-sha256 <sha>) [--expected-revision <n>] [--exception-digest <sha>] [--note <text>]",
      );
    }
    const expectedExceptionDigest =
      typeof flags["exception-digest"] === "string" ? flags["exception-digest"].trim() : undefined;
    const note = typeof flags.note === "string" ? flags.note : undefined;
    const res = await fetch(
      `${baseUrl}/api/projects/${encodeURIComponent(projectId)}/exemplar/confirm`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          ...(patchPath ? { patchPath } : {}),
          ...(patchSha256 ? { patchSha256 } : {}),
          ...(expectedRevision !== undefined && Number.isInteger(expectedRevision) ? { expectedRevision } : {}),
          ...(expectedExceptionDigest ? { expectedExceptionDigest } : {}),
          ...(note ? { note } : {}),
        }),
      },
    );
    console.log(await res.text());
    if (!res.ok) process.exitCode = 1;
    return;
  }

  throw new Error(
    `Unknown player subcommand "${sub}". Expected one of: group-decide | approve | configure | global-settings | exemplar-confirm`,
  );
}

async function main(): Promise<void> {
  const { cmd, positionals, flags } = parseArgs(process.argv.slice(2));
  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }
  if (cmd === "start") return await cmdStart(flags);
  if (cmd === "stop") return await cmdStop(flags);
  if (cmd === "status") return await cmdStatus(flags);
  if (cmd === "setup") return await cmdSetup(flags);
  if (cmd === "call") return await cmdCall(positionals, flags);
  if (cmd === "player") return await cmdPlayer(positionals, flags);
  if (cmd === "world") return await cmdWorld(positionals, flags);
  if (cmd === "compare") return await cmdCompare(positionals, flags);
  if (cmd === "ledger") return await cmdLedger(positionals, flags);
  if (cmd === "exemplar") return await cmdExemplar(positionals, flags);
  if (cmd === "gametest") return await cmdGametest(flags);
  throw new Error(`Unknown command "${cmd}". Run \`renoblock --help\` for usage.`);
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
