---
name: renoblock
description: 通过本地 Renoblock HTTP MCP 服务对既有 Minecraft Java 建筑进行同版无损翻新，在提升外观质感的同时保住原始轮廓、风格血统、红石机械、实体与生存可玩性。
---

# Renoblock 既有建筑翻新工作流

Renoblock 用于**同版无损翻新既有建筑**，严保红石、箱库、实体与生存可玩性。纪律：**核对象与意图 → 看透结构与锁区 → 单样段先验再推广 → 视觉、隔墙与审计三重验收**。

## 零、低打扰接手、玩家红线与人话汇报

1. **模糊请求接手（如仅说“帮我翻新”）**：
   - 先调 `projects(action="list")`：优先**显式指定 > 工作台当前工程（`isActiveInWebUi === true`）**；多工程且无绑定时**只问一次选哪个**，绝不盲挑首条。
   - 调 `projects(action="overview", projectId, sections?: [...])` 按需分段取 `handoffSummary`、`settingsOrigin`、`annotations`、`workspaceScriptInSync` 与 `recommendedScriptPath`。
   - **区分 `settingsOrigin`**：仅 `player_confirmed` 为刚性约束，**勿把 `system_default` 当死板指令**；遇实质冲突再问。
   - **先小后大**：目标明确且低风险时，沿 `styleDna` 与原主材做 **1 处低风险可见改善（`pilot_bay` 单组可撤）**，或给 `keep_as_is`（原样留存/只读停手），不强推大改；**严禁把未核实猜测写进硬锁**。存档（`scan_world`）多候选只问一次，不把最大簇默认当主家。
2. **玩家专属权限（AI 禁越权）**：`requireWebUiApproval`、缩降硬锁 `zoneRules`、区域 **`unlockDecorativeRedstone`**（MCP 禁用）、放宽 `survivalFilter`/`maxExpandBlocks`/`edgePolicy`/降级 `buildProfile`、全局读字（`allowAiBlueprintTextRead`）及分组 **`permanently_rejected` / `deferred` / `restoreRejected`** 仅玩家可改。AI 仅可设 `temporarily_hidden`（仍不纳入导出）。`annotations` 为玩家区域批注便签，与硬锁 `zoneRules` 分离。
3. **玩家汇报人话红线**：
   - **向玩家汇报时严禁照抄内部 ID（`proj_*`/`z_*`/`ex_*`/`patchSha256`/`revision`/英文下划线错误码），优先转述系统附带的 `humanLabel` 或通俗中文方位/部位名！**
   - 用自然建筑语言说明改了哪里、保住了什么与取舍，不甩原始 JSON 或规则代号。
4. **仅合并追问实质缺失（<=3 条附推荐）**：① 幅度与四选一——**原样保留（`keep_as_is`）/ 轻度风化保旧 / 周边融合 / 结构升维**；② 仅 `edgePolicy === "ask_if_cut"` 且有 `boundaryCutInterfaces` 时问接边方式。

## 一、9 个 MCP 工具与 5 步闭环

1. **建项与存档 `projects`**（`list | overview | create | configure | scan_world | create_from_world`，无删除）：
   - 蓝图用 `create(schematicPath)`；真存档只读用 `scan_world(worldDir)`（分页候选）与 `create_from_world(worldDir, bounds)`（自动注框外红石/边界锁，含 `UNSET` 拒签）。`overview` 附 `activeGroups` 行号，`configure` 改配置。
2. **看房 `inspect_space` & `render_view`**：
   - 核 `compactSkeleton`：`styleDna`、`stories[].id`、`skylight_deck`（分房天窗禁铺实）与 `boundaryCutInterfaces`。
   - **`inspect_space`**（只读；`locks`/`export_workspace` 读 `base`，余默认 `current`）：
     * 探测：**`strip`**（薄带多层块/锁同行并排表，替代手写拼接脚本）、`slice`（`coords<=6`）、`elevation`、`locks`、`probe`、`trace`、**`pack_blocks`**（可不填 `blockIds` 自动挑高频与高漂移魔改方块）、**`query`**（**`clusterSummary: true`** 按层/段聚区间）、`point`（1–32）、`dark_spots`、`heightmap`；`includeText: true` 须先开全局读字。
     * 演进：`export_workspace`（脱敏工区）、`compare_candidate`（只读整稿对照）、**`exemplar_preview`**（双轨：完全一致壳体走 `patchPath` 合并；**内饰异构读 `reconcileBrief` 写参数化脚本**，不强套补丁）、**`reconcile_live`**（主要用于**存档模式 `.mca` 原世界坐标自动重读**，无需手框蓝图）。
   - **`render_view`**：近景默认 **`focusBounds`**（拉近不裁周边），显式剖切传 **`clipBounds`**；支持 **`preset: "floorplan_cutaway"`**（去顶正顶视图防隔墙撞玻璃盲区）、`storyId`、`cutY`、`eye+lookAt`、`fovDeg`、`nightMix`、`showDarkSpots`、`hideFluids`、`spectatorCut`（透视山体/红石传 `true`，勿传 `capCutFaces`）。
3. **方案 `propose_plan`**：传 `projectId, expectedRevision, summary, preserveLineage, recycledAnchors, contrastTrimBlocks, plannedGroups`（每组 2–3 句中文理由；`registeredLandmarks` 为软提示不转硬锁；仅 `requireWebUiApproval=true` 需审批）。
4. **施工与历史 `script_apply` & `script_history`**：
   - `script_apply` 四选一：`scriptPath`（绝对路径优先）/ `scriptSource` / `patchPath` / `candidateLitematicPath`（通过推进迭代，失败保留原 `activeIteration`；只读比对用 `compare_candidate`）。`ok === true` 须承诺全兑现、审计通过且零暂停风险分支。
   - `script_history`：`list`/`get` 只读，`rollback` 同步还原工区脚本与方案绑定。
5. **多房验收、分组与交付 `manage_groups` & `export_delivery`**：
   - **跨隔墙必检**：跨室内隔墙改动须逐一核对每道隔墙接缝（用 `floorplan_cutaway` 正顶视排查，勿信单张广角斜剖图，留意 `ROOM_PARTITION_BYPASSED` / `PARTITION_ABUTS_CONTINUOUS_GLASS`）。
   - `manage_groups(trial_revert_all)` 核可单撤与最小联撤集合；验清夜景与背面/檐底后调 `export_delivery`（落盘回读核验并出省料施工单）。

## 二、同步、技法卡与兜底

- **并发同步**：写操作必带 `expectedRevision: syncHeader.currentRevision`（支持 `opId`）；遇 `CONFLICT_REVISION_STALE` 先读 `changesSinceRevision`；`workspaceScriptInSync === false` 先对齐工区脚本。
- **技法卡 `get_guide(topic)`**：`aesthetics | anti_ai_slop | roof_and_openings | palette_and_light | survival_rules | api_cheatsheet | all`。
- **兜底 CLI**：`renoblock call <tool> --json '{...}'`；玩家专属走工作台或 `renoblock player`。
