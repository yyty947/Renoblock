# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**　**Wave 4（4A 引擎规则校准与工具减负 + 4B 渲染抗闪烁与 WebUI 痛点收口）已全绿合入 `main` 并推送云端**（**185/185 离线单测 + `--strict-p0` 外部洁净目录 7 项 E2E + `建筑16` `focusBounds` / `floorplan_cutaway` 视觉 QA + MC `1.21.11` 真机 `建筑15` 全绿**），随时可供用户二次实测体验。
- **唯一权威路线**　[IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md)（三支柱战略 + 里程碑 C/D/E，以真实产品可靠好用为准绳）。WebUI 整体视觉主题冻结至 E，已完成所有实测点检出的体验修复与顺手选区升级。
- **项目约定**　GPL-3.0-only，已验证波次及时同步至 `origin`。
- **最后更新**　2026-12-31 19:25

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| _（当前无活跃目录锁）_ | — | Wave 4A & 4B 锁已全部释放，待用户复测与后续规划 | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-31] Wave 4B 渲染去闪烁与 WebUI 实测痛点收口合入 `main`**：① `w4b-render-zfix` 在离屏渲染 Pass 2 开启 `gl.polygonOffset(1, 1)` 根治玻璃与台阶/半砖共面 Z-fighting，并原生支持不裁周边的 `focusBounds` 对焦与 `preset: "floorplan_cutaway"` 正顶视平面图（视觉 QA PASS）；② `w4b-webui-ux` 默认 FOV 从 `46°` 调至 `68°`、Pass 2 开启 `gl.polygonOffset(1, 1)` 根治实时闪烁、修齐 `.rb-hud-top-left` 框选草稿条挤压与横向滚动条、新增独立「4 批注」工具（6 条一键快捷评语 + 暖琥珀 3D 框）与玩家独占「解锁装饰红石/活塞」开关，并升级 **屏幕 2D 框选 / 自由套索（+穿透深度）、智能吸选与 3D 选框表面直接鼠标拖拉**。
2. **[2026-12-31] Wave 4A 四路 `/swarm` 引擎规则校准与 Agent 工具减负合入 `main`（`4675d84`，183/183 全绿）**：消灭脚本省写连接态 75% 首轮假报错、创造模式孤立装饰活塞免 18 格 QC 锁爆炸、补齐 `ROOM_PARTITION_BYPASSED` / `PARTITION_ABUTS_CONTINUOUS_GLASS` 与 Codex A1–A8/B1–B9/C1–C8/6 原语修复、修示范外扩 27 条假阳性并加 `reconcileBrief`、落地 `strip` 薄带并排表/`pack_blocks` 自动模式/分段 `overview`/紧凑错误+中文 `humanLabel`/回滚同步脚本与计划/失败不切活版本/软提案地标/存档一键原坐标重读 `.mca` 以及中文技能低打扰流。
3. **[2026-12-31] `4e613441` 实战轨迹审计 + Codex 跨 6 场景工具体检（[TOOL_ERGONOMICS_AUDIT_CODEX_20261231.md](TOOL_ERGONOMICS_AUDIT_CODEX_20261231.md)）**。
4. **[2026-12-30] Wave 3.5（Codex Wave 3 简审 5 P0 + 2 P1 全清，`0f91850`）**：手改默认 `advisory` 实景并入基线、示范合并采纳与确认门禁、W4 短追踪保守锁、草稿审批门禁、打包目录安全与 `建筑15` 真机 21–43t 慢锁竞态抓错。
5. **[2026-12-30] Wave 0–3 全链路底座落地与两轮审计清零（`7c4e754`..`a352823`）**。

## 当前焦点

1. **邀请用户二次实测体验**（可随时拉起本机 `19417` 工作台）：
   - 感受新的 `68°` FOV、玻璃交界零闪烁、左上框选条无挤压；
   - 试用独立「4 批注」（类 PS 屏幕框选 / 自由套索 + 穿透深度 + 快捷评语）与 3D 选框表面直接拖拉；
   - 在 `建筑16` 试一轮玩家独占「解锁装饰红石/活塞」+ 新的 `strip` / `focusBounds` / `floorplan_cutaway` / `ROOM_PARTITION_BYPASSED` 体验，或在 `City 3` 体验存档一键原坐标重读。
2. **后续（D/E 阶段，按需推进）**：D1 单版 `.mca` 外科手术局部原子直写、D2 多版本/多格式、D3 跨区接缝与跨工程记忆库、D4 条件 Mod M2 静态渲染、E 阶段 WebUI 终盘解冻与 Tauri v2 桌面壳。
