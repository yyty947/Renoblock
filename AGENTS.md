# Renoblock Agent Operating Guide

Renoblock (`renovate + block`, formerly codenamed Renovox; **GPL-3.0**) is a solo-developed, open-source Minecraft workbench for renovating existing modern Java builds (targeting 1.18+ `.litematic` / `.schem` / `.nbt`) while preserving original silhouette, soul, redstone, entities, and containers.

## 0. Product North Star & Dual-Pillar Differentiation (`D-27` with `D-28` revisions)

Every architectural choice, feature, and periodic blind review must strengthen our **Living-World Evolution & Lossless Renovation** moat (never compete with greenfield CAD builders like Archivox on empty-flat monuments):
- **Pillar A (Living Survival & Playable Makeover Moat)**: Make existing survival worlds & creative shells genuinely playable long-term after renovation — 4-tier red/orange/yellow/green topological physics locks (+ `SHARED_1BLOCK_PARTITION`), 100% lossless entities (`1.21.5+` `block_pos` aware) & container NBT, legacy redstone breakage scanning/repair + explicit real-MC `RedstoneTestContract` verification, true custom resource-pack & Mod Tier 1 static rendering (OKLab), restrained World Chronicle & dynamic multi-direction proposals (plus new-version gameplay anchors & Creative-to-Survival habitation), per-group independent revert, and micro-playable `Recycle-First` survival BOMs.
- **Pillar B (Multi-Scale Living Worlds & Host Collaboration)**: Target same-version `1.18+` world copies with generic `DimensionId`, sparse settlement discovery (palette matches are candidates only), rail corridors, dense interiors and empty-shell furnishing. Keep project constraints, reusable artifacts and renovation history tied to the current build. The host chooses whether to delegate. Renoblock validates revisions, protected areas and combined changes before delivery. Concurrent writers and spatial leases remain conditional on measured need.
- **Anti-Bloat & Stage-Gating Discipline**: Keep **ONE** authoritative roadmap in `docs/IMPLEMENTATION_PLAN.md` (Milestones A → E). Check prior experiments before testing gaps in each flagship's native host (Milestone B). Freeze each internal milestone, keep WebUI frozen until E and choose marketing examples only after validation on varied real inputs.

## 1. Context Pointers (Read On Demand)

Read only the file whose trigger matches the current task:
- **Every session start / before editing**: read `docs/STATUS.md` to check the active phase, next focus, and parallel directory locks.
- **Step-by-step build order, frozen contracts (`packages/contracts`), and anti-rework milestones**: read `docs/IMPLEMENTATION_PLAN.md`.
- **WebUI / Desktop Studio layout, hierarchy, copy/effect-timing, motion, mode coupling & 3D viewport UX rules**: read `docs/UI_DESIGN_SYSTEM.md`.
- **Architecture, I/O, rendering, redstone locks, daemon, security**: read `docs/ARCHITECTURE.md`.
- **Build comprehension, 2×2 diagnostic views, 9 delta primitives, L1/L2/L3 prompt tiers, anti-patterns**: read `docs/RENOVATION_METHODOLOGY.md`.
- **Evaluation, cost caps, blind selection**: read `docs/GATE3_COST_AND_EVAL_PLAN.md` §5 for Milestone B and §§1–4 for historical Milestone 0 baselines.
- **Questioning a settled choice or avoiding ruled-out dead ends**: read `docs/DECISIONS.md` (`D-01`–`D-28`).
- **Wiring `@earendil-works/pi-ai` / local model endpoints**: read `docs/research/PI_RUNTIME_SHARING_GUIDE.md`.
- **Third-party licenses & attribution**: read/update `THIRD_PARTY_NOTICES.md` whenever dependencies or ported references change.
- **Historical evidence or prior reviews** (read-only archive): `docs/research/` and `docs/ARCHITECTURE_REVIEW_20261213.md`.

## 2. Two-Layer Communication & Solo-Dev Pace

- **To the user**: explain in plain, structured, intuitive Chinese without unexplained 3D/graphics/MC-internals jargon (clearly separate confirmed expectations vs unexpected discoveries). For any 3D rendering, segmentation, or renovation change, run a read-only visual QA pass first (catching missing textures, label glitches, face-culling bugs, or duplicated panels) and then deliver visual proof the user can judge at a glance rather than relying on "tests passed".
- **Between internal agents** (subagents / swarm workers → coordinator): report full technical precision (exact file paths, symbols, algorithms, timestamps, repros); the coordinator translates for the user.
- **Keep scope tight**: land small, revertible commits and avoid endless diagnostic loops without shipping code. Record "nice-to-have" refactors in `docs/STATUS.md` parking lot instead of expanding scope mid-task.

## 3. Parallel & Swarm Coordination

- **Claim before writing**: before editing code or docs in parallel sessions/workers, register exclusive directory ownership in `docs/STATUS.md`. Never let two sessions or workers edit the same file concurrently.
- **Freeze interfaces first**: parallelize only after `packages/contracts` and synthetic fixtures are frozen; parallel workers never edit root `package.json`, `tsconfig.json`, `THIRD_PARTY_NOTICES.md`, or `docs/STATUS.md` (coordinator owns them).
- **Research & delegation defaults**: prefer `/swarm` for parallel exploration; pin web-research workers to `gemini-4-hydrogen-xhigh` unless the user asks for another model.
- **Blind test isolation**: never run blind evaluations via `invoke_subagent` (its `SessionStart` hook auto-injects workspace Context Anchors); always use `/swarm` or an external runner with neutral titles/anonymized filenames (`build.litematic`), and keep blind evaluation workers parked (`waiting`, zero token cost) until the user finishes visual pick-apart & debrief before calling `kill`.

