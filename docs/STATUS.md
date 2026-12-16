# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**：**Step 1 已完成并通过真回归验收**（`1.21.11` / `DataVersion 4671` / Litematic v7 锁版），**下一步启动 Step 2（渲染、现下抽壳与最近邻资源包对比图）**
- **代码与协议状态**：**`GPL-3.0`**；TS 多包工作区已初始化，`packages/contracts`（250 行冻结）、`packages/io`、`packages/core`（保守聚类/轻探针）、`data/mc-1.21.11/` 与 `fixtures/synthetic/` 均已通过 `13/13` 单测与 3 栋真实建筑往返检验
- **最后更新**：2026-12-16

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| *(当前无进行中的并行写入任务)* | — | — | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-16] Step 1 冻结契约、1.21.11 物理快照、`.litematic` v7 读写与真 JSON 回归通关**：冻结 `packages/contracts`（250 行）；离线生成 `data/mc-1.21.11/` 白名单（1,166 块）+ 无损压缩 `net.minestom:data:1.21.11-rv2` 物理谓词表（235 KB，203 种物理态）+ 1,505 物品分类桶；实现 `packages/io` 串联 GZip 熔断、`.litematic` v7 读写（负尺寸/`negativeShift`/`1.21.5+ block_pos`/状态归一化）与 80+128 组 $D_4$ 手性单测；实现 `packages/core` 保守中性聚类与受限地下 BFS；生成 3 个 `16³` 合成黄金夹具；3 栋本地真实建筑零差异往返，轻量 `flash` 盲测真实自动 JSON（`B1` 3.8 KB / `B3` 12.1 KB）获 **`19.5/20`**（并自动挖出 `B3` 深层 `Y=31..58` 梯井）。
2. **[2026-12-16] `D-15` 开工前压力测试与三路调研校准定稿**：由独立 `Neon XHigh` 审查 + 3 路 `Hydrogen XHigh` 调研校准收口，定案：Step 2 保留极简 Mojang/BMCLAPI 现下抽壳（全线不碰本地 `.minecraft`）、离线拼装 `net.minestom:data:1.21.11-rv2` 物理谓词表（1A）、新增全最近邻 2D“原版 vs 资源包”高频对比图与按 ID 查图、普通未明小构造不冻结放权模型归独立可撤回组、创造巨构装饰空腔通行仅提醒不硬阻、补 `recladAndExtendRoof` 与三态 `writePolicy`、拆分 `v0.1a/v0.1b` 并补齐 v0.2 大城美学闭环。
3. **[2026-12-16] 战略校准（`D-14`）、转 GPL-3.0、定名 `Renoblock` 并完成新工作区无缝迁移**：吸收竞品 `Archivox 2.0.2` 源码审计与 `建筑3` 实测复盘、6 路开工前校准调研与独立瘦身复审；确立“老生存长久可玩（Pillar A）+ 2000×2000 超大城市多 Agent（Pillar B）”双支柱北极星写入 `AGENTS.md`；仓库同步远端 `GPL-3.0` `LICENSE`、建 `THIRD_PARTY_NOTICES.md`、正式更名 `Renoblock` 并迁入测试蓝图/资源包/校准档案。
4. **[2026-12-15] Step 0 零代码《AI 识图体检》收尾通关**：在 3 栋真实 `1.21.11` `.litematic` 上完成 0 上下文 `neon-xhigh` vs PI `deepseek-flash (max)` 4 档对照，锁定“视觉图 + 紧凑硬事实骨架 JSON + 按需剖面”默认配方，实证抓出切图标题防叠字、负尺寸 `Size`、文件夹版资源包与 DeepSeek `max_output_tokens >= 32000` 单栋单请求纪律。
5. **[2026-12-15] 实施蓝图定稿（`IMPLEMENTATION_PLAN.md` + `D-13` Mod 策略）**：合入官方源/BMCLAPI 原版贴图现下抽壳、3 层零着色器渲染、纯 TS 距离场屋顶、5 层脚本 API、`draft_component` 与 `D-13` Mod/AE2/Create 防护规范。

## 当前唯一焦点与无缝开工指引

- **待你顺手肉眼验货（不阻塞 Step 2）**：`temp/step1_verify_exports/` 已生成 `B1/B2/B3` 的原样导出（`*_exact_roundtrip.litematic`）与外扩 1 格挑檐导出（`*_overhang_plus1_aligned.litematic`），可直接拖进 `1.21.11` Litematica 原坐标叠在老房上确认 1:1 零红框。
- **下一步焦点（执行 [docs/IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) Step 2 · 2 天硬限时）**：
  1. 在 `packages/render` 实现极简 **Mojang/BMCLAPI 现下 `client.jar` → 核验 SHA-1 → 仅抽 `assets/minecraft/` 存缓存立删 Jar**（CLI `--accept-mojang-eula`，全线不碰本地 `.minecraft`）；
  2. 实现 `.zip`/文件夹自定义资源包叠加（同版原版兜底、过滤 `*_e.png`、`.mcmeta` 第 0 帧）+ **`fast-png` OKLab & `visualDrift` 偏移标** + **全最近邻放大 2D“原版 vs 资源包”高频主要方块对比图** & 按 ID 查图 `inspect_pack_blocks`；
  3. 落瘦身版 `deepslate` 渲染（`4096²` CPU 图集 + 45 行 AO + 5 类高频代理与盔甲架/潜影盒半透明朝向框 + `cutY` 室内剖切 + 大字零重叠排版），用 `建筑1/2/3` 肉眼对比真机截图验收。
- **Step 2 同步备齐的 4 样本基准**：补 1 栋传统老生存斜顶房 + 1 栋封存留出房 + 1 块 `890 Jump` 红石/箱子/盔甲架 `~25×20×25` 切片；给 `建筑1/2` 补 2 保留点 + 2 改善点。
- **首次只读回顾触发点**：Step 1–Step 3 核心契约、I/O、渲染与 5 原语合入后（同步审计双支柱对齐）。

## 非紧急优化备忘（Parking Lot · 不打断当前主线）

- **v0.1 独占高惊喜小功能（均 `<200 LOC`）**：3D 夜景暖光预览 + MiniHUD 刷怪暗点红框、自动楼层吸附切片器 + 一键揭屋顶、`gl.SCISSOR_TEST` 实时拉帘对比 + 相机 URL Hash 永久链接、零拆毁“斧头与蜂蜡”原地翻新模式 & 零浪费净材料单/肝度仪/一键平替、`RenovationSwatch` 风格吸管。
- **v0.2（Pillar B & 跨端扩展）**：多核流式 `.mca`/`.mcc`（含 `26.1` 目录与 `entities/*.mca`）+ 2D 语义/地下红石 X-Ray 地图 + `RBush` 不规则建筑批贴 + MCP 4 原语多 Agent 协同 + 基岩版外包 Rust `bedrock-leveldb`/`bedrock-world` 单文件 CLI + 外挂 Showcase（`TuffViewer`/`Chunky`/`BlueMap`）+ Python SDK + OptiFine CTM。
- 旧参考仓库（`Archivox-main`、`TuffViewer`、`WorldSmith-main`、`pixelbuilder-building-design`）留存在原 `Renovox/temp/` 中，未带入新工作区；本地 `temp/存档或建筑/` 内含 ARR 飞船存档与资源包，严格受 `.gitignore` 保护绝不入库。
