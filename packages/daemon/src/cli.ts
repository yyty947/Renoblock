#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { readLitematic } from "@renoblock/io";
import type { AssetMirrorMode } from "@renoblock/render";
import { runHeadlessGameTests } from "./gametest.js";
import { DAEMON_VERSION, RenoblockDaemonServer } from "./http-server.js";
import { DEFAULT_DAEMON_PORT, getDaemonInfoPath, getRenoblockHome, readDaemonInfo } from "./paths.js";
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
  renoblock player <group-decide|approve|configure|global-settings> [--project <proj_id>] [--home <dir>] [--port 19417]
  renoblock gametest --schematic <file.litematic> [--region <name>] [--test-id <id>] [--accept-mojang-eula] [--mirror auto|mojang|bmclapi] [--workdir <dir>]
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

async function cmdGametest(flags: Readonly<Record<string, string | boolean>>): Promise<void> {
  const schematicPath = typeof flags.schematic === "string" ? flags.schematic : "";
  if (!schematicPath) {
    throw new Error("Usage: renoblock gametest --schematic <file.litematic> [--region <name>] [--accept-mojang-eula] [--mirror auto|mojang|bmclapi]");
  }
  const abs = path.resolve(schematicPath);
  const ir = await readLitematic(new Uint8Array(fs.readFileSync(abs)), {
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
  const mirror = (typeof flags.mirror === "string" ? flags.mirror : "auto") as "auto" | "mojang" | "bmclapi";
  const summary = await runHeadlessGameTests({
    builds: [{ testId, ir, expectPass: true }],
    workDir,
    acceptMojangEula: flags["accept-mojang-eula"] === true,
    mirror,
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

  throw new Error(
    `Unknown player subcommand "${sub}". Expected one of: group-decide | approve | configure | global-settings`,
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
  if (cmd === "gametest") return await cmdGametest(flags);
  throw new Error(`Unknown command "${cmd}". Run \`renoblock --help\` for usage.`);
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