## 4. Black-Box Run Bundle & 6-Gate Root-Cause Diagnosis

Every AI renovation test run must write a self-contained bundle under `runs/<timestamp>_<build>/`:
1. `01_input_truth.json` (source version, locks, owner keep/improve points)
2. `02_agent_views/` (exact image bytes & auto-derived facts/skeleton JSON sent to the model)
3. `03_comprehension.json` (pre-edit read-comprehension receipt + auto-grade)
4. `04_plan_and_script/` (stated intent + renovation script)
5. `05_verify_report.json` (whitelist, redstone/NBT/entity lock, BFS/physics gates)
6. `06_after_views/` (post-edit renders, exported blueprint, and real-MC check when applicable)

When a run fails or looks worse, diagnose top-down across the **6 gates** before changing any prompt or code:
1. **Views vs Truth** (`02` vs `01`/real MC) → renderer, label-layout, or image-delivery bug
2. **Comprehension** (`03`) → structural representation gap (or model spatial limit)
3. **Intent** (`04` plan) → style guardrail / prompt gap
4. **Execution** (`04` script vs `05`/`06`) → delta primitive or API cheatsheet bug
5. **Preview vs Real MC** (`06` render vs real paste) → exporter / `updateShape` / physics gate bug
6. **Clean Tech, Weak Aesthetics** (`06` vs original & rule-based retexture) → compare matched runs on the identical `02` bundle. For Milestone B, change one input or tool within the same model and native host. Report cross-host results by workflow. Keep the earlier flagship vs fast-model results as historical evidence.

## 5. Periodic Blind Review

After every small milestone (every 3–5 merged tasks), dispatch a fresh read-only reviewer subagent to audit:
1. Drift between recent git diffs and `docs/STATUS.md` / `docs/ARCHITECTURE.md` / Dual-Pillar North Star (prune stale lines).
2. Unnecessary complexity, reinvented wheels, or hidden MC/Windows edge cases.
3. High-leverage improvements (log non-blocking ideas in `docs/STATUS.md`; refactor immediately only for real bottlenecks or architectural dead ends).

## 6. Hard Guardrails

- **Same-version only**: renovate supported Java 1.18+ blueprints in their source `DataVersion` locked to `misode/mcmeta` block whitelists; never build an in-house cross-version world/schematic upgrader (guide users to external converters or in-game upgrade).
- **Zero asset redistribution & clean-room ethics**: never commit Mojang vanilla `.png` textures, `client.jar`, or copyrighted resource packs; fetch official Mojang/BMCLAPI assets on-demand after explicit EULA opt-in (extracting `assets/minecraft/` only and deleting `.jar`) or load user packs at runtime. Never copy code/prompts/assets from `Archivox`, `pixelbuilder-building-design`, or paid/ARR tools (`Amulet` 2026, `Axiom`, `Voxy`).
- **Non-destructive & secure by default**: copy user blueprints into an isolated workspace and treat originals and `.minecraft/saves` as read-only; never add CLI flags that bypass locks or gates; expose only desensitized metadata (`isNonEmpty`, `hasSignText`) and strip untrusted blueprint text (signs, books, item `CustomName`, pack prose) before sending to models; keep API keys and approval tokens in main-process memory only; never couple to or modify `AIMCTextureGen`.
- **Learned MC / render / Windows invariants**:
  - *Full-cube-only culling*: face culling & AO must require `occludes && lightBlock === 15 && isFaceSturdyUp/Down/Side && !semiTransparent` (slabs/stairs/fences/walls also report `occludes=true`).
  - *Zero `groundY` guessing*: never infer global `groundY` from `Y=63`, wooden doors, or monotonic `max(terrainY)` (breaks on archways & rooftop planters); emit only objective `boundaryContext` facts and omit `"1.62m Eye-Level"` labels without an explicit/verified anchor.
  - *Base-anchored sparse expansion*: keep script coords anchored to `0..baseIr.size-1` (negative coords allowed), thread `baseOffset` through `auditSurvival`/`computeDeliveryBom`/`trialRevertGroup`, and auto `trimAirBounds` unused air planes on export.
  - *Deterministic geometry & ore hygiene*: keep `UNSEALED_PANE_DIAGONAL_GAP` active (never rely on zoomed-out renders to spot 45° `glass_pane` corner slits); exclude `*_ore` before matching `redstone` in X-Ray/analyzers; avoid `;` in bitmap-font labels.
  - *Windows PowerShell 5.1 hygiene*: write a scratch `.mjs` file instead of passing multi-line backtick/`$` JS inside `node -e "..."`; use retry `writeFileSafe` for PNG overwrites.

## 7. Definition of Done (Every Task)

A task is complete only when all apply:
1. Relevant checks pass and visual/run-bundle proof is attached when behavior is visual or spatial.
2. `docs/STATUS.md` is updated in place (directory lock released, milestone & next focus refreshed); `docs/IMPLEMENTATION_PLAN.md`, `docs/ARCHITECTURE.md`, `docs/DECISIONS.md`, `docs/UI_DESIGN_SYSTEM.md`, or `THIRD_PARTY_NOTICES.md` is updated in the same commit if contracts, roadmap, decisions, or dependencies changed.
3. **Cloud Git Sync (`D-27` standing rule)**: never let verified commits pile up locally; push every completed green slice/milestone (or session-end checkpoint, using feature branches for large refactors) to `origin`.
4. Final handoff to the user ends with 3 concise lines: **改了什么 / 怎么验的 / 下一步建议**.
