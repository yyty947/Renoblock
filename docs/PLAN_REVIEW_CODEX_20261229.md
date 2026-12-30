# Renoblock 里程碑 B 后战略、竞争力与 C–E 路线对抗性复审

> **复审日期**：2026-12-29 · **核验基线**：`main@a83204b`（含 A-patch `78cb22a` 与 `65131d9` 四项修复，及工作区待审草案 `docs/MILESTONE_B_WHITEPAPER.md`、`docs/IMPLEMENTATION_PLAN.md`）
> **复审立场**：独立战略顾问 + 挑刺首席架构师（不迎合、不泛泛肯定、只认代码与实验原件）
> **复核范围**：`AGENTS.md`、`docs/{STATUS,DECISIONS,MILESTONE_B_WHITEPAPER,IMPLEMENTATION_PLAN,PLAN_REVIEW_CODEX_20261226}.md`、`runs/milestone_b_*` 一手实证原件、`packages/{contracts,io,core,render,daemon,web}/src` 与 `node_modules/deepslate` 现网源码、`scripts/build-mc-1.21.11-snapshot.mjs`，以及本地竞品 `temp/strategic_eval/Archivox-main`（严格只读能力边界核验，零代码/提示词复用）。

---

## 执行裁决（先说硬话）

**总判：保留并锐化“活体世界无损翻新 + 可视治理与可反悔交付”的北极星，但必须退回当前 `IMPLEMENTATION_PLAN.md` 拟定的里程碑 C1–C5 草案。**

这份草案看似吸取了里程碑 B 的经验，实际上犯了三个会拖垮单人独立开发的致命错误：
1. **换皮膨胀，重演 12-26 复审打 🔴 1/5 的老病**：把“分页大世界、外部差分、三形态分类器、5 类空间角色本体、常驻预热 GameTest 服务器、三方账本、全仓 36+ 处单版本解耦、Java 1.18+ 多版本物理表、`.schem/.nbt`、`.mca` 副本写回、稀疏世界 L0/L1.5/SeamContract、Mod M2 静态渲染、Tauri v2 桌面壳”全塞进一个里程碑 C，单人真实工作量在 **3–5 个月以上**，且存在 4 颗必炸的契约返工雷。
2. **违背自己刚测出来的一手实证**：B1-Real 两位旗舰模型**共同建议降级/延后装饰性 Mod 静态渲染**（`runs/milestone_b_20261227_b15_real/debrief_synthesis.json:27`），B3/B4 刚确立“不跟强模型抢几何计算”，草案却一边在 C5 强塞 Mod M2（源码核查存在 `deepslate` 缺 `uvlock`、`multipart` 布尔崩溃与 `opaqueGrid` 邻面误剔黑洞三大暗坑），一边在 C2 堆砌易随模型变强而贬值的启发式形态分类与空间角色本体。
3. **连续两轮回避最关键的生死检验（零真房主采纳闭环）**：从 M0、A 到 B 全部在跑模型和合成/离线探针，**至今没有 1 位真实老存档房主在自己的日常世界里走完“看图选稿 → 关掉不喜欢的一组 → 拿材料施工或载入副本 → 重载再玩 7 天并留下来”**。在产品价值尚未被真房主用脚投票前，把 C 扩成多版本大世界平台 + Mod 渲染 + Tauri 安装包，是最高风险的沉没成本赌博。

| 复审维度 | 当前健康度 | 一句话硬伤诊断 |
|---|---|---|
| 1. 战略护城河与抗模型通胀 | 🟡 3/5 | 方向对，但把大量单人预算投向了“半年后会被更强模型+Python 抹平”的薄壳（形态分类、空间角色本体、JS 宏）和“撞进竞品主场”的伪卖点（Mod M2、Tauri） |
| 2. 混合流 vs 双端产品形态 | 🔴 2/5 | D-22 砍掉内置 AI 后，纯小白 MC 玩家根本无法用 Renoblock 施工（Tauri 救不了）；同时 `script_apply` 与外部差分若不收敛为单一补丁真源，将永久双倍维护 |
| 3. C1–C5 切分与单人承重 | 🔴 1.5/5 | **C4 一片里塞了 5 个独立里程碑**；`VersionContext` 晚到 C4 才抽、非红石粉信号锁晚到 C3 才补，必引发大规模跨片返工 |
| 4. 技术假设与源码现实度 | 🔴 2/5 | 低估 5 处硬核工程暗坑：250 万上限与 16³ 分页混淆、`postEditSnap2Hop` 外部差分无序性、`.mca` 1.18+ 写回复杂度、`gametest.Main` 根本无法常驻预热且放不下 `建筑15`、`deepslate` M2 剔除黑洞 |
| 5. 基线交付质量（A-patch 后） | 🟢 4/5 | 必须肯定：A-patch（`78cb22a`）与 `65131d9` 已扎实清零 12-26 复审的多项 P0（`EXPORT_REVISION_REQUIRED`、多区提示、`legacyTileSynced`、`disabledGroupIds` 继承、GameTest XML 漏洞与 180 红石截断）；底座本身健康，问题出在下一步贪多求全 |

---

## 一、战略定位、差异化与核心竞争力压力测试

### 1.1 竞品真实边界核验（停止自我安慰）

只读核验 `temp/strategic_eval/Archivox-main/`（v2.1.0）后，必须正视一个冷酷事实：**不能再把 Archivox 简单标签化为“1.20.1 空地造物 CAD”**。

- **对方已经落地的能力**：Windows/macOS Tauri v2 桌面安装包、13 顶层工具/10 域本地 MCP、**桌面端内置可选 BYOK 快速换材（服务半小白）**、16³ 分页 WebGL + 4 级 LOD、单区 1,600 万 / 多区 6,400 万格流式 `.litematic`/`.schem`、带 16 格只读邻域的 `.voxelsite` 多工程总装与可达性校验、Create/Copycats+ 专用亚体素模板。
- **对方已经铺好管道的 L3 威胁**：`Archivox-main/README.md:205` 已明确把 **「L3 · 已有运行世界治理与高版本适配」** 写进路线图，且 `packages/masterplan/src/{manifest,terrain,compile}.ts` 已具备 `world-target` 与实测地形叠建接口。
- **战略结论**：在单人开发约束下，**任何与 Archivox 正面对拼“桌面安装包质感、百万格分页流式引擎、通用 Mod 静态观感、大尺度总装画板”的投入，都是拿自己最弱的产能去撞对手已领先 6–12 个月的主场**。

### 1.2 未来 6–12 个月“模型能力通胀”压力测试

B3（Codex 用 Python 1.6 秒处理 1,387 万格体素）与 B4-B（双宿主零工作台手写 Python 6/6 全绿造出悬索桥呼应门架与挡土墙）已经证明：**前沿模型手写 Python/NumPy/SciPy 的几何算力与通用空间推理正在以季度为单位通胀**。据此对白皮书与 C1–C5 拟定能力做“抗通胀分层”：

