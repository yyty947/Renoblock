# Renoblock Craft Guide: Roofs, Skylights & Openings

## 1. Roof Proportions, Orientation & Solid Backing

- **Ridge orientation**: On rectangular footprints, run the primary ridge along the **long axis** so gable ends stay proportionate instead of becoming overly wide, squat triangles.
- **Height ratio**: Aim for roof height around **1/3 to 1/2** of total facade height (flat modern slabs and multi-story towers excepted).
- **Odd vs even frontage**: Odd widths (7, 9, 11) center single doors and sharp gable peaks cleanly; even widths (6, 8, 10) work best with double doors, twin-block flat ridges, or deliberate asymmetry.
- **Zero sky-gap rafters**: Always place solid backing blocks beneath diagonal roof stairs (`ctx.recladAndExtendRoof` or `ctx.distanceFieldRoof`) so corners and ridges never leak diagonal daylight slits.
- **Overhangs outside base bounds**: Call `ctx.expandBounds({ negX, posX, negZ, posZ, posY })` before extending eaves beyond `0..base.size-1`. Never clip eaves abruptly at the bounding box edge.
- **Eave undersides**: Finish the underside of overhanging stairs with inverted stairs, slabs, or beams so upward views from eye level look solid and intentional.

## 2. Respecting Glazed Roof Decks (`skylight_deck`)

- Check `compactSkeleton.stories` for `floorTag: "skylight_deck"` (and `skylightRatio`).
- A story floor that is `>= 40%` glass is typically an intentional glass atrium, observatory deck, or skylight ceiling — **never blindly pave it over with solid planks or stone** unless the user explicitly asked to replace the glass.
- When upgrading framing around a skylight deck, keep the glazing transparent and refine only the perimeter mullions or supporting beams.

## 3. Openings, Interior Clearance & Diagonal Pane Sealing

- **Check interior clearance before recessing**: Before pushing a window or door inward by 1 block, inspect the slice immediately behind the wall (`inspect_space(mode="slice")`). If stairs, beds, chests, or functional stations occupy the 1–2 blocks behind the wall, **do not carve inward** — keep the glass flush and add an outward 1-block trim surround (`ctx.recessedOpening` handles this fallback automatically).
- **Margins around openings**: Keep at least 1 block of solid wall between window/door edges and structural corners, floor lines, or overhanging eaves.
- **Seal 45° diagonal pane gaps**: Thin `glass_pane` blocks placed on an outer diagonal step leave visible vertical slits (`UNSEALED_PANE_DIAGONAL_GAP`). Either place a corner post/pillar at the junction, use full `glass` blocks on diagonal corners, or run panes strictly along orthogonal faces.
- **True interior transparency**: Windows must reveal genuine interior rooms, floor slabs, and practical lamps — never back transparent windows with solid walls of `glowstone` / `sea_lantern` to fake brightness.
- **Door & entrance thresholds**: Keep at least 2-block vertical headroom above doorways and add clean steps or a small landing when the doorway sits above surrounding ground.
