import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type {
  BlueprintFormat,
  Bounds3,
  BuildProfile,
  ChunkCoord,
  ChunkScopeMode,
  DimensionId,
  GroupToggleState,
  ProjectEdgePolicy,
  ProjectId,
  SurvivalPaletteFilter,
  TransformD4,
  Vec3,
  WorldMapRenderMode,
  WorldMapZoomLevel,
  ZoneIntentRule,
} from "@renoblock/contracts";
import type { RegionCoord } from "@renoblock/io";
import type { AssetMirrorMode } from "@renoblock/render";
import { ConflictRevisionStaleError } from "./concurrency.js";
import type { RedstoneActionContract } from "./gametest.js";
import { createRenoblockMcpServer, resolveMcpRequestContext } from "./mcp-server.js";
import { pickNativeFolderDialog } from "./native-dialog.js";
import {
  assertPathInside,
  atomicWriteJson,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  getDaemonInfoPath,
  getProjectDir,
  type DaemonRuntimeInfo,
} from "./paths.js";
import {
  ExportFormatLossyBlockedError,
  ProjectStore,
  ScopeEraseHasUncommittedError,
  type HandEditProtectMode,
} from "./project-store.js";
import { buildCopyPasteAiPrompt, getHostSetupPlan, SUPPORTED_HOSTS } from "./setup.js";
import { TileRequestCancelledError } from "./world-tile-pool.js";

export const DAEMON_VERSION = "0.1.0-alpha.1";
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB JSON cap
const MAX_SCHEMATIC_UPLOAD_BYTES = 16 * 1024 * 1024; // 16 MiB D-20 embedded_schematic cap
const MAX_PACK_UPLOAD_BYTES = 64 * 1024 * 1024; // 64 MiB resource pack cap

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

class PayloadTooLargeError extends Error {
  readonly statusCode = 413 as const;
  constructor(maxBytes: number) {
    super(`Request payload exceeded ${(maxBytes / (1024 * 1024)).toFixed(1)} MiB limit`);
  }
}

export interface RenoblockDaemonOptions {
  readonly homeDir: string;
  readonly host?: string;
  readonly port?: number;
  readonly vanillaCacheDir?: string;
  readonly webDistDir?: string;
  readonly devOrigin?: string;
  readonly writeDaemonInfo?: boolean;
  readonly disableBrowserRender?: boolean;
  readonly onShutdownRequested?: () => void;
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  if (res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  const clHeader = req.headers["content-length"];
  if (typeof clHeader === "string") {
    const declared = Number(clHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      // Drain incoming stream cleanly before rejecting with 413 so browser gets a clean JSON error (never ERR_CONNECTION_RESET)
      req.resume();
      throw new PayloadTooLargeError(maxBytes);
    }
  }
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let exceeded = false;
    req.on("data", (chunk: Buffer) => {
      if (exceeded) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        exceeded = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (exceeded) {
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
      resolve(new Uint8Array(Buffer.concat(chunks)));
    });
    req.on("error", reject);
  });
}

