# Gate 2 Q3 Research Notes: Product Form (`In-Game Mod` vs `Standalone` vs `Hybrid`), Distribution Rules & BYOK Friction for Candidate F

- **Research Scope**: Candidate F — Open-Source AI-Assisted Minecraft Old-Build Modernizer & Starter-Box Refiner
- **Research Question (Q3)**: What product form maximizes real user adoption and minimizes fatal friction: **(A)** In-Game Client/Server Mod, **(B)** Standalone Cross-Version Desktop/Local Web App, or **(C)** Standalone Core + Optional In-Game Bridge? Plus real-world BYOK friction and platform distribution rules.
- **Research Date**: 2026-12-12
- **Evidence Standard**: Primary sources only (official platform docs/rules, GitHub repos/issues, Modrinth/CurseForge listings, Reddit/forum/Bilibili primary posts and user reports observed directly in tool outputs).

---

## 1. Executive Verdict for Q3

### Recommended Product Form: **Form C — Standalone Local Web/Desktop Core + Optional Thin Bridge (`Litematica`/`WorldEdit`/Optional Lightweight Mod)**

For an **old-build modernizer & starter-box refiner**, **Form A (Pure In-Game Mod) is a fatal trap**, **Form B (Pure Standalone with manual file juggling) leaves major discovery and preview value on the table**, and **Form C (Standalone Cross-Version Core + Optional Thin Bridge)** decisively wins on both adoption ceiling and engineering sustainability:

1. **Why Form A (Pure In-Game Mod) fails Candidate F's core audience**:
   - **Audience-Target Mismatch**: Players wanting to modernize *old builds* (`1.12.2`–`1.20.4` maps/schematics) or refine *starter boxes* are spread across `1.12.2`, `1.20.1`, `1.21.1`–`1.21.11`, and `26.1`–`26.3`, split across **Fabric / NeoForge / Forge / Vanilla Realms / Bedrock Edition**, and often play on **survival servers** where creative editing mods (`Axiom`, `WorldEdit`) are disallowed or require OP (`Q3-E1`, `Q3-E7`, `Q3-E8`).
   - **Mojang Drop Cadence & Maintenance Trap**: Frequent breaking updates + 2026 year-based versions (`26.1`–`26.3`, Java 21 -> Java 25) break mod internals every few weeks/months, causing maintainer burnout (`masa` halting updates after `1.20.5`, leaving `sakura-ryoko` to maintain `1.21+` ports) and multi-week update gaps (`Axiom` stuck on `1.21.10` when Realms moved to `1.21.11`) (`Q3-E2`, `Q3-E3`). Recent 2026 AI builder mods (`PBREditorX` on `1.21.1 NeoForge`, `mc_aiplayer` on `1.21.3 Fabric`, `CraftGPT` on `26.1.2 Fabric` with only **15** CurseForge downloads after 2 months, `minecraft-ai-builder`/`AIBuild` on `26.3 Fabric`) demonstrate how single-version mod lock-in throttles adoption (`Q3-E5`, `Q3-E6`).
   - **Cramped In-Game UI & Provider Fragility**: Rich before/after diffing, palette sliders, multi-provider BYOK settings, and model error recovery are painful inside Minecraft's `Screen`/`EditBox` UI—evidenced by `minecraft-ai-builder` hitting an `EditBox` 32-character API key truncation bug and `PBREditorX` needing 4 manual thinking-mode flags and memory-only key entry every launch (`Q3-E5`, `Q3-E6`).

2. **Why Pure Form B (Standalone Only, no bridge) still hurts conversion**:
   - **Platform Exclusion**: Neither **Modrinth** (`mod`/`modpack`/`resourcepack`/`shader`/`plugin`/`datapack`/`server` only, with automated manifest validation) nor **CurseForge** (blacklisting unauthorized executables/binaries in `Verify Archive Processor`) lets you publish a standalone desktop/web app as a primary project (`Q3-E17`).
   - **Roundtrip & Shader-Preview Gap**: Standalone WebGL previews (`Shulkr`, `Bloxelizer`, `CraftGPT` disclaimer) cannot perfectly match a player's in-game resource pack + Iris shaders (`Q3-E5`, `Q3-E11`), and manually copying exported files into `.minecraft/schematics/` slows down iterative tweaking of a starter house in-world.

