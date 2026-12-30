# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**　**`D-29` 已正式定稿**，全面切入 **里程碑 C（30 天首发开拍冲刺：`2026/12/30 → 2027/01/29–30`）**。正在执行 Wave 0（文档统一 + `packages/contracts` 契约冻结），完成后立即启动 `/swarm` 波次 1（4 路并行写手 + 1 只读 `verifier` 全自动验收）。
- **唯一权威路线**　[IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md)（三支柱战略 + 30 天开拍冲刺 + 开拍后 D/E 逐项解锁）。WebUI 视觉大改冻结至 E。
- **项目约定**　GPL-3.0-only，已验证波次及时同步至 `origin`。
- **最后更新**　2026-12-30 17:35

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| `io-guard` (swarm) | `packages/io/` | 解包空数组/>65535 截断修复、独立上限与 346.7 万格超限选窗/只读头 | 进行中 |
| `core-safety` (swarm) | `packages/core/src/{locks,update-shape,audit}.ts`, `packages/core/src/tests/` | 64 条旧伤截断、命令/结构/屏障/光源红锁、`READONLY`、非红石墙柱锁、单门净高、同面挂画、BE 哈希 | 进行中 |
| `render-fast` (swarm) | `packages/render/src/{mesher,card-composer}.ts`, `packages/render/src/tests/` | 局部 `clipBounds ± 1` 构网+图集复用压至 `<0.4s`、资源包实采色源 | 进行中 |
| `daemon-auth` (swarm) | `packages/daemon/src/{mcp-server,project-store}.ts`, `packages/core/src/script-ctx.ts`, `packages/web/src/state/useWorkbench.ts` | 禁 MCP 越权改规则/审批、临时隐藏与永久否决分离、`safeSet` 跳过记账与虚构方块拒绝 | 进行中 |

## 最近 5 项已完成里程碑

1. **[2026-12-30] `D-29` 定稿与全链路实机性能基线补齐**：融合 B1–B4 实证、双边架构对抗复审、国内外社区与 2026 旗舰一手调研及 30 天开拍冲刺目标，统一三支柱战略与唯一路线图；实测 `City 3` 4KB 头扫 `26ms`/单区 `456ms`、B3/W4 小改 `446/378ms`，锁定 `mesher` 局部框全图重扫 `3.0s` 瓶颈。
2. **[2026-12-29] 里程碑 B4 稀疏大世界双段实测收官 + WebUI 水平漫游修复（`a83204b`）**：`890 Jump` + `City 3` 零模型扫描、`City 3 W4` 真实红白悬索桥与弯坡铁路双宿主 6/6 全绿及 WebUI 纯水平 XZ 漫游落地。
3. **[2026-12-28] 里程碑 B2-Hard + B3 真实飞船双宿主摸底与 `19417` 压测**：验证跨会话账本需求，压出 6 项现网 P0 漏洞与混合容器共识。
4. **[2026-12-28] `19417` MCP/Core 4 项修复（`65131d9`）**：76/76 单测全绿。
5. **[2026-12-27] 里程碑 A 补验闭环（A-patch @ `78cb22a`，历史基线 `v0.1a-baseline @ 148d32b`）**。

## 当前焦点

1. **Wave 0 落锁推云端 → 立即启动 `/swarm` Wave 1**：四路并行（`io-guard` / `core-safety` / `render-fast` / `daemon-auth`）+ 只读 `verifier` 全自动验收，一举清零全部 6 项 P0 误绿漏洞与局部 3.0s 渲染瓶颈。
2. **本地测试资产备忘**：`建筑15`（红石回归）；`建筑16`（16.5 万格 7 层飞船局部升维与 346.7 万格超限回归）；`City 3 compressed` & `890 Jump`（大档只读选区回归）；`地下之家.litematic`（`dv=4903`，D2 验机）；`bedrock-stuff-1.1.0.jar`（D4 条件参考）。
