import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type GuideTopic =
  | "aesthetics"
  | "roof_and_openings"
  | "palette_and_light"
  | "survival_rules"
  | "api_cheatsheet"
  | "all";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Resolves `skills/renoblock` in both monorepo dev layout and bundled npm package layout. */
export function resolveSkillsRootDir(): string {
  const candidates = [
    path.resolve(THIS_DIR, "..", "skills", "renoblock"),
    path.resolve(THIS_DIR, "..", "..", "..", "skills", "renoblock"),
    path.resolve(process.cwd(), "skills", "renoblock"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "SKILL.md"))) return dir;
  }
  return candidates[1]!;
}

const API_CHEATSHEET_MD = `# Renoblock Script API Quick Cheatsheet (\`export function renovate(ctx)\`)

- **Coordinates**: Always anchored to original \`baseIr\` \`0..size-1\`. Call \`ctx.expandBounds({ negX, posX, negZ, posZ, negY, posY })\` before placing overhangs or roofs outside \`0..size-1\` (negative coords allowed; export auto-trims unused air).
- **Determinism**: NEVER use \`Math.random()\`. Use \`const r = ctx.rng("salt"); r()\` (note: \`ctx.rng("salt")\` returns a function, NEVER compare \`ctx.rng() < 0.5\`) or \`ctx.noise3D(x, y, z, scale)\`.
- **Read queries**:
  - \`ctx.baseAt(x, y, z)\` / \`ctx.currentAt(x, y, z)\` -> \`BlockStateSpec | null\` (air returns \`null\`; state properties live on \`.properties\`, NEVER \`.props\`!).
  - \`ctx.lockAt(x, y, z)\` -> \`{ code: number, reason?: string }\` (\`0=GREEN, 3=ORANGE_RESKIN, 4=YELLOW, 5=RED\`).
  - \`ctx.isGreen(x, y, z)\`, \`ctx.isReskinnable(x, y, z)\`, \`ctx.isAir(x, y, z)\`, \`ctx.exposedFaces(x, y, z)\` (returns \`number\` 0..6).
- **Grouping & atomic writes**:
  - \`ctx.inGroup("roof/reclad", () => { ... })\` — separate major parts (walls, roof, windows, trim, lighting, yard) so the user can toggle or revert any group independently!
  - \`ctx.set(x, y, z, blockId, props?, writePolicy?)\` (\`"green_replace" | "air_only" | "replace_matching"\`).
  - \`ctx.swap(x, y, z, targetOrWeighted, extraProps?, writePolicy?, scale?)\` — schema-safe state-preserving swap across GREEN / ORANGE_RESKIN / YELLOW collision-equivalent locks.
  - \`ctx.copyState(srcX, srcY, srcZ, dstX, dstY, dstZ, { writePolicy?, mirrorX?, rotY? }?)\` — copy exact block state & properties cleanly.
  - \`ctx.erase(x, y, z)\`, \`ctx.setDoor(x, y, z, doorId, facing, hinge?)\`, \`ctx.setBed(x, y, z, bedId, facing)\`.
- **Selection & Palette Wing**:
  - \`ctx.pick(x, y, z, [{ blockId, weight, props? }, ...], scale?)\` (here entry \`p.props\` is valid!).
  - \`ctx.preserveReplace(bounds, fromMatch, targetOrWeighted, opts?)\` (supports \`autoshade\`, \`preserveProperties\`, \`onlyExposed\`, \`writePolicy\`).
  - \`ctx.family(blockId, targetMaterial)\`, \`ctx.colorNear(blockId, candidates, maxDist?)\`, \`ctx.paletteMatch(x, y, z, ...)\`, \`ctx.connectedFrom(start, opts)\`, \`ctx.belowRoof(bounds)\`.
- **Spatial Remodeling Wing**:
  - \`ctx.planarFrameAndBand(bounds, opts)\`, \`ctx.recessedOpening(bounds, facing, opts)\`, \`ctx.recladAndExtendRoof(bounds, opts)\`, \`ctx.distanceFieldRoof(mask, opts)\`.
  - \`ctx.onFacade(bounds, facing, (f) => { ... })\`, \`ctx.withSymmetry(axis, center, fn)\`, \`ctx.cloneRegion / stackRegion / moveRegion\`.
  - \`ctx.geo.line3D / arch3D / bezier3D / catenary\` -> \`Vec3[]\`.
  - \`ctx.autoSpawnProofLight(bounds, opts?)\` — safely hangs lanterns under sturdy ceilings to clear dark spots without blocking headroom.
- **File workflow**: Edit \`./renoblock_<projectId>.mjs\` in your workspace with native file tools, then call \`script_apply({ projectId, expectedRevision, scriptPath })\`. Always keep the full runnable file (never write partial snippets).
`;

const TOPIC_FILE_MAP: Readonly<Record<Exclude<GuideTopic, "api_cheatsheet" | "all">, string>> = {
  aesthetics: "aesthetics.md",
  roof_and_openings: "roof_and_openings.md",
  palette_and_light: "palette_and_light.md",
  survival_rules: "survival_rules.md",
};

export function loadGuideContent(topic: GuideTopic): {
  readonly topic: GuideTopic;
  readonly sourcePath?: string;
  readonly content: string;
} {
  if (topic === "api_cheatsheet") {
    return { topic, content: API_CHEATSHEET_MD };
  }
  const skillsRoot = resolveSkillsRootDir();
  const refsDir = path.join(skillsRoot, "references");

  if (topic === "all") {
    const sections: string[] = [API_CHEATSHEET_MD];
    for (const [key, filename] of Object.entries(TOPIC_FILE_MAP)) {
      const p = path.join(refsDir, filename);
      if (fs.existsSync(p)) {
        sections.push(fs.readFileSync(p, "utf8").trim());
      } else {
        sections.push(`# ${key}\n(Guide file not found at ${p})`);
      }
    }
    return { topic, sourcePath: refsDir, content: sections.join("\n\n---\n\n") };
  }

  const filename = TOPIC_FILE_MAP[topic];
  const filePath = path.join(refsDir, filename);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Guide topic "${topic}" file not found at ${filePath}`);
  }
  return {
    topic,
    sourcePath: filePath,
    content: fs.readFileSync(filePath, "utf8"),
  };
}
