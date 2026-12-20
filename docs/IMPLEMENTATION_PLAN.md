# Renoblock 开工实施计划（Milestone 0 → v0.1 → v0.2 防打地鼠蓝图）

- **状态**：**Milestone 0 全部通关；Step 5a（v0.1a）切片 1 已验收收口（`D-21` 方案 A+ `4×1280×960` 独立图 + 1080p 2× 超采样落地，`47/47` 单测全绿，`B3` `0.75–0.86s` & 4 独立图 `536 KiB`）**，待命启动 **Step 5a 切片 2**
- **双支柱北极星**：**Pillar A（M0+v0.1）**“老生存存档翻新后长久可玩”；**Pillar B（v0.2）**“`2000×2000+` 超大创造城市群与多 Agent 协同”（M0 仅轻预留，绝不提前重开发）
- **关联文档**：[AGENTS.md](../AGENTS.md) · [ARCHITECTURE.md](ARCHITECTURE.md) · [RENOVATION_METHODOLOGY.md](RENOVATION_METHODOLOGY.md) · [GATE3_COST_AND_EVAL_PLAN.md](GATE3_COST_AND_EVAL_PLAN.md) · [DECISIONS.md](DECISIONS.md) · [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)

---

## 1. 纸面封顶与 M0 瘦身防膨胀声明（严禁提前编码）

以下模块已在 [ARCHITECTURE.md](ARCHITECTURE.md) 与 `D-14` 定义清边界，**在 Milestone 0 验证过关前严禁提前塞入 M0**：
- QuickJS-NG Wasm 沙盒 + 16K `Int32Array` 批量缓冲（M0 本地验证直接走 Node 子进程省 1–2 天，v0.1 守护进程对外时再接入）；
- 6 项深度生存体检（村民 24 挤压/POI、农田 `9×9` 含水、岩浆/避雷针火灾盒、冰雪融化、信标遮光玻璃、铜氧化漂移）与 3D 夜景暖光烘焙 / MiniHUD 3D 红框叠层（均排 v0.1）；
- `.mca` 流式引擎、2D 城市瓦片图、多 Agent 租约守护进程与基岩版 LevelDB/Rust 编解码（均排 v0.2）；
- **极简非阻塞与非实证项延后**：M0 Step 2 暂不做未经实证的黑白剪影图、4 阶眯眼明度图与 5 类低频方块实体代理（留待端到端过线后在 v0.1b 补齐）；Step 5 明确拆为 **v0.1a（先拿生存口碑的最小闭环）** 与 **v0.1b（内置 PI 面板与外围扩展）**。
- 复杂抽象空壳接口（`WorldChunkStore`、`EditionRuleset`、`leaseId`、`StyleContractRef` 等）、全自动重型园林分割、`smoothSkirt` 双边滤波与其余 4 复杂原语、`.schem`/`.nbt` 与 OptiFine CTM。

---

## 2. 开工第 0 步必须优先冻死的 5 大核心接口（`packages/contracts`，严控 `<= 220` 行纯 TS）

写任何业务实现前，由主代理独占先落盘并冻死 `packages/contracts/src/index.ts` 与唯一标准体素下标函数 `voxelIndex(x, y, z, size)`，避免并行开发合码打架：

1. **`CanonicalVoxelIR` & `OriginalSchematicFrame`**
   - 统一右手坐标系（`+X 东 / +Y 上 / +Z 南`）、四态体素（`UNSET | AIR | BLOCK | SKIP`）；
   - **铁律**：所有方块状态属性键值一律为纯 `string`（`Readonly<Record<string, string>>`，严禁 `boolean`/`number` 混用），区分 `blockId`（比材料）与 `stateStr`（核状态）；
   - 保留 `RawNbtSidecar`（含普通实体双版兼容 `1.21.5+ block_pos`/`sleeping_pos` 与旧版 `TileX/Y/Z`，以及脱敏 BE 元数据 `isNonEmpty`/`hasSignText` 与原版物品大类桶分布，**绝不暴露告示牌/改名原文**）、预留 `TransformD4`、回 Litematica 原位 1:1 对齐的 **`originalFrame: { format, sourceDataVersion, regionName, originalPosition, originalSignedSize, negativeShift }`**，以及超轻未来预留字段（`edition: "java" | "bedrock"`、`versionId`、`PalettePolicy`、`<clusterId>/<part>` 层次 `groupId`）。
