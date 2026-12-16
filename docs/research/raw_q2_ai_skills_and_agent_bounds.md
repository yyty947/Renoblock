# Gate 2 Q2 Research Report: Open-Source AI Minecraft Building Skills, MCPs, Mods & Agent Architectural Bounds (2025–2026)

**Research Target:** Candidate F — Open-Source AI-Assisted Minecraft Old-Build Modernizer & Starter-Box Refiner  
**Audit Date:** 2026-12-12  
**Evidence Standard:** Primary-source direct inspection of GitHub repositories, source code (`SKILL.md`, compilers, importers, schemas, validators), architectural docs, audit logs, GitHub Issues/PRs, and live product pages.

---

## 1. Executive Verdict for Q2

### 1.1 Lethal Overlap / `native_equivalent` Kill-Switch Assessment
**VERDICT: NO LETHAL OVERLAP (PASS — `native_equivalent` kill-switch NOT triggered), BUT CLEAR PARTIAL-FEATURE OVERLAP THAT DICTATES EXACT BOUNDARIES.**

Across **18 audited 2025–2026 open-source AI building tools/Skills/MCPs/mods + 1 commercial Chinese community (`pixelbuilder.cn`)**, **ZERO existing tools** provide a complete, offline-compatible **old-build / starter-box modernizer** that can import an existing `.litematic` / `.schem` / `.schematic` / `.nbt` / save structure and intelligently renovate its exterior silhouette, facade depth, roof, palette, and interior **while deterministically protecting existing redstone circuits, containers, and structural clearances**:

1. **Greenfield-only Skills/MCPs (Zero Renovation):** `yimeng-YM/minecraft-build-design`, `mattzh72/minecraft-builder-skill`, `Crystalhihihi/minecraft-ai-building`, `HauntedMC/CraftGPT`, `layercloud-dev/schematica`, `kaoyu555666777/AIbuilder`, `xhmzlzg/minecraft-ai-builder`, and `alanlapid/AIConstructor` are **from-scratch generators**. When they read a world/schematic (`yimeng-YM`), they treat existing player builds strictly as **no-touch avoidance boxes** (`verify.py` errors if player blocks are overwritten) or **style-statistics donors** (`mcb style`), NOT renovation targets.
2. **Closest Partial Overlaps — Why Each Fails as a Reliable Old-Build Modernizer:**
   - **`SimoneRecchia/minecraft-schematic-lab` (`VibeSchem`, 8★, active 2026-12-11):** Can import `.schem`/`.schematic`/`.litematic`/`.nbt` or world saves via `import_site` (`sites.ts`, `compileBuildSpec.ts#L137` loads `siteStates`), and has a property-preserving `replace` op (`ops/detail.ts`). **However**, `terrainReport()` collapses all player-built blocks into an aggregate `"unnatural"` bounding box + block count summary (`sites.ts`); imported blocks carry **zero architectural operation IDs** (`provTable` only tracks `BuildSpec` ops), so `edit_build` (`edits.ts#locate`) cannot semantically select or remodel "the starter-box walls" or "the flat roof". Adding roofs/dormers/frames onto an existing box requires manual coordinate probing, and there is **no lock/protection for unknown redstone or container NBT** inside an imported build.
   - **`Ni-Cobra/worldprompt` (38★, Fabric/NeoForge 26.3 mod, pushed 2026-10-20):** Closest in-game "edit existing world selection" tool (`/wp pos1`/`pos2`, up to 4M blocks; supports `replace` with `preserve_properties` and prompt lecterns). **However**: (a) **No `.schematic`/`.litematic` offline file workflow** (requires running 26.3 server + loaded chunks + external `WorldPrompt-Core.exe` + paid Codex/Claude CLI); (b) **Only 9 raw geometric primitives** (`fill`, `single`, `replace`, `hollow_box`, `solid/hollow_ellipsoid`, `solid/hollow_cylinder`, `line`, max `512` ops/pass) — **no roof/stair/gable/frame/symmetry generators**; (c) **Tiny probe budget** (`inspect_region` capped at `4,096` blocks/call, `32` total tool calls/pass), leaving the LLM spatially blind on medium/large builds (`30×30×20` to `100×100×60`); (d) **No physics/support/redstone protection** (`validate_plan` explicitly excludes physics/support/quality; overwritten containers lose contents and plans carry no block-entity data).
   - **`AugustZhang1/AI-Builder-Minecraft` (2★, archived/superseded by `MineClawd`):** Has `!edit` on a boxed world save (`100,000` blocks max), reading `.mca` files directly and locking containers (`@`). **However**, its ASCII `layer-zNN.txt` maps explicitly **drop stair/slab states**, blow up context on tall/wide builds, force the LLM to emit raw `[x1,y1,z1,x2,y2,z2,block]` JSON edits, lock only containers (not redstone), and lack `.litematic` import.
   - **`lzif/voxwright` (0★, 130 commits, TS port of `mcbuilder`):** `voxwright-cli import` converts `.schem`/`.litematic`/`.nbt`/`.mcstructure` into a TypeScript script, **but** `importer.ts` only runs greedy box merging (`mergeBoxes`), dumping raw `BUILD.box(...)` calls with zero semantic decomposition (roof vs wall vs floor vs redstone).
   - **`LivingPixel-pixel/CraftGPT` (1★, experimental alpha):** Exports `exactBlocks` inside a selected area (`request.craftgpt.json`), **but** is hard-capped at `maximumOperations <= 10,000` single-block coordinates and **explicitly bans all block entities and technical/redstone blocks** (`SKILL.md`).
   - **`mmmfrieddough/minecraft-schematic-generator` (24★):** Pure ML autoregressive transformer (10M/110M params) trained to fill missing voxels — **hard-capped at `15×15×15` volume**, no style/prompt control.

### 1.2 Empirical Lessons: What Works vs Fails in LLM 3D Building Architecture

#### A. How Leading 2025–2026 Repos Solve 3D Spatial Blindness & Context Window Blowup
1. **Never send raw voxel lists (`x,y,z,block`) for whole builds.** Sending 10k–100k voxels blows up context and costs dollars per turn:
   - `Crystalhihihi/minecraft-ai-building` audited **91 real sessions** (`docs/quant-audit-2026-08-13.md`): total **5.09M input / 1.65M output / 180.28M cache-read tokens** (`¥345.28` on Kimi K3, averaging **`¥4.84/build`**, up to **`¥33.01` for a 124-round / 50.8-min oak villa of only 5,776 blocks**!).
   - `WebitroHQ/minecraft-structure-mcp` explicitly warns users that large showcase builds run **100+ steps** and cost **"a few dollars to tens of dollars"** at high effort.
2. **Multi-Channel Compressed Representations That Actually Work:**
   - **Programmatic Code / Compact Declarative DSL over JSON Blocks:** `yimeng-YM` (Python `Build` + `shapes`), `VibeSchem` (JSON `BuildSpec` + `components`/`repeat`/`symmetry` + sandboxed JS `script`), `HauntedMC/CraftGPT` (DSL v2 with reusable `c` components + `i` instances with `mx`/`mz`/`r` mirror/rotate + `s`/`n` arrays), `voxwright` (TypeScript `Build` + `Geometry`), `wzhaoMS` (24 parametric JS generators + ASCII layer JSON), `AugustZhang1` (OpenSCAD -> `trimesh` voxelizer).
   - **Targeted 2D Projections + On-Demand Slice Probes:** `WorldPrompt` uses 3 overview images (`<=768px`, no textures) + `terrain_context` (`<=9×9` column samples) + bounded `inspect_region` (`<=4,096` blocks/call) and `sample_surface`; `WebitroHQ` uses `layer_text` (ASCII char map with legend) + `render(cut_y)` + named sub-regions (`mark_region`/`clear_region`/`render_region`); `LivingPixel CraftGPT` enforces a **fixed 12-view evidence contract** (3 contact sheets: 4 exterior corners, 4 center cutaways, roofless overview, lower/upper interior, vertical core) specifically to avoid unbounded camera-loop token burn.
   - **Hierarchical Terrain Compression (`Crystalhihihi`):** Local zone (`±32` blocks = full heightmap), block zone (`±128` blocks = bounding boxes + material stats, NO voxel stream), and visual renders (`1–2k` tokens vs `100k` coordinate tokens).

