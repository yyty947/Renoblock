---
name: renoblock
description: 通过本地 Renoblock HTTP MCP 服务对既有 Minecraft Java 建筑进行同版无损翻新，在提升外观质感的同时保住原始轮廓、风格血统、红石机械、实体与生存可玩性。
---

# Renoblock 既有建筑翻新工作流

Renoblock 用于**改造既有建筑**，绝不破坏红石、箱库、村民、实体或生存可玩性。核心纪律：**先看透结构与锁区 → 尊重原建筑 `styleDna` 与留存意愿 → 样段先验再推广 → 视觉与审计双重验收**。

## 零、接手工作台已建工程与玩家专属权限红线

当用户已在 Renoblock 3D 工作台导入蓝图并做好前置设置，回到对话说「翻新当前工程」时：
1. **自动定位目标工程**：先调 `projects(action="list")`，优先取 `isActiveInWebUi === true`（否则取排第一的最新更新）工程，再调 `projects(action="overview")` 读取完整配置。
2. **静默遵守已设项（绝不重复追问）**：已配好的 `buildProfile`、`survivalFilter`、`edgePolicy`（非 `ask_if_cut`）、`activeResourcePacks` / `syncHeader.globalPacksStamp`、`syncHeader.activeConstraints.disabledGroupIds`、`zoneRules` 与 `requireWebUiApproval` 全部直接生效，开场 1 句确认已收到即可。若启用了自定义资源包或 `globalPacksStamp` 变更，选材前先调 `inspect_space(mode="pack_blocks")` 核色差。
3. **玩家专属权限红线（绝不越权）**：审批门禁（`requireWebUiApproval`）、保护区（`zoneRules`）降级或缩框、禁材黑名单（`survivalFilter.bannedBlockIds`）放松，以及对分组执行或恢复**永久否决（`manage_groups` 的 `decision="permanently_rejected"` / `permanentReject` / `restoreRejected`）**仅由玩家在工作台或 CLI 决定，AI 绝不越权修改。严格区分“**临时隐藏**（`decision="temporarily_hidden"`，仅用于预览对比）”与“**永久否决**（`permanently_rejected`，严禁擅自恢复）”。
4. **仅合并追问缺失的关键意图（至多 1 次、<= 3 条且均附默认推荐）**：
   - 翻新幅度与留存出口（平等提供**原样保留 `keep_as_is` / 轻度风化保旧 / 结构升维**，默认沿 `styleDna` 分层精修、保住原轮廓）；
   - 若含可居住室内且 `zoneRules` 未限定室内规则：确认是否允许微调室内布局/内饰；
   - 仅当 `edgePolicy === "ask_if_cut"` **且** `boundaryCutInterfaces` 命中裁断道路/铁轨/邻房断面时，补问 1 句无缝贴回还是独立收边。
5. **始终使用绝对路径**：`script_apply` 传 `recommendedScriptPath` 返回的**完整绝对路径**。

## 一、标准 5 步闭环

1. **建立或载入工程**：调 `projects(action="list"|"create"|"overview")`，读取 `syncHeader`、`compactSkeleton`、`analysisPaths`（含不截断 `elevations_NSEW.txt`）与 `recommendedScriptPath`。续改时按 `activeGroups` 的 `startLine..endLine` 用原生 `edit_file` 定点改对应分组。
2. **精准看房（消灭盲猜）**：
   - 先看 `overview` 4 图与 `compactSkeleton`（核 `styleDna`、`stories[].floorTag === "skylight_deck"` 天窗禁铺实、`boundaryCutInterfaces`）。
   - **按需钻取 `inspect_space`**（11 种模式）：`query`（全量方块表与坐标反查）、`point`（1–32 坐标精确属性与锁）、`slice`（`coords[]` 最多 6 层，查锁传 `target="base"`）、`elevation`（水下/重地形传 `skipNatural: true`）、`heightmap`（穿透树冠取自然地表）、`dark_spots`（按 `bbox`/`minY` 过滤建筑区暗点）、`locks` / `probe` / `trace` / `pack_blocks`，以及 **`export_workspace`**（导出不含告示牌/书本/物品自定义名原文的脱敏本地工区供外部计算）。
   - **精准 3D 看房 `render_view`**：传 **`storyId`** 或闭区间 `cutY: { min, max }` 剖切室内（**默认开启实心剖面封口 `capCutFaces`**，适合查看建筑剖面）；需看透山体内部、密闭室或地下红石时，传 **`spectatorCut: true`** 启用 MC 旁观者背面剔除。水下传 `hideFluids: true`；合围广场或中庭传自由第一人称相机 **`eye` + `lookAt` + `fovDeg`**。
3. **方案登记 `propose_plan`**：
   - 保持 `boundaryCutInterfaces` 标出的裁断铁轨/道路/通道口通畅，不对邻居切断面开假窗；选区紧贴四边且接边意图不明时动工前先问 1 句。
   - 传 `expectedRevision`、`preserveLineage`、`recycledAnchors`、`contrastTrimBlocks` 与 `plannedGroups`（附可选 `bounds` 便于工作台定位）。大型或重复立面优先建 **`pilot_bay`** 样段组跑通结构与同机位近景对照再推广；每组写明 **2–3 句中文设计理由**，老区或纪念结构允许直接提供 **`keep_as_is`** 原样留存选项。默认 `chat_or_ui` 非阻塞，仅 `requireWebUiApproval === true` 时等工作台批准。
4. **双通道提交与外部计算协同 `script_apply`**：
   - **标准脚本通道**：用宿主原生文件工具维护完整可运行 `.mjs`（每次从底座全量重编译），仅传 `scriptPath` 调用 `script_apply`；前几轮调逻辑传 **`skipRender: true`**，按部位拆 `ctx.inGroup(...)`。
   - **外部计算通道**：超大体量或需外部 Python/脚本批量计算时，先调 `inspect_space(mode="export_workspace")` 导脱敏本地工区，外部算好后通过 `script_apply(patchPath)` 提交分组差分 `GroupedPatchArtifact`（或传 `candidateLitematicPath` 做只读整稿对照）。
   - **零静默绕锁**：遇锁区/策略拦截、非法方块报错或间接影响暂停风险分支（`pausedRiskBranches`），必须查明坐标与原因局部修正，绝不绕锁交差。
5. **双重验收与交付**：
   - 确认 `auditSummary.passed === true`、核 `diff.totalChangedVoxels` 与 **`auditSummary.builtAreaDarkSpots`**，验夜景及背面/檐底视角；调 **`manage_groups(action="trial_revert_all")`** 一次验证全组独立回退无回归且保留组承诺均兑现；最后 `export_delivery` 输出原位对齐 `.litematic` 与省料施工单。

## 二、无 Hook 并发与冲突同步

- 所有写操作必带 `expectedRevision: syncHeader.currentRevision`（建议附 `opId`）。
- 收到 `CONFLICT_REVISION_STALE` 时先读 `changesSinceRevision` 吸收玩家在工作台新增的禁改框、禁材、永久否决或审批意见，调整后再用最新 `currentRevision` 重试。

## 三、按需加载中文技法卡与兜底

- 动笔前按需调 `get_guide(topic)`：`api_cheatsheet`（精确脚本 API + 安全原语 + 外部差分与剖切速查）、**`anti_ai_slop`**（样段先验、结构升维 4 步法、反灯阵、克制配料与 `keep_as_is`）、`aesthetics`、`roof_and_openings`、`palette_and_light`、`survival_rules`。
- MCP 不可用时的兜底 CLI：`renoblock call <tool> --json '{...}'`。
