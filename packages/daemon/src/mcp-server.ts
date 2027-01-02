import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  normalizeViewAngle,
  normalizeViewMode,
  normalizeViewPitch,
  type CustomViewRequest,
} from "@renoblock/render";
import type { Bounds3, GroupToggleState, HorizontalDir, TransformD4, ZoneIntentRule } from "@renoblock/contracts";
import { ConflictRevisionStaleError } from "./concurrency.js";
import { loadGuideContent, type GuideTopic } from "./guides.js";
import {
  ExportFormatLossyBlockedError,
  type OverviewSection,
  type ProjectStore,
  type SavedImageArtifact,
} from "./project-store.js";

export interface McpRequestContext {
  readonly client: string;
  readonly imagesMode: "inline" | "path";
  readonly defaultLayout: "separate" | "grid";
}

export function resolveMcpRequestContext(searchParams: URLSearchParams): McpRequestContext {
  const rawClient = (searchParams.get("client") ?? "unknown").trim().toLowerCase().slice(0, 40) || "unknown";
  const rawImages = searchParams.get("images")?.trim().toLowerCase();
  const imagesMode: "inline" | "path" =
    rawImages === "path" || rawImages === "inline"
      ? rawImages
      : rawClient === "opencode"
        ? "path"
        : "inline";
  const rawLayout = searchParams.get("layout")?.trim().toLowerCase();
  const defaultLayout: "separate" | "grid" =
    rawLayout === "grid" || rawLayout === "separate"
      ? rawLayout
      : rawClient === "dsh"
        ? "grid"
        : "separate";
  return { client: rawClient, imagesMode, defaultLayout };
}

const Vec3Schema = z.object({
  x: z.number().int(),
  y: z.number().int(),
  z: z.number().int(),
});

const FloatVec3Schema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  z: z.number().finite(),
});

const Bounds3Schema = z.object({
  min: Vec3Schema,
  max: Vec3Schema,
});

const ZoneIntentRuleSchema = z.object({
  id: z.string().min(1),
  label: z.string().optional(),
  bounds: Bounds3Schema.optional(),
  clusterId: z.string().optional(),
  intensity: z.enum(["locked", "reskin", "light_remodel", "deep_rebuild"]),
  exteriorOrnament: z.enum(["minimal", "balanced", "ornate"]).optional(),
  landmarkProtection: z.enum(["none", "tweakable", "strict"]).optional(),
  allowMove: z.boolean().optional(),
  allowTerrainEdit: z.boolean().optional(),
  unlockDecorativeRedstone: z.boolean().optional(),
  note: z.string().optional(),
});

const SurvivalFilterPatchSchema = z.object({
  enabled: z.boolean().optional(),
  preset: z.enum(["early", "mid_nether", "late_end"]).optional(),
  bannedBlockIds: z.array(z.string()).optional(),
  preferredBlockIds: z.array(z.string()).optional(),
  recycleFirst: z.boolean().optional(),
});

const CustomViewRequestSchema = z.object({
  angle: z
    .enum([
      "N",
      "S",
      "E",
      "W",
      "NE",
      "NW",
      "SE",
      "SW",
      "top",
      "north",
      "south",
      "east",
      "west",
      "northeast",
      "northwest",
      "southeast",
      "southwest",
    ])
    .optional()
    .describe("Camera compass direction: N, S, E, W, NE, NW, SE, SW, or top (optional when eye+lookAt free camera is set)"),
  pitch: z.union([z.enum(["eye", "iso", "high"]), z.number()]).optional(),
  mode: z.enum(["textured", "locks", "clay", "manmade"]).optional(),
  storyId: z.string().optional().describe("Auto-cutaway to a specific compactSkeleton.stories[].storyId with ceiling hidden"),
  cutY: z
    .union([
      z.number().int(),
      z.object({ min: z.number().int().optional(), max: z.number().int().optional() }),
    ])
    .optional()
    .describe("Inclusive Y cutaway [min..max]; blocks at max+1 (ceiling) are cleanly clipped away"),
  bbox: Bounds3Schema.optional(),
  target: z.union([z.literal("full"), Bounds3Schema]).optional(),
  focusBounds: Bounds3Schema.optional().describe("Frame camera tightly onto focusBounds while keeping the full surrounding build unclipped"),
  clipBounds: Bounds3Schema.optional().describe("Explicit physical cutaway clipping box (decoupled from focusBounds)"),
  preset: z
    .enum(["floorplan_cutaway"])
    .optional()
    .describe('Built-in camera preset: "floorplan_cutaway" sets top-down pitch=89 and cutY=[floorY..floorY+1] to eliminate diagonal glass occlusion'),
  label: z.string().optional(),
  nightMix: z.number().min(0).max(1).optional(),
  showDarkSpots: z.boolean().optional(),
  hideFluids: z.boolean().optional().describe("Hide water/lava while preserving underwater terrain and glass"),
  spectatorCut: z.boolean().optional().describe("Optional MC Spectator-mode backface culling on cutaways (default false = solid cross-section cap; true = see cleanly through solid rock into caves/redstone)"),
  eye: FloatVec3Schema.optional().describe("Free 1st-person/interior camera eye position (supports floats, base-anchored, paired with lookAt)"),
  lookAt: FloatVec3Schema.optional().describe("Free 1st-person/interior camera look-at target (supports floats, paired with eye)"),
  fovDeg: z.number().min(20).max(110).optional().describe("Optional camera vertical FOV in degrees (default 62 for free cam)"),
});

/** Compact JSON serializer (zero pretty-print whitespace bloat, lossless across all fields & string literals). */
function compactJson(value: unknown): string {
  return JSON.stringify(value);
}

function formatToolResponse(
  payload: Record<string, unknown>,
  images: readonly SavedImageArtifact[] | undefined,
  ctx: McpRequestContext,
): CallToolResult {
  const imageMeta = (images ?? []).map((im) => ({
    label: im.label,
    path: im.filePath,
    mimeType: im.mimeType,
    width: im.width,
    height: im.height,
    bytes: im.byteLength,
  }));

  const enriched: Record<string, unknown> = {
    ...payload,
    ...(imageMeta.length > 0
      ? {
          imagesMode: ctx.imagesMode,
          imagePaths: imageMeta,
        }
      : {}),
  };

  const content: CallToolResult["content"] = [
    { type: "text", text: compactJson(enriched) },
  ];

  if (ctx.imagesMode === "inline" && images && images.length > 0) {
    for (const im of images) {
      content.push({
        type: "image",
        data: Buffer.from(im.bytes).toString("base64"),
        mimeType: im.mimeType,
      });
    }
  }

  return { content };
}