| 能力分类 | 具体条目（来自白皮书 / C1–C5） | 模型越强时的价值走势 | 战略裁决 |
|---|---|---|---|
| **真护城河（随模型变强而更值钱）** | ① **GPU 真贴图 + 用户资源包视觉真值**（`render_view` 自由机位、局部 bbox Before/After、昼夜/剖切）<br>② **活体世界无损 I/O 与真实游戏物理裁决**（100% 实体/容器/计划刻保真、非红石粉状态锁、基于真机 `server.jar` 的前后合同验证、安全 `.mca` 独立副本）<br>③ **人机治理、可反悔与跨会话记忆**（3D 框选规则、依赖感知按组独立撤回、自动三方施工账本 `last-confirmed × current-site × candidate`、诚实 Recycle-First 生存 BOM） | **📈 显著升值**。<br>模型越敢大刀阔斧改，破坏半径越大，玩家越不敢盲信模型自述；而模型无论多强，**永远看不到用户自定义资源包渲染出的真实 3D 压迫感、永远无法仅靠 Python 替代 Mojang 真实 tick 引擎、永远无法替玩家行使局部否决权与跨周末记忆**。 | **重注核心，死磕到极致** |
| **高杠杆粘合层（轻薄、确定性、低维护）** | ① 统一外部差分接入协议（`GroupedPatchArtifact`）<br>② 确定性无误报物理/几何后检（单门 2 格净高、薄壁孤立柱/45° 穿缝、砌体浅空腔、`ENTITY_SURFACE_OVERLAP`、仅限连接态家族的间接邻接预览层）<br>③ 轻量客观探针（`point`/`query`/`heightmap`/局部 bbox `styleDna`/1 格薄共墙只读查询） | **➡️ 稳态高 ROI**。<br>代码薄（每项几十到两三百行）、确定性 100%、省去模型反复造轮子和踩坑的试错成本。 | **做薄做精，严格控制代码量** |
| **薄壳 / 伪差异化（半年内贬值或 ROI 倒挂）** | ① **M2 通用装饰 Mod 静态渲染（C5）**：B1 双模型已明言“高维护低决策收益”；`locks.ts:622` 对所有 Mod 块标 `RED`+黄缓冲，模型根本动不了，画出来几乎不提升翻新质量，却要背负无底洞维护。<br>② **`compactSkeleton` 三形态分类器 + Station Table + Change-Point 分段 + 5 类空间角色本体（C2）**：规则启发式遇到“城墙+桥+室内”混合体必然误分；半年后强模型拿到原始体素或 3 张视角图 + 20 行 Python 算得比写死的分类器更准。<br>③ **继续扩张 `script_apply` JS 宏原语**（`ctx.onCorridor` / `ctx.rasterize4ConnectedPath` 等）：B3/B4 已证明复杂任务强模型直接写 Python，再喂 JS DSL 属于逆潮流而行。<br>④ **在单版真档闭环前大干万格稀疏世界 `SeamContract` 与多 Agent 并发地基（C4/D）**：尚未验证单人单基地续玩闭环，先建万格分布式总装协议属于典型的“架构宇航员”。 | **📉 快速贬值 / 维护黑洞**。<br>既无法形成壁垒，又会吸干单人开发者的全部时间窗口。 | **坚决砍掉、瘦身或延后至 D/Post-v1.0** |

### 1.3 被低估 / 排错优先级的两大战略胜负手

1. **胜负手 ①（最高杠杆、排得太晚）：“真存档跨周末演进闭环（Read-Only Save → 选窗翻新 → 投影/副本交付 → 下次自动识别玩家手改续改）”**
   - 问任何一位玩了 3 年生存档的老玩家：*为什么绝不敢让 AI 碰自己的老家？* 不是因为缺少 Tauri 磨砂窗口，也不是因为角落里的装饰 Mod 方块显示成紫色占位盒，而是**① 导出/对齐/施工/回写太麻烦，② 怕静默搞坏红石、箱子、村民、刷怪光照，③ 下周自己手改了两面墙后 AI 全忘光又得重头讲一遍**。
   - B2-Hard 已经用实证跑出 **“三方施工账本让追问 3→0、耗时 -32%”** 的硬结果，但当前计划竟把它压在 **C4**（和 5 个重型模块捆绑），反而把脆弱的形态分类器（C2）和重型常驻 GameTest 服务器（C3）排在它前面！
   - **更致命的盲点**：纯生存玩家里相当大比例的人**排斥直接修改 `.mca`（视作开挂/绕过生存收集）**，他们要的是 **“读真档/投影 → 挑组撤回 → 诚实 Recycle-First 分期材料单 + 原位 `.litematic` 投影 → 手动盖完一半并微调 → 下周末自动对账续改”**；另一批创造/休闲/老档急救玩家才需要 **“独立 `.mca` CoW 副本写回”**。这两条交付路径共享同一个 **三方施工账本 + 依赖感知单组撤回** 心脏——必须把这颗心脏提前到 C2a，立刻用真实房主验真伪！
2. **胜负手 ②（对 B3“换皮僵化”的归因偏差）**：
   - C2 把 B3（`建筑16` 7 层密闭飞船）的“换皮僵化”归因为缺少 5 类“空间角色本体（`carvable_thick_shell` 等）”。但回看 `runs/milestone_b_20261228_b3_ship/debrief_synthesis.json` 与 `codex_debrief_synthesis.json`，双宿主在首轮发怵的真正原因有 4 条：① 首轮盲做**没有真贴图 3D 视口反馈**；② `19417` 对装饰活塞滥喷 **6,200+ 假红/橙锁**且把 43,772 格石船壳误标自然地形；③ 没有 **1 秒级局部 bbox Before/After 同机位渲染**供局部塑形迭代；④ 没有快速确定的破壳/堵门后检。
   - 换言之：**治好 C1 的假锁/石块误判 + 补上 1 秒级局部 bbox Before/After `render_view` + 薄共墙查询 + 门洞净高/破壳后检**，就能拿掉 80% 的换皮僵化，完全不需要发明一套臃肿的 5 类体素语义本体。

---

## 二、“不跟强模型抢算力”混合流 vs 双端产品形态一致性检查

### 2.1 必须戳破的“普通 MC 小白”幻觉（D-22 下的结构性矛盾）

把当前计划放在 **① 顶尖 Coding Agent 宿主用户** 和 **② 普通非程序员 MC 玩家** 两端对照，会立刻暴露一个被 Tauri v2 包装掩盖的结构性分裂：

- **查现网代码**：`packages/daemon/src/setup.ts:7` 支持的 6 个宿主全部是开发者工具（`agy | claude-code | codex | opencode | pi | dsh`）；同时 `D-22` 已永久砍掉内置 AI 聊天面板与 BYOK Agent Harness。
- **走一遍小白用户的真实路径**：假设 C5 花了两周做出漂亮的 Tauri v2 Windows 安装包（Win11 Mica 毛玻璃 ✨）。一位不会写代码的普通 MC 玩家下载安装、拖进自己的生存老家、在 3D 视口画好了禁改框，兴冲冲点击“开始翻新”——**结果弹窗让他去安装 Claude Code / Codex CLI / Antigravity，配置本地 MCP URL，开通 API/订阅，再把提示词粘去终端里让 AI 跑 Python 脚本！**
- **硬结论**：只要遵守 D-22（不内置 AI 对话与 Harness），**Tauri v2 桌面壳根本解决不了纯小白玩家的 0→1 门槛**，反而提前引入了 Rust/Cargo 跨平台构建、Node.js Sidecar 随包分发（`packages/daemon/src/script-runner.ts:43` 依赖本机 `process.execPath` 启动子进程！）、Windows 子进程僵尸回收、端口复用冲突与杀软误报整套运维税。

### 2.2 双写入管道的隐性分裂风险

如果不做底层抽象统一，C1 引入“外部 Python 候选/差分接入”后，Renoblock 会立刻分裂成两套平行维护的半残系统：
- **旧管道（`script_apply`）**：`packages/daemon/src/project-store.ts:1359–1405,2910–3058` 假定工程真源是一份可重跑的 `renoblock_<id>.mjs`，重启时重跑脚本、按行号索引 `activeGroups`、通过 `materialize()` 生成产物。
- **新管道（外部候选 `.litematic`）**：如果直接导入整份外部 `.litematic`——**致命后果 1**：`.litematic` **没有有序分组 `groupId`**，会直接废掉 Renoblock 最核心的护城河「WebUI 按组勾选与独立撤回」；**致命后果 2**：如果外部流不复用同一套锁防火墙、间接邻接预览、审计、0-VRAM Diff 高亮和三方账本，维护成本直接翻倍。

### 2.3 收敛方案：锋利、无分裂的单一产品主流程

**架构上统一写入货币，产品上诚实分层，绝不左右互搏**：