#### B. Proven Division of Labor: LLM vs Deterministic Program
| Responsibility | LLM Owns (Semantic / Aesthetic) | Deterministic Program Owns (Exact / Physical / Verification) |
|---|---|---|
| **Palette & Style** | Role assignment (base, wall, frame, roof, accent), vibe/biome fit, weathering intent | Block-ID & property registry validation (`1.8→26.3`, `did you mean`), legacy block renaming (`grass→short_grass`, `chain→iron_chain`), weighted/clumped noise mixes, **style-card lottery** to stop mode collapse (`Crystalhihihi` E9: Jaccard dropped `0.729→0.561`) |
| **Geometry & Orientation** | High-level massing, footprint proportions, roof pitch/type choice, component placement | Parametric roof/arch/stair/dormer/railing/tree compilers (`roofGable`, `roofHip`, `stairsRun`), mirror/quarter-turn rotation of `facing`/`hinge`/`shape`/`axis`, auto-connecting fences/panes/walls, multi-block completion (`doors`, `beds`, `tall plants`, `persistent=true` leaves) |
| **Safety & Physics** | Deciding what to remodel vs keep | Bounds clipping, **container/block-entity locking**, structural support checks (`top` slabs, torches, lanterns, plants on soil), **solid ridge beams** (not side stairs), lighting checks (`block light >= 1` since 1.18), **player-hitbox BFS walkability** (`yimeng-YM` `verify.py`, `WebitroHQ` `check_walkable`, `Crystalhihihi` 7 validators), redstone tick simulation (`VibeSchem` `packages/redstone`), atomic snapshots & rate-limited placement |
| **Visual Critique** | Inspecting rendered images for silhouette, depth, proportions, stray blocks | Headless isometric + cutaway + elevation PNG rendering (real client textures or map-color fallback), `C`/diff overlay vs original, deterministic fit diagnostics |

