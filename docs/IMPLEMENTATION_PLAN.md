# Renoblock 开工实施计划（Milestone 0 → v0.1 → v0.2 防打地鼠蓝图）

- **状态**：**Step 0 已收尾通关**（M0 死锁 **`1.21.11` / `DataVersion 4671` / Litematic v7**），仓库已正式更名 **Renoblock**、切换 **`GPL-3.0`** 并合入战略校准（`D-14`），**在新工作区直接启动 Step 1**
- **双支柱北极星**：**Pillar A（M0+v0.1）**“老生存存档翻新后长久可玩”；**Pillar B（v0.2）**“`2000×2000+` 超大创造城市群与多 Agent 协同”（M0 仅轻预留，绝不提前重开发）
- **关联文档**：[AGENTS.md](../AGENTS.md) · [ARCHITECTURE.md](ARCHITECTURE.md) · [RENOVATION_METHODOLOGY.md](RENOVATION_METHODOLOGY.md) · [GATE3_COST_AND_EVAL_PLAN.md](GATE3_COST_AND_EVAL_PLAN.md) · [DECISIONS.md](DECISIONS.md) · [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)

---

## 1. 纸面封顶与 M0 瘦身防膨胀声明（严禁提前编码）

以下模块已在 [ARCHITECTURE.md](ARCHITECTURE.md) 与 `D-14` 定义清边界，**在 Milestone 0 验证过关前严禁提前塞入 M0**：
- QuickJS-NG Wasm 沙盒 + 16K `Int32Array` 批量缓冲（M0 本地验证直接走 Node 子进程省 1–2 天，v0.1 守护进程对外时再接入）；
- 6 项深度生存体检（村民 24 挤压/POI、农田 `9×9` 含水、岩浆/避雷针火灾盒、冰雪融化、信标遮光玻璃、铜氧化漂移）与 3D 夜景暖光烘焙 / MiniHUD 3D 红框叠层（均排 v0.1）；
- `.mca` 流式引擎、2D 城市瓦片图、多 Agent 租约守护进程与基岩版 LevelDB/Rust 编解码（均排 v0.2）；
- 复杂抽象空壳接口（`WorldChunkStore`、`EditionRuleset`、`leaseId`、`StyleContractRef` 等）、全自动四层地形分割、`smoothSkirt` 双边滤波与其余 4 复杂原语、`.schem`/`.nbt` 与 OptiFine CTM。

---

## 2. 开工第 0 步必须优先冻死的 5 大核心接口（`packages/contracts`，严控 `<= 220` 行纯 TS）

写任何业务实现前，由主代理独占先落盘并冻死 `packages/contracts/src/index.ts` 与唯一标准体素下标函数 `voxelIndex(x, y, z, size)`，避免并行开发合码打架：

1. **`CanonicalVoxelIR` & `OriginalSchematicFrame`**
   - 统一右手坐标系（`+X 东 / +Y 上 / +Z 南`）、四态体素（`UNSET | AIR | BLOCK | SKIP`）；
   - **铁律**：所有方块状态属性键值一律为纯 `string`（`Readonly<Record<string, string>>`，严禁 `boolean`/`number` 混用），区分 `blockId`（比材料）与 `stateStr`（核状态）；
   - 保留 `RawNbtSidecar`（含普通实体双版兼容 `1.21.5+ block_pos`/`sleeping_pos` 与旧版 `TileX/Y/Z`，以及脱敏 BE 元数据 `isNonEmpty`/`hasSignText`，**绝不暴露告示牌原文**）、预留 `TransformD4`、回 Litematica 原位 1:1 对齐的 **`originalFrame: { format, sourceDataVersion, regionName, originalPosition, originalSignedSize, negativeShift }`**，以及仅 **4 个超轻未来预留字段**（`edition: "java" | "bedrock"`、`versionId`、`PalettePolicy`、层次 `groupId` 如 `"house1/roof"`）。
2. **`BaseAnalysisSnapshot` & `ProjectVersionPair`**
   - 解耦 `targetDataVersion`（严格锁注册表与物理规则）与 `renderAssetSource`（本机下载缓存或用户资源包，同时支持 `.zip` 与文件夹，附 `isProceduralFallback` 标志防纯色块瞎选材）；
   - 不可变导入快照包含：`EffectivePermissionMask`（`RED | YELLOW | CUSTOM_STATE | READONLY | GREEN`）、**`baseDefectFingerprint`（按 `(ruleId, posKey, causeSignature)` 键控豁免原房既有旧伤）**、按目标版本 `mcmeta` 与用户手动 `PalettePolicy` 预筛的 `AvailablePaletteByRole`、以及 3D 锚定的 **`SpatialIntentPin[]`**。