```mermaid
flowchart LR
    subgraph Producers["多种改动来源（上游解耦）"]
        P1["外部 Coding Agent<br/>Python / NumPy 算大几何"]
        P2["内置轻量 script_apply<br/>（冻结 DSL，适合 1k-30k 局部精修）"]
        P3["零 AI 入口<br/>玩家手改 / WorldEdit 候选 / 1-2 个确定性安全预设"]
    end

    GPA["唯一写入货币：GroupedPatchArtifact<br/>（紧凑调色板索引稀疏补丁 + groupId[] + 来源修订与血缘）"]

    subgraph Workbench["Renoblock 统一容器（真护城河）"]
        W1["四档物理/状态传播锁防火墙"]
        W2["间接邻接预览结算层<br/>（显式改动 / 衍生连接 / 暂停风险三栏）"]
        W3["确定性生存与几何审计 + 真机验证"]
        W4["WebGL2 真资源包 3D 审阅台<br/>（拉帘 / 0-VRAM Diff / 依赖感知按组开关）"]
        W5["三方施工账本 + 双轨无损交付<br/>（诚实 BOM + .litematic / 独立 .mca CoW 副本）"]
    end

    P1 -->|"写 10 行紧凑分组补丁 JSON/GZip"| GPA
    P2 -->|"原有 renovate(ctx) 产物"| GPA
    P3 -->|"单组/预设补丁"| GPA
    GPA --> W1 --> W2 --> W3 --> W4 --> W5
```

1. **统一唯一写入货币 `GroupedPatchArtifact`**：
   - 把**紧凑调色板索引分组补丁**（`palette[]` + `groups: [{ groupId, description, ops: [[x,y,z,pIdx], ...] }]`，gzip/二进制落盘）定为外部计算接入的**第一公民输入**（Python 10 行代码即可写出，且天然保住 `groupId` 分组撤回能力！）；整份候选 `.litematic` 仅作**退化单组导入**（显式标明无法按组拆撤）。
   - `GroupedPatchArtifact` 直接作为持久化的重启真源（不再重跑外部 Python，避免 `VoxelEditOp` 完整 JSON 在 `建筑16` 6.7 万改格下膨胀到 10–15 MB/轮）；`script_apply` 退居为它的一个内置可选生成器，保留小中型建筑 `edit_file` 微调手感，但**永久冻结新增高层 DSL 宏**。
2. **双端人群的诚实收敛（严守 D-22，却不把普通玩家拒之门外）**：
   - **v1.0 核心付费/重度人群**：明确锁定为 **“愿意搭配 GUI Coding Agent（Antigravity / Claude Code / Codex / OpenCode 桌面端）的老存档/蓝图玩家”**。WebUI 提供一键生成宿主配置 + 把 3D 框选/禁改/材料规则一键复制为“单行任务交接单”，这比早产 Tauri 外壳更能降低半小白门槛。
   - **零成本“零 AI 独立价值入口”**：统一 `GroupedPatchArtifact` 后，普通玩家（或 WorldEdit/Axiom/手改用户）**无需装任何 AI**，就能免费用 Renoblock 做“真实资源包 3D 拉帘对比 + 红石/实体/光照安全体检 + Recycle-First 净材料单”（后续还可附带 1–2 个纯程序确定性预设，如安全换材、檐下安全补灯，同时天然充当评测里的免费规则对照组 `R`）。
   - **Tauri v2 坚决移出 C，挪至 E 包装发布阶段**：先把 `127.0.0.1:19417` 本地 Web 工作台 + 核心引擎跑穿真房主闭环，再决定是否套桌面壳。

---

## 三、里程碑 C1–C5 与 D/E 切分、排序与单人承重审计

### 3.1 当前草案的 4 颗“必炸返工雷”

按草案 `C1 → C2 → C3 → C4 → C5` 的顺序硬推，单人开发几乎 100% 触发以下 4 次大规模返工：

1. **返工雷 ①：`VersionedPhysicsRegistry` 与 `DimensionId` 拖到 C4 才抽**
   - `IMPLEMENTATION_PLAN.md` §4 自己写着“先由主线程串行锁死全仓 36 处单版本耦合、`packages/contracts` 与 `DimensionId`”，正文却把它排在了 **C4**！这意味着 C1 的间接邻接层、C2 的新审计规则、C3 的新锁与 `gametest_run` 全都会继续硬编码 `loadMc12111Snapshot()` 和 `1.21.11`，到 C4 全部返工重写。
2. **返工雷 ②：非红石粉信号墙检测拆裂在 C1 与 C3**
   - 草案让 C1 改造 `postEditSnap2Hop` 遇到“疑似信号链暂停”，却把“非红石粉状态传播锁”放在 C3。查源码 `packages/core/src/update-shape.ts:116`，`postEditSnap2Hop` 本就硬跳过 `RED`/`YELLOW` 锁格——若把 ~80 行垂直墙柱/树叶/脚手架信号锁直接放进 C1 的 `locks.ts`（C1 本来就要改 `locks.ts` 修装饰活塞误锁！），两处需求一次闭环、零重复代码。
3. **返工雷 ③：`CoverageState` 与 `GroupedPatchArtifact` 不在 C1 定死，C4 写 `.mca` 与三方账本必重构**
   - 若 C1 的外部差分不携带 `explicitOps` / `derivedIndirectOps` / `baseVolumeHash` / `CoverageState（OBSERVED_BLOCK / OBSERVED_AIR / UNSET / PRUNED_VOID / READONLY_CONTEXT / WRITABLE_TARGET）`，到写 `.mca` 副本时就会把瑞士奶酪虚空边误写成空气区块，且做不了“依赖感知单组撤回”与“三方施工账本”。
4. **返工雷 ④：C3 强建基于 `gametest.Main` 的“常驻预热服务器”，与 C4 `.mca` 写回割裂**
   - `net.minecraft.gametest.Main` 根本不能常驻，且受限 `48×46×45` 结构模板（连 `建筑15` 的 `36×15×50` 都放不进！）。反之，如果先做 **单版 1.21.11 `.mca` 副本写回 + `server.jar` 冷加载/二次重载烟雾驱动（C2b）**，这套世界加载驱动直接被 C3 复用，**一次性突破 `48×46×45` 上限**，省掉重写一整套服务端执行器的返工！

### 3.2 拟定 C1–C5 及 D/E 逐项硬核裁决表

