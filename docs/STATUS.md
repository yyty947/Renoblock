# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**：**`建筑5` B/C 确认过线；`GLM-5.3-Flash max` 离线接入与 3D 工作台框选批注实机验通（`36/36` 单测全绿）**；按用户指示暂停于发真实模型请求之前，待下次指令一键并行启动 4 组模型实测（`DeepSeek max` + `GLM-5.3-Flash max` × `B5, B10`）+ `Helium XHigh` 思维链解剖后收官 M0 进 **v0.1a**
- **代码与协议状态**：**`GPL-3.0`**；`packages/{contracts,io,core,render,runner}` 五包全绿，**`36/36` 单测通过**
- **最后更新**：2026-12-19

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| *(当前无进行中的并行写入任务)* | — | — | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-19] `建筑5` 过线确认、`GLM-5.3-Flash max` 离线接入与 3D 工作台框选批注落地（`D-18`）**：用户确认 `建筑5` `Option B/C` 达标过线并锁测试口径 A；在 `packages/runner` 按用户实配完成 `glm-5.3-flash`（`openai-responses`、`max`、1M/131K、`probeMaxOutputTokens: 4096`、`clearThinking: true`）离线单测；升级 `scripts/dev-viewer.mjs` 支持 3D 点击两角框选、切面转选框、彩色高亮盒、`runs/` 自动发现、`user_annotations.json` 持久化与一键复制 Markdown/JSON（Chrome WebGL2 0 报错实机验通）；同步归档外扩滑块、外部点缀强度与渐进式动画/实时步骤回放设计。
2. **[2026-12-18] Step 4 `packages/runner`、200-tick 官方无头 GameTest、跨模型 CoT 诊断与 `建筑5` 盲选池全通**：离线装入 `@earendil-works/pi-ai@1.3.0`，落地随机色块短码视觉预检、6 阶段黑匣子、Node 子进程执行、`$0` 纯规则换材基线、`replay` 与 `thinking_transcript.jsonl`；跑通 Java 21 + MC `1.21.11` 官方无头 GameTest 200-tick 真机仿真；完成 `未来概念2` 反事实、`B10`+`B4` 跨模型对比与 `建筑5` 5/5 盲选揭晓。
3. **[2026-12-18] Phase B 留活盲测复验、活塞链/审计/渲染精准收尾与开发用 3D 剖面工作台落地**：放行可推动活塞链实心块/实心爬线块/楼梯与挡水木门 1:1 换皮；补吊灯垂直依附检、基坐标对齐、纯客观 `styleDna`、16 色旗帜代理、`cut3d` 修复与本地 3D 剖面工作台 `scripts/dev-viewer.mjs`。
4. **[2026-12-18] Phase B 四档锁、安全外扩、两翼轻积木、开放式室内识别与渲染/X 光升级通关**：落地 🟠 `ORANGE_RESKIN`、`ctx.expandBounds` + `trimAirBounds`、两翼轻积木、开放式 `stories[]`、修半砖邻面误剔除、`stripNatural` 与纯 CPU X 光。
5. **[2026-12-18] Phase A 全量盲测诊断与跨尺度评估收官**：完成检查 1、检查 2、跨尺度评估与方案 B 自由摸底。

## 当前唯一焦点与无缝开工指引

- **下一步焦点（待用户下达开工指令 → 跑完 4 组同口径跨模型测试 + `Helium XHigh` 思维链解剖 → 收官 M0 进 v0.1a）**：
  1. **待发 4 组并行实测（严格口径 A，未改提示词/外扩）**：`glm-5.3-flash` 先跑 2s 视觉短码 `preflight` → 并行跑 `DeepSeek-V4.1-Flash max` × (`B5`, `B10`) 与 `GLM-5.3-Flash max` × (`B5`, `B10`) → 视觉 QA 验图 → 派 `gemini-helium-xhigh` 深挖 4 份 `thinking_transcript.jsonl` 中的 `actually wait / wait / but wait` 硬回退、工具卡点、宿主独有增强建议与曾被强模型掩盖的问题 → 输出弱/中档提升对策及 M0 收口建议（结合 [model_benchmark_comparison_20261219.md](research/model_benchmark_comparison_20261219.md)）；
  2. **M0 收口 → Step 5a（v0.1a 启动）**：释放待命的 `b10-arm1-neon` 与 `reno-holdout-n1`；落地 `expandBounds` 放宽（默认 8 / 大扩 48 / 向上 96 / 取消静默截断）、无头 MCP 与极薄 Web 3D 审阅/框选批注/涂锁/导出工作台（顺手把速查表 3 段示例配平为木/石/现代各一条）。

## 非紧急优化备忘（Parking Lot · 不打断当前主线）

- **v0.1a 3D 交互台新增产品交互（`D-16` / `D-18` · 绝不提前拖入 M0）**：
  - 统一 **`ZoneIntentRule[]`**（由 `dev-viewer.mjs` 框选批注原型直接升格：3 档强度 `reskin / light_remodel / deep_rebuild`、外部点缀强度 `minimal / balanced / ornate`[纯提示词 + 1–2 格外扩豁免 + `c1/ext_ornament_*` 可关分组]、保护现实地标 `strict / tweakable`、可选 `allowMove` / `allowTerrainEdit`；高级选项页放**外扩上限滑块**）；
  - **改造前设计方案确认闸门** + **M6 可视色卡分支** + **引导式需求澄清工作流**。
- **v0.1b / 产品交互路线图新增（`D-18`）**：**渐进式建筑变化动画**（AI 放块/换块轻过渡动画，可一键关闭）与交稿后**纯前端实时渲染步骤回放**（不录视频，停在任意一步可点“此步不好/撤销/批注”直连定向修改）。
- **首次盲审与 `B3` 自由探索留存的轻量加固（v0.1a 顺手补齐）**：`resource-pack.ts` `.zip` 64 MiB 熔断 + 顶层目录剥离 + 大小写无关 `assets/`；`vanilla-assets.ts` Windows 防毒重试改名；`webgl-host.ts` 补探 `%ProgramFiles%`/`%LOCALAPPDATA%` Chrome；`computeBlockLight3D` 15→1 桶队列 + 楼梯/半砖分面挡光；`auditSurvival v2` 补岩浆近木/湖底薄顶/单块封口暗井扫雷；`locks.ts` 补村民交易格 `y+1` 活板门/工作站锁；`script-ctx.ts` 补 `withWallFrame`、`draftRef?` 及外扩后 BOM 坐标对齐。
- **v0.1a/v0.1b 独占小功能**：3D 夜景暖光 + MiniHUD 暗点红框、自动楼层切片/揭屋顶、`gl.SCISSOR_TEST` 拉帘对比、零拆毁 15 分钟快捷包、`RenovationSwatch` 吸管。
- **v0.2（Pillar B & 跨端扩展）**：多核流式 `.mca`/`.mcc`（相对地表 `DTM` 多高度层扫描）+ 2D 语义/红石 X-Ray + `RBush` + 保魂双轨大城美学闭环 + 多 Agent 4 原语 + Rust 基岩外包 CLI + 外部 Showcase。
- 本地测试集补充：`temp/存档或建筑/The House`（64 栋 15×15 超平坦区块建筑，原 1.10，`建筑4/6/7` 与外部留出 `建筑5` 出自此存档）；`建筑8` 红石屋原 1.11（均已对齐 `1.21.11`）。
