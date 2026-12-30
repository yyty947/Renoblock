# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**　**Wave 1（C0 止血、权限、解包与局部渲染提速）已全绿合入 `main` 并推送云端**（97/97 单测全绿，`建筑16` 局部单图 `3,004ms → 359.5ms` 提速 **8.4×**，W4 `1,542ms → 115.1ms` 提速 **13.4×**），下一步立刻启动 **Wave 2 `/swarm`**（双向脱敏与统一差分管线 + `.mca` 生产级渐进只读选区 + 第三支柱账本与示范迁移 + 中文大师工艺卡）。
- **唯一权威路线**　[IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md)（三支柱战略 + 30 天开拍冲刺 `12/30 → 1/29–30` + 开拍后 D/E 逐项解锁）。WebUI 视觉大改冻结至 E。
- **项目约定**　GPL-3.0-only，已验证波次及时同步至 `origin`。
- **最后更新**　2026-12-30 18:00

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| _（当前无活跃目录锁）_ | — | Wave 1 锁已全部释放，待启动 Wave 2 | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-30] Wave 1 四路 `/swarm` 并行止血与局部渲染提速合入 `main`**：① `packages/io` 堵死空位流/>65535 截断 + 零分配 `inspectLitematicHeader`（覆盖 346.7 万格）+ `getVersionContext`；② `packages/core` 修 64 条旧伤截断、7 种特殊块红锁、W4 非红石垂直墙柱锁、`READONLY` 夹紧、单门净高、`ENTITY_SURFACE_OVERLAP` 与含 BE 的 `SiteIdentityDigest`；③ `packages/render` 局部 `clipBounds ± 1` 构网提速 8.4×–13.4× + `buildPackOklabLookup`；④ `packages/daemon/core/web` 禁 MCP 越权改审批/规则、拆开临时隐藏与永久否决、拦截虚构方块 ID、修 `safeSet` 记账与 `trialRevertGroup` 保留组承诺校验。全仓 **97/97 单测全绿** + WebUI 构建通过 + 视觉 QA 通过。
2. **[2026-12-30] Wave 0（`7c4e754`）`D-29` 定稿与公共契约冻结**：统一三支柱战略与 30 天开拍冲刺计划，冻结 `packages/contracts` 全部 D-29 公共接口。
3. **[2026-12-29] 里程碑 B4 稀疏大世界双段实测收官 + WebUI 水平漫游修复（`a83204b`）**。
4. **[2026-12-28] 里程碑 B2-Hard + B3 真实飞船双宿主摸底与 `19417` 压测**。
5. **[2026-12-28] `19417` MCP/Core 4 项修复（`65131d9`）**。

## 当前焦点

1. **启动 `/swarm` Wave 2（4 写手并行 + `verifier`）**：`patch-pipeline`（双向脱敏工区导出 + 统一 `GroupedPatchArtifact` / 只读整稿对比 + 间接邻接影响预览 + 依赖感知撤组）+ `world-scanner`（生产级 `.mca` 渐进只读扫描/选区/框外依赖追踪）+ `memory-transfer`（第三支柱三方账本逐格归属 + 三元组示范迁移与例外清单）+ `craft-skill`（更新中文 `SKILL.md` + 精炼 `anti_ai_slop.md`），并顺手接入 `buildPackOklabLookup` 消灭 `vanilla_approx`。
2. **本地测试资产备忘**：`建筑15`（红石回归）；`建筑16`（飞船局部升维与 346.7 万格回归）；`City 3 compressed` & `890 Jump`（大档只读选区回归）；`地下之家.litematic`（`dv=4903`，D2）；`bedrock-stuff-1.1.0.jar`（D4）。
