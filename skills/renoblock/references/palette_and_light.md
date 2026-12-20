# Renoblock Craft Guide: Palette, Texture & Practical Lighting

## 1. Dual-Axis Contrast (Lightness + Hue Separation)

- **Separate major masses clearly**: A build reads cleanly when its **foundation/plinth**, **wall body**, **structural frame/trim**, and **roof** differ distinctly in **lightness** (dark-to-light value) and/or **hue** (warm wood vs cool slate/stone/copper).
- **Avoid low-contrast mud**: Blending five mid-gray stones across both walls and roof makes the entire silhouette flatten out from a distance. Anchor one clear value contrast (e.g., dark deepslate/spruce roof over lighter stone/plaster/oak walls, or crisp dark framing against bright concrete/quartz).

## 2. The 60 / 30 / 10 Budget & Natural Clustering

- **Material budget**:
  - **~60% Primary field**: Calm dominant wall or roof family (1 main block + 1–2 subtle close-value variants).
  - **~30% Secondary structural mass**: Contrasting roof, plinth, or timber frame.
  - **~10% Focal accents**: Trim, shutters, oxidized copper highlights, flower boxes, lanterns.
- **Clustered variation, never random static**: Use low-frequency seeded 3D noise (`ctx.noise3D(x, y, z, 0.22)` via `ctx.pick` or `ctx.preserveReplace({ autoshade: true })`) so weathering and subtle brick swaps form organic patches rather than per-voxel checkerboard static ("block vomit").
- **Avoid "layer-cake" stripes**: Do not paint rigid uniform horizontal bands purely by `y` coordinate. Ground weathering should hug plinths, damp corners, and under-eave shadow lines organically.

## 3. Survival Obtainability & Recycle-First Discipline

- **Respect `survivalFilter`**: When `survivalFilter.enabled` is true, match the user's progress tier (`early`, `mid_nether`, `late_end`) and **never place any block listed in `bannedBlockIds`** (audit rejects banned blocks as errors).
- **Recycle-First anchors**: Keep existing high-volume base materials as `recycledAnchors` where they look good, and spend new materials on high-impact `contrastTrimBlocks` (roof edges, frames, sills).
- **Zero-cost in-place tool upgrades**: In survival builds, stripping existing logs (`*_log` -> `stripped_*_log`), waxing copper (`copper` -> `waxed_*`), and converting dirt/grass to `dirt_path` save massive demolition work and are tracked cleanly in the BOM.

## 4. Custom Resource-Pack Awareness

- When a project loads custom resource packs, inspect `packVisualDrifts` in the overview and call `inspect_space(mode="pack_blocks", blockIds=[...])` for any high-drift candidate blocks.
- A block that looks subtle in vanilla (e.g., polished granite or acacia planks) can be completely recolored in a custom pack — always verify against the actual pack comparison sheet before committing a palette.

## 5. Practical Lighting & Spawn-Proof Coverage

- **Target zero enclosed dark spots**: In Minecraft 1.18–26.x, hostile mobs spawn on full solid blocks where `blockLight === 0`.
- **Inspect night view**: Run `render_view({ projectId, nightOverview: true })` (or `script_apply(..., nightPanel4: true)`) to check warm lighting balance and red/amber dark-spot markers.
- **Practical fixtures**: Prefer believable hanging lanterns (`hanging="true"` under sturdy ceiling blocks), wall sconces, recessed cove lights behind trapdoors/slabs, and courtyard path lanterns — avoid spamming bare floor torches across finished interiors.
- **Safe helper**: `ctx.autoSpawnProofLight(bounds)` places hanging lanterns only under sturdy ceilings with clear headroom and skips locked slots.
