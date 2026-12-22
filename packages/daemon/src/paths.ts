import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isValidProjectId, type ProjectId } from "@renoblock/contracts";
import { renameFileWithRetry } from "@renoblock/render";

export const DEFAULT_DAEMON_HOST = "127.0.0.1";
export const DEFAULT_DAEMON_PORT = 19417;
export const MAX_EMBEDDED_SCHEMATIC_BYTES = 16 * 1024 * 1024; // 16 MiB (D-20)

export interface DaemonRuntimeInfo {
  readonly pid: number;
  readonly host: string;
  readonly port: number;
  readonly startedAtIso: string;
  readonly version: string;
  readonly shutdownSecret: string;
}

export function getRenoblockHome(overrideHome?: string): string {
  const explicit = overrideHome ?? process.env.RENOBLOCK_HOME;
  if (explicit && explicit.trim().length > 0) return path.resolve(explicit);
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "Renoblock");
  }
  const xdg = process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share");
  return path.join(xdg, "renoblock");
}

export function getDaemonInfoPath(home: string): string {
  return path.join(home, "daemon.json");
}

export function getProjectsRoot(home: string): string {
  return path.join(home, "projects");
}

export function getGlobalPacksConfigPath(home: string): string {
  return path.join(home, "global-packs.json");
}

export function getGlobalPacksDir(home: string): string {
  return path.join(home, "packs");
}

export function getProjectDir(home: string, projectId: ProjectId): string {
  if (!isValidProjectId(projectId)) {
    throw new Error(`Invalid projectId "${projectId}": expected ASCII slug matching proj_<8hex>`);
  }
  return path.join(getProjectsRoot(home), projectId);
}

export function allocateProjectId(home: string): ProjectId {
  const root = getProjectsRoot(home);
  for (let attempt = 0; attempt < 32; attempt++) {
    const candidate = `proj_${crypto.randomBytes(4).toString("hex")}`;
    if (!fs.existsSync(path.join(root, candidate))) return candidate;
  }
  throw new Error("Failed to allocate unique projectId after 32 attempts");
}

export function assertPathInside(rootDir: string, targetPath: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path traversal rejected: "${targetPath}" escapes "${resolvedRoot}"`);
  }
  return resolvedTarget;
}

export async function atomicWriteBytes(filePath: string, bytes: Uint8Array): Promise<void> {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp_${process.pid}_${crypto.randomBytes(3).toString("hex")}`;
  fs.writeFileSync(tmpPath, bytes);
  try {
    await renameFileWithRetry(tmpPath, filePath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

export async function atomicWriteText(filePath: string, text: string): Promise<void> {
  await atomicWriteBytes(filePath, new TextEncoder().encode(text));
}

export async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  await atomicWriteText(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export function readDaemonInfo(home: string): DaemonRuntimeInfo | null {
  const infoPath = getDaemonInfoPath(home);
  if (!fs.existsSync(infoPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(infoPath, "utf8")) as Partial<DaemonRuntimeInfo>;
    if (
      typeof raw.pid === "number" &&
      typeof raw.host === "string" &&
      typeof raw.port === "number" &&
      typeof raw.shutdownSecret === "string"
    ) {
      return {
        pid: raw.pid,
        host: raw.host,
        port: raw.port,
        startedAtIso: typeof raw.startedAtIso === "string" ? raw.startedAtIso : "",
        version: typeof raw.version === "string" ? raw.version : "0.0.1",
        shutdownSecret: raw.shutdownSecret,
      };
    }
    return null;
  } catch {
    return null;
  }
}
