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
      notes: "Antigravity 桌面端 / 命令行原生回环接入，支持 4 张独立高清抗锯齿多视角视图。",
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
      notes: "Claude Code 原生 HTTP 接入（也可直接运行 `claude mcp add --transport http renoblock " + mcpUrl + "`）。",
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
      notes: "Codex 命令行 / 桌面端标准 HTTP MCP 配置。",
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
      notes: "OpenCode 桌面端 / 命令行远程接入，默认使用磁盘路径传图以避免内联图片丢失。",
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
      notes: "PI 代理 HTTP 接入，复用共享的 ~/.agents/skills/renoblock 技能指南。",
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
    notes: "DeepSeek 助手标准接入，默认输出单张高清四宫格拼图以兼顾响应速度与稳定性。",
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

export const EXPECTED_CRAFT_GUIDES: readonly string[] = [
  "aesthetics.md",
  "anti_ai_slop.md",
  "palette_and_light.md",
  "roof_and_openings.md",
  "survival_rules.md",
];

function copyDirectoryRecursive(srcDir: string, dstDir: string, outFiles: string[]): void {
  fs.mkdirSync(dstDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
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
 * and copies `skills/renoblock/` (SKILL.md + all 5 craft guides: aesthetics, anti_ai_slop,
 * roof_and_openings, palette_and_light, survival_rules) into the host's skills directory.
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
  if (!fs.existsSync(path.join(skillsSrc, "SKILL.md"))) {
    throw new Error(`Skills bundle not found at ${skillsSrc} (missing SKILL.md)`);
  }
  const refsDir = path.join(skillsSrc, "references");
  for (const guideFile of EXPECTED_CRAFT_GUIDES) {
    const expectedPath = path.join(refsDir, guideFile);
    if (!fs.existsSync(expectedPath)) {
      throw new Error(`Skills bundle at ${skillsSrc} is missing required craft guide: references/${guideFile}`);
    }
  }
  copyDirectoryRecursive(skillsSrc, plan.skillTargetDir, copiedSkillFiles);

  return {
    host,
    mcpUrl: plan.mcpUrl,
    configPath: plan.configPath,
    ...(backupPath ? { backupPath } : {}),
    skillTargetDir: plan.skillTargetDir,
    copiedSkillFiles,
  };
}