| 原草案条目 | 裁决 | 核心理由与具体落点 |
|---|---|---|
| **C1 · 250 万体素上限解绑 / 分页化** | **瘦身降级** | **严禁在 C1 做 16³ 全局分页**（跨 6 包重写，4–6 周）；只把 `litematic.ts` 与 `script-ctx.ts` 密集体素上限软抬至 **8–12M**（覆盖 `建筑16` 与 B3 的 49.5 万格样本），把 `audit.ts`/`locks.ts` 里的 `Int32Array(vol)` 改为稀疏队列，并让外部差分**彻底绕开 `script-worker` 与 `.v8` 序列化**。 |
| **C1 · 外部候选 / 分组体素差分接入** | **保留（升级为核心）** | 冻结唯一写入货币 **`GroupedPatchArtifact`**（紧凑调色板索引稀疏补丁为第一公民，整份 `.litematic` 为单组降级入口），让外部 Python 与 `script_apply` 汇入同一条锁/审计/渲染/分组撤回/交付管道。 |
| **C1 · 清零现网缺陷（石块、装饰活塞、`vanilla_approx`、35KB 载荷、`safeSet` 记账、单门净高）** | **保留** | 全部实锤、低成本高回报，直接清零。 |
| **C1 · `postEditSnap2Hop` 升级为间接邻接结算层** | **保留 + 严控边界** | 仅覆盖确定性视觉连接家族（`wall` 顶到底全柱级联、`fence`、`pane/iron_bars`、`stairs`），输出「直接改动 / 自动衍生 / 暂停风险」三栏预览；**严禁演变成 TS 版 MC 动力学模拟器**（动态触发交给真机）。 |
| **C1（原 C3 提前）· 非红石粉状态传播锁** | **调整顺序（提前至 C1）** | 与修装饰活塞误锁同改 `locks.ts`（~80 行），一步堵死 129 格垂直信号墙漏锁并让 `update-shape.ts` 天然跳过，零重复开发。 |
| **C2 · `compactSkeleton` 三形态分类器 + Station Table + Change-Point 分段** | **直接砍掉（退回轻量局部查询）** | 启发式分类在混合建筑上必翻车且易被模型通胀淘汰。替换为极薄确定性替代：① `skeleton.ts` 过滤地下天然溶洞噪声（`infested_stone`/`glow_lichen`）；② `inspect_space(probe)` 支持按 bbox 局部算 `styleDna`（直接解决桥与土路混匀）。 |
| **C2 · 5 类空间角色本体（`carvable_thick_shell` 等）** | **瘦身降级** | 砍掉 5 类语义本体；**仅保留 2 项 ~50 行的 100% 确定性几何真值**：① `ENTITY_SURFACE_OVERLAP`（挂画/展示框同面拉杆碰撞硬检）；② 只读 `wallThickness === 1` 薄共墙查询。 |
| **C2 · 4 项零误报后检 + 局部 bbox Before/After `render_view` + 中文 Skill 更新** | **保留（合入 C1 收尾）** | 直接命中 B3/B4 实锤短板（门洞净高、薄壁孤立柱/45° 穿缝、砌体浅空腔、1 秒级局部塑形对比），抗模型通胀。 |
| **C2 · 沿折线推进多机位胶片条** | **瘦身降级（延后至 D）** | 现有自由机位 `render_view(eye, lookAt)` 数组已可 1 次调用出 4 视角，不必专门写折线插值采样器。 |
| **C3 · 常驻预热 `gametest_run` MCP** | **瘦身降级（去“常驻”，改按需+破 48³）** | `gametest.Main` 是一次性退出进程，强做常驻 RCON 池维护成本极高（2GB 僵尸 JVM、Windows 文件锁、世界污染、双 Java 21/25）；**先做按需隔离 `gametest_run` MCP**，并复用 C2b 的世界副本加载驱动突破 `48×46×45` 上限；删掉原版命令不可直接观测的 `note_played` 承诺（改为状态上升沿/可选代理）。 |
| **C3 · 未改动基线逐字节透传 + 生电硬红线（高度图顶面/实体对齐/服务端指纹）** | **保留（归入 C3）** | 真护城河组件；但环境指纹（Vanilla vs Paper）先作提示信息与测试元数据，不写服务端特化仿真器。 |
| **C4 · 自动三方施工账本 + 依赖感知单组撤回** | **调整顺序（提前至 C2a！）** | B2-Hard 已实证高 ROI，是“老房续玩”与“3 位真房主验收”的直接胜负手，绝不该被多版本与 `.mca` 拖到 C4。 |
| **C4 · 全仓单版本解耦（`VersionContext` + `DimensionId` 接口层）** | **调整顺序（提前至 C0 契约冻结！）** | **先只做接口抽离与 4671 单提供者接入（1–2 天）**，不急着造 1.18–26.x 数据，彻底消灭 C1–C3 的新单版本债务。 |
| **C4 · 单版 `1.21.11` `.mca` 只读选窗 → 独立 CoW 副本写回** | **保留并单独拆片（C2b）** | 独立成片，专心打磨 8 KiB 头、`.mcc`、`entities/`、`poi/`、高度图/光照失效与崩溃恢复清单，并在真实副本上做 `server.jar` 冷启动 + 二次重载验收。 |
| **C4 · Java 1.18+ 全系多版本物理表 + `26.x` + `.schem`/`.nbt`** | **挪至 D（按需逐版开放）** | 多版本数据来源不齐（Maven 缺小补丁号、`ArticData` 许可/字段移位），`26.1` 目录与 Java 25 另成体系；在 1.21.11 真闭环通过后再依次开 `26.x`（验 `地下之家.litematic` `dv=4903`）与 `.schem`/`.nbt`，旧版（1.18–1.20.4）按真实用户需求排期。 |
| **C4 · B4 稀疏世界地基（L0 宏观图 + L1.5 扫描 + `PRUNED_VOID` + `SeamContract`）** | **拆分：`CoverageState` 留 C0，其余挪至 D** | `CoverageState`（含 `PRUNED_VOID`）只需 10 行契约定义放 C0 防返工；L0/L1.5 稀疏世界发现与 `SeamContract` 全部挪至 D，等真房主验证单建筑闭环后再投入万格大世界。 |
| **C5 · M2 标准 JSON Mod 静态渲染** | **挪至 D 末尾 / Post-v1.0** | 源码核实工期被严重低估（真实 10–15 天，见 §4.4），且与 B1 双模型建议及 D-13 红锁相悖；C 阶段坚持 **带命名标签的色块占位 + 100% 无损 NBT 透传**。 |
| **C5 · Tauri v2 桌面薄壳** | **挪至 E（发布收口期）** | D-22 下不解决小白核心门槛，过早引入 Rust/Sidecar/打包运维负担；WebUI 冻结期结束、核心闭环跑通后再在 E 一次性套壳。 |

### 3.3 建议重排后的单人精锐路线（C0 → C1 → C2a → 真房主门禁 → C2b → C3 → D → E）

- **C0 · 契约冻结与单版本接口抽离（2 天，零新功能）**：冻结 `VersionContext`（单接入 4671）、`DimensionId`、`CoverageState`（含 `PRUNED_VOID`）、`GroupedPatchArtifact` 紧凑稀疏补丁协议；拆掉新代码继续硬编码 `loadMc12111Snapshot()` 的根源。
- **C1 · 黄金混合容器 + 8 项现网缺陷与非红石锁清零（1.5–2 周）**：
  - 软抬密集体素上限至 **8–12M**（队列稀疏化 + 外部补丁绕开 `script-worker`/`.v8`）；
  - 统一 `GroupedPatchArtifact` 接入（外部 Python 分组补丁 + 退化单组 `.litematic` + 冻结 DSL 的 `script_apply`）；
  - 清零全部 8 项缺陷 + 提前并入 ~80 行非红石粉状态传播锁 + `ENTITY_SURFACE_OVERLAP` + 局部 bbox `styleDna` + 局部 bbox Before/After `render_view` + 仅限连接态家族的可预览间接邻接结算层 + 中文 Skill 同步更新。
- **C2a · 活体治理闭环：三方施工账本 + 依赖感知单组撤回（1 周）**：
  - 落地 B2-Hard 验证的自动三方对账 + 组合依赖单组撤回（与 C1 的 `derivedIndirectOps` 联动）+ 零 AI 独立验货入口。
  - **🚦 强制业务生死门（在投入 `.mca` 和真机大工程前执行）**：邀请 **3 位独立房主** 用自己的现役 `1.21.11` 建筑走完「原样 vs 规则 vs 普通助手 vs Renoblock」盲选 → 在工作台关掉 1 组 → 拿诚实 Recycle-First 材料单与 `.litematic` 施工或试玩 → 续改 1 次。**如果连 `.litematic` 闭环都留不住房主，立刻停扩底层、复盘痛点；只有留存信号成立，才放行 C2b/C3！**
- **C2b · 单版 `1.21.11` `.mca` 只读选窗 → 独立 CoW 副本写回与崩溃恢复（2–3 周）**：
  - 专注打穿 1 个版本的真实世界副本写回（`.mca` 扇区 + `.mcc` + `entities/` + `poi/` + 高度图/光照失效 + 未改动区块逐字节一致 + 写前清单断电恢复 + `server.jar` 冷加载与二次重载冒烟测试）。
- **C3 · 按需真机 `gametest_run` MCP + 生电红线（1.5–2 周）**：
  - 复用 C2b 世界副本驱动突破 `48×46×45` 结构上限，支持显式 `RedstoneTestContract`（逐刻状态轮询、`transition_skew`、`inventory_delta`、实体探针、A/B 对比、基线透传），在 `建筑15`（`36×15×50`）+ 1 处真实农场回归通过。
- **D · 按真用户拉动分批解锁（不再捆绑）**：多版本（先 `26.x` 后按需 `1.18–1.20.4`）与 `.schem`/`.nbt`；L0/L1.5 稀疏世界发现与跨区 `SeamContract`；空壳首晚可居化；Mod M2（若真用户强烈要求）。
- **E · WebUI 解冻收口 + Tauri v2 薄壳 + 留出样本验收与公开发布**。

---

## 四、代码库真实现状核验（逐项对照现网源码）

### 4.1 白皮书 §3.3 八项现网缺陷源码核实表

