# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**：**Step 0 已收尾通关**（`1.21.11` / `DataVersion 4671` / Litematic v7 锁版），新工作区 **Renoblock** 就绪，**下一对话直接启动 Step 1**
- **代码与协议状态**：纯设计文档与治理基线已同步远端 `origin/main`（**`GPL-3.0`**，**未建代码脚手架、未装依赖**）
- **最后更新**：2026-12-16

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| *(当前无进行中的并行写入任务)* | — | — | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-16] 战略校准（`D-14`）、转 GPL-3.0、定名 `Renoblock` 并完成新工作区无缝迁移**：吸收竞品 `Archivox 2.0.2` 源码审计与 `建筑3` 实测复盘、6 路开工前校准调研与独立瘦身复审；确立“老生存长久可玩（Pillar A）+ 2000×2000 超大城市多 Agent（Pillar B）”双支柱北极星写入 `AGENTS.md`；仓库同步远端 `GPL-3.0` `LICENSE`、建 `THIRD_PARTY_NOTICES.md`、正式更名 `Renoblock` 并迁入测试蓝图/资源包/校准档案。
2. **[2026-12-15] Step 0 零代码《AI 识图体检》收尾通关**：在 3 栋真实 `1.21.11` `.litematic` 上完成 0 上下文 `neon-xhigh` vs PI `deepseek-flash (max)` 4 档对照，锁定“视觉图 + 紧凑硬事实骨架 JSON + 按需剖面”默认配方，实证抓出切图标题防叠字、负尺寸 `Size`、文件夹版资源包与 DeepSeek `max_output_tokens >= 32000` 单栋单请求纪律。
3. **[2026-12-15] 实施蓝图定稿（`IMPLEMENTATION_PLAN.md` + `D-13` Mod 策略）**：合入官方源/BMCLAPI 原版贴图现下抽壳、3 层零着色器渲染、纯 TS 距离场屋顶、5 层脚本 API、`draft_component` 与 `D-13` Mod/AE2/Create 防护规范。
4. **[2026-12-14] 完成 TuffViewer 与 PixelBuilder 净室拆解并落盘运维骨架**：建立 `AGENTS.md`、`docs/STATUS.md`、`docs/DECISIONS.md` 与 6 关黑匣子归因机制（严守禁二改红线）。
5. **[2026-12-14] 吸收 WorldSmith 实证精华 & 双对抗性评审收口**：确立 1.14–26.x 同版无损精修、红黄绿三色红石锁、`2×2` 诊断卡与防白卷盲选评测。

## 当前唯一焦点与无缝开工指引

- **下一步焦点（新窗口一句话即可启动；本机私有路径见 git 忽略文件 `temp/LOCAL_ENV.md`）**：执行 [docs/IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) **Step 1**：
  1. 主代理独占初始化独立 TS 工作区并冻结 `packages/contracts`（`<=220` 行：全 `string` 属性、四态体素、`originalFrame.negativeShift`、`TransformD4`、自动派生硬事实骨架、`1.21.5+ block_pos` 实体与脱敏 BE 元数据，轻预留 `edition`/`versionId`/`PalettePolicy`/层次 `groupId`）；
  2. 离线打包 `1.21.11`（`DataVersion 4671`）`mcmeta` 白名单快照 + 3 个 `16³` 合成黄金夹具；
  3. 基于 `nbtify` + `fflate`（补串联 GZip 与解压熔断）实现 `packages/io` `.litematic` v7 无损读写、64 组合手性单测，拿本地 `temp/存档或建筑/` 里的 3 个 `1.21.11` 投影导出回游戏 Litematica 做原位 1:1 零红框叠图验收。
- **Step 3 前再补的轻量素材（不阻塞 Step 1–2）**：① 从 `temp/存档或建筑/890 Jump` 框切 1 块 `~25×20×25` 带红石/箱子/盔甲架 `.litematic`；② 给 `建筑1/2` 写 2 保留点 + 2 改善点（及视需要补 1 栋传统斜顶房 + 1 栋封存留出房）。
- **首次只读回顾触发点**：Step 1–Step 3 核心契约、I/O、渲染与 5 原语合入后（同步审计双支柱对齐）。

## 非紧急优化备忘（Parking Lot · 不打断当前主线）

- **v0.1 独占高惊喜小功能（均 `<200 LOC`）**：3D 夜景暖光预览 + MiniHUD 刷怪暗点红框、自动楼层吸附切片器 + 一键揭屋顶、`gl.SCISSOR_TEST` 实时拉帘对比 + 相机 URL Hash 永久链接、零拆毁“斧头与蜂蜡”原地翻新模式 & 零浪费净材料单/肝度仪/一键平替、`RenovationSwatch` 风格吸管。
- **v0.2（Pillar B & 跨端扩展）**：多核流式 `.mca`/`.mcc`（含 `26.1` 目录与 `entities/*.mca`）+ 2D 语义/地下红石 X-Ray 地图 + `RBush` 不规则建筑批贴 + MCP 4 原语多 Agent 协同 + 基岩版外包 Rust `bedrock-leveldb`/`bedrock-world` 单文件 CLI + 外挂 Showcase（`TuffViewer`/`Chunky`/`BlueMap`）+ Python SDK + OptiFine CTM。
- 旧参考仓库（`Archivox-main`、`TuffViewer`、`WorldSmith-main`、`pixelbuilder-building-design`）留存在原 `Renovox/temp/` 中，未带入新工作区；本地 `temp/存档或建筑/` 内含 ARR 飞船存档与资源包，严格受 `.gitignore` 保护绝不入库。
