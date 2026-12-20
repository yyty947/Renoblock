# Renoblock Craft Guide: Aesthetics, Proportion & Style Lineage

## 1. Three-Plane Depth & Quiet Negative Space

- **Three readable depth planes**: Separate facades into (1) **Structural frame** (outer pillars, stone plinth, horizontal floor bands/cornices), (2) **Wall body** (recessed 1 block behind the frame), and (3) **Focal detail** (recessed windows/doors, shutters, brackets, chimney). Flat single-plane walls look papery even with rich textures.
- **40%–60% quiet negative space**: Keep at least half of each wall calm and uncluttered. Concentrate ornament on 1–2 focal areas (main entrance, feature window, gable peak, chimney) instead of plastering trapdoors and stairs across every block.
- **Accountable trim**: Every stair, slab, wall, or trapdoor must have an architectural job (sill, lintel, corbel bracket, shutter, eave trim). Remove decorative clutter that exists only to fill empty air.

## 2. Strict 6-Step Renovation Order

Reversing these steps causes cascading rework:
1. **Massing & silhouette**: Verify height/width balance, roof height ratio, and primary vs secondary wings before detailing bricks.
2. **Plinth & roof envelope (overhangs first)**: Ground floating bases with a stone foundation skirt and establish roof pitch + eaves before cutting upper windows.
3. **Structural frame & depth**: Set corner posts, bay columns (prefer odd 3- or 5-block bays for centered windows), and floor stringcourses.
4. **Interior-verified openings**: Confirm interior clearance behind each wall, then recess doors and windows with clean framing.
5. **Zoned palette & clustered texture**: Apply primary/secondary/accent materials in coherent structural zones with subtle seeded clustering.
6. **Practical lighting & subtle grounding**: Hang practical lights, clear dark spots, and blend the immediate entrance threshold into the terrain.

## 3. Preserving Original Style Lineage (`styleDna`)

Always honor the original build's architectural DNA instead of imposing a generic template. Never blanket-ban legitimate materials (e.g., quartz, polished granite/diorite, copper, concrete, terracotta) when they match the build's lineage:

| Build Lineage | Core Soul to Preserve | Cross-Style Pitfalls to Avoid |
|---|---|---|
| **Survival Starter / Classic Wood-Stone** | Compact footprint, recognizable outline, approachable wood + stone palette, sentimental landmarks (porch, tree, shed) | Inflating a starter hut into a mansion; smothering every wall in heavy grime or identical spruce trapdoors |
| **Medieval / Rural Timber-Frame** | Heavy stone plinth supporting lighter upper walls, projecting dark timber frame, pitched overhanging roof & chimney, bracketed overhangs | Unsupported floating 2nd-floor overhangs; flush pillars & walls; replacing pitched roofs with flat modern slabs |
| **Modern / Minimalist (Concrete, Quartz, Glass)** | Crisp 90° edges, cantilevered thin roof slabs, clean asymmetric volumes, large glazing, restrained neutral + wood accents | Adding 45° medieval gables, mossy rubble weathering on clean white walls, or rustic wooden shutters on glass facades |
| **East Asian Traditional** | Clear 3-tier hierarchy (raised stone podium, column-beam frame, deep sweeping eaves), centered main bay, gently curving roof & upturned corners, calm courtyard walls | Rustic European shutters/flowerboxes on white plaster walls; noisy mottled stains across plaster; dropping the stone podium |
| **Monumental Keep / Landmark** | Dominant skyline hierarchy (main keep > corner towers > curtain wall), rhythmic buttresses breaking long walls, human-scale entrance, cliff-anchored base | Detailing one corner before fixing overall silhouette; featureless 40-block flat walls; giant oversized player doors |

## 4. Five Stop-Editing Criteria & Back/Underside Discipline

1. **Squint test at 20–30 blocks**: Roof, wall body, structural frame, and openings read clearly without turning into visual static.
2. **No vanilla-daylight mess**: Up close without shaders, material transitions look intentional rather than noisy.
3. **Inspect the back and undersides**: Always check back/side elevations and eave undersides via `render_view` — unskinned rear patches (`UNSKINNED_EXTERIOR_PATCH`), exposed stair backs, and unlit rear alcoves are the #1 giveaway of rushed renovations.
4. **Recognizable home**: The owner immediately recognizes their original build, elevated cleanly.
5. **Modular rollback**: Keep each visual layer in its own `ctx.inGroup(...)` so any bold ornament can be toggled off independently.