3. **`TopologySkeletonJSON` (`02`) & `ComprehensionReceiptJSON` (`03`)**
   - **100% 纯程序自动派生的硬事实 JSON（严禁纯算法瞎猜复杂地形语义，严禁手写冗余摘要防矛盾）**：精确尺寸、`schematicBounds / activeBuiltBounds`、楼板密度峰与 `verticalTiers[]`、正交立面片 `FacadePatch[]`（含 `innerClearance` 与贴墙功能块/门/楼梯/悬挂实体精确坐标）、5 类防翻车拓扑边与轻量化对称/周期线索；自动判卷与 `02` 共享同一份 `BaseAnalysisSnapshot` 真值。
4. **`RenoblockScriptContext` (`ctx`) & 纯函数 `materialize()`**
   - 5 层正交 TS 脚本 API（见 [ARCHITECTURE.md §5.3](ARCHITECTURE.md)）：`base/current` 只读查询 + `withFrame(D4)`/`withWallFrame(u,v,d)`/多格复合件 + **单次原子删旧+改新** + WE/Axiom 式 `mask.*` / `pat.preserve`（按 `blockId` 保属性） / `pat.cluster(60/30/10)` / `pat.autoshade` + **M0 五大核心原语** + `ctx.inGroup(groupId, meta, fn)`（层次命名、预留 `draftRef?`）+ 显式种子 `ctx.rng(salt)`（**严禁 `Math.random()`**）；
   - 无状态纯函数 `materialize(snapshot, enabledGroupIds, manualPatch?)`：只叠合稀疏 `IntentPatch`，在脏块上跑硬夹断 2-hop `updateShape`（严禁改写 `RED | YELLOW | CUSTOM_STATE` 与侦测器观察面）。
5. **`RunBundleManifest` (`00`) & `VerifyAndDeliveryReport` (`05`)**
   - 固化 `{ schema_ver, renderer_hash, primitives_ver, prompt_hash, seed }` 与 **4 阶段断点回执 `StageReceipt`**（`S1_COMPREHENSION` 绑 `baseVolumeHash` 永久缓存，`S2_BAY_PREVIEW` 默认低成本试手暂停点）；
   - 强制拆分 **`offline_checks`**（区分 `new_regressions` 新增回归 与 `inherited_warnings` 原房旧伤）与 **`live_mc_verified`**（真机/GameTest 实测），施工单按 `groupId` 区分 `demolish[]`（带含水/塌方隐患标）、`inPlaceToolConvert[]` 与按潜影盒打包的 `netPlace[]`。

---

## 3. 分步实施蓝图（Step 0 → Step 5 → v0.2，防打地鼠 + 每步肉眼验收）

> **版本与格式收敛纪律**：Milestone 0 **死锁单版本单格式**（已实测锁定 **`1.21.11` / `DataVersion 4671` / Litematic v7**，原生支持本机 Java 21 官方无头 GameTest）；v0.1 Tier-1 黄金真机支持收敛为 **`1.20.1`、`1.21.1/1.21.4`、`1.21.5+–26.x`** 的 `.litematic` + `.schem`；`1.14–1.19` 走离线 `mcmeta` 兼容档。

