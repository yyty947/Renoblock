# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**：**Phase B 留活复验与收尾升级 + 开发用 3D 交互剖面工作台全绿通关（`31/31` 单测通过）**，准备无缝进入 **Step 4（Phase C）**
- **代码与协议状态**：**`GPL-3.0`**；`packages/{contracts,io,core,render}` 四包全绿，**`31/31` 单测通过（0.65s）**
- **最后更新**：2026-12-18

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| *(当前无进行中的并行写入任务)* | — | — | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-18] Phase B 留活盲测复验、活塞链/审计/渲染精准收尾与开发用 3D 剖面工作台落地**：完成 `B8`（403 格橙锁换皮 0 撞锁）+ `B10`（209/209 橙锁、0 玻璃漏缝、0 回归）`neon-xhigh` 二轮坦诚复盘 + `Carbon (High)` 第 4/5 点深度调研与独立审查；落地可推动活塞链实心块 `piston_push_chain_movable`、实心爬线阻断块、`qc_stair_reskin`/`piston_push_chain_stair` 与 `fluid_wooden_door` 1:1 换皮；补吊灯垂直依附刚性检 `UNSUPPORTED_ATTACHMENT`、审计基坐标对齐、残块去噪、纯客观 `styleDna`（`recycleStock` 仅生存生效，无火柴盒猜判）、M5 调色板遥测、M1 速查表去偏置与 2 行原语示例、`slice --iter N`、16 色旗帜轻量代理、`cut3d` 挑高/屋檐与前视锁定；零新依赖落地 `scripts/dev-viewer.mjs`（60fps GPU 实时 X/Y/Z 剖面滑块 + 原位对齐前后对比）。
2. **[2026-12-18] Phase B 四档锁、安全外扩、两翼轻积木、开放式室内识别与渲染/X 光升级通关**：落地 🟠 `ORANGE_RESKIN` 与 🟡 动物围栏换皮、稀疏原坐标锚定 `ctx.expandBounds` + `trimAirBounds`、`baseOffset` 全对齐与两翼轻积木、开放式 `stories[]`、修半砖邻面误剔除、`stripNatural` 与纯 CPU 全深度 X 光（`29/29` 全绿，9 组实拍图二次视觉复核全通）。
3. **[2026-12-18] Phase A 全量盲测诊断与跨尺度评估收官**：完成检查 1（`B4`×2 + `B8`×1 `hydrogen`）、检查 2（`B10`/`B12` `neon-xhigh`）、跨尺度评估（`scale-auditor`）及方案 B（`B3` 零预设自由摸底）。
4. **[2026-12-17] Step 3 核心大脑、Layer 0.5 黄金脚本与首次里程碑只读盲审通关**：落地 `packages/core` 三色锁、2-hop `updateShape`、4 项生存检、5 层原语与 `B4`/`B6` 黄金脚本，首次盲审 10 项 Bug 当场修清。
5. **[2026-12-16] Step 2 渲染管线、原版现下抽壳、高清无衬线布局与 `tRNS` 修复通关**：实现 `packages/render`（Mojang/BMCLAPI 现下抽壳缓存立删 Jar、`tRNS` 修复、`96×96` 最近邻对照图与 `1944×1548` 诊断卡）。

## 当前唯一焦点与无缝开工指引

- **下一步焦点（正式进入 Step 4 · Phase C，完成 Milestone 0 闭环）**：
  1. 落地 `packages/runner`（`@earendil-works/pi-ai` 接入 + 短码视觉预检 + `03` 读图与 M3 4 字段设计单 `preserve_lineage`/`retheme` + `runs/` 完整 6 阶段黑匣子与 `replay`）；
  2. 在 `B10` + `B4` 上跑极简 **DeepSeek vs Neon 跨模型风格/1.14+ 占比对照微实验**（实测 M1+M2+M3 效果，再凭数据决定弱模型是否需要 M4 色卡绑定）；
  3. 落地 **Java 21 + MC `1.21.11` 官方无头 GameTest 200-tick 真机仿真**（真机验 `ORANGE_RESKIN` + 新放宽的活塞门/楼梯/木门在 `B8`/`B13` 上 0 损坏）；
  4. 向用户索取外部封存 **`建筑5`** 完成防白卷双面盲选与成本评估，正式收官 M0。

## 非紧急优化备忘（Parking Lot · 不打断当前主线）

- **v0.1a 3D 交互台新增产品交互（`D-16` · 绝不提前拖入 M0）**：
  - 统一 **`ZoneIntentRule[]`**（3D/2D 框选一键贴预设：3 档强度 `reskin / light_remodel / deep_rebuild`、保护现实地标 `strict / tweakable`、可选 `allowMove` / `allowTerrainEdit`）；
  - **改造前设计方案确认闸门**（AI 简述翻新方案、保留原材与配光方向，用户确认/微调后再动工）+ **M6 可视色卡分支**（默认预选“保魂精修”，并排给同形变奏/跨风重塑块卡）+ **引导式需求澄清工作流**（参考 `/grill-me` 决策树并结合 3D 视口点选与风格对比卡）。
- **首次盲审与 `B3` 自由探索留存的轻量加固（v0.1a 顺手补齐）**：`resource-pack.ts` `.zip` 64 MiB 熔断 + 顶层目录剥离 + 大小写无关 `assets/`；`vanilla-assets.ts` Windows 防毒重试改名；`webgl-host.ts` 补探 `%ProgramFiles%`/`%LOCALAPPDATA%` Chrome；`computeBlockLight3D` 15→1 桶队列 + 楼梯/半砖分面挡光；`auditSurvival v2` 补岩浆近木/湖底薄顶/单块封口暗井扫雷；`locks.ts` 补村民交易格 `y+1` 活板门/工作站锁；`script-ctx.ts` 补 `withWallFrame`、`draftRef?` 及外扩后 BOM 坐标对齐。
- **v0.1a/v0.1b 独占小功能**：3D 夜景暖光 + MiniHUD 暗点红框、自动楼层切片/揭屋顶、`gl.SCISSOR_TEST` 拉帘对比、零拆毁 15 分钟快捷包、`RenovationSwatch` 吸管。
- **v0.2（Pillar B & 跨端扩展）**：多核流式 `.mca`/`.mcc`（相对地表 `DTM` 多高度层扫描）+ 2D 语义/红石 X-Ray + `RBush` + 保魂双轨大城美学闭环 + 多 Agent 4 原语 + Rust 基岩外包 CLI + 外部 Showcase。
- 本地测试集补充：`temp/存档或建筑/The House`（64 栋 15×15 超平坦区块建筑，原 1.10，`建筑4/6/7` 与外部留出 `建筑5` 出自此存档）；`建筑8` 红石屋原 1.11（均已对齐 `1.21.11`）。