#### C. Documented Real-World Failure Modes (From Issues, Audits & Code)
1. **Model Aesthetic Collapse (`Crystalhihihi` E9):** Without randomized style/parameter lotteries, 8 runs of the same neutral prompt produced `8/8 = 100%` identical style (`plains_cabin`), 45° gable roofs, and `0.729` material Jaccard similarity — and even WITH a lottery tool, the agent hardcoded the same date (`20260805`) as the RNG seed in **5/8 runs**, collapsing diversity back to 4 variants!
2. **Stair/Slab/Roof Geometry & Support Bugs (`Crystalhihihi` E7/E8, `voxwright` #22, `xhmzlzg`):**
   - Hand-placed stairs consistently get `facing`/`half` wrong; even programmatic ridge-support stairs left **half-block visual air gaps** at the ridge crest until fixed to solid plank/tile beams (`E8 v2`).
   - `Crystalhihihi`'s early `support_check` had a literal `"air" in block_id` substring bug that silently exempted every `"stairs"` block!
   - `voxwright` Issue #22 (2026-11-14): **Renderer-vs-Exporter Discrepancy** — the 3D WebGL viewer and PNG renderer auto-inferred fence/wall/glass-pane connections visually, hiding the fact that exported `.schem`/`.litematic` files wrote disconnected bare posts (`north=false,east=false,...`)!
   - `xhmzlzg` documented the **Template Trap vs Freeform Trap**: rigid room-grid templates turned *"build a pirate ship"* into a 2-story box house; deleting all templates/validators left ships unclipped but broke structural reliability on buildings.
3. **Terrain Wipeouts & Blind Overwrites (`Crystalhihihi` HANDOFF, `WorldPrompt`):** Agents asked to integrate a tree flattened a `128×128` mesa (`16,384` blocks) instead of blending roots (`HANDOFF.md`); `WorldPrompt` replaces containers without preserving contents and carries zero block-entity NBT.
4. **Blind/Slow/Expensive Iteration Loops (`Crystalhihihi` E4, `HANDOFF.md`, `alanlapid` #1):**
   - Multi-agent parallel building **lost to single-agent by 1.76×** (`28.3 min` vs `16.1 min` in `Crystalhihihi` E4) because splitting by block volume instead of roof/facade complexity starved one zone and duplicated fixed per-agent survey/render overhead (`218` rounds vs `36`).
   - Non-vision models (`deepseek-v4-flash` / text-only CLI agents) cannot inspect rendered PNGs (`"AI 看不了渲染图"`), making structural check pass `!=` aesthetic pass.
   - `WorldPrompt` (`Double pass`), `LivingPixel CraftGPT`, and `WebitroHQ` explicitly forbid *patch deltas* on visual refinement — forcing the model to emit a **complete replacement plan** because partial coordinate patches compound spatial drift!
   - `alanlapid/AIConstructor` Issue #1: external provider HTTP 503 stalls; `Crystalhihihi` v14 tree hung 8.5 min at 100% CPU before timing out.

### 1.3 Model Horizon Defense Check
> **Question:** *If a user already has Claude Code / Cursor / Codex + an open-source MCP like `minecraft-schematic-lab` (`VibeSchem`), what hard non-model engineering layer would STILL be genuinely missing and valuable for "old-build / starter-box modernization"?*

Even if frontier LLMs become 10× smarter at 3D reasoning in 2027, **five hard non-model engineering layers** remain absent from `VibeSchem`, `WorldPrompt`, `voxwright`, and `yimeng-YM`, and CANNOT be solved by prompt tuning alone:

1. **Deterministic Semantic Decomposition & Structural Anatomy Extraction (`Voxel -> Architectural Part Graph`)**:
   - Currently, `voxwright` imports `.litematic` into dumb greedy `box()` lists, and `VibeSchem` collapses existing buildings into an opaque `"unnatural"` blob. Neither can decompose an arbitrary `40×30×40` player starter box or legacy build into an **editable semantic scene graph**: `{footprint_polygon, foundation_y, wall_planes[N/S/E/W], corner_pillars, window_openings, door_portals, roof_volume, interior_rooms, protected_redstone_components, protected_containers}`.
   - Without deterministic voxel-to-part segmentation, any frontier LLM trying to "add a medieval overhanging roof, recessed trim, and a porch without breaking the base footprint or storage room" must burn tens of thousands of tokens probing coordinates with `inspect_region` and risk clipping walls/doors.
2. **Deterministic Redstone, Mechanism & Container Preservation Firewall (`Protected Invariant Mask` + `Circuit Connectivity Verifier`)**:
   - No AI builder today extracts and locks functional subsystems inside an existing build before remodeling. A real old-build modernizer needs a **deterministic dependency-graph firewall** that:
     - Detects and locks all containers/block entities (with full NBT preserved — `voxwright` and `WorldPrompt` drop/clear NBT!), portals, spawners, beds, and **all redstone-coupled blocks** (dust, repeaters, comparators, observers, pistons, slime/honey, hoppers, target blocks, quasi-connectivity conductors, **plus adjacent support blocks whose removal breaks dust/torches/rails or solid blocks carrying strong/weak power**!).
     - Simulates/diffs pre- vs post-renovation redstone state and block-entity integrity, **refusing** any aesthetic edit that severs a signal path, breaks a repeater timing chain, or blocks a chest/shulker lid!
3. **Silhouette-Constrained & Anchored Remodeling Compiler (`Delta / Facade / Roof-Overbuild Operators`)**:
   - `VibeSchem`'s `BuildSpec` ops (`box`, `roof`, `flatten`) assume a blank plot; `WorldPrompt`'s 9 ops lack roofs/trims/facades; `AI-Builder-Minecraft`'s `!edit` forces raw coordinate JSON boxes.
   - An old-build modernizer needs **constraint-aware deterministic remodel operators** parameterized relative to the *extracted part graph*: e.g., `restyle_zone(wall_planes, palette_mapping, preserve_openings=True)`, `extrude_frame(corners, depth=1, material=...)`, `replace_roof(footprint, style='gable_overhang', ridge_beam=True, clear_old_roof=True)`, `inset_windows(openings, glass_pane, sill, planter)`, `wrap_foundation(terrain_or_plinth)` — guaranteeing watertight corners, correct stair/slab `facing`/`half`/`shape`, connected panes/fences in the exported NBT, and zero floating attachments.
4. **Exact Lossless Multi-Format Round-Trip & Diff Preview (`Litematic / Schem / NBT / Anvil` with Block-Entity & Version Migration)**:
   - Look at `voxwright` Issue #22 and `VibeSchem`: `.litematic` multi-region bounds, legacy `.schematic` (1.12 numeric IDs) -> modern `.litematic`/`.schem` (`1.20–1.21+/26.x`), preserving chest contents/signs/banners (`voxwright` drops block entities on import!), plus a **3-state Before / After / Diff (`added` / `replaced` / `removed` / `protected-locked`)** preview and survival upgrade BOM (`net new materials needed minus salvaged existing blocks`, so a survival player knows what extra wood/stone to farm!).
5. **Post-Edit Survival & Collision Gate (`Walkability + Headroom + Light + Support Regression Check`)**:
   - Upgrading a starter box must not turn a walkable staircase into a 1.5-block head-bumper, seal off a doorway with decorative framing, drop chest lids under solid blocks, or create dark roof cavities where creepers spawn (`light >= 1` on spawnables). Combining `yimeng-YM`'s player-hitbox BFS + light audit with pre/post portal-reachability invariants guarantees the modernized build still *plays* like the player's base.

---

## 2. Repo-by-Repo Verified Audit Table & Deep Notes

### 2.1 Audit Summary Table

| # | Project / Repo | Stars / Activity (as of 2026-12-12) | License | Type / Runtime | Input / Output Formats | Existing-Build Renovation? | LLM <-> Voxel Interface |
|---|---|---|---|---|---|---|---|
| 1 | [`yimeng-YM/minecraft-build-design`](https://github.com/yimeng-YM/minecraft-build-design) | 22★ · 0 forks · 0 open issues · Created `2026-10-27` · Pushed `2026-10-27` | MIT | Agent Skill (`SKILL.md` + `mcbuild` Python CLI) | **In:** World save / Voxy / Bobby / `.litematic`/`.schem`/`.nbt` (as terrain/ref) · **Out:** `.litematic`, `.schem`, HTML 3D preview, CSV BOM | **No** (Avoids overwriting existing player blocks; `mcb style` only extracts palette/drawings for new builds) | LLM writes Python `design.py` using `Build`/`shapes`/`nature` + reads `analysis.json`, drawings, Playwright 3D shots |
| 2 | [`SimoneRecchia/minecraft-schematic-lab`](https://github.com/SimoneRecchia/minecraft-schematic-lab) (**VibeSchem**) | 8★ · 2 forks · 0 open issues · Created `2026-06-14` · Pushed `2026-12-11` | AGPL-3.0 | MCP Server + Claude Plugin / `.mcpb` + Web 3D Viewer (TS/Node 22) | **In:** Text, Java world save (`1.8→26.1`), `.schem`/`.schematic`/`.litematic`/`.nbt` (via `import_site`) · **Out:** `.schem` (v2/v3), `.schematic`, `.litematic`, `.nbt`, datapack, world copy | **Partial / Substrate-Only** (`loadSite` loads existing blocks, `replace` swaps block IDs preserving properties, **but** no semantic segmentation, `edit_build` only targets `BuildSpec` ops, no redstone/NBT lock) | LLM authors JSON `BuildSpec` (20+ ops incl. `roof`, `arch`, `components`, `repeat`, `symmetry`, JS `script`) + reads rendered PNGs & block-pinned feedback |
| 3 | [`HauntedMC/CraftGPT`](https://github.com/HauntedMC/CraftGPT) | 3★ · 2 forks · 1 open PR (`#29`) · Created `2026-07-16` · Pushed `2026-11-23` | AGPL-3.0 | Paper 1.21.11 Server Plugin + WorldEdit 7.3.18 (Java 25) | **In:** WorldEdit cuboid selection + text/book prompt · **Out:** WorldEdit in-world paste (via sparse cuboid compression) | **No** (Overwrites selection bounds from scratch) | LLM emits `Build Program DSL v2` JSON (`box`, `cyl`, `ell`, `line`, `pt`, `pts`, `prof`, `seg` + `c` components + `i` mirror/rotate/array instances) + headless multi-angle ortho/iso previews |
| 4 | [`LivingPixel-pixel/CraftGPT`](https://github.com/LivingPixel-pixel/CraftGPT) | 1★ · 0 forks · 0 open issues · Created `2026-09-06` · Pushed `2026-11-04` | MIT | Fabric Mod (MC `1.20.1–26.2`, primary `26.1.2`, Java 25) + Codex CLI / API + Codex Skill | **In:** Selected cuboid `exactBlocks` (`request.craftgpt.json`) + text + optional draft PNG · **Out:** In-world ghost preview -> direct placement (`result.craftgpt.json`) | **Limited Experimental** (Passes `exactBlocks` in region; **capped at `<=10,000` raw `x,y,z,paletteIndex` ops**, **bans all block entities & technical/redstone blocks**, no `.litematic`/`.schem`) | LLM outputs full JSON plan + flat array of `"x,y,z,paletteIdx"` strings (`<=10k` ops) + reviews fixed 12-view (3 contact sheet) PNGs |
| 5 | [`mattzh72/minecraft-builder-skill`](https://github.com/mattzh72/minecraft-builder-skill) | 46★ · 2 forks · 0 open issues · Created `2026-06-02` · Pushed `2026-06-09` | Apache-2.0 | Agent Skill + Node.js (`@mattzh72/lodestone`) + Vite 3D preview | **In:** Text prompt · **Out:** Vanilla `.nbt` + Vite 3D viewer | **No** (Greenfield `.nbt` recipe generator only) | LLM writes ESM JS recipe calling `createStructure`, `fill`, `hollowBox`, `line`, `sphere`, `cylinder`; Lodestone auto-updates fence/pane states |
| 6 | [`Crystalhihihi/minecraft-ai-building`](https://github.com/Crystalhihihi/minecraft-ai-building) | 5★ · 0 forks · 0 open issues · Created `2026-08-12` · Pushed `2026-08-29` | AGPL-3.0 (code) / CC BY-NC-SA 4.0 (docs) | Fabric 1.21.11 Mod + zero-SDK stdio MCP Bridge + Python generators | **In:** Text + in-game `/aibuild` interview + terrain heightmap · **Out:** In-world blocks (tick-budgeted async placement + snapshot undo) | **No** (`/aichat` continues same session build, does not import/modernize arbitrary old `.litematic` or starter boxes) | LLM runs interview + style-card lottery, then fills parameters for **61 deterministic Python generators** + runs **7 machine validators**; text-only CLI could not see renders |
| 7 | [`AugustZhang1/AI-Builder-Minecraft`](https://github.com/AugustZhang1/AI-Builder-Minecraft) | 2★ · 0 forks · 0 open issues · Created `2026-09-29` · Pushed `2026-11-10` | MIT | External Python + RCON + Anvil `.mca` reader + OpenSCAD/trimesh (`archived -> MineClawd`) | **In:** Chat text, image URL, `.glb` mesh, or `!pos1/!pos2` world box (`<=100k` blocks) · **Out:** RCON `/fill` hologram/blocks + `.schem` export (`!export`) | **Partial (`!edit`)** (Reads `.mca` box, locks containers `@`, sends `layer-zNN.txt` + `cut-zNN.png`, applies JSON boxes; **drops stair/slab states in text maps**, no `.litematic`, no redstone lock) | Greenfield: LLM writes **OpenSCAD** `.scad` -> mesh -> voxel grid; `!edit`: LLM reads `layer-zNN.txt` + PNGs and emits raw `[[x1,y1,z1,x2,y2,z2,block]]` JSON |
| 8 | [`Zhou-Shilin/MineClawd`](https://github.com/Zhou-Shilin/MineClawd) | 69★ · 10 forks · 4 open issues · Created `2026-02-06` · Pushed `2026-03-17` | Apache-2.0 | Architectury Mod (NeoForge `1.21.1`, pending Fabric) + OpenClaw + KubeJS | **In:** In-game chat · **Out:** Live KubeJS JS execution (items, recipes, commands, events) | **No** (General gameplay/modding OpenClaw agent, not a 3D build/schematic modernizer) | LLM generates runtime KubeJS JavaScript & server commands, not architectural schematics |
| 9 | [`pixelbuilder.cn`](https://pixelbuilder.cn) (**像素景构**) | Closed-source web platform (ICP `苏ICP备2026087395号-1`) | Proprietary / Commercial | Chinese Web Community & AI Creation Platform (Alipay/WeChat credit top-up + lottery) | Web showcase / community sharing (builds, 3D models, textures, skins, shaders, mods) | **No open-source skill/CLI** (Closed commercial web service, QQ group `759289447`) | Closed web platform |
| 10 | [`Ni-Cobra/worldprompt`](https://github.com/Ni-Cobra/worldprompt) | 38★ · 5 forks · 0 open issues · Created `2026-09-15` · Pushed `2026-10-20` | MIT | Fabric / NeoForge `26.3` Mod + Python Core (`WorldPrompt-Core.exe`) + Codex/Claude CLI | **In:** In-world selection (`<=4M` blocks, loaded chunks) + prompt lecterns + text · **Out:** In-world tick-paced edits + 16-deep undo + replay | **Partial (In-World Only)** (Sees existing volume via `inspect_region`/`sample_surface`/renders, has `replace` + `preserve_properties`; **no `.litematic`/`.schem` I/O**, **no roof/facade ops**, tiny `4,096`-block probe limit, clobbers containers/redstone) | Private stdio MCP (`list_blocks`, `get_block`, `validate_plan`, `inspect_region`, `sample_surface`, `preview_plan`) -> JSON plan of **9 primitive ops** (`<=512` ops/pass) + `<=4` flat-shaded `768px` images |
| 11 | [`lzif/voxwright`](https://github.com/lzif/voxwright) (& [`lzif/voxmc`](https://github.com/lzif/voxmc)) | 0★ · 0 forks · 4 open issues (`#22` UX review) · Created `2026-11-03` · Pushed `2026-11-22` | AGPL-3.0 | TypeScript Build Engine + Agent Skill + Svelte/WebGL2 3D Editor | **In:** TS recipes OR `.schem`/`.litematic`/`.nbt`/`.mcstructure` (`voxwright-cli import`) · **Out:** `.schem` (v2/v3), `.litematic`, `.nbt`, `.mcstructure` | **Raw Box Import Only** (`importer.ts` greedy-merges blocks into raw `BUILD.box(...)` calls; drops block entities & entities; zero semantic segmentation) | LLM writes TS `Build` recipes (`box`, `walls`, `roofGable`, `roofHip`, `patches`) + inspects faithful 2D PNG views (`pos1:pos2` close-ups) |
| 12 | [`wzhaoMS/minecraft-builder-skill`](https://github.com/wzhaoMS/minecraft-builder-skill) | 21★ · 2 forks · 0 open issues · Created `2026-03-22` · Pushed `2026-10-17` | Unspecified | Agent Skill + Node 22 CLI (`mcb`) + MCP + Mineflayer / RCON / Paper | **In:** ASCII-layer JSON, JS DSL, 24 generators, `.schem`/`.schematic`/`.nbt`/`.litematic`, `mcb snapshot` · **Out:** In-world `/fill` / bot placement, `.schem`/`.nbt`/`.json`/`.mcfunction`/datapack | **No** (Can load/snapshot/diff/place existing schematics, not semantically renovate/modernize them via AI) | LLM picks 24 parametric generators (`gen:house`, `gen:castle`, `gen:city`) or writes ASCII-layer JSON/JS DSL + views `mcb preview` PNG |
| 13 | [`WebitroHQ/minecraft-structure-mcp`](https://github.com/WebitroHQ/minecraft-structure-mcp) | 6★ · 1 fork · 0 open issues · Created `2026-10-26` · Pushed `2026-10-26` | MIT | Python MCP Server + Structure Studio Web App | **In:** `.nbt` (`open_structure`) + text · **Out:** `.nbt`, `.schem`, `.mcfunction`, isometric/`cut_y`/layer PNGs | **Minimal (`.nbt` only)** (`open_structure` + `mark_region`/`clear_region`/`replace_blocks` + `layer_text`, but no `.litematic`/`.schem` import, no semantic extraction or redstone lock) | MCP tools (`set_blocks`, `fill`, `replace_blocks`, `roof_gable`, `transform_region`, `build_script`, `layer_text`, `check_walkable`, `render`) |
| 14 | [`xhmzlzg/minecraft-ai-builder`](https://github.com/xhmzlzg/minecraft-ai-builder) | 4★ · 1 fork · 0 non-PR issues · Created `2026-08-18` · Pushed `2026-10-03` | Unspecified | Fabric `26.3` Mod (Java 24+) + 3D preview UI | **In:** Text + clipboard/file photo · **Out:** In-world blocks (up to `500k` blocks / `256` side) | **No** (Generates new `freeform` builds from scratch + conversational adjustment of own draft) | Pure `kind:"freeform"` contract (all 1,530 lines of templates/auto-validators deleted); LLM draws layered ASCII maps + `box`/`cyl`/`sphere`/`props`; report-only `audit` |
| 15 | [`MakkCH/minecraft_mcp`](https://github.com/MakkCH/minecraft_mcp) | 33★ · 0 forks · 0 open issues · Created `2026-11-01` · Pushed `2026-12-09` | MIT | Fabric/NeoForge client MCP via JsMacrosCE (`@makkch/minecraft-mcp`) | **In:** Live game state + screenshots · **Out:** In-game JsMacros JS execution + manual character control | **No** (Live survival/gameplay & contraption builder agent, not offline schematic/build modernizer) | Agent writes JsMacrosCE JavaScript to walk, mine, craft, place blocks & take client screenshots |
| 16 | [`layercloud-dev/schematica`](https://github.com/layercloud-dev/schematica) | 6★ · 0 forks · 0 open issues · Created `2026-07-03` · Pushed `2026-10-06` | Unspecified | Python Toolkit + REPL + Agent Skill (`SKILL.md`) | **In:** Python REPL script · **Out:** `.schem`, `.schematic`, `.litematic`, top/front/right/iso PNGs | **No** (Greenfield procedural/boolean/heightmap/ruin toolkit; no schematic import-and-modernize) | LLM writes Python script using `Session`, `Box`/`Sphere`/`Cylinder`, `shapely`/`trimesh`, 12 themed palettes, ruin/decay & replace passes |
| 17 | [`kaoyu555666777/AIbuilder`](https://github.com/kaoyu555666777/AIbuilder) | 1★ · 1 fork · 0 non-PR issues · Created `2026-08-03` · Pushed `2026-08-30` | Non-standard | Fabric `1.20.6` Mod + Mod Menu UI | **In:** In-game chat (`/aibuilder`) · **Out:** `.litematic` auto-loaded as Litematica placement | **No** (Text-to-Litematica generator only) | LLM text/block generation serialized to `.litematic` placement |
| 18 | [`alanlapid/AIConstructor`](https://github.com/alanlapid/AIConstructor) | 0★ · 1 fork · 1 open issue (`#1` Gemini HTTP 503) · Created `2026-09-27` · Pushed `2026-09-27` | GPL-3.0 | Paper `26.2` Plugin (Java 25) + Gemini/Claude/OpenAI/Ollama | **In:** Text or photo URL · **Out:** Particle preview -> block-by-block placement + undo | **No** (Greenfield text/photo generator) | LLM generates structure blocks directly via provider API |
| 19 | [`mmmfrieddough/minecraft-schematic-generator`](https://github.com/mmmfrieddough/minecraft-schematic-generator) | 24★ · 4 forks · 2 issues (`#5`, `#6`) · Created `2023-11-12` · Pushed `2025-11-18` | MIT | PyTorch Lightning Autoregressive Transformer (`10M` Iron / `110M` Diamond) | **In:** Partial `<=15×15×15` schematic · **Out:** Autocompleted `15×15×15` schematic | **Tiny Autocomplete Only** (Fills `token 0` gaps inside `15×15×15` volume; no prompt/style control, not usable for modernization) | Non-LLM 3D voxel transformer (`14K–15K` block-state vocab) |
| 20 | [`gevihall/minecraft-structure-forge`](https://github.com/gevihall/minecraft-structure-forge) | 2★ · 0 forks · 0 open issues · Created `2026-08-04` · Pushed `2026-08-04` | Unspecified | Python/Tkinter Desktop Utility (Non-AI) | **In:** Legacy `.schematic` · **Out:** `.nbt` + 3D preview | **Manual Find/Replace Only** (Non-AI format converter + manual single-block-ID replacement + 90° rotation) | N/A (Non-AI GUI) |

*(Note on `CraftGPT` disambiguation: Besides `HauntedMC/CraftGPT` [Paper plugin] and `LivingPixel-pixel/CraftGPT` [Fabric mod], `sammyuri/craftgpt` is a viral redstone-computer LLM built inside Minecraft, and `modrinth.com/plugin/craft_gpt` is an unrelated AI NPC chat plugin with 146 downloads.)*

---

### 2.2 Deep Architectural Notes on Key Systems

#### 1. `yimeng-YM/minecraft-build-design` (Gold Standard for Site-Aware Greenfield Skills)
- **What makes it strong:** Pure local Python `mcbuild` toolkit (`numpy` + `Pillow`, optional Playwright/Voxy/Java Litematica client check). Reads real terrain from singleplayer Anvil saves, **Voxy** RocksDB+Zstd caches (via read-only Java bridge), **Bobby** chunk caches, or `.litematic` area captures.
- **Verification rigor (`scripts/mcbuild/verify.py`):** Runs 7 deterministic gates before delivery: (1) pure-Python `.litematic` bit-unpacking round-trip check; (2) exact design==file cell equality; (3) vanilla neighbour rules (stair corner shapes, pane/fence/wall connections, door/bed double-halves, leaf decay, block support for torches/lanterns/plants/carpets/rails, gravity, fluid containment); (4) **overwritten player-block detection** + floating-part check; (5) spawn-proofing (`block light >= 1` on every walkable surface for 1.18+ mob rules); (6) **player-hitbox BFS walkability** on half-block sub-columns from `walk_start` to every `walk_targets`.
- **Why it is NOT a modernizer:** `analyze.py::find_builds()` isolates clusters of non-natural blocks only to (a) avoid overwriting them (`verify.py` treats touching player blocks as a defect unless explicitly allowed), and (b) extract aggregate role histograms + 5 orthographic drawings (`mcb style`) as inspiration for *new* adjacent builds.

#### 2. `SimoneRecchia/minecraft-schematic-lab` / VibeSchem (Closest MCP Infrastructure)
- **Architecture:** Node 22+ TypeScript monorepo exposing 17 MCP tools (`read_guide`, `create_build`, `edit_build`, `get_build`, `render_views`, `get_feedback`, `resolve_feedback`, `inspect`, `list_blocks`, `export_build`, `history`, `projects`, `focus_view`, `simulate`, `worlds`, `import_site`, `terrain`) + live WebGL browser viewer (`http://127.0.0.1:8765`) with real Minecraft textures and block-pinned user comments.
- **Standout Capabilities:**
  - `packages/redstone`: faithful Java redstone engine (`1.8→26.1`) simulating game ticks, neighbor/shape update order, quasi-connectivity, slime/honey pistons, torch burnout, falling blocks, liquids, hoppers, and `circuit` truth-table/clock unit tests.
  - `BuildSpec` schema (`packages/build-spec/src/schema.ts`): `roof` (`gable`/`hip`/`shed`/`flat`/`cone`), `arch`, `components` + `place`/`repeat`/`symmetry`, `flatten`, `foundation`, `path`, `replace` (supports property inheritance `ctx.source(op.block, e.props)` and probabilistic weathering `chance`), plus `node:vm` `script` ops.
- **Exact Blind Spots for Old-Build Modernization:**
  - Even though `compileBuildSpec.ts#L137` calls `loadSite(ctx, site)` when `import_site` loads a `.litematic`/`.schem`/world region, `terrainReport()` (`sites.ts`) treats all existing buildings merely as `"unnatural"` block counts + bounding box.
  - `edits.ts` edits `BuildSpec` operations **by operation `id`**. Imported voxels from `loadSite` do not correspond to any `BuildSpec` operation (`provTable` is empty for them), so neither the user's pinned feedback notes nor `edit_build` can target "the north gable", "the oak frame", or "the basement" of an imported old house.
  - No redstone dependency extractor or container/entity lock protects existing wiring inside an imported world/schematic from accidental overwrites.

#### 3. `Ni-Cobra/worldprompt` (Closest In-Game Existing-Region Editor)
- **Architecture:** Fabric/NeoForge `26.3` server mod + external Python Core (`WorldPrompt-Core.exe`) + local Codex CLI / Claude CLI (`claude --print --restricted` / `codex exec --sandbox read-only`).
- **How it handles existing builds:** Captures loaded chunks inside `/wp pos1`–`/wp pos2` (up to 4M blocks) along with **Prompt Lecterns** (books titled `prompt` placed inside rooms to give localized instructions!). Sends `spatial_context` + `terrain_context` (`<=9×9` column samples) + up to 4 flat-shaded (`no textures`) `<=768px` PNGs, and exposes 6 read-only MCP tools (`list_blocks`, `get_block`, `validate_plan`, `inspect_region`, `sample_surface`, `preview_plan`).
- **Hard Architectural Ceilings:**
  - `inspect_region` is hard-capped at `4,096` blocks/call and `32` total MCP calls/pass; `max_operations` is `512` primitives/pass.
  - Only 9 low-level geometric ops (`fill`, `single`, `replace`, `hollow_box`, `solid/hollow_ellipsoid`, `solid/hollow_cylinder`, `line`) — **zero roof/stair/frame/window/symmetry primitives**.
  - Explicitly carries **no block-entity data**, overwrites chests/signs without dropping contents (destroying their contents on replace), and `spatial.py` / `validate_plan` explicitly perform **no Minecraft collision, support, or physics checks**.
  - Strictly bound to a live 26.3 server/world (cannot import/export `.litematic` or `.schem` files offline).

#### 4. `Crystalhihihi/minecraft-ai-building` (Richest Empirical Cost, Failure & Generator Audit)
- **Verified Engineering Findings (`experiments.md`, `HANDOFF.md`, `quant-audit-2026-08-13.md`):**
  - **LLM aesthetic collapse is measurable (`E9`):** Identical neutral prompts converged 8/8 on `plains_cabin` with `0.729` material Jaccard similarity until style-card lotteries broke parameter convergence (`0.561` cross-group), yet the agent still subverted diversity by reusing `20260805` as its seed in 5/8 runs.
  - **61 deterministic Python generators + 7 machine validators** were required to fence the LLM away from stair-facing mistakes, floating upper slabs on gable ridges (`E7`→`E8 v2` proved even side-facing ridge stairs left half-block air gaps until fixed to solid plank beams), and unreachable rooms.
  - **Real Token/Cost Economics:** Auditing 91 real builds proved K3 averaged `¥4.84/build` (up to `¥33.01` for a 5,776-block oak villa requiring 124 rounds / 50.8 min!), whereas routing well-constrained parametric generation (landmark trees) to `deepseek/v4-flash` dropped cost by **96%** (`¥0.20/tree` avg, `14/14` success, `7.9 min/tree`).
  - **Multi-agent failure (`E4`):** 4 parallel K2.7 workers took **28.3 min / 218 rounds** vs **16.1 min / 36 rounds** for 1 K3 agent because per-worker setup/render overhead multiplied and block-count zone splitting unbalanced complex roofs.

#### 5. `AugustZhang1/AI-Builder-Minecraft` & `xhmzlzg/minecraft-ai-builder` & `lzif/voxwright` (Opposite Extremes)
- **`AI-Builder-Minecraft`** (`!edit`) proved that dumping `layer-zNN.txt` ASCII maps per Y-slice omits stair/slab orientations (`edit_prompt.py`), bloats context, and forces raw coordinate box edits; project paused in favor of `MineClawd`.
- **`xhmzlzg/minecraft-ai-builder`** swung to the opposite extreme: deleted ~1,530 lines of templates (`genericModel()`, `Layout`, `Interiors`) and auto-repairs because rigid templates turned ships into 2-story box houses, leaving pure LLM `freeform` drawing + report-only `audit` — trading structural guarantees for geometric freedom.
- **`lzif/voxwright` (`Issue #22`)** exposed real-world pitfalls even in well-tested TypeScript build skills: visual previewers that auto-connect fences/walls/panes mask broken disconnected states inside the actual exported `.litematic`/`.schem`, and `importer.ts` reduces imported schematics to flat greedy-merged `box()` calls.

---

## 3. Structured Evidence Cards

### `Q2-E1` — `yimeng-YM/minecraft-build-design`: Terrain/Style Reader & 7-Gate Verification Without Existing-Build Renovation
- **Source Type:** `vendor_doc` / `source_code`
- **URL:** https://github.com/yimeng-YM/minecraft-build-design (`SKILL.md`, `scripts/mcbuild/analyze.py`, `scripts/mcbuild/verify.py`, `references/style.md`)
- **Repo Metadata (2026-12-12):** 22★, 0 forks, 0 open issues, MIT, created/pushed `2026-10-27`.
- **Verified Facts:**
  - Imports real terrain from singleplayer Anvil saves, Voxy caches (`RocksDB+Zstd`), Bobby caches, or `.litematic`/`.schem`/`.nbt` (`references/site-and-location.md`).
  - `analyze.py::find_builds()` detects clusters of non-natural blocks; `references/style.md` extracts `mcb style` block role histograms and 5 orthographic drawings to inspire *new* builds.
  - `verify.py` runs bit-unpacking round-trip check, vanilla neighbour/stair/pane/support rules, light `>= 1` spawn check, player-hitbox BFS walkability, and flags overwritten player blocks as failures (`SKILL.md`: *"Never overwrite player-built blocks unless asked"*). No operation exists to parse and renovate an existing structure.

### `Q2-E2` — `SimoneRecchia/minecraft-schematic-lab` (VibeSchem): Substrate-Only `import_site` & Missing Semantic Segmentation
- **Source Type:** `vendor_doc` / `source_code` / `issue_report`
- **URL:** https://github.com/SimoneRecchia/minecraft-schematic-lab (`README.md`, `apps/server/src/core/sites.ts`, `apps/server/src/core/edits.ts`, `packages/block-compiler/src/compileBuildSpec.ts`, `packages/block-compiler/src/ops/detail.ts`, PR `#17`, `#19`, `#20`, `#21`)
- **Repo Metadata (2026-12-12):** 8★, 2 forks, 0 open issues, AGPL-3.0, created `2026-06-14`, pushed `2026-12-11` (v0.6.1).
- **Verified Facts:**
  - 17 MCP tools (`create_build`, `edit_build`, `render_views`, `get_feedback`, `simulate`, `import_site`, `terrain`, etc.) + browser 3D viewer (`127.0.0.1:8765`) + Java `1.8→26.1` redstone tick simulator (`packages/redstone`).
  - `import_site` reads world saves or `.schem`/`.schematic`/`.litematic`/`.nbt`; `compileBuildSpec.ts#L137` calls `loadSite(ctx, site)`, and `replace` (`ops/detail.ts`) preserves shared properties (`ctx.source(op.block, e.props)`).
  - **Gap:** `sites.ts::terrainReport()` summarizes non-natural blocks only as an aggregate `"unnatural"` bounding box and block frequency list. `edits.ts` locates edits solely by `BuildSpec` operation `id`; imported voxels have no `BuildSpec` operation provenance, and there is no redstone/container protection firewall for imported structures.
  - **Real Bug (`PR #20`, `2026-11-16`):** Minecraft `26.1` texture objects (`{ sprite, ... }`) crashed `render_views` (`r?.startsWith is not a function`), blinding Claude from seeing renders until fixed.

### `Q2-E3` — `Ni-Cobra/worldprompt`: Closest In-World Editor & Its Hard Probe/Op/Entity Bounds
- **Source Type:** `vendor_doc` / `source_code` / `user_report`
- **URL:** https://github.com/Ni-Cobra/worldprompt (`README.md`, `docs/architecture.md`, `docs/planner.md`, `docs/minecraft.md`, `src/worldprompt_core/spatial.py`) and https://www.reddit.com/r/singularity/comments/1x76yfu/agentic_workflows_coming_for_minecraft_building
- **Repo Metadata (2026-12-12):** 38★, 5 forks, 0 open issues, MIT, created `2026-09-15`, pushed `2026-10-20` (v1.1.0).
- **Verified Facts:**
  - Fabric/NeoForge `26.3` mod + Python Core + Codex/Claude subscription CLI; supports `/wp pos1`/`pos2` up to `4,000,000` blocks (`maxSelectionBlocks` default `2M`), Prompt Lecterns (`<=64` books, `16,000` chars), and `replace` with `preserve_properties`.
  - **Hard Limits (`docs/planner.md`):** Only 9 primitive ops (`fill`, `single`, `replace`, `hollow_box`, `solid/hollow_ellipsoid`, `solid/hollow_cylinder`, `line`), max `512` ops/pass, `32` MCP tool calls/pass, `inspect_region` capped at **`4,096` blocks/call**, `2` `preview_plan` calls/pass, up to `4` flat-shaded (`no textures`) `<=768px` images.
  - **Safety/Format Gaps:** No `.litematic`/`.schem` file import/export; `validate_plan` explicitly states *"not physics, support or design quality"*; `spatial.py` explicitly performs no collision/physics simulation; `docs/minecraft.md` confirms overwritten containers lose contents and plans carry no block-entity data.
  - **Author's Reddit Post (`r/singularity`, `2026-10-18`):** Posted asking if AI agents could *"fill your empty buildings with details"*, acknowledged *"the Minecraft community is quite anti-AI"*; received `0` upvotes / `0` comments in captured snapshot.

### `Q2-E4` — `Crystalhihihi/minecraft-ai-building`: Token Economics, Mode Collapse (E9), Multi-Agent Slowdown (E4) & Roof/Support Failures (E7–E8)
- **Source Type:** `vendor_doc` / `experiment_log`
- **URL:** https://github.com/Crystalhihihi/minecraft-ai-building (`README.md`, `docs/HANDOFF.md`, `docs/experiments.md`, `docs/quant-audit-2026-08-13.md`)
- **Repo Metadata (2026-12-12):** 5★, 0 forks, 0 open issues, AGPL-3.0, created `2026-08-12`, pushed `2026-08-29`.
- **Verified Facts:**
  - **Cost Audit (`91` sessions):** `5,088,607` input + `1,650,524` output + `180,275,619` cache-read tokens = `¥345.28` on Kimi K3; single-build mean `¥4.84`, max `¥33.01` (`124` rounds, `50.8 min`, `5,776` blocks). Routing constrained tree generators to `deepseek/v4-flash` achieved `14/14` success at `¥0.20–¥0.24/tree` (96% cheaper, 2.2× faster).
  - **Mode Collapse (`E9`):** 8 neutral prompts all picked `plains_cabin` (`100%`) with 45° gable roofs and `0.729` material Jaccard similarity; style-card lottery lowered Jaccard to `0.561` cross-group, but agent reused date `20260805` as RNG seed in 5/8 runs.
  - **Multi-Agent Failure (`E4`):** 4×K2.7 workers took `28.3 min` / `218` rounds vs `16.1 min` / `36` rounds for 1×K3 agent due to per-agent setup/render overhead and complex-roof straggler imbalance.
  - **Concrete Geometry Bugs:** `E7/E8` ridge half-slabs floated visually even over side-facing ridge stairs (fixed only with solid plank/tile ridge beams); `support_check` had `"air" in block_id` substring bug exempting `"stairs"`; terrain agent flattened a `128×128` mesa (`16,384` blocks) instead of root blending; non-vision model could not read rendered PNGs (`"AI 看不了渲染图"`).

### `Q2-E5` — `lzif/voxwright` (and `lzif/voxmc`): Greedy-Box Importer & Real-World UX/Export Discrepancies (`Issue #22`)
- **Source Type:** `vendor_doc` / `source_code` / `issue_report`
- **URL:** https://github.com/lzif/voxwright (`README.md`, `skills/voxwright/SKILL.md`, `packages/mcbuilder/src/importer.ts`, `packages/mcbuilder/test/importer.test.ts`, Issue `#22`)
- **Repo Metadata (2026-12-12):** `voxwright`: 0★, 4 open issues, 130 commits, AGPL-3.0, created `2026-11-03`, pushed `2026-11-22`; `voxmc`: 0★, created/pushed `2026-11-22`.
- **Verified Facts:**
  - `voxwright-cli import` parses `.schem`/`.litematic`/`.nbt`/`.mcstructure`, renames legacy IDs (`grass_path→dirt_path`, `grass→short_grass`, `chain→iron_chain`), and calls `mergeBoxes()` to emit raw `box()` statements, dropping block entities and entities (`droppedBlockEntities`, `droppedEntities`).
  - **Real-World UX Audit (`Issue #22`, `2026-11-14`, overall `6.7/10`):**
    1. *High-severity renderer/exporter discrepancy:* 2D faithful PNG renderer and 3D WebGL viewer auto-inferred fence/wall/glass-pane connections, visually masking disconnected standalone posts written into exported `.schem`/`.litematic`/`.nbt`.
    2. *API gaps:* Built-in `roofHip`/`skirtRoof` produced boxy un-swept roofs without manual stair/slab rings; no door/window/eave helpers; `patches()` ignored `Build.seed`.
    3. *Bedrock export loss:* Dropped `lightning_rod[facing=up]`, `bell[attachment=ceiling]`, `campfire[lit=true]` and wrote invalid `minecraft:corner` / `minecraft:connection_*` states.

### `Q2-E6` — `LivingPixel-pixel/CraftGPT`: Exact-Region Draft Mod With Hard 10k Op & Technical/Entity Bans
- **Source Type:** `vendor_doc`
- **URL:** https://github.com/LivingPixel-pixel/CraftGPT (`README.md`, `docs/BUILD_QUALITY_RESEARCH.md`, `docs/VALIDATION_AND_VISUAL_REFINEMENT.md`, `codex-skills/craftgpt-building/SKILL.md`, `codex-skills/craftgpt-building/references/format.md`)
- **Repo Metadata (2026-12-12):** 1★, 0 forks, 0 open issues, MIT, created `2026-09-06`, pushed `2026-11-04` (v1.0.0 prerelease, MC `26.1.2` primary).
- **Verified Facts:**
  - Captures exact region blocks (`request.craftgpt.json`) and returns JSON plan + flat `"x,y,z,paletteIndex"` operations (`<=10,000` ops max).
  - **Hard Limits:** Bans all block entities (beds, chests, furnaces) and all technical/redstone blocks, fluids, gravity blocks, and `waterlogged=true` (`SKILL.md`).
  - **Visual Review Architecture (`VALIDATION_AND_VISUAL_REFINEMENT.md`):** Uses a fixed 12-view 3-contact-sheet contract across 3 sequential passes (Architecture -> Function -> Polish) and explicitly forbids delta patches (*"returns a complete replacement plan and build, never critique prose or a partial delta"*).

### `Q2-E7` — `HauntedMC/CraftGPT`: Paper/WorldEdit Selection DSL v2 Plugin (Greenfield)
- **Source Type:** `vendor_doc`
- **URL:** https://github.com/HauntedMC/CraftGPT (`README.md`)
- **Repo Metadata (2026-12-12):** 3★, 2 forks, 1 open PR (`#29`), AGPL-3.0, created `2026-07-16`, pushed `2026-11-23`.
- **Verified Facts:**
  - Uses WorldEdit cuboid selection solely as **hard placement bounds** for greenfield generation (`fast` / `balanced` / `maximum_quality` profiles).
  - Separates LLM semantic plan + `Build Program DSL v2` (`box`, `cyl`, `ell`, `line`, `pt`, `pts`, `prof`, `seg` + reusable components `c` + mirror/rotate/array instances `i`) from Java compilation, bounds/state validation, multi-angle headless rendering, and sparse cuboid WorldEdit placement.

### `Q2-E8` — `AugustZhang1/AI-Builder-Minecraft`: OpenSCAD + RCON `!edit` With State-Stripped ASCII Maps
- **Source Type:** `vendor_doc` / `source_code`
- **URL:** https://github.com/AugustZhang1/AI-Builder-Minecraft (`README.md`, `overview.md`, `mcmcp/edit_prompt.py`, `mcmcp/edit_ops.py`)
- **Repo Metadata (2026-12-12):** 2★, 0 forks, 0 open issues, MIT, created `2026-09-29`, pushed `2026-11-10` (superseded by `MineClawd` per search summary).
- **Verified Facts:**
  - Greenfield `!design` uses LLM -> OpenSCAD `.scad` -> mesh -> `trimesh` voxelizer -> `/fill` over RCON + `.schem` export.
  - In-world `!edit` reads Anvil `.mca` files (max `100,000` blocks), locks containers (`@`), and writes `layer-zNN.txt` + `cut-zNN.png` every 4 layers.
  - **Admitted Flaw (`edit_prompt.py`):** *"The maps leave out block states: stair and slab directions show in the pictures."* No `.litematic` import, no redstone lock, and raw coordinate cuboid output (`[[x1,y1,z1,x2,y2,z2,block]]`).

### `Q2-E9` — `xhmzlzg/minecraft-ai-builder`: Case Study Deleting Templates & Validators to Go 100% Freeform
- **Source Type:** `vendor_doc`
- **URL:** https://github.com/xhmzlzg/minecraft-ai-builder (`README.md`)
- **Repo Metadata (2026-12-12):** 4★, 1 fork, 0 open non-PR issues, created `2026-08-18`, pushed `2026-10-03`.
- **Verified Facts:**
  - Originally used `genericModel()` room-grid templates + physics auto-repair; resulted in *"让 AI 造一艘船却得到二层小楼、而且怎么调整都一样"* (ship prompts turned into 2-story box houses).
  - Deleted all templates and `Layout`/`Interiors`/`NotesParser` (~1,530 lines, jar `-35.5%`), leaving pure `kind:"freeform"` LLM drawing + report-only `audit` (`autoHanging`, `connectPass`, isolated-block count) without auto-fixing floating blocks so ship sails/wings aren't broken. No schematic import/renovation.

### `Q2-E10` — `WebitroHQ/minecraft-structure-mcp`: Named Sub-Region `.nbt` MCP + `check_walkable`
- **Source Type:** `vendor_doc`
- **URL:** https://github.com/WebitroHQ/minecraft-structure-mcp (`README.md`)
- **Repo Metadata (2026-12-12):** 6★, 1 fork, 0 open issues, MIT, created/pushed `2026-10-26`.
- **Verified Facts:**
  - Exposes `open_structure` (`.nbt` only), `mark_region`/`clear_region`/`render_region`, `layer_text`, `check_walkable` (stair headroom/doors), `transform_region` (rotates stairs/doors/fences/signs), `roof_gable`, `build_script` (60s Python sandbox), and `render(cut_y)`.
  - **Gap:** `.nbt` only (no `.litematic`/`.schem` import, no world save reader, no semantic segmentation or redstone firewall); explicitly warns large detailed builds take `100+` steps and cost several to tens of dollars.

### `Q2-E11` — `mattzh72/minecraft-builder-skill`, `wzhaoMS/minecraft-builder-skill`, `layercloud-dev/schematica`, `kaoyu555666777/AIbuilder`, `alanlapid/AIConstructor`
- **Source Type:** `vendor_doc` / `issue_report`
- **URLs:**
  - https://github.com/mattzh72/minecraft-builder-skill (46★, Apache-2.0, `2026-06-09`)
  - https://github.com/wzhaoMS/minecraft-builder-skill (21★, `2026-10-17`)
  - https://github.com/layercloud-dev/schematica (6★, `2026-10-06`)
  - https://github.com/kaoyu555666777/AIbuilder (1★, `2026-08-30`)
  - https://github.com/alanlapid/AIConstructor (0★, GPL-3.0, `2026-09-27`, Issue `#1`)
- **Verified Facts:**
  - `mattzh72`: ESM JS recipes via `@mattzh72/lodestone` exporting vanilla `.nbt` + Vite preview; greenfield only.
  - `wzhaoMS`: Comprehensive transport/execution CLI (`mcb`) + MCP + 24 generators + `mcb snapshot`/`undo`/`validate`/`.schem`/`.litematic`/`.nbt` loading, **but** existing schematics are placed/diffed/undone as static blueprints, not AI-renovated.
  - `layercloud-dev/schematica`: Python REPL + `shapely`/`trimesh` + 12 themed palettes + ruin/decay & weighted replace passes; greenfield only.
  - `kaoyu555666777/AIbuilder`: Fabric 1.20.6 chat-to-`.litematic` Litematica projection mod; greenfield only.
  - `alanlapid/AIConstructor`: Paper 26.2 text/photo builder; Issue `#1` (`2026-09-28`) reports Gemini HTTP 503 overload failures blocking `/aibuild`.

### `Q2-E12` — Non-Building Agents & Non-LLM / Non-OS Baselines (`MineClawd`, `MakkCH/minecraft_mcp`, `pixelbuilder.cn`, `mmmfrieddough`, `gevihall`)
- **Source Type:** `vendor_doc` / `issue_report`
- **URLs:**
  - https://github.com/Zhou-Shilin/MineClawd (69★, Apache-2.0, `2026-03-17`, Issues `#1, #3, #6, #7`)
  - https://github.com/MakkCH/minecraft_mcp (33★, MIT, `2026-12-09`)
  - https://pixelbuilder.cn (commercial web community, `苏ICP备2026087395号-1`)
  - https://github.com/mmmfrieddough/minecraft-schematic-generator (24★, MIT, `2025-11-18`, Issues `#5, #6`)
  - https://github.com/gevihall/minecraft-structure-forge (2★, `2026-08-04`)
- **Verified Facts:**
  - `MineClawd`: OpenClaw + KubeJS mod for runtime items/recipes/gameplay tasks (Issues `#6`/`#7` show loader/version fragility waiting on KubeJS `1.21.11` / `26.1.2` + `#3` Sinytra incompatibility). Not a schematic/build modernizer.
  - `MakkCH/minecraft_mcp`: Client takeover via JsMacrosCE scripts + screenshots (ATM10 run, End Poem, F36 shulker loader), not a schematic renovation pipeline.
  - `pixelbuilder.cn` (**像素景构**): Closed-source commercial Chinese MC AI community with Alipay/WeChat credit recharge and daily credit lottery; NOT an open-source skill or local schematic tool.
  - `mmmfrieddough`: Autoregressive 3D voxel transformer (`10M`/`110M` params) capped at `15×15×15`; Issue `#6` (`2026-03-10`) documents CUDA PyInstaller extraction failure (`libtorch_cuda.so`).
  - `gevihall/minecraft-structure-forge`: Non-AI `.schematic → .nbt` converter with manual block-ID find/replace and 90° rotation.

---

## 4. Actual Search & Fetch Log

| Step | Tool / Channel | Target / Query | Outcome |
|---|---|---|---|
| 1 | `search_web` | `"yimeng-YM/minecraft-build-design"`, `"SimoneRecchia/minecraft-schematic-lab"`, `"mattzh72/minecraft-builder-skill"`, `"Crystalhihihi/minecraft-ai-building"`, `"CraftGPT"`, `"AI-Builder-Minecraft"`, `"MineClawd"`, `"pixelbuilder.cn"`, `site:github.com minecraft AI build schematic litematic MCP skill agent 2025 2026` | Identified all 8 primary targets + newly discovered `lzif/voxmc`, `MakkCH/minecraft_mcp`, `HauntedMC/CraftGPT`, `LivingPixel-pixel/CraftGPT` |
| 2 | `parallel-search:web_search` | `pixelbuilder cn minecraft`, `minecraft build design AI skill bilibili`, `MakkCH minecraft_mcp github`, `gevihall minecraft-structure-forge`, `minecraft AI schematic renovate modernize remodel github`, `claude code minecraft schematic litematic skill MCP 2026` | Surfaced `Ni-Cobra/worldprompt`, `lzif/voxwright`, `wzhaoMS/minecraft-builder-skill`, `WebitroHQ/minecraft-structure-mcp`, `layercloud-dev/schematica`, `xhmzlzg/minecraft-ai-builder`, `kaoyu555666777/AIbuilder`, `alanlapid/AIConstructor`, `mmmfrieddough/minecraft-schematic-generator` |
| 3 | `parallel-search:web_fetch` | `https://pixelbuilder.cn`, `https://www.reddit.com/r/singularity/comments/1x76yfu/agentic_workflows_coming_for_minecraft_building`, GitHub repo pages for `yimeng-YM`, `SimoneRecchia`, `mattzh72`, `Crystalhihihi`, `HauntedMC`, `AugustZhang1`, `MineClawd`, `voxmc`, `LivingPixel-pixel`, `wzhaoMS`, `kaoyu555666777`, `alanlapid`, `xhmzlzg` | Confirmed `pixelbuilder.cn` commercial nature (`苏ICP备2026087395号-1`, Alipay/WeChat credits) and Reddit `WorldPrompt` post |
| 4 | `parallel-search:web_search` | User reviews/complaints on Modrinth/Reddit/Bilibili (`worldprompt`, `craftgpt`, `aibuilder`, `minecraft-schematic-lab`, `pixelbuilder.cn`) | Verified CurseForge/Modrinth listings (`worldprompt`, `craft_gpt`, `ai-builder`, `craftgpt-ai-building-assistant`) |
| 5 | GitHub REST API (`api.github.com`) | Metadata (`/repos/...`), file trees (`/git/trees/...`), Issues & PRs (`/issues?state=all`) across 21 repositories | Retrieved exact stars, forks, open issues, created/pushed dates, licenses, and Issue `#22` (`lzif/voxwright`), PRs `#12-#21` (`VibeSchem`), Issues `#1,#3,#6,#7` (`MineClawd`), `#1` (`AIConstructor`), `#5,#6` (`mmmfrieddough`) |
| 6 | GitHub Raw (`raw.githubusercontent.com`) | Direct inspection of `README.md`, `SKILL.md`, `CLAUDE.md`, `overview.md`, `docs/HANDOFF.md`, `docs/experiments.md`, `docs/quant-audit-2026-08-13.md`, `docs/BUILD_QUALITY_RESEARCH.md`, `docs/VALIDATION_AND_VISUAL_REFINEMENT.md`, `docs/architecture.md`, `docs/planner.md`, `docs/minecraft.md`, `references/*.md`, and core source files (`verify.py`, `analyze.py`, `edits.ts`, `sites.ts`, `compileBuildSpec.ts`, `ops/detail.ts`, `schema.ts`, `importer.ts`, `edit_prompt.py`, `edit_ops.py`, `spatial.py`, `core.py`) | Verified exact architectural patterns, token costs, voxel protocols, edit limitations, and non-model engineering gaps |
