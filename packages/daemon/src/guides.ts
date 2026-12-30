import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type GuideTopic =
  | "aesthetics"
  | "roof_and_openings"
  | "palette_and_light"
  | "survival_rules"
  | "anti_ai_slop"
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

> 所有签名与 \`packages/core/src/script-ctx.ts\` 100% 实码对齐；支持可选第 2 参 \`(ctx, { makeBlockState })\`。必须**具名同步导出** \`export function renovate(ctx)\`，禁用 \`async\`、静态 \`import\`/\`require\` 与 \`Math.random()\`（\`Math.random\` 会触发检查告警并破坏确定性；隔离进程默认硬超时 **18 秒**；前稿有效行数 ≥20 且本次缩水 >50% 会触发 \`SCRIPT_TRUNCATED_SHRINK\`）。

## 1. 坐标、外扩与确定性随机
- \`ctx.base.size\`：原蓝图尺寸 \`{ x, y, z }\`；所有脚本坐标永远锚定原底座 \`0..size-1\`（允许负坐标，导出自动裁剪多余空气）。
- \`ctx.expandBounds({ negX?, posX?, negY?, posY?, negZ?, posZ? }, { allowLargeExpand?: boolean }?) -> Bounds3\`
  - 默认水平/\`negY\` 上限 **8** 格；\`allowLargeExpand: true\` 解锁至 **48** 格；\`posY\` 上限 **96** 格；总体积硬熔断 **2,000,000** 格（抛 \`RangeError\`）；若项目设 \`maxExpandBlocks\` 会按项目上限钳制。
- \`ctx.getBounds() -> Bounds3\` · \`ctx.inBounds(x, y, z)\` · \`ctx.inBaseBounds(x, y, z)\`
- \`ctx.rng(salt: number | string) -> () => number\`：**返回函数！** 必须写 \`const r = ctx.rng("roof"); if (r() < 0.3)\`，严禁 \`ctx.rng() < 0.3\`。
- \`ctx.noise3D(x, y, z, scale = 0.25) -> number\`（0..1 确定性 3D 团簇噪声）。

## 2. 只读查询与安全中层原语（推荐优先使用，消灭重复样板代码）
- \`ctx.baseAt(x, y, z)\` / \`ctx.currentAt(x, y, z)\` -> \`BlockStateSpec | null\`（**空气/越界返 \`null\`**，属性在 **\`.properties\`**，严禁写 \`.props\`！）。
- \`ctx.lockAt(x, y, z)\` -> \`{ code: number, reason?: string }\`（\`0=GREEN, 1=READONLY, 2=CUSTOM_STATE, 3=ORANGE_RESKIN, 4=YELLOW, 5=RED\`；未知覆盖 \`UNSET\`/\`SKIP\` 返回 \`READONLY\`）。
- \`ctx.isGreen(x, y, z)\`（含 \`CUSTOM_STATE\`） · \`ctx.isReskinnable(x, y, z)\` · \`ctx.exposedFaces(x, y, z) -> number (0..6)\`
- **\`ctx.isAir(x, y, z)\`**：对 \`UNSET\`/\`SKIP\` 未知区返回 **\`false\`**；**切勿把越界或未知区当成可写空气，判空前务必先用 \`ctx.inBounds(x, y, z)\` 判界！**
- \`ctx.surfaceY(x, z)\`（列最高非空气 Y） · \`ctx.naturalSurfaceY(x, z, maxY?, minY?)\`（按底稿自然材质白名单扫描，石质屋顶亦可能命中，空返 \`-1\`）
- **\`ctx.protectBlocks(blockIds: string[])\`**：脚本级软锁，一键保护无 NBT 功能块（如 \`crafting_table\`、\`bookshelf\`），配 \`ctx.isProtectedBlock(x, y, z)\`。
- **\`ctx.isChestLid(x, y, z)\`**（判断下方是否为箱/潜影盒） · **\`ctx.isNearLava(x, y, z)\`**（精确岩浆点火包络检测） · \`ctx.hasLockedNeighbor(x, y, z, rx=1, ry=1, rz=1)\`
- \`ctx.findBlocks(bounds, maskFn, limit = 4096) -> Vec3[]\`

## 3. 分组、原子写入与连接态结算
- \`ctx.inGroup(groupId: string, fn: () => void)\`：按部位分组（如 \`"walls/reclad"\`），\`projects(overview)\` 在源脚本含字面分组时自动索引每组行号便于定点续改。严禁跨组反复改写同一坐标制造顺序冲突。
- **\`ctx.safeSet(x, y, z, targetOrWeighted, extraProps?, { writePolicy?, allowReskin?, scale? }?) -> boolean\`**：
  - 锁感知安全写：遇 \`protectBlocks\`、\`RED\`、不可换皮 \`YELLOW\`/\`READONLY\`、越界或写入策略不符时返回 \`false\`，并**精确计入 \`preSkippedCount\` / \`blockedOpsCount\`（拒绝明细进入 \`allRequestedPromisesMet\`，绝不静默过检）**；\`GREEN\` 走 \`set/swap\`；\`ORANGE_RESKIN\` 与同态 \`YELLOW\` 自动走 \`swap\`。
- **\`ctx.placeAttached(x, y, z, blockId, props?, writePolicy = "air_only") -> boolean\`**：
  - 落块前按当时支撑面自动校验（吊灯/铁链查 \`y+1\`；立灯/火把/地毯查 \`y-1\`；墙挂按 \`facing\` 查背墙）；若后续步骤拆除了该支撑面仍会触发审计失败。
- \`ctx.set(x, y, z, specOrId, props?, writePolicy = "green_replace", expectedBlockId?) -> boolean\`：
  - 按当前版本物理表严格校验方块 ID 与属性键/值，**虚构方块 ID 或非法状态立即拒绝**（返回 \`false\`、保留原底座并计入 \`invalidBlockStateCount\`）；新放 \`*_leaves\` 自动补 \`persistent: "true"\`；写入任意空气 ID 统一走清除语义（空对空为零变化）。
- \`ctx.clear(x, y, z) -> boolean\`（删除绿灯块；**没有 \`ctx.erase\`**！）。
- \`ctx.swap(x, y, z, targetOrWeighted, extraProps?, writePolicy = "green_replace", scale = 0.28) -> boolean\`
  - 按目标方块合法属性键过滤保留兼容状态（\`facing/half/shape/axis/type/open/hinge/waterlogged\`），支持 GREEN / ORANGE_RESKIN / 同态 YELLOW。
- **自动连接态结算**：在 \`materialize()\` 落地阶段会自动执行 \`settleIndirectConnections\` 结算玻璃板/铁栏/石墙/栅栏连接态与楼梯转角（含纵向墙柱传播与风险分支暂停），无需手写连接态；**\`export_delivery\` 直接导出已验真的落地结果并执行落盘回读核验**（不再在导出时二次重算）。
- **原子双格原语**：\`ctx.setDoor(x, y, z, blockId, facing, hinge = "left", open = false)\` 与 \`ctx.setBed(x, y, z, blockId, facing)\` 均为**原子预检写入**——动笔前同时检查上下两格（门）或头尾两格（床），任一格受阻则双格都不写入，杜绝半扇门/半张床！
- \`ctx.copyState(srcX, srcY, srcZ, dstX, dstY, dstZ, { fromBase?, writePolicy?, overrideProps? }?) -> boolean\`
- \`ctx.pick(x, y, z, entries: { blockId, weight, props? }[], scale = 0.28) -> { blockId, props? }\`（仅此处返回项使用 \`.props\`）。
- \`ctx.fill(bounds, patOrId, maskFn?, writePolicy?)\`

## 4. 楼梯与活板门朝向 4 行速查
- 楼梯 \`facing\` 永远指**高背/靠墙侧**：南坡屋顶=\`north\`、北坡=\`south\`、东坡=\`west\`、西坡=\`east\`；
- 外墙倒楼梯牛腿（\`half: "top"\`）：贴南墙外侧=\`north\`、贴北墙外侧=\`south\`、贴东墙外侧=\`west\`、贴西墙外侧=\`east\`；
- 外墙竖贴活板门百叶：\`open: "true"\` 且 \`facing\` 朝**墙外**；墙挂告示牌/火把背墙在 \`anchor - facing\`（仍须服从实际支撑审计）。

## 5. 可选掩码（\`ctx.mask.*\`）、图案（\`ctx.pat.*\`）与高层原语
- \`ctx.mask.{onlyGreen, reskinnable, exposed, block, baseBlock, family, colorNear, connectedFrom, belowRoof, and, or, not}\`
- \`ctx.pat.{solid, preserve, familySwap, cluster, paletteMatch, autoshade}\`
- \`ctx.preserveReplace(bounds, fromBlockIds, pattern, { exposedOnly?, writePolicy?, exclude?, matchAgainst?, includeReskinnable? }?)\`
- \`ctx.planarFrameAndBand\` · \`ctx.recessedOpening\` · \`ctx.recladAndExtendRoof\` · \`ctx.distanceFieldRoof\`
- \`ctx.onFacade(bounds, facing, (f) => ...)\`（\`u\` 左→右，\`v\` 下→上，\`d>0\` 朝外）
- \`ctx.withSymmetry(pivot, { mirrorX?, mirrorZ? }, (symSet, symClear) => ...)\` · \`ctx.withFrame\` · \`ctx.cloneRegion\` · \`ctx.stackRegion\` · \`ctx.moveRegion\`
- \`ctx.geo.{line3D, arch3D, bezier3D, catenary}\` · \`ctx.autoSpawnProofLight(bounds, { maxLanterns?, lanternBlock? }?)\`（仅返回最后一次非空的 \`lightDiag\`）。

## 6. 外部计算差分、剖切模式、两阶段预览与分组协同
- **脱敏工区、纯只读对照与外部差分**：面对超大体量或需外部脚本算图时，先调 \`inspect_space(mode="export_workspace")\` 导出不含告示牌/书本/物品自定义名原文的脱敏本地工区；外部算好后经 \`script_apply(patchPath)\` 提交分组差分 \`GroupedPatchArtifact\`。注意 \`script_apply(candidateLitematicPath)\` 通过后会推进当前工程迭代，**纯只读整稿比对请改用 \`inspect_space(mode="compare_candidate")\`**！示范迁移先调 \`inspect_space(mode="exemplar_preview")\`，实景手改续接先调 \`inspect_space(mode="reconcile_live")\`；在 \`point\`/\`query\` 传 \`includeText: true\` 需玩家先开启全局读字开关。
- **剖切模式切换**：\`render_view\` 剖切默认开启实心剖面封口；如需透视山体内部、密闭室或地下红石，传 **\`spectatorCut: true\`** 启用 MC 旁观者背面剔除（\`views[]\` 项内可逐图设置，勿传内部参数 \`capCutFaces\`）。
- **分组状态与回退验证**：\`manage_groups\` 严格区分临时预览隐藏（\`decision: "temporarily_hidden"\`，**同样不纳入当次导出**）与玩家专属永久否决/延后/恢复（\`permanently_rejected\` / \`deferred\` / \`permanentReject\` / \`restoreRejected\`，AI 不可越权修改）；\`trial_revert\` / \`trial_revert_all\` 同步核对保留组依赖闭包与写入承诺（\`remainingPromisesMet\`）。
`;

const TOPIC_FILE_MAP: Readonly<Record<Exclude<GuideTopic, "api_cheatsheet" | "all">, string>> = {
  aesthetics: "aesthetics.md",
  roof_and_openings: "roof_and_openings.md",
  palette_and_light: "palette_and_light.md",
  survival_rules: "survival_rules.md",
  anti_ai_slop: "anti_ai_slop.md",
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
      if (!fs.existsSync(p)) {
        throw new Error(`Guide topic "${key}" file not found at ${p}`);
      }
      sections.push(fs.readFileSync(p, "utf8").trim());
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