2. **`BaseAnalysisSnapshot` & `ProjectVersionPair`**
   - 解耦 `targetDataVersion`（严格锁 `mcmeta` + 离线物理谓词快照规则）与 `renderAssetSource`（Mojang/BMCLAPI 现下原版缓存 + 任意自定义 `.zip`/文件夹资源包，全线不碰用户本地 `.minecraft` 目录，附 `isProceduralFallback` 与按方块 `visualDrift` 偏移标）；
   - 不可变导入快照包含：`EffectivePermissionMask`（`RED | YELLOW | CUSTOM_STATE | READONLY | GREEN`）、**`baseDefectFingerprint`（按 `(ruleId, posKey, causeSignature)` 键控豁免原房既有旧伤与原不可达空腔）**、按目标版本物理表与用户手动进度档/`PalettePolicy` 预筛的 `AvailablePaletteByRole`、以及 3D 锚定的 **`SpatialIntentPin[]`**。
3. **`TopologySkeletonJSON` (`02`) & `ComprehensionReceiptJSON` (`03`)**
   - **100% 纯程序自动派生的折叠式硬事实索引（不倾倒裸方块流，严禁手写冗余摘要防矛盾）**：精确尺寸、`schematicBounds / activeBuiltBounds`、剥离 `persistent=false` 天然树叶后的 **6-邻接保守中性聚类 `clusters[]`**、**4 格受限人工走廊地下空腔 `undergroundVoids[]`**、**普通未明绿灯小构造 `smallClusters[]`（不提前冻结，放权模型决定并自动隔离至独立可撤回图层组 `misc/cleanup`）**、楼板密度峰与 `verticalTiers[]`、正交立面片 `FacadePatch[]`（含 `innerClearance`、`prominence?`、外侧贴山/贴邻楼阻塞掩码 **`blockedOutwardFaces`** 及贴墙功能块/门/楼梯/悬挂实体精确坐标）、脱敏容器物品大类指纹与 5 类防翻车拓扑边；配套按需轻探针 `probe_region(bbox)`（压缩摘要，限 `<=5` 次）、`trace_network(pos)` 与 `inspect_pack_blocks(ids)`。
4. **`RenoblockScriptContext` (`ctx`) & 纯函数 `materialize()`**
   - 5 层正交 TS 脚本 API（见 [ARCHITECTURE.md §5.3](ARCHITECTURE.md)）：`base/current` 只读查询 + `withFrame(D4)`/`withWallFrame(u,v,d)`/多格复合件 + **单次原子删旧+改新** + 三态 **`writePolicy: "air_only" | "green_replace" | "replace_matching"`**（挑檐/挂灯/外框默认 `air_only`）+ WE/Axiom 式 `mask.*` / `pat.preserve` / `pat.cluster(60/30/10)` / `pat.autoshade` + **校准后的 M0 核心原语（增 `recladAndExtendRoof` 与可选安全补灯，原语为快捷键不限制强模型手写自由代码）** + `ctx.inGroup(groupId, meta, fn)`（固化组叠加序，预留 `draftRef?`）+ 显式种子 `ctx.rng(salt)`（**严禁 `Math.random()`**）；
   - 无状态纯函数 `materialize(snapshot, enabledGroupIds, manualPatch?)`：按确定性组序叠合稀疏 `IntentPatch`，在脏块上跑硬夹断 2-hop `updateShape`（严禁改写 `RED | YELLOW | CUSTOM_STATE` 与侦测器观察面）；退回任意组时**试退重跑 `materialize()` 并对保留组写入区做局部支撑/生存/光照复核**。
