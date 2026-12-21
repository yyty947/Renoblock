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
import type { Bounds3, HorizontalDir, ZoneIntentRule } from "@renoblock/contracts";
import { ConflictRevisionStaleError } from "./concurrency.js";
import { loadGuideContent, type GuideTopic } from "./guides.js";
import type { ProjectStore, SavedImageArtifact } from "./project-store.js";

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
    .describe("Camera compass direction: N, S, E, W, NE, NW, SE, SW, or top"),
  pitch: z.union([z.enum(["eye", "iso", "high"]), z.number()]).optional(),
  mode: z.enum(["textured", "locks", "clay", "manmade"]).optional(),
  cutY: z
    .union([
      z.number().int(),
      z.object({ min: z.number().int().optional(), max: z.number().int().optional() }),
    ])
    .optional(),
  bbox: Bounds3Schema.optional(),
  target: z.union([z.literal("full"), Bounds3Schema]).optional(),
  label: z.string().optional(),
  nightMix: z.number().min(0).max(1).optional(),
  showDarkSpots: z.boolean().optional(),
});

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
    { type: "text", text: JSON.stringify(enriched, null, 2) },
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
      content: [{ type: "text", text: JSON.stringify(err.toPayload(), null, 2) }],
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: "TOOL_ERROR", message }, null, 2) }],
  };
}

/**
 * Creates a fresh stateless `McpServer` bound to 9 focused tools (D-20 / D-21).
 * Strictly `<10` tools, zero `delete`, explicit `projectId` on every business tool,
 * and stateless multi-window-safe `syncHeader` on every project response.
 */