首先确认基线：**A-patch（`78cb22a`）与 `65131d9` 已关闭 12-26 复审的大部分交付 P0**（`packages/daemon/src/project-store.ts:3431,3553–3564` 已强制 `EXPORT_REVISION_REQUIRED`、透出 `sourceRegionCount` 与 `outputPath`、保留 `disabledGroupIds`/`rejectedGroupIds`；`packages/io/src/litematic.ts:257–266,546–564` 已实现 `legacyTileSynced` 双坐标同移；`packages/daemon/src/gametest.ts:613–696` 已修复 `<error>`/`<skipped>`/`timeout` 误绿；`packages/core/src/audit.ts:255–345` 已修复内门起点泄露）。

白皮书 §3.3 列出的 **8 项新现网缺陷全部在现网代码中实锤成立**，但其中 4 项存在白皮书未意识到的隐藏复杂性：

| # | 白皮书缺陷项 | 源码精准落点（已实锤） | 隐藏耦合与真实修复注意点 |
|---|---|---|---|
| 1 | 250 万体素导入上限 / `script_apply` 200 万格 18s 上限 | `packages/io/src/litematic.ts:26,397`（`DEFAULT_MAX_VOXELS = 2_500_000`）；`packages/core/src/script-ctx.ts:496`（`nextVol > 2_000_000`）；`packages/daemon/src/script-runner.ts:11`（`18_000ms`） | **不是改个常量就能解绑！** 详见 §4.2 内存与双进程序列化瓶颈。 |
| 2 | `skeleton.ts` 将建筑 `minecraft:stone` 误判为自然地形 | `packages/core/src/skeleton.ts:27`（`NATURAL_TERRAIN` 无条件包含 `stone`/`deepslate`/`andesite`/`granite`/`diorite`/`sandstone`/`tuff`） | 不可简单把 `stone` 移出集合（会误伤山体/洞穴基地）；需结合邻接地质/基岩/底部连通与人工包裹度区分自然岩体 vs 建筑石壳。 |
| 3 | 装饰活塞滥喷 2,246 格 RED QC/推拉锁 | `packages/core/src/locks.ts:793–832`（对任意 `piston`/`sticky_piston`/`dispenser`/`dropper` 无条件扩散 QC 邻格与 12 格推拉链，未检查周边是否存在任何触发源） | 保持活塞本体 `RED`，参照 Decision 1A 铁轨思路仅在 2 格 QC/驱动包络内存在红石触发源或连着黏液/蜂蜜块时才扩散 QC 与推拉链，改动可控（~40 行）。 |
| 4 | 漏检非红石粉状态传播链（129 格信号墙全 `GREEN`） | `packages/core/src/locks.ts:620–984`（无垂直墙柱/树叶/脚手架链检测）；`packages/core/src/probes.ts:203–240`（`traceNetwork` 无活板门→墙柱跃迁且 `maxNodes=512` 静默截断） | 注意防误锁城堡装饰高墙：仅锁定顶/底/侧邻接红石元件/活板门/活塞/侦测器或触及选区 Y 边界的连续墙柱（`h >= 6`）+ 4 邻水平面；`trace` 必须显式透出截断位置与原因。 |
| 5 | `skeleton.ts` 单栋盒状房屋假设 + 挂资源包仍报 `vanilla_approx` | `packages/core/src/skeleton.ts:400,1426–1524`；`packages/core/src/locks.ts:1022–1025`；`packages/daemon/src/project-store.ts:1270` | **`vanilla_approx` 根因已定位**：`project-store.ts:1270` 仅把 `customPackPaths` 传给 `createBaseAnalysisSnapshot` 存进 `versionPair`，**从未向 `extractHardFactSkeleton` 传递 `packOklabLookup` 与 `packOverriddenRatio`**（因 `core` 不依赖 `render`，缺一层 `daemon` 回调注入，~30 行即可根治）。 |
| 6 | `overview(skipRender=true)` 吐 33–35KB；`slice` 钳在 `48×48` 却吐 32–38KB | `packages/core/src/skeleton.ts:1523`（`JSON.stringify(compact, null, 2)` + 无截断 `clusters`/`facades`/`stories`）；`packages/daemon/src/mcp-server.ts:285–305`；`packages/core/src/probes.ts:344,404` | 低成本速赢：压缩 JSON、限制默认列表长度、大建筑按 `bbox` 切片或提供步长降采样。 |
| 7 | 单门堵头零告警；`safeSet` 跳过 `RED` 记 `blockedOpsCount=0`；`postEditSnap2Hop` 静默改 25 格 | `packages/core/src/audit.ts:785–805`（有绕行或创造模式即放行，无逐门净高检）；`packages/core/src/script-ctx.ts:687–706`（`safeSet` 遇 `RED` 直接 `return false` 未累加 `this.blockedOpsCount`）；`packages/core/src/update-shape.ts:66–207` | 前两项 1 天内可修清；`postEditSnap2Hop` 改造深度详见 §4.3。 |
| 8 | 缺薄壁孤立柱/45° 墙栅穿缝、砌体浅空腔接地检 | `packages/core/src/audit.ts:810–860`（CHECK 6 `UNSEALED_PANE_DIAGONAL_GAP` 仅覆盖 `*_pane`/`iron_bars`，漏了 `*_wall`/`*_fence`，无 `deg==0` 与下方 1–2 格空腔检） | 纯确定性静态检查，逻辑清晰，~120 行可落地且零误报。 |

### 4.2 五大高成本改造点的真实难度与乐观错判审计

#### ① 250 万体素上限解绑 vs 16³ 分页陷阱
- **现网内存与通信实测账本**：
  - `CanonicalVoxelIR`（`packages/contracts/src/index.ts:121–125`）：稠密 `presence(Uint8Array)` + `paletteIndices(Uint16Array)` = `3 B/格`；
  - `locks.ts:525–560`：`mask` + `openAmbientOcean` + `seen` + `queue(Int32Array)` = `7 B/格`；
  - `skeleton.ts:135–225`：5 张全量 `Uint8Array(vol)` + 聚类队列 = `10+ B/格`；
  - `audit.ts:37–96,241–367`：光照 BFS + `computeReachableFunctionalKeys`（2 张 `Uint8Array(vol)` + 2 张 `Int32Array(vol)` = `10 B/格`，改前改后各跑一遍）；
  - `script-runner.ts:16–19` & `script-worker.ts:58`：每次修改靠 `v8.serialize` 把整份 `baseIr + baseSnapshot + lockResult` 落盘再跨进程反序列化；
  - `mesher.ts:1278` + `scene-binary.ts` + `packages/web/src/engine/voxelEngine.ts:814,884`：`base` 与 `current` 各自整张单 VAO 上传显存，无分块裁剪；`http-server.ts:32` 限制 `.litematic` 上传 `16 MiB`。
- **结论**：把上限直接改成 `16M` 而不清 `Int32Array(vol)` 队列与 `.v8` 双进程拷贝，大建筑会直接 OOM 或撞 18s 超时；若按草案字面在 C1 做“分页化”，则等于推翻 6 个包重写 `CanonicalVoxelIR` 与 WebGL 引擎（至少 4–6 周）。**正确做法**：C1 仅软抬至 **8–12M**（单工作窗甜点）+ 队列稀疏化 + 外部补丁彻底绕开 `script-worker`/`.v8`，把 16³ 全局分页彻底踢出 C。

#### ② `postEditSnap2Hop` 改造成“可预览的间接邻接影响结算层”
- 现网 `packages/core/src/update-shape.ts` 仅 207 行，只管 `stairs / fence / pane / wall` 四族，硬限 2-hop，且第 116 行跳过 `ORANGE_RESKIN`/`YELLOW`（导致紧邻功能/铁轨缓冲区的旧墙不接），却放行 `GREEN`（会把未锁的 40 格垂直信号墙静默改掉前 2 格）。
- **三大真实难点**：
  1. **垂直墙柱级联远超 2-hop**：在 `y=40` 旁放 1 格实心块，`wall` 的 `up/tall` 会一路向下级联 40 格到 `y=0`；继续截断在 2-hop 会产出违背原版 MC 的错态。
  2. **外部差分没有写入时序**：Python 交来的是终态差分，系统不知道某处旧墙是“故意保持特殊态”还是“模型忘了重算邻接”，也不知道拆放顺序是否触发过活塞/侦测器脉冲。
  3. **极易滑向手写 MC 物理引擎的无底洞**：如果试图在 TS 里一并推导 `neighborChanged`/铁轨自动拐弯/水流蔓延/落沙/红石粉形状，必将陷入无穷版本边角 Bug。
