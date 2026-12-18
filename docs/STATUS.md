# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**：**Step 4（Phase C）全套流水线、200-tick 官方无头 GameTest、资源包反事实、跨模型 CoT 诊断与 `建筑5` 5/5 匿名盲选揭晓完成（`35/35` 单测全绿）**；待用户拍板“是否用新 `deepseek-flash max` 64K 补跑 2–3 场定点摸底 vs 直接宣告 Milestone 0 收官进 **v0.1a**”
- **代码与协议状态**：**`GPL-3.0`**；`packages/{contracts,io,core,render,runner}` 五包全绿，**`35/35` 单测通过（0.99s）**
- **最后更新**：2026-12-19

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| *(当前无进行中的并行写入任务)* | — | — | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-18] Step 4 `packages/runner`、200-tick 官方无头 GameTest、跨模型 CoT 诊断与 `建筑5` 盲选池全通**：离线装入 `@earendil-works/pi-ai@1.3.0`，落地随机色块短码视觉预检（`deepseek-flash` 1.2s / `$0.000175` 通过）、6 阶段黑匣子（`00`–`06`）+ 集合判卷缓存 `03` + M3 4 字段设计单 + Node 子进程执行 + `$0` 纯规则换材基线 + `replay --from=03|04|05` + 完整原始思考链 `thinking_transcript.jsonl`；跑通 **Java 21 + MC `1.21.11` 官方无头 GameTest 200-tick 真机仿真**（`B8` 全橙锁+活塞链 356 块 PASS、`B13` 35 挂画 PASS、`B8` 拆画墙埋雷坏例 tick 202 如期 FAIL；`B5` 3 候选 3/3 PASS）；跑通 `未来概念2` + 互换贴图包反事实试验（100% 精准翻转选材，`$0.00036`）；完成 `B10`+`B4` 跨模型对比（`Neon Arm 1` 在 `B10` 将 `1.14+` 由 51% 降至 20.3%、深板岩/灯笼双归 0%；`Hydrogen XHigh` 解剖 DeepSeek 原始 CoT 揪出 4 项文档/配置小坑并确认无需 M4 静态色卡）；生成 **`建筑5`** 5 选 1 乱序匿名双面盲选池。
2. **[2026-12-18] Phase B 留活盲测复验、活塞链/审计/渲染精准收尾与开发用 3D 剖面工作台落地**：放行可推动活塞链实心块/实心爬线块/楼梯与挡水木门 1:1 换皮；补吊灯垂直依附检、基坐标对齐、纯客观 `styleDna`（`recycleStock` 仅生存生效）、16 色旗帜代理、`cut3d` 修复与零新依赖本地 3D 剖面工作台 `scripts/dev-viewer.mjs`。
3. **[2026-12-18] Phase B 四档锁、安全外扩、两翼轻积木、开放式室内识别与渲染/X 光升级通关**：落地 🟠 `ORANGE_RESKIN`、`ctx.expandBounds` + `trimAirBounds`、两翼轻积木、开放式 `stories[]`、修半砖邻面误剔除、`stripNatural` 与纯 CPU X 光。
4. **[2026-12-18] Phase A 全量盲测诊断与跨尺度评估收官**：完成检查 1、检查 2、跨尺度评估与方案 B 自由摸底。
5. **[2026-12-17] Step 1–3 冻结契约、I/O、渲染与核心引擎全线通关**：`contracts`/`io`/`render`/`core` 四包及首次里程碑只读盲审全清。

## 当前唯一焦点与无缝开工指引

- **下一步焦点（`/compact` 恢复后待用户拍板 2 项裁决 → 正式收官 Milestone 0 → 启动 v0.1a）**：
  1. **用户待裁决项**：① 确认 `建筑5` 盲选结果（用户 5/5 全中：E=原房、D=`$0`换材、A=DeepSeek、B=Neon 完整版、C=Neon 单退 `c1/chimney_sculpt` 烟囱）中 **Option B/C** 是否达到 M0 生存采纳过线标准；② 决定走 **方案 A（10 分钟定点补测：修坑+`max` 64K 的 DeepSeek 跑 `B10`+`B5` + 1 场中档模型跑 `B5` 摸清能力阶梯）** 还是 **方案 B（直接 M0 收官进 v0.1a）**；确认后释放待命的 `b10-arm1-neon` 与 `reno-holdout-n1`；
  2. **Step 5a（v0.1a 启动）**：按 [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) 与 `D-16`/`D-17` 落地无头 MCP + 极薄 Web 3D 审阅/涂锁/框选/导出工作台（顺手把速查表 3 段语法示例配平为木构/砖石/现代各占一条）。

## 非紧急优化备忘（Parking Lot · 不打断当前主线）

- **v0.1a 3D 交互台新增产品交互（`D-16` · 绝不提前拖入 M0）**：
  - 统一 **`ZoneIntentRule[]`**（3D/2D 框选一键贴预设：3 档强度 `reskin / light_remodel / deep_rebuild`、保护现实地标 `strict / tweakable`、可选 `allowMove` / `allowTerrainEdit`）；
  - **改造前设计方案确认闸门**（AI 简述翻新方案、保留原材与配光方向，用户确认/微调后再动工）+ **M6 可视色卡分支**（默认预选“保魂精修”，并排给同形变奏/跨风重塑块卡）+ **引导式需求澄清工作流**（参考 `/grill-me` 决策树并结合 3D 视口点选与风格对比卡）。
- **首次盲审与 `B3` 自由探索留存的轻量加固（v0.1a 顺手补齐）**：`resource-pack.ts` `.zip` 64 MiB 熔断 + 顶层目录剥离 + 大小写无关 `assets/`；`vanilla-assets.ts` Windows 防毒重试改名；`webgl-host.ts` 补探 `%ProgramFiles%`/`%LOCALAPPDATA%` Chrome；`computeBlockLight3D` 15→1 桶队列 + 楼梯/半砖分面挡光；`auditSurvival v2` 补岩浆近木/湖底薄顶/单块封口暗井扫雷；`locks.ts` 补村民交易格 `y+1` 活板门/工作站锁；`script-ctx.ts` 补 `withWallFrame`、`draftRef?` 及外扩后 BOM 坐标对齐。
- **v0.1a/v0.1b 独占小功能**：3D 夜景暖光 + MiniHUD 暗点红框、自动楼层切片/揭屋顶、`gl.SCISSOR_TEST` 拉帘对比、零拆毁 15 分钟快捷包、`RenovationSwatch` 吸管。
- **v0.2（Pillar B & 跨端扩展）**：多核流式 `.mca`/`.mcc`（相对地表 `DTM` 多高度层扫描）+ 2D 语义/红石 X-Ray + `RBush` + 保魂双轨大城美学闭环 + 多 Agent 4 原语 + Rust 基岩外包 CLI + 外部 Showcase。
- 本地测试集补充：`temp/存档或建筑/The House`（64 栋 15×15 超平坦区块建筑，原 1.10，`建筑4/6/7` 与外部留出 `建筑5` 出自此存档）；`建筑8` 红石屋原 1.11（均已对齐 `1.21.11`）。