function decodeHeaderFilename(raw: string | string[] | undefined, fallback: string): string {
  const s = Array.isArray(raw) ? raw[0] : raw;
  if (!s) return fallback;
  try {
    return decodeURIComponent(s).trim() || fallback;
  } catch {
    return s.trim() || fallback;
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_JSON_BODY_BYTES) {
        reject(new Error(`Request body exceeded ${MAX_JSON_BODY_BYTES} byte cap`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
    req.on("error", reject);
  });
}

function buildFallbackStatusHtml(port: number, version: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Renoblock Daemon (${port})</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #14171c; color: #e6ebf2; margin: 40px auto; max-width: 720px; line-height: 1.6; padding: 0 20px; }
    code, pre { background: #1f242d; padding: 2px 6px; border-radius: 4px; color: #8ad8ff; }
    pre { padding: 12px 16px; overflow-x: auto; }
    .badge { display: inline-block; background: #1f6f43; color: #d8ffe9; padding: 2px 10px; border-radius: 999px; font-size: 13px; }
  </style>
</head>
<body>
  <h1>Renoblock Local Daemon <span class="badge">v${version} · Running</span></h1>
  <p>Stateless HTTP MCP endpoint is live at <code>http://127.0.0.1:${port}/mcp</code>.</p>
  <p>The full 3D React/WebGL2 workbench (<code>packages/web</code>) will be served from this address in Slice 3.</p>
  <pre>{
  "mcpServers": {
    "renoblock": {
      "url": "http://127.0.0.1:${port}/mcp?client=agy"
    }
  }
}</pre>
  <p>Health check: <a href="/health" style="color:#8ad8ff">/health</a> · Projects API: <a href="/api/projects" style="color:#8ad8ff">/api/projects</a></p>
</body>
</html>`;
}

export class RenoblockDaemonServer {
  readonly store: ProjectStore;
  readonly host: string;
  readonly requestedPort: number;
  readonly csrfToken: string;
  readonly shutdownSecret: string;
  readonly cliPlayerSecret: string;
  readonly startedAtIso: string;
  private readonly webDistDir?: string;
  private readonly devOrigin?: string;
  private readonly writeDaemonInfoFlag: boolean;
  private readonly onShutdownRequested?: () => void;
  private server: http.Server | null = null;
  private actualPort = 0;

  constructor(opts: RenoblockDaemonOptions) {
    this.host = opts.host ?? DEFAULT_DAEMON_HOST;
    if (this.host !== "127.0.0.1" && this.host !== "localhost") {
      throw new Error(`Security guardrail (D-20): daemon must bind strictly to 127.0.0.1, refusing "${this.host}"`);
    }
    this.requestedPort = opts.port ?? DEFAULT_DAEMON_PORT;
    this.webDistDir = opts.webDistDir ? path.resolve(opts.webDistDir) : undefined;
    this.devOrigin = opts.devOrigin ?? process.env.RENOBLOCK_DEV_ORIGIN;
    this.writeDaemonInfoFlag = opts.writeDaemonInfo ?? true;
    this.onShutdownRequested = opts.onShutdownRequested;
    this.csrfToken = crypto.randomBytes(24).toString("hex");
    this.shutdownSecret = crypto.randomBytes(24).toString("hex");
    this.cliPlayerSecret = crypto.randomBytes(24).toString("hex");
    this.startedAtIso = new Date().toISOString();
    this.store = new ProjectStore({
      homeDir: opts.homeDir,
      vanillaCacheDir: opts.vanillaCacheDir,
      disableBrowserRender: opts.disableBrowserRender,
    });
  }

  get port(): number {
    return this.actualPort;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.actualPort}`;
  }

  /**
   * 8-line local Host + Origin security guard (D-20 / CVE-2025-66414):
   * Blocks DNS rebinding and cross-site browser CSRF without requiring manual Bearer token configs.
   */
  private isAllowedHostAndOrigin(req: IncomingMessage): { ok: true } | { ok: false; reason: string } {
    const allowedHosts = new Set([
      `127.0.0.1:${this.actualPort}`,
      `localhost:${this.actualPort}`,
      "127.0.0.1",
      "localhost",
    ]);
    const hostHeader = (req.headers.host ?? "").trim().toLowerCase();
    if (!hostHeader || !allowedHosts.has(hostHeader)) {
      return { ok: false, reason: `Disallowed Host header "${hostHeader}"` };
    }
    const originHeader = req.headers.origin?.trim();
    if (originHeader) {
      const allowedOrigins = new Set([
        `http://127.0.0.1:${this.actualPort}`,
        `http://localhost:${this.actualPort}`,
        ...(this.devOrigin ? [this.devOrigin] : []),
      ]);
      if (!allowedOrigins.has(originHeader)) {
        return { ok: false, reason: `Disallowed Origin header "${originHeader}"` };
      }
    }
    return { ok: true };
  }

  private hasValidCsrf(req: IncomingMessage): boolean {
    const token = req.headers["x-renoblock-csrf"];
    return typeof token === "string" && token === this.csrfToken;
  }

  private hasValidCliPlayerSecret(req: IncomingMessage): boolean {
    const secret = req.headers["x-renoblock-player-secret"];
    if (typeof secret !== "string" || secret.length === 0) return false;
    const a = Buffer.from(secret, "utf8");
    const b = Buffer.from(this.cliPlayerSecret, "utf8");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  private resolveApiActor(req: IncomingMessage): "webui" | "cli_player" | null {
    if (this.hasValidCliPlayerSecret(req)) return "cli_player";
    if (this.hasValidCsrf(req)) return "webui";
    return null;
  }

  async start(): Promise<DaemonRuntimeInfo> {
    if (this.server) {
      return {
        pid: process.pid,
        host: this.host,
        port: this.actualPort,
        startedAtIso: this.startedAtIso,
        version: DAEMON_VERSION,
        shutdownSecret: this.shutdownSecret,
      };
    }

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        sendJson(res, 500, { error: "INTERNAL_ERROR", message });
      });
    });

    await new Promise<void>((resolve, reject) => {
      const srv = this.server!;
      srv.once("error", reject);
      srv.listen(this.requestedPort, "127.0.0.1", () => {
        srv.off("error", reject);
        const addr = srv.address() as AddressInfo;
        this.actualPort = addr.port;
        resolve();
      });
    });

    const info: DaemonRuntimeInfo = {
      pid: process.pid,
      host: "127.0.0.1",
      port: this.actualPort,
      startedAtIso: this.startedAtIso,
      version: DAEMON_VERSION,
      shutdownSecret: this.shutdownSecret,
    };

    if (this.writeDaemonInfoFlag) {
      await atomicWriteJson(getDaemonInfoPath(this.store.homeDir), {
        ...info,
        cliPlayerSecret: this.cliPlayerSecret,
      });
    }
    return info;
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    if (srv) {
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
        srv.closeAllConnections?.();
      });
    }
    await this.store.close();
    if (this.writeDaemonInfoFlag) {
      const infoPath = getDaemonInfoPath(this.store.homeDir);
      try {
        if (fs.existsSync(infoPath)) {
          const parsed = JSON.parse(fs.readFileSync(infoPath, "utf8")) as Partial<DaemonRuntimeInfo>;
          if (parsed.pid === process.pid) {
            fs.rmSync(infoPath, { force: true });
          }
        }
      } catch {
        // ignore cleanup error
      }
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const guard = this.isAllowedHostAndOrigin(req);
    if (!guard.ok) {
      sendJson(res, 403, { error: "FORBIDDEN", message: guard.reason });
      return;
    }

    // Optional CORS reflection solely for explicitly allowed Origin (e.g. Vite dev server)
    if (req.headers.origin) {
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Renoblock-Csrf, Accept, Mcp-Session-Id");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, DELETE, OPTIONS");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.actualPort}`);
    const pathname = url.pathname;
    const method = (req.method ?? "GET").toUpperCase();

    // 1. Health endpoint
    if (pathname === "/health" && method === "GET") {
      const assets = this.store.getVanillaAssetsStatus();
      sendJson(res, 200, {
        ok: true,
        name: "renoblock-daemon",
        version: DAEMON_VERSION,
        pid: process.pid,
        host: "127.0.0.1",
        port: this.actualPort,
        startedAtIso: this.startedAtIso,
        projectCount: this.store.listProjects().length,
        vanillaAssetsCached: assets.cached,
      });
      return;
    }

    // 2. Stateless Streamable HTTP MCP endpoint (/mcp?client=<h>&images=inline|path&layout=separate|grid)
    if (pathname === "/mcp") {
      await this.handleMcpRequest(req, res, url);
      return;
    }

    // 3. WebUI bootstrap & SSE (NEVER exposes cliPlayerSecret or shutdownSecret!)
    if (pathname === "/api/bootstrap" && method === "GET") {
      sendJson(res, 200, {
        version: DAEMON_VERSION,
        port: this.actualPort,
        csrfToken: this.csrfToken,
        vanillaAssets: this.store.getVanillaAssetsStatus(),
        activeClients: this.store.events.getActiveClients(),
        globalPacks: this.store.listGlobalPacks(),
        globalSettings: this.store.getGlobalSettings(),
        aiBusyByProject: this.store.getAllAiBusyStates(),
        pendingWorldWriteBacks: this.store.scanAllPendingWorldWriteBacks(),
        projects: this.store.listProjects(),
      });
      return;
    }

    if (pathname === "/api/events" && method === "GET") {
      req.socket.setTimeout(0);
      this.store.events.subscribe(res);
      return;
    }

    // 4. Daemon shutdown (accepts either WebUI CSRF or CLI daemon.json shutdownSecret)
    if (pathname === "/api/shutdown" && method === "POST") {
      const secret = req.headers["x-renoblock-shutdown"];
      const okAuth = this.hasValidCsrf(req) || (typeof secret === "string" && secret === this.shutdownSecret);
      if (!okAuth) {
        sendJson(res, 403, { error: "CSRF_REQUIRED", message: "Missing valid CSRF or shutdown secret header" });
        return;
      }
      sendJson(res, 200, { ok: true, stopping: true });
      setTimeout(() => {
        void this.stop().finally(() => {
          this.onShutdownRequested?.();
        });
      }, 20);
      return;
    }

    // 5. WebUI / CLI Player REST API (/api/*)
    if (pathname.startsWith("/api/")) {
      const apiActor = this.resolveApiActor(req);
      if (method !== "GET" && !apiActor) {
        sendJson(res, 403, {
          error: "CSRF_REQUIRED",
          message: "State-mutating /api/* requires X-Renoblock-Csrf or X-Renoblock-Player-Secret",
        });
        return;
      }
      await this.handleRestApi(req, res, method, pathname, url, apiActor ?? "webui");
      return;
    }

    // 6. WebUI static assets / fallback status page
    if (method === "GET") {
      this.serveStaticWeb(res, pathname);
      return;
    }

    sendJson(res, 404, { error: "NOT_FOUND", message: `Unknown route ${method} ${pathname}` });
  }

  private async handleMcpRequest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const method = (req.method ?? "POST").toUpperCase();
    if (method !== "POST") {
      // Stateless MCP 2026-07-28: reject standalone GET/DELETE SSE cleanly with 405
      res.writeHead(405, { Allow: "POST", "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Stateless MCP endpoint accepts POST JSON-RPC requests only." },
          id: null,
        }),
      );
      return;
    }

    let parsedBody: unknown;
    try {
      parsedBody = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        error: { code: -32700, message: err instanceof Error ? err.message : "Invalid JSON" },
        id: null,
      });
      return;
    }

    const reqCtx = resolveMcpRequestContext(url.searchParams);
    const mcpServer = createRenoblockMcpServer(this.store, reqCtx);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.on("close", () => {
      void transport.close().catch(() => {});
      void mcpServer.close().catch(() => {});
    });

    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
  }

  private async handleRestApi(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    url: URL,
    actor: "webui" | "cli_player",
  ): Promise<void> {
    try {
      // Global workbench settings (player-only via WebUI CSRF or X-Renoblock-Player-Secret)
      if (pathname === "/api/settings/global" && method === "GET") {
        sendJson(res, 200, this.store.getGlobalSettings());
        return;
      }

      if (pathname === "/api/settings/global" && method === "PUT") {
        const body = (await readJsonBody(req)) as {
          allowAiBlueprintTextRead?: unknown;
          mapRenderThreads?: unknown;
        };
        const hasTextToggle = body.allowAiBlueprintTextRead !== undefined;
        const hasThreads = body.mapRenderThreads !== undefined;
        if (!hasTextToggle && !hasThreads) {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: "At least one of `allowAiBlueprintTextRead` (boolean) or `mapRenderThreads` (integer >= 0) is required",
          });
          return;
        }
        if (hasTextToggle && typeof body.allowAiBlueprintTextRead !== "boolean") {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: "`allowAiBlueprintTextRead` must be a boolean",
          });
          return;
        }
        if (
          hasThreads &&
          (typeof body.mapRenderThreads !== "number" ||
            !Number.isInteger(body.mapRenderThreads) ||
            body.mapRenderThreads < 0)
        ) {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: "`mapRenderThreads` must be an integer >= 0 (0 = auto)",
          });
          return;
        }
        const updated = await this.store.updateGlobalSettings(
          {
            ...(hasTextToggle ? { allowAiBlueprintTextRead: body.allowAiBlueprintTextRead as boolean } : {}),
            ...(hasThreads ? { mapRenderThreads: body.mapRenderThreads as number } : {}),
          },
          actor,
        );
        sendJson(res, 200, updated);
        return;
      }

      // Lazy Mojang EULA vanilla asset download
      if (pathname === "/api/assets/download" && method === "POST") {
        const body = (await readJsonBody(req)) as {
          versionId?: string;
          acceptMojangEula?: boolean;
          mirror?: AssetMirrorMode;
        };
        const result = await this.store.downloadVanillaAssets({
          versionId: body.versionId,
          acceptMojangEula: Boolean(body.acceptMojangEula),
          mirror: body.mirror,
        });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === "/api/setup/hosts" && method === "GET") {
        sendJson(res, 200, {
          port: this.actualPort,
          hosts: SUPPORTED_HOSTS.map((h) => getHostSetupPlan(h, { port: this.actualPort })),
          copyPastePrompt: buildCopyPasteAiPrompt(this.actualPort),
        });
        return;
      }

      if (pathname === "/api/annotations/export-all-md" && method === "POST") {
        const exported = await this.store.exportAnnotationsMarkdown({ allProjects: true });
        sendJson(res, 200, exported);
        return;
      }

      if (pathname === "/api/ui/active-project" && method === "POST") {
        const body = (await readJsonBody(req)) as { projectId?: string | null };
        this.store.setActiveWebUiProject(typeof body.projectId === "string" ? (body.projectId as ProjectId) : null);
        sendJson(res, 200, { ok: true, activeWebUiProjectId: this.store.getActiveWebUiProject() });
        return;
      }

      // Global resource packs management (default across all projects, with per-pack enable/disable)
      if (pathname === "/api/packs" && method === "GET") {
        sendJson(res, 200, { packs: this.store.listGlobalPacks() });
        return;
      }

      if (pathname === "/api/packs/refresh" && method === "POST") {
        const generation = this.store.refreshGlobalPacks();
        sendJson(res, 200, { ok: true, globalPacksGeneration: generation, packs: this.store.listGlobalPacks() });
        return;
      }

      if (pathname === "/api/packs/upload" && method === "POST") {
        const rawBytes = await readRawBody(req, MAX_PACK_UPLOAD_BYTES);
        const fileName = decodeHeaderFilename(req.headers["x-renoblock-filename"], "custom_pack.zip");
        const added = await this.store.addUploadedGlobalPack({ rawBytes, fileName });
        sendJson(res, 201, added);
        return;
      }

      if (pathname === "/api/packs/add-path" && method === "POST") {
        const body = (await readJsonBody(req)) as { packPath?: string };
        if (!body.packPath || typeof body.packPath !== "string") {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "packPath is required" });
          return;
        }
        const added = await this.store.addGlobalPackPath(body.packPath);
        sendJson(res, 201, added);
        return;
      }

      if (pathname === "/api/dialog/pick-folder" && method === "POST") {
        const body = (await readJsonBody(req).catch(() => ({}))) as { title?: string; autoMountPack?: boolean };
        const picked = await pickNativeFolderDialog(
          typeof body.title === "string" && body.title.trim() ? body.title.trim() : "选择 Minecraft 资源包文件夹",
        );
        if (picked.unsupported) {
          sendJson(res, 501, { error: "UNSUPPORTED", message: "当前系统环境不支持本地弹窗选择文件夹" });
          return;
        }
        if (picked.cancelled || !picked.path) {
          sendJson(res, 200, { cancelled: true });
          return;
        }
        if (body.autoMountPack) {
          const added = await this.store.addGlobalPackPath(picked.path);
          sendJson(res, 200, { cancelled: false, path: picked.path, ...added });
          return;
        }
        sendJson(res, 200, { cancelled: false, path: picked.path });
        return;
      }

      const globalPackMatch = /^\/api\/packs\/(pack_[0-9a-f]{8})$/.exec(pathname);
      if (globalPackMatch) {
        const packId = globalPackMatch[1]!;
        if (method === "PATCH") {
          const body = (await readJsonBody(req)) as { enabled?: boolean };
          if (typeof body.enabled !== "boolean") {
            sendJson(res, 400, { error: "BAD_REQUEST", message: "boolean `enabled` is required" });
            return;
          }
          const updated = await this.store.setGlobalPackEnabled(packId, body.enabled);
          sendJson(res, 200, updated);
          return;
        }
        if (method === "DELETE") {
          const removed = await this.store.removeGlobalPack(packId);
          sendJson(res, 200, removed);
          return;
        }
      }

      if (pathname === "/api/world/scan" && method === "POST") {
        const body = (await readJsonBody(req)) as {
          worldDir?: string;
          dimensionId?: string;
          sampleRegions?: number | RegionCoord[];
          maxChunksPerRegion?: number;
          inspectChunkHeaders?: boolean;
        };
        if (!body.worldDir || typeof body.worldDir !== "string") {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "worldDir is required" });
          return;
        }
        const scanned = await this.store.scanWorld({
          worldDir: body.worldDir,
          dimensionId: body.dimensionId,
          sampleRegions: body.sampleRegions,
          maxChunksPerRegion: body.maxChunksPerRegion,
          inspectChunkHeaders: body.inspectChunkHeaders,
        });
        sendJson(res, 200, scanned);
        return;
      }

      if (pathname === "/api/projects/open-world" && method === "POST") {
        const body = (await readJsonBody(req)) as {
          worldDir?: string;
          displayName?: string;
          buildProfile?: BuildProfile;
          defaultDimensionId?: DimensionId;
        };
        if (!body.worldDir || typeof body.worldDir !== "string" || !body.worldDir.trim()) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "worldDir is required" });
          return;
        }
        const opened = await this.store.openWorldProject({
          worldDir: body.worldDir,
          displayName: body.displayName,
          buildProfile: body.buildProfile,
          defaultDimensionId: body.defaultDimensionId,
          actor,
        });
        sendJson(res, opened.created ? 201 : 200, opened);
        return;
      }

      if (pathname === "/api/projects/from-world" && method === "POST") {
        const body = (await readJsonBody(req)) as {
          worldDir?: string;
          dimensionId?: string;
          bounds?: Bounds3;
          displayName?: string;
          buildProfile?: BuildProfile;
          customPackPaths?: string[];
          maxTraceDepth?: number;
          skipRender?: boolean;
          layout?: "grid" | "separate";
          allowUnsetPreview?: boolean;
        };
        if (!body.worldDir || typeof body.worldDir !== "string") {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "worldDir is required" });
          return;
        }
        if (!body.bounds || !body.bounds.min || !body.bounds.max) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "bounds ({ min, max }) is required" });
          return;
        }
        const created = await this.store.createProjectFromWorld({
          worldDir: body.worldDir,
          dimensionId: body.dimensionId,
          bounds: body.bounds,
          displayName: body.displayName,
          buildProfile: body.buildProfile,
          customPackPaths: body.customPackPaths,
          maxTraceDepth: body.maxTraceDepth,
          skipRender: body.skipRender ?? true,
          layout: body.layout,
          allowUnsetPreview: body.allowUnsetPreview,
          actor,
        });
        if (created.previewOnly) {
          sendJson(res, 200, created);
          return;
        }
        sendJson(res, 201, {
          project: created.state,
          projectId: created.state.record.projectId,
          syncHeader: created.syncHeader,
          compactSkeleton: created.compactSkeleton,
          sourceLitematicPath: created.sourceLitematicPath,
          origin: created.origin,
          dimensionId: created.dimensionId,
          budget: created.budget,
          boundaryDeps: created.boundaryDeps,
          unverifiedBoundaryDepsCount: created.unverifiedBoundaryDepsCount,
          injectedBoundaryLockCount: created.injectedBoundaryLockCount,
          injectedBoundaryRules: created.injectedBoundaryRules,
          preservedEntityCount: created.preservedEntityCount,
          preservedBlockEntityCount: created.preservedBlockEntityCount,
          warnings: created.warnings,
          vanillaAssetsMissing: created.vanillaAssetsMissing,
          recommendedScriptPath: this.store.getRecommendedScriptPath(created.state),
        });
        return;
      }

      if (pathname === "/api/projects/upload" && method === "POST") {
        const rawBytes = await readRawBody(req, MAX_SCHEMATIC_UPLOAD_BYTES);
        const fileName = decodeHeaderFilename(req.headers["x-renoblock-filename"], "");
        const displayName = decodeHeaderFilename(req.headers["x-renoblock-display-name"], "");
        const profileRaw = req.headers["x-renoblock-profile"];
        const buildProfile: BuildProfile =
          profileRaw === "creative_landmark" ? "creative_landmark" : "survival_base";
        const created = await this.store.createProjectFromBytes({
          rawBytes,
          originalFileName: fileName,
          displayName: displayName || undefined,
          buildProfile,
          actor: "webui",
          renderOverview: false,
        });
        sendJson(res, 201, {
          project: created.state,
          syncHeader: created.syncHeader,
          vanillaAssetsMissing: created.vanillaAssetsMissing,
        });
        return;
      }

      if (pathname === "/api/projects" && method === "GET") {
        sendJson(res, 200, { projects: this.store.listProjects() });
        return;
      }

      if ((pathname === "/api/projects" || pathname === "/api/projects/from-path") && method === "POST") {
        const body = (await readJsonBody(req)) as {
          schematicPath?: string;
          filePath?: string;
          path?: string;
          regionName?: string;
          displayName?: string;
          buildProfile?: BuildProfile;
          customPackPaths?: string[];
          renderOverview?: boolean;
        };
        const schematicPath = body.schematicPath ?? body.filePath ?? body.path;
        if (!schematicPath) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "schematicPath is required" });
          return;
        }
        const created = await this.store.createProject({
          schematicPath,
          regionName: body.regionName,
          displayName: body.displayName,
          buildProfile: body.buildProfile,
          customPackPaths: body.customPackPaths,
          actor,
          renderOverview: body.renderOverview ?? false,
        });
        sendJson(res, 201, {
          project: created.state,
          syncHeader: created.syncHeader,
          vanillaAssetsMissing: created.vanillaAssetsMissing,
        });
        return;
      }

      // Match /api/projects/:id(/...)
      const match = /^\/api\/projects\/(proj_[0-9a-f]{8})(?:\/(.*))?$/.exec(pathname);
      if (!match) {
        sendJson(res, 404, { error: "NOT_FOUND", message: `Unknown API route ${method} ${pathname}` });
        return;
      }
      const projectId = match[1] as ProjectId;
      const sub = match[2] ?? "";

      if (sub === "" && method === "GET") {
        const detail = await this.store.getProjectDetail(projectId);
        sendJson(res, 200, detail);
        return;
      }

      if (sub === "" && method === "PATCH") {
        const body = (await readJsonBody(req)) as {
          expectedRevision?: number;
          opId?: string;
          displayName?: string;
          buildProfile?: BuildProfile;
          customPackPaths?: string[];
          zoneRules?: ZoneIntentRule[];
          survivalFilter?: Partial<SurvivalPaletteFilter>;
          maxExpandBlocks?: number | null;
          requireWebUiApproval?: boolean;
          edgePolicy?: ProjectEdgePolicy;
        };
        const current = this.store.getPersistedProject(projectId);
        const expectedRevision = body.expectedRevision ?? current.record.revision;
        const updated = await this.store.configureProject({
          projectId,
          expectedRevision,
          opId: body.opId,
          actor,
          patch: {
            displayName: body.displayName,
            buildProfile: body.buildProfile,
            customPackPaths: body.customPackPaths,
            zoneRules: body.zoneRules,
            survivalFilter: body.survivalFilter,
            maxExpandBlocks: body.maxExpandBlocks,
            requireWebUiApproval: body.requireWebUiApproval,
            edgePolicy: body.edgePolicy,
          },
        });
        sendJson(res, 200, updated);
        return;
      }

      if (sub === "" && method === "DELETE") {
        const deleted = await this.store.deleteProject(projectId, actor);
        sendJson(res, 200, deleted);
        return;
      }

      if (sub === "ai-busy/clear" && method === "POST") {
        const aiBusy = this.store.endAiBusy(projectId, "manual_override");
        sendJson(res, 200, { ok: true, aiBusy });
        return;
      }

      if (sub === "clone" && method === "POST") {
        const body = (await readJsonBody(req)) as { displayName?: string };
        const cloned = await this.store.cloneProject(projectId, body.displayName, actor);
        sendJson(res, 201, { project: cloned });
        return;
      }

      if (sub === "exemplar/preview" && method === "POST") {
        const body = (await readJsonBody(req)) as {
          beforeSchematicPath?: string;
          afterSchematicPath?: string;
          exemplarBounds?: Bounds3;
          targetAnchor?: Vec3;
          doNotCopyBounds?: Bounds3[];
          targetDoNotCopyBounds?: Bounds3[];
          transformD4?: TransformD4;
          keepNotes?: string[];
          changeNotes?: string[];
          avoidNotes?: string[];
          groupId?: string;
        };
        if (!body.exemplarBounds || !body.targetAnchor) {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: "exemplarBounds and targetAnchor are required",
          });
          return;
        }
        const preview = await this.store.previewExemplarTransfer({
          projectId,
          beforeSchematicPath: body.beforeSchematicPath,
          afterSchematicPath: body.afterSchematicPath,
          exemplarBounds: body.exemplarBounds,
          targetAnchor: body.targetAnchor,
          doNotCopyBounds: body.doNotCopyBounds,
          targetDoNotCopyBounds: body.targetDoNotCopyBounds,
          transformD4: body.transformD4,
          keepNotes: body.keepNotes,
          changeNotes: body.changeNotes,
          avoidNotes: body.avoidNotes,
          groupId: body.groupId,
        });
        sendJson(res, 200, preview);
        return;
      }

      if (sub === "exemplar/confirm" && method === "POST") {
        const body = (await readJsonBody(req)) as {
          patchPath?: string;
          patchSha256?: string;
          expectedRevision?: number;
          expectedExceptionDigest?: string;
          note?: string;
        };
        if (!body.patchPath && !body.patchSha256) {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: "patchPath or patchSha256 is required",
          });
          return;
        }
        const confirmed = await this.store.confirmExemplarPreview({
          projectId,
          patchPath: body.patchPath,
          patchSha256: body.patchSha256,
          expectedRevision: body.expectedRevision,
          expectedExceptionDigest: body.expectedExceptionDigest,
          note: body.note,
          actor,
        });
        sendJson(res, 200, confirmed);
        return;
      }

      if (sub === "ledger/reconcile" && method === "POST") {
        const body = (await readJsonBody(req)) as {
          liveSchematicPath?: string;
          liveRegionName?: string;
        };
        const rec = await this.store.reconcileLiveSite({
          projectId,
          liveSchematicPath: typeof body.liveSchematicPath === "string" ? body.liveSchematicPath : undefined,
          liveRegionName: body.liveRegionName,
        });
        sendJson(res, 200, rec);
        return;
      }

      if ((sub === "ledger/accept-live" || sub === "ledger/lock-hand-edits") && method === "POST") {
        const body = (await readJsonBody(req)) as {
          positions?: Vec3[];
          liveSchematicPath?: string;
          liveRegionName?: string;
          expectedRevision?: number;
          expectedLiveSiteDigest?: string;
          protectMode?: HandEditProtectMode;
          lock?: boolean;
          syncCompletedProgress?: unknown;
          reason?: string;
        };
        if (body.protectMode !== undefined && body.protectMode !== "advisory" && body.protectMode !== "lock") {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: 'protectMode must be "advisory" or "lock"',
          });
          return;
        }
        if (body.syncCompletedProgress !== undefined && typeof body.syncCompletedProgress !== "boolean") {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: "syncCompletedProgress must be a boolean when provided",
          });
          return;
        }
        const protectMode: HandEditProtectMode =
          body.protectMode ?? (body.lock === true ? "lock" : "advisory");
        const accepted = await this.store.acceptLiveHandEdits({
          projectId,
          liveSchematicPath: typeof body.liveSchematicPath === "string" ? body.liveSchematicPath : undefined,
          liveRegionName: body.liveRegionName,
          expectedRevision: body.expectedRevision,
          expectedLiveSiteDigest: body.expectedLiveSiteDigest,
          positions: body.positions,
          protectMode,
          ...(typeof body.syncCompletedProgress === "boolean"
            ? { syncCompletedProgress: body.syncCompletedProgress }
            : {}),
          reason: body.reason,
          actor,
        });
        sendJson(res, 200, accepted);
        return;
      }

      if (sub === "gametest" && method === "POST") {
        const body = (await readJsonBody(req)) as {
          target?: "current" | "base";
          testId?: string;
          actionContract?: RedstoneActionContract;
          expectPass?: boolean;
          expectedFailureMatch?: string;
          setupTicks?: number;
          maxTicks?: number;
          acceptMojangEula?: boolean;
          mirror?: "auto" | "mojang" | "bmclapi";
          javaBin?: string;
          timeoutMs?: number;
          cleanupBatchDir?: boolean;
          allowFailedAudit?: boolean;
        };
        const summary = await this.store.runProjectGameTest({
          projectId,
          actor,
          target: body.target,
          testId: body.testId,
          actionContract: body.actionContract,
          expectPass: body.expectPass,
          expectedFailureMatch: body.expectedFailureMatch,
          setupTicks: body.setupTicks,
          maxTicks: body.maxTicks,
          acceptMojangEula: body.acceptMojangEula === true,
          mirror: body.mirror,
          javaBin: body.javaBin,
          timeoutMs: body.timeoutMs,
          cleanupBatchDir: body.cleanupBatchDir,
          allowFailedAudit: body.allowFailedAudit,
        });
        sendJson(res, 200, summary);
        return;
      }

      if (sub === "approve" && method === "POST") {
        const body = (await readJsonBody(req)) as { expectedRevision?: number; note?: string; feedback?: string };
        const approved = await this.store.approveDelivery({
          projectId,
          expectedRevision: body.expectedRevision,
          actor,
          note: body.note ?? body.feedback,
        });
        sendJson(res, 200, approved);
        return;
      }

      if (sub === "groups/toggle" && method === "POST") {
        const body = (await readJsonBody(req)) as {
          groupId?: string;
          enabled?: boolean;
          enabledGroupIds?: string[];
          decision?: GroupToggleState;
          permanentReject?: boolean;
          restoreRejected?: boolean;
          reason?: string;
          expectedRevision?: number;
        };
        const current = this.store.getPersistedProject(projectId);
        const result = await this.store.manageGroups({
          projectId,
          action: "toggle",
          groupId: body.groupId,
          enabled: body.enabled,
          enabledGroupIds: body.enabledGroupIds,
          decision: body.decision,
          permanentReject: body.permanentReject,
          restoreRejected: body.restoreRejected,
          reason: body.reason,
          expectedRevision: body.expectedRevision ?? current.record.revision,
          actor,
        });
        sendJson(res, 200, result);
        return;
      }

      if (sub === "export" && method === "POST") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        if (body.allowDiagnosticDraft !== undefined && typeof body.allowDiagnosticDraft !== "boolean") {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: "EXPORT_INVALID_OPTION: allowDiagnosticDraft must be a boolean.",
          });
          return;
        }
        if (body.recycleFirst !== undefined && typeof body.recycleFirst !== "boolean") {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: "EXPORT_INVALID_OPTION: recycleFirst must be a boolean.",
          });
          return;
        }
        if (body.outputPath !== undefined && typeof body.outputPath !== "string") {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: "EXPORT_INVALID_OPTION: outputPath must be a string.",
          });
          return;
        }
        if (
          body.format !== undefined &&
          body.format !== "litematic" &&
          body.format !== "schem" &&
          body.format !== "nbt"
        ) {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: 'EXPORT_INVALID_OPTION: format must be "litematic", "schem", or "nbt".',
          });
          return;
        }
        if (body.allowFormatLossyFields !== undefined && typeof body.allowFormatLossyFields !== "boolean") {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: "EXPORT_INVALID_OPTION: allowFormatLossyFields must be a boolean.",
          });
          return;
        }
        if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision) || body.expectedRevision < 1) {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: "EXPORT_REVISION_REQUIRED: expectedRevision (positive integer) is required for export.",
          });
          return;
        }
        const result = await this.store.exportDelivery({
          projectId,
          outputPath: body.outputPath,
          format: body.format as BlueprintFormat | undefined,
          allowFormatLossyFields: body.allowFormatLossyFields as boolean | undefined,
          recycleFirst: body.recycleFirst,
          expectedRevision: body.expectedRevision,
          allowDiagnosticDraft: body.allowDiagnosticDraft,
        });
        sendJson(res, 200, result);
        return;
      }

      if (sub === "map/overview" && method === "GET") {
        const dimensionId = url.searchParams.get("dimensionId") ?? undefined;
        const result = await this.store.getWorldMapOverview(projectId, dimensionId);
        sendJson(res, 200, result);
        return;
      }

      if (sub === "map/tile" && method === "GET") {
        const dimensionId = url.searchParams.get("dimensionId") ?? undefined;
        const modeRaw = url.searchParams.get("mode") ?? "surface";
        if (modeRaw !== "surface" && modeRaw !== "cave" && modeRaw !== "slice_y") {
          sendJson(res, 400, { error: "BAD_REQUEST", message: `Invalid map mode "${modeRaw}"` });
          return;
        }
        const mode = modeRaw as WorldMapRenderMode;
        const cutYRaw = url.searchParams.get("cutY");
        const cutY = cutYRaw !== null && cutYRaw !== "" ? Number(cutYRaw) : undefined;
        if (cutY !== undefined && !Number.isInteger(cutY)) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: `Invalid cutY "${String(cutYRaw)}"` });
          return;
        }
        const zoomRaw = Number(url.searchParams.get("zoom") ?? "1");
        if (zoomRaw !== 1 && zoomRaw !== 2 && zoomRaw !== 4 && zoomRaw !== 8 && zoomRaw !== 16) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "zoom must be one of 1, 2, 4, 8, 16" });
          return;
        }
        const tileX = Number(url.searchParams.get("tileX"));
        const tileZ = Number(url.searchParams.get("tileZ"));
        if (!Number.isInteger(tileX) || !Number.isInteger(tileZ)) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "Integer tileX and tileZ are required" });
          return;
        }
        const includeUncommittedRaw = url.searchParams.get("includeUncommitted");
        const includeUncommitted =
          includeUncommittedRaw === null
            ? true
            : includeUncommittedRaw !== "0" && includeUncommittedRaw !== "false";
        const includeTopTexRaw = url.searchParams.get("includeTopTex");
        const includeTopTex =
          includeTopTexRaw === null
            ? true
            : includeTopTexRaw !== "0" && includeTopTexRaw !== "false";
        const prioRaw = url.searchParams.get("priority");
        const priority = prioRaw !== null && prioRaw !== "" && Number.isFinite(Number(prioRaw))
          ? Number(prioRaw)
          : undefined;
        const genRaw = url.searchParams.get("gen") ?? url.searchParams.get("generation");
        const generation = genRaw !== null && genRaw !== "" && Number.isInteger(Number(genRaw))
          ? Number(genRaw)
          : undefined;

        const ac = new AbortController();
        const onResClose = () => {
          if (!res.writableEnded) ac.abort();
        };
        res.on("close", onResClose);

        try {
          const tileRes = await this.store.getWorldMapTile(projectId, {
            dimensionId,
            mode,
            cutY,
            zoom: zoomRaw as WorldMapZoomLevel,
            tileX,
            tileZ,
            includeUncommitted,
            includeTopTex,
            priority,
            generation,
            signal: ac.signal,
          });
          if (ac.signal.aborted || res.writableEnded || res.destroyed) return;
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(tileRes.binary.byteLength),
            "Cache-Control": "no-store",
            "X-Renoblock-Cache-Hit": tileRes.cacheHit ? "1" : "0",
          });
          res.end(
            Buffer.from(tileRes.binary.buffer, tileRes.binary.byteOffset, tileRes.binary.byteLength),
          );
        } catch (err) {
          if (err instanceof TileRequestCancelledError) {
            if (!res.writableEnded && !res.destroyed && !ac.signal.aborted) {
              sendJson(res, 409, { error: err.code, message: err.message });
            }
            return;
          }
          throw err;
        } finally {
          res.off("close", onResClose);
        }
        return;
      }

      if (sub === "map/tiles/stream" && method === "POST") {
        const body = (await readJsonBody(req)) as {
          dimensionId?: unknown;
          mode?: unknown;
          cutY?: unknown;
          zoom?: unknown;
          includeUncommitted?: unknown;
          includeTopTex?: unknown;
          generation?: unknown;
          tiles?: unknown;
          acceptGzip?: unknown;
          retainTiles?: unknown;
        };
        const dimensionId = typeof body.dimensionId === "string" ? body.dimensionId : undefined;
        const modeRaw = body.mode === undefined ? "surface" : body.mode;
        if (modeRaw !== "surface" && modeRaw !== "cave" && modeRaw !== "slice_y") {
          sendJson(res, 400, { error: "BAD_REQUEST", message: `Invalid map mode "${String(modeRaw)}"` });
          return;
        }
        const mode = modeRaw as WorldMapRenderMode;
        let cutY: number | undefined;
        if (body.cutY !== undefined && body.cutY !== null) {
          if (typeof body.cutY !== "number" || !Number.isInteger(body.cutY)) {
            sendJson(res, 400, { error: "BAD_REQUEST", message: `Invalid cutY "${String(body.cutY)}"` });
            return;
          }
          cutY = body.cutY;
        }
        const zoomRaw = body.zoom;
        if (zoomRaw !== 1 && zoomRaw !== 2 && zoomRaw !== 4 && zoomRaw !== 8 && zoomRaw !== 16) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "zoom must be one of 1, 2, 4, 8, 16" });
          return;
        }
        const zoom = zoomRaw as WorldMapZoomLevel;
        const generation =
          body.generation === undefined
            ? 0
            : typeof body.generation === "number" && Number.isInteger(body.generation)
              ? body.generation
              : NaN;
        if (!Number.isInteger(generation)) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "generation must be an integer" });
          return;
        }
        if (!Array.isArray(body.tiles)) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "tiles[] array is required" });
          return;
        }
        const MAX_STREAM_BATCH_TILES = 256;
        const requestedTiles: Array<{ readonly tileX: number; readonly tileZ: number; readonly priority: number }> = [];
        const rawSlice = body.tiles.slice(0, MAX_STREAM_BATCH_TILES);
        for (let i = 0; i < rawSlice.length; i++) {
          const item = rawSlice[i] as Record<string, unknown> | null | undefined;
          const tileX = item && typeof item.tileX === "number" ? item.tileX : NaN;
          const tileZ = item && typeof item.tileZ === "number" ? item.tileZ : NaN;
          if (!Number.isInteger(tileX) || !Number.isInteger(tileZ)) {
            sendJson(res, 400, {
              error: "BAD_REQUEST",
              message: `tiles[${i}] requires integer tileX and tileZ`,
            });
            return;
          }
          const priority =
            item && typeof item.priority === "number" && Number.isFinite(item.priority)
              ? item.priority
              : i;
          requestedTiles.push({ tileX, tileZ, priority });
        }

        const includeUncommitted = body.includeUncommitted !== false;
        const includeTopTex = body.includeTopTex !== false;
        const acceptGzip = body.acceptGzip === true;

        const retainCoordKeys = new Set<string>();
        for (const t of requestedTiles) {
          retainCoordKeys.add(`${zoom}:${t.tileX},${t.tileZ}`);
        }
        if (body.retainTiles !== undefined && body.retainTiles !== null) {
          if (!Array.isArray(body.retainTiles)) {
            sendJson(res, 400, { error: "BAD_REQUEST", message: "retainTiles must be an array" });
            return;
          }
          const retainSlice = body.retainTiles.slice(0, MAX_STREAM_BATCH_TILES);
          for (let i = 0; i < retainSlice.length; i++) {
            const item = retainSlice[i] as Record<string, unknown> | null | undefined;
            const tileX = item && typeof item.tileX === "number" ? item.tileX : NaN;
            const tileZ = item && typeof item.tileZ === "number" ? item.tileZ : NaN;
            if (!Number.isInteger(tileX) || !Number.isInteger(tileZ)) {
              sendJson(res, 400, {
                error: "BAD_REQUEST",
                message: `retainTiles[${i}] requires integer tileX and tileZ`,
              });
              return;
            }
            retainCoordKeys.add(`${zoom}:${tileX},${tileZ}`);
          }
        }

        // Precompute project metadata, packStack, deltaDigest & uncommittedEntries ONCE for the whole batch
        const batchCtx = this.store.prepareWorldMapTileBatch(projectId, {
          dimensionId,
          mode,
          cutY,
          zoom,
          includeUncommitted,
          includeTopTex,
        });

        // Preempt any older generation's queued or running worker jobs immediately (preserving retained same-zoom tiles)
        this.store.tilePool.cancelOlderGenerations(batchCtx.scopeKey, generation, retainCoordKeys);

        // Hook res.on("close") AFTER readJsonBody(req) — NEVER req.on("close"), which fires on POST body end!
        const ac = new AbortController();
        const onResClose = () => {
          if (!res.writableEnded) ac.abort();
        };
        res.on("close", onResClose);

        try {
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });

          if (requestedTiles.length > 0 && !ac.signal.aborted && !res.destroyed) {
            // Ensure shared palette is ready once before fanning out across all workers
            this.store.tilePool.ensureSharedPalette(
              batchCtx.packFingerprint,
              batchCtx.vanillaCacheZipPath,
              batchCtx.customPackPaths,
            );

            const writeFrame = (
              frameType: 1 | 2 | 3,
              tileX: number,
              tileZ: number,
              payload?: Uint8Array,
            ): void => {
              if (ac.signal.aborted || res.writableEnded || res.destroyed) return;
              const payloadLen = payload ? payload.byteLength : 0;
              const frame = Buffer.allocUnsafe(16 + payloadLen);
              frame.writeUInt32LE(frameType, 0);
              frame.writeInt32LE(tileX, 4);
              frame.writeInt32LE(tileZ, 8);
              frame.writeUInt32LE(payloadLen, 12);
              if (payload && payloadLen > 0) {
                frame.set(payload, 16);
              }
              res.write(frame);
            };

            // Fan out ALL requested tiles concurrently into tilePool; stream each frame as soon as it finishes!
            await Promise.allSettled(
              requestedTiles.map(async (t) => {
                if (ac.signal.aborted || res.writableEnded || res.destroyed) return;
                try {
                  const tileRes = await this.store.tilePool.getTile(
                    {
                      ...batchCtx,
                      tileX: t.tileX,
                      tileZ: t.tileZ,
                      priority: t.priority,
                      generation,
                      signal: ac.signal,
                    },
                    ac.signal,
                  );
                  if (acceptGzip) {
                    const wire = this.store.tilePool.compressTileForWire(tileRes.binary);
                    writeFrame(wire.frameType, t.tileX, t.tileZ, wire.payload);
                  } else {
                    writeFrame(1, t.tileX, t.tileZ, tileRes.binary);
                  }
                } catch (err) {
                  if (err instanceof TileRequestCancelledError || ac.signal.aborted) {
                    return;
                  }
                  writeFrame(2, t.tileX, t.tileZ);
                }
              }),
            );
          }

          if (!res.writableEnded && !res.destroyed) {
            await new Promise<void>((resolve) => {
              res.end(() => resolve());
            });
          }
        } finally {
          res.off("close", onResClose);
        }
        return;
      }

      if (sub === "map/top-atlas" && method === "GET") {
        const atlas = await this.store.getWorldMapTopAtlas(projectId);
        const etag = `"${atlas.atlasKey}"`;
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, {
            ETag: etag,
            "Cache-Control": "no-cache",
            "X-Renoblock-Atlas-Key": atlas.atlasKey,
          });
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(atlas.binary.byteLength),
          ETag: etag,
          "Cache-Control": "no-cache",
          "X-Renoblock-Atlas-Key": atlas.atlasKey,
        });
        res.end(
          Buffer.from(atlas.binary.buffer, atlas.binary.byteOffset, atlas.binary.byteLength),
        );
        return;
      }

      if (sub === "world/atlas-3d" && method === "GET") {
        const modeRaw = url.searchParams.get("mode") ?? "textured";
        if (modeRaw !== "textured" && modeRaw !== "semantic_clay" && modeRaw !== "clay") {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: `Invalid 3D atlas mode "${modeRaw}" (expected "textured", "semantic_clay", or "clay")`,
          });
          return;
        }
        const mode: "textured" | "semantic_clay" =
          modeRaw === "textured" ? "textured" : "semantic_clay";
        const atlas = this.store.getWorldStatic3DAtlas(projectId, mode);
        const etag = `"${atlas.atlasKey}"`;
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, {
            ETag: etag,
            "Cache-Control": "private, max-age=60",
            "X-Content-Type-Options": "nosniff",
            "X-Renoblock-Atlas-Key": atlas.atlasKey,
            "X-Renoblock-Atlas-Width": String(atlas.width),
            "X-Renoblock-Atlas-Height": String(atlas.height),
            "X-Renoblock-Vanilla-Missing": atlas.vanillaAssetsMissing ? "1" : "0",
          });
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": String(atlas.pngBytes.byteLength),
          "Cache-Control": "private, max-age=60",
          "X-Content-Type-Options": "nosniff",
          ETag: etag,
          "X-Renoblock-Atlas-Key": atlas.atlasKey,
          "X-Renoblock-Atlas-Width": String(atlas.width),
          "X-Renoblock-Atlas-Height": String(atlas.height),
          "X-Renoblock-Vanilla-Missing": atlas.vanillaAssetsMissing ? "1" : "0",
        });
        res.end(
          Buffer.from(atlas.pngBytes.buffer, atlas.pngBytes.byteOffset, atlas.pngBytes.byteLength),
        );
        return;
      }

      if (sub === "world/chunks/stream" && method === "POST") {
        const body = (await readJsonBody(req)) as {
          dimensionId?: unknown;
          mode?: unknown;
          hideFluids?: unknown;
          includeUncommitted?: unknown;
          generation?: unknown;
          acceptGzip?: unknown;
          retainChunks?: unknown;
          chunks?: unknown;
        };
        if (body.dimensionId !== undefined && body.dimensionId !== null && typeof body.dimensionId !== "string") {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "dimensionId must be a string" });
          return;
        }
        const dimensionId = typeof body.dimensionId === "string" ? body.dimensionId : undefined;
        const modeRaw = body.mode === undefined ? "textured" : body.mode;
        if (modeRaw !== "textured" && modeRaw !== "semantic_clay" && modeRaw !== "clay") {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: `Invalid 3D chunk mode "${String(modeRaw)}" (expected "textured", "semantic_clay", or "clay")`,
          });
          return;
        }
        const mode: "textured" | "semantic_clay" =
          modeRaw === "textured" ? "textured" : "semantic_clay";

        if (body.hideFluids !== undefined && typeof body.hideFluids !== "boolean") {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "hideFluids must be a boolean" });
          return;
        }
        const hideFluids = body.hideFluids === true;

        if (body.includeUncommitted !== undefined && typeof body.includeUncommitted !== "boolean") {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "includeUncommitted must be a boolean" });
          return;
        }
        const includeUncommitted = body.includeUncommitted !== false;

        if (body.acceptGzip !== undefined && typeof body.acceptGzip !== "boolean") {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "acceptGzip must be a boolean" });
          return;
        }
        const acceptGzip = body.acceptGzip === true;

        const generation =
          body.generation === undefined
            ? 0
            : typeof body.generation === "number" && Number.isInteger(body.generation)
              ? body.generation
              : NaN;
        if (!Number.isInteger(generation)) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "generation must be an integer" });
          return;
        }

        if (!Array.isArray(body.chunks)) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "chunks[] array is required" });
          return;
        }

        const MAX_STREAM_BATCH_CHUNKS = 512;
        const requestedChunks: Array<{ readonly cx: number; readonly cz: number; readonly priority: number }> = [];
        const rawSlice = body.chunks.slice(0, MAX_STREAM_BATCH_CHUNKS);
        for (let i = 0; i < rawSlice.length; i++) {
          const item = rawSlice[i] as Record<string, unknown> | null | undefined;
          const cx = item && typeof item.cx === "number" ? item.cx : NaN;
          const cz = item && typeof item.cz === "number" ? item.cz : NaN;
          if (!Number.isInteger(cx) || !Number.isInteger(cz)) {
            sendJson(res, 400, {
              error: "BAD_REQUEST",
              message: `chunks[${i}] requires integer cx and cz`,
            });
            return;
          }
          const priority =
            item && typeof item.priority === "number" && Number.isFinite(item.priority)
              ? item.priority
              : i;
          requestedChunks.push({ cx, cz, priority });
        }

        const retainCoordKeys = new Set<string>();
        for (const c of requestedChunks) {
          retainCoordKeys.add(`${c.cx},${c.cz}`);
        }
        if (body.retainChunks !== undefined && body.retainChunks !== null) {
          if (!Array.isArray(body.retainChunks)) {
            sendJson(res, 400, { error: "BAD_REQUEST", message: "retainChunks must be an array" });
            return;
          }
          const retainSlice = body.retainChunks.slice(0, MAX_STREAM_BATCH_CHUNKS);
          for (let i = 0; i < retainSlice.length; i++) {
            const item = retainSlice[i] as Record<string, unknown> | null | undefined;
            const cx = item && typeof item.cx === "number" ? item.cx : NaN;
            const cz = item && typeof item.cz === "number" ? item.cz : NaN;
            if (!Number.isInteger(cx) || !Number.isInteger(cz)) {
              sendJson(res, 400, {
                error: "BAD_REQUEST",
                message: `retainChunks[${i}] requires integer cx and cz`,
              });
              return;
            }
            retainCoordKeys.add(`${cx},${cz}`);
          }
        }

        // Precompute project metadata, packFingerprint, deltaDigest & uncommittedEntries ONCE for the whole batch
        const batchCtx = this.store.prepareWorldChunk3DBatch(projectId, {
          dimensionId,
          mode,
          hideFluids,
          includeUncommitted,
        });

        // Preempt older 3D chunk generations (preserving union of chunks + retainChunks; never touches 2D tiles!)
        this.store.tilePool.cancelOlderChunk3DGenerations(
          batchCtx.scopeKey,
          generation,
          retainCoordKeys,
        );

        // Hook res.on("close") AFTER readJsonBody(req) — NEVER req.on("close"), which fires on POST body end!
        const ac = new AbortController();
        const onResClose = () => {
          if (!res.writableEnded) ac.abort();
        };
        res.on("close", onResClose);

        try {
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Renoblock-Vanilla-Missing": batchCtx.vanillaAssetsMissing ? "1" : "0",
          });

          if (requestedChunks.length > 0 && !ac.signal.aborted && !res.destroyed) {
            // Ensure persistent static 3D atlas ONCE before fanning out across all workers
            this.store.tilePool.ensureStatic3DAtlas(
              batchCtx.packFingerprint,
              batchCtx.mode,
              batchCtx.vanillaCacheZipPath,
              batchCtx.customPackPaths,
            );

            const writeFrame = (
              frameType: 1 | 2 | 3,
              chunkX: number,
              chunkZ: number,
              payload?: Uint8Array,
            ): void => {
              if (ac.signal.aborted || res.writableEnded || res.destroyed) return;
              const payloadLen = payload ? payload.byteLength : 0;
              const frame = Buffer.allocUnsafe(16 + payloadLen);
              frame.writeUInt32LE(frameType, 0);
              frame.writeInt32LE(chunkX, 4);
              frame.writeInt32LE(chunkZ, 8);
              frame.writeUInt32LE(payloadLen, 12);
              if (payload && payloadLen > 0) {
                frame.set(payload, 16);
              }
              res.write(frame);
            };

            await Promise.allSettled(
              requestedChunks.map(async (c) => {
                if (ac.signal.aborted || res.writableEnded || res.destroyed) return;
                try {
                  const chunkRes = await this.store.tilePool.getChunkMesh3D(
                    {
                      ...batchCtx,
                      chunkX: c.cx,
                      chunkZ: c.cz,
                      priority: c.priority,
                      generation,
                      signal: ac.signal,
                    },
                    ac.signal,
                  );
                  if (acceptGzip) {
                    const wire = this.store.tilePool.compressChunk3DForWire(chunkRes.binary);
                    writeFrame(wire.frameType, c.cx, c.cz, wire.payload);
                  } else {
                    writeFrame(1, c.cx, c.cz, chunkRes.binary);
                  }
                } catch (err) {
                  if (err instanceof TileRequestCancelledError || ac.signal.aborted) {
                    return;
                  }
                  writeFrame(2, c.cx, c.cz);
                }
              }),
            );
          }

          if (!res.writableEnded && !res.destroyed) {
            await new Promise<void>((resolve) => {
              res.end(() => resolve());
            });
          }
        } finally {
          res.off("close", onResClose);
        }
        return;
      }

      if (sub === "world/scope" && method === "POST") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const action = body.action;
        const expectedRevision =
          typeof body.expectedRevision === "number" && Number.isInteger(body.expectedRevision)
            ? body.expectedRevision
            : undefined;
        if (action === "add_chunks") {
          if (typeof body.dimensionId !== "string" || !Array.isArray(body.chunks)) {
            sendJson(res, 400, { error: "BAD_REQUEST", message: "dimensionId and chunks[] are required for add_chunks" });
            return;
          }
          const updated = await this.store.mutateWorldScope(projectId, {
            action: "add_chunks",
            dimensionId: body.dimensionId,
            chunks: body.chunks as ChunkCoord[],
            expectedRevision,
            actor,
          });
          sendJson(res, 200, updated);
          return;
        }
        if (action === "erase_chunks") {
          if (typeof body.dimensionId !== "string" || !Array.isArray(body.chunks)) {
            sendJson(res, 400, { error: "BAD_REQUEST", message: "dimensionId and chunks[] are required for erase_chunks" });
            return;
          }
          const policy =
            body.uncommittedPolicy === "keep_draft" || body.uncommittedPolicy === "revert_draft"
              ? body.uncommittedPolicy
              : undefined;
          const updated = await this.store.mutateWorldScope(projectId, {
            action: "erase_chunks",
            dimensionId: body.dimensionId,
            chunks: body.chunks as ChunkCoord[],
            uncommittedPolicy: policy,
            expectedRevision,
            actor,
          });
          sendJson(res, 200, updated);
          return;
        }
        if (action === "set_mode") {
          if (body.mode !== "strict" && body.mode !== "allow_adjacent_2") {
            sendJson(res, 400, { error: "BAD_REQUEST", message: 'mode must be "strict" or "allow_adjacent_2"' });
            return;
          }
          const updated = await this.store.mutateWorldScope(projectId, {
            action: "set_mode",
            mode: body.mode as ChunkScopeMode,
            dimensionId: typeof body.dimensionId === "string" ? body.dimensionId : undefined,
            expectedRevision,
            actor,
          });
          sendJson(res, 200, updated);
          return;
        }
        if (action === "label_anchor") {
          if (
            typeof body.dimensionId !== "string" ||
            !body.anchor ||
            typeof body.anchor !== "object" ||
            typeof body.label !== "string"
          ) {
            sendJson(res, 400, { error: "BAD_REQUEST", message: "dimensionId, anchor, and label are required for label_anchor" });
            return;
          }
          const updated = await this.store.mutateWorldScope(projectId, {
            action: "label_anchor",
            dimensionId: body.dimensionId,
            anchor: body.anchor as ChunkCoord,
            label: body.label,
            expectedRevision,
            actor,
          });
          sendJson(res, 200, updated);
          return;
        }
        if (action === "decide_proposal") {
          if (
            typeof body.dimensionId !== "string" ||
            typeof body.proposalId !== "string" ||
            (body.decision !== "approved" && body.decision !== "rejected")
          ) {
            sendJson(res, 400, {
              error: "BAD_REQUEST",
              message: 'dimensionId, proposalId, and decision ("approved"|"rejected") are required',
            });
            return;
          }
          const updated = await this.store.mutateWorldScope(projectId, {
            action: "decide_proposal",
            dimensionId: body.dimensionId,
            proposalId: body.proposalId,
            decision: body.decision,
            expectedRevision,
            actor,
          });
          sendJson(res, 200, updated);
          return;
        }
        if (action === "revoke_ai_chunk") {
          if (typeof body.dimensionId !== "string" || !Array.isArray(body.chunks)) {
            sendJson(res, 400, { error: "BAD_REQUEST", message: "dimensionId and chunks[] are required for revoke_ai_chunk" });
            return;
          }
          const updated = await this.store.mutateWorldScope(projectId, {
            action: "revoke_ai_chunk",
            dimensionId: body.dimensionId,
            chunks: body.chunks as ChunkCoord[],
            expectedRevision,
            actor,
          });
          sendJson(res, 200, updated);
          return;
        }
        sendJson(res, 400, { error: "BAD_REQUEST", message: `Unsupported world/scope action "${String(action)}"` });
        return;
      }

      if (sub === "world/load-window" && method === "POST") {
        const body = (await readJsonBody(req)) as {
          dimensionId?: string;
          center?: Vec3;
          radiusChunks?: number;
          bounds?: Bounds3;
        };
        const loaded = await this.store.loadWorldWindow(projectId, {
          dimensionId: body.dimensionId,
          center: body.center,
          radiusChunks: typeof body.radiusChunks === "number" ? body.radiusChunks : undefined,
          bounds: body.bounds,
          actor,
        });
        sendJson(res, 200, loaded);
        return;
      }

      if (sub === "world/freshness" && method === "GET") {
        sendJson(res, 200, this.store.getWorldFreshness(projectId));
        return;
      }

      if (sub === "world/availability" && method === "GET") {
        sendJson(res, 200, this.store.getWorldAvailability(projectId));
        return;
      }

      if (sub === "world/writeback/status" && method === "GET") {
        sendJson(res, 200, this.store.getWorldWriteBackStatus(projectId));
        return;
      }

      if (sub === "world/writeback/preview" && method === "POST") {
        const body = (await readJsonBody(req)) as { expectedRevision?: unknown };
        if (
          body.expectedRevision !== undefined &&
          (typeof body.expectedRevision !== "number" ||
            !Number.isInteger(body.expectedRevision) ||
            body.expectedRevision < 1)
        ) {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: "WRITEBACK_INVALID_REVISION: expectedRevision must be a positive integer when provided.",
          });
          return;
        }
        const expectedRevision = body.expectedRevision as number | undefined;
        const preview = await this.store.previewWorldWriteBack({
          projectId,
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          actor,
        });
        sendJson(res, 200, preview);
        return;
      }

      if (sub === "world/writeback/commit" && method === "POST") {
        const body = (await readJsonBody(req)) as {
          expectedRevision?: unknown;
          expectedPreviewDigest?: unknown;
          confirmationNonce?: unknown;
          playerConfirmedExternalBackup?: unknown;
        };
        if (typeof body.expectedRevision !== "number" || !Number.isInteger(body.expectedRevision) || body.expectedRevision < 1) {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: "WRITEBACK_REVISION_REQUIRED: expectedRevision (positive integer) is required.",
          });
          return;
        }
        if (typeof body.expectedPreviewDigest !== "string" || body.expectedPreviewDigest.trim().length < 16) {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: "WRITEBACK_PREVIEW_DIGEST_REQUIRED: expectedPreviewDigest from preview is required.",
          });
          return;
        }
        if (
          body.confirmationNonce !== undefined &&
          (typeof body.confirmationNonce !== "string" || !body.confirmationNonce.trim())
        ) {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: "WRITEBACK_CONFIRMATION_NONCE_INVALID: confirmationNonce must be a non-empty string when provided.",
          });
          return;
        }
        if (body.playerConfirmedExternalBackup !== true) {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: "EXTERNAL_BACKUP_CONFIRMATION_REQUIRED: playerConfirmedExternalBackup must be strictly true.",
          });
          return;
        }
        const receipt = await this.store.commitWorldWriteBack({
          projectId,
          expectedRevision: body.expectedRevision,
          expectedPreviewDigest: body.expectedPreviewDigest.trim(),
          ...(typeof body.confirmationNonce === "string"
            ? { confirmationNonce: body.confirmationNonce.trim() }
            : {}),
          playerConfirmedExternalBackup: true,
          actor,
        });
        sendJson(res, 200, receipt);
        return;
      }

      if (sub === "world/writeback/recover" && method === "POST") {
        const body = (await readJsonBody(req)) as { txId?: unknown };
        if (typeof body.txId !== "string" || !body.txId.trim()) {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: "WRITEBACK_TX_ID_REQUIRED: explicit non-empty string `txId` is required for recovery.",
          });
          return;
        }
        const result = await this.store.recoverWorldWriteBack({
          projectId,
          txId: body.txId.trim(),
          actor,
        });
        sendJson(res, 200, result);
        return;
      }

      if (sub === "world/writeback/rollback" && method === "POST") {
        const body = (await readJsonBody(req)) as { txId?: unknown };
        if (typeof body.txId !== "string" || !body.txId.trim()) {
          sendJson(res, 400, {
            error: "BAD_REQUEST",
            message: "WRITEBACK_TX_ID_REQUIRED: `txId` is required for rollback.",
          });
          return;
        }
        const result = await this.store.rollbackWorldWriteBack({
          projectId,
          txId: body.txId.trim(),
          actor,
        });
        sendJson(res, 200, result);
        return;
      }

      if (sub === "scene" && method === "GET") {
        const target = url.searchParams.get("target") === "base" ? "base" : "current";
        const iterRaw = url.searchParams.get("iter");
        const iter = iterRaw !== null && iterRaw !== "" ? Number(iterRaw) : undefined;
        if (iter !== undefined && (!Number.isInteger(iter) || iter < 0)) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: `Invalid iter parameter: ${String(iterRaw)}` });
          return;
        }
        const modeRaw = url.searchParams.get("mode");
        const mode = modeRaw === "manmade" || modeRaw === "clay" ? modeRaw : "textured";
        const hideFluids = url.searchParams.get("hideFluids") === "1" || url.searchParams.get("hideFluids") === "true";
        const packed = await this.store.getBinaryScene(projectId, { target, iter, mode, hideFluids });
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(packed.bytes.byteLength),
          "Cache-Control": "no-store",
          "X-Renoblock-Atlas-Key": packed.atlasKey,
        });
        res.end(Buffer.from(packed.bytes.buffer, packed.bytes.byteOffset, packed.bytes.byteLength));
        return;
      }

      if (sub === "atlas" && method === "GET") {
        const key = url.searchParams.get("key") ?? "";
        if (!key || !/^[0-9a-f]{16}$/.test(key)) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "Valid 16-hex atlas key query parameter is required" });
          return;
        }
        const etag = `"${key}"`;
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, { ETag: etag, "Cache-Control": "public, max-age=31536000, immutable" });
          res.end();
          return;
        }
        const png = this.store.getAtlasPngByKey(key);
        if (!png) {
          sendJson(res, 404, { error: "ATLAS_NOT_FOUND", message: `Atlas key ${key} expired or not found; reload /scene` });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": String(png.byteLength),
          ETag: etag,
          "Cache-Control": "public, max-age=31536000, immutable",
        });
        res.end(Buffer.from(png.buffer, png.byteOffset, png.byteLength));
        return;
      }

      if (sub === "pick-info" && method === "GET") {
        const x = Number(url.searchParams.get("x"));
        const y = Number(url.searchParams.get("y"));
        const z = Number(url.searchParams.get("z"));
        if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(z)) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "Integer x, y, z query parameters are required" });
          return;
        }
        const target = url.searchParams.get("target") === "base" ? "base" : "current";
        const iterRaw = url.searchParams.get("iter");
        const iter = iterRaw !== null && iterRaw !== "" ? Number(iterRaw) : undefined;
        const info = await this.store.pickVoxelInfo(projectId, { x, y, z, target, iter });
        sendJson(res, 200, info);
        return;
      }

      if (sub === "rollback" && method === "POST") {
        const body = (await readJsonBody(req)) as { iteration?: number; expectedRevision?: number; opId?: string };
        const current = this.store.getPersistedProject(projectId);
        const result = await this.store.getScriptHistory({
          projectId,
          action: "rollback",
          iteration: body.iteration ?? 0,
          expectedRevision: body.expectedRevision ?? current.record.revision,
          opId: body.opId,
          actor,
        });
        sendJson(res, 200, result);
        return;
      }

      if (sub === "packs/upload" && method === "POST") {
        const rawBytes = await readRawBody(req, MAX_PACK_UPLOAD_BYTES);
        const fileName = decodeHeaderFilename(req.headers["x-renoblock-filename"], "custom_pack.zip");
        const revHeader = req.headers["x-renoblock-expected-revision"];
        const expectedRevision = typeof revHeader === "string" && /^\d+$/.test(revHeader) ? Number(revHeader) : undefined;
        const updated = await this.store.addUploadedResourcePack({
          projectId,
          rawBytes,
          fileName,
          expectedRevision,
          actor: "webui",
        });
        sendJson(res, 200, updated);
        return;
      }

      if (sub === "smart-select" && method === "POST") {
        const body = (await readJsonBody(req)) as {
          x?: number;
          y?: number;
          z?: number;
          normal?: Vec3;
          mode?: "same_block" | "room";
          target?: "base" | "current";
          iter?: number;
          clipBounds?: Bounds3;
          maxVoxels?: number;
        };
        if (typeof body.x !== "number" || typeof body.y !== "number" || typeof body.z !== "number") {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "numeric x, y, z are required" });
          return;
        }
        const mode = body.mode === "room" ? "room" : "same_block";
        const result = await this.store.smartSelectRegion(projectId, {
          x: body.x,
          y: body.y,
          z: body.z,
          normal: body.normal,
          mode,
          target: body.target === "base" ? "base" : "current",
          iter: typeof body.iter === "number" ? body.iter : undefined,
          clipBounds: body.clipBounds,
          maxVoxels: typeof body.maxVoxels === "number" ? body.maxVoxels : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (sub === "annotations/export-md" && method === "POST") {
        const exported = await this.store.exportAnnotationsMarkdown({ projectId });
        sendJson(res, 200, exported);
        return;
      }

      if (sub === "annotations" && method === "GET") {
        sendJson(res, 200, this.store.listAnnotations(projectId));
        return;
      }

      if (sub === "annotations" && method === "POST") {
        const body = (await readJsonBody(req)) as {
          label?: string;
          bounds?: Bounds3;
          quickTags?: string[];
          comment?: string;
          expectedRevision?: number;
        };
        if (!body.bounds || !body.bounds.min || !body.bounds.max) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "bounds ({ min, max }) is required" });
          return;
        }
        if (typeof body.comment !== "string" || !body.comment.trim()) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "non-empty comment is required" });
          return;
        }
        const created = await this.store.createAnnotation({
          projectId,
          label: body.label,
          bounds: body.bounds,
          quickTags: body.quickTags,
          comment: body.comment,
          expectedRevision: body.expectedRevision,
          actor,
        });
        sendJson(res, 201, created);
        return;
      }

      const annMatch = /^annotations\/([^/]+)$/.exec(sub);
      if (annMatch) {
        const annotationId = decodeURIComponent(annMatch[1]!);
        if (method === "PUT") {
          const body = (await readJsonBody(req)) as {
            label?: string | null;
            bounds?: Bounds3;
            quickTags?: string[] | null;
            comment?: string;
            expectedRevision?: number;
          };
          const updated = await this.store.updateAnnotation({
            projectId,
            annotationId,
            label: body.label,
            bounds: body.bounds,
            quickTags: body.quickTags,
            comment: body.comment,
            expectedRevision: body.expectedRevision,
            actor,
          });
          sendJson(res, 200, updated);
          return;
        }
        if (method === "DELETE") {
          const expectedRevisionRaw = url.searchParams.get("expectedRevision");
          const expectedRevision =
            expectedRevisionRaw !== null && /^\d+$/.test(expectedRevisionRaw)
              ? Number(expectedRevisionRaw)
              : undefined;
          const deleted = await this.store.deleteAnnotation({
            projectId,
            annotationId,
            expectedRevision,
            actor,
          });
          sendJson(res, 200, deleted);
          return;
        }
      }

      if (sub === "render-meta" && method === "GET") {
        const target = url.searchParams.get("target") === "base" ? "base" : "current";
        const meta = await this.store.getProjectRenderMeta(projectId, target);
        sendJson(res, 200, meta);
        return;
      }

      if (sub === "render-file" && method === "GET") {
        const rel = url.searchParams.get("rel") ?? "";
        if (!rel) {
          sendJson(res, 400, { error: "BAD_REQUEST", message: "Missing rel query parameter" });
          return;
        }
        const projectDir = getProjectDir(this.store.homeDir, projectId);
        const abs = assertPathInside(projectDir, path.join(projectDir, rel));
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
          sendJson(res, 404, { error: "NOT_FOUND", message: "Render file not found" });
          return;
        }
        const ext = path.extname(abs).toLowerCase();
        res.writeHead(200, {
          "Content-Type": MIME_BY_EXT[ext] ?? "application/octet-stream",
          "Cache-Control": "no-cache",
        });
        fs.createReadStream(abs).pipe(res);
        return;
      }

      const planMatch = /^plans\/([^/]+)\/decide$/.exec(sub);
      if (planMatch && method === "POST") {
        const planId = planMatch[1]!;
        const body = (await readJsonBody(req)) as { decision?: "approved" | "changes_requested"; feedback?: string };
        if (body.decision !== "approved" && body.decision !== "changes_requested") {
          sendJson(res, 400, { error: "BAD_REQUEST", message: 'decision must be "approved" or "changes_requested"' });
          return;
        }
        const decided = await this.store.decidePlan({
          projectId,
          planId,
          decision: body.decision,
          feedback: body.feedback,
          actor,
        });
        sendJson(res, 200, decided);
        return;
      }

      sendJson(res, 404, { error: "NOT_FOUND", message: `Unknown project route ${method} ${pathname}` });
    } catch (err) {
      if (err instanceof ExportFormatLossyBlockedError) {
        sendJson(res, 400, {
          error: "EXPORT_FORMAT_LOSSY_BLOCKED",
          message: err.message,
          format: err.targetFormat,
          formatLossWarnings: err.warnings,
        });
        return;
      }
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: "PAYLOAD_TOO_LARGE", message: err.message });
        return;
      }
      if (err instanceof ScopeEraseHasUncommittedError) {
        sendJson(res, 409, err.toPayload());
        return;
      }
      if (err instanceof ConflictRevisionStaleError) {
        sendJson(res, 409, err.toPayload());
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const status = message.includes("FORBIDDEN_PLAYER_ONLY_SETTING")
        ? 403
        : message.includes("not found")
          ? 404
          : 400;
      sendJson(res, status, { error: "API_ERROR", message });
    }
  }

  private serveStaticWeb(res: ServerResponse, pathname: string): void {
    if (this.webDistDir && fs.existsSync(this.webDistDir)) {
      const cleanRel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      try {
        let abs = assertPathInside(this.webDistDir, path.join(this.webDistDir, cleanRel));
        const hasExt = path.extname(cleanRel) !== "";
        if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
          if (hasExt) {
            sendJson(res, 404, { error: "NOT_FOUND", message: `Static asset not found: ${pathname}` });
            return;
          }
          abs = path.join(this.webDistDir, "index.html");
        }
        if (fs.existsSync(abs)) {
          const ext = path.extname(abs).toLowerCase();
          const isImmutableAsset = cleanRel.startsWith("assets/") && ext !== ".html";
          res.writeHead(200, {
            "Content-Type": MIME_BY_EXT[ext] ?? "application/octet-stream",
            "Cache-Control": isImmutableAsset ? "public, max-age=31536000, immutable" : "no-cache",
            "X-Content-Type-Options": "nosniff",
          });
          fs.createReadStream(abs).pipe(res);
          return;
        }
      } catch {
        sendJson(res, 403, { error: "FORBIDDEN", message: "Invalid static asset path" });
        return;
      }
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(buildFallbackStatusHtml(this.actualPort, DAEMON_VERSION));
  }
}