- **工程收敛线**：**严格限定在 4 类纯视觉连接家族**（将 `wall` 改为顶到底沿柱追踪、上限 128 格），把计算拆成纯只读 `computeIndirectConnectionPreview(baseIr, candidateIr, lockResult)`，输出 `autoApplyDerived` / `pausedRiskBranches`（遇信号墙柱、锁区、选区边界自动暂停连同触发改动报人裁决）/ `preExistingAnomalies`；一切动力学交互交给 C3 真机。

#### ③ `VersionedPhysicsRegistry` 与 Java 1.18+ `.mca` 写回成本
- **单版本耦合实查**：正则扫 `packages/` 命中 `1.21.11` / `4671` / `Mc12111` 共 **36–43 文件（生产代码 16–23 文件）**，但真正的暗耦合藏在无版本号字样的代码里：`scripts/build-mc-1.21.11-snapshot.mjs:53–58` 把方块四个侧面的 `sturdy` 压缩成了单一布尔 `side`（丢失朝向面承重信息）；`mesher.ts:111` 与 `locks.ts:428` 硬编码 1.21.11 挂画尺寸表；`audit.ts:668` 按 `2860` 分流刷怪亮度；`gametest.ts:744` 写死 `pack_format: 94`。
- **多版本与 `.mca` 写回的乐观错判**：
  - B4-A 18.9 秒扫完 49,752 区块是**只读解析**；**无损写回**的难度高一个数量级——必须正确处理 8 KiB 区域头扇区重分配与防重叠、外部 `.mcc`（`compression | 0x80`）、`1.20.5+` LZ4 压缩与物品组件、`entities/r.x.z.mca` 与 `poi/r.x.z.mca`（床/工作站/村民跨文件一致）、`26.1+` 维度目录迁移（`dimensions/<ns>/<dim>/`）与新文件布局、同一老档内的混合 `DataVersion` 区块、高度图与光照失效（`isLightOn: 0` 在不同版本重载下的行为必须实测），以及写前清单断电恢复。
  - 同时 `net.minestom:data` 在 Maven 上并非每个补丁版齐备，`1.18–1.19` 依赖的 `ArticData` 存在字段移位与许可分列。把“全仓解耦 + 1.18+ 多版本物理 + `.schem/.nbt` + `.mca` 写回 + 稀疏世界 L0/L1.5/SeamContract”全塞进 C4，属于 **3–5 倍级别工期低估**。

#### ④ M2 Mod 静态渲染（`deepslate`）“4–6 天”工期的 5 个隐藏暗坑
实查 `packages/render/src/{mesher,resource-pack}.ts` 与 `node_modules/deepslate/lib/render/{BlockDefinition,BlockModel}.js`，**4–6 天是严重的局部乐观错判（真实无明显 Bug 落地需 10–15 天）**：
1. **`deepslate@0.27.3` 原生缺陷**：`BlockDefinition.js:25–48` **完全未读取 `variant.uvlock`**（方块旋转后贴图方向错乱）；`BlockDefinition.js:67` 对 `multipart.when` 执行 `states[k].split('|')`，遇到 Mod 常见的 JSON 布尔值（如 `"north": true`）直接抛 `TypeError` 崩溃！必须自写/魔改模型解析层与 UV 逆旋转矩阵。
2. **最致命隐藏耦合 —— `opaqueGrid` 邻面剔除黑洞**：`packages/io/src/snapshot.ts:44–57` 的 `UNKNOWN_MOD_PREDICATE` 对所有未知 Mod 方块默认写死 `occludes: true, lightBlock: 15, isFaceSturdyUp/Down/Side: true`；而 `packages/render/src/mesher.ts:1168–1176,1278` 直接据此写入 `opaqueGrid[i] = 1` 做 6 邻面剔除与 AO！一旦放开 M2 渲染，**任何非整块 Mod 装饰（椅子、柱子、Mod 栅栏、Mod 灯、Mod 玻璃）都会把相邻原版方块的面全部剔成透视黑洞并染上错误黑影**！必须额外编写“基于 JSON `elements[]` 几何覆盖率 + 贴图 Alpha 通道的每面遮挡反推器”，并与物理锁的保守谓词彻底解耦。
3. **全链路 `assets/minecraft/` 硬编码 + 4096² 图集静默丢砖**：`resource-pack.ts:226–340`、`mesher.ts:738–756,1244,1632` 全程硬编码 `assets/minecraft/` 且第 1632 行直接短路所有非 `minecraft:` 方块；`DynamicCpuAtlas`（`mesher.ts:199–206`）在图集超过 `4096×4096` 时会**静默 `continue` 丢弃纹理**，一加载含几十个高分辨率 Mod 的整合包即大面积紫黑格。
4. **生态长尾与上传 UX 缺口**：`fusion:model` 有独立的连接纹理 Schema，`neoforge:composite`、`tintindex`（`deepslate` 的 `BlockColors` 仅按原版 `name.path` 索引）、跨 JAR `parent` 继承都要兜底；且 `http-server.ts:33` 单包上限仅 `64 MiB`，缺少多 Mod JAR 目录扫描与覆盖顺序 UI。
5. **ROI 倒挂**：`locks.ts:622` 对所有 Mod 块锁死 `RED + 1 格 YELLOW 缓冲`，加上 B1 双模型明确反对投入，此项在 C 阶段性价比极低。

#### ⑤ 额外检出的重大错判：C3 常驻预热 `gametest_run` MCP
直接查 `packages/daemon/src/gametest.ts:273,702–887`，草案对 C3 的表述藏着 3 个硬壁垒：
1. **`net.minecraft.gametest.Main` 无法常驻预热**：它是加载 `--packs` 跑完 `--tests` 写完 `junit.xml` 即退出的批处理入口。若要真“常驻预热”，必须改跑标准 `server.jar --nogui` + RCON 协议 + 动态写入数据包 + `/reload`（还要解决部分版本 `StructureTemplateManager` 缓存不刷新、两轮测试间实体/掉落物/计划刻清场、Windows `session.lock` 句柄残留与 2 GB 僵尸 JVM 清理），工作量翻倍。
2. **现网结构模板硬卡 `48×46×45`**：`gametest.ts:273` 写死 `sx > 48 || sy + 2 > 48 || sz + 3 > 48`——**连 C3 自己点名要回归的 `建筑15`（`36×15×50`）都放不进去！** 这再次印证必须通过 C2b 的独立世界副本加载（或拼块加载）来打破 48³ 限制。
3. **原版命令无法直接观测 `note_played` 频次与音高**：原版 `.mcfunction` 没有 `note_played` 事件钩子，最多用 `note_block[powered=true]` 上升沿或邻格校频幽匿感测体（频段 11）做受限间接代理，绝不能在契约里承诺原版精确采集 `note_played` 频次。

---

## 五、终局收口：建议写入 D-29 的定稿条款与 3 个生死取舍

### 5.1 建议写入 `D-29` 的 8 条定稿条款清单