| 步骤 | 目标与严格范围 | 冻结代码 / 产物 | 单人肉眼直觉验收物证（不靠“单测全绿”） | 硬收口 / 止损线 |
|---|---|---|---|---|
| **Step 0**<br>*(✅ 已收尾 · 零代码)* | 在 3 栋真实 `1.21.11` `.litematic` 上完成 4 档盲测（0 上下文 `neon-xhigh` vs PI `deepseek-flash max`）并结合竞品实测校准收口 | `runs/step0_comprehension/STEP0_VERDICT_REPORT.md` + 锁定方案 ④ | 双模型在方案 ④ 均 `10.0/10` 且 DeepSeek 思考 Token 降 69%、3 栋仅 `$0.043`；同步复核抓出切图标题防叠字与纯自动硬事实 JSON 纪律 | 已收尾；直接在 Step 1/2 正式代码落实“纯自动硬事实 JSON + 大字零重叠排版” |
| **Step 1**<br>*(1–1.5 天)* | 主代理独占冻死 `packages/contracts`（`<=220` 行）+ 离线打包 `1.21.11`（`4671`）`mcmeta` 快照 + 3 个 `16³` 合成黄金夹具 + 基于 **`nbtify` + `fflate`**（补串联 GZip 与解压熔断）实现 `.litematic` v7 无损读写（含 `建筑1/2` 真实负尺寸、`negativeShift` 写回、`1.21.5+ block_pos` 普通实体与脱敏 BE）+ 64 组合手性单测 | `packages/contracts`、`packages/io`、`fixtures/synthetic/` | 把 `建筑1/2/3` “原样导出”和“向外挑檐 1 格导出”的 `.litematic` 进 `1.21.11` Litematica 原坐标叠在老房上：**旧墙 100% 重合零红框、箱子/熔炉/附魔台/告示牌/实体完好、挂画不左右镜像偏移** | 严禁顺手写 `.schem`/`.nbt`/`.mca`；单格式打穿即锁死 |
| **Step 2**<br>*(1.5–2 天 · 硬限时)* | 按 **3 层零着色器黑洞切法** 实现 `packages/render`：用户同意 EULA 后从官方源/BMCLAPI 现下 `1.21.11` `client.jar` 校验 SHA-1 仅抽 `assets/minecraft/` 存 3–6MB 缓存并删 Jar + **支持 `.zip` 与文件夹版资源包**（`未来概念2` 动态条截第 0 帧）+ **`fast-png` OKLab 采色与粗糙度惩罚** + 单张 `4096²` CPU 图集 + `deepslate` 45 行 AO + 10 类 JSON 代理模型 + **`cutY` 室内水平剖切** + 纯 TS 剪影/4 阶明度图 + **大字号零重叠排版**与二次轮廓构图 | `packages/render` + `cli render-card` | 肉眼并排看 `建筑1/2/3` 的 **真机 `未来概念2` 截图 vs 生成的 `2×2` 诊断卡与室内剖切图**：1 格凹凸有明暗、111 个熔炉/附魔台按资源包呈机柜、文字零重叠、远景栅栏不黑不消失 | **硬限时 2 天**：绝不碰多页图集 Shader，**3D 夜景暖光烘焙延后到 v0.1** |
| **Step 3**<br>*(2 天)* | 纯函数 `BaseAnalysisSnapshot`（红黄绿三色锁 + 实体保护 + `customStateMask` + 旧伤指纹 + 自动硬事实骨架）+ **原子删旧+改新** & **5 个 M0 核心原语** + `materialize()` + **M0 4 项刚需生存检**（**26 邻接**防悬空、Class C 创造块拦截与树叶强写 `persistent="true"`、箱盖 `isRedstoneConductor` + 悬挂物前后双查、80 行纯 TS `blockLight` 刷怪检）；**手写 2 栋房的 `<=35` 行 `golden_script.ts`（Layer 0.5 门禁）** | `packages/core` + 2 份 `golden_script.ts` | 并排看 **原房 vs `$0` 规则换材 vs `golden_script` 成品图** + 红黄绿锁高亮图 + 进真机/Java 21 无头 GameTest 跑 200 tick 验红石箱子与“单退屋顶组” | 6 项深度生存检（村民挤压/农田/火灾/冰雪/信标/POI）延后 v0.1；若手写脚本都赢不了换材则**立刻停下修原语** |
| **Step 4**<br>*(2 天)* | 跑 `pi-ai` 随机色块短码视觉预检 → 接通 `03` 读图闸门（永久缓存）→ 首开间试改 → 2 轮盲审重编译完整 `runs/` 黑匣子 + `renoblock replay --from=03\|04\|05`；**M0 本地脚本用 Node 子进程**，严守 **1 栋 1 请求 + `max_output_tokens >= 32000`** 与 **L1（~800–1000 tok）/ L2 按需 / L3 工具脚手架**分级；跑资源包换色反转 + 封存陌生老房盲选 + 真机验收 | `packages/runner` + 完整 `runs/` 归档与盲选计分表 | 匿名乱序盲选拼板（原样 / `$0` 换材 / 旗舰 / 快模型 / 单退一组后）+ 真实账单 `Cost per Accepted Delivery` | 持续赢不了 `$0` 换材则停在原型重审表征；仅单类建筑胜出则 v0.1 收窄只做该类 |
| **Step 5 (v0.1 · Pillar A 开源首版)**<br>*(Step 4 过线后启动)* | **按“审阅导出先行”搭 Pattern B 生存口碑工作台**：<br>① 浏览器 WebGL Orbit 视口（选游戏目录 + 原版现下弹窗 + **手动生存方块开关 & 3D 吸管排除/降权** + **前后拉帘对比 `gl.SCISSOR_TEST` + 夜景暖光 & MiniHUD 刷怪暗点红框 + 自动楼层切片/揭屋顶 + 相机永久链接** + 零浪费净材料单/原地斧头蜂蜡模式/一键平替）；<br>② Daemon + **`<10` 个无状态 `MCP 2026-07-28` 工具**（`opId`/`revision` + `CVE-2025-66414` 防护）+ **`@jitl/quickjs-ng-wasmfile-release-sync` + 16K `Int32Array` 沙盒**（Host 传 `stripTypeScriptTypes({ mode: "transform" })`）+ 完整 **`auditSurvival` v2** + `smoothSkirt`（双边滤波 + 6 条边界铁律）与 4 几何原语 + `draft_component` + `RenovationSwatch` + `mods/*.jar` 静态渲染；<br>③ 内置 PI 断点续跑面板 + `.schem`/`.nbt` 与半自动正负点选分割 | `packages/daemon`、`packages/web`、`SKILL.md` | 普通生存玩家零命令行：拖入 `.litematic` → 勾生存防雷开关 → 花约 ¥0.10 试改首开间 → 拉帘+夜景+刷怪红框+揭屋顶验货 → 退掉不喜欢的组 → 导出原位对齐投影与原地工具/潜影盒施工单 | 绝不提前把 `2000×2000` `.mca` 流式引擎或多 Agent 租约合并塞进 v0.1 |
| **v0.2 (Pillar B 大城与跨端)**<br>*(v0.1 站稳后启动)* | 多核 `worker_threads` 流式 `.mca`/`.mcc`（含 `26.1` 目录与 `entities/*.mca`、安全克隆回写 + 1-chunk 清光环）+ 2D 语义/地下红石 X-Ray 瓦片图 + `RBush` 不规则建筑批贴 + MCP 4 原语多 Agent 协同（动脉先冻/独占 3D 租约/`.vpatch`/共享黑板）+ **基岩版外包 Rust `bedrock-leveldb`/`bedrock-world` 单文件 CLI** + Job 3 外部美图外挂（`TuffViewer`/`Chunky`/`BlueMap`）+ Python SDK | `packages/world-mca`、`packages/collab`、可选 Rust/Showcase 适配器 | 打开 `2000×2000` 城市存档 `<150 MB` 常驻内存秒览 2D/地下红石 X-Ray → 点选街区进 3D 精修 → 多 Agent 并行零接缝冲突回写副本 | 永久禁止自研 WebGL SVO、`DreamCubed` 扩散或硬套 `Overviewer`/`BlueMap` 进编辑循环 |

---

## 4. 单人 + Swarm / 多对话并行开发防返工 3 条硬规矩

1. **先冻接口再并发**：Step 1 由主代理独占先提交冻结的 `packages/contracts` 与 3 个 `16³` 合成黄金夹具；此后才允许并行开 2–3 个 Worker（如分别负责 `packages/io`、`packages/render`、`packages/core`）。
2. **禁止并行 Worker 碰公共根文件**：并行 Worker（尤其是 Swarm `workspace: "share"` 独立副本）**严禁修改**根目录 `package.json`、`package-lock.json`、`tsconfig.json`、`THIRD_PARTY_NOTICES.md` 与 `docs/STATUS.md`；统一由主代理预装依赖、登记/释放目录锁并合码验收。
3. **100% 确定性与单变量回放**：全仓禁止在算法中使用 `Math.random()`（全部走显式种子 PRNG）；每次调优或修 Bug 借助 `renoblock replay` 只改单一变量（渲染 / 骨架 / 提示词 / 原语），杜绝“改了一通分不清是变好还是运气好”的兜圈子。
