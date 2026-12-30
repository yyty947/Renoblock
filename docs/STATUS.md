# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**　**Wave 3 收口三路（后端 9 工具/CLI 接线 + WebUI 3 处极小闭环控件/水切面修复/技能校准 + 洁净外部目录 7 项 `npm pack` E2E）已全绿合入 `main` 并推送云端**（**155/155 离线单测 + 6/6 MC `1.21.11` 真机 `建筑15` + 7/7 洁净离线安装 E2E 全绿**），进入实景与真机验收阶段（`建筑16` 飞船局部结构升维 + 示范迁移至第二处 + 进游戏手改续接闭环）。
- **唯一权威路线**　[IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md)（三支柱战略 + 里程碑 C/D/E，以真实产品可靠好用为准绳）。WebUI 视觉大改冻结至 E（仅补最小闭环控件）。
- **项目约定**　GPL-3.0-only，已验证波次及时同步至 `origin`。
- **最后更新**　2026-12-30 22:08

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| _（当前无活跃目录锁）_ | — | Wave 3 全部代码波次已合入释放，进入实景与真机验收阶段 | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-30] Wave 3 收口三路 `/swarm` 合入 `main`（155/155 单测 + 7/7 洁净离线安装 E2E 全绿）**：① `w3-daemon-wiring` 保持精确 **9 MCP 工具**，补通 `projects(scan_world|create_from_world)`（含预算预检、`UNSET` 拒签正式建项与 W4 框外侦测器墙柱自动红锁注入）、`inspect_space(exemplar_preview|reconcile_live)`、玩家 REST/CLI（`world`/`compare`/`ledger`/`exemplar`/`gametest`）、P1-06 底稿既有连接差异诚实标注与 P1-08 底座坐标回译；② `w3-web-render-docs` 守住布局冻结落地 3 处最小前端补缺（`BottomDock` 永久否决/恢复与导出提示、审批失效重签条、全局设置 `allowAiBlueprintTextRead` 开关）、修 P1-10 水/岩浆切面 6 面实心封口 + `cutY ∩ target` 交集 + 实测 `spectatorCut`、按 3.2 节逐条校准中文 `SKILL.md`（精简至 `<4,500` 字符）/ `anti_ai_slop.md` / `guides.ts`；③ `w3-clean-pack-e2e` 强化 `pack-single-pkg.mjs` 纯 Node `.tgz` 净度门禁并落地 `scripts/verify-clean-pack-e2e.mjs`（独立空目录、隔离 `RENOBLOCK_HOME`、随机端口、真 WebUI、全部 7 主题中文指南与 9 工具闭环 10.8 秒全过）。
2. **[2026-12-30] Wave 2.5（15 项 P0 全清止血）+ `w3-gametest-runner`（破 `48³` 真机红石）四路 `/swarm` 合入 `main`（`1380da4`）**：真机 MC `1.21.11` 单批 21 秒跑通 `建筑15` 修复稿 PASS + 原坏稿预期 FAIL，同步落锁 `D-30`。
3. **[2026-12-30] Wave 1–2 中期双边严苛实码审计（[WAVE1_2_AUDIT_CODEX_20261230.md](WAVE1_2_AUDIT_CODEX_20261230.md)）**。
4. **[2026-12-30] Wave 2 四路 `/swarm` 并行交付合入 `main`（`b114caa`）**。
5. **[2026-12-30] Wave 1 四路 `/swarm` 并行止血、局部渲染提速（8.4×–13.4×）与实心/旁观者切面（`f41e43f`）**。

## 当前焦点

1. **真实建筑与真机端到端验收（不写新功能，专注验真）**：
   - `建筑16` 飞船局部结构升维（如封闭舷窗→可步入观景舱，同机位近景/内侧/背面对照）+ 提取「改前/改后/别这样改」三元组经 `exemplar_preview` 迁移至第二处并核查例外清单；
   - 真机 MC `1.21.11` 手改续接闭环：粘贴导出投影 → 玩家亲手改 1–2 格（带邻格自动连接）→ 保存重开 → `reconcile_live` 回读续改不覆盖手改、不复活永久否决；
   - 启动 Fluent UI 工作台由用户亲自点检 3 处最小新增控件（永久否决/恢复、审批失效重签、全局蓝图文字开关）。
2. **后续（D/E 阶段，当前严控不动）**：D1 单版 `.mca` 局部原子直写、D2 多版本/多格式、D3 跨区接缝与跨工程示范库、D4 条件 Mod M2、E 阶段 WebUI 解冻与 Tauri v2。