export function createRenoblockMcpServer(store: ProjectStore, reqCtx: McpRequestContext): McpServer {
  const server = new McpServer(
    { name: "renoblock", version: "0.0.1" },
    { capabilities: { tools: {} } },
  );
  const actor = `mcp:${reqCtx.client}`;

  // 1. projects (list | overview | create | configure — strictly NO delete!)
  server.registerTool(
    "projects",
    {
      title: "Manage Renoblock Projects",
      description:
        "List projects, inspect full project overview + renders, create a project from a .litematic file, or configure profile/zoneRules/survivalFilter/displayName. Never deletes projects.",
      inputSchema: {
        action: z.enum(["list", "overview", "create", "configure"]),
        projectId: z.string().optional(),
        schematicPath: z.string().optional(),
        displayName: z.string().optional(),
        buildProfile: z.enum(["survival_base", "creative_landmark"]).optional(),
        customPackPaths: z.array(z.string()).optional(),
        zoneRules: z.array(ZoneIntentRuleSchema).optional(),
        survivalFilter: SurvivalFilterPatchSchema.optional(),
        maxExpandBlocks: z.number().int().min(0).max(48).nullable().optional(),
        requireWebUiApproval: z.boolean().optional(),
        expectedRevision: z.number().int().min(1).optional(),
        opId: z.string().optional(),
        layout: z.enum(["separate", "grid"]).optional(),
        target: z.enum(["current", "base"]).optional(),
        skipRender: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        store.events.recordClientSeen(reqCtx.client, `projects:${args.action}`, args.projectId);
        if (args.action === "list") {
          return formatToolResponse({ projects: store.listProjects() }, undefined, reqCtx);
        }
        if (args.action === "create") {
          if (!args.schematicPath) throw new Error('projects(action="create") requires `schematicPath`');
          const created = await store.createProject({
            schematicPath: args.schematicPath,
            displayName: args.displayName,
            buildProfile: args.buildProfile,
            customPackPaths: args.customPackPaths,
            actor,
            renderOverview: !args.skipRender,
            layout: args.layout ?? reqCtx.defaultLayout,
          });
          const recScript = created.state.sourceDir
            ? path.join(created.state.sourceDir, `renoblock_${created.state.record.projectId}.mjs`)
            : `./renoblock_${created.state.record.projectId}.mjs`;
          return formatToolResponse(
            {
              projectId: created.state.record.projectId,
              displayName: created.state.record.displayName,
              syncHeader: created.syncHeader,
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
        if (args.action === "overview") {
          const ov = await store.getProjectOverview({
            projectId: args.projectId,
            layout: args.layout ?? reqCtx.defaultLayout,
            target: args.target,
            skipRender: args.skipRender,
          });
          const recScript = ov.state.sourceDir
            ? path.join(ov.state.sourceDir, `renoblock_${args.projectId}.mjs`)
            : `./renoblock_${args.projectId}.mjs`;
          return formatToolResponse(
            {
              syncHeader: ov.syncHeader,
              buildProfile: ov.state.record.buildProfile,
              versionId: ov.state.record.versionId,
              zoneRules: ov.state.record.zoneRules,
              survivalFilter: ov.state.record.survivalFilter,
              activePlan: store.getActivePlan(ov.state),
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
        const cfg = await store.configureProject({
          projectId: args.projectId,
          expectedRevision: args.expectedRevision,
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
          },
        });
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

  // 2. inspect_space (slice | elevation | locks | probe | trace | pack_blocks)
  server.registerTool(
    "inspect_space",
    {
      title: "Inspect Build Geometry, Locks, Elevations, and Pack Textures",
      description:
        "Deterministic spatial probes: ruled 2D slice (batch coords[]), orthogonal N/S/E/W facade elevation sheets with depth map, exact coordinate locks, region block/container probe, redstone/rail/waterway/stair network trace, or nearest-neighbor vanilla-vs-pack texture comparison.",
      inputSchema: {
        projectId: z.string().min(1),
        mode: z.enum(["slice", "elevation", "locks", "probe", "trace", "pack_blocks"]),
        target: z.enum(["current", "base"]).optional(),
        axis: z.enum(["x", "y", "z"]).optional(),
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
        blockIds: z.array(z.string()).max(16).optional(),
        maxSpan: z.number().int().min(8).max(48).optional(),
      },
    },
    async (args) => {
      try {
        store.events.recordClientSeen(reqCtx.client, `inspect_space:${args.mode}`, args.projectId);
        const res = await store.inspectSpace({
          projectId: args.projectId,
          mode: args.mode,
          target: args.target,
          axis: args.axis,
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
          maxSpan: args.maxSpan,
        });
        return formatToolResponse({ syncHeader: res.syncHeader, ...res.data }, res.images, reqCtx);
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // 3. render_view (strongly-typed panels + night/darkspots + separate/grid layout)
  server.registerTool(
    "render_view",
    {
      title: "Render Custom 3D Views & Close-Ups",
      description:
        "Render 1..4 custom 3D camera views (with 2x GPU SSAA, optional bbox zoom, cutY interior cutaway, nightMix warm lighting, or darkSpots red highlights) or a full night overview.",
      inputSchema: {
        projectId: z.string().min(1),
        target: z.enum(["current", "base"]).optional(),
        layout: z.enum(["separate", "grid"]).optional(),
        nightOverview: z.boolean().optional(),
        focusBounds: Bounds3Schema.optional(),
        views: z.array(CustomViewRequestSchema).min(1).max(4).optional(),
      },
    },
    async (args) => {
      try {
        store.events.recordClientSeen(reqCtx.client, "render_view", args.projectId);
        const normalizedViews: CustomViewRequest[] | undefined = args.views?.map((v) => {
          const cutObj =
            typeof v.cutY === "number"
              ? { max: v.cutY }
              : v.cutY && typeof v.cutY === "object"
                ? {
                    ...(v.cutY.min !== undefined ? { min: v.cutY.min } : {}),
                    ...(v.cutY.max !== undefined ? { max: v.cutY.max } : {}),
                  }
                : undefined;
          const targetBox = v.bbox ?? v.target;
          return {
            angle: normalizeViewAngle(v.angle),
            ...(v.pitch !== undefined ? { pitch: normalizeViewPitch(v.pitch) } : {}),
            ...(v.mode !== undefined ? { mode: normalizeViewMode(v.mode) } : {}),
            ...(cutObj ? { cutY: cutObj } : {}),
            ...(targetBox ? { target: targetBox as "full" | Bounds3 } : {}),
            ...(v.label ? { label: v.label } : {}),
            ...(v.nightMix !== undefined ? { nightMix: v.nightMix } : {}),
            ...(v.showDarkSpots !== undefined ? { showDarkSpots: v.showDarkSpots } : {}),
          };
        });
        const rendered = await store.renderView({
          projectId: args.projectId,
          target: args.target,
          layout: args.layout ?? reqCtx.defaultLayout,
          nightOverview: args.nightOverview,
          focusBounds: args.focusBounds as Bounds3 | undefined,
          views: normalizedViews,
        });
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
        plannedGroups: z.array(z.object({ groupId: z.string().min(1), description: z.string().min(1) })).min(1),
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
        const res = await store.proposePlan({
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
        });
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

  // 5. script_apply (scriptPath preferred! lint -> <200ms worker -> materialize -> audit -> BOM -> fast SSAA render)
  server.registerTool(
    "script_apply",
    {
      title: "Apply Renovation Script & Verify",
      description:
        "Lint, execute (isolated worker, 18s hard timeout), materialize, run survival/redstone/lighting audits, compute compact write diff + Recycle-First BOM, and render verification images. Prefer editing `./renoblock_<projectId>.mjs` with native file tools and passing `scriptPath`.",
      inputSchema: {
        projectId: z.string().min(1),
        expectedRevision: z.number().int().min(1),
        opId: z.string().optional(),
        scriptPath: z.string().optional(),
        scriptSource: z.string().optional(),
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
        const res = await store.applyScript({
          projectId: args.projectId,
          expectedRevision: args.expectedRevision,
          opId: args.opId,
          actor,
          scriptPath: args.scriptPath,
          scriptSource: args.scriptSource,
          summary: args.summary,
          seed: args.seed,
          layout: args.layout ?? reqCtx.defaultLayout,
          nightPanel4: args.nightPanel4,
          skipRender: args.skipRender,
        });
        return formatToolResponse(
          {
            ok: res.ok,
            syncHeader: res.syncHeader,
            replayedFromOpId: res.replayedFromOpId ?? false,
            ...(res.iteration ? { iteration: res.iteration } : {}),
            lint: res.lint,
            ...(res.workerError ? { workerError: res.workerError } : {}),
            ...(res.diff ? { diff: res.diff } : {}),
            ...(res.auditSummary ? { auditSummary: res.auditSummary } : {}),
            ...(res.bomSummary ? { bomSummary: res.bomSummary } : {}),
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
        const res = await store.getScriptHistory({
          projectId: args.projectId,
          action: args.action,
          iteration: args.iteration,
          expectedRevision: args.expectedRevision,
          opId: args.opId,
          actor,
        });
        return formatToolResponse(res, undefined, reqCtx);
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // 7. manage_groups (list | toggle | trial_revert)
  server.registerTool(
    "manage_groups",
    {
      title: "Toggle Groups or Trial-Revert a Group",
      description:
        "List renovation groups, enable/disable groups independently, or run `trial_revert` on a specific groupId to verify zero regressions when removed.",
      inputSchema: {
        projectId: z.string().min(1),
        action: z.enum(["list", "toggle", "trial_revert"]),
        groupId: z.string().optional(),
        enabled: z.boolean().optional(),
        enabledGroupIds: z.array(z.string()).optional(),
        expectedRevision: z.number().int().min(1).optional(),
        opId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        store.events.recordClientSeen(reqCtx.client, `manage_groups:${args.action}`, args.projectId);
        const res = await store.manageGroups({
          projectId: args.projectId,
          action: args.action,
          groupId: args.groupId,
          enabled: args.enabled,
          enabledGroupIds: args.enabledGroupIds,
          expectedRevision: args.expectedRevision,
          opId: args.opId,
          actor,
        });
        return formatToolResponse(res, undefined, reqCtx);
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // 8. export_delivery (.litematic + Recycle-First BOM JSON/Markdown)
  server.registerTool(
    "export_delivery",
    {
      title: "Export Aligned .litematic and Survival BOM",
      description:
        "Export the current materialized build (respecting active groups, auto-trimmed air bounds, and exact negativeShift alignment) as a lossless .litematic alongside Recycle-First survival BOM (JSON & Markdown).",
      inputSchema: {
        projectId: z.string().min(1),
        outputPath: z.string().optional(),
        recycleFirst: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        store.events.recordClientSeen(reqCtx.client, "export_delivery", args.projectId);
        const res = await store.exportDelivery({
          projectId: args.projectId,
          outputPath: args.outputPath,
          recycleFirst: args.recycleFirst,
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
        "Read concise original craft references on demand: aesthetics (depth/proportion/lineage), roof_and_openings, palette_and_light, survival_rules, api_cheatsheet, or all.",
      inputSchema: {
        topic: z.enum(["aesthetics", "roof_and_openings", "palette_and_light", "survival_rules", "api_cheatsheet", "all"]),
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
