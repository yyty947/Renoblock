# Renoblock Craft Guide: Survival Physics, Locks & Script Discipline

## 1. The 4-Tier Lock System (Physically Enforced)

`materialize()` strictly blocks illegal edits against the topological permission mask — never fight locks; design cleanly around them:

- **`RED` (code 5) — Untouchable**: Containers (`chest`, `barrel`, `shulker_box`, `hopper`, `furnace`, `dispenser`), active redstone components (repeaters, comparators, dust, pistons, observers, rails, lecterns, note blocks), mod blocks, beds/portals/spawners, and user-painted `locked` zones or `strict` bounded landmarks. Never erase or overwrite.
- **`YELLOW` (code 4) — Collision-Equivalent Enclosure Only**: Mob/waterway containment walls, ice-boat tracks, and **villager trading stall walls (`y+1`) & ceilings (`villager_stall_y1`, `villager_stall_ceiling`)**. Only full solid non-hazard swaps that preserve exact collision/enclosure are permitted; never remove barriers, seal trading windows above workstations, or drop ceilings onto villagers.
- **`ORANGE_RESKIN` (code 3) — Inert Solid Reskin Only**: Redstone-conducting support walls, painting/sign backing walls, water-holding solid shells, and movable piston-chain shells. `ctx.swap()` safely reskins these to physics-equivalent full solid blocks (never replacing with slabs, stairs, glass, pumpkins, obsidian, or air).
- **`GREEN` (code 0) / `CUSTOM_STATE` (code 2)**: Freely editable architectural fabric.

## 2. Hard Survival Audit Checks (Zero New Regressions)

Every `script_apply` runs deterministic survival checks (`auditSummary.passed` must be `true`):
1. **26-Adjacency Floating Guard**: Every newly placed block must connect to grounded structure (not floating mid-air).
2. **Vertical Attachment Guard (`UNSUPPORTED_ATTACHMENT`)**: Hanging lanterns, chains, standing torches, carpets, and signs must attach to a sturdy vertical/side face directly — diagonal 26-adjacency is NOT valid support!
3. **Chest Lid & Hanging Entities**: Never place a `redstoneConductor` solid block directly above a chest (blocks opening; slabs/stairs/glass/air are safe). Never remove the backing block behind paintings or item frames, nor obstruct their front face.
4. **Class C Creative-Only & Leaf Decay**: Never place unobtainable blocks (`bedrock`, `barrier`, `spawner`, `command_block`, etc.) in `survival_base` builds. Newly placed `*_leaves` automatically receive `persistent="true"` so they never decay.
5. **Lava Fire Hazard (`LAVA_FIRE_HAZARD`)**: Keep flammable wood, wool, planks, fences, and leaves outside vanilla `LavaFluid.randomTick` ignition range around any lava source/flow (seal lava completely with stone/glass/deepslate).
6. **Villager Stall Integrity (`VILLAGER_STALL_BREACH`)**: Keep villagers breathable (no suffocating solid blocks at head/feet), keep `y+1` enclosure intact, keep workstation trading window clear, and preserve overhead protection.
7. **Passability & Spawn-Proof Lighting**: Preserve walkable interior paths & doorways in `survival_base` builds and eliminate enclosed `blockLight === 0` spawn spots.

## 3. Script Hygiene & Static Linter Pitfalls

`script_apply` runs a millisecond static linter before spawning the worker. Avoid these common mistakes:
- **Export signature**: Always `export function renovate(ctx) { ... }` (synchronous; no `async`, no external `import`/`require`).
- **PRNG calls**: `ctx.rng("salt")` returns a `() => number` function — call `const r = ctx.rng("roof"); if (r() < 0.3)` (never `ctx.rng() < 0.3`, never `Math.random()`).
- **Block state properties**: Read `spec.properties.facing` (NEVER `spec.props.facing`). `ctx.baseAt(x,y,z)` returns `null` on air — always guard `if (!spec) continue;`.
- **Bounded loops**: Ensure loop step direction matches the condition (`i++` with `i <= max`, `i--` with `i >= min`) and avoid `while (true)` without a clear bound (worker hard-kills at 18s).
- **Full-file edits**: Always save the complete runnable `./renoblock_<projectId>.mjs` file. Shrinking a working script by >50% triggers `SCRIPT_TRUNCATED_SHRINK` protection.
- **Modular grouping**: Wrap each logical pass in `ctx.inGroup("category/part", () => { ... })` and verify key groups with `manage_groups(action="trial_revert", groupId=...)` when major structural edits touch shared edges.
