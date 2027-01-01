# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**　D1 已实现并启用 Java 1.21.11 离线直写。`ff22035` 独立审计发现 8 组阻断项，尚待修复复验。建议暂缓真实存档写回，先读[主 Agent 存档交接](WORLD_HANDOFF_CODEX_20270101.md)。
- **唯一权威路线**　[IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md)（三支柱战略 + 里程碑 C/D/E，以真实产品可靠好用为准绳）。WebUI 整体视觉主题冻结至 E。
- **项目约定**　GPL-3.0-only，已验证波次及时同步至 `origin`。
- **最后更新**　2027-01-01 16:23

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| _（当前无活跃目录锁）_ | — | D1 审计与存档交接文档已整理，待主 Agent 接手 | 空闲 |

## 最近 5 项已完成里程碑

1. **[2027-01-01] 里程碑 D1 单版 `1.21.11` 离线 `.mca` 外科手术式局部直写与收口交付（`D-31`）**：落地 `packages/io/src/mca-writer.ts`（1024 槽体检、未改 `.mcc`/区块原样透传、整栋 `worldBounds` 窗口级漂移拦截、`<0.3ms` `stat`+4KB 区块时间戳轻嗅探、完整 1.21.11 BE/POI 表、活档 `entities/`/`poi/`/`Data.Player` 冲突检查与原版 0B 占位区兼容、双层回读校验）、`packages/daemon/src/world-lock.ts`（Windows `FileStream(FileShare.None)` + `Lock(0, Max)` + `[System.IO.File]::Replace` 同卷替换 / POSIX `fcntl.lockf`）、`packages/daemon/src/world-writeback.ts`（四阶段状态机与三态崩溃恢复）、玩家独占 REST/CLI 与 WebUI 极薄切回窗口同步条+D1 写回/回滚卡片（MCP 保持 9 工具零写盘）；隔离真机 MC `1.21.11` 服务端验证双向锁互斥、自动重建 4 张高度图、边界方块光跨区传播（`15→14`）及二次重启无损后解锁 `capabilities.worldWriteBack: true`。
2. **[2026-12-31] Wave 4B 渲染去闪烁、WebUI 体验收口与实测热修合入 `main`（`043e462..76db826`）**：Pass 2 `polygonOffset(1,1)` 根治玻璃闪烁、68° FOV、左上框选条修复、独立「4 批注」/套索/直接拖面、`建筑16` 楼层 67→7 聚合及后端 `<5ms` 真材质魔棒+整间舱室吸选。
3. **[2026-12-31] Wave 4A 四路 `/swarm` 引擎规则校准与 Agent 工具减负合入 `main`（`4675d84`）**。
4. **[2026-12-31] `4e613441` 实战轨迹审计 + Codex 跨 6 场景工具体检（[TOOL_ERGONOMICS_AUDIT_CODEX_20261231.md](TOOL_ERGONOMICS_AUDIT_CODEX_20261231.md)）**。
5. **[2026-12-30] Wave 0–3.5 全链路底座落地与两轮 Codex 审计 20 项 P0 全清（`7c4e754..0f91850`）**。

## 当前焦点

1. **先复核 D1 阻断和续改基线，再按主计划推进 D**。同档多地点、2D 选址、分区投影和存储管理参见[交接建议与验收场景](WORLD_HANDOFF_CODEX_20270101.md)，尚未实现。
   - **新增重点**　玩家希望把整城与巨构改造作为核心竞争力。[交接 §3.1](WORLD_HANDOFF_CODEX_20270101.md#L62) 已补充容量、跨窗施工、Agent 多尺度设计和合成原型结果，待主 Agent 评估纳入 D3。
   - **D2**：声明式多版本与多格式按需开放——先验 `26.x`（`temp/存档或建筑/地下之家.litematic` `dv=4903`）与 `.schem`/`.nbt` 读写，蓝图和世界能力逐项验收，不做跨版本升级器；
   - **D3**：稀疏大世界 `SeamContract` 串行接力 + 老档开新局与新版设施锚点 + 条件开启第三支柱跨工程记忆库；
   - **D4**：条件投入 M2 标准 JSON Mod 静态渲染（可用本机 `bedrock-stuff-1.1.0.jar` 实测）。
2. **写回复验限隔离副本**。覆盖 `preview`、`commit`、中断恢复、回滚和重启续改。保留 D1 原验收记录，新增反例须单独通过。