3. **Why Form C (Standalone Core + Zero-Mod Schematic Export + Optional Thin Bridge) wins**:
   - **Core Engine Outside the Game (`100%` Cross-Version & Cross-Edition)**:
     - Ships as a **zero-setup local web/desktop app** (bundled binary + browser WebGL/Three.js UI—explicitly avoiding `Amulet`'s slow Python/PyOpenGL viewport and startup hangs, and avoiding `Mindcraft`/`AI-Builder-Minecraft`'s user-installed Node.js/Python/OpenSCAD/Docker dependencies) (`Q3-E9`, `Q3-E14`, `Q3-E16`).
     - Natively ingests and converts **`.schematic` (<=1.12.2 numeric IDs) + `.schem` + `.litematic` (`v6` & `v7`) + `.nbt` + `.mcstructure` + world region selections**, eliminating Litematica's `1.12.2` `wall_sign -> air` flattening failures, `v7/v6` incompatibility, and `5–15s` DataFixer freeze (`Q3-E4`).
     - Works immediately for **Bedrock (`mcstructure`/`.mcaddon`)**, **Realms**, **survival servers (via Litematica hologram)**, and **legacy maps** with zero mod conflicts (`Q3-E7`, `Q3-E8`, `Q3-E12`).
   - **Optional Thin Bridge (`3` frictionless paths into the world)**:
     1. *Zero-Mod File Sync*: Direct write/export straight to the user's `.minecraft/schematics/` or Bedrock `.mcstructure`/`.mcaddon` folder (zero mod dependency, safe on survival servers via Litematica hologram).
     2. *Thin Bridge Mod (`Fabric` + `NeoForge`)*: Lightweight client/server bridge (like `kaoyu555666777/AIbuilder` auto-loading into Litematica placement or `MC Build Studio`'s optional in-game mod) that eliminates manual copy-paste and unlocks **Modrinth & CurseForge distribution**, while keeping the heavy UI, LLM orchestration, and block-state translation outside Minecraft's fragile version churn (`Q3-E6`, `Q3-E12`, `Q3-E17`).
     3. *Vanilla Command / RCON Fallback*: Optional `/setblock`/`/fill` or RCON placement mode (proven by `Nitro70/aibuild` and `AugustZhang1/AI-Builder-Minecraft`) for vanilla/Realms/unmodded creative servers where the user has OP (`Q3-E6`, `Q3-E12`).

### Critical BYOK & Distribution Pitfalls to Design Around
- **BYOK Pitfall 1 — Raw API Keys Kill Non-Technical Onboarding**: Real `Mindcraft` and `CraftGPT` issues prove casual Minecraft players confuse ChatGPT Plus/Claude Pro with API billing, crash immediately on `429 insufficient_quota` or `3 RPM` limits, and stumble over `keys.json`/base URL/model-ID typos (`Q3-E13`). Meanwhile, players strongly demand **$0 local Ollama** to avoid API fees (`Q3-E14`), yet small local models (`1.5B–8B`) routinely fail 3D building/spatial tasks (`Q3-E14`).
  - **Required Mitigation**: Adopt the **2026 3-Tier Model Access Pattern** proven across `CraftGPT`, `AIBuild`, `MineAI`, `Minedit`, and `minecraft-ai-building` (`Q3-E15`):
    1. **Tier 0 — Zero-AI Deterministic Starter Engine**: Built-in algorithmic palette modernizer, depth/roof/trim refiner, and block-upgrader (`cobblestone -> deepslate/tuff/stone_bricks`) works **100% offline with zero keys** so users succeed on minute 1.
    2. **Tier 1 — Zero-Extra-Cost Existing AI Subscriptions / Local**: Support **local Ollama/LM Studio** (for text/semantic planning on constrained parameter grammars—never asking small local models for raw 3D coordinates) AND **local CLI/MCP bridge (Claude Code / Codex CLI)** for users who already pay monthly subscriptions (`Q3-E15`).
    3. **Tier 2 — Guided BYOK**: Built-in UI dropdown for **DeepSeek / OpenRouter / Gemini / OpenAI / Anthropic** with a pre-flight `chat/completions` test (not `/models`), per-run token cost estimate, and handling for `max_completion_tokens` + `<think>` tags (`Q3-E5`, `Q3-E6`, `Q3-E13`).
- **Distribution Pitfall 2 — Anti-AI Rules Across Platforms**:
  - **Modrinth** (Aug 2026 rules §6): Requires `"AI functionality"` disclosure for any mod calling local/online LLMs, **forbids AI-generated icons/banners/gallery images**, and **bans pure prompt-slop projects** (`Q3-E17`).
  - **Planet Minecraft** (Apr 2026 policy + Rules §5.8): **Allows standalone tools/programs** (`Rules §5.8`), **bans AI thumbnails/cover images** (`Q3-E18`).
  - **Reddit `r/Minecraftbuilds`**: **Bans tool-promo posts without build screenshots** (Rules 1 & 13) and **bans AI images** (Rule 2); `r/feedthebeast` permits AI-assisted project showcases (`<=1/week`) only if transparent and backed by real engineering (`Q3-E19`).
  - **Windows SmartScreen**: Unsigned open-source `.exe` installers trigger `"Windows protected your PC"` warnings on casual players' PCs (`Q3-E16`); mitigate with portable/browser UI, code signing once funded, or Modrinth-hosted thin bridge linking to GitHub/web core.

---

## 2. Structured Evidence Cards

### Part I: In-Game Mod Friction vs. Superpowers

#### `Q3-E1` — `Axiom` vs `WorldEdit` vs `Litematica`: Loader Lock-in, Proprietary EULA & Server Whitelists
- **Sources**:
  - Modrinth Axiom page: https://modrinth.com/mod/axiom (checked snapshot `2026-12-02`)
  - Axiom EULA: https://axiom.moulberry.com/eula (effective `2023-09-22`, checked `2026-11-06`)
  - Axiom Whitelist Docs: https://axiomdocs.moulberry.com/other/whitelist.html
  - Litematica vs Axiom comparison: https://litematica.com/litematica-vs-axiom (`2026-10-21`)
  - Axiom vs WorldEdit overview: https://minecrafthub.io/articles/axiom-vs-worldedit (`2026-11-05`)
  - `r/redstone` user thread: https://www.reddit.com/r/redstone/comments/1h7pvfp/axiom_vs_worldedit_for_your_vanilla_redstone/ (`2024-12-06`)
  - `r/feedthebeast` Forge/NeoForge demand threads: https://www.reddit.com/r/feedthebeast/comments/18091sp/axiom_mod_forge/ & https://www.reddit.com/r/feedthebeast/comments/1kfzj2b/axiom_alternatives_for_neoforge/
- **Source Type**: `vendor_doc` + `user_report` + `observed_behavior`
- **Region / Lang**: Global / English
- **Key Findings**:
  - **In-Game Superpower**: `Axiom` (`14.6M` downloads on Modrinth) wins massive builder loyalty via real-time 3D visual previews and block-state fidelity inside the game: `"Axiom is visual, so you see the outcome before confirming the placement. I was about to learn WorldEdit but when Axiom came out, I instantly switched."` (`r/redstone`), and properly preserves redstone dust, powered hoppers, and observers without WorldEdit ghost blocks (`XepptizZ`, `r/redstone`). Note also `premiumminecraft.com` (`2025-01-10`) flags one in-game caveat: `"ALSO AXIOM IS LIMITED TO RENDER DISTANCE!"`
  - **Loader Lock-in**: `Axiom` on Modrinth lists **Fabric only** (`26.3, 26.2, 26.1.x, 1.21.x, 1.20.x`)—`Forge` and `NeoForge` packs cannot load it, driving recurring user threads like `"Does anyone know if the axiom (building tool) mod is for forge or just fabric?"` and `"Axiom alternatives for neoforge"`. Meanwhile `WorldEdit` ended Forge at `1.20.4` and Quilt at `1.20.2`.
  - **License & Multiplayer Gatekeeping**: Unlike open-source `Litematica` (`LGPL-3.0`) or `WorldEdit` (`GPL-3.0`), `Axiom` is **All Rights Reserved / proprietary EULA** prohibiting reverse engineering/modification (`§3(B)`), sending UUID telemetry for commercial features, requiring a paid Commercial License for monetized servers/commissions, and gating private multiplayer servers behind a 30-day trial + Discord `#whitelist-request` (90 days free / 180 days for Patrons). And as `litematica.com` notes, Axiom `"is creative-mode world editing"` and `"cannot be used at all without the server's cooperation"` on Realms or public survival servers.

#### `Q3-E2` — `Litematica` Version Update Lag, `masa` Burnout & `Forgematica` Fragmentation
- **Sources**:
  - GitHub Discussion `#870`: https://github.com/maruohon/litematica/discussions/870 (`2024-07-08`)
  - GitHub Issue `#973`: https://github.com/maruohon/litematica/issues/973 (`2025-05-01`)
  - Modrinth Litematica page: https://modrinth.com/mod/litematica (`29.1M` downloads, checked `2026-12-09`)
  - `r/litematica` 1.21.1 vs 1.21.8 thread: https://www.reddit.com/r/litematica/comments/1n0s2ca/versions_for_1211/ (`2025-08-26`)
  - `r/MinecraftForge` 1.21.10 loader mismatch: https://www.reddit.com/r/MinecraftForge/comments/1pgw1ic/litematica_mod_for_12110_with_the_forge_modloader/ (`2025-12-07`)
- **Source Type**: `user_report` + `observed_behavior`
- **Region / Lang**: Global / English
- **Key Findings**:
  - **Maintainer Burnout from Breaking Minor Versions**: In `#870`, community notes `"Masa has stated that he will not continue to update past 1.20.5 due to minor versions getting mod-breaking changes and he also has burnout"`, shifting `1.21+` port maintenance to `sakura-ryoko`.
  - **Point-Release Incompatibility & Dependency Confusion**: On `r/litematica` (`2025-08-26`), `u/masa_` himself explains: `"Mojang has been making tons of code changes in the recent MC versions, so the rule of thumb is that mods will not work on other MC versions than what they are made for... The annoying part is that there is no way to tell from the version number which release is what these days... :|"`. In `#973`, users downloading mismatched `Litematica` / `MaLiLib` builds from unofficial CurseForge reuploads crash on startup because official `1.21+` builds moved to Modrinth / `sakura-ryoko`'s GitHub.
  - **Loader Split (`Forge` vs `NeoForge` vs `Fabric`)**: Litematica's Modrinth description states official Forge stopped at `1.12.2`, requiring third-party `Forgematica`. In `r/MinecraftForge` (`2025-12-07`), a user on `1.21.10 Forge` spent an hour failing to load `Forgematica` only to learn it moved to `NeoForge` past `1.20.1`: `"damn so i gotta do it by hand😭"`.

#### `Q3-E3` — Mojang Frequent Drops & 2026 Year-Based Versioning (`26.1`–`26.3`) Breaking In-Game Mods
- **Sources**:
  - `r/feedthebeast` Realms/1.21.11 vs Axiom thread: https://www.reddit.com/r/feedthebeast/comments/1pm7nb2/12111_axiom/
  - `r/ModdedMinecraft` Axiom/Voxy update lag: https://www.reddit.com/r/ModdedMinecraft/comments/1whfyoj/how_long_do_mods_like_axiom_and_voxy_take_to/
  - `CRAFT AI` compatibility docs: https://www.craftai.world/ (`v0.13.3`, `2026-10-11`)
- **Source Type**: `user_report` + `vendor_doc`
- **Region / Lang**: Global / English
- **Key Findings**:
  - Players on Realms (which force latest version) cannot use building mods that lag behind even one point release: `"I'm currently playing on a realm with a few friends which requires the most recent update... Axiom is currently only at 1.21.10"` (`1pm7nb2`), forcing cumbersome Prism Launcher multi-instance export/import workarounds.
  - Even major paid/active mods like `Axiom`, `Flashback`, `Voxy`, and `Distant Horizons` lag `"around a week or so"` to `"around 2 weeks"` after each Mojang drop (`1whfyoj`).
  - By late 2026, Mojang's year-based versioning (`26.1`, `26.1.2`, `26.2`, `26.3`) + **Java 25** requirement made version lock-in even sharper (`CRAFT AI`: `"Only 26.3 and its fixes (26.3.1 and so on) work, not 1.21.x, 26.1 or 26.2... Needs Java 25"`).

#### `Q3-E4` — Legacy `1.12.2` `.schematic` & `v7`/`v6` Cross-Version Migration Pain
- **Sources**:
  - Litematica Issue `#980`: https://github.com/maruohon/litematica/issues/980 (`2025-05-25`)
  - Litematica Issue `#893`: https://github.com/maruohon/litematica/issues/893 (`2024-09-18`)
  - Litematica Issue `#1116`: https://github.com/maruohon/litematica/issues/1116 (`2026-05-08`)
  - `r/litematica` v7/v6 error threads: https://www.reddit.com/r/litematica/comments/1q5floq/unsupported_of_future_schematic_version_7/ (`2026-01-06`) & https://www.reddit.com/r/litematica/comments/1i48tfx/schematics_in_specific_version/ (`2025-01-18`)
  - Bloxelizer legacy `.schematic` guide: https://bloxelizer.com/formats/schematic/guide
- **Source Type**: `user_report` + `observed_behavior`
- **Region / Lang**: Global / English
- **Key Findings**:
  - **Legacy `<=1.12.2` `.schematic` Flattening Failures**: `.schematic` stores numeric block IDs (`Blocks`/`Data` byte arrays) rather than namespaced block states (`Bloxelizer`). In `#980` (`2025-05-25`), `wall_sign` from an old `.schematic` turns into **air** in Litematica; `maruohon` confirms: `"the vanilla flattening conversion data doesn't even convert stuff properly from <= 1.12.2 to 1.13.2 even... I didn't manage to load your test schematic properly in any MC version I tested in (1.12.2 ... 1.20.4) so that the signs would be there"`.
  - **Litematic `v7` vs `v6` Lock & DataFixer Lag**: Schematics saved in `1.20.5+` (`v7` Data Components) refuse to load in `1.20.1` (`"Unsupported or future schematic version '7'"`), forcing users to install a separate `1.21+` game profile just to downgrade via `Schematic Manager` or third-party external converters like `Litematic_V7_To_V6` (`1q5floq`). Conversely, loading `1.20.4` schematics in `1.21.1`/`1.21.11` triggers heavy Vanilla DataFixer passes causing **5–15 second client freezes** on portals (`#893`, `#1116`).

#### `Q3-E5` — `PBREditorX`: In-Game Preview Superpowers vs `1.21.1 NeoForge` Lock-in & BYOK Complexity
- **Sources**:
  - GitHub Repo: https://github.com/XuTrain/PBREditorX (created `2026-11-28`, GPL-3.0)
  - README: https://raw.githubusercontent.com/XuTrain/PBREditorX/main/README.md
  - AI Takeover Spec: https://raw.githubusercontent.com/XuTrain/PBREditorX/main/docs/ai-takeover.md
- **Source Type**: `vendor_doc` + `observed_behavior`
- **Region / Lang**: China / Chinese
- **Key Findings**:
  - **In-Game Superpower**: Strictly a **Minecraft Java `1.21.1` NeoForge client mod** (`Java 21`). Lets players aim at any in-world block/item/mob and press `P` to edit LabPBR channels directly on the live 3D model, plus compiles single-pass GLSL `<=330` `shaderpacks` in an offscreen preview buffer (`README.md`).
  - **In-Game Mod Limitations & BYOK Overhead**: Hard-locked to `1.21.1 NeoForge` (excluding Fabric, 1.20.1, 26.x, and Bedrock). Inside Minecraft's GUI, its AI Takeover module had to implement: non-persistent memory-only API keys (`"关闭游戏后需要重新输入"`), manual switching across 4 incompatible thinking-mode parameters (`DEFAULT` / `REASONING_NONE` / `ENABLE_THINKING_FALSE` / `THINKING_DISABLED`) because `"不支持可能返回 HTTP 400"`, `max_tokens` vs `max_completion_tokens` toggles, and explicit warnings that its experimental GLSL preview `"不是完整 Iris/OptiFine 光影管线"` and rejects multi-pass shaders.

#### `Q3-E6` — Recent 2026 Open-Source AI Building Mods Show Extreme Version/Loader Fragmentation & Tiny Mod-Portal Traction
- **Sources**:
  - `LivingPixel-pixel/CraftGPT`: https://github.com/LivingPixel-pixel/CraftGPT (created `2026-09-06`, MIT) & CurseForge: https://www.curseforge.com/minecraft/mc-mods/craftgpt-ai-building-assistant (updated `2026-09-24`)
  - `zoyluoblue/mc_aiplayer`: https://github.com/zoyluoblue/mc_aiplayer (created `2026-05-10`, MIT) & Issue `#4`: https://github.com/zoyluoblue/mc_aiplayer/issues/4 (`2026-08-02`)
  - `xhmzlzg/minecraft-ai-builder`: https://github.com/xhmzlzg/minecraft-ai-builder (created `2026-08-18`)
  - `Nitro70/aibuild`: https://github.com/Nitro70/aibuild (created `2026-09-20`, MIT) & Modrinth 404 check: https://modrinth.com/mod/aibuild
  - `Crystalhihihi/minecraft-ai-building`: https://github.com/Crystalhihihi/minecraft-ai-building (created `2026-08-12`, AGPL-3.0)
  - `Angais/minedit`: https://github.com/Angais/minedit (created `2026-06-06`, MIT)
  - `ailiujiarui/MineAI`: https://github.com/ailiujiarui/MineAI
- **Source Type**: `observed_behavior` + `vendor_doc` + `user_report`
- **Region / Lang**: Global & China / English & Chinese
- **Key Findings**:
  - Every pure mod entry is pinned to a narrow MC version + loader island:
    - `mc_aiplayer`: `1.21.3` **Fabric** server-side only (user `#4` asks `"Can you make it to client-side?"`).
    - `MineAI`: `1.21.1` **Fabric / NeoForge** (tech modpack integrations work on NeoForge only).
    - `Crystalhihihi/minecraft-ai-building`: `1.21.11` **Fabric** singleplayer + JDK 21 + Python 3 + coding agent CLI.
    - `LivingPixel-pixel/CraftGPT`: `26.1.2` **Fabric** + Java 25 (only **15 total downloads** on CurseForge 2 months post-release!).
    - `Angais/minedit`: `26.1.2` **NeoForge** + Java 25.
    - `xhmzlzg/minecraft-ai-builder`: `26.3` (`>=26.1.2`) **Fabric** + Java 24 (fixed an in-game GUI bug where Minecraft's `EditBox` silently truncated API keys to 32 characters!).
    - `Nitro70/aibuild`: `26.3` **Fabric** + Java 25 (`modrinth.com/mod/aibuild` returns `Project not found` as of `2026-12-12`).
  - Even `CraftGPT`'s in-game preview mod explicitly warns users: `"Preview rendering can differ from the final in-game appearance. Undo is not a substitute for a world backup."`

#### `Q3-E7` — Bedrock Edition Players Locked Out of Java Building Mods
- **Sources**:
  - Reddit Bedrock Litematica/Axiom alternatives threads (`r/BedrockAddons`, `r/Minecraft`, `HoloBuild`): search summaries referencing `HoloBuild`, `Construct`, `Structura`, Bedrock Editor (`steps/79`, `steps/111`)
  - Shulkr Reddit launch thread: https://www.reddit.com/r/Minecraft/comments/1sghkhd/i_kept_getting_lost_following_minecraft_tutorials/
- **Source Type**: `user_report` + `observed_behavior`
- **Region / Lang**: Global / English
- **Key Findings**:
  - Bedrock players (PC, console, mobile, Realms) have **zero access** to `Axiom`, `Litematica`, or Java `WorldEdit`, relying on `.mcstructure` add-ons like `HoloBuild` (`BedrockRelay`), `Construct`, or standalone web/desktop converters (`Bloxelizer`, `Shulkr`, `Chunker`, `Amulet`). Within 3 days of launching `Shulkr`, user `u/rafapozzi` immediately asked `"Do you plan to support .mcstrucutre?"`, proving active demand for `.mcstructure` compatibility outside Java mods.

#### `Q3-E8` — Survival Server Policy: `Litematica` Holograms Allowed vs. Printer & Creative Mods Banned
- **Sources**:
  - `r/litematica` / `r/admincraft` / `r/Minecraft` survival server policy search summary (`steps/87`)
  - Litematica Alternatives guide: https://litematica.com/litematica-alternatives (`2026-10-21`)
  - `kaoyu555666777/AIbuilder`: https://github.com/kaoyu555666777/AIbuilder (`2026-08-03`)
- **Source Type**: `user_report` + `observed_behavior`
- **Region / Lang**: Global / English
- **Key Findings**:
  - Passive `.litematic` holograms + material lists + block verifiers are `"virtually universally allowed on survival servers"`, whereas automatic **Printer** modules are banned by anti-cheat plugins (`Vulcan`, `Grim`, `AAC`), and creative editors (`Axiom`, `WorldEdit`, server-side AI placement mods) cannot run on survival servers without OP/server-side installation.
  - Because of this, `kaoyu555666777/AIbuilder` specifically targets **Litematica integration**: AI outputs a valid `.litematic` saved to `schematics/` and loads it as a Litematica placement instead of forcing `/setblock`.

---

### Part II: Standalone Desktop / Web App Real Friction vs. Superpowers

#### `Q3-E9` — `Amulet Map Editor`: Cross-Version Superpowers vs. Python/PyOpenGL Lag, Startup Hangs & 2026 Paywall Pivot
- **Sources**:
  - Amulet official site: https://www.amuletmc.com/ & PyPI: https://pypi.org/project/amulet-map-editor (`0.10.67`, `2026-11-02`)
  - `r/admincraft` paid-only backlash: https://www.reddit.com/r/admincraft/comments/1pnut4r/amulet_map_editor_has_gone_from_foss_to_paid_only/ (`2025-12-16`)
  - `minecraft.pl` Amulet status & pricing breakdown: http://minecraft.pl/en/tools/amulet (`2026-10-22`)
  - GitHub Issue `#1096` (3D lag): https://github.com/Amulet-Team/Amulet-Map-Editor/issues/1096 (`2024-08-20` to `2025-02-13`)
  - GitHub Issue `#1111` (Windows blank startup): https://github.com/Amulet-Team/Amulet-Map-Editor/issues/1111 (`2024-10-26` to `2026-10-30`)
  - GitHub Issue `#1249` (`.mcworld` UX): https://github.com/Amulet-Team/Amulet-Map-Editor/issues/1249 (`2026-01-10` to `2026-01-19`)
  - `r/MCEdit` `.schematic` editing friction: https://www.reddit.com/r/MCEdit/comments/v9aivk/how_to_edit_schematics_in_amulet_editor/ (`2022-06-10`)
- **Source Type**: `vendor_doc` + `user_report`
- **Region / Lang**: Global / English & Polish
- **Key Findings**:
  - **Superpower**: Supports every version since Java `1.12` and Bedrock `1.7`, cross-edition conversion, chunk repair, and Python automation.
  - **2026 Paid-Only Ecosystem Gap**: After Pathway Studios stopped funding development in 2026, Amulet moved compiled builds to a **$10–$100/year paid subscription** (`Gumroad`/`Payhip`), leaving `0.10.44` (`2025-07-01`) as the last free build—which **cannot open Java `26.x` or current Bedrock worlds**. On `r/admincraft`, server admins lamented: `"I feel the need to no longer use nor support Amulet. I know MCEdit is dead and MCA Selector doesn't offer the same features."`
  - **Technical & UX Friction**:
    - *Slow Python/PyOpenGL Viewport (`#1096`)*: Maintainer `gentlegiantJGC` admitted: `"The issue is the render loop is kind of slow. It is written in python which is kind of slow and using PyOpenGL for the rendering calls which is kind of slow. The more geometry you add the more draw calls are required... The only solution to this is to rewrite the render loop."` Users with RTX cards and Ryzen 7 CPUs still suffered severe lag.
    - *Windows Startup Freeze (`#1111`)*: `amulet_app.exe` hangs at a blank GUI + `INFO - PyMCTranslate Version 307` console window (`still reported Oct 29, 2026`).
    - *Roundtrip & Format Friction*: Historically couldn't open `.schematic` files directly without pasting into a world save (`r/MCEdit`), and couldn't open `.mcworld` directly without manual `.zip` extraction until PR `#1253` (`Jan 2026`).

#### `Q3-E10` — `Chunker` & `uNmINeD`: Standalone Cross-Version Reliability vs. Desktop Memory Limits
- **Sources**:
  - Chunker GitHub Issues `#125` (`2024-11-10` to `2026-03-09`): https://github.com/HiveGamesOSS/Chunker/issues/125 & `#1980` (`2026-02-17`): https://github.com/HiveGamesOSS/Chunker/issues/1980
  - `Spotlight on Chunker`: https://outsidetheblokz.blogspot.com/2026/09/spotlight-on-chunker.html (`2026-09-03`)
  - `uNmINeD` `0.19.54-dev` comments: https://unmined.net/2025/12/31/unmined-0-19-54-dev/ (`2025-12-31` to `2026-01-29`)
- **Source Type**: `user_report` + `vendor_doc`
- **Region / Lang**: Global / English
- **Key Findings**:
  - `Chunker` (free, open-source, portable Windows `.exe` + Mac/Linux + Web) is widely praised for Java <-> Bedrock and cross-version conversion (including biome mapping), while `uNmINeD` handles a `1002MB Bedrock 6+ year old survival world incredibly well`.
  - **Desktop Failure Mode**: `Chunker` (Electron wrapper + Java converter) repeatedly crashes with `"Your system ran out of memory while converting"` on `1.8GB–12GB` worlds even on 16GB RAM PCs, forcing users to drop down to CLI flags (`Chunker.exe -Xmx8G`) or pre-prune worlds in `MCASelector`. (Candidate F working on *individual builds/selections/schematics* rather than whole multi-GB worlds avoids this OOM trap!)

#### `Q3-E11` — `Shulkr` & `Bloxelizer`: Browser WebGL Frictionless Adoption vs. Modded Block & Trust Gaps
- **Sources**:
  - `Shulkr` Reddit launch & comments: https://www.reddit.com/r/Minecraft/comments/1sghkhd/i_kept_getting_lost_following_minecraft_tutorials/ (`~Apr 2026`) & https://shulkr.com
  - `Bloxelizer` pricing & formats: https://bloxelizer.com/ & Reddit Bloxelizer threads (`steps/91`)
- **Source Type**: `user_report` + `vendor_doc`
- **Region / Lang**: Global / English
- **Key Findings**:
  - **Zero-Install WebGL Adoption**: `Shulkr` (`Orbit`, `Explore/Noclip`, `Layer` modes + URL loading for `.litematic`, `.schem`, `.nbt`, `.mcstructure`, Create mod blocks) got strong organic enthusiasm on `r/Minecraft`, especially for multi-monitor survival workflows (`"As a multi-monitor guy, I could definitely see using this as a reference"`). `Bloxelizer` (`Free` core converter/voxelizer for `.bp`, `.litematic`, `.schem`, `.schematic`, `.nbt`, `.mcstructure`, `.mcaddon`; `$2.50/mo` Plus for custom texture packs, PDF guides, and world extraction) eliminates install friction entirely.
  - **Gaps Observed**: Browser viewers struggle with special block entities initially (`Shulkr` users flagged missing shelves, decoration pots, banners, and Create/modded blocks) and lack the player's shader-lit world context. In addition, web tools asking to upload/scan local `.minecraft` or world folders raise user security suspicion (`r/isthisascam` inquiries on `Bloxelizer`).

#### `Q3-E12` — Hybrid Precedents (`MC Build Studio`, `AI-Builder-Minecraft`, `AIbuilder`, `minecraft-builder-skill`)
- **Sources**:
  - `MC Build Studio`: https://mcbuildstudio.com/
  - `AugustZhang1/AI-Builder-Minecraft`: https://github.com/AugustZhang1/AI-Builder-Minecraft (created `2026-09-29`, MIT)
  - `kaoyu555666777/AIbuilder`: https://github.com/kaoyu555666777/AIbuilder (created `2026-08-03`, LGPL-3.0)
  - `mattzh72/minecraft-builder-skill`: https://github.com/mattzh72/minecraft-builder-skill
- **Source Type**: `vendor_doc` + `observed_behavior`
- **Region / Lang**: Global / English & Chinese
- **Key Findings**:
  - **`MC Build Studio` (`$9/mo`, Windows app) proves Form C commercially**: Its standalone Windows app runs across **Java `1.20 to 26.3`** with 3D cutaway walkthroughs, world/terrain folder reading, reference-image style matching, and exports `.schem` / `.litematic` / Structure Block files—**AND** pairs with an **optional in-game bridge mod (`NeoForge 1.21.1`, `/mcbs pos1..pos2`)** that streams edits straight from the desktop app into the running world!
  - **`AugustZhang1/AI-Builder-Minecraft`**: Runs as an external Python process next to any Vanilla/Fabric/modded server over **RCON** + `.schem` export (`!export`), proving zero-mod server operation works, though its OpenSCAD+Docker+Python 3.12 dependency chain limits non-developers.
  - **`mattzh72/minecraft-builder-skill`**: Exports vanilla `.nbt` structures + opens an interactive browser preview *before* placing in-game.

---

### Part III: BYOK Friction, Local Models & Distribution Rules

#### `Q3-E13` — Real User Friction with BYOK API Keys (`Mindcraft`, `CraftGPT`)
- **Sources**:
  - `mindcraft-bots/mindcraft` GitHub Issues:
    - `#209` (`2024-10-05`): https://github.com/mindcraft-bots/mindcraft/issues/209
    - `#49` (`2024-04-17`): https://github.com/mindcraft-bots/mindcraft/issues/49
    - `#380` (`2024-12-23` to `2025-05-12`): https://github.com/mindcraft-bots/mindcraft/issues/380
    - `#766` (`2026-04-21`): https://github.com/mindcraft-bots/mindcraft/issues/766
  - `zizmax/CraftGPT` CurseForge & Issue `#19` (`2026-01-09`): https://www.curseforge.com/minecraft/bukkit-plugins/craftgpt & https://github.com/zizmax/CraftGPT/issues/19
  - `Reddit` `r/LocalLLaMA` / `r/Minecraft` Mindcraft threads (`steps/103`)
- **Source Type**: `user_report`
- **Region / Lang**: Global / English
- **Key Findings**:
  - **Subscription vs. API Billing Confusion**: Non-developer players assume their ChatGPT Plus subscription covers API usage (`#209`: `"Is a premium version of open Ai needed for this to work?"`), or paste keys into accounts with $0 API balance, triggering immediate startup crashes (`#49`: `RateLimitError: 429 You exceeded your current quota... code: 'insufficient_quota'`) or 3-RPM free-tier walls (`#380`: `"My brain disconnected, try again."`).
  - **Config & Dialect Friction**: Users repeatedly fail to rename `keys.example.json` (`#380`, `#489`), get hit by multi-endpoint key collisions (`#766`), or see model updates break hardcoded parameters (`CraftGPT #19`: `gpt5` rejecting `max_tokens` in favor of `max_completion_tokens`, plus `langchain4j` timeout crashes on `gpt-5.1-nano`).
  - **Token Burn Anxiety**: Autonomous Minecraft agent loops burn tokens fast enough that `r/LocalLLaMA` users warn newcomers to cap deposits at `$5` or abandon cloud APIs for DeepSeek/Groq/Ollama (`steps/103`).

#### `Q3-E14` — Local Ollama Demand vs. Small-Model Spatial Failure & Local Runtime Pain
- **Sources**:
  - `mindcraft-bots/mindcraft` GitHub Issues:
    - `#489` (`2025-04-02`): https://github.com/mindcraft-bots/mindcraft/issues/489
    - `#684` (`2025-12-03`): https://github.com/mindcraft-bots/mindcraft/issues/684
    - `#78` (`2024-05-09` to `2024-05-16`): https://github.com/kolbytn/mindcraft/issues/78
    - `#547` (`2025-05-16`): https://github.com/mindcraft-bots/mindcraft/issues/547
    - `#844` (`2026-09-03`): https://github.com/mindcraft-bots/mindcraft/issues/844
  - `VerveCode` Traditional Chinese Mindcraft+Ollama setup log (`2026-11-16`): https://vervecode.dev/games/minecraft-mindcraft-ollama
  - `r/feedthebeast` local AI tool reaction (`2026-10-15`): https://www.reddit.com/r/feedthebeast/comments/1x6cw37/alpha_aimodcreator_a_small_local_ai_tool_to/
- **Source Type**: `user_report` + `observed_behavior`
- **Region / Lang**: Global & Taiwan / English & Traditional Chinese
- **Key Findings**:
  - **Strong Anti-Billing Motivation**: Players actively seek local models specifically to avoid paying API fees: `"i want AI offline without need api key or code"` (`#489`), `"I do not know javascript. and I would like to use ollama... I do not want to have to pay for tokens that I will never use"` (`#684`).
  - **Capability Collapse on Small Local Models**: Maintainers and users confirm small local weights fail spatial/building tasks: `"small local models do not work very well in mindcraft"` (`#78`), `"when it comes to building, it doesn't do anything... basically can't place any blocks"` (`Luca-Girotti`, `#78`), `"You can [use Qwen 1.5B], but it won't work well"` (`#547`). On `r/feedthebeast` (`1x6cw37`), commenters dismissed a local-only AI mod tool: `"SINCE it's local it's not even going to be able to do anything at all advanced"`.
  - **Local Setup Fragility**: `VerveCode` (`2026-11-16`) documents needing 4 concurrent processes (Paper server `online-mode=false`, `OLLAMA_MODELS` env var, Node.js downgraded from v26 to v22 LTS because `gl` native addon hit `gyp ERR! find VS`, plus RTX 3070 8GB sharing VRAM with Minecraft—causing ~10% FPS drop even with a tiny 1.5B model). Thinking-tag models in Ollama also broke Mindcraft's parser (`#844` stripping `<think>...</think>` into empty strings).

#### `Q3-E15` — The 2026 Industry Pivot: Subscription CLI / MCP Bridges Bypassing API Keys
- **Sources**:
  - `LivingPixel-pixel/CraftGPT`: https://github.com/LivingPixel-pixel/CraftGPT (`Codex CLI`)
  - `Nitro70/aibuild`: https://github.com/Nitro70/aibuild (`Claude Code subscription with no API key` + MCP)
  - `CRAFT AI`: https://www.craftai.world/ (`Free, no account, no key. Needs Java 25 and a Claude Pro or Max subscription, with Claude Code installed`)
  - `Angais/minedit`: https://github.com/Angais/minedit (`local bridge for Codex or Cursor`)
  - `ailiujiarui/MineAI`: https://github.com/ailiujiarui/MineAI (`作为 MCP 服务器，由 Claude Code、Codex、Cursor 等直接驱动... 可用其订阅套餐驱动，通常比按量调用 API 更划算`)
  - `AugustZhang1/AI-Builder-Minecraft`: https://github.com/AugustZhang1/AI-Builder-Minecraft (`Claude Code` / `Gemini CLI`)
  - `Crystalhihihi/minecraft-ai-building`: https://github.com/Crystalhihihi/minecraft-ai-building (`Kimi Code` CLI via MCP)
- **Source Type**: `observed_behavior` + `vendor_doc`
- **Region / Lang**: Global & China / English & Chinese
- **Key Findings**:
  - Across **7 independent open-source & indie MC AI projects built in 2026**, developers converged on supporting **existing consumer AI subscriptions via local CLI / MCP bridges** (`Claude Code`, `Codex CLI`, `Cursor`, `Kimi Code`) specifically because users already pay monthly subscriptions and hate creating/funding separate developer API accounts (`MineAI`: `"可用其订阅套餐驱动，通常比按量调用 API 更划算"`).

#### `Q3-E16` — Windows SmartScreen & Local Environment Friction for Standalone Desktop Tools
- **Sources**:
  - Windows SmartScreen troubleshooting for `Prism Launcher`, `WorldPainter`, `Chunker`, `Amulet` (`steps/86`: Microsoft Defender SmartScreen / `bugnet.io` / `reddit.com`)
  - `VerveCode` Node.js 26 `gyp ERR! find VS` failure (`2026-11-16`): https://vervecode.dev/games/minecraft-mindcraft-ollama
  - `AugustZhang1/AI-Builder-Minecraft` Python 3.12 + OpenSCAD Manifold / Docker setup: https://github.com/AugustZhang1/AI-Builder-Minecraft
- **Source Type**: `observed_behavior` + `user_report`
- **Region / Lang**: Global & Taiwan / English & Traditional Chinese
- **Key Findings**:
  - Unsigned open-source Windows `.exe` downloads (`Amulet`, `Chunker`, `Prism Launcher`, `WorldPainter`) routinely trigger Windows Defender SmartScreen (`"Windows protected your PC"`), forcing non-technical users through `More info -> Run anyway` or `Properties -> Unblock`.
  - Requiring users to install `Python + pip`, `Node.js` (specific LTS version to avoid `node-gyp` C++ compiler errors), or `Docker` turns a tool into a developer-only toy (`minecraft.how` on `mc_aiplayer`: `"a technical project aimed at server operators, not casual players"`).

#### `Q3-E17` — Platform Distribution Policy: **Modrinth** & **CurseForge**
- **Sources**:
  - Modrinth Supported Project Types: https://support.modrinth.com/en/articles/8800818-about-modrinth & API schema: https://docs.modrinth.com/api/operations/createproject & API docs: https://docs.modrinth.com/api & Server Projects: http://modrinth.com/news/article/introducing-server-projects (`2026-03-04`)
  - Modrinth Content Rules: https://modrinth.com/legal/rules (modified `2026-08-13`), AI Policy: https://support.modrinth.com/en/articles/16551575-disclosure-and-usage-of-ai (`2026-08-13`), Content Disclosures: https://support.modrinth.com/en/articles/16567675-content-disclosures
  - CurseForge Moderation Policies (`2026-10-22`): https://support.curseforge.com/support/solutions/articles/9000197279-project-moderation-policies, Project Submission (`2024-09-24`): https://support.curseforge.com/en/support/solutions/articles/9000197241-creating-and-submitting-a-project, System Rejection Messages (`steps/126`), CurseForge `/minecraft/tools` HTTP 403 check (`steps/108`)
- **Source Type**: `vendor_doc` + `observed_behavior`
- **Region / Lang**: Global / English
- **Key Findings**:
  - **Modrinth CANNOT host standalone desktop/web apps**: `About Modrinth` states Modrinth hosts strictly `"mods, plugins, data packs, shaders, resource packs, and modpacks"` (plus `Server Projects` added March 2026), and Modrinth's API validates uploaded JARs/archives (`"a Forge 1.17 mod with a JAR not containing a mods.toml will not be allowed to be uploaded"`).
  - **Modrinth AI Rules (§6, effective `2026-08-13`)**:
    1. *Mandatory Disclosure*: Any mod whose `"functionality relies on the use of generative AI"` (connecting to a local or online LLM) MUST enable the **`Contains AI-generated content` / `AI functionality`** disclosure (`16567675`).
    2. *Strict Image Ban (§6.2.1)*: `"No images uploaded to a gallery, icon, description, or any other part of a project page may be created or derived from generative AI output."`
    3. *Slop Ban (§6.2.2)*: `"Any project that is created entirely or almost entirely through the use of generative AI with little-to-no human input beyond prompting or testing cannot be published on Modrinth publicly."` (AI-assisted human-engineered projects remain allowed and are explicitly stated not to lose search ranking or monetization if disclosed.)
  - **CurseForge**:
    - `curseforge.com/minecraft/tools` returned **HTTP 403** (`steps/108`); standard root classes are Mods, Modpacks, Resource Packs, Worlds, Customization (configs), Data Packs, Shaders.
    - *Verify Archive Processor* validates mod extensions (`.jar`, `.litemod`, `.zip`) and auto-rejects `"Archive contains blacklisted files, extensions or directories"` (restricting unauthorized binaries/executables).
    - Requires `"AI Misleading Content Disclosure"` on any AI-modified showcase image.
    - **Implication**: To distribute on Modrinth & CurseForge, Candidate F MUST ship an actual **Minecraft Bridge Mod** (JAR) with 100% real in-game screenshots, clean non-AI icon, and proper AI disclosure linking to the open-source standalone core.

#### `Q3-E18` — Platform Distribution Policy: **Planet Minecraft** & **GitHub**
- **Sources**:
  - Planet Minecraft Content Rules: http://www.planetminecraft.com/rules/content
  - Planet Minecraft AI Rule Announcement (`2026-04-21`): https://www.planetminecraft.com/forums/pmc/news/ai-generated-content-shouldn-t-replace-your-work-or-images-706091
- **Source Type**: `vendor_doc`
- **Region / Lang**: Global / English
- **Key Findings**:
  - **Planet Minecraft explicitly allows standalone tools/programs**: Under `5.8. Mods`, PMC defines eligible uploads as: `"In general Mods are considered content that extends or modifies the original game. They can also be tools or programs that are useful to the target gaming community."`
  - **PMC April 2026 AI Rule**: Strictly prohibits AI-generated cover/thumbnail/gallery images and AI-generated builds replacing human work, **while explicitly permitting workflow tools**: `"What is still allowed? ... Tools and programs that assist your workflow such as quality of life mods, editors and modeling tools as long as the final result is your own work."`
  - **GitHub**: Universal home for open-source standalone releases (`Amulet`, `Chunker`, `Mindcraft`) and developer-centric AI builders (`mc_aiplayer`, `AIbuilder`, `minecraft-ai-building`).

#### `Q3-E19` — Community Reception & Promotion Rules: **Reddit** vs. **Bilibili / Chinese Ecosystem**
- **Sources**:
  - `r/Minecraftbuilds` Rules: https://www.reddit.com/r/Minecraftbuilds/wiki/rules/ & AI discussions (`steps/122`)
  - `r/Minecraft` Rules: https://www.reddit.com/r/Minecraft/wiki/rules/ (`acquired 2026-10-27`)
  - `r/feedthebeast` Rules clarification (`2026-03-23`): https://www.reddit.com/r/feedthebeast/comments/1s1co5u/subreddit_rules_update_and_clarification/
  - `r/feedthebeast` `[Alpha] ai-mod-creator` backlash (`2026-10-15`): https://www.reddit.com/r/feedthebeast/comments/1x6cw37/alpha_aimodcreator_a_small_local_ai_tool_to/ & `Another AI thread`: https://www.reddit.com/r/feedthebeast/comments/1x8m79n/another_ai_thread/
  - Bilibili AI MC showcases: `BV1jYWR6kEKv` (`2026-11-12`, 1.8万 views), `BV1eJyvzpE1z` (`2026-11-22`, 3768 views), `BV1AdhF69E9L` (5.6万 views)
  - Chinese blog Python->`.schem`->WorldEdit tutorial: https://blog.muyno.com/archives/27 (`2026-05-23`)
- **Source Type**: `vendor_doc` + `user_report` + `observed_behavior`
- **Region / Lang**: Global & China / English & Chinese
- **Key Findings**:
  - **Reddit (`r/Minecraftbuilds`, `r/Minecraft`, `r/feedthebeast`)**:
    - `r/Minecraftbuilds` requires every post to show an actual build screenshot/video (Rule 1), bans off-topic tool-only posts (Rule 13), and bans AI images (Rule 2). Users also ridicule noisy "gradient/block slop". However, schematics (`Litematica`/`WorldEdit`) and inspiration tools are accepted when anchored to real human-curated builds.
    - `r/Minecraft` Rule 12 bans `"AI generated content slop"`.
    - `r/feedthebeast` officially allows showcasing AI-related projects (`<=1/week` under Rule 8), yet comments remain fiercely hostile toward pure LLM wrappers (`"I gotta respect the balls it takes to post this in a community very against AI to any degree"`, `"MCreator is probably even better"`), softening only when the tool has clear human engineering, deterministic guarantees, and transparency.
  - **Bilibili & Chinese Ecosystem**:
    - Video demos of DeepSeek + MC (`BV1jYWR6kEKv` 1.8万 views, `BV1AdhF69E9L` 5.6万 views, `BV1eJyvzpE1z` token relay tutorial) draw strong curiosity, and tutorials pair AI generation directly with `WorldEdit` `.schem` or `Litematica` (`投影`) (`blog.muyno.com`: note raw LLM code still yielded `"巨丑无比"` without deterministic architectural grammar!). Casual Bilibili users strongly expect **DeepSeek cheap API / one-click client or web UI + Litematica export** rather than Python/VSCode/Gradle setup.

---

## 3. Actual Search & Fetch Log

| Step | Tool | Query / URL Target | Purpose & Key Outcome |
| :--- | :--- | :--- | :--- |
| 1 | `search_web` | `"PBREditorX" minecraft` | Verified no generic global match under that name until GitHub repo checked later |
| 2 | `search_web` | `"CraftGPT" minecraft BYOK OR "API key"` | Identified Spigot/Bukkit `CraftGPT` BYOK `config.yml` workflow |
| 3 | `search_web` | `"Shulkr" minecraft schematic OR litematic OR editor` | Identified `shulkr.com` browser 3D viewer supporting `.litematic`, `.schem`, `.nbt`, `.mcstructure` |
| 4 | `search_web` | `"Bloxelizer" minecraft schematic litematic` | Identified `bloxelizer.com` free converter/voxelizer toolkit |
| 5 | `web_search` | `PBREditorX minecraft`, `minecraft-ai-building`, `mc_aiplayer` | Found `zoyluoblue/mc_aiplayer` (1.21.3 Fabric, DeepSeek), `AugustZhang1/AI-Builder-Minecraft`, `Angais/minedit` |
| 6 | `web_search` | `mindcraft` Ollama/API key issues; `CraftGPT` Modrinth/CurseForge/Reddit | Found `mindcraft` issues `#489`, `#684`, `#766`, `#78`, `#547`, `#320`, `#844`, `#419`, `vervecode.dev` guide |
| 7 | `web_search` | `Axiom` NeoForge/license/survival; `Litematica` 1.21 update lag | Found `litematica` issues `#1116`, `#973`, `#893`, discussion `#870`, `r/litematica`, `r/MinecraftForge`, `r/feedthebeast` |
| 8 | `web_search` | `Amulet`, `Shulkr`, `Bloxelizer`, `Chunker`, `uNmINeD` | Found `Amulet` Dec 2025 paid pivot (`r/admincraft`), `Chunker` `#125`/`#1980` OOM, `uNmINeD` comments |
| 9 | `web_search` | `Modrinth`, `CurseForge`, `Planet Minecraft`, `r/Minecraftbuilds` policies | Found Modrinth Aug 2026 §6 AI rules, PMC Apr 2026 AI rules, CurseForge policies |
| 10 | `web_search` | Chinese/Bilibili MC AI tools (`minecraft-ai-builder`, `AIbuilder`, `CraftGPT`, `MineAI`, `MC Build Studio`) | Found 6+ 2026 AI builder repos & `mcbuildstudio.com` Form C model |
| 11 | `web_search` | `Axiom` vs `WorldEdit` vs `Litematica` EULA & whitelist | Found `axiomdocs.moulberry.com/other/whitelist.html`, `litematica-vs-axiom`, `minecrafthub.io` |
| 12 | `web_search` | `Amulet` paid status (`amuletmc.com`, `minecraft.pl`, PyPI, GitHub issues) | Verified `$10–$100/yr` subscription, `0.10.44` free cap, `#1224`, `#1249` |
| 13 | `web_search` | `Modrinth` API project types & disclosures; `CurseForge` policies | Verified Modrinth `project_type` limits & JAR validation |
| 14 | `web_search` | `r/feedthebeast` AI rules & backlash (`1s1co5u`, `1x6cw37`, `1x8m79n`, `1y26n61`) | Verified Mar 2026 Rule 8 clarification & Oct/Nov 2026 community sentiment |
| 15 | `web_search` | `CraftGPT` (`LivingPixel-pixel/CraftGPT`, `zizmax/CraftGPT`), `AIbuilder`, `ai-mcmods-generator`, Bilibili `DeepClef` | Found CurseForge `CraftGPT` (`15` downloads, `26.1.2` Fabric) & `zizmax/CraftGPT` |
| 16 | `web_search` | Modrinth API `createproject`, `additional-files`, `server-projects`, CurseForge file types | Confirmed Modrinth `mod`/`modpack`/`resourcepack`/`shader`/`server` types |
| 17 | `web_search` | `Litematica` `1.12.2` `#980`, `v7->v6` (`1q5floq`, `1i48tfx`), `Lite2Edit` | Verified numeric-ID flattening loss & `v7/v6` breakage |
| 18 | `web_search` | Bilibili `BV1eJyvzpE1z`, `BV1jYWR6kEKv`, `blog.muyno.com`, `AI-Builder-Minecraft` | Verified Chinese DeepSeek + `WorldEdit`/`YSM`/Mod Workshop workflows |
| 19 | `web_fetch` | `reddit.com/r/Minecraft/comments/1sghkhd`, `r/ModdedMinecraft/comments/1whfyoj`, `r/Minecraftbuilds/wiki/rules/` | Extracted Shulkr feedback, Axiom 1–2 week update lag, `r/Minecraftbuilds` 13 rules |
| 20 | `search_web` | CurseForge `.exe`/rejection docs, Modrinth project types, `PBREditorX`, `r/litematica` survival/printer | Verified Litematica hologram vs printer ban & Modrinth 6 core types |
| 21 | `web_fetch` | `support.modrinth.com/en/articles/8800818-about-modrinth`, `curseforge.com/minecraft/bukkit-plugins/craftgpt`, `r/Minecraft/wiki/rules/`, `16551575` | Verified Modrinth Java-only content types & `zizmax/CraftGPT` (`199` downloads) |
| 22 | `search_web` | Bedrock `Axiom`/`Litematica` alternatives, `Bloxelizer` Reddit, CurseForge rejections, Windows SmartScreen, `Amulet` lag/crashes | Verified Bedrock `.mcstructure` / `HoloBuild`, CurseForge blacklisted archive checks, SmartScreen friction |
| 23 | `fast_batch_search` | Local search in `temp/alternative_product_research` for `PBREditorX` & `minecraft-ai-building` | Located exact repo names `XuTrain/PBREditorX` & `Crystalhihihi/minecraft-ai-building` for primary fetch |
| 24 | `web_fetch` | `XuTrain/PBREditorX` (`README.md`, `docs/ai-takeover.md`, repo & issues), `Crystalhihihi/minecraft-ai-building`, `mattzh72/minecraft-builder-skill`, `zizmax/CraftGPT/issues/15,19`, `mc_aiplayer/issues/4`, `Amulet-Map-Editor/issues/1096,1111` | Directly verified `1.21.1 NeoForge` lock-in, PyOpenGL lag, Windows blank hang, thinking-mode HTTP 400 pitfalls |
| 25 | `web_fetch` | `modrinth.com/mod/axiom`, `modrinth.com/mod/litematica`, `modrinth.com/mod/aibuild`, `Nitro70/aibuild`, `curseforge.com/minecraft/tools` (403), `axiom.moulberry.com/eula` | Verified Modrinth download counts (`14.6M`/`29.1M`), `Nitro70/aibuild` MIT/MCP/Claude Code pattern, CurseForge `/tools` 403 |
| 26 | `web_fetch` | `mindcraft-bots/mindcraft/issues/209`, `49`, `380`, `insufficient_quota` query | Verified exact user quotes on ChatGPT Plus confusion & `429 insufficient_quota` / `3 RPM` barriers |
