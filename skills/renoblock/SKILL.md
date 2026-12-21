---
name: renoblock
description: 通过本地 Renoblock HTTP MCP 服务对既有 Minecraft Java 建筑进行同版无损翻新，在提升外观质感的同时保住原始轮廓、风格血统、红石机械、实体与生存可玩性。
---

# Renoblock 既有建筑翻新工作流

Renoblock 用于**改造既有建筑**，绝不破坏红石、箱库、村民、实体或生存可玩性。核心纪律：**先看透结构与锁区 → 尊重原建筑 `styleDna` → 原生编辑完整脚本 → 视觉与审计双重验收**。

## 一、标准 5 步闭环

1. **建立或载入工程**：调 `projects(action="list"|"create"|"overview")`。
   - 响应附带无状态 `syncHeader`（`currentRevision`、当前约束、最近 WebUI 改动）、`compactSkeleton`、`analysisPaths`（含不截断的 `elevations_NSEW.txt`）与 `recommendedScriptPath`。
   - **二次修改/续改**：`projects(overview)` 会列出当前 `activeGroups` 在脚本里的精确起止行号（`startLine..endLine`），直接用原生 `edit_file` 定点改对应分组再重跑即可，无需重读整份旧脚本。
2. **精准看房（用对工具，消灭盲猜与外部脚本）**：
   - 先看 `overview` 独立 4 图与 `compactSkeleton`（重点核 `styleDna`、`stories[].floorTag === "skylight_deck"` 天窗禁铺实、`boundaryCutInterfaces`）。
   - **按需钻取 `inspect_space`**（10 种模式）：
     - `query`：全量不截断方块表 + 按 `blockIds[]` 反查精确 `[x,y,z]` 坐标；
     - `point`：一次查 1–32 个坐标的精确 `blockId`、完整 `properties` 与保护锁；
     - `slice`（`coords[]` 最多 6 层，查锁传 `target="base"`）/ `elevation`（水下/重地形必传 `skipNatural: true`）；
     - `heightmap`：穿透树冠与桥梁取 2D 自然地表高程图；
     - `dark_spots`：按 `bbox` / `minY` 过滤建筑区暗点坐标（与固有地下溶洞拆开）；
     - `locks` / `probe` / `trace` / `pack_blocks`（自定义资源包核 `packVisualDrifts`）。
   - **精准 3D 看房 `render_view`**：
     - 室内剖切：直接传 **`storyId`** 一键掀顶，或传闭区间 `cutY: { min, max }`（自动干净裁掉 `max+1` 天花板）；
     - 水下建筑：传 **`hideFluids: true`** 一键隐藏水/岩浆（保留海底地形与玻璃）；
     - 合围广场/室内中庭：传自由第一人称相机 **`eye` + `lookAt` + `fovDeg`** 走进内部环视。
3. **选区边界与方案登记 `propose_plan`**：
   - **精准接口原则（不锁整条边，不畏手畏脚）**：对 `boundaryCutInterfaces` 标出的具体裁断铁轨口、道路口或洞室通道口保持通畅不堵死；切到半栋邻居房时勿把断面当成品外墙开假窗。若选区紧贴四边且不确定是要无缝贴回城市/邻里还是独立包边外扩，**动工前向用户确认 1 句**；正常外墙换皮与收边不受限制。
   - 调 `propose_plan` 传 `expectedRevision`、`preserveLineage`、分离的 `recycledAnchors` / `contrastTrimBlocks` 与 `plannedGroups`。默认 `chat_or_ui` 非阻塞，仅 `requireWebUiApproval === true` 时等 WebUI 批准。
4. **原生编辑脚本 + `script_apply`**：
   - 用宿主原生文件工具维护 `recommendedScriptPath`（**完整可运行 `.mjs`**，每次从底座全量重编译），仅传 `scriptPath` 调用 `script_apply`。
   - 前几轮调逻辑可传 **`skipRender: true`** 秒拿 Diff / 审计 / `lightDiag`；默认出图走紧凑 `layout: "grid"` 省上下文，按部位拆 `ctx.inGroup(...)`。
5. **双重验收与交付**：
   - 确认 `auditSummary.passed === true`、核 `diff.totalChangedVoxels` 与 **`auditSummary.builtAreaDarkSpots`**（无需为固有地下溶洞暗点焦虑）；检查夜景图与背面/檐底视角；调 **`manage_groups(action="trial_revert_all")`** 一次验证全组独立回退无回归；最后 `export_delivery` 输出原位对齐 `.litematic` 与省料施工单。

## 二、无 Hook 并发与冲突同步

- 所有写操作必带 `expectedRevision: syncHeader.currentRevision`（建议附 `opId`）。
- 收到 `CONFLICT_REVISION_STALE` 时先读 `changesSinceRevision` 吸收玩家在工作台新增的禁改框/禁材/审批意见，调整后再用最新 `currentRevision` 重试。

## 三、按需加载中文技法卡与兜底

- 动笔前按需调 `get_guide(topic)`：`api_cheatsheet`（精确脚本 API + 6 个安全中层原语 + 楼梯朝向速查）、`aesthetics`、`roof_and_openings`、`palette_and_light`、`survival_rules`。
- MCP 不可用时的兜底 CLI：`renoblock call <tool> --json '{...}'`。
