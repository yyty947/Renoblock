# Minecraft 建筑投影（Litematica / Create / 结构蓝图）生态 · Gate 1 快速排雷报告（分支隔离调研）

- **调研时间**：2026-12-13 02:22 – 02:32（约 10 分钟，严格遵守 `indie-demand-research` Gate 1 预算）
- **隔离位置**：`temp/alternative_product_research/gate1_schematic_ecosystem_20261213.md`（不触碰主对话任何源码或产物）
- **访问限制说明**：本轮通过公开网络检索核查现有 Web/GitHub 竞品与 Reddit 玩家痛点；未登录闭源付费站点或实测大型复杂建筑的自动拓扑分步算法效果（留待用户确认后在 Gate 2 靶向核实）。

---

## 一、Gate 1 通过排雷的 2 个候选（【允许立项】——仅申请进入 Gate 2 靶向取证）

### 候选 D：纯浏览器/桌面端「3D 实时预览 · 建筑“材质全家桶”一键换肤 & 去 Mod/生存降级工坊」

- **目标人群与一次完整任务**：下载他人 `.litematic` / `.schem` / Create `.nbt` 蓝图准备在生存服或整合包建造的玩家与建筑师。拖入蓝图 → 本地 WebGL 3D 实时预览并自动将方块聚合为“材质家族”（如云杉木全家桶 10+ 变体、石砖全家桶、昂贵铜/石英系、缺失 Mod 方块）→ 点击整族一键换色系、一键去 Mod 映射为最接近形状与色相的 100% 原版方块、或一键降级昂贵材料为前期生存替代（全自动保留 `facing`/`half`/`shape`/`waterlogged`/`hinge` 等全部方块状态）→ 实时 3D 前后对比并导出改好的 `.litematic` / `.schem` / `.nbt` / `.mcstructure`。
- **开始/截止/实际用时、访问限制**：2026-12-13 02:22–02:28（约 6 分钟）；未核实玩家真实高频替换频次（留待 Gate 2）。

1. **AI/宿主之外的交付是什么？**
   - 浏览器本地二进制 NBT/VarInt/Paletted 位数组解析 + Three.js 实时 3D 方块状态渲染 + 跨版本 Minecraft 方块家族图谱与状态无损迁移 + Mod 方块按材质/形状语义回退映射。通用 LLM Agent 无法提供 3D 实时可视化交互换肤与精确二进制蓝图读写；核心 100% 确定性算法，零反 AI 污名，纯静态前端部署零服务端费用。
2. **不买广告的流量宿主、任务词、进入方式及规则限制**：
   - 高意图搜索词：`litematica block palette swapper`、`swap wood type in litematic`、`convert modded litematic to vanilla`、`change minecraft schematic blocks online`；
   - 社区自然展示：GitHub 开源 + `r/litematica` / `r/Minecraft` / `r/CreateMod` / Planet Minecraft / B站建筑区发布 15 秒“一栋城堡点 2 下整套换色/去 Mod 变原版”的直观实机对比动图（符合各社区“展示开源免费作品而非商业硬广”规范）。
3. **最强免费替代的优势、缺口与迁移理由线索**：
   - `slopgobblercobbler/schematic-toolkit`（GitHub 开源 Python CLI）：支持保状态替换，但无图形界面、无 3D 预览、无材质全家桶联动与自动去 Mod 映射；
   - `Litematica` 内置 `Edit Schematic` 模式：游戏内可用，但需逐个方块变体手动替换（换一种木材要手换十余种楼梯/台阶/栅栏/门），无法提前在 3D 界面快速试多种配色方案。
- **裁决**：**【允许立项】**。

---

### 候选 E（本分支最大空白黑马）：「`.litematic` / `.schem` → 乐高式“物理支撑分步施工说明书”生成器」

- **目标人群与一次完整任务**：无法安装或不会操作 Litematica 的纯原版/主机/基岩版建筑玩家，以及需要在 B站/YouTube/Planet Minecraft 发布建筑教程的创作者。导入任意 `.litematic` / `.schem` / `.nbt` → 工具基于 3D 空间连通域、建筑结构分层与 **Minecraft 物理支撑/附着依赖拓扑排序**（地基 → 承重柱/墙 → 屋顶 → 内饰 → 灯笼/铁轨/红石/沙子/水流等附着件，防掉落防冲毁），自动拆解为 15–40 个符合人类搭建直觉的“乐高式分步步骤”（允许作者快速微调合并步骤）→ 导出可分享的交互式 3D 单页网页说明书（手机/iPad/电脑旋转翻页，每步仅高亮新增 20–50 个方块 + 该步独立备料单 + 支撑/方向预警）。
- **开始/截止/实际用时、访问限制**：2026-12-13 02:27–02:32（约 5 分钟）；尚未在真实复杂建筑蓝图上验证自动拓扑拆解的观感质量。