function formatToolError(err: unknown): CallToolResult {
  if (err instanceof ConflictRevisionStaleError) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(err.toPayload()) }],
    };
  }
  if (err instanceof ExportFormatLossyBlockedError) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: "EXPORT_FORMAT_LOSSY_BLOCKED",
            message: err.message,
            format: err.targetFormat,
            formatLossWarnings: err.warnings,
          }),
        },
      ],
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: "TOOL_ERROR", message }) }],
  };
}

/**
 * Creates a fresh stateless `McpServer` bound to 9 focused tools (D-20 / D-21).
 * Strictly `<10` tools, zero `delete`, explicit `projectId` on every business tool,
 * and stateless multi-window-safe `syncHeader` on every project response.
 */
export function createRenoblockMcpServer(store: ProjectStore, reqCtx: McpRequestContext): McpServer {
  const server = new McpServer(
    { name: "renoblock", version: "0.1.0-alpha.1" },
    { capabilities: { tools: {} } },
  );
  const actor = `mcp:${reqCtx.client}`;
  const runWithAiBusy = async <T>(projectId: string, tool: string, fn: () => Promise<T>): Promise<T> => {
    store.beginAiBusy(projectId, reqCtx.client, tool);
    try {
      return await fn();
    } finally {
      store.endAiBusy(projectId, "completed");
    }
  };
  const markAiSynced = (projectId: string, tool: string, revision?: number): void => {
    store.recordAiSync(projectId, reqCtx.client, revision);
    store.events.recordClientSeen(reqCtx.client, tool, projectId, {
      synced: true,
      ...(revision !== undefined ? { syncedRevision: revision } : {}),
    });
  };

  // 1. projects (list | overview | create | configure | scan_world | create_from_world | request_scope — strictly NO delete!)
  server.registerTool(
    "projects",
    {
      title: "Manage Renoblock Projects, Read-Only World Windows & Chunk Scope",
      description:
        "List projects, inspect full project overview + renders (including whole-world scope & dimensions), create a project from a .litematic / .schem / .nbt blueprint file, scan a read-only .mca world (scan_world), extract a clean world window with automatic out-of-box boundary lock injection (create_from_world), request chunk work-scope expansion under P0-5 anti-bypass rules (request_scope), or configure profile/zoneRules/survivalFilter/displayName. Never deletes projects and never writes to world directories.",
      inputSchema: {
        action: z.enum([
          "list",
          "overview",
          "create",
          "configure",
          "scan_world",
          "create_from_world",
          "request_scope",
        ]),
        projectId: z.string().optional(),
        schematicPath: z.string().optional(),
        regionName: z.string().optional(),
        worldDir: z
          .string()
          .optional()
          .describe('For action="scan_world"|"create_from_world": path to read-only Minecraft world save directory'),
        dimensionId: z
          .string()
          .optional()
          .describe('For action="scan_world"|"create_from_world"|"request_scope": dimension ID (e.g. minecraft:overworld, minecraft:the_nether, minecraft:the_end, or mod:dim)'),
        chunks: z
          .array(z.object({ cx: z.number().int(), cz: z.number().int() }))
          .min(1)
          .max(32)
          .optional()
          .describe('For action="request_scope": requested chunk coordinates [{ cx, cz }]'),
        reason: z
          .string()
          .optional()
          .describe('For action="request_scope": concise architectural rationale for requesting these chunks'),
        sampleRegions: z
          .union([
            z.number().int().min(0).max(32),
            z.array(z.object({ rx: z.number().int(), rz: z.number().int() })).max(32),
          ])
          .optional()
          .describe('For action="scan_world": count of top populated regions to sample or explicit [{rx,rz}] region coords (candidateHintsOnly)'),
        bounds: Bounds3Schema.optional().describe(
          'For action="create_from_world": inclusive world coordinate box { min: {x,y,z}, max: {x,y,z} }',
        ),
        maxTraceDepth: z
          .number()
          .int()
          .min(1)
          .max(256)
          .optional()
          .describe('For action="create_from_world": out-of-box boundary dependency trace depth (default 64)'),
        allowUnsetPreview: z
          .boolean()
          .optional()
          .describe('For action="create_from_world": return read-only coverage preview instead of throwing when window contains UNSET/SKIP chunks'),
        displayName: z.string().optional(),
        buildProfile: z.enum(["survival_base", "creative_landmark"]).optional(),
        customPackPaths: z.array(z.string()).optional(),
        zoneRules: z.array(ZoneIntentRuleSchema).optional(),
        survivalFilter: SurvivalFilterPatchSchema.optional(),
        maxExpandBlocks: z.number().int().min(0).max(48).nullable().optional(),
        requireWebUiApproval: z.boolean().optional(),
        edgePolicy: z.enum(["preserve_seamless", "standalone_framed", "ask_if_cut"]).optional(),
        expectedRevision: z.number().int().min(1).optional(),
        opId: z.string().optional(),
        layout: z.enum(["separate", "grid"]).optional(),
        target: z.enum(["current", "base"]).optional(),
        skipRender: z.boolean().optional(),
        sections: z
          .array(z.enum(["sync", "zones", "annotations", "groups", "skeleton", "paths", "handoff"]))
          .optional()
          .describe('For action="overview": return only the requested compact sections (omits 30KB skeleton & renders unless requested)'),
      },
    },
    async (args) => {
      try {
        store.events.recordClientSeen(reqCtx.client, `projects:${args.action}`, args.projectId);
        if (args.action === "list") {
          return formatToolResponse(
            {
              activeWebUiProjectId: store.getActiveWebUiProject(),
              projects: store.listProjects(),
            },
            undefined,
            reqCtx,
          );
        }
        if (args.action === "scan_world") {
          if (!args.worldDir) throw new Error('projects(action="scan_world") requires `worldDir`');
          const scanned = await store.scanWorld({
            worldDir: args.worldDir,
            dimensionId: args.dimensionId,
            sampleRegions: args.sampleRegions,
          });
          return formatToolResponse(scanned as unknown as Record<string, unknown>, undefined, reqCtx);
        }
        if (args.action === "create_from_world") {
          if (!args.worldDir) throw new Error('projects(action="create_from_world") requires `worldDir`');
          if (!args.bounds) throw new Error('projects(action="create_from_world") requires `bounds: { min, max }`');
          const created = await store.createProjectFromWorld({
            worldDir: args.worldDir,
            dimensionId: args.dimensionId,
            bounds: args.bounds as Bounds3,
            displayName: args.displayName,
            buildProfile: args.buildProfile,
            customPackPaths: args.customPackPaths,
            maxTraceDepth: args.maxTraceDepth,
            skipRender: args.skipRender,
            layout: args.layout ?? reqCtx.defaultLayout,
            allowUnsetPreview: args.allowUnsetPreview,
            actor,
          });
          if (created.previewOnly) {
            return formatToolResponse(created as unknown as Record<string, unknown>, undefined, reqCtx);
          }
          markAiSynced(
            created.state.record.projectId,
            "projects:create_from_world",
            created.state.record.revision,
          );
          const recScript = store.getRecommendedScriptPath(created.state);
          return formatToolResponse(
            {
              projectId: created.state.record.projectId,
              displayName: created.state.record.displayName,
              syncHeader: created.syncHeader,
              activeResourcePacks: store.getActiveResourcePacksSummary(created.state),
              compactSkeleton: created.compactSkeleton,
              analysisPaths: created.analysisPaths,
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
              ...(created.is2dFallback ? { is2dFallback: true, fallbackNotice: created.fallbackNotice } : {}),
              ...(created.renderError ? { renderError: created.renderError } : {}),
              recommendedScriptPath: recScript,
            },
            created.images,
            reqCtx,
          );
        }
        if (args.action === "create") {
          if (!args.schematicPath) throw new Error('projects(action="create") requires `schematicPath`');
          const created = await store.createProject({
            schematicPath: args.schematicPath,
            regionName: args.regionName,
            displayName: args.displayName,
            buildProfile: args.buildProfile,
            customPackPaths: args.customPackPaths,
            actor,
            renderOverview: !args.skipRender,
            layout: args.layout ?? reqCtx.defaultLayout,
          });
          markAiSynced(created.state.record.projectId, "projects:create", created.state.record.revision);
          const recScript = store.getRecommendedScriptPath(created.state);
          return formatToolResponse(
            {
              projectId: created.state.record.projectId,
              displayName: created.state.record.displayName,
              syncHeader: created.syncHeader,
              activeResourcePacks: store.getActiveResourcePacksSummary(created.state),
              compactSkeleton: created.compactSkeleton,
              analysisPaths: created.analysisPaths,
              vanillaAssetsMissing: created.vanillaAssetsMissing,
              ...(created.is2dFallback ? { is2dFallback: true, fallbackNotice: created.fallbackNotice } : {}),
              ...(created.renderError ? { renderError: created.renderError } : {}),
              recommendedScriptPath: recScript,
            },
            created.images,
            reqCtx,
          );
        }
        if (!args.projectId) {
          throw new Error(`projects(action="${args.action}") requires explicit \`projectId\``);
        }
        if (args.action === "request_scope") {
          if (!args.chunks || args.chunks.length === 0) {
            throw new Error('projects(action="request_scope") requires non-empty `chunks: [{ cx, cz }]`');
          }
          const reqRes = await runWithAiBusy(args.projectId, "projects:request_scope", () =>
            store.requestAiWorldScopeExpansion(args.projectId!, {
              dimensionId: args.dimensionId,
              chunks: args.chunks!,
              reason: args.reason,
              client: reqCtx.client,
              expectedRevision: args.expectedRevision,
            }),
          );
          markAiSynced(args.projectId, "projects:request_scope", reqRes.syncHeader.currentRevision);
          return formatToolResponse(
            {
              outcome: reqRes.outcome,
              syncHeader: reqRes.syncHeader,
              dimensionId: reqRes.dimensionId,
              ...("addedChunks" in reqRes ? { addedChunks: reqRes.addedChunks } : {}),
              ...("proposal" in reqRes ? { proposal: reqRes.proposal, proposalReasons: reqRes.proposalReasons } : {}),
              ...("rejectedChunks" in reqRes
                ? {
                    reasonCode: reqRes.reasonCode,
                    rejectedChunks: reqRes.rejectedChunks,
                    message: reqRes.message,
                  }
                : {}),
              worldScope: reqRes.scope,
              islands: reqRes.islands,
            },
            undefined,
            reqCtx,
          );
        }
        if (args.action === "overview") {
          const requestedSections = args.sections as readonly OverviewSection[] | undefined;
          const ov = await store.getProjectOverview({
            projectId: args.projectId,
            layout: args.layout ?? reqCtx.defaultLayout,
            target: args.target,
            skipRender: args.skipRender,
            sections: requestedSections,
          });
          markAiSynced(args.projectId, "projects:overview", ov.state.record.revision);
          const recScript = store.getRecommendedScriptPath(ov.state);

          if (requestedSections && requestedSections.length > 0) {
            const want = new Set<OverviewSection>(requestedSections);
            const partial: Record<string, unknown> = {
              projectId: args.projectId,
              sections: [...want],
            };
            if (want.has("sync")) {
              partial.syncHeader = ov.syncHeader;
              partial.isActiveInWebUi = store.getActiveWebUiProject() === args.projectId;
              partial.buildProfile = ov.state.record.buildProfile;
              partial.versionId = ov.state.record.versionId;
              partial.settingsOrigin = ov.settingsOrigin;
              partial.workspaceScriptInSync = ov.workspaceScriptInSync;
              partial.edgePolicy = ov.state.record.edgePolicy ?? "ask_if_cut";
              partial.requireWebUiApproval = Boolean(ov.state.record.requireWebUiApproval);
              partial.approvalBindingStatus = ov.approvalBindingStatus;
              partial.activeResourcePacks = store.getActiveResourcePacksSummary(ov.state);
              partial.activePlan = store.getActivePlan(ov.state) ?? null;
              partial.handoffSummary = ov.handoffSummary;
              if (ov.rebasedLiveSiteDigest) partial.rebasedLiveSiteDigest = ov.rebasedLiveSiteDigest;
              if (ov.confirmedHandEditNotes) partial.confirmedHandEditNotes = ov.confirmedHandEditNotes;
              if (ov.handEditAdvisoryReminder) partial.handEditAdvisoryReminder = ov.handEditAdvisoryReminder;
              if (ov.isWholeWorld) {
                partial.isWholeWorld = true;
                partial.hasActiveWindow = ov.hasActiveWindow;
                partial.activeWindow = ov.activeWindow ?? null;
                partial.worldScope = ov.worldScope;
                partial.islands = ov.islands;
                partial.availableDimensions = ov.availableDimensions;
                partial.worldDeltaSummary = ov.worldDeltaSummary ?? null;
              }
            }
            if (want.has("zones")) {
              partial.zoneRules = ov.state.record.zoneRules;
              partial.survivalFilter = ov.state.record.survivalFilter;
              if (ov.isWholeWorld) {
                partial.worldScope = ov.worldScope;
                partial.islands = ov.islands;
              }
            }
            if (want.has("annotations")) {
              partial.annotations = ov.annotations;
            }
            if (want.has("groups")) {
              partial.workspaceScriptInSync = ov.workspaceScriptInSync;
              if (ov.activeGroups) partial.activeGroups = ov.activeGroups;
              if (ov.latestAuditSummary) partial.latestAuditSummary = ov.latestAuditSummary;
              partial.disabledGroupIds = ov.state.disabledGroupIds;
              partial.rejectedGroupIds = ov.state.rejectedGroupIds ?? [];
            }
            if (want.has("skeleton")) {
              partial.compactSkeleton = ov.compactSkeleton;
            }
            if (want.has("paths")) {
              partial.analysisPaths = ov.analysisPaths;
              partial.recommendedScriptPath = recScript;
            }
            if (want.has("handoff")) {
              partial.handoffSummary = ov.handoffSummary;
            }
            if (ov.is2dFallback) {
              partial.is2dFallback = true;
              partial.fallbackNotice = ov.fallbackNotice;
            }
            if (ov.renderError) partial.renderError = ov.renderError;
            return formatToolResponse(partial, ov.images, reqCtx);
          }

          return formatToolResponse(
            {
              syncHeader: ov.syncHeader,
              isActiveInWebUi: store.getActiveWebUiProject() === args.projectId,
              buildProfile: ov.state.record.buildProfile,
              versionId: ov.state.record.versionId,
              versionContext: ov.versionContext,
              settingsOrigin: ov.settingsOrigin,
              workspaceScriptInSync: ov.workspaceScriptInSync,
              zoneRules: ov.state.record.zoneRules,
              annotations: ov.annotations,
              survivalFilter: ov.state.record.survivalFilter,
              edgePolicy: ov.state.record.edgePolicy ?? "ask_if_cut",
              requireWebUiApproval: Boolean(ov.state.record.requireWebUiApproval),
              approvalBindingStatus: ov.approvalBindingStatus,
              handoffSummary: ov.handoffSummary,
              ...(ov.isWholeWorld
                ? {
                    isWholeWorld: true,
                    hasActiveWindow: ov.hasActiveWindow,
                    activeWindow: ov.activeWindow ?? null,
                    worldScope: ov.worldScope,
                    islands: ov.islands,
                    availableDimensions: ov.availableDimensions,
                    worldDeltaSummary: ov.worldDeltaSummary ?? null,
                  }
                : {}),
              ...(ov.rebasedLiveSiteDigest ? { rebasedLiveSiteDigest: ov.rebasedLiveSiteDigest } : {}),
              ...(ov.confirmedHandEditNotes ? { confirmedHandEditNotes: ov.confirmedHandEditNotes } : {}),
              ...(ov.handEditAdvisoryReminder ? { handEditAdvisoryReminder: ov.handEditAdvisoryReminder } : {}),
              activeResourcePacks: store.getActiveResourcePacksSummary(ov.state),
              activePlan: store.getActivePlan(ov.state),
              ...(ov.activeGroups ? { activeGroups: ov.activeGroups } : {}),
              latestAuditSummary: ov.latestAuditSummary,
              compactSkeleton: ov.compactSkeleton,
              analysisPaths: ov.analysisPaths,
              vanillaAssetsMissing: ov.vanillaAssetsMissing,
              ...(ov.is2dFallback ? { is2dFallback: true, fallbackNotice: ov.fallbackNotice } : {}),
              ...(ov.renderError ? { renderError: ov.renderError } : {}),
              recommendedScriptPath: recScript,
            },
            ov.images,
            reqCtx,
          );
        }
        // action === "configure"
        if (args.expectedRevision === undefined) {
          throw new Error('projects(action="configure") requires `expectedRevision`');
        }
        if (args.requireWebUiApproval !== undefined) {
          throw new Error(
            `FORBIDDEN_PLAYER_ONLY_SETTING: MCP AI host (${actor}) cannot change requireWebUiApproval. Only the player (WebUI/CLI) can modify approval gates.`,
          );
        }
        const cfg = await runWithAiBusy(args.projectId, "projects:configure", () =>
          store.configureProject({
            projectId: args.projectId!,
            expectedRevision: args.expectedRevision!,
            opId: args.opId,
            actor,
            patch: {
              displayName: args.displayName,
              buildProfile: args.buildProfile,
              customPackPaths: args.customPackPaths,
              zoneRules: args.zoneRules as readonly ZoneIntentRule[] | undefined,
              survivalFilter: args.survivalFilter,
              maxExpandBlocks: args.maxExpandBlocks,
              requireWebUiApproval: args.requireWebUiApproval,
              edgePolicy: args.edgePolicy,
            },
          }),
        );
        markAiSynced(args.projectId, "projects:configure", cfg.state.record.revision);
        return formatToolResponse(
          {
            syncHeader: cfg.syncHeader,
            warnings: cfg.warnings,
            replayedFromOpId: cfg.replayedFromOpId ?? false,
            zoneRules: cfg.state.record.zoneRules,
            survivalFilter: cfg.state.record.survivalFilter,
          },
          undefined,
          reqCtx,
        );
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // 2. inspect_space (slice | elevation | locks | probe | trace | pack_blocks | query | point | dark_spots | heightmap | export_workspace | compare_candidate | exemplar_preview | reconcile_live)
  server.registerTool(
    "inspect_space",
    {
      title: "Inspect Build Geometry, Blocks, Points, Dark Spots, Heightmap, Locks, Exemplar Preview & Live-Site Reconciliation",
      description:
        "Deterministic read-only spatial probes: ruled 2D slice (batch coords[]), orthogonal N/S/E/W facade elevation sheets, compact locks summary, aggregated region probe, base-anchored network trace, pack texture compare, untruncated block histogram + coord lookup (query), batch 1..32 voxel properties/lock lookup (point), filtered spawnable dark-spot coords (dark_spots), natural terrain 2D heightmap (heightmap), strictly desensitized local workspace bundle export (export_workspace), pure read-only full .litematic candidate comparison (compare_candidate), two-phase read-only exemplar transfer preview writing candidate transferablePatch JSON without mutating project (exemplar_preview), or tri-way live-site construction ledger reconciliation (reconcile_live).",
      inputSchema: {
        projectId: z.string().min(1),
        mode: z.enum([
          "slice",
          "strip",
          "elevation",
          "locks",
          "probe",
          "trace",
          "pack_blocks",
          "query",
          "point",
          "dark_spots",
          "heightmap",
          "export_workspace",
          "compare_candidate",
          "exemplar_preview",
          "reconcile_live",
        ]),
        target: z.enum(["current", "base"]).optional(),
        axis: z.enum(["x", "y", "z"]).optional(),
        along: z.enum(["x", "z"]).optional().describe('For mode="strip": primary row axis ("x"|"z", defaults to longer horizontal axis)'),
        coord: z.number().int().optional(),
        coords: z.array(z.number().int()).max(6).optional(),
        sliceMode: z.enum(["blocks", "locks", "both"]).optional(),
        facing: z.enum(["north", "south", "east", "west", "all"]).optional(),
        includeDepthMap: z.boolean().optional(),
        includeLocks: z.boolean().optional(),
        skipNatural: z.boolean().optional(),
        bbox: Bounds3Schema.optional(),
        start: Vec3Schema.optional(),
        networkKind: z.enum(["auto", "rail", "redstone", "waterway", "stair_shaft"]).optional(),
        blockIds: z
          .array(z.string())
          .max(24)
          .optional()
          .describe('Optional for mode="pack_blocks" (auto-selects up to 24 high-frequency & HIGH-drift blocks when omitted) or mode="query"'),
        clusterSummary: z
          .boolean()
          .optional()
          .describe('For mode="query": group matched coords by Y layer into contiguous [axis, start..end](count) spans instead of flat tuples'),
        maxSpan: z.number().int().min(8).max(48).optional(),
        points: z
          .array(z.union([Vec3Schema, z.array(z.number().int()).min(3).max(3)]))
          .max(32)
          .optional()
          .describe("For mode='point': 1..32 base-anchored [x,y,z] or {x,y,z} coordinates"),
        minY: z.number().int().optional().describe("For mode='dark_spots': minimum Y filter"),
        maxY: z.number().int().optional().describe("For mode='dark_spots': maximum Y filter"),
        darkSpotKind: z.enum(["enclosed", "night_only", "all"]).optional(),
        skipFoliage: z.boolean().optional().describe("For mode='heightmap': skip leaves/grass/flowers (default true)"),
        skipManmade: z.boolean().optional().describe("For mode='heightmap': skip manmade roofs/bridges (default true)"),
        maxCoordsPerBlock: z.number().int().min(1).max(512).optional(),
        includeText: z
          .boolean()
          .optional()
          .describe("For mode='point'|'query': request bounded untrusted blueprint text (signs/books/CustomName/command strings); requires player Global Settings allowAiBlueprintTextRead=true"),
        candidateLitematicPath: z
          .string()
          .optional()
          .describe("For mode='compare_candidate': path to external full .litematic candidate for pure read-only diff/verification (zero project mutation)"),
        candidateRegionName: z
          .string()
          .optional()
          .describe("For mode='compare_candidate': optional region name when candidate schematic has multiple regions"),
        boundaryTruncated: z
          .boolean()
          .optional()
          .describe("For mode='compare_candidate': flag when schematic vertical bounds are cropped"),
        beforeSchematicPath: z
          .string()
          .optional()
          .describe("For mode='exemplar_preview': optional before .litematic path (defaults to project base IR)"),
        afterSchematicPath: z
          .string()
          .optional()
          .describe("For mode='exemplar_preview': optional after .litematic path (defaults to current active materialized IR)"),
        exemplarBounds: Bounds3Schema.optional().describe(
          "For mode='exemplar_preview': inclusive source exemplar box { min, max }",
        ),
        targetAnchor: Vec3Schema.optional().describe(
          "For mode='exemplar_preview': target anchor min-corner { x, y, z } in project base coords",
        ),
        doNotCopyBounds: z.array(Bounds3Schema).max(32).optional(),
        targetDoNotCopyBounds: z.array(Bounds3Schema).max(32).optional(),
        transformD4: z
          .object({
            rotY: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
            mirrorX: z.boolean(),
          })
          .optional()
          .describe("For mode='exemplar_preview': horizontal D4 symmetry transform { rotY: 0|90|180|270, mirrorX: boolean }"),
        keepNotes: z.array(z.string()).max(32).optional(),
        changeNotes: z.array(z.string()).max(32).optional(),
        avoidNotes: z.array(z.string()).max(32).optional(),
        groupId: z.string().optional(),
        liveSchematicPath: z
          .string()
          .optional()
          .describe("For mode='reconcile_live': read-only path to live-site .litematic exported from in-game (optional for .mca world projects — auto re-reads world window when omitted)"),
        liveRegionName: z
          .string()
          .optional()
          .describe("For mode='reconcile_live': optional region name when live schematic has multiple regions"),
      },
    },
    async (args) => {
      try {
        store.events.recordClientSeen(reqCtx.client, `inspect_space:${args.mode}`, args.projectId);
        const normPoints = args.points?.map((p) =>
          Array.isArray(p) ? { x: p[0]!, y: p[1]!, z: p[2]! } : p,
        );
        const res = await store.inspectSpace({
          projectId: args.projectId,
          mode: args.mode,
          target: args.target,
          axis: args.axis,
          along: args.along,
          coord: args.coord,
          coords: args.coords,
          sliceMode: args.sliceMode,
          facing: args.facing as HorizontalDir | "all" | undefined,
          includeDepthMap: args.includeDepthMap,
          includeLocks: args.includeLocks,
          skipNatural: args.skipNatural,
          bbox: args.bbox as Bounds3 | undefined,
          start: args.start,
          networkKind: args.networkKind,
          blockIds: args.blockIds,
          clusterSummary: args.clusterSummary,
          maxSpan: args.maxSpan,
          points: normPoints,
          minY: args.minY,
          maxY: args.maxY,
          darkSpotKind: args.darkSpotKind,
          skipFoliage: args.skipFoliage,
          skipManmade: args.skipManmade,
          maxCoordsPerBlock: args.maxCoordsPerBlock,
          includeText: args.includeText,
          candidateLitematicPath: args.candidateLitematicPath,
          candidateRegionName: args.candidateRegionName,
          boundaryTruncated: args.boundaryTruncated,
          beforeSchematicPath: args.beforeSchematicPath,
          afterSchematicPath: args.afterSchematicPath,
          exemplarBounds: args.exemplarBounds as Bounds3 | undefined,
          targetAnchor: args.targetAnchor,
          doNotCopyBounds: args.doNotCopyBounds as readonly Bounds3[] | undefined,
          targetDoNotCopyBounds: args.targetDoNotCopyBounds as readonly Bounds3[] | undefined,
          transformD4: args.transformD4 as TransformD4 | undefined,
          keepNotes: args.keepNotes,
          changeNotes: args.changeNotes,
          avoidNotes: args.avoidNotes,
          groupId: args.groupId,
          liveSchematicPath: args.liveSchematicPath,
          liveRegionName: args.liveRegionName,
        });
        markAiSynced(args.projectId, `inspect_space:${args.mode}`, res.syncHeader.currentRevision);
        return formatToolResponse({ syncHeader: res.syncHeader, ...res.data }, res.images, reqCtx);
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // 3. render_view (strongly-typed panels + storyId cutaway + hideFluids + free 1st-person camera + night/darkspots)
  server.registerTool(
    "render_view",
    {
      title: "Render Custom 3D Views, Cutaways, Underwater X-Ray & Free 1st-Person Camera",
      description:
        "Render 1..4 custom 3D camera views (2x GPU SSAA, bbox zoom, storyId or inclusive cutY [min..max] cleanly clipping ceiling max+1, hideFluids to see underwater builds clearly, free 1st-person eye+lookAt camera for interiors/courtyards, nightMix warm lighting, or darkSpots highlights).",
      inputSchema: {
        projectId: z.string().min(1),
        target: z.enum(["current", "base"]).optional(),
        layout: z.enum(["separate", "grid"]).optional(),
        nightOverview: z.boolean().optional(),
        hideFluids: z.boolean().optional().describe("Hide water/lava while keeping underwater terrain & glass visible"),
        spectatorCut: z.boolean().optional().describe("Optional MC Spectator-mode backface culling on cutaways (default false = solid cross-section cap)"),
        focusBounds: Bounds3Schema.optional(),
        views: z.array(CustomViewRequestSchema).min(1).max(4).optional(),
      },
    },
    async (args) => {
      try {
        store.events.recordClientSeen(reqCtx.client, "render_view", args.projectId);
        const normalizedViews: (CustomViewRequest & {
          readonly storyId?: string;
          readonly focusBounds?: Bounds3;
          readonly clipBounds?: Bounds3;
          readonly preset?: "floorplan_cutaway";
        })[] | undefined = args.views?.map((v) => {
          const cutObj =
            typeof v.cutY === "number"
              ? { max: v.cutY }
              : v.cutY && typeof v.cutY === "object"
                ? {
                    ...(v.cutY.min !== undefined ? { min: v.cutY.min } : {}),
                    ...(v.cutY.max !== undefined ? { max: v.cutY.max } : {}),
                  }
                : undefined;
          const legacyTarget = v.bbox ?? v.target;
          return {
            angle: normalizeViewAngle(v.angle ?? (v.preset === "floorplan_cutaway" ? "top" : "SE")),
            ...(v.pitch !== undefined ? { pitch: normalizeViewPitch(v.pitch) } : {}),
            ...(v.mode !== undefined ? { mode: normalizeViewMode(v.mode) } : {}),
            ...(v.storyId ? { storyId: v.storyId } : {}),
            ...(cutObj ? { cutY: cutObj } : {}),
            ...(v.clipBounds ? { clipBounds: v.clipBounds as Bounds3 } : {}),
            ...(v.focusBounds ? { focusBounds: v.focusBounds as Bounds3 } : {}),
            ...(v.preset ? { preset: v.preset } : {}),
            ...(!v.clipBounds && legacyTarget ? { target: legacyTarget as "full" | Bounds3 } : {}),
            ...(v.label ? { label: v.label } : {}),
            ...(v.nightMix !== undefined ? { nightMix: v.nightMix } : {}),
            ...(v.showDarkSpots !== undefined ? { showDarkSpots: v.showDarkSpots } : {}),
            ...(v.hideFluids !== undefined ? { hideFluids: v.hideFluids } : {}),
            ...(v.spectatorCut !== undefined ? { spectatorCut: v.spectatorCut } : {}),
            ...(v.eye && v.lookAt ? { eye: v.eye, lookAt: v.lookAt } : {}),
            ...(v.fovDeg !== undefined ? { fovDeg: v.fovDeg } : {}),
          };
        });
        const rendered = await store.renderView({
          projectId: args.projectId,
          target: args.target,
          layout: args.layout ?? reqCtx.defaultLayout,
          nightOverview: args.nightOverview,
          hideFluids: args.hideFluids,
          spectatorCut: args.spectatorCut,
          focusBounds: args.focusBounds as Bounds3 | undefined,
          views: normalizedViews,
        });
        markAiSynced(args.projectId, "render_view", rendered.syncHeader.currentRevision);
        return formatToolResponse(
          {
            syncHeader: rendered.syncHeader,
            layout: rendered.layout,
            totalBytes: rendered.totalBytes,
            vanillaAssetsMissing: rendered.vanillaAssetsMissing,
            ...(rendered.is2dFallback ? { is2dFallback: true, fallbackNotice: rendered.fallbackNotice } : {}),
          },
          rendered.images,
          reqCtx,
        );
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // 4. propose_plan (non-blocking chat_or_ui default + SSE push to WebUI)
  server.registerTool(
    "propose_plan",
    {
      title: "Propose Renovation Plan & Register Landmarks",
      description:
        "Record the structured renovation plan (lineage anchors, contrast trims, planned groups, optional protected landmarks) and broadcast it to the 3D workbench. Non-blocking by default unless project requireWebUiApproval=true.",
      inputSchema: {
        projectId: z.string().min(1),
        expectedRevision: z.number().int().min(1),
        opId: z.string().optional(),
        summary: z.string().min(1),
        preserveLineage: z.boolean(),
        recycledAnchors: z.array(z.string()),
        contrastTrimBlocks: z.array(z.string()),
        plannedGroups: z
          .array(
            z.object({
              groupId: z.string().min(1),
              description: z.string().min(1),
              bounds: Bounds3Schema.optional().describe(
                "Optional base-anchored 3D bounding box so users can click to inspect this planned area in WebUI before construction",
              ),
            }),
          )
          .min(1),
        registeredLandmarks: z
          .array(
            z.object({
              label: z.string().min(1),
              bounds: Bounds3Schema,
              protection: z.enum(["none", "tweakable", "strict"]),
            }),
          )
          .optional(),
      },
    },
    async (args) => {
      try {
        store.events.recordClientSeen(reqCtx.client, "propose_plan", args.projectId);
        const res = await runWithAiBusy(args.projectId, "propose_plan", () =>
          store.proposePlan({
            projectId: args.projectId,
            expectedRevision: args.expectedRevision,
            opId: args.opId,
            actor,
            summary: args.summary,
            preserveLineage: args.preserveLineage,
            recycledAnchors: args.recycledAnchors,
            contrastTrimBlocks: args.contrastTrimBlocks,
            plannedGroups: args.plannedGroups,
            registeredLandmarks: args.registeredLandmarks,
          }),
        );
        markAiSynced(args.projectId, "propose_plan", res.syncHeader.currentRevision);
        return formatToolResponse(
          {
            syncHeader: res.syncHeader,
            plan: res.plan,
            warnings: res.warnings,
            replayedFromOpId: res.replayedFromOpId ?? false,
          },
          undefined,
          reqCtx,
        );
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // 5. script_apply (scriptPath | scriptSource | patchPath | candidateLitematicPath -> verify -> audit -> BOM -> render)
  server.registerTool(
    "script_apply",
    {
      title: "Commit & Verify Renovation Script, GroupedPatchArtifact, or Candidate .litematic",
      description:
        "Commit and verify a renovation iteration via JS script (`scriptPath` preferred or `scriptSource`), a verified JSON `GroupedPatchArtifact` (`patchPath`), or a full `.litematic` candidate diff (`candidateLitematicPath`; note: candidate file stays read-only, while a passing commit advances the project iteration — use `inspect_space(mode='compare_candidate')` for pure read-only comparison without mutating the project). Enforces locks, whitelist, sidecar integrity, indirect connection-family settlement, survival/redstone/lighting audits, and Zero Silent Alteration PASS.",
      inputSchema: {
        projectId: z.string().min(1),
        expectedRevision: z.number().int().min(1),
        opId: z.string().optional(),
        scriptPath: z.string().optional(),
        scriptSource: z.string().optional(),
        patchPath: z.string().optional().describe("Path to a JSON GroupedPatchArtifact (schemaVersion=1)"),
        candidateLitematicPath: z
          .string()
          .optional()
          .describe("Path to an external full .litematic candidate to diff, verify, and commit if passing (candidate file stays read-only)"),
        boundaryTruncated: z
          .boolean()
          .optional()
          .describe("Flag when schematic vertical bounds are cropped (pauses vertical wall cascades touching y=0 or y=size.y-1)"),
        summary: z.string().optional(),
        seed: z.number().int().optional(),
        layout: z.enum(["separate", "grid"]).optional(),
        nightPanel4: z.boolean().optional(),
        skipRender: z.boolean().optional().describe("Skip 3D render for fast (<1s) compile + diff + audit iteration"),
      },
    },
    async (args) => {
      try {
        store.events.recordClientSeen(reqCtx.client, "script_apply", args.projectId);
        const res = await runWithAiBusy(args.projectId, "script_apply", () =>
          store.applyScript({
            projectId: args.projectId,
            expectedRevision: args.expectedRevision,
            opId: args.opId,
            actor,
            scriptPath: args.scriptPath,
            scriptSource: args.scriptSource,
            patchPath: args.patchPath,
            candidateLitematicPath: args.candidateLitematicPath,
            boundaryTruncated: args.boundaryTruncated,
            summary: args.summary,
            seed: args.seed,
            layout: args.layout ?? "grid",
            nightPanel4: args.nightPanel4,
            skipRender: args.skipRender,
          }),
        );
        markAiSynced(args.projectId, "script_apply", res.syncHeader.currentRevision);
        return formatToolResponse(
          {
            ok: res.ok,
            syncHeader: res.syncHeader,
            replayedFromOpId: res.replayedFromOpId ?? false,
            ...(res.activeIterationKept !== undefined ? { activeIterationKept: res.activeIterationKept } : {}),
            ...(res.iteration ? { iteration: res.iteration } : {}),
            lint: res.lint,
            ...(res.workerError ? { workerError: res.workerError } : {}),
            ...(res.impact ? { impact: res.impact } : {}),
            ...(res.diff ? { diff: res.diff } : {}),
            ...(res.errorsCompact && res.errorsCompact.length > 0 ? { errorsCompact: res.errorsCompact } : {}),
            ...(res.unverifiedReasonsSummary && res.unverifiedReasonsSummary.length > 0
              ? { unverifiedReasonsSummary: res.unverifiedReasonsSummary }
              : {}),
            ...(res.smartFocusedRender ? { smartFocusedRender: true } : {}),
            ...(res.auditSummary ? { auditSummary: res.auditSummary } : {}),
            ...(res.bomSummary ? { bomSummary: res.bomSummary } : {}),
            ...(res.lightDiag ? { lightDiag: res.lightDiag } : {}),
            ...(res.expandWarnings && res.expandWarnings.length > 0 ? { expandWarnings: res.expandWarnings } : {}),
            ...(res.logs && res.logs.length > 0 ? { logs: res.logs } : {}),
            ...(res.vanillaAssetsMissing !== undefined ? { vanillaAssetsMissing: res.vanillaAssetsMissing } : {}),
            ...(res.is2dFallback ? { is2dFallback: true, fallbackNotice: res.fallbackNotice } : {}),
            ...(res.renderError ? { renderError: res.renderError } : {}),
          },
          res.images,
          reqCtx,
        );
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // 6. script_history (list | get | rollback)
  server.registerTool(
    "script_history",
    {
      title: "Inspect or Rollback Script Iterations",
      description:
        "List past renovation iterations, retrieve exact script source and audit paths for an iteration, or roll back to an earlier iteration (or 0 for unmodified base).",
      inputSchema: {
        projectId: z.string().min(1),
        action: z.enum(["list", "get", "rollback"]),
        iteration: z.number().int().min(0).optional(),
        expectedRevision: z.number().int().min(1).optional(),
        opId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        store.events.recordClientSeen(reqCtx.client, `script_history:${args.action}`, args.projectId);
        const runHistory = () =>
          store.getScriptHistory({
            projectId: args.projectId,
            action: args.action,
            iteration: args.iteration,
            expectedRevision: args.expectedRevision,
            opId: args.opId,
            actor,
          });
        const res =
          args.action === "rollback"
            ? await runWithAiBusy(args.projectId, "script_history:rollback", runHistory)
            : await runHistory();
        const rev = (res.syncHeader as { currentRevision?: number } | undefined)?.currentRevision;
        markAiSynced(args.projectId, `script_history:${args.action}`, rev);
        return formatToolResponse(res, undefined, reqCtx);
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // 7. manage_groups (list | toggle | trial_revert | trial_revert_all)
  server.registerTool(
    "manage_groups",
    {
      title: "Toggle Groups or Trial-Revert Groups",
      description:
        "List renovation groups, enable/disable groups independently, run `trial_revert` on a specific groupId, or run `trial_revert_all` to verify every group in one call.",
      inputSchema: z
        .object({
          projectId: z.string().min(1),
          action: z.enum(["list", "toggle", "trial_revert", "trial_revert_all"]),
          groupId: z.string().optional(),
          enabled: z.boolean().optional(),
          enabledGroupIds: z.array(z.string()).optional(),
          decision: z.enum(["enabled", "temporarily_hidden", "deferred", "permanently_rejected"]).optional(),
          reason: z.string().optional(),
          expectedRevision: z.number().int().min(1).optional(),
          opId: z.string().optional(),
        })
        .passthrough(),
    },
    async (args) => {
      try {
        store.events.recordClientSeen(reqCtx.client, `manage_groups:${args.action}`, args.projectId);
        // Preserve server-side rejection if an AI client manually passes hidden player-only parameters
        const rawArgs = args as Record<string, unknown>;
        const permanentReject =
          typeof rawArgs.permanentReject === "boolean" ? rawArgs.permanentReject : undefined;
        const restoreRejected =
          typeof rawArgs.restoreRejected === "boolean" ? rawArgs.restoreRejected : undefined;
        const runGroups = () =>
          store.manageGroups({
            projectId: args.projectId,
            action: args.action,
            groupId: args.groupId,
            enabled: args.enabled,
            enabledGroupIds: args.enabledGroupIds,
            permanentReject,
            restoreRejected,
            decision: args.decision as GroupToggleState | undefined,
            reason: args.reason,
            expectedRevision: args.expectedRevision,
            opId: args.opId,
            actor,
          });
        const res =
          args.action === "toggle"
            ? await runWithAiBusy(args.projectId, "manage_groups:toggle", runGroups)
            : await runGroups();
        const rev = (res.syncHeader as { currentRevision?: number } | undefined)?.currentRevision;
        markAiSynced(args.projectId, `manage_groups:${args.action}`, rev);
        return formatToolResponse(res, undefined, reqCtx);
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // 8. export_delivery (.litematic / .schem / .nbt + Recycle-First BOM JSON/Markdown)
  server.registerTool(
    "export_delivery",
    {
      title: "Export Aligned Blueprint (.litematic / .schem / .nbt) and Survival BOM",
      description:
        "Export the current materialized build (respecting active groups, auto-trimmed air bounds, and exact alignment) as a lossless .litematic, Sponge .schem, or Vanilla Structure .nbt alongside Recycle-First survival BOM (JSON & Markdown). Blocks lossy format conversions with EXPORT_FORMAT_LOSSY_BLOCKED unless allowFormatLossyFields=true.",
      inputSchema: {
        projectId: z.string().min(1),
        expectedRevision: z.number().int().min(1),
        outputPath: z.string().optional(),
        format: z.enum(["litematic", "schem", "nbt"]).optional(),
        allowFormatLossyFields: z.boolean().optional(),
        recycleFirst: z.boolean().optional(),
        allowDiagnosticDraft: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        store.events.recordClientSeen(reqCtx.client, "export_delivery", args.projectId);
        const res = await store.exportDelivery({
          projectId: args.projectId,
          expectedRevision: args.expectedRevision,
          outputPath: args.outputPath,
          format: args.format,
          allowFormatLossyFields: args.allowFormatLossyFields,
          recycleFirst: args.recycleFirst,
          allowDiagnosticDraft: args.allowDiagnosticDraft,
        });
        return formatToolResponse(res as unknown as Record<string, unknown>, undefined, reqCtx);
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // 9. get_guide (on-demand craft guides & API cheatsheet)
  server.registerTool(
    "get_guide",
    {
      title: "Load On-Demand Renovation Craft Guide",
      description:
        "Read concise original craft references on demand: aesthetics (depth/proportion/lineage), anti_ai_slop (pilot_bay/structural remastering/keep_as_is), roof_and_openings, palette_and_light, survival_rules, api_cheatsheet, or all.",
      inputSchema: {
        topic: z.enum(["aesthetics", "anti_ai_slop", "roof_and_openings", "palette_and_light", "survival_rules", "api_cheatsheet", "all"]),
      },
    },
    async (args) => {
      try {
        store.events.recordClientSeen(reqCtx.client, `get_guide:${args.topic}`);
        const guide = loadGuideContent(args.topic as GuideTopic);
        return {
          content: [{ type: "text", text: guide.content }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  return server;
}
