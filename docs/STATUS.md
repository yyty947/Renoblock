# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**：**Step 2 已完成并通过两轮 Gate 1 视觉质检（7/7 全过）**，**下一步启动 Step 3（红黄绿三色锁、校准原语、`materialize()` 与 4 项刚需生存检 + 黄金脚本）**
- **代码与协议状态**：**`GPL-3.0`**；`packages/contracts`、`packages/io`、`packages/core`、`packages/render` 四包齐全，`18/18` 单测全绿，原版现下抽壳缓存（1.84 MB 零 Jar 残留）与 4 栋真实建筑全套诊断图/最近邻对比图均已过关
- **最后更新**：2026-12-16

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| *(当前无进行中的并行写入任务)* | — | — | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-16] Step 2 渲染管线、原版现下抽壳与最近邻资源包对比图通关**：实现 `packages/render`（Mojang/BMCLAPI `--accept-mojang-eula` 现下 `1.21.11` 抽壳缓存 1.84 MB 立删 Jar；`.zip`/文件夹资源包叠层+`*_e.png` 过滤+动画第 0 帧裁剪+4-bit 调色板无损解码；OKLab 均值+逐像素 `p90` 视觉偏移 `visualDrift` 准确捕获 `furnace`/`observer`；全最近邻 2D“原版 vs 资源包”高频对比图与按 ID 查图 `inspect-pack-blocks`；`potpack` `4096²` 图集+45 行 4 邻域 AO+5 类高频代理+半透明实体/锁叠层+2×超采样+碰边自动拉远+零重叠 `cutY` 剖面）；经两轮 Gate 1 视觉质检 7/7 全过，每栋出图 0.6–2.6s。
2. **[2026-12-16] Step 1 冻结契约、1.21.11 物理快照、`.litematic` v7 读写与真 JSON 回归通关**：冻结 `packages/contracts`（250 行）；离线生成 `data/mc-1.21.11/` 白名单（1,166 块）+ 无损压缩 `net.minestom:data:1.21.11-rv2` 物理谓词表（235 KB，203 种物理态）+ 1,505 物品分类桶；实现 `packages/io` 串联 GZip 熔断、`.litematic` v7 读写（含 `建筑4/8` 实测负尺寸 `1.21.5+ block_pos` 与挂画 2D 朝向修复）与 80+128 组 $D_4$ 手性单测；`packages/core` 保守聚类+受限地下 BFS 盲测真回归 `19.5/20`。
3. **[2026-12-16] `D-15` 开工前压力测试与三路调研校准定稿**：由独立 `Neon XHigh` 审查 + 3 路 `Hydrogen XHigh` 调研校准收口，定案现下抽壳、1A 物理快照、最近邻 2D 对比图、不冻结普通绿灯小构造、创造空腔通行豁免、拆分 `v0.1a/v0.1b` 与 v0.2 大城美学闭环。
4. **[2026-12-16] 战略校准（`D-14`）、转 GPL-3.0、定名 `Renoblock` 并完成新工作区无缝迁移**：确立 Pillar A + Pillar B 双支柱北极星写入 `AGENTS.md`，同步 `GPL-3.0` 与 `THIRD_PARTY_NOTICES.md`。
5. **[2026-12-15] Step 0 零代码《AI 识图体检》收尾通关**：双模型方案 ④ 均 `10.0/10` 且 DeepSeek 思考 Token 降 69%、单栋 ¥0.06–¥0.15。

## 当前唯一焦点与无缝开工指引

- **下一步焦点（执行 [docs/IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) Step 3 · 2 天）**：
  1. 在 `packages/core` 实现 `BaseAnalysisSnapshot`（红/黄/绿三色红石拓扑锁 + Mod 防火墙 + 冰道/水电梯/交易所/门厅卸货区保护 + 1.21.5+ 实体附着墙硬保护 + `customStateMask` + `baseDefectFingerprint` 旧伤指纹）；
  2. 实现 5 层 TS 脚本上下文 `RenoblockScriptContext`（原子删旧+改新、三态 `writePolicy`、校准后的 M0 原语 `preserveReplace`/`planarFrameAndBand`/`recessedOpening`/`recladAndExtendRoof`/`distanceFieldRoof`/可选安全檐下 `autoSpawnProofLight`/`postEditSnap2Hop`）+ 纯函数 `materialize()`（固化组序 + 试退重物化支撑复核）；
  3. 实现 M0 4 项刚需生存检（26 邻接防悬空、Class C 创造块拦截与新叶 `persistent="true"`、箱盖 `isRedstoneConductor` + 悬挂物前后双查、80 行纯 TS 3D BFS `blockLight` 刷怪检）与 **`Build Profile` 分级通行检查**（创造巨构仅提醒豁免装饰空腔）；
  4. **手写 2 栋老房（如 `建筑4` 谷仓 + `建筑6` 农舍）`<=35` 行 `golden_script.ts`（Layer 0.5 门禁）**，并排对比“原房 vs `$0` 规则换材 vs `golden_script` 成品”与红黄绿锁叠图，跑 Java 21 无头 GameTest / 真机验红石与“单退屋顶组”。
- **首次只读回顾触发点**：Step 3 核心契约、I/O、渲染与原语全部合入后（同步审计双支柱北极星对齐）。
- **Step 3 前轻素材**：`建筑4/6/7/8`（含满箱/实体/运行中红石/偶宽挂画）已就位、`建筑5` 外部封存；开工写 `golden_script` 前请用户口述 `建筑4`/`建筑6`/`建筑8` 各 2 保留点 + 2 改善点。
- **首次只读回顾触发点**：Step 1–Step 3 核心契约、I/O、渲染与 5 原语合入后（同步审计双支柱对齐）。

## 非紧急优化备忘（Parking Lot · 不打断当前主线）

- **v0.1 独占高惊喜小功能（均 `<200 LOC`）**：3D 夜景暖光预览 + MiniHUD 刷怪暗点红框、自动楼层吸附切片器 + 一键揭屋顶、`gl.SCISSOR_TEST` 实时拉帘对比 + 相机 URL Hash 永久链接、零拆毁“斧头与蜂蜡”原地翻新模式 & 零浪费净材料单/肝度仪/一键平替、`RenovationSwatch` 风格吸管。
- **v0.2（Pillar B & 跨端扩展）**：多核流式 `.mca`/`.mcc`（含 `26.1` 目录与 `entities/*.mca`）+ 2D 语义/地下红石 X-Ray 地图 + `RBush` 不规则建筑批贴 + MCP 4 原语多 Agent 协同 + 基岩版外包 Rust `bedrock-leveldb`/`bedrock-world` 单文件 CLI + 外挂 Showcase（`TuffViewer`/`Chunky`/`BlueMap`）+ Python SDK + OptiFine CTM。
- 旧参考仓库（`Archivox-main`、`TuffViewer`、`WorldSmith-main`、`pixelbuilder-building-design`）留存在原 `Renovox/temp/` 中，未带入新工作区；本地 `temp/存档或建筑/` 内含 ARR 飞船存档与资源包，严格受 `.gitignore` 保护绝不入库。
