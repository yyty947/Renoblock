# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**：**Milestone 0 全部门禁与跨模型排雷验收通关（`38/38` 单测全绿 + 6/6 真机 200-tick GameTest PASS，`D-19`）**；待用户一声确认释放待命 worker，正式转入 **Step 5a（v0.1a：无头 MCP + 宿主独有能力 + Web 3D 审阅/框选批注/涂锁/导出工作台）**
- **代码与协议状态**：**`GPL-3.0`**；`packages/{contracts,io,core,render,runner}` 五包全绿，**`38/38` 单测通过**
- **最后更新**：2026-12-19

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| *(当前无进行中的并行写入任务)* | — | — | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-19] 4 组跨模型实测、`Helium XHigh` 思维链排雷与 `DeepSeek max` A/B 验收通关（`D-19`，M0 收官就绪）**：跑完 `DeepSeek max` + `GLM-5.3-Flash max` × (`B10`, `B5`) 4 组口径 A 基准（4/4 真机 200-tick PASS）；经 `Helium XHigh` 深挖 152 万字原始 CoT 揪出并一次性修清 8 个被旗舰掩盖的 Harness 缺陷 + 落地 `expandBounds` 8/48 放宽与 `--debrief` 热缓存追问（`bd3dce3`，`38/38` 单测全绿）；`DeepSeek max` 复测 `B5` 从 `D+` 跃升为 1 轮零硬伤 `B-` PASS（14/14 分组试退 0 回归），`B10` 补出西门悬挑雨棚且 `render_view` 0 黑屏，并从两份热缓存 `debrief` 挖出正交立面图与写入 Diff 回显两项 v0.1a 核心宿主能力。
2. **[2026-12-19] `建筑5` 过线确认、`GLM-5.3-Flash max` 离线接入与本地 3D 框选批注落地（`D-18`）**：确认 `建筑5` `Option B/C` 过线；完成 `glm-5.3-flash` 接入配置与本地开发 3D 预览台（含一键启动脚本 `start-dev-viewer.bat` 并移入 `.gitignore`）。
3. **[2026-12-18] Step 4 `packages/runner`、200-tick 官方无头 GameTest、资源包反事实与 `建筑5` 盲选揭晓**：打通全套黑匣子流水线、Java 21 + MC `1.21.11` 200-tick 真机仿真、`未来概念2` 100% 反事实翻转与无透题双向风格保魂。
4. **[2026-12-18] Phase B / B+ 四档锁、活塞链/楼梯/木门放行、安全外扩与开放式室内识别通关**：落地 🟠 `ORANGE_RESKIN`、`styleDna`、16 色旗帜代理与全实心剔除。
5. **[2026-12-17] Step 1–3 冻结契约、I/O、渲染与核心引擎全线通关**：`contracts`/`io`/`render`/`core` 四包及首次里程碑只读盲审全清。

## 当前唯一焦点与无缝开工指引

- **下一步焦点（待用户确认 M0 正式收官 → 释放 `cot-auditor-helium` → 启动 Step 5a · v0.1a）**：
  1. **Step 5a（v0.1a：Pillar A 最小可爱版，按 `IMPLEMENTATION_PLAN.md §3` + `D-16`/`D-18`/`D-19`）**：
     - **无头 Daemon + `<10` 无状态 MCP**（`MCP 2026-07-28`、`opId`/`expectedRevision`、`CVE-2025-66414`）与 **v0.1a 宿主独有能力**（有状态 `patch_script` 增量编辑 + 快照回滚、静态 Linter + 写入前后 Diff 回显 + `ctx.copyState`、**正交 2D 立面图 Facade Elevation Sheet** + 全会话统一切片图例 + `skylight_deck` 地板标签、自动前后局部特写 Diff-Crop Zoom）；
     - **极薄 Web 3D 审阅/框选批注/涂锁/导出工作台**（从 `dev-viewer.mjs` 原型升格至 `packages/web`：Mojang EULA 弹窗、手动生存进度过滤与 3D 吸管、`ZoneIntentRule[]` 含 3 档强度/外部点缀强度/地标保护/高级外扩滑块、改造前设计方案确认闸门、按组一键开关 + Recycle-First 净材料单 + 零拆毁快捷包）；
  2. **v0.1a 落地后再跑小而精跨档位多样化基准**（4–5 栋覆盖粗糙房/红石屋/多层楼/木屋/资源包，横评 `Neon / Hydrogen / DeepSeek max / 本地 Qwen4 Q4`）。

## 非紧急优化备忘（Parking Lot · 不打断当前主线）

- **v0.1a 3D 交互台新增产品交互（`D-16` / `D-18` · 绝不提前拖入 M0）**：
  - 统一 **`ZoneIntentRule[]`**（由 `dev-viewer.mjs` 框选批注原型直接升格：3 档强度 `reskin / light_remodel / deep_rebuild`、外部点缀强度 `minimal / balanced / ornate`[纯提示词 + 1–2 格外扩豁免 + `c1/ext_ornament_*` 可关分组]、保护现实地标 `strict / tweakable`、可选 `allowMove` / `allowTerrainEdit`；高级选项页放**外扩上限滑块**）；
  - **改造前设计方案确认闸门** + **M6 可视色卡分支** + **引导式需求澄清工作流**。
- **v0.1b / 产品交互路线图新增（`D-18`）**：**渐进式建筑变化动画**（AI 放块/换块轻过渡动画，可一键关闭）与交稿后**纯前端实时渲染步骤回放**（不录视频，停在任意一步可点“此步不好/撤销/批注”直连定向修改）。
- **首次盲审与 `B3` 自由探索留存的轻量加固（v0.1a 顺手补齐）**：`resource-pack.ts` `.zip` 64 MiB 熔断 + 顶层目录剥离 + 大小写无关 `assets/`；`vanilla-assets.ts` Windows 防毒重试改名；`webgl-host.ts` 补探 `%ProgramFiles%`/`%LOCALAPPDATA%` Chrome；`computeBlockLight3D` 15→1 桶队列 + 楼梯/半砖分面挡光；`auditSurvival v2` 补岩浆近木/湖底薄顶/单块封口暗井扫雷；`locks.ts` 补村民交易格 `y+1` 活板门/工作站锁；`script-ctx.ts` 补 `withWallFrame`、`draftRef?` 及外扩后 BOM 坐标对齐。
- **v0.1a/v0.1b 独占小功能**：3D 夜景暖光 + MiniHUD 暗点红框、自动楼层切片/揭屋顶、`gl.SCISSOR_TEST` 拉帘对比、零拆毁 15 分钟快捷包、`RenovationSwatch` 吸管。
- **v0.2（Pillar B & 跨端扩展）**：多核流式 `.mca`/`.mcc`（相对地表 `DTM` 多高度层扫描）+ 2D 语义/红石 X-Ray + `RBush` + 保魂双轨大城美学闭环 + 多 Agent 4 原语 + Rust 基岩外包 CLI + 外部 Showcase。
- 本地测试集补充：`temp/存档或建筑/The House`（64 栋 15×15 超平坦区块建筑，原 1.10，`建筑4/6/7` 与外部留出 `建筑5` 出自此存档）；`建筑8` 红石屋原 1.11（均已对齐 `1.21.11`）。
