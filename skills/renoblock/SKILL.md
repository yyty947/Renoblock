---
name: renoblock
description: Renovate existing Minecraft Java builds via the local Renoblock HTTP MCP daemon while preserving original silhouette, style lineage, redstone, entities, and survival playability.
---

# Renoblock Renovation Workflow

Renoblock renovates **existing** Minecraft builds without breaking survival mechanics, containers, villagers, or redstone. Always inspect first, preserve the original build's soul (`styleDna`), edit a full workspace script file, and verify visually + deterministically.

## 1. Standard 5-Step Loop

1. **Load project**: Call `projects(action="list")` or `projects(action="create", schematicPath=...)`, then `projects(action="overview", projectId=...)`.
   - Every response returns `syncHeader` (`currentRevision`, `activeConstraints`, `recentUserChanges`) and `analysisPaths` (`skeleton.json`, `locks_full.json`, `elevations_NSEW.txt`).
   - If your host sandbox blocks reading external cache paths directly, use `inspect_space` (`slice`, `elevation`, `locks`, `probe`, `trace`, `pack_blocks`) instead.
2. **Inspect before editing**: Read `compactSkeleton` and all overview renders (look carefully at back walls, overhangs, roof decks marked `skylight_deck`, and red/yellow/orange locks). Use `inspect_space(mode="elevation", facing="all")` and `inspect_space(mode="slice", coords=[...])` before cutting openings or shifting walls.
3. **Propose plan**: Call `propose_plan` with `expectedRevision`, `preserveLineage`, `recycledAnchors`, `contrastTrimBlocks`, `plannedGroups`, and any `registeredLandmarks`.
   - Default `approvalMode` is `chat_or_ui` (non-blocking). Only wait for WebUI approval when `syncHeader.activeConstraints.requireWebUiApproval === true`.
4. **Edit script file & apply**: Write/edit `./renoblock_<projectId>.mjs` in your current workspace using native file tools, then call:
   `script_apply({ projectId, expectedRevision, scriptPath: "./renoblock_<projectId>.mjs", summary: "..." })`
   - Always maintain the **full runnable file** (never overwrite with a partial snippet — the static linter blocks >50% accidental truncation).
   - Separate work into independent `ctx.inGroup("<part>", () => { ... })` groups (e.g. `walls/reclad`, `roof/overhang`, `openings/trim`, `lighting/interior`, `yard/skirt`) so the user can toggle or trial-revert any group cleanly.
5. **Visual & technical verification**:
   - Require `auditSummary.passed === true` (`newRegressions.length === 0`) and inspect post-edit renders + `render_view(nightOverview=true)` + back/underside angles.
   - Optionally verify independent revert safety with `manage_groups(action="trial_revert", groupId=...)`, then deliver with `export_delivery(projectId=...)`.

## 2. Concurrency & WebUI Sync Rules (Zero-Hook)

- Always pass `expectedRevision: syncHeader.currentRevision` on mutations (`projects.configure`, `propose_plan`, `script_apply`, `script_history.rollback`, `manage_groups.toggle`).
- Check `syncHeader.recentUserChanges` and `activeConstraints` after every call — the user may paint new `locked` zones, ban survival blocks, or request plan changes in the 3D workbench at any time.
- On `CONFLICT_REVISION_STALE`, read `changesSinceRevision`, adapt your plan/script to the new constraints, and retry with the latest `currentRevision`.

## 3. Script API Guardrails (`export function renovate(ctx)`)

- **Base-anchored coords**: `0..base.size-1`. Call `ctx.expandBounds({ negX, posX, negZ, posZ, posY })` before placing overhangs outside base bounds.
- **Strict determinism**: NEVER use `Math.random()`. Call `const rand = ctx.rng("salt"); rand()` (never `ctx.rng() < 0.5`) or `ctx.noise3D(x, y, z, scale)`.
- **Exact property names**: `ctx.baseAt(x,y,z)` / `ctx.currentAt(x,y,z)` return `null` on air and expose `.properties` (NEVER `.props`, except inside `ctx.pick` entry objects). `ctx.lockAt(x,y,z)` returns `{ code, reason }`; `ctx.exposedFaces(x,y,z)` returns a number (`0..6`).
- **Core helpers**: `ctx.swap`, `ctx.copyState`, `ctx.preserveReplace`, `ctx.planarFrameAndBand`, `ctx.recessedOpening`, `ctx.recladAndExtendRoof`, `ctx.distanceFieldRoof`, `ctx.onFacade`, `ctx.autoSpawnProofLight`.

## 4. On-Demand Guides & CLI Fallback

- Call `get_guide(topic)` when needed: `aesthetics`, `roof_and_openings`, `palette_and_light`, `survival_rules`, `api_cheatsheet`.
- CLI fallback when MCP transport is unavailable: `renoblock call <tool> --json '{...}'`.
