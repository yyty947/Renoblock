import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveSkillsRootDir } from "./guides.js";
import { atomicWriteText, DEFAULT_DAEMON_PORT } from "./paths.js";

export type SupportedHostId = "agy" | "claude-code" | "codex" | "opencode" | "pi" | "dsh";

export const SUPPORTED_HOSTS: readonly SupportedHostId[] = [
  "agy",
  "claude-code",
  "codex",
  "opencode",
  "pi",
  "dsh",
];

export interface HostSetupPlan {
  readonly host: SupportedHostId;
  readonly mcpUrl: string;
  readonly configPath: string;
  readonly configFormat: "json" | "toml";
  readonly skillTargetDir: string;
  readonly snippet: string;
  readonly notes: string;
}

export interface HostSetupApplyResult {
  readonly host: SupportedHostId;
  readonly mcpUrl: string;
  readonly configPath: string;
  readonly backupPath?: string;
  readonly skillTargetDir: string;
  readonly copiedSkillFiles: readonly string[];
}

export function buildHostMcpUrl(host: SupportedHostId, port = DEFAULT_DAEMON_PORT): string {
  const base = `http://127.0.0.1:${port}/mcp?client=${host}`;
  if (host === "opencode") return `${base}&images=path`;
  if (host === "dsh") return `${base}&layout=grid`;
  return base;
}

export function buildCopyPasteAiPrompt(port = DEFAULT_DAEMON_PORT): string {
  return [
    `请帮我把本地 Renoblock HTTP MCP 服务接入当前环境（无需安装额外依赖）：`,
    `- MCP URL: http://127.0.0.1:${port}/mcp（若你是 OpenCode 请加 &images=path；若你是 DeepSeek Harness 请加 &layout=grid）`,
    `- 连接成功后先调用 projects(action="list") 确认已连通，再读取 get_guide(topic="api_cheatsheet")。`,
    `- 如需在工作区写翻新脚本，请直接编辑 ./renoblock_<projectId>.mjs 再传 scriptPath 调用 script_apply。`,
    `- 若未启动守护进程，请提醒我先运行 renoblock start。`,
  ].join("\n");
}

