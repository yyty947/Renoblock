---
name: renoblock
description: 通过本地 Renoblock HTTP MCP 服务对既有 Minecraft Java 建筑进行同版无损翻新，在提升外观质感的同时保住原始轮廓、风格血统、红石机械、实体与生存可玩性。
---

# Renoblock 既有建筑翻新工作流

Renoblock 用于**改造既有建筑**，绝不破坏红石、箱库、村民、实体或生存可玩性。核心纪律：**先看透结构与锁区 → 尊重原建筑 `styleDna` → 完整编辑工作区脚本文件 → 视觉与审计双重验收**。

## 一、标准 5 步闭环

1. **建立或载入工程**：调 `projects(action="list")` 或 `projects(action="create", schematicPath=...)`，再调 `projects(action="overview", projectId=...)`。
   - 每次响应附带无状态 `syncHeader`（最新版本号 `currentRevision`、当前约束、最近 WebUI 改动）及落盘路径 `analysisPaths`（`skeleton.json`、`locks_full.json`、`elevations_NSEW.txt`）。
   - 若当前环境沙盒拦截外部缓存读盘，直接用 `inspect_space` 钻取所需信息。
2. **先看透再动笔（大建筑 / 水下 / 重地形必读）**：
   - 仔细看 `compactSkeleton`（重点查 `activeBuiltBounds`、`styleDna` 与 `stories[].floorTag === "skylight_deck"`，**天窗楼板未经要求禁止铺实**）及全部全景图。
   - **水下、海底、山体埋藏或树木重遮挡建筑**：默认立面与外观会被水/岩石/树叶遮住，务必调 `inspect_space(mode="elevation", facing="all", skipNatural=true)` 剥除自然地形看真实人工立面，并用 `render_view` 传 `mode="manmade"` 透视人工骨架与地下室。
   - **超 `48` 格大建筑**：`inspect_space` 的 `slice` / `elevation` 单次窗口硬顶 `48` 格（`coords[]` 一次最多 6 层）；看到 `clamped: true` 必须分段平移 `bbox` 分块测绘，并用 `render_view(views=[{ angle, pitch, bbox, cutY, mode }])` 拉局部特写与室内剖切。
   - 查保护锁用 `inspect_space(mode="locks", bbox=...)`；查看带锁叠加的切片/立面需传 `target="base"`（`target="current"` 不叠加旧锁层）。
   - 加载自定义资源包时，先核 `packVisualDrifts`，对高偏移方块调 `inspect_space(mode="pack_blocks", blockIds=[...])`。
3. **登记方案 `propose_plan`**：传 `expectedRevision`、`preserveLineage`（默认 `true`）、分离的 `recycledAnchors` 与 `contrastTrimBlocks`、`plannedGroups` 及可选 `registeredLandmarks`。默认 `chat_or_ui` 非阻塞，仅当 `syncHeader.activeConstraints.requireWebUiApproval === true` 时需等待 WebUI 批准后再执行脚本。
4. **原生编辑完整脚本 + `script_apply`**：
   - 用宿主原生文件工具编辑 `recommendedScriptPath`（当前工作区 **`./renoblock_<projectId>.mjs`**），再仅传 `scriptPath` 调用 `script_apply`（前几轮快速调脚本可传 **`skipRender: true`** 秒拿 Diff 与审计，定稿再出图）。
   - 每次执行都从原始底座**全量重编译**，始终维护完整可运行文件（误删 >50% 非空行会被 `SCRIPT_TRUNCATED_SHRINK` 拦下）。
   - 按部位拆分 `ctx.inGroup("<部位>", () => { ... })`（如墙体/屋顶/门窗/装饰/照明/场地），方便玩家独立开关或一键试退。
5. **双重验收与交付**：
   - 必须保证 `auditSummary.passed === true`（`newRegressions` 为空），核对 `diff.totalChangedVoxels` 与 `topReplacements`（防止匹配写错静默空改）。
   - 必须检查回传图 + **`render_view(nightOverview=true)`** + 背面/檐底特写，确认无未处理破疤与暗点。
   - 重要结构改动用 `manage_groups(action="trial_revert", groupId=...)` 验独立回退无回归，最后调 `export_delivery` 输出原位对齐 `.litematic` 与省料施工单。

## 二、无 Hook 并发与冲突同步

- 所有写操作（`projects.configure`、`propose_plan`、`script_apply`、`script_history.rollback`、`manage_groups.toggle`）必须带 `expectedRevision: syncHeader.currentRevision`（建议附带唯一 `opId` 防重试冲突）。
- 每次调用后扫一眼 `syncHeader.activeConstraints`（`lockedZones`、`bannedBlocksCount`、`maxExpandBlocks`、`requireWebUiApproval`）和 `syncHeader.recentUserChanges`。
- 收到 `CONFLICT_REVISION_STALE` 时：先读 `changesSinceRevision` 了解玩家在工作台新增的禁改框、拉黑方块或审批意见，按新约束调整脚本后再用最新 `currentRevision` 重试。

## 三、脚本高频防呆红线（`export function renovate(ctx)`）

- 必须**具名同步导出** `export function renovate(ctx)`，禁用 `async`、外部 `import`/`require` 与 `Math.random()`（独立子进程硬超时 18 秒）。
- 坐标永远锚定原底座 `0..ctx.base.size-1`；外扩挑檐前先调 `ctx.expandBounds(...)`（默认水平 8 格 / `allowLargeExpand: true` 48 格 / 向上 96 格 / 总量 ≤200 万格）。
- `ctx.rng("salt")` 返回**函数**（写 `const r = ctx.rng("s"); r() < 0.3`，严禁 `ctx.rng() < 0.3`）。
- `ctx.baseAt`/`ctx.currentAt` 空气返 `null`，状态字段是 **`.properties`**（仅 `ctx.pick()` 返回项用 **`.props`**）；删除方块用 **`ctx.clear(x,y,z)`**（无 `erase`）；选区与图案在 `ctx.mask.*` 与 `ctx.pat.*` 下。

## 四、按需查阅技法卡与 CLI 兜底

- 按需调 `get_guide(topic)` 获取中文实战细则：`aesthetics`（美学与保魂）、`roof_and_openings`（屋顶/天窗/开窗）、`palette_and_light`（配色/肌理/照明）、`survival_rules`（四档锁/生存物理/脚本规范）、`api_cheatsheet`（完整精确脚本 API 速查表）。
- 若 MCP 通道临时不可用，可用 CLI 兜底：`renoblock call <tool> --json '{...}'`。
