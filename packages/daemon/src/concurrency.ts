import type { ServerResponse } from "node:http";
import type { PlanProposal, ProjectEdgePolicy, ProjectId, ProjectRecord } from "@renoblock/contracts";

/**
 * Per-project FIFO async mutex (D-20): serializes state mutations per projectId
 * while letting independent projects proceed concurrently.
 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextTail = prev.then(() => gate);
    this.tails.set(key, nextTail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === nextTail) {
        this.tails.delete(key);
      }
    }
  }
}

/**
 * Fixed-capacity FIFO idempotency ring (`opId` -> cached response, D-20).
 * Retries with the same `opId` return the exact prior outcome without false OCC failures.
 */
export class IdempotencyRing<T = unknown> {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, T>();

  constructor(maxEntries = 128) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  has(opId: string): boolean {
    return this.entries.has(opId);
  }

  get(opId: string): T | undefined {
    return this.entries.get(opId);
  }

  set(opId: string, value: T): void {
    if (this.entries.has(opId)) {
      this.entries.delete(opId);
    }
    this.entries.set(opId, value);
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
  }
}

export interface RevisionLogEntry {
  readonly revision: number;
  readonly timestampIso: string;
  readonly actor: string; // e.g. "webui", "mcp:agy", "cli"
  readonly summary: string;
  readonly changedFields: readonly string[];
}

export interface AiBusyState {
  readonly active: boolean;
  readonly projectId: ProjectId;
  readonly client?: string;
  readonly tool?: string;
  readonly startedAtIso?: string;
  readonly expiresAtIso?: string;
  readonly reason?: "active" | "completed" | "timeout" | "manual_override";
}

export interface StatelessSyncHeader {
  readonly projectId: ProjectId;
  readonly displayName: string;
  readonly currentRevision: number;
  /** Short deterministic digest of currently enabled global resource packs (`"vanilla"` if none). */
  readonly globalPacksStamp: string;
  readonly activeConstraints: {
    readonly lockedZones: number;
    readonly intentZones: number;
    readonly survivalFilterEnabled: boolean;
    readonly survivalPreset: string;
    readonly bannedBlocksCount: number;
    readonly enabledGlobalPacksCount: number;
    readonly disabledGroupIds: readonly string[];
    readonly maxExpandBlocks?: number;
    readonly edgePolicy?: ProjectEdgePolicy;
    readonly requireWebUiApproval: boolean;
    readonly activePlanId?: string;
    readonly activePlanStatus?: string;
  };
  /** Stateless, multi-window-safe digest of the last <= 3 WebUI-authored changes (ZERO per-client server cursor!). */
  readonly recentUserChanges: readonly {
    readonly revision: number;
    readonly summary: string;
    readonly timestampIso: string;
  }[];
}

export interface StatelessSyncHeaderExtras {
  readonly disabledGroupIds?: readonly string[];
  readonly globalPacksStamp?: string;
  readonly enabledGlobalPacksCount?: number;
}

/**
 * Builds a 100% stateless sync header attached to every project-scoped MCP response (D-21).
 * Never mutates server-side client cursors, so parallel windows / subagents never steal each other's updates.
 */
export function buildStatelessSyncHeader(
  record: ProjectRecord,
  activePlan: PlanProposal | undefined,
  revisionLog: readonly RevisionLogEntry[],
  extras?: StatelessSyncHeaderExtras,
): StatelessSyncHeader {
  let lockedZones = 0;
  let intentZones = 0;
  for (const r of record.zoneRules) {
    if (r.intensity === "locked") lockedZones++;
    else intentZones++;
  }
  const recentUserChanges = revisionLog
    .filter((entry) => entry.actor === "webui")
    .slice(-3)
    .map((entry) => ({
      revision: entry.revision,
      summary: entry.summary,
      timestampIso: entry.timestampIso,
    }));

  return {
    projectId: record.projectId,
    displayName: record.displayName,
    currentRevision: record.revision,
    globalPacksStamp: extras?.globalPacksStamp ?? "vanilla",
    activeConstraints: {
      lockedZones,
      intentZones,
      survivalFilterEnabled: record.survivalFilter.enabled,
      survivalPreset: record.survivalFilter.preset,
      bannedBlocksCount: record.survivalFilter.bannedBlockIds.length,
      enabledGlobalPacksCount: extras?.enabledGlobalPacksCount ?? 0,
      disabledGroupIds: extras?.disabledGroupIds ? [...extras.disabledGroupIds] : [],
      ...(record.maxExpandBlocks !== undefined ? { maxExpandBlocks: record.maxExpandBlocks } : {}),
      ...(record.edgePolicy ? { edgePolicy: record.edgePolicy } : {}),
      requireWebUiApproval: Boolean(record.requireWebUiApproval),
      ...(activePlan ? { activePlanId: activePlan.planId, activePlanStatus: activePlan.status } : {}),
    },
    recentUserChanges,
  };
}

