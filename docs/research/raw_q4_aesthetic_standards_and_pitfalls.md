# Gate 2 Q4 Research: Minecraft Architecture Standards, Modernization Golden Rules, Cardinal Sins & Controllability Insights

- **Research Scope**: Candidate F — Open-Source AI-Assisted Minecraft Old-Build Modernizer & Starter-Box Refiner
- **Research Question (Q4)**: *In the Minecraft building community, what objectively separates a universally praised "faithful modernization / starter-box upgrade" (keeping the original soul/nostalgia while looking modern) from a universally hated "ruined / over-detailed / soulless remaster"?*
- **Collection Date**: `2026-12-12` (Primary sources only: Reddit `r/Minecraftbuilds`, `r/Minecraft`, `r/GoldenAgeMinecraft`, `r/DetailCraft`, YouTube creator tutorials/transcripts, Minecraft Feedback Portal, Planet Minecraft, Bilibili/SMZDM guides, Builder's Hub Discord, and empirical AI/gradient-tool critiques).

---

## 1. Executive Verdict for Q4

Across English and Chinese Minecraft building communities, the boundary between a **universally praised faithful modernization** and a **roasted / soulless remaster** is NOT "more detail" or "more block variety." In fact, excessive block variety and micro-detailing are the #1 triggers of community backlash.

Instead, community consensus separates the two along four objective axes:
1. **Structural Hierarchy & Depth over Surface Noise**: Real upgrades fix the flat "cardboard box" plane via a 1-block structural frame, recessed glass panes/doors, foundation footing, and overhanging roof trim (`Q4-E1`, `Q4-E3`, `Q4-E6`), while leaving primary wall fields clean enough for the eye to rest (`Q4-E14`, `Q4-E16`, `Q4-E19`).
2. **Identity & Scale Continuity**: Faithful upgrades preserve the build's recognizable **footprint, landmark silhouette, proportions, and signature color anchor** (`Q4-E2`, `Q4-E4`, `Q4-E5`). Rebuilds that turn a 9×9 nostalgic cottage into an oversized manor or strip away signature roof/wall hues get criticized as sterile or unrecognizable (`Q4-E4`, `Q4-E21`, `Q4-E22`).
3. **Material Coherence & Scale-Aware Texturing**: Expert builders (`BdoubleO100`, `Grian`, `Renly`, `Builder's Hub`) treat texturing as **2–3 value-matched blocks grouped in natural patches ("clumping") or bottom-up weathering gradients**, scaled to viewing distance (`Q4-E8`, `Q4-E9`, `Q4-E11`, `Q4-E13`). Blindly scattering 5+ contrasting blocks on a small survival wall creates **"block vomit / TV static"** (`Q4-E12`, `Q4-E14`, `Q4-E15`, `Q4-E17`).
4. **Playability & Survival Correctness First**: AI generators and "Instagram/shader-only" tutorials routinely fail because they optimize silhouette pixels while breaking Minecraft's discrete functional invariants—blocking doors, creating empty/cramped shells, using non-survival/non-structural blocks (`TNT`, `stonecutter`, `orange_concrete` pretending to be lava), spawning hostile mobs in dim aesthetic corners, or spamming survival-prohibitive `trapdoor` counts (`Q4-E20`, `Q4-E25`, `Q4-E26`, `Q4-E27`, `Q4-E28`, `Q4-E31`).

---

### Top-5 "High-Value Safe Upgrades" (Golden Rules of Faithful Modernization)

| Rank | Safe Upgrade Operation | Why Builders Praise It & Concrete Pattern | Primary Evidence | Guardrail / Design Boundary for Candidate F |
| :--- | :--- | :--- | :--- | :--- |
| **1** | **Preserve Core Footprint, Silhouette & Color Anchor** | Keep the original floor plan, iconic roof silhouette/angle, and signature hue (e.g., green roof or oak/cobble identity) while lifting height `1–3` blocks or smoothing proportions only if needed. Prevents "different house" syndrome and preserves neighborhood scale. | `Q4-E1`, `Q4-E2`, `Q4-E4`, `Q4-E5`, `Q4-E21`, `Q4-E22` | Lock original bounding footprint & landmark color family by default; offer "Faithful Refresh" (footprint locked) vs "Structural Expansion" as an explicit user toggle. |
| **2** | **1-Block Structural Frame + Recessed Openings + Grounded Footing** | Pull corner pillars (`log` / `stripped log` / `stone brick`) **1 block diagonally outward** from the wall plane; swap flat glass blocks for **glass panes** recessed 1 block; push doors inward; add a heavier stone footing (`cobblestone` / `stone bricks` / `deepslate`) at grass contact and upside-down stair sills. Instantly cures "box" flatness without adding visual clutter. | `Q4-E1`, `Q4-E3`, `Q4-E6`, `Q4-E7`, `Q4-E10` | Apply 1-block outward pillar offset or 1-block inward wall/window recess ONLY where interior clearance (`>=3` blocks inside) remains walkable. |
| **3** | **Contrasting Roof Overhang & Gable Depth** | Replace flat slab/full-block box lids with stair/slab pitched roofs overhanging **1 block past walls** (up to 2 on gable ends), supported by upside-down stairs, and framed with a contrasting border color separating roof from wall/frame. (For **Modern/Quartz** style, preserve flat slab overhangs & 90° straight lines rather than forcing pitched medieval roofs.) | `Q4-E1`, `Q4-E6`, `Q4-E7`, `Q4-E23`, `Q4-E24` | Enforce style-specific roof grammar: pitched + overhang for rustic/medieval/classic; flat slab cantilevered decks for modern/contemporary. |
| **4** | **Restrained, Clumped Texturing & Bottom-Up Weathering (2–3 Blocks Max)** | Break flat single-block monotony using **2–3 blocks within the same color/luminance family** (e.g., `cobblestone` + `stone` + `mossy cobblestone`; `oak planks` + `stripped oak`; `calcite` + `diorite`) placed in **natural clusters ("clumping")** or grounded dark-to-light upward gradients—leaving main walls calm for visual rest. | `Q4-E8`, `Q4-E9`, `Q4-E11`, `Q4-E13`, `Q4-E16`, `Q4-E19` | Cap wall palette entropy (`<=3` closely related variants per surface on small builds), enforce spatial clustering (no checkerboard per-block scatter), and disable weathering entirely in `Clean` mode. |
| **5** | **Era-Matched Functional Lighting & Usable Interior Upgrades** | Replace bare torch/glowstone spam with theme-matched lighting (**lanterns** on chains/fences, **campfires** in chimneys, hidden **jack-o'-lanterns/glowstone** under moss carpets/leaves for rustic; **sea lanterns / end rods / froglights** for modern). Upgrade 2012 furniture (`fence + pressure plate` "hole" tables, plain `stair + sign` chairs) into cohesive `barrel` / `lectern` / `carpet` / `trapdoor` / `bookshelf` / `item frame` sets around real functional stations (`bed`, `chest`, `furnace`, `crafting table`). | `Q4-E10`, `Q4-E25`, `Q4-E28`, `Q4-E29` | Never strip functional workstations, beds, or storage; verify **every walkable floor tile has Light Level >= 1** (or `>= 8` in pre-1.18 legacy mode) so aesthetics never cause creeper spawns. |

---

### Top-5 "Cardinal Sins / Hard Guardrails" (What Gets Remasters & AI Builds Roasted)

| Rank | Cardinal Sin | Exact Community Failure Mode | Primary Evidence | Hard Guardrail Candidate F Must Enforce |
| :--- | :--- | :--- | :--- | :--- |
| **1** | **Over-Texturing / "Block Vomit" / TV-Static Noise** | Scattering 4–7+ contrasting blocks (`cobble + gravel + tuff + andesite + deepslate + terracotta`) randomly on small walls or narrow pathways. Up close without shaders it looks like "griefer damage" or "confetti"; naive average-RGB gradient matchers even inject jarring functional blocks (`TNT`, `stonecutter`, `iron_door`) or mismatched side/top textures (`furnace` top vs `loom` side). | `Q4-E12`, `Q4-E14`, `Q4-E15`, `Q4-E17`, `Q4-E30`, `Q4-E31`, `Q4-E33` | **Strict Material Blacklist + Scale-Aware Noise Cap**: Ban non-structural/explosive/redstone blocks from surface replacement; validate block-face orientation (`facing` filter); enforce low-contrast palette coherence on small facades (`<15` blocks wide). |
| **2** | **Over-Detailing Clutter ("Hypixel Puke") & Trapdoor Spam** | Covering every square meter of wall with buttons, trapdoors, stairs, slabs, and fence gates so architectural silhouettes dissolve into visual fatigue ("too detailed I can't tell what's going on"). Also creates severe survival resource bloat (`6 planks -> only 2 trapdoors`). | `Q4-E16`, `Q4-E18`, `Q4-E19`, `Q4-E20` | **Negative-Space Budget & Survival-Cost Guardrail**: Preserve >=40–60% calm primary wall surface; treat buttons/trapdoors as focal accents around windows/doors only, never uniform wall plaster. |
| **3** | **Destroying Nostalgia, Soul & World Scale** | Overhauling a starter hut into an unrelated mega-villa, erasing original colors/shapes ("keeping the green would have been more fun"), or replacing sharp retro charm with "sterile, mass-produced" modern tropes so the modernized house clashes with neighboring builds or loses its emotional story. | `Q4-E4`, `Q4-E5`, `Q4-E21`, `Q4-E22` | **Nostalgia-Anchor Diff & Neighbor Context Mode**: Preserve landmark block ratios/silhouette unless explicitly unlocked; warn when height/footprint expansion exceeds original scale by >25%. |
| **4** | **Style Mismatch & Shader-Crutch Design** | Applying medieval/rustic tropes (mossy cobblestone bases, `45°` stair slopes, weathered wood/mud gradients, "spruce trapdoors on everything") onto clean modern `quartz/concrete` builds, or creating builds that only look legible under heavy shaders/fog/single camera angles while looking muddy or dirty in vanilla walkaround survival. | `Q4-E13`, `Q4-E16`, `Q4-E23`, `Q4-E24`, `Q4-E34` | **Era/Style Classifier Lock + Vanilla Readability Gate**: Detect input style (`Classic/Beta`, `Rustic/Medieval`, `Modern/Clean`, `Industrial`) and forbid cross-style injections (`no moss/45° stair roofs on modern quartz`, `no unrequested mud/dirt walls`); preview/validate under vanilla lighting. |
| **5** | **Breaking Playability, Interiors & Spawn-Proofing** | Producing hollow facade shells ("empty shell with no interior"), 8-block-thick walls leaving 1-block doors or zero entryways, bumpy noise paths players avoid walking on, blocked chest lids/stairs, missing functional beds/crafting, or swapping bright torches for dim/atmospheric lights (`soul lanterns` light level 10, dark corners) that invite creepers into chest rooms. | `Q4-E15`, `Q4-E25`, `Q4-E26`, `Q4-E27`, `Q4-E28` | **Discrete Correctness Validator (Post-Edit Gate)**: Deterministic pass checking (a) 1×2 clear doorway & `>=2` headroom stair/corridor connectivity, (b) zero obstructed chests/beds/stations/redstone, (c) `light_level >= 1` (1.18+) or `>= 8` (legacy toggle) on all spawnable interior/roof surfaces. |

---

### User Controllability Insights (High-Level Controls Builders Actually Care About)

Evidence from existing building tools (`HueBlocks`, `BlockPalettes`, `keii.dev` gradient creator, `Axiom`) and Reddit/Discord builder debates reveals **five high-level controls** that separate a respected builder assistant from a hated "do-it-for-you AI slop" generator:

1. **Nostalgia / Structural Fidelity Level** (`Touch-up / Skin Refresh` vs `Depth + Roof Upgrade (Footprint Locked)` vs `Full Expansion`)
   - Builders want to control whether their original 2012 footprint, silhouette, and signature block colors stay intact (`Q4-E2`, `Q4-E4`, `Q4-E21`, `Q4-E22`).
2. **Surface Weathering & Noise Tolerance** (`Clean / Smooth` vs `Subtle Clumped Texture` vs `Heavy Weathered / Ruined`)
   - Directly validated by `1280px/hueblocks` roadmap ("filter smooth blocks from noisy blocks to the exact extent you want", `Q4-E30`), `Builder's Hub` noise-matching (`Q4-E33`), and `r/Minecraftbuilds` gradient debates ("heavier gradient looks older and more damaged... if you want clean that's also valid", `Q4-E13`, `Q4-E16`).
3. **Architectural Style / Era Target** (`Beta / Golden Age Faithful`, `Cozy Rustic / Medieval`, `Clean Modern / Contemporary`, `Keep Original Era`)
   - Prevents the universal complaint of forcing medieval spruce/moss onto modern quartz builds (`Q4-E23`, `Q4-E24`) or destroying Programmer-Art/Beta minimalism (`Q4-E22`).
4. **Interior & Functional Lock** (`Protect Existing Interior / Redstone`, `Upgrade Interior Furniture & Layout`, `Exterior Only`)
   - Players hate losing working storage rooms, redstone contraptions, or walkable floor plans—or getting a pretty facade with an empty/cramped shell (`Q4-E26`, `Q4-E27`, `Q4-E28`, `Q4-E29`), and want co-pilot layer/diff control rather than opaque automation (`Q4-E32`).
5. **Survival Practicality & Lighting Safety** (`MC Version Blockset`, `Survival-Affordable Palette` [no trapdoor/rare-block spam], `Light Safety Rule`: Modern `Light >= 1` vs Legacy `Light >= 8` + `Block-Face Validity`)
   - Directly validated by `HueBlocks` version & facing filters (`Q4-E30`), `keii.dev` user bug reports on TNT/iron doors/stonecutters sneaking into palettes (`Q4-E31`), trapdoor survival-cost complaints (`Q4-E20`), and light-level creeper stories (`Q4-E25`).

---

## 2. Structured Evidence Cards

### Group A — Golden Rules: Faithful Modernization & Box-to-Build Upgrades

#### `Q4-E1`
- **Source Type**: `creator_post`
- **Channel / Creator**: YouTube — **Grian** (*5 Easy Steps To Improve Your Minecraft House*, `6,945,307` views, `119K` likes)
- **Date**: `2015-07-21`
- **URL**: `https://www.youtube.com/watch?v=TRVIFdGT1eY`
- **Key Quotes / Observed Findings**:
  - Frames the canonical "wooden box -> real house" upgrade pipeline: *"so i'm here to give you five easy steps to turn this hunk of wood into a proper house."*
  - **Step 1 (The frame) & Step 2 (Shape)**: *"you will be tempted to make your frame within the wall itself this is an instant mistake. you want to make your frame a block diagonal to the corner of your house... and follow all the way around the outside of your house... you need to create the frame as you do the shape."*
  - **Step 3 (Roof) -> Step 4 (Detailing) -> Step 5 (Transitioning)**: *"the transition from house to the surrounding environment really makes a difference in your building... if your house just juts out in [flat grass]."*
- **Design Implication**: Structural framing placed 1 block outward diagonally + shape articulation + roof + surrounding ground transition is the foundational, universally recognized upgrade loop for starter boxes.

#### `Q4-E2`
- **Source Type**: `creator_post`
- **Channel / Creator**: YouTube — **Grian** (*35 Small Ways To Improve Your Minecraft House*, `5,198,616` views, `107K` likes)
- **Date**: `2018-06-23`
- **URL**: `https://www.youtube.com/watch?v=_vbNeYh3C54`
- **Key Quotes / Observed Findings**:
  - Explicitly warns against indiscriminate detailing: *"Use only the ones that apply to your build!"*
  - Specific high-ROI micro-upgrades timestamped in chapters:
    - `0:30` Raise up the build 1–3 blocks in the air (foundation lift).
    - `1:17` Add a layer of depth.
    - `1:41–2:28` Decorate sides of blank windows with trapdoors (shutters), window bottoms, and window sills.
    - `3:30` Add a cobblestone base / foundation.
    - `3:40` Add an overhang to any roof.
    - `5:01–7:19` Add potted plants, splash of color, flowers, and a chimney.
    - `8:18–9:58` Mix in different textures using *"blocks that are a very similar color."*
- **Design Implication**: Validates modular, selective upgrades (apply only relevant rules) and constrains texture mixing to similar-color blocks.

#### `Q4-E3`
- **Source Type**: `creator_post`
- **Channel / Creator**: Official **Minecraft.net** (Kate Gray) featuring **Avomance** (*5 Ways to make your Minecraft House Better*, `526,422` views)
- **Date**: `2020-01-19` (Video) / `2022-02-23` (Minecraft.net article)
- **URL**: `https://www.youtube.com/watch?v=dZuOn1fDE1M` | `https://www.minecraft.net/en-us/article/make-your-houses-better`
- **Key Quotes / Observed Findings**:
  - Premise explicitly matches Candidate F's exact user problem: *"we're not going to build a house out from the ground one block at a time we're gonna take a house that's already there and we're gonna make it better... there's nothing wrong with it and you could live your game inside this house with absolutely no problems whatsoever."*
  - Concrete deterministic steps: (1) **Depth**: *"get rid of the glass blocks and just pane them up and already you get additional depth... the door is utterly flat let's get rid of the door and place it from the inside"*; base steps/footing; roof overhangs. (2) **Texture**: mix similar-color blocks (*"cobblestone, regular stone, stone bricks, and andesite"*). (3) **Detail & Exterior**: fence posts, slabs, buttons, trapdoors, stone-wall chimney *"with a campfire in there to give some live smoke"*, and bushes/trees/path.
- **Design Implication**: Proves that upgrading an *already playable* starter house works cleanly through deterministic, non-destructive operations (panes, inward-set doors, roof overhang, campfire chimney) without demolishing the layout.

#### `Q4-E4`
- **Source Type**: `user_report`
- **Channel / Community**: `r/Minecraftbuilds` (`u/Outcast__1`, `u/OttoVonDisraeli`) — *Was inspired to upgrade my survival starter house...*
- **Date**: `n.d.` (`3y ago` relative to `2026-12-12`)
- **URL**: `https://www.reddit.com/r/Minecraftbuilds/comments/1bugewj/was_inspired_to_upgrade_my_survival_starter_house/`
- **Key Quotes / Observed Findings**:
  - `u/OttoVonDisraeli`: *"It's so satisfying upgrading your existing home! Sometimes people build an entirely new one, but I think expansions and upgrades are great."*
  - `u/Outcast__1` (OP) discovered a real scale pitfall after upgrading: *"The upgraded house would stand out too much among my previous builds, being too large and too pretty. Instead of rebuilding it in the same spot, I could leave the original one alone and build the new one from scratch on a nearby hill."*
- **Design Implication**: Upgrading in-place must respect **surrounding neighborhood scale**; over-scaling a modest starter house breaks world cohesion.

#### `Q4-E5`
- **Source Type**: `user_report`
- **Channel / Community**: `r/Minecraftbuilds` — *Re-designing Old Builds: Day 1*
- **Date**: `n.d.` (`1mo ago` relative to `2026-12-12`)
- **URL**: `https://www.reddit.com/r/Minecraftbuilds/comments/1xv6t6n/redesigning_old_builds_day_1/`
- **Key Quotes / Observed Findings**:
  - When OP redesigned their 2017–18 Hypixel Housing build, commenters immediately checked whether signature traits survived:
    - *"I do think some elements from the old one like the roofs shape, and colour could have just been taken over and updated. Everything else is an improvement though!"*
    - *"The rounded roof is super cool and full of details, I'm fine with that change, but I do think keeping the green would have been more fun."*
    - *"That being said, the interior of the new is a night/day improvement. Great job!"*
- **Design Implication**: Even when a remake is technically superior, reviewers penalize **dropping the original's iconic color or roof shape**—and praise tangible interior upgrades.

#### `Q4-E6`
- **Source Type**: `creator_post`
- **Channel / Community**: **MC Seed Maps** — *Minecraft Building Tips: Depth, Texture, Palette & Scale*
- **Date**: `2026-11-08`
- **URL**: `https://mcseedmaps.com/guides/minecraft-building-tips`
- **Key Quotes / Observed Findings**:
  - Codifies the consensus checklist for curing "cardboard box" builds:
    - **Depth (1 block is enough)**: Corner pillars; inset glass panes & doors (`1 block behind the wall face`); horizontal floor beams/bands; 1-block roof overhang; stone footing wider than the wall + door step.
    - **Purposeful 4-role Palette (`5–7` blocks total)**: (1) Main wall block, (2) Darker frame/corners/beams, (3) Contrasting roof block (*"darker or lighter, not the same"*), (4) Single accent (shutters/flower boxes).
    - **Texture pairs (`2–3` blocks)**: `Cobblestone + Mossy cobble + Stone`; `Stone bricks + Mossy + Cracked`; `Spruce planks + Stripped spruce log`; `Deepslate bricks + Deepslate tiles + Polished deepslate`.
- **Design Implication**: Gives a directly implementable 4-slot architectural palette schema (`main_wall`, `darker_frame`, `contrasting_roof`, `accent`) plus validated safe texture pairs.

#### `Q4-E7`
- **Source Type**: `creator_post`
- **Channel / Community**: **Planet Minecraft** (`Blocks to Buildings: Fundamentals`, `Basic depth and detail`) & **BlueNerd** (*15 Must Know Tips For Building Roofs*, `1,033,924` views)
- **Date**: `2012-07-28` / `2014-08-11` / `2021-12-20`
- **URL**: `http://www.planetminecraft.com/blog/blocks-to-buildings-fundamentals` | `https://www.planetminecraft.com/blog/how-to-become-a-better-builder-basic-depth-and-detail` | `https://www.youtube.com/watch?v=r8Y4E5prgqk`
- **Key Quotes / Observed Findings**:
  - Odd-numbered dimensions (`5, 7, 9, 11...`) provide a clean center block for doors/gables; medieval frames should never run flush/parallel without depth separation.
  - *"All roofs should have an overhang of one"* and contrast with the wall/frame.
  - Grounded base weight: *"I add this on the ground, so that the build doesn't get top-heavy."*
  - Glass panes create a *"fake fourth layer of depth"* inside recessed walls; stairs and slabs frame windows without choking flat space.
- **Design Implication**: Bottom-heavy footing + contrasting overhanging roof + odd-center alignment preference should inform structural remodeling heuristics.

#### `Q4-E8`
- **Source Type**: `creator_post`
- **Channel / Community**: YouTube — **BdoubleO100** (*Build Texture Breakdown :: Building with BdoubleO #5*, `384,565` views) & **elodie dot txt** (*Why Hermitcraft Builds look so good.*, `669K` views)
- **Date**: `2022-04-29`
- **URL**: `https://www.youtube.com/watch?v=EHRCJM3hiZI` | `https://www.youtube.com/watch?v=SsXt23bd8ik`
- **Key Quotes / Observed Findings**:
  - Bdubs stresses deliberate color blending and notes transition gaps between block families (e.g., *"when you're dealing with stairs there aren't many like transition blocks from this... Granite, jungle and dark oak like that's a big leap"*).
  - Emphasizes **gradient foundation + clumping** (painting light/shadow onto forms in patches rather than random single-block scatter) and designing around strong composition/value hierarchy rather than blind noise.
- **Design Implication**: Surface texturing must respect **available stair/slab transitions** and **patch clumping**, not pixel-by-pixel uniform randomness.

#### `Q4-E9`
- **Source Type**: `creator_post`
- **Channel / Community**: YouTube — **Renly** (*The ULTIMATE GUIDE to TEXTURING BUILDS in Minecraft* & *The Only House Building Guide You NEED*, `1.9M` views)
- **Date**: `2026-02-18` / `2026-04-16`
- **URL**: `https://www.youtube.com/watch?v=gLbyUAurweA` | `https://www.youtube.com/watch?v=pJkcGE8Gaso`
- **Key Quotes / Observed Findings**:
  - Opening contrast in *ULTIMATE GUIDE to TEXTURING BUILDS*: *"This wall has no added texture. This wall has a lot of added texture. This wall actually starts to look real. Most builders think the difference is block choice, but the real difference is how you use colors. And from a distance, only one of these still reads well."*
  - Chapters highlight the disciplined sequence: `Painting with light` -> `Using gradients effectively` -> `Texturing in clusters`.
- **Design Implication**: Distance readability ("still reads well from a distance") is an objective test separating **clustered tonal gradients** from **noisy block-spam**.

#### `Q4-E10`
- **Source Type**: `creator_post`
- **Channel / Community**: Chinese Minecraft Community — **SMZDM** (*我的世界火柴盒变身宜居豪宅？老玩家直言：配色和布局才是灵魂*) & **Bilibili** (`BV1z14y1E7V2` *做旧*, `BV1fNkgYBEyy` *结构为王*, `BV1ZYytYFEeE` *火柴盒爆改别墅*)
- **Date**: `2022-12-03` / `2024-10-20` / `2024-12-19` / `2026-08-12`
- **URL**: `https://post.smzdm.com/p/a6zw4oxo` | `https://www.bilibili.com/video/BV1z14y1E7V2` | `https://www.bilibili.com/video/BV1fNkgYBEyy` | `https://www.bilibili.com/video/BV1ZYytYFEeE`
- **Key Quotes / Observed Findings**:
  - **结构为王 (Structure is King)**: Top-viewed Bilibili guides (`67.5万`–`184万` views) place **结构主次、结构加减法、支撑结构、屋顶优化** before wall detailing and weathering (`【进阶1】做旧`).
  - **配色铁律 (70/25/5 Rule) & Anti-Mixed-Block Warning**: *"新手最容易犯的错是什么？橡木、云杉、白桦、石头、圆石、安山岩、英安岩全塞进一栋房子，理由是'多样性更丰富'。错了。配色越杂，整体感越碎。选一个主色（70%）、一个辅色（25%）、一个点缀色（不超过5%）."*
  - **Interior-Exterior Gap & Layered Lighting**: Criticizes *"外墙雕花窗花、层次丰富，内饰却像毛坯房出租"*; mandates functional zoning (survival core, storage, atmosphere) and **layered hidden lighting** (hanging lanterns + hidden glowstone/jack-o'-lanterns under carpets/slabs, max 12-block spacing, zero bare torch spam).
- **Design Implication**: The 70/25/5 color dominance ratio and "structure before weathering, interior function before decoration" consensus holds identically across Western and Chinese MC building communities.

---

### Group B — Cardinal Sins: Block Vomit, Over-Texturing & Over-Detailing Clutter

#### `Q4-E11`
- **Source Type**: `user_report`
- **Channel / Community**: `r/Minecraftbuilds` — *How to add Texture to Builds* (`u/Spudetti_` thread)
- **Date**: `n.d.` (`5y ago` relative to `2026-12-12`)
- **URL**: `https://www.reddit.com/r/Minecraftbuilds/comments/q7w8ti/how_to_add_texture_to_builds/`
- **Key Quotes / Observed Findings**:
  - Top critique warning against over-application: *"Am I the only one who thinks this texture method that you see everywhere on builds nowadays just looks messy and only really works on structures that are supposed to look run-down?"* (Reply: *"Yes! OMG yes."* / *"Often times it makes builds look deprecated also."*)
  - Constructive rule in thread: *"Generally texturing should be in the background... try putting the visually complex blocks (eg bricks) near edges or at the base of a wall."* / *"If you're going to use block variations for texture, pick like one or two extra block types."*
- **Design Implication**: Heavy texturing intrinsically communicates **decay/age**; applying it to a clean build involuntarily makes it look ruined/deprecated.

#### `Q4-E12`
- **Source Type**: `user_report`
- **Channel / Community**: `r/Minecraftbuilds` — *Red brick townhouse / thoughts?* (`u/Minimum_Aside2839` & thread)
- **Date**: `n.d.` (`4y ago` relative to `2026-12-12`)
- **URL**: `https://www.reddit.com/r/Minecraftbuilds/comments/12jqb32/red_brick_townhouse_thoughts/`
- **Key Quotes / Observed Findings**:
  - *"to me personally, its visually extremely noisy and kind of a mess - to the point of looking like if someone's normal house was messed up by a griefer. i know what you were going for though. i just think it needs a little more 'structure'."*
  - Accessibility & scale insight: *"I'm just colorblind enough that all these gradients just look like random blocks placed, and it just looks messy. Less variety helps on small scale builds."*
- **Design Implication**: On small houses, high-entropy block mixing reads visually like **griefer damage** (and fails color-vision accessibility); small-scale builds require strict palette reduction.

#### `Q4-E13`
- **Source Type**: `user_report`
- **Channel / Community**: `r/Minecraftbuilds` — *Gradients!* (`11K` upvotes, `239` comments)
- **Date**: `n.d.` (`1y ago` relative to `2026-12-12`)
- **URL**: `https://www.reddit.com/r/Minecraftbuilds/comments/1pl1452/gradients/` (Search excerpts captured in `steps/13`)
- **Key Quotes / Observed Findings**:
  - Community consensus extracted from top comments:
    - *"To build with gradients effectively you have to consider distance. That 'best' gradient won't look so good close up... a simpler gradient will look better for smaller scales and distances."*
    - *"The heavier gradient looks older and more damaged. If that's the story you want to tell then great. But if you want clean that's also valid."*
- **Design Implication**: Gradient complexity must scale with **build size & expected viewing distance** (`starter house viewed up close != mega-base viewed at 150 blocks`).

#### `Q4-E14`
- **Source Type**: `user_report`
- **Channel / Community**: `r/Minecraft` — *Idk what to call this. Also I want peoples thoughts on block vomit.*
- **Date**: `n.d.` (acquired `2026-05-24`)
- **URL**: `https://www.reddit.com/r/Minecraft/comments/1bjsb52/idk_what_to_call_this_also_i_want_peoples/`
- **Key Quotes / Observed Findings**:
  - Explicit community definition of **block vomit**: *"block vomit is when there's TOO many different blocks per 'texture' and TOO much accentuated depth."*
- **Design Implication**: "Block vomit" occurs both from **excessive block count per surface** AND **over-accentuated noisy 3D depth**.

#### `Q4-E15`
- **Source Type**: `user_report`
- **Channel / Community**: `r/Minecraftbuilds` — *pathway looking overdone* (`102` votes, `31` comments)
- **Date**: `n.d.` (`1y ago` relative to `2026-12-12`)
- **URL**: `https://www.reddit.com/r/Minecraftbuilds/comments/1pxm9o3/pathway_looking_overdone/`
- **Key Quotes / Observed Findings**:
  - *"I try to keep paths to just 3 or 4 main blocks that are of similar colors, brightness, and contrast."*
  - *"Remove like 40% of the cobble... Also get rid of all the deepslate."* / *"Too much cobble and the deepslate doesn't fit for an everyday vibe just being a lonely path."*
  - **Playability failure from noise**: *"i think its too much randomness in both color and height in the middle, it kind of pushes players away from walking there in a sense."*
- **Design Implication**: Path/ground upgrades must avoid high-contrast black-on-brown jumps (e.g. random `deepslate` in dirt paths) and avoid height bumps along the center walking lane.

#### `Q4-E16`
- **Source Type**: `user_report`
- **Channel / Community**: `r/Minecraft` — *What are y'all's opinion on "gradient builds"* (`5.8K` upvotes, `199` comments)
- **Date**: `n.d.` (`4mo ago` relative to `2026-12-12`)
- **URL**: `https://www.reddit.com/r/Minecraft/comments/1vy9twb/what_are_yalls_opinion_on_gradient_builds/`
- **Key Quotes / Observed Findings**:
  - Strong backlash against "painterly" gradients on lived-in survival bases:
    - *"Look good from distances but actually playing in them and seeing a building made of dirt blocks and mud and random stuff isn't my favorite."*
    - *"For survival world's, I prefer to have patterned/styled walls for large builds as I find the gradient can be too much when walking around."*
    - *"Shaders do the shading... I personally don't think 'painterly' gradient builds look good, especially if you're playing in the world and not just building something pretty from one angle for a social media post."*
- **Design Implication**: Do **not** force `dirt/mud/concrete-powder` painterly gradients onto survival architecture unless the user explicitly selects a painterly/heavy-weathering preset; players live *inside* and walk *right next to* starter houses.

#### `Q4-E17`
- **Source Type**: `user_report`
- **Channel / Community**: Official **Minecraft Feedback Portal** — *Expand the Blue and Purple Block Palette without using niche blocks* & `r/Minecraftbuilds` (`Castle Texturing`, `First time using gradient`)
- **Date**: `2024-08-31` / `2026-03-21`
- **URL**: `https://feedback.minecraft.net/hc/en-us/community/posts/44485832315021-Expand-the-Blue-and-Purple-Block-Palette-without-using-niche-blocks` | `https://www.reddit.com/r/Minecraftbuilds/comments/1cor21n/first_time_using_gradient_any_tips_not_loving_the/` | `https://www.reddit.com/r/Minecraftbuilds/comments/1f5sjo2/castle_texturing/`
- **Key Quotes / Observed Findings**:
  - Feedback Portal (Mar 2026): *"Because these blocks have detailed, specific textures that aren't meant for massive structures, combining them often creates a messy and chaotic look that players call 'block vomit.'"*
  - `1cor21n`: *"grey gradient's should be from light to dark, and on walls that's usually dark at the bottom and light at the top... [tuff] contrasts a lot with the light grey concrete so looks bad."* / *"That's not a gradient you just have lines of grey... mix in similar blocks to fade it out better."*
  - `1f5sjo2`: *"A castle wall is stone all the way through. depth does more for a build than texture variety."* / *"The brown colors would make more sense for a floor with missing stones."*
- **Design Implication**: Enforce **material physical plausibility** (no brown dirt/wood blocks randomly spliced mid-stone wall; monotonic luminance gradient dark-bottom-to-light-top; no forced specialty utility blocks just to hit a color).

#### `Q4-E18`
- **Source Type**: `user_report`
- **Channel / Community**: `r/Minecraftbuilds` — *Am I the only one who thinks that the old medieval style was better?* & *Maturing is realizing not everything has to be built out of spruce*
- **Date**: `n.d.` (`2y ago` / `n.d.` relative to `2026-12-12`)
- **URL**: `https://www.reddit.com/r/Minecraftbuilds/comments/1klo9g5/am_i_the_only_one_who_thinks_that_the_old/` | `https://www.reddit.com/r/Minecraftbuilds/comments/13eyqy2/maturing_is_realizing_not_everything_has_to_be/`
- **Key Quotes / Observed Findings**:
  - Builders dissect pre-2019 **"Hypixel puke / clutter detail"**:
    - *"The older one feels oppressive - there's a lot of detail, but no room for interpretation. Any lines that might tie the whole thing together are intentionally broken up... The newer one... feels more cohesive."*
    - *"Nah, the old style doesn't look good close up, and just resembles block puke to me. I called it 'clutter detail' and I refused to build that way."*
    - *"just looks like an overly cluttered design that doesn't know what it wants to be."*
  - `13eyqy2`: Fatigue with overusing **spruce planks & spruce trapdoors** as a universal crutch (*"To make a build without a single spruce trapdoor?"*).
- **Design Implication**: Never break structural framing lines with clutter; avoid defaulting every wood build to "spruce trapdoors on everything"—respect the original wood species (oak, birch, dark oak, cherry, etc.).

#### `Q4-E19`
- **Source Type**: `user_report`
- **Channel / Community**: `r/Minecraft` (`Old blacksmith house`, `First Attempt At Detailing`) & `r/Minecraftbuilds` (`Two rock styles...`)
- **Date**: `n.d.`
- **URL**: `https://www.reddit.com/r/Minecraft/comments/ltkjct/old_blacksmith_house/` | `https://www.reddit.com/r/Minecraft/comments/6pqqai/first_attempt_at_detailing_i_think_i_went_a_bit` | `https://www.reddit.com/r/Minecraftbuilds/comments/1rgxwi1/two_rock_styles_for_my_upcoming_world_project`
- **Key Quotes / Observed Findings**:
  - `ltkjct`: *"This is so detailed I can't tell what's going on. I think if I tried to build like this I'd end up getting mad at the Minecraft house and turn it into a plain dirt hut just to spite it."* Also notes excessive detail clashes when placed in an *"empty flat world around it."*
  - `1rgxwi1`: *"if the rock is meant to draw the eye, then go with the more detailed one. But if it is just part of the terrain maybe the less detailed would accentuate the overall shape and terrain... the cleaner one feels way more practical for survival."*
- **Design Implication**: Detail budget must obey **focal hierarchy** (detail around doors/windows/focal points, keep background/surrounding areas calm) and **world-environment contrast**.

#### `Q4-E20`
- **Source Type**: `user_report`
- **Channel / Community**: **Minecraft Feedback Portal** — Trapdoor Survival Economy Complaints (4 multi-year threads)
- **Date**: `2019-08-13` / `2020-01-04` / `2025-11-16` / `2026-01-03`
- **URL**: `https://feedback.minecraft.net/hc/en-us/community/posts/42385821811853-Please-update-the-trapdoor-recipe` | `https://feedback.minecraft.net/hc/en-us/community/posts/41183585166349-The-Trapdoor-Recipe-Makes-NO-Sense-Stairs-Could-Use-an-Update-too`
- **Key Quotes / Observed Findings**:
  - *"Ever since trapdoors no longer needed a support block, they've used heavily in every kind of build style. They chew through your planks and it's such a hassle to create a large amount of them."*
  - *"6 planks only nets you TWO trapdoors. The same amount of wood that makes 2 trapdoors can make you 3 REGULAR doors [or 12 slabs]... trapdoors eat through my building materials."*
- **Design Implication**: From a practical survival-refiner perspective, spamming 100+ trapdoors across a small house isn't just visually cluttered—it inflicts a massive, hated **crafting tax** (`3 logs = 4 trapdoors`) on survival players!

---

### Group C — Nostalgia, Era Preservation & Architectural Style Mismatch

#### `Q4-E21`
- **Source Type**: `user_report`
- **Channel / Community**: `r/Minecraftbuilds` — *Lighthouse I built Now Compared to one i built 2 years ago!* (`413` upvotes)
- **Date**: `n.d.` (`3y ago` relative to `2026-12-12`)
- **URL**: `https://www.reddit.com/r/Minecraftbuilds/comments/1b47o52/lighthouse_i_built_now_compared_to_one_i_built_2/`
- **Key Quotes / Observed Findings**:
  - *"Part of me actually prefer the older one. It gives of a more genuine feeling. The new one looks kinda sterile and mass produced like most modern buildings look."*
- **Design Implication**: Warning against **"sterile, mass-produced" YouTube-meta sameness** (also echoed in `r/Minecraft/comments/1lpxok6` *What I've noticed with Minecraft building tutorials*, `2025-07-02`, complaining that modern tutorials look identical). Keep quirks of the player's original build!

#### `Q4-E22`
- **Source Type**: `user_report`
- **Channel / Community**: `r/GoldenAgeMinecraft` (`tips on building like old minecraft`, `Bad builds in modern mc fit so well in old mc`) & `r/Minecraft` (`I recreated an old house in 2021 from 2012`)
- **Date**: `2026-09-26` (`1wqr34h`) / `n.d.` (`11mftxx`, `o4yng8`)
- **URL**: `https://www.reddit.com/r/GoldenAgeMinecraft/comments/11mftxx/tips_on_building_like_old_minecraft/` | `https://www.reddit.com/r/GoldenAgeMinecraft/comments/1wqr34h/bad_builds_in_modern_mc_fit_so_well_in_old_mc` | `https://www.reddit.com/r/Minecraft/comments/o4yng8/i_recreated_an_old_house_in_2021_from_2012_let_me/`
- **Key Quotes / Observed Findings**:
  - `11mftxx` (`u/mongster83`, `u/JimbosRock`): *"Modern building requires a lot of planning, a serious knowledge of the current Build culture meta, and experience with things like gradients and textures. What I've discovered on how to make an authentic Beta build is that you need to disregard all of these things."* / *"Less block palette (one plank type, 3 logs, cobblestone, smooth stone, wool, snow, sandstone, bricks), full glass blocks instead of panes, lower expectations."*
  - `1wqr34h` (`u/Soupio777`): *"The Programmer Art textures look generally better for lower detail builds... Wooden Planks in general looking a lot more plastic-y than the Programmer Art one."*
  - `o4yng8` (`205` upvotes): A faithful 2012->2021 house remake got nostalgic praise (*"used to build this house a whole bunch when I was 9... This was a nostalgia trip and a half"*) paired with a single non-destructive tip: *"push the logs one block outwards, this adds depth to your build."*
- **Design Implication**: Proves that **nostalgic/Golden-Age builds intentionally rely on constrained palettes and simple geometry**. Candidate F needs a `"Retro / Golden-Age Faithful"` mode that keeps full-block/classic simplicity while selectively polishing proportions, rather than blindly replacing everything with 1.21 gradients and panes.

#### `Q4-E23`
- **Source Type**: `user_report`
- **Channel / Community**: `r/DetailCraft` — *This is my finished modern day quartz house.*
- **Date**: `n.d.` (`7y ago` relative to `2026-12-12`)
- **URL**: `https://www.reddit.com/r/DetailCraft/comments/d6ss41/this_is_my_finished_modern_day_quartz_house/`
- **Key Quotes / Observed Findings**:
  - Hard geometric rule of modern Minecraft architecture: *"Modern homes typically make use of straight lines and 90-degree angles. Stairs add 45-degree elements that look out of place compared to the rest of the elements. Try reducing the amount of sloping in the rest of your build... having a 1-block column."*
  - Palette contrast for modern houses: *"You need another color, like grey, to make it more modern. Modern houses (in minecraft) always have multiple colors [e.g., white quartz/concrete + grey concrete/cyan terracotta + dark wood]."*
- **Design Implication**: **Hard guardrail against style mismatch**: Do NOT put 45° stair roofs, pitched overhangs, or messy cobblestone/moss weathering onto clean modern/quartz builds.

#### `Q4-E24`
- **Source Type**: `user_report`
- **Channel / Community**: `r/Minecraftbuilds` (`I fear Minecraft is only good for Medieval Builds`) & **Builder's Hub Discord** (`texturing modern builds`)
- **Date**: `2026-10`–`2026-11` (Discord topic) / `n.d.` (`9mo ago` Reddit)
- **URL**: `https://www.reddit.com/r/Minecraftbuilds/comments/1r1i6px/i_fear_minecraft_is_only_good_for_medieval_builds` | `https://discord.com/topics/550004885014183957/1556384105388703897`
- **Key Quotes / Observed Findings**:
  - Modern/city builders report extreme friction trying to force rustic/medieval texturing techniques onto modern geometry: *"lack of 'modern' blocks and color variations... lack of smaller blocks to detail outer facades... Minecraft glass makes glass skyscrapers look hollow."*
  - Discord advice for modern builds keeps texturing minimal and clean (e.g., matching smooth deepslate roofing or subtle brick/tuff accents *"while keeping it clean and modern looking"*).
- **Design Implication**: Style classification must govern **both silhouette grammar (90° vs 45°)** and **surface cleanliness (no rustic noise on clean modern surfaces)**.

---

### Group D — Playability, Functional Interiors, Lighting Safety & AI Build Failures

#### `Q4-E25`
- **Source Type**: `user_report`
- **Channel / Community**: `r/Minecraft` (`I forgot how terrible level 7 light spawning was`, `What is your go-to light source...`) & `r/minecraftsuggestions` (`Making soul lanterns brighter`)
- **Date**: `2024-08-05` (`1ekildj`) / `2025-11-03` (`1on1y7s`) / `n.d.` (`1g9vhpt`)
- **URL**: `https://www.reddit.com/r/Minecraft/comments/1on1y7s/i_forgot_how_terrible_level_7_light_spawning_was` | `https://www.reddit.com/r/Minecraft/comments/1ekildj/what_is_your_goto_light_source_to_use_in_your` | `https://www.reddit.com/r/minecraftsuggestions/comments/1g9vhpt/making_soul_lanterns_brighter`
- **Key Quotes / Observed Findings**:
  - `1on1y7s`: *"Any slightly dim corner and boom, creeper in base... Bonus points for that mob being a creeper among your storage chests; or among a lot of expensive machinery... it just looks so ugly in the end, I forgot torch spam used to actually mean torch SPAM."*
  - `1ekildj`: Community-approved torch/glowstone replacements by style:
    - **Stealth / Grass / Floors**: `jack o'lantern` or `glowstone` hidden under **moss carpet** or **leaf blocks** (*"way better than torch spam"*).
    - **Medieval / Rustic**: `lanterns` (on fences/chains), `shroomlights`, `candles` (small rooms), `campfires`.
    - **Modern**: `sea lanterns`, `end rods`, `froglights` (color-matched warm/pearlescent/ochre), `redstone lamps`.
  - `1g9vhpt`: Players warn **soul lanterns** are much dimmer (light level 10 vs 15); while `light level 0` spawning in modern MC gives leeway, **single dark spots or pre-1.18 worlds (`light <= 7`) still spawn creepers**.
- **Design Implication**: Replacing torch spam MUST run a deterministic **spawn-proofing light-level check** across every floor/roof tile (`>=1` for 1.18+, `>=8` if legacy/conservative safety is selected).

#### `Q4-E26`
- **Source Type**: `user_report` + `creator_post`
- **Channel / Community**: **HarrisonSec** (*I Tested Higgsfield's Minecraft 'Prompt-to-Build.' It Generates Shapes, Not Scenes.* + companion essay)
- **Date**: `2026-06-18`
- **URL**: `https://harrisonsec.com/blog/i-tested-higgsfield-minecraft-prompt-to-build/` | `https://harrisonsec.hashnode.dev/generative-ai-builds-shapes-not-games-the-constraint-gap-and-the-architecture-that-closes-it`
- **Key Quotes / Observed Findings**:
  - Empirical 8-prompt audit of a commercial AI Minecraft builder (`Java 1.21.1 + NeoForge`):
    - *"generative models are **plausibility engines**, and games need **correctness engines**."*
    - **15×15 Cottage failure (P2)**: *"It does not read as a cottage at all — a long lumpy grey wall with a red-orange top band, random holes, and stray noise blocks. Every discrete constraint failed: the footprint is far wider than 15×15, it's a wall rather than an enclosed cottage, there's no wood, and there's no door on any side (confirmed in world — you cannot enter it)."*
    - **Watchtower (P1)**: *"“Wooden” came out as orange terracotta and honeycomb blocks — the output matched colors, not the material word “wood.” “10 blocks tall” became 20-plus. The ladder, roof, and platform are vaguely suggested by geometry but are not functional Minecraft elements... eroded edges, speckled palette quantization."*
    - **Negative constraint failure (P5)**: *"A lava-colored band read in-game as solid `orange_concrete` with no fluid present... The negative constraint is met vacuously, by palette limitation, not by following it."*
    - **No validation signal**: *"nothing in the workflow indicated whether the output satisfied size, material, door, or function."*
- **Design Implication**: This is the smoking gun for Candidate F's product differentiation: pure image/mesh-to-voxel AI fails discrete **dimensions, semantic materials, door entryways, functional ladders, and playability checks**. An architectural-IR / deterministic-validator architecture solves every one of those failures.

#### `Q4-E27`
- **Source Type**: `user_report`
- **Channel / Community**: `r/Minecraftbuilds` (`I tried to recreate an AI-generated house`), **Builder's Hub Discord** (`AI Minecraft builds`), `r/ChatGPT` (`WorldCraft`), & **op.style blog** (*如何让AI在Minecraft里造建筑？*)
- **Date**: `2026-05-23` / `2026-10-16` / `n.d.`
- **URL**: `https://www.reddit.com/r/Minecraftbuilds/comments/1q20qp3/i_tried_to_recreate_an_aigenerated_house_in/` | `https://discord.com/topics/703596339031703633/1560474669742559365` | `https://www.reddit.com/r/ChatGPT/comments/1y0h9eo/a_guy_used_ai_to_recreate_the_entire_world_in/` | `https://op.style/archives/27`
- **Key Quotes / Observed Findings**:
  - `1q20qp3`: *"There were some mistakes (the house is 8 blocks thick, but the door and top of the roof are only 1 block thick)... The house is just an empty shell with no interior."*
  - Builder's Hub Discord (`2026-10-16`): *"AI Minecraft builds often have blocks and lighting that don't make sense."*
  - `WorldCraft` user review: *"The house interiors were just random layouts of crafting tables and stairs etc. Most houses looked too short. I went to my own neighborhood and I couldn't even tell which house was mine."*
  - `op.style` (`2026-05-23`, testing Claude Opus 4.7, GPT-5.5, Gemini Pro 3.1 schematics): *"我这里GPT生成的城堡有465万个方块，非常震撼。但是巨丑无比，我很不满意... 难堪的时候是一起难看，可能还是得要多次修改自己打磨."*
- **Design Implication**: AI builds get roasted specifically for **impossible wall/door thicknesses, empty shells or nonsensical interior furniture scatter, illogical lighting, and lack of spatial restraint**.

#### `Q4-E28`
- **Source Type**: `creator_post` + `user_report`
- **Channel / Community**: **Minecraft.net** (*How to do MEGA builds*, on Grian & PearlescentMoon) & `r/Minecraft` (`What are your thoughts on empty interiors?`, `Mansion... rooms could be a bit cramped`)
- **Date**: `2021-10-19` / `n.d.`
- **URL**: `https://www.minecraft.net/nb-no/article/how-do-mega-builds` | `https://www.reddit.com/r/Minecraft/comments/1oupyiy/what_are_your_thoughts_on_empty_interiors/` | `https://www.reddit.com/r/Minecraft/comments/1xvv5yg/was_going_through_my_old_computers_save_files_and/`
- **Key Quotes / Observed Findings**:
  - Even Minecraft.net jokes about exterior-only builders skipping interiors: *"There is one part missing, of course, and that's... the interior... five weeks to build, and that's just the outside! Hmmm... I'll give them a pass on this one. For now."*
  - `1oupyiy`: Survival players sometimes leave builds hollow/minimal (*"place two beds and sometimes a job block inside, and just let the villagers populate"*), whereas `1xvv5yg` warns of thick exterior/corridor geometry making *"rooms could be a bit cramped"* and explicitly praises keeping sentimental redstone/signs intact (*"Leave the door spamming machine exactly where it is when you finish it"*).
- **Design Implication**: Upgrading a player's existing build must **never overwrite sentimental signs, redstone, or cramped interior clearances**; interior furnishing should respect room bounds (`>=3` wide, `>=3` tall).

#### `Q4-E29`
- **Source Type**: `observed_behavior` + `user_report`
- **Channel / Community**: **Planet Minecraft** (`2012` classic furniture guides), **Minecraft Wiki** (`Tutorial:Furniture`), & `r/DetailCraft` (2020–2026 modern replacements)
- **Date**: `2012-07-11` / `2012-08-07` / `2022-07-25` / `2026`
- **URL**: `https://www.planetminecraft.com/blog/modern-furniture-tutorial` | `http://minecraft.wiki/w/Tutorial:Furniture` | `https://www.reddit.com/r/DetailCraft/comments/w7en0k/how_to_build_a_small_table_with_chairs_in/` | `https://www.reddit.com/r/DetailCraft/comments/12m998v/ship_helm/` | `https://www.reddit.com/r/DetailCraft/comments/iiyewd/how_to_make_a_throne_using_lecterns_and_a_bed/`
- **Key Quotes / Observed Findings**:
  - **Canonical 2012 starter furniture tropes** (documented verbatim across `2011–2012` WonderHowTo/PMC/Prima guides):
    - Table: *Fence + wooden pressure plate* (or redstone torch under piston, which breaks basements; *"because you used fences, the table is higher than 1 block, which I just find annoying... looks odd if you try and make a table bigger than 1x1... fence will change shape to connect to the wall"*).
    - Chair: *Wooden stair + two blank signs on sides*.
    - Chandelier: *Fences + glowstone*; Fireplace: *Exposed burning netherrack* (fire hazard!).
  - **Modern `r/DetailCraft` / 1.14+ replacements**:
    - `w7en0k` roasts clunky trapdoor tables with gaps (*"Always wanted to build a table with holes in it"*).
    - Safe modern replacements: **Carpets over fence/fence-gate/tripwire** (continuous multi-tile tables without gaps), **trapdoors/lecterns/banners** for refined chairs/thrones/armrests, **barrels & chests behind trapdoors** for rustic storage cabinets, **campfires** (extinguished or lit) replacing open netherrack fire hazards in fireplaces/chimneys, **flower pots / sea pickles (mugs) / lanterns / candles** on tabletops.
- **Design Implication**: Upgrading 2012 furniture patterns has a crystal-clear, deterministic 1-to-1 upgrade table (e.g., `fence+plate -> fence+carpet / slab+trapdoor`, `open netherrack -> brick hearth + campfire`, `fence+glowstone -> chain+lantern`).

---

### Group E — Builder Tooling & High-Level User Controllability

#### `Q4-E30`
- **Source Type**: `creator_post` + `observed_behavior`
- **Channel / Community**: **GitHub — `1280px/hueblocks`** (Leading open-source Minecraft block gradient generator)
- **Date**: `2023-07-25` (repo created; README updated through `2026-03` MCJE `26.1`)
- **URL**: `https://github.com/1280px/hueblocks`
- **Key Quotes / Observed Findings**:
  - Reveals exact controls builders demand when automating block selection/gradients:
    1. **MCJE Version Selection** (`1.8.9`, `1.13.2` pre-Texture-Update, latest `26.1`).
    2. **Custom Palettes (JSON import/export)** rather than unrestricted global blocksets.
    3. **Filter by Facing**: *"often there are situations, when the 'best' suggested gradient uses textures that cannot co-exist in the same side (e.g. a furnace top and a loom sides)... manually set the side(-s) you're interested in."*
    4. **Perceptual Color Space** (`OkLAB` default vs `sRGB` for contrast control).
    5. **Block Noise Calculation (Planned Feature)**: *"Finally, a way to distinguish between block 'good' and 'bad' for building... By setting a 'threshold' for observed texture variation... you will be able to filter 'smooth' blocks from 'noisy' blocks to the exact extent you want."*
- **Design Implication**: Every one of HueBlocks' manual filters (`version`, `allowlist palette`, `visible block faces`, `OkLAB continuity`, `texture-noise threshold`) maps directly to a control or automated guardrail inside Candidate F.

#### `Q4-E31`
- **Source Type**: `user_report`
- **Channel / Community**: `r/Minecraft` — *I made a simple blocks gradient creator for Minecraft builds* (`keii.dev`, `1.6K` upvotes) & *Hueblocks is bad*
- **Date**: `n.d.` (`3y ago` / `1y ago` relative to `2026-12-12`)
- **URL**: `https://www.reddit.com/r/Minecraft/comments/14zg22y/i_made_a_simple_blocks_gradient_creator_for/` | `https://www.reddit.com/r/Minecraft/comments/1m5mnq6/hueblocks_is_bad/`
- **Key Quotes / Observed Findings**:
  - Real failure modes of naive RGB-averaging gradient tools (`14zg22y`):
    - *"Also, I'm not sure if you're just taking the average colour of the block, because the tnt looks like it doesn't fit. The average colour might be pink, but I'm seeing white. The average colour of the red stone block is also a lot brighter than the perceived brightness due to the edge."*
    - *"I tried just a simple white to black gradient and I got bottom half I iron doors and stone cutters in the mix. So maybe some blocks do need to be excluded from the list it's pulling from."*
  - `1m5mnq6`: Users complain when default presets omit basic staple blocks (`yellow wool` missing from default mode).
- **Design Implication**: Never select blocks by naive mean RGB alone—exclude functional/dangerous/non-cubic blocks (`TNT`, `stonecutter`, `iron_door`, `command_block`, `redstone_block` unless intentional) and account for edge contrast / dominant color clusters.

#### `Q4-E32`
- **Source Type**: `user_report`
- **Channel / Community**: `r/Minecraft` — *Is it just me or is Axiom taking building tools a little too far?* & *Axiom mod gradient question*
- **Date**: `2025-01-15` (`1i28syg`) / `2026-03-11` (`1rqkbkk`)
- **URL**: `https://www.reddit.com/r/Minecraft/comments/1rqkbkk/is_it_just_me_or_is_axiom_taking_building_tools_a/` | `https://www.reddit.com/r/Minecraft/comments/1i28syg/axiom_mod_gradient_question/`
- **Key Quotes / Observed Findings**:
  - `1rqkbkk` (`u/bruhgzinga`): Draws the psychological boundary between **helpful craft tool** and **unwanted automation**: *"To me other building tools are like different paint brushes when making a painting... Some of the axiom tools [gradient painter, rock tool, autoshade] feel more like you made part of a painting and then asked an ai to make the rest... going from helping to doing the work for you."*
  - `1i28syg`: Even with Axiom's Painter/Gradient Painter, users struggle to apply gradients cleanly to 3D geometry (having to slice trees along Y-axes manually) and want **directional/3D-aware control** (`inside-out`, `top-down`, `sunlight/shadow`).
- **Design Implication**: Position Candidate F as a **controllable co-pilot / brush & previewable diff engine** (let players toggle layers: Frame / Roof / Texturing / Lighting / Interior, inspect before/after & block cost, and tune weathering intensity) rather than an opaque one-click black box.

#### `Q4-E33`
- **Source Type**: `user_report`
- **Channel / Community**: **Builder's Hub Discord** (`#│building-advice-1`) — *Gradients versus intentional texturing* & *withered paint texturing*
- **Date**: `2026-10-03` / `2026-11-15`
- **URL**: `https://discord.com/topics/550004885014183957/1571336274357395588` | `https://discord.com/topics/550004885014183957/1555735362670825613`
- **Key Quotes / Observed Findings**:
  - *"Smooth gradients work better on large-scale structures and can make small builds look unrealistic or pixelated."*
  - *"Intentional texturing is considered a more modern alternative to standard color gradients for stone walls."*
  - *"A key critique is the imbalance between the 'high noise' wood blocks and the 'low noise' blank terracotta blocks"* — i.e., **intra-surface texture noise mismatch** ruins even color-matched palettes!
- **Design Implication**: Match **per-block texture noise frequency** alongside color! Mixing a razor-smooth `terracotta` or `concrete` block directly into high-frequency `planks` or `cobblestone` without intermediate blocks breaks surface cohesion.

#### `Q4-E34`
- **Source Type**: `user_report`
- **Channel / Community**: **Planet Minecraft Forum** (*Do you like when build pictures have shaders?*) & `r/Minecraftbuilds` (*People tell me shaders ruin builds... Why?*)
- **Date**: `2024-08-30` (PMC) / `n.d.` (Reddit)
- **URL**: `https://www.planetminecraft.com/forums/communities/modeling/do-you-like-when-build-pictures-have-shaders-688580` | `https://www.reddit.com/r/Minecraftbuilds/comments/18rd0qp/people_tell_me_shaders_ruin_builds_why_wip/`
- **Key Quotes / Observed Findings**:
  - `PMC`: *"even average builds can look 2 times better with shaders and it can be a little misleading!"* / `ScotsMiser`: *"If the point of the pictures is technical... none of these are helpful (and some may conceal important information)."*
  - `18rd0qp`: *"Shaders make a build look better than it really is without shaders. Just trying building something with shaders and then turn it off."* / *"Your shaders aren't the issue, it's your texture pack. It's busy and over detailed. With it, your build looks like a jumbled mess."*
- **Design Implication**: Candidate F must evaluate and showcase build quality **in vanilla lighting / default textures first** (never relying on shaders or custom resource packs to hide flat walls or noisy block vomit).

---

## 3. Actual Search & Fetch Log

All searches and fetches were executed live on `2026-12-12` within this research session.

### A. Initial Grounding Searches (`search_web`)
1. `"block vomit" OR "overtexturing" OR "over-texturing" Minecraft building r/Minecraftbuilds` (`domain: reddit.com`) -> Surfaced core community terminology and Reddit consensus threads.
2. `"over-detailing" OR "over detailing" OR "too much detail" Minecraft build r/Minecraftbuilds OR r/Minecraft` (`domain: reddit.com`) -> Surfaced visual fatigue, blank-space rule, squint test, shader dependence.
3. `"starter house" OR "wooden box" upgrade OR "modernize" OR "remake" old build r/Minecraftbuilds OR r/GoldenAgeMinecraft` (`domain: reddit.com`) -> Surfaced footprint preservation, cube-on-cube depth fixes, Golden Age vs modern scale conflicts.
4. `Grian Minecraft starter house box upgrade OR "how to improve" building rules depth roof overhang` -> Surfaced Grian Build School & 35 Small Ways videos + Minecraft.net guide.
5. `BdoubleO100 "block vomit" OR texturing OR shading gradient Minecraft building philosophy` -> Surfaced BdoubleO100 Build Texture Breakdown #5, vertical shading, clumping vs block bombing.
6. `"Minecraft" 火柴盒 改造 OR 过度装饰 OR 建筑教程 层次感 bilibili OR zhihu` -> Surfaced Chinese community guides (`SMZDM`, Bilibili starter-box remodeling).

### B. Primary-Source Discovery (`parallel-search` / `web_search`)
1. **Reddit Block Vomit / Over-Detailing**:
   - Queries: `site:reddit.com block vomit overtexturing Minecraftbuilds`, `site:reddit.com over detailing too much detail Minecraft build`, `site:reddit.com noise texture gradient flat wall Minecraftbuilds`
   - Queries: `site:reddit.com r/Minecraftbuilds "block vomit" gradient noise wall`, `site:reddit.com r/Minecraft "over detailed" OR "overdetailed" buttons trapdoors unreadable`, `site:reddit.com r/Minecraftbuilds unpopular opinion texturing gradients clean builds`
   - Queries: `site:reddit.com r/Minecraftbuilds "trapdoor" OR "button" spam overdetailed clutter`, `site:reddit.com r/Minecraftbuilds "block vomit" OR "noise" wall cleanup before after`
2. **Nostalgia, Starter Boxes & Furniture Modernization**:
   - Queries: `site:reddit.com upgrade starter house wooden box Minecraftbuilds`, `site:reddit.com remake old build nostalgia ruined GoldenAgeMinecraft Minecraft`, `site:reddit.com DetailCraft modern furniture table chair lantern upgrade`
   - Queries: `site:reddit.com r/Minecraft remade old house 2012 2013 nostalgia original`, `site:reddit.com r/Minecraftbuilds wooden box starter house transformation before after`, `site:reddit.com r/DetailCraft table chair fence pressure plate lantern upgrade furniture`
   - Queries: `Minecraft classic furniture upgrade fence pressure plate stair chair modern DetailCraft OR youtube`, `site:reddit.com r/DetailCraft scaffolding table OR lectern chair OR barrel cabinet`, `site:reddit.com "fence" "pressure plate" table OR "stair" "sign" chair outdated Minecraft`
   - Queries: `site:reddit.com "ruined" OR "unrecognizable" OR "kept the" old house remake Minecraft`
3. **Creator Guides, PMC, & Chinese Guides**:
   - Queries: `Grian five steps improve Minecraft house wooden box depth overhang youtube`, `Grian "Build School" OR "house" depth roof overhang wooden box tips`, `Grian wooden box house transformation tutorial "noob to pro" OR "starter house" youtube`, `WaxFraud OR MythicalSausage OR BlueNerd starter house upgrade depth palette youtube`
   - Queries: `BdoubleO100 building philosophy gradients shading block vomit hermitcraft`, `site:planetminecraft.com over detailed block vomit building tips modernizing old build`
   - Queries: `site:bilibili.com 我的世界 火柴盒 改造 建筑教程 层次感`, `site:bilibili.com 我的世界 火柴盒 翻新 OR 爆改 屋檐 柱子 层次感`, `site:zhihu.com 我的世界 建筑 堆砌 OR 杂色 OR 火柴盒 教程`, `我的世界 建筑 过度装饰 杂色 教程 bilibili OR tieba`
4. **Playability, Lighting, Style Mismatch & AI Critiques**:
   - Queries: `site:reddit.com Minecraft build lighting mob spawn lantern glowstone interior usability`, `site:reddit.com lantern campfire shroomlight replace torch glowstone Minecraftbuilds OR Minecraft`
   - Queries: `site:reddit.com r/Minecraftbuilds "empty interior" OR "no interior" OR "tight" cramped build`, `site:reddit.com r/Minecraftbuilds "unusable" OR "impractical" OR "empty interior" OR "blocked" build critique`
   - Queries: `site:reddit.com style mismatch modern quartz medieval texturing Minecraftbuilds`, `site:reddit.com r/Minecraftbuilds "clean" modern quartz concrete no texture vs weathered medieval`
   - Queries: `site:reddit.com AI Minecraft build ChatGPT soulless unplayable critique`, `youtube AI builds Minecraft house ChatGPT OR Midjourney critique soulless`, `"I Asked 4 AIs to Upgrade Minecraft Structures" OR "AI upgrade Minecraft" youtube OR reddit`
5. **Palette & Building Tools (`HueBlocks`, `BlockPalettes`, `Axiom`)**:
   - Queries: `HueBlocks BlockPalettes Axiom Minecraft block gradient texturing workflow reddit`, `site:reddit.com blockpalettes.com OR hueblocks Minecraft palette gradient tool review`, `site:reddit.com blockpalettes.com palette website Minecraftbuilds OR Minecraft`

### C. Primary-URL Fetches (`parallel-search` / `web_fetch`)
- **YouTube Verified Fetches**:
  - `https://www.youtube.com/watch?v=TRVIFdGT1eY` (OK — Grian *5 Easy Steps*, full chapters + verbatim transcript)
  - `https://www.youtube.com/watch?v=_vbNeYh3C54` (OK — Grian *35 Small Ways*, full chapters + description)
  - `https://www.youtube.com/watch?v=dZuOn1fDE1M` (OK — Avomance *5 Ways*, full chapters + verbatim transcript)
  - `https://www.youtube.com/watch?v=EHRCJM3hiZI` (OK — BdoubleO100 #5 *Build Texture Breakdown*, chapters + transcript)
  - `https://www.youtube.com/watch?v=gLbyUAurweA` (OK — Renly *ULTIMATE GUIDE to TEXTURING*, chapters + opening transcript)
  - `https://www.youtube.com/watch?v=pJkcGE8Gaso` (OK — Renly *Only House Building Guide*, chapters)
  - `https://www.youtube.com/watch?v=SsXt23bd8ik` (OK — elodie dot txt *Why Hermitcraft Builds look so good*, transcript)
  - `https://www.youtube.com/watch?v=PC6D3mG6kmw` (OK — Rowann *5 Terrible AI Generated Minecraft Houses* metadata; `LVB9n5FbPKI` and `q3evwjgVsDc` returned minimal shell without transcript)
- **Reddit Verified Fetches (`www.reddit.com` succeeded; `old.reddit.com` returned auth gate and was excluded from citation reliance)**:
  - `https://www.reddit.com/r/Minecraftbuilds/comments/1bugewj/was_inspired_to_upgrade_my_survival_starter_house/` (OK)
  - `https://www.reddit.com/r/GoldenAgeMinecraft/comments/11mftxx/tips_on_building_like_old_minecraft/` (OK)
  - `https://www.reddit.com/r/Minecraft/comments/1rqkbkk/is_it_just_me_or_is_axiom_taking_building_tools_a/` (OK)
  - `https://www.reddit.com/r/Minecraftbuilds/comments/12jqb32/red_brick_townhouse_thoughts/` (OK)
  - `https://www.reddit.com/r/Minecraftbuilds/comments/1pxm9o3/pathway_looking_overdone/` (OK)
  - `https://www.reddit.com/r/Minecraftbuilds/comments/1cor21n/first_time_using_gradient_any_tips_not_loving_the/` (OK)
  - `https://www.reddit.com/r/Minecraft/comments/1vy9twb/what_are_yalls_opinion_on_gradient_builds/` (OK)
  - `https://www.reddit.com/r/Minecraftbuilds/comments/1b47o52/lighthouse_i_built_now_compared_to_one_i_built_2/` (OK)
  - `https://www.reddit.com/r/Minecraft/comments/o4yng8/i_recreated_an_old_house_in_2021_from_2012_let_me/` (OK)
  - `https://www.reddit.com/r/Minecraftbuilds/comments/q7w8ti/how_to_add_texture_to_builds/` (OK)
  - `https://www.reddit.com/r/Minecraftbuilds/comments/1klo9g5/am_i_the_only_one_who_thinks_that_the_old/` (OK)
  - `https://www.reddit.com/r/Minecraftbuilds/comments/1xv6t6n/redesigning_old_builds_day_1/` (OK)
  - `https://www.reddit.com/r/Minecraft/comments/14zg22y/i_made_a_simple_blocks_gradient_creator_for/` (OK)
  - `https://www.reddit.com/r/Minecraft/comments/1m5mnq6/hueblocks_is_bad/` (OK)
  - `https://www.reddit.com/r/DetailCraft/comments/d6ss41/this_is_my_finished_modern_day_quartz_house/` (OK)
  - `https://www.reddit.com/r/Minecraftbuilds/comments/1q20qp3/i_tried_to_recreate_an_aigenerated_house_in/` (OK)
  - `https://www.reddit.com/r/Minecraft/comments/ltkjct/old_blacksmith_house/` (OK)
  - `https://www.reddit.com/r/Minecraftbuilds/comments/13eyqy2/maturing_is_realizing_not_everything_has_to_be/` (OK)
  - `https://www.reddit.com/r/Minecraft/comments/1oupyiy/what_are_your_thoughts_on_empty_interiors/` (OK)
  - *Errors/Partial*: `1pl1452` timed out on `web_fetch` (content captured via `web_search` excerpt in `steps/13`); `1f5sjo2` and `18rd0qp` returned login/locale wrapper on `web_fetch` (content captured via `web_search` excerpts in `steps/25` and `steps/27`).
- **Articles / Docs / Technical Benchmarks Fetched**:
  - `https://harrisonsec.com/blog/i-tested-higgsfield-minecraft-prompt-to-build/` (OK — full 8-prompt AI benchmark table & failure findings)
  - `https://harrisonsec.hashnode.dev/generative-ai-builds-shapes-not-games-the-constraint-gap-and-the-architecture-that-closes-it` (OK — architectural synthesis)
  - Plus direct full-excerpt captures from `github.com/1280px/hueblocks`, `feedback.minecraft.net`, `minecraft.net`, `minecraft.wiki`, `planetminecraft.com`, `mcseedmaps.com`, `bilibili.com`, `post.smzdm.com`, `op.style`, and `discord.com/topics` (Builder's Hub).
