---
name: renoblock
description: 通过本地 Renoblock HTTP MCP 服务对既有 Minecraft Java 建筑进行同版无损翻新，在提升外观质感的同时保住原始轮廓、风格血统、红石机械、实体与生存可玩性。
---

# Renoblock 既有建筑翻新工作流

Renoblock 用于**同版无损改造既有建筑**，严保红石、箱库、实体与生存可玩性。核心纪律：**看透结构与锁区 → 尊重 `styleDna` 与留存意愿 → 样段先验再推广 → 视觉与审计双重验收**。

## 零、接手工程与玩家专属权限红线

1. **自动定位**：先调 `projects(action="list")`（摘要按更新倒序），优先锁定 `isActiveInWebUi === true`，再调 `projects(action="overview", projectId)` 拿配置、`compactSkeleton`、`approvalBindingStatus` 与 `recommendedScriptPath`（`script_apply` 必传完整绝对路径）。
2. **静默遵守已设项**：工作台已配的 `buildProfile`、`survivalFilter`、`edgePolicy`（非 `ask_if_cut`）、`activeResourcePacks` / `globalPacksStamp`、`disabledGroupIds`、`zoneRules` 与 `requireWebUiApproval` 直接生效，开场 1 句确认即可；启用自定义包时先调 `inspect_space(mode="pack_blocks", blockIds)` 核色差（<= 24 项）。
3. **玩家专属权限（AI 绝不越权）**：审批门禁、缩降硬锁 `zoneRules`、放宽 `survivalFilter`/`maxExpandBlocks`/`edgePolicy`/降级 `buildProfile`、全局蓝图读字开关（`allowAiBlueprintTextRead`），以及分组**永久否决（`permanently_rejected`）、延后（`deferred`）与恢复（`restoreRejected`）**仅玩家在工作台或 `renoblock player` 执行。AI 仅可做 `temporarily_hidden` 预览隐藏（注意：**临时隐藏组同样不纳入导出**）。
4. **仅合并追问缺失意图（<= 3 条且给默认推荐）**：① 改造幅度与 4 项平等留存选择——**原样保留（`keep_as_is`）/ 轻度风化保旧 / 周边景观融合 / 结构升维**（默认沿 `styleDna` 精修保轮廓）；② 室内未限规则时问是否微调内饰；③ 仅当 `edgePolicy === "ask_if_cut"` 且 `boundaryContext.boundaryCutInterfaces` 存在裁断断面时补问无缝贴回或独立收边。

## 一、9 个 MCP 工具与 5 步闭环

1. **建项与真存档 `projects`**（`list | overview | create | configure | scan_world | create_from_world`，无删除）：
   - 蓝图用 `create(schematicPath)`；真存档只读用 `scan_world(worldDir)`（调色板仅为候选提示）与 `create_from_world(worldDir, bounds)`（自动将框外侦测器墙柱/红石注入红锁，含 `UNSET` 缺块时拒签正式建项并给缩框建议）。
   - `overview` 在有源脚本时附 `activeGroups` 行号便于原生定点续改；`configure` 必带 `expectedRevision`。
2. **精准看房 `inspect_space` & `render_view`**：
   - 核 `compactSkeleton`：`styleDna`、`stories[].id`、`stories[].floorTag === "skylight_deck"`（禁铺实）与 `boundaryContext.boundaryCutInterfaces`。
   - **`inspect_space`**（14 种纯只读模式，`locks` 读 `base`，`export_workspace` 默认 `base`，普通模式有成品默认 `current`）：
     * 基础探测：`slice`（`coords<=6`，查锁传 `base`）、`elevation`、`locks`、`probe`、`trace`（自动回译底座坐标）、`pack_blocks`（<=24）、`query`（坐标默认 256/上限 512 核 `truncated`）、`point`（1–32）、`dark_spots`、`heightmap`（地表估计）；其中 `point`/`query` 传 `includeText: true` 读告示牌/书本/命令文本须玩家先开启全局 `allowAiBlueprintTextRead`（默认关）。
     * 外部流与演进：`export_workspace`（导出脱敏本地工区）、`compare_candidate`（**纯只读**整稿对照）、`exemplar_preview`（两阶段示范迁移预览，产出候选补丁与例外清单，**不自动生效**）、`reconcile_live`（三方账本只读回读实景手改与冲突）。
   - **`render_view`**：`storyId`（取 `stories[].id`）、`cutY`、`target`/`bbox`、`eye+lookAt`、`fovDeg`、`nightMix`、`showDarkSpots`、`hideFluids`、`spectatorCut` 均位于 **`views[]`** 内；默认实心剖面封口，看透山体/红石传 **`spectatorCut: true`**（勿传内部字段 `capCutFaces`）。
3. **登记方案 `propose_plan`**：传 `projectId, expectedRevision, summary, preserveLineage, recycledAnchors, contrastTrimBlocks, plannedGroups`（可选 `bounds`/`registeredLandmarks`）。`pilot_bay` 为样段组名约定，`keep_as_is` 为留存选择；每组写 2–3 句中文设计理由；默认非阻塞，仅 `requireWebUiApproval=true` 需批准。
4. **施工与历史 `script_apply` & `script_history`**：
   - `script_apply` 必带 `projectId, expectedRevision`，四选一：`scriptPath`（优先）/ `scriptSource` / `patchPath`（外部 `GroupedPatchArtifact`）/ `candidateLitematicPath`（核验通过即**生效推进迭代**，纯只读比对用 `inspect_space(compare_candidate)`）。
   - **`ok === true` 硬门槛**：须同时满足写入承诺全兑现、离线审计通过且零暂停风险分支；遇阻按坐标局部修正，绝不绕锁交差。
   - `script_history`：`list`/`get` 只读，`rollback` 必带 `expectedRevision` 且会改变当前生效迭代（勿用于临时回看）。
5. **分组与交付 `manage_groups` & `export_delivery`**：
   - 用 `manage_groups(trial_revert_all)` 核查启用组独立回退与 `remainingPromisesMet`；确认夜景与背面/檐底视角无误后调 `export_delivery`（严格审批下须玩家批准当版成品，导出自动回读核验并生成省料施工单）。

## 二、冲突同步、中文技法卡与兜底

- **并发防覆盖**：写操作必带 `expectedRevision: syncHeader.currentRevision`（支持 `opId`）；遇 `CONFLICT_REVISION_STALE` 先读 `changesSinceRevision` 同步最新规则再重算。
- **按需加载 `get_guide(topic)`**：`aesthetics | anti_ai_slop | roof_and_openings | palette_and_light | survival_rules | api_cheatsheet | all`（动笔前按需拉 `api_cheatsheet` 与 `anti_ai_slop`）。
- **兜底 CLI**：`renoblock call <tool> --json '{...}'`；玩家专属操作走工作台或 `renoblock player`。