1. **战略聚焦与模型通胀红线**：明确 Renoblock 的不可替代护城河为三支柱——① **真实资源包 GPU 视觉真值与局部对照**；② **活体世界无损状态保真、非红石状态锁与基于真实 `server.jar` 的合约验货**；③ **人机可视治理（依赖感知按组单退 + 跨会话自动三方施工账本 + 诚实生存 BOM）**。永久停止扩张 `script_apply` 业务宏 DSL，不建启发式建筑形态分类器与 5 类空间角色本体。
2. **统一写入货币（`GroupedPatchArtifact`）**：以紧凑调色板索引分组稀疏补丁（含 `groupId[]`、显式改动、衍生间接改动、来源修订与血缘）作为唯一持久化与执行货币。外部 Python/NumPy 优先产出分组补丁保住单组撤回能力（整份 `.litematic` 仅作单组降级入口并告警）；`script_apply` 冻结 DSL 作为内置轻量生成器；同步开放“零 AI 独立对比/审计/BOM 入口”。
3. **C0 契约先行防返工**：动工 C1 前由主线程串行冻结 `VersionContext`（单接入 `1.21.11` / `4671`）、`DimensionId`、`CoverageState`（含 `PRUNED_VOID / READONLY_CONTEXT / WRITABLE_TARGET`）与 `GroupedPatchArtifact`，阻断后续切片继续产生单版本与空洞写回债务。
4. **C1 瘦身与合并**：将密集体素上限软抬至 **8–12M**（队列稀疏化 + 外部补丁绕开 `script-worker`/`.v8`，**不做 16³ 全局分页**）；清零 B3/B4 8 项现网缺陷并**把非红石粉状态传播锁（~80 行）从 C3 提前至 C1**；`postEditSnap` 升级为仅限 4 类连接态家族的可预览层（墙柱全高追踪、遇信号链/锁区/边界自动暂停）；仅保留确定性几何真值（`ENTITY_SURFACE_OVERLAP`、1 格薄共墙查询、局部 bbox `styleDna`、局部 bbox Before/After `render_view`）。
5. **C2 拆为 C2a / C2b 并插入强制真房主生死门**：**C2a** 率先交付自动三方施工账本 + 依赖感知单组撤回，随即用 `.litematic` + 诚实 BOM 完成 **3 位独立现役房主对照闭环（O/R/G/T）与续改验收**；确认采纳率与留存信号后，再推 **C2b**（单版 `1.21.11` 只读 `.mca` 选窗 → 独立 CoW 副本写回、崩溃恢复清单与 `server.jar` 冷/重载验收）。
6. **C3 务实降级真机 `gametest_run` MCP**：放弃强造常驻预热 RCON 池，改为按需隔离运行并**复用 C2b 世界副本驱动突破 `48×46×45` 上限**（实测覆盖 `建筑15` `36×15×50` + 1 处真实农场）；支持 `RedstoneTestContract` 状态轮询、`transition_skew`、`inventory_delta`、实体探针、A/B 对比与未改动基线逐字节透传；撤销原版直接监听 `note_played` 频次的失实承诺。
7. **三项高维护低紧迫任务明确移出 C**：Java `1.18+` 多版本物理表 / `26.x` / `.schem/.nbt` 与稀疏世界 L0/L1.5/`SeamContract` 统一挪至 **D** 按需逐项开放；**M2 Mod 静态渲染**挪至 **D 末尾或 Post-v1.0**（C 期维持带标签占位 + 无损 NBT 透传）；**Tauri v2 桌面薄壳**挪至 **E** 随 WebUI 解冻一并包装。
8. **双端产品诚实定位（遵守 D-22）**：v1.0 核心目标用户明确锚定“搭配 GUI Coding Agent 宿主的老世界玩家”，强化 WebUI 一键宿主配置与 3D 规则→单行任务交接单，兼顾“零 AI 独立体检与对比台”作为普通玩家免费入口。

---

### 5.2 决定 Renoblock 成败的 3 个核心取舍（及不做取舍的必然失败路径）

| 顺位 | 生死取舍（二选一，不可兼得） | 如果贪心不做这个取舍，最可能的失败路径 |
|---|---|---|
| **取舍 1** | **先拿“3 位真房主在 `1.21.11` 上真留用、真续改”的铁证（C1 → C2a → 门禁），还是先修“多版本 + 万格稀疏大世界 + Mod 渲染 + Tauri”的豪华基建？**<br>→ **必须先过真房主门禁，其余全部后置。** | 单人闭门硬啃 4 个月把 C1–C5 全做完，最后在 E 招来真实老玩家一试用，发现大家依然嫌“配外部 Agent 太烦”或“改完觉得不够像老家而一键全退”，4 个月写的多版本物理表、Mod 渲染和万格索引瞬间变成无人维护的精密遗迹。 |
| **取舍 2** | **把 Renoblock 做成强模型的“薄而不可替代的真相与治理容器（视觉真值 + 活体保真 + 合同验货 + 账本单退）”，还是继续往里面塞“空间理解本体 + 形态分类 + JS 宏 + 物理仿真器”？**<br>→ **死守薄容器边界，把计算让给强模型和真机。** | 半年后新一代理性模型用 20 行 Python 在任何复杂地形上吊打手写分类器与 JS 宏，Renoblock 却背上了数万行易碎启发式规则与自研物理补丁的维护债；同时在“大场景/Mod/桌面壳”维度被多人力或领先身位的 Archivox 正面碾压，两头失去不可替代性。 |
| **取舍 3** | **把外部 Python 计算与内置脚本彻底收敛到唯一写入货币 `GroupedPatchArtifact`（保住按组独立撤回 + 零 AI 入口），还是允许“整份 `.litematic` 导入”与“重跑 `.mjs` 脚本”双轨并行？**<br>→ **C0/C1 一次性收敛为单一补丁真源。** | 强模型迅速全面转向本地 Python 导出整份 `.litematic`，绕开了 `script_apply`，导致 Renoblock 最值钱的「按组勾选撤回」「依赖感知试退」「三方施工对账」在最主流的强模型工作流里全部失灵——Renoblock 退化成一个平庸的 `.litematic` 查看器。 |

---

## 六、终局态压力测试（补充校准）：剔除临时限制后，现计划 A→E 全部完美落地到底够不够赢？

> **本节刻意切换视角**：前五节重点核查了“推进过程中的排期过载、返工炸弹与源码现网缺陷”。本节**假设现计划的 A→E（包括 C1–C5、D、E）全部按预期完美落地、所有阶段性临时限制均已自然解除**，站在 2027 年完整成品形态上，正面回答：**这个终局产品在战略上够不够不可替代？还有哪些即使原计划 100% 完工也解决不了的硬缺口，需要额外增设新机制？**

### 6.1 严格剥离：“临时性限制” vs “终局结构性问题”

| 类别 | 具体条目 | 正确定位（不要混为一谈） |
|---|---|---|
| **临时性限制（随 C–E 推进会自然解除，不应拿来否定终局方向）** | ① 250 万体素上限、`18s` 脚本超时、`.litematic` 单格式、`1.21.11` 单版本硬编码；<br>② `vanilla_approx` 漏传、`stone` 误标自然地形、装饰活塞误锁、`overview`/`slice` 35KB 膨胀、`safeSet` 记账与单门净高漏检；<br>③ `gametest.ts` `48×46×45` 单结构模板上限与当前一次性启动方式；<br>④ 现网 `locks.ts:622` 对所有 Mod 块一刀切标 `RED` 且渲染紫盒（在终局态下，整合包玩家看清周边 Mod 装饰/机械的外观以便让 AI 做出风格协调的原版周边改造，是有真实视觉上下文价值的——此前反对把 M2 塞进 **C5** 是基于工期失真、剔除黑洞与 C 期优先级，而非否定终局价值）；<br>⑤ WebUI 当前冻结状态。 | 属于**工程排期与施工顺序问题**，按 C0→E 逐片消化即可，不构成终局战略死穴。 |
| **终局结构性问题（就算 A→E 100% 完美做完，依然会卡死或被追平）** | ① **Gate 6 审美上限与“安全 AI 味”天花板**；<br>② **D-22 永久禁内置 AI 导致的大众生存玩家触达断层**；<br>③ **游戏外操作割裂 + 联机生存服（SMP）无 `.mca` 权限盲区**；<br>④ **2027 年竞品（Archivox L3 落地）× 前沿模型原生 Python 的双向挤压**；<br>⑤ **Mojang 季度高频 Game Drops 下的单人终局运维面爆炸**。 | 属于**必须靠战略级新机制或明确取舍来破局的真问题**，原计划 A→E 全部落地也无法自动解决。 |

---

### 6.2 假如 A→E 全部落地：面对 2027 终局竞争，现有计划够不够？

把**完美完工的 Renoblock v1.0** 放进 2027 年的真实棋局：下方是**原生 Python/NumPy 能力再涨一截的前沿模型**，上方是**已落地 L3（已有运行世界读取+叠建）且自带 Tauri v2、6,400 万格 16³ 流式引擎、Create 亚体素和内置 BYOK 的 Archivox v3+**。