5. **`RunBundleManifest` (`00`) & `VerifyAndDeliveryReport` (`05`)**
   - 固化 `{ schema_ver, renderer_hash, primitives_ver, prompt_hash, seed }` 与 **4 阶段断点回执 `StageReceipt`**（`S1_COMPREHENSION` 绑 `baseVolumeHash` 永久缓存，`S2_BAY_PREVIEW` 默认低成本试手暂停点）；
   - 强制拆分 **`offline_checks`**（区分 `new_regressions` 新增回归 与 `inherited_warnings` 原房旧伤，且**通行/人体工学检查按 `Build Profile` 分级：`Creative Landmark` 仅非阻塞提醒允许模型忽略并豁免装饰空腔，`Survival Base` 仅对原可达核心生活动线硬保护**）与 **`live_mc_verified`**（真机/GameTest 实测）；施工单按 `groupId` 区分 `demolish[]`（带含水/塌方隐患标）、`inPlaceToolConvert[]`（原地去皮/涂蜡）与开启 **`Recycle-First` 就地回收折算**后按潜影盒打包的 `netPlace[]`。

---

## 3. 分步实施蓝图（Step 0 → Step 5 → v0.2，防打地鼠 + 每步肉眼验收）

> **版本与格式收敛纪律**：Milestone 0 **死锁单版本单格式**（已实测锁定 **`1.21.11` / `DataVersion 4671` / Litematic v7**，原生支持本机 Java 21 官方无头 GameTest）；v0.1 Tier-1 黄金真机支持收敛为 **`1.20.1`、`1.21.1/1.21.4`、`1.21.5+–26.x`** 的 `.litematic` + `.schem`；`1.14–1.19` 走离线 `mcmeta` 兼容档。

