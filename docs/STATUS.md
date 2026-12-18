# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**：**Phase A 全量诊断与 Phase B 架构/工具/锁/渲染全面升级完成（`29/29` 单测 + 9 组真房实拍图全过）**，待跑 1 轮 Phase B 留活盲测复验后无缝进入 **Step 4（Phase C）**
- **代码与协议状态**：**`GPL-3.0`**；`packages/{contracts,io,core,render}` 四包全绿，**`29/29` 单测通过（0.65s）**
- **最后更新**：2026-12-18

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| *(当前无进行中的并行写入任务)* | — | — | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-18] Phase B 四档锁、安全外扩、两翼轻积木、开放式室内识别与渲染/X 光升级通关**：落地 🟠 `ORANGE_RESKIN`（`B8` 解放 509 格、`B13` 解放 101 格彻底消除斑点狗）与 🟡 动物围栏碰撞等价换皮；落地稀疏原坐标锚定 `ctx.expandBounds` + 导出自动 `trimAirBounds` 防 Litematica 空气拆迁红框及 `audit.ts` `baseOffset` 全对齐 + 2 条确定性穿帮体检（45° 薄玻璃漏缝与外墙残块）；落地选区配色翼（`swap`/`pick`/`familySwap`/`colorNear`/`paletteMatch`/`connectedFrom`/`belowRoof`）+ 空间塑形翼（`withSymmetry` 自动翻朝向、`onFacade`、`clone/stack/moveRegion`、`geo` 采样器）；修 `skeleton.ts` 屋顶 `dtm` 污染、开放式兼容 `stories[]`、防漏水 `trueExteriorAir` 门槛外门与建筑构造带，补 `probe` 带锁标尺切片 `sliceRegion`/`findLocks`；修 `mesher.ts` 半砖邻面误剔除悬浮贴图 Bug，加 `stripNatural`（去草花与草地火把）、纯 CPU 全深度顶/侧 X 光、`SE 35°+NW 235°` 默认四面覆盖、自动多楼层室内剖切卡与 `renderCustomViews` 批量按需视角（`29/29` 全绿，9 组实拍图二次视觉复核全通）。
2. **[2026-12-18] Phase A 全量盲测诊断与跨尺度评估收官**：完成检查 1（`B4`×2 + `B8`×1 `hydrogen` 盲做与拆盲盒访谈）、检查 2（`B10`/`B12` `neon-xhigh` 三阶段含盲区补拍与原始日志复查）、跨尺度理解临界点评估（`scale-auditor` + 独立源码核验）及方案 B（`B3` 零预设自由摸底与自我复盘）。
3. **[2026-12-17] Step 3 核心大脑、Layer 0.5 黄金脚本与首次里程碑只读盲审通关**：落地 `packages/core` 三色锁、2-hop `updateShape`、4 项生存检、5 层原语与 `B4`/`B6` 黄金脚本，首次盲审 10 项 Bug 当场修清。
4. **[2026-12-16] Step 2 渲染管线、原版现下抽壳、高清无衬线布局与 `tRNS` 修复通关**：实现 `packages/render`（Mojang/BMCLAPI 现下抽壳缓存立删 Jar、`tRNS` 修复、`96×96` 最近邻对照图与 `1944×1548` 诊断卡）。
5. **[2026-12-16] Step 1 冻结契约、1.21.11 物理快照、`.litematic` v7 读写与真 JSON 回归通关**：冻结契约、离线打包 235 KB Minestom 物理快照、真自动骨架回归 `19.5/20`。

## 当前唯一焦点与无缝开工指引

- **下一步焦点（先 `/compact` 轻装上阵 → Phase B 留活盲测复验 → 正式进入 Step 4）**：
  1. **Phase B 留活实测复验（`/compact` 后立跑）**：用全新 Phase B 沙盒（`temp/diag_runs/phaseB_retest_b10` 与 `phaseB_retest_b8`）跑 1 轮 `neon-xhigh`（走 `/swarm` 保 100% 无钩子盲测隔离），**交卷后先不释放模型**，把图呈给用户肉眼挑刺后再做统一复盘（含“弄清现状体验 + 验证盲区破口 + 新工具与四档锁手感”三类追问）；
  2. **Phase C（正式进入 Step 4）**：落地 `packages/runner`（`pi-ai` 随机色块短码预检 / `03` 读图闸门集合判卷 / `runs/` 完整黑匣子与 `replay`）+ **Java 21 + MC `1.21.11` 官方无头 GameTest 200-tick 真机仿真**（实跑验 `ORANGE_RESKIN` 改完 `B8`/`B13` 红石与挂画丝毫不坏）+ 索取外部封存 **`建筑5`** 完成防白卷双面盲选与成本评估。

## 非紧急优化备忘（Parking Lot · 不打断当前主线）

- **v0.1a 3D 交互台新增小巧思（`D-16` · 绝不提前拖入 M0）**：统一 **`ZoneIntentRule[]`**（3D/2D 框选区域或点选聚簇一键贴预设：**3 档翻新强度 `reskin / light_remodel / deep_rebuild`**、**保护现实地标 `strict / tweakable`** [默认软提示、仅显式标注后走硬锁、与 `allowMove`/`allowTerrainEdit` 冲突自动降级为 `tweakable` 并提醒、免责注明依赖模型能力、零侵入现有探索管线]、可选 `allowMove` / `allowTerrainEdit`）；另记远期产品交互：**引导式需求澄清工作流**（参考 `/grill-me` 逐步决策树思路但不限于纯文字，结合 3D 视口点选与风格对比卡帮玩家把模糊需求落清）。
- **首次盲审与 `B3` 自由探索留存的轻量加固（v0.1a 顺手补齐）**：`resource-pack.ts` `.zip` 64 MiB 熔断 + 顶层目录剥离 + 大小写无关 `assets/`；`vanilla-assets.ts` Windows 防毒重试改名；`webgl-host.ts` 补探 `%ProgramFiles%`/`%LOCALAPPDATA%` Chrome；`computeBlockLight3D` 15→1 桶队列 + 楼梯/半砖分面挡光；`auditSurvival v2` 补岩浆近木/湖底薄顶/单块封口暗井扫雷；`locks.ts` 补村民交易格 `y+1` 活板门/工作站锁；`script-ctx.ts` 补 `withWallFrame`、`draftRef?` 及外扩后 BOM 坐标对齐。
- **v0.1a/v0.1b 独占小功能**：3D 夜景暖光 + MiniHUD 暗点红框、自动楼层切片/揭屋顶、`gl.SCISSOR_TEST` 拉帘对比、零拆毁 15 分钟快捷包、`RenovationSwatch` 吸管。
- **v0.2（Pillar B & 跨端扩展）**：多核流式 `.mca`/`.mcc`（相对地表 `DTM` 多高度层扫描）+ 2D 语义/红石 X-Ray + `RBush` + 保魂双轨大城美学闭环 + 多 Agent 4 原语 + Rust 基岩外包 CLI + 外部 Showcase。
- 本地测试集补充：`temp/存档或建筑/The House`（64 栋 15×15 超平坦区块建筑，原 1.10，`建筑4/6/7` 与外部留出 `建筑5` 出自此存档）；`建筑8` 红石屋原 1.11（均已对齐 `1.21.11`）。
