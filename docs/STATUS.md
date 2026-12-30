# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**　**Wave 2（双向脱敏与统一差分管线 + `.mca` 生产级只读选区 + 第三支柱账本与示范迁移 + 中文大师工艺卡）已全绿合入 `main` 并推送云端**（**116/116 单测全绿**、WebUI 构建通过、5 次连续小改 `建筑16` 524ms/952ms & `W4` 448ms/597ms、B 阶段 6 份真实原稿实盘零静默误绿），下一步进入 **Wave 3**（破 `48×46×45` 上限按需 `gametest_run` 跑通 `建筑15` + 洁净单包 E2E + `建筑16` 局部结构升维与示范迁移真机闭环）。
- **唯一权威路线**　[IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md)（三支柱战略 + 30 天开拍冲刺 `12/30 → 1/29–30` + 开拍后 D/E 逐项解锁）。WebUI 视觉大改冻结至 E。
- **项目约定**　GPL-3.0-only，已验证波次及时同步至 `origin`。
- **最后更新**　2026-12-30 18:50

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| _（当前无活跃目录锁）_ | — | Wave 2 锁已全部释放，待启动 Wave 3 | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-30] Wave 2 四路 `/swarm` 并行交付合入 `main`（116/116 单测全绿）**：① `patch-pipeline` 落地 `inspect_space(mode="export_workspace")` 双向脱敏导出、统一 `GroupedPatchArtifact` / 只读整稿比对 `compareSchematicsReadOnly`（含负尺寸 `originalSignedSize` 有效最小角对齐修复与零静默误绿，6 份里程碑 B 真实原稿全部实盘验出精确锁区拦截与 2 条间接风险分支）、4 类连接态可预览间接结算 `settleIndirectConnections`、依赖感知撤组、补丁直读历史回看与 `buildPackOklabLookup` 接入（MCP 严守 9 工具）；② `world-scanner` 落地只读 `.mca` 渐进扫描（`City 3` 181 区 `42ms`）、无损选区导出（缺块/截断/`.mcc`/未生成完区块严格保持 `UNSET` 与 `CoverageRegionSpec`）与 `traceOutOfBoxBoundaryDeps`（实盘抓全 W4 地下 3 根墙柱及底部侦测器）；③ `memory-transfer` 落地第三支柱三方施工账本逐格归属（覆盖 70+ 格重叠框、手改保护、永久否决与临时隐藏分离、纯 BE 改动冲突）+ 「改前/改后/别这样改」三元组提取与 D4 示范迁移（7 类自动例外拦截）；④ `craft-skill` 同步中文 `SKILL.md` / `guides.ts` 并新增 748 汉字大师工艺卡 `anti_ai_slop.md`。
2. **[2026-12-30] Wave 1 四路 `/swarm` 并行止血、局部渲染提速（8.4×–13.4×）与实心/旁观者切面升级（`f41e43f`）**：98/98 单测全绿，补齐 I/O 解包、6 项 P0 锁与审计漏洞、权限护栏与默认实心剖面/`spectatorCut`。
3. **[2026-12-30] Wave 0（`7c4e754`）`D-29` 定稿与公共契约冻结**：统一三支柱战略与 30 天开拍冲刺计划，冻结 `packages/contracts` 全部 D-29 公共接口。
4. **[2026-12-29] 里程碑 B4 稀疏大世界双段实测收官 + WebUI 水平漫游修复（`a83204b`）**。
5. **[2026-12-28] 里程碑 B2-Hard + B3 真实飞船双宿主摸底与 `19417` 压测**。

## 当前焦点

1. **进入 Wave 3（第 4 周冲刺，2 路 `/swarm` 并行 + 真机体验）**：
   - `gametest-runner`：突破 `packages/daemon/src/gametest.ts` 的 `48×46×45` 单模板上限，跑通按需批次 `gametest_run`（覆盖 `建筑15` `36×15×50` 红石正反例验收）；
   - `clean-pack-e2e`：换洁净外部目录执行单包 `npm pack` 全链路安装与核心回归（含无图小改、脱敏导出、差分提交、示范迁移与大存档只读选区）；
   - 随后开展 `建筑16` 飞船局部结构升维 + 示范迁移至第二处 + 真实进游戏体验、手改与重开续接闭环，以及开拍冻结前盲审。
2. **本地测试资产备忘**：`建筑15`（红石与 Wave 3 GameTest）；`建筑16`（飞船局部结构升维与示范迁移）；`City 3 compressed` & `890 Jump`（大档只读选区回归）；`地下之家.litematic`（`dv=4903`，D2）；`bedrock-stuff-1.1.0.jar`（D4）。
