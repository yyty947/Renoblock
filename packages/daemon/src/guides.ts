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

> 所有签名与 \`packages/core/src/script-ctx.ts\` 100% 实码对齐；支持可选第 2 参 \`(ctx, { makeBlockState })\`。必须**具名同步导出** \`export function renovate(ctx)\`，禁用 \`async\`、静态 \`import\`/\`require\` 与 \`Math.random()\`（\`Math.random\` 会触发检查告警并破坏确定性；隔离进程默认硬超时 **18 秒**；纯换行格式化不误拦，但实质性大段删减保留组/净结果仍触发 \`SCRIPT_TRUNCATED_SHRINK\`）。

## 1. 坐标、外扩与确定性随机
- \`ctx.base.size\`：原蓝图尺寸 \`{ x, y, z }\`；所有脚本坐标永远锚定原底座 \`0..size-1\`（允许负坐标，导出自动裁剪多余空气）。
- \`ctx.expandBounds({ negX?, posX?, negY?, posY?, negZ?, posZ? }, { allowLargeExpand?: boolean }?) -> Bounds3\`
  - 默认水平/\`negY\` 上限 **8** 格；\`allowLargeExpand: true\` 解锁至 **48** 格；\`posY\` 上限 **96** 格；总体积硬熔断 **2,000,000** 格（抛 \`RangeError\`）；若项目设 \`maxExpandBlocks\` 会按项目上限钳制。
- \`ctx.getBounds() -> Bounds3\` · \`ctx.inBounds(x, y, z)\` · \`ctx.inBaseBounds(x, y, z)\`
- \`ctx.rng(salt: number | string) -> () => number\`：**返回函数！** 必须写 \`const r = ctx.rng("roof"); if (r() < 0.3)\`，严禁 \`ctx.rng() < 0.3\`。
- \`ctx.noise3D(x, y, z, scale = 0.25) -> number\`（0..1 确定性 3D 团簇噪声）。

## 2. 四档锁 × 操作兼容性矩阵与无副作用预查

| 锁等级（代码） | \`clear\` | 允许写入 / 换皮边界 | 典型场景与特别约束 |
|---|---|---|---|
| **\`RED\`（\`5\`）**（含 \`READONLY\` \`1\`） | 禁 | 禁止任何修改与换皮 | 容器、红石核心、活跃轨道端口、农田作物、实体格、玩家硬锁、\`UNSET\` 未知区；装饰性红石仅限**玩家本人**在工作台/\`renoblock player\` 启用区域 \`unlockDecorativeRedstone\`（MCP 禁止修改） |
| **\`YELLOW\`（\`4\`）** | 禁 | 仅允许**受保护用途对应的同态/兼容写入** | \`qc_stair_reskin\`/活塞楼梯须同朝向形状含水；挡水木门须同态；村民摊位/围栏仅同碰撞换皮；箱盖允许非导电不阻盖候选、空耕地允许补种匹配作物；等形水边/双半砖/同照度光源仅放行已核验换材对；功能水体/冰道/爬线空位禁破坏 |
| **\`ORANGE_RESKIN\`（\`3\`）** | 禁 | 仅允许**原地等物理实心换皮** | 惰性实心导电整块↔惰性实心导电整块（防水壳另许整块玻璃↔整块玻璃）；\`piston_push_chain_movable\` 仅许 MC \`NORMAL\` 可推惰性实心块（禁黑曜石/带釉陶瓦/重力块/方块实体/瓜类/黏液蜂蜜） |
| **\`GREEN\`（\`0\`）**（含 \`CUSTOM_STATE\` \`2\`） | 允许 | 自由 \`set\` / \`swap\` / \`clear\` | 仍须满足版本白名单、合法属性、禁用材与审计物理；\`CUSTOM_STATE\` 仅防自动重算覆写含水/常驻树叶状态 |

- **无副作用写前预查（先查后写）**：对锁格或特定候选材拿不准时，优先调用 **\`ctx.canSet\` / \`ctx.probeSet\`** 做纯只读预查——提前返回是否放行、拒绝原因与状态检查结果，**绝不落笔且不计入 \`blockedOpsCount\` / \`preSkippedCount\`**，防止试探失败拉爆 \`allRequestedPromisesMet\`！

## 3. 只读查询与安全检测辅助
- \`ctx.baseAt(x, y, z)\` / \`ctx.currentAt(x, y, z)\` -> \`BlockStateSpec | null\`（**空气/越界返 \`null\`**，属性在 **\`.properties\`**，严禁写 \`.props\`！）。
- \`ctx.lockAt(x, y, z)\` -> \`{ code: number, reason?: string }\`（\`0=GREEN, 1=READONLY, 2=CUSTOM_STATE, 3=ORANGE_RESKIN, 4=YELLOW, 5=RED\`；未知覆盖 \`UNSET\`/\`SKIP\` 返回 \`READONLY\`）。
- \`ctx.isGreen(x, y, z)\`（含 \`CUSTOM_STATE\`） · \`ctx.isReskinnable(x, y, z)\` · \`ctx.exposedFaces(x, y, z) -> number (0..6)\`
- **\`ctx.isAir(x, y, z)\`**：对 \`UNSET\`/\`SKIP\` 未知覆盖区与越界一律返回 **\`false\`**；**切勿把未知区当可写空气，判空前务必先用 \`ctx.inBounds(x, y, z)\` 判界！**
- \`ctx.surfaceY(x, z)\`（列最高非空气 Y） · \`ctx.naturalSurfaceY(x, z, maxY?, minY?)\`（按底稿自然材质白名单扫描，石质屋顶亦可能命中，空返 \`-1\`）
- **\`ctx.protectBlocks(blockIds: string[])\`**：脚本级软锁，一键保护无 NBT 功能块（如 \`crafting_table\`、\`bookshelf\`），配 \`ctx.isProtectedBlock(x, y, z)\`。
- **\`ctx.isChestLid(x, y, z)\`**（判断下方是否为箱/潜影盒） · **\`ctx.isNearLava(x, y, z)\`**（精确岩浆点火包络检测） · \`ctx.hasLockedNeighbor(x, y, z, rx=1, ry=1, rz=1)\`
- \`ctx.findBlocks(bounds, maskFn, limit = 4096) -> Vec3[]\`

## 4. 分组、原子写入、属性继承与连接态结算
- \`ctx.inGroup(groupId: string, fn: () => void)\`：按部位分组（如 \`"walls/reclad"\`），\`projects(overview)\` 在源脚本含字面分组时自动索引每组行号便于定点续改。严禁跨组反复改写同一坐标制造顺序冲突。
- **\`ctx.safeSet(x, y, z, targetOrWeighted, extraProps?, { writePolicy?, allowReskin?, scale? }?) -> boolean\`** 与 **\`ctx.swap(x, y, z, targetOrWeighted, extraProps?, writePolicy?, scale?) -> boolean\`**：
  - **属性继承 + 局部覆盖 + 非法值拦截**：换材统一继承原块兼容属性（\`facing/half/shape/axis/type/open/hinge/waterlogged\`），仅用 \`extraProps\` 做局部覆盖（单补 \`{ waterlogged: "false" }\` 不再抹掉原有朝向/上下半/开关态）；若 \`extraProps\` 传入目标方块不支持或非法的属性值，**直接拒绝返回 \`false\` 并计入 \`invalidBlockStateCount\`（不再静默过滤后假成功）**。
  - \`safeSet\` 遇 \`protectBlocks\`、\`RED\`、不可换皮 \`YELLOW\`/\`READONLY\`、越界或写入策略不符时返回 \`false\`，并**精确计入 \`preSkippedCount\` / \`blockedOpsCount\`（拒绝明细进入 \`allRequestedPromisesMet\`）**；需要试探候选位请改用 \`ctx.canSet\` / \`ctx.probeSet\`。
- **\`ctx.placeAttached(x, y, z, blockId, props?, writePolicy = "air_only") -> boolean\`**：
  - 按统一依附面表校验支撑面（吊灯/铁链查 \`y+1\`；立灯/火把/地毯查 \`y-1\`；墙挂按 \`facing\` 查背墙）；终态审计与撤组依赖共用同一支撑表，后续拆除支撑面会直接触发审计失败。
- \`ctx.set(x, y, z, specOrId, props?, writePolicy = "green_replace", expectedBlockId?) -> boolean\`：
  - 按当前版本物理表严格校验方块 ID 与属性键/值，**虚构方块 ID 或非法状态立即拒绝**（返回 \`false\`、保留原底座并计入 \`invalidBlockStateCount\`）；新放 \`*_leaves\` 自动补 \`persistent: "true"\`；写入任意空气 ID 统一走清除语义（空对空为零变化）。
- \`ctx.clear(x, y, z) -> boolean\`（删除绿灯块；**没有 \`ctx.erase\`**！）。
- **省略连接属性自动结算**：脚本操作写入玻璃板/铁栏/石墙/栅栏/楼梯时若省略连接属性（\`north/south/east/west/up/shape\`），\`materialize()\` 自动执行 \`settleIndirectConnections\` 结算合法连接态（含纵向墙柱传播与风险分支暂停），**不会误报 \`MODIFIED_CANDIDATE_STATES\`**；外部补丁显式写错连接态仍按 \`P0-03\` 严格拦截。**\`export_delivery\` 直接导出已验真结果并落盘回读核验**（不再二次重算）。
- **原子双格原语**：\`ctx.setDoor(x, y, z, blockId, facing, hinge = "left", open = false)\` 与 \`ctx.setBed(x, y, z, blockId, facing)\` 均为**原子预检写入**——动笔前同时检查上下两格（门）或头尾两格（床），任一格受阻则双格都不写入，杜绝半扇门/半张床！
- \`ctx.copyState(srcX, srcY, srcZ, dstX, dstY, dstZ, { fromBase?, writePolicy?, overrideProps? }?) -> boolean\`
- \`ctx.pick(x, y, z, entries: { blockId, weight, props? }[], scale = 0.28) -> { blockId, props? }\`（仅此处返回项使用 \`.props\`）。
- \`ctx.fill(bounds, patOrId, maskFn?, writePolicy?)\`

## 5. 楼梯与活板门朝向 4 行速查
- 楼梯 \`facing\` 永远指**高背/靠墙侧**：南坡屋顶=\`north\`、北坡=\`south\`、东坡=\`west\`、西坡=\`east\`；
- 外墙倒楼梯牛腿（\`half: "top"\`）：贴南墙外侧=\`north\`、贴北墙外侧=\`south\`、贴东墙外侧=\`west\`、贴西墙外侧=\`east\`；
- 外墙竖贴活板门百叶：\`open: "true"\` 且 \`facing\` 朝**墙外**；墙挂告示牌/火把背墙在 \`anchor - facing\`（仍须服从实际支撑审计）。

## 6. 可选掩码（\`ctx.mask.*\`）、图案（\`ctx.pat.*\`）与高层原语
- \`ctx.mask.{onlyGreen, reskinnable, exposed, block, baseBlock, family, colorNear, connectedFrom, belowRoof, and, or, not}\`
  - \`colorNear\` 在启用自定义资源包时自动共用资源包颜色表；\`connectedFrom\` 严格遵守 \`maxVoxels\` 封顶并按种子匹配。
- \`ctx.pat.{solid, preserve, familySwap, cluster, paletteMatch, autoshade}\`
  - \`familySwap\` 形状安全：目标族缺配套楼梯/半砖时保留原格，不静默降级为整块。
- **\`ctx.preserveReplace(bounds, fromBlockIds, pattern, { exposedOnly?, writePolicy?, exclude?, matchAgainst?, includeReskinnable? }?)\`**：
  - 即使按 \`matchAgainst: "base"\` 选区，**默认也会跳过前序分组已修改过的坐标**（避免误把前组刚开的窗盖回墙体）。
- \`ctx.planarFrameAndBand\`（腰线高度校验在 \`bounds\` 内、角边去重计数） · \`ctx.recessedOpening\`（墙后受阻自动回退，仅含 \`glassBlock\`/\`sillStairBlock\`/\`lintelSlabBlock\`，无百叶参数） · \`ctx.recladAndExtendRoof\`（\`exclude\` 同时过滤源块、外挑檐与角背衬）
- \`ctx.onFacade(bounds, facing, (f) => ...)\`（\`u\` 左→右，\`v\` 下→上，\`d>0\` 朝外）
- \`ctx.withSymmetry(pivot, { mirrorX?, mirrorZ? }, (symSet, symClear) => ...)\` · \`ctx.withFrame\` · \`ctx.cloneRegion\` · \`ctx.stackRegion\` · \`ctx.moveRegion\`
- \`ctx.geo.{line3D, arch3D, bezier3D, catenary}\` · \`ctx.autoSpawnProofLight(bounds, { maxLanterns?, lanternBlock? }?)\`（按实际外扩框与灯型合法状态补灯、保双格通路，并在 \`lightDiag\` 回报照明前后与未处理原因）。
- **进阶窄场景注**：\`ctx.distanceFieldRoof(footprintBounds, baseY, opts)\` **仅适用于规整矩形四坡/斜坡顶**（偶数短边最高脊距为 \`floor((短边-1)/2)\`），不能处理天井、L 形、斜边或古建曲坡屋面，非矩形屋顶请改写显式循环或轮廓掩码。

## 7. 外部差分、视图参数、双轨示范迁移与分组协同
- **脱敏工区、纯只读对照、双轨迁移与真存档回读**：
  - 超大体量先调 \`inspect_space(mode="export_workspace")\` 导出脱敏本地工区；外部算好后经 \`script_apply(patchPath)\` 提交 \`GroupedPatchArtifact\`。\`script_apply(candidateLitematicPath)\` 通过后会推进迭代，**纯只读整稿对照请用 \`inspect_space(mode="compare_candidate")\`**。
  - **示范迁移（\`exemplar_preview\`）**：完全一致的重复壳体核对例外后走 \`patchPath\` 合并；**外壳对称但内饰异构的舱段直接读 \`reconcileBrief\` 编写参数化脚本**。
  - **实景回读（\`reconcile_live\`）**：主要用于**存档模式按 \`.mca\` 原世界坐标自动重读**实景手改与冲突，无需手动框选导出蓝图；在 \`point\`/\`query\` 传 \`includeText: true\` 须玩家先开全局读字开关。
- **\`render_view\` 构图与剖切**：近景默认用 **\`focusBounds\`**（拉近对焦、保留完整周边上下文），显式裁切截面时再传 **\`clipBounds\`**；跨室内隔墙必用 **\`preset: "floorplan_cutaway"\`**（去顶正顶视平面图查隔墙接缝）；剖切默认实心封口，透视山体/地下红石传 **\`spectatorCut: true\`**（勿传内部参数 \`capCutFaces\`）。
- **分组状态与依赖回退**：\`manage_groups\` 严格区分临时预览隐藏（\`decision: "temporarily_hidden"\`，**同样不纳入当次导出**）与玩家专属永久否决/延后/恢复（\`permanently_rejected\` / \`deferred\` / \`permanentReject\` / \`restoreRejected\`，AI 不可越权修改）；\`trial_revert\` / \`trial_revert_all\` 同步核查保留组硬依赖与 \`remainingPromisesMet\`，明确区分可单撤与最小联撤集合。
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
