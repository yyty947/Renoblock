---
name: renoblock
description: 通过本地 Renoblock HTTP MCP 服务对既有 Minecraft Java 建筑进行同版无损翻新，在提升外观质感的同时保住原始轮廓、风格血统、红石机械、实体与生存可玩性。
---

# Renoblock 既有建筑翻新工作流

Renoblock 用于**同版无损改造既有建筑**，严保红石、箱库、实体与生存可玩性。核心纪律：**先看透结构与锁区 → 尊重 `styleDna` 与留存意愿 → 样段先验再推广 → 视觉与审计双重验收**。

## 零、接手工作台工程与玩家专属权限红线

1. **自动定位**：先调 `projects(action="list")`（仅返回摘要，按更新倒序），优先取 `isActiveInWebUi === true` 工程，再调 `projects(action="overview", projectId=...)` 拉完整配置与 `recommendedScriptPath`。
2. **静默遵守已设项（不重复追问）**：已配好的 `buildProfile`、`survivalFilter`、`edgePolicy`（非 `ask_if_cut`）、`activeResourcePacks` / `syncHeader.globalPacksStamp`、`syncHeader.activeConstraints.disabledGroupIds`、`zoneRules`、`requireWebUiApproval` 与 `approvalBindingStatus` 直接生效，开场 1 句确认即可。启用自定义资源包或贴图代次变更时，选材前先调 `inspect_space(mode="pack_blocks", blockIds=[...])` 核色差（最多 24 项）。
3. **玩家专属权限红线（绝不越权）**：审批门禁（`requireWebUiApproval`）、缩/降硬锁 `zoneRules`、放宽 `survivalFilter` / `maxExpandBlocks` / `edgePolicy` / 降级 `buildProfile`、全局蓝图读字开关（`allowAiBlueprintTextRead`），以及分组**永久否决（`permanently_rejected` / `permanentReject`）、延后（`deferred`）与恢复（`restoreRejected`）**仅玩家在工作台或 `renoblock player` 执行。AI 仅可用 `temporarily_hidden` 临时预览隐藏，且**临时隐藏分组同样不纳入当次导出**。
4. **仅合并追问缺失关键意图（至多 1 次、<= 3 条且附默认推荐）**：
   - 翻新幅度与 4 项平等留存选项：**原样保留（`keep_as_is`）/ 轻度风化保旧 / 周边景观融合 / 结构升维**（默认沿 `styleDna` 分层精修、保原轮廓）；
   - 若含可居住室内且 `zoneRules` 未限定室内规则：确认是否允许微调室内布局/内饰；
   - 仅当 `edgePolicy === "ask_if_cut"` 且 `compactSkeleton.boundaryContext.boundaryCutInterfaces` 命中裁断道路/铁轨/邻房断面时，补问 1 句无缝贴回还是独立收边。
5. **绝对路径规范**：`script_apply` 传 `recommendedScriptPath` 返回的完整绝对路径。

## 一、9 个 MCP 工具精确规范与 5 步闭环

1. **建项与总览 `projects`**（`list | overview | create | configure | scan_world | create_from_world`，无删除）：
   - `create` 传 `schematicPath`（无旧版本号）；`overview` 返回四图（受 `skipRender` 与回退影响）、`compactSkeleton`、`analysisPaths`、`approvalBindingStatus` 与 `recommendedScriptPath`；有源脚本且含字面分组时附 `activeGroups` 行号，续改用宿主文件工具定点编辑；`configure` 必带 `expectedRevision`。
   - **真存档只读接入**：`scan_world(worldDir, dimensionId?, sampleRegions?)` 快扫 `.mca`（调色板匹配仅为候选 `candidateHintsOnly`）；`create_from_world(worldDir, dimensionId?, bounds, displayName?, buildProfile?, maxTraceDepth?, skipRender?, allowUnsetPreview?)` 抽取窗口并自动把框外侦测器墙柱/红石依赖注入红锁，含 `UNSET`/`SKIP` 时拒绝正式建项并给缩框建议。