export class ConflictRevisionStaleError extends Error {
  readonly code = "CONFLICT_REVISION_STALE" as const;
  readonly projectId: ProjectId;
  readonly expectedRevision: number;
  readonly currentRevision: number;
  readonly changesSinceRevision: readonly RevisionLogEntry[];
  readonly syncHeader: StatelessSyncHeader;

  constructor(opts: {
    readonly projectId: ProjectId;
    readonly expectedRevision: number;
    readonly currentRevision: number;
    readonly changesSinceRevision: readonly RevisionLogEntry[];
    readonly syncHeader: StatelessSyncHeader;
  }) {
    super(
      `CONFLICT_REVISION_STALE for ${opts.projectId}: expectedRevision=${opts.expectedRevision}, currentRevision=${opts.currentRevision} (${opts.changesSinceRevision.length} newer change(s) occurred). Review changesSinceRevision and retry with expectedRevision=${opts.currentRevision}.`,
    );
    this.name = "ConflictRevisionStaleError";
    this.projectId = opts.projectId;
    this.expectedRevision = opts.expectedRevision;
    this.currentRevision = opts.currentRevision;
    this.changesSinceRevision = opts.changesSinceRevision;
    this.syncHeader = opts.syncHeader;
  }

  toPayload(): Record<string, unknown> {
    return {
      error: this.code,
      message: this.message,
      projectId: this.projectId,
      expectedRevision: this.expectedRevision,
      currentRevision: this.currentRevision,
      changesSinceRevision: this.changesSinceRevision,
      syncHeader: this.syncHeader,
    };
  }
}

export interface ClientPresence {
  readonly client: string;
  readonly lastSeenIso: string;
  readonly lastTool?: string;
  readonly lastProjectId?: ProjectId;
}

export interface DaemonSseEvent {
  readonly type:
    | "connected"
    | "project.created"
    | "project.updated"
    | "project.deleted"
    | "plan.proposed"
    | "plan.decided"
    | "iteration.applied"
    | "groups.updated"
    | "packs.updated"
    | "ai.busy"
    | "client.seen"
    | "assets.status"
    | "world.availability";
  readonly projectId?: ProjectId;
  readonly timestampIso: string;
  readonly payload: Record<string, unknown>;
}

/**
 * Lightweight Server-Sent Events hub + active MCP host presence tracker for WebUI real-time badges.
 */
export class EventHub {
  private readonly clients = new Set<ServerResponse>();
  private readonly presence = new Map<string, ClientPresence>();
  private readonly heartbeatTimer: NodeJS.Timeout;

  constructor(heartbeatMs = 20_000) {
    this.heartbeatTimer = setInterval(() => {
      for (const res of this.clients) {
        if (res.writableEnded) {
          this.clients.delete(res);
          continue;
        }
        try {
          res.write(": ping\n\n");
        } catch {
          this.clients.delete(res);
        }
      }
    }, heartbeatMs);
    this.heartbeatTimer.unref();
  }

  subscribe(res: ServerResponse): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    this.clients.add(res);
    const hello: DaemonSseEvent = {
      type: "connected",
      timestampIso: new Date().toISOString(),
      payload: { activeClients: this.getActiveClients() },
    };
    this.writeEvent(res, hello);
    res.on("close", () => {
      this.clients.delete(res);
    });
  }

  recordClientSeen(
    client: string,
    tool?: string,
    projectId?: ProjectId,
    extraPayload?: Record<string, unknown>,
  ): void {
    const clean = client.trim().slice(0, 40) || "unknown";
    const entry: ClientPresence = {
      client: clean,
      lastSeenIso: new Date().toISOString(),
      ...(tool ? { lastTool: tool } : {}),
      ...(projectId ? { lastProjectId: projectId } : {}),
    };
    this.presence.set(clean, entry);
    this.emit("client.seen", { ...entry, ...(extraPayload ?? {}) }, projectId);
  }

  getActiveClients(): readonly ClientPresence[] {
    return [...this.presence.values()].sort((a, b) => b.lastSeenIso.localeCompare(a.lastSeenIso));
  }

  emit(type: DaemonSseEvent["type"], payload: Record<string, unknown>, projectId?: ProjectId): void {
    const ev: DaemonSseEvent = {
      type,
      ...(projectId ? { projectId } : {}),
      timestampIso: new Date().toISOString(),
      payload,
    };
    for (const res of this.clients) {
      if (res.writableEnded) {
        this.clients.delete(res);
        continue;
      }
      this.writeEvent(res, ev);
    }
  }

  private writeEvent(res: ServerResponse, ev: DaemonSseEvent): void {
    try {
      res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    } catch {
      this.clients.delete(res);
    }
  }

  close(): void {
    clearInterval(this.heartbeatTimer);
    for (const res of this.clients) {
      try {
        res.end();
      } catch {
        // ignore close errors
      }
    }
    this.clients.clear();
  }
}