| 步骤 | 目标与严格范围 | 冻结代码 / 产物 | 单人肉眼直觉验收物证（不靠“单测全绿”） | 硬收口 / 止损线 |
|---|---|---|---|---|
| **Step 0**<br>*(✅ 已收尾 · 零代码)* | 在 3 栋真实 `1.21.11` `.litematic` 上完成 4 档盲测（0 上下文 `neon-xhigh` vs PI `deepseek-flash max`）并结合竞品实测校准收口 | `runs/step0_comprehension/STEP0_VERDICT_REPORT.md` + 锁定方案 ④ | 双模型在方案 ④ 均 `10.0/10` 且 DeepSeek 思考 Token 降 69%、3 栋仅 `$0.043`；同步复核抓出切图标题防叠字与纯自动硬事实 JSON 纪律 | 已收尾；直接在 Step 1/2 正式代码落实“纯自动硬事实 JSON + 大字零重叠排版” |
| **Step 1**<br>*(1–1.5 天)* | 主代理独占冻死 `packages/contracts`（`<=250` 行）+ 离线打包 `1.21.11`（`4671`）`mcmeta` 白名单与 **`net.minestom:data:1.21.11-rv2` 物理谓词快照**（1A 路线：~30 分钟拼装，边缘差由 Step 3 GameTest 兜底）+ 3 个 `16³` 合成黄金夹具 + `nbtify`+`fflate` `.litematic` v7 无损读写（含负尺寸、`negativeShift`、`1.21.5+ block_pos`、Litematica 瞬态状态归一化）+ 64 组合手性单测 + **纯物理保守中性聚类（6-邻接 + 4 格受限人工走廊地下 BFS + 脱敏物品大类指纹）**；同步备齐 4 样本基准（补 1 栋老生存斜顶房 + 1 栋封存留出房 + 1 块红石实体样块，`B2` 降为 I/O 与高层切片压测件） | `packages/contracts`、`packages/io`、`fixtures/synthetic/`、`1.21.11` 物理快照 + 真自动 JSON 回归报告 | ① `建筑1/2/3` 原样与外挑 1 格导出回 `1.21.11` Litematica 原位叠图：**旧墙 100% 重合零红框、箱子/熔炉/附魔台/告示牌/实体完好、挂画不镜像、零误报橙框假缺料**；② 完工立用真实自动 JSON 对 `B1/B3` 补跑一次 5 分钟 Step 0 识图回归排除假通关 | 严禁顺手写 `.schem`/`.nbt`/`.mca`；不做重型园林分割；单格式打穿即锁死 |
| **Step 2**<br>*(2 天 · 硬限时)* | 按瘦身版 3 层零着色器架构实现 `packages/render`：① **直接做极简 Mojang/BMCLAPI 现下 `client.jar` 抽壳缓存**（CLI `--accept-mojang-eula`，~150 行纯 TS，核验 SHA-1 仅抽 `assets/minecraft/` 并立删 `.jar`，全线不碰用户本地游戏目录）；② 支持 `.zip` 与文件夹版资源包叠层（同版原版贴图自动兜底、过滤 `*_e.png`、兼容 `min_format/max_format` 与 `.mcmeta` 第 0 帧）+ **`fast-png` OKLab 采色与粗糙度惩罚**；③ **2D 最近邻放大（Nearest-Neighbor）“原版 vs 当前资源包”高频方块并排对照图** + `visualDrift` 偏移标 + 按 ID 按需查图 `inspect_pack_blocks`；④ 单张 `4096²` CPU 图集 + 45 行 AO + **5 类高频代理（箱/床/告示牌/画/展示框；盔甲架/潜影盒画半透明朝向框）** + `cutY` 室内水平剖切 + 大字零重叠排版与自动构图 | `packages/render` + `cli render-card` + `inspect-pack-blocks` | 肉眼并排看 `建筑1/2/3` 真机 `未来概念2` 截图 vs 生成的**实材图 + 素模/锁叠层 + `cutY` 室内剖面 + 最近邻“原版 vs 资源包”高频方块对照图**：1 格凹凸有明暗、111 个机柜材质准确、最近邻对比像素锐利无糊边、文字零重叠、远景栅栏不黑不消失 | **硬限时 2 天**：M0 砍掉未经实证的剪影图、4 阶眯眼明度图与剩余 5 类低频 BE 代理（挪至 v0.1b）；3D 夜景延后 v0.1a |
| **Step 3**<br>*(2 天)* | 纯函数 `BaseAnalysisSnapshot`（红黄绿三色锁 + 冰道/水电梯/交易所/门厅卸货区保护 + 实体保护 + `customStateMask` + 旧伤指纹 + 折叠硬事实索引 + `probe_region`/`trace_network`）+ **原子删旧+改新 & 三态 `writePolicy`** + **校准后的 M0 原语**（`preserveReplace`、`planarFrameAndBand`、`recessedOpening`、**`recladAndExtendRoof`** [仅斜脊透缝垫底]、`distanceFieldRoof`、可选安全檐下 **`autoSpawnProofLight`**、`postEditSnap2Hop`）+ `materialize()`（固化组序 + 试退重物化支撑复核）+ **M0 4 项刚需生存检与 `Build Profile` 分级通行检查**（创造巨构仅提醒豁免装饰空腔）；**手写 2 栋老房 `<=35` 行 `golden_script.ts`（Layer 0.5 门禁）** | `packages/core` + 2 份 `golden_script.ts` | 并排看 **原房 vs `$0` 规则换材 vs `golden_script` 成品图** + 红黄绿锁高亮图 + 进真机/Java 21 无头 GameTest 跑 200 tick 验红石箱子、“单退屋顶组”与物理表边界准确度 | 6 项深度生存检延后 v0.1；原语与自动补灯仅为可选快捷键不限制强模型自由代码；手写脚本赢不了换材则**立刻停下修原语** |
| **Step 4**<br>*(2 天)* | 跑 `pi-ai` 随机色块短码视觉预检 → 接通 `03` 读图闸门（永久缓存，资源包显著改绘时加 1 句识包确认）→ 轻探针按需钻取（`probe_region` `<=5` 次/`trace_network`/`inspect_pack_blocks`）→ 首开间试改 → 2 轮盲审重编译完整 `runs/` 黑匣子 + `renoblock replay --from=03\|04\|05`；**M0 本地脚本用 Node 子进程**，严守 **1 栋 1 请求 + `max_output_tokens >= 32000`** 与 **L1/L2/L3 分级**；跑资源包换色反转 + 封存陌生老房**双面盲选** + 真机验收 | `packages/runner` + 完整 `runs/` 归档与双面盲选计分表 | 匿名乱序**双面盲选拼板**（外景 + 室内 `cutY` + 暗点标注 + 去标签施工账单，混入原样 / `$0` 换材 / 旗舰 / 快模型 / 单退一组后）+ 真实账单 `Cost per Accepted Delivery` | 持续赢不了 `$0` 换材则停在原型重审表征；仅单类建筑胜出则 v0.1a 收窄只做该类 |
| **Step 5a (v0.1a · Pillar A 最小口碑首版)**<br>*(切片 1 ✅ · 切片 2 ✅ 已收口 · 待命切片 3 → 4，见 `D-20`/`D-21`/`D-22`)* | **面向 6 大带终端宿主，落地“收敛版 Option B+ 单守护进程（端口 `19417`）+ 9 工具无状态 HTTP MCP（`scriptPath` 工作区原生文件编辑，零 `mcp-stdio`、零 Hook）+ 4 层解耦 Vite/React19/WebGL2 多工程工作台”**：<br>① **切片 1（✅ 已完成 · 提速 `<6s` + 方案 A+ 独立高清多图/1080p 2× SSAA + 宿主底座）**：共享着色器（`aLight`/`uNightMix`/GPU 裁剪）、天空光与无上限暗点、动态叠层拆分 + 1-bit DDA 底座、方案 A+（`layout: "separate"` 4×`1280×960` 2× SSAA 独立图总计 `<=600 KiB` + `layout: "grid"` `1624×1338` `<=350 KiB` JPEG + `focusBounds` 局部聚焦 + 弱机保护 + 无浏览器 2D 降级）、正交 2D 立面图、`skylight_deck`、`ctx.copyState`、静态 Linter 与紧凑 Diff、5 处 `resource-pack.ts` 修复、2 项高频生存检（岩浆近木 + 村民交易格 `y+1`）；<br>② **切片 2（✅ 已完成 · Daemon + 多工程隔离 + 9 MCP + 短 Skill/4 份原创技法卡 + 极薄 CLI）**：`proj_<8hex>` 隔离 + 自定义 `displayName` + `embedded_schematic` 零冗余存储、`Host`/`Origin` + 隐形 CSRF + `KeyedMutex`/`expectedRevision`/`opId` 环 + `?client=<h>&images=inline\|path&layout=separate\|grid`（OpenCode 自动 `path`、`dsh` 自动 `grid`）+ 无 Hook 三层同步（`revisionLog` 冲突回吐 + 无状态 `syncHeader`）+ 完整报告/原图双通道落盘 + SSE、`v8` 序列化 `<115ms` 隔离脚本 Worker、9 MCP 工具、~850 tok `SKILL.md` + 4 份原创 `references/*.md`、`start/stop/status/setup/gametest/call` CLI（`50/50` 单测绿，`B3` 端到端 `0.98–1.13s`）；<br>③ **切片 3（下一步 · `packages/web`，开工前先定型成熟 UI 库）**：4 层解耦 + 多工程选项卡、懒触发 Mojang EULA（带 BMCLAPI）、DDA 框选批注（含 `locked`/3 档强度/点缀强度/地标保护/外扩滑块）+ 一键复制变更提示、拉帘/夜景暖光/暗点红框/楼层切片/按组开关、接入教程 + 5 行复制给 AI 提示词、导出原位投影与 `Recycle-First` 净材料单；<br>④ **切片 4**：单包 `npm pack` 洁净机验证 + 200-tick GameTest + 盲审 + 4 栋跨档位复测（复测后联网精读建筑文献净室扩充技法卡） | `packages/daemon`、`packages/web`、`skills/renoblock/`、单包 `renoblock` | 玩家 `npx.cmd -y renoblock` 打开 `19417` → 建工程（或让 Agent 一条龙 `projects.create`）→ 仅需原版素材时勾选 EULA → 框选/审阅拉帘+夜景+暗点+按组开关 → 导出原位对齐投影与省料施工单；`B3`（`100³`）单次 MCP `script_apply <= 6s` & `<= 350 KiB` | 严守 `D-20`/`D-21`/`D-22` 瘦身红线：不自研内置聊天 Harness，不迁就无终端宿主，不引入 Hooks，不把 350 行模型求解器、4 项次要生存检、15 分钟快捷包、`.glb` 导出或大城 `.mca` 塞进 v0.1a |
| **Step 5b (v0.1b · 桌面安装包、多版本与几何拓展)**<br>*(v0.1a 口碑验证后启动，按 `D-22` 永久砍掉内置 PI 聊天面板/自建 Harness)* | 补齐跨版本与桌面端体验：**Tauri v2（系统 WebView2）+ NSIS/MSI 桌面安装包与系统托盘**（可选成熟 UI 库换皮）+ 补齐剪影/4 阶明度与其余 5 类 BE 代理 + Java 21 多版本物理谓词导出器（覆盖 `1.20.1/1.21.1–1.21.4/1.21.5+–26.x`）+ `.schem`/`.nbt` + `~350 行 block-model-solver.ts` + 其余 4 项深度生存检 + `smoothSkirt` 与 4 拓展几何原语 + `draft_component` & `RenovationSwatch` + `mods/*.jar` 静态渲染 + 正负点选分割 | 桌面安装包、`packages/web`、多格式/模型求解/草稿组件模块 | 玩家双击安装 Renoblock 桌面端，托盘常驻 `19417` 对接任意外部 AI 宿主，或在无 AI 模式下独立完成多版本 3D 看房、体检、框选与省料导出 | 严守 `D-22` 不自研聊天 Harness；绝不提前把 `2000×2000` `.mca` 流式引擎或多 Agent 租约合并塞进 v0.1b |
| **v0.2 (Pillar B 大城与跨端)**<br>*(v0.1 站稳后启动)* | 多核 `worker_threads` 流式 `.mca`/`.mcc`（**基于相对地表 `DTM` 的多高度层 Multi-Strata 扫描**、含 `26.1` 目录与 `entities/*.mca`、安全克隆回写 + 1-chunk 清光环）+ 2D 语义/地下红石 X-Ray 瓦片与**下钻缩微定位包** + **大城美学 4 层闭环**（`CityMasterplanJSON` 2D 色框/屋顶锚点 + 动脉与街区样板房配方双冻结 + 保魂优先双轨 [原城各异保原轮廓 / `RBush` 克隆盒 70/30 变奏+相邻互斥] + **按完整街道/街区岛切租约 + 软过渡带** + 0 成本跨界 OKLab/方差闸门 + Hillshade/45°鸟瞰/1.62m 街景盲审）+ 多 Agent 4 原语 + 基岩外包 Rust `bedrock-leveldb`/`bedrock-world` 单文件 CLI + 外部 Showcase（`TuffViewer`/`Chunky`/`BlueMap`）+ Python SDK | `packages/world-mca`、`packages/collab`、可选 Rust/Showcase 适配器 | 打开 `2000×2000` 城市存档 `<150 MB` 常驻内存秒览多层 2D/红石 X-Ray → 下钻 `<=192³` 街区保持全城上下文精修 → 多 Agent 并行零马赛克接缝、宏观与近景兼具回写副本 | 永久禁止自研 WebGL SVO、`DreamCubed` 扩散或硬套 `Overviewer`/`BlueMap` 进编辑循环 |

---

## 4. 单人 + Swarm / 多对话并行开发防返工 3 条硬规矩

1. **先冻接口再并发**：Step 1 由主代理独占先提交冻结的 `packages/contracts` 与 3 个 `16³` 合成黄金夹具；此后才允许并行开 2–3 个 Worker（如分别负责 `packages/io`、`packages/render`、`packages/core`）。
2. **禁止并行 Worker 碰公共根文件**：并行 Worker（尤其是 Swarm `workspace: "share"` 独立副本）**严禁修改**根目录 `package.json`、`package-lock.json`、`tsconfig.json`、`THIRD_PARTY_NOTICES.md` 与 `docs/STATUS.md`；统一由主代理预装依赖、登记/释放目录锁并合码验收。
3. **100% 确定性与单变量回放**：全仓禁止在算法中使用 `Math.random()`（全部走显式种子 PRNG）；每次调优或修 Bug 借助 `renoblock replay` 只改单一变量（渲染 / 骨架 / 提示词 / 原语），杜绝“改了一通分不清是变好还是运气好”的兜圈子。
