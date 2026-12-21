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

const API_CHEATSHEET_MD = `# Renoblock 脚本 API 精确速查表（\`export function renovate(ctx)\`）

> 所有签名与 \`packages/core/src/script-ctx.ts\` 100% 实码对齐；支持可选第 2 参 \`(ctx, { makeBlockState })\`，必须**具名同步导出** \`export function renovate(ctx)\`。

## 1. 坐标、外扩与确定性随机
- \`ctx.base.size\`：原蓝图尺寸 \`{ x, y, z }\`；所有脚本坐标永远锚定原底座 \`0..size-1\`（允许负坐标，导出自动裁剪多余空气）。
- \`ctx.expandBounds({ negX?, posX?, negY?, posY?, negZ?, posZ? }, { allowLargeExpand?: boolean }?) -> Bounds3\`
  - 默认水平/\`negY\` 上限 **8** 格；\`allowLargeExpand: true\` 解锁至 **48** 格；\`posY\` 上限 **96** 格；总体积硬熔断 **2,000,000** 格（超限抛 \`RangeError\`）；若项目设了 \`maxExpandBlocks\` 会按该项目上限钳制。
- \`ctx.getBounds() -> Bounds3\` · \`ctx.inBounds(x, y, z)\` · \`ctx.inBaseBounds(x, y, z)\`
- \`ctx.rng(salt: number | string) -> () => number\`：**返回函数！** 必须写 \`const r = ctx.rng("roof"); if (r() < 0.3)\`，严禁 \`ctx.rng() < 0.3\` 或 \`Math.random()\`。
- \`ctx.noise3D(x, y, z, scale = 0.25) -> number\`（0..1 确定性 3D 团簇噪声）。

## 2. 只读查询（高频易错返回类型已标出）
- \`ctx.baseAt(x, y, z) -> BlockStateSpec | null\` / \`ctx.currentAt(x, y, z) -> BlockStateSpec | null\`
  - **空气或越界返回 \`null\`**；非空对象字段为 \`{ blockId, properties, stateStr }\`（属性在 **\`.properties\`**，严禁写 \`.props\`！）。
- \`ctx.lockAt(x, y, z) -> { code: number, reason?: string }\`（\`0=GREEN, 1=READONLY, 2=CUSTOM_STATE, 3=ORANGE_RESKIN, 4=YELLOW, 5=RED\`）。
- \`ctx.isGreen(x, y, z)\` · \`ctx.isReskinnable(x, y, z)\` · \`ctx.isAir(x, y, z)\` · \`ctx.surfaceY(x, z)\`（空列返 \`-1\`）。
- \`ctx.exposedFaces(x, y, z) -> number\`（返回暴露面数 \`0..6\`，不是数组！）。
- \`ctx.hasLockedNeighbor(x, y, z, rx = 1, ry = 1, rz = 1) -> boolean\`
- \`ctx.findBlocks(bounds, maskFn, limit = 256) -> Vec3[]\`

## 3. 分组与原子写入
- \`ctx.inGroup(groupId: string, fn: () => void)\`：按部位分组（如 \`"walls/reclad"\`、\`"roof/eaves"\`），支持独立开关与 \`trial_revert\`。
- \`ctx.set(x, y, z, specOrId, props?, writePolicy = "green_replace", expectedBlockId?) -> boolean\`
  - \`writePolicy\`: \`"green_replace" | "air_only" | "replace_matching"\`；新放 \`*_leaves\` 自动补 \`persistent: "true"\`。
- \`ctx.clear(x, y, z) -> boolean\`：删除单个绿灯方块（**没有 \`ctx.erase\`**！）。
- \`ctx.swap(x, y, z, targetOrWeighted, extraProps?, writePolicy = "green_replace", scale = 0.28) -> boolean\`
  - 保状态安全换皮（保留合法的 \`facing/half/shape/axis/type/open/hinge/waterlogged\`），支持 GREEN / ORANGE_RESKIN / YELLOW 同态锁。
- \`ctx.copyState(srcX, srcY, srcZ, dstX, dstY, dstZ, opts?: { fromBase?: boolean, writePolicy?: WritePolicy, overrideProps?: BlockProperties }) -> boolean\`
  - 精确复制方块及属性（如需旋转或镜像，请用 \`cloneRegion\` 或 \`withSymmetry\`）。
- \`ctx.pick(x, y, z, entries: { blockId, weight, props? }[], scale = 0.28) -> { blockId, props? }\`（仅此处返回项使用 \`.props\`）。
- \`ctx.setDoor(x, y, z, blockId, facing, hinge = "left", open = false) -> boolean\`
- \`ctx.setBed(x, y, z, blockId, facing) -> boolean\`（床脚在 \`x,y,z\`，床头沿 \`facing\` +1）。
- \`ctx.fill(bounds, patOrId, maskFn?, writePolicy = "green_replace") -> number\`

## 4. 掩码（\`ctx.mask.*\`）与图案（\`ctx.pat.*\`）
- **掩码 \`ctx.mask\`**（均返回 \`MaskFn\`，不在 \`ctx\` 顶层！）：
  - \`onlyGreen()\` · \`reskinnable()\` · \`exposed(minFaces = 1)\`
  - \`block(ids)\` · \`baseBlock(ids)\` · \`family(materialKey)\` · \`colorNear(targetBlockId, maxDist = 0.14)\`
  - \`connectedFrom(startPos, opts?: { maxSteps?, matchMask?, includeDiagonals? })\` · \`belowRoof(bounds)\`
  - 组合：\`and(...masks)\` · \`or(...masks)\` · \`not(mask)\`
- **图案 \`ctx.pat\`**（均返回 \`BlockPattern\`，不在 \`ctx\` 顶层！）：
  - \`solid(blockId, props?)\` · \`preserve(blockId, extraProps?)\` · \`familySwap(targetMaterial, preserveProps = true)\`
  - \`cluster(entries: { blockId, weight, props? }[], scale = 0.28)\` · \`paletteMatch(targetFamily, opts?: { jitter?, scale? })\`
  - \`autoshade(yMin, yMax, darkToLightIds: string[], noiseStrength = 0.14)\`

## 5. 高层结构原语、局部坐标帧与曲线采样
- \`ctx.preserveReplace(bounds, fromBlockIds: string[], pattern: BlockPattern, opts?: { exposedOnly?, writePolicy?, exclude?, matchAgainst?: "current"|"base", includeReskinnable? }) -> number\`
- \`ctx.planarFrameAndBand(bounds, { pillarBlock?, bandYLevels?, bandBlock?, writePolicy?, exclude? }) -> number\`
- \`ctx.recessedOpening(openingBounds, facing, { glassBlock?, sillStairBlock?, lintelSlabBlock? }) -> { mode: "recessed"|"outward_frame", changed: number }\`
- \`ctx.recladAndExtendRoof(roofBounds, { fromRoofBlocks, bodyPattern, slabPattern?, trimStairBlock?, trimPattern?, backingBlock?, extendEaves?: boolean, exclude? }) -> number\`
- \`ctx.distanceFieldRoof(footprintBounds, baseY, { stairBlock, backingBlock, ridgeSlabBlock?, maxHeight? }) -> number\`
- \`ctx.onFacade(bounds, facing, (f) => { ... })\`：
  - \`u = 0..f.width-1\`（从外面向墙左→右），\`v = 0..f.height-1\`（从 \`bounds.min.y\` 向上），\`d = 0\` 墙面 / \`d > 0\` 朝外 / \`d < 0\` 朝内；
  - \`f\` 提供 \`{ width, height, toWorld, at, baseAt, dir("out"|"in"|"left"|"right"), set, swap, clear }\`。
- \`ctx.withSymmetry(pivot: { x?, z? }, opts: { mirrorX?, mirrorZ? }, (symSet, symClear) => void)\`（自动按 D4 翻转手性与朝向）。
- \`ctx.withFrame(origin, boxSize, d4: { rotY: 0|90|180|270, mirrorX: boolean }, (localSet) => void)\`
- \`ctx.cloneRegion(srcBounds, dstMin, d4?, opts?: { skipAir?, writePolicy?, maskFn? }) -> number\`
- \`ctx.stackRegion(srcBounds, stepVec, count, opts?) -> number\` · \`ctx.moveRegion(srcBounds, deltaVec, opts?) -> number\`
- \`ctx.geo.{ line3D(a, b), arch3D(a, b, apexHeight, steps?), bezier3D(p0, p1, p2, p3?, steps?), catenary(a, b, sag, steps?) } -> Vec3[]\`
- \`ctx.autoSpawnProofLight(bounds, { maxLanterns = 8, lanternBlock = "minecraft:lantern" }?) -> number\`（仅扫 \`0..base.size-1\`，结果见 \`ctx.lastLightDiag\`）。

## 6. 工作区文件编辑纪律
- 用宿主原生文件工具编辑当前工作区 \`./renoblock_<projectId>.mjs\`，始终保留完整可运行代码，然后传 \`scriptPath\` 调用 \`script_apply\`；每次执行后查看 \`diff.totalChangedVoxels\`、\`ctx.blockedOpsCount\` 与 \`ctx.expandWarnings\`。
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
        sections.push(`# ${key}\n(未找到技法卡文件：${p})`);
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