1. **AI/宿主之外的交付是什么？**
   - 3D 体素结构模块划分 + Minecraft 物理附着/重力/红石/水流拓扑依赖求解 + WebGL 3D 交互式分步高亮阅读器导出。通用 LLM Agent 无法完成 3D 几何拓扑排序与交互式 3D 施工说明书渲染；核心 100% 确定性算法，零生成式 AI 社区排斥。
2. **不买广告的流量宿主、任务词、进入方式及规则限制**：
   - **天然内容传播飞轮**：建筑作者/教程 UP 主在 Planet Minecraft、`abfielder`、B站、YouTube 分享蓝图时，附带生成的“免 Mod 交互式分步说明书”链接，直接触达海量主机/基岩/纯原版跟建玩家；
   - 高意图搜索词：`how to build litematic without mods`、`minecraft schematic step by step instructions`、`build litematic on bedrock / console`。
3. **最强免费替代的优势、缺口与迁移理由线索**：
   - `Shulkr`（Plan Mode）与 `GrabCraft`：仅提供机械的“按 Y 轴一整层切饼”，复杂立体建筑、斜屋顶、内饰与红石满屏悬空散块，且无物理支撑先后顺序；
   - `HoloPrint` / `Structura`：仅限基岩版且需要生成并导入资源包，主机端和纯原版 Java 玩家无法直接使用；
   - 乐高 MOC 领域已有 `BrickStep` / `BrickBuilder AI` 验证了“3D 蓝图自动生成乐高分步说明书”的真实需求，而 Minecraft 蓝图生态目前几乎空白。
- **核心风险提示**：自动分步算法若拆得不够“像人类建筑师逻辑”（例如把一面整墙乱切碎），用户会退回逐 Y 层模式；Gate 2 需验证建筑 UP 主与跟建玩家的真实痛点及对“自动初拆 + 极简手工分组微调”的接受度。
- **裁决**：**【允许立项】**。

---

## 二、本轮直接排除的 5 个蓝图方向（【就地处死】及死因）

| 被排除方向 | 裁决与一句话死因 | 检索实证依据（2026-12-13） |
|---|---|---|
| **1. 多格式蓝图互转（`.litematic` / `.schem` / `.nbt` / `.mcstructure` / `.bp`）** | **【就地处死】** 免费零安装浏览器端工具已全面覆盖。 | `Bloxelizer`、`abfielder`、`PanHaskins/MCSchematic-Converter`、`slopgobblercobbler/schematic-toolkit`。 |
| **2. 纯 3D 网页蓝图查看器 & 逐 Y 层切片** | **【就地处死】** 免费客户端 WebGL 查看器已高度成熟。 | `Shulkr`（3D 轨道 + 第一人称穿墙飞览 + Plan Mode）、`abfielder`、`Schemat.io`、`craftmatic`、`WebSchematics`、`EngineHub/SchematicWebViewer`。 |
| **3. 蓝图材料表 → 原材合成树 / 切石机优化 / 潜影盒计算** | **【就地处死】** 多个活跃开源免费工具已深度解决。 | `LitePlan`（含切石机/熔炉递归原材+潜影盒/大箱）、`MatCraft`（可视化合成树）、`S2RM`（官方配方+进度追踪）、`SchematicTools`。 |
| **4. 基岩版游戏内虚影投影生成** | **【就地处死】** 已有成熟免费社区方案。 | `HoloPrint`、`Structura`（将 `.mcstructure` 自动转成基岩投影资源包，不破成就）。 |
| **5. Litematica 区块边界对齐辅助** | **【就地处死】** 已有专门开源配套 Mod，功能过窄。 | `litematica-chunk-aligner`（Fabric 开源配套）+ 免费区块边界显示包。 |

---

## 三、强制人机断点（Gate 1 结束）

按 `indie-demand-research` 规程在此停下，等待用户明确确认是否对 **候选 D** 或 **候选 E**（或前几轮存活的候选 B / 候选 C）启动 **Gate 2 靶向取证**。