逐项核对就会发现：**即便 A→E 100% 完工，原计划里至少一半的投入（Tauri 桌面壳、多格式蓝图、大场景展示、静态 Mod 外观、通用可达性体检）只能帮 Renoblock 做到“不落后于 Archivox”，而无法形成代差。** 真正能把对手甩开代差的，仍然是“活体生存世界全生命周期演进”，但在当前 A→E 计划里，这个核心赛道恰恰缺少 **4 项决定终局上限的关键机制**：

#### 缺口 1 · 审美跃升与个人品味校准机制（当前计划最大的终局空白）
- **为什么 A→E 全部做完仍不够**：当前 C–E 90% 的工程力都花在“不弄坏、能读取、能回写、能分块”上；在“改得真正惊艳、且像玩家自己审美进化出来的”这件事上，计划里只有 D 阶段极其单薄的“客观分地点风格卡 + 同机位对比”。B3 与 B4 已经证明：安全指标 6/6 全绿时，模型依然会退化为“石砖 + 云杉 + 灯笼”的安全平庸味，或把某处地标符号机械铺满全线。
- **建议新增机制**：
  1. **同存档“风格供体（Style Donor）”与参考图锚定机制**：允许玩家在 3D 视口里直接圈出自己存档里**最满意的另一栋建筑**（或丢进 1–3 张参考图），由工作台提取可复用的客观构造特征（屋檐挑深、窗洞进深、坡度曲线、材质节奏层级与色值分布）作为改造锚点，而不是只靠文字提示词或全图统计均值。
  2. **可沉淀、可分享的“工艺技法包 / 构件语法库（Craft & Motif Packs）”**：不写死黑盒宏代码，而是让玩家与社区沉淀轻量中文工艺卡与局部细部参考（如不同建筑血统的檐口收头、山路挡墙排水口、港口系泊岸线语法），把“个人审美经验”变成可复用、可组合的资产，对冲竞品的 Skill 生态。

#### 缺口 2 · 真正面向纯生存与联机服（SMP）的“分期可执行施工交付”机制
- **为什么 A→E 全部做完仍不够**：当前交付偏重“导出终稿 `.litematic` + 平面净材料单”或“直接写回 `.mca` 独立副本”。但真实长线老玩家有两类高频刚需被漏掉了：
  1. **纯生存手盖党**：面对 4,000 格大翻新，平面 BOM 只能告诉他总共带多少料，无法解决“**拆旧墙时箱子/水/岩浆/村民怎么办、脚手架先搭哪、今天玩 1 小时做到哪步能安全下线不被苦力怕炸家**”。
  2. **多人联机生存服（SMP）玩家**：这是 Minecraft 最活跃的长期建筑群体之一，但他们**根本没有服务器 `.mca` 读写权限**，只能靠客户端投影手盖或有限的 WorldEdit 权限。如果产品终局把核心体验重度绑在本地 `.mca` 写回，会直接丢掉一大半最忠诚的重度玩家。
- **建议新增机制**：
  - **施工时序分期包（Phased Survival Build-Order Layers）**：把按 `groupId` 分好的改动，按**物理安全施工顺序**自动切为可逐阶段导入 Litematica 的有序分层投影（第 1 期：外部增筑与支撑加固 → 第 2 期：安全原地换皮/不暴露内部与箱库 → 第 3 期：屋顶/细部收口），每期独立配齐“本期携带材料 + 安全停工检查点 + EasyPlace 友好顺序”。这项能力纯生存单机与 SMP 联机通用，且 **Archivox 等绿地 CAD 工具完全没有基因去做**。

#### 缺口 3 · D-22 约束下的“零终端大众玩家触达桥”与游戏内回环减阻
- **为什么 A→E 全部做完仍不够**：即使 E 做出了精致的 Tauri v2 桌面端，只要坚持 D-22（零内置 AI 执行），不会折腾终端 Coding Agent 的大多数普通 MC 玩家依然被挡在门外；同时，即使熟练玩家也要反复经历“关游戏 → 开工作台 → 导出副本 → 启游戏进档看光影实感 → 发现门框窄了 1 格 → 关游戏回工作台”的高摩擦切换。
- **建议新增机制（仍严守 D-22，不自建重型 Agent Harness）**：
  1. **两层无摩擦入口**：① 把「零 AI 独立价值台（真资源包 3D 对比 + 活体红石/实体体检 + 诚实分期 BOM + 1–2 个确定性安全微调预设）」做成默认一等入口，让普通玩家零门槛先用起来；② 终局除对接 6 大程序员 Coding Agent 外，**优先适配主流大众图形化 MCP 桌面宿主**（以及在桌面端提供“托管检测/一键托管轻量开源 CLI 通道”的评估选项），避免把市场永久锁死在程序员小圈子里。
  2. **游戏内极薄只读伴侣桥（远期高杠杆杀手锏，Post-v1.0 可选 Fabric 客户端轻 Mod）**：哪怕不做游戏内重编辑器，只要提供一个几百行的客户端只读辅助——玩家在自己开着光影的游戏里走到某面墙前按快捷键打一个**「实景痛点针（坐标 + 视角 + 一句备注：这里挡视野/门太窄）」**直接同步进 Renoblock `zoneRules`，并能把分期施工进度自动回传三方账本——就能彻底打通“在游戏里真实游玩”与“在工作台里精准翻新”的最后一公里。

#### 缺口 4 · 抵御 Mojang 季度高频 Game Drops 的“声明式版本底座 + 玩法级真机合约”
- **为什么 A→E 全部做完仍不够**：Mojang 已进入**每年 4+ 次 Game Drops** 的高频破环节奏（`1.21.4 → 1.21.5 block_pos → 1.21.9 出生点加载移除 → 1.21.11 → 26.1 目录与 Java 25 巨变 → 2027 The Sift`）。如果终局产品背着“手写多版本特例代码 + 复杂 Mod 加载器兼容 + 跨平台桌面打包”的沉重维护面，单人开发者在发版后半年内就会被季度更新拖进无尽的补丁泥潭。
- **建议新增机制**：
  1. **版本能力矩阵声明化与自动 CI 体检**：把每个版本的物理表、数据包格式、实体锚点规则、维度路径和已验能力收拢到**纯数据化的版本声明包（Manifest + 自动生成脚本 + 自动化无头回归集）**，新 Game Drop 发布时优先跑自动体检并诚实分级开放（只读扫描 → 投影翻新 → `.mca` 写回），绝不为追全版本牺牲单人可持续性。
  2. **将真机合约从“红石电路”升维为“生存玩法合约（Gameplay Contracts）”**：终局的真机护城河不止测门和活塞，而是覆盖老玩家最怕坏的 4 类活体玩法——**红石机械时序、村民交易所寻路/补货、水流/冰道/矿车物流、存盘重载后状态守恒**——把“翻新完重载还能正常玩”变成竞争对手最难复制的硬信用背书。

### 6.3 终局战略补全总结：现有计划够不够？

- **结论**：**现有计划的“底盘方向”是对的，但即使 100% 按原计划落地，它在终局上仍偏像一个“更安全的建筑编辑器”，距离“老玩家离不开的活体世界演进伴侣”还差临门四脚**——① 审美跃升与同世界风格供体（解决“安全但平庸”）；② 面向纯生存与 SMP 的物理安全分期施工流（解决“改得漂亮但盖不下去/联机用不了”）；③ 不违背 D-22 的大众入口与游戏内实景打点桥（解决“只服务程序员与反复开关游戏”）；④ 玩法级真机合约与抗 Mojang 季度更新的瘦身维护面（解决“发版后被版本更新和竞品 L3 双重拖垮”）。
- **落地原则**：这 4 项不是要求现在再往里程碑 C 里加码，而是用来**校准 D–E 与 Post-v1.0 的终局北极星**——先把 C0→C2a 跑穿、用 3 位真房主验证最小核心闭环，再把原本打算花在“启发式形态分类、提前套壳、重型 Mod 渲染”上的精力，精准转投到这几项真正能拉开终局代差的机制上。

