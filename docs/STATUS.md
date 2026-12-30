# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**　**Wave 3.5（Codex Wave 3 简审 5 项 P0 + 2 项 P1 全清修复）已全绿合入 `main` 并推送云端**（全仓离线单测 + `--strict-p0` 外部洁净目录 7 项 E2E + MC `1.21.11` 真机 `建筑15` 3 场地并行慢锁竞态复测全绿），正式具备交由用户真机/工作台实测的条件。
- **唯一权威路线**　[IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md)（三支柱战略 + 里程碑 C/D/E，以真实产品可靠好用为准绳）。WebUI 视觉大改冻结至 E（仅补最小闭环控件）。
- **项目约定**　GPL-3.0-only，已验证波次及时同步至 `origin`。
- **最后更新**　2026-12-30 23:38

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| _（当前无活跃目录锁）_ | — | Wave 0–3.5 全部代码与审计止血波次已清零释放 | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-30] Wave 3.5（[WAVE3_AUDIT_CODEX_20261230.md](WAVE3_AUDIT_CODEX_20261230.md) 5 项 P0 + 2 项 P1 全清）三路 `/swarm` 合入 `main`**：① `w35-daemon-p0` 落地玩家手改实景并入工程工作底稿（P0-01，不重复计料；按用户纠偏默认 `protectMode: "advisory"` 提醒不强锁，让空地示范可继续编辑，显式指定 `lock` 才红锁）、`exemplar_preview` 对照最新成品产出合并补丁且重大例外须玩家确认方可提交（P0-02）、未到达 `natural_end` 的跨框墙柱/红石一律保守红锁（P0-03，`maxTraceDepth=4` 实测拦住 W4 信号柱）、`exportDelivery` 严格先判 `deliveryEligible` 使 `allowDiagnosticDraft` 绝不冒充 `verified_delivery`（P0-04）；② `w35-io-gametest` 补全 `.mca` 追踪 `terminationReason`/`truncatedByBudget` 并加强 `建筑15` 第 21–43 刻窗口内正反抢拨 + 4 格门校验 + 真实末刻日志遥测，**MC `1.21.11` 真机 3 场地并行实测精准区分修复稿 PASS、慢锁竞态稿在 `door_b_midwin` FAIL 与原坏稿 FAIL**；③ `w35-pack-e2e` 落盘独占 `.renoblock_pack_stage` 子目录防误清父目录（P0-05）并在洁净 E2E 中将 Wave 3 新模式与 `--strict-p0` 升级为硬断言。
2. **[2026-12-30] Wave 3 收口三路 `/swarm` 合入 `main`（`a352823`）**：9 工具世界/示范/账本接线 + WebUI 3 处极小补缺 + 水切面 6 面封口视觉 QA PASS + 洁净外部目录 7 项 E2E。
3. **[2026-12-30] Wave 2.5（15 项 P0 全清）+ `w3-gametest-runner`（破 `48³` 真机红石）合入 `main`（`1380da4`）**。
4. **[2026-12-30] Wave 1–2 中期双边实码审计（[WAVE1_2_AUDIT_CODEX_20261230.md](WAVE1_2_AUDIT_CODEX_20261230.md)）**。
5. **[2026-12-30] Wave 0–2 底座与第三支柱核心落地（`7c4e754`..`b114caa`）**。

## 当前焦点

1. **用户真机与工作台实测闭环**（不加新功能，按实测反馈收口）：
   - 工作台（`19417`）亲自点检 3 处极小新增控件（分组永久否决/恢复 + 导出清单、严格审批失效重签、全局蓝图读字开关）；
   - `建筑16` 飞船实战：第一舱结构升维 → `exemplar_preview` 合并迁移至第二舱（核查例外）→ 只撤第二舱验第一舱仍在 → 导出进 MC `1.21.11` 亲手改 1–2 格（或在旁空地搭示范）保存重开 → `reconcile_live` + `accept-live` 续改导出回读；
   - `City 3` 只读选区实测（选无缺块子框验原位导出 + 验短追踪不降锁）。
2. **开拍后延后项（D/E 阶段，当前严控不动）**：D1 单版 `.mca` 局部原子直写、D2 多版本/多格式、D3 跨区接缝与跨工程示范库、D4 条件 Mod M2、E 阶段 WebUI 解冻与 Tauri v2。