export function getHostSetupPlan(
  host: SupportedHostId,
  opts: { readonly port?: number; readonly configRoot?: string } = {},
): HostSetupPlan {
  const port = opts.port ?? DEFAULT_DAEMON_PORT;
  const home = opts.configRoot ? path.resolve(opts.configRoot) : os.homedir();
  const mcpUrl = buildHostMcpUrl(host, port);

  if (host === "agy") {
    const configPath = path.join(home, ".gemini", "config", "mcp_config.json");
    const skillTargetDir = path.join(home, ".agents", "skills", "renoblock");
    return {
      host,
      mcpUrl,
      configPath,
      configFormat: "json",
      skillTargetDir,
      snippet: JSON.stringify({ mcpServers: { renoblock: { url: mcpUrl } } }, null, 2),
      notes: "Antigravity Desktop / CLI native loopback HTTP MCP (4x 1280x960 separate SSAA images).",
    };
  }

  if (host === "claude-code") {
    const configPath = path.join(home, ".claude.json");
    const skillTargetDir = path.join(home, ".claude", "skills", "renoblock");
    return {
      host,
      mcpUrl,
      configPath,
      configFormat: "json",
      skillTargetDir,
      snippet: JSON.stringify({ mcpServers: { renoblock: { type: "http", url: mcpUrl } } }, null, 2),
      notes: "Claude Code native HTTP MCP (or run `claude mcp add --transport http renoblock " + mcpUrl + "`).",
    };
  }

  if (host === "codex") {
    const configPath = path.join(home, ".codex", "config.toml");
    const skillTargetDir = path.join(home, ".codex", "skills", "renoblock");
    return {
      host,
      mcpUrl,
      configPath,
      configFormat: "toml",
      skillTargetDir,
      snippet: `[mcp_servers.renoblock]\nurl = "${mcpUrl}"\n`,
      notes: "Codex CLI / Desktop Streamable HTTP MCP config.",
    };
  }

  if (host === "opencode") {
    const configPath = path.join(home, ".config", "opencode", "opencode.json");
    const skillTargetDir = path.join(home, ".config", "opencode", "skills", "renoblock");
    return {
      host,
      mcpUrl,
      configPath,
      configFormat: "json",
      skillTargetDir,
      snippet: JSON.stringify({ mcp: { renoblock: { type: "remote", url: mcpUrl, enabled: true } } }, null, 2),
      notes: "OpenCode Desktop/CLI remote MCP with `images=path` (avoids inline image-drop issues).",
    };
  }

  if (host === "pi") {
    const configPath = path.join(home, ".pi", "agent", "mcp.json");
    const skillTargetDir = path.join(home, ".agents", "skills", "renoblock");
    return {
      host,
      mcpUrl,
      configPath,
      configFormat: "json",
      skillTargetDir,
      snippet: JSON.stringify({ mcpServers: { renoblock: { type: "http", url: mcpUrl } } }, null, 2),
      notes: "PI agent HTTP MCP + shared ~/.agents/skills/renoblock.",
    };
  }

  // dsh (DeepSeek Harness)
  const configPath = path.join(home, ".agents", "mcp.json");
  const skillTargetDir = path.join(home, ".agents", "skills", "renoblock");
  return {
    host: "dsh",
    mcpUrl,
    configPath,
    configFormat: "json",
    skillTargetDir,
    snippet: JSON.stringify({ mcpServers: { renoblock: { type: "http", url: mcpUrl } } }, null, 2),
    notes: "DeepSeek Harness standard MCP with `layout=grid` (single <=350 KiB 1080p JPEG avoids base64 stack limits).",
  };
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function mergeJsonConfig(existingText: string | null, host: SupportedHostId, mcpUrl: string): string {
  let root: Record<string, unknown> = {};
  if (existingText && existingText.trim().length > 0) {
    const parsed = JSON.parse(stripBom(existingText)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Existing JSON config is not a JSON object");
    }
    root = { ...(parsed as Record<string, unknown>) };
  }

  if (host === "opencode") {
    const prevMcp =
      root.mcp && typeof root.mcp === "object" && !Array.isArray(root.mcp)
        ? (root.mcp as Record<string, unknown>)
        : {};
    root.mcp = {
      ...prevMcp,
      renoblock: { type: "remote", url: mcpUrl, enabled: true },
    };
  } else {
    const prevServers =
      root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
        ? (root.mcpServers as Record<string, unknown>)
        : {};
    const entry = host === "agy" ? { url: mcpUrl } : { type: "http", url: mcpUrl };
    root.mcpServers = {
      ...prevServers,
      renoblock: entry,
    };
  }
  return `${JSON.stringify(root, null, 2)}\n`;
}

function mergeCodexToml(existingText: string | null, mcpUrl: string): string {
  const clean = existingText ? stripBom(existingText) : "";
  const sectionBlock = `[mcp_servers.renoblock]\nurl = "${mcpUrl}"\n`;
  const sectionRe = /^\[mcp_servers\.renoblock\]\r?\n(?:(?!\[).*(?:\r?\n|$))*/m;
  if (sectionRe.test(clean)) {
    const replaced = clean.replace(sectionRe, sectionBlock);
    return replaced.endsWith("\n") ? replaced : `${replaced}\n`;
  }
  const trimmed = clean.trimEnd();
  if (!trimmed) return sectionBlock;
  return `${trimmed}\n\n${sectionBlock}`;
}

function copyDirectoryRecursive(srcDir: string, dstDir: string, outFiles: string[]): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirectoryRecursive(srcPath, dstPath, outFiles);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
      outFiles.push(dstPath);
    }
  }
}

/**
 * Applies host MCP config (UTF-8 without BOM + `.bak` backup before modifying existing file)
 * and copies `skills/renoblock/` (SKILL.md + 4 craft guides) into the host's skills directory.
 */
export async function applyHostSetup(
  host: SupportedHostId,
  opts: { readonly port?: number; readonly configRoot?: string } = {},
): Promise<HostSetupApplyResult> {
  const plan = getHostSetupPlan(host, opts);
  let backupPath: string | undefined;
  let existingText: string | null = null;

  if (fs.existsSync(plan.configPath)) {
    existingText = fs.readFileSync(plan.configPath, "utf8");
    backupPath = `${plan.configPath}.bak`;
    fs.copyFileSync(plan.configPath, backupPath);
  }

  const nextContent =
    plan.configFormat === "toml"
      ? mergeCodexToml(existingText, plan.mcpUrl)
      : mergeJsonConfig(existingText, host, plan.mcpUrl);
  await atomicWriteText(plan.configPath, nextContent);

  const copiedSkillFiles: string[] = [];
  const skillsSrc = resolveSkillsRootDir();
  if (fs.existsSync(skillsSrc)) {
    copyDirectoryRecursive(skillsSrc, plan.skillTargetDir, copiedSkillFiles);
  }

  return {
    host,
    mcpUrl: plan.mcpUrl,
    configPath: plan.configPath,
    ...(backupPath ? { backupPath } : {}),
    skillTargetDir: plan.skillTargetDir,
    copiedSkillFiles,
  };
}
