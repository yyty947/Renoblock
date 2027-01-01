# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**　**里程碑 D2（声明式多版本 `26.2` `dv=4903` 真实离线物理快照 + `.schem` v2/v3 & `.nbt` 多格式无损读写 + 7 项能力矩阵逐入口硬校验 + 多窗口接口预留）启动执行中**。
- **唯一权威路线**　[IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md)（三支柱战略 + 里程碑 C/D/E，`D-32` 已正式将巨构/整城多窗口验证提级入 D3）。WebUI 整体视觉主题冻结至 E。
- **项目约定**　GPL-3.0-only，已验证波次及时同步至 `origin`。
- **最后更新**　2027-01-01 21:45

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| `d2-io-formats` | `packages/io/src/{schem,structure-nbt,blueprint,litematic,mca-reader,index}.ts`、`packages/io/src/tests/{d2-multi-format-version,wave2-mca-reader}.test.ts` | `.schem` v2/v3、`.nbt` 稀疏 `UNSET`/多调色板、统一蓝图读写、`地下之家.litematic` `4903` 回环与 `26.1+` 维度路径 | 进行中 |
| `d2-core-multiver` | `packages/core/src/{audit,locks,ledger,exemplar,indirect-impact,script-ctx,skeleton}.ts`、`packages/core/src/tests/d2-multiver-core.test.ts` | 核心分析/锁/审计/账本/脚本上下文解除 `1.21.11` 硬编码，原生兼容 `26.2` 新增方块 | 进行中 |
| `d2-webui-formats` | `packages/web/src/{client/api,state/useWorkbench,ui/Modals,ui/RightInspector}.ts(x)` | 多格式上传（`.litematic`/`.schem`/`.nbt`）、导出格式切换、版本能力徽标与仅限支持直写版本显示 D1 卡片 | 进行中 |
| `verifier` | 只读复核（无写锁） | D2 全量交叉复核与边界反例核验 | 就绪 |

## 最近 5 项已完成里程碑

1. **[2027-01-01] 里程碑 D1 止血加固与活档续改闭环交付（`D-32`，211/211 全绿）**：4 路 `/swarm` + 只读 `verifier` 复核清零 Codex 审计全部 8 项 P0（物理路径/联接/硬链接双向封死、严禁轻信日志路径、`.project.lock` 跨进程工程锁、替换前后与缺失恢复保全第三版本、单次读验+`rolling_back` 可续回滚+待恢复禁删工程、切工程同步清态+显式 `txId`、损坏段严禁按空气重写、真实实体 AABB/挂画 4 向表/框外支撑/回滚现场复查、执行端硬检 `worldWriteBack`）与 P1-09～15（无时间戳稳定内容摘要、写后推进底稿基线、`cave_air`/`void_air` 保真、历史回看独立快照、日常状态降噪不卡续改、实景剩余施工材料单、实体截断/混版拦截、MCP 导出排除关联世界、跨工程物理世界三色可用性指示器 + SSE + 重连刷新）。
2. **[2027-01-01] Codex D1 独立审计与存档差异/整城交接归档（[D1_AUDIT_CODEX_20270101.md](D1_AUDIT_CODEX_20270101.md)、[WORLD_VS_BLUEPRINT_AUDIT_CODEX_20270101.md](WORLD_VS_BLUEPRINT_AUDIT_CODEX_20270101.md)、[WORLD_HANDOFF_CODEX_20270101.md](WORLD_HANDOFF_CODEX_20270101.md)）**。
3. **[2026-12-31] 里程碑 D1 单版 `1.21.11` 离线 `.mca` 外科手术式局部直写初版交付（`09dc00d..ff22035`）**。
4. **[2026-12-31] Wave 4B 渲染去闪烁、WebUI 体验收口与实测热修合入 `main`（`043e462..76db826`）**。
5. **[2026-12-31] Wave 4A 四路 `/swarm` 引擎规则校准与 Agent 工具减负合入 `main`（`4675d84`）**。

## 当前焦点

1. **按需开启里程碑 D2（声明式多版本与多格式，同时兼容多窗口接口）**：
   - 先验 `26.x`（`temp/存档或建筑/地下之家.litematic` `dv=4903` = Java `26.2`，含三轴负尺寸与 28 组挂画双坐标差异）与 `.schem` v3 / `.nbt` 独立读写回环；
   - 7 项能力矩阵逐入口硬校验，蓝图可读绝不自动开放 `26.1+` 新维度目录世界写入，不做跨版本升级器。
2. **随时可做真实存档副本闭环体验**：拉起 `19417` 体验标题栏三色「存档可用性指示器」、无后台轮询切回同步条、日常变化降噪与剩余施工材料单、以及隔离副本 D1 预览/直写/回滚。
3. **后续规划（D3/D4/E）**：D3 落地一档多工区 + 2D 总览选址 + 命名多子区投影一次对位试验 + 提级后的巨构/整城多窗口核心验证；D4 条件 Mod M2 静态渲染；E 终盘收口与 Tauri v2 薄壳。