2. **精准看房 `inspect_space` & `render_view`**：
   - 先核 `compactSkeleton`：`styleDna`、`stories[].id`、`stories[].floorTag`（可选，`"skylight_deck"` 天窗禁铺实）、`boundaryContext.boundaryCutInterfaces`。
   - **`inspect_space`**（14 种纯只读模式，必传 `projectId, mode`；`locks` 读 `base`，`export_workspace` 默认 `base`，普通模式有成品默认 `current`）：
     * `slice(axis, coord/coords[<=6], sliceMode)`（查锁传 `target="base"`）、`elevation(facing, skipNatural, includeDepthMap, includeLocks)`、`locks` / `probe(bbox?)`、`trace(start, networkKind)`（坐标自动回译为底座基准坐标）、`pack_blocks(blockIds[<=24])`；
     * `query(blockIds?, maxCoordsPerBlock<=512)`（统计完整，坐标默认 256/上限 512，须核 `truncated`）、`point(points[1..32])`；注：`point`/`query` 传 **`includeText: true`** 读取告示牌/书本/物品名/命令串时，须玩家先在全局设置开启 `allowAiBlueprintTextRead`（默认关闭）；
     * `dark_spots(bbox, minY, maxY, darkSpotKind)`、`heightmap(skipFoliage, skipManmade)`（地表估计）、`export_workspace`（导出不含告示牌/书本/自定义名原文的脱敏本地工区）；
     * `compare_candidate(candidateLitematicPath, candidateRegionName?, boundaryTruncated?)`（**纯只读**整稿对照，绝不改工程）；
     * `exemplar_preview(exemplarBounds, targetAnchor, beforeSchematicPath?, afterSchematicPath?, doNotCopyBounds?, targetDoNotCopyBounds?, transformD4?, keepNotes?, changeNotes?, avoidNotes?, groupId?)`（两阶段示范迁移预览：输出候选补丁与例外清单，**不自动生效**）；
     * `reconcile_live(liveSchematicPath)`（三方账本只读回读实景手改、自动联动与冲突）。
   - **`render_view`**（顶层 `projectId, target("base"|"current"), layout, nightOverview, hideFluids, spectatorCut, focusBounds, views[1..4]`）：
     * `storyId`（取 `compactSkeleton.stories[].id`，非 `storyId` 键）、`cutY`（闭区间 `{min?, max?}`）、`target`/`bbox`、`eye`+`lookAt`、`fovDeg`(20–110)、`mode`、`nightMix`、`showDarkSpots`、`hideFluids`、`spectatorCut` 均位于 **`views[]` 项内**。
     * 剖切默认开启实心封口，透视山体/密闭室/地下红石传 **`spectatorCut: true`**（严禁传内部字段 `capCutFaces`）。
3. **登记方案 `propose_plan`**：
   - 必传 `projectId, expectedRevision, summary, preserveLineage, recycledAnchors, contrastTrimBlocks, plannedGroups`（非空，每项含 `groupId, description` 及可选 `bounds`），可选 `opId, registeredLandmarks`。
   - `pilot_bay` 为推荐样段组命名约定，`keep_as_is` 为留存/分组意图选择（均非额外参数）。每组写清 2–3 句中文设计理由；默认非阻塞，仅 `requireWebUiApproval === true` 时需工作台批准。
4. **提交施工 `script_apply` & 历史 `script_history`**：
   - **`script_apply`** 必传 `projectId, expectedRevision` 且四选一：`scriptPath`（优先）/ `scriptSource` / `patchPath`（外部 `GroupedPatchArtifact`）/ `candidateLitematicPath`（整稿核验通过即**生效推进工程迭代**；纯只读比对请用 `inspect_space(mode="compare_candidate")`）。可选 `summary, seed, skipRender, layout, nightPanel4, boundaryTruncated, opId`。
   - **`ok === true` 硬门槛**：必须同时满足写入承诺全兑现（`impact.allRequestedPromisesMet === true`）、离线审计通过（`auditSummary.passed === true`）且零暂停风险分支（`impact.pausedRiskBranches.length === 0`）；遇拦截/暂停须按坐标局部修正，绝不绕锁交差。
   - **`script_history`**（`list | get | rollback`，`iteration=0` 为原版底稿）：`get` 为只读查询（纯补丁版可能仅有 `patchPath`）；`rollback` 必传 `expectedRevision` 且会**改变当前生效迭代**，绝不用于临时回看。
5. **分组验证 `manage_groups` & 交付 `export_delivery`**：
   - **`manage_groups`**（`list | toggle | trial_revert | trial_revert_all`；`toggle` 必传 `expectedRevision`）：调 `trial_revert_all` 核查启用组独立回退回归与 `results[].remainingPromisesMet`。
   - **`export_delivery`**（必传 `projectId, expectedRevision`，可选 `outputPath, recycleFirst, allowDiagnosticDraft`，无 `opId`）：先确认 `auditSummary.passed === true`、核 `diff.totalChangedVoxels`、`auditSummary.builtAreaDarkSpots`、夜景与背面/檐底视角；严格审批开启时须由玩家签名批准当前成品，导出会执行落盘回读核验并附省料施工单（诊断草稿仅限工程导出目录）。

## 二、并发冲突同步、中文技法卡与兜底 CLI

- **并发防覆盖**：写操作必带 `expectedRevision: syncHeader.currentRevision`（支持 `opId` 幂等）；收到 `CONFLICT_REVISION_STALE` 时先读 `changesSinceRevision` 并拉取最新规则与分组重算，切勿只换版本号盲目重试。
- **按需加载 `get_guide(topic)`**：枚举为 `aesthetics | anti_ai_slop | roof_and_openings | palette_and_light | survival_rules | api_cheatsheet | all`。动笔前按需拉取 `api_cheatsheet` 与 `anti_ai_slop`。
- **兜底 CLI**：宿主 MCP 故障时用 `renoblock call <tool> --json '{...}'` 连接本机 MCP；玩家专属操作走工作台或 `renoblock player`。
